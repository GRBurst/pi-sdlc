// The serial merge queue (amendments C7, C8): what it asks for, and what it leaves on a real git: the landing, the two
// evictions, the checks that leave a mess, a lost ref, the user's hooks, and every command run twice or cut and run again (F13:
// pew runs the shell that was in flight a second time after a stop and a resume).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { q, userCheckCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { casUpdateRefCmd, checkoutBranchCmd, gateCmd } from "../src/core/merge-queue.ts";
import { advanceMergeQueue, isMergeQueueState, startMergeQueue } from "../src/core/slice-merge.ts";
import type { MergeQueueAdvance, MergeQueueContext, MergeQueueResult } from "../src/core/slice-merge.ts";
import type { IntegrationTip, SliceOutcome } from "../src/core/state.ts";
import type { CheckRecord, Effect, EffectResult, Slice } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { ShellError, gitSandbox } from "./support/git.ts";
import type { ExecOptions, GitSandbox } from "./support/git.ts";
import { err, shell, slice } from "./support/sim.ts";

type Shell = Extract<Effect, { kind: "shell" }>;

const INTEG = "pi-extensible-workflows/r1/integration";
const REF = `refs/heads/${INTEG}`;

const SLICE_GATE: CheckRecord = {
  gateId: "check", scope: "slice_gate", status: "PASS", exitCode: 0, durationMs: 0, command: null, skipReason: null, artifactSha256: null, failureSignature: null,
};
const outcomeOf = (id: string, commit: string, attempts = 1): SliceOutcome => ({ id, commit, implLines: 3, audited: false, attempts, finalModel: "local/fast:high", checks: [SLICE_GATE] });
const candidate = (outcome: SliceOutcome): { outcome: SliceOutcome } => ({ outcome });
const config = (checkMs = 20000): SdlcConfig => {
  const cfg = defaultConfig();
  return { ...cfg, timeouts: { ...cfg.timeouts, checkMs } };
};
const tipOf = (commit: string, path = "/w/integration", branch = INTEG): IntegrationTip => ({ worktree: { id: "@integration", name: "integration", path, branch }, commit });
const shellOf = (e: Effect): Shell => {
  assert.equal(e.kind, "shell");
  return e as Shell;
};

// --- a scripted queue: what is asked for, in which order ---

const oid = (c: string): string => c.repeat(40);
const [BASE, TREE, MERGE, OTHER] = [oid("b"), oid("7"), oid("e"), oid("0")] as const;

describe("the queue as a machine", () => {
  const plan = (slices: Slice[], suiteCheck: string | null = null): MergeQueueContext => ({ slug: "flag", launchHead: BASE, cfg: config(), plan: { slices, suiteCheck } });
  const commits: Record<string, string> = { a: oid("a"), b: oid("1"), c: oid("c"), B: oid("2") };
  const start = (ctx: MergeQueueContext, tip = tipOf(BASE)): MergeQueueAdvance => startMergeQueue(ctx.plan.slices.map((s) => candidate(outcomeOf(s.id, commits[s.id] ?? OTHER))), tip, ctx);

  /** Answers every effect by its label's step; the steps not named succeed. */
  function script(ctx: MergeQueueContext, answers: Record<string, EffectResult | undefined>, first = start(ctx)): { result: MergeQueueResult; labels: string[]; effects: Shell[]; states: unknown[] } {
    const effects: Shell[] = [];
    const states: unknown[] = [];
    let tip = BASE;
    let s = first;
    for (let n = 0; !s.done; n++) {
      assert.ok(n < 100, "the queue ends");
      const e = shellOf(s.effect);
      effects.push(e);
      states.push(s.state);
      const [step = "", id = ""] = e.label.split(":");
      if (step === "merge-ref") tip = MERGE;
      const good: Record<string, EffectResult> = {
        "merge-tree": shell(0, `${TREE}\u0000\u0000`), "merge-commit": shell(0, `${MERGE}\n`),
        "merge-look": shell(0, `${BASE}\n`),
        "merge-attach": shell(0, `${REF}\n${tip}${tip === MERGE ? ` ${BASE} ${commits[id] ?? OTHER}` : ""}\n`),
      };
      s = advanceMergeQueue(s.state, answers[e.label] ?? answers[step] ?? good[step] ?? shell(0), ctx);
    }
    return { result: s.result, labels: effects.map((e) => e.label), effects, states };
  }

  test("no candidate: done at once, the tip as it was", () => {
    const tip = tipOf(BASE);
    assert.deepEqual(startMergeQueue([], tip, plan([slice("a")])), { done: true, result: { integration: tip, landed: [], evicted: [], infraError: null } });
  });

  test("one slice is seven shells in the integration worktree: the merge, its commit, both gates, the clean, the ref, the re-attach", () => {
    const { labels, effects } = script(plan([slice("a")], "npm test"), {});
    assert.deepEqual(labels, ["merge-tree:a:0", "merge-commit:a:0", "merge-check:a:0", "merge-suite:a:0", "merge-clean:a:0", "merge-ref:a:0", "merge-attach:a:0"]);
    assert.ok(effects.every((e) => e.worktree === "integration" && e.timeoutMs > 0));
  });

  test("a label carries the attempt that is landing, so that a slice queued again in a later wave repeats none", () => {
    const ctx = plan([slice("a")]);
    const second = startMergeQueue([candidate(outcomeOf("a", oid("a"), 2))], tipOf(BASE), ctx);
    assert.equal(second.done, false);
    assert.equal(!second.done && shellOf(second.effect).label, "merge-tree:a:1");
  });

  test("the fewest paths first, then the id by code unit", () => {
    const wide = slice("a", { files: ["x", "y"], tests: ["z"] });
    const { result } = script(plan([wide, slice("c"), slice("b"), slice("B")]), { "merge-tree": shell(1, `${TREE}\u0000f\u0000\u0000`) });
    assert.deepEqual(result.evicted.map((e) => e.sliceId), ["B", "b", "c", "a"]);
  });

  test("the gates are the plan's commands as the slices phase runs them, each on a clean checkout of the merge; no suite check without one", () => {
    const ctx = plan([slice("a")], "npm test");
    const { effects } = script(ctx, {});
    assert.deepEqual({ cmd: effects[2].cmd, bare: effects[2].bare, timeoutMs: effects[2].timeoutMs }, gateCmd(MERGE, userCheckCmd(slice("a").check, 20000)));
    assert.deepEqual({ cmd: effects[3].cmd, bare: effects[3].bare, timeoutMs: effects[3].timeoutMs }, gateCmd(MERGE, userCheckCmd("npm test", 20000)));
    assert.equal(script(plan([slice("a")]), {}).labels.includes("merge-suite:a:0"), false);
  });

  test("a gate that fails: the ref is never asked for, the checkout goes back; the detail is the label and the output's tail within 8 KiB", () => {
    const { result, labels } = script(plan([slice("a")]), { "merge-check": shell(1, `${"é".repeat(9000)}\nlast line\n`) });
    assert.deepEqual(labels.slice(2), ["merge-check:a:0", "merge-attach:a:0"]);
    const [e] = result.evicted;
    assert.deepEqual([e?.why, e?.record.status, e?.record.scope, e?.record.gateId], ["gate", "FAIL_INTEGRATION", "post_merge", "check"]);
    assert.ok(e?.detail.startsWith("the slice's check failed after the merge with the accepted slices:\n"));
    assert.ok(e?.detail.endsWith("last line\n"));
    assert.ok(Buffer.byteLength(e?.detail ?? "") <= 8192);
  });

  test("a gate's timeout evicts with the bound in the detail", () => {
    const { result } = script(plan([slice("a")], "npm test"), { "merge-suite": shell(124) });
    const [e] = result.evicted;
    assert.deepEqual([e?.why, e?.record.status, e?.record.gateId], ["gate", "TIMED_OUT", "suiteCheck"]);
    assert.equal(e?.detail, "the suite check failed after the merge with the accepted slices:\ntimeout after 20 s");
  });

  for (const code of [125, 126, 127]) {
    test(`a gate that exits ${code} could not run: an infraError with the output's tail, no eviction, and the checkout goes back`, () => {
      const { result, labels } = script(plan([slice("a"), slice("b")]), { "merge-check:a:0": shell(code, "", "first\nsh: nope: not found\n") });
      assert.deepEqual(labels.slice(2), ["merge-check:a:0", "merge-attach:a:0"]);
      assert.deepEqual([result.landed, result.evicted, result.integration.commit], [[], [], BASE]);
      assert.equal(result.infraError, `check of slice a after its merge: check could not run (exit ${code}): first sh: nope: not found`);
    });
  }

  test("a gate whose shell was ended by a signal judged nothing: an infraError, no eviction", () => {
    for (const step of ["merge-check", "merge-suite"]) {
      const { result, labels } = script(plan([slice("a")], "npm test"), { [step]: shell(null) });
      assert.match(result.infraError ?? "", /after (its|the) merge.* ended by a signal$/);
      assert.deepEqual([result.landed, result.evicted, labels.at(-1)], [[], [], "merge-attach:a:0"]);
    }
  });

  test("a conflict's detail: git's lines within 8 KiB; the paths, each on one line, when git tells none", () => {
    const conflict = (stdout: string): string => script(plan([slice("a")]), { "merge-tree": shell(1, stdout) }).result.evicted[0]?.detail ?? "";
    const told = Array.from({ length: 400 }, (_, i) => `1\u0000f${i}\u0000CONFLICT (contents)\u0000CONFLICT (content): Merge conflict in f${i}\n\u0000`).join("");
    const long = conflict(`${TREE}\u0000f0\u0000\u0000${told}`);
    assert.ok(long.startsWith("the slice does not merge with the accepted slices:\nCONFLICT (content): Merge conflict in f0\nCONFLICT (content): Merge conflict in f1\n"));
    assert.ok(Buffer.byteLength(long) <= 8192 && Buffer.byteLength(long) > 8000, String(Buffer.byteLength(long)));
    assert.equal(conflict(`${TREE}\u0000b\ny\u0000a\u0000\u0000`), 'the slice does not merge with the accepted slices:\n"a"\n"b\\ny"');
  });

  test("a conflict's eviction names the conflicting paths; a state without them, as 0.4.0 made it, is taken", () => {
    const { result, states } = script(plan([slice("a"), slice("b")]), { "merge-tree:a:0": shell(1, `${TREE}\u0000src/x.ts\u0000src/y.ts\u0000\u0000`) });
    assert.deepEqual(result.evicted.map((e) => e.files), [["src/x.ts", "src/y.ts"]]);
    const last = JSON.parse(JSON.stringify(states.at(-1))) as { evicted: Record<string, unknown>[] };
    const withFiles = (files: unknown): unknown => ({ ...last, evicted: [{ ...last.evicted[0], files }] });
    assert.deepEqual([undefined, ["a"], [1], "a"].map((files) => isMergeQueueState(withFiles(files))), [true, true, false, false]);
  });

  test("a git command that fails, an answer that is no shell result and an effect that failed are infrastructure at every step", () => {
    const ctx = plan([slice("a"), slice("b")], "npm test");
    const bad: EffectResult[] = [err("SHELL_FAILED", "timed out"), { ok: true, value: null }, shell(128, `${MERGE}\n`, "fatal: x"), shell(null)];
    for (const step of ["merge-tree", "merge-commit", "merge-clean", "merge-ref"]) {
      for (const answer of bad) {
        const { result, labels } = script(ctx, { [`${step}:a:0`]: answer, "merge-attach": shell(0, `${REF}\n${BASE}\n`) });
        assert.ok(result.infraError !== null, `${step} ${JSON.stringify(answer)}`);
        assert.deepEqual([result.landed, result.evicted, result.integration.commit], [[], [], BASE], step);
        const touched = step === "merge-clean" || step === "merge-ref";
        assert.equal(labels.at(-1), touched ? "merge-attach:a:0" : `${step}:a:0`, "only a checkout that was touched is put back");
      }
    }
    assert.match(script(ctx, { "merge-tree": bad[2] }).result.infraError ?? "", /merge of slice a with the accepted slices: .*fatal: x/);
    assert.match(script(ctx, { "merge-commit": shell(0, "no id") }).result.infraError ?? "", /merge commit of slice a: unexpected result \(a commit id\)/);
  });

  test("the ref update's answer is lost: the ref says whether the slice has landed; when it cannot be read, HEAD does; else the end says it is not known", () => {
    const ctx = plan([slice("a"), slice("b")]);
    const lost = err("SHELL_FAILED", "journal");
    const moved = shell(0, `${REF}\n${MERGE} ${BASE} ${commits.a}\n`);
    const cases: [look: EffectResult, attach: EffectResult, landed: boolean, unknown: boolean][] = [
      [shell(0, `${MERGE}\n`), lost, true, false],
      [shell(0, `${MERGE}\n`), shell(128, "", "index.lock"), true, false],
      [shell(0, `${MERGE}\n`), moved, true, false],
      [shell(0, `${BASE}\n`), lost, false, false],
      [lost, moved, true, false],
      [lost, shell(1, `${REF}\n${MERGE} ${BASE} ${commits.a}\n`, "not clean:"), true, false],
      [shell(1), shell(0, `${REF}\n${BASE}\n`), false, false],
      [lost, lost, false, true],
      [shell(0, "?"), shell(128), false, true],
    ];
    for (const [look, attach, landed, unknown] of cases) {
      const { result, labels } = script(ctx, { "merge-ref": lost, "merge-look": look, "merge-attach": attach });
      const what = JSON.stringify([look, attach]);
      assert.deepEqual(labels.slice(-3), ["merge-ref:a:0", "merge-look:a:0", "merge-attach:a:0"], what);
      assert.deepEqual([result.landed.map((o) => o.checks.length), result.integration.commit], landed ? [[2], MERGE] : [[], BASE], what);
      assert.match(result.infraError ?? "", /^move of the integration branch to slice a: SHELL_FAILED: journal/);
      assert.equal((result.infraError ?? "").endsWith("; it is not known whether slice a has landed"), unknown, what);
    }
  });

  test("once the ref has moved the slice has landed, whatever the re-attach says; the queue stops there", () => {
    const ctx = plan([slice("a"), slice("b")]);
    const bad = [err("SHELL_FAILED", "x"), shell(1), shell(0, "?"), shell(0, `${REF}\n${MERGE} ${OTHER} ${commits.a}\n`), shell(0, `refs/heads/x\n${MERGE} ${BASE} ${commits.a}\n`), shell(0, `${REF}\n${BASE}\n`)];
    for (const answer of bad) {
      const { result, labels } = script(ctx, { "merge-attach": answer });
      assert.equal(labels.at(-1), "merge-attach:a:0");
      assert.ok(result.infraError !== null, JSON.stringify(answer));
      assert.deepEqual(result.landed.map((o) => o.id), ["a"]);
      assert.equal(result.integration.commit, MERGE);
    }
  });

  test("a slice that is not in the plan, or a branch the queue may not move, ends it before anything is touched", () => {
    const ctx = plan([slice("a")]);
    const lost = startMergeQueue([candidate(outcomeOf("zz", OTHER))], tipOf(BASE), ctx);
    assert.ok(lost.done && lost.result.infraError === "merge queue: slice zz is not in the plan");
    const main = start(ctx, tipOf(BASE, "/w/integration", "main"));
    assert.ok(main.done && main.result.infraError === "merge queue: the integration branch \"main\" is none it may move");
  });

  test("a check that cannot be a shell word ends the run, it does not throw", () => {
    const { result } = script(plan([slice("a", { check: "a\u0000b" })]), {});
    assert.match(result.infraError ?? "", /check of slice a after its merge: q: a shell word cannot contain NUL/);
  });

  test("the guard takes every state the queue gives, copied as JSON, and no other value", () => {
    const answers = { "merge-check:b:0": shell(1), "merge-tree:c:0": shell(1, `${TREE}\u0000f\u0000\u0000`), "merge-clean:d:0": shell(1) };
    const lost = { "merge-ref": shell(1), "merge-look": shell(1) };
    const states = [answers, lost].flatMap((x) => script(plan([slice("a"), slice("b"), slice("c"), slice("d")], "npm test"), x).states);
    assert.equal(states.length, 7 + 4 + 1 + 6 + 8);
    for (const s of states) {
      const copy = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
      assert.deepEqual(copy, s, "plain data");
      assert.equal(isMergeQueueState(copy), true, JSON.stringify(s));
      for (const key of Object.keys(copy)) {
        assert.equal(isMergeQueueState({ ...copy, [key]: undefined }), false, key);
        const step = copy.step as Record<string, unknown>;
        for (const k of Object.keys(step)) {
          // of the re-attach, `parents` and `merge` are null or set; undefined is neither
          assert.equal(isMergeQueueState({ ...copy, step: { ...step, [k]: undefined } }), false, `step.${k}`);
        }
      }
      assert.equal(isMergeQueueState({ ...copy, index: 4 }), false, "past the last candidate");
      assert.equal(isMergeQueueState({ ...copy, integration: tipOf(BASE, "/w", "main") }), false, "a branch it may not move");
    }
    for (const bad of [null, undefined, 1, "x", [], {}]) assert.equal(isMergeQueueState(bad), false);
  });
});

// --- real git ---

interface Work {
  /** Paths and their text, written on top of the launch HEAD; null deletes. */
  files: Record<string, string | null>;
  check?: string;
}

interface World {
  readonly sb: GitSandbox;
  /** The integration worktree's directory. */
  readonly dir: string;
  readonly base: string;
  readonly commits: Readonly<Record<string, string>>;
  readonly ctx: MergeQueueContext;
  readonly git: (...args: string[]) => string;
  exec(cmd: string, options?: ExecOptions): Promise<EffectResult>;
}

const write = (dir: string, files: Record<string, string | null>): void => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }
};

/** A repository with one commit, one branch per slice with the slice's commit on it, and the integration worktree. */
async function withWorld(work: Record<string, Work>, over: { suite?: string; checkMs?: number; base?: Record<string, string>; hooks?: Record<string, string>; setup?: (sb: GitSandbox) => void }, body: (w: World) => Promise<void>): Promise<void> {
  const sb = gitSandbox("sdlc-merge-");
  try {
    const main = sb.git();
    main("init", "-q", "-b", "main");
    write(sb.dir, { "base.txt": "1\n2\n3\n4\n5\n", ".gitignore": "*.log\n", ...over.base });
    over.setup?.(sb);
    main("add", "-A");
    main("commit", "-q", "-m", "base");
    const base = main("rev-parse", "HEAD");
    // the sandbox turns hooks off; the shells of the queue get the user's back
    const hooks = join(sb.base, "hooks");
    mkdirSync(hooks);
    for (const [name, text] of Object.entries(over.hooks ?? {})) writeFileSync(join(hooks, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    const commits: Record<string, string> = {};
    for (const [id, { files }] of Object.entries(work)) {
      main("checkout", "-q", "-b", `pi-extensible-workflows/r1/slice-${id}`, base);
      write(sb.dir, files);
      over.setup?.(sb);
      main("add", "-A");
      main("commit", "-q", "-m", `slice ${id}`);
      commits[id] = main("rev-parse", "HEAD");
    }
    main("checkout", "-q", "main");
    const dir = join(sb.base, "integration");
    main("worktree", "add", "-q", "-b", INTEG, dir, base);
    mkdirSync(join(sb.base, "tmp"));
    const slices = Object.entries(work).map(([id, { files, check }]) => slice(id, { files: Object.keys(files), tests: [], check: check ?? `test -f ${id}.txt` }));
    const exec = async (cmd: string, options: ExecOptions = {}): Promise<EffectResult> => {
      try {
        return { ok: true, value: await sb.exec(cmd, { cwd: dir, ...options, env: { TMPDIR: join(sb.base, "tmp"), GIT_CONFIG_VALUE_0: hooks, ...options.env } }) };
      } catch (e) {
        if (!(e instanceof ShellError)) throw e;
        return err(e.code, e.message);
      }
    };
    await body({ sb, dir, base, commits, ctx: { slug: "flag", launchHead: base, cfg: config(over.checkMs), plan: { slices, suiteCheck: over.suite ?? null } }, git: sb.git(dir), exec });
  } finally {
    sb.remove();
  }
}

/** Runs the queue over every slice of the world. `answer` stands between an effect and its run, as a stop, a lost answer or another
 * process would. The state goes through JSON and the guard at every step. */
async function land(w: World, answer: (e: Shell, run: () => Promise<EffectResult>) => Promise<EffectResult> = (_, run) => run()): Promise<{ result: MergeQueueResult; labels: string[] }> {
  const labels: string[] = [];
  let s = startMergeQueue(w.ctx.plan.slices.map((x) => candidate(outcomeOf(x.id, w.commits[x.id] ?? ""))), tipOf(w.base, w.dir), w.ctx);
  while (!s.done) {
    const state: unknown = JSON.parse(JSON.stringify(s.state));
    assert.ok(isMergeQueueState(state));
    const e = shellOf(s.effect);
    assert.equal(labels.includes(e.label), false, `${e.label} is asked for once`);
    labels.push(e.label);
    s = advanceMergeQueue(state, await answer(e, () => w.exec(e.cmd, { timeoutMs: e.timeoutMs })), w.ctx);
  }
  return { result: s.result, labels };
}

/** The integration worktree as every end without an infraError leaves it: on its branch, at the tip, clean, with exactly these files. */
function assertTip(w: World, result: MergeQueueResult, files: readonly string[]): void {
  assert.equal(w.git("symbolic-ref", "HEAD"), REF);
  assert.equal(w.git("rev-parse", "HEAD"), result.integration.commit);
  assert.equal(w.git("status", "--porcelain"), "");
  w.git("add", "-A");
  assert.equal(w.git("diff", "--cached", "--name-only"), "", "git add -A finds nothing");
  const onDisk = readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== ".git").map((f) => join(f.parentPath, f.name).slice(w.dir.length + 1));
  assert.deepEqual(onDisk.sort(), [".gitignore", "base.txt", ...files].sort());
}

/** The merges on the integration branch, oldest first: each on top of the one before it, its second parent the slice's own commit. */
function assertMerges(w: World, result: MergeQueueResult, ids: readonly string[]): void {
  assert.deepEqual(result.landed.map((o) => o.id), ids);
  const merges = ids.length === 0 ? [] : w.git("rev-list", "--first-parent", "--reverse", "--parents", `${w.base}..${REF}`).split("\n").map((l) => l.split(" "));
  assert.deepEqual(merges.map((m) => m[2]), ids.map((id) => w.commits[id]));
  assert.deepEqual(merges.map((m) => m[1]), [w.base, ...merges.map((m) => m[0])].slice(0, merges.length));
  assert.equal(result.integration.commit, merges.at(-1)?.[0] ?? w.base);
  for (const o of result.landed) {
    assert.equal(o.commit, w.commits[o.id], "the outcome keeps the slice's own commit");
    assert.deepEqual(o.checks.map((c) => [c.scope, c.status]), [["slice_gate", "PASS"], ["post_merge", "PASS"]]);
  }
}

const tmpFiles = (w: World): string[] => readdirSync(join(w.sb.base, "tmp"));

/** The processes that run in the sandbox's directories; a zombie has no cwd. */
function running(w: World): string[] {
  return readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/cwd`).startsWith(w.sb.base);
    } catch {
      return false;
    }
  });
}

async function until(what: string, holds: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (holds()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out: ${what}`);
}

/** Starts `e`, stops it as pew's cancel does once `started`, and waits until nothing of it runs. */
async function cut(w: World, e: Shell, started: () => boolean): Promise<void> {
  const ac = new AbortController();
  const done = w.exec(e.cmd, { signal: ac.signal, timeoutMs: e.timeoutMs });
  await until(`${e.label} has started`, started);
  assert.notEqual(running(w).length, 0);
  ac.abort();
  assert.deepEqual(await done, err("CANCELLED", "Workflow cancelled"));
  await until(`${e.label} is gone`, () => running(w).length === 0);
}

const THREE: Record<string, Work> = {
  a: { files: { "a.txt": "a\n" } },
  b: { files: { "b.txt": "b\n" } },
  c: { files: { "c.txt": "c\n" } },
};

describe("the landing on real git", () => {
  test("three slices land one on the other: every file is there, HEAD is on the branch, the tree is clean, both parents are right", async () => {
    await withWorld({ ...THREE, a: { files: { "a.txt": "a\n", "sub/a2.txt": "a2\n", "base.txt": "1\n2\n3\n4\nfive\n" } }, b: { files: { "b.txt": "b\n", "base.txt": "one\n2\n3\n4\n5\n" } } }, { suite: "grep -q five base.txt || test ! -f a.txt" }, async (w) => {
      const { result } = await land(w);
      assert.equal(result.infraError, null);
      assert.deepEqual(result.evicted, []);
      assertMerges(w, result, ["c", "b", "a"]);
      assertTip(w, result, ["a.txt", "sub/a2.txt", "b.txt", "c.txt"]);
      assert.equal(readFileSync(join(w.dir, "base.txt"), "utf8"), "one\n2\n3\n4\nfive\n", "both edits of one file");
      assert.deepEqual(result.landed.map((o) => o.checks[1].gateId), ["suiteCheck", "suiteCheck", "suiteCheck"]);
      assert.equal(w.git("log", "-1", "--format=%s"), "sdlc(flag): merge a");
      assert.equal(w.sb.git()("rev-parse", "main"), w.base);
    });
  });

  test("a conflict of the middle one: it is evicted with git's reason, the checkout is not touched, the others land", async () => {
    await withWorld({ ...THREE, a: { files: { "base.txt": "A\n2\n3\n4\n5\n" } }, b: { files: { "base.txt": "B\n2\n3\n4\n5\n" } } }, {}, async (w) => {
      w.ctx.plan.slices.forEach((s) => (s.check = "true"));
      const { result, labels } = await land(w);
      assert.equal(result.infraError, null);
      assertMerges(w, result, ["a", "c"]);
      assertTip(w, result, ["c.txt"]);
      assert.deepEqual(labels.filter((l) => l.includes(":b:")), ["merge-tree:b:0"]);
      assert.deepEqual(result.evicted, [{
        sliceId: "b",
        why: "conflict",
        detail: "the slice does not merge with the accepted slices:\nCONFLICT (content): Merge conflict in base.txt",
        files: ["base.txt"],
        record: { ...SLICE_GATE, gateId: "merge-tree", scope: "post_merge", status: "FAIL_MERGE_CONFLICT", exitCode: 1, failureSignature: "merge-conflict:base.txt" },
      }]);
      assert.equal(readFileSync(join(w.dir, "base.txt"), "utf8"), "A\n2\n3\n4\n5\n");
    });
  });

  for (const gate of ["check", "suiteCheck"] as const) {
    test(`the ${gate} of the middle one fails only in the merged tree: it is evicted, its files are gone, the others land`, async () => {
      const clash = "if test -f a.txt && test -f b.txt; then echo a and b clash; exit 1; fi";
      const work = gate === "check" ? { ...THREE, b: { ...THREE.b, check: clash } } : THREE;
      await withWorld(work, gate === "check" ? {} : { suite: clash }, async (w) => {
        const { result } = await land(w);
        assert.equal(result.infraError, null);
        assertMerges(w, result, ["a", "c"]);
        assertTip(w, result, ["a.txt", "c.txt"]);
        const [e] = result.evicted;
        assert.equal(result.evicted.length, 1);
        assert.deepEqual([e?.sliceId, e?.why, e?.record.gateId, e?.record.status, e?.record.exitCode], ["b", "gate", gate, "FAIL_INTEGRATION", 1]);
        assert.match(e?.detail ?? "", /^the (slice's|suite) check failed after the merge with the accepted slices:\na and b clash\n$/);
      });
    });
  }

  test("a check that hangs is a timeout: evicted, nothing left running, the others land", async () => {
    await withWorld({ ...THREE, b: { ...THREE.b, check: "sleep 60" } }, { checkMs: 3000 }, async (w) => {
      const { result } = await land(w);
      assert.equal(result.infraError, null);
      assertMerges(w, result, ["a", "c"]);
      assertTip(w, result, ["a.txt", "c.txt"]);
      assert.equal(result.evicted[0]?.record.status, "TIMED_OUT");
      assert.deepEqual([running(w), tmpFiles(w)], [[], []]);
    });
  });
});

describe("a check that leaves a mess", () => {
  const MESS: Record<string, string> = {
    "tracked files, changed, deleted and staged": "echo x >>base.txt; rm a.txt; git rm -q --cached .gitignore",
    "untracked files": "mkdir -p out/deep; echo x >out/deep/x; echo y >y.txt",
    "an untracked nested repository": "git init -q nested && cd nested && echo x >x && git add x && git commit -qm x && cd ..",
    "HEAD on a new branch with a commit": "git checkout -q -b other && git rm -q b.txt && git commit -qm other",
    "HEAD on the integration branch": `git checkout -q ${INTEG}`,
    "a merge in progress": `git checkout -q -b left && echo l >base.txt && git commit -qam l && git checkout -q -b right HEAD^ && echo r >base.txt && git commit -qam r && ! git merge -q left`,
  };
  for (const [what, mess] of Object.entries(MESS)) {
    test(`${what}: lands when it passes, goes when it fails, and the next slice does not see it`, async () => {
      // b's check makes the mess in the second landing, after it has looked at the merged tree; the suite check and c's check look for it
      const clean = 'test -z "$(git status --porcelain)" && test -f a.txt && grep -qx 5 base.txt';
      const work = (code: number): Record<string, Work> => ({
        ...THREE,
        b: { ...THREE.b, check: `test -f a.txt && test -f b.txt || exit 3; { ${mess}; } >/dev/null 2>&1 || exit 4; exit ${code}` },
        c: { ...THREE.c, check: `${clean} && test -f c.txt` },
      });
      for (const [code, suite] of [[0, undefined], [0, clean], [1, undefined]] as const) {
        await withWorld(work(code), { suite }, async (w) => {
          const { result } = await land(w, (e, run) => {
            // never a ref moved under a checkout that is on it
            if (e.label.startsWith("merge-ref:")) assert.deepEqual([w.git("rev-parse", "--symbolic-full-name", "HEAD"), w.git("status", "--porcelain")], ["HEAD", ""], "detached and clean");
            return run();
          });
          assert.equal(result.infraError, null);
          assert.deepEqual(result.evicted.map((e) => [e.sliceId, e.record.exitCode]), code === 0 ? [] : [["b", 1]]);
          assertMerges(w, result, code === 0 ? ["a", "b", "c"] : ["a", "c"]);
          assertTip(w, result, code === 0 ? ["a.txt", "b.txt", "c.txt"] : ["a.txt", "c.txt"]);
          if (mess.includes("other")) assert.equal(w.git("log", "-1", "--format=%s", "other"), "other", "a branch of the check's own is not moved");
        });
      }
    });
  }

  test("files that only the evicted slice's .gitignore hides are gone after the switch back", async () => {
    await withWorld({ ...THREE, b: { files: { "b.txt": "b\n", ".gitignore": "*.log\nout/\n" }, check: "mkdir out && echo x >out/x && exit 1" } }, {}, async (w) => {
      const { result } = await land(w);
      assertMerges(w, result, ["a", "c"]);
      assertTip(w, result, ["a.txt", "c.txt"]);
    });
  });

  test("a check that commits on the integration branch is another writer: the run stops, nothing landed, passes the check or not", async () => {
    for (const [code, last, why] of [
      [0, "merge-ref:a:0", /^move of the integration branch to slice a: exited 1: .*cannot lock ref/s],
      [1, "merge-check:a:0", /^checkout of the integration branch after slice a: .* is at [0-9a-f]{40}, not at [0-9a-f]{40}$/],
    ] as const) {
      await withWorld({ a: { ...THREE.a, check: `git checkout -q ${INTEG} && git commit -q --allow-empty -m intruder; exit ${code}` }, c: THREE.c }, {}, async (w) => {
        const { result, labels } = await land(w);
        assert.deepEqual(labels.filter((l) => l !== "merge-look:a:0").slice(-2), [last, "merge-attach:a:0"]);
        assert.match(result.infraError ?? "", why);
        assertMerges(w, result, []);
        assert.equal(result.evicted.length, code);
        assert.equal(w.git("log", "-1", "--format=%s", REF), "intruder", "its commit is kept");
        assert.deepEqual([w.git("symbolic-ref", "HEAD"), w.git("status", "--porcelain")], [REF, ""]);
      });
    }
  });

  test("the forced re-attach repairs a checkout whose branch was moved under it, also without the detach before", async () => {
    await withWorld({ a: THREE.a }, {}, async (w) => {
      const merge = w.git("commit-tree", `${w.commits.a}^{tree}`, "-p", w.base, "-p", w.commits.a ?? "", "-m", "m");
      assert.equal(w.git("symbolic-ref", "HEAD"), REF);
      await w.exec(casUpdateRefCmd({ ref: REF, newOid: merge, expectedOldOid: w.base }).cmd);
      assert.equal(existsSync(join(w.dir, "a.txt")), false, "the hazard: git add -A would record the slice's files as deleted");
      await w.exec(checkoutBranchCmd(INTEG).cmd);
      assertTip(w, { integration: tipOf(merge), landed: [], evicted: [], infraError: null }, ["a.txt"]);
    });
  });
});

describe("infrastructure failures on real git", () => {
  const lockOf = (w: World): string => w.git("rev-parse", "--path-format=absolute", "--git-path", "index.lock");

  test("the ref lost to another writer: its commit is kept, what landed before stays, the checkout is clean on the branch", async () => {
    await withWorld(THREE, {}, async (w) => {
      const { result, labels } = await land(w, (e, run) => {
        if (e.label === "merge-ref:b:0") w.sb.git()("update-ref", REF, w.commits.c ?? "");
        return run();
      });
      assert.match(result.infraError ?? "", /cannot lock ref/);
      assert.deepEqual(result.landed.map((o) => o.id), ["a"]);
      assert.deepEqual(result.evicted, []);
      assert.equal(labels.at(-1), "merge-attach:b:0", "c is not tried");
      assert.notEqual(result.integration.commit, w.commits.c, "the tip is the last landing, not the other writer's");
      assert.deepEqual(w.git("rev-list", "--parents", "-n", "1", result.integration.commit).split(" ").slice(1), [w.base, w.commits.a]);
      assert.equal(w.git("rev-parse", REF), w.commits.c);
      assert.deepEqual([w.git("symbolic-ref", "HEAD"), w.git("status", "--porcelain")], [REF, ""]);
    });
  });

  test("the answer of the ref update is lost after it moved the ref: the slice has landed, and the run stops", async () => {
    await withWorld(THREE, {}, async (w) => {
      const { result } = await land(w, async (e, run) => {
        const r = await run();
        return e.label === "merge-ref:b:0" ? err("SHELL_FAILED", "Shell command timed out") : r;
      });
      assert.equal(result.infraError, "move of the integration branch to slice b: SHELL_FAILED: Shell command timed out");
      assertMerges(w, result, ["a", "b"]);
      assertTip(w, result, ["a.txt", "b.txt"]);
    });
  });

  test("the same when the re-attach then fails, in its checkout or in its clean: the ref is asked, and HEAD only when that answer is lost too", async () => {
    const readOnly = (w: World): string => join(w.dir, "ro");
    const spoilClean = (w: World): void => {
      write(readOnly(w), { x: "" });
      chmodSync(readOnly(w), 0o555);
    };
    const breaks: [lost: string[], (w: World) => void, RegExp][] = [
      [["merge-ref:b:0"], (w) => writeFileSync(lockOf(w), ""), /exited 128: .*index\.lock/s],
      [["merge-ref:b:0"], spoilClean, /exited 1: .*ro/s],
      [["merge-ref:b:0", "merge-look:b:0"], spoilClean, /exited 1: .*ro/s],
    ];
    for (const [lost, spoil, why] of breaks) {
      await withWorld(THREE, {}, async (w) => {
        try {
          const { result } = await land(w, async (e, run) => {
            if (e.label === "merge-attach:b:0") spoil(w);
            const r = await run();
            return lost.includes(e.label) ? err("SHELL_FAILED", "ENOSPC") : r;
          });
          assert.match(result.infraError ?? "", why);
          assert.match(result.infraError ?? "", /^move of the integration branch to slice b: SHELL_FAILED: ENOSPC; .*checkout of the integration branch after slice b: /);
          assertMerges(w, result, ["a", "b"]);
          assert.equal(w.git("rev-parse", REF), result.integration.commit);
        } finally {
          if (existsSync(readOnly(w))) chmodSync(readOnly(w), 0o755);
        }
      });
    }
  });

  test("the ref update that never ran: the slice has not landed, and the checkout is back at the tip", async () => {
    await withWorld(THREE, {}, async (w) => {
      const { result } = await land(w, async (e, run) => (e.label === "merge-ref:b:0" ? err("SHELL_FAILED", "spawn") : run()));
      assert.notEqual(result.infraError, null);
      assertMerges(w, result, ["a"]);
      assertTip(w, result, ["a.txt"]);
    });
  });

  test("a re-attach that fails after the ref has moved: the slice has landed all the same", async () => {
    await withWorld(THREE, {}, async (w) => {
      const { result } = await land(w, (e, run) => {
        if (e.label === "merge-attach:b:0") writeFileSync(lockOf(w), "");
        return run();
      });
      assert.match(result.infraError ?? "", /^checkout of the integration branch after slice b: exited 128: .*index\.lock/s);
      assertMerges(w, result, ["a", "b"]);
      assert.equal(w.git("rev-parse", REF), result.integration.commit);
    });
  });

  test("a checkout that fails before the gate is an infraError (125), never an eviction, and the check does not run", async () => {
    await withWorld({ ...THREE, b: { ...THREE.b, check: "touch ran.log" } }, {}, async (w) => {
      const { result } = await land(w, async (e, run) => {
        if (e.label !== "merge-check:b:0") return run();
        writeFileSync(lockOf(w), "");
        const r = await run();
        rmSync(lockOf(w));
        assert.equal(r.ok && (r.value as { exitCode: number }).exitCode, 125);
        return r;
      });
      assert.match(result.infraError ?? "", /^check of slice b after its merge: check could not run \(exit 125\)/);
      assertMerges(w, result, ["a"]);
      assert.deepEqual(result.evicted, []);
      assertTip(w, result, ["a.txt"]);
    });
  });

  test("a check that itself exits 127 ends the same way", async () => {
    await withWorld({ ...THREE, b: { ...THREE.b, check: "no-such-tool" } }, {}, async (w) => {
      const { result } = await land(w);
      assert.match(result.infraError ?? "", /^check of slice b after its merge: check could not run \(exit 127\): .*no-such-tool/);
      assertMerges(w, result, ["a"]);
      assert.deepEqual(result.evicted, []);
      assertTip(w, result, ["a.txt"]);
    });
  });

  test("a checkout that cannot be put back is said, with the failure that led there", async () => {
    await withWorld({ a: { ...THREE.a, check: "exit 127" } }, {}, async (w) => {
      const { result } = await land(w, (e, run) => {
        if (e.label === "merge-attach:a:0") writeFileSync(lockOf(w), "");
        return run();
      });
      assert.match(result.infraError ?? "", /check could not run \(exit 127\); checkout of the integration branch after slice a: exited 128: .*index\.lock/s);
      assert.deepEqual([result.landed, result.integration.commit], [[], w.base]);
    });
  });
});

describe("an end without an infraError is clean, which is read and not assumed", () => {
  /** A submodule `vendor/sub`, at v1 in the base and at v2 in the slices whose files name `v2`; its files are in no fresh worktree. */
  const withSub = (sb: GitSandbox): void => {
    const lib = join(sb.base, "lib");
    const git = sb.git(lib.replace(/lib$/, ""));
    if (!existsSync(lib)) {
      git("init", "-q", "-b", "main", lib);
      for (const v of ["v1", "v2"]) {
        write(lib, { s: `${v}\n` });
        git("-C", lib, "add", "-A");
        git("-C", lib, "commit", "-q", "-m", v);
        git("-C", lib, "tag", v);
      }
      write(sb.dir, { ".gitmodules": `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${lib}\n` });
    }
    const v = existsSync(join(sb.dir, "v2")) ? "v2" : "v1";
    sb.git()("update-index", "--add", "--cacheinfo", `160000,${git("-C", lib, "rev-parse", v)},vendor/sub`);
    // `git add -A` would drop a gitlink without a directory
    mkdirSync(join(sb.dir, "vendor/sub"), { recursive: true });
  };
  const INIT = "git -c protocol.file.allow=always submodule --quiet update --init";
  const empty = "test -d vendor/sub && test -z \"$(ls -A vendor/sub)\" && test -z \"$(git status --porcelain)\"";
  const assertClean = (w: World, result: MergeQueueResult): void => {
    assert.equal(result.infraError, null);
    assert.deepEqual([w.git("symbolic-ref", "HEAD"), w.git("rev-parse", "HEAD"), w.git("status", "--porcelain", "--ignore-submodules=none")], [REF, result.integration.commit, ""]);
    w.git("add", "-A");
    assert.equal(w.git("diff", "--cached", "--name-only"), "");
  };

  for (const code of [0, 1]) {
    test(`a submodule the check has populated ${code === 0 ? "and changed" : "at an evicted slice's commit"} is as empty as in a fresh worktree again`, async () => {
      const b: Work = code === 0
        ? { files: { "b.txt": "b\n" }, check: `${INIT} && echo junk >vendor/sub/junk && echo x >>vendor/sub/s` }
        : { files: { "b.txt": "b\n", v2: "" }, check: `${INIT} && grep -qx v2 vendor/sub/s && exit 1; exit 3` };
      await withWorld({ ...THREE, b, c: { ...THREE.c, check: `${empty} && ${INIT} && grep -qx v1 vendor/sub/s` } }, { setup: withSub }, async (w) => {
        const config = readFileSync(join(w.sb.dir, ".git/config"), "utf8");
        const { result } = await land(w, async (e, run) => {
          const r = await run();
          if (e.label === "merge-check:b:0") assert.equal(existsSync(join(w.dir, "vendor/sub/s")), true, "populated");
          return r;
        });
        assert.deepEqual(result.evicted.map((e) => [e.sliceId, e.record.exitCode]), code === 0 ? [] : [["b", 1]]);
        assertMerges(w, result, code === 0 ? ["a", "b", "c"] : ["a", "c"]);
        assertClean(w, result);
        assert.ok(readFileSync(join(w.sb.dir, ".git/config"), "utf8").startsWith(config), "nothing is taken from the shared config");
      });
    });
  }

  test("a submodule at the commit of the merge is clean, and stays for the suite check", async () => {
    await withWorld({ a: { ...THREE.a, check: INIT } }, { setup: withSub, suite: "grep -qx v1 vendor/sub/s" }, async (w) => {
      const { result } = await land(w);
      assertMerges(w, result, ["a"]);
      assertClean(w, result);
    });
  });

  test("a link to outside in the place of a submodule's directory: nothing outside is touched, and what git cannot restore is an infraError", async () => {
    await withWorld({ a: THREE.a, b: { ...THREE.b, check: 'rm -rf vendor && ln -s "$OUT" vendor' } }, { setup: withSub }, async (w) => {
      const out = join(w.sb.base, "out");
      write(out, { "sub/keep": "keep\n" });
      w.ctx.plan.slices[1].check = `rm -rf vendor && ln -s ${q(out)} vendor`;
      const { result } = await land(w);
      assert.equal(readFileSync(join(out, "sub/keep"), "utf8"), "keep\n");
      assert.match(result.infraError ?? "", /^clean checkout of the merge of slice b: exited 1: not clean:\n D vendor\/sub/);
      assertMerges(w, result, ["a"]);
    });
  });

  // a process of the check that goes on writing: here git itself writes once it has cleaned
  for (const [label, ids, evicted, why] of [
    ["merge-check:b:0", ["a"], [], /^check of slice b after its merge: check could not run \(exit 125\): not clean: \?\? junk1 \?\? junk2/],
    ["merge-clean:b:0", ["a"], [], /^clean checkout of the merge of slice b: exited 1: not clean:\n\?\? junk1\n/],
    ["merge-attach:b:0", ["a", "b"], [], /^checkout of the integration branch after slice b: exited 1: not clean:\n\?\? junk1\n/],
    ["merge-attach:c:0", ["a", "b"], ["c"], /^checkout of the integration branch after slice c: exited 1: not clean:\n\?\? junk1\n/],
  ] as const) {
    test(`files that come back after the clean of ${label} are an infraError that names the first ones; what has landed stays`, async () => {
      await withWorld({ ...THREE, c: { ...THREE.c, check: "exit 1" } }, {}, async (w) => {
        w.git("config", "status.showUntrackedFiles", "no"); // the user's own setting does not hide them
        const real = w.sb.sh("command -v git").stdout.trim();
        const bin = join(w.sb.base, "bin");
        mkdirSync(bin);
        const junk = Array.from({ length: 9 }, (_, i) => `junk${i + 1}`).join(" ");
        writeFileSync(join(bin, "git"), `#!/bin/sh\n${q(real)} "$@"; c=$?\ncase " $* " in *" clean "*) touch ${junk};; esac\nexit $c\n`, { mode: 0o755 });
        const { result } = await land(w, (e, run) => (e.label === label ? w.exec(e.cmd, { timeoutMs: e.timeoutMs, env: { PATH: `${bin}:${process.env.PATH ?? ""}` } }) : run()));
        assert.match(result.infraError ?? "", why);
        assert.doesNotMatch(result.infraError ?? "", /junk9/, "the first ones");
        assertMerges(w, result, ids);
        assert.deepEqual(result.evicted.map((e) => e.sliceId), evicted);
      });
    });
  }
});

describe("the user's hooks", () => {
  const HOOKS: Record<string, string> = {
    "post-checkout": "exit 1",
    "post-checkout that edits a tracked file": "echo stamp >>base.txt",
    "reference-transaction": "while read -r old new ref; do case $ref in refs/heads/pi-*) exit 1;; esac; done",
    "post-index-change": "echo stamp >>base.txt",
  };
  for (const [what, body] of Object.entries(HOOKS)) {
    test(`${what}: the queue's own git fires none, the check keeps them`, async () => {
      const name = what.split(" ")[0] ?? "";
      // b's check switches to a branch of its own, which fires the hook; the suite check sees a tree no hook has edited
      const work: Record<string, Work> = { ...THREE, b: { ...THREE.b, check: "git checkout -q -b own; test -f b.txt" }, d: { files: { "d.txt": "d\n" }, check: "exit 1" } };
      await withWorld(work, { suite: "test $(wc -l <base.txt) -eq 5", hooks: { [name]: `echo ran >>"$TMPDIR/../fired"\n${body}` } }, async (w) => {
        const fired = join(w.sb.base, "fired");
        const { result } = await land(w, async (e, run) => {
          const r = await run();
          assert.equal(existsSync(fired), e.label === "merge-check:b:0", e.label);
          rmSync(fired, { force: true });
          return r;
        });
        assert.equal(result.infraError, null);
        assertMerges(w, result, ["a", "b", "c"]);
        assert.deepEqual(result.evicted.map((e) => e.sliceId), ["d"]);
        assertTip(w, result, ["a.txt", "b.txt", "c.txt"]);
      });
    });
  }
});

describe("a stop and a resume run the command in flight again", () => {
  // every kind of command: a and c land through both gates, b conflicts, d fails the suite and goes back
  const work: Record<string, Work> = {
    a: { files: { "a.txt": "a\n", "base.txt": "A\n2\n3\n4\n5\n" }, check: "test -f a.txt" },
    b: { files: { "b.txt": "b\n", "base.txt": "B\n2\n3\n4\n5\n" } },
    c: { files: { "c.txt": "c\n", "base.txt": "1\n2\n3\n4\nC\n" }, check: "echo x >junk && test -f a.txt && test -f c.txt" },
    d: { files: { "d.txt": "d\n", ".gitignore": "" } },
  };
  const suite = "test ! -f junk && test ! -f d.txt";
  const ended = (w: World, result: MergeQueueResult): void => {
    assert.equal(result.infraError, null);
    assertMerges(w, result, ["a", "c"]);
    assert.deepEqual(result.evicted.map((e) => [e.sliceId, e.why, e.record.gateId]), [["b", "conflict", "merge-tree"], ["d", "gate", "suiteCheck"]]);
    assertTip(w, result, ["a.txt", "c.txt"]);
    assert.equal(readFileSync(join(w.dir, "base.txt"), "utf8"), "A\n2\n3\n4\nC\n");
    assert.deepEqual([running(w), tmpFiles(w)], [[], []]);
  };

  test("every command run twice in a row, the second answer taken", async () => {
    await withWorld(work, { suite }, async (w) => {
      const { result } = await land(w, async (_, run) => {
        await run();
        return run();
      });
      ended(w, result);
    });
  });

  test("every command ended before each git process it starts, then run again", async () => {
    let most = 0;
    for (let at = 1, cuts = 1; cuts > 0; at++) {
      cuts = 0;
      await withWorld(work, { suite }, async (w) => {
        // a git that counts, and TERMs its process group (as pew does) instead of its run number `at`
        const real = w.sb.sh("command -v git").stdout.trim();
        const bin = join(w.sb.base, "bin");
        const count = join(w.sb.base, "count");
        mkdirSync(bin);
        writeFileSync(join(bin, "git"), `#!/bin/sh\nn=$(( $(cat ${q(count)}) + 1 )); echo $n >${q(count)}\n[ $n -ne ${at} ] || kill -TERM 0\nexec ${q(real)} "$@"\n`, { mode: 0o755 });
        const { result } = await land(w, async (e, run) => {
          writeFileSync(count, "0\n");
          await w.exec(e.cmd, { timeoutMs: e.timeoutMs, env: { PATH: `${bin}:${process.env.PATH ?? ""}` } });
          if (Number(readFileSync(count, "utf8")) >= at) cuts++;
          await until(`${e.label} is gone`, () => running(w).length === 0);
          return run();
        });
        ended(w, result);
      });
      if (cuts > 0) most = at;
    }
    assert.equal(most, 6, "the re-attach is the longest: checkout, symbolic-ref, rev-list, diff-files, clean, status");
  });

  test("a check cut on another branch with junk in the tree: nothing is left running, and the second run judges the merge", async () => {
    await withWorld({ a: THREE.a, b: THREE.b }, {}, async (w) => {
      const pid = join(w.sb.base, "check.pid");
      // the first run leaves HEAD at the tip without the slice; there the second one would fail
      w.ctx.plan.slices[1].check = `if [ ! -e ${q(pid)} ]; then git checkout -q ${INTEG} && echo x >junk && echo x >>base.txt && echo $$ >${q(pid)}; exec sleep 60; fi; test -f a.txt && test -f b.txt && test ! -e junk && git diff --quiet HEAD`;
      const { result } = await land(w, async (e, run) => {
        if (e.label === "merge-check:b:0") {
          await cut(w, e, () => existsSync(pid) && readFileSync(pid, "utf8").endsWith("\n"));
          assert.equal(w.git("symbolic-ref", "HEAD"), REF, "the check had switched");
          assert.deepEqual(tmpFiles(w), [], "the wrapper's own trap ended the check and removed its file");
        }
        return run();
      });
      assert.equal(result.infraError, null);
      assertMerges(w, result, ["a", "b"]);
      assertTip(w, result, ["a.txt", "b.txt"]);
    });
  });

  test("a checkout cut half-way, to the merge and back: nothing is left running, and the second run ends right", async () => {
    // git asks a filter for the text of m.txt, after it wrote a.txt and before z.txt: there the checkout is cut
    const files = { "a.txt": "A\n", "m.txt": "M\n", "z.txt": "Z\n" };
    const base = { ".gitattributes": "m.txt filter=slow\n", "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" };
    for (const [label, half] of [["merge-check:s:0", "A\n"], ["merge-attach:s:0", "a\n"]] as const) {
      await withWorld({ s: { files, check: "cat a.txt m.txt z.txt; exit 1" } }, { base }, async (w) => {
        const armed = join(w.sb.base, "armed");
        const inside = join(w.sb.base, "inside");
        w.git("config", "filter.slow.clean", "cat");
        w.git("config", "filter.slow.smudge", `if [ -e ${q(armed)} ]; then rm ${q(armed)}; touch ${q(inside)}; exec sleep 60; fi; cat`);
        const { result } = await land(w, async (e, run) => {
          if (e.label === label) {
            writeFileSync(armed, "");
            await cut(w, e, () => existsSync(inside));
            assert.deepEqual([readFileSync(join(w.dir, "a.txt"), "utf8"), tmpFiles(w)], [half, []], "half of the switch");
            assert.notEqual(w.git("status", "--porcelain"), "");
          }
          return run();
        });
        assert.equal(result.infraError, null);
        assert.match(result.evicted[0]?.detail ?? "", /\nA\nM\nZ\n$/, "the check saw the whole merge");
        assertMerges(w, result, []);
        assertTip(w, result, Object.keys(base));
        assert.equal(readFileSync(join(w.dir, "a.txt"), "utf8"), "a\n");
      });
    }
  });
});

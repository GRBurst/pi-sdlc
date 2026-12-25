// M2.6, AC7: whole runs of `sdlcHybrid` on the real machine, a real git repository and real `/bin/sh`, with scripted agents
// and owner (`test/support/git-ctx.ts`; every spawn goes through `gitSandbox`). The pew context is the in-memory fake plus
// real worktrees (pew's sequence, U6) and pew's shell (own process group, timer, SIGTERM then SIGKILL). Also here, from the
// M1.10a review (F1, F12): the read and check wrappers of `commands.ts` run for real, a cancel's TERM forwarding included.
// Nothing under `src/` is changed by this file; a case that finds a production bug stays a `todo` with its name (none now).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { EFFECT_FUNCTION, makeEffectRecord } from "../src/adapter/effect-record.ts";
import { createLaunchDir } from "../src/adapter/launch-dir.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import type { SdlcHybridDeps } from "../src/adapter/workflow.ts";
import { CHECK_GRACE_MS, CHECK_OUTPUT_BYTES, READ_CAP, READ_STDERR_BYTES, READ_TIMEOUT_MS, boundedReadCmd, checkCmd, classifyCheck, q, readCmd, userCheckCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { askedDesign, overviewSection } from "../src/core/brief.ts";
import { buildLaunchCall } from "../src/core/launch.ts";
import { STATUS_CMD, commitCmd, parseStatus } from "../src/core/phase-slices.ts";
import { contextListing } from "../src/core/prompts.ts";
import { RESULT_MAX_BYTES } from "../src/core/state.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { stepTools } from "../src/core/steps.ts";
import type { Design, RunInput, SdlcResult, Slice, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeGitCtx } from "./support/git-ctx.ts";
import type { AgentCall, GitCtx, GitCtxOptions, ShellCall } from "./support/git-ctx.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import { overviewOf } from "./support/overview-fixture.ts";
import { jsonValue, validateCheckpoint } from "./support/pew-validation.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { Rng, askedIds, designOf, s1Ruling, slice } from "./support/sim.ts";
import { unescaped } from "./support/markdown.ts";

// --- the world: a toy repository, a two-slice plan whose checks are real shell scripts ---

const TASK = "Add a context flag";
/** Every `test/*.sh` of the stack, so the suite sees the slices below it. Green at the launch HEAD (no test there yet). */
const SUITE = 'for t in test/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done';
const OVERVIEW = overviewOf({ title: "# A context flag", opening: "Start a run from notes: \"quoted\" and 'single'." });
/** What the core writes under the brief for the sim's design (no assumption, no risk signal): overview.md is the brief and this. */
const written = (brief: string, note = ""): string => `${brief.trimEnd()}\n\n${overviewSection(designOf("standard"), note)}\n`;
const DESIGN: Design = {
  ...designOf("standard"),
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
};

type Pair = readonly [path: string, content: string];
interface SliceFiles {
  test: Pair;
  impl: Pair;
}

/** What the scripted implementer writes: the red turn the test, the green turn the code. Beta's test needs alpha's file
 * (the stack), so a run that did not stack its slices fails beta's check. */
const filesOf = (betaLines: number): Record<string, SliceFiles> => ({
  alpha: { test: ["test/alpha.sh", "grep -q 'alpha ok' src/alpha.txt\n"], impl: ["src/alpha.txt", "alpha ok\n"] },
  gamma: { test: ["test/gamma.sh", "grep -q 'gamma ok' src/gamma.txt\n"], impl: ["src/gamma.txt", "gamma ok\n"] },
  beta: {
    test: ["test/beta.sh", "test -f src/alpha.txt && grep -q 'beta ok' src/beta.txt\n"],
    impl: ["src/beta.txt", `${Array.from({ length: betaLines }, (_, i) => `beta ok ${i}`).join("\n")}\n`],
  },
});

const planOf = (betaLines: number, alpha: Partial<Slice> = {}): TddPlan => ({
  slices: [
    slice("alpha", { files: ["src/alpha.txt"], tests: ["test/alpha.sh"], check: "sh test/alpha.sh", estImplLines: 1, ...alpha }),
    slice("beta", { files: ["src/beta.txt"], tests: ["test/beta.sh"], check: "sh test/beta.sh", estImplLines: betaLines, dependsOn: ["alpha"] }),
  ],
  suiteCheck: SUITE,
});

const writeAt = (dir: string, [path, content]: Pair): void => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};

interface Options {
  /** Lines of beta's code (the diff of that slice; default 3). */
  betaLines?: number;
  alpha?: Partial<Slice>;
  /** Edits the plan the scripted planner answers with (its checks, the paths of its slices); `base` is the sandbox's directory. */
  plan?: (plan: TddPlan, base: string) => void;
  cfg?: (cfg: SdlcConfig) => void;
  overview?: string;
  /** The content of one `--context` file, copied into the launch dir as `/sdlc-hybrid` would. */
  context?: string;
  archive?: boolean;
  /** Answers before the default script: `n` counts the calls of this label (1-based); `undefined` leaves the call to it. */
  agent?: (c: AgentCall, n: number, s: Scenario) => unknown;
  shell?: GitCtxOptions["shell"];
  /** Files committed in the launch commit, besides the README. */
  seed?: Record<string, string>;
  /** The owner's answer to a checkpoint by name (default: Yes to the design's approval alone, No to every other). */
  checkpoint?: (name: string) => boolean;
  /** The guardian's answer to a consult (`ids`: the machine's ids it asks for); default: an S1 ruling for each (a queue batch: disposed `backlog`). */
  guardian?: (c: AgentCall, ids: string[], queue: boolean) => unknown;
}

interface Scenario {
  box: GitSandbox;
  repo: string;
  agentDir: string;
  cfg: SdlcConfig;
  input: RunInput;
  launchHead: string;
  g: GitCtx;
  plan: TddPlan;
  /** Every agent call, in order. */
  calls: AgentCall[];
  git: (...args: string[]) => string;
  run(): Promise<SdlcResult>;
}

/** A RunStore of the calls the run made: one completed agent record each. */
function runStoreOf(g: () => GitCtx) {
  return class {
    async loadStatus() {
      const agents = g().log.flatMap((l) => (l.op === "agent" ? [l] : [])).map((l, i) => ({
        id: `r1:${i + 1}`, name: `a${i + 1}`, label: l.label, state: "completed", attempts: 1,
        model: { provider: "local", model: "fast", thinking: "high" },
        accounting: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
      }));
      return { agents, delivery: { mode: "foreground", state: "attached" } };
    }
  };
}

async function scenario(o: Options = {}): Promise<Scenario> {
  const box = gitSandbox("sdlc-e2e-");
  try {
    const repo = box.dir;
    const git = box.git(repo);
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# a toy project\n");
    for (const [path, content] of Object.entries(o.seed ?? {})) writeAt(repo, [path, content]);
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const launchHead = git("rev-parse", "HEAD");

    const agentDir = join(box.home, ".pi", "agent");
    const cfg = defaultConfig();
    if (o.archive === true) cfg.artifacts.archiveDir = join(box.base, "archive");
    o.cfg?.(cfg);
    mkdirSync(join(agentDir, "pi-sdlc"), { recursive: true });
    writeFileSync(join(agentDir, "pi-sdlc", "config.json"), JSON.stringify(cfg));

    // the launch the command makes: the dir with the context snapshot, the recorded call, then the workflow's input
    const contextFiles: string[] = [];
    if (o.context !== undefined) {
      contextFiles.push(join(box.base, "notes.md"));
      writeFileSync(contextFiles[0], o.context);
    }
    const made = await createLaunchDir(agentDir, "n-1", contextFiles);
    assert.ok(made.ok, made.ok ? "" : made.reason);
    const call = buildLaunchCall({ task: TASK, seed: "ab12cd34", nonce: "n-1", startContext: made.startContext });
    const launches = createLaunchStore({ version: "1.0.0", agentDir, writeFile: (p, d) => writeFile(p, d) });
    assert.equal((await launches.record(call)).ok, true);
    const input = call.args;

    const betaLines = o.betaLines ?? 3;
    const plan = planOf(betaLines, o.alpha);
    o.plan?.(plan, box.base);
    const files = filesOf(betaLines);
    const counts = new Map<string, number>();
    const calls: AgentCall[] = [];
    const tokens = makeContextTokenEntries();
    let s!: Scenario;
    const script = (c: AgentCall): unknown => {
      calls.push(c);
      const n = (counts.get(c.label) ?? 0) + 1;
      counts.set(c.label, n);
      const preempt = o.agent?.(c, n, s);
      if (preempt !== undefined) return preempt;
      switch (c.step) {
        case "recon": return "The repo is a toy shell project; its checks are test/*.sh.";
        case "design": return DESIGN;
        case "brief": return { overview: o.overview ?? OVERVIEW };
        case "plan": return plan;
        case "plan_review":
        case "pre_review":
        case "final_review":
        case "audit": return { verdict: "pass", findings: [] };
        case "implement":
        case "fix": {
          const f = files[c.label.split(":")[1]];
          const red = c.step === "implement" && n === 1;
          writeAt(c.cwd, red ? f.test : f.impl);
          return { claimedPassed: false, summary: red ? "wrote the test" : "wrote the code" };
        }
        case "guardian": {
          // what the setup hook records of a live guardian send (the context the run reads back)
          const token = String(c.options.sdlcTurnToken);
          tokens.open(token);
          tokens.update(token, 1000);
          const queue = "dispositions" in ((c.schema as { properties: object }).properties);
          const ids = (queue ? /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(c.prompt)?.[1].split(", ") : askedIds(c.prompt)) ?? [];
          if (o.guardian !== undefined) return o.guardian(c, ids, queue);
          return queue
            ? { rulings: ids.map((id) => s1Ruling(id)), dispositions: ids.map((id) => ({ id, disposition: "backlog", why: "later" })), adjustment: null }
            : { rulings: ids.map((id) => s1Ruling(id)) };
        }
        case "cleanup": return "Nothing to clean up.";
        default: throw new Error(`no script for the step ${c.step}`);
      }
    };
    const g: GitCtx = makeGitCtx({
      box,
      run: { args: structuredClone(input) },
      agent: script,
      ...(o.shell === undefined ? {} : { shell: o.shell }),
      checkpoint: (i) => o.checkpoint?.(i.name) ?? i.name === "sdlc-approve-design", // C1 approved, C2 (raise to critical) and every shift declined
    });
    const deps: SdlcHybridDeps = {
      version: "1.0.0",
      owner: { end: async () => assert.fail("the owner was asked") },
      io: { env: {}, home: box.home, readFile: (p) => readFile(p, "utf8") },
      configs: { keep: () => () => undefined },
      launches,
      runs: new Set(),
      record: makeEffectRecord(),
      budgetMarks: { take: () => undefined },
      contextTokens: tokens,
      RunStore: runStoreOf(() => g),
      sleep: async () => {},
    };
    const fn = makeSdlcHybrid(deps);
    g.ctx.functions[EFFECT_FUNCTION] = deps.record.fn;
    s = { box, repo, agentDir, cfg, input, launchHead, g, plan, calls, git, run: () => fn.run(structuredClone(input), g.ctx) };
    return s;
  } catch (e) {
    box.remove();
    throw e;
  }
}

/** A command that hangs: a sleep of 30 s that leaves the file `woke` in the sandbox's `base` when nobody has ended it. */
const hanging = (base: string): string => `sleep 30; : >${q(join(base, "woke"))}`;
const assertEnded = (s: Scenario): void => assert.equal(existsSync(join(s.box.base, "woke")), false, "the command that hangs was ended before its sleep was over");

/** One scenario for the body, removed afterwards. */
async function e2e(o: Options, body: (s: Scenario) => Promise<void>): Promise<void> {
  const s = await scenario(o);
  try {
    await body(s);
  } finally {
    s.box.remove();
  }
}

const FEATURE = "sdlc/add-a-context-flag";
const BRANCH = /^pi-extensible-workflows\/r1\/[0-9a-f]{16}$/;

/** The result is strict JSON (pew's `jsonValue`) and passes the function's output schema. */
function assertStrict(r: SdlcResult): void {
  assert.equal(jsonValue(r), true, "the result is a strict JSON value");
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, r), []);
}

const lines = (text: string): string[] => (text === "" ? [] : text.split("\n"));

/** What `nix build .#x` sees of a git work tree: only the files `git ls-files` lists (tracked, or intent-to-add), with the
 * work tree's content. `cmd` runs in a copy of exactly those files, so a path git does not list is not there for it; with
 * `log` its exit code is appended to the file as `<label> <code>`. */
function flakeLike(cmd: string, log?: { file: string; label: string }): string {
  return (
    `d=$(mktemp -d) || exit 4; git ls-files -z | tar --null -T - -cf - 2>/dev/null | tar -xf - -C "$d"; ` +
    `(cd "$d" && ${cmd}); c=$?; rm -rf "$d"; ` +
    (log === undefined ? "" : `echo ${log.label} $c >>${q(log.file)}; `) +
    "exit $c"
  );
}
const worktreePaths = (git: (...a: string[]) => string): string[] =>
  lines(git("worktree", "list", "--porcelain")).filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
const heads = (git: (...a: string[]) => string): string[] => lines(git("for-each-ref", "--format=%(refname)", "refs/heads")).sort();

/** The caller's checkout is what it was at launch. */
function assertCallerUnchanged(s: Scenario): void {
  assert.equal(s.git("rev-parse", "HEAD"), s.launchHead);
  assert.equal(s.git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(s.git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(s.git("rev-parse", "refs/heads/main"), s.launchHead);
}

// --- AC7: a complete run ---

describe("AC7: a whole run on a real repository", () => {
  test("two slices opened from the launch HEAD, stacked, each attempt in its own worktree, the feature branch at the last tip, worktrees and slice branches removed, the caller untouched", async () => {
    await e2e({ betaLines: 200, archive: true }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assert.equal(r.message, `Feature branch ${FEATURE}: 2 slices accepted, cleanup skipped.`);
      assert.deepEqual(r.warnings, ["cleanup made no change"]);
      assertStrict(r);

      // both worktrees were made by pew's sequence from the launch HEAD, before any slice ran
      assert.deepEqual(s.g.created.map((c) => [c.name, c.base]), [["slice-alpha", s.launchHead], ["slice-beta", s.launchHead]]);
      for (const c of s.g.created) {
        assert.match(c.branch, BRANCH);
        assert.equal(c.path, join(s.box.base, "pew", "worktrees", c.branch.split("/")[2]));
      }
      // v0.2.1: pew committed each slice's staged index after its first reviewer; the slice commits are on the base all the same (below)
      for (const id of ["alpha", "beta"]) assert.ok(s.g.snapshots.some((x) => x.committed && x.label === `pre_review:${id}:0:1`), `pew snapshot after pre_review of ${id}`);
      const firstSliceWork = s.g.log.findIndex((l) => l.op === "agent" && l.step === "implement");
      const lastOpen = s.g.log.findLastIndex((l) => l.op === "withWorktree" && s.g.created.some((c) => c.name === l.name && c.entry === l.entry));
      assert.ok(lastOpen !== -1 && lastOpen < firstSliceWork, "every worktree is made before the first slice's agent");

      // the stack: the feature branch holds alpha's commit then beta's, on the launch HEAD, beta's test saw alpha's file
      assert.equal(r.featureBranch, FEATURE);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [
        "sdlc(add-a-context-flag/alpha): Do alpha",
        "sdlc(add-a-context-flag/beta): Do beta",
      ]);
      assert.equal(s.git("rev-parse", `${FEATURE}~2`), s.launchHead);
      assert.equal(s.git("show", `${FEATURE}:src/alpha.txt`), "alpha ok");
      assert.equal(s.git("show", `${FEATURE}:src/beta.txt`).split("\n").length, 200);
      assert.equal(s.git("show", `${FEATURE}:test/beta.sh`), "test -f src/alpha.txt && grep -q 'beta ok' src/beta.txt");
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 1], ["beta", 1]]);
      assert.deepEqual(r.checks, ["sh test/alpha.sh", "sh test/beta.sh", SUITE]);

      // each slice's attempt (agents, review calls, the commit) in its own worktree
      for (const id of ["alpha", "beta"]) {
        const agents = s.g.log.flatMap((l) => (l.op === "agent" && l.label.split(":")[1] === id ? [l] : []));
        const commit = s.g.log.flatMap((l) => (l.op === "shell" && l.command.includes("commit -q -m") && l.command.includes(`sdlc(add-a-context-flag/${id})`) ? [l] : []));
        assert.equal(commit.length, 1, `slice ${id} is committed once`);
        assert.deepEqual([...new Set([...agents, ...commit].map((l) => l.scope))], [`slice-${id}`]);
        assert.deepEqual([...new Set([...agents, ...commit].map((l) => s.g.entries[l.entry - 1]))], [`slice-${id}`]);
      }

      // one slice's diff over chunkLines → at least two review calls of each gate; the small slice has one
      const reviews = (id: string, step: string): number =>
        s.g.log.filter((l) => l.op === "agent" && l.step === step && l.label.split(":")[1] === id).length;
      assert.ok(200 > s.cfg.review.chunkLines);
      for (const gate of ["pre_review", "final_review"]) {
        assert.ok(reviews("beta", gate) >= 2, `beta: ${gate} calls ${reviews("beta", gate)}`);
        assert.equal(reviews("alpha", gate), 1);
      }
      const chunkOf = (label: string): string | undefined => s.calls.find((c) => c.label === label)?.prompt.match(/chunk (\d+)\/(\d+)/)?.[0];
      assert.equal(chunkOf("pre_review:beta:0:1")?.startsWith("chunk 1/"), true);
      assert.equal(chunkOf("pre_review:beta:0:2")?.startsWith("chunk 2/"), true);

      // the pew-named worktrees and branches are REALLY gone (U6), the result lists none
      assert.deepEqual(r.worktrees, []);
      for (const c of s.g.created) assert.equal(existsSync(c.path), false, c.path);
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assert.deepEqual(heads(s.git), ["refs/heads/main", `refs/heads/${FEATURE}`]);
      assertCallerUnchanged(s);

      // the launch dir: overview.md in the agent dir, named by C1; the archive; the usage
      const overview = join(s.agentDir, "pi-sdlc", "launch", "n-1", "overview.md");
      assert.equal(r.overview, overview);
      assert.equal(readFileSync(overview, "utf8"), written(OVERVIEW));
      assert.equal(readFileSync(join(dirname(overview), "design.md"), "utf8"), askedDesign(DESIGN, "standard"));
      const [c1, c2] = s.g.log.flatMap((l) => (l.op === "checkpoint" ? [l] : []));
      assert.equal(c1.name, "sdlc-approve-design");
      assert.ok(c1.prompt.includes(overview), c1.prompt);
      assert.equal(c2.name, "sdlc-raise-critical");
      assert.equal(r.tier, "standard");
      assert.ok(r.archive !== null);
      assert.equal(r.archive, join(s.box.base, "archive", `${s.input.slug}-r1`));
      assert.deepEqual(readdirSync(r.archive).sort(), ["design.md", "evidence", "overview.md", "plan.md", "report.md"]);
      assert.ok(readdirSync(join(r.archive, "evidence")).length > 5);
      assert.equal(r.usageError, null);
      assert.equal(r.usage?.total.input, 10 * s.g.log.filter((l) => l.op === "agent").length);
    });
  });

  // pew runs a shell again whose answer it did not record before pi died (0.5 resume.md, I5)
  test("every shell of a run runs twice, the second answer taken: the commits, the result and the caller are those of a run without a stop", async () => {
    const run = async (shell?: GitCtxOptions["shell"]): Promise<object> => {
      let left: object = {};
      await e2e({
        cfg: (c) => { c.artifacts.commit = true; },
        agent: (c) => (c.step === "cleanup" ? (writeAt(c.cwd, ["src/alpha.txt", "alpha ok, cleaned\n"]), "Cleaned.") : undefined),
        ...(shell === undefined ? {} : { shell }),
      }, async (s) => {
        const r = await s.run();
        assert.equal(r.status, "completed", r.message);
        assertCallerUnchanged(s);
        assert.deepEqual([worktreePaths(s.git), heads(s.git)], [[s.repo], ["refs/heads/main", `refs/heads/${FEATURE}`]]);
        left = { log: lines(s.git("log", "--format=%s %T", FEATURE)), result: JSON.parse(JSON.stringify(r).replaceAll(s.box.base, "")) as object };
      });
      return left;
    };
    const whole = await run();
    assert.equal((whole as { log: string[] }).log.length, 5, "the launch, two slices, the cleanup, the artifacts");
    assert.deepEqual(await run((call) => ({ command: `( ${call.command} ) >/dev/null 2>&1; ${call.command}` })), whole);
  });

  test("a commit on the caller's branch after the slices opened: every slice still stacks, the feature branch excludes the commit, finalize (1) fails the run and keeps the worktrees", async () => {
    let owner = "";
    await e2e({
      agent: (c, n, s) => {
        if (c.label !== "implement:alpha:0" || n !== 1) return undefined;
        writeFileSync(join(s.repo, "OWNER.md"), "an edit of the owner\n");
        s.git("add", "OWNER.md");
        s.git("commit", "-q", "-m", "owner: a commit while the run works");
        owner = s.git("rev-parse", "HEAD");
        return undefined;
      },
    }, async (s) => {
      const r = await s.run();
      assert.notEqual(owner, "");
      assert.equal(r.status, "failed");
      assert.ok(r.message.includes(`the caller's checkout changed during the run: HEAD moved from ${s.launchHead} to ${owner}; every worktree is kept`), r.message);
      assert.ok(r.message.includes(`feature branch ${FEATURE} created`), r.message);
      assertStrict(r);
      // both slices were accepted on the stack all the same: beta's check needs alpha's file, the ancestry holds
      assert.deepEqual(r.slices.map((x) => x.id), ["alpha", "beta"]);
      assert.equal(r.featureBranch, FEATURE);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [
        "sdlc(add-a-context-flag/alpha): Do alpha",
        "sdlc(add-a-context-flag/beta): Do beta",
      ]);
      assert.equal(s.git("merge-base", FEATURE, "main"), s.launchHead);
      assert.equal(s.git("rev-parse", FEATURE), s.git("rev-parse", r.worktrees[r.worktrees.length - 1].branch), "the feature branch is the last slice's tip");
      assert.equal(s.box.sh(`git merge-base --is-ancestor ${owner} ${FEATURE}`, s.repo).status, 1, "the owner's commit is not on the feature branch");
      assert.equal(s.box.sh(`git cat-file -e ${FEATURE}:OWNER.md`, s.repo).status !== 0, true);
      // the worktrees and their branches are kept, listed by the result, on disk
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"]);
      for (const w of r.worktrees) {
        assert.equal(existsSync(w.path), true, w.path);
        assert.equal(s.box.git(w.path)("symbolic-ref", "HEAD"), `refs/heads/${w.branch}`);
      }
      assert.deepEqual(worktreePaths(s.git).slice(1).sort(), r.worktrees.map((w) => w.path).sort());
      assert.equal(s.git("rev-parse", "main"), owner, "the caller's branch is the owner's");
      assert.equal(s.git("status", "--porcelain"), "");
    });
  });

  test("a dirty caller tree when the first worktree is made fails the run before any slice work (pew's refusal), leaving no worktree and no branch", async () => {
    await e2e({
      agent: (c, _n, s) => {
        if (c.step === "plan_review") writeFileSync(join(s.repo, "scratch.txt"), "the owner's unsaved thought\n");
        return undefined;
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "failed");
      assert.ok(/^openWorktree slice-alpha: WORKTREE_FAILED: repository .* has uncommitted changes at worktree creation; commit or stash them first: scratch\.txt/.test(r.message), r.message);
      assert.deepEqual(s.g.created, []);
      assert.equal(s.calls.some((c) => c.step === "implement"), false, "no slice work");
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assert.deepEqual(heads(s.git), ["refs/heads/main"]);
      assert.deepEqual(r.worktrees, []);
      assertStrict(r);
    });
  });
});

// --- AC7: a hanging check ends as a slice failure ---

describe("AC7: a hanging check", () => {
  /** checkMs = 1000 bounds every check and commit of a run, and a busy machine may stall any of them for longer. So the wrapper is run
   * as the core wrote it for the checks that hang (`hangs`), and with a minute for the others. `limits`: what bounds those that
   * hang, in seconds. */
  const BOUND = /(timeout -k \d+) (\S+) (?=\/bin\/sh -c )/;
  const onlyHanging = (hangs: (call: ShellCall) => boolean) => {
    const limits: (string | undefined)[] = [];
    const shell = (call: ShellCall): { command: string; timeoutMs: number } | undefined => {
      if (hangs(call)) limits.push(BOUND.exec(call.command)?.[2]);
      else if (BOUND.test(call.command)) return { command: call.command.replace(BOUND, "$1 60 "), timeoutMs: 60_000 + CHECK_GRACE_MS };
      return undefined;
    };
    return { limits, shell };
  };

  /** checkMs 1 s; the ladder cut to the local first rung and one cloud rung, no local retry: a check that always hangs ends in
   * two attempts. */
  const quick = (cfg: SdlcConfig): void => {
    cfg.timeouts.checkMs = 1000;
    cfg.workflows.hybrid.localRetryCap = 1;
    for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = cfg.workflows.hybrid.ladder[tier].slice(1, 2);
  };

  test("`sleep 30` with checkMs = 1000 ends the slice as `human_stop` with `timeout after 1 s`, before its sleep does, not the run as `failed`", async () => {
    const { limits, shell } = onlyHanging((call) => call.command.includes("sleep 30"));
    await e2e({ plan: (plan, base) => { plan.slices[0].check = hanging(base); }, cfg: quick, shell }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "human_stop", r.message);
      assert.ok(r.message.startsWith("slice alpha: attempt 1 failed with "), r.message);
      assert.ok(r.message.includes("timeout after 1 s"), r.message);
      assertEnded(s);
      assert.deepEqual(limits, ["1", "1", "1"], "the red check and the check of each attempt");
      assert.deepEqual(r.slices, [], "no slice was accepted");
      assert.equal(r.featureBranch, null);
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"], "the worktrees are kept for the owner");
      for (const w of r.worktrees) assert.equal(existsSync(w.path), true);
      assert.equal(s.calls.some((c) => c.label.split(":")[1] === "beta"), false, "beta never started");
      assert.equal(s.calls.filter((c) => c.step === "fix").length, 1, "one fix attempt on the next rung");
      assertCallerUnchanged(s);
      assertStrict(r);
    });
  });

  test("a check that hangs once is a failed attempt: the fix turn is told `timeout after 1 s`, the run goes on and completes", async () => {
    // alpha's check sleeps while the fix marker is absent; the fix turn writes the marker (a test path of the slice)
    const at = (call: ShellCall, path: string): boolean => existsSync(join(call.cwd, path));
    const { limits, shell } = onlyHanging((call) => call.command.includes("sleep 30") && at(call, "src/alpha.txt") && !at(call, "test/fixed"));
    await e2e({
      alpha: { tests: ["test/alpha.sh", "test/fixed"] },
      plan: (plan, base) => {
        plan.slices[0].check = `if [ -f src/alpha.txt ] && [ ! -f test/fixed ]; then ${hanging(base)}; fi; sh test/alpha.sh`;
      },
      cfg: (cfg) => {
        cfg.timeouts.checkMs = 1000;
      },
      shell,
      agent: (c) => {
        if (c.step !== "fix") return undefined;
        writeAt(c.cwd, ["test/fixed", "fixed\n"]);
        return { claimedPassed: false, summary: "removed the hang" };
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 2], ["beta", 1]]);
      assertEnded(s);
      assert.deepEqual(limits, ["1"]);
      const fix = s.calls.find((c) => c.step === "fix");
      assert.ok(fix !== undefined && fix.prompt.includes("timeout after 1 s"), fix?.prompt);
      assert.equal(s.git("show", `${FEATURE}:test/fixed`), "fixed");
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assertCallerUnchanged(s);
    });
  });
});

describe("AC7 [v0.1.1]: the checks see the files the agents just created (intent-to-add)", () => {
  const logOf = (s: Scenario): string[] => lines(readFileSync(join(s.box.base, "checks.log"), "utf8").trimEnd());

  test("flake-like checks (only what git lists): red fails for the right reason (the test's own failure, not an invisible file), green passes, the suite and the baseline see the new files; the run completes", async () => {
    await e2e({
      plan: (plan, base) => {
        const log = (label: string) => ({ file: join(base, "checks.log"), label });
        plan.slices[0].check = flakeLike("test -f test/alpha.sh || exit 3; sh test/alpha.sh", log("alpha"));
        plan.slices[1].check = flakeLike("test -f test/beta.sh || exit 3; sh test/beta.sh", log("beta"));
        plan.suiteCheck = flakeLike('for t in test/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done', log("suite"));
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      // 3 = a file the check could not see; 2 = grep's own failure on the missing code (the red a test gives); 0 = green
      assert.deepEqual(logOf(s), ["suite 0", "alpha 2", "alpha 0", "suite 0", "beta 2", "beta 0", "suite 0"]);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 1], ["beta", 1]]);
      assert.equal(s.git("show", `${FEATURE}:src/alpha.txt`), "alpha ok");
      assert.equal(s.git("show", `${FEATURE}:test/beta.sh`), "test -f src/alpha.txt && grep -q 'beta ok' src/beta.txt");
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assertCallerUnchanged(s);
      assertStrict(r);
    });
  });

  test("the cleanup's new file is visible to the checks after the cleanup and committed with it (the finalize checks are marked too)", async () => {
    await e2e({
      plan: (plan, base) => {
        plan.slices[1].files.push("docs/notes.txt");
        plan.suiteCheck = flakeLike(
          'for t in test/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done; [ ! -e "$OLDPWD/docs/notes.txt" ] || [ -f docs/notes.txt ]',
          { file: join(base, "checks.log"), label: "suite" },
        );
      },
      agent: (c) => {
        if (c.step !== "cleanup") return undefined;
        writeAt(c.cwd, ["docs/notes.txt", "notes\n"]);
        return "Added a note.";
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assert.equal(r.message, `Feature branch ${FEATURE}: 2 slices accepted, cleanup committed.`);
      assert.equal(s.git("show", `${FEATURE}:docs/notes.txt`), "notes");
      assert.deepEqual(lines(s.git("log", "--format=%s", "-1", FEATURE)), ["sdlc(add-a-context-flag): cleanup"]);
      assert.equal(logOf(s).at(-1), "suite 0", "the suite after the cleanup saw the note");
      assertCallerUnchanged(s);
    });
  });

  test("scope gate: a stray file the red turn wrote is read by the real status read (pew's snapshots committed it, the machine's fold staged it: `A `) and ends the attempt as out_of_scope, named", async () => {
    let work: Scenario | null = null;
    const statuses: string[] = [];
    await e2e({
      cfg: (cfg) => {
        cfg.workflows.hybrid.localRetryCap = 1;
        for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = cfg.workflows.hybrid.ladder[tier].slice(1, 2);
      },
      agent: (c, n) => {
        if (c.step !== "implement" || n !== 1) return undefined;
        writeAt(c.cwd, ["test/alpha.sh", "grep -q 'alpha ok' src/alpha.txt\n"]);
        writeAt(c.cwd, ["src/stray.txt", "not in the plan\n"]);
        return { claimedPassed: false, summary: "wrote the test and a stray file" };
      },
      shell: (call) => {
        if (call.command === readCmd(STATUS_CMD).cmd && work !== null && statuses.length === 0) statuses.push(work.box.sh(call.command, call.cwd).stdout);
      },
    }, async (s) => {
      work = s;
      const r = await s.run();
      assert.equal(r.status, "human_stop", r.message);
      assert.match(r.message, /attempt \d failed with out_of_scope/);
      assert.ok(r.message.includes("src/stray.txt"), r.message);
      assert.equal(r.message.includes("test/alpha.sh"), false, "the slice's own test is in scope");
      // v0.2.1: pew's snapshots after the red and the green turn committed every file (`git add -A`), the machine folded them
      // back with `git reset --soft`: the gate reads all three as staged additions
      assert.deepEqual(statuses[0].split("\u0000").filter((e) => e !== "").sort(), ["A  src/alpha.txt", "A  src/stray.txt", "A  test/alpha.sh"]);
      assert.deepEqual(parseStatus(statuses[0])?.sort(), ["src/alpha.txt", "src/stray.txt", "test/alpha.sh"]);
      assertCallerUnchanged(s);
    });
  });
});

// --- [r5] the launch dir, the context listing, the overview ---

describe("AC7 [r5, 5.1]: the launch dir, the context listing, a large overview", () => {
  // 6 KiB of newlines, double and single quotes, backslashes, backticks and dollar signs
  const BIG = (() => {
    const row = (i: number): string => `- row ${i}: He said "run it", then 'quoted' \\ back \`tick\` $HOME {"k": "v"}\n\n`;
    let text = "# A large overview\n\nAC-1 and AC-2 are the requirements.\n\n";
    for (let i = 0; Buffer.byteLength(text) < 6 * 1024; i++) text += row(i);
    return text;
  })();

  test("a launch dir with one --context snapshot: its listing reaches the recon, design, brief and plan prompts and no other; the 6 KiB overview is written whole and C1 passes pew's validation", async () => {
    await e2e({ context: "handover notes: keep it small\n", overview: BIG }, async (s) => {
      assert.ok(Buffer.byteLength(BIG) >= 6 * 1024 && Buffer.byteLength(BIG) < 7 * 1024);
      assert.equal(s.input.startContext.length, 1);
      const [item] = s.input.startContext;
      assert.equal(item.path, join(s.agentDir, "pi-sdlc", "launch", "n-1", "context", "1-notes.md"));
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);

      const listing = contextListing(s.input.startContext).split("\n");
      const [header, entry] = listing;
      const carries = (text: string): boolean => text.includes(header) || text.includes(entry);
      const carrying = new Set(s.calls.filter((c) => carries(c.prompt)).map((c) => c.step));
      assert.deepEqual([...carrying].sort(), ["brief", "design", "plan", "recon"]);
      for (const step of ["recon", "design", "brief", "plan"]) {
        assert.ok(s.calls.filter((c) => c.step === step).every((c) => carries(c.prompt)), `every ${step} prompt carries the listing`);
      }
      for (const l of s.g.log) if (l.op === "checkpoint") assert.equal(carries([l.prompt, ...(l.context as string[])].join("\n")), false, `checkpoint ${l.name}`);

      // the call was bound to this run (G2)
      const bound = JSON.parse(readFileSync(join(s.agentDir, "pi-sdlc", "launch", "n-1", "call.json"), "utf8")) as { runId: string };
      assert.equal(bound.runId, "r1");

      // the overview: byte for byte, also after a correction that left it too long, and C1 as pew's validateCheckpoint takes it
      assert.equal(s.calls.filter((c) => c.step === "brief").length, 2);
      assert.ok(r.warnings.some((w) => /^overview: not in the form .*the whole text is too long/.test(w)), r.warnings.join("\n"));
      assert.equal(readFileSync(join(s.agentDir, "pi-sdlc", "launch", "n-1", "overview.md"), "utf8"), written(BIG, "It is not in the form asked for, after one correction: " +
        'it lacks "Architecture", "Why this way", "What must hold", "What changes for you" and "Risks and open points"; it is too long; it names requirement ids.'));
      const c1 = s.g.log.find((l) => l.op === "checkpoint" && l.name === "sdlc-approve-design");
      assert.ok(c1?.op === "checkpoint");
      const input = { name: c1.name, prompt: c1.prompt, context: c1.context };
      assert.deepEqual(validateCheckpoint(input), input);
      assert.ok(c1.prompt.includes(r.overview ?? "no overview path"));
      assert.ok(Buffer.byteLength(JSON.stringify(c1.context)) <= 4000);
      assert.deepEqual(s.g.ctx.calls.filter((c) => c.op === "checkpoint").length, 2, "C1 and C2 both reached pew");
      assertStrict(r);
    });
  });

  test("without --context no prompt carries a listing header", async () => {
    await e2e({}, async (s) => {
      assert.deepEqual(s.input.startContext, []);
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      const header = contextListing([{ path: "/x/context/1-a.md", bytes: 1 }]).split("\n")[0];
      assert.equal(s.calls.some((c) => c.prompt.includes(header)), false);
    });
  });
});

// --- a read that hangs; F11 ---

describe("the run's failures at a git step", () => {
  test("a status read that hangs past pew's timer is `SHELL_FAILED` and fails the run (reads carry no timeout of their own, pew's timer is the 120 s the read effect asks for)", async () => {
    const hung = q(STATUS_CMD);
    const timers: (number | undefined)[] = [];
    await e2e({
      shell: (call, g) => {
        if (call.scope !== "slice-alpha" || !call.command.includes(hung)) return undefined;
        timers.push(call.timeoutMs);
        return { command: call.command.replace(hung, q(hanging(dirname(g.repo)))), timeoutMs: 300 };
      },
    }, async (s) => {
      const r = await s.run();
      assert.deepEqual(timers, [READ_TIMEOUT_MS], "the read effect carries pew's timer (the test shortens it for the hung command only)");
      assert.equal(r.status, "failed");
      assert.ok(r.message.startsWith("git status of slice alpha (attempt 0): SHELL_FAILED: Shell command timed out after 300ms"), r.message);
      assertEnded(s);
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"], "every worktree is kept");
      assert.equal(s.git("branch", "--list", FEATURE), "", "no feature branch");
      assertStrict(r);
    });
  });

  // M2.11 (M1.14 review F11): the two halves of a removal are two effects, and the result says which one failed.
  test("F11: `worktree remove` works but `branch -D` fails → status failed, a line that says the worktree was removed and the branch kept (naming it), and alpha is not listed in `worktrees` (its directory is gone)", async () => {
    await e2e({
      shell: (call, g) => {
        const alpha = g.created.find((c) => c.name === "slice-alpha");
        if (alpha === undefined || !call.command.includes("git worktree remove --force") || !call.command.includes(alpha.path)) return undefined;
        // a ref lock that git cannot take: the branch survives the removal of its worktree
        writeFileSync(join(g.repo, ".git", "refs", "heads", `${alpha.branch}.lock`), "");
        return undefined;
      },
    }, async (s) => {
      const r = await s.run();
      const alpha = s.g.created[0];
      const beta = s.g.created[1];
      assert.equal(r.status, "failed", r.message);
      const line = r.message.split("\n")[0];
      assert.ok(line.startsWith(`the worktree of slice alpha was removed; deleting its branch ${alpha.branch} failed: git exited 1: `), r.message);
      assert.ok(line.includes("lock"), r.message);
      assert.equal(r.message.includes("removing the worktree"), false, "no line claims the worktree removal failed");
      assert.equal(r.featureBranch, FEATURE);
      assert.equal(existsSync(alpha.path), false, "alpha's directory is removed");
      assert.equal(s.git("rev-parse", "--verify", `refs/heads/${alpha.branch}`).length, 40, "alpha's branch is left");
      assert.equal(existsSync(beta.path), false);
      assert.equal(s.box.sh(`git rev-parse --verify -q refs/heads/${beta.branch}`, s.repo).status, 1, "beta's branch is removed: the run went on");
      // what the result lists: worktrees that are still there; the kept branch is in the message
      assert.deepEqual(r.worktrees, []);
      assertStrict(r);
    });
  });

  test("F11: `worktree remove` fails (a locked worktree) → status failed, a line naming the worktree, its directory and branch kept and listed, no `branch -D` for it; the next slice is removed", async () => {
    await e2e({
      shell: (call, g) => {
        const alpha = g.created.find((c) => c.name === "slice-alpha");
        if (alpha === undefined || !call.command.includes("git worktree remove --force") || !call.command.includes(alpha.path)) return undefined;
        // `worktree remove --force` (one --force) refuses a locked worktree
        return { command: `git worktree lock ${q(alpha.path)} && ${call.command}` };
      },
    }, async (s) => {
      const r = await s.run();
      const alpha = s.g.created[0];
      const beta = s.g.created[1];
      assert.equal(r.status, "failed", r.message);
      const line = r.message.split("\n")[0];
      assert.ok(line.startsWith("removing the worktree of slice alpha failed: git exited "), r.message);
      assert.ok(line.includes("locked"), r.message);
      assert.equal(r.message.includes("was removed"), false);
      assert.equal(r.featureBranch, FEATURE);
      assert.equal(existsSync(alpha.path), true, "alpha's directory is kept");
      assert.equal(s.git("rev-parse", "--verify", `refs/heads/${alpha.branch}`).length, 40, "alpha's branch is kept");
      assert.equal(existsSync(beta.path), false);
      assert.equal(s.box.sh(`git rev-parse --verify -q refs/heads/${beta.branch}`, s.repo).status, 1, "beta's branch is removed: the run went on");
      assert.deepEqual(r.worktrees, [{ name: "slice-alpha", path: alpha.path, branch: alpha.branch }]);
      assertStrict(r);
    });
  });
});

// --- the harness itself: pew's worktrees and shell ---

describe("git-ctx: what the context does as pew does (U6)", () => {
  const make = (box: GitSandbox, over: Partial<GitCtxOptions> = {}): GitCtx =>
    makeGitCtx({ box, agent: () => { throw new Error("no agent here"); }, ...over });
  const initRepo = (box: GitSandbox): string => {
    const git = box.git();
    git("init", "-q", "-b", "main");
    writeFileSync(join(box.dir, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    return git("rev-parse", "HEAD");
  };

  test("withWorktree makes `<root>/<16 hex>` on `pi-extensible-workflows/<runId>/<16 hex>` at the caller's current HEAD; shell runs in the scope; a re-entry finds the same worktree", async () => {
    const box = gitSandbox("sdlc-gctx-");
    try {
      const one = initRepo(box);
      const g = make(box);
      const where = async (): Promise<string> => ((await g.ctx.shell("pwd -P")) as { stdout: string }).stdout.trim();
      assert.equal(await where(), box.dir, "outside a scope: the caller's repository");
      let path = "";
      await g.ctx.withWorktree("w", async (ref) => {
        path = ref.path;
        assert.match(ref.branch, BRANCH);
        assert.equal(ref.path, join(box.base, "pew", "worktrees", ref.branch.split("/")[2]));
        assert.equal(await where(), ref.path);
        assert.equal(box.git(ref.path)("rev-parse", "HEAD"), one);
        assert.equal(box.git(ref.path)("symbolic-ref", "HEAD"), `refs/heads/${ref.branch}`);
        return null;
      });
      // the caller moves on: the old worktree stays at the old commit, a new one starts at the new HEAD
      writeFileSync(join(box.dir, "b.txt"), "b\n");
      box.git()("add", "-A");
      box.git()("commit", "-q", "-m", "two");
      const two = box.git()("rev-parse", "HEAD");
      await g.ctx.withWorktree("w", async (ref) => {
        assert.equal(ref.path, path);
        assert.equal(box.git(ref.path)("rev-parse", "HEAD"), one);
        return null;
      });
      await g.ctx.withWorktree("x", async (ref) => {
        assert.notEqual(ref.path, path);
        assert.equal(box.git(ref.path)("rev-parse", "HEAD"), two);
        return null;
      });
      assert.deepEqual(g.created.map((c) => [c.name, c.base, c.entry]), [["w", one, 1], ["x", two, 3]]);
      assert.deepEqual(g.entries, ["w", "w", "x"]);
    } finally {
      box.remove();
    }
  });

  test("a dirty caller tree (a modified or an untracked file) refuses the worktree with WORKTREE_FAILED and leaves nothing behind", async () => {
    const box = gitSandbox("sdlc-gctx-");
    try {
      initRepo(box);
      const g = make(box);
      for (const dirty of [() => writeFileSync(join(box.dir, "a.txt"), "changed\n"), () => writeFileSync(join(box.dir, "new.txt"), "n\n")]) {
        dirty();
        await assert.rejects(g.ctx.withWorktree("w", async () => null), (e: unknown) => {
          assert.equal((e as { code?: string }).code, "WORKTREE_FAILED");
          assert.match((e as Error).message, /uncommitted changes at worktree creation; commit or stash them first: (a|new)\.txt/);
          return true;
        });
        assert.deepEqual(heads(box.git()), ["refs/heads/main"]);
        assert.deepEqual(worktreePaths(box.git()), [box.dir]);
        box.git()("checkout", "--", "a.txt");
        box.sh("rm -f new.txt");
      }
      assert.deepEqual(g.created, []);
    } finally {
      box.remove();
    }
  });

  test("an agent answer that breaks its outputSchema is RESULT_INVALID, as pew's", async () => {
    const box = gitSandbox("sdlc-gctx-");
    try {
      initRepo(box);
      const g = make(box, { agent: () => ({ verdict: "pass" }) });
      await assert.rejects(
        g.ctx.agent("review it", { label: "r", model: "m", sdlcStep: "pre_review", outputSchema: SCHEMAS.review }),
        (e: unknown) => (e as { code?: string }).code === "RESULT_INVALID",
      );
    } finally {
      box.remove();
    }
  });

  test("v0.2.1: pew's snapshot: after every agent in a scope (a completed one, a failed one, a handle send) `git add -A` and a commit under pew's identity; none after WORKTREE_FAILED, none outside a scope", async () => {
    const box = gitSandbox("sdlc-gctx-");
    try {
      const one = initRepo(box);
      const fail = new Map<string, string>([["failed", "AGENT_FAILED"], ["worktree", "WORKTREE_FAILED"]]);
      const g = make(box, {
        agent: (c) => {
          if (c.label !== "idle") writeFileSync(join(c.cwd, `${c.label}.txt`), `${c.label}\n`);
          const code = fail.get(c.label);
          if (code !== undefined) throw Object.assign(new Error(c.label), { code });
          return "done";
        },
      });
      await g.ctx.agent("outside", { label: "outside", model: "m", sdlcStep: "recon" });
      assert.equal(box.git()("rev-parse", "HEAD"), one, "outside every scope: no snapshot");
      assert.equal(box.git()("status", "--porcelain"), "?? outside.txt");
      box.sh("rm -f outside.txt");
      let path = "";
      await g.ctx.withWorktree("w", async (ref) => {
        path = ref.path;
        const git = box.git(ref.path);
        await g.ctx.agent("first", { label: "first", model: "m", sdlcStep: "implement" });
        assert.equal(git("log", "-1", "--format=%s|%an <%ae>|%cn <%ce>|%ad", "--date=iso-strict"), "pi-extensible-workflows runtime snapshot|pi-extensible-workflows <pi-extensible-workflows@localhost>|pi-extensible-workflows <pi-extensible-workflows@localhost>|2000-01-01T00:00:00Z");
        assert.equal(git("rev-parse", "HEAD~1"), one);
        assert.equal(git("status", "--porcelain"), "");
        // a staged index is committed as it is, and so is an untracked file (`git add -A`)
        writeFileSync(join(ref.path, "staged.txt"), "s\n");
        git("add", "staged.txt");
        await g.ctx.agent.create({ name: "h", label: "send", model: "m", sdlcStep: "pre_review" }).send("look");
        assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["send.txt", "staged.txt"]);
        await assert.rejects(g.ctx.agent("x", { label: "failed", model: "m", sdlcStep: "implement" }), (e: unknown) => (e as { code?: string }).code === "AGENT_FAILED");
        assert.equal(git("show", "--name-only", "--format=", "HEAD"), "failed.txt", "a failed attempt is snapshot too");
        const before = git("rev-parse", "HEAD");
        await assert.rejects(g.ctx.agent("x", { label: "worktree", model: "m", sdlcStep: "implement" }), (e: unknown) => (e as { code?: string }).code === "WORKTREE_FAILED");
        assert.equal(git("rev-parse", "HEAD"), before, "no snapshot after WORKTREE_FAILED");
        assert.equal(git("status", "--porcelain"), "?? worktree.txt");
        return null;
      });
      assert.deepEqual(g.snapshots.map((x) => [x.label, x.committed, x.scope, x.entry]), [["first", true, "w", 1], ["send", true, "w", 1], ["failed", true, "w", 1]]);
      assert.equal(g.snapshots[2].head, box.git(path)("rev-parse", "HEAD"));
      // nothing to commit: no commit, the same HEAD
      const last = box.git(path)("rev-parse", "HEAD");
      await g.ctx.withWorktree("w", async () => {
        box.sh("rm -f worktree.txt", path);
        await g.ctx.agent("idle", { label: "idle", model: "m", sdlcStep: "implement" });
        return null;
      });
      assert.deepEqual(g.snapshots.slice(3).map((x) => [x.label, x.committed, x.head]), [["idle", false, last]]);
    } finally {
      box.remove();
    }
  });
});

// --- v0.2.1: pew's snapshot after every agent of a slice, against the machine's commit ---

describe("v0.2.1: pew commits a slice's worktree after every agent (its snapshot); the slice commit is the tree the gates reviewed (spec §3 R3 (e), R4)", () => {
  const blocker = { verdict: "fail", findings: [{ severity: "blocker", file: "src/alpha.txt", message: "say it louder" }] };
  const treeOf = (s: Scenario, rev: string): string => s.git("rev-parse", `${rev}^{tree}`);

  test("every slice commit is a child of its base whose tree is the reviewed one; no snapshot commit is on the feature branch", async () => {
    await e2e({}, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      const [alpha, beta] = [s.git("rev-parse", `${FEATURE}~1`), s.git("rev-parse", FEATURE)];
      assert.equal(s.git("rev-parse", `${alpha}^`), s.launchHead);
      assert.equal(s.git("rev-parse", `${beta}^`), alpha);
      assert.deepEqual(lines(s.git("log", "--format=%an", `${s.launchHead}..${FEATURE}`)), ["t", "t"], "the machine's commits, none of pew's");
      // the reviewed tree: what pew's snapshot after the first reviewer committed (the staged index of the diff read)
      for (const [id, commit] of [["alpha", alpha], ["beta", beta]]) {
        const snap = s.g.snapshots.find((x) => x.label === `pre_review:${id}:0:1`);
        assert.ok(snap?.committed === true, id);
        assert.equal(treeOf(s, commit), treeOf(s, snap.head), id);
      }
    });
  });

  test("a review gate that blocks: the fix turn's prompt shows the real staged diff (pew had committed the index after the reviewer), the fix is accepted", async () => {
    await e2e({ agent: (c) => (c.label === "pre_review:alpha:0:1" ? blocker : undefined) }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 2], ["beta", 1]]);
      assert.ok(s.g.snapshots.some((x) => x.committed && x.label === "pre_review:alpha:0:1"), "pew committed the index after the reviewer");
      const fix = s.calls.find((c) => c.step === "fix");
      assert.ok(fix !== undefined, "a fix turn ran");
      assert.ok(fix.prompt.includes("pre_review: say it louder"), fix.prompt);
      for (const line of ["diff --git a/src/alpha.txt b/src/alpha.txt", "+alpha ok", "diff --git a/test/alpha.sh b/test/alpha.sh"]) {
        assert.ok(fix.prompt.includes(line), `the fix prompt shows ${line}:\n${fix.prompt}`);
      }
      assert.equal(fix.prompt.includes("(empty)"), false);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [
        "sdlc(add-a-context-flag/alpha): Do alpha",
        "sdlc(add-a-context-flag/beta): Do beta",
      ]);
      assertCallerUnchanged(s);
    });
  });

  test("a tree changed after the review (a reviewer's write, committed by pew): commit_failed naming both trees, nothing committed; the fix restores it and the reviewed tree is committed", async () => {
    await e2e({
      agent: (c, n) => {
        if (c.label !== "final_review:alpha:0:1" || n !== 1) return undefined;
        writeAt(c.cwd, ["src/alpha.txt", "changed after the review\n"]);
        return { verdict: "pass", findings: [] };
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 2], ["beta", 1]]);
      const changed = s.g.snapshots.find((x) => x.label === "final_review:alpha:0:1");
      const reviewed = s.g.snapshots.find((x) => x.label === "pre_review:alpha:0:1");
      assert.ok(changed?.committed === true && reviewed?.committed === true);
      const fix = s.calls.find((c) => c.step === "fix");
      const detail = `the index (tree ${treeOf(s, changed.head)}) is not the reviewed tree ${treeOf(s, reviewed.head)}: nothing was committed`;
      assert.ok(fix !== undefined && fix.prompt.includes("commit_failed") && fix.prompt.includes(detail), fix?.prompt);
      assert.equal(treeOf(s, `${FEATURE}~1`), treeOf(s, reviewed.head), "alpha's commit is the tree the gates reviewed");
      assert.equal(s.git("rev-parse", `${FEATURE}~2`), s.launchHead);
      assert.equal(s.git("show", `${FEATURE}:src/alpha.txt`), "alpha ok");
    });
  });

  const atCommit = (id: string, act: (cwd: string, s: Scenario) => void): Pick<Options, "shell"> & { s?: Scenario; done: boolean } => {
    const o: Pick<Options, "shell"> & { s?: Scenario; done: boolean } = { done: false };
    o.shell = (call) => {
      if (o.done || !call.command.includes("commit -q -m") || !call.command.includes(`sdlc(add-a-context-flag/${id})`) || o.s === undefined) return;
      o.done = true;
      act(call.cwd, o.s);
    };
    return o;
  };

  test("a checkout off the slice's branch at the commit: commit_failed `the checkout is not on <branch>: nothing was committed`, then human_stop; no branch moved", async () => {
    const hook = atCommit("alpha", (cwd, s) => s.box.git(cwd)("checkout", "-q", "-b", "elsewhere"));
    await e2e({ shell: hook.shell }, async (s) => {
      hook.s = s;
      const r = await s.run();
      assert.ok(hook.done);
      const branch = s.g.created.find((c) => c.name === "slice-alpha")?.branch ?? "?";
      assert.equal(r.status, "human_stop", r.message);
      assert.ok(r.message.includes(`the checkout left branch ${branch} (attempt 0 failed with commit_failed: the checkout is not on ${branch}: nothing was committed)`), r.message);
      const wt = s.g.pathOf("slice-alpha") ?? "?";
      const snap = s.g.snapshots.findLast((x) => x.scope === "slice-alpha" && x.committed);
      assert.equal(s.box.git(wt)("rev-parse", "refs/heads/elsewhere"), snap?.head, "elsewhere was not reset");
      assert.equal(s.box.git(wt)("rev-parse", `refs/heads/${branch}`), snap?.head, "the slice's branch was not reset");
    });
  });

  test("HEAD no descendant of the base at the commit: commit_failed `HEAD is not a descendant of <base>: nothing was committed`, then human_stop; nothing reset", async () => {
    let orphan = "";
    const hook = atCommit("alpha", (cwd, s) => {
      orphan = s.box.sh('c=$(git commit-tree "HEAD^{tree}" -m orphan) && git reset -q --soft "$c" && echo "$c"', cwd).stdout.trim();
    });
    await e2e({ shell: hook.shell }, async (s) => {
      hook.s = s;
      const r = await s.run();
      assert.ok(hook.done && /^[0-9a-f]{40}$/.test(orphan), orphan);
      assert.equal(r.status, "human_stop", r.message);
      assert.ok(r.message.includes(`HEAD is not a descendant of ${s.launchHead} (attempt 0 failed with commit_failed: HEAD is not a descendant of ${s.launchHead}: nothing was committed)`), r.message);
      assert.equal(s.box.git(s.g.pathOf("slice-alpha") ?? "?")("rev-parse", "HEAD"), orphan, "nothing was reset");
    });
  });

  test("v0.2.1 review M1: a green turn that leaves the slice's branch (pew commits its work there): the checkout is read once more and the slice stops, human_stop; no fix agent works in that checkout, no ref is reset", async () => {
    await e2e({
      agent: (c, n, s) => {
        if (c.label !== "implement:alpha:0" || n !== 2) return undefined;
        s.box.git(c.cwd)("checkout", "-q", "-b", "elsewhere");
        writeAt(c.cwd, ["src/alpha.txt", "alpha ok\n"]);
        return { claimedPassed: false, summary: "wrote the code" };
      },
    }, async (s) => {
      const r = await s.run();
      const branch = s.g.created.find((c) => c.name === "slice-alpha")?.branch ?? "?";
      assert.equal(r.status, "human_stop", r.message);
      assert.equal(r.message, `checkout of slice alpha before attempt 1: the checkout left branch ${branch} (attempt 0 failed with out_of_scope: the checkout left branch ${branch})`);
      assert.equal(s.calls.some((c) => c.step === "fix"), false, "no fix agent ran");
      const snaps = s.g.snapshots.filter((x) => x.scope === "slice-alpha");
      assert.deepEqual(snaps.map((x) => [x.label, x.committed]), [["implement:alpha:0", true], ["implement:alpha:0", true]], "only the red and the green turn were snapshot");
      const wt = s.box.git(s.g.pathOf("slice-alpha") ?? "?");
      assert.equal(wt("rev-parse", "refs/heads/elsewhere"), snaps[1].head, "the green turn's work stays on elsewhere, untouched");
      assert.equal(wt("rev-parse", `refs/heads/${branch}`), snaps[0].head, "the slice's branch keeps the red turn's snapshot");
      assert.equal(wt("symbolic-ref", "HEAD"), "refs/heads/elsewhere");
      assertCallerUnchanged(s);
    });
  });

  test("v0.2.1 review M2: a pre-commit hook that changes the index (lint-staged style): commit_failed naming both trees, the commit undone (nothing kept); the fix's tree, the reviewed one, is committed exactly", async () => {
    let hooks = "";
    let hooked = false;
    const shell: GitCtxOptions["shell"] = (call) => {
      if (hooked || !call.command.includes("commit -q -m") || !call.command.includes("sdlc(add-a-context-flag/alpha)")) return;
      hooked = true;
      // the repository's hooks run in the slice commit; the sandbox's git turns them off with core.hooksPath=/dev/null (GIT_CONFIG_*_0)
      return { command: `export GIT_CONFIG_VALUE_0=${q(hooks)}; ${call.command}` };
    };
    await e2e({ shell }, async (s) => {
      hooks = join(s.box.base, "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'added by the hook' >>src/alpha.txt && git add src/alpha.txt\n");
      chmodSync(join(hooks, "pre-commit"), 0o755);
      const r = await s.run();
      assert.ok(hooked, "the hook ran in alpha's first commit");
      assert.equal(r.status, "completed", r.message);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 2], ["beta", 1]]);
      const reviewed = s.g.snapshots.find((x) => x.label === "pre_review:alpha:0:1");
      assert.ok(reviewed?.committed === true);
      const fix = s.calls.find((c) => c.step === "fix");
      assert.ok(fix !== undefined && fix.prompt.includes("commit_failed"), fix?.prompt);
      const m = /the commit's tree ([0-9a-f]{40}) is not the reviewed tree ([0-9a-f]{40}): a commit hook changed the committed tree; the commit was undone, nothing was kept/.exec(fix.prompt);
      assert.ok(m !== null, fix.prompt);
      assert.equal(m[2], treeOf(s, reviewed.head));
      assert.equal(s.git("show", `${m[1]}:src/alpha.txt`), "alpha ok\nadded by the hook", "the first tree named is the hook's");
      assert.ok(fix.prompt.includes("src/alpha.txt | 1 +"), `the detail shows what the hook changed:\n${fix.prompt}`);
      const fixSnap = s.g.snapshots.find((x) => x.label === "fix:alpha:1");
      assert.ok(fixSnap?.committed === true);
      assert.equal(s.git("rev-parse", `${fixSnap.head}^`), s.launchHead, "the hook's commit was undone before the fix ran");
      assert.equal(treeOf(s, `${FEATURE}~1`), treeOf(s, reviewed.head), "alpha's commit is the reviewed tree");
      assert.equal(s.git("show", `${FEATURE}~1:src/alpha.txt`), "alpha ok");
      assert.equal(s.git("rev-parse", `${FEATURE}~2`), s.launchHead);
      assertCallerUnchanged(s);
    });
  });
});

describe("v0.2.1 review M2: the slice commit on a real sh, the repository's pre-commit hook on", () => {
  test("a hook that stages an edit: exit 1, the refusal's line first (both trees), git's stat after it, the commit undone (HEAD and the branch at the base, the hook's tree in the index); a hook that changes nothing: the reviewed tree is committed on the base", async () => {
    const box = gitSandbox("sdlc-hook-");
    try {
      const git = box.git();
      const tmp = join(box.base, "tmp");
      const hooks = join(box.base, "hooks");
      mkdirSync(tmp);
      mkdirSync(hooks);
      git("init", "-q", "-b", "slice");
      writeAt(box.dir, ["a.txt", "a\n"]);
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      const base = git("rev-parse", "HEAD");
      writeAt(box.dir, ["a.txt", "reviewed\n"]);
      git("add", "-A");
      const tree = git("write-tree");
      git("commit", "-q", "-m", "pi-extensible-workflows runtime snapshot");
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'added by the hook' >>a.txt && git add a.txt\n");
      chmodSync(join(hooks, "pre-commit"), 0o755);
      // the sandbox's git turns hooks off with core.hooksPath=/dev/null (GIT_CONFIG_*_0); this commit runs them, as the user's git does
      const commit = () => box.exec(checkCmd(commitCmd("slice", base, tree, "sdlc(x/y): goal"), 10000).cmd, { env: { TMPDIR: tmp, GIT_CONFIG_VALUE_0: hooks } });
      const r = await commit();
      assert.equal(r.exitCode, 1, r.stdout + r.stderr);
      const hooked = git("write-tree");
      assert.notEqual(hooked, tree);
      const out = lines(`${r.stdout}${r.stderr}`.trim());
      assert.equal(out[0], `the commit's tree ${hooked} is not the reviewed tree ${tree}: a commit hook changed the committed tree; the commit was undone, nothing was kept`);
      assert.match(out[1], /^ a\.txt \| 1 \+$/);
      assert.equal(git("rev-parse", "HEAD"), base, "the commit was undone");
      assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/slice");
      assert.equal(git("show", ":a.txt"), "reviewed\nadded by the hook", "the hook's index is kept for the fix");
      // control: the same command with a hook that changes nothing commits exactly the reviewed tree
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n");
      writeAt(box.dir, ["a.txt", "reviewed\n"]);
      git("add", "-A");
      const ok = await commit();
      assert.equal(ok.exitCode, 0, ok.stdout + ok.stderr);
      assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
      assert.equal(git("rev-parse", "HEAD^"), base);
      assert.equal(git("log", "-1", "--format=%s"), "sdlc(x/y): goal");
    } finally {
      box.remove();
    }
  });
});

// --- the wrappers of commands.ts on a real sh ---

describe("the check wrapper on a real sh (§5.5)", () => {
  const sandbox = (): { box: GitSandbox; tmp: string } => {
    const box = gitSandbox("sdlc-wrap-");
    const tmp = join(box.base, "tmp");
    mkdirSync(tmp);
    return { box, tmp };
  };
  const leaked = (tmp: string): string[] => readdirSync(tmp);

  test("`printf %s <s>` prints s for random s: quotes, newlines, `$`, backticks, backslashes, unicode, leading dashes", async () => {
    const { box, tmp } = sandbox();
    try {
      const rng = new Rng(20261217);
      const parts = ["'", '"', "\\", "$", "`", "\n", " ", "\t", "\r", "%s", "%", "é", "✓", "😀", "-", "--", ";", "&", "|", "*", "?", "!", "#", "~", "(", ")", "$(touch pwned)", "`touch pwned`", "a", "Z", "0"];
      const fixed = ["", "'", "it's", "$(touch pwned)", "`touch pwned`", "a\nb\n", "-n", "--", "%s%d\\n", "\\n", "'; touch pwned; '"];
      const random = Array.from({ length: 60 }, () => Array.from({ length: rng.int(1, 24) }, () => rng.pick(parts)).join(""));
      for (const s of [...fixed, ...random]) {
        const r = await box.exec(checkCmd(`printf %s ${q(s)}`, 10000).cmd, { env: { TMPDIR: tmp } });
        assert.deepEqual([r.exitCode, r.stdout, r.stderr], [0, s, ""], JSON.stringify(s));
      }
      assert.equal(existsSync(join(box.dir, "pwned")), false, "no string ran as a command");
      assert.deepEqual(leaked(tmp), []);
    } finally {
      box.remove();
    }
  });

  test("its exit codes and detail: 0 pass, any other fail, `timeout` 124 → `timeout after 0.3 s`; the output is the last 64 KiB of stdout and stderr together", async () => {
    const { box, tmp } = sandbox();
    try {
      const run = (cmd: string, ms: number) => box.exec(checkCmd(cmd, ms).cmd, { env: { TMPDIR: tmp } });
      assert.equal((await run("exit 3", 5000)).exitCode, 3);
      assert.deepEqual(classifyCheck(await run("exit 3", 5000), 5000), { outcome: "fail" });
      const hung = await run("sleep 5", 300);
      assert.equal(hung.exitCode, 124);
      assert.deepEqual(classifyCheck(hung, 300), { outcome: "timeout", detail: "timeout after 0.3 s" });
      const loud = await run("head -c 100000 /dev/zero | tr '\\0' a; echo oops >&2", 10000);
      assert.equal(loud.stdout.length, CHECK_OUTPUT_BYTES);
      assert.ok(loud.stdout.endsWith("aaaoops\n") || loud.stdout.endsWith("oops\n"), "stderr is merged into the tail");
      assert.deepEqual(leaked(tmp), []);
    } finally {
      box.remove();
    }
  });

  /** A check that records its pid and sleeps; the wrapper is run through pew's shell, which is aborted once it has started. */
  async function cancelled(box: GitSandbox, tmp: string, wrapper: (cmd: string) => string): Promise<{ pid: number; err: unknown }> {
    const pidfile = join(box.base, "check.pid");
    const ac = new AbortController();
    const done = box.exec(wrapper(`echo $$ >${q(pidfile)}; exec sleep 60`), { signal: ac.signal, env: { TMPDIR: tmp } }).then(() => null, (e: unknown) => e);
    for (let i = 0; i < 250 && !(existsSync(pidfile) && readFileSync(pidfile, "utf8").trim() !== ""); i++) await new Promise((r) => setTimeout(r, 20));
    const pid = Number(readFileSync(pidfile, "utf8").trim());
    assert.ok(pid > 1, "the check started");
    ac.abort();
    return { pid, err: await done };
  }
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    try {
      return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); // a zombie is gone
    } catch {
      return false;
    }
  };
  const gone = async (pid: number): Promise<boolean> => {
    for (let i = 0; i < 250 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
    return !alive(pid);
  };

  test("pew's cancel TERMs the wrapper's group: the wrapper forwards it to `timeout`'s own group, the check's process is gone and its temp file removed", async () => {
    const { box, tmp } = sandbox();
    let pid = 0;
    try {
      const out = await cancelled(box, tmp, (cmd) => checkCmd(cmd, 120000).cmd);
      pid = out.pid;
      assert.equal((out.err as { code?: string }).code, "CANCELLED");
      assert.equal(await gone(pid), true, "the check really ended");
      // pew's exec rejects at the abort; the wrapper's trap removes the file only after `wait` returns
      for (let i = 0; i < 250 && leaked(tmp).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(leaked(tmp), [], "the temp file is removed");
    } finally {
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
      box.remove();
    }
  });

  test("control: the same check under a wrapper without the trap survives pew's group kill (the test can fail)", async () => {
    const { box, tmp } = sandbox();
    let pid = 0;
    try {
      const out = await cancelled(box, tmp, (cmd) => `f=$(mktemp) || exit 125; timeout -k 10 120 /bin/sh -c ${q(cmd)} >"$f" 2>&1 & p=$!; wait $p; rm -f "$f"`);
      pid = out.pid;
      assert.equal((out.err as { code?: string }).code, "CANCELLED");
      await new Promise((r) => setTimeout(r, 1500)); // past pew's own KILL of the wrapper's group
      assert.equal(alive(pid), true, "timeout's group was never signalled");
    } finally {
      if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
      box.remove();
    }
  });
});

describe("the user-check wrapper marks new files as intent-to-add (§5.5, v0.1.1)", () => {
  const sandbox = (): { box: GitSandbox; tmp: string; git: (...a: string[]) => string } => {
    const box = gitSandbox("sdlc-ita-");
    const tmp = join(box.base, "tmp");
    mkdirSync(tmp);
    const git = box.git();
    git("init", "-q", "-b", "main");
    writeFileSync(join(box.dir, "README.md"), "# a toy project\n");
    writeFileSync(join(box.dir, ".gitignore"), "*.log\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    return { box, tmp, git };
  };
  const run = (box: GitSandbox, tmp: string, cmd: string, wrapper: typeof checkCmd = userCheckCmd, ms = 10000, cwd?: string) =>
    box.exec(wrapper(cmd, ms).cmd, { env: { TMPDIR: tmp }, ...(cwd === undefined ? {} : { cwd }) });
  const nul = (text: string): string[] => text.split("\u0000").filter((x) => x !== "");
  const index = (box: GitSandbox): Buffer => readFileSync(join(box.dir, ".git", "index"));
  // names a shell, a pathspec or a quoting layer could mangle
  const NAMES = [
    "plain.txt", "dir/sub/deep.txt", "with space.txt", "new\nline.txt", "glob*[1]?.txt", "q'uote\".txt", "-dash.txt", "ünï.txt",
    "back\\slash.txt", ":(top)magic.txt", "$(touch pwned).txt", "tab\there.txt",
  ];

  test("the check sees every untracked file in the index (the Nix view), whatever its name; control: not under checkCmd", async () => {
    const { box, tmp } = sandbox();
    try {
      for (const n of NAMES) writeAt(box.dir, [n, "x\n"]);
      const before = nul((await run(box, tmp, "git ls-files -z", checkCmd)).stdout);
      assert.deepEqual(before.sort(), [".gitignore", "README.md"], "control: the plain wrapper leaves the new files out of the index");
      const seen = await run(box, tmp, "git ls-files -z");
      assert.equal(seen.exitCode, 0, seen.stderr);
      assert.deepEqual(nul(seen.stdout).sort(), [".gitignore", "README.md", ...NAMES].sort());
      assert.equal(existsSync(join(box.dir, "pwned")), false, "no name ran as a command");
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      box.remove();
    }
  });

  test("a flake-like check (only what git lists) fails on a new file under checkCmd and passes under userCheckCmd", async () => {
    const { box, tmp } = sandbox();
    try {
      writeAt(box.dir, ["test/new.sh", "grep -q ok data.txt\n"]);
      writeAt(box.dir, ["data.txt", "ok\n"]);
      const cmd = flakeLike("test -f test/new.sh && sh test/new.sh");
      assert.equal((await run(box, tmp, cmd, checkCmd)).exitCode, 1, "control: invisible without the marking");
      assert.equal((await run(box, tmp, cmd)).exitCode, 0);
      // the marking shows the work tree's content, not a stale one: a later change of a file is what the next check sees
      writeAt(box.dir, ["data.txt", "changed\n"]);
      assert.equal((await run(box, tmp, cmd)).exitCode, 1);
    } finally {
      box.remove();
    }
  });

  test("ignored files stay out, a tracked file's change is not staged, and a tree with nothing new leaves the index byte for byte as it was", async () => {
    const { box, tmp, git } = sandbox();
    try {
      writeAt(box.dir, ["debug.log", "ignored\n"]);
      writeAt(box.dir, ["README.md", "# changed\n"]);
      const clean = index(box);
      const r = await run(box, tmp, "git ls-files -z");
      assert.deepEqual(nul(r.stdout).sort(), [".gitignore", "README.md"]);
      assert.equal(r.stderr, "", "nothing to mark, nothing said (no empty git add)");
      assert.ok(index(box).equals(clean), "the index was not written");
      writeAt(box.dir, ["new.txt", "n\n"]);
      const marked = await run(box, tmp, "git ls-files -z");
      assert.deepEqual(nul(marked.stdout).sort(), [".gitignore", "README.md", "new.txt"]);
      assert.equal(git("diff", "--cached", "--name-only"), "", "nothing is staged: the marking records the path only");
      assert.deepEqual(lines(box.sh("git status --porcelain").stdout.trimEnd()).sort(), [" A new.txt", " M README.md"]);
    } finally {
      box.remove();
    }
  });

  test("the check's own result is as checkCmd's: its exit code, its output, 124 and `timeout after` from the bound; no temp file left", async () => {
    const { box, tmp } = sandbox();
    try {
      writeAt(box.dir, ["new.txt", "n\n"]);
      const failing = await run(box, tmp, "echo out; echo err >&2; exit 3", userCheckCmd, 5000);
      assert.deepEqual([failing.exitCode, failing.stdout, failing.stderr], [3, "out\nerr\n", ""]);
      assert.deepEqual(classifyCheck(failing, 5000), { outcome: "fail" });
      assert.equal((await run(box, tmp, "exit 0")).exitCode, 0);
      const hung = await run(box, tmp, "sleep 5", userCheckCmd, 300);
      assert.deepEqual(classifyCheck(hung, 300), { outcome: "timeout", detail: "timeout after 0.3 s" });
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      box.remove();
    }
  });

  test("F2: a cancel during the marking leaks no temp file", async () => {
    const { box, tmp } = sandbox();
    try {
      writeAt(box.dir, ["new.txt", "n\n"]);
      // a `git` that hangs stands in for a slow listing on a large tree
      const bin = join(box.base, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
      const ac = new AbortController();
      const done = box
        .exec(userCheckCmd("true", 120000).cmd, { signal: ac.signal, env: { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH ?? ""}` } })
        .then(() => null, (e: unknown) => e);
      for (let i = 0; i < 250 && readdirSync(tmp).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(readdirSync(tmp).length, 1, "the temp file exists while the marking runs");
      ac.abort();
      assert.equal(((await done) as { code?: string }).code, "CANCELLED");
      for (let i = 0; i < 250 && readdirSync(tmp).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(readdirSync(tmp), [], "the temp file is removed");
    } finally {
      box.remove();
    }
  });

  test("a marking that cannot be done is exit 125 with a line on stderr and the check never runs: `error`, never a `fail` or a red", async () => {
    const { box, tmp } = sandbox();
    try {
      writeAt(box.dir, ["new.txt", "n\n"]);
      writeFileSync(join(box.dir, ".git", "index.lock"), ""); // another git process holds the index
      const locked = await run(box, tmp, "touch ran");
      assert.equal(locked.exitCode, 125);
      assert.match(locked.stderr, /sdlc: marking new files \(git add -N\) failed/);
      assert.equal(existsSync(join(box.dir, "ran")), false, "the check did not run");
      assert.deepEqual(classifyCheck(locked, 10000), { outcome: "error", detail: "check could not run (exit 125)" });
      // not a repository at all: the listing itself fails, the same way
      const bare = join(box.base, "bare");
      mkdirSync(bare);
      const none = await run(box, tmp, "touch ran", userCheckCmd, 10000, bare);
      assert.equal(none.exitCode, 125);
      assert.equal(existsSync(join(bare, "ran")), false);
      assert.deepEqual(readdirSync(tmp), [], "no temp file left on either path");
    } finally {
      box.remove();
    }
  });

  describe("what the machine does with a marked file afterwards, on real git", () => {
    const mark = async (box: GitSandbox, tmp: string): Promise<void> => {
      assert.equal((await run(box, tmp, "true")).exitCode, 0);
    };
    const statusPaths = (box: GitSandbox): string[] => parseStatus(box.sh(STATUS_CMD).stdout) ?? ["<not porcelain>"];

    test("the scope gate's read lists the marked path as the untracked one: same paths, status ` A` instead of ??", async () => {
      const { box, tmp } = sandbox();
      try {
        for (const n of NAMES) writeAt(box.dir, [n, "x\n"]);
        const untracked = box.sh(STATUS_CMD).stdout;
        assert.ok(nul(untracked).every((e) => e.startsWith("?? ")));
        await mark(box, tmp);
        const marked = box.sh(STATUS_CMD).stdout;
        assert.ok(nul(marked).every((e) => e.startsWith(" A ")), marked);
        assert.deepEqual(parseStatus(marked)?.sort(), parseStatus(untracked)?.sort());
        // the file deleted again: the path is still listed (` D`), as a changed path of the attempt
        rmSync(join(box.dir, "plain.txt"));
        assert.ok(statusPaths(box).includes("plain.txt"));
        assert.ok(nul(box.sh(STATUS_CMD).stdout).includes(" D plain.txt"));
      } finally {
        box.remove();
      }
    });

    test("the staged diff read (git add -A) takes the marked files in whole and drops one that is gone; the commit then holds them", async () => {
      const { box, tmp, git } = sandbox();
      try {
        writeAt(box.dir, ["src/a.txt", "alpha\n"]);
        writeAt(box.dir, ["src/gone.txt", "scratch\n"]);
        await mark(box, tmp);
        rmSync(join(box.dir, "src", "gone.txt"));
        const diff = box.sh("git add -A && git diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv");
        assert.equal(diff.status, 0, diff.stderr);
        assert.match(diff.stdout, /^diff --git a\/src\/a\.txt b\/src\/a\.txt\nnew file mode 100644\n/m);
        assert.match(diff.stdout, /^\+alpha$/m);
        assert.equal(diff.stdout.includes("gone.txt"), false);
        git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "slice");
        assert.equal(git("show", "HEAD:src/a.txt"), "alpha");
        assert.deepEqual(lines(git("ls-tree", "-r", "--name-only", "HEAD")), [".gitignore", "README.md", "src/a.txt"]);
        assert.equal(git("status", "--porcelain"), "");
      } finally {
        box.remove();
      }
    });

    test("an implementer's commit over marked files is folded back by the machine's soft reset: the files are staged, the paths the same", async () => {
      const { box, tmp, git } = sandbox();
      try {
        const base = git("rev-parse", "HEAD");
        writeAt(box.dir, ["test/a.sh", "t\n"]);
        await mark(box, tmp);
        writeAt(box.dir, ["src/a.txt", "alpha\n"]); // the green turn adds a file and commits all (against its instructions)
        git("add", "-A");
        git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "implementer");
        assert.equal(box.sh(`git reset -q --soft '${base}'`).status, 0);
        assert.deepEqual(statusPaths(box).sort(), ["src/a.txt", "test/a.sh"]);
        assert.deepEqual(lines(git("diff", "--cached", "--name-only")).sort(), ["src/a.txt", "test/a.sh"]);
      } finally {
        box.remove();
      }
    });

    test("the red-first reset and the cleanup's discard (git reset --hard <base> && git clean -fdq) drop the marked files with their entries", async () => {
      const { box, tmp, git } = sandbox();
      try {
        const base = git("rev-parse", "HEAD");
        writeAt(box.dir, ["test/a.sh", "t\n"]);
        writeAt(box.dir, ["src/gone.txt", "g\n"]);
        await mark(box, tmp);
        rmSync(join(box.dir, "src", "gone.txt"));
        writeAt(box.dir, ["README.md", "# edited\n"]);
        const reset = box.sh(`git reset -q --hard '${base}' && git clean -fdq`);
        assert.equal(reset.status, 0, reset.stderr);
        assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
        assert.deepEqual(lines(git("ls-files")), [".gitignore", "README.md"]);
        assert.equal(existsSync(join(box.dir, "test", "a.sh")), false);
        assert.equal(existsSync(join(box.dir, "src")), false);
      } finally {
        box.remove();
      }
    });
  });
});

describe("the read wrapper on a real sh (§5.5, M1.10a review F12)", () => {
  const sandbox = (): { box: GitSandbox; tmp: string } => {
    const box = gitSandbox("sdlc-read-");
    const tmp = join(box.base, "tmp");
    mkdirSync(tmp);
    return { box, tmp };
  };
  const bytes = (n: number): string => `head -c ${n} /dev/zero | tr '\\0' x`;

  test("stdout up to READ_CAP (1048576 bytes) is printed, one byte more is exit 125; the command's own 125 is 1; a failing command's stdout is dropped", async () => {
    const { box, tmp } = sandbox();
    try {
      const run = (cmd: string, env: Record<string, string> = {}) => box.exec(readCmd(cmd).cmd, { env: { TMPDIR: tmp, ...env } });
      assert.equal(READ_CAP, 1048576);
      const exact = await run(bytes(READ_CAP));
      assert.deepEqual([exact.exitCode, exact.stdout.length], [0, READ_CAP]);
      const over = await run(bytes(READ_CAP + 1));
      assert.deepEqual([over.exitCode, over.stdout], [125, ""]);
      assert.equal((await run("exit 125")).exitCode, 1, "125 is the wrapper's: the command's own becomes 1");
      const failing = await run("echo partial; echo why >&2; exit 3");
      assert.deepEqual([failing.exitCode, failing.stdout, failing.stderr], [3, "", "why\n"]);
      const ok = await run("echo fine; echo note >&2");
      assert.deepEqual([ok.exitCode, ok.stdout, ok.stderr], [0, "fine\n", "note\n"]);
      assert.deepEqual(readdirSync(tmp), [], "both temp files are removed on every exit");
    } finally {
      box.remove();
    }
  });

  test("only the last 8 KiB of stderr reach pew; a chatty read stays far below pew's 10 MB limit (125) while the bare command breaks it (RPC_LIMIT_EXCEEDED)", async () => {
    const { box, tmp } = sandbox();
    try {
      const noisy = await box.exec(readCmd("i=0; while [ $i -lt 600 ]; do echo \"line $i of a noisy tool: xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\" >&2; i=$((i+1)); done; echo done").cmd, { env: { TMPDIR: tmp } });
      assert.equal(noisy.exitCode, 0);
      assert.equal(noisy.stdout, "done\n");
      assert.equal(noisy.stderr.length, READ_STDERR_BYTES);
      assert.ok(noisy.stderr.trimEnd().endsWith("line 599 of a noisy tool: xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"));
      const wrapped = await box.exec(readCmd(bytes(12 * 1024 * 1024)).cmd, { env: { TMPDIR: tmp } });
      assert.deepEqual([wrapped.exitCode, wrapped.stdout], [125, ""]);
      await assert.rejects(box.exec(bytes(12 * 1024 * 1024)), (e: unknown) => (e as { code?: string }).code === "RPC_LIMIT_EXCEEDED");
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      box.remove();
    }
  });

  test("`wc` or `cat` failing inside the wrapper is exit 126, never a silent empty read", async () => {
    const { box, tmp } = sandbox();
    try {
      for (const tool of ["wc", "cat"]) {
        const bin = join(box.base, `bin-${tool}`);
        mkdirSync(bin);
        writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n");
        chmodSync(join(bin, tool), 0o755);
        const r = await box.exec(readCmd("echo hi").cmd, { env: { TMPDIR: tmp, PATH: `${bin}:${process.env.PATH ?? ""}` } });
        assert.equal(r.exitCode, 126, tool);
      }
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      box.remove();
    }
  });

  test("a read that hangs: pew's timer ends it as SHELL_FAILED, its group is killed (the wrapper's TERM trap removes both temp files, 143); a cancel is CANCELLED alike", async () => {
    const { box, tmp } = sandbox();
    try {
      const wrapper = readCmd("echo started; exec sleep 60").cmd;
      const t0 = Date.now();
      await assert.rejects(box.exec(wrapper, { timeoutMs: 300, env: { TMPDIR: tmp } }), (e: unknown) => {
        assert.equal((e as { code?: string }).code, "SHELL_FAILED");
        assert.equal((e as Error).message, "Shell command timed out after 300ms");
        return true;
      });
      assert.ok(Date.now() - t0 < 5000);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      await assert.rejects(box.exec(wrapper, { signal: ac.signal, env: { TMPDIR: tmp } }), (e: unknown) => (e as { code?: string }).code === "CANCELLED");
      for (let i = 0; i < 100 && readdirSync(tmp).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(readdirSync(tmp), [], "the temp files of a killed read are removed");
    } finally {
      box.remove();
    }
  });
});

describe("F3: the wrapper of a witness command on a real sh", () => {
  test("a command that hangs is an exit code well before pew's timer, so pew records it: its group is ended, nothing is printed, no temp file stays", async () => {
    const box = gitSandbox("sdlc-bound-");
    try {
      const tmp = join(box.base, "tmp");
      mkdirSync(tmp);
      const late = join(box.base, "late");
      const run = (cmd: string, ms = 60000) => {
        const bounded = boundedReadCmd(cmd, ms);
        // the KILL after 10 s comes sooner, for the test's sake only
        return box.exec(bounded.cmd.replace("timeout -k 10 ", "timeout -k 0.3 "), { timeoutMs: bounded.timeoutMs, env: { TMPDIR: tmp } });
      };
      const hung = await run(`echo '{}'; echo why >&2; (sleep 1.5; : >${q(late)}) & sleep 60`, 300);
      assert.deepEqual(hung, { exitCode: 124, stdout: "", stderr: "why\n" });
      const stubborn = await run("trap '' TERM; echo '{}'; while :; do sleep 0.05; done", 300);
      assert.deepEqual([stubborn.exitCode, stubborn.stdout], [137, ""]);
      await new Promise((r) => setTimeout(r, 1500));
      assert.ok(!existsSync(late), "what the command had started has ended with it");

      const cases: [string, number, string][] = [
        ["echo '{}'", 0, "{}\n"], ["echo '{}'; exit 124", 124, ""], ["echo '{}'; exit 125", 1, ""], ["echo '{}'; exit 3", 3, ""],
        ["head -c 1048577 /dev/zero", 125, ""], ["cat", 0, ""],
      ];
      for (const [cmd, exitCode, stdout] of cases) {
        const r = await run(cmd);
        assert.deepEqual([r.exitCode, r.stdout], [exitCode, stdout], cmd);
      }
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      box.remove();
    }
  });
});

// A cancel is one TERM to the wrapper's group, and it can arrive between any two steps of the wrapper. Each window is held open
// (a stand-in on the PATH that waits for the test, or the shell's own trace), never hit by luck.
const NEEDS_PROC = { skip: existsSync("/proc/self/cwd") ? false : "reads /proc" };
describe("a cancel at any moment of a wrapper leaves no temp file and no running check (§5.5)", NEEDS_PROC, () => {
  const PATH = process.env.PATH ?? "";
  type Wrapper = (cmd: string) => string;
  const check: Wrapper = (cmd) => checkCmd(cmd, 120000).cmd;
  const userCheck: Wrapper = (cmd) => userCheckCmd(cmd, 120000).cmd;
  const read: Wrapper = (cmd) => readCmd(cmd).cmd;
  const boundedRead: Wrapper = (cmd) => boundedReadCmd(cmd, 120000).cmd;

  interface Held {
    box: GitSandbox;
    tmp: string;
    /** The directory of the stand-ins, first on the wrapper's PATH in `cancelWhile`. */
    bin: string;
    /** A stand-in's loop until the test has cancelled. */
    hold: string;
    held: string;
  }
  const sandbox = (): Held => {
    const box = gitSandbox("sdlc-cancel-");
    const at = (name: string): string => join(box.base, name);
    mkdirSync(at("tmp"));
    mkdirSync(at("bin"));
    box.git()("init", "-q", "-b", "main");
    return { box, tmp: at("tmp"), bin: at("bin"), held: at("held"), hold: `: >${q(at("held"))}; until [ -e ${q(at("cancelled"))} ]; do sleep 0.01; done` };
  };
  /** The live processes a wrapper started, whatever their group: they run in the sandbox's directory (their environment would
   * tell it too, but reads as empty during an exec). */
  const running = (box: GitSandbox): number[] => {
    const dir = realpathSync(box.dir);
    return readdirSync("/proc").map(Number).filter((pid) => {
      try {
        return pid > 0 && readlinkSync(`/proc/${pid}/cwd`) === dir;
      } catch {
        return false; // ended meanwhile, or another user's
      }
    });
  };
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 250 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
  };
  /** What is left once the wrapper's processes have had time to end: none in two scans, since one scan misses a process that
   * is forked during it by one that then ends. */
  const left = async ({ box, tmp }: Held): Promise<{ files: number; processes: number }> => {
    let processes = 0;
    let clear = 0;
    await until(() => {
      processes = running(box).length;
      clear = processes === 0 ? clear + 1 : 0;
      return clear === 2;
    });
    return { files: readdirSync(tmp).length, processes };
  };
  const sweep = ({ box, tmp }: Held): void => {
    for (const pid of running(box)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ended meanwhile
      }
    }
    for (const f of readdirSync(tmp)) rmSync(join(tmp, f));
  };
  const NOTHING = { files: 0, processes: 0 };

  /** Runs a hanging command under `wrapper` with `tool` replaced by `script`, cancels it while the script holds, then lets the script go on. */
  const cancelWhile = async (wrapper: Wrapper, tool: string, script: (s: Held) => string): Promise<{ files: number; processes: number }> => {
    const s = sandbox();
    try {
      writeAt(s.box.dir, ["new.txt", "n\n"]);
      writeFileSync(join(s.bin, tool), `#!/bin/sh\n${script(s)}\n`, { mode: 0o755 });
      const ac = new AbortController();
      const done = s.box.exec(wrapper("exec sleep 60"), { signal: ac.signal, env: { TMPDIR: s.tmp, PATH: `${s.bin}:${PATH}` } }).then(() => null, (e: unknown) => e);
      await until(() => existsSync(s.held));
      assert.ok(existsSync(s.held), `${tool} is held`);
      assert.ok(running(s.box).length > 0, "control: the wrapper's processes are seen");
      ac.abort(); // the TERM is sent when this returns
      writeFileSync(join(s.box.base, "cancelled"), "");
      assert.equal(((await done) as { code?: string }).code, "CANCELLED");
      return await left(s);
    } finally {
      sweep(s);
      s.box.remove();
    }
  };

  for (const [name, wrapper, nth] of [["checkCmd", check, 1], ["userCheckCmd", userCheck, 1], ["readCmd, first file", read, 1], ["readCmd, second file", read, 2], ["boundedReadCmd, first file", boundedRead, 1], ["boundedReadCmd, second file", boundedRead, 2]] as const) {
    test(`${name}: a cancel while mktemp has made the file and not yet printed its name`, async () => {
      const made = await cancelWhile(wrapper, "mktemp", ({ tmp, hold }) =>
        `f=$(PATH=${q(PATH)} mktemp) || exit\nif [ "$(ls ${q(tmp)} | wc -l)" -eq ${nth} ]; then ${hold}; fi\necho "$f"`);
      assert.deepEqual(made, NOTHING);
    });
  }

  for (const [name, wrapper] of [["checkCmd", check], ["userCheckCmd", userCheck], ["boundedReadCmd", boundedRead]] as const) {
    // ignoring the TERM: a forked child that has not reset the wrapper's trap yet misses the signal (dash)
    test(`${name}: a cancel that the check's process misses, before \`timeout\` has made its own group`, async () => {
      const missed = await cancelWhile(wrapper, "timeout", ({ hold }) => `trap '' TERM\n${hold}\nPATH=${q(PATH)} exec timeout "$@"`);
      assert.deepEqual(missed, NOTHING);
    });
  }

  // bash expands PS4 before each step it traces: a PS4 that sends the TERM puts it exactly between two steps
  for (const [name, wrapper] of [["checkCmd", check], ["userCheckCmd", userCheck], ["readCmd", read], ["boundedReadCmd", boundedRead]] as const) {
    test(`${name}: a TERM before each step of the wrapper in turn`, async (t) => {
      const s = sandbox();
      try {
        const [count, up] = [join(s.box.base, "count"), join(s.box.base, "up")];
        /** Runs `cmd` with the TERM sent before step `k` of the wrapper's own shell (0: never), once a check in the background
         * (`$!`) is up; the steps it traced. */
        const termBefore = async (k: number, cmd: string): Promise<string[]> => {
          writeAt(s.box.dir, [`new-${cmd}-${k}.txt`, "n\n"]);
          writeFileSync(count, "");
          rmSync(up, { force: true });
          const term = `[ -z "$!" ] || until [ -e ${q(up)} ]; do sleep 0.01; done; kill -TERM 0`;
          const PS4 = `$([ "$PPID" = ${process.pid} ] && [ "$BASH_SUBSHELL" = 1 ] && { echo '#step'; echo >>${q(count)}; [ "$(wc -l <${q(count)})" -ne ${k} ] || { ${term}; }; })+ `;
          const r = await s.box.exec(wrapper(`: >${q(up)}; ${cmd}`), { env: { TMPDIR: s.tmp, SHELLOPTS: "xtrace", PS4 } });
          return [...r.stderr.matchAll(/^#step\+ (.*)/gm)].map((m) => m[1].replaceAll(/\/\S*\/tmp\/[^\s']+/g, "FILE"));
        };
        const steps = await termBefore(0, "exit 0");
        if (steps.length === 0) return t.skip("/bin/sh does not trace by SHELLOPTS and PS4");
        // a check that hangs shows an orphan, up to the step that waits for it; one that ends at once lets the TERM reach the steps after it
        const waits = steps.findIndex((step) => step.startsWith("wait ")) + 1;
        assert.equal(waits > 0, wrapper !== read, "a check is waited for");
        const leaks: string[] = [];
        for (const [cmd, last] of [["exec sleep 60", waits], ["exit 0", steps.length]] as const) {
          for (let k = 1; k <= last; k++) {
            await termBefore(k, cmd);
            assert.ok(readFileSync(count, "utf8").length >= k, `step ${k} was reached`);
            const after = await left(s);
            if (after.files + after.processes > 0) leaks.push(`${after.files} files, ${after.processes} processes: ${cmd}, before ${steps[k - 1]}`);
            sweep(s);
          }
        }
        assert.deepEqual(leaks, []);
      } finally {
        sweep(s);
        s.box.remove();
      }
    });
  }
});

// --- M6.31: the guardian, the ledger and the adjustment slice on a real repository (spec §5.6, §9, §15; AC16, AC17) ---

const ALPHA_IMPL = "implement:alpha:0";
/** An implementer's turn ending on one blocking `gap` question. */
const asks = (summary = "asking before going on"): unknown => ({
  claimedPassed: false, summary,
  questions: [{ id: "unit", blocking: true, kind: "gap", question: "Seconds or milliseconds?", evidence: "", proposedDefault: "seconds" }],
});
/** What a slice's own worker answers on its `nth` call of `label`, or nothing for the script's default. */
const at = (label: string, nth: number, answer: (c: AgentCall, s: Scenario) => unknown) => (c: AgentCall, n: number, s: Scenario): unknown =>
  c.label === label && n === nth ? answer(c, s) : undefined;
const launchDirOf = (s: Scenario): string => join(s.agentDir, "pi-sdlc", "launch", s.input.nonce);
const ledgerOf = (dir: string): { entries: { qid: string; decision: string; scopeDelta: unknown[]; route: string }[] } =>
  JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
const ARTIFACTS = (c: SdlcConfig): void => {
  c.artifacts.commit = true;
};
const SLUG = "add-a-context-flag";

describe("M6.31: a blocking gap at green (spec §5.6 Blocking, §9; AC16)", () => {
  test("alpha asks in its green turn: the guardian answers outside every scope, the answer goes to the same handle in the same worktree path, the slice is accepted, ledger.{json,md} are in the launch dir and the archive", async () => {
    await e2e({ archive: true, agent: at(ALPHA_IMPL, 2, () => asks()) }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assertStrict(r);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 1], ["beta", 1]]);

      // red, the asking green turn, the answer: one handle, one worktree path, three sends
      const turns = s.calls.filter((c) => c.label === ALPHA_IMPL);
      assert.equal(turns.length, 3);
      const path = s.g.pathOf("slice-alpha");
      assert.ok(path !== undefined);
      for (const t of turns) {
        assert.equal(t.cwd, path);
        assert.equal(t.scope, "slice-alpha");
        assert.ok(t.handle !== null);
      }
      assert.equal(new Set(turns.map((t) => t.handle)).size, 1, "one session handle for the attempt");
      assert.ok(turns[2].prompt.startsWith("Answers to your questions:"), turns[2].prompt);
      assert.ok(turns[1].entry < turns[2].entry, "the answer re-enters the scope after the consult left it");
      assert.equal(s.g.entries[turns[1].entry - 1], "slice-alpha");
      assert.equal(s.g.entries[turns[2].entry - 1], "slice-alpha");
      assert.equal(s.g.created.filter((c) => c.name === "slice-alpha").length, 1, "alpha's worktree was made once");

      // the guardian: one consult, outside every scope, in the caller's directory, on a handle of its own
      const guardian = s.calls.filter((c) => c.step === "guardian");
      assert.equal(guardian.length, 1);
      assert.equal(guardian[0].scope, null);
      assert.equal(guardian[0].entry, 0);
      assert.equal(guardian[0].cwd, s.repo);
      assert.ok(guardian[0].handle !== null && guardian[0].handle !== turns[0].handle);
      // P4: the guardian child's tool list is the read class (the hook that applies it is not in this layer; hook.test.ts pins it per step)
      const tools = stepTools("guardian");
      for (const t of ["read", "grep", "find", "ls"]) assert.ok(tools.includes(t), `the guardian's tools: ${tools.join(",")}`);
      assert.equal(tools.includes("edit") || tools.includes("write") || tools.includes("bash") || tools.includes("*"), false, "read-only");
      assert.deepEqual(s.g.log.flatMap((l) => (l.op === "agent" && l.step === "guardian" ? [l.scope] : [])), [null]);
      const agents = s.g.log.flatMap((l) => (l.op === "agent" ? [l.step === "guardian" ? "guardian" : l.label] : []));
      const ask = agents.indexOf(ALPHA_IMPL, agents.indexOf(ALPHA_IMPL) + 1);
      assert.deepEqual(agents.slice(ask, ask + 3), [ALPHA_IMPL, "guardian", ALPHA_IMPL], "the asking send, the guardian, the answer");

      // the ledger: in the launch dir, and kept in the archive
      const dir = launchDirOf(s);
      assert.deepEqual(ledgerOf(dir).entries.map((e) => [e.qid, e.decision]), [["q1", "answered"]]);
      assert.ok(readFileSync(join(dir, "ledger.md"), "utf8").includes("q1"));
      assert.ok(r.archive !== null);
      assert.deepEqual(readdirSync(r.archive).sort(), ["design.md", "evidence", "ledger.json", "ledger.md", "overview.md", "plan.md", "report.md"]);
      assert.equal(readFileSync(join(r.archive, "ledger.json"), "utf8"), readFileSync(join(dir, "ledger.json"), "utf8"));
      assert.ok(readdirSync(join(r.archive, "evidence")).some((f) => f.startsWith("guardian")), readdirSync(join(r.archive, "evidence")).join(","));
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assertCallerUnchanged(s);
    });
  });
});

const NO_FLAGS = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
const EXTRA = "src/extra.txt";

describe("M6.31: an S2 scope ruling (spec §5.6 Applying, §9; AC16)", () => {
  test("needsScope with one added path: the scope gate accepts the extra file, the cleanup may edit it, and ledger.md joins the artifacts commit (four files, one subject)", async () => {
    await e2e({
      cfg: ARTIFACTS,
      guardian: (_c, ids) => ({ rulings: ids.map((id) => s1Ruling(id, { shiftTier: 2, flags: { ...NO_FLAGS, needsScope: true }, addPaths: [{ path: EXTRA, role: "file" }] })) }),
      agent: (c, n) => {
        if (c.label === ALPHA_IMPL && n === 2) return asks();
        if (c.label === ALPHA_IMPL && n === 3) writeAt(c.cwd, [EXTRA, "extra\n"]); // the default turn writes alpha's own file besides
        if (c.step === "cleanup") {
          assert.ok(c.prompt.includes(EXTRA), "the cleanup's union names the added path");
          writeAt(c.cwd, [EXTRA, "extra, tidied\n"]);
          return "Tidied the extra file.";
        }
        return undefined;
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assertStrict(r);
      assert.equal(r.cleanup, "committed");
      assert.deepEqual(ledgerOf(launchDirOf(s)).entries.map((e) => [e.qid, e.decision, e.scopeDelta.length]), [["q1", "answered", 1]]);

      // alpha's commit holds the extra path (the scope gate read it as inside), the cleanup's commit its tidied text
      assert.equal(s.git("show", `${FEATURE}~3:${EXTRA}`), "extra");
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 1], ["beta", 1]]);
      assert.equal(s.git("show", `${FEATURE}:${EXTRA}`), "extra, tidied");

      // the stack: alpha, beta, the cleanup, then the artifacts with the ledger
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [
        `sdlc(${SLUG}/alpha): Do alpha`,
        `sdlc(${SLUG}/beta): Do beta`,
        `sdlc(${SLUG}): cleanup`,
        `sdlc(${SLUG}): overview, design, plan and ledger`,
      ]);
      assert.deepEqual(lines(s.git("show", "--name-only", "--format=", FEATURE)), ["design.md", "ledger.md", "overview.md", "plan.md"].map((n) => `docs/sdlc/${SLUG}/${n}`), "git lists the four paths sorted");
      assert.equal(s.git("show", `${FEATURE}:docs/sdlc/${SLUG}/ledger.md`), readFileSync(join(launchDirOf(s), "ledger.md"), "utf8").trimEnd());
      // the added path joined alpha as a file, not a test (extendSlice keeps the ruling's role)
      const alphaPlan = s.git("show", `${FEATURE}:docs/sdlc/${SLUG}/plan.md`).split("## Slice beta")[0].split("## Slice alpha")[1] ?? "";
      const planLine = (k: string): string[] => alphaPlan.split("\n").filter((l) => l.startsWith(`- ${k}: `));
      assert.equal(planLine("files").length, 1, alphaPlan);
      assert.ok(planLine("files")[0].split(": ")[1].split(", ").includes(`\`${EXTRA}\``), alphaPlan);
      assert.ok(!planLine("tests").some((l) => l.split(": ")[1].split(", ").includes(`\`${EXTRA}\``)), alphaPlan);
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assertCallerUnchanged(s);
    });
  });
});

const escalate = (_c: AgentCall, ids: string[]): unknown => ({ rulings: ids.map((id) => s1Ruling(id, { escalate: true, escalateReason: "the owner named this file" })) });

const BETA_IMPL = "implement:beta:0";
const PARTIAL = `sdlc/${SLUG}-partial`;

describe("M6.31: an owner-routed ruling (spec §5.6 Owner channel, §9; AC16)", () => {
  test("the owner says No at beta's question: `human_stop` naming the proposal in the launch dir, the partial branch at alpha's tip on the launch HEAD, the worktrees kept, the ledger written", async () => {
    await e2e({ guardian: escalate, agent: at(BETA_IMPL, 2, () => asks()) }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "human_stop", r.message);
      assertStrict(r);
      const dir = launchDirOf(s);
      assert.equal(r.proposal, join(dir, "proposals", "q1.md"));
      assert.ok(readFileSync(r.proposal, "utf8").includes("Seconds or milliseconds?"));
      assert.equal(r.message, "shift proposal q1 rejected: Seconds or milliseconds?");
      assert.deepEqual(s.g.log.flatMap((l) => (l.op === "checkpoint" ? [l.name] : [])).slice(-1), ["sdlc-shift-q1"]);
      assert.equal(r.ledger, join(dir, "ledger.md"));
      assert.deepEqual(ledgerOf(dir).entries.map((e) => [e.qid, e.route]), [["q1", "owner"]]);

      // the partial branch holds the accepted slice alone: alpha's commit on the launch HEAD, no beta file
      assert.equal(r.partialBranch, PARTIAL);
      assert.equal(r.featureBranch, null);
      assert.deepEqual(r.slices.map((x) => x.id), ["alpha"]);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${PARTIAL}`)), [`sdlc(${SLUG}/alpha): Do alpha`]);
      assert.equal(s.git("show", `${PARTIAL}:src/alpha.txt`), "alpha ok");
      assert.equal(s.box.sh(`git cat-file -e ${PARTIAL}:src/beta.txt`, s.repo).status !== 0, true);
      // a stop keeps the worktrees for the owner; the caller is as launched
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"]);
      for (const w of r.worktrees) assert.equal(existsSync(w.path), true, w.path);
      assert.deepEqual(worktreePaths(s.git).slice(1).sort(), r.worktrees.map((w) => w.path).sort());
      assertCallerUnchanged(s);
    });
  });

  test("the owner says Yes: the run goes on and completes, and the archive holds the proposal beside the ledger (`proposals/*.md` are archived through the adapter)", async () => {
    await e2e({ archive: true, guardian: escalate, checkpoint: (n) => n === "sdlc-approve-design" || n === "sdlc-shift-q1", agent: at(ALPHA_IMPL, 2, () => asks()) }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assertStrict(r);
      const dir = launchDirOf(s);
      assert.ok(r.archive !== null);
      assert.equal(r.archive, join(s.box.base, "archive", `${s.input.slug}-r1`));
      assert.deepEqual(readdirSync(r.archive).sort(), ["design.md", "evidence", "ledger.json", "ledger.md", "overview.md", "plan.md", "proposals", "report.md"]);
      assert.deepEqual(readdirSync(join(r.archive, "proposals")), ["q1.md"]);
      assert.equal(readFileSync(join(r.archive, "proposals", "q1.md"), "utf8"), readFileSync(join(dir, "proposals", "q1.md"), "utf8"));
      assert.deepEqual(ledgerOf(dir).entries.map((e) => [e.qid, e.route, e.decision]), [["q1", "owner", "approved"]]);
      assertCallerUnchanged(s);
    });
  });
});

/** alpha's red turn: the test is written and one non-blocking question is queued. */
const queues = (c: AgentCall): unknown => {
  writeAt(c.cwd, filesOf(3).alpha.test);
  return {
    claimedPassed: false, summary: "wrote the test",
    questions: [{ id: "later", blocking: false, kind: "gap", question: "Should gamma cover the empty file?", evidence: "", proposedDefault: "yes" }],
  };
};
const GAMMA = slice("gamma", { files: ["src/gamma.txt"], tests: ["test/gamma.sh"], check: "sh test/gamma.sh", estImplLines: 1 });
/** The queue consult disposes q1 `adjustment`; the planner plans gamma; the rest is the script's. */
const adjusting = (extra: Options["agent"] = undefined): Options => ({
  guardian: (_c, ids, queue) => {
    assert.ok(queue, "only the queue consult runs");
    return {
      rulings: ids.map((id) => s1Ruling(id)),
      dispositions: ids.map((id) => ({ id, disposition: "adjustment", why: "a slice of its own" })),
      adjustment: { goal: "Cover the empty file", rationale: "the queue asked for it", ids },
    };
  },
  agent: (c, n, s) => {
    if (c.label === "implement:alpha:0" && n === 1) return queues(c);
    if (c.label === "plan:-:adj") return { slices: [structuredClone(GAMMA)], suiteCheck: SUITE };
    return extra?.(c, n, s);
  },
});

describe("M6.31: an adjustment slice end to end (spec §5.6 Queue resolution (4)–(8); AC17)", () => {
  test("a queued question disposed `adjustment`: planned, reviewed, opened from the launch HEAD, run as the third slice, stacked on beta, accepted; the ledger names the disposition", async () => {
    await e2e({ ...adjusting(), cfg: ARTIFACTS }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assertStrict(r);
      assert.deepEqual(r.slices.map((x) => [x.id, x.attempts]), [["alpha", 1], ["beta", 1], ["gamma", 1]]);
      assert.deepEqual(r.warnings, ["cleanup made no change"]);
      assert.deepEqual(s.calls.filter((c) => c.label.endsWith(":-:adj")).map((c) => [c.step, c.scope]), [["plan", null], ["plan_review", null]]);
      assert.deepEqual(s.g.created.map((c) => [c.name, c.base]), [["slice-alpha", s.launchHead], ["slice-beta", s.launchHead], ["slice-gamma", s.launchHead]]);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [
        `sdlc(${SLUG}/alpha): Do alpha`,
        `sdlc(${SLUG}/beta): Do beta`,
        `sdlc(${SLUG}/gamma): Do gamma`,
        `sdlc(${SLUG}): overview, design, plan and ledger`,
      ]);
      assert.equal(s.git("show", `${FEATURE}:src/gamma.txt`), "gamma ok");
      assert.equal(s.git("show", `${FEATURE}:src/alpha.txt`), "alpha ok", "gamma's tip stacks on beta's");
      assert.ok(s.git("show", `${FEATURE}:docs/sdlc/${SLUG}/plan.md`).includes("gamma"));
      assert.deepEqual(ledgerOf(launchDirOf(s)).entries.map((e) => [e.qid, e.decision]), [["q1", "adjustment"]]);
      assert.deepEqual(r.checks, ["sh test/alpha.sh", "sh test/beta.sh", "sh test/gamma.sh", SUITE]);
      assert.ok(r.evidence.includes("plan:adjust"), r.evidence.join(","));
      assert.deepEqual(r.worktrees, []);
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assert.deepEqual(heads(s.git), ["refs/heads/main", `refs/heads/${FEATURE}`]);
      assertCallerUnchanged(s);
    });
  });
});

describe("M6.31: a commit in the launch checkout before the adjustment slice opens (spec §5.6 (6), H2; AC17)", () => {
  test("the slice's worktree is made from the moved HEAD: no adjustment slice, the item goes to the backlog with a warning, the planned slices are finalized, and the moved worktree is listed with the others (finalize (1) found the caller's change)", async () => {
    const o = adjusting();
    const inner = o.agent;
    let owner = "";
    await e2e({
      ...o,
      agent: (c, n, s) => {
        if (c.label === "plan:-:adj") {
          writeFileSync(join(s.repo, "OWNER.md"), "an edit of the owner\n");
          s.git("add", "OWNER.md");
          s.git("commit", "-q", "-m", "owner: a commit before the adjustment opens");
          owner = s.git("rev-parse", "HEAD");
        }
        return inner?.(c, n, s);
      },
    }, async (s) => {
      const r = await s.run();
      assert.notEqual(owner, "");
      assert.equal(r.status, "failed", r.message);
      assertStrict(r);
      const moved = (what: string): string => `adjustment slice not opened: the checkout changed during the run: slice-gamma opened at ${owner}, the run started at ${s.launchHead}; q1 go to the backlog${what}`;
      assert.deepEqual(r.warnings, [moved(""), "cleanup made no change"]);
      assert.ok(r.message.includes(`HEAD moved from ${s.launchHead} to ${owner}; every worktree is kept`), r.message);
      assert.deepEqual(r.slices.map((x) => x.id), ["alpha", "beta"], "the planned slices are finalized, no gamma slice ran");
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [`sdlc(${SLUG}/alpha): Do alpha`, `sdlc(${SLUG}/beta): Do beta`]);
      assert.deepEqual(ledgerOf(launchDirOf(s)).entries.map((e) => [e.qid, e.decision]), [["q1", "backlog"]]);
      // finalize (1) found the owner's commit: nothing is removed, the moved worktree is listed after the slices', on the owner's commit
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "slice-gamma"]);
      for (const w of r.worktrees) assert.equal(existsSync(w.path), true, w.path);
      assert.equal(s.box.git(r.worktrees[2].path)("rev-parse", "HEAD"), owner);
      assert.equal(existsSync(join(r.worktrees[2].path, "src", "gamma.txt")), false);
      assert.deepEqual(worktreePaths(s.git).slice(1).sort(), r.worktrees.map((w) => w.path).sort());
    });
  });
});

describe("M6.31: the moved-HEAD worktree and finalize (spec §9 finalize (4), H2)", () => {
  test("the caller's checkout is back at the launch HEAD when finalize reads it: the planned slices are finalized and the moved worktree is removed after the slices', with its branch", async () => {
    const o = adjusting();
    const inner = o.agent;
    let owner = "";
    await e2e({
      ...o,
      agent: (c, n, s) => {
        if (c.label === "plan:-:adj") {
          writeFileSync(join(s.repo, "OWNER.md"), "an edit of the owner\n");
          s.git("add", "OWNER.md");
          s.git("commit", "-q", "-m", "owner: a commit before the adjustment opens");
          owner = s.git("rev-parse", "HEAD");
        }
        if (c.step === "cleanup") s.git("reset", "-q", "--hard", s.launchHead); // the owner took the commit back before finalize reads the checkout
        return inner?.(c, n, s);
      },
    }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      assertStrict(r);
      assert.equal(r.warnings[0].startsWith("adjustment slice not opened: the checkout changed during the run: slice-gamma opened at " + owner), true, r.warnings[0]);
      assert.deepEqual(r.slices.map((x) => x.id), ["alpha", "beta"]);
      assert.deepEqual(r.worktrees, []);
      assert.equal(s.g.created.length, 3);
      for (const c of s.g.created) assert.equal(existsSync(c.path), false, c.path);
      assert.deepEqual(worktreePaths(s.git), [s.repo]);
      assert.deepEqual(heads(s.git), ["refs/heads/main", `refs/heads/${FEATURE}`]);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), [`sdlc(${SLUG}/alpha): Do alpha`, `sdlc(${SLUG}/beta): Do beta`]);
      assertCallerUnchanged(s);
    });
  });
});

describe('M6.31: `review.tamper = "fail"` on a real diff (spec §3 R3 (c′), §5.4)', () => {
  const OLD = "test/old.sh";
  const tampering: Options = {
    seed: { [OLD]: "exit 0\n" },
    alpha: { tests: ["test/alpha.sh", OLD] },
    cfg: (c) => {
      c.review.tamper = "fail";
    },
    agent: (c) => {
      if (c.step === "implement" && c.label === ALPHA_IMPL && c.prompt.length > 0 && existsSync(join(c.cwd, OLD)) && existsSync(join(c.cwd, "test/alpha.sh"))) rmSync(join(c.cwd, OLD)); // the green turn deletes a test that existed
      return undefined;
    },
  };
  test("a green turn that deletes a pre-existing test ends every attempt as test_tamper before any review gate: the ladder ends, `human_stop`, the fix turns are told the flag, nothing is committed", async () => {
    await e2e(tampering, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "human_stop", r.message);
      assertStrict(r);
      assert.equal(r.message, `slice alpha: attempt 4 failed with test_tamper; the ladder ends here\ntest tamper: ${OLD}:1: test_deleted`);
      assert.deepEqual(s.calls.filter((c) => c.step === "pre_review" || c.step === "final_review"), [], "no review gate saw the diff");
      const fixes = s.calls.filter((c) => c.step === "fix");
      assert.equal(fixes.length, 4);
      assert.ok(fixes[0].prompt.includes("this attempt failed as test_tamper because of the tamper flags below"), fixes[0].prompt);
      assert.ok(fixes[0].prompt.includes(OLD), "the flag names the deleted test");
      assert.deepEqual(r.slices, []);
      assert.equal(s.git("rev-parse", "main"), s.launchHead);
      assert.equal(s.git("rev-list", "--count", `${s.launchHead}..${s.g.created[0].branch}`), "0", "alpha's branch has no commit");
    });
  });

  test("control: with the default (flag only) the same deletion is counted, shown to the reviewers and the slice is accepted", async () => {
    await e2e({ ...tampering, cfg: (c) => {
      assert.notEqual(c.review.tamper, "fail");
    } }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "completed", r.message);
      const pre = s.calls.find((c) => c.step === "pre_review" && c.label.includes(":alpha:"));
      assert.ok(pre !== undefined && pre.prompt.includes("test_deleted"), pre?.prompt);
      assert.equal(s.git("show", `${FEATURE}:src/alpha.txt`), "alpha ok");
      assert.equal(s.box.sh(`git cat-file -e ${FEATURE}:${OLD}`, s.repo).status !== 0, true, "the deletion is on the feature branch");
    });
  });
});

// --- Package 2B-2: slices that do not depend on each other are built at the same time ---
// The branches run in pew's `parallel` as `fake-ctx.ts` has it; `checks/real-pew` runs a wave under pew itself.

/** alpha, then beta and gamma, which both need alpha alone. */
const WIDE = (plan: TddPlan): void => void plan.slices.push({ ...structuredClone(GAMMA), dependsOn: ["alpha"] });
/** The commit subjects of `branch` since the launch, along its first parents: what was put on it, one by one. */
const mainLine = (s: Scenario, branch: string): string[] => lines(s.git("log", "--first-parent", "--reverse", "--format=%s", `${s.launchHead}..${branch}`));
const did = (id: string): string => `sdlc(${SLUG}/${id}): Do ${id}`;
const merged = (id: string): string => `sdlc(${SLUG}): merge ${id}`;
const recordsOf = (r: SdlcResult): [string, number, string[]][] => r.slices.map((x) => [x.id, x.attempts, x.checks.map((c) => `${c.scope} ${c.gateId} ${c.status}`)]);
const INLINE = ["slice_gate slice_gate PASS"];
const LANDED = [...INLINE, "post_merge suiteCheck PASS"];
/** The files of `branch`, and its suite in a clone of the caller's repository. */
function assertBuilt(s: Scenario, branch: string, files: string[]): void {
  assert.deepEqual(lines(s.git("ls-tree", "-r", "--name-only", branch)), files);
  const clone = join(s.box.base, "fresh");
  s.git("clone", "-q", "-b", branch, s.repo, clone);
  assert.equal(s.box.sh(SUITE, clone).status, 0, "the suite passes in a fresh clone");
}
const filePaths = (...ids: string[]): string[] => [...ids.map((id) => `src/${id}.txt`), ...ids.map((id) => `test/${id}.sh`)];
function assertNothingLeft(s: Scenario, r: SdlcResult): void {
  assert.deepEqual(r.worktrees, []);
  assert.deepEqual(worktreePaths(s.git), [s.repo]);
  assert.deepEqual(heads(s.git), ["refs/heads/main", `refs/heads/${FEATURE}`]);
  assertCallerUnchanged(s);
}
/** Completed with three slices, and nothing had to be put right on the way. */
function assertCompleted(r: SdlcResult): void {
  assert.equal(r.status, "completed", r.message);
  assert.equal(r.message, `Feature branch ${FEATURE}: 3 slices accepted, cleanup skipped.`);
  assert.deepEqual(r.warnings, ["cleanup made no change"]);
  assertStrict(r);
}

describe("2B-2: parallel slices end to end", () => {
  // the timeout is for slices that wait for each other in vain
  test("a foundation, two slices at the same time, finalize: the merges on the integration branch become the feature branch, with the artifacts on top", { timeout: 300_000 }, async () => {
    // neither green turn ends before the other has begun
    const begun = new Set<string>();
    let both!: () => void;
    const together = new Promise<void>((done) => { both = done; });
    const agent: Options["agent"] = (c, n) => {
      const id = c.label.split(":")[1];
      if (c.step !== "implement" || n !== 2 || id === "alpha") return undefined;
      if (begun.add(id).size === 2) both();
      return together.then(() => {
        writeAt(c.cwd, filesOf(3)[id].impl);
        return { claimedPassed: false, summary: "wrote the code" };
      });
    };
    const cfg = (c: SdlcConfig): void => {
      ARTIFACTS(c);
      Object.assign(c.workflows.hybrid.concurrency, { local: 2 });
    };
    await e2e({ plan: WIDE, agent, archive: true, cfg }, async (s) => {
      const r = await s.run();
      assertCompleted(r);
      assert.ok(Buffer.byteLength(JSON.stringify(r)) <= RESULT_MAX_BYTES);
      assert.deepEqual(recordsOf(r), [["alpha", 1, INLINE], ["beta", 1, LANDED], ["gamma", 1, LANDED]]);
      assert.deepEqual(r.checks, ["sh test/alpha.sh", "sh test/beta.sh", "sh test/gamma.sh", SUITE]);
      assert.equal(r.usage?.total.input, 10 * s.g.log.filter((l) => l.op === "agent").length);

      assert.deepEqual(mainLine(s, FEATURE), [did("alpha"), merged("beta"), merged("gamma"), `sdlc(${SLUG}): overview, design and plan`]);
      // both were built on alpha: a merge's second parent is the slice's own commit, a child of alpha's
      const alpha = s.git("rev-parse", `${FEATURE}~3`);
      for (const [merge, id] of [[`${FEATURE}~2`, "beta"], [`${FEATURE}~1`, "gamma"]]) {
        assert.equal(s.git("log", "-1", "--format=%s", `${merge}^2`), did(id));
        assert.equal(s.git("rev-parse", `${merge}^2~1`), alpha);
      }
      assertBuilt(s, FEATURE, ["README.md", ...["design", "overview", "plan"].map((x) => `docs/sdlc/${SLUG}/${x}.md`), ...filePaths("alpha", "beta", "gamma")]);

      // every worktree was made at the launch HEAD; a slice's calls ran in its own, the landings in the integration's
      assert.deepEqual(s.g.created.map((c) => [c.name, c.base]), ["slice-alpha", "slice-beta", "slice-gamma", "integration"].map((name) => [name, s.launchHead]));
      for (const c of s.calls) if (["implement", "pre_review", "final_review"].includes(c.step)) assert.equal(c.scope, `slice-${c.label.split(":")[1]}`, c.label);
      const landings = s.g.log.flatMap((l) => (l.op === "shell" && / (merge-tree|update-ref) /.test(l.command) ? [l.scope] : []));
      assert.deepEqual(landings, Array.from({ length: 4 }, () => "integration"));
      assert.ok(r.archive !== null && existsSync(join(r.archive, "report.md")));
      assertNothingLeft(s, r);
    });
  });

  test("a slice of a wave asks: its sibling lands, the guardian answers outside every worktree, the slice goes on where it was, on top of its sibling", async () => {
    let resumed: string | null = null;
    const agent: Options["agent"] = (c, n) => {
      if (c.label !== BETA_IMPL) return undefined;
      if (n === 2) {
        writeAt(c.cwd, ["src/beta.txt", "half\n"]);
        return asks();
      }
      if (n === 3) {
        resumed = c.prompt;
        assert.equal(readFileSync(join(c.cwd, "src/beta.txt"), "utf8"), "half\n");
        assert.equal(readFileSync(join(c.cwd, "src/gamma.txt"), "utf8"), "gamma ok\n");
      }
      return undefined;
    };
    await e2e({ plan: WIDE, agent, cfg: ARTIFACTS }, async (s) => {
      const r = await s.run();
      assertCompleted(r);
      assert.deepEqual(recordsOf(r), [["alpha", 1, INLINE], ["beta", 1, LANDED], ["gamma", 1, LANDED]]);
      assert.ok(/- unit \(q1\): Seconds or milliseconds\?\n {2}Proposed default: seconds\n {2}Answer: \S/.test(String(resumed)), String(resumed));
      const [guardian] = s.calls.filter((c) => c.step === "guardian");
      assert.deepEqual([guardian.scope, guardian.cwd], [null, s.repo]);
      const sessions = s.calls.filter((c) => c.label === BETA_IMPL).map((c) => c.handle);
      assert.deepEqual([sessions[0] === sessions[1], sessions[1] === sessions[2]], [true, false], "the turn goes on in a new session");
      assert.deepEqual(mainLine(s, FEATURE), [did("alpha"), merged("gamma"), merged("beta"), `sdlc(${SLUG}): overview, design, plan and ledger`]);
      assert.deepEqual(ledgerOf(launchDirOf(s)).entries.map((e) => [e.qid, e.route, e.decision]), [["q1", "guardian", "answered"]]);
      assertBuilt(s, FEATURE, ["README.md", ...["design", "ledger", "overview", "plan"].map((x) => `docs/sdlc/${SLUG}/${x}.md`), ...filePaths("alpha", "beta", "gamma")]);
      assertNothingLeft(s, r);
    });
  });

  test("two slices that pass alone and fail together: the second is told what the suite said on the merged tree, its fix lands", async () => {
    // beta's test forbids a word that gamma's first code has; neither slice sees the other's before the merge
    const told: string[] = [];
    const agent: Options["agent"] = (c, n) => {
      if (c.label === BETA_IMPL && n === 1) {
        writeAt(c.cwd, ["test/beta.sh", "! grep -q loud src/*.txt || { echo 'beta: too loud'; exit 1; }\ngrep -q 'beta ok' src/beta.txt\n"]);
        return { claimedPassed: false, summary: "wrote the test" };
      }
      if (c.label === "implement:gamma:0" && n === 2) {
        writeAt(c.cwd, ["src/gamma.txt", "gamma ok, loud\n"]);
        return { claimedPassed: false, summary: "wrote the code" };
      }
      if (c.step === "fix") told.push(c.label, c.prompt);
      return undefined;
    };
    await e2e({ plan: WIDE, agent }, async (s) => {
      const r = await s.run();
      assertCompleted(r);
      assert.deepEqual(recordsOf(r), [["alpha", 1, INLINE], ["beta", 1, LANDED], ["gamma", 2, LANDED]]);
      assert.equal(told[0], "fix:gamma:1");
      assert.ok(told[1].includes("beta: too loud"), told[1]);
      assert.deepEqual(mainLine(s, FEATURE), [did("alpha"), merged("beta"), merged("gamma")]);
      assert.equal(s.git("show", `${FEATURE}:src/gamma.txt`), "gamma ok");
      assertBuilt(s, FEATURE, ["README.md", ...filePaths("alpha", "beta", "gamma")]);
      assertNothingLeft(s, r);
    });
  });

  test("an adjustment slice after a wave: opened at the launch HEAD, built on both that landed, landed itself", async () => {
    let found: boolean[] = [];
    const options = adjusting((c, n) => {
      if (c.label === "implement:gamma:0" && n === 1) found = ["alpha", "beta"].map((id) => existsSync(join(c.cwd, `src/${id}.txt`)));
      if (c.label !== BETA_IMPL || n !== 1) return undefined;
      writeAt(c.cwd, ["test/beta.sh", "grep -q 'beta ok' src/beta.txt\n"]); // without alpha, which it does not see
      return { claimedPassed: false, summary: "wrote the test" };
    });
    const plan = (p: TddPlan): void => { p.slices[1] = { ...p.slices[1], dependsOn: [] }; };
    await e2e({ ...options, plan }, async (s) => {
      const r = await s.run();
      assertCompleted(r);
      assert.deepEqual(recordsOf(r), [["alpha", 1, LANDED], ["beta", 1, LANDED], ["gamma", 1, LANDED]]);
      assert.deepEqual(found, [true, true]);
      assert.equal(r.shifts?.adjustment, "gamma");
      assert.deepEqual(s.g.created.map((c) => [c.name, c.base]), ["slice-alpha", "slice-beta", "integration", "slice-gamma"].map((name) => [name, s.launchHead]));
      assert.deepEqual(mainLine(s, FEATURE), [merged("alpha"), merged("beta"), merged("gamma")]);
      assertBuilt(s, FEATURE, ["README.md", ...filePaths("alpha", "beta", "gamma")]);
      assertNothingLeft(s, r);
    });
  });

  test("a slice of a wave at the end of its ladder: human_stop; its sibling still lands and is in the partial branch, the worktrees stay", async () => {
    const agent: Options["agent"] = (c, n) => {
      if (c.label.split(":")[1] !== "beta" || !["implement", "fix"].includes(c.step) || (c.step === "implement" && n === 1)) return undefined;
      writeAt(c.cwd, ["src/beta.txt", "half\n"]);
      return { claimedPassed: true, summary: "done, I think" };
    };
    const cfg = (c: SdlcConfig): void => {
      c.workflows.hybrid.ladder.standard = c.workflows.hybrid.ladder.standard.slice(0, 1);
      c.workflows.hybrid.localRetryCap = 1;
    };
    await e2e({ plan: WIDE, agent, cfg }, async (s) => {
      const r = await s.run();
      assert.equal(r.status, "human_stop", r.message);
      assertStrict(r);
      assert.match(r.message, /slice beta/);
      assert.equal(r.featureBranch, null);
      assert.equal(r.partialBranch, PARTIAL);
      assert.deepEqual(recordsOf(r), [["alpha", 1, INLINE], ["gamma", 1, LANDED]]);
      assert.deepEqual(mainLine(s, PARTIAL), [did("alpha"), merged("gamma")]);
      assertBuilt(s, PARTIAL, ["README.md", ...filePaths("alpha", "gamma")]);
      assert.deepEqual(r.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "slice-gamma", "integration"]);
      assert.deepEqual(worktreePaths(s.git).slice(1).sort(), r.worktrees.map((w) => w.path).sort());
      assert.equal(readFileSync(join(r.worktrees[1].path, "src/beta.txt"), "utf8"), "half\n");
      assertCallerUnchanged(s);
    });
  });
});

/** `check` behind a lock that only one process on the machine can hold: held by another, the check fails. The file `log` gets a line when the
 * lock is taken (`in`), refused, and given back (`out`). `meet`: in a tree with tests the lock is kept until another check was refused. */
const exclusive = (base: string, check: string, meet = false): string => {
  const [lock, log, refused] = ["lock", "log", "refused"].map((x) => q(join(base, x)));
  return `mkdir ${lock} 2>/dev/null || { echo refused >>${log}; : >${refused}; echo 'the lock is held'; exit 1; }; echo in >>${log}; ` +
    (meet ? `[ ! -d test ] || until [ -e ${refused} ]; do sleep 0.05; done; ` : "") +
    `( ${check} ); s=$?; echo out >>${log}; rmdir ${lock}; exit $s`;
};
const lockLog = (s: Scenario): string[] => lines(readFileSync(join(s.box.base, "log"), "utf8").trimEnd());
const parallelCalls = (s: Scenario): string[] => s.g.ctx.trace.filter((x) => x.startsWith("parallel"));

describe("2B-2: checks that need what one process on the machine can have (slices.maxParallel, C16)", () => {
  test("at 1, independent slices whose every check takes one lock: no check finds it held, the slices are stacked, nothing is merged", async () => {
    const plan = (p: TddPlan, base: string): void => {
      p.slices = [p.slices[0], { ...p.slices[1], dependsOn: [] }, structuredClone(GAMMA)].map((x) => ({ ...x, check: exclusive(base, x.check) }));
      // and a file that git ignores, made by gamma's worker alone
      p.slices[2] = { ...p.slices[2], check: `${p.slices[2].check} && test -f made/gamma` };
      p.suiteCheck = exclusive(base, SUITE);
    };
    const agent: Options["agent"] = (c, n) => {
      if (c.label === "implement:gamma:0" && n === 2) writeAt(c.cwd, ["made/gamma", "by the worker\n"]);
      return undefined;
    };
    await e2e({ plan, agent, seed: { ".gitignore": "made/\n" }, cfg: (c) => { c.slices.maxParallel = 1; } }, async (s) => {
      const r = await s.run();
      assertCompleted(r);
      assert.deepEqual(recordsOf(r), [["alpha", 1, INLINE], ["beta", 1, INLINE], ["gamma", 1, INLINE]]);
      // the baseline, then of each slice the red check, its check and the suite: each gave the lock back before the next took it
      assert.deepEqual(lockLog(s), Array.from({ length: 1 + 3 * 3 }, () => ["in", "out"]).flat());
      assert.deepEqual(parallelCalls(s), []);
      assert.deepEqual(s.g.created.map((c) => c.name), ["slice-alpha", "slice-beta", "slice-gamma"]);
      assert.deepEqual(s.g.log.filter((l) => l.op === "shell" && / (merge-tree|commit-tree|update-ref) /.test(l.command)), []);
      assert.deepEqual(lines(s.git("log", "--reverse", "--format=%s", `${s.launchHead}..${FEATURE}`)), ["alpha", "beta", "gamma"].map(did));
      assert.equal(s.git("rev-list", "--count", "--merges", FEATURE), "0");
      assertBuilt(s, FEATURE, [".gitignore", "README.md", ...filePaths("alpha", "beta", "gamma")]);
      assertNothingLeft(s, r);
    });
  });

  // the first suite check to take the lock waits for the other's; were they never to overlap, it would end by its own limit
  test("without the limit the suite checks of two independent slices overlap: one takes the lock while the other holds it, and its slice fails", { timeout: 300_000 }, async () => {
    const plan = (p: TddPlan, base: string): void => {
      p.slices = [p.slices[0], structuredClone(GAMMA)];
      p.suiteCheck = exclusive(base, SUITE, true);
    };
    await e2e({ plan, cfg: (c) => { c.timeouts.checkMs = 120_000; } }, async (s) => {
      const r = await s.run();
      assert.deepEqual(parallelCalls(s), ["parallel wave-0 @-"]);
      const [, , ...log] = lockLog(s); // without the baseline's
      assert.deepEqual([log.slice(0, 2).sort(), log[2]], [["in", "refused"], "out"], "refused after the one took the lock and before it gave it back");
      const [fix] = s.calls.filter((c) => c.step === "fix");
      assert.ok(fix?.prompt.includes("the lock is held"), r.message);
    });
  });
});

describe("F3: configured witness commands on a real repository", () => {
  /** Reports each tracked file that holds the word, itself included: a file outside the plan. */
  const SCAN = `printf '{"version":1,"witnesses":['
sep=
for f in $(git ls-files); do
  grep -q secret "$f" || continue
  printf '%s{"kind":"auth_security_trust","level":2,"path":"%s","rule":"command","detail":"holds a secret"}' "$sep" "$f"
  sep=,
done
printf ']}\\n'
`;
  /** Finds nothing, and fails unless it runs at the top of the repository with an empty stdin. */
  const HERE = `test "$PWD" = "$(git rev-parse --show-toplevel)" && test -z "$(cat)" && echo '{"version": 1, "witnesses": []}'`;
  const seed = { "tools/scan.sh": SCAN, "src/alpha.txt": "a secret\n" };
  const commanded = (scan: string) => (c: SdlcConfig): void => {
    c.workflows.hybrid.scoring.commands = [{ name: "here", cmd: HERE }, { name: "secrets", cmd: scan }];
  };
  /** The commands the run made in the launch checkout, outside every worktree, by a part of their text. */
  const ran = (s: Scenario, part: string): (string | null)[] => s.g.log.flatMap((l) => (l.op === "shell" && l.command.includes(part) ? [l.scope] : []));
  const tierOf = (r: SdlcResult): string[] => {
    const report = lines(unescaped(readFileSync(join(r.archive ?? "", "report.md"), "utf8")));
    return report.slice(report.indexOf("## Tier") + 2, report.findIndex((l, i) => i > report.indexOf("## Tier") && l.startsWith("## ")));
  };

  test("a script of the repository finds a planned file: the owner is asked, the run goes on at critical, the report names the command", async () => {
    await e2e({ seed, archive: true, cfg: commanded("sh tools/scan.sh"), checkpoint: (name) => ["sdlc-approve-design", "sdlc-confirm-tier"].includes(name) }, async (s) => {
      const r = await s.run();
      assert.deepEqual([r.status, r.tier], ["completed", "critical"], r.message);
      assert.deepEqual([ran(s, "tools/scan.sh"), ran(s, "--show-toplevel")], [[null], [null]]);
      const tier = tierOf(r);
      assert.ok(tier.includes("- undecided: no"), tier.join("\n"));
      assert.deepEqual(tier.filter((l) => l.includes("auth_security_trust") && l.includes(" at ")), ["- `auth_security_trust` 2 at `src/alpha.txt`: command secrets: holds a secret"]);
      assertNothingLeft(s, r);
    });
  });

  test("a script that fails after a valid document: nothing it printed counts, the owner is told why and declines, the run completes", async () => {
    await e2e({ seed, archive: true, cfg: commanded("sh tools/scan.sh; exit 3") }, async (s) => {
      const r = await s.run();
      assert.deepEqual([r.status, r.tier], ["completed", "standard"], r.message);
      const asked = s.g.log.flatMap((l) => (l.op === "checkpoint" && l.name === "sdlc-confirm-tier" ? [l.prompt] : []));
      assert.deepEqual(asked, ["Recommended tier critical (raise from standard) because the scoring could not decide: command secrets: exited 3: accept?"]);
      const tier = tierOf(r);
      assert.ok(tier.includes("- undecided: command secrets: exited 3") && !tier.some((l) => l.includes("holds a secret")), tier.join("\n"));
      assertNothingLeft(s, r);
    });
  });
});

// One slice in a wave (`core/slice-wave.ts`; Package 2B-2, amendments C4, C5, C10, C11): which slices share a batch, what a
// ruling's paths invalidate, how a branch gets the slice's tree onto the new tip (on a real git, every command also run twice and
// cut), and the branch itself, from its start to the end it returns as JSON. What a wave makes of its branches is told by
// machine-wave.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { q } from "../src/core/commands.ts";
import type { ShellCommand, ShellOutput } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { ANSWER_LINE_BYTES, QUESTION_LINE_BYTES, resumeText } from "../src/core/prompts.ts";
import type { ToldQuestion } from "../src/core/prompts.ts";
import { advanceAttempt, againFor, fixAttempt, redAttempt, resumeTurn } from "../src/core/slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptFailure, Where } from "../src/core/slice-attempt.ts";
import { applyCmd, beginAgain, carryCmd, chooseBatch, forwardCmd, isBranchStart, isBranchState, metPaths, readMove, readWave, resetCmd, waveBranch } from "../src/core/slice-wave.ts";
import type { BranchEnd, BranchStart } from "../src/core/slice-wave.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import type { Effect, EffectResult, Question, Slice, WaveBranchFinish } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import { baseInput, branchOf, deepFreeze, designOf, err, happyWorld, ok, shell, slice } from "./support/sim.ts";
import { IntegrationRepo } from "./support/wave-sim.ts";

const BASE = "ba5e".repeat(10);
const BOOM: AttemptFailure = { kind: "regression", detail: "boom\n", findings: [] };

const where = (index: number, over: Partial<Where> = {}): Where =>
  ({ index, a: 0, rung: 0, red: false, rungs: ["m0", "m1", "m2"], history: [], base: BASE, wave: null, ...over });
const later = (index: number): Where => where(index, { a: 1, rung: 1, red: true, history: [{ rung: 0, red: true, failure: { kind: "regression", sig: "regression:1" } }] });
const fresh = (index: number): BranchStart => ({ kind: "fresh", w: where(index) });
const resume = (index: number): BranchStart => ({ kind: "resume", turn: { turn: "red", w: where(index), round: 1, guides: [] }, told: [], declined: [] });
const rework = (index: number): BranchStart => ({ kind: "rework", w: later(index), fail: BOOM });

describe("the batch of a wave (C4)", () => {
  const plan = ["d", "b", "a", "c"].map((id) => slice(id));
  const ids = (xs: readonly BranchStart[], slices: readonly Slice[] = plan): string[] => xs.map((s) => slices[(s.kind === "resume" ? s.turn.w : s.w).index].id);

  test("disjoint slices share it, by ASCII id, up to the width; the rest waits", () => {
    const all = [0, 1, 2, 3].map(fresh);
    assert.deepEqual(ids(chooseBatch(all, plan, 16).batch), ["a", "b", "c", "d"]);
    const three = chooseBatch(all, plan, 3);
    assert.deepEqual([ids(three.batch), ids(three.rest)], [["a", "b", "c"], ["d"]]);
  });

  test("the resumed come first, then the reworked, then the rest, each by id", () => {
    const { batch, rest } = chooseBatch([fresh(2), rework(1), resume(0), resume(3)], plan, 3);
    assert.deepEqual([ids(batch), ids(rest)], [["c", "d", "b"], ["a"]]);
  });

  test("a path that two slices own by now, in either role and however it is written, keeps the later one out; a third still goes in", () => {
    const shared = [slice("a", { files: ["src/a.ts", "./src//x.ts"] }), slice("b", { files: ["src/b.ts"], tests: ["src/x.ts"] }), slice("c")];
    const { batch, rest } = chooseBatch([fresh(0), fresh(1), fresh(2)], shared, 16);
    assert.deepEqual([ids(batch, shared), ids(rest, shared)], [["a", "c"], ["b"]]);
    assert.deepEqual(ids(chooseBatch([fresh(0), resume(1), fresh(2)], shared, 16).batch, shared), ["b", "c"], "who comes first decides");
  });

  test("the first of a batch is always taken, whatever the width leaves; nothing open is no batch", () => {
    assert.deepEqual(ids(chooseBatch([fresh(1), fresh(0)], plan, 1).batch), ["b"]);
    assert.deepEqual(chooseBatch([], plan, 4), { batch: [], rest: [] });
  });

  test("a slice met by a path that a ruling added is told by its files and its tests, normalised", () => {
    const s = slice("a", { files: ["src/a.ts"], tests: ["./test/a.test.ts"] });
    const met = (paths: string[]): string[] => metPaths(s, paths);
    assert.deepEqual([["src/a.ts"], [".//src/a.ts"], ["test/a.test.ts"], ["src/ab.ts", "src"], []].map(met), [["src/a.ts"], [".//src/a.ts"], ["test/a.test.ts"], [], []]);
    assert.deepEqual(met(["src/a.ts", "src/b.ts", "src/a.ts"]), ["src/a.ts"], "each once, the others left out");
  });

  test("a slice begun again: the next attempt number on the same rung, red first, its history as it was, and why", () => {
    const w = later(0);
    const again = againFor("ruling", ["src/x.ts"]);
    assert.deepEqual(beginAgain(w, again), { kind: "fresh", w: { ...w, a: 2, red: false, again } });
  });

  test("why a slice began again is bounded: the first ten paths, each clipped, and the count of the rest", () => {
    const long = "p".repeat(5000);
    const { files, more } = againFor("conflict", [long, ...Array.from({ length: 11 }, (_, i) => `f${i}`)]);
    assert.deepEqual([files.length, more, files[1]], [10, 2, "f0"]);
    assert.ok(Buffer.byteLength(files[0]) <= 200 && files[0].startsWith("ppp"), files[0]);
    assert.deepEqual(againFor("conflict", []), { why: "conflict", files: [], more: 0 });
  });

  test("a branch's news may tell a restart; without one, as 0.4.0 made it, is taken, another shape is not", () => {
    const state = (restart: unknown): unknown => ({ news: { raised: [], evidence: [], flags: [], restart }, at: { step: "start", start: { kind: "fresh", w: where(0) } } });
    const good = { sliceId: "alpha", attempt: 1, ...againFor("conflict", []) };
    assert.deepEqual([undefined, good].map((x) => isBranchState(state(x))), [true, true]);
    assert.deepEqual(["x", { ...good, sliceId: 1 }, { ...good, attempt: -1 }, { ...good, why: "x" }].map((x) => isBranchState(state(x))), [false, false, false, false]);
  });

  test("a start keeps why its slice began again; one without it, as 0.4.0 made it, is taken, another shape is not", () => {
    const at = (again: unknown): unknown => ({ kind: "fresh", w: { ...where(0), again } });
    const good = againFor("ruling", ["a"]);
    assert.deepEqual([undefined, good].map((x) => isBranchStart(at(x))), [true, true]);
    assert.deepEqual(["conflict", { ...good, why: "x" }, { ...good, files: [1] }, { ...good, more: -1 }].map((x) => isBranchStart(at(x))), [false, false, false, false]);
  });
});

// --- the commands on real git ---

const BRANCH = "wf/r1/slice-a";

interface Repo {
  sb: GitSandbox;
  /** The slice's worktree, on BRANCH at `base`. */
  dir: string;
  base: string;
  /** The integration tip: siblings landed on `base`. */
  tip: string;
  git: (...args: string[]) => string;
  write(path: string, text: string): void;
  run(c: ShellCommand, env?: Record<string, string>): Promise<ShellOutput>;
}

/** A repository whose tip has moved past the slice's base: `landed` are the files a sibling changed or (null) removed. */
async function withRepo(landed: Record<string, string | null>, body: (r: Repo) => Promise<void> | void): Promise<void> {
  const sb = gitSandbox("sdlc-wave-");
  try {
    const main = sb.git();
    const put = (root: string, files: Record<string, string | null>): void => {
      for (const [path, text] of Object.entries(files)) {
        if (text === null) rmSync(join(root, path));
        else {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), text);
        }
      }
    };
    main("init", "-q", "-b", "main");
    put(sb.dir, { ".gitignore": "ignored/\n", "shared.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n", "gone.txt": "gone\n", "old name.txt": "a\nb\nc\nd\n", "run.sh": "#!/bin/sh\n" });
    main("add", "-A");
    main("commit", "-q", "-m", "base");
    const base = main("rev-parse", "HEAD");
    const dir = join(sb.base, "slice");
    main("worktree", "add", "-q", "-b", BRANCH, dir);
    main("checkout", "-q", "-b", "wf/r1/integration");
    put(sb.dir, landed);
    main("add", "-A");
    main("commit", "-q", "--allow-empty", "-m", "landed");
    const run = (c: ShellCommand, env: Record<string, string> = {}): Promise<ShellOutput> => sb.exec(c.cmd, { cwd: dir, timeoutMs: c.timeoutMs, env });
    await body({ sb, dir, base, tip: main("rev-parse", "HEAD"), git: sb.git(dir), write: (path, text) => put(dir, { [path]: text }), run });
  } finally {
    sb.remove();
  }
}

/** What a branch leaves when it pauses: a snapshot commit of pew's, then changes that are staged, not staged and not tracked. */
function unfinished(r: Repo): void {
  r.write("src/a.ts", "one\n");
  r.write("shared.txt", "1\n2\n3\n4\n5\n6\n7\n8\nnine\n");
  r.git("add", "-A");
  r.git("commit", "-q", "-m", "pew snapshot");
  r.git("mv", "old name.txt", "new name.txt");
  r.write("src/a.ts", "one\ntwo\n");
  rmSync(join(r.dir, "gone.txt"));
  chmodSync(join(r.dir, "run.sh"), 0o755);
  r.write("test/a é.test.ts", "test\n");
  r.write("ignored/cache", "kept\n");
}
const WORK = ["D\tgone.txt", "R100\told name.txt\tnew name.txt", "M\trun.sh", "M\tshared.txt", "A\tsrc/a.ts", "A\ttest/a é.test.ts"];

const staged = (r: Repo): string[] => r.git("-c", "core.quotePath=false", "diff", "--cached", "--name-status", "-M").split("\n").filter((l) => l !== "");
/** The checkout is on its branch at `at`, and nothing but what is staged differs from it. */
function assertAt(r: Repo, at: string): void {
  assert.equal(r.git("symbolic-ref", "HEAD"), `refs/heads/${BRANCH}`);
  assert.equal(r.git("rev-parse", "HEAD"), at);
  assert.equal(r.git("diff", "--name-only"), "", "nothing is left unstaged");
  assert.equal(r.git("ls-files", "--others", "--exclude-standard"), "", "nothing is left untracked");
}
const okOf = (out: ShellOutput): string => {
  const read = readMove(out);
  assert.equal(read.kind, "ok", JSON.stringify(out));
  return out.stdout.trim();
};
async function carry(r: Repo): Promise<string> {
  const work = okOf(await r.run(carryCmd(BRANCH, r.base)));
  assert.match(work, /^[0-9a-f]{40}$/);
  return work;
}

describe("the slice's tree on the new tip, on real git (C5)", () => {
  const LANDED = { "sibling.txt": "sibling\n", "shared.txt": "one\n2\n3\n4\n5\n6\n7\n8\n9\n" };

  test("the guarded reset: the branch at the tip, tracked and untracked changes gone, a nested repository too, what git ignores kept", async () => {
    await withRepo(LANDED, async (r) => {
      unfinished(r);
      mkdirSync(join(r.dir, "nested"));
      r.sb.git(join(r.dir, "nested"))("init", "-q");
      okOf(await r.run(resetCmd(BRANCH, r.tip)));
      assertAt(r, r.tip);
      assert.deepEqual(staged(r), []);
      assert.deepEqual([existsSync(join(r.dir, "nested")), existsSync(join(r.dir, "ignored/cache")), readFileSync(join(r.dir, "sibling.txt"), "utf8")], [false, true, "sibling\n"]);
    });
  });

  test("the carry: committed, staged, unstaged and untracked work, a rename, a removal and a mode, staged on the tip with the siblings' changes", async () => {
    await withRepo(LANDED, async (r) => {
      unfinished(r);
      const work = await carry(r);
      assert.equal(r.git("rev-parse", `${work}^`), r.base, "one commit on the old base");
      okOf(await r.run(applyCmd(BRANCH, r.tip, work)));
      assertAt(r, r.tip);
      assert.deepEqual(staged(r).sort(), [...WORK].sort());
      assert.equal(readFileSync(join(r.dir, "shared.txt"), "utf8"), "one\n2\n3\n4\n5\n6\n7\n8\nnine\n");
      assert.equal(readFileSync(join(r.dir, "src/a.ts"), "utf8"), "one\ntwo\n");
      assert.equal(readFileSync(join(r.dir, "ignored/cache"), "utf8"), "kept\n");
    });
  });

  test("a turn that asked before it wrote anything: nothing to carry, the tree is the tip's; the same when a sibling landed the same change", async () => {
    await withRepo(LANDED, async (r) => {
      okOf(await r.run(applyCmd(BRANCH, r.tip, await carry(r))));
      assertAt(r, r.tip);
      assert.deepEqual(staged(r), []);
    });
    await withRepo(LANDED, async (r) => {
      r.write("sibling.txt", "sibling\n");
      okOf(await r.run(applyCmd(BRANCH, r.tip, await carry(r))));
      assertAt(r, r.tip);
      assert.deepEqual(staged(r), []);
    });
  });

  test("no sibling has landed: the work is staged on the base it stood on", async () => {
    await withRepo({}, async (r) => {
      unfinished(r);
      okOf(await r.run(applyCmd(BRANCH, r.base, await carry(r))));
      assertAt(r, r.base);
      assert.deepEqual(staged(r).sort(), [...WORK].sort());
    });
  });

  test("a conflict is told as one, and leaves the tip's own tree: a line both changed, a file one removed, a path both added", async () => {
    for (const [landed, path, text] of [
      [{ "shared.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9!\n" }, "shared.txt", "1\n2\n3\n4\n5\n6\n7\n8\nnine\n"], [{ "gone.txt": null }, "gone.txt", "still here\n"], [{ "new.ts": "theirs\n" }, "new.ts", "mine\n"],
    ] as const) {
      await withRepo(landed, async (r) => {
        r.write(path, text);
        r.write("src/a.ts", "one\n");
        assert.deepEqual(readMove(await r.run(applyCmd(BRANCH, r.tip, await carry(r)))), { kind: "conflict" }, path);
        assertAt(r, r.tip);
        assert.deepEqual(staged(r), []);
      });
    }
  });

  test("a checkout on another branch, detached, or off its base is refused by name, and nothing is touched", async () => {
    const off: [string, (r: Repo) => void, RegExp, ("reset" | "carry" | "apply")[]][] = [
      ["another branch", (r) => r.git("checkout", "-q", "-b", "mine"), /^the checkout is not on wf\/r1\/slice-a: nothing was changed$/, ["reset", "carry", "apply"]],
      ["detached", (r) => r.git("checkout", "-q", "--detach"), /^the checkout is not on wf\/r1\/slice-a: nothing was changed$/, ["reset", "carry", "apply"]],
      ["off its base", (r) => r.git("reset", "-q", "--soft", r.git("commit-tree", `${r.base}^{tree}`, "-m", "root")), /^HEAD is not a descendant of [0-9a-f]{40}: nothing was changed$/, ["carry"]],
    ];
    for (const [name, leave, why, commands] of off) {
      await withRepo(LANDED, async (r) => {
        const work = await carry(r);
        unfinished(r);
        leave(r);
        const state = (): string => [r.git("rev-parse", "HEAD"), r.git("status", "--porcelain", "--branch")].join("\n");
        const before = state();
        for (const which of commands) {
          const c = which === "reset" ? resetCmd(BRANCH, r.tip) : which === "carry" ? carryCmd(BRANCH, r.base) : applyCmd(BRANCH, r.tip, work);
          const read = readMove(await r.run(c));
          assert.equal(read.kind, "refused", `${name}, ${which}`);
          assert.match(read.kind === "refused" ? read.why : "", why);
          assert.equal(state(), before, `${name}, ${which}`);
        }
      });
    }
  });

  test("no hook of the user's runs in them", async () => {
    await withRepo(LANDED, async (r) => {
      const hooks = join(r.sb.dir, ".git/hooks");
      const ran = join(r.sb.base, "ran");
      mkdirSync(hooks, { recursive: true });
      for (const name of ["post-checkout", "post-index-change", "reference-transaction", "pre-commit", "prepare-commit-msg", "post-commit", "post-rewrite"]) {
        writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >>${q(ran)}\n`, { mode: 0o755 });
      }
      const withHooks = { GIT_CONFIG_COUNT: "0" }; // the sandbox turns them off
      await r.run({ cmd: "git reset -q --hard", bare: "git reset -q --hard", timeoutMs: 10000 }, withHooks);
      assert.ok(existsSync(ran), "the hooks are found");
      rmSync(ran);
      unfinished(r);
      const carried = await r.run(carryCmd(BRANCH, r.base), withHooks);
      okOf(await r.run(applyCmd(BRANCH, r.tip, okOf(carried)), withHooks));
      okOf(await r.run(resetCmd(BRANCH, r.tip), withHooks));
      assert.equal(existsSync(ran) ? readFileSync(ran, "utf8") : "", "");
    });
  });

  test("work that git does not know is a failure, not a conflict", async () => {
    await withRepo(LANDED, async (r) => {
      const read = readMove(await r.run(applyCmd(BRANCH, r.tip, "0".repeat(39) + "1")));
      assert.equal(read.kind, "failed");
      assertAt(r, r.tip);
    });
  });

  test("the start of an inline slice: the branch at the tip, also when it is there already, or when a run of the command was cut amid its files", async () => {
    for (const signal of ["TERM", "KILL"]) {
      // git asks a filter for the text of m.txt, after it wrote a.txt and before z.txt: there the command is cut
      await withRepo({ ".gitattributes": "m.txt filter=slow\n", "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" }, async (r) => {
        const armed = join(r.sb.base, "armed");
        r.git("config", "filter.slow.clean", "cat");
        r.git("config", "filter.slow.smudge", `if [ -e ${q(armed)} ]; then rm ${q(armed)}; kill -${signal} 0; sleep 60; fi; cat`);
        const start = forwardCmd(BRANCH, r.tip);
        writeFileSync(armed, "");
        assert.equal((await r.run(start)).exitCode, null);
        assert.deepEqual([existsSync(armed), r.git("rev-parse", "HEAD"), existsSync(join(r.dir, "a.txt")), existsSync(join(r.dir, "z.txt"))], [false, r.base, true, false], "half of the files, on the old commit");
        const lock = r.git("rev-parse", "--path-format=absolute", "--git-path", "index.lock");
        assert.equal(existsSync(lock), signal === "KILL");
        if (signal === "KILL") {
          // whose lock it is, only the owner can know: git names it
          const locked = await r.run(start);
          assert.deepEqual([readMove(locked).kind, /index\.lock': File exists/.test(locked.stderr)], ["failed", true]);
          rmSync(lock);
        }
        for (const _ of [1, 2]) {
          okOf(await r.run(start));
          assertAt(r, r.tip);
          assert.deepEqual(staged(r), []);
        }
      });
    }
  });

  test("the start of an inline slice loses no commit: a branch that is not behind the tip is refused, as `git merge --ff-only` did; so is a tip git does not know", async () => {
    await withRepo(LANDED, async (r) => {
      r.git("commit", "-q", "--allow-empty", "-m", "somebody's");
      const head = r.git("rev-parse", "HEAD");
      assert.equal(r.sb.sh(`git merge --ff-only ${r.tip}`, r.dir).status, 128);
      assert.deepEqual(readMove(await r.run(forwardCmd(BRANCH, r.tip))), { kind: "refused", why: `${BRANCH} has commits that ${r.tip} has not: nothing was changed` });
      const unknown = await r.run(forwardCmd(BRANCH, "0".repeat(39) + "1"));
      assert.deepEqual([readMove(unknown).kind, unknown.exitCode, /^fatal: Not a valid commit name/.test(unknown.stderr)], ["failed", 128, true]);
      assert.equal(r.git("rev-parse", "HEAD"), head);
      // a commit that git cannot read is not known to be behind the tip: the reset, which can do without it, is not reached
      const object = r.git("rev-parse", "--path-format=absolute", "--git-path", `objects/${head.slice(0, 2)}/${head.slice(2)}`);
      renameSync(object, `${object}.away`);
      const unread = await r.run(forwardCmd(BRANCH, r.tip));
      assert.deepEqual([readMove(unread).kind, unread.exitCode, r.git("rev-parse", "HEAD")], ["failed", 128, head]);
      renameSync(`${object}.away`, object);
      r.git("reset", "-q", "--hard", r.base);
      r.git("checkout", "-q", "--detach");
      assert.deepEqual(readMove(await r.run(forwardCmd(BRANCH, r.tip))), { kind: "refused", why: `the checkout is not on ${BRANCH}: nothing was changed` });
      assert.equal(r.git("rev-parse", BRANCH), r.base);
    });
  });

  /** The whole move, `each` standing between a command and its run. */
  async function move(r: Repo, each: (c: ShellCommand) => Promise<ShellOutput>): Promise<void> {
    unfinished(r);
    const work = okOf(await each(carryCmd(BRANCH, r.base)));
    okOf(await each(applyCmd(BRANCH, r.tip, work)));
    assertAt(r, r.tip);
    assert.deepEqual(staged(r).sort(), [...WORK].sort());
    assert.equal(readFileSync(join(r.dir, "shared.txt"), "utf8"), "one\n2\n3\n4\n5\n6\n7\n8\nnine\n");
    for (const last of [resetCmd, forwardCmd]) {
      okOf(await each(last(BRANCH, r.tip)));
      assertAt(r, r.tip);
      assert.deepEqual(staged(r), []);
    }
  }

  test("every command run twice in a row, the second answer taken", async () => {
    await withRepo(LANDED, (r) => move(r, async (c) => {
      await r.run(c);
      return r.run(c);
    }));
  });

  test("every command killed before each git process it starts, and after it, then run again: no work is lost", async () => {
    const most: number[] = [];
    for (const when of ["before", "after"] as const) {
      for (let at = 1, cuts = 1; cuts > 0; at++) {
        cuts = 0;
        await withRepo(LANDED, async (r) => {
          // a git that counts, and TERMs its process group (as pew does) at its run number `at`; the test's own git is the real one
          const real = r.sb.sh("command -v git").stdout.trim();
          const [bin, count] = [join(r.sb.base, "bin"), join(r.sb.base, "count")];
          mkdirSync(bin);
          const kill = `[ $n -ne ${at} ] || kill -TERM 0`;
          const body = when === "before" ? `${kill}\nexec ${q(real)} "$@"` : `${q(real)} "$@"\ns=$?\n${kill}\nexit $s`;
          writeFileSync(join(bin, "git"), `#!/bin/sh\nn=$(( $(cat ${q(count)}) + 1 )); echo $n >${q(count)}\n${body}\n`, { mode: 0o755 });
          await move(r, async (c) => {
            writeFileSync(count, "0\n");
            const first = await r.run(c, { PATH: `${bin}:${process.env.PATH ?? ""}` });
            if (Number(readFileSync(count, "utf8")) >= at) {
              cuts++;
              assert.equal(first.exitCode, null, "the shell was killed");
            }
            return r.run(c);
          });
          assert.deepEqual(readdirSync(r.dir).filter((f) => f.endsWith(".lock")), []);
        });
        if (cuts > 0) most.push(at);
      }
    }
    assert.equal(Math.max(...most), 6, "the apply is the longest: symbolic-ref, reset, diff-files, clean, status, cherry-pick");
  });
});

// --- the branch ---

const TIP = "7177".repeat(10);
const CARRIED = "ca44".repeat(10);
const ALPHA = slice("alpha", { estImplLines: 37 });
const CFG = defaultConfig();
const CTX: AttemptCtx = {
  input: baseInput(), tier: "standard", design: designOf("standard"), suiteCheck: "npm test", slice: ALPHA, name: "slice-alpha", branch: branchOf("alpha"), ledger: [],
};
const RUNGS = ["sdlc-hybrid-implement", "sdlc-hybrid-fix1", "sdlc-hybrid-fix2", "sdlc-hybrid-fix3", "sdlc-hybrid-fix4"];
const W0: Where = where(0, { rungs: RUNGS });
const W1: Where = { ...later(0), rungs: RUNGS };
const Q = (id: string, over: Partial<Question> = {}): Question => ({ id, blocking: true, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "as is", ...over });
const asks = (...questions: Question[]): EffectResult => ok({ claimedPassed: false, summary: "asking", questions });
const src = (over: object = {}): object => ({ step: "implement", sliceId: "alpha", attempt: 0, turn: "red", gate: null, chunk: null, ...over });

/** Per label one answer for every occurrence, or a list for the 1st, 2nd, … (null: the happy answer). */
type Script = Record<string, EffectResult | (EffectResult | null)[]>;

interface Ran {
  effects: Exclude<Effect, { kind: "runWave" }>[];
  labels: string[];
  finish: WaveBranchFinish;
  end: BranchEnd;
}

/** Runs a branch as the wave runner does; every state goes through JSON and the guard, frozen. */
function run(start: BranchStart, script: Script = {}, cfg: SdlcConfig = CFG, wave = 3): Ran {
  const happy = happyWorld({ plan: { slices: [ALPHA], suiteCheck: null }, design: designOf("standard") }, new Map(), new IntegrationRepo(TIP));
  const used = new Map<string, number>();
  const branch = waveBranch(cfg, CTX, deepFreeze(start), TIP, wave);
  assert.deepEqual([branch.id, branch.worktree, branch.priority], ["alpha", "slice-alpha", 37]);
  const effects: Ran["effects"] = [];
  let step = branch.start();
  while (!step.done) {
    assert.ok(effects.length < 200, "the branch does not end");
    const e = step.effect;
    assert.ok(e.kind === "agent" || e.kind === "shell" || e.kind === "evidence", `a branch asked for ${e.kind}`);
    const n = used.get(e.label) ?? 0;
    used.set(e.label, n + 1);
    const scripted = script[e.label];
    const answer = (Array.isArray(scripted) ? scripted[n] : scripted) ?? (e.label.startsWith("carry:") ? shell(0, `${CARRIED}\n`) : happy(e));
    const copy: unknown = deepFreeze(JSON.parse(JSON.stringify(step.state)));
    assert.deepEqual(copy, step.state, `plain data at ${e.label}`);
    assert.ok(isBranchState(copy), `the guard refuses the state at ${e.label}`);
    effects.push(e);
    step = branch.advance(copy, answer);
  }
  const finish = step.outcome;
  assert.deepEqual(JSON.parse(JSON.stringify(finish)), finish, "the end is JSON");
  const read = readWave({ waveIndex: wave, outcomes: [{ ...finish, id: "alpha", worktree: null }] }, wave, ["alpha"]);
  assert.ok(read !== null);
  return { effects, labels: effects.map((e) => ("label" in e ? e.label : e.kind)), finish, end: read[0] };
}
function ends<K extends BranchEnd["kind"]>(r: Ran, kind: K): Extract<BranchEnd, { kind: K }> {
  assert.equal(r.end.kind, kind, JSON.stringify(r.end));
  return r.end as Extract<BranchEnd, { kind: K }>;
}
const cmdOf = (r: Ran, label: string): string => {
  const e = r.effects[r.labels.indexOf(label)];
  if (e?.kind !== "shell") throw new Error(`no shell ${label}`);
  return e.cmd;
};
const agentOf = (r: Ran, label: string, nth = 0): Extract<Effect, { kind: "agent" }> => {
  const found = r.effects.filter((e) => e.kind === "agent" && e.label === label)[nth];
  if (found?.kind !== "agent") throw new Error(`no agent ${label} #${nth}`);
  return found;
};
const promptOf = (s: ReturnType<typeof redAttempt>): string => {
  if (s.kind !== "effect" || s.effect.kind !== "agent") throw new Error("no agent");
  return s.effect.prompt;
};

/** The labels of attempt `a` from the checkout read to the commit id; `first`: the first-attempt gate runs. */
const gated = (a: number, first: boolean): string[] => [
  ...["head", "status", "check", "suite", "diff"].map((k) => `${k}:alpha:${a}`), ...(first ? [`pre_review:alpha:${a}:1`, `review:pre_review:alpha:${a}`] : []),
  `final_review:alpha:${a}:1`, `review:final_review:alpha:${a}`, `commit:alpha:${a}`, `commit-id:alpha:${a}`,
];
const redFirst = (a: number, first = true): string[] => [`implement:alpha:${a}`, `red-check:alpha:${a}`, `implement:alpha:${a}`, ...gated(a, first)];

const TURN: AskedTurn = { turn: "red", w: W0, round: 1, guides: ["typescript"] };
const TOLD: readonly ToldQuestion[] = [{ question: Q("unit"), qid: "q1", answer: "Seconds." }];
const RESUME = { kind: "resume", told: TOLD, declined: [] } as const;
const TEXT = resumeText(TOLD, []);
const NOTHING = { raised: [], evidence: [], flags: [] };

describe("the branch of one slice (C5, C10, C11)", () => {
  test("fresh: the guarded reset to the tip, then the attempt from the red turn, on the wave's sessions; accepted, with where it stands", () => {
    const r = run({ kind: "fresh", w: W0 });
    assert.deepEqual(r.labels, ["start:alpha:0", ...redFirst(0)]);
    assert.equal(cmdOf(r, "start:alpha:0"), resetCmd(branchOf("alpha"), TIP).cmd);
    assert.ok(r.effects.every((e) => e.kind === "evidence" || ("worktree" in e && e.worktree === "slice-alpha")));
    assert.deepEqual([...new Set(r.effects.flatMap((e) => (e.kind === "agent" && e.session !== null ? [e.session] : [])))], ["alpha-a0w3"]);
    assert.ok(cmdOf(r, "head:alpha:0").includes(TIP), "the attempt's base is the tip");
    const end = ends(r, "accepted");
    assert.equal(r.finish.status, "completed");
    assert.deepEqual(end.w, { ...W0, base: TIP, wave: 3, red: true });
    assert.deepEqual([end.outcome.id, end.outcome.attempts, end.outcome.checks.length], ["alpha", 1, 1]);
    assert.deepEqual(end.news.evidence.map((e) => e.label), ["review:pre_review:alpha:0", "review:final_review:alpha:0"]);
    assert.deepEqual([end.news.raised, end.news.flags], [[], []]);
  });

  test("begun again by the barrier: its turns are told why, and the branch does not tell the run again; a first attempt is told nothing", () => {
    const again = againFor("ruling", ["src/a b.ts", "x\ny"]);
    const r = run(beginAgain(W0, again));
    const note = 'This slice began again: a ruling gave another slice a path that an earlier attempt had built on ("src/a b.ts", "x\\ny"). Your tree is therefore not the one that attempt left: it holds none of that attempt\'s work. Read it before you write.';
    const turns = r.effects.filter((e) => e.kind === "agent" && e.label === "implement:alpha:1");
    assert.deepEqual(turns.map((e) => e.kind === "agent" && e.prompt.includes(note)), [true, true], "the red and the green turn");
    assert.equal("restart" in ends(r, "accepted").news, false, "the barrier has told it");

    const first = run({ kind: "fresh", w: W0 });
    assert.equal(agentOf(first, "implement:alpha:0").prompt.includes("began again"), false);
    assert.equal("restart" in ends(first, "accepted").news, false);

    const resumed = run({ ...RESUME, turn: { ...TURN, w: { ...W0, a: 1, again } } });
    assert.ok(agentOf(resumed, "implement:alpha:1").prompt.includes(note), "a turn that goes on is told again");
    assert.equal(ends(resumed, "accepted").news.restart, undefined, "it has not begun again once more");
  });

  test("begun again: the same, on the next attempt number; the gate of the first attempt runs while nothing has failed", () => {
    const r = run(beginAgain(W0, againFor("conflict", [])));
    assert.deepEqual(r.labels, ["start:alpha:1", ...redFirst(1)]);
    assert.equal(agentOf(r, "implement:alpha:1").session, "alpha-a1w3");
    assert.equal(agentOf(r, "implement:alpha:1").model, "sdlc-hybrid-implement");
    assert.equal(ends(r, "accepted").outcome.attempts, 2);
  });

  test("resume: the carry off the old base, its commit applied to the tip, then the turn's own prompt and the answers in the wave's session", () => {
    const r = run({ ...RESUME, turn: TURN });
    assert.deepEqual(r.labels, ["carry:alpha:0", "apply:alpha:0", ...redFirst(0)]);
    assert.equal(cmdOf(r, "carry:alpha:0"), carryCmd(branchOf("alpha"), BASE).cmd);
    assert.equal(cmdOf(r, "apply:alpha:0"), applyCmd(branchOf("alpha"), TIP, CARRIED).cmd);
    const first = agentOf(r, "implement:alpha:0");
    assert.equal(first.prompt, promptOf(redAttempt(CFG, CTX, { ...W0, base: TIP, wave: 3 })) + TEXT);
    assert.equal(first.session, "alpha-a0w3");
    ends(r, "accepted");
  });

  test("resume of a green turn carries the red check's output, of a fix turn the failure and the staged diff on the tip", () => {
    const green = run({ ...RESUME, turn: { ...TURN, w: { ...W0, red: true }, turn: "green", redOutput: "FAIL: red\n" } });
    assert.deepEqual(green.labels, ["carry:alpha:0", "apply:alpha:0", "implement:alpha:0", ...gated(0, true)]);
    const sent = agentOf(green, "implement:alpha:0").prompt;
    assert.ok(sent.includes("FAIL: red\n") && sent.endsWith(TEXT));
    const turn: AskedTurn = { turn: "fix", w: W1, round: 1, guides: [], fail: BOOM };
    const fix = run({ ...RESUME, turn });
    assert.deepEqual(fix.labels, ["carry:alpha:1", "apply:alpha:1", "fix-diff:alpha:1", "fix:alpha:1", ...gated(1, false)]);
    const read = resumeTurn(CFG, CTX, { ...turn, w: { ...W1, base: TIP, wave: 3 } }, TEXT);
    assert.equal(read.kind, "effect");
    if (read.kind !== "effect") return;
    const happy = happyWorld({ plan: { slices: [], suiteCheck: null }, design: designOf("low") }, new Map(), new IntegrationRepo(TIP));
    const asked = advanceAttempt(CFG, CTX, read.state, happy(read.effect));
    assert.ok(asked.kind === "effect" && asked.effect.kind === "agent");
    assert.deepEqual(agentOf(fix, "fix:alpha:1"), asked.effect);
    assert.equal(agentOf(fix, "fix:alpha:1").session, "alpha-f1w3");
  });

  test("rework: the carry, then the fix path on the rung the ladder named", () => {
    const r = run({ kind: "rework", w: W1, fail: BOOM });
    assert.deepEqual(r.labels, ["carry:alpha:1", "apply:alpha:1", "fix-diff:alpha:1", "fix:alpha:1", ...gated(1, false)]);
    assert.deepEqual([agentOf(r, "fix:alpha:1").model, agentOf(r, "fix:alpha:1").session], ["sdlc-hybrid-fix1", "alpha-f1w3"]);
    const s = fixAttempt(CFG, CTX, { ...W1, base: TIP, wave: 3 }, BOOM);
    assert.equal(cmdOf(r, "fix-diff:alpha:1"), s.kind === "effect" && s.effect.kind === "shell" ? s.effect.cmd : null);
    assert.ok(agentOf(r, "fix:alpha:1").prompt.includes("boom\n"));
    assert.equal(ends(r, "accepted").outcome.attempts, 2);
  });

  test("a carry that conflicts begins again, red first on the tip, on the same rung: a resumed slice as its next attempt, a reworked one as the attempt that was to be the fix", () => {
    const resumed = run({ ...RESUME, turn: TURN }, { "apply:alpha:0": shell(4) });
    assert.deepEqual(resumed.labels, ["carry:alpha:0", "apply:alpha:0", ...redFirst(1)]);
    const again = againFor("conflict", []);
    assert.deepEqual(ends(resumed, "accepted").w, { ...W0, a: 1, base: TIP, wave: 3, red: true, again });
    assert.deepEqual(ends(resumed, "accepted").news.restart, { sliceId: "alpha", attempt: 1, ...again });
    assert.equal(agentOf(resumed, "implement:alpha:1").prompt.includes(TEXT), false);
    const reworked = run({ kind: "rework", w: W1, fail: BOOM }, { "apply:alpha:1": shell(4) });
    assert.deepEqual(reworked.labels, ["carry:alpha:1", "apply:alpha:1", ...redFirst(1, false)]);
    assert.deepEqual([agentOf(reworked, "implement:alpha:1").model, agentOf(reworked, "implement:alpha:1").session], ["sdlc-hybrid-fix1", "alpha-a1w3"]);
    assert.deepEqual(ends(reworked, "accepted").w.history, W1.history);
    assert.deepEqual(ends(reworked, "accepted").news.restart, { sliceId: "alpha", attempt: 1, ...againFor("conflict", []) });
    assert.match(agentOf(reworked, "implement:alpha:1").prompt, /\nThis slice began again: the work of an earlier attempt did not merge with the accepted slices\. /);
  });

  test("a checkout out of bounds stops the slice at every start; any other failure of a start is the run's", () => {
    const starts: [BranchStart, string, string][] = [
      [{ kind: "fresh", w: W0 }, "start:alpha:0", "start of slice alpha (attempt 0)"], [{ ...RESUME, turn: TURN }, "carry:alpha:0", "unfinished work of slice alpha (attempt 0)"],
      [{ ...RESUME, turn: TURN }, "apply:alpha:0", "the work of slice alpha on the accepted slices (attempt 0)"],
    ];
    for (const [start, label, what] of starts) {
      const refused = run(start, { [label]: shell(3, "", "the checkout is not on x: nothing was changed\n") });
      assert.deepEqual(ends(refused, "stopped"), { kind: "stopped", news: NOTHING, failed: 0, message: `${what}: the checkout is not on x: nothing was changed` });
      assert.equal(refused.finish.status === "failed" && refused.finish.code, "HUMAN_STOP");
      assert.equal(refused.labels.at(-1), label);
      assert.equal(ends(run(start, { [label]: shell(128, "", "fatal: bad\n") }), "failed").message, `${what} exited 128: fatal: bad`);
      assert.equal(ends(run(start, { [label]: shell(null) }), "failed").message, `${what} was ended by a signal`);
      assert.equal(ends(run(start, { [label]: err("SHELL_FAILED", "spawn") }), "failed").message, `${what}: SHELL_FAILED: spawn`);
      assert.equal(ends(run(start, { [label]: ok("text") }), "failed").message, `${what}: unexpected result (a shell result)`);
    }
    const noId = run({ kind: "rework", w: W1, fail: BOOM }, { "carry:alpha:1": shell(0, "\n") });
    assert.equal(ends(noId, "failed").message, "unfinished work of slice alpha (attempt 1): unexpected result (a commit id)");
  });

  test("a blocking question ends the branch with the turn; what its attempts raised comes with it, in order", () => {
    const side = Q("side", { blocking: false });
    const r = run({ kind: "fresh", w: W0 }, { "implement:alpha:0": [asks(side), asks(Q("unit"), side)] });
    assert.equal(r.finish.status === "paused" && r.finish.reason, "consult");
    const end = ends(r, "asked");
    assert.deepEqual([end.turn.turn, end.turn.round, end.turn.w.wave, end.turn.w.base], ["green", 1, 3, TIP]);
    assert.deepEqual(end.news.raised, [
      { questions: [side], source: src() }, { questions: [Q("unit"), side], source: src({ turn: "green" }) },
    ]);
  });

  test("past the round cap the branch ends the turn itself, by the worker's own names, hands those questions over and goes on up the ladder", () => {
    const max = CFG.workflows.hybrid.guardian.maxRoundsPerTurn;
    const turn: AskedTurn = { ...TURN, w: { ...W0, red: true }, turn: "green", redOutput: "FAIL\n", round: max };
    const side = Q("side", { blocking: false });
    const r = run({ ...RESUME, turn }, { "implement:alpha:0": asks(Q("unit"), side, Q("path", { blocking: false, kind: "scope" })) });
    assert.deepEqual(r.labels.slice(0, 6), ["carry:alpha:0", "apply:alpha:0", "implement:alpha:0", "verify:alpha:1", "fix-diff:alpha:1", "fix:alpha:1"]);
    const { news, w } = ends(r, "accepted");
    assert.deepEqual(news.raised.map((x) => x.questions.map((x) => x.id)), [["unit", "side", "path"]]);
    assert.equal(w.history[0]?.failure.kind, "agent_failed");
    const { prompt } = agentOf(r, "fix:alpha:1");
    assert.ok(prompt.includes("- What about unit?\n- What about path?\n") && !prompt.includes("What about side?"));
    const one = structuredClone(CFG);
    one.workflows.hybrid.ladder.standard = [];
    const top: AskedTurn = { ...turn, w: { ...W0, red: true, rungs: RUNGS.slice(0, 1) } };
    assert.match(ends(run({ ...RESUME, turn: top }, { "implement:alpha:0": asks(Q("unit")) }, one), "stopped").message, new RegExp(`after ${max} rounds: unit$`));
  });

  test("with the guardian off no question blocks: they are handed over all the same", () => {
    const off = structuredClone(CFG);
    off.workflows.hybrid.guardian.enable = false;
    const r = run({ kind: "fresh", w: W0 }, { "implement:alpha:0": [asks(Q("unit")), null] }, off);
    assert.deepEqual(ends(r, "accepted").news.raised, [{ questions: [Q("unit")], source: src() }]);
  });

  test("the ladder's end is HUMAN_STOP with the number of the attempt that failed last, a failure of the run is not; both with their news", () => {
    const last = { ...W1, a: 6, rung: 4 };
    const r = run({ kind: "rework", w: last, fail: BOOM }, { "check:alpha:6": shell(1, "still red\n") });
    assert.deepEqual([r.finish.status === "failed" && r.finish.code, ends(r, "stopped").failed], ["HUMAN_STOP", 6]);
    assert.match(ends(r, "stopped").message, /^slice alpha: attempt 6 failed with check_failed; the ladder ends here\nstill red$/);
    const lost = run({ kind: "fresh", w: W0 }, { "implement:alpha:0": [asks(Q("side", { blocking: false })), null], "status:alpha:0": shell(128, "", "fatal: x") });
    assert.equal(ends(lost, "failed").message, "git status of slice alpha (attempt 0) exited 128: fatal: x");
    assert.equal(ends(lost, "failed").news.raised.length, 1);
    assert.notEqual(lost.finish.status === "failed" && lost.finish.code, "HUMAN_STOP");
  });

  test("a state the branch did not build ends it failed", () => {
    const b = waveBranch(CFG, CTX, { kind: "fresh", w: W0 }, TIP, 0);
    const good = b.start();
    assert.ok(!good.done);
    const state = good.state;
    for (const bad of [null, {}, { ...state, news: null }, { ...state, at: { step: "attempt", s: {} } }, { ...state, at: { step: "apply", start: { kind: "fresh", w: W0 } } }]) {
      const step = b.advance(bad as never, shell(0));
      assert.ok(step.done && step.outcome.status === "failed", JSON.stringify(bad));
    }
  });
});

describe("a wave's answer, read (C9)", () => {
  const alpha = { ...run({ kind: "fresh", w: W0 }).finish, id: "alpha", worktree: null };
  const beta = { ...run({ kind: "fresh", w: W0 }, { "implement:alpha:0": asks(Q("unit")) }).finish, id: "beta", worktree: null };

  test("one end per slice, by id; a branch the runner failed says so with its code", () => {
    const thrown = { id: "beta", status: "failed", code: "BRANCH_THROWN", message: "x is not a function", payload: null, worktree: null };
    const read = readWave({ waveIndex: 2, outcomes: [alpha, thrown] }, 2, ["alpha", "beta"]);
    assert.deepEqual(read?.map((e) => e.kind), ["accepted", "failed"]);
    assert.deepEqual(read?.[1], { kind: "failed", news: NOTHING, message: "slice beta: BRANCH_THROWN: x is not a function" });
  });

  test("an answer that is not this wave's is none: its index, a slice missing, one too many, another order, no list", () => {
    for (const value of [null, { waveIndex: 1, outcomes: [alpha, beta] }, { waveIndex: 2, outcomes: [alpha] }, { waveIndex: 2, outcomes: [beta, alpha] }, { waveIndex: 2, outcomes: [alpha, beta, beta] }, { waveIndex: 2, outcomes: {} }]) {
      assert.equal(readWave(value, 2, ["alpha", "beta"]), null, JSON.stringify(value).slice(0, 80));
    }
  });

  test("a payload that is no end of a branch fails that slice alone", () => {
    const p = alpha.payload as Record<string, object>;
    const t = beta.payload as Record<string, object>;
    const asked = { ...alpha, status: "paused", reason: "consult" };
    const bad: object[] = [
      { ...alpha, payload: null }, { ...alpha, payload: { ...p, w: null } }, { ...alpha, payload: { ...p, outcome: { ...p.outcome, id: "other" } } }, { ...alpha, payload: { ...p, outcome: {} } },
      { ...alpha, payload: { ...p, news: { ...p.news, evidence: [{ label: 1 }] } } }, { ...alpha, payload: { ...p, news: { ...p.news, flags: [{}] } } },
      { ...asked, payload: { ...t, turn: null } }, { ...asked, payload: { ...t, news: { ...t.news, raised: [] } } },
      { ...asked, payload: { ...t, news: { ...t.news, raised: [{ questions: [], source: null }] } } }, { ...alpha, status: "odd" },
    ];
    for (const outcome of bad) {
      const [first, second] = readWave({ waveIndex: 2, outcomes: [outcome, beta] }, 2, ["alpha", "beta"]) ?? [];
      assert.deepEqual([first?.kind, second?.kind], ["failed", "asked"], JSON.stringify(outcome).slice(0, 200));
      assert.match(first?.kind === "failed" ? first.message : "", /^slice alpha: unexpected result/);
    }
  });

  test("the guard on a start that waits: each kind with what its branch needs", () => {
    for (const s of [fresh(0), resume(0), rework(0)]) assert.ok(isBranchStart(JSON.parse(JSON.stringify(s))), s.kind);
    for (const s of [null, { kind: "fresh" }, { kind: "resume", turn: TURN }, { ...RESUME, turn: {} }, { ...RESUME, turn: TURN, told: [{ question: Q("unit"), qid: 1, answer: null }] },
      { ...RESUME, turn: TURN, told: [{ question: {}, qid: null, answer: null }] }, { ...RESUME, turn: TURN, declined: [{ path: "a" }] }, { kind: "rework", w: W1 }, { kind: "rework", w: W0, fail: BOOM }, { kind: "other", w: W0 }]) {
      assert.equal(isBranchStart(s), false, JSON.stringify(s));
    }
  });
});

describe("the resume text (F5)", () => {
  const told = (over: Partial<Question>, qid: string | null, answer: string | null): ToldQuestion => ({ question: Q("unit", over), qid, answer });

  test("each question with its evidence, its default and its answer, or that it has none; the paths that were declined; what the tree holds; after a blank line", () => {
    const text = resumeText([
      told({ question: "Seconds or\nms?", evidence: "src/a.ts:3\nsays ms", proposedDefault: "Keep\nms." }, "q4", "Keep your default for q4.\nAlways."),
      told({ id: "aside", blocking: false, question: "Rename it?", proposedDefault: "No." }, null, null),
    ], [{ path: "src/x.ts", role: "file" }]);
    assert.equal(text, [
      "", "An earlier session of this attempt asked these questions (\"your default\" in an answer is the proposed default):",
      "- unit (q4): Seconds or ms?", "  Evidence: src/a.ts:3 says ms", "  Proposed default: Keep ms.", "  Answer: Keep your default for q4. Always.",
      "- aside: Rename it?", "  Proposed default: No.", "  Not answered: go on with the proposed default.",
      "Not added to the slice's scope (slices.maxFiles): src/x.ts. Do not edit them; proceed without them.",
      "The tree holds that session's unfinished work, on the current base: go on from it and answer in the same format.", "",
    ].join("\n"));
    assert.equal(resumeText([told({}, "q1", "A.")], []).includes("Not added"), false);
  });

  test("its size: nothing of a question at the schema's limits is cut, every line has its bound, and the most an attempt can ask stays under pew's 10 MB", () => {
    const { properties: p } = SCHEMAS.impl.properties.questions.items;
    const answerMax = SCHEMAS.ruling.properties.rulings.items.properties.answer.maxLength;
    const full = (ch: string): ToldQuestion => told({
      id: "q".repeat(12), question: ch.repeat(p.question.maxLength), evidence: ch.repeat(p.evidence.maxLength), proposedDefault: ch.repeat(p.proposedDefault.maxLength),
    }, "q999", ch.repeat(answerMax));
    const bytes = (n: number, ch: string): number => Buffer.byteLength(resumeText(Array.from({ length: n }, () => full(ch)), []));
    const ascii = resumeText([full("x")], []);
    assert.equal(ascii.split("x").length - 1, p.question.maxLength + p.evidence.maxLength + p.proposedDefault.maxLength + answerMax);
    assert.ok(resumeText([full("\u{1f600}")], []).split("\n").every((l) => Buffer.byteLength(l) <= Math.max(ANSWER_LINE_BYTES, QUESTION_LINE_BYTES) + 32));
    // the config allows 5 rounds: a red turn asks 5 times and says something in passing with its work, then the green turn asks 5 times
    const most = SCHEMAS.impl.properties.questions.maxItems * (5 + 1 + 5);
    assert.ok(bytes(most, "\u{1f600}") < 10 * 1024 * 1024 / 4, String(bytes(most, "\u{1f600}")));
  });
});

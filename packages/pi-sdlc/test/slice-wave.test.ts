// One slice in a wave (`core/slice-wave.ts`; Package 2B-2, amendments C4, C5, C10, C11): which slices share a batch, what a
// ruling's paths invalidate, how a branch gets the slice's tree onto the new tip (on a real git, every command also run twice and
// cut), and the branch itself, from its start to the end it returns as JSON. What a wave makes of its branches is told by
// machine-wave.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { q } from "../src/core/commands.ts";
import type { ShellCommand, ShellOutput } from "../src/core/commands.ts";
import { applyCmd, beginAgain, carryCmd, chooseBatch, meetsPaths, readMove, resetCmd } from "../src/core/slice-wave.ts";
import type { BranchStart } from "../src/core/slice-wave.ts";
import type { AttemptFailure, Where } from "../src/core/slice-attempt.ts";
import type { Slice } from "../src/core/types.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import { slice } from "./support/sim.ts";

const BASE = "ba5e".repeat(10);
const BOOM: AttemptFailure = { kind: "regression", detail: "boom\n", findings: [] };

const where = (index: number, over: Partial<Where> = {}): Where =>
  ({ index, a: 0, rung: 0, red: false, rungs: ["m0", "m1", "m2"], history: [], base: BASE, wave: null, ...over });
const later = (index: number): Where => where(index, { a: 1, rung: 1, red: true, history: [{ rung: 0, red: true, failure: { kind: "regression", sig: "regression:1" } }] });
const fresh = (index: number): BranchStart => ({ kind: "fresh", w: where(index) });
const resume = (index: number): BranchStart => ({ kind: "resume", turn: { turn: "red", w: where(index), round: 1, guides: [] }, text: "\nanswers\n" });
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
    assert.deepEqual([["src/a.ts"], [".//src/a.ts"], ["test/a.test.ts"], ["src/ab.ts", "src"], []].map((paths) => meetsPaths(s, paths)), [true, true, true, false, false]);
  });

  test("a slice begun again: the next attempt number on the same rung, red first, its history as it was", () => {
    const w = later(0);
    assert.deepEqual(beginAgain(w), { kind: "fresh", w: { ...w, a: 2, red: false } });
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

  test("work that git does not know is a failure, not a conflict", async () => {
    await withRepo(LANDED, async (r) => {
      const read = readMove(await r.run(applyCmd(BRANCH, r.tip, "0".repeat(39) + "1")));
      assert.equal(read.kind, "failed");
      assertAt(r, r.tip);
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
    okOf(await each(resetCmd(BRANCH, r.tip)));
    assertAt(r, r.tip);
    assert.deepEqual(staged(r), []);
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
    assert.equal(Math.max(...most), 5, "the carry is the longest: symbolic-ref, merge-base, add, write-tree, commit-tree");
  });
});

// The repository's check at launch (0.6, part A), with real git and real processes: its worktree, its time limit, how it is
// stopped, and that neither a process nor a worktree is left.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runSuiteCheck } from "../src/adapter/suite-check.ts";
import type { SuiteEnd } from "../src/adapter/suite-check.ts";
import { leftNotice } from "../src/core/repo-checks.ts";
import { gitSandbox } from "./support/git.ts";

const box = gitSandbox("sdlc-suite-");
after(() => box.remove());

let made = 0;
/** A repository with one commit and an empty launch directory beside it. */
function setup() {
  const n = ++made;
  const repo = join(box.dir, `it's repo ${n}`);
  const dir = join(box.base, `it's launch ${n}`);
  for (const d of [repo, dir]) mkdirSync(d);
  const git = box.git(repo);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, ".gitignore"), "ignored\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const out = join(box.base, `out${n}`); // where a check writes what the test reads
  const run = (command: string, o: { ms?: number; signal?: AbortSignal; head?: string; dir?: string } = {}): Promise<SuiteEnd> =>
    runSuiteCheck({ repo, dir: o.dir ?? dir, command, head: o.head ?? git("rev-parse", "HEAD"), ms: o.ms ?? 60_000 }, o.signal ?? new AbortController().signal, { ...box.env, OUT: out });
  const nothingLeft = (): void => {
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("branch", "--list"), "* main");
  };
  return { repo, dir, git, out, run, nothingLeft, read: () => readFileSync(out, "utf8") };
}
const isRunning = (pid: string): boolean => {
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid.trim()}/status`, "utf8"));
  } catch {
    return false;
  }
};
const written = async (path: string): Promise<string> => {
  while (!existsSync(path) || readFileSync(path, "utf8") === "") await delay(10);
  return readFileSync(path, "utf8");
};
const GREEN: SuiteEnd = { outcome: { kind: "green" }, left: null };

describe("runSuiteCheck", () => {
  test("AC-A1: green: it ran in a detached worktree of the commit, without the checkout's ignored files; nothing is left", async () => {
    const w = setup();
    writeFileSync(join(w.repo, "ignored"), "x");
    const head = w.git("rev-parse", "HEAD");
    assert.deepEqual(await w.run('{ pwd; git rev-parse HEAD; git branch --show-current; LC_ALL=C ls -A; } >"$OUT"'), GREEN);
    assert.equal(w.read(), `${join(w.dir, "suite")}\n${head}\n.git\n.gitignore\na.txt\n`);
    w.nothingLeft();
  });

  test("red: how it ended and what it printed, both streams, without control characters", async () => {
    const w = setup();
    assert.deepEqual(await w.run(`printf '\\033[31mout\\033[0m\\n'; echo err >&2; exit 3`), { outcome: { kind: "red", why: "exited 3", output: "out\nerr" }, left: null });
    w.nothingLeft();
  });

  test("a check that a signal ends is red", async () => {
    const { outcome } = await setup().run("kill -HUP $$");
    assert.deepEqual(outcome, { kind: "red", why: "exited 129", output: "" });
  });

  test("of a long output the end is kept", async () => {
    const { outcome } = await setup().run("head -c 200000 /dev/zero | tr '\\0' x; echo; echo last; exit 1");
    assert.ok(outcome.kind === "red" && outcome.output.endsWith("x\nlast") && outcome.output.length <= 65536 && outcome.output.length > 60000);
  });

  test("over the time limit: red, and the check has ended", async () => {
    const w = setup();
    assert.deepEqual(await w.run('echo $$ >"$OUT"; echo begun; sleep 600', { ms: 1500 }), { outcome: { kind: "red", why: "timeout after 1.5 s", output: "begun" }, left: null });
    assert.ok(!isRunning(w.read()));
    w.nothingLeft();
  });

  test("a check that itself ends with 124, as an inner `timeout` does, was not over the limit", async () => {
    const { outcome } = await setup().run("exit 124");
    assert.deepEqual(outcome, { kind: "red", why: "exited 124", output: "" });
  });

  test("AC-A5: a command that is not there: no verdict, and the reason", async () => {
    const w = setup();
    const { outcome } = await w.run("no-such-command --all");
    assert.ok(outcome.kind === "error" && /^check could not run \(exit 127\): .*no-such-command.*not found/.test(outcome.why), JSON.stringify(outcome));
    w.nothingLeft();
  });

  test("AC-A5: no worktree: no verdict, and git's words", async () => {
    const w = setup();
    const { outcome } = await w.run("true", { head: "f".repeat(40) });
    assert.ok(outcome.kind === "error" && /^git worktree add exited 128: fatal: /.test(outcome.why), JSON.stringify(outcome));
    w.nothingLeft();
  });

  test("a check that writes, commits and leaves a program: the checkout and its branches stay, the program ends", async () => {
    const w = setup();
    assert.deepEqual(await w.run('mkdir new; echo x >new/f; echo b >a.txt; git add -A; git commit -qm c; sleep 600 & echo $! >"$OUT"'), GREEN);
    assert.ok(!isRunning(w.read()));
    w.nothingLeft();
  });

  test("the check has the environment it is given, as it is, and no input", async () => {
    const w = setup();
    assert.deepEqual(await w.run('env | grep -c "^GIT_OPTIONAL_LOCKS=" >"$OUT"; echo "$HOME" >>"$OUT"; cat >>"$OUT"'), GREEN);
    assert.equal(w.read(), `0\n${box.home}\n`);
  });

  test("a repository with a submodule, which the check fills: the worktree still goes", async () => {
    const w = setup();
    const lib = setup();
    w.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib.repo, "lib");
    w.git("commit", "-qm", "lib");
    assert.deepEqual(await w.run('export LC_ALL=C; ls -A lib >"$OUT"; git -c protocol.file.allow=always submodule --quiet update --init && ls -A lib >>"$OUT"'), GREEN);
    assert.equal(w.read(), ".git\n.gitignore\na.txt\n", "empty until the check fills it, as in the run's worktrees");
    w.nothingLeft();
  });

  test("two launches of one repository at once do not meet", async () => {
    const w = setup();
    const other = join(box.base, "launch-other");
    mkdirSync(other);
    const each = 'echo mine >mine; sleep 0.5; test "$(git status --porcelain)" = "?? mine"';
    assert.deepEqual(await Promise.all([w.run(each), w.run(each, { dir: other })]), [GREEN, GREEN]);
    assert.deepEqual(readdirSync(other), []);
    w.nothingLeft();
  });

  test("a worktree that cannot be removed is named, and the command that the owner is told removes it", async () => {
    const w = setup();
    const { outcome, left } = await w.run("mkdir d; touch d/f; chmod a-w d");
    assert.deepEqual([outcome.kind, left], ["green", join(w.dir, "suite")]);
    const command = leftNotice(left ?? "", w.repo).split("To remove it: ")[1];
    assert.equal(box.sh(command, box.base).status, 0, command);
    w.nothingLeft();
  });
});

describe("a stop", () => {
  test("ends the check and what it has started, and removes the worktree", async () => {
    const w = setup();
    const stop = new AbortController();
    const end = w.run('sleep 600 & echo "$! $$" >"$OUT"; wait', { signal: stop.signal });
    const pids = (await written(w.out)).trim().split(" ");
    assert.deepEqual(pids.map(isRunning), [true, true]);
    stop.abort();
    assert.deepEqual(await end, { outcome: { kind: "stopped" }, left: null });
    assert.deepEqual(pids.map(isRunning), [false, false]);
    w.nothingLeft();
  });

  test("a check that ignores TERM is killed, before `timeout` would do it after 10 s", async () => {
    const w = setup();
    const stop = new AbortController();
    const end = w.run(`trap '' TERM; echo $$ >"$OUT"; while :; do sleep 0.1; done`, { signal: stop.signal });
    const pid = await written(w.out);
    const begun = performance.now();
    stop.abort();
    assert.equal((await end).outcome.kind, "stopped");
    assert.ok(performance.now() - begun < 8000);
    assert.ok(!isRunning(pid));
    w.nothingLeft();
  });

  test("before the start: nothing runs", async () => {
    const w = setup();
    assert.deepEqual(await w.run('echo ran >"$OUT"', { signal: AbortSignal.abort() }), { outcome: { kind: "stopped" }, left: null });
    assert.ok(!existsSync(w.out));
    w.nothingLeft();
  });
});

// `/sdlc-hybrid` in a repository that names its check (0.6, part A): the check runs before the call, and only its verdict and
// the owner let a run start. The check itself is a fake here (test/suite-check.test.ts has the real one).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { makeCommand } from "../src/adapter/command.ts";
import type { SuiteEnd, SuiteWork } from "../src/adapter/suite-check.ts";
import { checkFirst } from "../src/adapter/suite-launch.ts";
import { START_NOTICE, buildLaunchCall } from "../src/core/launch.ts";
import type { LaunchCall } from "../src/core/launch.ts";
import { consentQuestions, finalConsentQuestions, leftNotice } from "../src/core/repo-checks.ts";
import { CHECKS_KEY, HEAD, HOME, NONCE, REPO, checksFile, cleanRepo, failedChecks, makeWorld } from "./support/command-world.ts";
import type { WorldOptions } from "./support/command-world.ts";

const TASK = "fix the bug";
const COMMAND = "nix flake check";
const DIR = `${HOME}/.pi/agent/pi-sdlc/launch/${NONCE}`;
const WORK: SuiteWork = { repo: REPO, dir: DIR, command: COMMAND, head: HEAD, ms: 1000 };
const RED: SuiteEnd = { outcome: { kind: "red", why: "exited 1", output: "ok 1\nleaks: spec.md:93" }, left: null };
const RUNNING = /^The repository's check is running/;
const IS_RED = /^The repository's check is red/;
const START = "Start anyway: the task repairs it";
const STOP = "Stop the check, do not start";
const CONSENT = /^pi does not trust this project/;
const LAST_PART = /, part 3 of 3: /;
const withFile = (o: WorldOptions = {}): WorldOptions => ({ git: { ...cleanRepo(), ...checksFile(JSON.stringify({ version: 1, suiteCheck: COMMAND })) }, ...o });
/** The second command a repository may name, and a world whose HEAD names both. */
const FINAL_COMMAND = "npm run test:all";
const FINAL_ASK = /^pi does not trust this project\. The final check /;
const withBoth = (o: WorldOptions = {}): WorldOptions => ({
  git: { ...cleanRepo(), ...checksFile(JSON.stringify({ version: 1, suiteCheck: COMMAND, finalCheck: FINAL_COMMAND })) },
  ...o,
});

async function launch(o: WorldOptions) {
  const w = makeWorld(o);
  await makeCommand(w.deps).handler(TASK, w.ctx);
  return w;
}
type World = ReturnType<typeof makeWorld>;
const sent = (w: World): LaunchCall[] => w.log.sent.map((m) => JSON.parse(String(m).split("\n")[1]) as LaunchCall);
const lastNote = (w: World) => w.log.notes.at(-1)!;
/** Nothing was started, and nothing of the launch is left. */
function notStarted(w: World): void {
  assert.deepEqual([w.log.sent, w.log.entries, w.log.removed], [[], [], [DIR]]);
  assert.ok(!w.log.notes.some((n) => n.message.includes(START_NOTICE)));
}
/** A check that runs until it is stopped or `end` is called. */
function running() {
  let end: (e: SuiteEnd) => void = () => undefined;
  let begun = false;
  const suite: WorldOptions["suite"] = (_work, stop) => new Promise((done) => {
    end = done;
    stop.addEventListener("abort", () => done({ outcome: { kind: "stopped" }, left: null }), { once: true });
    begun = true;
  });
  return { suite, hasBegun: () => begun, end: (e: SuiteEnd = { outcome: { kind: "green" }, left: null }) => end(e) };
}
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
async function until(holds: () => boolean): Promise<void> {
  for (let tries = 0; !holds(); tries++) {
    if (tries === 500) throw new Error("it never came");
    await settle();
  }
}

describe("the verdict", () => {
  test("AC-A1: green: told what runs, checked, checked again, then sent with the verdict", async () => {
    const w = await launch(withFile());
    assert.deepEqual(w.log.events, ["launchDir", "notify:info", "ask", "suite", "notify:info", "record", "entry", "send"]);
    assert.deepEqual(w.log.notes.map((n) => n.message), [
      "Checking the repository first: nix flake check at 0123456 (at most 15 min). No model is called before it ends.", START_NOTICE,
    ]);
    assert.deepEqual(w.log.suites, [{ repo: REPO, dir: DIR, command: COMMAND, head: HEAD, ms: 900_000 }]);
    assert.deepEqual(sent(w), [buildLaunchCall({ task: TASK, seed: "deadbeef", nonce: NONCE, startContext: [], repo: REPO, suite: { command: COMMAND, head: HEAD, verdict: "green" } }, 4)]);
    assert.deepEqual(w.log.records, sent(w));
    assert.deepEqual([w.log.removed, w.log.outputs], [[], []]);
  });

  test("AC-A2: red and `Do not start`, or Esc: the end of the output is shown, nothing is sent, nothing is left", async () => {
    for (const answer of ["Do not start", undefined]) {
      const w = await launch(withFile({ suite: RED, answers: [[IS_RED, answer]] }));
      notStarted(w);
      const shown = w.log.notes.find((n) => n.type === "error")!.message;
      assert.equal(shown, "The repository's check is red at 0123456 (exited 1): nix flake check\nok 1\nleaks: spec.md:93");
      assert.deepEqual(w.log.asked[1].options, ["Do not start", START], "the first one is what a careless Enter gives");
      assert.deepEqual(lastNote(w), { message: "sdlc-hybrid: not started: the repository's check is red", type: "info" });
    }
  });

  test("AC-A3: red and `Start anyway`: the verdict and the file with the output", async () => {
    const w = await launch(withFile({ suite: RED, answers: [[IS_RED, START]] }));
    assert.deepEqual(sent(w)[0].args.suite, { command: COMMAND, head: HEAD, verdict: "red", output: `${DIR}/suite.txt` });
    assert.deepEqual(w.log.outputs, [{ path: `${DIR}/suite.txt`, text: "ok 1\nleaks: spec.md:93\n" }]);
    assert.deepEqual([lastNote(w).message, w.log.removed], [START_NOTICE, []]);
  });

  test("AC-A4: red without a dialog: as `Do not start`, and nothing is asked", async () => {
    const w = makeWorld({ suite: RED, mode: "print" });
    assert.deepEqual(await checkFirst(w.deps, w.ctx, WORK, new AbortController().signal), { ok: false, why: "the repository's check is red", type: "info" });
    assert.deepEqual(w.log.asked, []);
  });

  test("AC-A5: no verdict: the launch ends with the reason, no question", async () => {
    const w = await launch(withFile({ suite: { outcome: { kind: "error", why: "check could not run (exit 127): nix: not found" }, left: null }, answers: [[IS_RED, START]] }));
    notStarted(w);
    assert.deepEqual(lastNote(w), { message: "sdlc-hybrid: cannot start: the repository's check gave no verdict: check could not run (exit 127): nix: not found", type: "error" });
    assert.equal(w.log.asked.length, 1);
  });

  test("AC-A6: no file: the call and the steps of 0.5, one notice, and nothing runs", async () => {
    const w = await launch({});
    assert.deepEqual(w.log.events, ["notify:info", "launchDir", "record", "entry", "send"]);
    assert.ok(lastNote(w).message.startsWith(`${START_NOTICE}\nThis repository names no check`));
    assert.equal(JSON.stringify(sent(w)[0]), JSON.stringify(buildLaunchCall({ task: TASK, seed: "deadbeef", nonce: NONCE, startContext: [], repo: REPO }, 4)));
    assert.deepEqual([w.log.suites, w.log.asked, w.log.status], [[], [], []]);
  });

  test("AC-A7: a broken file: nothing runs", async () => {
    const w = await launch({ git: { ...cleanRepo(), ...checksFile('{"version":1,"suiteCheck":"x","slow":true}') } });
    assert.deepEqual([w.log.suites, w.log.launchDirs, w.log.sent], [[], [], []]);
    assert.ok(lastNote(w).message.includes("P14 .pi-sdlc/checks.json: slow: unknown key"));
  });

  test("a launch directory that cannot be made: nothing runs", async () => {
    const w = await launch(withFile({ launchDirFails: "ENOSPC" }));
    assert.deepEqual([w.log.suites, w.log.sent], [[], []]);
  });

  test("a worktree that is left is named, and the run starts", async () => {
    const w = await launch(withFile({ suite: { outcome: { kind: "green" }, left: `${DIR}/suite` } }));
    assert.ok(w.log.notes.some((n) => n.type === "warning" && n.message === leftNotice(`${DIR}/suite`, REPO)));
    assert.equal(w.log.sent.length, 1);
  });
});

describe("a repository that names `finalCheck` beside `suiteCheck`", () => {
  test("AC-1: green: the call carries the final check as written and the verdict on the suite check, and nothing else changes", async () => {
    const w = await launch(withBoth());
    assert.deepEqual(w.log.events, ["launchDir", "notify:info", "ask", "suite", "notify:info", "record", "entry", "send"]);
    assert.deepEqual(w.log.asked.map((d) => d.title), ["The repository's check is running: nix flake check. Esc stops it."]);
    assert.deepEqual(sent(w), [buildLaunchCall({ task: TASK, seed: "deadbeef", nonce: NONCE, startContext: [], repo: REPO, suite: { command: COMMAND, head: HEAD, verdict: "green" }, finalCheck: FINAL_COMMAND }, 4)]);
    assert.deepEqual(w.log.records, sent(w));
  });

  test("AC-1: the suite check is red and the owner starts anyway: the call still carries the final check and the red verdict", async () => {
    const w = await launch(withBoth({ suite: RED, answers: [[IS_RED, START]] }));
    assert.deepEqual(sent(w)[0].args.suite, { command: COMMAND, head: HEAD, verdict: "red", output: `${DIR}/suite.txt` });
    assert.equal(sent(w)[0].args.finalCheck, FINAL_COMMAND);
    assert.deepEqual(w.log.records, sent(w));
  });

  test("NEG-1: the final check never runs at launch: the runner is called once, with the suite check, and the notices name only it", async () => {
    const w = await launch(withBoth());
    assert.deepEqual(w.log.suites, [{ repo: REPO, dir: DIR, command: COMMAND, head: HEAD, ms: 900_000 }]);
    assert.deepEqual(w.log.notes.filter((n) => n.message.includes(FINAL_COMMAND)), [], "no notice names the final check");
    assert.ok(w.log.notes.some((n) => n.message.startsWith("Checking the repository first: nix flake check at 0123456 (at most 15 min)")));
  });

  test("AC-2: untrusted: the final check's dialogs come after the check's, all before anything runs; all allowed, it runs and the call is sent", async () => {
    const w = await launch(withBoth({ trusted: false, answers: [[FINAL_ASK, "Run it"], [CONSENT, "Run it"]] }));
    assert.deepEqual(w.log.events, ["launchDir", "ask", "ask", "notify:info", "ask", "suite", "notify:info", "record", "entry", "send"]);
    assert.deepEqual(w.log.asked.map((d) => [d.title, d.options]), [
      [consentQuestions(COMMAND, HEAD, REPO)[0], ["Do not start", "Run it"]],
      [finalConsentQuestions(FINAL_COMMAND, HEAD, REPO)[0], ["Do not start", "Run it"]],
      ["The repository's check is running: nix flake check. Esc stops it.", ["Keep checking, close this dialog", STOP]],
    ]);
    assert.deepEqual(w.log.suites, [{ repo: REPO, dir: DIR, command: COMMAND, head: HEAD, ms: 900_000 }]);
    assert.equal(w.log.sent.length, 1);
  });

  test("AC-2: a long final check: its parts are shown one after the other, and it runs only after the last part was allowed", async () => {
    const finalCheck = "x".repeat(1500);
    const git = { ...cleanRepo(), ...checksFile(JSON.stringify({ version: 1, suiteCheck: COMMAND, finalCheck })) };
    const next = "Show the next part";
    const all = await launch({ git, trusted: false, answers: [[LAST_PART, "Run it"], [FINAL_ASK, next], [CONSENT, "Run it"]] });
    assert.deepEqual(all.log.asked.map((d) => d.options), [
      ["Do not start", "Run it"],
      ["Do not start", next],
      ["Do not start", next],
      ["Do not start", "Run it"],
      ["Keep checking, close this dialog", STOP],
    ]);
    assert.deepEqual(all.log.suites, [{ repo: REPO, dir: DIR, command: COMMAND, head: HEAD, ms: 900_000 }]);
    assert.equal(all.log.sent.length, 1);
    const some = await launch({ git, trusted: false, answers: [[LAST_PART, "Do not start"], [FINAL_ASK, next], [CONSENT, "Run it"]] });
    notStarted(some);
    assert.deepEqual(some.log.suites, []);
    assert.deepEqual(lastNote(some), { message: "sdlc-hybrid: not started: you did not let the repository's final check run", type: "info" });
  });

  test("AC-4: `Do not start`, Esc or a closed dialog on a final check question: nothing runs, no call is sent, the launch dir is removed", async () => {
    for (const [mode, answer] of [["tui", "Do not start"], ["tui", undefined], ["rpc", undefined]] as const) {
      const w = await launch(withBoth({ mode, trusted: false, answers: [[FINAL_ASK, answer], [CONSENT, "Run it"]] }));
      notStarted(w);
      assert.deepEqual(w.log.suites, []);
      assert.deepEqual(w.log.notes, [{ message: "sdlc-hybrid: not started: you did not let the repository's final check run", type: "info" }]);
    }
  });

  test("AC-2: `checkFirst` takes the final check as its fifth argument: its dialogs come after the check's, before the check runs", async () => {
    const w = makeWorld({ trusted: false, answers: [[FINAL_ASK, "Run it"], [CONSENT, "Run it"]] });
    const r = await checkFirst(w.deps, w.ctx, WORK, new AbortController().signal, FINAL_COMMAND);
    assert.ok(r.ok);
    assert.deepEqual(r.suite, { command: COMMAND, head: HEAD, verdict: "green" });
    assert.deepEqual(w.log.asked.map((d) => d.title), [
      consentQuestions(COMMAND, HEAD, REPO)[0],
      finalConsentQuestions(FINAL_COMMAND, HEAD, REPO)[0],
      "The repository's check is running: nix flake check. Esc stops it.",
    ]);
    assert.deepEqual(w.log.suites, [WORK]);
  });
});

test("print and JSON mode, where pi ends before a run can begin: refused before anything is done", async () => {
  const w = await launch(withFile({ mode: "print", active: [] }));
  assert.deepEqual(w.log.failed, ["sdlc-hybrid: cannot start: in this mode pi ends before a run can begin; launch in the terminal, in pi-web or in RPC mode"]);
  assert.deepEqual([w.log.events, w.log.exec, w.log.setActiveTools], [[], [], []]);
});

describe("a project that pi does not trust", () => {
  test("the owner sees the whole command and the repository first; it runs once he allows it", async () => {
    for (const trusted of [false, "unknown"] as const) {
      const w = await launch(withFile({ trusted, answers: [[CONSENT, "Run it"]] }));
      assert.deepEqual(w.log.events.slice(0, 5), ["launchDir", "ask", "notify:info", "ask", "suite"], "nothing ran before the answer");
      assert.deepEqual(w.log.asked[0], { title: consentQuestions(COMMAND, HEAD, REPO)[0], options: ["Do not start", "Run it"], closed: false });
      assert.equal(w.log.sent.length, 1);
    }
  });

  test("`Do not start`, Esc, or a dialog that a client closed by itself: nothing runs, nothing is left", async () => {
    for (const [mode, answer] of [["tui", "Do not start"], ["tui", undefined], ["rpc", undefined]] as const) {
      const w = await launch(withFile({ mode, trusted: false, answers: [[CONSENT, answer]] }));
      notStarted(w);
      assert.deepEqual(w.log.suites, []);
      assert.deepEqual(w.log.notes, [{ message: "sdlc-hybrid: not started: you did not let the repository's check run", type: "info" }]);
    }
  });

  test("a long command: it runs only after the last part was shown", async () => {
    const git = { ...cleanRepo(), ...checksFile(JSON.stringify({ version: 1, suiteCheck: "x".repeat(1500) })) };
    const next = "Show the next part";
    const all = await launch({ git, trusted: false, answers: [[LAST_PART, "Run it"], [CONSENT, next]] });
    assert.deepEqual(all.log.asked.slice(0, 3).map((d) => d.options), [["Do not start", next], ["Do not start", next], ["Do not start", "Run it"]]);
    assert.equal(all.log.sent.length, 1);
    const some = await launch({ git, trusted: false, answers: [[LAST_PART, "Do not start"], [CONSENT, next]] });
    notStarted(some);
    assert.deepEqual([some.log.suites, some.log.asked.length], [[], 3]);
  });

  test("without a dialog: nothing runs, and the reason", async () => {
    const w = makeWorld({ mode: "print", trusted: false, answers: [[CONSENT, "Run it"]] });
    assert.deepEqual(await checkFirst(w.deps, w.ctx, WORK, new AbortController().signal), {
      ok: false, why: "pi does not trust this project, and there is no dialog here to ask whether the repository's check may run", type: "error",
    });
    assert.deepEqual([w.log.suites, w.log.asked], [[], []]);
  });

  test("no check is named: nothing is asked", async () => {
    const w = await launch({ trusted: false });
    assert.deepEqual([w.log.asked, w.log.sent.length], [[], 1]);
  });

  test("pi ends while the owner is asked: the dialog closes, nothing runs", async () => {
    const w = makeWorld(withFile({ trusted: false }));
    const command = makeCommand(w.deps);
    const done = command.handler(TASK, w.ctx);
    await until(() => w.log.asked.length === 1);
    await command.close();
    await done;
    notStarted(w);
    assert.deepEqual([w.log.suites, w.log.notes, w.log.asked[0].closed], [[], [], true]);
  });
});

describe("after the check the prechecks run once more", () => {
  const during = (change: (git: World["git"]) => void) => {
    const w = makeWorld(withFile({ suite: async () => (change(w.git), { outcome: { kind: "green" }, left: null }) }));
    return makeCommand(w.deps).handler(TASK, w.ctx).then(() => w);
  };

  test("AC-A8: HEAD has moved: the launch ends and says so", async () => {
    const moved = "9".repeat(40);
    const w = await during((git) => {
      git["rev-parse --verify --quiet HEAD"] = { code: 0, stdout: `${moved}\n` };
      git[CHECKS_KEY.replace(HEAD, moved)] = { code: 0, stdout: "" };
    });
    notStarted(w);
    assert.deepEqual(lastNote(w), { message: "sdlc-hybrid: cannot start: HEAD moved from 0123456 to 9999999 while the repository's check ran; run /sdlc-hybrid again", type: "error" });
  });

  test("the checkout is no longer clean: P7", async () => {
    const w = await during((git) => void (git["status --porcelain --untracked-files=normal"] = { code: 0, stdout: " M a\n" }));
    notStarted(w);
    assert.deepEqual(failedChecks(lastNote(w).message), ["P7"]);
  });

  test("a session that has become busy: the launch waits for it", async () => {
    let free: () => void = () => undefined;
    let busy = false;
    const w = makeWorld(withFile({ mode: "rpc", idle: () => !busy, untilIdle: () => new Promise((done) => (free = done)), suite: async () => (busy = true, { outcome: { kind: "green" }, left: null }) }));
    const done = makeCommand(w.deps).handler(TASK, w.ctx);
    await settle();
    assert.deepEqual(w.log.sent, []);
    busy = false;
    free();
    await done;
    assert.equal(w.log.sent.length, 1);
  });
});

describe("while the check runs", () => {
  test("the owner sees a dialog and a line in the footer; both go with the check", async () => {
    const check = running();
    const w = makeWorld(withFile({ suite: check.suite }));
    const done = makeCommand(w.deps).handler(TASK, w.ctx);
    await until(check.hasBegun);
    assert.deepEqual(w.log.asked, [{ title: "The repository's check is running: nix flake check. Esc stops it.", options: ["Keep checking, close this dialog", STOP], closed: false }]);
    assert.deepEqual(w.log.status, ["sdlc-hybrid: checking 0123456, 0:00 of at most 15 min"]);
    check.end();
    await done;
    assert.deepEqual([w.log.asked[0].closed, w.log.status.at(-1), w.log.sent.length], [true, undefined, 1]);
  });

  test("a stop in the dialog, or Esc in the terminal: the check is stopped, no run, nothing left", async () => {
    for (const answer of [STOP, undefined]) {
      const w = await launch(withFile({ suite: running().suite, answers: [[RUNNING, answer]] }));
      notStarted(w);
      assert.deepEqual(lastNote(w), { message: "sdlc-hybrid: not started: you stopped the repository's check", type: "info" });
    }
  });

  test("the closed dialog of the terminal, or one that a client closed by itself: the check goes on", async () => {
    for (const [mode, answer] of [["tui", "Keep checking, close this dialog"], ["rpc", undefined]] as const) {
      const check = running();
      const w = makeWorld(withFile({ mode, suite: check.suite, answers: [[RUNNING, answer]] }));
      const done = makeCommand(w.deps).handler(TASK, w.ctx);
      await until(check.hasBegun);
      await settle();
      check.end();
      await done;
      assert.equal(w.log.sent.length, 1, mode);
    }
  });

  test("a second launch of the session is refused, the first goes on", async () => {
    const check = running();
    const w = makeWorld(withFile({ mode: "rpc", suite: check.suite }));
    const { handler } = makeCommand(w.deps);
    const first = handler(TASK, w.ctx);
    await until(check.hasBegun);
    await handler("another task", w.ctx);
    assert.deepEqual(lastNote(w), { message: "sdlc-hybrid: cannot start: another launch of this session is not done yet", type: "error" });
    check.end();
    await first;
    assert.deepEqual(sent(w).map((c) => c.args.task), [TASK]);
    const second = handler("another task", w.ctx);
    await until(() => w.log.suites.length === 2);
    check.end();
    await second;
    assert.equal(w.log.sent.length, 2, "it is free again");
  });
});

describe("pi ends, or opens another session", () => {
  test("while the check runs: it is stopped, nothing is left when `close` is done, and the session is not touched again", async () => {
    const check = running();
    const w = makeWorld(withFile({ suite: check.suite }));
    const command = makeCommand(w.deps);
    const done = command.handler(TASK, w.ctx);
    await until(check.hasBegun);
    const before = structuredClone([w.log.notes, w.log.status]);
    await command.close();
    assert.deepEqual(w.log.removed, [DIR]);
    await done;
    assert.deepEqual([w.log.notes, w.log.status, w.log.sent], [...before, []]);
  });

  test("a further Ctrl-C while the check is ended does not end pi before it", async () => {
    let gone: () => void = () => undefined;
    const w = makeWorld(withFile({ suite: (_work, stop) => new Promise((done) => {
      stop.addEventListener("abort", () => (gone = () => done({ outcome: { kind: "stopped" }, left: null })), { once: true });
    }) }));
    const command = makeCommand(w.deps);
    const listeners = (): number => process.listenerCount("SIGINT");
    const none = listeners();
    void command.handler(TASK, w.ctx);
    await until(() => w.log.suites.length === 1);
    assert.equal(listeners(), none, "before the end the key is pi's");
    const closed = command.close();
    assert.equal(listeners(), none + 1);
    gone();
    await closed;
    assert.equal(listeners(), none);
  });

  test("while the owner is asked about a red check: the dialog closes, nothing starts", async () => {
    const w = makeWorld(withFile({ suite: RED }));
    const command = makeCommand(w.deps);
    const done = command.handler(TASK, w.ctx);
    await until(() => w.log.asked.length === 2);
    await command.close();
    await done;
    notStarted(w);
  });

  test("while the launch waits for the session: nothing starts", async () => {
    const w = makeWorld(withFile({ untilIdle: () => new Promise(() => undefined) }));
    const command = makeCommand(w.deps);
    const done = command.handler(TASK, w.ctx);
    await until(() => w.log.asked[0]?.closed === true);
    await command.close();
    await done;
    notStarted(w);
  });

  test("a command that pi had in its queue starts nothing", async () => {
    const w = makeWorld(withFile());
    const command = makeCommand(w.deps);
    await command.close();
    await command.handler(TASK, w.ctx);
    assert.deepEqual(w.log.events, []);
  });
});

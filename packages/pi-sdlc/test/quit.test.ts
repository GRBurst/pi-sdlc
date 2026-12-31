// What becomes of a run whose call pi has aborted (`src/adapter/quit.ts`): which `stopped` is set back and what is written, that nothing is
// written when pew's state or pew's store is not as expected, and what the transcript says; and what pi waits for when it leaves a session. `Pew` keeps one run as pew 6.4.0 does; the real
// pew is under test in checks/real-pew/quit.test.ts and esc.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { makeQuit } from "../src/adapter/quit.ts";
import type { RunStoreClass } from "../src/adapter/usage.ts";
import { ended, notBegun, over, waits } from "../src/core/stopped-run.ts";

type Run = Record<string, unknown>;

/** The state pew leaves of a run whose foreground call was aborted. */
const STOPPED: Run = {
  id: "r1", workflowName: "sdlc-hybrid", cwd: "/repo", sessionId: "s", state: "stopped", agents: [{ id: "r1:1", state: "cancelled" }], agentSessions: [],
  delivery: { mode: "foreground", state: "delivered", toolCallId: "call-1" }, error: { code: "CANCELLED", message: "Workflow cancelled", failedAt: "a/b" }, failedAt: "a/b", events: [{ type: "log", message: "hi" }],
};
/** pew's event of it. */
const EVENT = { runId: "r1", sessionId: "s", workflowName: "sdlc-hybrid", cwd: "/repo", previousState: "running", state: "stopped", reason: "CANCELLED", errorCode: "CANCELLED" };
const STOP = { ...EVENT, reason: "stopped", errorCode: undefined };
const RUN = { slug: "a-flag", runId: "r1" };
const OTHER = { slug: "a-flag", runId: "r0" };

const listeners = process.listenerCount("SIGINT");
/** How often SIGINT is held. */
const held = (): number => process.listenerCount("SIGINT") - listeners;

interface Options {
  /** The run at each read, the last one for every later read. */
  readonly states?: readonly unknown[];
  readonly runs?: readonly string[];
  /** Replaces methods of pew's store. */
  readonly store?: Record<string, unknown>;
  /** A project whose store cannot be opened. */
  readonly gone?: string;
  /** The nonces of the launches that no run has begun with. */
  readonly pending?: readonly string[];
}

function pew({ states = [STOPPED], runs = ["r1"], store = {}, gone, pending = [] }: Options = {}) {
  const log = { made: [] as unknown[][], reads: 0, written: [] as unknown[], slept: 0, told: [] as string[], pending: new Set(pending) };
  const now = (): unknown => structuredClone(states[Math.min(log.reads, states.length) - 1] ?? states[0]);
  class Pew {
    constructor(...args: unknown[]) {
      if (gone !== undefined && args[0] === gone) throw new Error("no such project");
      log.made.push(args);
      Object.assign(this, store);
    }
    async loadStatus(): Promise<unknown> {
      log.reads++;
      return now();
    }
    async load(): Promise<unknown> {
      return { run: now(), snapshot: { args: { nonce: "n1", slug: "a-flag" } } };
    }
    async updateState(update: (run: unknown) => unknown): Promise<unknown> {
      const next = await update(now());
      log.written.push(next);
      return next;
    }
  }
  const quit = makeQuit({
    RunStore: Pew as RunStoreClass,
    runs: new Map(runs.map((id) => [id, RUN.slug])),
    launches: { discard: (nonce) => log.pending.delete(nonce) },
    tell: (text) => void log.told.push(text),
    sleep: async (ms) => void ((log.slept += ms), await tick()),
  });
  return { quit, log };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await tick(); };

/** The run as a crash leaves it. */
const resumable = (run: Run): Run => {
  const { error: _e, failedAt: _f, ...rest } = run;
  return { ...rest, state: "interrupted", delivery: { ...(run.delivery as Run), state: "attached" } };
};

describe("quit: which run it sets back", () => {
  test("a run that pew stopped because its call was aborted, at once: interrupted, attached, no error; the rest as it was; the transcript says that it waits", async () => {
    const { quit, log } = pew();
    quit.stateChanged(EVENT);
    await settle();
    assert.deepEqual(log.made, [["/repo", "s", "r1"]]);
    assert.deepEqual(log.written, [resumable(STOPPED)]);
    assert.equal(log.slept, 0, "nothing to wait for");
    assert.deepEqual(log.told, [waits(RUN)]);
    await quit.callEnded();
    assert.deepEqual([log.written.length, log.told.length], [1, 1], "once");
  });

  test("a run that hangs on no call (it was resumed, or moved to the background): its end is still to be told", async () => {
    const run = { ...STOPPED, delivery: { ...(STOPPED.delivery as Run), mode: "background" } };
    const { quit, log } = pew({ states: [run] });
    quit.stateChanged(EVENT);
    await settle();
    assert.deepEqual(log.written, [{ ...resumable(run), delivery: { ...run.delivery, state: "pending" } }]);
    assert.deepEqual(log.told, [waits(RUN)]);
  });

  const events: Record<string, unknown> = {
    "another end": { ...EVENT, state: "failed" },
    "pew's own interruption": { ...EVENT, state: "interrupted", reason: "interrupted" },
    "another workflow's run": { ...EVENT, workflowName: "other" },
    "Stop of such a run": { ...STOP, workflowName: "other" },
    "an event without the project": { ...EVENT, cwd: undefined },
    "an event without the session": { ...EVENT, sessionId: 7 },
    "no event at all": undefined,
  };
  for (const [name, event] of Object.entries(events)) {
    test(`not after ${name}: pew's store is not even opened, nothing is said`, async () => {
      const { quit, log } = pew();
      quit.stateChanged(event);
      await quit.callEnded();
      assert.deepEqual([log.made, log.written, log.told], [[], [], []]);
    });
  }

  test("Stop in /workflow is final: the transcript says so at once, and pew's store is not opened", async () => {
    const { quit, log } = pew();
    quit.stateChanged(STOP);
    assert.deepEqual(log.told, [ended(RUN)]);
    await quit.callEnded();
    assert.deepEqual([log.made, log.told.length], [[], 1]);
  });

  test("Stop of a run that this pi has not worked on, as after a reload: the same, by its id", () => {
    const { quit, log } = pew({ runs: [] });
    quit.stateChanged(STOP);
    assert.deepEqual([log.told, log.made], [[ended({ runId: "r1" })], []]);
  });

  test("a new run, stopped before its function began: it is over, and its launch starts nothing any more", async () => {
    const { quit, log } = pew({ runs: [], pending: ["n0", "n1"] });
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.deepEqual([log.written, log.told, [...log.pending]], [[], [notBegun(RUN)], ["n0"]]);
  });

  test("two such runs of one launch, whose tool the model called twice: both are over", async () => {
    const { quit, log } = pew({ runs: [], pending: ["n1"] });
    quit.stateChanged(EVENT);
    quit.stateChanged({ ...EVENT, runId: "r2" });
    await quit.callEnded();
    assert.deepEqual([log.written, log.told], [[], [notBegun(RUN), notBegun({ ...RUN, runId: "r2" })]]);
  });

  test("the same, but its launch cannot be read: nothing is written", async () => {
    const { quit, log } = pew({ runs: [], store: { load: async () => { throw new Error("EIO"); } } });
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.deepEqual([log.written, log.told], [[], [over({ runId: "r1" })]]);
  });

  test("two runs: the one whose store fails does not keep the other from being set back", async () => {
    const { quit, log } = pew({ runs: ["r0", "r1"], gone: "/gone" });
    quit.stateChanged({ ...EVENT, runId: "r0", cwd: "/gone" });
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.equal(log.written.length, 1);
    assert.deepEqual(log.told.sort(), [over(OTHER), waits(RUN)].sort());
  });
});

describe("quit: only over the state that the stop leaves, once pew has written all of it", () => {
  const attached: Run = { ...STOPPED, delivery: { ...(STOPPED.delivery as Run), state: "attached" } };

  test("pew is still at work on the run: it waits until the last of the stop is written", async () => {
    const { error: _e, ...bare } = attached;
    const { quit, log } = pew({ states: [bare, attached, { ...STOPPED, activeShells: 1 }, STOPPED] });
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.deepEqual([log.reads, log.written], [4, [resumable(STOPPED)]]);
  });

  test("as long as the call has not ended, that takes as long as it takes", async () => {
    const { quit, log } = pew({ states: [...Array<Run>(30).fill(attached), STOPPED] });
    quit.stateChanged(EVENT);
    await settle();
    assert.deepEqual([log.reads, log.written], [31, [resumable(STOPPED)]]);
  });

  const other: Record<string, unknown> = {
    "completed": { ...STOPPED, state: "completed" },
    "failed": { ...STOPPED, state: "failed" },
    "interrupted": { ...STOPPED, state: "interrupted" },
    "running": { ...STOPPED, state: "running" },
    "a state this pew does not have": { ...STOPPED, state: "halted" },
    "another error": { ...STOPPED, error: { code: "AGENT_FAILED", message: "" } },
    "no error": { ...STOPPED, error: undefined },
    "an error in words": { ...STOPPED, error: "CANCELLED" },
    "in the background, and pew has not told of its end": { ...STOPPED, delivery: { mode: "background", state: "pending" } },
    "no delivery": { ...STOPPED, delivery: undefined },
    "no object": "stopped",
    "nothing": null,
  };
  for (const [name, state] of Object.entries(other)) {
    test(`${name}: a bounded wait from the call's end on, then nothing is written, and the transcript says that the run is over`, async () => {
      const { quit, log } = pew({ states: [state] });
      quit.stateChanged(EVENT);
      await quit.callEnded();
      assert.deepEqual([log.written, log.told], [[], [over(RUN)]]);
      assert.equal(log.slept, 1_000);
    });
  }

  test("two runs: one wait for both, a second in all", async () => {
    const { quit, log } = pew({ runs: ["r0", "r1"], states: [null] });
    quit.stateChanged({ ...EVENT, runId: "r0" });
    quit.stateChanged(EVENT);
    assert.equal(log.made.length, 2, "the second does not wait for the first");
    await quit.callEnded();
    assert.equal(log.slept, 2 * 1_000);
  });

  test("the state changes between the read and the write: the write is given up", async () => {
    let refused: unknown;
    const { quit, log } = pew({ store: { updateState: async (update: (run: unknown) => unknown) => {
      try {
        update({ ...STOPPED, state: "completed" });
      } catch (e) {
        refused = e;
        throw e;
      }
      assert.fail("it would be written");
    } } });
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.ok(refused instanceof Error);
    assert.deepEqual(log.told, [over(RUN)]);
  });

  const broken: Record<string, Record<string, unknown>> = {
    "no updateState": { updateState: undefined },
    "updateState is no function": { updateState: 1 },
    "loadStatus throws": { loadStatus: async () => { throw new Error("EIO"); } },
    "no loadStatus": { loadStatus: undefined },
    "the write fails": { updateState: async () => { throw new Error("ENOSPC"); } },
  };
  for (const [name, store] of Object.entries(broken)) {
    test(`${name}: the run is over, and pi goes on or ends as it would have`, async () => {
      const { quit, log } = pew({ store });
      quit.stateChanged(EVENT);
      await quit.callEnded();
      assert.deepEqual([log.written, log.told], [[], [over(RUN)]]);
    });
  }

  test("a session that takes no message any more: the run is set back all the same", async () => {
    let written = 0;
    class Pew {
      async loadStatus(): Promise<unknown> { return STOPPED; }
      async updateState(update: (run: unknown) => unknown): Promise<void> { update(STOPPED); written++; }
    }
    const quit = makeQuit({ RunStore: Pew, runs: new Map([["r1", "a-flag"]]), launches: { discard: () => false }, tell: () => { throw new Error("stale"); }, sleep: async () => undefined });
    quit.stateChanged(STOP);
    quit.stateChanged(EVENT);
    await quit.callEnded();
    assert.deepEqual([written, held()], [1, 0]);
  });
});

describe("quit: Ctrl-C while a run is set back", () => {
  test("held once from the first stop on, and only until every run is written", async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((done) => (open = done));
    const { quit } = pew({ runs: ["r0", "r1"], store: { updateState: () => gate } });
    assert.equal(held(), 0);
    quit.stateChanged({ ...EVENT, runId: "r0" });
    quit.stateChanged(EVENT);
    assert.equal(held(), 1);
    await settle();
    assert.equal(held(), 1);
    open();
    await settle();
    assert.equal(held(), 0, "pi goes on: not held any longer");
    quit.stateChanged(EVENT);
    assert.equal(held(), 1, "a later stop is held again");
    await quit.callEnded();
    assert.equal(held(), 0);
  });

  test("not held for a stop that sets nothing back", () => {
    const { quit } = pew();
    quit.stateChanged(STOP);
    quit.stateChanged({ ...EVENT, workflowName: "other" });
    assert.equal(held(), 0);
  });

  const ends: Record<string, Options> = {
    "pew's state never shows the stop": { states: [null] },
    "pew's store cannot be opened": { gone: "/repo" },
    "pew's store cannot be read": { store: { loadStatus: async () => { throw new Error("EIO"); } } },
    "the write fails": { store: { updateState: async () => { throw new Error("ENOSPC"); } } },
  };
  for (const [name, options] of Object.entries(ends)) {
    test(`${name}: let go all the same`, async () => {
      const { quit } = pew(options);
      quit.stateChanged(EVENT);
      assert.equal(held(), 1);
      await quit.callEnded();
      assert.equal(held(), 0);
    });
  }
});

describe("quit: pi leaves the session and goes on (reload, new, resume, fork)", () => {
  const CANCELLED = { code: "CANCELLED" };
  /** An effect of the run at work. `opens`: pew makes a worktree for it. */
  function effect(quit: ReturnType<typeof makeQuit>, { opens = false, runId = "r1" } = {}) {
    const stop = new AbortController();
    let end: () => void = () => undefined;
    const ended = new Promise<void>((done) => (end = done));
    const done = quit.during({ runId, signal: stop.signal }, async (opening) => {
      if (opens) await opening();
      await ended;
      return "its outcome";
    });
    return { end, done, stop: () => stop.abort() };
  }
  /** pi leaves; `left` tells whether it has gone on. */
  function leaves(quit: ReturnType<typeof makeQuit>) {
    const notes: string[] = [];
    let isLeft = false;
    const left = quit.leave((text) => void notes.push(text)).then(() => void (isLeft = true));
    return { notes, left, isLeft: () => isLeft };
  }

  test("nothing at work: at once", async () => {
    const { quit, log } = pew();
    const { end, done } = effect(quit, { opens: true });
    end();
    assert.equal(await done, "its outcome");
    await assert.rejects(quit.during({ runId: "r1" }, async () => { throw new Error("its error"); }), /its error/);
    await leaves(quit).left;
    assert.equal(log.slept, 0);
  });

  test("what is left of a stopped run ends first, whatever it is", async () => {
    const { quit } = pew();
    const [one, two] = [effect(quit), effect(quit, { opens: true })];
    one.stop();
    two.stop();
    const pi = leaves(quit);
    two.end();
    await settle();
    assert.equal(pi.isLeft(), false);
    one.end();
    await pi.left;
  });

  test("a run that works, in the background, is not waited for: pew stops it only after this", async () => {
    const { quit, log } = pew();
    effect(quit);
    await leaves(quit).left;
    assert.equal(log.slept, 0);
  });

  test("but a worktree that pew makes for it is: git hears of no stop", async () => {
    const { quit } = pew();
    const { end } = effect(quit, { opens: true });
    const pi = leaves(quit);
    await settle();
    assert.equal(pi.isLeft(), false);
    end();
    await pi.left;
  });

  test("not when the run is paused: pew begins with it only after a resume", async () => {
    const { quit, log } = pew();
    quit.stateChanged({ ...EVENT, state: "paused", reason: "pause" });
    effect(quit, { opens: true });
    await leaves(quit).left;
    assert.equal(log.slept, 0);
    quit.stateChanged({ ...EVENT, state: "running", reason: "resume" });
    const pi = leaves(quit);
    await settle();
    assert.equal(pi.isLeft(), false, "resumed: now it is made");
    quit.stateChanged({ ...EVENT, state: "paused", reason: "pause" });
    await pi.left;
  });

  test("from then on no worktree is begun: the effect waits for the stop, and pi does not wait for it", async () => {
    const { quit, log } = pew();
    await leaves(quit).left;
    const { done, stop } = effect(quit, { opens: true });
    await leaves(quit).left;
    assert.equal(log.slept, 0);
    stop();
    await assert.rejects(done, CANCELLED);
    const late = effect(quit, { opens: true });
    late.stop();
    await assert.rejects(late.done, CANCELLED);
  });

  test("the owner reads why it takes long, once; a git that never ends holds pi for ten minutes at most", async () => {
    const { quit, log } = pew();
    effect(quit, { opens: true });
    const { left, notes } = leaves(quit);
    await left;
    assert.equal(log.slept, 600_000);
    assert.deepEqual(notes, ["pi-sdlc waits until git has made a worktree of the run. Then pi goes on."]);
  });

  test("a session that shows nothing any more: it waits all the same", async () => {
    const { quit } = pew();
    const { end } = effect(quit, { opens: true });
    let isLeft = false;
    const left = quit.leave(() => { throw new Error("stale"); }).then(() => void (isLeft = true));
    await settle();
    assert.equal(isLeft, false);
    end();
    await left;
  });
});

// What a quit does to the state of a run in pew (`src/adapter/quit.ts`): which `stopped` it takes back, what it writes, and that it
// writes nothing when pew's state or pew's store is not as expected. `Pew` keeps one run as pew 6.4.0 does; the real pew is
// under test in checks/real-pew/quit.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { makeQuit } from "../src/adapter/quit.ts";
import type { RunStoreClass } from "../src/adapter/usage.ts";

type Run = Record<string, unknown>;

/** The state pew leaves of a run whose foreground call was aborted. */
const STOPPED: Run = {
  id: "r1", workflowName: "sdlc-hybrid", cwd: "/repo", sessionId: "s", state: "stopped", agents: [{ id: "r1:1", state: "cancelled" }], agentSessions: [],
  delivery: { mode: "foreground", state: "delivered", toolCallId: "call-1" }, error: { code: "CANCELLED", message: "Workflow cancelled", failedAt: "a/b" }, failedAt: "a/b", events: [{ type: "log", message: "hi" }],
};
/** pew's event of it. */
const EVENT = { runId: "r1", sessionId: "s", workflowName: "sdlc-hybrid", cwd: "/repo", previousState: "running", state: "stopped", reason: "CANCELLED", errorCode: "CANCELLED" };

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
}

function pew({ states = [STOPPED], runs = ["r1"], store = {}, gone }: Options = {}) {
  const log = { made: [] as unknown[][], reads: 0, written: [] as unknown[], slept: 0 };
  let clock = 1_000_000;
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
    async updateState(update: (run: unknown) => unknown): Promise<unknown> {
      const next = await update(now());
      log.written.push(next);
      return next;
    }
  }
  const quit = makeQuit({ RunStore: Pew as RunStoreClass, runs: new Set(runs), now: () => clock, sleep: async (ms) => void ((clock += ms), (log.slept += ms)) });
  return { quit, log, pass: (ms: number) => void (clock += ms) };
}

const resumed = (run: Run): Run => {
  const { error: _e, failedAt: _f, ...rest } = run;
  return { ...rest, state: "interrupted", delivery: { ...(run.delivery as Run), state: "attached" } };
};

describe("quit: which run it takes back", () => {
  test("a run that pew stopped because its call was aborted: interrupted, attached, no error; the rest as it was", async () => {
    const { quit, log } = pew();
    quit.stateChanged(EVENT);
    await quit.shutdown({ reason: "quit" });
    assert.deepEqual(log.made, [["/repo", "s", "r1"]]);
    assert.deepEqual(log.written, [resumed(STOPPED)]);
    assert.equal(log.slept, 0, "nothing to wait for");
  });

  for (const reason of ["new", "resume", "fork"]) {
    test(`leaving the session by ${reason}: the same`, async () => {
      const { quit, log } = pew();
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason });
      assert.equal(log.written.length, 1);
    });
  }

  const events: Record<string, unknown> = {
    "Stop in /workflow": { ...EVENT, reason: "stopped", errorCode: undefined },
    "another end": { ...EVENT, state: "failed" },
    "pew's own interruption": { ...EVENT, state: "interrupted", reason: "interrupted" },
    "a run that is not of this session's sdlc-hybrid": { ...EVENT, runId: "r2" },
    "an event without the project": { ...EVENT, cwd: undefined },
    "an event without the session": { ...EVENT, sessionId: 7 },
    "no event at all": undefined,
  };
  for (const [name, event] of Object.entries(events)) {
    test(`not after ${name}: pew's store is not even opened`, async () => {
      const { quit, log } = pew();
      quit.stateChanged(event);
      await quit.shutdown({ reason: "quit" });
      assert.deepEqual([log.made, log.written], [[], []]);
    });
  }

  for (const reason of ["reload", "other", undefined]) {
    test(`not on ${String(reason)}`, async () => {
      const { quit, log } = pew();
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason });
      assert.deepEqual(log.written, []);
    });
  }

  test("an abort that is 10 s old is the owner's: just below it is set back, at it not, nor with a clock that was set back", async () => {
    for (const [ms, n] of [[9_999, 1], [10_000, 0], [-1, 0]] as const) {
      const { quit, log, pass } = pew();
      quit.stateChanged(EVENT);
      pass(ms);
      await quit.shutdown({ reason: "quit" });
      assert.equal(log.written.length, n, `${ms} ms`);
    }
  });

  test("its age is that of the wall clock: a machine that slept has aged it", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const made: unknown[] = [];
    class Pew {
      constructor(...args: unknown[]) {
        made.push(args);
      }
    }
    const quit = makeQuit({ RunStore: Pew as unknown as RunStoreClass, runs: new Set(["r1"]), sleep: async () => undefined });
    quit.stateChanged(EVENT);
    t.mock.timers.setTime(1_010_000);
    await quit.shutdown({ reason: "quit" });
    assert.deepEqual(made, []);
  });

  test("what is stopped before pi begins to leave the session is the owner's; the run that the leaving cuts is set back", async () => {
    const { quit, log } = pew({ runs: ["r0", "r1"] });
    quit.stateChanged({ ...EVENT, runId: "r0" });
    quit.beforeLeave();
    assert.equal(held(), 0, "nothing to wait for");
    quit.stateChanged(EVENT);
    await quit.shutdown({ reason: "new" });
    assert.deepEqual(log.made, [["/repo", "s", "r1"]]);
  });

  test("two runs: the one whose store fails does not keep the other from being set back", async () => {
    const { quit, log } = pew({ runs: ["r0", "r1"], gone: "/gone" });
    quit.stateChanged({ ...EVENT, runId: "r0", cwd: "/gone" });
    quit.stateChanged(EVENT);
    await quit.shutdown({ reason: "quit" });
    assert.equal(log.written.length, 1);
  });
});

describe("quit: only over the state that the stop leaves, once pew has written all of it", () => {
  test("pew is still at work on the run: it waits until the last of the stop is written", async () => {
    const attached: Run = { ...STOPPED, delivery: { ...(STOPPED.delivery as Run), state: "attached" } };
    const { error: _e, ...bare } = attached;
    const { quit, log } = pew({ states: [bare, attached, { ...STOPPED, activeShells: 1 }, STOPPED] });
    quit.stateChanged(EVENT);
    await quit.shutdown({ reason: "quit" });
    assert.deepEqual([log.reads, log.written], [4, [resumed(STOPPED)]]);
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
    "in the background": { ...STOPPED, delivery: { mode: "background", state: "delivered" } },
    "no delivery": { ...STOPPED, delivery: undefined },
    "no object": "stopped",
    "nothing": null,
  };
  for (const [name, state] of Object.entries(other)) {
    test(`${name}: a bounded wait, then nothing is written`, async () => {
      const { quit, log } = pew({ states: [state] });
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason: "quit" });
      assert.deepEqual(log.written, []);
      assert.equal(log.slept, 1_000);
    });
  }

  test("two runs: one wait for both, a second in all", async () => {
    const { quit, log } = pew({ runs: ["r0", "r1"], states: [null] });
    quit.stateChanged({ ...EVENT, runId: "r0" });
    quit.stateChanged(EVENT);
    const done = quit.shutdown({ reason: "quit" });
    await Promise.resolve();
    assert.equal(log.made.length, 2, "the second does not wait for the first");
    await done;
    assert.equal(log.slept, 2 * 1_000);
  });

  test("the state changes between the read and the write: the write is given up", async () => {
    let refused: unknown;
    const { quit } = pew({ store: { updateState: async (update: (run: unknown) => unknown) => {
      try {
        update({ ...STOPPED, state: "completed" });
      } catch (e) {
        refused = e;
        throw e;
      }
      assert.fail("it would be written");
    } } });
    quit.stateChanged(EVENT);
    await quit.shutdown({ reason: "quit" });
    assert.ok(refused instanceof Error);
  });

  const broken: Record<string, Record<string, unknown>> = {
    "no updateState": { updateState: undefined },
    "updateState is no function": { updateState: 1 },
    "loadStatus throws": { loadStatus: async () => { throw new Error("EIO"); } },
    "no loadStatus": { loadStatus: undefined },
    "the write fails": { updateState: async () => { throw new Error("ENOSPC"); } },
  };
  for (const [name, store] of Object.entries(broken)) {
    test(`${name}: pi ends as it would have`, async () => {
      const { quit, log } = pew({ store });
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason: "quit" });
      assert.deepEqual(log.written, []);
    });
  }
});

describe("quit: Ctrl-C while pi ends", () => {
  test("held once from the first stop on, and until the state is written", async () => {
    let writing: number | undefined;
    const { quit } = pew({ runs: ["r0", "r1"], store: { updateState: async () => { writing = held(); } } });
    assert.equal(held(), 0);
    quit.stateChanged({ ...EVENT, runId: "r0" });
    quit.stateChanged(EVENT);
    assert.equal(held(), 1);
    await quit.shutdown({ reason: "quit" });
    assert.deepEqual([writing, held()], [1, 0]);
  });

  test("not held for a stop that no quit has caused", () => {
    const { quit } = pew();
    quit.stateChanged({ ...EVENT, reason: "stopped" });
    quit.stateChanged({ ...EVENT, runId: "r2" });
    assert.equal(held(), 0);
  });

  test("pi goes on after the stop: held for 10 s from the last one, no longer", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { quit } = pew({ runs: ["r0", "r1"] });
    quit.stateChanged({ ...EVENT, runId: "r0" });
    t.mock.timers.tick(5_000);
    quit.stateChanged(EVENT);
    t.mock.timers.tick(9_999);
    assert.equal(held(), 1);
    t.mock.timers.tick(1);
    assert.equal(held(), 0);
    quit.stateChanged(EVENT);
    assert.equal(held(), 1, "a later stop is held again");
    t.mock.timers.tick(10_000);
    assert.equal(held(), 0);
  });

  const ends: Record<string, { readonly options?: Options; readonly reason?: string; readonly late?: number }> = {
    "the session is loaded again": { reason: "reload" },
    "the stop is the owner's": { late: 10_000 },
    "pew's state never shows the stop": { options: { states: [null] } },
    "pew's store cannot be opened": { options: { gone: "/repo" } },
    "pew's store cannot be read": { options: { store: { loadStatus: async () => { throw new Error("EIO"); } } } },
    "the write fails": { options: { store: { updateState: async () => { throw new Error("ENOSPC"); } } } },
  };
  for (const [name, { options, reason = "quit", late = 0 }] of Object.entries(ends)) {
    test(`${name}: let go all the same`, async () => {
      const { quit, pass } = pew(options);
      quit.stateChanged(EVENT);
      assert.equal(held(), 1);
      pass(late);
      await quit.shutdown({ reason });
      assert.equal(held(), 0);
    });
  }
});

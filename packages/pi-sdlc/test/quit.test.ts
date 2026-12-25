// What a quit does to the state of a run in pew (`src/adapter/quit.ts`): which `stopped` it takes back, what it writes, and that it
// writes nothing when pew's state or pew's store is not as expected. `Pew` keeps one run as pew 6.4.0 does; the real pew is
// under test in checks/real-pew/quit.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("an abort that is 10 s old is the owner's: just below it is set back, at it not", async () => {
    for (const [ms, n] of [[9_999, 1], [10_000, 0]] as const) {
      const { quit, log, pass } = pew();
      quit.stateChanged(EVENT);
      pass(ms);
      await quit.shutdown({ reason: "quit" });
      assert.equal(log.written.length, n, `${ms} ms`);
    }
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
      assert.ok(log.slept > 0 && log.slept <= 2_000, `waited ${log.slept} ms`);
    });
  }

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

describe("quit: the end time in pew's summary", () => {
  const SUMMARY = { schemaVersion: 1, runId: "r1", state: "interrupted", createdAt: "2001-01-01T00:00:00.000Z", updatedAt: "2001-01-01T00:01:00.000Z", terminalAt: "2001-01-01T00:01:00.000Z", agents: [] };
  async function after(store: (dir: string) => Record<string, unknown>): Promise<{ files: string[]; summary: string | null; written: number }> {
    const dir = mkdtempSync(join(tmpdir(), "sdlc-quit-"));
    try {
      const { quit, log } = pew({ store: store(dir) });
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason: "quit" });
      const file = join(dir, "summary.json");
      return { files: readdirSync(dir), summary: existsSync(file) ? readFileSync(file, "utf8") : null, written: log.written.length };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("goes, or pew would keep it as the time at which the resumed run ended", async () => {
    const { terminalAt: _t, ...rest } = SUMMARY;
    assert.deepEqual(await after((directory) => ({ directory, loadSummary: async () => SUMMARY })), { files: ["summary.json"], summary: `${JSON.stringify(rest)}\n`, written: 1 });
  });

  test("none, or no summary to read: no file is written, the state is set back all the same", async () => {
    for (const loadSummary of [async () => ({ ...SUMMARY, terminalAt: undefined }), async () => null, async () => { throw new Error("EIO"); }, undefined]) {
      assert.deepEqual(await after((directory) => ({ directory, loadSummary })), { files: [], summary: null, written: 1 });
    }
    assert.deepEqual(await after(() => ({ loadSummary: async () => SUMMARY })), { files: [], summary: null, written: 1 });
  });

  test("the new summary cannot take its place: no temporary file is left", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdlc-quit-"));
    try {
      mkdirSync(join(dir, "summary.json")); // no file can be renamed over a directory
      const { quit, log } = pew({ store: { directory: dir, loadSummary: async () => SUMMARY } });
      quit.stateChanged(EVENT);
      await quit.shutdown({ reason: "quit" });
      assert.deepEqual([readdirSync(dir), log.written.length], [["summary.json"], 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a pew that cannot write the state: the summary stays too", async () => {
    assert.deepEqual(await after((directory) => ({ directory, loadSummary: async () => SUMMARY, updateState: undefined })), { files: [], summary: null, written: 0 });
  });
});

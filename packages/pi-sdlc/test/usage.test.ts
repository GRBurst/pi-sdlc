// M2.4: the usage reader over an injected pew RunStore (runtime-facts "RunStore"): record mapping, the
// physical model ref, the bounded poll while an agent is unsettled, and `{usage: null, reason}` otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readUsage, usageEffectValue } from "../src/adapter/usage.ts";
import { summarizeUsage } from "../src/core/report.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const agent = (over: Record<string, unknown> = {}) => ({
  id: "r1:1",
  name: "agent",
  label: "design:-:1",
  state: "completed",
  model: { provider: "cloud", model: "big-model", thinking: "high" },
  attempts: 1,
  accounting: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: 0.5, speed: "x" },
  attemptDetails: [],
  ...over,
});

/** A fake RunStore class: constructor args recorded; `statuses` are returned one per loadStatus call (last repeats). */
function fake(statuses: unknown[]) {
  const ctor: unknown[][] = [];
  let reads = 0;
  class Fake {
    constructor(...args: unknown[]) {
      ctor.push(args);
    }
    async loadStatus() {
      const s = statuses[Math.min(reads++, statuses.length - 1)];
      if (s instanceof Error) throw s;
      return s;
    }
  }
  return { Fake, ctor, reads: () => reads };
}

const run = { cwd: "/w", sessionId: "s1", runId: "r1" };
const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};
const base = { ...run, sleep };

test("maps agent records to {label, model, accounting} with the physical ref; constructor args per runtime-facts", async () => {
  const f = fake([{ agents: [agent(), agent({ label: "slice:a:1", model: { provider: "local", model: "small-fast", thinking: "low" } })] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake, home: "/h" });
  assert.deepEqual(f.ctor, [["/w", "s1", "r1", "/h"]]);
  assert.ok(r.usage);
  assert.deepEqual(r.usage.map((u) => [u.label, u.model]), [
    ["design:-:1", "cloud/big-model:high"],
    ["slice:a:1", "local/small-fast:low"],
  ]);
  assert.deepEqual(r.usage[0]!.accounting, { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: 0.5 });
});

test("without home the store gets three arguments (pew's default)", async () => {
  const f = fake([{ agents: [] }]);
  await readUsage({ ...base, RunStore: f.Fake });
  assert.deepEqual(f.ctor, [["/w", "s1", "r1"]]);
});

test("a local and a cloud record are counted as such by summarizeUsage", async () => {
  const f = fake([{ agents: [agent(), agent({ label: "slice:a:1", model: { provider: "local", model: "small-fast", thinking: "low" } })] }]);
  const cfg = defaultConfig();
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  const rep = summarizeUsage(cfg, r.usage);
  assert.equal(rep.local.agents, 1);
  assert.equal(rep.cloud.agents, 1);
});

test("NaN, negative or missing accounting fields count 0; a missing accounting is all zero", async () => {
  const f = fake([{ agents: [agent({ accounting: { input: NaN, output: -1, cacheRead: Infinity, cost: 2 } }), agent({ accounting: undefined })] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.deepEqual(r.usage[0]!.accounting, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 2 });
  assert.deepEqual(r.usage[1]!.accounting, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
});

test("label falls back to name; a model without thinking keeps provider/model", async () => {
  const f = fake([{ agents: [agent({ label: undefined, name: "n1", model: { provider: "p", model: "m" } })] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.deepEqual([r.usage[0]!.label, r.usage[0]!.model], ["n1", "p/m"]);
});

test("a running agent is polled until it settles (250 ms apart)", async () => {
  sleeps.length = 0;
  const f = fake([{ agents: [agent({ state: "running" })] }, { agents: [agent({ state: "running" })] }, { agents: [agent()] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.equal(f.reads(), 3);
  assert.deepEqual(sleeps, [250, 250]);
});

test("still unsettled after 20 reads: {usage: null, reason}", async () => {
  sleeps.length = 0;
  const f = fake([{ agents: [agent({ state: "running" })] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.equal(r.usage, null);
  assert.match(r.reason ?? "", /not settled after 20 reads: design:-:1 \(running\)/);
  assert.equal(f.reads(), 20);
  assert.equal(sleeps.length, 19);
});

test("a throwing loadStatus or constructor gives {usage: null, reason}", async () => {
  const a = await readUsage({ ...base, RunStore: fake([new Error("boom")]).Fake });
  assert.equal(a.usage, null);
  assert.match(a.reason ?? "", /boom/);
  class Bad {
    constructor() {
      throw new Error("nope");
    }
    async loadStatus() {
      return {};
    }
  }
  const b = await readUsage({ ...base, RunStore: Bad });
  assert.equal(b.usage, null);
  assert.match(b.reason ?? "", /nope/);
});

test("a malformed status (no agents array) gives {usage: null, reason}", async () => {
  const r = await readUsage({ ...base, RunStore: fake([{}]).Fake });
  assert.equal(r.usage, null);
  assert.ok((r.reason ?? "").length > 0);
});

test("the reason names each unsettled agent as label ?? name ?? id with its state", async () => {
  const f = fake([{ agents: [agent({ label: "slice:b:2", state: "retrying" }), agent({ label: undefined, name: "n", state: "running" }), agent({ label: undefined, name: undefined, id: "r1:9", state: "queued" }), agent()] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.equal(r.reason, "usage not settled after 20 reads: slice:b:2 (retrying), n (running), r1:9 (queued)");
});

test("failed and cancelled are settled: read once, accounting kept", async () => {
  const f = fake([{ agents: [agent({ state: "failed" }), agent({ state: "cancelled", label: "x:-:1", accounting: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1 } })] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.equal(f.reads(), 1);
  assert.equal(r.usage[0]!.accounting?.input, 10);
  assert.equal(r.usage[1]!.accounting?.input, 7);
});

for (const state of ["queued", "retrying", "paused", "waiting_for_child"]) {
  test(`${state} is not settled: polled, null after the bound`, async () => {
    const f = fake([{ agents: [agent({ state })] }]);
    const r = await readUsage({ ...base, RunStore: f.Fake });
    assert.equal(r.usage, null);
    assert.equal(f.reads(), 20);
    assert.ok((r.reason ?? "").includes(`design:-:1 (${state})`));
  });
}

test("the usage is the settled read's, not the partial first one", async () => {
  const partial = { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const f = fake([{ agents: [agent({ state: "running", accounting: partial })] }, { agents: [agent()] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.equal(r.usage[0]!.accounting?.input, 10);
});

// --- the sends of one handle: pew's records as a run of the pinned pi and pew leaves them (checks/real-pew) ---

const tokens = (input: number, cost = input / 1000) => ({ input, output: input / 10, cacheRead: input * 2, cacheWrite: 0, cost });
/** An attempt as pew keeps it: `counted` is what its session holds, zero until pew has settled the record. */
const attempt = (sessionId: string | null, counted: number, error?: string) => ({
  attempt: 1, transport: "local", setup: {}, accounting: tokens(counted),
  ...(sessionId === null ? {} : { session: { transport: "local", sessionId, locator: { sessionFile: `/s/${sessionId}.jsonl` } } }),
  ...(error === undefined ? {} : { error: { code: error, message: "" } }),
});
const send = (turn: number, counted: number, attempts: ReturnType<typeof attempt>[], over: Record<string, unknown> = {}) =>
  agent({ label: "implement:a:0", handle: "h", turn, accounting: tokens(counted), attempts: attempts.length, attemptDetails: attempts, ...over });
const inputs = async (agents: unknown[]): Promise<unknown[]> => {
  const r = await readUsage({ ...base, RunStore: fake([{ agents }]).Fake });
  assert.ok(r.usage);
  return r.usage.map((u) => u.accounting?.input);
};

test("a later send of a handle counts what it added: its session holds the sends before it", async () => {
  const f = fake([{ agents: [send(1, 200, [attempt("s", 200)]), agent({ attemptDetails: [attempt("t", 10)] }), send(2, 500, [attempt("s", 500)]), send(3, 900, [attempt("s", 900)])] }]);
  const r = await readUsage({ ...base, RunStore: f.Fake });
  assert.ok(r.usage);
  assert.deepEqual(r.usage.map((u) => u.accounting?.input), [200, 10, 300, 400]);
  assert.deepEqual(r.usage[2]?.accounting, { input: 300, output: 30, cacheRead: 600, cacheWrite: 0, cost: 0.3 });
});

test("a send that failed or was cut is not what the next one continues: both count from the last completed send", async () => {
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 350, [attempt("s", 350, "AGENT_FAILED")], { state: "failed" }), send(3, 400, [attempt("s", 400)])]), [200, 150, 200]);
  // cut by the end of pi: the record has the last progress, its attempt zero; the send is made again under the same turn
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 300, [attempt("s", 0)], { state: "cancelled" }), send(2, 400, [attempt("s", 400)]), send(3, 500, [attempt("s", 500)])]), [200, 100, 200, 100]);
  // cut in its second attempt: the last progress is that of one attempt
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 300, [attempt("s", 0, "AGENT_FAILED"), attempt("s", 0)], { state: "cancelled" })]), [200, 100]);
  // a turn that never completed is no source, whatever follows it
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 300, [attempt("s", 0)], { state: "cancelled" }), send(3, 500, [attempt("s", 500)])]), [200, 100, 300]);
  // cut before its first request was answered, and after pew had settled it
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 200, [attempt("s", 0)], { state: "cancelled" }), send(2, 400, [attempt("s", 400)])]), [200, 0, 200]);
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 400, [attempt("s", 400)], { state: "cancelled" }), send(2, 450, [attempt("s", 450)])]), [200, 200, 250]);
});

test("the order of the records does not matter: a send continues the last turn before its own", async () => {
  // two handles, their records interleaved; those of h come out of turn
  const other = (turn: number, counted: number) => send(turn, counted, [attempt("k", counted)], { handle: "k", label: "implement:b:0" });
  const [one, two, three] = [send(1, 200, [attempt("s", 200)]), send(2, 500, [attempt("s", 500)]), send(3, 900, [attempt("s", 900)])];
  assert.deepEqual(await inputs([other(1, 50), two, other(2, 80), one, three]), [50, 300, 30, 200, 400]);
});

test("a turn that was completed twice: the next send continues the later one", async () => {
  // pi died after pew had settled the record and before it had journaled the turn, so the turn was made again
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 500, [attempt("s", 500)]), send(2, 450, [attempt("s", 450)]), send(3, 900, [attempt("s", 900)])]), [200, 300, 250, 450]);
});

test("every attempt of a later send began with a copy of the session: each counts what it added", async () => {
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 750, [attempt("s", 250, "AGENT_FAILED"), attempt("s", 500)])]), [200, 350]);
  // an attempt that got no session has added nothing
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 500, [attempt(null, 0, "AGENT_FAILED"), attempt("s", 500)])]), [200, 300]);
  // the attempts of a first send have sessions of their own; the next send continues the one that was completed
  assert.deepEqual(await inputs([send(1, 300, [attempt("r", 100, "AGENT_FAILED"), attempt("s", 200)]), send(2, 500, [attempt("s", 500)])]), [300, 300]);
});

test("a later send whose session holds less than the send before it did not continue it: it counts whole", async () => {
  assert.deepEqual(await inputs([send(1, 200, [attempt("s", 200)]), send(2, 150, [attempt("s", 150)])]), [200, 150]);
  // in one number alone too
  const odd = { ...tokens(500), cacheRead: 3 };
  const r = await readUsage({ ...base, RunStore: fake([{ agents: [send(1, 200, [attempt("s", 200)]), send(2, 500, [{ ...attempt("s", 500), accounting: odd }], { accounting: odd })] }]).Fake });
  assert.deepEqual(r.usage?.[1]?.accounting, odd);
});

test("records without a session, a turn or an attempt count as they are", async () => {
  const s1 = send(1, 200, [attempt("s", 200)]);
  assert.deepEqual(await inputs([s1, send(2, 500, [attempt(null, 500)]), send(2, 500, []), send(2, 500, [attempt("s", 500)], { turn: undefined }), send(2, 500, [attempt("s", 500)], { attemptDetails: undefined })]), [200, 500, 500, 500, 500]);
  assert.deepEqual(await inputs([s1, send(2, 500, [attempt("u", 500)])]), [200, 500], "another session");
  assert.deepEqual(await inputs([s1, send(2, 500, [], { attemptDetails: ["?", null, { session: 3 }, { session: { sessionId: 4 } }] })]), [200, 500], "not pew's shape");
});

test("sums of costs that differ in the last bit are no fall", async () => {
  const cost = (counted: number, x: number) => ({ ...tokens(counted), cost: x });
  const one = { ...attempt("s", 200), accounting: cost(200, 0.1) };
  const [a, b] = [{ ...attempt("s", 200, "AGENT_FAILED"), accounting: cost(200, 0.1) }, { ...attempt("s", 300), accounting: cost(300, 0.1) }];
  const r = await readUsage({ ...base, RunStore: fake([{ agents: [send(1, 200, [one], { accounting: one.accounting }), send(2, 500, [a, b], { accounting: cost(500, 0.19999999999999998) })] }]).Fake });
  assert.deepEqual(r.usage?.[1]?.accounting, { input: 100, output: 10, cacheRead: 200, cacheWrite: 0, cost: 0 });
});

test("maxReads and intervalMs are validated", async () => {
  for (const maxReads of [NaN, 0, -1, 1.5, Infinity]) {
    await assert.rejects(readUsage({ ...base, RunStore: fake([{ agents: [] }]).Fake, maxReads }), RangeError);
  }
  for (const intervalMs of [NaN, -1, Infinity]) {
    await assert.rejects(readUsage({ ...base, RunStore: fake([{ agents: [] }]).Fake, intervalMs }), RangeError);
  }
  const r = await readUsage({ ...base, RunStore: fake([{ agents: [agent({ state: "running" })] }]).Fake, maxReads: 1, intervalMs: 0 });
  assert.equal(r.usage, null);
});

test("usageEffectValue maps a read to the interpreter's {usage, usageError}", () => {
  const cfg = defaultConfig();
  const ok = usageEffectValue(cfg, { usage: [{ label: "design:-:1", model: "cloud/big-model:high", accounting: { input: 1 } }] });
  assert.equal(ok.usageError, null);
  assert.equal(ok.usage?.total.agents, 1);
  assert.deepEqual(usageEffectValue(cfg, { usage: null, reason: "why" }), { usage: null, usageError: "why" });
});

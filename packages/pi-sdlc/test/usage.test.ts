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

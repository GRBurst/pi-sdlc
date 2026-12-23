// The dual-lane scheduler (Package 2A spec §2.4, §3.1): two independent semaphores, `local` dispatching the shortest
// priority first and `cloud` first come, first served; the slot is always released, an aborted waiter never takes one.
// pew reads path and worktree from the async context, so `fn` must run in the context of its own `run()`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { createLaneScheduler } from "../src/adapter/lanes.ts";
import type { LaneAcquireOptions, LaneKind, LaneScheduler } from "../src/adapter/lanes.ts";

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface Held {
  readonly done: Promise<void>;
  release(): void;
}

/** Occupies one slot (or waits for one) until released. */
function hold(lanes: LaneScheduler, lane: LaneKind, key = "holder"): Held {
  const gate = deferred<void>();
  return { done: lanes.run({ lane, key }, () => gate.promise), release: gate.resolve };
}

/** The keys of `queued` in the order one slot of `lane` runs them, all queued behind a holder. */
async function dispatchOrder(lane: LaneKind, queued: readonly Omit<LaneAcquireOptions, "lane">[]): Promise<string[]> {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, lane);
  const order: string[] = [];
  const runs = queued.map((q) => lanes.run({ lane, ...q }, async () => void order.push(q.key)));
  await tick();
  assert.deepEqual(order, []);
  holder.release();
  await Promise.all([holder.done, ...runs]);
  return order;
}

test("limits: each lane is a safe integer in 1..16, together at most 16", () => {
  for (const [local, cloud] of [[0, 1], [1, 0], [-1, 1], [17, 1], [1, 17], [1.5, 1], [1, 1.5], [NaN, 1], [1, Infinity], [10, 7]] as const) {
    assert.throws(() => createLaneScheduler({ local, cloud }), RangeError, `${local} + ${cloud}`);
  }
  for (const value of ["2", null, undefined]) {
    assert.throws(() => createLaneScheduler({ local: value as unknown as number, cloud: 1 }), RangeError, `${value}`);
  }
  assert.deepEqual(createLaneScheduler({ local: 1, cloud: 15 }).stats(), {
    local: { active: 0, queued: 0, limit: 1 },
    cloud: { active: 0, queued: 0, limit: 15 },
  });
});

test("a free slot runs fn at once and passes its result on", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  let started = false;
  const run = lanes.run({ lane: "local", key: "a" }, async () => {
    started = true;
    return 42;
  });
  assert.equal(started, true);
  assert.equal(await run, 42);
  assert.equal(lanes.stats().local.active, 0);
});

test("a saturated lane never blocks the other one", async () => {
  for (const [full, free] of [["local", "cloud"], ["cloud", "local"]] as const) {
    const lanes = createLaneScheduler(full === "local" ? { local: 1, cloud: 3 } : { local: 3, cloud: 1 });
    const blocked = [hold(lanes, full), hold(lanes, full)];
    const running = [hold(lanes, free), hold(lanes, free), hold(lanes, free)];
    assert.deepEqual(lanes.stats()[full], { active: 1, queued: 1, limit: 1 });
    assert.deepEqual(lanes.stats()[free], { active: 3, queued: 0, limit: 3 });
    for (const h of [...blocked, ...running]) h.release();
    await Promise.all([...blocked, ...running].map((h) => h.done));
    assert.deepEqual(lanes.stats()[full], { active: 0, queued: 0, limit: 1 });
    assert.deepEqual(lanes.stats()[free], { active: 0, queued: 0, limit: 3 });
  }
});

test("local: shortest priority first, then ASCII key; no priority goes last", async () => {
  const order = await dispatchOrder("local", [
    { key: "d", priority: 300 },
    { key: "b", priority: 50 },
    { key: "a", priority: 50 },
    { key: "c" },
  ]);
  assert.deepEqual(order, ["a", "b", "d", "c"]);
});

test("local: keys compare by code unit, not by locale", async () => {
  assert.deepEqual(await dispatchOrder("local", [{ key: "a" }, { key: "B" }, { key: "_" }]), ["B", "_", "a"]);
});

test("local: a priority that is not finite counts as none", async () => {
  const order = await dispatchOrder("local", [
    { key: "c", priority: -Infinity },
    { key: "b", priority: NaN },
    { key: "a", priority: Infinity },
    { key: "z", priority: 1e9 },
  ]);
  assert.deepEqual(order, ["z", "a", "b", "c"]);
});

test("local: equal priority and key run in arrival order", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, "local");
  const order: number[] = [];
  const runs = [0, 1, 2].map((n) => lanes.run({ lane: "local", key: "same", priority: 5 }, async () => void order.push(n)));
  holder.release();
  await Promise.all(runs);
  assert.deepEqual(order, [0, 1, 2]);
});

test("cloud: arrival order, whatever the priority and key", async () => {
  const order = await dispatchOrder("cloud", [
    { key: "d", priority: 300 },
    { key: "b", priority: 50 },
    { key: "c" },
    { key: "a", priority: 1 },
  ]);
  assert.deepEqual(order, ["d", "b", "c", "a"]);
});

test("a freed slot belongs to the waiter: a later run() cannot overtake it or exceed the limit", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, "local");
  const order: string[] = [];
  let running = 0;
  let peak = 0;
  const work = (key: string) =>
    lanes.run({ lane: "local", key }, async () => {
      order.push(key);
      peak = Math.max(peak, ++running);
      await tick();
      running--;
    });
  const waiter = work("waiter");
  // Late runs arrive on every microtask around the handover.
  const late: Promise<void>[] = [];
  holder.release();
  for (let i = 0; i < 10; i++) {
    late.push(work(`x${i}`));
    await Promise.resolve();
  }
  await Promise.all([holder.done, waiter, ...late]);
  assert.equal(order[0], "waiter");
  assert.equal(order.length, 11);
  assert.equal(peak, 1);
});

test("a rejecting or throwing fn passes its error on and frees the slot for the next waiter", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const boom = new Error("boom");
  const rejecting = lanes.run({ lane: "cloud", key: "a" }, async () => {
    await tick();
    throw boom;
  });
  const throwing = lanes.run({ lane: "cloud", key: "b" }, () => {
    throw boom;
  });
  const next = lanes.run({ lane: "cloud", key: "c" }, async () => "ran");
  await assert.rejects(rejecting, boom);
  await assert.rejects(throwing, boom);
  assert.equal(await next, "ran");
  assert.deepEqual(lanes.stats().cloud, { active: 0, queued: 0, limit: 1 });
});

test("an aborted signal rejects before taking a slot or a place in the queue", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const reason = new Error("stopped");
  let called = false;
  const run = (signal: AbortSignal) => lanes.run({ lane: "local", key: "a", signal }, async () => void (called = true));
  const free = run(AbortSignal.abort(reason));
  assert.equal(lanes.stats().local.active, 0);
  await assert.rejects(free, reason);

  const holder = hold(lanes, "local");
  const busy = run(AbortSignal.abort(reason));
  assert.deepEqual(lanes.stats().local, { active: 1, queued: 0, limit: 1 });
  await assert.rejects(busy, reason);
  await assert.rejects(run(AbortSignal.abort(null)), new Error("aborted"));
  holder.release();
  await holder.done;
  assert.equal(called, false);
});

test("aborting a waiter removes it from the queue; the others still run and no listener stays", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, "local");
  const abort = new AbortController();
  const reason = new Error("stopped");
  const ran: string[] = [];
  const run = (key: string, signal?: AbortSignal) => lanes.run({ lane: "local", key, signal }, async () => void ran.push(key));
  const first = run("a", abort.signal);
  const second = run("b");
  assert.equal(getEventListeners(abort.signal, "abort").length, 1);
  abort.abort(reason);
  assert.deepEqual(lanes.stats().local, { active: 1, queued: 1, limit: 1 });
  await assert.rejects(first, reason);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  holder.release();
  await second;
  assert.deepEqual(ran, ["b"]);
  assert.deepEqual(lanes.stats().local, { active: 0, queued: 0, limit: 1 });
});

test("aborting a waiter in the middle of the queue removes that one: those before and after it still run", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, "cloud");
  const abort = new AbortController();
  const reason = new Error("stopped");
  const ran: string[] = [];
  const run = (key: string, signal?: AbortSignal) => lanes.run({ lane: "cloud", key, signal }, async () => void ran.push(key));
  void run("a");
  const middle = run("b", abort.signal);
  void run("c");
  abort.abort(reason);
  await assert.rejects(middle, reason);
  holder.release();
  await tick(); // not the runs themselves: a waiter dropped by mistake would never settle
  assert.deepEqual(ran, ["a", "c"]);
  assert.deepEqual(lanes.stats().cloud, { active: 0, queued: 0, limit: 1 });
});

test("once granted, the abort listener is gone and the abort is fn's business", async () => {
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const holder = hold(lanes, "local");
  const abort = new AbortController();
  const gate = deferred<string>();
  const run = lanes.run({ lane: "local", key: "a", signal: abort.signal }, () => gate.promise);
  holder.release();
  await tick();
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  abort.abort();
  assert.deepEqual(lanes.stats().local, { active: 1, queued: 0, limit: 1 });
  gate.resolve("finished");
  assert.equal(await run, "finished");
  assert.equal(lanes.stats().local.active, 0);
});

test("fn runs in the async context of its own run(), also after waiting", async () => {
  const scope = new AsyncLocalStorage<string>();
  const lanes = createLaneScheduler({ local: 1, cloud: 1 });
  const seen: [string, string | undefined, string | undefined][] = [];
  const names = ["one", "two", "three"];
  await Promise.all(
    names.map((name) =>
      scope.run(name, () =>
        lanes.run({ lane: "local", key: name }, async () => {
          const before = scope.getStore();
          await tick();
          seen.push([name, before, scope.getStore()]);
        }),
      ),
    ),
  );
  assert.deepEqual(seen.map(([name]) => name), ["one", "three", "two"]);
  for (const [name, before, after] of seen) assert.deepEqual([before, after], [name, name]);
});

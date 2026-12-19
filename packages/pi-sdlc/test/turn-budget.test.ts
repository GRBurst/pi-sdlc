// The turn-budget setup hook `sdlcTurns` (spec §5.3; docs/runtime-facts.md "Turn budget", U14): it wraps the
// transport of an implement or fix agent, counts the child session's `turn_end` per handle and, from
// `budget.implementTurns` on, aborts at every `turn_start` and marks the send under its `sdlcTurnToken`.
// The pew side is simulated as U14 measured it: one abort is answered by the result follow-up and the agent
// completes; aborts at every later turn_start make `agent()` reject with `RESULT_INVALID`.
// v0.2.0 (M6.28, spec §5.3): a guardian agent gets `budget.guardianTurns` per send (its handle's count reset at each
// send, key [runId, handle]), and the hook keeps the context of the send's last real request (P4: input + cacheRead +
// cacheWrite of the last assistant message_end that is not aborted and has usage > 0) under the send's token.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { LoadResult } from "../src/adapter/config-io.ts";
import { makeContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { makeBudgetMarks, makeTurnBudgetHook } from "../src/adapter/turn-budget.ts";
import type { BudgetMarkStore } from "../src/adapter/turn-budget.ts";
import { STEPS } from "../src/core/types.ts";
import type { Effect } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCall } from "./support/fake-ctx.ts";
import { abortedEnd, requestEnd, sendEvents } from "./support/fake-pew.ts";

const loaded = (implementTurns: number, guardianTurns = 15): (() => Promise<LoadResult>) => {
  const cfg = defaultConfig();
  cfg.budget.implementTurns = implementTurns;
  cfg.budget.guardianTurns = guardianTurns;
  return async () => ({ ok: true, value: cfg });
};

type Listener = (event: { readonly type: string }) => void;

/** One send through the hook: setup, the (possibly wrapped) transport's session, then `turns` turns; a
 * `turn_start` the hook aborts ends that turn at once, as pew's repair turns do. Answers the aborts seen. */
async function send(
  hook: ReturnType<typeof makeTurnBudgetHook>,
  opts: { step?: string; token?: string; handle?: string; runId?: string; mode?: string; turns: number; events?: unknown[] },
): Promise<{ aborts: number; wrapped: boolean }> {
  const listeners: Listener[] = [];
  let aborts = 0;
  const session = {
    subscribe(l: Listener) {
      listeners.push(l);
      return () => undefined;
    },
    abort: async () => void aborts++,
    dispose: async () => undefined,
  };
  // as pew's `localAgentTransport`: frozen, a method that reads `this`
  const got: unknown[][] = [];
  const inner = Object.freeze({
    id: "pi",
    createSession: async function (this: unknown, p: unknown, c: unknown) {
      got.push([this, p, c]);
      return session;
    },
  });
  const options: Record<string, unknown> = { label: "x" };
  if (opts.step !== undefined) options.sdlcStep = opts.step;
  if (opts.token !== undefined) options.sdlcTurnToken = opts.token;
  const agent = { options, transport: inner };
  const identity = opts.handle === undefined ? {} : { handle: opts.handle };
  await hook.setup(agent, { run: { runId: opts.runId ?? "run-1" }, identity, ...(opts.mode === undefined ? {} : { mode: opts.mode }) });
  const P = { prepared: true };
  const C = { context: true };
  const s = await agent.transport.createSession(P, C);
  assert.equal(s, session, "the wrapped transport hands out the inner session");
  if (agent.transport !== inner) {
    assert.equal(agent.transport.id, "pi", "pew compares the transport id: it survives the wrap");
    assert.deepEqual(got, [[inner, P, C]], "the arguments reach the inner transport, with this = inner");
    assert.equal(got[0]?.[0], inner);
    assert.equal(got[0]?.[1], P);
    assert.equal(got[0]?.[2], C);
  }
  for (let i = 0; i < opts.turns; i++) {
    for (const l of listeners) l({ type: "turn_start" });
    for (const l of listeners) l({ type: "message_end" });
    for (const l of listeners) l({ type: "turn_end" });
  }
  for (const event of opts.events ?? []) for (const l of listeners) l(event as { type: string });
  return { aborts, wrapped: agent.transport !== inner };
}

test("an implement agent: the limit's turns run, every turn_start after them aborts and marks the send", async () => {
  const marks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: marks, cfg: loaded(3) });
  assert.deepEqual(await send(hook, { step: "implement", token: "s-a0", handle: "h1", turns: 3 }), { aborts: 0, wrapped: true });
  assert.equal(marks.take("s-a0"), undefined, "no mark within the limit");
  // the next send of the same handle (green after red) shares the count: its first turn aborts, and every later one
  assert.deepEqual(await send(hook, { step: "implement", token: "s-a0", handle: "h1", turns: 4 }), { aborts: 4, wrapped: true });
  assert.equal(marks.take("s-a0"), 3);
  assert.equal(marks.take("s-a0"), undefined, "take clears the mark");
});

test("fix counts too; the count is per handle and per run; a handle-less agent counts its one send", async () => {
  const marks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: marks, cfg: loaded(2) });
  assert.equal((await send(hook, { step: "fix", token: "f", handle: "h1", turns: 2 })).aborts, 0);
  assert.equal((await send(hook, { step: "fix", token: "f", handle: "h2", turns: 2 })).aborts, 0, "another handle has its own count");
  assert.equal((await send(hook, { step: "fix", token: "f", handle: "h1", runId: "run-2", turns: 2 })).aborts, 0, "a new run starts afresh");
  assert.equal((await send(hook, { step: "fix", token: "f", handle: "h1", turns: 1 })).aborts, 1);
  assert.equal(marks.take("f"), 2);
  assert.equal((await send(hook, { step: "implement", token: "lbl", turns: 2 })).aborts, 0);
  assert.equal((await send(hook, { step: "implement", token: "lbl", turns: 3 })).aborts, 1, "no handle: the count is this send's");
  assert.equal(marks.take("lbl"), 2);
});

test("the config is read per send of an implement or fix agent: a changed limit applies to the next send", async () => {
  const limits = [3, 1];
  let reads = 0;
  const hook = makeTurnBudgetHook({
    contextTokens: makeContextTokenEntries(),
    budgetMarks: makeBudgetMarks(),
    cfg: async () => {
      reads += 1;
      return loaded(limits.shift() ?? 99)();
    },
  });
  assert.equal((await send(hook, { step: "implement", token: "a", handle: "h1", turns: 3 })).aborts, 0);
  assert.equal((await send(hook, { step: "implement", token: "b", handle: "h2", turns: 2 })).aborts, 1, "the second send reads limit 1");
  assert.equal(reads, 2);
});

test("a subscribe that throws disposes the created session and rethrows", async () => {
  let disposed = 0;
  const session = {
    subscribe: (): (() => void) => {
      throw new Error("no emitter");
    },
    abort: async () => undefined,
    dispose: async () => void disposed++,
  };
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: makeBudgetMarks(), cfg: loaded(2) });
  const agent = { options: { sdlcStep: "implement", sdlcTurnToken: "t" }, transport: { id: "pi", createSession: async (_prepared: unknown, _context: unknown) => session } };
  await hook.setup(agent, { run: { runId: "r" }, identity: {} });
  await assert.rejects(agent.transport.createSession({}, {}), /no emitter/);
  assert.equal(disposed, 1);
});

test("every other step, and an agent without sdlcStep, is untouched: no wrap, no config read, no contextTokens entry", async () => {
  let reads = 0;
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: async () => ((reads += 1), { ok: false, error: "unread" }) });
  for (const step of [...STEPS.filter((s) => s !== "implement" && s !== "fix" && s !== "guardian"), undefined]) {
    assert.deepEqual(await send(hook, { step, token: "t", handle: "h", turns: 50, events: [requestEnd(9000)] }), { aborts: 0, wrapped: false }, String(step));
  }
  assert.equal(reads, 0);
  assert.equal(entries.take("t"), undefined);
});

// --- the guardian (v0.2.0, M6.28) ------------------------------------------------------------------

test("guardian: budget.guardianTurns (not implementTurns) per send; the handle's count is reset at each send", async () => {
  const marks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: marks, cfg: loaded(40, 3) });
  const g = { step: "guardian", token: "r:guardian-g1", handle: "h-g1" };
  assert.deepEqual(await send(hook, { ...g, turns: 3 }), { aborts: 0, wrapped: true });
  assert.deepEqual(await send(hook, { ...g, turns: 3 }), { aborts: 0, wrapped: true }, "a second send of the handle starts at 0 (an implement handle would abort)");
  assert.equal(marks.take("r:guardian-g1"), undefined);
  assert.deepEqual(await send(hook, { ...g, turns: 5 }), { aborts: 2, wrapped: true }, "the 4th and 5th turn_start of one send abort");
  assert.equal(marks.take("r:guardian-g1"), 3, "the mark names guardianTurns");
  assert.equal((await send(hook, { ...g, turns: 3 })).aborts, 0, "after a stopped send the next send starts at 0 too");
  assert.equal((await send(hook, { ...g, runId: "other", turns: 3 })).aborts, 0);
});

test("guardian without a handle (variant F, a plain agent): its one send counts guardianTurns", async () => {
  const marks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: marks, cfg: loaded(40, 2) });
  assert.equal((await send(hook, { step: "guardian", token: "r:guardian:-:1", turns: 2 })).aborts, 0);
  assert.equal((await send(hook, { step: "guardian", token: "r:guardian:-:1", turns: 3 })).aborts, 1);
  assert.equal(marks.take("r:guardian:-:1"), 2);
});

test("guardian: the config is read per send (a changed guardianTurns applies to the next send)", async () => {
  const limits = [5, 1];
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: makeBudgetMarks(), cfg: async () => loaded(40, limits.shift() ?? 99)() });
  assert.equal((await send(hook, { step: "guardian", token: "t", handle: "h", turns: 2 })).aborts, 0);
  assert.equal((await send(hook, { step: "guardian", token: "t", handle: "h", turns: 2 })).aborts, 1);
});

test("guardian: the entry of the send's token is null at setup, then the context of the last real request (P4)", async () => {
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: loaded(40) });
  const g = { step: "guardian", token: "r1:guardian-g1", handle: "h-g1", turns: 2 };
  await send(hook, g);
  assert.deepEqual(entries.take("r1:guardian-g1"), { tokens: null }, "no request with usage: the entry is there, null");
  // two real requests, then pew's aborted zero-usage end: the last real one counts, input + cacheRead + cacheWrite only
  await send(hook, { ...g, events: sendEvents(41_000, 47_500) });
  assert.deepEqual(entries.take("r1:guardian-g1"), { tokens: 47_500 });
  const odd = [
    requestEnd(52_000),
    { type: "message_end", message: { role: "assistant", stopReason: "aborted", usage: { input: 1, output: 0, cacheRead: 99_000, cacheWrite: 0 } } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 0, output: 700, cacheRead: 0, cacheWrite: 0 } } },
    { type: "message_end", message: { role: "user", usage: { input: 80_000, output: 0, cacheRead: 0, cacheWrite: 0 } } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
    { type: "message_end" },
    { type: "turn_end", message: { role: "assistant", stopReason: "stop", usage: { input: 70_000, output: 0, cacheRead: 0, cacheWrite: 0 } } },
  ];
  await send(hook, { ...g, events: odd });
  assert.deepEqual(entries.take("r1:guardian-g1"), { tokens: 52_000 }, "aborted, output-only, user, usage-less and non-message_end events are no request");
  await send(hook, { ...g, token: "r1:guardian:-:2", handle: undefined, events: [requestEnd(12_345, "stop")] });
  assert.deepEqual(entries.take("r1:guardian:-:2"), { tokens: 12_345 }, "variant F's plain agent too");
});

test("guardian: the LAST real request counts, not the largest: a context that shrinks inside a send (M6.28 review L1)", async () => {
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: loaded(40) });
  await send(hook, { step: "guardian", token: "t", handle: "h", turns: 1, events: [requestEnd(60_000), requestEnd(45_000), abortedEnd] });
  assert.deepEqual(entries.take("t"), { tokens: 45_000 });
  // P4: a context fold took a send from 50 062 to 25 431 tokens
  await send(hook, { step: "guardian", token: "t", handle: "h", turns: 1, events: [requestEnd(50_062), requestEnd(25_431, "stop"), abortedEnd] });
  assert.deepEqual(entries.take("t"), { tokens: 25_431 });
});

test("an inspection of the setup (context.mode \"inspection\", pew's prepareAgentSetupForInspection) touches nothing: no wrap, no config read, the entry of a live send stays (M6.28 review N1)", async () => {
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: async () => assert.fail("an inspection reads no config") });
  entries.open("t");
  entries.update("t", 50_000); // a guardian send of the same token is in flight
  for (const step of ["guardian", "implement", "fix"]) {
    assert.equal((await send(hook, { step, token: "t", handle: "h", turns: 0, mode: "inspection" })).wrapped, false, step);
  }
  assert.deepEqual(entries.take("t"), { tokens: 50_000 });
});

test("implement and fix keep their budget and make no contextTokens entry", async () => {
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: loaded(40) });
  for (const step of ["implement", "fix"]) {
    assert.equal((await send(hook, { step, token: `t-${step}`, handle: "h", turns: 1, events: [requestEnd(30_000)] })).wrapped, true);
    assert.equal(entries.take(`t-${step}`), undefined, step);
  }
});

test("guardian: a setup opens the entry afresh (null), whatever an earlier send of the token left", async () => {
  const entries = makeContextTokenEntries();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks: makeBudgetMarks(), cfg: loaded(40) });
  await send(hook, { step: "guardian", token: "t", handle: "h", turns: 1, events: [requestEnd(30_000)] });
  await send(hook, { step: "guardian", token: "t", handle: "h", turns: 1 });
  assert.deepEqual(entries.take("t"), { tokens: null });
});

test("a failed config load or a missing sdlcTurnToken fails the setup with the reason", async () => {
  const broken = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: makeBudgetMarks(), cfg: async () => ({ ok: false, error: "cannot read /a/pi-sdlc/config.json: ENOENT" }) });
  await assert.rejects(send(broken, { step: "implement", token: "t", turns: 0 }), /sdlcTurns: cannot read \/a\/pi-sdlc\/config\.json: ENOENT/);
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks: makeBudgetMarks(), cfg: loaded(2) });
  await assert.rejects(send(hook, { step: "fix", turns: 0 }), /sdlcTurns: .*sdlcTurnToken/);
});

// --- with the interpreter: the pew side as U14 measured it ----------------------------------------

type AgentEffect = Extract<Effect, { kind: "agent" }>;
const IMPLEMENT: AgentEffect = { kind: "agent", label: "implement:s:0", step: "implement", model: "m", prompt: "go", schema: null, worktree: null, session: "s-a0", retries: 0, guides: [] };

/** pew's agent: runs the setup hook on the send's merged options, then `turns` turns; two or more aborts →
 * RESULT_INVALID, else `result()` answers (or throws). */
function pewAgent(hook: ReturnType<typeof makeTurnBudgetHook>, turns: () => number, result: () => unknown, seen: number[]) {
  return async (call: FakeCall) => {
    const options = call.op === "send" ? call.merged : call.op === "agent" ? call.options : {};
    const { aborts } = await send(hook, {
      step: options.sdlcStep as string,
      token: options.sdlcTurnToken as string,
      ...(call.op === "send" ? { handle: call.handle } : {}),
      turns: turns(),
    });
    seen.push(aborts);
    if (aborts >= 2) throw workflowError("RESULT_INVALID", "Agent did not submit a valid workflow_result after one repair");
    return result();
  };
}

const invalid = (message: string) => (): never => {
  throw workflowError("RESULT_INVALID", message);
};

function wired(limit: number, turns: () => number, result: () => unknown = () => "done") {
  const budgetMarks: BudgetMarkStore = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: makeContextTokenEntries(), budgetMarks, cfg: loaded(limit) });
  const seen: number[] = [];
  const ctx = makeFakeCtx({ respond: pewAgent(hook, turns, result, seen) });
  const timeouts = { agentMs: 1, implementMs: 2 };
  return { seen, interpret: makeInterpreter(ctx, { timeouts, budgetMarks, readUsage: async () => ({ usage: null, usageError: null }) }) };
}

test("marks are per run: two runs with the same session name do not meet each other's mark", async () => {
  const budgetMarks = makeBudgetMarks();
  const mk = (runId: string, fail: () => unknown) =>
    makeInterpreter(makeFakeCtx({ run: { runId }, respond: fail as never }), { timeouts: { agentMs: 1, implementMs: 2 }, budgetMarks, readUsage: async () => ({ usage: null, usageError: null }) });
  const a = mk("A", () => "x");
  const b = mk("B", invalid("bad"));
  budgetMarks.set("A:s-a0", 40); // run A's hook stopped a send
  assert.deepEqual(await b(IMPLEMENT), { ok: false, code: "RESULT_INVALID", message: "bad" }, "B does not take A's mark");
  assert.equal(budgetMarks.take("A:s-a0"), 40);
  void a;
});

test("one abort only: the agent completes, no error path, and the stale mark is cleared", async () => {
  let turns = 3;
  let result: () => unknown = () => "done";
  const { interpret, seen } = wired(2, () => turns, () => result());
  assert.deepEqual(await interpret(IMPLEMENT), { ok: true, value: "done" });
  turns = 0; // the next send of the handle fails on its own: the earlier mark does not make it a budget stop
  result = invalid("bad");
  assert.deepEqual(await interpret(IMPLEMENT), { ok: false, code: "RESULT_INVALID", message: "bad" });
  assert.deepEqual(seen, [1, 0], "the first send was aborted once");
});

test("the sticky abort: RESULT_INVALID + the mark → AGENT_FAILED turn_budget:<n> (the core's agent_failed)", async () => {
  const { interpret, seen } = wired(40, () => 45);
  assert.deepEqual(await interpret(IMPLEMENT), { ok: false, code: "AGENT_FAILED", message: "turn_budget:40" });
  assert.deepEqual(seen, [5]);
});

test("RESULT_INVALID without the mark keeps pew's code and message (the core's agent_failed detail)", async () => {
  const { interpret, seen } = wired(40, () => 5, invalid("no schema"));
  assert.deepEqual(await interpret(IMPLEMENT), { ok: false, code: "RESULT_INVALID", message: "no schema" });
  assert.deepEqual(seen, [0]);
});

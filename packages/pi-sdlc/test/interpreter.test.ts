// The effect interpreter (spec §9, §14.3, §5.3): one core effect → one pew primitive → one `EffectResult`.
// Run against the in-memory fake ctx of `support/fake-ctx.ts`; expected options are written out from the
// spec, independent of the interpreter. `checkpoint` and `writeFiles` are M2.2b's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { SCHEMA_NAMES, STEPS } from "../src/core/types.ts";
import type { Effect, EffectResult, Step } from "../src/core/types.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCall, Respond } from "./support/fake-ctx.ts";

const TIMEOUTS = { agentMs: 111_000, implementMs: 222_000, checkMs: 333_000 };
const USAGE = { usage: null, usageError: "usage: nothing recorded" };

type AgentEffect = Extract<Effect, { kind: "agent" }>;
const agentEffect = (over: Partial<AgentEffect> = {}): AgentEffect => ({
  kind: "agent",
  label: "plan:-:0",
  step: "plan",
  model: "sdlc-hybrid-plan-standard",
  prompt: "make a plan",
  schema: "plan",
  worktree: null,
  session: null,
  retries: 0,
  guides: [],
  ...over,
});

/** A budget mark store as M2.8's hook fills it: `take` reads and clears. */
function makeMarks(initial: Record<string, number> = {}) {
  const marks = new Map(Object.entries(initial));
  const taken: string[] = [];
  return {
    set: (token: string, n: number) => void marks.set(token, n),
    take(token: string): number | undefined {
      taken.push(token);
      const n = marks.get(token);
      marks.delete(token);
      return n;
    },
    has: (token: string) => marks.has(token),
    taken,
  };
}

function setup(opts: { respond?: Respond; evidence?: boolean; marks?: Record<string, number>; usage?: () => Promise<unknown> } = {}) {
  const ctx = makeFakeCtx({ respond: opts.respond, evidence: opts.evidence });
  const marks = makeMarks(opts.marks);
  const interpret = makeInterpreter(ctx, {
    timeouts: TIMEOUTS,
    budgetMarks: marks,
    readUsage: (opts.usage ?? (async () => USAGE)) as () => Promise<{ usage: null; usageError: string }>,
  });
  return { ctx, marks, interpret };
}

const failing = (code: string, message = `${code} message`): Respond => () => {
  throw workflowError(code, message);
};

// --- agent --------------------------------------------------------------------------------------

test("agent without a session: one ctx.agent call with every option, the schema's JSON Schema, the answer as value", async () => {
  const { ctx, interpret } = setup({ respond: () => ({ slices: [], suiteCheck: null }) });
  const r = await interpret(agentEffect({ retries: 1 }));
  assert.deepEqual(r, { ok: true, value: { slices: [], suiteCheck: null } });
  assert.deepEqual(ctx.calls, [
    {
      op: "agent",
      prompt: "make a plan",
      options: {
        label: "plan:-:0",
        model: "sdlc-hybrid-plan-standard",
        sdlcStep: "plan",
        sdlcTurnToken: "r1:plan:-:0",
        sdlcGuides: [],
        outputSchema: SCHEMAS.plan,
        timeoutMs: TIMEOUTS.agentMs,
        retries: 1,
      },
    },
  ]);
});

test("agent without a schema: no outputSchema key, the answer text is the value", async () => {
  const { ctx, interpret } = setup({ respond: () => "the notes" });
  const r = await interpret(agentEffect({ schema: null, step: "recon", label: "recon:-:0" }));
  assert.deepEqual(r, { ok: true, value: "the notes" });
  const call = ctx.calls[0];
  assert.ok(call?.op === "agent");
  assert.equal("outputSchema" in call.options, false);
});

test("every output schema name maps to its JSON Schema", async () => {
  for (const name of SCHEMA_NAMES) {
    const { ctx, interpret } = setup();
    await interpret(agentEffect({ schema: name }));
    const call = ctx.calls[0];
    assert.ok(call?.op === "agent");
    assert.deepEqual(call.options.outputSchema, SCHEMAS[name], name);
  }
});

test("timeoutMs: implementMs for implement and fix, agentMs for every other step", async () => {
  for (const step of STEPS) {
    const { ctx, interpret } = setup();
    await interpret(agentEffect({ step, label: `${step}:-:0` }));
    const call = ctx.calls[0];
    assert.ok(call?.op === "agent");
    const want = step === "implement" || step === "fix" ? TIMEOUTS.implementMs : TIMEOUTS.agentMs;
    assert.equal(call.options.timeoutMs, want, step);
    assert.equal(call.options.sdlcStep, step);
  }
});

// --- session --------------------------------------------------------------------------------------

test("session: one create per name with the metadata, then handle.send with only outputSchema and timeoutMs", async () => {
  const { ctx, interpret } = setup({ respond: (c) => (c.op === "send" ? { claimedPassed: true, summary: "s" } : "x") });
  const e = agentEffect({ step: "implement", label: "implement:s1:0", session: "s1-a0", schema: "impl", model: "sdlc-hybrid-implement-low" });
  const red = await interpret({ ...e, prompt: "red" });
  const green = await interpret({ ...e, prompt: "green" });
  assert.deepEqual(red, { ok: true, value: { claimedPassed: true, summary: "s" } });
  assert.equal(green.ok, true);
  const config = {
    label: "implement:s1:0",
    model: "sdlc-hybrid-implement-low",
    sdlcStep: "implement",
    sdlcTurnToken: "r1:s1-a0",
    sdlcGuides: [],
    retries: 0,
  };
  const send = { outputSchema: SCHEMAS.impl, timeoutMs: TIMEOUTS.implementMs };
  const merged = { ...config, ...send };
  assert.deepEqual(ctx.calls, [
    { op: "create", options: { name: "s1-a0", ...config } },
    { op: "send", handle: "s1-a0", prompt: "red", options: send, merged },
    { op: "send", handle: "s1-a0", prompt: "green", options: send, merged },
  ]);
});

test("session: a session without a schema sends timeoutMs alone; two sessions are two handles", async () => {
  const { ctx, interpret } = setup();
  await interpret(agentEffect({ session: "one", schema: null, step: "implement", label: "implement:s1:1" }));
  await interpret(agentEffect({ session: "two", schema: null, step: "implement", label: "implement:s1:2" }));
  assert.deepEqual(
    ctx.calls.map((c) => c.op),
    ["create", "send", "create", "send"],
  );
  const sends = ctx.calls.filter((c): c is Extract<FakeCall, { op: "send" }> => c.op === "send");
  assert.deepEqual(sends.map((s) => s.options), [{ timeoutMs: TIMEOUTS.implementMs }, { timeoutMs: TIMEOUTS.implementMs }]);
  assert.deepEqual(sends.map((s) => s.merged.sdlcTurnToken), ["r1:one", "r1:two"]);
});

test("session: a name reused with another label, model or step is refused before any send", async () => {
  const { ctx, interpret } = setup();
  const first = agentEffect({ session: "s", label: "implement:s1:0", step: "implement", worktree: "slice-a" });
  assert.equal((await interpret(first)).ok, true);
  for (const other of [{ label: "implement:s1:9" }, { model: "another" }, { step: "fix" as Step }, { retries: 1 as const }, { worktree: "slice-b" }, { guides: ["nix"] }]) {
    const r = await interpret({ ...first, ...other });
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "INVALID_METADATA");
    assert.match(r.ok === false ? r.message : "", /guides/, "the message names every part of the create config (M6.28 review N3)");
  }
  assert.equal(ctx.calls.filter((c) => c.op === "send").length, 1);
});

test("guides → the agent option sdlcGuides (spec §6, M6.28): in ctx.agent's options and in agent.create's, never in send's", async () => {
  const { ctx, interpret } = setup();
  await interpret(agentEffect({ guides: ["nix", "rust"] }));
  await interpret(agentEffect({ step: "implement", label: "implement:s1:0", session: "s1-a0", schema: null, guides: ["rust"] }));
  const [plain, create, send] = ctx.calls;
  assert.ok(plain?.op === "agent" && create?.op === "create" && send?.op === "send");
  assert.deepEqual(plain.options.sdlcGuides, ["nix", "rust"]);
  assert.deepEqual(create.options.sdlcGuides, ["rust"]);
  assert.deepEqual(send.options, { timeoutMs: TIMEOUTS.implementMs }, "send takes only outputSchema and timeoutMs");
  assert.deepEqual(send.merged.sdlcGuides, ["rust"], "pew merges the create config into every send");
});

test("a worktree-null handle (the guardian's) is created and sent outside every scope, also between two scope entries", async () => {
  const { ctx, interpret } = setup({ respond: (c) => (c.op === "withWorktree" ? null : { rulings: [] }) });
  const guardian = agentEffect({ step: "guardian", label: "guardian:-:1", session: "guardian-g1", schema: "ruling", model: "sdlc-hybrid-guardian" });
  await ctx.withWorktree("slice-a", async () => null);
  await interpret(guardian); // its contextTokens are context-tokens.test.ts's matter
  await ctx.withWorktree("slice-b", async () => null);
  await interpret({ ...guardian, prompt: "again" });
  assert.deepEqual(ctx.trace, ["withWorktree slice-a @-", "create @-", "send @-", "withWorktree slice-b @-", "send @-"]);
});

// --- shell, phase, usage, evidence ---------------------------------------------------------------

test("shell: ctx.shell(cmd, {timeoutMs}); {exitCode, stdout, stderr} passes through, also a failing exit or a signal", async () => {
  for (const value of [
    { exitCode: 0, stdout: "out", stderr: "" },
    { exitCode: 2, stdout: "", stderr: "boom" },
    { exitCode: null, stdout: "", stderr: "" },
  ]) {
    const { ctx, interpret } = setup({ respond: () => value });
    const r = await interpret({ kind: "shell", label: "check:s1:0", cmd: "make test", worktree: "slice-s1", timeoutMs: 90_000 });
    assert.deepEqual(r, { ok: true, value });
    assert.deepEqual(ctx.calls, [{ op: "shell", command: "make test", options: { timeoutMs: 90_000 } }]);
  }
});

test("phase: ctx.phase(name), null value", async () => {
  const { ctx, interpret } = setup();
  assert.deepEqual(await interpret({ kind: "phase", name: "design" }), { ok: true, value: null });
  assert.deepEqual(ctx.calls, [{ op: "phase", name: "design" }]);
});

test("usage: the injected reader's answer is the value; a throwing reader is a failed effect, not a throw", async () => {
  const answer = { usage: null, usageError: "usage: agents still running: a" };
  const { ctx, interpret } = setup({ usage: async () => answer });
  assert.deepEqual(await interpret({ kind: "usage" }), { ok: true, value: answer });
  assert.deepEqual(ctx.calls, []);

  const broken = setup({ usage: async () => { throw new Error("store unreadable"); } });
  assert.deepEqual(await broken.interpret({ kind: "usage" }), { ok: false, code: "INTERNAL_ERROR", message: "store unreadable" });
});

test("evidence: stored with its label iff ctx.evidence exists; a host without it answers ok and stores nothing", async () => {
  const stored = setup();
  const e: Effect = { kind: "evidence", label: "design", content: '{"a":"b"}' };
  assert.deepEqual(await stored.interpret(e), { ok: true, value: null });
  assert.deepEqual(stored.ctx.calls, [{ op: "evidence", content: { label: "design", content: '{"a":"b"}' } }]);

  const none = setup({ evidence: false });
  assert.equal(none.ctx.evidence, undefined);
  assert.deepEqual(await none.interpret(e), { ok: true, value: null });
  assert.deepEqual(none.ctx.calls, []);
});

// --- errors --------------------------------------------------------------------------------------

const PEW_CODES = [
  "SHELL_FAILED", "RPC_LIMIT_EXCEEDED", "CANCELLED", "AGENT_FAILED", "AGENT_TIMEOUT", "WORKTREE_FAILED",
  "INVALID_METADATA", "BUDGET_EXHAUSTED", "INTERNAL_ERROR",
];
const SHELL: Effect = { kind: "shell", label: "head:-:0", cmd: "git rev-parse HEAD", worktree: null, timeoutMs: 120_000 };

test("a pew error of any primitive becomes {ok: false, code, message}", async () => {
  const effects: Effect[] = [
    SHELL,
    agentEffect(),
    agentEffect({ session: "h", step: "implement", label: "implement:s:0" }),
    { kind: "evidence", label: "l", content: "c" },
  ];
  for (const code of PEW_CODES) {
    for (const e of effects) {
      const { interpret } = setup({ respond: failing(code, `${code}: details`) });
      assert.deepEqual(await interpret(e), { ok: false, code, message: `${code}: details` }, `${code} ${e.kind}`);
    }
  }
});

test("an error without a pew code is INTERNAL_ERROR with its message; a thrown non-error is stringified", async () => {
  const plain = setup({ respond: () => { throw new TypeError("bad things"); } });
  assert.deepEqual(await plain.interpret(SHELL), { ok: false, code: "INTERNAL_ERROR", message: "bad things" });
  const text = setup({ respond: () => { throw "just text"; } });
  assert.deepEqual(await text.interpret(SHELL), { ok: false, code: "INTERNAL_ERROR", message: "just text" });
});

test("a pew error thrown by agent.create itself is a failed effect; a plain Error carrying a code keeps it; an empty code is INTERNAL_ERROR", async () => {
  const { ctx, interpret } = setup();
  const r = await interpret(agentEffect({ session: "h", label: " " }));
  assert.equal(r.ok === false && r.code, "INVALID_METADATA");
  assert.deepEqual(ctx.calls, []);

  const rpc = setup({ respond: () => { throw Object.assign(new Error("too big"), { code: "RPC_LIMIT_EXCEEDED" }); } });
  assert.deepEqual(await rpc.interpret(SHELL), { ok: false, code: "RPC_LIMIT_EXCEEDED", message: "too big" });
  const empty = setup({ respond: () => { throw Object.assign(new Error("odd"), { code: "" }); } });
  assert.deepEqual(await empty.interpret(SHELL), { ok: false, code: "INTERNAL_ERROR", message: "odd" });
});

test("a cancelled run: CANCELLED, and the interpreter makes no further call by itself", async () => {
  const { ctx, interpret } = setup({ respond: failing("CANCELLED", "Workflow cancelled") });
  const r: EffectResult = await interpret(agentEffect({ session: "h" }));
  assert.deepEqual(r, { ok: false, code: "CANCELLED", message: "Workflow cancelled" });
  assert.deepEqual(ctx.calls.map((c) => c.op), ["create", "send"]);
});

test("openWorktree is the run loop's: the interpreter answers it with a failure, no ctx call", async () => {
  const { ctx, interpret } = setup();
  const r = await interpret({ kind: "openWorktree", worktree: "slice-a" });
  assert.equal(r.ok, false);
  assert.deepEqual(ctx.calls, []);
});

// --- the turn budget (spec §5.3) -----------------------------------------------------------------

test("RESULT_INVALID without a budget mark stays an invalid result", async () => {
  const { interpret } = setup({ respond: failing("RESULT_INVALID", "Agent did not submit a valid workflow_result after one repair") });
  assert.deepEqual(await interpret(agentEffect({ step: "implement", label: "implement:s:0" })), {
    ok: false,
    code: "RESULT_INVALID",
    message: "Agent did not submit a valid workflow_result after one repair",
  });
});

test("RESULT_INVALID with the mark of the effect's label (no session): AGENT_FAILED, turn_budget:<n>", async () => {
  const { interpret, marks } = setup({ respond: failing("RESULT_INVALID"), marks: { "r1:implement:s:0": 40 } });
  assert.deepEqual(await interpret(agentEffect({ step: "implement", label: "implement:s:0" })), {
    ok: false,
    code: "AGENT_FAILED",
    message: "turn_budget:40",
  });
  assert.equal(marks.has("r1:implement:s:0"), false, "the mark is used up");
});

test("RESULT_INVALID of a send: the mark is keyed by the session name, not the label", async () => {
  const e = agentEffect({ step: "implement", label: "implement:s:0", session: "s-a0" });
  const wrongKey = setup({ respond: failing("RESULT_INVALID"), marks: { "r1:implement:s:0": 40 } });
  const plain = await wrongKey.interpret(e);
  assert.equal(plain.ok === false && plain.code, "RESULT_INVALID", "the label's mark is not this session's");

  const rightKey = setup({ respond: failing("RESULT_INVALID"), marks: { "r1:s-a0": 25 } });
  assert.deepEqual(await rightKey.interpret(e), { ok: false, code: "AGENT_FAILED", message: "turn_budget:25" });
});

test("the mark is per call: used up by one failure, cleared by a success, ignored by other codes", async () => {
  let failNow = true;
  const respond: Respond = () => {
    if (failNow) throw workflowError("RESULT_INVALID", "bad");
    return "fine";
  };
  const e = agentEffect({ session: "t", step: "fix", label: "fix:s:1" });
  const a = setup({ respond, marks: { "r1:t": 7 } });
  assert.deepEqual(await a.interpret(e), { ok: false, code: "AGENT_FAILED", message: "turn_budget:7" });
  const second = await a.interpret(e); // the next send of the handle: the mark was used up
  assert.equal(second.ok === false && second.code, "RESULT_INVALID");

  a.marks.set("r1:t", 9); // a mark of a send that nevertheless succeeded
  failNow = false;
  assert.equal((await a.interpret(e)).ok, true);
  assert.equal(a.marks.has("r1:t"), false, "a success clears a stale mark");
  failNow = true;
  const later = await a.interpret(e);
  assert.equal(later.ok === false && later.code, "RESULT_INVALID");

  // another code keeps its code: the mark does not turn AGENT_TIMEOUT into a budget stop
  const b = setup({ respond: failing("AGENT_TIMEOUT", "slow"), marks: { "r1:t": 7 } });
  assert.deepEqual(await b.interpret(e), { ok: false, code: "AGENT_TIMEOUT", message: "slow" });
});

// --- the fake ctx is as strict as pew (what the interpreter relies on being caught) -------------------

test("fake ctx: send takes only outputSchema and timeoutMs; a duplicate handle name and a bad option are INVALID_METADATA", async () => {
  const ctx = makeFakeCtx();
  const h = ctx.agent.create({ name: "h", label: "l", model: "m" });
  await assert.rejects(h.send("p", { label: "other" }), { code: "INVALID_METADATA" });
  await assert.rejects(h.send("p", { sdlcTurnToken: "t" }), { code: "INVALID_METADATA" });
  assert.throws(() => ctx.agent.create({ name: "h" }), { code: "INVALID_METADATA" });
  await assert.rejects(ctx.agent("p", { retries: -1 }), { code: "INVALID_METADATA" });
  await assert.rejects(ctx.agent("p", { label: "l", outputSchema: undefined }), { code: "INVALID_METADATA" }, "an undefined property is not JSON");
  await assert.rejects(ctx.shell("c", { cwd: "/x" }), { code: "INVALID_METADATA" });
});

test("fake ctx: a handle is sent to only from the scope that created it; names are unique per scope; phase never throws", async () => {
  const ctx = makeFakeCtx({ respond: () => { throw workflowError("AGENT_FAILED", "x"); } });
  ctx.enterScope("a");
  const h = ctx.agent.create({ name: "h", label: "l" });
  assert.throws(() => ctx.agent.create({ name: "h" }), { code: "INVALID_METADATA" });
  ctx.enterScope("b");
  ctx.agent.create({ name: "h", label: "l" }); // same name, other scope: allowed
  await assert.rejects(h.send("p"), { code: "INVALID_METADATA", message: "Agent handle sends must run in the scope that created the handle: h" });
  ctx.enterScope("a");
  await assert.rejects(h.send("p"), { code: "AGENT_FAILED" }, "from its own scope the send reaches the bridge");
  assert.doesNotThrow(() => ctx.phase("p"));
});

test("fake ctx: checkpoint runs validateCheckpoint (name, prompt and JSON context only; 1024 and 4096 byte caps)", async () => {
  const ctx = makeFakeCtx();
  assert.equal(await ctx.checkpoint({ name: "c", prompt: "p", context: ["a", "b"] }), true);
  await assert.rejects(ctx.checkpoint({ name: "c", prompt: "p", context: "x".repeat(5000) }), { code: "INVALID_METADATA" });
  await assert.rejects(ctx.checkpoint({ name: "c", prompt: "p", context: [], view: "/x" }), { code: "INVALID_METADATA" });
  await assert.rejects(ctx.checkpoint({ name: " ", prompt: "p", context: [] }), { code: "INVALID_METADATA" });
  await assert.rejects(ctx.checkpoint({ name: "c", prompt: "p".repeat(1025), context: [] }), { code: "INVALID_METADATA" });
});

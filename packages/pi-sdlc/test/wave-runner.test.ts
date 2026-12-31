// The parallel wave runner (Package 2A spec §3.3, §4; amendments §3.3) on the fake ctx of `support/fake-ctx.ts`, whose
// `parallel` and scopes follow pew's: the first block pins that. The effects go through the real record, interpreter and lanes.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { EFFECT_FUNCTION, OtherStep, RecordError, makeEffectRecord } from "../src/adapter/effect-record.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { createLaneScheduler } from "../src/adapter/lanes.ts";
import { makePerform, tracked } from "../src/adapter/run-effects.ts";
import type { RunEffects } from "../src/adapter/run-effects.ts";
import { executeWave, isAllowedBranchSession } from "../src/adapter/wave-runner.ts";
import type { WorktreeRef } from "../src/adapter/workflow.ts";
import type { ConcurrencyConfig } from "../src/core/config.ts";
import { PEW_BRANCH_ROOT } from "../src/core/phase-finalize.ts";
import type {
  Effect, EffectResult, WaveBranchFinish, WaveBranchOutcome, WaveBranchSpec, WaveBranchStep, WaveJsonValue, WaveRunResult,
} from "../src/core/types.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCall, FakeCtx, Respond } from "./support/fake-ctx.ts";

/** Lets everything that can run without an answer from outside run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await tick();
};

// --- the fake ctx: pew's `parallel` and async-local scopes ------------------------------------------------

describe("fake ctx: parallel as pew's (host-runtime.ts:226-248)", () => {
  test("the tasks run at the same time, each in its own worktree; outside there is still none", async () => {
    const ctx = makeFakeCtx();
    const gates: (() => void)[] = [];
    const task = (name: string) => () =>
      ctx.withWorktree(name, async (ref) => {
        await new Promise<void>((open) => void gates.push(open));
        await ctx.shell(`in ${name}`);
        return [name, String(ctx.scope), ref.path];
      });
    const wave = ctx.parallel("p", { a: task("wa"), b: task("wb") });
    await settle();
    assert.equal(gates.length, 2, "both are inside their worktree at once");
    assert.equal(ctx.scope, null);
    gates[1]();
    gates[0]();
    const { a, b } = await wave;
    assert.deepEqual([a.slice(0, 2), b.slice(0, 2)], [["wa", "wa"], ["wb", "wb"]]);
    assert.notEqual(a[2], b[2]);
    assert.deepEqual(ctx.trace, ["parallel p @-", "withWorktree wa @-", "withWorktree wb @-", "shell @wb", "shell @wa"]);
    assert.equal(ctx.scope, null);
  });

  test("calls are numbered per structural path, whatever the order between the tasks", async () => {
    const ctx = makeFakeCtx();
    const twice = (first: Promise<unknown>) => async () => {
      await first;
      await ctx.agent("p");
      await ctx.shell("c");
      return ctx.agent("p");
    };
    await ctx.agent("p");
    await ctx.parallel("w", { a: twice(settle()), b: twice(Promise.resolve()) });
    await ctx.agent("p");
    assert.deepEqual(ctx.identities, [
      "agent  #1", "agent w/b #1", "shell w/b @- #1", "agent w/b #2", "agent w/a #1", "shell w/a @- #1", "agent w/a #2", "agent  #2",
    ]);
  });

  test("the shells of one path are counted per worktree, the agents are not", async () => {
    const ctx = makeFakeCtx();
    const both = async () => {
      await ctx.agent("p");
      await ctx.shell("c");
      return null;
    };
    await both();
    await ctx.withWorktree("wa", both);
    await ctx.withWorktree("wa", both);
    assert.deepEqual(ctx.identities, ["agent  #1", "shell  @- #1", "agent  #2", "shell  @wa #1", "agent  #3", "shell  @wa #2"]);
  });

  test("a worktree's name is taken without the spaces around it; a blank one is INVALID_METADATA", async () => {
    const ctx = makeFakeCtx();
    const enter = (name: string) => ctx.withWorktree(name, async (ref) => [String(ctx.scope), ref.path]);
    const [scope, path] = await enter("w");
    assert.equal(scope, "w");
    assert.deepEqual(await enter(" w\t"), [scope, path]);
    assert.deepEqual(ctx.trace, ["withWorktree w @-", "withWorktree w @-"]);
    for (const blank of ["", " \t"]) await assert.rejects(enter(blank), { code: "INVALID_METADATA", message: "withWorktree name must be a non-empty string" });
    assert.equal(ctx.calls.length, 2, "a blank name does not reach the bridge");
  });

  test("a handle belongs to its task: another task has the name for itself and cannot send on it", async () => {
    const ctx = makeFakeCtx();
    const made = ctx.agent.create({ name: "h" });
    await ctx.parallel("w", {
      a: async () => ctx.agent.create({ name: "h" }).send("p"),
      b: async () => {
        await assert.rejects(made.send("p"), { code: "INVALID_METADATA" });
        return ctx.agent.create({ name: "h" }).send("p");
      },
    });
    await made.send("p");
  });

  test("a failed task: the others settle first, then the first failure in task order is thrown; a foreign error is INTERNAL_ERROR", async () => {
    const ctx = makeFakeCtx();
    const settled: string[] = [];
    const tasks = {
      a: async () => {
        await settle();
        settled.push("a");
        throw new Error("a broke");
      },
      b: async (): Promise<string> => {
        throw workflowError("AGENT_FAILED", "b broke");
      },
      c: async () => {
        await settle();
        settled.push("c");
        return "c";
      },
    };
    await assert.rejects(ctx.parallel("w", tasks), { code: "INTERNAL_ERROR", message: "a broke" });
    assert.deepEqual(settled, ["a", "c"]);
  });

  test("CANCELLED is thrown at once", async () => {
    const ctx = makeFakeCtx();
    const never = new Promise<string>(() => undefined);
    const cancelled = async (): Promise<string> => {
      throw workflowError("CANCELLED", "Workflow cancelled");
    };
    await assert.rejects(ctx.parallel("w", { a: () => never, b: cancelled }), { code: "CANCELLED" });
  });

  test("a result that is no JSON fails the whole call with RESULT_INVALID; blank names are INVALID_METADATA", async () => {
    const ctx = makeFakeCtx();
    const good = async (): Promise<unknown> => 1;
    await assert.rejects(ctx.parallel("w", { a: async () => ({ x: undefined }), b: good }), { code: "RESULT_INVALID" });
    await assert.rejects(ctx.parallel(" ", { a: good }), { code: "INVALID_METADATA" });
    await assert.rejects(ctx.parallel("w", { " ": good }), { code: "INVALID_METADATA" });
  });

  test("respond never sees a parallel; the run carries the signal it was given", async () => {
    const seen: FakeCall["op"][] = [];
    const { signal } = new AbortController();
    const ctx = makeFakeCtx({ run: { signal }, respond: (c) => void seen.push(c.op) });
    await ctx.parallel("w", { a: async () => null });
    assert.deepEqual(seen, []);
    assert.equal(ctx.run.signal, signal);
  });
});

// --- the rig ----------------------------------------------------------------------------------------------

const LOCAL = "alias-local";
const CLOUD = "alias-cloud";

type AgentEffect = Extract<Effect, { kind: "agent" }>;
const agent = (worktree: string | null, label: string, over: Partial<AgentEffect> = {}): AgentEffect => ({
  kind: "agent", label, step: "implement", model: CLOUD, prompt: label, schema: null, worktree, session: null, retries: 0, guides: [], ...over,
});
const shell = (worktree: string | null, cmd = "true"): Effect => ({ kind: "shell", label: cmd, cmd, bare: cmd, worktree, timeoutMs: 1_000 });
const open = (worktree: string): Effect => ({ kind: "openWorktree", worktree });
const evidence = (label: string): Effect => ({ kind: "evidence", label, content: "c" });
const write = (worktree: string | null, over: Partial<Extract<Effect, { kind: "writeFiles" }>> = {}): Effect => ({
  kind: "writeFiles", target: "worktree", worktree, files: { "notes.md": "n" }, ...over,
});

const completed = (payload: WaveJsonValue = null): WaveBranchFinish => ({ status: "completed", payload });

/** The branch `id` in the worktree `slice-<id>`: it asks for `effects` in order, then ends with `finish` of the answers. */
function branch(
  id: string,
  effects: readonly Effect[],
  over: Partial<WaveBranchSpec<EffectResult[]>> & { readonly finish?: (answers: EffectResult[]) => WaveBranchFinish } = {},
): WaveBranchSpec {
  const { finish = () => completed(), ...spec } = over;
  const at = (answers: EffectResult[]): WaveBranchStep<EffectResult[]> =>
    answers.length < effects.length ? { done: false, state: answers, effect: effects[answers.length] } : { done: true, outcome: finish(answers) };
  const machine: WaveBranchSpec<EffectResult[]> = {
    id,
    worktree: `slice-${id}`,
    start: () => at([]),
    advance: (answers, answer) => at([...answers, answer]),
    ...spec,
  };
  return machine;
}

/** A branch that opens its worktree and runs one shell in it. */
const sibling = (id: string): WaveBranchSpec => branch(id, [open(`slice-${id}`), shell(`slice-${id}`, `sibling ${id}`)]);

interface RigOptions {
  readonly respond?: Respond;
  readonly opened?: Record<string, WorktreeRef>;
  readonly worktreeRoot?: string;
  readonly lanes?: ConcurrencyConfig;
  /** Replaces a function of pew's context. */
  readonly ctx?: Partial<FakeCtx>;
  /** The entries of an earlier life of the run. */
  readonly journal?: Map<string, unknown>;
}

/** The wave as the run loop runs it: over one record, one interpreter and one `opened` map. */
function rig(o: RigOptions = {}) {
  const stopper = new AbortController();
  const ctx = Object.assign(makeFakeCtx({ respond: o.respond, run: { signal: stopper.signal }, worktreeRoot: o.worktreeRoot, journal: o.journal }), o.ctx);
  const opened: RunEffects["opened"] = new Map(Object.entries(o.opened ?? {}));
  const interpreted: Effect[] = [];
  const record = makeEffectRecord();
  ctx.functions[EFFECT_FUNCTION] = record.fn;
  const real = makeInterpreter(ctx, {
    timeouts: { agentMs: 1, implementMs: 2 },
    budgetMarks: { take: () => undefined },
    readUsage: async () => ({ usage: null, usageError: "none" }),
    dirs: { launch: () => "/launch", archive: () => "/archive", worktree: (name) => opened.get(name)?.path },
    ...(o.lanes === undefined ? {} : { lanes: { scheduler: createLaneScheduler(o.lanes), laneOf: (alias: string) => (alias === LOCAL ? "local" as const : "cloud" as const) } }),
  });
  const interpreter: typeof real = { replayed: real.replayed, run: (e, inner) => (interpreted.push(e), real.run(e, inner)) };
  const ask = makePerform(ctx, { record, interpreter, opened, clock: { now: Date.now, sleep: async () => {} } });
  const perform = tracked(ask, (effect) => effect(async () => undefined)); // as the workflow does it
  const wave = (branches: readonly WaveBranchSpec[], waveIndex = 0): Promise<EffectResult> => executeWave({ kind: "runWave", waveIndex, branches }, { ctx, perform, opened });
  return { ctx, opened, interpreted, wave, stop: () => stopper.abort() };
}

/** The outcomes of a wave that was answered, by branch id and in order. */
function outcomesOf(r: EffectResult): readonly WaveBranchOutcome[] {
  assert.ok(r.ok, JSON.stringify(r));
  return (r.value as WaveRunResult).outcomes;
}
async function outcomes(r: Promise<EffectResult>): Promise<Record<string, WaveBranchOutcome>> {
  return Object.fromEntries(outcomesOf(await r).map((o) => [o.id, o]));
}

/** `<status>`, for a failed one `failed <code>`. */
const verdict = (o: WaveBranchOutcome): string => (o.status === "failed" ? `failed ${o.code}` : o.status);
const verdicts = (r: EffectResult): string[] => outcomesOf(r).map((o) => `${o.id}: ${verdict(o)}`);

/** The worktrees entered, each once: every effect enters its own again. */
const entries = (ctx: FakeCtx): string[] => [...new Set(ctx.trace.filter((t) => t.startsWith("withWorktree")))];
const prompts = (ctx: FakeCtx): string[] => ctx.calls.flatMap((c) => (c.op === "agent" ? [c.prompt] : []));

/** Agent answers held back until `release(prompt)`; every other call is answered at once. */
function held(others: Respond = (c) => (c.op === "shell" ? { exitCode: 0, stdout: "", stderr: "" } : null)) {
  const waiting = new Map<string, () => void>();
  const respond: Respond = async (call) => {
    if (call.op !== "agent") return others(call);
    await new Promise<void>((go) => void waiting.set(call.prompt, go));
    return `answer to ${call.prompt}`;
  };
  const release = (prompt: string): void => {
    const go = waiting.get(prompt);
    assert.ok(go, `${prompt} has not reached pew`);
    go();
  };
  return { respond, release };
}

async function scratch(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "wave-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- the wave ---------------------------------------------------------------------------------------------

describe("a wave that may not start: INVALID_WAVE, pew and the branches see nothing", () => {
  const cases: Record<string, { readonly branches: readonly WaveBranchSpec[]; readonly waveIndex?: number }> = {
    "a negative index": { branches: [sibling("a")], waveIndex: -1 },
    "a fractional index": { branches: [sibling("a")], waveIndex: 0.5 },
    "an index that is no number": { branches: [sibling("a")], waveIndex: Number.NaN },
    "no branches": { branches: [] },
    "a blank id": { branches: [sibling("a"), branch(" ", [])] },
    "a blank worktree": { branches: [sibling("a"), branch("b", [], { worktree: "\t" })] },
    "an id twice": { branches: [sibling("a"), branch("a", [], { worktree: "slice-b" })] },
    "a worktree twice": { branches: [sibling("a"), branch("b", [], { worktree: "slice-a" })] },
    "a worktree twice but for the spaces, which pew trims": { branches: [sibling("a"), branch("b", [], { worktree: " slice-a " })] },
  };
  for (const [name, { branches, waveIndex }] of Object.entries(cases)) {
    test(name, async () => {
      const s = rig();
      let started = 0;
      const counted = branches.map((b) => ({ ...b, start: () => (started++, b.start()) }));
      const r = await s.wave(counted, waveIndex);
      assert.ok(!r.ok);
      assert.equal(r.code, "INVALID_WAVE");
      assert.notEqual(r.message, "");
      assert.deepEqual([s.ctx.trace, s.interpreted, started], [[], [], 0]);
    });
  }
});

describe("the branches of a wave", () => {
  test("they run in ctx.parallel(\"wave-<index>\"), each in its own worktree, one entry per effect; openWorktree is answered with the path and the branch, as in the run loop", async () => {
    const s = rig();
    const work = (id: string): WaveBranchSpec =>
      branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `impl:${id}`), shell(`slice-${id}`, `check ${id}`), evidence(id)], {
        finish: (answers) => completed(answers.map((a) => (a.ok ? (a.value as WaveJsonValue) : a.code))),
      });
    const r = await s.wave([work("b"), work("a")], 3);
    const info = (id: string) => {
      const ref = s.opened.get(`slice-${id}`);
      assert.ok(ref);
      return { id, name: `slice-${id}`, path: ref.path, branch: `${PEW_BRANCH_ROOT}/r1/${ref.path.slice(-16)}` };
    };
    const outcome = (id: string) => ({
      id, status: "completed", worktree: info(id), payload: [s.opened.get(`slice-${id}`), "answer", { exitCode: 0, stdout: "", stderr: "" }, null],
    });
    assert.deepEqual(r, { ok: true, value: { waveIndex: 3, outcomes: [outcome("a"), outcome("b")] } });
    assert.equal(s.ctx.trace[0], "parallel wave-3 @-");
    assert.deepEqual(entries(s.ctx), ["withWorktree slice-a @-", "withWorktree slice-b @-"]);
    assert.deepEqual(s.ctx.trace.filter((t) => t.endsWith("@slice-a")), ["agent @slice-a", "shell @slice-a"]);
    assert.deepEqual(s.ctx.trace.filter((t) => t.endsWith("@slice-b")), ["agent @slice-b", "shell @slice-b"]);
    assert.deepEqual(new Set(s.ctx.identities), new Set(["a", "b"].flatMap((id) => [`agent wave-3/${id}/sdlcEffect:2 #1`, `shell wave-3/${id}/sdlcEffect:3 @slice-${id} #1`])));
  });

  test("they start, and their outcomes are, in code unit order of the ids: not the given, the locale's or an object's key order", async () => {
    const ids = ["b", "a", "B", "9", "10", "__proto__"];
    const s = rig();
    const started: string[] = [];
    const r = await s.wave(ids.map((id) => branch(id, [], { finish: () => (started.push(id), completed(id)) })));
    const order = ["10", "9", "B", "__proto__", "a", "b"];
    assert.deepEqual(outcomesOf(r).map((o) => [o.id, o.payload]), order.map((id) => [id, id]));
    // pew starts the tasks in the key order of the record, integer-like keys first: always the same one
    assert.deepEqual(started, ["9", "10", "B", "__proto__", "a", "b"]);
  });

  test("a branch that ends first does not come first; paused, completed and failed are the machine's own", async () => {
    const h = held();
    const s = rig({ respond: h.respond });
    const finishes: Record<string, WaveBranchFinish> = {
      a: { status: "completed", payload: { commit: "abc" } },
      b: { status: "paused", reason: "an owner question", payload: ["q1"] },
      c: { status: "failed", code: "BUDGET", message: "too many attempts", payload: 3 },
    };
    const ended: string[] = [];
    const wave = s.wave(["a", "b", "c"].map((id) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, id)], { finish: () => (ended.push(id), finishes[id]) })));
    await settle();
    for (const id of ["c", "b", "a"]) {
      h.release(id);
      await settle();
    }
    const outcomes = outcomesOf(await wave);
    assert.deepEqual(ended, ["c", "b", "a"]);
    assert.deepEqual(outcomes.map(({ worktree, ...o }) => o), [{ id: "a", ...finishes.a }, { id: "b", ...finishes.b }, { id: "c", ...finishes.c }]);
    assert.deepEqual(outcomes.map((o) => o.worktree?.name), ["slice-a", "slice-b", "slice-c"]);
  });

  test("inside a branch one effect follows the other: the next agent is called when the last has answered", async () => {
    const h = held();
    const s = rig({ respond: h.respond });
    const wave = s.wave([branch("a", [open("slice-a"), agent("slice-a", "one"), agent("slice-a", "two")])]);
    await settle();
    assert.deepEqual(prompts(s.ctx), ["one"]);
    h.release("one");
    await settle();
    assert.deepEqual(prompts(s.ctx), ["one", "two"]);
    h.release("two");
    assert.deepEqual(verdicts(await wave), ["a: completed"]);
  });

  test("replay: every call has the same identity whatever the timing, with one slot for all", async () => {
    const run = async (order: readonly string[]): Promise<Set<string>> => {
      const answered = new Set<string>();
      const respond: Respond = async (c) => {
        if (c.op !== "agent") return c.op === "shell" ? { exitCode: 0, stdout: "", stderr: "" } : null;
        for (let i = 0; i < 4 * order.indexOf(c.prompt.slice(0, 1)); i++) await tick();
        answered.add(c.prompt);
        return c.prompt;
      };
      const s = rig({ respond, lanes: { local: 1, cloud: 1 } });
      const b = (id: string) => {
        const w = `slice-${id}`;
        return branch(id, [open(w), agent(w, `${id}1`), shell(w), agent(w, `${id}2`), agent(w, `${id}3`)]);
      };
      assert.deepEqual(verdicts(await s.wave(["a", "b", "c"].map(b))), ["a: completed", "b: completed", "c: completed"]);
      const calls = s.ctx.calls.flatMap((c) => (c.op === "agent" ? [c.prompt] : c.op === "shell" ? ["shell"] : []));
      return new Set(calls.map((prompt, i) => `${prompt} = ${s.ctx.identities[i]}`));
    };
    const first = await run(["a", "b", "c"]);
    assert.ok(first.has("b3 = agent wave-0/b/sdlcEffect:5 #1"), [...first].join("\n"));
    assert.deepEqual(await run(["c", "b", "a"]), first);
    assert.deepEqual(await run(["b", "a", "c"]), first);
  });

  test("a payload that is no JSON fails its branch alone, with its worktree and what it reported", async () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const bad: Record<string, unknown> = {
      undefined: undefined, NaN: Number.NaN, "a nested undefined": { x: [{ y: undefined }] }, "a Map": new Map(), "a function": () => 1, "a cycle": loop, "a symbol key": { [Symbol("s")]: 1 },
      "a symbol key on a list": Object.assign([1], { [Symbol("s")]: 1 }),
      "a hole": new Array(1),
    };
    for (const [name, payload] of Object.entries(bad)) {
      const s = rig();
      const finish = (): WaveBranchFinish => ({ status: "failed", code: "BUDGET", message: "too many attempts", payload: payload as WaveJsonValue });
      const r = await outcomes(s.wave([branch("a", [open("slice-a")], { finish }), sibling("b")]));
      assert.ok(r.a.status === "failed", name);
      assert.deepEqual([r.a.code, r.a.payload, r.a.worktree?.name], ["RESULT_INVALID", null, "slice-a"], name);
      assert.match(r.a.message, /BUDGET.*too many attempts/, name);
      assert.equal(verdict(r.b), "completed", name);
    }
  });

  test("JSON of every kind is a payload, the same object twice included", async () => {
    const shared = { n: 1 };
    const payload: WaveJsonValue = { a: [shared, shared], b: null, c: true, d: "", e: Object.assign(Object.create(null) as Record<string, number>, { x: 0 }) };
    const r = await outcomes(rig().wave([branch("a", [], { finish: () => completed(payload) })]));
    assert.deepEqual([r.a.status, r.a.payload], ["completed", payload]);
  });

  test("a machine that throws fails its branch alone: BRANCH_THROWN, with the worktree it had", async () => {
    const boom = (): never => {
      throw new Error("boom");
    };
    const s = rig();
    const r = await outcomes(s.wave([branch("a", [], { start: boom }), branch("b", [open("slice-b")], { finish: boom }), sibling("c")]));
    const thrown = (id: string) => ({ id, status: "failed", code: "BRANCH_THROWN", message: "boom", payload: null });
    assert.deepEqual(r.a, { ...thrown("a"), worktree: null });
    assert.ok(r.b.worktree);
    assert.deepEqual(r.b, { ...thrown("b"), worktree: { ...r.b.worktree, name: "slice-b", path: s.opened.get("slice-b")?.path } });
    assert.equal(verdict(r.c), "completed");
  });

  test("pew failing the parallel call itself is a failed effect with pew's code", async () => {
    const parallel = async (): Promise<never> => {
      throw workflowError("RESULT_INVALID", "parallel task result must be JSON-compatible");
    };
    assert.deepEqual(await rig({ ctx: { parallel } }).wave([sibling("a")]), { ok: false, code: "RESULT_INVALID", message: "parallel task result must be JSON-compatible" });
  });
});

describe("the firewall: an effect a branch may not ask for ends that branch, unseen by the interpreter and pew", () => {
  const inA = "slice-a";
  const forbidden: Record<string, Effect> = {
    "a checkpoint": { kind: "checkpoint", name: "c", prompt: "p", context: [], view: null },
    "a usage read": { kind: "usage" },
    "a phase": { kind: "phase", name: "p" },
    "a nested wave": { kind: "runWave", waveIndex: 1, branches: [sibling("x")] },
    "a kind nobody knows": { kind: "reboot", worktree: inA } as unknown as Effect,
    "an agent with the guardian's session": agent(inA, "l", { session: "guardian-g1" }),
    "an agent with another branch's session": agent(inA, "l", { session: "b-a0" }),
    "an agent with a session that is the branch's id alone": agent(inA, "l", { session: "a" }),
    "an agent in another branch's worktree": agent("slice-b", "l"),
    "an agent outside every worktree": agent(null, "l"),
    "a shell in another branch's worktree": shell("slice-b"),
    "a shell outside every worktree": shell(null),
    "files for another branch's worktree": write("slice-b"),
    "files for no worktree": write(null),
    "files for the launch directory": write(inA, { target: "launch" }),
    "files for the archive": write(inA, { target: "archive" }),
    "opening another worktree": open("slice-b"),
  };
  for (const [name, effect] of Object.entries(forbidden)) {
    test(`${name}: INVALID_WAVE_EFFECT; the sibling completes`, async () => {
      for (const before of [[], [open(inA)]]) {
        const s = rig();
        const r = await outcomes(s.wave([branch("a", [...before, effect, shell(inA, "never")]), sibling("b")]));
        assert.ok(r.a.status === "failed");
        assert.equal(r.a.code, "INVALID_WAVE_EFFECT");
        assert.notEqual(r.a.message, "");
        assert.equal(r.a.payload, null);
        assert.equal(r.a.worktree?.name ?? null, before.length === 0 ? null : inA, "a worktree it had opened stays named");
        assert.equal(verdict(r.b), "completed");
        assert.deepEqual(s.interpreted.map((e) => (e.kind === "shell" ? e.cmd : e.kind)), ["sibling b"]);
        assert.deepEqual(entries(s.ctx), before.length === 0 ? ["withWorktree slice-b @-"] : ["withWorktree slice-a @-", "withWorktree slice-b @-"]);
      }
    });
  }

  test("an agent label is one branch's alone (the turn budget marks are kept by it): both branches fail, the same whichever used it first; a third completes", async () => {
    const results: EffectResult[] = [];
    for (const order of [["a", "b"], ["b", "a"]]) {
      const h = held();
      const s = rig({ respond: h.respond });
      const work = (id: string) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `own:${id}`, { prompt: id }), agent(`slice-${id}`, "impl", { prompt: `impl ${id}` })]);
      const wave = s.wave([work("a"), work("b"), sibling("c")]);
      await settle();
      for (const id of order) {
        h.release(id);
        await settle();
      }
      assert.deepEqual(prompts(s.ctx).slice(2), order.map((id) => `impl ${id}`), "the order in which they used it");
      for (const id of order) h.release(`impl ${id}`);
      const r = await wave;
      results.push(r);
      assert.deepEqual(verdicts(r), ["a: failed INVALID_WAVE_EFFECT", "b: failed INVALID_WAVE_EFFECT", "c: completed"]);
      for (const o of outcomesOf(r).slice(0, 2)) {
        assert.ok(o.status === "failed");
        assert.match(o.message, /impl/);
        assert.deepEqual([o.payload, o.worktree?.name], [null, `slice-${o.id}`]);
      }
    }
    assert.deepEqual(results[1], results[0]);
  });

  test("with a session the budget marks are kept by the session: branches may share a label, but not one's session with another's label", async () => {
    const work = (id: string, label: string, session: string | null) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, label, { session })]);
    assert.deepEqual(verdicts(await rig().wave([work("a", "impl", "a-a0"), work("b", "impl", "b-a0")])), ["a: completed", "b: completed"]);
    const r = await rig().wave([work("a", "impl", "a-a0"), work("b", "a-a0", null), sibling("c")]);
    assert.deepEqual(verdicts(r), ["a: failed INVALID_WAVE_EFFECT", "b: failed INVALID_WAVE_EFFECT", "c: completed"]);
  });

  test("one branch may use an agent label again: its agents never run at the same time", async () => {
    assert.deepEqual(verdicts(await rig().wave([branch("a", [open(inA), agent(inA, "impl"), agent(inA, "impl")])])), ["a: completed"]);
  });

  test("an agent without a priority gets the branch's; its own stays, 0 too; without either there is none", async () => {
    const s = rig();
    const w = (id: string, over: Partial<WaveBranchSpec<EffectResult[]>>) =>
      branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `${id}1`), agent(`slice-${id}`, `${id}2`, { priority: 7 }), agent(`slice-${id}`, `${id}3`, { priority: 0 })], over);
    await s.wave([w("a", { priority: 40 }), w("b", {}), w("c", { priority: 0 })]);
    const priorities = Object.fromEntries(s.interpreted.flatMap((e) => (e.kind === "agent" ? [[e.label, e.priority]] : [])));
    assert.deepEqual(priorities, { a1: 40, a2: 7, a3: 0, b1: undefined, b2: 7, b3: 0, c1: 0, c2: 7, c3: 0 });
  });
});

describe("the sessions of a branch", () => {
  test("isAllowedBranchSession: none, or a name that goes on after `<id>-` and is not the guardian's", () => {
    const cases: readonly (readonly [string, string | null, boolean])[] = [
      ["slice-a", null, true], ["slice-a", "slice-a-a0", true], ["slice-a", "slice-a-f1", true], ["a", "a-b-a0", true], ["guardian", "guardian-a0", true],
      ["slice-a", "slice-b-a0", false], ["slice-a", "slice-a", false], ["slice-a", "slice-a-", false], ["slice-a", "slice-ab-a0", false], ["slice-a", "", false],
      ["slice-a", "slice-a-a0 ", false], ["slice-a", " slice-a-a0", false], ["slice-a", "guardian-g0", false], ["guardian", "guardian-g0", false], ["guardian", "guardian-g12", false],
    ];
    for (const [id, session, allowed] of cases) assert.equal(isAllowedBranchSession(id, session), allowed, `${id}: ${JSON.stringify(session)}`);
  });

  test("its own `<id>-a<n>` and `<id>-f<n>`: two sends go to one handle, made in its worktree, while the siblings use theirs", async () => {
    const s = rig();
    const work = (id: string) => {
      const send = (session: string, prompt: string) => agent(`slice-${id}`, `impl:${id}`, { session: `${id}-${session}`, prompt });
      return branch(id, [open(`slice-${id}`), send("a0", "red"), send("a0", "green"), send("f1", "fix")], { finish: (answers) => completed(answers.map((a) => a.ok)) });
    };
    const r = await s.wave([work("a"), work("b"), sibling("c")]);
    const all = [true, true, true, true];
    assert.deepEqual(outcomesOf(r).map((o) => [o.id, o.status, o.payload]), [["a", "completed", all], ["b", "completed", all], ["c", "completed", null]]);
    for (const id of ["a", "b"]) {
      const expected = [`create ${id}-a0`, `send ${id}-a0`, `send ${id}-a0`, `create ${id}-f1`, `send ${id}-f1`].map((t) => `${t} @slice-${id}`);
      assert.deepEqual(s.ctx.handleTrace.filter((t) => t.endsWith(`@slice-${id}`)), expected);
    }
  });

  test("a-b-a0 is a-b's and not a's: the same outcome whichever asks first; a sibling completes", async () => {
    const results: EffectResult[] = [];
    for (const order of [["a", "a-b"], ["a-b", "a"]]) {
      const h = held();
      const s = rig({ respond: h.respond });
      const work = (id: string) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `own:${id}`, { prompt: id }), agent(`slice-${id}`, `impl:${id}`, { session: "a-b-a0" })]);
      const wave = s.wave([work("a"), work("a-b"), sibling("c")]);
      await settle();
      for (const id of order) {
        h.release(id);
        await settle();
      }
      const r = await wave;
      results.push(r);
      assert.deepEqual(verdicts(r), ["a: failed INVALID_WAVE_EFFECT", "a-b: completed", "c: completed"]);
      const [a] = outcomesOf(r);
      assert.ok(a.status === "failed");
      assert.match(a.message, /a-b-a0.*branch a-b/);
      assert.deepEqual([a.payload, a.worktree?.name], [null, "slice-a"]);
      assert.deepEqual(s.ctx.handleTrace, ["create a-b-a0 @slice-a-b", "send a-b-a0 @slice-a-b"]);
      assert.deepEqual(s.interpreted.flatMap((e) => (e.kind === "agent" && e.session !== null ? [e.label] : [])), ["impl:a-b"], "a's never reaches the interpreter");
    }
    assert.deepEqual(results[1], results[0]);
  });

  test("the longest id owns it, also when that branch never asks for it", async () => {
    const s = rig();
    const work = (id: string) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `impl:${id}`, { session: "a-b-c-a0" })]);
    const r = await s.wave([work("a"), work("a-b"), sibling("a-b-c"), work("d")]);
    assert.deepEqual(verdicts(r), ["a: failed INVALID_WAVE_EFFECT", "a-b: failed INVALID_WAVE_EFFECT", "a-b-c: completed", "d: failed INVALID_WAVE_EFFECT"]);
    assert.deepEqual(s.ctx.handleTrace, []);
  });

  test("guardian-g0 is the run's guardian, on a branch named guardian too; its sibling completes", async () => {
    const s = rig();
    const work = (session: string) => branch("guardian", [open("slice-guardian"), agent("slice-guardian", "l", { session })]);
    assert.deepEqual(verdicts(await s.wave([work("guardian-g0"), sibling("b")])), ["b: completed", "guardian: failed INVALID_WAVE_EFFECT"]);
    assert.deepEqual(s.ctx.handleTrace, []);
    assert.deepEqual(verdicts(await rig().wave([work("guardian-a0"), sibling("b")])), ["b: completed", "guardian: completed"]);
  });

  test("a guardian is allowed, without a session or in one of the branch's own", async () => {
    for (const session of [null, "a-a0"]) {
      assert.deepEqual(verdicts(await rig().wave([branch("a", [open("slice-a"), agent("slice-a", "l", { step: "guardian", session })]), sibling("b")])), ["a: completed", "b: completed"]);
    }
  });

  test("a refused name gets the whole rule, whichever part of it the name breaks", async () => {
    for (const [id, session] of [["guardian", "guardian-g0"], ["a", "a-"], ["a", "a-a0 "], ["a", "b-a0"]]) {
      const [o] = outcomesOf(await rig().wave([branch(id, [open(`slice-${id}`), agent(`slice-${id}`, "l", { session })])]));
      assert.ok(o.status === "failed");
      assert.equal(o.message, `agent l has the session "${session}": a session of the branch ${id} is "${id}-" and at least one more character, without spaces around it, and never guardian-g<n>`);
    }
  });
});

describe("the worktree of a branch", () => {
  const W = "slice-a";
  const REF = { path: "/w/a", branch: `${PEW_BRANCH_ROOT}/r1/00000000000000aa` };
  const answering = (ref: { path: string; branch: string }): Respond => (c) =>
    c.op === "withWorktree" && c.name === W ? ref : c.op === "shell" ? { exitCode: 0, stdout: "", stderr: "" } : null;

  test("not opened by this run: the first effect in it must be openWorktree, else WORKTREE_NOT_OPENED and pew makes none", async () => {
    for (const first of [agent(W, "l"), shell(W), write(W)]) {
      const s = rig();
      const r = await s.wave([branch("a", [evidence("e"), first, open(W)]), sibling("b")]);
      assert.deepEqual(verdicts(r), ["a: failed WORKTREE_NOT_OPENED", "b: completed"], first.kind);
      assert.equal(outcomesOf(r)[0].worktree, null);
      assert.deepEqual(entries(s.ctx), ["withWorktree slice-b @-"]);
    }
  });

  test("evidence runs outside, before it and after; a branch that never needs one ends with worktree null", async () => {
    const s = rig();
    const r = await outcomes(s.wave([branch("a", [evidence("e1"), open(W), evidence("e2")]), branch("b", [evidence("e3")]), branch("c", [])]));
    assert.deepEqual(s.ctx.trace.filter((t) => t.startsWith("evidence")), ["evidence @-", "evidence @-", "evidence @-"]);
    assert.deepEqual([r.a, r.b, r.c].map((o) => [o.status, o.worktree?.name]), [["completed", W], ["completed", undefined], ["completed", undefined]]);
    assert.deepEqual([r.b.worktree, r.c.worktree], [null, null]);
  });

  test("opened before the wave: a branch may skip openWorktree or ask again, also twice; it is named either way", async () => {
    for (const effects of [[shell(W)], [open(W), shell(W)], [shell(W), open(W), open(W), shell(W)]]) {
      const s = rig({ opened: { [W]: REF }, respond: answering(REF) });
      const r = await outcomes(s.wave([branch("a", effects, { finish: (answers) => completed(answers.every((x) => x.ok)) })]));
      assert.deepEqual(r.a, { id: "a", status: "completed", payload: true, worktree: { id: "a", name: W, ...REF } });
      assert.deepEqual(entries(s.ctx), [`withWorktree ${W} @-`]);
      assert.deepEqual([...s.opened], [[W, REF]]);
    }
  });

  test("opened before the wave at another path: WORKTREE_FAILED, nothing runs there and the recorded path stays", async () => {
    const before = { ...REF, path: "/w/before" };
    for (const first of [shell(W), open(W)]) {
      const s = rig({ opened: { [W]: before }, respond: answering(REF) });
      const finish = ([answer]: EffectResult[]): WaveBranchFinish => ({ status: "failed", code: answer.ok ? "ok" : answer.code, message: "as the machine sees it", payload: null });
      const r = await s.wave([branch("a", [first], { finish }), sibling("b")]);
      assert.deepEqual(verdicts(r), ["a: failed WORKTREE_FAILED", "b: completed"], first.kind);
      assert.equal(s.opened.get(W), before);
      assert.deepEqual(s.interpreted.map((e) => (e.kind === "shell" ? e.cmd : e.kind)), ["sibling b"]);
    }
  });

  test("on a branch outside the run's namespace: WORKTREE_FAILED without a worktree, not recorded, nothing runs there", async () => {
    const s = rig({ respond: answering({ path: "/w/a", branch: "main" }) });
    const r = await s.wave([branch("a", [open(W), shell(W)]), sibling("b")]);
    assert.deepEqual(verdicts(r), ["a: failed WORKTREE_FAILED", "b: completed"]);
    const [a] = outcomesOf(r);
    assert.ok(a.status === "failed");
    assert.match(a.message, /main/);
    assert.equal(a.worktree, null);
    assert.equal(s.opened.has(W), false);
    assert.deepEqual(s.interpreted.map((e) => (e.kind === "shell" ? e.cmd : e.kind)), ["sibling b"]);
  });

  test("pew cannot make it: pew's own code; a withWorktree that never enters is WORKTREE_FAILED", async () => {
    const dirty: Respond = (c) => {
      if (c.op === "withWorktree" && c.name === W) throw workflowError("RUN_BUDGET", "no more worktrees");
      return null;
    };
    const s = rig({ respond: dirty });
    const r = await s.wave([branch("a", [open(W), shell(W)]), sibling("b")]);
    assert.deepEqual(outcomesOf(r)[0], { id: "a", status: "failed", code: "RUN_BUDGET", message: "no more worktrees", payload: null, worktree: null });
    assert.deepEqual(verdicts(r), ["a: failed RUN_BUDGET", "b: completed"]);

    const skipped = await rig({ ctx: { withWorktree: async () => null as never } }).wave([branch("a", [open(W), shell(W)])]);
    assert.deepEqual(verdicts(skipped), ["a: failed WORKTREE_FAILED"]);
    assert.equal(outcomesOf(skipped)[0].worktree, null);
  });

  test("a withWorktree that fails after the effect ran is no entry failure: its outcome is lost, the run cannot go on", async () => {
    const s = rig({
      ctx: {
        withWorktree: async (_name, cb) => {
          await cb(REF);
          throw workflowError("WORKTREE_FAILED", "late");
        },
      },
    });
    await assert.rejects(s.wave([branch("a", [open(W)])]), (e) => e instanceof RecordError && /openWorktree slice-a.*WORKTREE_FAILED: late/.test(e.message));
  });

  test("files are written into the worktree the branch has just opened", async () => {
    await scratch(async (dir) => {
      const s = rig({ worktreeRoot: dir });
      const files = (text: string): Effect => write(W, { files: { "notes/a.md": text } });
      const r = await s.wave([branch("a", [open(W), files("from a")], { finish: ([, answer]) => completed(answer.ok ? "written" : answer.message) }), sibling("b")]);
      const [a] = outcomesOf(r);
      assert.equal(a.payload, "written");
      assert.ok(a.worktree);
      assert.equal(s.opened.get(W)?.path, a.worktree.path);
      assert.equal(await readFile(join(a.worktree.path, "notes/a.md"), "utf8"), "from a");
    });
  });

  test("names are the same but for the spaces around them, as pew has it: the branch works in the trimmed one", async () => {
    await scratch(async (dir) => {
      const s = rig({ worktreeRoot: dir });
      const finish = (answers: EffectResult[]) => completed(answers.map((x) => x.ok));
      const [a] = outcomesOf(await s.wave([branch("a", [open(W), shell(` ${W}`), write(`${W} `), agent(` ${W} `, "l")], { worktree: ` ${W} `, finish })]));
      assert.deepEqual([a.status, a.payload, a.worktree?.name], ["completed", [true, true, true, true], W]);
      assert.deepEqual(s.interpreted.map((e) => "worktree" in e && e.worktree), [W, W, W]);
      assert.deepEqual([...s.opened.keys()], [W]);
      assert.deepEqual(entries(s.ctx), [`withWorktree ${W} @-`]);
    });
  });
});

describe("a stopped run: the wave throws, no branch goes on", () => {
  test("stopped before the wave: no effect runs and no worktree is entered", async () => {
    const s = rig();
    s.stop();
    await assert.rejects(s.wave([sibling("a"), branch("b", [evidence("e")])]));
    assert.deepEqual([s.interpreted, entries(s.ctx)], [[], []]);
  });

  test("stopped during an agent: the interpreter's CANCELLED never reaches the machine, although it would go on", async () => {
    const answers: EffectResult[] = [];
    const s = rig({
      respond: (c) => {
        if (c.op !== "agent") return null;
        s.stop();
        throw workflowError("CANCELLED", "Workflow cancelled");
      },
    });
    const b = branch("a", [open("slice-a"), agent("slice-a", "l"), shell("slice-a", "never")]);
    await assert.rejects(s.wave([{ ...b, advance: (state, r) => (answers.push(r), b.advance(state, r)) }]));
    assert.deepEqual(answers.map((r) => r.ok), [true], "the openWorktree answer alone");
    assert.deepEqual(s.interpreted.map((e) => e.kind), ["agent"]);
  });

  test("stopped while its worktree was made: nothing runs in it", async () => {
    const s = rig({ respond: (c) => (c.op === "withWorktree" ? s.stop() : null) });
    await assert.rejects(s.wave([sibling("a")]));
    assert.deepEqual(s.interpreted, []);
  });

  test("pew's own CANCELLED passes, a throw of the machine too: neither is an outcome", async () => {
    const s = rig({
      respond: () => {
        s.stop();
        throw workflowError("CANCELLED", "Run is stopped");
      },
    });
    await assert.rejects(s.wave([sibling("a")]), { code: "CANCELLED", message: "Run is stopped" });

    const late = rig();
    const finish = (): never => {
      late.stop();
      throw new Error("boom");
    };
    await assert.rejects(late.wave([branch("a", [open("slice-a")], { finish })]), { message: "boom" });
  });

  test("stopped while a branch waits for a slot: every branch stops, no other agent reaches pew", async () => {
    const h = held();
    const s = rig({ respond: h.respond, lanes: { local: 1, cloud: 1 } });
    const work = (id: string) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, id), shell(`slice-${id}`, "never")]);
    const wave = assert.rejects(s.wave([work("a"), work("b")]));
    await settle();
    assert.deepEqual(prompts(s.ctx), ["a"]);
    s.stop();
    h.release("a");
    await wave;
    assert.deepEqual(prompts(s.ctx), ["a"]);
    assert.ok(!s.ctx.calls.some((c) => c.op === "shell"));
  });
});

describe("CANCELLED before the signal aborts (pew marks a run stopped first): the wave throws it, it is no branch's outcome", () => {
  const W = "slice-a";
  const cancelled = (message = "Workflow cancelled"): Error => workflowError("CANCELLED", message);
  /** `spec`, telling `heard` of every answer its machine gets. */
  const overheard = (spec: WaveBranchSpec, heard: string[]): WaveBranchSpec => ({
    ...spec,
    advance: (state, r) => (heard.push(`${spec.id} ${r.ok ? "ok" : r.code}`), spec.advance(state, r)),
  });
  /** A branch that opens its worktree, runs the agent `id` and would go on. */
  const work = (id: string): WaveBranchSpec => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, id), shell(`slice-${id}`, "never")]);
  const shells = (ctx: FakeCtx): string[] => ctx.calls.flatMap((c) => (c.op === "shell" ? [c.command] : []));

  for (const [name, effect] of Object.entries({ "an agent": agent(W, "l"), "a send": agent(W, "l", { session: "a-a0" }), "a shell": shell(W), evidence: evidence("e") })) {
    test(`as the answer to ${name}: rejected with its code, which pew's parallel does not keep; the machine never hears of it`, async () => {
      const s = rig({
        respond: (c) => {
          if (c.op === "withWorktree") return null;
          throw cancelled();
        },
      });
      const heard: string[] = [];
      await assert.rejects(s.wave([overheard(branch("a", [open(W), effect, evidence("never")]), heard), branch("b", [])]), { code: "CANCELLED", message: "Workflow cancelled" });
      assert.equal(s.ctx.run.signal?.aborted, false);
      assert.deepEqual([heard, s.interpreted.length], [["a ok"], 1], "the openWorktree answer alone");
    });
  }

  test("a sibling in the middle of an effect asks for no further one, before and behind the cancelled branch; one that ended is no result either", async () => {
    for (const [stopped, working] of [["a", "b"], ["b", "a"]]) {
      const h = held();
      const s = rig({
        respond: async (c) => {
          const answer = await h.respond(c);
          if (c.op === "agent" && c.prompt === stopped) throw cancelled();
          return answer;
        },
      });
      const heard: string[] = [];
      const wave = assert.rejects(s.wave([overheard(work("a"), heard), overheard(work("b"), heard), sibling("c")]), { code: "CANCELLED", message: "Workflow cancelled" });
      await settle();
      h.release(stopped);
      await settle();
      h.release(working);
      await wave;
      assert.deepEqual(heard, ["a ok", "b ok"], "the openWorktree answers alone");
      assert.deepEqual(shells(s.ctx), ["sibling c"]);
    }
  });

  test("a sibling whose answer comes after it asks for nothing and enters no worktree", async () => {
    for (const next of [evidence("never"), open(W)]) {
      const gates: (() => void)[] = [];
      const s = rig({
        respond: async (c) => {
          if (c.op !== "evidence") return null;
          await new Promise<void>((go) => void gates.push(go));
          if ((c.content as { label: string }).label === "stop") throw cancelled();
          return null;
        },
      });
      const heard: string[] = [];
      const wave = assert.rejects(s.wave([overheard(branch("a", [evidence("e"), next]), heard), branch("b", [evidence("stop")])]), { code: "CANCELLED" });
      await settle();
      for (const go of gates.reverse()) {
        go(); // b's first
        await settle();
      }
      await wave;
      assert.deepEqual(heard, []);
      assert.deepEqual([s.interpreted.length, entries(s.ctx)], [2, []]);
    }
  });

  test("a sibling whose worktree is being made does nothing in it", async () => {
    let made = (): void => undefined;
    const s = rig({
      respond: async (c) => {
        if (c.op === "withWorktree") return new Promise((go) => void (made = () => go(null)));
        throw cancelled();
      },
    });
    const wave = assert.rejects(s.wave([sibling("a"), branch("b", [evidence("stop")])]), { code: "CANCELLED" });
    await settle();
    made();
    await wave;
    assert.deepEqual([entries(s.ctx), s.interpreted.map((e) => e.kind)], [[`withWorktree ${W} @-`], ["evidence"]]);
  });

  test("thrown by withWorktree: the wave rejects; the sibling still at work asks for nothing more", async () => {
    let refuse = (): void => undefined;
    const h = held(async (c) => {
      if (c.op === "withWorktree" && c.name === W) await new Promise((_, no) => void (refuse = () => no(cancelled("Run is stopped"))));
      return null;
    });
    const s = rig({ respond: h.respond });
    const wave = s.wave([sibling("a"), work("b")]);
    await settle();
    refuse();
    await settle();
    h.release("b");
    await assert.rejects(wave, { code: "CANCELLED", message: "Run is stopped" });
    assert.deepEqual([shells(s.ctx), s.interpreted.map((e) => e.kind)], [[], ["agent"]]);
  });

  test("thrown inside a branch by something else than pew: it passes as it is", async () => {
    const foreign = Object.assign(new Error("gone"), { code: "CANCELLED" });
    const finish = (): never => {
      throw foreign;
    };
    await assert.rejects(rig().wave([branch("a", [], { finish }), sibling("b")]), (err) => err === foreign);
    await assert.rejects(rig().wave([sibling("a"), branch("b", [open("slice-b")], { finish })]), (err) => err === foreign);
  });

  test("thrown by pew's parallel itself", async () => {
    const own = cancelled();
    const parallel = async (): Promise<never> => {
      throw own;
    };
    await assert.rejects(rig({ ctx: { parallel } }).wave([sibling("a")]), (err) => err === own);
  });

  test("the first one is the wave's: neither a sibling's nor the abort that follows replaces it", async () => {
    const h = held();
    const s = rig({
      respond: async (c) => {
        const answer = await h.respond(c);
        if (c.op === "agent" && c.prompt !== "c") throw cancelled(`${c.prompt} cancelled`);
        return answer;
      },
    });
    const wave = assert.rejects(s.wave([work("a"), work("b"), work("c")]), { code: "CANCELLED", message: "b cancelled" });
    await settle();
    h.release("b");
    await settle();
    h.release("a");
    await settle();
    s.stop();
    h.release("c");
    await wave;
    assert.deepEqual(shells(s.ctx), []);

    let refuse = (): void => undefined;
    const late = rig({
      respond: async (c) => {
        if (c.op === "withWorktree") return new Promise((_, no) => void (refuse = () => no(cancelled("a cancelled"))));
        throw cancelled("b cancelled");
      },
    });
    const other = assert.rejects(late.wave([sibling("a"), branch("b", [evidence("stop")])]), { code: "CANCELLED", message: "b cancelled" });
    await settle();
    refuse();
    await other;
  });
});

describe("a wave of a resumed run", () => {
  const journalOf = async (branches: readonly WaveBranchSpec[]): Promise<Map<string, unknown>> => {
    const journal = new Map<string, unknown>();
    await rig({ journal }).wave(branches);
    return journal;
  };
  const forget = (journal: Map<string, unknown>, id: string): void => {
    for (const path of [...journal.keys()].filter((p) => p.includes(`/${id}/`))) journal.delete(path);
  };
  /** The step `label` is asked for only after the returned function was called. */
  function holdBack(s: ReturnType<typeof rig>, label: string): () => void {
    let goOn = (): void => undefined;
    const held = new Promise<void>((go) => void (goOn = go));
    const { invoke } = s.ctx;
    s.ctx.invoke = async (...args) => {
      if (args[2] === label) await held;
      return invoke(...args);
    };
    return goOn;
  }
  const work = (id: string, last = "end"): WaveBranchSpec => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, `impl:${id}`), evidence(id), shell(`slice-${id}`, `${last} ${id}`)]);

  test("every answer comes from the record: nothing runs and no worktree is entered; the worktrees are named all the same", async () => {
    const first = rig();
    const asLive = await first.wave([work("a"), work("b")]);
    const s = rig({ journal: await journalOf([work("a"), work("b")]) });
    const r = await s.wave([work("a"), work("b")]);
    assert.deepEqual(outcomesOf(r).map((o) => [o.id, o.status, o.worktree?.name]), outcomesOf(asLive).map((o) => [o.id, o.status, o.worktree?.name]));
    assert.deepEqual([s.interpreted, s.ctx.trace], [[], ["parallel wave-0 @-"]]);
  });

  test("a step that differs in one branch ends all of them, as no branch's failure: the machine never hears of it, a sibling asks for nothing more", async () => {
    const journal = await journalOf([work("a"), work("b")]);
    forget(journal, "b"); // b was slower: its steps are new
    const kept = [...journal];
    const heard: string[] = [];
    const s = rig({ journal });
    const a = work("a", "another end");
    const goOn = holdBack(s, "another end a");
    const wave = assert.rejects(s.wave([{ ...a, advance: (state, r) => (heard.push(r.ok ? "ok" : r.code), a.advance(state, r)) }, work("b")]), (e) => e instanceof OtherStep && /another end a/.test(e.message));
    await settle();
    goOn();
    await wave;
    assert.deepEqual(heard, ["ok", "ok", "ok"]);
    assert.deepEqual([s.interpreted, entries(s.ctx), [...journal]], [[], [], kept], "b was not let on: nothing ran and nothing was recorded");
  });

  test("a branch that was slower begins only when every other one has taken over its record, also one that ends there; then all go on", async () => {
    const all = [work("a"), work("b"), branch("c", [open("slice-c"), shell("slice-other", "never")])]; // c ends as INVALID_WAVE_EFFECT
    const journal = await journalOf(all);
    forget(journal, "b");
    const s = rig({ journal });
    const goOn = holdBack(s, "end a");
    const wave = s.wave(all);
    await settle();
    assert.deepEqual([s.interpreted, entries(s.ctx)], [[], []], "a is not through its record");
    goOn();
    assert.deepEqual(verdicts(await wave), ["a: completed", "b: completed", "c: failed INVALID_WAVE_EFFECT"]);
    assert.deepEqual(s.interpreted.map((e) => e.kind), ["agent", "evidence", "shell"], "b's steps after its worktree");
  });
});

describe("the lanes in a wave", () => {
  test("a local and a cloud agent of two branches run at once, a second local one waits, a shell never does", async () => {
    const h = held();
    const s = rig({ respond: h.respond, lanes: { local: 1, cloud: 1 } });
    const work = (id: string, model: string) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, id, { model })]);
    const wave = s.wave([work("a", LOCAL), work("b", CLOUD), work("c", LOCAL), work("d", CLOUD), sibling("e")]);
    await settle();
    assert.deepEqual(prompts(s.ctx), ["a", "b"], "both lanes are full");
    assert.ok(s.ctx.trace.includes("shell @slice-e"), "the shell ran all the same");
    h.release("b");
    await settle();
    assert.deepEqual(prompts(s.ctx), ["a", "b", "d"], "a cloud slot is for a cloud agent");
    h.release("a");
    await settle();
    assert.deepEqual(prompts(s.ctx), ["a", "b", "d", "c"]);
    assert.deepEqual(s.ctx.trace.filter((t) => t.startsWith("agent")), ["agent @slice-a", "agent @slice-b", "agent @slice-d", "agent @slice-c"], "each in its own worktree, whoever freed the slot");
    h.release("c");
    h.release("d");
    assert.deepEqual(verdicts(await wave), ["a: completed", "b: completed", "c: completed", "d: completed", "e: completed"]);
  });

  test("the local lane takes the waiting branch with the smallest priority first", async () => {
    const h = held();
    const s = rig({ respond: h.respond, lanes: { local: 1, cloud: 1 } });
    const work = (id: string, priority?: number) => branch(id, [open(`slice-${id}`), agent(`slice-${id}`, id, { model: LOCAL })], priority === undefined ? {} : { priority });
    const wave = s.wave([work("a"), work("b"), work("c", 300), work("d", 50)]);
    for (const id of ["a", "d", "c", "b"]) {
      await settle();
      h.release(id);
    }
    await wave;
    assert.deepEqual(prompts(s.ctx), ["a", "d", "c", "b"]);
  });
});

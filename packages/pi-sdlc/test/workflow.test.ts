// M2.5: the workflow function `sdlcHybrid` (spec §7 G2, §9 scope grouping, §15) over an in-memory pew context: the
// launch checks before any agent, the run loop's scopes, the per-run directories and probes, the strict JSON result.
// M6.29 (spec §5.6 Handle, Blocking; §9 scope grouping; rev 6.20): the consults of the slices phase over the real core machine,
// the real interpreter and a fake pew context that refuses what pew refuses: the guardian, the launch writes (ledger, proposals)
// and the owner's checkpoints run outside every scope between the slice-scope effects; the answer re-enters the asker's scope at
// the recorded path and goes to the same handle; a handle lives only inside its function invocation (a second invocation, a cold
// resume, creates it again by name). The expected windows of effects and handle calls are written from the spec.
// M3.C (Package 2A spec §3.3): a `runWave` between them, with what the loop lends it: its lanes, worktrees and prefix guard.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { makeContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { EFFECT_FUNCTION, makeEffectRecord } from "../src/adapter/effect-record.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import type { ConsumeResult } from "../src/adapter/launch-store.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import type { SdlcHybridDeps } from "../src/adapter/workflow.ts";
import { otherVersion } from "../src/core/cannot-continue.ts";
import type { Question } from "../src/core/cannot-continue.ts";
import { buildLaunchCall } from "../src/core/launch.ts";
import type { Machine } from "../src/core/machine.ts";
import { PEW_BRANCH_ROOT } from "../src/core/phase-finalize.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { initialFacts, resultOf } from "../src/core/state.ts";
import type { Advance } from "../src/core/state.ts";
import type { Effect, EffectResult, RunInput, SdlcResult, WaveBranchSpec, WaveBranchStep, WaveRunResult } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCall, FakeCtx, FakeCtxOptions, WorktreeRef } from "./support/fake-ctx.ts";
import { jsonValue } from "./support/pew-validation.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { handleId, pewDisk, pewProcess } from "./support/fake-pew.ts";
import { baseInput, askedIds, designOf, happyWorld, s1Ruling, slice } from "./support/sim.ts";
import type { Policy } from "./support/sim.ts";
import { Killed, asking, makeWorld } from "./support/slice-world.ts";
import type { World, WorldOptions } from "./support/slice-world.ts";

type Cfg = ReturnType<typeof defaultConfig>;

const INPUT: RunInput = baseInput(); // nonce n-1, slug context-flag
/** An agent record of pew's RunStore without `cost` (M0.5 review finding 8: summed as 0, never NaN). */
const AGENT_NO_COST = {
  id: "r1:1", name: "a", label: "recon:-:1", state: "completed", attempts: 1,
  model: { provider: "local", model: "fast", thinking: "high" },
  accounting: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
};
const ATTACHED = { agents: [AGENT_NO_COST], delivery: { mode: "foreground", state: "attached" } };
const END: SdlcResult = { ...resultOf(initialFacts(INPUT, true), "failed", "the scripted end"), usageError: "scripted" };

/** A RunStore class over one status; it records its constructor arguments, and a read inside a scope is a programming error. */
function runStore(status: unknown, scopeOf: () => string | null) {
  const made: unknown[][] = [];
  class Fake {
    constructor(...args: unknown[]) {
      made.push(args);
    }
    async loadStatus() {
      const s = scopeOf();
      if (s !== null) throw new Error(`programming error: the run store read inside the scope ${s}`);
      return structuredClone(status);
    }
  }
  return { Fake, made };
}

/** A machine that asks the given effects in order and then ends with `end`; it records every answer. `fault`: the
 * `at`-th `advance` (1-based) throws `error`, a fault of the core itself. */
function scripted(effects: readonly Effect[], end: SdlcResult = END, fault?: { at: number; error: Error }) {
  const seen: { effect: Effect; result: EffectResult }[] = [];
  let starts = 0;
  const at = (i: number): Advance => {
    const state = { phase: "design" as const, run: initialFacts(INPUT, true), sub: i };
    return i < effects.length ? { state, effect: effects[i], result: null } : { state, effect: null, result: end };
  };
  const machine: Machine = {
    start: () => (starts++, at(0)),
    advance: (state, result) => {
      const i = state.sub as number;
      seen.push({ effect: effects[i], result });
      if (fault !== undefined && seen.length === fault.at) throw fault.error;
      return at(i + 1);
    },
  };
  return { machine, seen, starts: () => starts };
}

interface SetupOptions {
  input?: unknown;
  ctx?: FakeCtxOptions;
  consume?: ConsumeResult;
  cfg?: Cfg;
  home?: string;
  status?: unknown;
  deps?: Partial<SdlcHybridDeps>;
}

function setup(o: SetupOptions = {}) {
  const input = o.input ?? INPUT;
  const home = o.home ?? "/home/u";
  const cfg = o.cfg ?? defaultConfig();
  const ctx: FakeCtx = makeFakeCtx({ ...o.ctx, run: { args: structuredClone(input), ...o.ctx?.run } });
  const runs = new Set<string>();
  const consumed: { input: unknown; runId: string; runsHad: boolean }[] = [];
  const store = runStore(o.status ?? ATTACHED, () => ctx.scope);
  const deps: SdlcHybridDeps = {
    io: {
      env: {},
      home,
      readFile: async (p) => {
        if (p === `${home}/.pi/agent/pi-sdlc/config.json`) return JSON.stringify(cfg);
        throw new Error(`ENOENT: no such file ${p}`);
      },
    },
    launches: {
      agentDir: `${home}/.pi/agent`,
      consume: async (i, runId) => {
        consumed.push({ input: i, runId, runsHad: runs.has(runId) });
        return o.consume ?? { status: "ok", version: "1.0.0", resumed: false };
      },
    },
    runs,
    version: "1.0.0",
    owner: { end: async () => assert.fail("the owner was asked") },
    record: makeEffectRecord(),
    budgetMarks: { take: () => undefined },
    contextTokens: makeContextTokenEntries(),
    RunStore: store.Fake,
    sleep: async () => {},
    ...o.deps,
  };
  const fn = makeSdlcHybrid(deps);
  /** Another run's context with the same functions registered. */
  const ctxOf = (options: FakeCtxOptions): FakeCtx => {
    const other = makeFakeCtx(options);
    other.functions[EFFECT_FUNCTION] = deps.record.fn;
    return other;
  };
  ctx.functions[EFFECT_FUNCTION] = deps.record.fn;
  return { ctx, ctxOf, deps, runs, consumed, store, fn, run: () => fn.run(structuredClone(input), ctx) };
}

// M6.28 review L4: the setup hook's guardian-context store is required where the run's interpreter is built, so that a wiring slip
// (a store the hook and the run do not share, or none) is a compile error, not a guardian whose rotation by tokens never comes.
type ContextTokensRequired = undefined extends SdlcHybridDeps["contextTokens"] ? false : true;
const contextTokensRequired: ContextTokensRequired = true;
void contextTokensRequired;

/** The result is strict JSON (pew's `jsonValue`, spec §15) and passes the function's output schema. */
function assertStrict(r: SdlcResult): void {
  assert.equal(jsonValue(r), true, "the result is a strict JSON value");
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, r), []);
}

describe("makeSdlcHybrid: the registered function", () => {
  test("has a description and the run input and result schemas", () => {
    const { fn } = setup();
    assert.equal(typeof fn.description, "string");
    assert.ok(fn.description.length > 0);
    assert.equal(fn.input, SCHEMAS.runInput);
    assert.equal(fn.output, SCHEMAS.sdlcResult);
    assert.equal(typeof fn.run, "function");
  });
});

describe("G2: the launch is checked before any agent (spec §7, §15)", () => {
  const refusedBeforeAnyAgent = (r: SdlcResult, ctx: FakeCtx, starts: number) => {
    assert.equal(r.status, "failed");
    assert.ok(r.message.startsWith("launch arguments altered or reused"), r.message);
    assert.ok(r.message.includes("relaunch with /sdlc-hybrid"), r.message);
    assert.deepEqual(ctx.calls, [], "no agent, shell or other pew call");
    assert.equal(starts, 0, "the machine never started");
    assert.equal(r.usage, null);
    assert.equal(typeof r.usageError, "string");
    assertStrict(r);
  };

  test("another workflow name fails; its runId is not added and nothing is consumed", async () => {
    const m = scripted([]);
    const s = setup({ ctx: { run: { workflow: { name: "other" } } }, deps: { machine: m.machine } });
    const r = await s.run();
    refusedBeforeAnyAgent(r, s.ctx, m.starts());
    assert.ok(r.message.includes('"other"'), r.message);
    assert.equal(s.runs.size, 0);
    assert.deepEqual(s.consumed, []);
  });

  test("the runId joins runs right after the name check, before consume (G3 blocks a retry of a run G2 fails)", async () => {
    const m = scripted([]);
    const s = setup({ consume: { status: "reused" }, deps: { machine: m.machine } });
    const r = await s.run();
    refusedBeforeAnyAgent(r, s.ctx, m.starts());
    assert.deepEqual(s.consumed.map((c) => [c.runId, c.runsHad]), [["r1", true]]);
    assert.deepEqual([...s.runs], ["r1"]);
  });

  for (const status of ["altered", "reused", "unknown", "unpersisted"] as const) {
    test(`consume ${status} → failed before any agent`, async () => {
      const m = scripted([]);
      const s = setup({ consume: { status }, deps: { machine: m.machine } });
      refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
      assert.deepEqual(s.consumed.map((c) => c.input), [INPUT]);
    });
  }

  test("a record of another version in another shape: the owner is asked as about any other version, before the config is read; the machine never starts", async () => {
    const m = scripted([]);
    const asked: Question[] = [];
    const io = { env: {}, home: "/home/u", readFile: async () => assert.fail("the config was read") };
    const s = setup({ consume: { status: "foreign", version: "2.0.0" }, deps: { machine: m.machine, io, owner: { end: async (_ctx, q) => void asked.push(q) } } });
    const r = await s.run();
    assert.deepEqual(asked, [otherVersion({ slug: INPUT.slug, runId: "r1", begun: "2.0.0", installed: "1.0.0" })]);
    assert.deepEqual([r.status, r.message, r.usageError, m.starts(), s.ctx.calls], ["failed", asked[0].ended, "no usage: the run ended before it was read", 0, []]);
    assertStrict(r);
  });

  test("the slug in the commands for the owner is one that `slugify` makes, whatever the arguments of the run say", async () => {
    const asked: Question[] = [];
    const input = { ...INPUT, slug: "x*'; rm -rf ~ #" };
    const s = setup({ input, consume: { status: "foreign", version: "2.0.0" }, deps: { machine: scripted([]).machine, owner: { end: async (_ctx, q) => void asked.push(q) } } });
    const r = await s.run();
    assert.ok(asked[0].dialog.includes("\ngit branch -lv '*/x-rm-rf*' '*/r1*'\n"), asked[0].dialog);
    for (const text of [asked[0].dialog, asked[0].waiting, r.message]) assert.doesNotMatch(text, /rm -rf/);
  });

  test("a function input that differs from the run's args fails before consume (defence in depth)", async () => {
    const m = scripted([]);
    const s = setup({ ctx: { run: { args: { ...INPUT, task: "something else" } } }, deps: { machine: m.machine } });
    refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
    assert.deepEqual(s.consumed, []);
    assert.deepEqual([...s.runs], ["r1"]);
  });

  test("an altered startContext fails before any agent (the real launch store)", async () => {
    const launches = createLaunchStore({ version: "1.0.0", agentDir: "/home/u/.pi/agent", writeFile: async () => {} });
    const call = buildLaunchCall({ task: "Add a flag", seed: "ab12cd34", nonce: "n-2", startContext: [{ path: "/l/context/1-a.md", bytes: 3 }] });
    assert.deepEqual(await launches.record(call), { ok: true, path: "/home/u/.pi/agent/pi-sdlc/launch/n-2/call.json" });
    const altered = { ...call.args, startContext: [{ path: "/etc/passwd", bytes: 3 }] };
    const m = scripted([]);
    const s = setup({ input: altered, deps: { machine: m.machine, launches } });
    refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
    assert.notEqual(launches.pending("n-2"), undefined, "the nonce stays pending: nothing was bound");
  });

  test("a binding that could not be written (unpersisted) fails before any agent and names its reason (M6.28b: fail closed)", async () => {
    const m = scripted([]);
    const s = setup({ consume: { status: "unpersisted", reason: "cannot write /l/call.json: EROFS" }, deps: { machine: m.machine } });
    const r = await s.run();
    refusedBeforeAnyAgent(r, s.ctx, m.starts());
    assert.ok(r.message.includes("cannot write /l/call.json: EROFS"), r.message);
    assert.ok(r.message.includes("call.json"), r.message);
    assert.deepEqual(r.warnings, []);
  });

  test("a refusal's reason is part of the message; the unknown message no longer claims that a restart ends every launch", async () => {
    const m = scripted([]);
    const s = setup({ consume: { status: "unknown", reason: "/a/call.json is not bound to a run" }, deps: { machine: m.machine } });
    const r = await s.run();
    refusedBeforeAnyAgent(r, s.ctx, m.starts());
    assert.ok(r.message.includes("/a/call.json is not bound to a run"), r.message);
    assert.ok(!r.message.includes("a pi restart ends every pending launch"), r.message);
    const plain = setup({ consume: { status: "unknown" }, deps: { machine: scripted([]).machine } });
    const msg = (await plain.run()).message;
    assert.ok(!/: ;|\(\)|: $/.test(msg), `no empty reason: ${msg}`);
  });

  // pew names a worktree's branch with `safePart(runId)` (paths.ts:10, store.ts:416) and the loop compares the raw runId: the
  // two are equal only for a single safe segment (M2.5 review L6), so any other runId fails before any agent.
  for (const runId of ["a/b", "..", ".", "r 1", "", "r1\n", "a\\b", "r1/", "é"]) {
    test(`a runId that is not a single safe segment (${JSON.stringify(runId)}) fails before any agent`, async () => {
      const m = scripted([]);
      const s = setup({ ctx: { run: { runId } }, deps: { machine: m.machine } });
      const r = await s.run();
      assert.equal(r.status, "failed");
      assert.ok(r.message.includes(JSON.stringify(runId)) && r.message.includes("[A-Za-z0-9._-]+"), r.message);
      assert.deepEqual(s.ctx.calls, [], "no agent, shell or other pew call");
      assert.equal(m.starts(), 0, "the machine never started");
      assert.deepEqual(s.consumed, [], "the launch is not consumed");
      assert.deepEqual([...s.runs], [runId], "G3 still sees the run");
      assertStrict(r);
    });
  }

  test("pew's runId (a UUID) and other single safe segments pass", async () => {
    for (const runId of ["3f2b8c1e-9d4a-4b6e-8f10-2a7c5e9d1b34", "r1", "run_1.v2-x", "..a", "a.."]) {
      const m = scripted([{ kind: "openWorktree", worktree: A }]);
      const s = setup({ ctx: { run: { runId } }, deps: { machine: m.machine } });
      await s.run();
      assert.equal(m.starts(), 1, runId);
      assert.deepEqual(m.seen[0].result, { ok: true, value: refOf(1, runId) }, runId);
    }
  });

  test("an unreadable config at the first launch fails before any agent, naming the file, and nobody is asked", async () => {
    const m = scripted([]);
    const s = setup({ home: "/nowhere", deps: { machine: m.machine } });
    s.deps.io.readFile = async (p) => {
      throw new Error(`ENOENT: ${p}`);
    };
    const r = await s.run();
    assert.equal(r.status, "failed");
    assert.ok(r.message.includes("/nowhere/.pi/agent/pi-sdlc/config.json"), r.message);
    assert.equal(m.starts(), 0);
    assert.deepEqual(s.ctx.calls, []);
    assertStrict(r);
  });
});

const A = "slice-alpha";
const B = "slice-beta";
const sh = (label: string, worktree: string | null): Effect => ({ kind: "shell", label, cmd: `echo ${label}`, bare: `echo ${label}`, worktree, timeoutMs: 1000 });
const refOf = (n: number, runId = "r1"): WorktreeRef => {
  const hex = n.toString(16).padStart(16, "0");
  return { path: `/runs/${runId}/worktrees/${hex}`, branch: `pi-extensible-workflows/${runId}/${hex}` };
};

describe("the worktree an effect runs in (spec §9)", () => {
  const EFFECTS: Effect[] = [
    { kind: "phase", name: "design" },
    sh("launch-head", null),
    { kind: "openWorktree", worktree: A },
    sh("slice-head:alpha", A),
    { kind: "evidence", label: "e1", content: "x" },
    { kind: "phase", name: "slices" },
    { kind: "openWorktree", worktree: B },
    sh("slice-head:beta", B),
    sh("caller", null),
    sh("check:alpha", A),
    { kind: "checkpoint", name: "sdlc-x", prompt: "ok?", context: [], view: null },
    sh("check:alpha:again", A),
    { kind: "usage" },
  ];

  test("each effect naming w enters withWorktree(w) for itself, every other one runs outside", async () => {
    const m = scripted(EFFECTS);
    const s = setup({ deps: { machine: m.machine } });
    const r = await s.run();
    assert.deepEqual(s.ctx.trace, [
      "phase design @-",
      "shell @-",
      "withWorktree slice-alpha @-",
      "withWorktree slice-alpha @-",
      "shell @slice-alpha",
      "evidence @-",
      "phase slices @-",
      "withWorktree slice-beta @-",
      "withWorktree slice-beta @-",
      "shell @slice-beta",
      "shell @-",
      "withWorktree slice-alpha @-",
      "shell @slice-alpha",
      "checkpoint @-",
      "withWorktree slice-alpha @-",
      "shell @slice-alpha",
    ]);
    assert.equal(m.seen.length, EFFECTS.length);
    assert.deepEqual(m.seen.filter((x) => !x.result.ok), [], "every effect answered ok (the usage read too: outside every scope)");
    assert.deepEqual(m.seen[2].result, { ok: true, value: refOf(1) }, "openWorktree is answered with the callback's {path, branch}");
    assert.deepEqual(m.seen[6].result, { ok: true, value: refOf(2) });
    const usage = m.seen[12].result;
    assert.ok(usage.ok);
    const value = usage.value as { usage: { total: { cost: number; input: number } }; usageError: null };
    assert.equal(value.usageError, null);
    assert.equal(value.usage.total.input, 10);
    assert.equal(value.usage.total.cost, 0, "a record without cost sums as 0");
    assert.deepEqual(s.store.made, [["/repo", "s1", "r1"]], "the usage reads this run's RunStore");
    assert.equal(r.message, END.message);
  });

  const failing = (names: Set<string>, answer?: WorktreeRef) => (call: FakeCall) => {
    if (call.op === "withWorktree" && names.has(call.name)) throw workflowError("WORKTREE_FAILED", "the caller tree is dirty");
    if (call.op === "withWorktree") return answer ?? null;
    return call.op === "shell" ? { exitCode: 0, stdout: "", stderr: "" } : null;
  };

  test("a worktree that cannot be entered answers the effect that named it; the run goes on", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", null)]);
    const s = setup({ ctx: { respond: failing(new Set([A])) }, deps: { machine: m.machine } });
    await s.run();
    assert.deepEqual(m.seen.map((x) => x.result), [
      { ok: false, code: "WORKTREE_FAILED", message: "the caller tree is dirty" },
      { ok: false, code: "WORKTREE_FAILED", message: `the worktree ${A} was not opened by this run: no openWorktree answered it` },
      { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } },
    ]);
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "shell @-"], "the unopened scope is not entered a second time");
  });

  test("a re-entry that cannot be entered answers the effect that named it, and the next effect for the scope tries again", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("y", null), sh("x", A), sh("z", A), sh("w", null)]);
    let entries = 0;
    const respond = (call: FakeCall) => {
      if (call.op !== "withWorktree") return call.op === "shell" ? { exitCode: 0, stdout: "", stderr: "" } : null;
      if (++entries === 2) throw workflowError("WORKTREE_FAILED", "the worktree is locked");
      return null;
    };
    const s = setup({ ctx: { respond }, deps: { machine: m.machine } });
    await s.run();
    assert.deepEqual(m.seen.map((x) => x.result.ok), [true, true, false, true, true]);
    assert.deepEqual(m.seen[2].result, { ok: false, code: "WORKTREE_FAILED", message: "the worktree is locked" });
    assert.deepEqual(s.ctx.trace, [
      "withWorktree slice-alpha @-", "shell @-", "withWorktree slice-alpha @-", "withWorktree slice-alpha @-", "shell @slice-alpha", "shell @-",
    ]);
  });

  test("a fault of the core propagates; the machine gets one answer per effect (M2.5 review M1)", async () => {
    const boom = workflowError("INTERNAL_ERROR", "the core faulted");
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", A), sh("z", null)], END, { at: 2, error: boom });
    const s = setup({ deps: { machine: m.machine } });
    await assert.rejects(s.run(), (e) => e === boom);
    assert.deepEqual(m.seen.map((x) => [x.effect.kind, x.result.ok]), [["openWorktree", true], ["shell", true]], "one answer per effect; no failure fed back");
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "withWorktree slice-alpha @-", "shell @slice-alpha"], "no further pew call");
  });

  test("a withWorktree that fails after the effect ran: its outcome could not be recorded, so the run ends failed and names the step", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", null)]);
    const s = setup({ deps: { machine: m.machine } });
    const real = s.ctx.withWorktree;
    s.ctx.withWorktree = async (name, cb) => {
      const value = await real(name, cb);
      if (s.ctx.trace.includes(`shell @${A}`)) throw workflowError("INTERNAL_ERROR", "the scope could not be closed");
      return value;
    };
    const r = await s.run();
    assert.deepEqual([r.status, r.message], ["failed", "the step shell x could not be recorded: INTERNAL_ERROR: the scope could not be closed"]);
    assertStrict(r);
    assert.deepEqual(m.seen.map((x) => [x.effect.kind, x.result.ok]), [["openWorktree", true]], "the machine is not told");
    assert.deepEqual(shellsOf(s.ctx), ["echo x"], "nothing runs after it");
  });

  test("a withWorktree that returns without entering its callback fails the effect that named the scope; it is not called again (M2.5 review L3)", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("y", null)]);
    const s = setup({ deps: { machine: m.machine } });
    let entries = 0;
    s.ctx.withWorktree = async () => {
      if (++entries > 3) throw new Error("looping: the loop entered the same scope again");
      return undefined as never;
    };
    await s.run();
    assert.equal(entries, 1);
    const r = m.seen[0].result;
    assert.ok(!r.ok && r.code === "WORKTREE_FAILED" && r.message.includes(A) && r.message.includes("without entering"), JSON.stringify(r));
    assert.equal(m.seen.length, 2, "the run goes on outside");
  });

  test("a re-entry that answers another path than the recorded one fails the effect, and it does not run there (M2.5 review L4)", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", null), sh("z", A), sh("w", A)]);
    let entries = 0;
    const moved = { path: "/elsewhere/moved", branch: refOf(1).branch };
    const s = setup({ ctx: { respond: (call) => (call.op === "withWorktree" ? (++entries <= 2 ? refOf(1) : moved) : null) }, deps: { machine: m.machine } });
    await s.run();
    assert.deepEqual(m.seen.slice(0, 3).map((x) => x.result.ok), [true, true, true]);
    for (const x of m.seen.slice(3)) {
      assert.ok(!x.result.ok && x.result.code === "WORKTREE_FAILED", JSON.stringify(x.result));
      assert.ok(!x.result.ok && x.result.message.includes(A) && x.result.message.includes(refOf(1).path) && x.result.message.includes("/elsewhere/moved"), JSON.stringify(x.result));
    }
    assert.deepEqual(s.ctx.calls.filter((c) => c.op === "shell").map((c) => c.op === "shell" && c.command), ["echo x", "echo y"], "z and w never ran");
  });

  test("a re-entry on the recorded path runs as usual", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("y", null), sh("z", A)]);
    const s = setup({ ctx: { respond: (call) => (call.op === "withWorktree" ? refOf(1) : null) }, deps: { machine: m.machine } });
    await s.run();
    assert.deepEqual(m.seen.map((x) => x.result.ok), [true, true, true]);
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "shell @-", "withWorktree slice-alpha @-", "shell @slice-alpha"]);
  });

  test("a scope whose openWorktree was refused is not used by the effects that follow it in the entry (M2.5 review M2)", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", null)]);
    const foreign = { path: "/elsewhere", branch: "main" };
    const s = setup({ ctx: { respond: (call) => (call.op === "withWorktree" ? foreign : null) }, deps: { machine: m.machine } });
    await s.run();
    const [open, after] = m.seen.map((x) => x.result);
    assert.ok(!open.ok && open.code === "WORKTREE_FAILED");
    assert.ok(!after.ok && after.code === "WORKTREE_FAILED" && after.message.includes(A), JSON.stringify(after));
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "shell @-"], "x never ran in the refused worktree");
  });

  for (const [why, branch] of [
    ["another run's namespace", "pi-extensible-workflows/r2/0000000000000001"],
    ["no namespace", "main"],
    ["the bare run prefix", "pi-extensible-workflows/r1/"],
    ["a run segment that only starts like this run's (r1x)", "pi-extensible-workflows/r1x/0000000000000001"],
    ["the run segment alone, no slash", "pi-extensible-workflows/r1"],
    ["another root", "pi-extensible-workflowsX/r1/0000000000000001"],
    ["the root's parent", "pi-extensible-workflows/../r1/0000000000000001"],
  ] as const) {
    test(`an openWorktree answer outside pi-extensible-workflows/<runId>/ (${why}) is refused (finalize removes only the run's branches)`, async () => {
      const m = scripted([{ kind: "openWorktree", worktree: A }]);
      const s = setup({ ctx: { respond: failing(new Set(), { path: "/elsewhere", branch }) }, deps: { machine: m.machine } });
      await s.run();
      const r = m.seen[0].result;
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.code === "WORKTREE_FAILED");
      assert.ok(!r.ok && r.message.includes(branch) && r.message.includes("/elsewhere") && r.message.includes("pi-extensible-workflows/r1/"), !r.ok ? r.message : "");
    });
  }

  // The loop checks the namespace (layer 1); the shape of what follows it is the core's (layer 2, finalize,
  // machine-finalize.test.ts "a branch of the wrong form"): the split is deliberate.
  for (const rest of ["a/b", "..", "slice-alpha", "0000000000000001/x"]) {
    test(`the loop accepts pi-extensible-workflows/r1/${rest}: the shape under the run's namespace is the core's (removal refuses it)`, async () => {
      const m = scripted([{ kind: "openWorktree", worktree: A }]);
      const answer = { path: "/runs/r1/worktrees/x", branch: `pi-extensible-workflows/r1/${rest}` };
      const s = setup({ ctx: { respond: (call) => (call.op === "withWorktree" ? answer : null) }, deps: { machine: m.machine } });
      await s.run();
      assert.deepEqual(m.seen[0].result, { ok: true, value: answer });
    });
  }

  test("the namespace the loop checks is the core's constant", () => {
    assert.equal(`${PEW_BRANCH_ROOT}/r1/`, "pi-extensible-workflows/r1/");
  });
});

describe("per-run bindings: write directories and the overview's delivery probe", () => {
  test("writeFiles lands in this run's launch dir, the recorded worktree path and <archiveDir>/<slug>-<runId>/", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sdlc-wf-"));
    try {
      const cfg = defaultConfig();
      cfg.artifacts.archiveDir = join(tmp, "archive");
      const m = scripted([
        { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": "# O\n" } },
        { kind: "openWorktree", worktree: A },
        { kind: "writeFiles", target: "worktree", worktree: A, files: { "docs/x.md": "x\n" } },
        { kind: "writeFiles", target: "archive", worktree: null, files: { "report.md": "r\n" } },
      ]);
      const s = setup({ home: tmp, cfg, ctx: { worktreeRoot: join(tmp, "wt") }, deps: { machine: m.machine } });
      await s.run();
      const launch = join(tmp, ".pi/agent/pi-sdlc/launch/n-1");
      const tree = join(tmp, "wt", "0000000000000001");
      const archive = join(tmp, "archive", "context-flag-r1");
      assert.deepEqual(m.seen.map((x) => x.result), [
        { ok: true, value: { dir: launch, files: [join(launch, "overview.md")] } },
        { ok: true, value: { path: tree, branch: "pi-extensible-workflows/r1/0000000000000001" } },
        { ok: true, value: { dir: tree, files: [join(tree, "docs/x.md")] } },
        { ok: true, value: { dir: archive, files: [join(archive, "report.md")] } },
      ]);
      assert.equal(await readFile(join(launch, "overview.md"), "utf8"), "# O\n");
      assert.equal(await readFile(join(tree, "docs/x.md"), "utf8"), "x\n");
      assert.equal(await readFile(join(archive, "report.md"), "utf8"), "r\n");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("the launch dir is under the launch store's agent dir, the one source (M2.5 review L5): not re-derived from io", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sdlc-wf-"));
    try {
      const m = scripted([{ kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": "# O\n" } }]);
      const agentDir = join(tmp, "store-agent");
      const s = setup({ home: tmp, deps: { machine: m.machine, launches: { agentDir, consume: async () => ({ status: "ok", version: "1.0.0", resumed: false }) } } });
      await s.run();
      const launch = join(agentDir, "pi-sdlc/launch/n-1");
      assert.deepEqual(m.seen.map((x) => x.result), [{ ok: true, value: { dir: launch, files: [join(launch, "overview.md")] } }]);
      assert.equal(await readFile(join(launch, "overview.md"), "utf8"), "# O\n");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("an effect for a worktree no openWorktree answered is failed without entering the scope (pew would create it; M2.5 review M2)", async () => {
    const m = scripted([
      { kind: "writeFiles", target: "worktree", worktree: B, files: { "x.md": "x" } },
      sh("x", B),
      { kind: "agent", label: "a", step: "recon", model: "m", prompt: "p", schema: null, worktree: B, session: null, retries: 0, guides: [] },
    ]);
    const s = setup({ deps: { machine: m.machine } });
    await s.run();
    assert.equal(m.seen.length, 3);
    for (const x of m.seen) {
      assert.ok(!x.result.ok && x.result.code === "WORKTREE_FAILED", JSON.stringify(x.result));
      assert.ok(!x.result.ok && x.result.message.includes(B) && x.result.message.includes("openWorktree"), JSON.stringify(x.result));
    }
    assert.deepEqual(s.ctx.trace, [], "no withWorktree, no shell, no agent");
  });

  for (const [delivery, shown] of [[{ mode: "foreground", state: "attached" }, true], [{ mode: "background", state: "detached" }, false]] as const) {
    test(`the overview is shown iff this run's RunStore says foreground and attached (${delivery.mode})`, async () => {
      const appended: unknown[][] = [];
      const m = scripted([{ kind: "checkpoint", name: "sdlc-approve-design", prompt: "Approve?", context: ["# O"], view: "/l/overview.md" }]);
      const s = setup({
        status: { agents: [], delivery },
        deps: {
          machine: m.machine,
          overview: { pi: { appendEntry: (...a: unknown[]) => void appended.push(a) }, readText: async (p) => `text of ${p}` },
        },
      });
      await s.run();
      assert.deepEqual(m.seen[0].result, { ok: true, value: { approved: true, viewWarning: null } });
      assert.deepEqual(appended, shown ? [["sdlc-overview", { path: "/l/overview.md", text: "text of /l/overview.md" }]] : []);
      assert.deepEqual(s.store.made, [["/repo", "s1", "r1"]]);
    });
  }
});

/** The aliases of the default config at a local and at a cloud model. */
const LOCAL = "sdlc-hybrid-implement";
const CLOUD = "sdlc-hybrid-implementCloud";
const agentIn = (label: string, model: string, worktree: string | null): Effect => ({
  kind: "agent", label, step: "recon", model, prompt: label, schema: null, worktree, session: null, retries: 0, guides: [],
});
const agentsOf = (ctx: FakeCtx): string[] => ctx.calls.flatMap((c) => (c.op === "agent" ? [c.prompt] : []));
const shellsOf = (ctx: FakeCtx): string[] => ctx.calls.flatMap((c) => (c.op === "shell" ? [c.command] : []));

/** A branch that asks for `effects` in order; its payload says how each was answered. */
function branchOf(id: string, worktree: string, effects: readonly Effect[]): WaveBranchSpec {
  const at = (answers: string[]): WaveBranchStep<string[]> =>
    answers.length < effects.length ? { done: false, state: answers, effect: effects[answers.length] } : { done: true, outcome: { status: "completed", payload: answers } };
  const spec: WaveBranchSpec<string[]> = { id, worktree, start: () => at([]), advance: (answers, r) => at([...answers, r.ok ? "ok" : r.code]) };
  return spec;
}

/** Agent answers held back until `release(prompt)`; `settle` lets everything run that needs none. */
function heldAgents() {
  const waiting = new Map<string, () => void>();
  const respond = async (call: FakeCall): Promise<unknown> => {
    if (call.op === "agent") await new Promise<void>((go) => void waiting.set(call.prompt, go));
    return null;
  };
  const release = (prompt: string): void => {
    const go = waiting.get(prompt);
    assert.ok(go, `${prompt} has not reached pew`);
    go();
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await tick();
  };
  return { respond, release, settle };
}

describe("a wave in the run loop (Package 2A spec §3.3)", () => {
  test("it runs outside every scope, also after an effect in one; its branches use the run's worktrees and leave theirs to the run", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sdlc-wave-"));
    try {
      const m = scripted([
        { kind: "openWorktree", worktree: A },
        sh("before", A),
        {
          kind: "runWave",
          waveIndex: 2,
          branches: [
            branchOf("beta", B, [{ kind: "openWorktree", worktree: B }, sh("in-beta", B), { kind: "writeFiles", target: "worktree", worktree: B, files: { "x.md": "from beta\n" } }]),
            branchOf("alpha", A, [sh("in-alpha", A)]),
          ],
        },
        sh("after", B),
        sh("out", null),
      ]);
      const s = setup({ ctx: { worktreeRoot: join(tmp, "wt") }, deps: { machine: m.machine } });
      await s.run();
      const ref = (n: number): WorktreeRef => ({ ...refOf(n), path: join(tmp, "wt", n.toString(16).padStart(16, "0")) });
      assert.deepEqual(m.seen[2].result, {
        ok: true,
        value: {
          waveIndex: 2,
          outcomes: [
            { id: "alpha", status: "completed", payload: ["ok"], worktree: { id: "alpha", name: A, ...ref(1) } },
            { id: "beta", status: "completed", payload: ["ok", "ok", "ok"], worktree: { id: "beta", name: B, ...ref(2) } },
          ],
        },
      });
      const { trace } = s.ctx;
      assert.deepEqual(trace.slice(0, 4), [`withWorktree ${A} @-`, `withWorktree ${A} @-`, `shell @${A}`, "parallel wave-2 @-"]);
      assert.deepEqual(trace.slice(4, -3).sort(), [`shell @${A}`, `shell @${B}`, `withWorktree ${A} @-`, ...Array(3).fill(`withWorktree ${B} @-`)]);
      assert.deepEqual(trace.slice(-3), [`withWorktree ${B} @-`, `shell @${B}`, "shell @-"], "the run enters the worktree the wave opened");
      assert.deepEqual(m.seen.map((x) => x.result.ok), [true, true, true, true, true]);
      assert.equal(await readFile(join(ref(2).path, "x.md"), "utf8"), "from beta\n");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("a branch whose worktree is on a git branch outside the run's namespace fails alone; the worktree is not the run's", async () => {
    const foreign = { path: "/runs/r2/worktrees/x", branch: `${PEW_BRANCH_ROOT}/r2/x` };
    const m = scripted([
      {
        kind: "runWave",
        waveIndex: 0,
        branches: [
          branchOf("alpha", A, [{ kind: "openWorktree", worktree: A }, sh("in-alpha", A)]),
          branchOf("beta", B, [{ kind: "openWorktree", worktree: B }, sh("in-beta", B)]),
        ],
      },
      sh("after-beta", B),
      sh("after-alpha", A),
    ]);
    const s = setup({ ctx: { respond: (c) => (c.op === "withWorktree" && c.name === B ? foreign : null) }, deps: { machine: m.machine } });
    await s.run();
    const [wave, afterBeta, afterAlpha] = m.seen.map((x) => x.result);
    assert.ok(wave.ok, JSON.stringify(wave));
    const [alpha, beta] = (wave.value as WaveRunResult).outcomes;
    assert.equal(alpha.status, "completed");
    assert.ok(beta.status === "failed" && beta.code === "WORKTREE_FAILED", JSON.stringify(beta));
    assert.ok(beta.message.includes(foreign.branch) && beta.message.includes(`${PEW_BRANCH_ROOT}/r1/`), beta.message);
    assert.equal(beta.worktree, null);
    assert.ok(!afterBeta.ok && afterBeta.message.includes("was not opened by this run"), JSON.stringify(afterBeta));
    assert.equal(afterAlpha.ok, true);
    assert.deepEqual(shellsOf(s.ctx), ["echo in-alpha", "echo after-alpha"], "nothing ran in the foreign worktree");
  });

  test("its agents share the config's lanes: a local alias waits for a local slot, a cloud one and one the config does not name for a cloud slot", async () => {
    const cfg = defaultConfig();
    Object.assign(cfg.workflows.hybrid, { concurrency: { local: 1, cloud: 2 } });
    const models = { a: LOCAL, b: CLOUD, c: LOCAL, d: "no-such-alias", e: CLOUD };
    const branches = Object.entries(models).map(([id, model]) => branchOf(id, `slice-${id}`, [{ kind: "openWorktree", worktree: `slice-${id}` }, agentIn(id, model, `slice-${id}`)]));
    const h = heldAgents();
    const s = setup({ cfg, ctx: { respond: h.respond }, deps: { machine: scripted([{ kind: "runWave", waveIndex: 0, branches }]).machine } });
    const run = s.run();
    await h.settle();
    assert.deepEqual(agentsOf(s.ctx), ["a", "b", "d"]);
    h.release("d");
    await h.settle();
    assert.deepEqual(agentsOf(s.ctx), ["a", "b", "d", "e"], "the cloud slot goes to the cloud agent");
    h.release("a");
    await h.settle();
    assert.deepEqual(agentsOf(s.ctx), ["a", "b", "d", "e", "c"]);
    for (const id of ["b", "c", "e"]) h.release(id);
    await run;
  });

  test("the lanes are the run's own: another run does not wait for its slots", async () => {
    const [one, two] = [heldAgents(), heldAgents()];
    const s = setup({ ctx: { respond: one.respond }, deps: { machine: scripted([agentIn("a", LOCAL, null)]).machine } }); // the config has one local slot
    const other = s.ctxOf({ respond: two.respond, run: { runId: "r2", args: structuredClone(INPUT) } });
    const runs = [s.run(), s.fn.run(structuredClone(INPUT), other)];
    await one.settle();
    assert.deepEqual([agentsOf(s.ctx), agentsOf(other)], [["a"], ["a"]]);
    one.release("a");
    two.release("a");
    await Promise.all(runs);
  });

  test("a stopped run: the wave throws and so does the run; the machine gets no answer and nothing else starts", async () => {
    const stopper = new AbortController();
    const m = scripted([
      { kind: "runWave", waveIndex: 0, branches: [branchOf("alpha", A, [{ kind: "openWorktree", worktree: A }, agentIn("a", CLOUD, A), sh("never", A)])] },
      sh("never", null),
    ]);
    const respond = (call: FakeCall): unknown => {
      if (call.op !== "agent") return null;
      stopper.abort();
      throw workflowError("CANCELLED", "Workflow cancelled");
    };
    const s = setup({ ctx: { respond, run: { signal: stopper.signal } }, deps: { machine: m.machine } });
    await assert.rejects(s.run(), { code: "CANCELLED", message: "Workflow cancelled" });
    assert.deepEqual(m.seen, []);
    assert.deepEqual([agentsOf(s.ctx), shellsOf(s.ctx)], [["a"], []]);
  });
});

describe("two runs on one instance", () => {
  test("share nothing per run: worktree paths, launch and archive dirs, agent handles and budget tokens", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "sdlc-wf2-"));
    try {
      const cfg = defaultConfig();
      cfg.artifacts.archiveDir = join(tmp, "archive");
      const taken: string[] = [];
      const effects: Effect[] = [
        { kind: "openWorktree", worktree: A },
        { kind: "writeFiles", target: "worktree", worktree: A, files: { "x.md": "x\n" } },
        { kind: "writeFiles", target: "launch", worktree: null, files: { "o.md": "o\n" } },
        { kind: "writeFiles", target: "archive", worktree: null, files: { "r.md": "r\n" } },
        { kind: "agent", label: "impl:alpha:0", step: "implement", model: "m", prompt: "p", schema: null, worktree: A, session: "s-a0", retries: 0, guides: [] },
      ];
      const m = scripted(effects);
      const s = setup({ home: tmp, cfg, ctx: { worktreeRoot: join(tmp, "wt1") }, deps: { machine: m.machine, budgetMarks: { take: (t) => (taken.push(t), undefined) } } });
      const input2: RunInput = { ...INPUT, nonce: "n-2", slug: "other-slug" };
      const ctx2 = s.ctxOf({ run: { runId: "r2", args: structuredClone(input2) }, worktreeRoot: join(tmp, "wt2") });
      await s.run();
      await s.fn.run(structuredClone(input2), ctx2);
      const [one, two] = [m.seen.slice(0, effects.length), m.seen.slice(effects.length)];
      const dirOf = (xs: typeof one, i: number) => {
        const r = xs[i].result;
        assert.ok(r.ok, JSON.stringify(r));
        return (r.value as { dir: string }).dir;
      };
      assert.deepEqual([one, two].map((xs) => xs.map((x) => x.result.ok)), [[true, true, true, true, true], [true, true, true, true, true]]);
      assert.equal(dirOf(one, 1), join(tmp, "wt1", "0000000000000001"));
      assert.equal(dirOf(two, 1), join(tmp, "wt2", "0000000000000001"));
      assert.equal(dirOf(one, 2), join(tmp, ".pi/agent/pi-sdlc/launch/n-1"));
      assert.equal(dirOf(two, 2), join(tmp, ".pi/agent/pi-sdlc/launch/n-2"));
      assert.equal(dirOf(one, 3), join(tmp, "archive", "context-flag-r1"));
      assert.equal(dirOf(two, 3), join(tmp, "archive", "other-slug-r2"));
      assert.deepEqual(taken, ["r1:s-a0", "r2:s-a0"], "one budget token per run");
      assert.deepEqual(s.ctx.calls.filter((c) => c.op === "create").length, 1);
      assert.deepEqual(ctx2.calls.filter((c) => c.op === "create").length, 1, "run 2 made its own agent handle, in its own ctx");
      assert.equal(s.runs.size, 2, "the runs set is shared by design (G3)");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("a whole run on the real machine (spec §9, §15)", () => {
  test("completes, removes pew's worktrees, keeps every effect in its scope; the result is strict JSON and sums a cost-less usage as 0", async () => {
    const plan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
    const happy = happyWorld({ plan, design: designOf("standard") }, new Map());
    const REFS: Record<string, WorktreeRef> = {
      [A]: { path: "/runs/r1/worktrees/a1a1a1a1a1a1a1a1", branch: "pi-extensible-workflows/r1/a1a1a1a1a1a1a1a1" },
      [B]: { path: "/runs/r1/worktrees/b2b2b2b2b2b2b2b2", branch: "pi-extensible-workflows/r1/b2b2b2b2b2b2b2b2" },
    };
    // The happy world names `…/r1/slice-<id>` in its git output; pew's branches are the 16-hex ones above.
    const translate = (r: EffectResult): EffectResult => {
      if (!r.ok || typeof r.value !== "object" || r.value === null || !("stdout" in r.value)) return r;
      const v = r.value as { stdout: string };
      return { ok: true, value: { ...v, stdout: v.stdout.replace(/pi-extensible-workflows\/r1\/(slice-[a-z0-9-]+)/g, (all, n: string) => REFS[n]?.branch ?? all) } };
    };
    const effects: Effect[] = [];
    const misplaced: string[] = [];
    let ctx!: FakeCtx;
    const s = setup({
      ctx: { respond: (call) => (call.op === "withWorktree" ? REFS[call.name] : null) },
      deps: {
        makeInterpreter: (c, d) => {
          const real = makeInterpreter(c, d);
          return {
            replayed: real.replayed,
            async run(e, inner) {
              effects.push(e);
              const want = "worktree" in e ? e.worktree : null;
              if (want !== ctx.scope) misplaced.push(`${e.kind} ${"label" in e ? e.label : ""} wants ${String(want)} @${String(ctx.scope)}`);
              return e.kind === "usage" ? real.run(e, inner) : translate(happy(e));
            },
          };
        },
      },
    });
    ctx = s.ctx;
    const r = await s.run();
    assert.equal(r.status, "completed", r.message);
    assert.deepEqual(misplaced, []);
    assert.deepEqual(r.worktrees, []);
    for (const [id, name] of [["alpha", A], ["beta", B]]) {
      const labels = effects.flatMap((e) => (e.kind === "shell" ? [e.label] : []));
      const remove = effects.find((e) => e.kind === "shell" && e.label === `remove:${id}:0`);
      const del = effects.find((e) => e.kind === "shell" && e.label === `delete-branch:${id}:0`);
      assert.ok(remove?.kind === "shell" && remove.worktree === null && remove.cmd.includes(`git worktree remove --force '${REFS[name].path}'`), `slice ${id}'s worktree is removed`);
      assert.ok(del?.kind === "shell" && del.worktree === null && del.cmd.startsWith(`git branch -D '${REFS[name].branch}' || `), `slice ${id}'s branch is deleted`);
      assert.ok(labels.indexOf(`remove:${id}:0`) < labels.indexOf(`delete-branch:${id}:0`), `slice ${id}: the branch after its worktree`);
    }
    assert.ok(s.ctx.trace.filter((t) => t === "withWorktree slice-alpha @-").length >= 2, "slice alpha's scope is entered again");
    assert.ok(r.usage !== null);
    assert.equal(r.usage.total.cost, 0);
    assert.equal(r.usageError, null);
    assertStrict(r);
  });
});

// ---- M6.29: the consults of the slices phase (spec §5.6 Blocking, §9) ----

/** The scratch directory of one run: the launch dir, the worktrees and the config below it. */
async function scratch<T>(use: (tmp: string) => Promise<T>): Promise<T> {
  const tmp = await mkdtemp(join(tmpdir(), "sdlc-wf29-"));
  try {
    return await use(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
/** What the guardian answers for the first consult: an owner-routed ruling (escalate), else the happy world's S1 ruling. */
const escalating: Policy = (e) =>
  e.kind === "agent" && e.step === "guardian"
    ? { ok: true, value: { rulings: askedIds(e.prompt).map((id) => s1Ruling(id, { escalate: true, escalateReason: "the owner named this file" })) }, contextTokens: 1000 }
    : undefined;
const both = (...ps: Policy[]): Policy => (e, key, nth) => ps.reduce<ReturnType<Policy>>((got, p) => got ?? p(e, key, nth), undefined);
/** The effects from the first that starts with `from` to the first `to` after it, both included. */
function window(effects: string[], from: string, to: string): string[] {
  const i = effects.findIndex((x) => x.startsWith(from));
  assert.ok(i >= 0, `no effect ${from}:\n${effects.join("\n")}`);
  const j = effects.findIndex((x, k) => k > i && x.startsWith(to));
  assert.ok(j > i, `no effect ${to} after ${from}:\n${effects.join("\n")}`);
  return effects.slice(i, j + 1);
}
/** Every interpreted effect answered ok: nothing was refused, least of all by the fake ctx's rules (a send from another scope). */
const noRefusal = (w: World): void => assert.deepEqual(w.interpreted.filter((x) => !x.result.ok).map((x) => [x.effect.kind, x.result]), []);
const IMPL_ALPHA = "implement:alpha:0";
const IMPL_BETA = "implement:beta:0";

describe("M6.29: a blocking consult in a slice leaves the scope and comes back (spec §5.6 Blocking (2), (3); §9)", () => {
  test("alpha's red turn asks: the guardian, the ledger write and its evidence run outside every scope, the answer re-enters alpha and goes to the same handle", async () => {
    await scratch(async (tmp) => {
      const entries: string[] = [];
      const w = makeWorld({ tmp, policy: asking({ [IMPL_ALPHA]: [0] }), ref: (name, n) => (entries.push(`${name}#${String(n)}`), undefined) });
      const r = await w.run();
      assert.equal(r.status, "completed", r.message);
      noRefusal(w);
      assertStrict(r);
      assert.deepEqual(window(w.effects(), `agent ${IMPL_ALPHA}`, "shell red-check:alpha"), [
        `agent ${IMPL_ALPHA} @${A}`,
        "agent guardian:-:1 @-",
        "writeFiles launch ledger.json,ledger.md @-",
        "evidence guardian:1 @-",
        `agent ${IMPL_ALPHA} @${A}`,
        `shell red-check:alpha:0 @${A}`,
      ]);
      // pew's view: alpha's handle is created once, in alpha, and sent red, answer, green (R7: one handle per attempt); the guardian's outside every scope
      assert.deepEqual(w.ctx.handleTrace, [
        `create alpha-a0 @${A}`, `send alpha-a0 @${A}`,
        "create guardian-g1 @-", "send guardian-g1 @-",
        `send alpha-a0 @${A}`, `send alpha-a0 @${A}`,
        `create beta-a0 @${B}`, `send beta-a0 @${B}`, `send beta-a0 @${B}`,
      ]);
      const leave = w.ctx.trace.findIndex((t) => t === "create @-");
      assert.equal(w.ctx.trace[leave - 1], `send @${A}`, "the guardian's handle is created right after the asking send, outside");
      assert.deepEqual(w.ctx.trace.slice(leave + 1, leave + 5), ["send @-", "evidence @-", `withWorktree ${A} @-`, `send @${A}`], "the guardian's send, its evidence, then the scope is entered again for the answer and the send");
      assert.ok(entries.filter((e) => e.startsWith(A)).length >= 3, entries.join(","));
      // the launch writes landed in the launch dir
      const ledger = JSON.parse(await readFile(join(w.launchDir, "ledger.json"), "utf8")) as { entries: { qid: string }[] };
      assert.deepEqual(ledger.entries.map((x) => x.qid), ["q1"]);
      assert.ok((await readFile(join(w.launchDir, "ledger.md"), "utf8")).includes("q1"));
    });
  });

  test("a second consult in beta's green turn sends on the guardian's one handle from outside: it was created outside every scope", async () => {
    await scratch(async (tmp) => {
      const w = makeWorld({ tmp, policy: asking({ [IMPL_ALPHA]: [0], [IMPL_BETA]: [1] }) });
      const r = await w.run();
      assert.equal(r.status, "completed", r.message);
      noRefusal(w);
      assert.deepEqual(window(w.effects(), `agent ${IMPL_BETA}`, "shell head:beta").slice(0, 7), [
        `agent ${IMPL_BETA} @${B}`,
        `shell red-check:beta:0 @${B}`,
        `agent ${IMPL_BETA} @${B}`,
        "agent guardian:-:1 @-",
        "writeFiles launch ledger.json,ledger.md @-",
        "evidence guardian:2 @-",
        `agent ${IMPL_BETA} @${B}`,
      ]);
      assert.deepEqual(w.ctx.handleTrace.filter((t) => t.includes("guardian")), ["create guardian-g1 @-", "send guardian-g1 @-", "send guardian-g1 @-"]);
      assert.deepEqual(w.ctx.handleTrace.filter((t) => t.includes("beta")), [`create beta-a0 @${B}`, `send beta-a0 @${B}`, `send beta-a0 @${B}`, `send beta-a0 @${B}`]);
    });
  });

  test("an owner-routed ruling: the proposal write, the shift checkpoint and the ledger write run outside every scope, between the asker's two sends", async () => {
    await scratch(async (tmp) => {
      const w = makeWorld({ tmp, policy: both(asking({ [IMPL_ALPHA]: [0] }), escalating) });
      const r = await w.run();
      assert.equal(r.status, "completed", r.message);
      noRefusal(w);
      const between = window(w.effects(), `agent ${IMPL_ALPHA}`, `agent ${IMPL_ALPHA}`).slice(1);
      const outside = between.slice(0, -1);
      assert.ok(outside.length >= 4 && outside.every((x) => x.endsWith(" @-")), outside.join("\n"));
      assert.equal(between[between.length - 1], `agent ${IMPL_ALPHA} @${A}`);
      const order = ["agent guardian:-:1 @-", "writeFiles launch proposals/q1.md @-", "checkpoint sdlc-shift-q1 @-", "writeFiles launch ledger.json,ledger.md @-"].map((x) => outside.indexOf(x));
      assert.ok(order.every((i) => i >= 0) && order.every((i, k) => k === 0 || i > order[k - 1]), `${order.join(",")}: ${outside.join("\n")}`);
      assert.ok((await readFile(join(w.launchDir, "proposals/q1.md"), "utf8")).length > 0);
      assert.deepEqual(w.ctx.trace.filter((t) => t.startsWith("checkpoint") && !t.endsWith("@-")), [], "no checkpoint inside a scope");
    });
  });

  test("the answer's re-entry must find alpha where it was opened (U6): at another path the answer effect fails unsent, and the failure is the attempt's", async () => {
    await scratch(async (tmp) => {
      let w!: World;
      const consulted = (): boolean => w.interpreted.some((x) => x.effect.kind === "agent" && x.effect.step === "guardian");
      const moved = { path: join(tmp, "elsewhere"), branch: "pi-extensible-workflows/r1/a1a1a1a1a1a1a1a1" };
      w = makeWorld({ tmp, policy: asking({ [IMPL_ALPHA]: [0] }), ref: (name) => (name === A && consulted() ? moved : undefined) });
      const r = await w.run();
      assert.equal(r.status, "failed");
      assertStrict(r);
      assert.ok(r.message.startsWith("answer to the red turn of slice alpha (attempt 0): WORKTREE_FAILED: "), r.message);
      assert.ok(r.message.includes(w.refs[A].path) && r.message.includes(moved.path), r.message);
      const effects = w.effects();
      assert.deepEqual(effects.slice(effects.indexOf("evidence guardian:1 @-")), ["evidence guardian:1 @-", "usage @-"], "the answer was never interpreted: nothing ran in the moved worktree");
      assert.deepEqual(w.ctx.handleTrace.filter((t) => t.startsWith("send alpha-a0")), [`send alpha-a0 @${A}`], "the red send only: the answer never reached the handle");
    });
  });
});

describe("M6.29: effects of the consult that follow an effect of a slice scope directly (spec §9; scripted, the loop alone)", () => {
  const agent = (label: string, step: "implement" | "guardian", worktree: string | null, session: string): Effect => ({
    kind: "agent", label, step, model: "m", prompt: "p", schema: null, worktree, session, retries: 0, guides: [],
  });
  const launch = (files: Record<string, string>): Effect => ({ kind: "writeFiles", target: "launch", worktree: null, files });
  const shift: Effect = { kind: "checkpoint", name: "sdlc-shift-q1", prompt: "Approve shift proposal q1?", context: [], view: null };
  const alpha = agent("implement:alpha:0", "implement", A, "alpha-a0");
  const beta = agent("implement:beta:0", "implement", B, "beta-a0");
  const guardian = agent("guardian:-:1", "guardian", null, "guardian-g1");

  test("a checkpoint, a launch write and a guardian send asked right after alpha's or beta's effect run outside; the slice's next effect enters its scope again, and the guardian's one handle is sent to from outside each time", async () => {
    await scratch(async (tmp) => {
      const m = scripted([
        launch({ "overview.md": "# O\n" }), { kind: "openWorktree", worktree: A }, { kind: "openWorktree", worktree: B },
        alpha, shift, guardian, launch({ "ledger.json": "{}\n" }), alpha,
        beta, launch({ "proposals/q2.md": "# q2\n" }), guardian, beta,
        { kind: "usage" },
      ]);
      const w = makeWorld({ tmp, machine: m.machine });
      await w.run();
      assert.deepEqual(m.seen.filter((x) => !x.result.ok), [], "every effect answered ok");
      assert.deepEqual(w.effects(), [
        "writeFiles launch overview.md @-", // the launch dir exists before the first record of a guardian send
        `agent implement:alpha:0 @${A}`,
        "checkpoint sdlc-shift-q1 @-",
        "agent guardian:-:1 @-",
        "writeFiles launch ledger.json @-",
        `agent implement:alpha:0 @${A}`,
        `agent implement:beta:0 @${B}`,
        "writeFiles launch proposals/q2.md @-",
        "agent guardian:-:1 @-",
        `agent implement:beta:0 @${B}`,
        "usage @-",
      ]);
      assert.deepEqual(w.ctx.handleTrace, [
        `create alpha-a0 @${A}`, `send alpha-a0 @${A}`,
        "create guardian-g1 @-", "send guardian-g1 @-",
        `send alpha-a0 @${A}`,
        `create beta-a0 @${B}`, `send beta-a0 @${B}`,
        "send guardian-g1 @-",
        `send beta-a0 @${B}`,
      ]);
      assert.deepEqual(await readFile(join(w.launchDir, "proposals/q2.md"), "utf8"), "# q2\n");
    });
  });
});

describe("M6.29: a consult that is not sent still leaves the scope (spec §5.6 Consult count and limit)", () => {
  test("the limit stops the run at beta's question: the ledger write follows the asking send directly and runs outside, then the partial branch and the usage", async () => {
    await scratch(async (tmp) => {
      const cfg = defaultConfig();
      cfg.workflows.hybrid.guardian.maxConsults = 1;
      const w = makeWorld({ tmp, cfg, policy: asking({ [IMPL_ALPHA]: [0], [IMPL_BETA]: [0] }) });
      const r = await w.run();
      assert.equal(r.status, "human_stop", r.message);
      assert.equal(r.partialBranch, "sdlc/context-flag-partial");
      assert.ok(r.message.startsWith("guardian consult limit 1 reached"), r.message);
      assertStrict(r);
      noRefusal(w);
      const effects = w.effects();
      assert.deepEqual(effects.slice(effects.indexOf(`agent ${IMPL_BETA} @${B}`)), [
        `agent ${IMPL_BETA} @${B}`,
        "writeFiles launch ledger.json,ledger.md @-",
        "shell partial:beta:0 @-",
        "usage @-",
      ]);
      assert.deepEqual(w.ctx.handleTrace.filter((t) => t.includes("guardian")), ["create guardian-g1 @-", "send guardian-g1 @-"], "one consult was sent");
    });
  });
});

describe("M6.29: the fake ctx refuses a send from another scope as pew does (host-runtime.ts:389) and a send after the invocation (:384)", () => {
  const SCOPE = (name: string) => ({ code: "INVALID_METADATA", message: `Agent handle sends must run in the scope that created the handle: ${name}` });

  test("a handle made in scope a is sent to in a again, not outside and not in b", async () => {
    const ctx = makeFakeCtx();
    let h!: ReturnType<FakeCtx["agent"]["create"]>;
    await ctx.withWorktree("a", async () => {
      h = ctx.agent.create({ name: "h" });
      await h.send("p");
      return null;
    });
    await assert.rejects(h.send("p"), SCOPE("h"));
    await ctx.withWorktree("b", async () => {
      await assert.rejects(h.send("p"), SCOPE("h"));
      return null;
    });
    await ctx.withWorktree("a", async () => {
      assert.equal(await h.send("p"), "answer");
      return null;
    });
  });

  test("a handle made outside every scope is not sent to inside one", async () => {
    const ctx = makeFakeCtx();
    const h = ctx.agent.create({ name: "g" });
    await h.send("p");
    await ctx.withWorktree("a", async () => {
      await assert.rejects(h.send("p"), SCOPE("g"));
      return null;
    });
    await h.send("p");
  });

  test("a handle outlives its invocation never: after close() every send is refused, before the scope rule, and the name is free in a new invocation's ctx", async () => {
    const ctx = makeFakeCtx();
    const h = ctx.agent.create({ name: "g" });
    await h.send("p");
    ctx.close();
    const outlived = { code: "INVALID_METADATA", message: "Agent handle outlived the function invocation that created it: g" };
    await assert.rejects(h.send("p"), outlived);
    await ctx.withWorktree("a", async () => {
      await assert.rejects(h.send("p"), outlived);
      return null;
    });
    const next = makeFakeCtx();
    await next.agent.create({ name: "g" }).send("p");
  });

  test("the handle trace names every create and send with the scope it ran in", async () => {
    const ctx = makeFakeCtx();
    const g = ctx.agent.create({ name: "g" });
    await ctx.withWorktree("a", async () => {
      await ctx.agent.create({ name: "h" }).send("p");
      return null;
    });
    await g.send("p");
    assert.deepEqual(ctx.handleTrace, ["create g @-", "create h @a", "send h @a", "send g @-"]);
  });

  test("a refused send is not in the handle trace: only a send that reached pew is", async () => {
    const ctx = makeFakeCtx();
    const g = ctx.agent.create({ name: "g" });
    await g.send("p");
    await ctx.withWorktree("a", async () => {
      await assert.rejects(g.send("p"), SCOPE("g"));
      return null;
    });
    ctx.close();
    await assert.rejects(g.send("p"), { code: "INVALID_METADATA" });
    assert.deepEqual(ctx.handleTrace, ["create g @-", "send g @-"]);
  });

  test("pew's handle id has the scope: one name in two scopes is two journal keys, and nothing replays across them", async () => {
    const disk = pewDisk();
    const { ctx, log } = pewProcess({ disk, hook: { setup: async () => undefined } as never, child: () => ({ events: [], value: "live" }), name: "p" });
    await ctx.agent.create({ name: "h" }).send("p");
    await ctx.withWorktree("a", async () => {
      await ctx.agent.create({ name: "h" }).send("p");
      return null;
    });
    assert.deepEqual([...disk.journal.keys()], [`${handleId(null, "h")}/turn:1`, `${handleId("a", "h")}/turn:1`]);
    assert.deepEqual(log.replayed, []);
  });
});

describe("M6.29: a handle lives only inside the function invocation (spec §13 adapter, rev 6.4; P6b)", () => {
  test("a second invocation of the function creates the guardian's handle again, by name, on its own ctx; nothing is sent on the first one's", async () => {
    await scratch(async (tmp) => {
      const w = makeWorld({ tmp, policy: asking({ [IMPL_ALPHA]: [0] }) });
      assert.equal((await w.run()).status, "completed");
      const first = [...w.ctx.handleTrace];
      assert.ok(first.includes("create guardian-g1 @-"), first.join("\n"));
      const second = w.newCtx();
      const r = await w.run(second);
      assert.equal(r.status, "completed", r.message);
      noRefusal(w);
      assert.deepEqual(second.handleTrace, first, "the same creates and sends, each handle created again by name in its scope");
      assert.deepEqual(w.ctx.handleTrace, first, "the first invocation's handles saw nothing more");
      // World.run closes the ctx it used when the function returns, as pew does (M6.29 spot L2): a send on its handle is refused as outlived
      const outlived = { code: "INVALID_METADATA", message: "Agent handle outlived the function invocation that created it: late" };
      await assert.rejects(w.ctx.agent.create({ name: "late" }).send("p"), outlived);
      assert.deepEqual(w.ctx.handleTrace.slice(first.length), ["create late @-"], "the refused send is not a trace entry");
    });
  });
});

describe("M6.29: KILL and cold resume in the middle of a consult (P6b): the handles are made again by name, the journal answers the replayed sends", () => {
  const consultPolicy = asking({ [IMPL_ALPHA]: [0] });
  const sendKeys = (xs: string[]): string[] => xs.filter((k) => k.startsWith("function-handle/"));
  const ledgerOf = (w: World): Promise<string> => readFile(join(w.launchDir, "ledger.json"), "utf8");

  test("pi is KILLed after the guardian's send; the resumed run replays the guardian and alpha's red, sends the answer live as turn 2 and ends as the uninterrupted run", async () => {
    await scratch(async (tmp0) => {
      const ref = makeWorld({ tmp: tmp0, policy: consultPolicy, pew: { disk: pewDisk(), name: "p0" } });
      const done = await ref.run();
      assert.equal(done.status, "completed", done.message);
      const refLedger = await ledgerOf(ref);
      await scratch(async (tmp) => {
        const disk = pewDisk();
        const p1 = makeWorld({ tmp, policy: consultPolicy, pew: { disk, name: "p1" }, killAfter: (e) => e.kind === "agent" && e.step === "guardian" });
        await assert.rejects(p1.run(), Killed);
        assert.deepEqual(sendKeys([...disk.journal.keys()]), [`${handleId(A, "alpha-a0")}/turn:1`, `${handleId(null, "guardian-g1")}/turn:1`]);
        const p2 = makeWorld({ tmp, policy: consultPolicy, pew: { disk, name: "p2" } });
        const r = await p2.run();
        assert.equal(r.status, "completed", r.message);
        noRefusal(p2);
        const plain = (x: SdlcResult): string => JSON.stringify(x).replaceAll(tmp0, "<tmp>").replaceAll(tmp, "<tmp>"); // the result names the launch dir
        assert.equal(plain(r), plain(done), "the same result");
        assert.equal(await ledgerOf(p2), refLedger, "the same ledger");
        assert.deepEqual(sendKeys(p2.log!.replayed), [`${handleId(null, "guardian-g1")}/turn:1`, `${handleId(A, "alpha-a0")}/turn:1`], "alpha's red turn only once its session goes on");
        const live = p2.log!.setups.filter((s) => s.handle !== null);
        assert.deepEqual(live[0], { handle: handleId(A, "alpha-a0"), turn: 2, token: "r1:alpha-a0" }, "the answer is the handle's live send 2, with its own token");
        assert.ok(!p2.log!.prepared.includes(handleId(A, "alpha-a0")) && !p2.log!.prepared.includes(handleId(null, "guardian-g1")), "no preparation for a handle that is known");
        const calls = (x: World, session: string): string[] => x.ctx.handleTrace.filter((t) => t.includes(` ${session} `));
        for (const session of ["alpha-a0", "guardian-g1", "beta-a0"]) assert.deepEqual(calls(p2, session), calls(ref, session), "made again by name in the scope it was made in");
        assert.equal(p2.ctx.handleTrace.length, ref.ctx.handleTrace.length);
        const guardian = (x: World) => x.interpreted.filter((i) => i.effect.kind === "agent" && i.effect.step === "guardian").map((i) => i.result);
        assert.deepEqual(guardian(p2), guardian(ref).map((x) => ({ ...x, contextTokens: null })), "pew keeps the answer, not the size of its context: unknown for a send that was not recorded yet");
      });
    });
  });

  test("a policy that asks after the kill point sees the same nth in the resumed process (a replayed send counts): KILL after beta's red, the policy asks at beta's green", async () => {
    const policy = asking({ [IMPL_BETA]: [1] });
    const betaImpl = (e: Effect): boolean => e.kind === "agent" && e.step === "implement" && e.label === IMPL_BETA;
    await scratch(async (tmp0) => {
      const ref = makeWorld({ tmp: tmp0, policy, pew: { disk: pewDisk(), name: "p0" } });
      const done = await ref.run();
      assert.equal(done.status, "completed", done.message);
      const consults = (x: World): number => x.interpreted.filter((i) => i.effect.kind === "agent" && i.effect.step === "guardian").length;
      assert.ok(consults(ref) >= 1, "the uninterrupted run consults the guardian once the policy asks");
      await scratch(async (tmp) => {
        const disk = pewDisk();
        const p1 = makeWorld({ tmp, policy, pew: { disk, name: "p1" }, killAfter: betaImpl });
        await assert.rejects(p1.run(), Killed);
        const p2 = makeWorld({ tmp, policy, pew: { disk, name: "p2" } });
        const r = await p2.run();
        assert.equal(r.status, "completed", r.message);
        noRefusal(p2);
        assert.equal(consults(p2), consults(ref), "the resumed process runs the same script: the same consults");
      });
    });
  });
});

describe("an orderly shutdown of pi during a run, then a resume (pew stores a returned result as the function's and replays it: host-runtime.ts:324,428-430)", () => {
  const policy = asking({ [IMPL_ALPHA]: [0] });
  const pathless = (x: unknown, tmp: string): string => JSON.stringify(x).replaceAll(tmp, "<tmp>"); // the result names the launch dir
  /** A run that `stop` ends early, then a resume on the same disk: how the first ended, what pew stored of it, and the resumed run. */
  async function resumed(tmp: string, stop: Partial<WorldOptions>) {
    const disk = pewDisk();
    const p1 = makeWorld({ tmp, policy, pew: { disk, name: "p1" }, ...stop });
    const ended: unknown = await p1.run().catch((err: unknown) => err);
    const stored = structuredClone(disk.completed);
    const p2 = makeWorld({ tmp, policy, pew: { disk, name: "p2" } });
    return { p1, ended, stored, p2, result: await p2.run() };
  }

  // [what is in flight, how many of its like came before, the last effect that may have been asked for]
  for (const [at, nth, last] of [
    ["checkpoint sdlc-approve-design", 0, "checkpoint sdlc-approve-design @-"],
    [`withWorktree ${A}`, 0, "writeFiles launch tier.json @-"], // no pew call: it still runs
    ["agent guardian:-:1", 0, "agent guardian:-:1 @-"],
    ["writeFiles launch ledger.json,ledger.md", 0, "writeFiles launch ledger.json,ledger.md @-"],
    [`withWorktree ${A}`, 4, "evidence guardian:1 @-"],
    [`agent ${IMPL_ALPHA}`, 2, `agent ${IMPL_ALPHA} @${A}`],
    ["shell check:alpha:0", 0, `shell check:alpha:0 @${A}`],
    ["evidence review:pre_review:alpha:0", 0, "evidence review:pre_review:alpha:0 @-"],
    ["shell caller:-:0", 0, "shell caller:-:0 @-"],
    ["shell branch:-:0", 0, "shell branch:-:0 @-"],
    ["shell remove:alpha:0", 0, "shell remove:alpha:0 @-"],
    ["usage", 0, "usage @-"],
  ] as const) {
    test(`interrupted during ${at} #${String(nth)}: the run rejects with CANCELLED, stores no result, and ends after the resume as the uninterrupted one`, async () => {
      await scratch(async (tmp0) => {
        const ref = makeWorld({ tmp: tmp0, policy, pew: { disk: pewDisk(), name: "p0" } });
        const done = await ref.run();
        assert.equal(done.status, "completed", done.message);
        await scratch(async (tmp) => {
          const { p1, ended, stored, p2, result } = await resumed(tmp, { interruptAt: (x, n) => x === at && n === nth });
          assert.equal(`${result.status}: ${result.message}`, `${done.status}: ${done.message}`, "the resumed run goes on");
          assert.equal(pathless(result, tmp), pathless(done, tmp0), "the same result");
          assert.equal(await readFile(join(p2.launchDir, "ledger.json"), "utf8"), await readFile(join(ref.launchDir, "ledger.json"), "utf8"), "the same ledger");
          assert.equal((ended as { code?: unknown }).code, "CANCELLED", JSON.stringify(ended));
          assert.deepEqual(stored, {});
          assert.equal(p1.effects().at(-1), last);
          assert.deepEqual(p1.effects(), ref.effects().slice(0, p1.effects().length), "it asked for nothing the uninterrupted run did not");
        });
      });
    });
  }

  test("pi ends right after pew journaled the feature branch's `git branch`: the resume replays it and completes", async () => {
    await scratch(async (tmp) => {
      const { ended, result } = await resumed(tmp, { killAfter: (e) => e.kind === "shell" && e.label === "branch:-:0" });
      assert.ok(ended instanceof Killed);
      assert.equal(result.status, "completed", result.message);
    });
  });

  // Finalize removes the worktrees that a second run of the function enters again.
  for (const [at, why] of [
    ["shell remove:alpha:0", /^openWorktree slice-alpha: WORKTREE_FAILED: ENOENT/],
    ["usage", /^openWorktree slice-alpha: WORKTREE_FAILED: ENOENT/],
  ] as const) {
    test(`known limit, a stop in finalize: interrupted during ${at}, whose work was done, the run rejects and stores no result, but the resume ends failed`, async () => {
      await scratch(async (tmp) => {
        const { p1, ended, stored, result } = await resumed(tmp, { interruptAt: (x) => x === at });
        assert.equal((ended as { code?: unknown }).code, "CANCELLED", JSON.stringify(ended));
        assert.deepEqual(stored, {});
        assert.equal(p1.effects().at(-1), `${at} @-`);
        assert.equal(result.status, "failed", result.message);
        assert.match(result.message, why);
      });
    });
  }
});

describe("a stopped run: `run` rejects with CANCELLED, the machine gets no answer that shows the stop, and no further effect is asked for", () => {
  const write: Effect = { kind: "writeFiles", target: "launch", worktree: null, files: { "ledger.json": "{}\n" } };
  const open: Effect = { kind: "openWorktree", worktree: A };
  type Stop = () => void;
  interface Stopped {
    readonly effects: readonly Effect[];
    /** Answers a pew call; it may stop the run (`stop` aborts the signal). */
    readonly on?: (call: FakeCall, stop: Stop) => unknown;
    /** Runs after an effect was interpreted. */
    readonly after?: (e: Effect, stop: Stop) => void;
    readonly deps?: (stop: Stop) => Partial<SdlcHybridDeps>;
    readonly wrap?: (ctx: FakeCtx, stop: Stop) => void;
  }
  /** A run of `effects` that is stopped on the way: what it rejected with, the answers the machine got, the interpreted effects, pew's calls. */
  async function stopped({ effects, on, after, deps, wrap }: Stopped) {
    const stopper = new AbortController();
    const stop: Stop = () => stopper.abort();
    const m = scripted(effects);
    const asked: string[] = [];
    const s = setup({
      ctx: { respond: (call) => on?.(call, stop) ?? null, run: { signal: stopper.signal } },
      deps: {
        machine: m.machine,
        makeInterpreter: (c, d) => {
          const real = makeInterpreter(c, d);
          return {
            replayed: real.replayed,
            async run(e, inner) {
              asked.push(e.kind);
              const r = await real.run(e, inner);
              after?.(e, stop);
              return r;
            },
          };
        },
        ...deps?.(stop),
      },
    });
    wrap?.(s.ctx, stop);
    const err: unknown = await s.run().then((r) => assert.fail(`it ended with a result: ${r.status}, ${r.message}`), (e: unknown) => e);
    assert.ok(err instanceof Error);
    return { code: (err as { code?: unknown }).code, message: err.message, seen: m.seen.map((x) => x.result.ok), asked, trace: s.ctx.trace, starts: m.starts() };
  }
  const cancelled = (): never => {
    throw workflowError("CANCELLED", "Run is interrupted");
  };
  const failed = (code: string): never => {
    throw workflowError(code, "it failed");
  };
  const ENTRY = `withWorktree ${A} @-`;

  // `silent`: pew marks the run and cancels its calls before it aborts the signal (host.ts:878-879,1613-1614).
  for (const [how, on, message] of [
    ["the answer is CANCELLED, the signal still silent", cancelled, "Run is interrupted"],
    ["the signal aborts, the answer is ok", (stop: Stop) => stop(), "Workflow cancelled"],
    ["the signal aborts, the answer has another code", (stop: Stop) => (stop(), failed("SHELL_FAILED")), "Workflow cancelled"],
  ] as const) {
    test(`outside every scope: ${how}`, async () => {
      const r = await stopped({ effects: [sh("x", null), write, sh("never", null)], on: (_call, stop) => on(stop) });
      assert.deepEqual(r, { code: "CANCELLED", message, seen: [], asked: ["shell"], trace: ["shell @-"], starts: 1 });
    });

    test(`inside a scope: ${how}`, async () => {
      const r = await stopped({ effects: [open, sh("x", A), sh("never", A), write], on: (call, stop) => (call.op === "shell" ? on(stop) : null) });
      assert.deepEqual(r, { code: "CANCELLED", message, seen: [true], asked: ["shell"], trace: [ENTRY, ENTRY, `shell @${A}`], starts: 1 });
    });

    test(`at a scope's entry: ${how}`, async () => {
      const r = await stopped({ effects: [open, write, sh("never", null)], on: (_call, stop) => on(stop) });
      assert.deepEqual(r, { code: "CANCELLED", message, seen: [], asked: [], trace: [ENTRY], starts: 1 });
    });

    test(`at a scope's re-entry: ${how}`, async () => {
      let entries = 0;
      const r = await stopped({ effects: [open, sh("y", null), sh("x", A), write], on: (call, stop) => (call.op === "withWorktree" && ++entries === 2 ? on(stop) : null) });
      assert.deepEqual(r, { code: "CANCELLED", message, seen: [true, true], asked: ["shell"], trace: [ENTRY, "shell @-", ENTRY], starts: 1 });
    });
  }

  test("during an effect that is no pew call (a write): the next one is not asked for", async () => {
    const r = await stopped({ effects: [write, write, sh("never", null)], after: (_e, stop) => stop() });
    assert.deepEqual([r.code, r.seen, r.asked, r.trace], ["CANCELLED", [], ["writeFiles"], []]);
  });

  test("while a scope is left: neither the next effect nor the machine's result", async () => {
    const leaving = (ctx: FakeCtx, stop: Stop): void => {
      const real = ctx.withWorktree;
      ctx.withWorktree = async (name, cb) => {
        const value = await real(name, cb);
        stop();
        return value;
      };
    };
    const next = await stopped({ effects: [open, write], wrap: leaving });
    assert.deepEqual([next.code, next.seen, next.asked], ["CANCELLED", [], []]);
    const end = await stopped({ effects: [open], wrap: leaving });
    assert.deepEqual([end.code, end.seen, end.asked], ["CANCELLED", [], []]);
  });

  test("a withWorktree that returns without its callback, or fails after it, in a stopped run", async () => {
    const without = await stopped({ effects: [open, write], wrap: (ctx, stop) => void (ctx.withWorktree = async () => (stop(), undefined as never)) });
    assert.deepEqual([without.code, without.seen, without.asked], ["CANCELLED", [], []]);
    const closing = (ctx: FakeCtx, stop: Stop): void => {
      const real = ctx.withWorktree;
      ctx.withWorktree = async (name, cb) => {
        await real(name, cb);
        stop();
        throw new Error("the scope could not be closed");
      };
    };
    const after = await stopped({ effects: [open, write], wrap: closing });
    assert.deepEqual([after.code, after.seen, after.asked], ["CANCELLED", [], []]);
  });

  test("a wave: also when only the signal shows the stop, whose reason has no pew code", async () => {
    const wave: Effect = { kind: "runWave", waveIndex: 0, branches: [branchOf("alpha", A, [open, sh("x", A), sh("never", A)])] };
    const r = await stopped({ effects: [wave, write, sh("never", null)], on: (call, stop) => (call.op === "shell" ? stop() : null) });
    assert.deepEqual([r.code, r.message, r.seen, r.asked], ["CANCELLED", "Workflow cancelled", [], ["shell"]]);
  });

  test("before the first effect, while the launch is checked or the config read: the machine does not start, and a refusal is no result", async () => {
    const verdicts: ConsumeResult[] = [{ status: "ok", version: "1.0.0", resumed: false }, { status: "unpersisted", reason: "EROFS" }];
    for (const verdict of verdicts) {
      const r = await stopped({ effects: [write], deps: (stop) => ({ launches: { agentDir: "/a", consume: async () => (stop(), verdict) } }) });
      assert.deepEqual([r.code, r.asked, r.starts], ["CANCELLED", [], 0], verdict.status);
    }
    const readFile = (stop: Stop) => async (): Promise<string> => (stop(), Promise.reject(new Error("ENOENT")));
    const r = await stopped({ effects: [write], deps: (stop) => ({ io: { env: {}, home: "/home/u", readFile: readFile(stop) } }) });
    assert.deepEqual([r.code, r.asked, r.starts], ["CANCELLED", [], 0]);
  });
});

// M2.5: the workflow function `sdlcHybrid` (spec §7 G2, §9 scope grouping, §15) over an in-memory pew context: the
// launch checks before any agent, the run loop's scopes, the per-run directories and probes, the strict JSON result.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import type { ConsumeResult } from "../src/adapter/launch-store.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import type { SdlcHybridDeps } from "../src/adapter/workflow.ts";
import { buildLaunchCall } from "../src/core/launch.ts";
import type { Machine } from "../src/core/machine.ts";
import { PEW_BRANCH_ROOT } from "../src/core/phase-finalize.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { initialFacts, resultOf } from "../src/core/state.ts";
import type { Advance } from "../src/core/state.ts";
import type { Effect, EffectResult, RunInput, SdlcResult } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCall, FakeCtx, FakeCtxOptions, WorktreeRef } from "./support/fake-ctx.ts";
import { jsonValue } from "./support/pew-validation.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { baseInput, designOf, happyWorld, slice } from "./support/sim.ts";

type Cfg = ReturnType<typeof defaultConfig>;

const INPUT: RunInput = baseInput(); // nonce n-1, slug context-flag
/** An agent record of pew's RunStore without `cost` (M0.5 review finding 8: summed as 0, never NaN). */
const AGENT_NO_COST = {
  id: "r1:1", name: "a", label: "recon:-:1", state: "completed", attempts: 1,
  model: { provider: "local", model: "fast", thinking: "high" },
  accounting: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
};
const ATTACHED = { agents: [AGENT_NO_COST], delivery: { mode: "foreground", state: "attached" } };
const END: SdlcResult = { ...resultOf(initialFacts(INPUT), "failed", "the scripted end"), usageError: "scripted" };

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
    const state = { phase: "design" as const, run: initialFacts(INPUT), sub: i };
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
        return o.consume ?? { status: "ok" };
      },
    },
    runs,
    budgetMarks: { take: () => undefined },
    RunStore: store.Fake,
    sleep: async () => {},
    ...o.deps,
  };
  const fn = makeSdlcHybrid(deps);
  return { ctx, deps, runs, consumed, store, fn, run: () => fn.run(structuredClone(input), ctx) };
}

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

  for (const status of ["altered", "reused", "unknown"] as const) {
    test(`consume ${status} → failed before any agent`, async () => {
      const m = scripted([]);
      const s = setup({ consume: { status }, deps: { machine: m.machine } });
      refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
      assert.deepEqual(s.consumed.map((c) => c.input), [INPUT]);
    });
  }

  test("a function input that differs from the run's args fails before consume (defence in depth)", async () => {
    const m = scripted([]);
    const s = setup({ ctx: { run: { args: { ...INPUT, task: "something else" } } }, deps: { machine: m.machine } });
    refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
    assert.deepEqual(s.consumed, []);
    assert.deepEqual([...s.runs], ["r1"]);
  });

  test("an altered startContext fails before any agent (the real launch store)", async () => {
    const launches = createLaunchStore({ agentDir: "/home/u/.pi/agent", writeFile: async () => {} });
    const call = buildLaunchCall({ task: "Add a flag", seed: "ab12cd34", nonce: "n-2", startContext: [{ path: "/l/context/1-a.md", bytes: 3 }] });
    assert.deepEqual(await launches.record(call), { ok: true, path: "/home/u/.pi/agent/pi-sdlc/launch/n-2/call.json" });
    const altered = { ...call.args, startContext: [{ path: "/etc/passwd", bytes: 3 }] };
    const m = scripted([]);
    const s = setup({ input: altered, deps: { machine: m.machine, launches } });
    refusedBeforeAnyAgent(await s.run(), s.ctx, m.starts());
    assert.notEqual(launches.pending("n-2"), undefined, "the nonce stays pending: nothing was bound");
  });

  test("a bind-write warning reaches the result's warnings", async () => {
    const m = scripted([]);
    const s = setup({ consume: { status: "ok", warning: "cannot write /l/call.json: EROFS" }, deps: { machine: m.machine } });
    const r = await s.run();
    assert.equal(m.starts(), 1);
    assert.deepEqual(r.warnings, ["cannot write /l/call.json: EROFS"]);
    assert.equal(r.message, END.message);
    assertStrict(r);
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

  test("an unreadable config fails before any agent, naming the file", async () => {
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
const sh = (label: string, worktree: string | null): Effect => ({ kind: "shell", label, cmd: `echo ${label}`, worktree, timeoutMs: 1000 });
const refOf = (n: number, runId = "r1"): WorktreeRef => {
  const hex = n.toString(16).padStart(16, "0");
  return { path: `/runs/${runId}/worktrees/${hex}`, branch: `pi-extensible-workflows/${runId}/${hex}` };
};

describe("the run loop's scopes (spec §9)", () => {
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

  test("an effect naming w runs inside withWorktree(w) until another value; phase and evidence stay; checkpoint and usage end the entry; re-entry calls withWorktree again", async () => {
    const m = scripted(EFFECTS);
    const s = setup({ deps: { machine: m.machine } });
    const r = await s.run();
    assert.deepEqual(s.ctx.trace, [
      "phase design @-",
      "shell @-",
      "withWorktree slice-alpha @-",
      "shell @slice-alpha",
      "evidence @slice-alpha",
      "phase slices @slice-alpha",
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
    assert.deepEqual(m.seen[2].result, { ok: true, value: refOf(1) }, "the loop answers openWorktree with the callback's {path, branch}");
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

  test("a scope that cannot be entered answers the effect that named it; the loop goes on outside", async () => {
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

  test("an error after the callback was entered propagates; the machine gets no failure for an effect it has answered (M2.5 review M1)", async () => {
    const boom = workflowError("INTERNAL_ERROR", "the core faulted");
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", A), sh("z", null)], END, { at: 2, error: boom });
    const s = setup({ deps: { machine: m.machine } });
    await assert.rejects(s.run(), (e) => e === boom);
    assert.deepEqual(m.seen.map((x) => [x.effect.kind, x.result.ok]), [["openWorktree", true], ["shell", true]], "one answer per effect; no failure fed back");
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "shell @slice-alpha"], "no further pew call");
  });

  test("a withWorktree that fails after its callback ran rethrows: the effects it answered are not answered again", async () => {
    const m = scripted([{ kind: "openWorktree", worktree: A }, sh("x", A), sh("y", null)]);
    const s = setup({ deps: { machine: m.machine } });
    const real = s.ctx.withWorktree;
    const boom = workflowError("INTERNAL_ERROR", "the scope could not be closed");
    s.ctx.withWorktree = async (name, cb) => {
      await real(name, cb);
      throw boom;
    };
    await assert.rejects(s.run(), (e) => e === boom);
    assert.deepEqual(m.seen.map((x) => [x.effect.kind, x.result.ok]), [["openWorktree", true], ["shell", true]]);
    assert.deepEqual(s.ctx.trace, ["withWorktree slice-alpha @-", "shell @slice-alpha"]);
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
    const s = setup({ ctx: { respond: (call) => (call.op === "withWorktree" ? (++entries === 1 ? refOf(1) : moved) : null) }, deps: { machine: m.machine } });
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
      const s = setup({ home: tmp, deps: { machine: m.machine, launches: { agentDir, consume: async () => ({ status: "ok" }) } } });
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
      { kind: "agent", label: "a", step: "recon", model: "m", prompt: "p", schema: null, worktree: B, session: null, retries: 0 },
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
        { kind: "agent", label: "impl:alpha:0", step: "implement", model: "m", prompt: "p", schema: null, worktree: A, session: "s-a0", retries: 0 },
      ];
      const m = scripted(effects);
      const s = setup({ home: tmp, cfg, ctx: { worktreeRoot: join(tmp, "wt1") }, deps: { machine: m.machine, budgetMarks: { take: (t) => (taken.push(t), undefined) } } });
      const input2: RunInput = { ...INPUT, nonce: "n-2", slug: "other-slug" };
      const ctx2 = makeFakeCtx({ run: { runId: "r2", args: structuredClone(input2) }, worktreeRoot: join(tmp, "wt2") });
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
    const plan = { slices: [slice("alpha"), slice("beta")], suiteCheck: "npm test" };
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
          return async (e) => {
            effects.push(e);
            const want = e.kind === "checkpoint" || e.kind === "usage" ? null : "worktree" in e ? e.worktree : undefined;
            if (want !== undefined && want !== ctx.scope) misplaced.push(`${e.kind} ${"label" in e ? e.label : ""} wants ${String(want)} @${String(ctx.scope)}`);
            return e.kind === "usage" ? real(e) : translate(happy(e));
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
      assert.ok(del?.kind === "shell" && del.worktree === null && del.cmd === `git branch -D '${REFS[name].branch}'`, `slice ${id}'s branch is deleted`);
      assert.ok(labels.indexOf(`remove:${id}:0`) < labels.indexOf(`delete-branch:${id}:0`), `slice ${id}: the branch after its worktree`);
    }
    assert.ok(s.ctx.trace.filter((t) => t === "withWorktree slice-alpha @-").length >= 2, "slice alpha's scope is entered again");
    assert.ok(r.usage !== null);
    assert.equal(r.usage.total.cost, 0);
    assert.equal(r.usageError, null);
    assertStrict(r);
  });
});

// `activate(pi, deps)` (spec §13, plan M2.9): the extension's one wiring point. The wiring is asserted by identity
// through the factory seams (each wraps the real factory): one launch store (command, workflow, guards), one `runs`
// set (workflow, guards), one budget-marks store (setup hook, the run's interpreter), one `io` and one agent dir
// (config-io's rule) for the config, the store's call.json, the command's and the run's launch dir. The production
// I/O that activate makes itself (exec, fetch, removeLaunchDir, random) is checked against the real thing.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { END } from "../src/core/cannot-continue.ts";
import { EXEC_MAX_BUFFER, HEADLINE, VERSION, activate } from "../src/adapter/activate.ts";
import type { ActivateDeps, ActivateFactories, ExecFileFn } from "../src/adapter/activate.ts";
import { COMMAND_NAME, makeCommand } from "../src/adapter/command.ts";
import type { CommandDeps } from "../src/adapter/command.ts";
import { agentDir } from "../src/adapter/config-io.ts";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";
import { makeContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { LAUNCH_REASON, RETRY_REASON, makeToolCallGuard } from "../src/adapter/guards.ts";
import type { GuardDeps } from "../src/adapter/guards.ts";
import { makeSdlcStepHook } from "../src/adapter/hook.ts";
import { EFFECT_FUNCTION } from "../src/adapter/effect-record.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { RUN_STATE_EVENT } from "../src/adapter/quit.ts";
import type { InterpreterDeps } from "../src/adapter/interpreter.ts";
import { contextFacts, createLaunchDir } from "../src/adapter/launch-dir.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import { makeLaunchRenderer } from "../src/adapter/launch-view.ts";
import { OVERVIEW_ENTRY, makeOverviewRenderer } from "../src/adapter/overview-view.ts";
import { makeBudgetMarks, makeTurnBudgetHook } from "../src/adapter/turn-budget.ts";
import type { TurnBudgetDeps } from "../src/adapter/turn-budget.ts";
import { usageEffectValue } from "../src/adapter/usage.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import type { SdlcHybridDeps } from "../src/adapter/workflow.ts";
import { LAUNCH_ENTRY, LAUNCH_NAME, buildLaunchCall } from "../src/core/launch.ts";
import type { Machine } from "../src/core/machine.ts";
import { initialFacts, resultOf } from "../src/core/state.ts";
import { notBegun, over } from "../src/core/stopped-run.ts";
import type { Effect } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";

const SOURCE = "file:///x/index.ts";
const HOME = "/h";
const AGENT = "/h/agent-x"; // PI_CODING_AGENT_DIR "~/agent-x", config-io's rule
const CALL = buildLaunchCall({ task: "fix the bug", seed: "deadbeef", nonce: "n-1", startContext: [] });
const AGENT_RECORD = { label: "recon:-:1", state: "completed", model: { provider: "p", model: "m" }, accounting: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.5 } };

/** Every factory wrapped: its arguments and result recorded, the real one called (`makeSdlcHybrid` with a one-step
 * machine and an interpreter spy, so a run stops right after the interpreter is made). */
function seams() {
  const seen: Record<string, { args: unknown[]; result: unknown }[]> = {};
  const wrap = <A extends unknown[], R>(name: string, f: (...a: A) => R) => (...args: A): R => {
    const result = f(...args);
    (seen[name] ??= []).push({ args, result });
    return result;
  };
  const interpreters: InterpreterDeps[] = [];
  const machine: Machine = {
    start: (input) => ({ state: null as never, effect: null, result: resultOf(initialFacts(input, true), "failed", "stub") }),
    advance: () => assert.fail("no effect was asked"),
  };
  const factories: ActivateFactories = {
    createLaunchStore: wrap("createLaunchStore", createLaunchStore),
    makeBudgetMarks: wrap("makeBudgetMarks", makeBudgetMarks),
    makeContextTokenEntries: wrap("makeContextTokenEntries", makeContextTokenEntries),
    makeCommand: wrap("makeCommand", makeCommand),
    makeSdlcHybrid: wrap("makeSdlcHybrid", (d: SdlcHybridDeps) =>
      makeSdlcHybrid({ ...d, machine, makeInterpreter: (ctx, i) => (interpreters.push(i), makeInterpreter(ctx, i)) })),
    makeToolCallGuard: wrap("makeToolCallGuard", makeToolCallGuard),
    makeSdlcStepHook: wrap("makeSdlcStepHook", makeSdlcStepHook),
    makeTurnBudgetHook: wrap("makeTurnBudgetHook", makeTurnBudgetHook),
    makeOverviewRenderer: wrap("makeOverviewRenderer", makeOverviewRenderer),
    makeLaunchRenderer: wrap("makeLaunchRenderer", makeLaunchRenderer),
  };
  const one = <T>(name: string): { args: unknown[]; result: T } => {
    assert.equal(seen[name]?.length, 1, `${name} made exactly once`);
    return seen[name][0] as { args: unknown[]; result: T };
  };
  return { factories, seen, one, interpreters };
}

function fakeTui() {
  class Node {
    children: unknown[] = [];
    constructor(...args: unknown[]) {
      this.children.push({ args });
    }
    addChild(c: unknown) {
      this.children.push(c);
    }
  }
  return { Box: class Box extends Node {}, Text: class Text extends Node {}, Markdown: class Markdown extends Node {}, getMarkdownTheme: () => "md-theme" };
}

function world(system: ActivateDeps["system"] = {}) {
  const log = { on: [] as { event: string; handler: unknown }[], events: [] as { event: string; handler: unknown }[], commands: [] as unknown[][], renderers: [] as unknown[][], entries: [] as unknown[][], messages: [] as unknown[][], registered: [] as unknown[], running: 0, sleeps: [] as number[], reads: [] as string[], writes: [] as string[], made: [] as unknown[][] };
  const pi = {
    on: (event: string, handler: unknown) => void log.on.push({ event, handler }),
    emit: (type: string, more: object): unknown => (log.on.find((h) => h.event === type)?.handler as (e: unknown) => unknown)({ type, ...more }),
    events: { on: (event: string, handler: unknown) => void log.events.push({ event, handler }) },
    registerCommand: (...a: unknown[]) => void log.commands.push(a),
    registerEntryRenderer: (...a: unknown[]) => void log.renderers.push(a),
    appendEntry: (...a: unknown[]) => void log.entries.push(a),
    getAllTools: () => [],
    getActiveTools: () => [],
    setActiveTools: () => undefined,
    sendUserMessage: () => undefined,
    sendMessage: (...a: unknown[]) => void log.messages.push(a),
  };
  class Fake {
    constructor(...args: unknown[]) {
      log.made.push(args);
    }
    async loadStatus() {
      if (log.running > 0) {
        log.running--;
        return { agents: [{ ...AGENT_RECORD, state: "running" }], delivery: { mode: "foreground", state: "attached" } };
      }
      return { agents: [AGENT_RECORD], delivery: { mode: "foreground", state: "attached" } };
    }
    async load() {
      return { snapshot: { args: CALL.args } };
    }
  }
  const s = seams();
  const tui = fakeTui();
  const deps: ActivateDeps = {
    register: (r) => void log.registered.push(r),
    RunStore: Fake,
    source: SOURCE,
    tui,
    factories: s.factories,
    system: {
      env: { PI_CODING_AGENT_DIR: "~/agent-x" },
      home: HOME,
      readFile: async (p) => {
        log.reads.push(p);
        if (p === `${AGENT}/pi-sdlc/config.json`) return JSON.stringify(defaultConfig());
        if (p === "/o/overview.md") return "# Overview\n";
        throw new Error(`ENOENT: ${p}`);
      },
      writeFile: async (p) => void log.writes.push(p),
      sleep: async (ms) => void log.sleeps.push(ms),
      ...system,
    },
  };
  activate(pi as never, deps);
  return { pi, deps, log, tui, ...s };
}

const runCtx = { run: { cwd: "/repo", sessionId: "sess", runId: "r1", workflow: { name: "sdlc-hybrid" }, args: CALL.args } };

describe("activate: registration with pew and pi", () => {
  test("registers once: semver version (package.json's), headline, source, sdlcHybrid, sdlcEffect, sdlcStep, sdlcTurns", () => {
    const w = world();
    assert.equal(w.log.registered.length, 1);
    const r = w.log.registered[0] as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(r).sort(), ["agentPreparationHooks", "agentSetupHooks", "functions", "headline", "source", "version"]);
    assert.match(VERSION, /^\d+\.\d+\.\d+$/);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(r.version, pkg.version);
    assert.equal(r.version, VERSION);
    assert.equal(r.headline, HEADLINE);
    assert.ok(HEADLINE.trim().length > 0);
    assert.equal(r.source, SOURCE);
    assert.deepEqual(Object.keys(r.functions), ["sdlcHybrid", EFFECT_FUNCTION]);
    assert.equal(r.functions.sdlcHybrid, w.one("makeSdlcHybrid").result);
    assert.equal(r.functions.sdlcEffect, (w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).record.fn, "the function of the record that the workflow asks");
    for (const f of Object.values(r.functions)) assert.deepEqual(Object.keys(f as object).sort(), ["description", "input", "output", "run"]);
    assert.deepEqual(Object.keys(r.agentPreparationHooks), ["sdlcStep"]);
    assert.equal(r.agentPreparationHooks.sdlcStep, w.one("makeSdlcStepHook").result);
    assert.deepEqual(Object.keys(r.agentSetupHooks), ["sdlcTurns"]);
    assert.equal(r.agentSetupHooks.sdlcTurns, w.one("makeTurnBudgetHook").result);
  });

  test("pi: one tool_call handler (the guards), those for the session's start and end, a tool's result and a turn's start, the command sdlc-hybrid, the overview and launch renderers at load", () => {
    const w = world();
    assert.deepEqual(w.log.on.map((h) => h.event), ["tool_call", "session_start", "tool_result", "before_agent_start", "session_shutdown"]);
    assert.equal(w.log.on[0].handler, w.one("makeToolCallGuard").result);
    assert.deepEqual(w.log.commands, [[COMMAND_NAME, w.one("makeCommand").result]]);
    const renderer = w.one("makeOverviewRenderer");
    assert.equal(renderer.args[0], w.tui);
    const launchRenderer = w.one("makeLaunchRenderer");
    assert.equal(launchRenderer.args[0], w.tui);
    assert.deepEqual(w.log.renderers, [[OVERVIEW_ENTRY, renderer.result], [LAUNCH_ENTRY, launchRenderer.result]]);
    const box = (renderer.result as (e: unknown, o: unknown, t: unknown) => { children: { constructor: { name: string } }[] })({ data: { path: "/o/overview.md", text: "# O" } }, { expanded: false }, {});
    assert.deepEqual(box.children.slice(1).map((c) => c.constructor.name), ["Text", "Markdown", "Markdown", "Text"]);
  });
});

describe("activate: one shared object each", () => {
  test("one launch store: the command's, the workflow's and the guards' (G1 rewrites a call the store recorded)", async () => {
    const w = world();
    const store = w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result;
    assert.equal((w.one("makeCommand").args[0] as CommandDeps).launches, store);
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).launches, store);
    assert.equal((w.one("makeToolCallGuard").args[0] as GuardDeps).store, store);
    assert.equal((await store.record(CALL)).ok, true);
    const event = { toolName: "workflow", input: { name: "x", args: { nonce: "n-1" } } };
    assert.equal((w.log.on[0].handler as (e: unknown) => unknown)(event), undefined);
    assert.deepEqual(event.input, CALL);
  });

  test("one runs map: the workflow fills it, the guards read it (G3 blocks the retry of a run)", async () => {
    const w = world();
    const runs = (w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).runs;
    assert.equal((w.one("makeToolCallGuard").args[0] as GuardDeps).runs, runs);
    await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    assert.ok(runs.has("r1"));
    assert.deepEqual((w.log.on[0].handler as (e: unknown) => unknown)({ toolName: "workflow_retry", input: { runId: "r1" } }), { block: true, reason: RETRY_REASON });
  });

  test("Esc or a quit: pew's event of a run in the runs map reaches pew's store of that run; the workflow tool's result, the model's next turn and pi's end wait for it", async () => {
    const w = world();
    const [{ event, handler }] = w.log.events;
    assert.deepEqual([w.log.events.length, event], [1, RUN_STATE_EVENT]);
    const stop = (workflowName = LAUNCH_NAME): void => (handler as (e: unknown) => void)({ runId: "r1", workflowName, cwd: "/repo", sessionId: "sess", state: "stopped", reason: "CANCELLED" });
    stop("other");
    assert.deepEqual(w.log.made, [], "no run of ours");
    (w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).runs.set("r1", "a-flag");
    const message = [{ customType: LAUNCH_NAME, content: over({ slug: "a-flag", runId: "r1" }), display: true }, { triggerTurn: false }];
    const ends: [string, object][] = [["session_shutdown", { reason: "quit" }], ["tool_result", { toolName: "workflow" }], ["before_agent_start", {}]];
    for (const [n, [type, more]] of ends.entries()) {
      stop();
      assert.equal(w.pi.emit("tool_result", { toolName: "read" }), undefined, "another tool's result does not wait");
      assert.equal(await w.pi.emit(type, more), undefined, "pi's result stays");
      assert.deepEqual(w.log.made, Array(n + 1).fill(["/repo", "sess", "r1"]));
      assert.deepEqual(w.log.messages, Array(n + 1).fill(message), "in the transcript, and it starts no turn");
    }
    assert.equal(w.log.sleeps.length, 3 * 10, "the injected sleep: this store never shows the stop");
  });

  test("a run that is stopped before its function began takes its launch with it: G1 lets no second call through", async () => {
    const w = world();
    const store = w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result;
    await store.record(CALL);
    (w.log.events[0].handler as (e: unknown) => void)({ runId: "r1", workflowName: LAUNCH_NAME, cwd: "/repo", sessionId: "sess", state: "stopped", reason: "CANCELLED" });
    await w.pi.emit("tool_result", { toolName: "workflow" });
    assert.deepEqual(w.log.messages.map(([m]) => (m as { content: string }).content), [notBegun({ slug: CALL.args.slug, runId: "r1" })]);
    assert.deepEqual((w.log.on[0].handler as (e: unknown) => unknown)({ toolName: "workflow", input: structuredClone(CALL) }), { block: true, reason: LAUNCH_REASON });
  });

  describe("pi leaves the session while a run is at work", () => {
    /** A run that asks for one effect, and pew at work on it until `end`; the injected sleep ends it a moment later, too. */
    async function atWork(effect: Effect) {
      let end = (): void => undefined;
      let begun = (): void => undefined;
      const ended = new Promise<void>((done) => (end = done));
      const began = new Promise<void>((done) => (begun = done));
      const w = world({ sleep: () => new Promise((done) => setImmediate(() => (end(), done()))) });
      await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
      const deps = w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps;
      const result = resultOf(initialFacts(CALL.args, true), "failed", "stub");
      const machine: Machine = { start: () => ({ state: null as never, effect, result: null }), advance: () => ({ state: null as never, effect: null, result }) };
      const works = async (): Promise<void> => (begun(), ended);
      const inner = {
        run: runCtx.run,
        withWorktree: async (_name: string, enter: (ref: object) => Promise<null>) => (await works(), enter({ path: "/w", branch: "pi-extensible-workflows/r1/w" })),
        evidence: works,
      };
      const ctx = { ...runCtx, invoke: (_name: string, input: { ticket: string }) => deps.record.fn.run(input, inner as never) };
      const run = makeSdlcHybrid({ ...deps, machine }).run(structuredClone(CALL.args), ctx as never);
      await began;
      let isEnded = false;
      void ended.then(() => (isEnded = true));
      return { w, end, run, isEnded: () => isEnded };
    }

    test("it goes on once the worktree is made that pew was asked for; its end waits for nothing", async () => {
      const { w, run, isEnded } = await atWork({ kind: "openWorktree", worktree: "slice-a" });
      await w.pi.emit("session_shutdown", { reason: "quit" });
      assert.equal(isEnded(), false);
      await w.pi.emit("session_shutdown", { reason: "reload" });
      assert.equal(isEnded(), true);
      await run;
    });

    test("it does not wait for another step of a run that nobody has stopped", async () => {
      const { w, run, end, isEnded } = await atWork({ kind: "evidence", label: "plan", content: "" });
      await w.pi.emit("session_shutdown", { reason: "reload" });
      assert.equal(isEnded(), false);
      end();
      await run;
    });
  });

  test("one budgetMarks: the setup hook's and the run's interpreter's", async () => {
    const w = world();
    const marks = w.one<ReturnType<typeof makeBudgetMarks>>("makeBudgetMarks").result;
    assert.equal((w.one("makeTurnBudgetHook").args[0] as TurnBudgetDeps).budgetMarks, marks);
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).budgetMarks, marks);
    await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    assert.equal(w.interpreters.length, 1);
    assert.equal(w.interpreters[0].budgetMarks, marks);
  });

  test("one contextTokens store (M6.28): the setup hook's and the run's interpreter's", async () => {
    const w = world();
    const entries = w.one<ReturnType<typeof makeContextTokenEntries>>("makeContextTokenEntries").result;
    assert.equal((w.one("makeTurnBudgetHook").args[0] as TurnBudgetDeps).contextTokens, entries);
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).contextTokens, entries);
    await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    assert.equal(w.interpreters[0].contextTokens, entries);
  });

  test("the workflow asks its owner in the dialog of the session that pi has started; the record's version is this build's", async () => {
    const w = world();
    const { owner, version } = w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps;
    assert.equal(version, VERSION);
    const asked: string[] = [];
    const ctx = { hasUI: true, sessionManager: { getSessionId: () => "sess" }, ui: { select: async (title: string) => (asked.push(title), END) } };
    const answer = owner.end({ run: { sessionId: "sess" }, log: () => undefined }, { dialog: "the facts", waiting: "", ended: "" });
    (w.log.on[1].handler as (event: unknown, ctx: unknown) => void)({ type: "session_start", reason: "resume" }, ctx);
    await answer;
    assert.deepEqual(asked, ["the facts"]);
  });

  test("activate per runtime instance (P6b, rev 6.4 (c)): a second activate on a fresh pi registers again, its state starts empty", async () => {
    const a = world();
    const b = world();
    for (const w of [a, b]) {
      assert.equal(w.log.registered.length, 1, "no process-global 'registered' guard");
      assert.deepEqual(w.log.on.map((h) => h.event), ["tool_call", "session_start", "tool_result", "before_agent_start", "session_shutdown"]);
      assert.equal(w.log.commands.length, 1);
      assert.equal(w.log.renderers.length, 2); // the overview's and the launch line's
    }
    for (const name of ["createLaunchStore", "makeBudgetMarks", "makeContextTokenEntries", "makeTurnBudgetHook", "makeSdlcStepHook", "makeSdlcHybrid", "makeToolCallGuard", "makeCommand", "makeOverviewRenderer"]) {
      assert.notEqual(a.one(name).result, b.one(name).result, `${name}: one per activate`);
    }
    // the first instance's state: a budget mark, a contextTokens entry, a recorded launch
    a.one<ReturnType<typeof makeBudgetMarks>>("makeBudgetMarks").result.set("r1:s1-a0", 40);
    const aEntries = a.one<ReturnType<typeof makeContextTokenEntries>>("makeContextTokenEntries").result;
    aEntries.open("r1:guardian-g1");
    aEntries.update("r1:guardian-g1", 5);
    await a.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    // the second's maps are empty
    assert.equal(b.one<ReturnType<typeof makeBudgetMarks>>("makeBudgetMarks").result.take("r1:s1-a0"), undefined);
    const bEntries = b.one<ReturnType<typeof makeContextTokenEntries>>("makeContextTokenEntries").result;
    assert.equal(bEntries.take("r1:guardian-g1"), undefined);
    assert.equal((await b.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.consume(structuredClone(CALL.args), "r1")).status, "unknown");
    // the second's setup hook writes the second's entries only
    const agent = { options: { sdlcStep: "guardian", sdlcTurnToken: "r1:guardian-g2" }, transport: { id: "pi", createSession: async () => ({ subscribe: () => () => undefined, abort: async () => undefined, dispose: () => undefined }) } };
    await b.one<ReturnType<typeof makeTurnBudgetHook>>("makeTurnBudgetHook").result.setup(agent, { run: { runId: "r1" }, identity: { handle: "h" } });
    assert.deepEqual(bEntries.take("r1:guardian-g2"), { tokens: null });
    assert.equal(aEntries.take("r1:guardian-g2"), undefined);
    assert.deepEqual(aEntries.take("r1:guardian-g1"), { tokens: 5 }, "the first instance keeps its own");
  });

  test("one io and one agent dir (config-io's): the config, the hooks, the store's call.json, the run's launch dir", async () => {
    const w = world();
    const io = (w.one("makeCommand").args[0] as CommandDeps).io;
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).io, io);
    assert.equal(w.one("makeSdlcStepHook").args[0], io);
    assert.deepEqual(io.env, { PI_CODING_AGENT_DIR: "~/agent-x" });
    assert.equal(io.home, HOME);
    const store = w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result;
    assert.equal(store.agentDir, agentDir(io.env, io.home));
    assert.equal(store.agentDir, AGENT);
    const recorded = await store.record(CALL);
    assert.deepEqual(recorded, { ok: true, path: `${AGENT}/pi-sdlc/launch/n-1/call.json` });
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    assert.equal(w.interpreters[0].dirs?.launch(), dirname(`${AGENT}/pi-sdlc/launch/n-1/call.json`));
    assert.deepEqual(await (w.one("makeTurnBudgetHook").args[0] as TurnBudgetDeps).cfg("other"), { ok: true, value: defaultConfig() });
    assert.deepEqual([...new Set(w.log.reads)], [`${AGENT}/pi-sdlc/config.json`]);
  });

  test("the sleep wiring: a running agent on the first read makes readUsage call the injected sleep, then the settled read is used", async () => {
    const w = world();
    w.log.running = 1;
    await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    const r = await w.interpreters[0].readUsage();
    assert.equal(w.log.sleeps.length, 1);
    assert.deepEqual(r, usageEffectValue(defaultConfig(), { usage: [{ label: "recon:-:1", model: "p/m", accounting: AGENT_RECORD.accounting }] }));
  });

  test("the run's usage read: usageEffectValue over the injected RunStore; the overview through pi.appendEntry", async () => {
    const w = world();
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).RunStore, w.deps.RunStore);
    await w.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.record(CALL);
    await w.one<ReturnType<typeof makeSdlcHybrid>>("makeSdlcHybrid").result.run(structuredClone(CALL.args), runCtx as never);
    const i = w.interpreters[0];
    assert.deepEqual(await i.readUsage(), usageEffectValue(defaultConfig(), { usage: [{ label: "recon:-:1", model: "p/m", accounting: AGENT_RECORD.accounting }] }));
    assert.deepEqual(w.log.made, [["/repo", "sess", "r1"]]);
    await i.showOverview?.("/o/overview.md");
    assert.deepEqual(w.log.entries, [[OVERVIEW_ENTRY, { path: "/o/overview.md", text: "# Overview\n" }]]);
    assert.equal((w.one("makeSdlcHybrid").args[0] as SdlcHybridDeps).overview?.pi, w.pi);
  });
});

describe("activate: production I/O made from injectable defaults", () => {
  const execOf = (w: ReturnType<typeof world>) => (w.one("makeCommand").args[0] as CommandDeps).exec;

  test("exec: execFile without a shell, the timeout and a bounded buffer; a real exit code, stdout and stderr", async () => {
    const w = world({ env: {}, home: homedir() }); // the real execFile
    const exec = execOf(w);
    const argv = await exec(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.cwd(), ...process.argv.slice(1)])); process.stderr.write('e'); process.exit(3)", "$HOME", "a;b"], tmpdir(), 10_000);
    assert.deepEqual(argv, { code: 3, stdout: JSON.stringify([tmpdir(), "$HOME", "a;b"]), stderr: "e" });
    assert.deepEqual(await exec(process.execPath, ["-e", ""], tmpdir(), 10_000), { code: 0, stdout: "", stderr: "" });
  });

  test("exec never throws: a kill by the timeout, a spawn error and a synchronous throw are code null", async () => {
    const exec = execOf(world({ env: {}, home: homedir() }));
    const killed = await exec(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], tmpdir(), 100);
    assert.equal(killed.code, null);
    const missing = await exec("/nonexistent/sdlc-no-such-binary", [], tmpdir(), 1000);
    assert.equal(missing.code, null);
    assert.match(missing.stderr, /ENOENT/);
    const calls: unknown[][] = [];
    const throwing: ExecFileFn = (...a) => {
      calls.push(a);
      throw new TypeError("bad spawn");
    };
    const r = await execOf(world({ execFile: throwing }))("git", ["status"], "/repo", 15_000);
    assert.deepEqual(r, { code: null, stdout: "", stderr: "bad spawn" });
    const [file, args, options] = calls[0] as [string, string[], Record<string, unknown>];
    assert.deepEqual([file, args], ["git", ["status"]]);
    assert.equal(options.cwd, "/repo");
    assert.equal(options.timeout, 15_000);
    assert.equal(options.maxBuffer, EXEC_MAX_BUFFER);
    assert.ok(Number.isSafeInteger(EXEC_MAX_BUFFER) && EXEC_MAX_BUFFER > 0);
    assert.notEqual(options.shell, true);
    assert.equal(options.killSignal, "SIGKILL");
    const env = options.env as Record<string, string | undefined>;
    assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
    assert.equal(env.PATH, process.env.PATH);
  });

  test("exec: a child that ignores SIGTERM is still killed at the bound (code null, well before it would exit)", async () => {
    const exec = execOf(world({ env: {}, home: homedir() }));
    const t0 = Date.now();
    const r = await exec("sh", ["-c", "trap '' TERM; exec sleep 5"], tmpdir(), 300);
    assert.equal(r.code, null);
    assert.ok(Date.now() - t0 < 3000);
  });

  test("fetch is the global fetch; realpath, contextFacts and createLaunchDir the real ones; random 4 bytes and a uuid", async () => {
    const d = world({ env: {}, home: homedir() }).one("makeCommand").args[0] as CommandDeps;
    assert.equal(d.fetch, globalThis.fetch);
    assert.equal(await d.realpath(tmpdir()), realpathSync(tmpdir()));
    assert.equal(d.contextFacts, contextFacts);
    assert.equal(d.createLaunchDir, createLaunchDir);
    assert.equal(d.random.bytes(4).length, 4);
    assert.match(d.random.uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("tierNotice (F4): the audit of the tier records under the launch store's agent dir", async () => {
    const base = await mkdtemp(join(tmpdir(), "sdlc-act-tier-"));
    try {
      const d = world({ env: { PI_CODING_AGENT_DIR: base }, home: base }).one("makeCommand").args[0] as CommandDeps;
      assert.equal(await d.tierNotice(), null, "no launch directory yet");
      const levels = Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, 0]));
      const record = {
        version: 1, tier: "standard", design: "critical", floor: null,
        score: { tier: "standard", points: 0, undecided: false, levels, unmeasured: [] },
        askable: true, question: { recommended: "low", previous: "critical", direction: "lower", approved: true },
      };
      for (let i = 0; i < 10; i++) {
        await mkdir(join(base, "pi-sdlc", "launch", `n-${i}`), { recursive: true });
        await writeFile(join(base, "pi-sdlc", "launch", `n-${i}`, "tier.json"), JSON.stringify(record));
      }
      assert.match((await d.tierNotice()) ?? "", /^tier question: asked in 10 of the last 10 runs that could ask/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("removeLaunchDir: rm, recursive and forced (a missing dir is no error)", async () => {
    const d = world({ env: {}, home: homedir() }).one("makeCommand").args[0] as CommandDeps;
    const base = await mkdtemp(join(tmpdir(), "sdlc-act-"));
    try {
      const dir = join(base, "launch", "n-1");
      await mkdir(join(dir, "context"), { recursive: true });
      await writeFile(join(dir, "context", "1-a.md"), "a");
      await d.removeLaunchDir(dir);
      assert.equal(existsSync(dir), false);
      assert.equal(existsSync(join(base, "launch")), true);
      await d.removeLaunchDir(dir);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("the repository's check: a real one, with pi's environment; its output is for the owner alone", async () => {
    const box = gitSandbox("sdlc-act-suite-");
    try {
      const git = box.git();
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "init");
      const d = world({ env: { ...box.env, MARK: "from pi" }, home: box.home }).one("makeCommand").args[0] as CommandDeps;
      const dir = join(box.base, "launch");
      await mkdir(dir);
      const work = { repo: box.dir, dir, command: "echo $MARK; exit 1", head: git("rev-parse", "HEAD"), ms: 60_000 };
      assert.deepEqual(await d.runSuite(work, new AbortController().signal), { outcome: { kind: "red", why: "exited 1", output: "from pi" }, left: null });
    } finally {
      box.remove();
    }
    const w = world();
    await (w.one("makeCommand").args[0] as CommandDeps).writeOutput("/l/suite.txt", "x");
    assert.deepEqual(w.log.writes, ["/l/suite.txt"], "call.json's writer: 0600");
  });

  test("pi's end closes the command, also when nothing of a run is to be done", async () => {
    const w = world();
    const command = w.one<ReturnType<typeof makeCommand>>("makeCommand").result;
    const close = command.close;
    let closed = 0;
    command.close = async () => (closed++, close());
    await (w.log.on.find((h) => h.event === "session_shutdown")?.handler as (e: unknown) => unknown)({ type: "session_shutdown", reason: "quit" });
    assert.equal(closed, 1);
  });

  test("M6.28b: the store's production writer and reader: call.json 0600, and a second activate on the same agent dir passes the bound run (cold resume)", async () => {
    const base = await mkdtemp(join(tmpdir(), "sdlc-act-cold-"));
    try {
      const agent = join(base, "agent");
      const storeOf = () => {
        const s = seams();
        const pi = { on: () => undefined, registerCommand: () => undefined, registerEntryRenderer: () => undefined, appendEntry: () => undefined, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => undefined, sendUserMessage: () => undefined, sendMessage: () => undefined };
        activate(pi, { register: () => undefined, RunStore: class { async loadStatus() { return {}; } }, source: SOURCE, tui: fakeTui(), factories: s.factories, system: { env: { PI_CODING_AGENT_DIR: agent }, home: base } });
        return s.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result;
      };
      assert.equal((await createLaunchDir(agent, "n-1", [])).ok, true);
      const first = storeOf();
      assert.equal((await first.record(CALL)).ok, true);
      const file = join(agent, "pi-sdlc", "launch", "n-1", "call.json");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal((await first.consume(structuredClone(CALL.args), "r1")).status, "ok");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(dirname(file)).sort(), ["call.json", "context"], "no temp file left");
      const second = storeOf(); // a pi restart or a /resume reload: a new store, nothing in memory
      assert.deepEqual(await second.consume(structuredClone(CALL.args), "r1"), { status: "ok", version: VERSION, resumed: true });
      assert.equal((JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version, VERSION, "the build that began the run is in its record");
      assert.equal((await second.consume(structuredClone(CALL.args), "r2")).status, "reused");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("without system overrides: process.env, the home dir, and the agent dir from them", () => {
    const s = seams();
    const pi = { on: () => undefined, registerCommand: () => undefined, registerEntryRenderer: () => undefined, appendEntry: () => undefined, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => undefined, sendUserMessage: () => undefined, sendMessage: () => undefined };
    activate(pi, { register: () => undefined, RunStore: class { async loadStatus() { return {}; } }, source: SOURCE, tui: fakeTui(), factories: s.factories });
    const io = (s.one("makeCommand").args[0] as CommandDeps).io;
    assert.equal(io.env, process.env);
    assert.equal(io.home, homedir());
    assert.equal(s.one<ReturnType<typeof createLaunchStore>>("createLaunchStore").result.agentDir, agentDir(process.env, homedir()));
  });
});

describe("activate: the production default path (no factories override)", () => {
  test("registers the real factories' shapes: sdlcStep is the step hook, sdlcTurns the turn-budget hook, one guard, the command, the two renderers", () => {
    const log = { registered: [] as Record<string, Record<string, any>>[], on: [] as { event: string; handler: (e: unknown) => unknown }[], commands: [] as unknown[][], renderers: [] as unknown[][] };
    const pi = { on: (event: string, handler: (e: unknown) => unknown) => void log.on.push({ event, handler }), registerCommand: (...a: unknown[]) => void log.commands.push(a), registerEntryRenderer: (...a: unknown[]) => void log.renderers.push(a), appendEntry: () => undefined, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => undefined, sendUserMessage: () => undefined, sendMessage: () => undefined };
    activate(pi as never, { register: (r) => void log.registered.push(r as never), RunStore: class { async loadStatus() { return {}; } }, source: SOURCE, tui: fakeTui(), system: { env: {}, home: HOME } });
    const r = log.registered[0];
    assert.deepEqual(Object.keys(r.functions.sdlcHybrid).sort(), ["description", "input", "output", "run"]);
    const step = r.agentPreparationHooks.sdlcStep;
    assert.equal(typeof step.prepare, "function");
    assert.ok("optionsSchema" in step);
    const turns = r.agentSetupHooks.sdlcTurns;
    assert.equal(typeof turns.setup, "function");
    assert.equal("prepare" in turns, false);
    assert.equal("optionsSchema" in turns, false);
    assert.deepEqual(log.on.map((h) => h.event), ["tool_call", "session_start", "tool_result", "before_agent_start", "session_shutdown"]);
    assert.equal(log.on[0].handler({ toolName: "read", input: {} }), undefined);
    assert.equal(log.commands[0][0], COMMAND_NAME);
    assert.equal(typeof (log.commands[0][1] as { handler: unknown }).handler, "function");
    assert.deepEqual(log.renderers.map((r) => r[0]), [OVERVIEW_ENTRY, LAUNCH_ENTRY]);
    const line = (log.renderers[1][1] as (e: unknown, o: unknown, t: unknown) => { children: { children: { args: unknown[] }[] }[] })({ data: { task: "t", contextFiles: 0, nonce: "abcdefghij" } }, { expanded: false }, {});
    assert.match(String(line.children[1].children[0].args[0]), /^sdlc-hybrid ▸ t · .* · run code abcdefgh · pi-sdlc \?$/);
    // a runtime replacement (P6b: /resume reloads the extensions in the same process) activates again on a new pi: it registers again
    const again = { registered: [] as Record<string, Record<string, any>>[], on: [] as unknown[], commands: [] as unknown[], renderers: [] as unknown[] };
    const pi2 = { on: (...a: unknown[]) => void again.on.push(a), registerCommand: (...a: unknown[]) => void again.commands.push(a), registerEntryRenderer: (...a: unknown[]) => void again.renderers.push(a), appendEntry: () => undefined, getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => undefined, sendUserMessage: () => undefined, sendMessage: () => undefined };
    activate(pi2 as never, { register: (x) => void again.registered.push(x as never), RunStore: class { async loadStatus() { return {}; } }, source: SOURCE, tui: fakeTui(), system: { env: {}, home: HOME } });
    assert.deepEqual([again.registered.length, again.on.length, again.commands.length, again.renderers.length], [1, 5, 1, 2]);
    assert.notEqual(again.registered[0].agentSetupHooks.sdlcTurns, turns);
    assert.notEqual(again.registered[0].functions.sdlcHybrid, r.functions.sdlcHybrid);
    const box = (log.renderers[0][1] as (e: unknown, o: unknown, t: unknown) => { children: { constructor: { name: string } }[] })({ data: { path: "/o/overview.md", text: "# O" } }, { expanded: false }, {});
    assert.deepEqual(box.children.slice(1).map((c) => c.constructor.name), ["Text", "Markdown", "Markdown", "Text"]);
  });
});

describe("VERSION", () => {
  test("equals package.json's version (0.6.0)", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
    assert.equal(VERSION, pkg.version);
    assert.equal(VERSION, "0.6.0");
  });
});

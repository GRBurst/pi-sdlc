// `activate(pi, deps)` (spec §13): the extension's one wiring point, called by `index.ts` at load. It makes the shared
// state once: one `io` and, by config-io's rule, one agent dir, which the one launch store holds (the command and the
// workflow take their launch dirs from it: M2.5 review L5, M2.7 review L4); one `runs` map (the workflow fills it, G3
// and `quit.ts` read it); one budget-marks store and one contextTokens store (the setup hook writes them, the run's interpreter takes
// from them; M6.28); one store of the working runs' configurations (the workflow keeps each run's there, both hooks ask it);
// one record of the effects, asked by the workflow and registered beside it. Every call makes its own: pi
// activates again in each runtime instance (a `/resume` or a session switch reloads the extensions in the same process, P6b), so
// there is no process-global guard and no module-level state. Then it registers with pew (the functions `sdlcHybrid` and
// `sdlcEffect`, the preparation hook `sdlcStep`, the setup hook `sdlcTurns`) and with pi (one `tool_call` handler for G1–G3, one for the
// session's start (`owner-question.ts`), those for a tool's result, a turn's start and the session's end with a listener for
// pew's event (`quit.ts`), the command `/sdlc-hybrid`, and at load the overview's entry renderer, U15).
// The production I/O (fs, child_process, crypto, fetch, timers) is made here from defaults that a test replaces.
// Adapter: no pew, typebox, pi or pi-tui import; `index.ts` injects pew's `register` and `RunStore`, pi-tui's
// constructors and pi's markdown theme. `ActivatePi` is the structural part of pi's `ExtensionAPI` it touches.
import { execFile as nodeExecFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { env as processEnv } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { LAUNCH_ENTRY, LAUNCH_NAME } from "../core/launch.ts";
import { COMMAND_NAME, makeCommand } from "./command.ts";
import type { CommandContext, CommandPi, ExecResult, FactDeps, LaunchDeps } from "./command.ts";
import { agentDir, makeRunConfigs, message } from "./config-io.ts";
import type { IoDeps } from "./config-io.ts";
import { makeContextTokenEntries } from "./context-tokens.ts";
import { makeEffectRecord } from "./effect-record.ts";
import type { EffectRecord } from "./effect-record.ts";
import { makeToolCallGuard } from "./guards.ts";
import type { ToolCallEvent, ToolCallVerdict } from "./guards.ts";
import { makeSdlcStepHook } from "./hook.ts";
import type { SdlcStepHook } from "./hook.ts";
import { contextFacts, createLaunchDir } from "./launch-dir.ts";
import { writeCallFile } from "./launch-record.ts";
import { createLaunchStore } from "./launch-store.ts";
import { makeLaunchRenderer } from "./launch-view.ts";
import { makeOwnerQuestion } from "./owner-question.ts";
import type { SessionContext } from "./owner-question.ts";
import { OVERVIEW_ENTRY, makeOverviewRenderer } from "./overview-view.ts";
import type { TuiConstructors } from "./overview-view.ts";
import { RUN_STATE_EVENT, makeQuit } from "./quit.ts";
import { runSuiteCheck } from "./suite-check.ts";
import { readTierNotice } from "./tier-records.ts";
import { makeBudgetMarks, makeTurnBudgetHook } from "./turn-budget.ts";
import type { TurnBudgetHook } from "./turn-budget.ts";
import type { RunStoreClass } from "./usage.ts";
import { makeSdlcHybrid } from "./workflow.ts";

/** The registration's version: package.json's (`test/activate.test.ts` pins the two together). */
export const VERSION = "0.6.0";
export const HEADLINE = "pi-sdlc: the sdlc-hybrid workflow (design, owner approval, a reviewed TDD plan, test-first slices)";
/** A git call's output bound, stdout and stderr each: more kills the process, and its fact fails closed (code null). */
export const EXEC_MAX_BUFFER = 16 * 1024 * 1024;

/** The part of pi's `ExtensionAPI` activate touches (pi 1.10.0, docs/extensions.md). */
export interface ActivatePi extends CommandPi {
  on(event: "tool_call", handler: (event: ToolCallEvent) => ToolCallVerdict): void;
  on(event: "session_start", handler: (event: unknown, ctx: SessionContext) => void): void;
  on(event: "tool_result", handler: (event: { toolName: string }) => Promise<void> | undefined): void;
  on(event: "before_agent_start", handler: () => Promise<void>): void;
  on(event: "session_shutdown", handler: (event: { reason: string }, ctx: { ui: { notify(message: string): void } }) => Promise<void>): void;
  /** The bus between extensions; pew tells there how a run goes on. */
  events?: { on(channel: string, handler: (data: unknown) => void): unknown };
  registerCommand(name: string, options: { description: string; handler(args: string, ctx: CommandContext): Promise<void> }): void;
  registerEntryRenderer(customType: string, renderer: ReturnType<typeof makeOverviewRenderer>): void;
  appendEntry(customType: string, data: unknown): void;
  sendMessage(message: { customType: string; content: string; display: boolean }, options: { triggerTurn: boolean }): void;
}

/** What pew's `registerWorkflowExtension` gets (pew 6.4.0 `registry.ts:38`: an unknown key is `INVALID_METADATA`). */
export interface Registration {
  version: string;
  headline: string;
  source: string;
  functions: { sdlcHybrid: ReturnType<typeof makeSdlcHybrid>; sdlcEffect: EffectRecord["fn"] };
  agentPreparationHooks: { sdlcStep: SdlcStepHook };
  agentSetupHooks: { sdlcTurns: TurnBudgetHook };
}

/** node's `execFile` error: `code` is the exit code (a number), a spawn or buffer error's string code, or null after a signal. */
export interface ExecFileFailure {
  code?: unknown;
  killed?: boolean;
  signal?: unknown;
  message?: string;
}
export interface ExecFileOptions {
  cwd: string;
  timeout: number;
  maxBuffer: number;
  encoding: "utf8";
  shell: false;
  windowsHide: true;
  killSignal: "SIGKILL";
  env: Record<string, string | undefined>;
}
/** The structural part of node's `child_process.execFile` the command's `exec` uses. */
export type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: ExecFileFailure | null, stdout: string, stderr: string) => void,
) => unknown;

/** Production I/O; `defaultSystem()` is the real one. */
export interface ActivateSystem {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  readFile(path: string): Promise<string>;
  /** The launch store's writer of call.json: the whole file, mode 0600, by temp file and rename (`writeCallFile`). */
  writeFile(path: string, data: string): Promise<void>;
  realpath(path: string): Promise<string>;
  rm(path: string, options: { recursive: true; force: true }): Promise<void>;
  execFile: ExecFileFn;
  fetch: FactDeps["fetch"];
  random: LaunchDeps["random"];
  sleep(ms: number): Promise<void>;
}

/** The factories activate calls, each once (a test seam: a test wraps the real ones to see what each one got). */
export interface ActivateFactories {
  createLaunchStore: typeof createLaunchStore;
  makeBudgetMarks: typeof makeBudgetMarks;
  makeContextTokenEntries: typeof makeContextTokenEntries;
  makeCommand: typeof makeCommand;
  makeSdlcHybrid: typeof makeSdlcHybrid;
  makeToolCallGuard: typeof makeToolCallGuard;
  makeSdlcStepHook: typeof makeSdlcStepHook;
  makeTurnBudgetHook: typeof makeTurnBudgetHook;
  makeOverviewRenderer: typeof makeOverviewRenderer;
  makeLaunchRenderer: typeof makeLaunchRenderer;
}

export interface ActivateDeps {
  /** pew's `registerWorkflowExtension` (`pi-extensible-workflows/registry`). */
  register(registration: Registration): void;
  /** pew's `RunStore` (`pi-extensible-workflows/persistence`): the run's usage read and the overview's delivery probe. */
  RunStore: RunStoreClass;
  /** The registration's module URL: `index.ts`'s `import.meta.url`, never this file's (spec §13). */
  source: string;
  /** pi-tui's `Box`, `Text`, `Markdown` and pi's `getMarkdownTheme`, for the overview's entry renderer. */
  tui: TuiConstructors;
  /** Replaces single production deps; the rest stay `defaultSystem()`'s. */
  system?: Partial<ActivateSystem>;
  factories?: Partial<ActivateFactories>;
}

const FACTORIES: ActivateFactories = {
  createLaunchStore,
  makeBudgetMarks,
  makeContextTokenEntries,
  makeCommand,
  makeSdlcHybrid,
  makeToolCallGuard,
  makeSdlcStepHook,
  makeTurnBudgetHook,
  makeOverviewRenderer,
  makeLaunchRenderer,
};

export function defaultSystem(): ActivateSystem {
  return {
    env: processEnv,
    home: homedir(),
    readFile: (path) => readFile(path, "utf8"),
    writeFile: writeCallFile,
    realpath: (path) => realpath(path),
    rm: (path, options) => rm(path, options),
    execFile: nodeExecFile,
    fetch: globalThis.fetch,
    random: { bytes: (n) => randomBytes(n), uuid: () => randomUUID() },
    sleep: async (ms) => void (await delay(ms)),
  };
}

/** A finished `execFile` as the command's `ExecResult`: an exit code only for a process that exited by itself; a kill
 * (the timeout, a signal), a spawn error or an output over the bound is `code: null`, its reason in `stderr` when the
 * process wrote none. */
function execResult(error: ExecFileFailure | null, stdout: unknown, stderr: unknown): ExecResult {
  const out = typeof stdout === "string" ? stdout : "";
  const err = typeof stderr === "string" ? stderr : "";
  if (error === null) return { code: 0, stdout: out, stderr: err };
  const code = error.code;
  if (typeof code === "number" && error.killed !== true && (error.signal ?? null) === null) return { code, stdout: out, stderr: err };
  return { code: null, stdout: out, stderr: err !== "" ? err : String(error.message ?? code ?? "killed") };
}

/** The command's `exec`: `execFile` without a shell, killed (SIGKILL: a child that ignores TERM must not outlive the bound) after `timeoutMs`, output bounded, with `GIT_OPTIONAL_LOCKS=0` (a read-only `git status` takes no index.lock); it never throws. */
export function makeExec(execFile: ExecFileFn): FactDeps["exec"] {
  return (file, args, cwd, timeoutMs) =>
    new Promise<ExecResult>((done) => {
      const options: ExecFileOptions = { cwd, timeout: timeoutMs, maxBuffer: EXEC_MAX_BUFFER, encoding: "utf8", shell: false, windowsHide: true, killSignal: "SIGKILL", env: { ...processEnv, GIT_OPTIONAL_LOCKS: "0" } };
      try {
        execFile(file, [...args], options, (error, stdout, stderr) => done(execResult(error, stdout, stderr)));
      } catch (e) {
        done({ code: null, stdout: "", stderr: message(e) });
      }
    });
}

export function activate(pi: ActivatePi, deps: ActivateDeps): void {
  const sys: ActivateSystem = { ...defaultSystem(), ...deps.system };
  const make: ActivateFactories = { ...FACTORIES, ...deps.factories };
  const io: IoDeps = { env: sys.env, home: sys.home, readFile: sys.readFile };
  const launches = make.createLaunchStore({ agentDir: agentDir(io.env, io.home), version: VERSION, writeFile: sys.writeFile });
  const runs = new Map<string, string>();
  const budgetMarks = make.makeBudgetMarks();
  const contextTokens = make.makeContextTokenEntries();
  const configs = makeRunConfigs(io);
  const record = makeEffectRecord();
  const owner = makeOwnerQuestion();
  const quit = makeQuit({
    RunStore: deps.RunStore,
    runs,
    launches,
    tell: (content) => pi.sendMessage({ customType: LAUNCH_NAME, content, display: true }, { triggerTurn: false }),
    sleep: sys.sleep,
  });

  deps.register({
    version: VERSION,
    headline: HEADLINE,
    source: deps.source,
    functions: {
      sdlcHybrid: make.makeSdlcHybrid({
        version: VERSION,
        owner,
        io,
        configs,
        launches,
        runs,
        record,
        budgetMarks,
        contextTokens,
        RunStore: deps.RunStore,
        sleep: sys.sleep,
        during: quit.during,
        overview: { pi, readText: sys.readFile },
      }),
      sdlcEffect: record.fn,
    },
    agentPreparationHooks: { sdlcStep: make.makeSdlcStepHook(io, configs) },
    agentSetupHooks: { sdlcTurns: make.makeTurnBudgetHook({ budgetMarks, contextTokens, cfg: configs.of }) },
  });

  pi.on("tool_call", make.makeToolCallGuard({ store: launches, runs }));
  pi.on("session_start", (_event, ctx) => owner.started(ctx));
  pi.events?.on(RUN_STATE_EVENT, quit.stateChanged);
  pi.on("tool_result", (event) => (event.toolName === "workflow" ? quit.callEnded() : undefined));
  pi.on("before_agent_start", quit.callEnded);
  const command = make.makeCommand({
    pi,
    io,
    exec: makeExec(sys.execFile),
    fetch: sys.fetch,
    realpath: sys.realpath,
    contextFacts,
    version: VERSION,
    createLaunchDir,
    removeLaunchDir: (dir) => sys.rm(dir, { recursive: true, force: true }),
    runSuite: (work, stop) => runSuiteCheck(work, stop, sys.env),
    writeOutput: sys.writeFile,
    fail: (text) => {
      console.error(text);
      process.exitCode = 1;
    },
    launches,
    tierNotice: () => readTierNotice(launches.agentDir),
    random: sys.random,
  });
  pi.on("session_shutdown", async ({ reason }, ctx) => {
    const left = reason === "quit" ? undefined : quit.leave((text) => ctx.ui.notify(text));
    await Promise.all([quit.callEnded(), command.close(), left]);
  });
  pi.registerCommand(COMMAND_NAME, command);
  pi.registerEntryRenderer(OVERVIEW_ENTRY, make.makeOverviewRenderer(deps.tui));
  pi.registerEntryRenderer(LAUNCH_ENTRY, make.makeLaunchRenderer(deps.tui));
}

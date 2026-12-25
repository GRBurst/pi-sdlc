// The workflow function `sdlcHybrid` (spec §7 G2, §15): it checks the launch before any agent, then drives the core machine one
// effect at a time. Every effect but a `phase` goes through `run-effects.ts`: its outcome comes from the run's record or it runs
// live. A `runWave` is one entry of the record that names its slices, then `wave-runner.ts`, whose branches ask there too. The agent
// handles are the interpreter's, one map per invocation of this function: pew refuses a send on a handle after its invocation
// returned (`host-runtime.ts:384,428`), and a resumed one makes every handle again by name.
// Once a stop shows, by the run's signal or a `CANCELLED`, `run` rejects with `CANCELLED`: the machine gets no answer that shows it, and
// no further effect is asked for (`throwIfStopped`). pew stores what this function returns and replays it on a resume
// (`host-runtime.ts:428-430`), so the `failed` the core makes of a `CANCELLED` would be the end of an interrupted run. Between pew's
// mark and the signal's abort a stop does not show to `writeFiles` and `usage`, which are no pew calls: they still run, and a run that
// ends there stores its result, a true one. Nor to `ctx.phase`: it returns, and pew rejects when the function ends (`:420,429`).
// Adapter: no pew or typebox import; `WorkflowContext` is the structural part of pew's function context it touches
// (pi-extensible-workflows 6.4.0, `src/types.ts:243-246`).
import { join } from "node:path";
import { LAUNCH_NAME, sameCall } from "../core/launch.ts";
import { PHASES, createMachine } from "../core/machine.ts";
import type { Machine } from "../core/machine.ts";
import { aliasIsLocal } from "../core/routing.ts";
import { SCHEMAS } from "../core/schemas.ts";
import { initialFacts, resultOf } from "../core/state.ts";
import type { Advance, RunFacts } from "../core/state.ts";
import type { Effect, EffectResult, RunInput, RunWaveEffect, SdlcResult, WaveBranchOutcome } from "../core/types.ts";
import { loadConfig } from "./config-io.ts";
import type { IoDeps } from "./config-io.ts";
import type { ContextTokenEntries } from "./context-tokens.ts";
import { RecordError } from "./effect-record.ts";
import type { EffectRecord, Invoker } from "./effect-record.ts";
import { failure, makeInterpreter } from "./interpreter.ts";
import type { BudgetMarks, PewContext } from "./interpreter.ts";
import { createLaneScheduler } from "./lanes.ts";
import { launchDirPath } from "./launch-dir.ts";
import type { ConsumeResult, LaunchStore } from "./launch-store.ts";
import { makeShowOverview } from "./overview-view.ts";
import type { OverviewDelivery, ShowOverviewDeps } from "./overview-view.ts";
import { makePerform } from "./run-effects.ts";
import type { RunEffects } from "./run-effects.ts";
import { readUsage, usageEffectValue } from "./usage.ts";
import type { RunStoreClass } from "./usage.ts";
import { executeWave } from "./wave-runner.ts";

export interface WorktreeRef {
  readonly path: string;
  readonly branch: string;
}

export interface WorkflowContext extends PewContext, Invoker {
  readonly run: {
    readonly cwd: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly workflow: { readonly name: string };
    readonly args: unknown;
    readonly signal?: AbortSignal;
  };
  parallel(name: string, tasks: Record<string, () => Promise<WaveBranchOutcome>>): Promise<Record<string, WaveBranchOutcome>>;
  withWorktree(name: string, callback: (ref: WorktreeRef) => Promise<null>): Promise<unknown>;
}

export interface SdlcHybridDeps {
  /** The config, read per run (spec §14). */
  io: IoDeps;
  /** G2's store (M2.3); its `agentDir` is the one source of the run's launch dir (M2.5 review L5). */
  launches: Pick<LaunchStore, "consume" | "agentDir">;
  /** G3's runIds of this session's runs (spec §8): every run that passes the name check joins it. */
  runs: Set<string>;
  /** The record of the effects, whose function `activate` registers beside this one. */
  record: EffectRecord;
  budgetMarks: BudgetMarks;
  /** The setup hook's guardian contexts (M6.28), handed to the run's interpreter: the hook's own store (required: a run without
   * it could never see a guardian send live, and would fail every one at run time). */
  contextTokens: ContextTokenEntries;
  /** pew's RunStore class: the usage read and the overview's delivery probe (runtime-facts "RunStore"). */
  RunStore: RunStoreClass;
  sleep(ms: number): Promise<void>;
  /** The overview display (M2.2a, U15) without its probe; absent → a checkpoint's `view` is ignored. */
  overview?: Omit<ShowOverviewDeps, "delivery">;
  /** Test seams. */
  machine?: Machine;
  makeInterpreter?: typeof makeInterpreter;
}

const DESCRIPTION =
  "The pi-sdlc hybrid workflow: design, owner approval, a reviewed TDD plan, test-first slices in worktrees, a feature branch. Start it with /sdlc-hybrid.";
const NO_USAGE = "no usage: the run ended before any agent";
const G2_WHY: Record<Exclude<ConsumeResult["status"], "ok">, string> = {
  altered: "they differ from the recorded launch",
  reused: "the launch is bound to another run (a retry or a second launch)",
  unknown: "no pending launch has this nonce and no call.json binds it to this run",
  unpersisted: "the binding of the launch to this run could not be written to call.json, so a resume could not find it",
};
/** pew names a worktree's branch with `safePart(runId)` (`paths.ts:10`: every other character becomes `_`): the raw runId is pew's
 * only when it is one safe path segment, which the loop's namespace check relies on (M2.5 review L6). */
const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/;
const safeRunId = (runId: string): boolean => SAFE_RUN_ID.test(runId) && runId !== "." && runId !== "..";
const g2 = (why: string): string => `launch arguments altered or reused: ${why}; recovery = relaunch with /sdlc-hybrid`;

/** The end of a run that cannot go on from its record. The one place that decides it. */
const cannotGoOn = (run: RunFacts, err: RecordError): SdlcResult => ({ ...resultOf(run, "failed", err.message), usageError: "no usage: the run ended before it was read" });

export function makeSdlcHybrid(deps: SdlcHybridDeps) {
  const machine = deps.machine ?? createMachine(PHASES);
  const interpreterOf = deps.makeInterpreter ?? makeInterpreter;

  async function run(input: unknown, ctx: WorkflowContext): Promise<SdlcResult> {
    const refuse = (why: string): SdlcResult => ({
      ...resultOf(initialFacts(input as RunInput, false), "failed", why), warnings: [], usageError: NO_USAGE,
    });
    const { cwd, sessionId, runId, workflow, signal } = ctx.run;
    /** Throws `CANCELLED` once the run is stopped. Its signal shows that, or the answer `r`: pew marks a run and cancels its calls
     * before it aborts the signal (`host.ts:878-879,1613-1614`). The signal's own reason has no pew code. */
    const throwIfStopped = (r?: EffectResult): void => {
      const said = r !== undefined && !r.ok && r.code === "CANCELLED" ? r.message : undefined;
      if (said === undefined && !signal?.aborted) return;
      throw Object.assign(new Error(said ?? "Workflow cancelled"), { code: "CANCELLED" });
    };
    if (workflow.name !== LAUNCH_NAME) return refuse(g2(`this run is the workflow ${JSON.stringify(workflow.name)}, not ${LAUNCH_NAME}`));
    deps.runs.add(runId); // before consume: G3 blocks a retry of a run that G2 fails
    if (!safeRunId(runId)) return refuse(`the run id ${JSON.stringify(runId)} is not a single path segment of [A-Za-z0-9._-]+: pew's worktree branches would not carry it as it is`);
    if (!sameCall(input, ctx.run.args)) return refuse(g2("the function's input is not the run's args"));
    const verdict = await deps.launches.consume(input, runId);
    throwIfStopped();
    if (verdict.status !== "ok") {
      return refuse(g2(verdict.reason === undefined ? G2_WHY[verdict.status] : `${G2_WHY[verdict.status]}: ${verdict.reason}`));
    }
    const loaded = await loadConfig(deps.io);
    throwIfStopped();
    if (!loaded.ok) return refuse(`config: ${loaded.error}`);
    const cfg = loaded.value;
    const args = input as RunInput;

    const opened: RunEffects["opened"] = new Map();
    const delivery = async () => ((await new deps.RunStore(cwd, sessionId, runId).loadStatus()) as { delivery?: OverviewDelivery } | null)?.delivery;
    const interpreter = interpreterOf(ctx, {
      timeouts: cfg.timeouts,
      budgetMarks: deps.budgetMarks,
      contextTokens: deps.contextTokens,
      readUsage: async () => usageEffectValue(cfg, await readUsage({ RunStore: deps.RunStore, cwd, sessionId, runId, sleep: deps.sleep })),
      ...(deps.overview === undefined ? {} : { showOverview: makeShowOverview({ ...deps.overview, delivery }) }),
      dirs: {
        launch: () => launchDirPath(deps.launches.agentDir, args.nonce),
        archive: () => (cfg.artifacts.archiveDir === null ? "" : join(cfg.artifacts.archiveDir, `${args.slug}-${runId}`)),
        worktree: (name) => opened.get(name)?.path,
      },
      lanes: {
        scheduler: createLaneScheduler(cfg.workflows.hybrid.concurrency),
        laneOf: (alias) => (aliasIsLocal(cfg, alias) === true ? "local" : "cloud"), // an alias the config does not name: cloud
      },
    });

    const perform = makePerform(ctx, { record: deps.record, interpreter, opened });

    async function wave(e: RunWaveEffect): Promise<EffectResult> {
      // before a branch starts: other slices than the recorded ones would leave some of their entries unread, and pay for them again
      await deps.record.ask(ctx, e, () => Promise.resolve({ ok: true, value: null }));
      return executeWave(e, { ctx, perform, opened });
    }

    function execute(e: Effect): Promise<EffectResult> {
      if (e.kind === "phase") return interpreter.run(e, ctx);
      return e.kind === "runWave" ? wave(e) : perform(e);
    }

    let step: Advance = machine.start(args, cfg);
    try {
      while (step.effect !== null) {
        const r = await execute(step.effect);
        throwIfStopped(r);
        step = machine.advance(step.state, r, cfg);
      }
    } catch (err) {
      throwIfStopped(failure(err));
      if (err instanceof RecordError) return cannotGoOn(step.state.run, err);
      throw err;
    }
    return step.result;
  }

  return { description: DESCRIPTION, input: SCHEMAS.runInput, output: SCHEMAS.sdlcResult, run };
}

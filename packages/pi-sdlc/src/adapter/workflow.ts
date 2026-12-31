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
// A resumed run that another version began, that finds no usable configuration, or whose record has another step than it asks for, is
// its owner's to end (`owner-question.ts`): it asks before anything new runs, so that the version or the configuration that began the
// run can still go on with it.
// Adapter: no pew or typebox import; `WorkflowContext` is the structural part of pew's function context it touches
// (pi-extensible-workflows 6.4.0, `src/types.ts:243-246`).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { noConfig, otherStep, otherVersion } from "../core/cannot-continue.ts";
import type { Question } from "../core/cannot-continue.ts";
import { LAUNCH_NAME, sameCall } from "../core/launch.ts";
import { PHASES, createMachine, endFailed } from "../core/machine.ts";
import type { Machine } from "../core/machine.ts";
import { slugify } from "../core/plan.ts";
import { aliasIsLocal } from "../core/routing.ts";
import { SCHEMAS } from "../core/schemas.ts";
import { initialFacts, resultOf, sealed } from "../core/state.ts";
import type { Advance, RunFacts } from "../core/state.ts";
import type { Effect, EffectResult, RunInput, RunWaveEffect, SdlcResult, WaveBranchOutcome } from "../core/types.ts";
import { loadConfig } from "./config-io.ts";
import type { IoDeps, RunConfigs } from "./config-io.ts";
import type { ContextTokenEntries } from "./context-tokens.ts";
import { OtherStep, RecordError, keyOf } from "./effect-record.ts";
import type { EffectRecord, Invoker } from "./effect-record.ts";
import { failure, makeInterpreter } from "./interpreter.ts";
import type { BudgetMarks, PewContext } from "./interpreter.ts";
import { createLaneScheduler } from "./lanes.ts";
import { launchDirPath } from "./launch-dir.ts";
import type { ConsumeResult, LaunchStore } from "./launch-store.ts";
import type { AskingRun, OwnerQuestion } from "./owner-question.ts";
import { makeShowOverview } from "./overview-view.ts";
import type { OverviewDelivery, ShowOverviewDeps } from "./overview-view.ts";
import type { Quit } from "./quit.ts";
import { makePerform } from "./run-effects.ts";
import type { Perform, RunEffects } from "./run-effects.ts";
import { readUsage, usageEffectValue } from "./usage.ts";
import type { RunStoreClass } from "./usage.ts";
import { executeWave } from "./wave-runner.ts";

export interface WorktreeRef {
  readonly path: string;
  readonly branch: string;
}

export interface WorkflowContext extends PewContext, Invoker, Pick<AskingRun, "log"> {
  readonly run: {
    readonly cwd: string;
    readonly sessionId: string;
    readonly runId: string;
    readonly workflow: { readonly name: string };
    readonly args: unknown;
    readonly signal?: AbortSignal;
  };
  parallel<T extends WaveBranchOutcome | null>(name: string, tasks: Record<string, () => Promise<T>>): Promise<Record<string, T>>;
  withWorktree(name: string, callback: (ref: WorktreeRef) => Promise<null>): Promise<unknown>;
}

export interface SdlcHybridDeps {
  /** This build's version: a run that another one began is not gone on with. */
  version: string;
  /** Asks about a run that cannot go on. */
  owner: Pick<OwnerQuestion, "end">;
  /** The config, read per run (spec §14). */
  io: IoDeps;
  /** Where the hooks that prepare the run's agents find that config: the file may change while the run works. */
  configs: Pick<RunConfigs, "keep">;
  /** G2's store (M2.3); its `agentDir` is the one source of the run's launch dir (M2.5 review L5). */
  launches: Pick<LaunchStore, "consume" | "agentDir">;
  /** G3's runIds of this session's runs (spec §8), each with its slug: every run that passes the name check joins it. */
  runs: Map<string, string>;
  /** The record of the effects, whose function `activate` registers beside this one. */
  record: EffectRecord;
  budgetMarks: BudgetMarks;
  /** The setup hook's guardian contexts (M6.28), handed to the run's interpreter: the hook's own store (required: a run without
   * it could never see a guardian send live, and would fail every one at run time). */
  contextTokens: ContextTokenEntries;
  /** pew's RunStore class: the usage read and the overview's delivery probe (runtime-facts "RunStore"). */
  RunStore: RunStoreClass;
  sleep(ms: number): Promise<void>;
  /** Absent: the machine's clock. */
  now?(): number;
  /** Every effect runs in it, so that pi can wait for what does not end with the run; absent: nobody waits. */
  during?: Quit["during"];
  /** The overview display (M2.2a, U15) without its probe; absent → a checkpoint's `view` is ignored. */
  overview?: Omit<ShowOverviewDeps, "delivery">;
  /** Test seams. */
  machine?: Machine;
  makeInterpreter?: typeof makeInterpreter;
}

const DESCRIPTION =
  "The pi-sdlc hybrid workflow: design, owner approval, a reviewed TDD plan, test-first slices in worktrees, a feature branch. Start it with /sdlc-hybrid.";
const NO_USAGE = "no usage: the run ended before any agent";
const USAGE_UNREAD = "no usage: the run ended before it was read";
const G2_WHY: Record<Exclude<ConsumeResult["status"], "ok" | "foreign">, string> = {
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

/** The end of a run whose record cannot be written, or which asks what a resume could not answer. */
const cannotGoOn = (run: RunFacts, why: string): SdlcResult => sealed(run, { ...resultOf(run, "failed", why), usageError: USAGE_UNREAD });

export function makeSdlcHybrid(deps: SdlcHybridDeps) {
  const machine = deps.machine ?? createMachine(PHASES);
  const interpreterOf = deps.makeInterpreter ?? makeInterpreter;

  async function run(input: unknown, ctx: WorkflowContext): Promise<SdlcResult> {
    const refuse = (why: string): SdlcResult => {
      const facts = initialFacts(input as RunInput, false);
      return sealed(facts, { ...resultOf(facts, "failed", why), usageError: NO_USAGE });
    };
    const { cwd, sessionId, runId, workflow, signal } = ctx.run;
    /** Throws `CANCELLED` once the run is stopped. Its signal shows that, or the answer `r`: pew marks a run and cancels its calls
     * before it aborts the signal (`host.ts:878-879,1613-1614`). The signal's own reason has no pew code. */
    const throwIfStopped = (r?: EffectResult): void => {
      const said = r !== undefined && !r.ok && r.code === "CANCELLED" ? r.message : undefined;
      if (said === undefined && !signal?.aborted) return;
      throw Object.assign(new Error(said ?? "Workflow cancelled"), { code: "CANCELLED" });
    };
    if (workflow.name !== LAUNCH_NAME) return refuse(g2(`this run is the workflow ${JSON.stringify(workflow.name)}, not ${LAUNCH_NAME}`));
    deps.runs.set(runId, slugify((input as RunInput).slug)); // before consume: G3 blocks a retry of a run that G2 fails
    if (!safeRunId(runId)) return refuse(`the run id ${JSON.stringify(runId)} is not a single path segment of [A-Za-z0-9._-]+: pew's worktree branches would not carry it as it is`);
    if (!sameCall(input, ctx.run.args)) return refuse(g2("the function's input is not the run's args"));
    const verdict = await deps.launches.consume(input, runId);
    throwIfStopped();
    if (verdict.status !== "ok" && verdict.status !== "foreign") {
      return refuse(g2(verdict.reason === undefined ? G2_WHY[verdict.status] : `${G2_WHY[verdict.status]}: ${verdict.reason}`));
    }
    const args = input as RunInput;
    const named = { slug: slugify(args.slug), runId }; // it stands in commands, and nobody has compared these arguments with a foreign record
    /** The end of a run whose record nobody has read, once its owner wants it. */
    async function endUnread(question: Question): Promise<SdlcResult> {
      await deps.owner.end(ctx, question);
      return cannotGoOn(initialFacts(args, false), question.ended);
    }
    // a resumed run: a new one has just been bound with this build's version
    if (verdict.status === "foreign" || verdict.version !== deps.version) return endUnread(otherVersion({ ...named, begun: verdict.version, installed: deps.version }));
    const loaded = await loadConfig(deps.io);
    throwIfStopped();
    if (!loaded.ok) return verdict.resumed ? endUnread(noConfig({ ...named, version: deps.version, error: loaded.error })) : refuse(`config: ${loaded.error}`);
    const cfg = loaded.value;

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

    const ask = makePerform(ctx, { record: deps.record, interpreter, opened, clock: { now: deps.now ?? Date.now, sleep: deps.sleep } });
    const { during } = deps;
    const perform: Perform = during === undefined ? ask : (e, ready) => during(ctx.run, (opening) => ask(e, async () => {
      await ready?.();
      if (e.kind === "openWorktree") await opening();
    }));

    async function wave(e: RunWaveEffect): Promise<EffectResult> {
      await perform(e); // before a branch starts: other slices than the recorded ones would leave some of their entries unread, and pay for them again
      return executeWave(e, { ctx, perform, opened });
    }

    function execute(e: Effect): Promise<EffectResult> {
      if (e.kind === "phase") return interpreter.run(e, ctx);
      return e.kind === "runWave" ? wave(e) : perform(e);
    }

    /** An effect of a run that its owner has ended because its record has another step here: the entries that follow are other steps'
     * too. pew finds an entry by its place, so a shell gets a place that only the same shell can have had. */
    async function executeApart(e: Effect): Promise<EffectResult> {
      if (e.kind !== "shell") return interpreter.run(e, ctx);
      const place = `end-${createHash("sha256").update(JSON.stringify(keyOf(e))).digest("hex").slice(0, 16)}`;
      const outcomes: EffectResult[] = [];
      /** It never rejects: pew's `parallel` makes an `INTERNAL_ERROR` of a `CANCELLED` that is not its own, and a stop would end the run. */
      const shell = async (): Promise<null> => {
        outcomes.push(await deps.record.ask(ctx, e, (inner) => interpreter.run(e, inner)).then((answer) => answer.outcome, failure));
        return null;
      };
      try {
        await ctx.parallel(place, { shell });
        return outcomes[0];
      } catch (err) {
        return failure(err);
      }
    }

    let step: Advance = machine.start(args, cfg);
    async function drive(how: (e: Effect) => Promise<EffectResult>): Promise<SdlcResult> {
      while (step.effect !== null) {
        const r = await how(step.effect);
        throwIfStopped(r);
        step = machine.advance(step.state, r, cfg);
      }
      return step.result;
    }
    const forget = deps.configs.keep(runId, cfg);
    try {
      return await drive(execute);
    } catch (err) {
      throwIfStopped(failure(err));
      const { run: facts } = step.state;
      if (err instanceof OtherStep) {
        const question = otherStep({ ...named, version: deps.version, differs: err.differs, accepted: facts.slices.map((s) => s.id), prefix: cfg.featureBranchPrefix });
        await deps.owner.end(ctx, question);
        step = endFailed(step.state, question.ended, cfg);
        return await drive(executeApart); // `finally` waits for it
      }
      if (err instanceof RecordError) return cannotGoOn(facts, err.message);
      throw err;
    } finally {
      forget();
    }
  }

  return { description: DESCRIPTION, input: SCHEMAS.runInput, output: SCHEMAS.sdlcResult, run };
}

// The workflow function `sdlcHybrid` (spec §7 G2, §9 scope grouping, §15): it checks the launch before any agent, then
// drives the core machine one effect at a time through the interpreter. The loop owns the scopes: an effect naming the
// worktree `w` enters `ctx.withWorktree(w, cb)` and the loop stays inside `cb` until an effect names another value;
// `phase` and `evidence` run where the loop is; `checkpoint` and `usage` (outside only) end the entry first, as `null`
// does. It answers `openWorktree` itself with the callback's `{path, branch}` and binds the interpreter's directories,
// the usage read and the overview's delivery probe to this run. A scope is entered only after an `openWorktree` of this
// run was answered for it (pew would create any other name), and only at the path that answer recorded.
// A consult of the slices phase (spec §5.6, M6.29) needs nothing of its own here: the guardian's agent effects and the launch writes
// (the ledger, the proposals) name `worktree: null` and a checkpoint is outside-only, so each ends the slice's entry; the answer names
// the slice again and the re-entry finds the worktree at the path it was opened (pew reuses it, U6). The agent handles are the
// interpreter's, one map per invocation of this function: pew refuses a send on a handle after its invocation returned
// (`host-runtime.ts:384,428`) and a resumed invocation makes every handle again by name.
// A `runWave` runs outside every scope as `null` does (`wave-runner.ts`), its branches over the same interpreter, worktrees and
// prefix guard; it rejects only when the run was stopped.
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
import { PEW_BRANCH_ROOT } from "../core/phase-finalize.ts";
import { aliasIsLocal } from "../core/routing.ts";
import { SCHEMAS } from "../core/schemas.ts";
import { initialFacts, resultOf } from "../core/state.ts";
import type { Advance } from "../core/state.ts";
import type { Effect, EffectResult, RunInput, SdlcResult, WaveBranchOutcome } from "../core/types.ts";
import { loadConfig } from "./config-io.ts";
import type { IoDeps } from "./config-io.ts";
import type { ContextTokenEntries } from "./context-tokens.ts";
import { failure, makeInterpreter } from "./interpreter.ts";
import type { BudgetMarks, PewContext } from "./interpreter.ts";
import { createLaneScheduler } from "./lanes.ts";
import { launchDirPath } from "./launch-dir.ts";
import type { ConsumeResult, LaunchStore } from "./launch-store.ts";
import { makeShowOverview } from "./overview-view.ts";
import type { OverviewDelivery, ShowOverviewDeps } from "./overview-view.ts";
import { readUsage, usageEffectValue } from "./usage.ts";
import type { RunStoreClass } from "./usage.ts";
import { executeWave } from "./wave-runner.ts";

export interface WorktreeRef {
  readonly path: string;
  readonly branch: string;
}

export interface WorkflowContext extends PewContext {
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
const worktreeFailed = (message: string): EffectResult => ({ ok: false, code: "WORKTREE_FAILED", message });
const g2 = (why: string): string => `launch arguments altered or reused: ${why}; recovery = relaunch with /sdlc-hybrid`;

/** Where an effect runs: a scope name, `null` (outside every scope, the launch cwd) or `undefined` (scope-neutral). */
function placement(e: Effect): string | null | undefined {
  switch (e.kind) {
    case "phase":
    case "evidence":
      return undefined;
    case "checkpoint":
    case "usage":
    case "runWave":
      return null;
    default:
      return e.worktree;
  }
}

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

    const opened = new Map<string, string>(); // scope name → the path its openWorktree answered
    const delivery = async () => ((await new deps.RunStore(cwd, sessionId, runId).loadStatus()) as { delivery?: OverviewDelivery } | null)?.delivery;
    const interpret = interpreterOf(ctx, {
      timeouts: cfg.timeouts,
      budgetMarks: deps.budgetMarks,
      contextTokens: deps.contextTokens,
      readUsage: async () => usageEffectValue(cfg, await readUsage({ RunStore: deps.RunStore, cwd, sessionId, runId, sleep: deps.sleep })),
      ...(deps.overview === undefined ? {} : { showOverview: makeShowOverview({ ...deps.overview, delivery }) }),
      dirs: {
        launch: () => launchDirPath(deps.launches.agentDir, args.nonce),
        archive: () => (cfg.artifacts.archiveDir === null ? "" : join(cfg.artifacts.archiveDir, `${args.slug}-${runId}`)),
        worktree: (name) => opened.get(name),
      },
      lanes: {
        scheduler: createLaneScheduler(cfg.workflows.hybrid.concurrency),
        laneOf: (alias) => (aliasIsLocal(cfg, alias) === true ? "local" : "cloud"), // an alias the config does not name: cloud
      },
    });

    /** pew's answer, if its branch is this run's (U6: `pi-extensible-workflows/<runId>/<16 hex>`): finalize removes a
     * worktree with its recorded branch, so a branch outside the run's namespace is refused here, where the runId is known.
     * A refused worktree exists on disk but is named only in this message, never recorded: the core would remove it. */
    const prefix = `${PEW_BRANCH_ROOT}/${runId}/`;
    const openAnswer = (name: string, ref: WorktreeRef): EffectResult => {
      if (!ref.branch.startsWith(prefix) || ref.branch === prefix) {
        return worktreeFailed(`worktree ${name} at ${ref.path} is on ${ref.branch}, not a branch under ${prefix}`);
      }
      opened.set(name, ref.path);
      return { ok: true, value: { path: ref.path, branch: ref.branch } };
    };

    /** An effect that names `scope` (`placement`), answered inside its entry: `openWorktree` records the scope; any other
     * effect needs a scope that an `openWorktree` of this run answered (pew would create an unknown name, and nothing would
     * list or remove it). */
    const answerIn = (scope: string, ref: WorktreeRef, e: Effect): Promise<EffectResult> | EffectResult => {
      if (e.kind === "openWorktree") return openAnswer(scope, ref);
      return opened.has(scope) ? interpret(e) : notOpened(scope);
    };
    const notOpened = (scope: string): EffectResult => worktreeFailed(`the worktree ${scope} was not opened by this run: no openWorktree answered it`);

    let step: Advance = machine.start(args, cfg);
    /** Every answer reaches the machine here. */
    const advance = (r: EffectResult): void => {
      throwIfStopped(r);
      step = machine.advance(step.state, r, cfg);
    };
    while (step.effect !== null) {
      throwIfStopped(); // leaving a scope took time
      if (step.effect.kind === "runWave") {
        const answer = await executeWave(step.effect, { ctx, interpret, opened, openAnswer }).catch((err: unknown) => {
          throwIfStopped(failure(err));
          throw err;
        });
        advance(answer);
        continue;
      }
      const scope = placement(step.effect);
      if (typeof scope !== "string") {
        advance(await interpret(step.effect));
        continue;
      }
      if (step.effect.kind !== "openWorktree" && !opened.has(scope)) {
        advance(notOpened(scope)); // never enter it: pew would make a worktree and a branch
        continue;
      }
      let entered = false;
      try {
        await ctx.withWorktree(scope, async (ref) => {
          entered = true;
          throwIfStopped();
          const known = opened.get(scope);
          if (known !== undefined && known !== ref.path) {
            // a re-entry must find the worktree where it was opened: the writes go to the recorded path, the agents and shells run here
            advance(worktreeFailed(`the worktree ${scope} is at ${ref.path}, it was opened at ${known}`));
            return null;
          }
          for (let e = step.effect; e !== null && (placement(e) === scope || placement(e) === undefined); e = step.effect) {
            advance(placement(e) === undefined ? await interpret(e) : await answerIn(scope, ref, e));
          }
          return null;
        });
      } catch (err) {
        throwIfStopped(failure(err));
        if (entered) throw err;
        advance(failure(err)); // the scope could not be entered: the effect that named it fails
        continue;
      }
      if (!entered) advance(worktreeFailed(`withWorktree(${scope}) returned without entering its callback`));
    }
    throwIfStopped();
    return step.result;
  }

  return { description: DESCRIPTION, input: SCHEMAS.runInput, output: SCHEMAS.sdlcResult, run };
}

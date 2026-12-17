// Run state and the phase contract (spec §13, §14.3). The machine composes one module per phase;
// a phase owns its sub-state, exposes `start` and `advance` in the `Advance` shape and names its
// successor. State is plain data (no function, no class instance), so an adapter may copy it.
// Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { clip } from "./decode.ts";
import { roleAlias } from "./routing.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import type { Design, Effect, EffectResult, Role, RunInput, SdlcResult, Status, Step, TddPlan, Tier } from "./types.ts";

/** The phase modules of spec §13, in run order. */
export const PHASE_NAMES = ["design", "plan", "slices", "finalize"] as const;
export type PhaseName = (typeof PHASE_NAMES)[number];

/** `overview.md` as written to the launch dir: its absolute path and its text (kept for the
 * archive and the artifacts commit, spec §9). */
export interface Overview {
  readonly path: string;
  readonly text: string;
}

/** One slice's worktree, as the plan phase opened it (spec §9): the scope name that effects name in
 * their `worktree` field, and the `{path, branch}` that `openWorktree` answered. */
export interface SliceWorktree {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly branch: string;
}

/** The scope a slice's effects run in. */
export const sliceWorktreeName = (id: string): string => `slice-${id}`;

/** The suite baseline of spec §9: `skipped` without a `suiteCheck`, `green` when it passed at the launch HEAD. */
export type Baseline = "skipped" | "green";

/** An evidence the host answered `ok`: its label and the content it was asked to keep. */
export interface KeptEvidence {
  readonly label: string;
  readonly content: string;
}

/** A slice the slices phase accepted (spec §9, §14.3): the id of its commit, the non-test diff lines it
 * measured, whether a gate of step `audit` ran on the accepted attempt, how many attempts it took and
 * the physical model of the rung that ran the accepted one. */
export interface SliceOutcome {
  readonly id: string;
  readonly commit: string;
  readonly implLines: number;
  readonly audited: boolean;
  readonly attempts: number;
  readonly finalModel: string;
}

/** What every phase may read and add to: the run's facts, collected as the phases go. A phase
 * returns a copy with its additions; later phases add their own fields here. */
export interface RunFacts {
  readonly input: RunInput;
  /** The caller's HEAD when the run started (spec §9). */
  readonly launchHead: string | null;
  /** The directory of the launch `writeFiles` result; null until it was written. */
  readonly launchDir: string | null;
  readonly overview: Overview | null;
  readonly design: Design | null;
  /** The effective tier: `max(design.tier, floor)`, `critical` once C2 approved; null before the design. */
  readonly tier: Tier | null;
  readonly warnings: readonly string[];
  /** The evidence effects that succeeded, in order, with their content: the archive's source (spec §9)
   * and, by label, `SdlcResult.evidence`. Added only by `withEvidence`. */
  readonly evidence: readonly KeptEvidence[];
  /** The approved plan; null until the plan review passed. */
  readonly plan: TddPlan | null;
  /** The slice worktrees opened so far, in plan order (one per slice once the plan phase is done). */
  readonly worktrees: readonly SliceWorktree[];
  /** Null until the plan phase has run its baseline step. */
  readonly baseline: Baseline | null;
  /** The slices accepted so far, in plan order (the slices phase adds one per commit). */
  readonly slices: readonly SliceOutcome[];
}

export function initialFacts(input: RunInput): RunFacts {
  return {
    input, launchHead: null, launchDir: null, overview: null, design: null, tier: null, warnings: [], evidence: [],
    plan: null, worktrees: [], baseline: null, slices: [],
  };
}

/** The facts after an evidence effect answered `ok` (the label and content of that effect). */
export const withEvidence = (run: RunFacts, label: string, content: string): RunFacts => ({
  ...run,
  evidence: [...run.evidence, { label, content }],
});

/** What every phase after the design phase may rely on: the facts an approved design leaves, none of
 * them null (spec §3). */
export interface ApprovedDesign {
  readonly launchHead: string;
  readonly launchDir: string;
  readonly overview: Overview;
  readonly design: Design;
  /** The effective tier, `critical` once C2 approved. */
  readonly tier: Tier;
}

/** The one narrowing of the hand-over from the design phase: a later phase calls it in its `start`
 * and fails the run (never throws) on null, `<phase> phase: started without an approved design`. */
export function approvedDesign(run: RunFacts): ApprovedDesign | null {
  const { launchHead, launchDir, overview, design, tier } = run;
  if (launchHead === null || launchDir === null || overview === null || design === null || tier === null) return null;
  return { launchHead, launchDir, overview, design, tier };
}

/** What the slices phase may rely on: the approved design, and the plan with one opened worktree per
 * slice, in plan order, and the baseline decided (spec §9). */
export interface OpenedPlan extends ApprovedDesign {
  readonly plan: TddPlan;
  readonly worktrees: readonly SliceWorktree[];
  readonly baseline: Baseline;
}

/** The narrowing of the hand-over from the plan phase, as `approvedDesign` is the design phase's: null
 * unless the design is approved and every slice of the plan has its worktree, in order. */
export function openedPlan(run: RunFacts): OpenedPlan | null {
  const base = approvedDesign(run);
  const { plan, worktrees, baseline } = run;
  if (base === null || plan === null || baseline === null) return null;
  if (worktrees.length !== plan.slices.length || worktrees.some((w, i) => w.id !== plan.slices[i].id)) return null;
  return { ...base, plan, worktrees, baseline };
}

/** Set by the machine, never by a phase, once a phase has ended the run: the result, and whether the
 * usage read that must precede it (spec §11, §15) is still awaited. A state that has it is sealed:
 * advancing it gives the same result again. */
export interface Ended {
  readonly result: SdlcResult;
  readonly usagePending: boolean;
}

/** The machine's state: the current phase, the shared facts and the phase's own sub-state. */
export interface RunState<Sub = unknown> {
  readonly phase: PhaseName;
  readonly run: RunFacts;
  readonly sub: Sub;
  readonly end?: Ended;
}

/** The next effect to run; the adapter answers it with an `EffectResult` for `advance`. */
export interface Continue {
  state: RunState;
  effect: Effect;
  result: null;
}
/** The run is over. */
export interface Finished {
  state: RunState;
  effect: null;
  result: SdlcResult;
}
/** What `start` and `advance` of the machine return: spec §13's `{state, effect: Effect | null, result: SdlcResult | null}`
 * with exactly one of `effect` and `result` set. */
export type Advance = Continue | Finished;
/** A phase has no more effects: the machine starts its successor with `state.run`. Only a phase returns it. */
export interface Handover {
  state: RunState;
  effect: null;
  result: null;
}
export type PhaseAdvance = Advance | Handover;

/** A phase module (spec §13). `next` names its successor, null for the last phase. */
export interface Phase<Sub = unknown> {
  readonly next: PhaseName | null;
  /** The phase's first step; `run` holds what the earlier phases learned. */
  start(run: RunFacts, cfg: SdlcConfig): PhaseAdvance;
  advance(state: RunState<Sub>, result: EffectResult, cfg: SdlcConfig): PhaseAdvance;
}

export function proceed(state: RunState, effect: Effect): Continue {
  return { state, effect, result: null };
}

/** A step's agent effect in a fresh session outside every scope (spec §11 label
 * `<step>:-:<attempt>`): the alias `role` has at `tier`, the step's schema and retries. The config
 * names every fixed role (parseConfig), so a role without a model is a broken config, a RangeError,
 * not a run failure. */
export function freshAgent(cfg: SdlcConfig, role: Role, step: Step, tier: Tier, attempt: number, prompt: string): Effect {
  const model = roleAlias(cfg, role, tier);
  if (model === undefined) throw new RangeError(`config has no model for role ${role}`);
  return {
    kind: "agent",
    label: `${step}:-:${attempt}`,
    step,
    model,
    prompt,
    schema: stepSchema(step),
    worktree: null,
    session: null,
    retries: stepRetries(step),
  };
}

export function handOver(state: RunState): Handover {
  return { state, effect: null, result: null };
}

/** The result of a run with these facts: every field they know, the rest at its empty value (strict
 * JSON: no `undefined`). A later phase overrides what it knows more of. The slices accepted so far are
 * listed whatever the status (accepted work is never thrown away). A run that does not complete
 * leaves every worktree it opened in place and lists them (spec §9, §15); a completed run lists none
 * (finalize overrides the list with the worktrees it did not remove). */
export function resultOf(run: RunFacts, status: Status, message: string): SdlcResult {
  return {
    status,
    tier: run.tier,
    featureBranch: null,
    partialBranch: null,
    checks: [],
    slices: run.slices.map(({ id, attempts, finalModel, audited, implLines }) => ({ id, attempts, finalModel, audited, implLines })),
    worktrees: status === "completed" ? [] : run.worktrees.map(({ name, path, branch }) => ({ name, path, branch })),
    warnings: [...run.warnings],
    cleanup: null,
    usage: null,
    usageError: null,
    evidence: run.evidence.map((e) => e.label),
    archive: null,
    overview: run.overview === null ? null : run.overview.path,
    launchDir: run.launchDir,
    message,
  };
}

export function finish(state: RunState, status: Status, message: string): Finished {
  return { state, effect: null, result: resultOf(state.run, status, message) };
}

/** A run that fails because an effect it asked for failed (spec §15): `what` names the effect. The
 * adapter's message is clipped (the result is capped at 50 KiB, spec §11). */
export function failedEffect(state: RunState, what: string, r: Extract<EffectResult, { ok: false }>): Finished {
  return finish(state, "failed", `${what}: ${clip(`${r.code}: ${r.message}`)}`);
}

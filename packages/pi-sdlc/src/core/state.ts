// Run state and the phase contract (spec §13, §14.3). The machine composes one module per phase;
// a phase owns its sub-state, exposes `start` and `advance` in the `Advance` shape and names its
// successor. State is plain data (no function, no class instance), so an adapter may copy it.
// Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { clip } from "./decode.ts";
import { findingsNote, listedFindings, openFindings } from "./findings.ts";
import { firstGeneration } from "./guardian.ts";
import type { GuardianGen } from "./guardian.ts";
import { shiftCounts } from "./ledger.ts";
import type { TrackedFiles } from "./plan.ts";
import { roleAlias } from "./routing.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import { oneLine, utf8Bytes } from "./text.ts";
import type {
  CheckRecord, Design, Effect, EffectResult, LedgerEntry, LedgerEvent, Restart, Role, RunInput, SdlcResult, Slice, Status, Step, TddPlan, Tier, TierQuestion, TierScore,
} from "./types.ts";

/** The phase modules of spec §13, in run order. */
export const PHASE_NAMES = ["design", "plan", "slices", "adjust", "finalize"] as const;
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

/** The worktree the wavefront lands on: the scope it is opened as, and an id that no slice can have (`SLICE_ID`). */
export const INTEGRATION_WORKTREE_NAME = "integration";
export const INTEGRATION_WORKTREE_ID = "@integration";

/** The integration worktree and the commit its branch is at, which holds every slice accepted so far. */
export interface IntegrationTip {
  readonly worktree: SliceWorktree;
  readonly commit: string;
}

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
  readonly checks: readonly CheckRecord[];
}

/** The guardian's counters (spec §5.6): a `GuardianGen` (generation, sends, last context tokens) and the run's `consults`,
 * the number of guardian sends of the run (the limit's metric, M4). The rotation functions read the `GuardianGen` part and
 * keep `consults` (`nextGeneration` is generic). */
export interface GuardianFacts extends GuardianGen {
  readonly consults: number;
}

/** A proposal file the run wrote (spec §5.6 Owner channel): `name` is its path in the launch dir (`proposals/q<n>.md`,
 * `proposals/adjust.md`), `text` its content: the archive's source, as `KeptEvidence` is for the evidence. M6.21b–M6.23 own these values and may change them. */
export interface ProposalFile {
  readonly name: string;
  readonly text: string;
}

/** The review flags of one attempt's staged diff, as the slices phase counted them at its diff step (spec §11 Flags, X10): the
 * exact counts, the listed flags (`flagLines`, ≤ 4 KiB) and whether the attempt failed as `test_tamper` on them. Only an attempt
 * whose diff has a flag is kept. */
export interface AttemptFlags {
  readonly sliceId: string;
  readonly attempt: number;
  readonly hygiene: number;
  readonly tamper: number;
  readonly lines: readonly string[];
  readonly failed: boolean;
}

/** The partial branch, as far as the run knows (`partial-branch.ts`). */
export interface KeptBranch {
  /** The commits the run may have put it at last: one, or more after answers that did not tell whether git had done it; none: the run has
   * not made it. */
  readonly at: readonly string[];
  /** Why it is not known to hold every accepted slice, or was left beside the feature branch: a warning of the run's. Null: all is well. */
  readonly problem: string | null;
}

/** Where the adjust phase stands for the phases that hand over to each other (spec §5.6 Queue resolution): `null` before
 * an adjustment slice was opened, `"slice"` while the slices phase runs it (from index |planned|), `"assess"` once it
 * ended and its non-blocking questions wait for the assess-only consult. */
export type AdjustStage = "slice" | "assess";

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
  /** The effective tier: `max(design.tier, floor)` after the design phase, critical once C2 approved, then the plan-time decision (decideTier, the owner's answer); null before the design. */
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
  /** Null in a run whose waves all have one slice: then the slices' branches are stacked. Not in `worktrees`, whose order is the plan's. */
  readonly integration: IntegrationTip | null;
  /** The ids of the slices in the order they are built, one list per wave: packed once, when the slices phase starts (a ruling that extends
   * a slice does not change it), an adjustment slice as a wave of its own at the end. Null until then. */
  readonly schedule: readonly (readonly string[])[] | null;
  /** The `runWave`s dispatched so far, the next one's `waveIndex`: it never repeats in a run, so no session of a wave does. */
  readonly waves: number;
  /** The slices accepted so far, in the order of their acceptance, which need not be the plan's. */
  readonly slices: readonly SliceOutcome[];
  /** Every time a slice began again, in order, for the report; absent: none did. */
  readonly restarts?: readonly Restart[];
  /** Absent: no slice was accepted yet, or the branch was deleted. */
  readonly kept?: KeptBranch;
  /** The adapter ended the run while it replayed its record (`endFailed`): before that it may have accepted more slices than these facts
   * know, and have brought the partial branch to them, or have made the feature branch. */
  readonly behind?: true;
  /** v0.2.0 (spec §5.6, §14.3): every question of the run, one entry each, never removed (L1: a merged duplicate adds a source). */
  readonly ledger: readonly LedgerEntry[];
  /** The rotations and guardian failures, in arrival order, each with its consult number (L1). */
  readonly ledgerEvents: readonly LedgerEvent[];
  /** The plan-time tier score; null until the plan phase scored the planned files. */
  readonly score: TierScore | null;
  /** The owner's answer to the tier question; null when none was asked. */
  readonly tierQuestion: TierQuestion | null;
  /** The qids of the ledger entries that wait for the queue or the assess-only consult, in ledger order (a non-blocking
   * question enters the ledger at once and the queue at the same time; the consult takes them out). */
  readonly queue: readonly string[];
  /** The question ids issued so far (`q1`..`q<questions>`, spec §5.6): the only source of ids, never the ledger's length, so an
   * asked question that no consult entered (the round cap) keeps its id. 0 until the first question. */
  readonly questions: number;
  readonly guardian: GuardianFacts;
  /** The absolute path of the proposal the owner rejected (`SdlcResult.proposal`); null until then. */
  readonly proposal: string | null;
  /** The proposal files written so far, in order. */
  readonly proposals: readonly ProposalFile[];
  /** The repository's languages, by name, as the design phase read them (`languages:-:0`); [] until then. */
  readonly languages: readonly string[];
  /** The files that git tracked at the launch, of the same listing; null: it has not been read, or it failed. */
  readonly tracked: readonly string[] | null;
  /** Owned by M6.21b–M6.23: they may change the values of `AdjustStage` and the use of this field. */
  readonly adjust: AdjustStage | null;
  /** Where the ledger stands on disk (spec §5.6 Ledger, M7): the absolute path of `ledger.md` as the last ledger write answered
   * it; null before the first write and whenever the ledger changed after the last write that succeeded (the not-yet-written
   * marker: `normalise` and `enterAsked` set it when they add, every ledger write until its answer). A non-empty ledger with
   * null is one the end flush writes (`ledgerUnwritten`); `SdlcResult.ledger` reads it. */
  readonly ledgerFile: string | null;
  /** `guardian.enable` of the run's config, so that the result knows whether it has `shifts` (spec §14.3: null iff off). */
  readonly guardianOn: boolean;
  /** The attempts whose staged diff had a review flag, in the order the diff steps ran (the report's Flags section). */
  readonly flags: readonly AttemptFlags[];
}

export function initialFacts(input: RunInput, guardianOn: boolean): RunFacts {
  return {
    input, launchHead: null, launchDir: null, overview: null, design: null, tier: null, warnings: [], evidence: [],
    plan: null, worktrees: [], baseline: null, integration: null, schedule: null, waves: 0, slices: [],
    ledger: [], ledgerEvents: [], score: null, tierQuestion: null, queue: [], questions: 0, guardian: { ...firstGeneration(), consults: 0 }, proposal: null, proposals: [],
    languages: [], tracked: null, adjust: null, ledgerFile: null, guardianOn, flags: [],
  };
}

/** The run keeps a question whose ledger no write holds yet (spec §5.6, M7): the end flush writes it before the usage. */
/** Entries, or a tier question: what the ledger files hold. */
export const hasLedger = (run: RunFacts): boolean =>
  run.ledger.length > 0 || run.ledgerEvents.some((e) => e.event === "tier_question");

export const ledgerUnwritten = (run: RunFacts): boolean => hasLedger(run) && run.ledgerFile === null;

/** The id of the adjustment slice once one was opened (`run.adjust` set: the plan's last slice), else null. */
export const adjustmentSlice = (run: RunFacts): string | null => (run.adjust === null ? null : run.plan?.slices.at(-1)?.id ?? null);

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

/** What a plan's paths are held against (`validatePlan`): the files tracked at the launch and those of the `accepted` slices, whose work
 * the tree holds too, scope that a ruling added among them. */
export function trackedFiles(run: RunFacts, accepted: readonly Slice[] = []): TrackedFiles | null {
  if (run.tracked === null || run.launchHead === null) return null;
  const repo = run.input.repo === undefined ? "" : `${oneLine(run.input.repo)} `;
  return { at: `${repo}at ${run.launchHead.slice(0, 7)}`, paths: [...run.tracked, ...accepted.flatMap((s) => [...s.files, ...s.tests])] };
}

/** What the slices phase may rely on: the approved design, and the plan with one opened worktree per
 * slice, in plan order, and the baseline decided (spec §9). */
export interface OpenedPlan extends ApprovedDesign {
  readonly plan: TddPlan;
  readonly worktrees: readonly SliceWorktree[];
  readonly baseline: Baseline;
}

/** The narrowing of the hand-over from the plan phase, as `approvedDesign` is the design phase's: null
 * unless the design is approved and every slice of the plan has its worktree, in order. A worktree beyond
 * the plan's (an adjustment slice's that its moved HEAD kept out of the plan, spec §5.6 (6)) stays in
 * `run.worktrees` but is not the plan's. */
export function openedPlan(run: RunFacts): OpenedPlan | null {
  const base = approvedDesign(run);
  const { plan, baseline } = run;
  if (base === null || plan === null || baseline === null) return null;
  const worktrees = run.worktrees.slice(0, plan.slices.length);
  if (worktrees.length !== plan.slices.length || worktrees.some((w, i) => w.id !== plan.slices[i].id)) return null;
  return { ...base, plan, worktrees, baseline };
}

/** Every worktree the run opened and its result or its removal must name: the slices', then the integration's. */
export const runWorktrees = (run: RunFacts): readonly SliceWorktree[] => (run.integration === null ? run.worktrees : [...run.worktrees, run.integration.worktree]);

/** The worktree that holds all accepted slices: the integration's, else the last accepted slice's; null before the first one. */
export function tipWorktree(run: RunFacts): SliceWorktree | null {
  if (run.integration !== null) return run.integration.worktree;
  const last = run.slices.at(-1);
  return run.worktrees.find((w) => w.id === last?.id) ?? null;
}

/** The accepted slices in the plan's order; without a plan, or for a slice it does not name, in theirs, at the end. */
function inPlanOrder(run: RunFacts): SliceOutcome[] {
  const planned = run.plan?.slices.flatMap((p) => run.slices.filter((s) => s.id === p.id)) ?? [];
  return [...planned, ...run.slices.filter((s) => !planned.includes(s))];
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
  /** Set by the machine, never by a phase: the end flush's ledger write is awaited, then the `usage` it precedes (spec §5.6 M7). */
  readonly flush?: true;
  /** Set by the machine, never by a phase: the run's end, held while its partial branch's effect is awaited (`partial-branch.ts`). */
  readonly partial?: SdlcResult;
  /** Set by the machine, never by a phase: a slice was just accepted and the partial branch's effect is awaited; the phase then takes
   * `answer` in `before` again and goes on. */
  readonly accepted?: { readonly before: RunState; readonly answer: EffectResult };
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
  /** The slice the run stopped in and its attempt, for the label of the partial branch's effect; absent: no slice stopped it. */
  readonly stoppedAt?: { readonly id: string; readonly attempt: number };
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
 * `<step>:-:<attempt>`; the adjustment slice's planner and reviewer have the attempt `adj`, §5.6 (4), (5)): the alias `role` has at `tier`, the step's schema and retries, the language `guides` the caller
 * chose (copied: the effect owns its array), what it judges if that hangs on a setting. The config
 * names every fixed role (parseConfig), so a role without a model is a broken config, a RangeError,
 * not a run failure. */
export function freshAgent(
  cfg: SdlcConfig, role: Role, step: Step, tier: Tier, attempt: number | "adj", prompt: string, guides: readonly string[],
  subject?: string,
): Effect {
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
    guides: [...guides],
    ...(subject === undefined ? {} : { subject }),
  };
}

export function handOver(state: RunState): Handover {
  return { state, effect: null, result: null };
}

/** The result's size cap (spec §11, §14.3, RC §Q1): 96 KiB of JSON. Delivery cuts nothing, but pew sends a result whose
 * `result.json` (pretty-printed) is over 50 KiB not inline but as a descriptor with its `resultPath`
 * (`pew:host-delivery.ts:194-200`). */
export const RESULT_MAX_BYTES = 96 * 1024;

/** The bytes the warnings may take in the serialised result: 8 KiB. `warnings` is the one field the core does not bound
 * in count (a ruling's out-of-bound paths, a queue that was full, a decode warning: one clipped line each, 1 KiB at most),
 * so it gets a fixed share. What the other fields take in the largest runs (JSON bytes; 50 slices and the adjustment slice, ids of 24
 * bytes: `SLICE_ID`; four attempts each; `AC22`'s test builds a result with every row):
 *   slices      51 × 185            9435   (id 24, finalModel 64, two 9-digit counts, `checks` 12 bytes)
 *   records     51 × 351           17901   (in `checks`: `slice_gate` and `post_merge`; an accepted slice has passed both)
 *   worktrees   52 × 330           17160   (name 30, path 185, branch 77; kept: a run that does not complete, a removal that failed)
 *   message                         6144   (a finalize failure lists one clipped line per slice that failed)
 *   findings                       24576   (`FINDINGS_MAX_BYTES`, findings.ts; at most 30)
 *   their lines                     5120   (in the message: a line of counts, ten of at most 200 characters, where the others are)
 *   usage                           6656   (26 rows of 212 bytes and three totals; `usageError` ≤ 1024 excludes it)
 *   checks      51 × 203           10353   (commands of the plan of 200 bytes; nothing bounds them)
 *   evidence   255 × 51            13005   (one label per gate and attempt: a pre-review and four final reviews a slice)
 *   the paths, branches, the rest   3072   (status, tier, shifts, 5 paths of 300 bytes, 2 branches of 100)
 *                                 113422
 * and 113422 + 8192 = 121614 > 98304: so `sealed` cuts, findings first. A run of the default 8 slices fits. The bytes of a
 * warning are those of its JSON string (an escape costs its bytes: a control character 6) and a comma. The caller that
 * appends a warning to an ended result (the end flush) builds the list again with `capWarnings`. */
export const WARNINGS_MAX_BYTES = 8192;

/** Room for the last line `… <n> more warnings not shown` (about 40 bytes, a comma among them). */
const NOT_SHOWN_BYTES = 64;

/** The warnings within `max` bytes, in order: all of them when they fit, else the first ones that fit beside the last
 * line `… <n> more warnings not shown` (n counted; the first warning that does not fit and all after it are not shown). */
export function capWarnings(warnings: readonly string[], max = WARNINGS_MAX_BYTES): string[] {
  const cost = (w: string): number => utf8Bytes(JSON.stringify(w)) + 1;
  if (2 + warnings.reduce((n, w) => n + cost(w), 0) <= max) return [...warnings];
  const room = max - NOT_SHOWN_BYTES - 2;
  const kept: string[] = [];
  let used = 0;
  for (const w of warnings) {
    if (used + cost(w) > room) break;
    used += cost(w);
    kept.push(w);
  }
  const more = warnings.length - kept.length;
  return [...kept, `… ${more} more ${more === 1 ? "warning" : "warnings"} not shown`];
}

/** The run's warnings, the partial branch's first: the cap drops from the end. */
export const warningsOf = (run: RunFacts): readonly string[] => (typeof run.kept?.problem === "string" ? [run.kept.problem, ...run.warnings] : run.warnings);

/** The result of a run with these facts: every field they know, the rest at its empty value (strict
 * JSON: no `undefined`). A later phase overrides what it knows more of. The slices accepted so far are
 * listed whatever the status (accepted work is never thrown away). A run that does not complete
 * leaves every worktree it opened in place and lists them (spec §9, §15); a completed run lists none
 * (finalize overrides the list with the worktrees it did not remove). What the run gives out in the end is `sealed`. */
export function resultOf(run: RunFacts, status: Status, message: string): SdlcResult {
  return {
    status,
    tier: run.tier,
    featureBranch: null,
    partialBranch: null,
    checks: [],
    slices: inPlanOrder(run).map(({ id, attempts, finalModel, audited, implLines, checks }) => ({ id, attempts, finalModel, audited, implLines, checks: [...checks] })),
    worktrees: status === "completed" ? [] : runWorktrees(run).map(({ name, path, branch }) => ({ name, path, branch })),
    findings: listedFindings(openFindings(run)),
    warnings: capWarnings(warningsOf(run)),
    cleanup: null,
    usage: null,
    usageError: null,
    evidence: run.evidence.map((e) => e.label),
    archive: null,
    overview: run.overview === null ? null : run.overview.path,
    launchDir: run.launchDir,
    message,
    ledger: run.ledgerFile,
    proposal: run.proposal,
    shifts: run.guardianOn ? shiftCounts(run.ledger, { consults: run.guardian.consults, adjustment: adjustmentSlice(run) }) : null,
  };
}

/** The lists that go last when a result is too large, in this order, and what the message calls their items. */
const LEFT_OUT = [["checks", "checks"], ["evidence", "evidence labels"], ["worktrees", "worktrees"], ["slices", "slices"]] as const;

/** The result as the run gives it out, whatever its status: the one place that every end passes, once. The open findings follow the message.
 * It takes at most `RESULT_MAX_BYTES`: findings are left out from the end, then warnings, then the lists of `LEFT_OUT`, each only when all
 * before it is gone, and the message says what is missing. */
export function sealed(run: RunFacts, result: SdlcResult): SdlcResult {
  const all = openFindings(run);
  const told = (r: SdlcResult): SdlcResult => {
    const left = LEFT_OUT.flatMap(([key, name]) => (r[key].length === result[key].length ? [] : [`${result[key].length - r[key].length} of ${result[key].length} ${name}`]));
    const missing = left.length === 0 ? [] : [`Left out, for the result's size: ${left.join(", ")}.`];
    return { ...r, message: [r.message, ...findingsNote(all, r.findings.length, r.archive), ...missing].join("\n") };
  };
  const over = (r: SdlcResult): number => utf8Bytes(JSON.stringify(told(r))) - RESULT_MAX_BYTES;
  /** `r` with the longest beginning of the list at `key` that lets it fit, an empty one if none does. */
  const shorter = (r: SdlcResult, key: "findings" | (typeof LEFT_OUT)[number][0]): SdlcResult => {
    const first = (n: number): SdlcResult => ({ ...r, [key]: r[key].slice(0, n) });
    let [fits, not] = [0, r[key].length];
    while (fits + 1 < not) {
      const mid = Math.floor((fits + not) / 2);
      if (over(first(mid)) > 0) not = mid;
      else fits = mid;
    }
    return first(fits);
  };
  let out = result;
  if (over(out) > 0) out = shorter(out, "findings");
  if (over(out) > 0) out = { ...out, warnings: capWarnings(warningsOf(run), Math.max(0, utf8Bytes(JSON.stringify(out.warnings)) - over(out))) };
  for (const [key] of LEFT_OUT) if (over(out) > 0) out = shorter(out, key);
  return told(over(out) > 0 ? { ...out, message: clip(out.message) } : out);
}

export function finish(state: RunState, status: Status, message: string): Finished {
  return { state, effect: null, result: resultOf(state.run, status, message) };
}

/** A run that fails because an effect it asked for failed (spec §15): `what` names the effect. The
 * adapter's message is clipped (the result is capped at 96 KiB, spec §11). */
export function failedEffect(state: RunState, what: string, r: Extract<EffectResult, { ok: false }>): Finished {
  return finish(state, "failed", `${what}: ${clip(`${r.code}: ${r.message}`)}`);
}

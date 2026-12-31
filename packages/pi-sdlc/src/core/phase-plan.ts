// The plan phase (spec §3 phases 3 and 4, §5.3, §9, R2): the plan, its review, up to `planReviewRounds`
// rounds of both, then — only once a plan is approved — every slice's worktree opened in plan order
// with its HEAD checked against the launch HEAD, and the suite baseline in that of the slice built first (none when
// the launch has had the repository's own check green at that commit: repo-checks.ts). Between the plan and the
// first worktree it scores the planned files, settles the tier and writes the decision's record (F4). It ends by handing over to
// the slices phase, or ends the run: `plan_rejected` when the rounds are spent (an invalid plan counts
// as a failed round and is never reviewed), `failed` for a failed effect, a malformed result, a moved
// checkout or a red baseline (§15). Every step is one effect and one `advance`; the sub-state names the
// effect that is being awaited. The phase never reads usage and never seals its end: the machine does
// both for every phase. Pure: no node, pi or pew imports.
import { classifyCheck, userCheckCmd } from "./commands.ts";
import type { CheckVerdict } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { CLIP_BYTES, checkpointValue, clip, findingValue, isObj, planValue, reviewValue, shellValue, writeValue } from "./decode.ts";
import { applyCommand, applyRefs, applySurfaces, applyTree, commandShell, markUndecided, refsShell, scoreEvidence, scoreOf, scoreStart, surfacesShell, treeShell } from "./extract.ts";
import type { ScoreState } from "./extract.ts";
import { NO_FINDINGS, reviewBlocks, worstFirst } from "./gates.ts";
import { guidesFor } from "./languages.ts";
import { openEffect, openedWorktree, readHead } from "./open-slice.ts";
import { scheduleOf } from "./phase-slices.ts";
import { absentErrors, absentPaths, quotePath, validatePlan } from "./plan.ts";
import { findingLine, planPrompt, planReviewPrompt, planSubject } from "./prompts.ts";
import { lateRedHint, withLaunchSuite } from "./repo-checks.ts";
import { approvedDesign, failedEffect, finish, freshAgent, handOver, proceed, sliceWorktreeName, trackedFiles, withEvidence } from "./state.ts";
import type { Finished, Phase, PhaseAdvance, RunFacts, RunState, SliceWorktree } from "./state.ts";
import { checkTail } from "./signature.ts";
import { TIER_FILE, tierRecord } from "./tier-audit.ts";
import { decideTier, tierCheckpoint } from "./tier-question.ts";
import type { TierAsk } from "./tier-question.ts";
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { Effect, EffectResult, Finding, Review, TddPlan, Tier } from "./types.ts";

/** What a re-plan is told about the plan that failed: the plan and the findings that rejected it (a
 * reviewer's finding, or a `validatePlan` error). */
interface Rejected {
  plan: TddPlan;
  findings: (Finding | string)[];
}

/** Which effect the phase awaits. `index` is the position in the plan's slices (of a score read: in `scoring.commands` or the basenames); the approved plan is in
 * `run.plan` from the `plan_evidence` step on, and each worktree in `run.worktrees` once opened.
 * An evidence step keeps the `content` it asked the host to keep: `withEvidence` adds exactly that to
 * the facts once the host answered `ok`. `opened` is the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "phase" }
  | { step: "plan"; round: number; rejected: Rejected | null }
  | { step: "review"; round: number; plan: TddPlan; warnings: string[] }
  | { step: "invalid_evidence"; round: number; plan: TddPlan; errors: string[]; content: string }
  | { step: "review_evidence"; round: number; plan: TddPlan; warnings: string[]; blocked: boolean; findings: (Finding | string)[]; content: string }
  | { step: "plan_evidence"; content: string }
  | { step: "score_tree"; score: ScoreState }
  | { step: "score_surfaces"; score: ScoreState }
  | { step: "score_command"; index: number; score: ScoreState }
  | { step: "score_refs"; index: number; score: ScoreState }
  | { step: "score_evidence"; score: ScoreState; content: string }
  | { step: "tier_question"; recommended: Tier; previous: Tier; direction: "raise" | "lower" }
  | { step: "tier_record"; content: string }
  | { step: "open"; index: number }
  | { step: "head"; index: number }
  | { step: "baseline" }
  | { step: "opened" };

/** The evidence labels carry the round's own number (1-based): a round whose plan was invalid has
 * `plan-invalid-<n>` and no `plan-review-<n>`. */
const reviewLabel = (round: number): string => `plan-review-${round + 1}`;
const invalidLabel = (round: number): string => `plan-invalid-${round + 1}`;

const sliceName = (run: RunFacts, index: number): string => {
  const slice = run.plan?.slices[index];
  return slice === undefined ? `slice #${index + 1}` : sliceWorktreeName(slice.id);
};

/** How a failure names the effect that was awaited (spec §15). */
function what(run: RunFacts, sub: Sub): string {
  switch (sub.step) {
    case "phase": return "phase plan";
    case "plan": return "plan";
    case "review": return "plan review";
    case "invalid_evidence": return `evidence ${invalidLabel(sub.round)}`;
    case "review_evidence": return `evidence ${reviewLabel(sub.round)}`;
    case "plan_evidence": return "evidence plan";
    case "score_tree": return "score tree";
    case "score_surfaces": return "score surfaces";
    case "score_command": return `score command ${sub.index}`;
    case "score_refs": return `score refs ${sub.index}`;
    case "score_evidence": return "evidence score";
    case "tier_question": return "C3";
    case "tier_record": return "tier record";
    case "open": return `openWorktree ${sliceName(run, sub.index)}`;
    case "head": return `HEAD of ${sliceName(run, sub.index)}`;
    case "baseline": return "suiteCheck baseline";
    case "opened": return "plan phase";
  }
}

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "plan", run, sub });

const unexpected = (state: RunState<Sub>, expected: string): Finished =>
  finish(state, "failed", `${what(state.run, state.sub)}: unexpected result (${expected})`);

const lost = (state: RunState<Sub>, fact: string): Finished =>
  finish(state, "failed", `plan phase: the state has no ${fact}`);

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isPlan = (v: unknown): v is TddPlan => planValue(v) !== null;
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((w) => typeof w === "string");
const isFindings = (v: unknown): v is (Finding | string)[] =>
  Array.isArray(v) && v.every((f) => typeof f === "string" || findingValue(f) !== null);

const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isTier = (v: unknown): v is Tier => v === "low" || v === "standard" || v === "critical";
const RULES: readonly unknown[] = ["surface", "command", "fan_in", "tests"];
const isSubject = (v: unknown): boolean => isObj(v) && typeof v.path === "string" && isBool(v.stemTest) && isBool(v.relatedTest);
const isWitness = (v: unknown): boolean =>
  isObj(v) && RISK_SIGNAL_KINDS.some((k) => k === v.kind) && (v.level === 1 || v.level === 2) &&
  RULES.includes(v.rule) && typeof v.path === "string" && typeof v.detail === "string";
function isScoreState(v: unknown): v is ScoreState {
  return isObj(v) && isStrings(v.planned) && isStrings(v.tests) && isStrings(v.docs) && isStrings(v.basenames) && isStrings(v.remaining) &&
    Array.isArray(v.subjects) && v.subjects.every(isSubject) && Array.isArray(v.witnesses) && v.witnesses.every(isWitness) &&
    (v.undecided === null || typeof v.undecided === "string") && (v.manifestTracked === null || isBool(v.manifestTracked));
}

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (!isObj(x) || typeof x.step !== "string") return false;
  switch (x.step) {
    case "phase":
    case "baseline":
    case "opened":
      return true;
    case "plan":
      return isCount(x.round) && (x.rejected === null || (isObj(x.rejected) && isPlan(x.rejected.plan) && isFindings(x.rejected.findings)));
    case "review":
      return isCount(x.round) && isPlan(x.plan) && isStrings(x.warnings);
    case "invalid_evidence":
      return isCount(x.round) && isPlan(x.plan) && isStrings(x.errors) && typeof x.content === "string";
    case "review_evidence":
      return isCount(x.round) && isPlan(x.plan) && isStrings(x.warnings) && typeof x.blocked === "boolean" && isFindings(x.findings) && typeof x.content === "string";
    case "plan_evidence":
    case "tier_record":
      return typeof x.content === "string";
    case "score_tree":
    case "score_surfaces":
      return isScoreState(x.score);
    case "score_command":
    case "score_refs":
      return isCount(x.index) && isScoreState(x.score);
    case "score_evidence":
      return isScoreState(x.score) && typeof x.content === "string";
    case "tier_question":
      return isTier(x.recommended) && isTier(x.previous) && (x.direction === "raise" || x.direction === "lower");
    case "open":
    case "head":
      return isCount(x.index);
    default:
      return false;
  }
}

/** The plan and the review agents: the round is the attempt of §11's label; each carries the run's languages' guides for
 * its own step (spec §6). */
const planAgent = (run: RunFacts, cfg: SdlcConfig, tier: Tier, round: number, prompt: string) =>
  freshAgent(cfg, "plan", "plan", tier, round, prompt, guidesFor("plan", run.languages, cfg));
const reviewAgent = (run: RunFacts, cfg: SdlcConfig, tier: Tier, round: number, prompt: string, warnings: readonly string[]) =>
  freshAgent(cfg, "planReview", "plan_review", tier, round, prompt, guidesFor("plan_review", run.languages, cfg), planSubject(cfg, warnings));

/** The approved plan as the run's evidence keeps it: the plan, every check command (the reviewer's
 * prompt lists them too, and the report), and the size warnings (§5.3). */
function planEvidence(plan: TddPlan, warnings: readonly string[]): string {
  return [
    "# Plan",
    "",
    JSON.stringify(plan, null, 2),
    "",
    "## Check commands",
    ...plan.slices.map((s) => `- slice ${s.id}: ${s.check}`),
    `- suiteCheck: ${plan.suiteCheck ?? "none"}`,
    "",
    "## Size warnings",
    ...(warnings.length === 0 ? ["none"] : warnings.map((w) => `- ${w}`)),
    "",
  ].join("\n");
}

function start(run: RunFacts): PhaseAdvance {
  const state = at(run, { step: "phase" });
  if (approvedDesign(run) === null) return finish(state, "failed", "plan phase: started without an approved design");
  return proceed(state, { kind: "phase", name: "plan" });
}

/** Round `round`'s plan agent; from the second round on its prompt carries the rejected plan. */
function askPlan(run: RunFacts, cfg: SdlcConfig, round: number, rejected: Rejected | null): PhaseAdvance {
  const state = at(run, { step: "plan", round, rejected });
  const approved = approvedDesign(run);
  if (approved === null) return lost(state, "approved design");
  const prompt = planPrompt(run.input, approved.design, cfg, approved.tier, rejected ?? undefined);
  return proceed(state, planAgent(run, cfg, approved.tier, round, prompt));
}

const TOLD_PATHS = 5;

/** What the owner is told of the `paths` that do not exist `at` his repository: what he has to decide on comes first and is never cut. */
function absentNote(paths: readonly string[], at: string): string {
  const more = paths.length - TOLD_PATHS;
  const first = paths.slice(0, TOLD_PATHS).map((p) => quotePath(clip(p, 200))).join(", ");
  return (
    `The plan names files that do not exist in this repository (${at}): they may belong to another repository, and a run can change only the one it is started in. ` +
    "If so, start it there. If the plan is to make them here, say in the task that they are new.\n" +
    `The files: ${first}${more > 0 ? ` and ${more} more` : ""}\n\n`
  );
}

/** Round `round` failed with `findings`: another round, or the plan is rejected (R2); then its message is for the owner, who does not read
 * what the planner was told of paths that do not exist. */
function nextRound(state: RunState<Sub>, cfg: SdlcConfig, round: number, plan: TddPlan, findings: (Finding | string)[]): PhaseAdvance {
  const rounds = cfg.workflows.hybrid.planReviewRounds;
  if (round + 1 < rounds) return askPlan(state.run, cfg, round + 1, { plan, findings });
  const n = round + 1;
  const tracked = trackedFiles(state.run);
  const absent = [...new Set(absentPaths(plan, tracked).map((a) => a.path))];
  const forPlanner = new Set<Finding | string>(absentErrors(plan, tracked));
  const others = worstFirst(findings.filter((f) => !forPlanner.has(f))).map(findingLine).join("\n");
  return finish(
    state,
    "plan_rejected",
    (tracked === null || absent.length === 0 ? "" : absentNote(absent, tracked.at)) +
      `The plan was rejected in ${n} round${n === 1 ? "" : "s"} (planReviewRounds ${rounds}) at tier ${state.run.tier ?? "unknown"}; ` +
      "no worktree was opened. Relaunch with the feedback in the task, or in a handover file passed with --context." +
      (others === "" ? "" : ` Last findings:\n${clip(others)}`),
  );
}

/** Slice `index`'s worktree: opened in the slice's own scope (spec §9). */
function openSlice(run: RunFacts, index: number): PhaseAdvance {
  const slice = run.plan?.slices[index];
  if (slice === undefined) return lost(at(run, { step: "open", index }), `slice #${index + 1}`);
  return proceed(at(run, { step: "open", index }), openEffect(slice.id));
}

/** The score read whose turn it is: the manifest (straight after the tree), the command at a position, or the references. */
type ScoreTurn = "surfaces" | number | "refs";

/** The next score read from `turn` on, or the score evidence. The manifest is read once, each configured command run once. */
function nextScoreStep(run: RunFacts, cfg: SdlcConfig, head: string, score: ScoreState, turn: ScoreTurn): PhaseAdvance {
  const scoring = cfg.workflows.hybrid.scoring;
  if (turn === "surfaces" && score.manifestTracked && score.undecided === null) {
    return proceed(at(run, { step: "score_surfaces", score }), surfacesShell(head));
  }
  if (turn !== "refs" && score.undecided === null) {
    const index = turn === "surfaces" ? 0 : turn;
    const command = scoring.commands?.[index];
    if (command !== undefined) return proceed(at(run, { step: "score_command", index, score }), commandShell(command.cmd, index));
  }
  const b = score.remaining[0];
  if (b !== undefined && score.undecided === null) {
    const index = score.basenames.length - score.remaining.length;
    return proceed(at(run, { step: "score_refs", index, score }), refsShell(head, b, index));
  }
  const content = scoreEvidence(scoreOf(score, scoring), scoring);
  return proceed(at(run, { step: "score_evidence", score, content }), { kind: "evidence", label: "score", content });
}

/** How the score names the command at `index`: by its position when the config has none there. */
const commandName = (cfg: SdlcConfig, index: number): string => cfg.workflows.hybrid.scoring.commands?.[index]?.name ?? `#${index}`;

/** The score read that was awaited: a failed effect undecides the score (CANCELLED ends the run), a value that is no
 * shell result ends it. */
function scoreRead(state: RunState<Sub>, sub: Sub, r: EffectResult, cfg: SdlcConfig, head: string): PhaseAdvance | null {
  const { run } = state;
  const markers = cfg.review.testPathMarkers;
  const scoring = cfg.workflows.hybrid.scoring;
  if (sub.step !== "score_tree" && sub.step !== "score_surfaces" && sub.step !== "score_command" && sub.step !== "score_refs") return null;
  if (!r.ok) {
    if (r.code === "CANCELLED") return failedEffect(state, what(run, sub), r);
    const read = sub.step === "score_tree" ? "git ls-tree" : sub.step === "score_surfaces" ? ".pi-sdlc/surfaces.json"
      : sub.step === "score_command" ? `command ${commandName(cfg, sub.index)}` : `git grep ${sub.score.remaining[0] ?? ""}`;
    return nextScoreStep(run, cfg, head, markUndecided(sub.score, read, `${r.code}: ${r.message}`), "refs");
  }
  const out = shellValue(r.value);
  if (out === null) return unexpected(state, "a shell result");
  switch (sub.step) {
    case "score_tree": return nextScoreStep(run, cfg, head, applyTree(sub.score, out, markers), "surfaces");
    case "score_surfaces": return nextScoreStep(run, cfg, head, applySurfaces(sub.score, out), 0);
    case "score_command": return nextScoreStep(run, cfg, head, applyCommand(sub.score, out, commandName(cfg, sub.index)), sub.index + 1);
    case "score_refs": return nextScoreStep(run, cfg, head, applyRefs(sub.score, out, head, scoring, markers), "refs");
  }
}

/** The tier the run goes on with: kept, or put to the owner once (C3). */
function askTier(run: RunFacts, ask: TierAsk, cfg: SdlcConfig): PhaseAdvance {
  const state = at(run, { step: "tier_question", recommended: ask.recommended, previous: ask.previous, direction: ask.direction });
  if (run.score === null) return lost(state, "score");
  return proceed(state, { kind: "checkpoint", ...tierCheckpoint(ask, run.score, cfg.workflows.hybrid.scoring) });
}

/** F4: the record of the tier decision, `previous` the tier before it, written to the launch dir before the first worktree
 * opens; the next launch's audit reads it. */
function recordTier(run: RunFacts, previous: Tier): PhaseAdvance {
  const state = at(run, { step: "phase" });
  const approved = approvedDesign(run);
  if (approved === null) return lost(state, "approved design");
  if (run.tier === null) return lost(state, "tier");
  if (run.score === null) return lost(state, "score");
  const record = tierRecord({
    previous, floor: run.input.tierFloor, designTier: approved.design.tier, tier: run.tier, score: run.score, question: run.tierQuestion,
  });
  const content = JSON.stringify(record, null, 2);
  // the scoring alone may have decided the tier, with no question: the steps after this one are those of that tier
  return proceed(at(run, { step: "tier_record", content }), { kind: "writeFiles", target: "launch", worktree: null, files: { [TIER_FILE]: content }, subject: run.tier });
}

/** Whatever the record's write answers, the run goes on with its tier, a failure one warning; only a cancellation ends it. */
function afterRecord(state: RunState<Sub>, r: EffectResult): PhaseAdvance {
  if (!r.ok && r.code === "CANCELLED") return failedEffect(state, what(state.run, state.sub), r);
  const problem = !r.ok ? `${r.code}: ${r.message}` : writeValue(r.value) === null ? "INVALID_RESULT: not a writeFiles result" : null;
  const run = problem === null ? state.run : { ...state.run, warnings: [...state.run.warnings, clip(`tier record: ${problem}`)] };
  return openSlice(run, 0);
}

/** The worktree of the slice that is built first, whatever the plan's order: the suite may write into the tree it runs in, and a slice
 * built later starts with a merge into its own. Of a plan without a schedule, at which the slices phase stops, the first one listed. */
function firstBuilt(run: RunFacts, cfg: SdlcConfig): SliceWorktree | undefined {
  const packed = scheduleOf(run.plan?.slices ?? [], cfg);
  return packed.ok ? run.worktrees.find((w) => w.id === packed.value.waves[0]?.sliceIds[0]) : run.worktrees[0];
}

/** Every slice is open at the launch HEAD: the baseline, or the hand-over. */
function afterOpening(run: RunFacts, cfg: SdlcConfig): PhaseAdvance {
  const suite = run.plan?.suiteCheck ?? null;
  if (suite === null) return handOver(at({ ...run, baseline: "skipped" }, { step: "opened" }));
  const early = run.input.suite;
  if (early?.verdict === "green" && early.head === run.launchHead) return handOver(at({ ...run, baseline: "green" }, { step: "opened" }));
  const first = firstBuilt(run, cfg);
  const state = at(run, { step: "baseline" });
  if (first === undefined) return lost(state, "worktree for the first slice");
  try {
    const bounded = userCheckCmd(suite, cfg.timeouts.checkMs);
    return proceed(state, { kind: "shell", label: `baseline:${first.id}:0`, worktree: first.name, ...bounded });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(state, "failed", `${what(run, state.sub)}: ${clip(e.message)}`);
  }
}

/** The baseline's failure: the headline, the last kilobyte of the check's output, and `hint`. */
function baselineFailure(state: RunState<Sub>, headline: string, out: { stdout: string; stderr: string }, hint: string | null = null): Finished {
  const text = [out.stdout, out.stderr].filter((s) => s.trim() !== "").join("\n");
  const tail = checkTail(text, CLIP_BYTES).trimEnd();
  return finish(state, "failed", [headline, tail, hint].filter((s) => s !== null && s !== "").join("\n"));
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "plan phase: unknown sub-state");
  const { run } = state;
  const sub = unchecked;
  const approved = approvedDesign(run);
  if (sub.step === "score_tree" || sub.step === "score_surfaces" || sub.step === "score_command" || sub.step === "score_refs") {
    if (approved === null) return lost(state, "approved design");
    const read = scoreRead(state, sub, r, cfg, approved.launchHead);
    if (read !== null) return read;
  }
  // ahead of the exit for a failed effect: the record never ends a run
  if (sub.step === "tier_record") return afterRecord(state, r);
  if (!r.ok) return failedEffect(state, what(run, sub), r);
  switch (sub.step) {
    case "phase":
      return askPlan(run, cfg, 0, null);
    case "plan": {
      if (approved === null) return lost(state, "approved design");
      const answered = planValue(r.value);
      if (answered === null) return unexpected(state, "a TddPlan");
      const plan = withLaunchSuite(answered, run.input.suite);
      const tracked = trackedFiles(run);
      const verdict = validatePlan(plan, cfg, approved.tier, approved.design.requirements.map((q) => q.id), tracked);
      if (!verdict.ok) {
        const content = JSON.stringify({ round: sub.round + 1, plan, errors: verdict.errors }, null, 2);
        return proceed(
          at(run, { step: "invalid_evidence", round: sub.round, plan, errors: verdict.errors, content }),
          { kind: "evidence", label: invalidLabel(sub.round), content },
        );
      }
      const prompt = planReviewPrompt(run.input, approved.design, plan, verdict.warnings, cfg, tracked);
      return proceed(
        at(run, { step: "review", round: sub.round, plan, warnings: verdict.warnings }),
        reviewAgent(run, cfg, approved.tier, sub.round, prompt, verdict.warnings),
      );
    }
    case "invalid_evidence": {
      const next = withEvidence(run, invalidLabel(sub.round), sub.content);
      return nextRound(at(next, sub), cfg, sub.round, sub.plan, sub.errors);
    }
    case "review": {
      const review: Review | null = reviewValue(r.value);
      if (review === null) return unexpected(state, "a Review");
      const blocked = reviewBlocks(review);
      const findings = !blocked ? [] : review.findings.length > 0 ? review.findings : [NO_FINDINGS];
      // The review with the plan it judged: a rejected plan is kept nowhere else. A plan reviewer's questions are
      // ignored (R7, spec §14.3), so the evidence keeps the verdict and the findings only.
      const judged = { verdict: review.verdict, findings: review.findings };
      const content = JSON.stringify({ round: sub.round + 1, plan: sub.plan, sizeWarnings: sub.warnings, review: judged }, null, 2);
      const next = at(run, { step: "review_evidence", round: sub.round, plan: sub.plan, warnings: sub.warnings, blocked, findings, content });
      return proceed(next, { kind: "evidence", label: reviewLabel(sub.round), content });
    }
    case "review_evidence": {
      const next = withEvidence(run, reviewLabel(sub.round), sub.content);
      if (sub.blocked) return nextRound(at(next, sub), cfg, sub.round, sub.plan, sub.findings);
      const accepted: RunFacts = { ...next, plan: sub.plan, warnings: [...next.warnings, ...sub.warnings] };
      const content = planEvidence(sub.plan, sub.warnings);
      return proceed(at(accepted, { step: "plan_evidence", content }), { kind: "evidence", label: "plan", content });
    }
    case "plan_evidence": {
      if (run.plan === null) return lost(state, "plan");
      if (approved === null) return lost(state, "approved design");
      const score = scoreStart(run.plan, cfg.workflows.hybrid.scoring, cfg.review.testPathMarkers);
      return proceed(at(withEvidence(run, "plan", sub.content), { step: "score_tree", score }), treeShell(approved.launchHead));
    }
    case "score_tree":
    case "score_surfaces":
    case "score_command":
    case "score_refs":
      return unexpected(state, "a shell result");
    case "score_evidence": {
      if (approved === null) return lost(state, "approved design");
      if (run.tier === null) return lost(state, "tier");
      const score = scoreOf(sub.score, cfg.workflows.hybrid.scoring);
      const scored: RunFacts = { ...withEvidence(run, "score", sub.content), score };
      const decision = decideTier({ previous: run.tier, scored: score.tier, floor: run.input.tierFloor, designTier: approved.design.tier });
      if (decision.kind === "keep") return recordTier({ ...scored, tier: decision.tier }, run.tier);
      return askTier(scored, decision, cfg);
    }
    case "tier_question": {
      const answer = checkpointValue(r.value);
      if (answer === null) return unexpected(state, "an approval");
      const question = { recommended: sub.recommended, previous: sub.previous, direction: sub.direction, approved: answer.approved };
      const next: RunFacts = {
        ...run,
        tier: answer.approved ? sub.recommended : sub.previous,
        tierQuestion: question,
        ledgerEvents: [...run.ledgerEvents, { event: "tier_question", ...question }],
        warnings: answer.viewWarning === null ? run.warnings : [...run.warnings, clip(answer.viewWarning)],
      };
      return recordTier(next, sub.previous);
    }
    case "open": {
      const slice = run.plan?.slices[sub.index];
      if (run.plan === null) return lost(state, "plan");
      if (slice === undefined) return lost(state, `slice #${sub.index + 1}`);
      const opened = openedWorktree(run, slice.id, r.value);
      if (opened === null) return unexpected(state, "a worktree {path, branch}");
      return proceed(at(opened.run, { step: "head", index: sub.index }), opened.effect);
    }
    case "head": {
      const slice = run.plan?.slices[sub.index];
      if (run.plan === null) return lost(state, "plan");
      if (slice === undefined) return lost(state, `slice #${sub.index + 1}`);
      const opened = run.worktrees[sub.index];
      if (opened === undefined || opened.id !== slice.id) return lost(state, `worktree for slice ${slice.id}`);
      if (approved === null) return lost(state, "approved design");
      // A moved HEAD fails the run here (§9); the adjust phase's open of the adjustment slice runs no slice instead (H2).
      const read = readHead(opened.name, r.value, approved.launchHead);
      if (read.kind === "failed") return finish(state, "failed", read.message);
      if (read.kind === "moved") return finish(state, "failed", read.reason);
      return sub.index + 1 < run.plan.slices.length ? openSlice(run, sub.index + 1) : afterOpening(run, cfg);
    }
    case "baseline": {
      if (run.plan === null) return lost(state, "plan");
      const out = shellValue(r.value);
      if (out === null) return unexpected(state, "a shell result");
      let verdict: CheckVerdict;
      try {
        verdict = classifyCheck(out, cfg.timeouts.checkMs);
      } catch (e) {
        // Another config than the one that built the command: an adapter bug, still a failed run.
        if (!(e instanceof RangeError)) throw e;
        return finish(state, "failed", `${what(run, sub)}: ${clip(e.message)}`);
      }
      // a launch that named its check has the file
      const hint = run.input.suite === undefined && run.plan.suiteCheck !== null ? lateRedHint(run.plan.suiteCheck) : null;
      switch (verdict.outcome) {
        case "pass":
          return handOver(at({ ...run, baseline: "green" }, { step: "opened" }));
        case "fail":
          return baselineFailure(state, `suiteCheck red at launch HEAD (${exited(out.exitCode)})`, out, hint);
        case "timeout":
          return baselineFailure(state, `suiteCheck red at launch HEAD: ${verdict.detail}`, out, hint);
        case "error":
          return baselineFailure(state, `suiteCheck could not run at launch HEAD (exit ${out.exitCode})`, out);
        default:
          return verdict satisfies never;
      }
    }
    case "opened":
      return finish(state, "failed", "plan phase: advanced after its end");
  }
}

export const phasePlan: Phase<Sub> = { next: "slices", start, advance };

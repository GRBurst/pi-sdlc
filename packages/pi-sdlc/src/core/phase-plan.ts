// The plan phase (spec §3 phases 3 and 4, §5.3, §9, R2): the plan, its review, up to `planReviewRounds`
// rounds of both, then — only once a plan is approved — every slice's worktree opened in plan order
// with its HEAD checked against the launch HEAD, and the suite baseline. It ends by handing over to
// the slices phase, or ends the run: `plan_rejected` when the rounds are spent (an invalid plan counts
// as a failed round and is never reviewed), `failed` for a failed effect, a malformed result, a moved
// checkout or a red baseline (§15). Every step is one effect and one `advance`; the sub-state names the
// effect that is being awaited. The phase never reads usage and never seals its end: the machine does
// both for every phase. Pure: no node, pi or pew imports.
import { classifyCheck, gitCmd, userCheckCmd } from "./commands.ts";
import type { CheckVerdict } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { CLIP_BYTES, COMMIT_ID, clip, findingValue, isObj, planValue, reviewValue, shellValue, worktreeValue } from "./decode.ts";
import { reviewBlocks } from "./gates.ts";
import { validatePlan } from "./plan.ts";
import { findingLine, planPrompt, planReviewPrompt } from "./prompts.ts";
import { approvedDesign, failedEffect, finish, freshAgent, handOver, proceed, sliceWorktreeName, withEvidence } from "./state.ts";
import type { Finished, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import { checkTail } from "./signature.ts";
import { SEVERITIES } from "./types.ts";
import type { EffectResult, Finding, Review, TddPlan, Tier } from "./types.ts";

/** What a re-plan is told about the plan that failed: the plan and the findings that rejected it (a
 * reviewer's finding, or a `validatePlan` error). */
interface Rejected {
  plan: TddPlan;
  findings: (Finding | string)[];
}

/** Which effect the phase awaits. `index` is the position in the plan's slices; the approved plan is in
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
  | { step: "open"; index: number }
  | { step: "head"; index: number }
  | { step: "baseline" }
  | { step: "opened" };

/** The finding of a failing review that gave none: the re-plan prompt always says why. */
const NO_FINDINGS = "the plan review failed the plan without giving findings";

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
      return typeof x.content === "string";
    case "open":
    case "head":
      return isCount(x.index);
    default:
      return false;
  }
}

/** The plan and the review agents: the round is the attempt of §11's label. */
const planAgent = (cfg: SdlcConfig, tier: Tier, round: number, prompt: string) => freshAgent(cfg, "plan", "plan", tier, round, prompt);
const reviewAgent = (cfg: SdlcConfig, tier: Tier, round: number, prompt: string) =>
  freshAgent(cfg, "planReview", "plan_review", tier, round, prompt);

/** The findings blockers first, then major, then minor, each group in the given order (a validatePlan
 * error counts as a blocker): a message that is clipped from its end loses the least important. */
const worstFirst = (findings: readonly (Finding | string)[]): (Finding | string)[] =>
  [...findings].sort((a, b) => (typeof a === "string" ? 0 : SEVERITIES.indexOf(a.severity)) - (typeof b === "string" ? 0 : SEVERITIES.indexOf(b.severity)));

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
  return proceed(state, planAgent(cfg, approved.tier, round, prompt));
}

/** Round `round` failed with `findings`: another round, or the plan is rejected (R2). */
function nextRound(state: RunState<Sub>, cfg: SdlcConfig, round: number, plan: TddPlan, findings: (Finding | string)[]): PhaseAdvance {
  const rounds = cfg.workflows.hybrid.planReviewRounds;
  if (round + 1 < rounds) return askPlan(state.run, cfg, round + 1, { plan, findings });
  const n = round + 1;
  return finish(
    state,
    "plan_rejected",
    `The plan was rejected in ${n} round${n === 1 ? "" : "s"} (planReviewRounds ${rounds}) at tier ${state.run.tier ?? "unknown"}; ` +
      "no worktree was opened. Relaunch with the feedback in the task, or in a handover file passed with --context. " +
      `Last findings:\n${clip(worstFirst(findings).map(findingLine).join("\n"))}`,
  );
}

/** Slice `index`'s worktree: opened in the slice's own scope (spec §9). */
function openSlice(run: RunFacts, index: number): PhaseAdvance {
  const slice = run.plan?.slices[index];
  if (slice === undefined) return lost(at(run, { step: "open", index }), `slice #${index + 1}`);
  return proceed(at(run, { step: "open", index }), { kind: "openWorktree", worktree: sliceWorktreeName(slice.id) });
}

/** Every slice is open at the launch HEAD: the baseline, or the hand-over. */
function afterOpening(run: RunFacts, cfg: SdlcConfig): PhaseAdvance {
  const suite = run.plan?.suiteCheck ?? null;
  if (suite === null) return handOver(at({ ...run, baseline: "skipped" }, { step: "opened" }));
  const first = run.worktrees[0];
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

/** The baseline's failure: the headline and the last kilobyte of the check's output. */
function baselineFailure(state: RunState<Sub>, headline: string, out: { stdout: string; stderr: string }): Finished {
  const text = [out.stdout, out.stderr].filter((s) => s.trim() !== "").join("\n");
  const tail = checkTail(text, CLIP_BYTES).trimEnd();
  return finish(state, "failed", tail === "" ? headline : `${headline}\n${tail}`);
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "plan phase: unknown sub-state");
  const { run } = state;
  const sub = unchecked;
  if (!r.ok) return failedEffect(state, what(run, sub), r);
  const approved = approvedDesign(run);
  switch (sub.step) {
    case "phase":
      return askPlan(run, cfg, 0, null);
    case "plan": {
      if (approved === null) return lost(state, "approved design");
      const plan = planValue(r.value);
      if (plan === null) return unexpected(state, "a TddPlan");
      const verdict = validatePlan(plan, cfg, approved.tier);
      if (!verdict.ok) {
        const content = JSON.stringify({ round: sub.round + 1, plan, errors: verdict.errors }, null, 2);
        return proceed(
          at(run, { step: "invalid_evidence", round: sub.round, plan, errors: verdict.errors, content }),
          { kind: "evidence", label: invalidLabel(sub.round), content },
        );
      }
      const prompt = planReviewPrompt(run.input, approved.design, plan, verdict.warnings, cfg);
      return proceed(
        at(run, { step: "review", round: sub.round, plan, warnings: verdict.warnings }),
        reviewAgent(cfg, approved.tier, sub.round, prompt),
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
      // The review with the plan it judged: a rejected plan is kept nowhere else.
      const content = JSON.stringify({ round: sub.round + 1, plan: sub.plan, sizeWarnings: sub.warnings, review }, null, 2);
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
    case "plan_evidence":
      return run.plan === null ? lost(state, "plan") : openSlice(withEvidence(run, "plan", sub.content), 0);
    case "open": {
      const slice = run.plan?.slices[sub.index];
      if (run.plan === null) return lost(state, "plan");
      if (slice === undefined) return lost(state, `slice #${sub.index + 1}`);
      const opened = worktreeValue(r.value);
      if (opened === null) return unexpected(state, "a worktree {path, branch}");
      const name = sliceWorktreeName(slice.id);
      const next: RunFacts = { ...run, worktrees: [...run.worktrees, { id: slice.id, name, path: opened.path, branch: opened.branch }] };
      const cmd = gitCmd("git rev-parse HEAD");
      return proceed(at(next, { step: "head", index: sub.index }), {
        kind: "shell", label: `slice-head:${slice.id}:0`, worktree: name, ...cmd,
      });
    }
    case "head": {
      const slice = run.plan?.slices[sub.index];
      if (run.plan === null) return lost(state, "plan");
      if (slice === undefined) return lost(state, `slice #${sub.index + 1}`);
      const opened = run.worktrees[sub.index];
      if (opened === undefined || opened.id !== slice.id) return lost(state, `worktree for slice ${slice.id}`);
      if (approved === null) return lost(state, "approved design");
      const out = shellValue(r.value);
      if (out === null) return unexpected(state, "a shell result");
      const label = what(run, sub);
      if (out.exitCode !== 0) {
        const why = out.stderr.trim();
        return finish(state, "failed", `${label}: git rev-parse HEAD ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`);
      }
      const head = out.stdout.trim();
      if (!COMMIT_ID.test(head)) return unexpected(state, "a commit id");
      if (head !== approved.launchHead) {
        return finish(state, "failed",
          `the checkout changed during the run: ${opened.name} opened at ${head}, the run started at ${approved.launchHead}`);
      }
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
      switch (verdict.outcome) {
        case "pass":
          return handOver(at({ ...run, baseline: "green" }, { step: "opened" }));
        case "fail":
          return baselineFailure(state, `suiteCheck red at launch HEAD (${exited(out.exitCode)})`, out);
        case "timeout":
          return baselineFailure(state, `suiteCheck red at launch HEAD: ${verdict.detail}`, out);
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

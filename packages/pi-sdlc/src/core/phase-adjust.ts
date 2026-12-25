// The adjust phase (spec §3 row 7a, R0, §5.6 Queue resolution (1)–(8), Consult count and limit (b), Guardian failure, §9
// human_stop, H2, §15; plans M6.22, M6.23), between the slices and finalize. With the guardian off or an empty queue it hands
// over to finalize at once, with no effect of its own (no `phase adjust`). Else, after `phase adjust`, the queue consult
// (`consult.ts`, kind `queue`: the queued ids in ledger order, in batches of ≤ QUEUE_BATCH_MAX, each one counted send outside
// every scope, never refused by the limit; the ledger written and the evidence `guardian:queue:<b>` after each batch; a batch
// failing twice ends it, its items and every later batch's unassessed) disposes the queued questions. An adjustment the run
// may not take (`maxSlices`, `guardian.adjustment`) went to the backlog in the consult's decode, with its warning.
//
// Any owner-routed ruling of the batches that ruled (S3 whatever its disposition, an escalation, an S1/S2 that `humanAt`
// routes) → one proposal (`proposals/adjust.md`; the assess-only stage's `proposals/adjust-assess.md`) in the launch dir and
// one checkpoint named after it (`sdlc-adjust`, `sdlc-adjust-assess`), both outside every scope: Yes → the owner's items take
// their dispositions, decided by the owner, the ledger written; No → the owner's items `rejected`, the items disposed `adjustment` to the backlog (no adjustment
// slice runs), the ledger written, then the run ends `human_stop` with the partial branch of the accepted slices (the slices
// phase's `partialBranch`) and `run.proposal`.
//
// The adjustment slice (§5.6 (4)–(7)): the plan agent `plan:-:adj` plans exactly one slice, `validatePlan(planned ++ [new])`
// with the approved suiteCheck; one review round `plan_review:-:adj`; the evidence `plan:adjust`; an invalid or rejected plan
// runs no adjustment slice (its items to the backlog, a warning, the ledger written, finalize). Then `openWorktree slice-<id>`
// and its HEAD read (`open-slice.ts`, shared with the plan phase): `WORKTREE_FAILED` (pew refuses a dirty caller tree) or a
// HEAD other than the launch HEAD runs no adjustment slice either (H2: the warning `adjustment slice not opened: <reason>`,
// finalize of the planned slices; a moved-HEAD worktree stays in `run.worktrees`, never in `run.plan`, and finalize (4) removes
// it after the slices' or lists it); any other failure
// fails the run (§15). Opened, the slice joins `run.plan`, `run.adjust` becomes `"slice"` and the slices phase runs it from
// index |planned| (`startAt`, no second `phase slices`), whose end starts this phase again: `run.adjust` becomes `"assess"`, and
// the adjustment slice's own queued questions get the assess-only consult (kind `assess`, at once, no second `phase adjust`,
// never an adjustment), with the same owner channel; then finalize.
// Whenever the phase changed the ledger after the consult's last write, it writes it again before it goes on, hands over or
// stops. Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { beginConsult, isConsultState, stepConsult } from "./consult.ts";
import type { ConsultState, ConsultStep } from "./consult.ts";
import { LEDGER_WRITE_EXPECTED, checkpointValue, clip, isObj, isStr, isStrs, ledgerWritten, planValue, reviewValue, shellValue, writeValue } from "./decode.ts";
import { NO_FINDINGS, reviewBlocks, worstFirst } from "./gates.ts";
import { guidesFor } from "./languages.ts";
import { ledgerWrite } from "./ledger.ts";
import { openEffect, openedWorktree, readHead } from "./open-slice.ts";
import { afterPartial, partialBranch, startAt } from "./phase-slices.ts";
import { validatePlan } from "./plan.ts";
import { adjustCheckpoint, adjustName, adjustProposal } from "./proposal.ts";
import type { AdjustItem } from "./proposal.ts";
import { adjustmentPlanPrompt, adjustmentReviewPrompt, findingLine } from "./prompts.ts";
import type { AdjustmentFacts } from "./prompts.ts";
import { failedEffect, finish, freshAgent, handOver, openedPlan, proceed, sliceWorktreeName, tipWorktree, withEvidence } from "./state.ts";
import type { OpenedPlan, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import { DISPOSITION_KINDS } from "./types.ts";
import type { Adjustment, DispositionKind, EffectResult, LedgerEntry, Slice, TddPlan } from "./types.ts";

/** The proposal's name in the launch dir (spec §5.6 (3)); the assess-only stage's has its own, so that both are kept (§5.6 (8)). */
const proposalName = (run: RunFacts): string => (run.adjust === "assess" ? "proposals/adjust-assess.md" : "proposals/adjust.md");
const checkpointOf = (run: RunFacts): string => `adjust checkpoint ${adjustName(proposalName(run))}`;
/** The evidence of the adjustment slice's plan (spec §5.6 (5)). */
const EVIDENCE = "plan:adjust";

/** An owner-routed item of the queue consult: its id and the disposition that the owner's Yes makes its decision. */
interface OwnerItem {
  readonly qid: string;
  readonly disposition: DispositionKind;
}

/** What follows the phase's own ledger write: the hand-over to finalize, the adjustment slice's planner (after the owner's
 * Yes, M6.22 review L6), or the ordinary stop with its message. */
type AfterLedger =
  | { readonly next: "finalize" }
  | { readonly next: "plan"; readonly adjustment: Adjustment }
  | { readonly next: "stop"; readonly message: string };

/** Which effect the phase awaits: `phase adjust`, a step of the queue or assess-only consult, the proposal's write, the
 * owner's checkpoint, the adjustment slice's planner, its reviewer, its evidence (`plan`: planned ++ [new]; `why` ≠ null: no
 * adjustment slice runs, for that reason), its open and its HEAD read, the phase's own ledger write, the partial branch of a
 * stop; `done` is the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "phase" }
  | { step: "consult"; cs: ConsultState }
  | { step: "proposal"; owner: OwnerItem[]; adjustment: Adjustment | null; text: string }
  | { step: "checkpoint"; owner: OwnerItem[]; adjustment: Adjustment | null; path: string }
  | { step: "plan"; adjustment: Adjustment }
  | { step: "review"; adjustment: Adjustment; proposed: TddPlan; plan: TddPlan; warnings: string[] }
  | { step: "evidence"; adjustment: Adjustment; plan: TddPlan; why: string | null; warnings: string[]; content: string }
  | { step: "open"; adjustment: Adjustment; plan: TddPlan }
  | { step: "head"; adjustment: Adjustment; plan: TddPlan }
  | { step: "ledger"; then: AfterLedger }
  | { step: "partial"; message: string }
  | { step: "done" };

const isDisposition = (v: unknown): v is DispositionKind => DISPOSITION_KINDS.some((d) => d === v);
const isOwner = (x: unknown): boolean => Array.isArray(x) && x.length > 0 && x.every((o) => isObj(o) && isStr(o.qid) && isDisposition(o.disposition));
const isAdjusting = (x: unknown): boolean => isObj(x) && isStr(x.goal) && isStr(x.rationale) && isStrs(x.ids);
const isAdjustment = (x: unknown): boolean => x === null || isAdjusting(x);
const isPlan = (x: unknown): x is TddPlan => planValue(x) !== null;
/** A plan with the adjustment slice last: planned ++ [new]. */
const isMerged = (x: unknown): boolean => isPlan(x) && x.slices.length > 0;
const isAfterLedger = (x: unknown, planning: boolean): boolean =>
  isObj(x) && (x.next === "finalize" || (x.next === "plan" && planning && isAdjusting(x.adjustment)) || (x.next === "stop" && isStr(x.message)));

/** A sub-state of this phase, as far as `advance` reads it (an adapter may hand back a copy), of the stage `run` is in: the
 * queue stage (`run.adjust` null) is the only one that may carry or plan an adjustment; once the adjustment slice ran, the
 * assess-only consult's (`assess`) states carry none, and it plans no second slice (spec §5.6 (8)). */
function isSub(x: unknown, run: RunFacts): x is Sub {
  if (!isObj(x) || !isStr(x.step)) return false;
  const assess = run.adjust === "assess";
  const planning = run.adjust === null;
  const adjustmentOk = (a: unknown): boolean => (planning ? isAdjustment(a) : a === null);
  switch (x.step) {
    case "phase":
    case "done":
      return true;
    case "consult":
      return isConsultState(x.cs, assess ? "assess" : "queue") && (!assess || x.cs.adjustment === null);
    case "proposal":
      return isOwner(x.owner) && adjustmentOk(x.adjustment) && isStr(x.text);
    case "checkpoint":
      return isOwner(x.owner) && adjustmentOk(x.adjustment) && isStr(x.path);
    case "plan":
      return planning && isAdjusting(x.adjustment);
    case "review":
      return planning && isAdjusting(x.adjustment) && isPlan(x.proposed) && isMerged(x.plan) && isStrs(x.warnings);
    case "evidence":
      return planning && isAdjusting(x.adjustment) && isMerged(x.plan) && (x.why === null || isStr(x.why)) && isStrs(x.warnings) && isStr(x.content);
    case "open":
    case "head":
      return planning && isAdjusting(x.adjustment) && isMerged(x.plan);
    case "ledger":
      return isAfterLedger(x.then, planning);
    case "partial":
      return isStr(x.message);
    default:
      return false;
  }
}

const at = <S>(run: RunFacts, sub: S): RunState<S> => ({ phase: "adjust", run, sub });
const detail = (r: Extract<EffectResult, { ok: false }>): string => clip(`${r.code}: ${r.message}`);
const lost = (state: RunState<Sub>, fact: string): PhaseAdvance => finish(state, "failed", `adjust phase: the state has no ${fact}`);

/** Spec §5.6 (1): the guardian off or an empty queue → finalize, no effect; else `phase adjust`. After the adjustment slice
 * (§5.6 (8)): the stage `assess`, and its queued questions → the assess-only consult at once (no second `phase adjust`), none →
 * finalize. A third start is a fault. */
function start(run: RunFacts, cfg: SdlcConfig): PhaseAdvance {
  if (run.adjust === "assess") return finish(at(run, { step: "phase" }), "failed", "adjust phase: started after the adjustment slice's assess-only stage");
  if (run.adjust === "slice") {
    const assess: RunFacts = { ...run, adjust: "assess" };
    if (assess.queue.length === 0) return handOver(at(assess, { step: "done" }));
    return consulting(at(assess, { step: "phase" }), cfg, beginConsult(assess, cfg, "assess"));
  }
  if (!cfg.workflows.hybrid.guardian.enable || run.queue.length === 0) return handOver(at(run, { step: "done" }));
  const state = at(run, { step: "phase" });
  if (openedPlan(run) === null) return finish(state, "failed", "adjust phase: started without an opened plan");
  return proceed(state, { kind: "phase", name: "adjust" });
}

/** A step of the queue or assess-only consult: its next effect (outside every scope), its end with the batches' items, or its
 * failure. Such a consult never stops (that is a blocking consult's); were it to, the stop would be this phase's ordinary one. */
function consulting(state: RunState<Sub>, cfg: SdlcConfig, s: ConsultStep): PhaseAdvance {
  switch (s.kind) {
    case "effect":
      return proceed(at(s.run, { step: "consult", cs: s.cs }), s.effect);
    case "done": {
      const kind = s.run.adjust === "assess" ? "assess-only" : "queue";
      if (s.outcome.kind !== "resolved") return finish(at(s.run, state.sub), "failed", `guardian ${kind} consult: unexpected outcome ${s.outcome.kind}`);
      return resolved(s.run, cfg, s.outcome.items, s.outcome.adjustment);
    }
    case "stop":
      return stop(at(s.run, state.sub), cfg, s.message);
    case "failed":
      return finish(at(s.run, state.sub), "failed", s.message);
  }
}

/** Spec §5.6 (3): the owner-routed items of the batches that ruled (also when a later batch failed twice: their dispositions
 * stand only with the owner's Yes) go to the owner in one proposal; none → the adjustment step. */
function resolved(run: RunFacts, cfg: SdlcConfig, items: readonly AdjustItem[], adjustment: Adjustment | null): PhaseAdvance {
  const owner = items.filter((i) => i.route === "owner").map((i): OwnerItem => ({ qid: i.qid, disposition: i.disposition }));
  if (owner.length === 0) return adjusting(run, cfg, adjustment, false);
  const unassessed = run.ledger.filter((e) => e.route === "queue" && e.decision === "unassessed").map((e) => e.qid);
  const text = adjustProposal({ run: run.input.slug, items, adjustment, cfg, unassessed });
  return proceed(at(run, { step: "proposal", owner, adjustment, text }), { kind: "writeFiles", target: "launch", worktree: null, files: { [proposalName(run)]: text } });
}

/** The proposal written: its absolute path from the launch dir's answer, then the checkpoint `sdlc-adjust` (C1's caps). */
function proposed(state: RunState<Sub>, sub: Extract<Sub, { step: "proposal" }>, r: EffectResult): PhaseAdvance {
  const what = "adjust proposal write";
  if (!r.ok) return failedEffect(state, what, r);
  const name = proposalName(state.run);
  const written = writeValue(r.value);
  const path = written === null ? "" : `${written.dir.replace(/\/+$/, "")}/${name}`;
  const named = written === null ? [] : written.files.filter((f) => f.endsWith(`/${name}`));
  if (named.length !== 1 || named[0] !== path) {
    return finish(state, "failed", `${what}: unexpected result (the absolute path of ${name} in the launch dir)`);
  }
  const run: RunFacts = { ...state.run, proposals: [...state.run.proposals, { name, text: sub.text }] };
  const next = { step: "checkpoint" as const, owner: sub.owner, adjustment: sub.adjustment, path };
  try {
    return proceed(at(run, next), { kind: "checkpoint", ...adjustCheckpoint(sub.owner.length, path, sub.text) });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(at(run, next), "failed", `${checkpointOf(run)}: ${clip(e.message)}`);
  }
}

/** The owner's answer (spec §5.6 (3), Owner channel): Yes → the owner's items take their dispositions; No → they are `rejected`,
 * the adjustment's items go to the backlog, the ledger written, then the stop naming the proposal (`run.proposal`). */
function decided(state: RunState<Sub>, cfg: SdlcConfig, sub: Extract<Sub, { step: "checkpoint" }>, r: EffectResult): PhaseAdvance {
  if (!r.ok) return failedEffect(state, checkpointOf(state.run), r);
  const d = checkpointValue(r.value);
  if (d === null) return finish(state, "failed", `${checkpointOf(state.run)}: unexpected result (an approval)`);
  const run: RunFacts = d.viewWarning === null ? state.run : { ...state.run, warnings: [...state.run.warnings, clip(d.viewWarning)] };
  const mine = new Map(sub.owner.map((o) => [o.qid, o.disposition] as const));
  const byOwner = (decision: (e: LedgerEntry, disposition: DispositionKind) => LedgerEntry["decision"]): LedgerEntry[] =>
    run.ledger.map((e) => {
      const disposition = mine.get(e.qid);
      return disposition === undefined ? e : { ...e, decision: decision(e, disposition), decidedBy: "owner" };
    });
  if (d.approved) return adjusting({ ...run, ledger: byOwner((_e, disposition) => disposition) }, cfg, sub.adjustment, true);
  const message = clip(`adjustment proposal rejected (owner-routed: ${sub.owner.map((o) => o.qid).join(", ")})`);
  const rejected = toBacklog({ ...run, ledger: byOwner(() => "rejected") }, sub.adjustment?.ids ?? []);
  return ledgerThen({ ...rejected, proposal: sub.path }, { next: "stop", message });
}

/** The dispositions stand: an adjustment → its planner, none → finalize; the ledger written first iff the phase changed it
 * (`dirty`: the owner's decisions, M6.22 review L6). */
function adjusting(run: RunFacts, cfg: SdlcConfig, adjustment: Adjustment | null, dirty: boolean): PhaseAdvance {
  if (adjustment === null) return dirty ? ledgerThen(run, { next: "finalize" }) : handOver(at(run, { step: "done" }));
  return dirty ? ledgerThen(run, { next: "plan", adjustment }) : askPlanner(run, cfg, adjustment);
}

/** What the adjustment slice's planner and reviewer read (spec §5.6 (4), (5)): the opened plan and the adjustment's facts, the
 * worktree that holds all accepted slices among them. */
function factsFor(run: RunFacts, adjustment: Adjustment): { opened: OpenedPlan; facts: AdjustmentFacts } | null {
  const opened = openedPlan(run);
  const tip = tipWorktree(run);
  if (opened === null || tip === null) return null;
  const questions = run.ledger
    .filter((e) => adjustment.ids.includes(e.qid))
    .map((e) => ({ qid: e.qid, askedIn: [...new Set(e.sources.map((s) => s.sliceId))], question: e.question.question }));
  const commits = run.slices.map(({ id, commit }) => ({ id, commit }));
  return { opened, facts: { goal: adjustment.goal, rationale: adjustment.rationale, questions, plan: opened.plan, commits, tipWorktree: tip.path } };
}

/** Spec §5.6 (4): the plan agent `plan:-:adj`, a fresh session outside every scope at the run's tier, with the plan step's
 * guides of the run's languages. */
function askPlanner(run: RunFacts, cfg: SdlcConfig, adjustment: Adjustment): PhaseAdvance {
  const state = at(run, { step: "plan" as const, adjustment });
  const f = factsFor(run, adjustment);
  if (f === null) return lost(state, "opened plan");
  const prompt = adjustmentPlanPrompt(run.input, f.opened.design, cfg, f.opened.tier, f.facts);
  return proceed(state, freshAgent(cfg, "plan", "plan", f.opened.tier, "adj", prompt, guidesFor("plan", run.languages, cfg)));
}

/** The slices for the validation alone: each accepted one depends on all accepted before it, the adjustment slice on them all. The
 * accepted slices stand together in one tree by now, so a path that two of them hold (a scope the guardian extended), or that the
 * adjustment slice shares with one, is no conflict. */
function inSequence(run: RunFacts, approved: readonly Slice[], adjustment: Slice): Slice[] {
  const order = run.slices.map((s) => s.id);
  return [
    ...approved.map((s) => ({ ...s, dependsOn: order.slice(0, Math.max(0, order.indexOf(s.id))) })),
    { ...adjustment, dependsOn: approved.map((s) => s.id) },
  ];
}

/** The planner's answer: exactly one slice, and `validatePlan(planned ++ [new])` with the approved suiteCheck (the planner's
 * own is not read); invalid → the evidence, then no adjustment slice; valid → one review round `plan_review:-:adj`, told the
 * new slice's size warnings (the planned slices' were the plan phase's). */
function planned(state: RunState<Sub>, cfg: SdlcConfig, adjustment: Adjustment, r: EffectResult): PhaseAdvance {
  if (!r.ok) return failedEffect(state, "adjustment plan", r);
  const proposal = planValue(r.value);
  if (proposal === null) return finish(state, "failed", "adjustment plan: unexpected result (a TddPlan)");
  const f = factsFor(state.run, adjustment);
  if (f === null) return lost(state, "opened plan");
  const approved = f.opened.plan;
  const plan: TddPlan = { slices: [...approved.slices, ...proposal.slices], suiteCheck: approved.suiteCheck };
  const n = proposal.slices.length;
  const slice = proposal.slices[0];
  // The stored `plan`, `proposed` and the prompts keep every slice exactly as the planner wrote it.
  const verdict = n !== 1 || slice === undefined
    ? { ok: false, errors: [`the adjustment plan has ${n} slices (need exactly 1)`], warnings: [] }
    : validatePlan(
        { slices: inSequence(state.run, approved.slices, slice), suiteCheck: approved.suiteCheck },
        cfg, f.opened.tier, f.opened.design.requirements.map((q) => q.id),
      );
  if (!verdict.ok || slice === undefined) {
    const content = JSON.stringify({ adjustment, plan: proposal, errors: verdict.errors }, null, 2);
    return evidence(state.run, { step: "evidence", adjustment, plan, why: `adjustment slice plan invalid: ${verdict.errors.join("; ")}`, warnings: [], content });
  }
  const own = `slice #${plan.slices.length} (${slice.id}): `;
  const warnings = verdict.warnings.filter((w) => w.startsWith(own));
  const prompt = adjustmentReviewPrompt(state.run.input, f.opened.design, slice, warnings, cfg, f.facts);
  return proceed(
    at(state.run, { step: "review", adjustment, proposed: proposal, plan, warnings }),
    freshAgent(cfg, "planReview", "plan_review", f.opened.tier, "adj", prompt, guidesFor("plan_review", state.run.languages, cfg)),
  );
}

/** Spec §5.6 (5): the review's verdict (a blocking finding or a fail rejects the slice: there is no second round), kept with
 * the plan as the evidence `plan:adjust` (a plan reviewer's questions are ignored, R7). */
function reviewed(state: RunState<Sub>, sub: Extract<Sub, { step: "review" }>, r: EffectResult): PhaseAdvance {
  if (!r.ok) return failedEffect(state, "adjustment plan review", r);
  const review = reviewValue(r.value);
  if (review === null) return finish(state, "failed", "adjustment plan review: unexpected result (a Review)");
  const findings = review.findings.length > 0 ? worstFirst(review.findings).map(findingLine).join("; ") : NO_FINDINGS;
  const why = reviewBlocks(review) ? `adjustment slice plan rejected by the plan review: ${findings}` : null;
  const judged = { verdict: review.verdict, findings: review.findings };
  const content = JSON.stringify({ adjustment: sub.adjustment, plan: sub.proposed, sizeWarnings: sub.warnings, review: judged }, null, 2);
  return evidence(state.run, { step: "evidence", adjustment: sub.adjustment, plan: sub.plan, why, warnings: sub.warnings, content });
}

const evidence = (run: RunFacts, sub: Extract<Sub, { step: "evidence" }>): PhaseAdvance =>
  proceed(at(run, sub), { kind: "evidence", label: EVIDENCE, content: sub.content });

/** The evidence kept: no adjustment slice (`why`) → backlog, warning, the ledger, finalize; else the size warnings join the
 * run's and the adjustment slice's worktree is opened in its own scope (spec §5.6 (6)). */
function evidenced(state: RunState<Sub>, sub: Extract<Sub, { step: "evidence" }>, r: EffectResult): PhaseAdvance {
  if (!r.ok) return failedEffect(state, `evidence ${EVIDENCE}`, r);
  const run = withEvidence(state.run, EVIDENCE, sub.content);
  if (sub.why !== null) return ledgerThen(noAdjustment(run, sub.adjustment.ids, sub.why), { next: "finalize" });
  const slice = newSlice(sub.plan);
  const next: RunFacts = { ...run, warnings: [...run.warnings, ...sub.warnings] };
  return proceed(at(next, { step: "open", adjustment: sub.adjustment, plan: sub.plan }), openEffect(slice.id));
}

/** The adjustment slice of a merged plan: the last one (`isMerged` holds one). */
const newSlice = (plan: TddPlan): TddPlan["slices"][number] => plan.slices[plan.slices.length - 1];

/** The open answered (spec §5.6 (6), H2): `WORKTREE_FAILED` (a dirty caller tree) → no adjustment slice; any other failure
 * (`CANCELLED` among them) fails the run; opened → the worktree joins `run.worktrees`, then its HEAD read. */
function opening(state: RunState<Sub>, sub: Extract<Sub, { step: "open" }>, r: EffectResult): PhaseAdvance {
  const slice = newSlice(sub.plan);
  const what = `openWorktree ${sliceWorktreeName(slice.id)}`;
  if (!r.ok) {
    if (r.code !== "WORKTREE_FAILED") return failedEffect(state, what, r);
    return ledgerThen(noAdjustment(state.run, sub.adjustment.ids, `adjustment slice not opened: ${r.code}: ${r.message}`), { next: "finalize" });
  }
  const opened = openedWorktree(state.run, slice.id, r.value);
  if (opened === null) return finish(state, "failed", `${what}: unexpected result (a worktree {path, branch})`);
  return proceed(at(opened.run, { step: "head", adjustment: sub.adjustment, plan: sub.plan }), opened.effect);
}

/** The HEAD read answered (spec §5.6 (6), H2): the launch HEAD → the slice joins `run.plan` (`run.adjust = "slice"`) and the
 * slices phase runs it from |planned| (§5.6 (7)); another HEAD → no adjustment slice, its worktree kept in `run.worktrees`
 * only (finalize (4) removes it after the slices', or lists it, spec §9); a failing read fails the run (§15). */
function headRead(state: RunState<Sub>, cfg: SdlcConfig, sub: Extract<Sub, { step: "head" }>, r: EffectResult): PhaseAdvance {
  const slice = newSlice(sub.plan);
  const opened = state.run.worktrees.at(-1);
  if (!r.ok) return failedEffect(state, `HEAD of ${sliceWorktreeName(slice.id)}`, r);
  if (opened === undefined || opened.id !== slice.id) return lost(state, `worktree of slice ${slice.id}`);
  if (state.run.launchHead === null) return lost(state, "launch HEAD");
  const read = readHead(opened.name, r.value, state.run.launchHead);
  switch (read.kind) {
    case "failed":
      return finish(state, "failed", read.message);
    case "moved":
      return ledgerThen(noAdjustment(state.run, sub.adjustment.ids, `adjustment slice not opened: ${read.reason}`), { next: "finalize" });
    case "launch":
      return startAt({ ...state.run, plan: sub.plan, adjust: "slice" }, cfg, sub.plan.slices.length - 1);
  }
}

/** The items disposed `adjustment` among `ids` go to the backlog (spec §5.6: no adjustment slice runs). */
const toBacklog = (run: RunFacts, ids: readonly string[]): RunFacts => ({
  ...run, ledger: run.ledger.map((e) => (ids.includes(e.qid) && e.decision === "adjustment" ? { ...e, decision: "backlog" } : e)),
});
/** No adjustment slice runs (spec §5.6 (4)–(6), §15): its items to the backlog and one warning, `why` then the ids. */
const noAdjustment = (run: RunFacts, ids: readonly string[], why: string): RunFacts => {
  const moved = toBacklog(run, ids);
  return { ...moved, warnings: [...moved.warnings, clip(`${why}; ${ids.join(", ")} go to the backlog`)] };
};

/** The phase's own ledger write; until its answer the ledger counts as not yet written (`ledgerFile` null, spec §5.6 M7). */
const ledgerThen = (run: RunFacts, then: AfterLedger): PhaseAdvance =>
  proceed(at({ ...run, ledgerFile: null }, { step: "ledger", then }), ledgerWrite(run));

/** The phase's own ledger write answered: the path of `ledger.md` kept; a failure, or other files, fails the run (§15; on the
 * way to a stop, its reason in front); else on. */
function written(state: RunState<Sub>, cfg: SdlcConfig, then: AfterLedger, r: EffectResult): PhaseAdvance {
  const path = r.ok ? ledgerWritten(r.value) : null;
  if (path === null) {
    const d = r.ok ? `unexpected result (${LEDGER_WRITE_EXPECTED})` : detail(r);
    return finish(state, "failed", then.next === "stop" ? clip(`${then.message}; ledger write failed: ${d}`) : `adjust ledger write: ${d}`);
  }
  const run: RunFacts = { ...state.run, ledgerFile: path };
  switch (then.next) {
    case "stop":
      return stop(at(run, state.sub), cfg, then.message);
    case "plan":
      return askPlanner(run, cfg, then.adjustment);
    case "finalize":
      return handOver(at(run, { step: "done" }));
  }
}

/** The phase's ordinary stop (spec §9 human_stop): the partial branch of the accepted slices, labelled
 * `partial:<sliceId>:<a>` with the slice accepted last (the adjustment slice in the assess-only stage) and its last attempt (no
 * attempt failed in this phase). */
function stop(state: RunState<Sub>, cfg: SdlcConfig, message: string): PhaseAdvance {
  const last = state.run.slices.at(-1);
  const p = partialBranch(cfg, state.run);
  if (last === undefined || p.kind === "none") return finish(state, "human_stop", message);
  if (p.kind === "lost") return finish(state, "failed", `adjust phase: the state has no ${p.fact}`);
  const next = at(state.run, { step: "partial" as const, message });
  try {
    return proceed(next, { kind: "shell", label: `partial:${last.id}:${last.attempts - 1}`, worktree: null, ...p.build() });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(next, "failed", `partial branch of slice ${last.id}: ${clip(e.message)}`);
  }
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  const { run } = state;
  if (!isSub(unchecked, run)) return finish(state, "failed", "adjust phase: unknown sub-state");
  const sub = unchecked;
  switch (sub.step) {
    case "phase":
      return r.ok ? consulting(state, cfg, beginConsult(run, cfg, "queue")) : failedEffect(state, "phase adjust", r);
    case "consult":
      // The consult takes every result of its effects, a failed one too (its own retry and failure rules, spec §5.6).
      return consulting(state, cfg, stepConsult(run, sub.cs, r, cfg));
    case "proposal":
      return proposed(state, sub, r);
    case "checkpoint":
      return decided(state, cfg, sub, r);
    case "plan":
      return planned(state, cfg, sub.adjustment, r);
    case "review":
      return reviewed(state, sub, r);
    case "evidence":
      return evidenced(state, sub, r);
    case "open":
      return opening(state, sub, r);
    case "head":
      return headRead(state, cfg, sub, r);
    case "ledger":
      return written(state, cfg, sub.then, r);
    case "partial": {
      const what = `partial branch of slice ${run.slices.at(-1)?.id ?? "?"}`;
      if (!r.ok) return failedEffect(state, what, r);
      const out = shellValue(r.value);
      if (out === null) return finish(state, "failed", `${what}: unexpected result (a shell result)`);
      return afterPartial(state, cfg, out, sub.message);
    }
    case "done":
      return finish(state, "failed", "adjust phase: advanced after its end");
  }
}

export const phaseAdjust: Phase<Sub> = { next: "finalize", start, advance };

// The slices phase (spec §3 rows 5 to 7, R3 to R5, §5.2, §5.6, §9, §15): the slices in plan order, each an attempt machine
// (`slice-attempt.ts`: from the red turn to the commit's id, the ladder and the reviews) run inline. A
// slice starts from the last accepted one with `git merge --ff-only` of its branch (the first from the launch HEAD). This
// module owns what surrounds the attempts: the schedule, the questions, the consults, the scope they extend and the end of the
// phase. Every effect of an attempt runs in the slice's own scope, the partial branch of a `human_stop` and a consult in none;
// the phase never reads usage and never seals its end (the machine does both).
//
// Questions (spec R7, §5.6): what an attempt's results raise comes with its steps and is entered here (`hear`). For a turn that waits
// for an answer the consult machine (`consult.ts`) runs outside every scope, then the answers go back to the asking handle
// in the slice's scope, whose next result is handled as the turn's first, at most `guardian.maxRoundsPerTurn` rounds a
// turn. An answered consult's `scopeDelta` extends the asking slice in `run.plan` (`extendSlice`, §5.6 Applying), which
// every later reader of the slice reads; a handle keeps the guides of its create. Non-blocking questions (a turn's, a
// review gate's) go to the queue; the guardian off drops them all. The consult's `stop` is this phase's ordinary
// `human_stop`, with the partial branch of the accepted slices.
// Pure: no node, pi or pew imports.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { beginConsult, enterAsked, extendSlice, isConsultState, normalise, stepConsult } from "./consult.ts";
import type { AskedQuestion, ConsultAnswer, ConsultState, ConsultStep } from "./consult.ts";
import { clip, isObj, isStr, shellValue } from "./decode.ts";
import { featureBranch } from "./plan.ts";
import { advanceAttempt, answerTurn, capTurn, exitMessage, exited, firstWhere, isAskedTurn, isAttemptState, isWhere, lostFact, redAttempt } from "./slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptState, AttemptStep, Raised, Where } from "./slice-attempt.ts";
import { failedEffect, finish, handOver, openedPlan, proceed, sliceWorktreeName, withEvidence } from "./state.ts";
import type { Finished, OpenedPlan, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import { oneLine } from "./text.ts";
import type { EffectResult, LedgerSource, Question, ScopePath, Status } from "./types.ts";

export { STATUS_CMD, commitCmd, headCmd, parseHead, parseStaged, parseStatus } from "./slice-attempt.ts";
export type { AttemptFailure, FailedAttempt, Where } from "./slice-attempt.ts";

/** Which effect the phase awaits: `phase slices`, the merge a slice starts with, an attempt's (its own states), a step of the
 * consult machine's state `cs` for the questions of a turn that asked, or the branch a `human_stop` leaves, with the
 * run's message. `done` is the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "phase" }
  | { step: "merge"; w: Where }
  | AttemptState
  | ({ step: "consult"; cs: ConsultState } & AskedTurn)
  | { step: "partial"; w: Where; message: string }
  | { step: "done" };

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (!isObj(x)) return false;
  switch (x.step) {
    case "phase":
    case "done":
      return true;
    case "merge":
      return isWhere(x.w);
    case "partial":
      return isWhere(x.w) && isStr(x.message);
    case "consult":
      // the consult's own guard: a state the phase did not build fails the run (M6.21a review L4)
      return isConsultState(x.cs, "blocking") && isAskedTurn(x);
    default:
      return isAttemptState(x);
  }
}

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "slices", run, sub });
const lost = (state: RunState, fact: string): Finished => finish(state, "failed", lostFact(fact));

type Looked = { ok: true; opened: OpenedPlan; ctx: AttemptCtx } | { ok: false; missing: string };

/** The slice at `index` of the plan as the run's facts have it now, for its attempt. */
function look(run: RunFacts, index: number): Looked {
  const opened = openedPlan(run);
  if (opened === null) return { ok: false, missing: "opened plan" };
  const slice = opened.plan.slices[index];
  const worktree = opened.worktrees[index];
  if (slice === undefined || worktree === undefined) return { ok: false, missing: `slice #${index + 1}` };
  const { design, tier, plan } = opened;
  const ctx = { input: run.input, tier, design, suiteCheck: plan.suiteCheck, slice, name: sliceWorktreeName(slice.id), branch: worktree.branch, ledger: run.ledger };
  return { ok: true, opened, ctx };
}

/** A git effect of the phase's own (`what` names it, spec §15), in `scope` or in none. A text that cannot be quoted is a
 * RangeError of the builders: the run fails instead of throwing, as in the plan phase. */
function ask(state: RunState<Sub>, what: string, label: string, build: () => ShellCommand, scope: string | null): PhaseAdvance {
  try {
    return proceed(state, { kind: "shell", label, worktree: scope, ...build() });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(state, "failed", `${what}: ${clip(e.message)}`);
  }
}

// ---- the partial branch ----

/** The branch a `human_stop` leaves for the accepted slices (spec §9). */
const partialName = (cfg: SdlcConfig, run: RunFacts): string => `${featureBranch(cfg.featureBranchPrefix, run.input.slug)}-partial`;

/** The partial branch of a `human_stop` (spec §9), for this phase and the adjust phase (M6.22): `none` when no slice was accepted
 * (the run stops without one), `lost` when the state has no worktree for the last accepted slice, else the command
 * `git branch <prefix><slug>-partial <start>` (run outside every scope; a builder, so that a text
 * that cannot be quoted fails the run where the caller asks for it, RangeError). The start is the integration's commit when the run has
 * an integration worktree (it holds every accepted slice; the branch may be ahead of it), else the branch of the last accepted slice. */
export type PartialBranch =
  | { readonly kind: "none" }
  | { readonly kind: "lost"; readonly fact: string }
  | { readonly kind: "branch"; readonly build: () => ShellCommand };
export function partialBranch(cfg: SdlcConfig, run: RunFacts): PartialBranch {
  const last = run.slices.at(-1);
  if (last === undefined) return { kind: "none" };
  const start = run.integration?.commit ?? run.worktrees.find((x) => x.id === last.id)?.branch;
  if (start === undefined) return { kind: "lost", fact: `worktree of slice ${last.id}` };
  const name = partialName(cfg, run);
  return { kind: "branch", build: () => gitCmd(`git branch ${q(name)} ${q(start)}`) };
}

/** The run's end once the partial branch's `git branch` answered `out` (spec §9): `status` with `message` and the branch;
 * when git refused it, the same status, no branch, and a warning. */
export function afterPartial(state: RunState, cfg: SdlcConfig, out: ShellOutput, message: string, status: Status = "human_stop"): Finished {
  const { run } = state;
  const name = partialName(cfg, run);
  if (out.exitCode === 0) {
    const done = finish(state, status, message);
    return { ...done, result: { ...done.result, partialBranch: name } };
  }
  const why = out.stderr.trim();
  const warning = `partial branch ${name} was not created: git branch ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`;
  return finish({ ...state, run: { ...run, warnings: [...run.warnings, warning] } }, status, message);
}

/** Slice `w.index` ends in `human_stop` with `message` (spec §9): its attempt stopped, or its consult did. Iff a slice was
 * accepted, the partial branch first, outside every scope; the worktrees are kept and listed by the result. `failed` is the
 * number of the attempt that failed last. */
function stopSlice(state: RunState<Sub>, cfg: SdlcConfig, w: Where, failed: number, message: string): PhaseAdvance {
  const c = look(state.run, w.index);
  if (!c.ok) return lost(state, c.missing);
  const p = partialBranch(cfg, state.run);
  if (p.kind === "none") return finish(state, "human_stop", message);
  if (p.kind === "lost") return lost(state, p.fact);
  const { id } = c.ctx.slice;
  return ask(at(state.run, { step: "partial", w, message }), partialWhat(id), `partial:${id}:${failed}`, p.build, null);
}
const partialWhat = (id: string): string => `partial branch of slice ${id}`;

// ---- questions and consults ----

/** The most one answer line carries of its answer: 4 B × the ruling's 4000 characters (`schemas.ts`), so a valid answer is never cut. */
export const ANSWER_LINE_BYTES = 16000;

/** The send that answers a turn's blocking questions (spec §5.6 Blocking (3), rev 6.20): one line per question, in id order (the
 * consult's), `<ref>: <answer>` under the worker's own handle for it, the answer on one line (`oneLine`) and clipped to
 * `ANSWER_LINE_BYTES`; a ref that two of the questions share reads `<ref> (<qid>)` on each of their lines. The paths a ruling asked
 * for and `slices.maxFiles` kept out (`declined`) are one line more, naming them: the worker proceeds without them (§5.6 Applying,
 * rev 6.22). */
export function answerPrompt(answers: readonly ConsultAnswer[], turn: "red" | "green" | "fix", declined: readonly ScopePath[] = []): string {
  const shared = (ref: string): boolean => answers.filter((a) => a.ref === ref).length > 1;
  const lines = answers.map((a) => `${shared(a.ref) ? `${a.ref} (${a.qid})` : a.ref}: ${clip(oneLine(a.answer), ANSWER_LINE_BYTES)}`);
  const left = declined.length === 0 ? [] : [`Not added to the slice's scope (slices.maxFiles): ${declined.map((p) => p.path).join(", ")}. Do not edit them; proceed without them.`];
  return ["Answers to your questions:", ...lines, ...left, `Continue the ${turn} turn and answer in the same format.`].join("\n");
}

/** The warning of a run whose workers asked with the guardian off (spec R7): one per run, naming the first question dropped. */
const GUARDIAN_OFF = "guardian off: ";
const offWarning = (q: Question, source: LedgerSource): string =>
  `${GUARDIAN_OFF}the workers' questions are dropped (first: ${q.id} (${source.sliceId}, attempt ${source.attempt}))`;

/** The questions a worker's answer carries (spec R7, §5.6): with the guardian on, normalised (non-blocking ones queued at
 * once, blocking ones returned to be asked); off, dropped, with one warning per run. */
function hear(run: RunFacts, cfg: SdlcConfig, questions: readonly Question[], source: LedgerSource): { run: RunFacts; asked: readonly AskedQuestion[] } {
  if (questions.length === 0) return { run, asked: [] };
  if (cfg.workflows.hybrid.guardian.enable) return normalise(run, cfg, questions, source);
  if (run.warnings.some((x) => x.startsWith(GUARDIAN_OFF))) return { run, asked: [] };
  return { run: { ...run, warnings: [...run.warnings, clip(offWarning(questions[0] as Question, source))] }, asked: [] };
}

/** A turn waits for the answers to `asked` (spec R7): the consult of its round, or, past `guardian.maxRoundsPerTurn` rounds, the end of
 * its attempt, the questions entered in the ledger. */
function askedTurn(state: RunState<Sub>, cfg: SdlcConfig, t: AskedTurn, raised: Raised, asked: readonly AskedQuestion[]): PhaseAdvance {
  const { run } = state;
  if (t.round <= cfg.workflows.hybrid.guardian.maxRoundsPerTurn) return consulting(state, cfg, t, beginConsult(run, cfg, "blocking", asked, raised.source));
  const open = asked.map((a) => ({ name: a.qid, text: a.question.question }));
  return goOn(at(enterAsked(run, asked, raised.source), state.sub), cfg, t.w, (c) => capTurn(cfg, c, t, open));
}

/** The slice at `index` of `run.plan` as `delta` extends it (spec §5.6 Applying); the approved plan stays in its evidence. */
function applyScope(run: RunFacts, index: number, delta: readonly ScopePath[]): RunFacts {
  if (delta.length === 0 || run.plan === null) return run;
  const slices = run.plan.slices.map((s, i) => (i === index ? extendSlice(s, delta) : s));
  return { ...run, plan: { ...run.plan, slices } };
}

/** A step of the consult of the questions of turn `t` (spec §5.6): its next effect (outside every scope), the answers
 * sent on the turn's handle (after the consult's `scopeDelta` extended the slice; a ruling past `slices.maxFiles` added
 * nothing and warned already, in the consult), the phase's ordinary stop (`human_stop`, the partial branch), or the run's
 * failure. */
function consulting(state: RunState<Sub>, cfg: SdlcConfig, t: AskedTurn, s: ConsultStep): PhaseAdvance {
  switch (s.kind) {
    case "effect":
      return proceed(at(s.run, { step: "consult", ...t, cs: s.cs }), s.effect);
    case "done": {
      const { outcome } = s;
      if (outcome.kind !== "answered") {
        const id = s.run.plan?.slices[t.w.index]?.id ?? "?";
        return finish(at(s.run, state.sub), "failed", `guardian consult of the ${t.turn} turn of slice ${id} (attempt ${t.w.a}): unexpected outcome ${outcome.kind}`);
      }
      const run = applyScope(s.run, t.w.index, outcome.scopeDelta);
      return goOn(at(run, state.sub), cfg, t.w, (c) => answerTurn(c, t, answerPrompt(outcome.answers, t.turn, outcome.declined)));
    }
    case "stop":
      return stopSlice(at(s.run, state.sub), cfg, t.w, t.w.a, s.message);
    case "failed":
      return finish(at(s.run, state.sub), "failed", s.message);
  }
}

// ---- the attempts, inline ----

/** The attempt of slice `w.index` takes `step`, on the slice as the run's facts have it now. */
function goOn(state: RunState<Sub>, cfg: SdlcConfig, w: Where, step: (c: AttemptCtx) => AttemptStep): PhaseAdvance {
  const c = look(state.run, w.index);
  return c.ok ? taken(state, cfg, w, step(c.ctx)) : lost(state, c.missing);
}

/** A step of the attempt `w`: what it adds to the run is entered first, whatever the step is; then its effect, the consult of a turn that
 * asked, the next slice, the slice's stop, or the run's failure. */
function taken(state: RunState<Sub>, cfg: SdlcConfig, w: Where, s: AttemptStep): PhaseAdvance {
  const kept = s.evidence.reduce((r, e) => withEvidence(r, e.label, e.content), state.run);
  const facts: RunFacts = s.flags.length === 0 ? kept : { ...kept, flags: [...kept.flags, ...s.flags] };
  const { run, asked } = s.raised === null ? { run: facts, asked: [] } : hear(facts, cfg, s.raised.questions, s.raised.source);
  const heard = at(run, state.sub);
  switch (s.kind) {
    case "effect":
      return proceed(at(run, s.state), s.effect);
    case "asked":
      return askedTurn(heard, cfg, s.turn, s.raised, asked);
    case "accepted":
      return nextSlice({ ...run, slices: [...run.slices, s.outcome] }, cfg, w.index + 1);
    case "stopped":
      return stopSlice(heard, cfg, w, s.failed, s.message);
    case "failed":
      return finish(heard, "failed", s.message);
  }
}

/** How a failure names the merge that slice `id` starts with (spec §15). */
const mergeWhat = (run: RunFacts, id: string): string => `merge of slice ${run.slices.at(-1)?.id ?? "before it"} into slice ${id}`;

/** Slice `index`: its first attempt, from the launch HEAD, or after the merge of the last accepted slice's branch from its commit
 * (spec §9, stacking). */
function startSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const state = at(run, { step: "phase" });
  const c = look(run, index);
  if (!c.ok) return lost(state, c.missing);
  const last = run.slices.at(-1);
  const w = firstWhere(cfg, c.ctx, { index, base: last?.commit ?? c.opened.launchHead, wave: null });
  if (last === undefined) return taken(state, cfg, w, redAttempt(cfg, c.ctx, w));
  const previous = run.worktrees.find((x) => x.id === last.id);
  if (previous === undefined) return lost(state, `worktree of slice ${last.id}`);
  const { id } = c.ctx.slice;
  return ask(at(run, { step: "merge", w }), mergeWhat(run, id), `merge:${id}:0`, () => gitCmd(`git merge --ff-only ${q(previous.branch)}`), c.ctx.name);
}

/** The slice after `index`, or the hand-over to the adjust phase (which hands over to finalize when it has nothing to do) when it was the last. */
function nextSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const opened = openedPlan(run);
  if (opened === null) return lost(at(run, { step: "phase" }), "opened plan");
  return index < opened.plan.slices.length ? startSlice(run, cfg, index) : handOver(at(run, { step: "done" }));
}

/** The slices phase from slice `index` on, without its `phase` effect: the adjust phase runs the adjustment slice so, from
 * |planned| (spec §5.6 (7)), with every gate and the ladder of a planned slice; its end hands over to the adjust phase again. */
export const startAt = (run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance => nextSlice(run, cfg, index);

function start(run: RunFacts): PhaseAdvance {
  const state = at(run, { step: "phase" });
  if (openedPlan(run) === null) return finish(state, "failed", "slices phase: started without an opened plan");
  return proceed(state, { kind: "phase", name: "slices" });
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "slices phase: unknown sub-state");
  const { run } = state;
  const sub = unchecked;
  if (sub.step === "phase") return r.ok ? startSlice(run, cfg, 0) : failedEffect(state, "phase slices", r);
  if (sub.step === "done") return finish(state, "failed", "slices phase: advanced after its end");

  const c = look(run, sub.w.index);
  if (!c.ok) return lost(state, c.missing);
  const { w } = sub;
  const { id } = c.ctx.slice;
  switch (sub.step) {
    case "consult": {
      // The consult takes every result of its effects, a failed one too (its own retry and failure rules, spec §5.6).
      const { step: _step, cs, ...turn } = sub;
      return consulting(state, cfg, turn, stepConsult(run, cs, r, cfg));
    }
    case "merge":
    case "partial": {
      const what = sub.step === "merge" ? mergeWhat(run, id) : partialWhat(id);
      if (!r.ok) return failedEffect(state, what, r);
      const out = shellValue(r.value);
      if (out === null) return finish(state, "failed", `${what}: unexpected result (a shell result)`);
      // The ladder ended all the same when git refuses: the run stays `human_stop`, and the missing branch is a warning.
      if (sub.step === "partial") return afterPartial(state, cfg, out, sub.message);
      return out.exitCode === 0 ? taken(state, cfg, w, redAttempt(cfg, c.ctx, w)) : finish(state, "failed", exitMessage(what, out));
    }
    default:
      return taken(state, cfg, w, advanceAttempt(cfg, c.ctx, sub, r));
  }
}

export const phaseSlices: Phase<Sub> = { next: "adjust", start, advance };

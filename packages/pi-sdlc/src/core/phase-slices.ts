// The slices phase (spec §3 rows 5 to 7, R3 to R5, §5.2, §5.6, §9, §15; 2B-2 amendments C1 to C10): the plan is packed into waves,
// slices that do not depend on each other in one, and the waves run in order. The attempts of a slice are a machine of their own
// (`slice-attempt.ts`: from the red turn to the commit's id, the ladder and the reviews). This module owns what surrounds them:
// the schedule, the integration worktree, a slice built inline, and the end of the phase. It never reads usage and never seals
// its end (the machine does both).
//
// Inline: every wave before the first one of several slices has one, which runs in its own scope and starts at the commit of the last
// accepted slice (the first at the launch HEAD). A plan without a wider wave is built so to its
// end, each branch on top of the one before it. Otherwise the integration worktree is opened before any slice work, while
// the checkout still is as the run found it; an accepted inline slice is brought to it at once, so that its commit always
// holds every accepted slice; and from the first wider wave on every wave is one of parallel branches (`slice-barrier.ts`).
//
// Questions inline (spec R7, §5.6): what an attempt's results raise comes with its steps and is entered here. For a turn that waits
// for an answer the consult machine (`consult.ts`) runs outside every scope, then the answers go back to the asking handle
// in the slice's scope, whose next result is handled as the turn's first, at most `guardian.maxRoundsPerTurn` rounds a
// turn. An answered consult's `scopeDelta` extends the asking slice in `run.plan` (§5.6 Applying), which
// every later reader of the slice reads; a handle keeps the guides of its create. The consult's `stop` is this phase's ordinary
// `human_stop`, with the partial branch of the accepted slices.
// Pure: no node, pi or pew imports.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand, ShellOutput } from "./commands.ts";
import { batchWidth } from "./config.ts";
import type { SdlcConfig } from "./config.ts";
import { beginConsult, enterAsked, isConsultState, stepConsult } from "./consult.ts";
import type { AskedQuestion, ConsultAnswer, ConsultState, ConsultStep } from "./consult.ts";
import { clip, isObj, isStr, shellValue } from "./decode.ts";
import { openIntegration, openedIntegration, readHead } from "./open-slice.ts";
import { featureBranch } from "./plan.ts";
import { ANSWER_LINE_BYTES, declinedLines } from "./prompts.ts";
import { advanceAttempt, answerTurn, capTurn, exitMessage, exited, firstWhere, isAskedTurn, isAttemptState, isWhere, lostFact, redAttempt } from "./slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptState, AttemptStep, Raised, Where } from "./slice-attempt.ts";
import { advanceWave, isWaveState, startWave } from "./slice-barrier.ts";
import type { WaveEnd, WaveState, WaveStep } from "./slice-barrier.ts";
import { applyScope, hear, kept, look } from "./slice-facts.ts";
import { forwardCmd, readMove, resetCmd } from "./slice-wave.ts";
import { INTEGRATION_WORKTREE_NAME, failedEffect, finish, handOver, openedPlan, proceed } from "./state.ts";
import type { Finished, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import { oneLine } from "./text.ts";
import type { EffectResult, ScopePath, Slice, Status, WavePackResult } from "./types.ts";
import { packWaves } from "./waves.ts";

export { ANSWER_LINE_BYTES } from "./prompts.ts";
export { STATUS_CMD, commitCmd, headCmd, parseHead, parseStaged, parseStatus } from "./slice-attempt.ts";
export type { AttemptFailure, FailedAttempt, Where } from "./slice-attempt.ts";

/** Which effect the phase awaits: `phase slices`, the open of the integration worktree and its HEAD, the merge an inline slice
 * starts with, an attempt's (its own states), a step of the consult machine's state `cs` for the questions of a turn that
 * asked, the reset of the integration worktree to the inline slice accepted last, a wave's (its own states), or the
 * branch that the run's end leaves, with that end. `done` is the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "phase" | "open" | "opened" | "sync" }
  | { step: "merge"; w: Where }
  | AttemptState
  | ({ step: "consult"; cs: ConsultState } & AskedTurn)
  | { step: "wave"; wave: WaveState }
  | { step: "partial"; id: string; status: WaveEnd["status"]; message: string }
  | { step: "done" };

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (!isObj(x)) return false;
  switch (x.step) {
    case "phase":
    case "open":
    case "opened":
    case "sync":
    case "done":
      return true;
    case "merge":
      return isWhere(x.w);
    case "wave":
      return isWaveState(x.wave);
    case "partial":
      return isStr(x.id) && (x.status === "human_stop" || x.status === "failed") && isStr(x.message);
    case "consult":
      // the consult's own guard: a state the phase did not build fails the run (M6.21a review L4)
      return isConsultState(x.cs, "blocking") && isAskedTurn(x);
    default:
      return isAttemptState(x);
  }
}

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "slices", run, sub });
const lost = (state: RunState, fact: string): Finished => finish(state, "failed", lostFact(fact));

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

/** After a `git branch <name> <start>`: its failure stands (git's words and code), unless the branch is at that commit already. pew
 * runs a shell again that was cut. */
export const orThere = (name: string, start: string): string =>
  ` || { s=$?; a=$(git rev-parse -q --verify ${q(`refs/heads/${name}^{commit}`)}) && ` +
  `[ "$a" = "$(git rev-parse -q --verify ${q(`${start}^{commit}`)})" ] || exit $s; }`;

/** The partial branch of a `human_stop` (spec §9), for this phase and the adjust phase (M6.22): `none` when no slice was accepted
 * (the run stops without one), `lost` when the state has no worktree for the last accepted slice, else the command
 * `git branch <prefix><slug>-partial <start>`, run outside every scope, which also succeeds when that branch is at that commit
 * already: pew runs a shell again that was cut (a builder, so that a text that cannot be quoted fails the run where the caller asks
 * for it, RangeError). The start is the integration's commit when the run has an integration worktree (it holds every accepted
 * slice; the branch may be ahead of it), else the branch of the last accepted slice. */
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
  return { kind: "branch", build: () => gitCmd(`git branch ${q(name)} ${q(start)}${orThere(name, start)}`) };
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

/** The run ends as `end` says, once a slice stopped it or a wave did: iff a slice was accepted, the partial branch first,
 * outside every scope; the worktrees are kept and listed by the result. */
function stopRun(state: RunState<Sub>, cfg: SdlcConfig, { status, message, at: slice }: WaveEnd): PhaseAdvance {
  const p = partialBranch(cfg, state.run);
  const last = state.run.slices.at(-1);
  if (p.kind === "none" || last === undefined) return finish(state, status, message);
  if (p.kind === "lost") return lost(state, p.fact);
  const { id, attempt } = slice ?? { id: last.id, attempt: last.attempts - 1 };
  return ask(at(state.run, { step: "partial", id, status, message }), partialWhat(id), `partial:${id}:${attempt}`, p.build, null);
}
const partialWhat = (id: string): string => `partial branch of slice ${id}`;

/** Inline slice `w.index` ends in `human_stop` with `message` (spec §9): its attempt stopped, or its consult did. `failed` is the
 * number of the attempt that failed last. */
function stopSlice(state: RunState<Sub>, cfg: SdlcConfig, w: Where, failed: number, message: string): PhaseAdvance {
  const c = look(state.run, w.index);
  return c.ok ? stopRun(state, cfg, { status: "human_stop", message, at: { id: c.ctx.slice.id, attempt: failed } }) : lost(state, c.missing);
}

// ---- questions and consults ----

/** The send that answers a turn's blocking questions (spec §5.6 Blocking (3), rev 6.20): one line per question, in id order (the
 * consult's), `<ref>: <answer>` under the worker's own handle for it, the answer on one line (`oneLine`) and clipped to
 * `ANSWER_LINE_BYTES`; a ref that two of the questions share reads `<ref> (<qid>)` on each of their lines. The paths a ruling asked
 * for and `slices.maxFiles` kept out (`declined`) are one line more, naming them: the worker proceeds without them (§5.6 Applying,
 * rev 6.22). */
export function answerPrompt(answers: readonly ConsultAnswer[], turn: "red" | "green" | "fix", declined: readonly ScopePath[] = []): string {
  const shared = (ref: string): boolean => answers.filter((a) => a.ref === ref).length > 1;
  const lines = answers.map((a) => `${shared(a.ref) ? `${a.ref} (${a.qid})` : a.ref}: ${clip(oneLine(a.answer), ANSWER_LINE_BYTES)}`);
  return ["Answers to your questions:", ...lines, ...declinedLines(declined), `Continue the ${turn} turn and answer in the same format.`].join("\n");
}

/** A turn waits for the answers to `asked` (spec R7): the consult of its round, or, past `guardian.maxRoundsPerTurn` rounds, the end of
 * its attempt, the questions entered in the ledger. */
function askedTurn(state: RunState<Sub>, cfg: SdlcConfig, t: AskedTurn, raised: Raised, asked: readonly AskedQuestion[]): PhaseAdvance {
  const { run } = state;
  if (t.round <= cfg.workflows.hybrid.guardian.maxRoundsPerTurn) return consulting(state, cfg, t, beginConsult(run, cfg, "blocking", asked, raised.source));
  const open = asked.map((a) => ({ name: a.qid, text: a.question.question }));
  return goOn(at(enterAsked(run, asked, raised.source), state.sub), cfg, t.w, (c) => capTurn(cfg, c, t, open));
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
  const facts = kept(state.run, s);
  const { run, asked } = s.raised === null ? { run: facts, asked: [] } : hear(facts, cfg, s.raised.questions, s.raised.source);
  const heard = at(run, state.sub);
  switch (s.kind) {
    case "effect":
      return proceed(at(run, s.state), s.effect);
    case "asked":
      return askedTurn(heard, cfg, s.turn, s.raised, asked);
    case "accepted":
      return accepted({ ...run, slices: [...run.slices, s.outcome] }, cfg);
    case "stopped":
      return stopSlice(heard, cfg, w, s.failed, s.message);
    case "failed":
      return finish(heard, "failed", s.message);
  }
}

/** How a failure names the merge that slice `id` starts with (spec §15). */
const mergeWhat = (run: RunFacts, id: string): string => `merge of slice ${run.slices.at(-1)?.id ?? "before it"} into slice ${id}`;

/** Slice `index`: its first attempt, from the launch HEAD, or once its branch is at the commit of the last accepted slice
 * (spec §9, stacking). */
function startSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const state = at(run, { step: "phase" });
  const c = look(run, index);
  if (!c.ok) return lost(state, c.missing);
  const last = run.slices.at(-1);
  const w = firstWhere(cfg, c.ctx, { index, base: last?.commit ?? c.opened.launchHead, wave: null });
  if (last === undefined) return taken(state, cfg, w, redAttempt(cfg, c.ctx, w));
  if (!run.worktrees.some((x) => x.id === last.id)) return lost(state, `worktree of slice ${last.id}`);
  const { slice, branch, name } = c.ctx;
  return ask(at(run, { step: "merge", w }), mergeWhat(run, slice.id), `merge:${slice.id}:0`, () => forwardCmd(branch, last.commit), name);
}

// ---- the waves ----

/** An inline slice was accepted. The integration worktree, when the run has one, is brought to its commit first. */
function accepted(run: RunFacts, cfg: SdlcConfig): PhaseAdvance {
  const last = run.slices.at(-1);
  if (run.integration === null || last === undefined) return nextWave(run, cfg);
  const { branch } = run.integration.worktree;
  return ask(at(run, { step: "sync" }), syncWhat(run), `sync:${last.id}:${last.attempts - 1}`, () => resetCmd(branch, last.commit), INTEGRATION_WORKTREE_NAME);
}
const syncWhat = (run: RunFacts): string => `the integration worktree at slice ${run.slices.at(-1)?.id ?? "?"}`;

function synced(state: RunState<Sub>, cfg: SdlcConfig, r: EffectResult): PhaseAdvance {
  const { run } = state;
  const last = run.slices.at(-1);
  if (run.integration === null || last === undefined) return lost(state, "integration worktree");
  const what = syncWhat(run);
  if (!r.ok) return failedEffect(state, what, r);
  const out = shellValue(r.value);
  if (out === null) return finish(state, "failed", `${what}: unexpected result (a shell result)`);
  const read = readMove(out);
  if (read.kind !== "ok") return finish(state, "failed", read.kind === "refused" ? `${what}: ${read.why}` : exitMessage(what, out));
  return nextWave({ ...run, integration: { ...run.integration, commit: last.commit } }, cfg);
}

/** The first wave of the schedule with a slice that is not accepted yet, or the hand-over to the adjust phase (which hands over to
 * finalize when it has nothing to do) when there is none. */
function nextWave(run: RunFacts, cfg: SdlcConfig): PhaseAdvance {
  const state = at(run, { step: "phase" });
  const { plan, schedule } = run;
  if (plan === null || schedule === null) return lost(state, plan === null ? "opened plan" : "schedule");
  const i = schedule.findIndex((ids) => ids.some((id) => !run.slices.some((s) => s.id === id)));
  if (i === -1) return handOver(at(run, { step: "done" }));
  if (schedule.slice(0, i + 1).some((ids) => ids.length > 1)) return waving(at(run, { step: "phase" }), cfg, startWave(run, cfg, schedule[i]));
  return startSlice(run, cfg, plan.slices.findIndex((s) => s.id === schedule[i][0]));
}

/** A step of the wave (`slice-barrier.ts`). */
function waving(state: RunState<Sub>, cfg: SdlcConfig, s: WaveStep): PhaseAdvance {
  switch (s.kind) {
    case "effect": return proceed(at(s.run, { step: "wave", wave: s.state }), s.effect);
    case "landed": return nextWave(s.run, cfg);
    case "ended": return stopRun(at(s.run, state.sub), cfg, s.end);
    case "lost": return lost(at(s.run, state.sub), s.fact);
  }
}

/** The adjustment slice, at `index` of the plan: the adjust phase runs it so (spec §5.6 (7)), with every gate and the ladder of a
 * planned slice, as a wave of its own after all others: inline when they were, else in a branch. Its end hands over to the
 * adjust phase again. */
export function startAt(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const slice = run.plan?.slices[index];
  if (slice === undefined) return lost(at(run, { step: "phase" }), `slice #${index + 1}`);
  return nextWave({ ...run, schedule: [...(run.schedule ?? []), [slice.id]] }, cfg);
}

/** The waves of a run's plan in the order they are built: the one place that packs it, also for the plan phase, whose suite baseline goes
 * to the slice built first. A limit of one slice at a time gives waves of one, which are all inline; any other limit is the batches'
 * (`slice-barrier.ts`) and does not show here. */
export const scheduleOf = (slices: readonly Slice[], cfg: SdlcConfig): WavePackResult =>
  packWaves(slices, batchWidth(cfg) === 1 ? { maxWaveWidth: 1 } : {});

/** The phase effect was answered: the plan is packed, once, and the integration worktree opened when a wave is to land on it. */
function schedule(state: RunState<Sub>, cfg: SdlcConfig): PhaseAdvance {
  const opened = openedPlan(state.run);
  if (opened === null) return lost(state, "opened plan");
  const packed = scheduleOf(opened.plan.slices, cfg);
  if (!packed.ok) return finish(state, "failed", clip(`slices phase: the plan has no schedule: ${packed.errors.join("; ")}`));
  const run: RunFacts = { ...state.run, schedule: packed.value.waves.map((w) => [...w.sliceIds]) };
  return packed.value.waves.some((w) => w.sliceIds.length > 1) ? proceed(at(run, { step: "open" }), openIntegration) : nextWave(run, cfg);
}

/** The integration worktree was opened, or its HEAD read: it must be the commit every slice's worktree was opened at. */
function opening(state: RunState<Sub>, cfg: SdlcConfig, step: "open" | "opened", r: EffectResult): PhaseAdvance {
  const { run } = state;
  const what = `${step === "open" ? "openWorktree" : "HEAD of"} ${INTEGRATION_WORKTREE_NAME}`;
  if (run.launchHead === null) return lost(state, "launch HEAD");
  if (!r.ok) return failedEffect(state, what, r);
  if (step === "open") {
    const opened = openedIntegration(run, run.launchHead, r.value);
    return opened === null ? finish(state, "failed", `${what}: unexpected result (a worktree {path, branch})`) : proceed(at(opened.run, { step: "opened" }), opened.effect);
  }
  const read = readHead(INTEGRATION_WORKTREE_NAME, r.value, run.launchHead);
  switch (read.kind) {
    case "launch": return nextWave(run, cfg);
    case "moved": return finish(state, "failed", read.reason);
    case "failed": return finish(state, "failed", read.message);
  }
}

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
  switch (sub.step) {
    case "phase":
      return r.ok ? schedule(state, cfg) : failedEffect(state, "phase slices", r);
    case "open":
    case "opened":
      return opening(state, cfg, sub.step, r);
    case "sync":
      return synced(state, cfg, r);
    case "wave":
      return waving(state, cfg, advanceWave(run, cfg, sub.wave, r));
    case "consult": {
      // The consult takes every result of its effects, a failed one too (its own retry and failure rules, spec §5.6).
      const { step: _step, cs, ...turn } = sub;
      return consulting(state, cfg, turn, stepConsult(run, cs, r, cfg));
    }
    case "merge": {
      const c = look(run, sub.w.index);
      if (!c.ok) return lost(state, c.missing);
      const what = mergeWhat(run, c.ctx.slice.id);
      if (!r.ok) return failedEffect(state, what, r);
      const out = shellValue(r.value);
      if (out === null) return finish(state, "failed", `${what}: unexpected result (a shell result)`);
      const read = readMove(out);
      if (read.kind !== "ok") return finish(state, "failed", read.kind === "refused" ? `${what}: ${read.why}` : exitMessage(what, out));
      return taken(state, cfg, sub.w, redAttempt(cfg, c.ctx, sub.w));
    }
    case "partial": {
      const { status, message } = sub;
      const what = partialWhat(sub.id);
      const out = r.ok ? shellValue(r.value) : null;
      // git refused: the run ends as it would have, and the missing branch is a warning
      if (out !== null) return afterPartial(state, cfg, out, message, status);
      const why = r.ok ? `${what}: unexpected result (a shell result)` : `${what}: ${clip(`${r.code}: ${r.message}`)}`;
      // in a run with waves the message names the slices whose work is in no branch
      return finish(state, "failed", run.integration !== null ? `${message}\n${why}` : why);
    }
    case "done":
      return finish(state, "failed", "slices phase: advanced after its end");
    default: {
      const c = look(run, sub.w.index);
      return c.ok ? taken(state, cfg, sub.w, advanceAttempt(cfg, c.ctx, sub, r)) : lost(state, c.missing);
    }
  }
}

export const phaseSlices: Phase<Sub> = { next: "adjust", start, advance };

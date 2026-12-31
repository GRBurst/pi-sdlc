// One wave of the plan (Package 2B-2, amendments C4 to C10): the slices whose dependencies have all landed are built in parallel
// branches (`slice-wave.ts`) and land on the integration worktree, until every one of them has. This module is the machine
// between the branches: it dispatches a batch (`runWave`), and once all its branches have ended it does, in one fixed order,
//   1. enter what each branch hands over, by slice id: its questions, then its evidence and flags;
//   2. when no slice has stopped or failed, run the consults of the slices that wait for answers, one after the other, by id; a
//      ruling's scope is in the plan before the next consult starts;
//   3. let every finished slice begin again whose paths a ruling has just given to another one;
//   4. land the other finished slices (`slice-merge.ts`);
//   5. end the run, or dispatch the slices that wait: answered, sent back by the queue, begun again, or not yet begun.
// So nothing it does depends on the order in which the branches ran. A slice that ends the run does not take its siblings with
// it: what is finished lands first, unless the integration worktree itself has failed.
//
// A slice that waits is a `BranchStart`, all its next branch needs. The machine owns the facts of the run it is given; the
// phase owns the effects' order around it and the end of the run; the branch an end leaves is the machine's (`partial-branch.ts`).
// Pure: no node, pi or pew imports; the states are plain data.
import { batchWidth } from "./config.ts";
import type { SdlcConfig } from "./config.ts";
import { beginConsult, blocksTurn, declinedPaths, enterAsked, isConsultState, isSource, stepConsult } from "./consult.ts";
import type { AskedQuestion, ConsultState, ConsultStep } from "./consult.ts";
import { CLIP_BYTES, clip, isObj, isStr, isStrs, questionValue } from "./decode.ts";
import { againReason } from "./prompts.ts";
import type { ToldQuestion } from "./prompts.ts";
import { againFor, firstWhere, isAskedTurn, isWhere, nextAttempt } from "./slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptFailure, Where } from "./slice-attempt.ts";
import { applyScope, hear, kept, look } from "./slice-facts.ts";
import { advanceMergeQueue, isMergeQueueState, isOutcome, startMergeQueue } from "./slice-merge.ts";
import type { MergeCandidate, MergeQueueAdvance, MergeQueueContext, MergeQueueResult, MergeQueueState } from "./slice-merge.ts";
import { beginAgain, chooseBatch, isBranchStart, metPaths, readWave, waveBranch, whereOf } from "./slice-wave.ts";
import type { BranchEnd, BranchStart } from "./slice-wave.ts";
import type { RunFacts, SliceOutcome } from "./state.ts";
import { oneLine, span, utf8Bytes } from "./text.ts";
import type { Again, Effect, EffectResult, LedgerEntry, LedgerSource, Restart, TddPlan } from "./types.ts";

/** Why the run ends after this wave. `at`: the slice that ends it and the number of its attempt; null when no single one does. */
export interface WaveEnd {
  readonly status: "human_stop" | "failed";
  readonly message: string;
  readonly at: { readonly id: string; readonly attempt: number } | null;
}

/** A slice whose turn waits for the answers to `asked`; `told`: these and all else its attempt has asked, for its next session. */
interface Waiting {
  readonly turn: AskedTurn;
  readonly asked: readonly AskedQuestion[];
  readonly source: LedgerSource;
  readonly told: readonly ToldQuestion[];
}

/** A slice that a branch has finished. */
interface Finished {
  readonly w: Where;
  readonly outcome: SliceOutcome;
}

/** What is known of the batch so far: the slices that wait for the next one (when the run ends, for one that never comes), those that
 * are finished, the paths that rulings have added, and what ends the run. */
interface Tally {
  readonly rest: readonly BranchStart[];
  readonly finished: readonly Finished[];
  readonly added: readonly string[];
  readonly ends: readonly WaveEnd[];
}

/** Which answer the wave awaits: the branches of `batch` (by slice id), a step of the consult for `now`, or one of the queue. */
export type WaveState =
  | { readonly step: "run"; readonly batch: readonly BranchStart[]; readonly rest: readonly BranchStart[] }
  | { readonly step: "consult"; readonly cs: ConsultState; readonly now: Waiting; readonly later: readonly Waiting[]; readonly tally: Tally }
  | { readonly step: "land"; readonly queue: MergeQueueState; readonly tally: Tally };

/** A step of the wave, with the facts of the run after it. `landed`: every slice of the wave has. `lost`: the state lacks `fact`. */
export type WaveStep =
  | { readonly kind: "effect"; readonly run: RunFacts; readonly state: WaveState; readonly effect: Effect }
  | { readonly kind: "landed"; readonly run: RunFacts }
  | { readonly kind: "ended"; readonly run: RunFacts; readonly end: WaveEnd }
  | { readonly kind: "lost"; readonly run: RunFacts; readonly fact: string };

const isListOf = (x: unknown, item: (v: unknown) => boolean): boolean => Array.isArray(x) && x.every(item);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

const isWaiting = (x: unknown): x is Waiting =>
  isObj(x) && isBranchStart({ kind: "resume", turn: x.turn, told: x.told, declined: [] }) && isSource(x.source) &&
  isListOf(x.asked, (a) => isObj(a) && isStr(a.qid) && questionValue(a.question) !== null);
const isEnd = (x: unknown): x is WaveEnd =>
  isObj(x) && (x.status === "human_stop" || x.status === "failed") && isStr(x.message) && (x.at === null || (isObj(x.at) && isStr(x.at.id) && isCount(x.at.attempt)));
const isTally = (x: unknown): x is Tally =>
  isObj(x) && isListOf(x.rest, isBranchStart) && isListOf(x.finished, (f) => isObj(f) && isWhere(f.w) && isOutcome(f.outcome)) && isStrs(x.added) && isListOf(x.ends, isEnd);

/** A state as `advanceWave` reads it. */
export function isWaveState(x: unknown): x is WaveState {
  if (!isObj(x)) return false;
  switch (x.step) {
    case "run": return isListOf(x.batch, isBranchStart) && isListOf(x.rest, isBranchStart);
    case "consult": return isConsultState(x.cs, "blocking") && isWaiting(x.now) && isListOf(x.later, isWaiting) && isTally(x.tally);
    case "land": return isMergeQueueState(x.queue) && isTally(x.tally);
    default: return false;
  }
}

const lost = (run: RunFacts, fact: string): WaveStep => ({ kind: "lost", run, fact });

// ---- the batches ----

/** The wave of the slices `ids`, on the integration's commit. */
export function startWave(run: RunFacts, cfg: SdlcConfig, ids: readonly string[]): WaveStep {
  if (run.integration === null) return lost(run, "integration worktree");
  const base = run.integration.commit;
  const starts: BranchStart[] = [];
  for (const id of ids) {
    const index = run.plan?.slices.findIndex((s) => s.id === id) ?? -1;
    const c = look(run, index);
    if (!c.ok) return lost(run, index === -1 ? `slice ${id}` : c.missing);
    starts.push({ kind: "fresh", w: firstWhere(cfg, c.ctx, { index, base, wave: run.waves }) });
  }
  return dispatch(run, cfg, starts);
}

/** The next batch of `open`: its branches, and the number of its wave, which no other of the run has. */
function dispatch(run: RunFacts, cfg: SdlcConfig, open: readonly BranchStart[]): WaveStep {
  if (run.integration === null) return lost(run, "integration worktree");
  const tip = run.integration.commit;
  const known: { start: BranchStart; ctx: AttemptCtx }[] = [];
  for (const start of open) {
    const c = look(run, whereOf(start).index);
    if (!c.ok) return lost(run, c.missing);
    known.push({ start, ctx: c.ctx });
  }
  const { batch, rest } = chooseBatch(open, run.plan?.slices ?? [], batchWidth(cfg));
  const chosen = known.filter((k) => batch.includes(k.start)).sort((a, b) => (a.ctx.slice.id < b.ctx.slice.id ? -1 : 1));
  const waveIndex = run.waves;
  return {
    kind: "effect",
    run: { ...run, waves: waveIndex + 1 },
    state: { step: "run", batch: chosen.map((k) => k.start), rest },
    effect: { kind: "runWave", waveIndex, branches: chosen.map((k) => waveBranch(cfg, k.ctx, k.start, tip, waveIndex)) },
  };
}

// ---- after the branches ----

/** What a branch that began with `start` hands over is entered; `waiting`: its last questions, when it ended on them. The machine's
 * question ids are issued here, so they follow the slices and not the clock. */
function enter(run: RunFacts, cfg: SdlcConfig, start: BranchStart, end: BranchEnd): { run: RunFacts; waiting: Waiting | null } {
  let next = run;
  let waiting: Waiting | null = null;
  const told = end.kind === "asked" ? toldBefore(start, end) : [];
  end.news.raised.forEach(({ questions, source }, i) => {
    const heard = hear(next, cfg, questions, source);
    if (end.kind === "asked" && i === end.news.raised.length - 1) {
      const blocking = heard.asked.map((a) => a.qid);
      const now = questions.map((question): ToldQuestion => ({ question, qid: blocksTurn(question, source) ? (blocking.shift() ?? null) : null, answer: null }));
      waiting = { turn: end.turn, asked: heard.asked, source, told: [...told, ...now] };
      next = heard.run;
    } else next = enterAsked(heard.run, heard.asked, source);
  });
  if (end.news.restart !== undefined) next = restarted(next, end.news.restart);
  return { run: kept(next, end.news), waiting };
}

// ---- the slices that begin again ----

/** The most files a warning names: the warnings of a run share their bytes, and those of restarts come before most others. */
const WARNED_FILES = 3;

/** A restart as the result tells it, however the run ends. It names fewer files when their code spans would not fit one
 * warning, so that none is cut. */
function restartWarning(r: Restart): string {
  for (let named = Math.min(WARNED_FILES, r.files.length); ; named--) {
    const reason = againReason({ ...r, files: r.files.slice(0, named), more: r.more + r.files.length - named }, span);
    const text = `slice ${r.sliceId}: began again as attempt ${r.attempt}: ${reason}`;
    if (named === 0 || utf8Bytes(text) <= CLIP_BYTES) return clip(text);
  }
}

/** The run with a restart, for its report and its result. */
const restarted = (run: RunFacts, r: Restart): RunFacts => ({ ...run, restarts: [...(run.restarts ?? []), r], warnings: [...run.warnings, restartWarning(r)] });

/** The barrier's decision that the slice of `w` begins again. The run is told now, so that it keeps the reason however it
 * ends, also before the slice's next branch has started; that branch does not tell it again. */
const beginsAgain = (run: RunFacts, sliceId: string, w: Where, again: Again): { run: RunFacts; start: BranchStart } =>
  ({ run: restarted(run, { sliceId, attempt: w.a + 1, ...again }), start: beginAgain(w, again) });

/** What the attempt that asks has asked before: what its session of this wave was told, if it is the same attempt, and what its workers
 * said in passing since. The ledger is no source for this: it drops a question when the queue is full, and keeps one of two alike. */
function toldBefore(start: BranchStart, end: Extract<BranchEnd, { kind: "asked" }>): ToldQuestion[] {
  const { a } = end.turn.w;
  const passing = end.news.raised.slice(0, -1).filter(({ source }) => source.attempt === a);
  return [
    ...(start.kind === "resume" && start.turn.w.a === a ? start.told : []),
    ...passing.flatMap(({ questions }) => questions.map((question) => ({ question, qid: null, answer: null }))),
  ];
}

const unasked = (run: RunFacts, waiting: readonly Waiting[]): RunFacts => waiting.reduce((r, x) => enterAsked(r, x.asked, x.source), run);

/** The branches of the batch answered `r`. */
function gathered(run: RunFacts, cfg: SdlcConfig, { batch, rest }: Extract<WaveState, { step: "run" }>, r: EffectResult): WaveStep {
  const ids: string[] = [];
  for (const start of batch) {
    const c = look(run, whereOf(start).index);
    if (!c.ok) return lost(run, c.missing);
    ids.push(c.ctx.slice.id);
  }
  const wave = run.waves - 1;
  const ends = r.ok ? readWave(r.value, wave, ids) : null;
  if (ends === null) {
    // a wave that was refused has touched no worktree; of one whose answer cannot be read nothing is known
    const [why, left] = r.ok ? [`unexpected result (the ends of its branches: ${ids.join(", ")})`, rest] : [clip(`${r.code}: ${r.message}`), [...batch, ...rest]];
    return ended(run, { rest: left, finished: [], added: [], ends: [{ status: "failed", message: `wave ${wave}: ${why}`, at: null }] });
  }
  let next = run;
  const waiting: Waiting[] = [];
  const finished: Finished[] = [];
  const stops: WaveEnd[] = [];
  ends.forEach((end, i) => {
    const entered = enter(next, cfg, batch[i], end);
    next = entered.run;
    if (entered.waiting !== null) waiting.push(entered.waiting);
    if (end.kind === "accepted") finished.push({ w: end.w, outcome: end.outcome });
    if (end.kind === "stopped") stops.push({ status: "human_stop", message: end.message, at: { id: ids[i], attempt: end.failed } });
    if (end.kind === "failed") stops.push({ status: "failed", message: end.message, at: { id: ids[i], attempt: whereOf(batch[i]).a } });
  });
  const tally: Tally = { rest, finished, added: [], ends: stops };
  // a run that is about to end asks nobody
  return stops.length > 0 ? land(unasked(next, waiting), cfg, { ...tally, rest: [...rest, ...waiting.map(resumed)] }) : consultNext(next, cfg, waiting, tally);
}

/** The slice goes on with the turn that asked. */
const resumed = ({ turn, told }: Waiting): Extract<BranchStart, { kind: "resume" }> => ({ kind: "resume", turn, told, declined: [] });

function consultNext(run: RunFacts, cfg: SdlcConfig, waiting: readonly Waiting[], tally: Tally): WaveStep {
  const [now, ...later] = waiting;
  return now === undefined ? land(run, cfg, tally) : consulting(cfg, now, later, tally, beginConsult(run, cfg, "blocking", now.asked, now.source));
}

/** A step of the consult for `now`. Its end sends the slice into the next batch, or ends the run; then nobody else is asked. */
function consulting(cfg: SdlcConfig, now: Waiting, later: readonly Waiting[], tally: Tally, s: ConsultStep): WaveStep {
  const stop = (status: WaveEnd["status"], message: string): WaveStep => {
    const c = look(s.run, now.turn.w.index);
    if (!c.ok) return lost(s.run, c.missing);
    const end: WaveEnd = { status, message, at: { id: c.ctx.slice.id, attempt: now.turn.w.a } };
    return land(unasked(s.run, later), cfg, { ...tally, rest: [...tally.rest, ...[now, ...later].map(resumed)], ends: [...tally.ends, end] });
  };
  switch (s.kind) {
    case "effect":
      return { kind: "effect", run: s.run, state: { step: "consult", cs: s.cs, now, later, tally }, effect: s.effect };
    case "done": {
      if (s.outcome.kind !== "answered") return stop("failed", `guardian consult of slice ${now.source.sliceId} (attempt ${now.turn.w.a}): unexpected outcome ${s.outcome.kind}`);
      const run = applyScope(s.run, now.turn.w.index, s.outcome.scopeDelta);
      const c = look(run, now.turn.w.index);
      if (!c.ok) return lost(run, c.missing);
      const { answers } = s.outcome;
      const told = now.told.map((x) => ({ ...x, answer: answers.find((y) => y.qid === x.qid)?.answer ?? x.answer }));
      const start: BranchStart = { ...resumed({ ...now, told }), declined: declinedPaths(ruledFor(run, now.source), c.ctx.slice) };
      return consultNext(run, cfg, later, { ...tally, rest: [...tally.rest, start], added: [...tally.added, ...s.outcome.scopeDelta.map((p) => p.path)] });
    }
    case "stop":
      return stop("human_stop", s.message);
    case "failed":
      return stop("failed", s.message);
  }
}

/** The ledger's entries that the attempt of `source` got a ruling on, in any of its turns and rounds. */
const ruledFor = (run: RunFacts, source: LedgerSource): LedgerEntry[] =>
  run.ledger.filter(({ ruling, sources: [asker] }) => ruling !== null && asker?.sliceId === source.sliceId && asker.attempt === source.attempt);

// ---- the landing ----

const queueContext = (run: RunFacts, cfg: SdlcConfig, plan: TddPlan, launchHead: string): MergeQueueContext => ({ slug: run.input.slug, launchHead, cfg, plan });

/** The finished slices go to the merge queue, but for those that a ruling has overtaken. */
function land(run: RunFacts, cfg: SdlcConfig, tally: Tally): WaveStep {
  const { plan, integration, launchHead } = run;
  if (plan === null || integration === null || launchHead === null) return lost(run, "integration worktree");
  let told = run;
  const overtaken: BranchStart[] = [];
  const candidates: MergeCandidate[] = [];
  for (const { w, outcome } of tally.finished) {
    const slice = plan.slices[w.index];
    if (slice === undefined) return lost(run, "finished slice");
    const met = metPaths(slice, tally.added);
    if (met.length === 0) candidates.push({ outcome });
    else {
      const again = beginsAgain(told, slice.id, w, againFor("ruling", met));
      told = again.run;
      overtaken.push(again.start);
    }
  }
  const next: Tally = { ...tally, rest: [...tally.rest, ...overtaken] };
  return candidates.length === 0 ? goOn(told, cfg, next) : queued(told, cfg, next, startMergeQueue(candidates, integration, queueContext(told, cfg, plan, launchHead)));
}

function queued(run: RunFacts, cfg: SdlcConfig, tally: Tally, q: MergeQueueAdvance): WaveStep {
  return q.done ? landed(run, cfg, tally, q.result) : { kind: "effect", run, state: { step: "land", queue: q.state, tally }, effect: q.effect };
}

/** The queue has ended. A slice that conflicts with those that landed begins again; one whose merged tree failed is an attempt that
 * failed, and the ladder says what follows. */
function landed(before: RunFacts, cfg: SdlcConfig, tally: Tally, q: MergeQueueResult): WaveStep {
  let run: RunFacts = { ...before, integration: q.integration, slices: [...before.slices, ...q.landed] };
  const rest = [...tally.rest];
  const ends = [...tally.ends];
  for (const e of q.evicted) {
    const w = tally.finished.find((f) => f.outcome.id === e.sliceId)?.w;
    const c = w === undefined ? null : look(run, w.index);
    if (w === undefined || c === null || !c.ok) return lost(run, `finished slice ${e.sliceId}`);
    if (e.why === "conflict") {
      const again = beginsAgain(run, e.sliceId, w, againFor("conflict", e.files ?? []));
      run = again.run;
      rest.push(again.start);
      continue;
    }
    const fail: AttemptFailure = { kind: "regression", detail: e.detail, findings: [] };
    const n = nextAttempt(cfg, c.ctx, w, fail);
    if ("next" in n) rest.push({ kind: "rework", w: n.next, fail: n.fail });
    else ends.push({ status: "human_stop", message: n.stop, at: { id: e.sliceId, attempt: w.a } });
  }
  if (q.infraError !== null) ends.push({ status: "failed", message: q.infraError, at: null });
  return goOn(run, cfg, { ...tally, rest, ends });
}

/** The batch is settled. */
function goOn(run: RunFacts, cfg: SdlcConfig, tally: Tally): WaveStep {
  if (tally.ends.length > 0) return ended(run, tally);
  return tally.rest.length === 0 ? { kind: "landed", run } : dispatch(run, cfg, tally.rest);
}

/** How many of the other ends the message tells, and how much of each: with the first one, and with the names of up to 51 slices, they
 * stay within the result's share. */
const TOLD = 5;
const TOLD_BYTES = 300;

/** The run ends with this wave: `failed` when the infrastructure did, else `human_stop`. The message is the first such end's, then
 * a line for each other one (the names alone past `TOLD`), then the slices that have begun and are in no branch of the run's, by what
 * their worktrees hold: finished work, whose commit stands until the slice's next branch, or a turn that waits for its answers. */
function ended(run: RunFacts, { rest, finished, ends }: Tally): WaveStep {
  const first = ends.find((e) => e.status === "failed") ?? ends[0];
  // the one end that is no slice's comes before those that are
  const others = ends.filter((e) => e !== first).sort((x, y) => Number(x.at !== null) - Number(y.at !== null));
  const told = others.slice(0, TOLD).map((e) => `also: ${clip(oneLine(e.message), TOLD_BYTES)}`);
  const stopped = others.slice(TOLD).flatMap((e) => (e.at === null ? [] : [e.at.id]));

  const idOf = (w: Where): string => run.plan?.slices[w.index]?.id ?? "?";
  const landed = new Set(run.slices.map((s) => s.id));
  const own = new Set(ends.flatMap((e) => (e.at === null ? [] : [e.at.id])));
  // what waits and is no resumed turn has finished once, unless it has not begun at all
  const waits = rest.filter((s) => s.kind !== "resume" && whereOf(s).a > 0).map((s) => idOf(whereOf(s)));
  const done = [...new Set([...finished.map((f) => f.outcome.id), ...waits])].filter((id) => !landed.has(id) && !own.has(id));
  const open = rest.filter((s) => s.kind === "resume").map((s) => idOf(whereOf(s)));
  const line = (what: string, ids: string[]): string[] =>
    ids.length === 0 ? [] : [`${what}: ${ids.sort().join(", ")} (see ${ids.length === 1 ? "its worktree" : "their worktrees"})`];
  const message = [first.message, ...told, ...line("stopped or failed as well", stopped), ...line("finished, not landed", done), ...line("unfinished", open)].join("\n");
  return { kind: "ended", run, end: { ...first, message } };
}

/** The step after the awaited effect answered `r`. */
export function advanceWave(run: RunFacts, cfg: SdlcConfig, s: WaveState, r: EffectResult): WaveStep {
  switch (s.step) {
    case "run":
      return gathered(run, cfg, s, r);
    case "consult":
      return consulting(cfg, s.now, s.later, s.tally, stepConsult(run, s.cs, r, cfg));
    case "land": {
      const { plan, launchHead } = run;
      if (plan === null || launchHead === null) return lost(run, "opened plan");
      return queued(run, cfg, s.tally, advanceMergeQueue(s.queue, r, queueContext(run, cfg, plan, launchHead)));
    }
  }
}

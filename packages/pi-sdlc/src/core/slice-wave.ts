// One slice in a wave (amendments C4, C5, C10, C11): which open slices share a batch, how a branch gets the slice's tree onto the
// integration tip, and the branch itself, a machine that runs the slice's attempts (`slice-attempt.ts`) in its worktree until
// the slice is accepted, waits for answers, stops or fails.
//
// A branch knows nothing of its siblings and changes no fact of the run. What its attempts add to the run (questions, evidence,
// flags) it gathers and returns with its end, as JSON: the barrier (`slice-barrier.ts`) enters it for all branches in one fixed
// order, so that no order in which they ran can show. A new wave is a new session (C11), so whatever a branch needs of the
// one before it is in its start.
//
// The tree. A slice begins on the tip with a guarded reset. Work that goes on (its questions were answered, or the merged tree
// failed) is carried there in two shells: the first makes one commit of it on the old base and prints its id, the second resets the
// branch to the tip and stages that commit's changes. One shell would lose the work when pew runs it again after a cut: its
// `git add -A` would then find the tip's own tree.
// Pure: no node, pi or pew imports; states and payloads are plain data.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { blocksTurn, isSource } from "./consult.ts";
import { COMMIT_ID, clip, isObj, isStr, isStrs, questionValue, shellValue } from "./decode.ts";
import { CLEAN, GIT } from "./merge-queue.ts";
import { resumeText } from "./prompts.ts";
import type { ToldQuestion } from "./prompts.ts";
import {
  advanceAttempt, againFor, capTurn, exitMessage, fixAttempt, isAgain, isAskedTurn, isAttemptState, isWhere, redAttempt, resumeTurn,
} from "./slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptFailure, AttemptNews, AttemptState, AttemptStep, Raised, Where } from "./slice-attempt.ts";
import { isOutcome } from "./slice-merge.ts";
import type { AttemptFlags, KeptEvidence, SliceOutcome } from "./state.ts";
import type { Again, EffectResult, Restart, ScopePath, Slice, WaveBranchFinish, WaveBranchSpec, WaveBranchStep, WaveJsonValue } from "./types.ts";
import { normalizeOwnedPath, ownedPaths } from "./waves.ts";

const isListOf = (x: unknown, item: (v: unknown) => boolean): boolean => Array.isArray(x) && x.every(item);

/** How the next branch of a slice starts. `fresh`: red first on the tip, for the first time or begun again. `resume`: the turn that
 * asked, in a session that is told all its attempt has asked and the paths that rulings asked for and the file bound kept out. `rework`: a fix for `fail`. The base in `w` is the commit the slice's tree stands on; the
 * branch moves it to the tip. */
export type BranchStart =
  | { readonly kind: "fresh"; readonly w: Where }
  | { readonly kind: "resume"; readonly turn: AskedTurn; readonly told: readonly ToldQuestion[]; readonly declined: readonly ScopePath[] }
  | { readonly kind: "rework"; readonly w: Where; readonly fail: AttemptFailure };

const isTold = (x: unknown): boolean => isObj(x) && questionValue(x.question) !== null && (x.qid === null || isStr(x.qid)) && (x.answer === null || isStr(x.answer));
const isScopePath = (x: unknown): boolean => isObj(x) && isStr(x.path) && (x.role === "file" || x.role === "test");

/** A start as a state keeps it. */
export function isBranchStart(x: unknown): x is BranchStart {
  if (!isObj(x)) return false;
  switch (x.kind) {
    case "fresh": return isWhere(x.w);
    case "resume": return isAskedTurn(x.turn) && isListOf(x.told, isTold) && isListOf(x.declined, isScopePath);
    case "rework": return isAttemptState({ step: "fix_diff", w: x.w, fail: x.fail }); // what a fix begins with
    default: return false;
  }
}

export const whereOf = (s: BranchStart): Where => (s.kind === "resume" ? s.turn.w : s.w);

/** The slice of attempt `w` begins again, through no fault of the model's: the next attempt, on the same rung, no failure recorded. */
export const beginAgain = ({ left: _left, ...w }: Where, again: Again): BranchStart => ({ kind: "fresh", w: { ...w, a: w.a + 1, red: false, again } });

// ---- the batch ----

const ORDER: Readonly<Record<BranchStart["kind"], number>> = { resume: 0, rework: 1, fresh: 2 };

/** The starts of the next batch, and those that wait (C4): the resumed first, then the reworked, then the rest, each by id; one is
 * taken iff it owns no path that one taken before it owns, at most `width`. A ruling may have given two slices of a wave one path. */
export function chooseBatch(open: readonly BranchStart[], slices: readonly Slice[], width: number): { batch: BranchStart[]; rest: BranchStart[] } {
  const known = open.map((start) => ({ start, slice: slices[whereOf(start).index] }));
  known.sort((x, y) => ORDER[x.start.kind] - ORDER[y.start.kind] || (x.slice.id < y.slice.id ? -1 : 1));
  const taken = new Set<string>();
  const batch: BranchStart[] = [];
  const rest: BranchStart[] = [];
  for (const { start, slice } of known) {
    const paths = [...ownedPaths(slice)];
    if (batch.length >= width || paths.some((p) => taken.has(p))) {
      rest.push(start);
      continue;
    }
    batch.push(start);
    for (const p of paths) taken.add(p);
  }
  return { batch, rest };
}

/** The paths a ruling added that touch `slice`: finished beside them, it was built on a scope that no longer holds. */
export function metPaths(slice: Slice, added: readonly string[]): string[] {
  const owned = ownedPaths(slice);
  return [...new Set(added.filter((p) => owned.has(normalizeOwnedPath(p))))];
}

// ---- the tree of the slice on the tip ----

/** Exit codes of the commands below that git itself does not use. */
const REFUSED = 3;
const CONFLICT = 4;

const refuse = (why: string): string => `{ echo ${q(`${why}: nothing was changed`)} >&2; exit ${REFUSED}; }; `;
const onBranch = (branch: string): string => `[ "$(git symbolic-ref -q HEAD)" = ${q(`refs/heads/${branch}`)} ] || ${refuse(`the checkout is not on ${branch}`)}`;
const toTip = (tip: string): string => `${GIT} reset -q --hard ${q(tip)} && ${CLEAN}`;

/** The guarded reset: `branch`, which must be checked out, and its tree at `tip`; what git ignores stays. */
export const resetCmd = (branch: string, tip: string): ShellCommand => gitCmd(onBranch(branch) + toTip(tip));

/** The guarded reset of a branch that only goes forward, for the start of an inline slice: like `git merge --ff-only` it refuses to
 * leave a commit behind. Unlike it, it goes over the half-written tree of a run of itself that was cut. */
export const forwardCmd = (branch: string, tip: string): ShellCommand =>
  gitCmd(
    `${onBranch(branch)}git merge-base --is-ancestor HEAD ${q(tip)} || { s=$?; [ $s -ne 1 ] || ${refuse(`${branch} has commits that ${tip} has not`)}exit $s; }; ` +
      toTip(tip),
  );

/** The slice's whole work since `base`, committed or not, as one commit on `base`, whose id it prints. The checkout must be on
 * `branch` and descend from `base`; it stays as it is, but for the index. */
export const carryCmd = (branch: string, base: string): ShellCommand =>
  gitCmd(
    `${onBranch(branch)}git merge-base --is-ancestor ${q(base)} HEAD || ${refuse(`HEAD is not a descendant of ${base}`)}` +
      `${GIT} add -A && t=$(${GIT} write-tree) && ${GIT} commit-tree "$t" -p ${q(base)} -m 'sdlc: unfinished work'`,
  );

/** `branch` at `tip` with the changes of the commit `work` staged on it; a conflict leaves the tip's tree. */
export const applyCmd = (branch: string, tip: string, work: string): ShellCommand =>
  gitCmd(
    `${onBranch(branch)}{ ${toTip(tip)}; } || exit $?; ${GIT} cherry-pick --no-commit ${q(work)}; s=$?; ` +
      `[ $s -ne 1 ] || { { ${toTip(tip)}; } || exit 1; exit ${CONFLICT}; }; exit $s`,
  );

/** How one of the three commands ended: `refused` (the checkout is out of bounds, `why` says how) and `conflict` left nothing half done. */
export type Move = { readonly kind: "ok" } | { readonly kind: "refused"; readonly why: string } | { readonly kind: "conflict" } | { readonly kind: "failed" };

export function readMove(out: ShellOutput): Move {
  switch (out.exitCode) {
    case 0: return { kind: "ok" };
    case REFUSED: return { kind: "refused", why: clip(out.stderr.trim()) };
    case CONFLICT: return { kind: "conflict" };
    default: return { kind: "failed" };
  }
}

// ---- what a branch hands over ----

/** What the attempts of a branch add to the run, each in the order it came. Of the questions that block, only those of the turn the
 * branch ended on still wait for an answer; the turns of the others the branch has ended itself (the round cap). */
export interface BranchNews {
  readonly raised: readonly Raised[];
  readonly evidence: readonly KeptEvidence[];
  readonly flags: readonly AttemptFlags[];
  /** A restart that the branch decided (its unfinished work met a conflict); absent: none. The barrier's own it tells itself. */
  readonly restart?: Restart;
}

/** How a branch ended: the slice accepted, with the attempt that was; a turn that waits for answers, its questions the last raised;
 * the slice's stop, `failed` being the number of the attempt that failed last; or a failure of the run's. */
export type BranchEnd = { readonly news: BranchNews } & (
  | { readonly kind: "accepted"; readonly w: Where; readonly outcome: SliceOutcome }
  | { readonly kind: "asked"; readonly turn: AskedTurn }
  | { readonly kind: "stopped"; readonly failed: number; readonly message: string }
  | { readonly kind: "failed"; readonly message: string }
);

const NO_NEWS: BranchNews = { raised: [], evidence: [], flags: [] };
/** The code of a slice's stop; any other code is a failure of the run's. */
const STOPPED = "HUMAN_STOP";
const FAILED = "SLICE_FAILED";

function add(news: BranchNews, s: AttemptNews): BranchNews {
  return {
    ...news,
    raised: s.raised === null ? news.raised : [...news.raised, s.raised],
    evidence: [...news.evidence, ...s.evidence],
    flags: [...news.flags, ...s.flags],
  };
}

/** A copy that shares nothing with the state it was made from, so that pew can take it. */
const json = (x: object): WaveJsonValue => JSON.parse(JSON.stringify(x)) as WaveJsonValue;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isRestart = (x: unknown): boolean => isObj(x) && isStr(x.sliceId) && isCount(x.attempt) && isAgain(x);

function isNews(x: unknown): x is BranchNews {
  if (!isObj(x)) return false;
  return (
    isListOf(x.raised, (r) => isObj(r) && isListOf(r.questions, (v) => questionValue(v) !== null) && isSource(r.source)) &&
    isListOf(x.evidence, (e) => isObj(e) && isStr(e.label) && isStr(e.content)) &&
    isListOf(x.flags, (f) => isObj(f) && isStr(f.sliceId) && [f.attempt, f.hygiene, f.tamper].every(isCount) && isStrs(f.lines) && typeof f.failed === "boolean") &&
    (x.restart === undefined || isRestart(x.restart))
  );
}

/** The end of the branch of slice `id` in the wave runner's outcome of it. The runner fails a branch too, with a code and no payload. */
function readEnd(o: Record<string, unknown>, id: string): BranchEnd {
  const p = isObj(o.payload) ? o.payload : {};
  const news = isNews(p.news) ? p.news : null;
  if (o.status === "failed" && isStr(o.code) && isStr(o.message)) {
    if (news !== null && o.code === STOPPED && isCount(p.failed)) return { kind: "stopped", news, failed: p.failed, message: o.message };
    if (news !== null && o.code === FAILED) return { kind: "failed", news, message: o.message };
    return { kind: "failed", news: news ?? NO_NEWS, message: `slice ${id}: ${clip(`${o.code}: ${o.message}`)}` };
  }
  if (news !== null && o.status === "completed" && isWhere(p.w) && isOutcome(p.outcome) && p.outcome.id === id) return { kind: "accepted", news, w: p.w, outcome: p.outcome };
  if (news !== null && o.status === "paused" && isAskedTurn(p.turn) && news.raised.length > 0) return { kind: "asked", news, turn: p.turn };
  return { kind: "failed", news: news ?? NO_NEWS, message: `slice ${id}: unexpected result (the end of its branch)` };
}

/** The ends of the branches of wave `wave`, one per id of `ids` (ascending), or null for a value that is no answer of this wave. */
export function readWave(value: unknown, wave: number, ids: readonly string[]): BranchEnd[] | null {
  if (!isObj(value) || value.waveIndex !== wave || !Array.isArray(value.outcomes) || value.outcomes.length !== ids.length) return null;
  const ends: BranchEnd[] = [];
  for (const [i, o] of (value.outcomes as readonly unknown[]).entries()) {
    if (!isObj(o) || o.id !== ids[i]) return null;
    ends.push(readEnd(o, ids[i]));
  }
  return ends;
}

// ---- the branch ----

/** Which effect the branch awaits: a command that brings the tree to the tip (`start` names the wave already, its base is the one the
 * tree stands on), or an attempt's. `news`: what the attempts have added so far. */
export interface BranchState {
  readonly news: BranchNews;
  readonly at: { readonly step: "start" | "carry" | "apply"; readonly start: BranchStart } | { readonly step: "attempt"; readonly s: AttemptState };
}

export function isBranchState(x: unknown): x is BranchState {
  if (!isObj(x) || !isNews(x.news) || !isObj(x.at)) return false;
  switch (x.at.step) {
    case "start": return isBranchStart(x.at.start) && x.at.start.kind === "fresh";
    case "carry":
    case "apply": return isBranchStart(x.at.start) && x.at.start.kind !== "fresh";
    case "attempt": return isAttemptState(x.at.s);
    default: return false;
  }
}

const inWave = (s: BranchStart, over: Partial<Where>): BranchStart =>
  s.kind === "resume" ? { ...s, turn: { ...s.turn, w: { ...s.turn.w, ...over } } } : { ...s, w: { ...s.w, ...over } };

type Step = WaveBranchStep<BranchState>;
const LABELS = { start: "start of", carry: "unfinished work of", apply: "the work of" } as const;

/** The branch of slice `c.slice` in wave `wave`, from `start` on the integration's commit `tip`. */
export function waveBranch(cfg: SdlcConfig, c: AttemptCtx, start: BranchStart, tip: string, wave: number): WaveBranchSpec<BranchState> {
  const { id } = c.slice;

  const end = (outcome: WaveBranchFinish): Step => ({ done: true, outcome });
  const failed = (news: BranchNews, message: string): Step => end({ status: "failed", code: FAILED, message, payload: json({ news }) });
  const stopped = (news: BranchNews, attempt: number, message: string): Step => end({ status: "failed", code: STOPPED, message, payload: json({ news, failed: attempt }) });

  function ask(at: Exclude<BranchState["at"], { step: "attempt" }>, command: () => ShellCommand): Step {
    const { a } = whereOf(at.start);
    try {
      return { done: false, state: { news: NO_NEWS, at }, effect: { kind: "shell", label: `${at.step}:${id}:${a}`, worktree: c.name, ...command() } };
    } catch (e) {
      // a text that cannot be quoted: the run fails, it does not throw
      if (!(e instanceof RangeError)) throw e;
      return failed(NO_NEWS, `${whatOf(at)}: ${clip(e.message)}`);
    }
  }
  const whatOf = ({ step, start }: { readonly step: keyof typeof LABELS; readonly start: BranchStart }): string =>
    `${LABELS[step]} slice ${id}${step === "apply" ? " on the accepted slices" : ""} (attempt ${whereOf(start).a})`;

  /** An attempt's step: `w` is the attempt it belongs to. */
  function follow(before: BranchNews, w: Where, s: AttemptStep): Step {
    const news = add(before, s);
    switch (s.kind) {
      case "effect": return { done: false, state: { news, at: { step: "attempt", s: s.state } }, effect: s.effect };
      case "accepted": return end({ status: "completed", payload: json({ news, w, outcome: s.outcome }) });
      case "stopped": return stopped(news, s.failed, s.message);
      case "failed": return failed(news, s.message);
      case "asked": {
        if (s.turn.round <= cfg.workflows.hybrid.guardian.maxRoundsPerTurn) return end({ status: "paused", reason: "consult", payload: json({ news, turn: s.turn }) });
        // the machine's ids are issued at the barrier: the worker's own names are all the branch has
        const open = s.raised.questions.filter((x) => blocksTurn(x, s.raised.source)).map((x) => ({ name: x.id, text: x.question }));
        return follow(news, w, capTurn(cfg, c, s.turn, open));
      }
    }
  }
  /** A red-first attempt on the tip. `news` holds a restart that this branch decided; one of the barrier's it has told itself. */
  const begin = (w: Where, news: BranchNews = NO_NEWS): Step => follow(news, w, redAttempt(cfg, c, w));

  /** The tree is on the tip: the slice goes on. */
  function onTip(s: BranchStart): Step {
    const moved = inWave(s, { base: tip });
    switch (moved.kind) {
      case "fresh": return begin(moved.w);
      case "resume": return follow(NO_NEWS, moved.turn.w, resumeTurn(cfg, c, moved.turn, resumeText(moved.told, moved.declined)));
      case "rework": return follow(NO_NEWS, moved.w, fixAttempt(cfg, c, moved.w, moved.fail));
    }
  }

  function moved({ step, start: s }: Exclude<BranchState["at"], { step: "attempt" }>, r: EffectResult): Step {
    const what = whatOf({ step, start: s });
    if (!r.ok) return failed(NO_NEWS, `${what}: ${clip(`${r.code}: ${r.message}`)}`);
    const out = shellValue(r.value);
    if (out === null) return failed(NO_NEWS, `${what}: unexpected result (a shell result)`);
    const read = readMove(out);
    switch (read.kind) {
      case "refused": return stopped(NO_NEWS, whereOf(s).a, `${what}: ${read.why}`);
      case "failed": return failed(NO_NEWS, exitMessage(what, out));
      case "conflict": {
        // the slice begins again on the tip, which the command has left; the fix that never ran leaves its number to that attempt
        const w = { ...whereOf(s), base: tip };
        const again = againFor("conflict", []); // the command names no paths
        const next = s.kind === "resume" ? whereOf(beginAgain(w, again)) : { ...w, again };
        return begin(next, { ...NO_NEWS, restart: { sliceId: id, attempt: next.a, ...again } });
      }
      case "ok": {
        if (step !== "carry") return onTip(s);
        const work = out.stdout.trim();
        return COMMIT_ID.test(work) ? ask({ step: "apply", start: s }, () => applyCmd(c.branch, tip, work)) : failed(NO_NEWS, `${what}: unexpected result (a commit id)`);
      }
    }
  }

  return {
    id,
    worktree: c.name,
    priority: c.slice.estImplLines,
    start() {
      const s = inWave(start, { wave });
      return s.kind === "fresh" ? ask({ step: "start", start: s }, () => resetCmd(c.branch, tip)) : ask({ step: "carry", start: s }, () => carryCmd(c.branch, whereOf(s).base));
    },
    advance(state, r) {
      const unchecked: unknown = state;
      if (!isBranchState(unchecked)) return failed(NO_NEWS, `branch of slice ${id}: unknown state`);
      const { news, at } = unchecked;
      return at.step === "attempt" ? follow(news, at.s.w, advanceAttempt(cfg, c, at.s, r)) : moved(at, r);
    },
  };
}

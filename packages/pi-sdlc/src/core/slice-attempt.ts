// The attempt of one slice (spec §3 rows 5 to 7, R3 to R5, §5.2, §5.4, §5.5, §15): from the red turn to the commit's id,
// the ladder and the reviews, as a machine of its own over plain data, without a run around it. The slices phase runs it
// inline (`phase-slices.ts`); a branch of a wave can run the same one.
//
// The red turn and its check (which must fail), the green turn in the same session, the checkout (the slice's branch; the
// implementer's own commits are folded back into the index), and the gates in order: scope, the slice's
// check, the suite check, the staged diff (its paths too; with `review.tamper = "fail"` a tamper flag of it ends the attempt
// as `test_tamper`, R3 (c′)) in chunks and every active review gate (one agent per chunk, carrying the diff's flags, one
// evidence per gate), then the commit of the reviewed tree and the commit's id. pew commits the worktree after every agent of the
// scope (its runtime snapshot, v0.2.1): the diff read records the tree the gates review, and the commit folds whatever was committed
// since back into the index and commits that tree only (spec §3 R3 (e)). Every agent of a slice carries the prompt
// extras and the guides of the slice's languages (`slice-review.ts`); a fix runs on its own handle `<sliceId>-f<a>`. Every effect
// runs in the slice's own scope.
//
// Where an attempt fails, `nextAttempt` is the one place that decides what follows (spec §5.2): the ladder
// (`nextRung` over the rungs `R` and the history the state keeps) names the next rung, or the slice stops.
// The next attempt is a fix (the staged diff is read, then the fix turn runs on the new rung in a fresh session, the tree kept) or,
// after `not_red`, a red-first attempt on a tree reset to the slice's base. Before either, a checkout that
// the failed turn may have changed is verified (R3, R4). A review agent that fails is not an attempt's
// failure (spec §15): the run fails.
//
// A red, green or fix turn whose result asks a blocking question runs no red check and no gate for it: the attempt hands the
// turn over (`asked`) and goes on where its caller says (`answerTurn`, `resumeTurn`, `capTurn`). It does not know who
// answers, how questions are numbered, what another slice does or what becomes of a slice that stops. What its results add to
// the run (questions, evidence, flags) comes with the next step, whatever that is.
// Pure: no node, pi or pew imports.
import { checkCmd, classifyCheck, classifyRead, gitCmd, q, readCmd, userCheckCmd } from "./commands.ts";
import type { CheckVerdict, ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { blocksTurn } from "./consult.ts";
import { CLIP_BYTES, COMMIT_ID, clip, findingValue, implValue, isObj, isStr, isStrs, reviewValue, shellValue } from "./decode.ts";
import { nextRung, redRequired, rungs } from "./ladder.ts";
import type { Attempt } from "./ladder.ts";
import { classifyShellGateCheck } from "./merge-queue.ts";
import { countImplLines, parseDiff, quotePath } from "./plan.ts";
import { fixPrompt, implementPrompt } from "./prompts.ts";
import { diffFlags, flagLines } from "./review-flags.ts";
import { physical } from "./routing.ts";
import { checkTail, sig as sigOf } from "./signature.ts";
import type { FailureDetail } from "./signature.ts";
import type { AttemptFlags, KeptEvidence, SliceOutcome } from "./state.ts";
import { askReview, afterReview, chunksOf, evidenceLabel, extrasOf, gatesOf, guidesOf, judgeEvidence } from "./slice-review.ts";
import type { EvidenceStep, GateRun, ReviewCtx, ReviewStep } from "./slice-review.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import { oneLine } from "./text.ts";
import { FAILURE_KINDS } from "./types.ts";
import type { Again, CheckRecord, Effect, EffectResult, FailureKind, Finding, ImplReport, LedgerSource, Question, Review, RunInput, Slice } from "./types.ts";

/** What an attempt reads of the run it belongs to: the slice as its scope stands now, the scope its effects run in and the git
 * branch of it, and what its prompts carry. The caller builds it again for every step: a ruling may have extended the slice. */
export interface AttemptCtx extends ReviewCtx {
  readonly input: RunInput;
  readonly suiteCheck: string | null;
  readonly branch: string;
}

/** A failed attempt as the history keeps it: the ladder's record (the rung it ran on and the failure it
 * left) and `red`, whether red was established in it (R4). */
export interface FailedAttempt extends Attempt {
  readonly red: boolean;
}

/** One attempt of one slice, with what the ladder needs (spec §5.2): the slice's position in the plan (its caller's: the attempt
 * does not read it), the attempt's number `a`, the rung it runs on (an index into `rungs`, which is `R` as aliases, kept here and
 * never computed again), `red` (red is established on the tree the attempt works on: its red check failed, or it
 * is a fix, which follows an attempt whose red was established, R4) and the attempts that failed before it: at most `a`, for one
 * that ended without a failure and was begun again counts in `a` only. `base` is the commit the slice starts from; `wave` the
 * wave the attempt runs in, whose number its sessions carry (no session is used in two waves), or null in the serial run.
 * `again`: why the slice began again, the last time it did (the red and green turns are told); absent: it never did.
 * `left`: the majors of the gates that this attempt has passed, for the fix if it fails later; absent: none. */
export interface Where {
  readonly index: number;
  readonly a: number;
  readonly rung: number;
  readonly red: boolean;
  readonly rungs: readonly string[];
  readonly history: readonly FailedAttempt[];
  readonly base: string;
  readonly wave: number | null;
  readonly again?: Again;
  readonly left?: readonly Finding[];
}

/** How many paths of an `Again` are kept, and how much of each. */
const AGAIN_FILES = 10;
const AGAIN_FILE_BYTES = 200;

export const againFor = (why: Again["why"], files: readonly string[]): Again => ({
  why,
  files: files.slice(0, AGAIN_FILES).map((f) => clip(f, AGAIN_FILE_BYTES)),
  more: Math.max(0, files.length - AGAIN_FILES),
});

/** What a failed attempt leaves (spec §5.2): its kind, the text that identifies it (the signature's
 * detail) and the findings of the reviews that blocked it (a fix prompt carries them), with the other majors of the
 * attempt's gates in `also`; after a round cap the
 * text of each question still blocking, in id order (the fix prompt lists them, M6.21a review M2). */
export interface AttemptFailure extends FailureDetail {
  readonly findings: readonly Finding[];
  readonly also?: readonly Finding[];
  readonly blocking?: readonly string[];
}

/** The turns that may ask a blocking question (spec R7): the red and the green turn on the attempt's implement
 * handle, the fix turn on its fix handle. */
export type Turn = "red" | "green" | "fix";

/** A turn that asked, with what it takes to go on with it: the `round` (1-based) its questions open, the `guides` its handle was
 * created with (every later send on the handle carries them, whatever a ruling added to the slice since; rev 6.17 N3), and what a
 * session that has not seen the turn must be told besides: a green turn the red check's output, a fix turn the failure. */
export type AskedTurn = { w: Where; round: number; guides: string[] } & (
  | { turn: "red" }
  | { turn: "green"; redOutput: string }
  | { turn: "fix"; fail: AttemptFailure }
);

/** The rest of a fix turn that is asked again in a session of its own: its round, and the text that follows its prompt. */
interface Resume {
  readonly round: number;
  readonly text: string;
}

/** Which effect the attempt awaits. A `report` is the green turn's answer, `checked` the record of the slice's check, which passed.
 * In a `review` step the effect is chunk `chunk` (1-based, of `total`)
 * of the gate at position `gate` of the attempt's active gates and `reviews` are the answers for the chunks
 * before it; the gates and the chunks are worked out again from `diff` and the config, which hold the
 * same facts at every step. In an `evidence` step the gate's `reviews` (every chunk's) are being stored as
 * `content`.
 *
 * After a failed attempt (the ladder named a rung) `w` is the attempt that runs next and `fail` what the
 * failed one left. `settle_head` reads the checkout, which a turn of the failed attempt may have changed;
 * it leads to `reset` (a red-first attempt: the tree back to the slice's base) or, for a fix, to
 * `settle_fold` (HEAD is ahead of the base: fold the commits into the index) and `fix_diff` (the staged
 * diff the fix prompt carries); `fix` is the fix turn. A fix after a failure that came after the
 * checkout was read goes to `fix_diff` at once.
 *
 * An `answer` is the send that goes on with a turn that asked; its result is the turn's. */
export type AttemptState =
  | { step: "red"; w: Where; guides: string[] }
  | { step: "red_check"; w: Where; guides: string[] }
  | { step: "green"; w: Where; guides: string[]; redOutput: string }
  | { step: "settle_head"; w: Where; fail: AttemptFailure }
  | { step: "settle_fold"; w: Where; fail: AttemptFailure }
  | { step: "reset"; w: Where }
  | { step: "fix_diff"; w: Where; fail: AttemptFailure; resume?: Resume }
  | { step: "fix"; w: Where; guides: string[]; fail: AttemptFailure }
  | ({ step: "answer" } & AskedTurn)
  | { step: "head"; w: Where; report: ImplReport }
  | { step: "uncommit"; w: Where; report: ImplReport }
  | { step: "status"; w: Where; report: ImplReport }
  | { step: "check"; w: Where; report: ImplReport }
  | { step: "suite"; w: Where; report: ImplReport; checked: CheckRecord }
  | { step: "diff"; w: Where; report: ImplReport; checked: CheckRecord }
  | ReviewStep<Where>
  | EvidenceStep<Where>
  | ({ step: "commit"; w: Where } & Reviewed)
  | ({ step: "commit_id"; w: Where } & Reviewed);

/** What is known of the slice once its gates passed: the tree they reviewed is the one that is committed. */
interface Reviewed {
  implLines: number;
  audited: boolean;
  tree: string;
  checked: CheckRecord;
}

/** Questions as the worker or the reviewer asked them, under its own ids, blocking or not. */
export interface Raised {
  readonly questions: readonly Question[];
  readonly source: LedgerSource;
}

/** What the result just handled adds to the run. Each piece is handed over once, with the step that follows it, a failure or a
 * stop too: the attempt keeps none of it. */
export interface AttemptNews {
  readonly raised: Raised | null;
  readonly evidence: readonly KeptEvidence[];
  readonly flags: readonly AttemptFlags[];
}

/** One step of an attempt: the next effect with the state that awaits it; a turn that waits for the answers to the blocking ones among
 * the questions it raised; the slice's outcome; the slice's stop (the ladder's end or a checkout out of
 * bounds), `failed` being the number of the attempt that failed last; or the run's failure. */
export type AttemptStep = AttemptNews & (
  | { readonly kind: "effect"; readonly state: AttemptState; readonly effect: Effect }
  | { readonly kind: "asked"; readonly turn: AskedTurn; readonly raised: Raised }
  | { readonly kind: "accepted"; readonly outcome: SliceOutcome }
  | { readonly kind: "stopped"; readonly failed: number; readonly message: string }
  | { readonly kind: "failed"; readonly message: string }
);
/** The steps that wait for no answer. */
type Unasked = Exclude<AttemptStep, { kind: "asked" }>;
type Failed = Extract<AttemptStep, { kind: "failed" }>;

const NO_NEWS: AttemptNews = { raised: null, evidence: [], flags: [] };
const effect = (state: AttemptState, e: Effect): Unasked => ({ kind: "effect", ...NO_NEWS, state, effect: e });
const failed = (message: string): Failed => ({ kind: "failed", ...NO_NEWS, message });
const stopped = (attempt: number, message: string): Unasked => ({ kind: "stopped", ...NO_NEWS, failed: attempt, message });
const withNews = (s: Unasked, news: Partial<AttemptNews>): Unasked => ({ ...s, ...news });

/** The run's failure for a state that lacks a fact it was built with. */
export const lostFact = (fact: string): string => `slices phase: the state has no ${fact}`;

// ---- the guards on a state that was handed back ----

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isRound = (v: unknown): v is number => isCount(v) && v >= 1;
const isKind = (x: unknown): x is FailureKind => FAILURE_KINDS.some((k) => k === x);

function isFailedAttempt(x: unknown): x is FailedAttempt {
  if (!isObj(x) || !isCount(x.rung) || typeof x.red !== "boolean" || !isObj(x.failure)) return false;
  return isKind(x.failure.kind) && isStr(x.failure.sig);
}

/** The ladder's own conditions on the history (`nextRung` throws otherwise): the rungs of the failed
 * attempts and the one that runs next are strictly increasing indices of `rungs`. */
const climbs = (rung: number, history: readonly FailedAttempt[]): boolean =>
  history.every((h, i) => h.rung > (i === 0 ? -1 : history[i - 1].rung)) && rung > (history.at(-1)?.rung ?? -1);

export const isAgain = (x: unknown): x is Again =>
  isObj(x) && (x.why === "conflict" || x.why === "ruling") && isStrs(x.files) && isCount(x.more);

export function isWhere(x: unknown): x is Where {
  if (!isObj(x) || !isCount(x.index) || !isCount(x.a) || !isCount(x.rung) || typeof x.red !== "boolean") return false;
  if (!isStr(x.base) || !COMMIT_ID.test(x.base) || !(x.wave === null || isCount(x.wave))) return false;
  if (!isStrs(x.rungs) || x.rung >= x.rungs.length) return false;
  if (!Array.isArray(x.history) || x.history.length > x.a || !x.history.every(isFailedAttempt)) return false;
  if ((x.again !== undefined && !isAgain(x.again)) || (x.left !== undefined && !isFindings(x.left))) return false;
  return climbs(x.rung, x.history);
}

/** An attempt that follows a failed one: a fix, or a red-first attempt after `not_red`. */
const isLater = (x: unknown): x is Where => isWhere(x) && x.history.length >= 1;

const isFindings = (x: unknown): x is Finding[] => Array.isArray(x) && x.every((f) => findingValue(f) !== null);

function isFailure(x: unknown): x is AttemptFailure {
  const blocking: unknown = isObj(x) ? x.blocking : undefined;
  return (
    isObj(x) && isKind(x.kind) && isStr(x.detail) && isFindings(x.findings) && (x.also === undefined || isFindings(x.also)) &&
    (blocking === undefined || (Array.isArray(blocking) && blocking.every(isStr)))
  );
}

/** A turn that asked, as `AttemptStep` hands it over; a fix turn belongs to an attempt that follows a failed one. */
export function isAskedTurn(x: unknown): x is AskedTurn {
  if (!isObj(x) || !isWhere(x.w) || !isRound(x.round) || !isStrs(x.guides)) return false;
  switch (x.turn) {
    case "red": return true;
    case "green": return isStr(x.redOutput);
    case "fix": return isLater(x.w) && isFailure(x.fail);
    default: return false;
  }
}

const isReport = (x: unknown): x is ImplReport => implValue(x) !== null;
/** A tree id as `git write-tree` prints it (the object format of a commit id). */
const isTree = (x: unknown): x is string => isStr(x) && COMMIT_ID.test(x);
const isReviews = (x: unknown): x is Review[] => Array.isArray(x) && x.every((r) => reviewValue(r) !== null);
/** The record of a slice's check that passed. */
const isChecked = (x: unknown): x is CheckRecord =>
  isObj(x) && isStr(x.gateId) && x.scope === "slice_gate" && x.status === "PASS" && x.exitCode === 0 && isCount(x.durationMs) &&
  [x.command, x.skipReason, x.artifactSha256, x.failureSignature].every((v) => v === null);
const isResume = (x: unknown): x is Resume => isObj(x) && isRound(x.round) && isStr(x.text);

/** A state of an attempt, as far as `advanceAttempt` reads it. */
export function isAttemptState(x: unknown): x is AttemptState {
  if (!isObj(x) || !isStr(x.step)) return false;
  switch (x.step) {
    case "red":
    case "red_check":
      return isWhere(x.w) && isStrs(x.guides);
    case "green":
      return isWhere(x.w) && isStrs(x.guides) && isStr(x.redOutput);
    case "reset":
      return isLater(x.w);
    case "settle_head":
    case "settle_fold":
      return isLater(x.w) && isFailure(x.fail);
    case "fix_diff":
      return isLater(x.w) && isFailure(x.fail) && (x.resume === undefined || isResume(x.resume));
    case "fix":
      return isLater(x.w) && isFailure(x.fail) && isStrs(x.guides);
    case "answer":
      return isAskedTurn(x);
    case "head":
    case "uncommit":
    case "status":
    case "check":
      return isWhere(x.w) && isReport(x.report);
    case "suite":
    case "diff":
      return isWhere(x.w) && isReport(x.report) && isChecked(x.checked);
    case "review":
      return (
        isWhere(x.w) && isReport(x.report) && isChecked(x.checked) && isStr(x.diff) && isTree(x.tree) && isCount(x.implLines) && isCount(x.gate) &&
        isCount(x.chunk) && isCount(x.total) && x.chunk >= 1 && x.chunk <= x.total && isReviews(x.reviews)
      );
    case "evidence":
      return (
        isWhere(x.w) && isReport(x.report) && isChecked(x.checked) && isStr(x.diff) && isTree(x.tree) && isCount(x.implLines) && isCount(x.gate) &&
        isReviews(x.reviews) && isStr(x.content)
      );
    case "commit":
    case "commit_id":
      return isWhere(x.w) && isCount(x.implLines) && typeof x.audited === "boolean" && isTree(x.tree) && isChecked(x.checked);
    default:
      return false;
  }
}

// ---- effects and their answers ----

/** How a command ended, for a message. */
export const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** How a failure names the effect that was awaited (spec §15). */
function whatOf(s: AttemptState, cfg: SdlcConfig, c: AttemptCtx): string {
  const id = c.slice.id;
  const on = `slice ${id} (attempt ${s.w.a})`;
  const gate = (n: number): string => gatesOf(cfg, c, s.w)[n]?.name ?? "?";
  switch (s.step) {
    case "red": return `red turn of ${on}`;
    case "red_check": return `red check of ${on}`;
    case "green": return `green turn of ${on}`;
    case "settle_head": return `checkout of slice ${id} before attempt ${s.w.a}`;
    case "settle_fold": return `folding the commits of slice ${id} into the tree before attempt ${s.w.a}`;
    case "reset": return `reset of slice ${id} before attempt ${s.w.a}`;
    case "fix_diff": return `staged diff of slice ${id} before attempt ${s.w.a}`;
    case "fix": return `fix turn of ${on}`;
    case "answer": return `answer to the ${s.turn} turn of ${on}`;
    case "head": return `git HEAD of ${on}`;
    case "uncommit": return `folding the commits of ${on} into the tree`;
    case "status": return `git status of ${on}`;
    case "check": return `check of ${on}`;
    case "suite": return `suiteCheck of ${on}`;
    case "diff": return `staged diff of ${on}`;
    case "review": return `review gate ${gate(s.gate)}, chunk ${s.chunk}/${s.total} of ${on}`;
    case "evidence": return `evidence ${evidenceLabel(gate(s.gate), c, s.w)}`;
    case "commit": return `commit of ${on}`;
    case "commit_id": return `HEAD of slice ${id} after its commit`;
  }
}

/** The shell effect of state `s`, in the slice's scope. A command the config cannot
 * bound (or a text that cannot be quoted) is a RangeError of the builders: the run fails instead of throwing,
 * as in the plan phase. */
function ask(cfg: SdlcConfig, c: AttemptCtx, s: AttemptState, label: string, build: () => ShellCommand): Unasked {
  try {
    return effect(s, { kind: "shell", label, worktree: c.name, ...build() });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return failed(`${whatOf(s, cfg, c)}: ${clip(e.message)}`);
  }
}

/** A command text of the plan that is run as a check: bounded by the config's check timeout, the checkout's new files marked
 * intent-to-add first (v0.1.1, spec §5.5: a check that reads the index must see what the agents just created). */
const bounded = (cfg: SdlcConfig, cmd: string): (() => ShellCommand) => () => userCheckCmd(cmd, cfg.timeouts.checkMs);

/** A check's verdict, or the run's failure when the command cannot be classified with this config. */
function classify(what: string, out: ShellOutput, cfg: SdlcConfig): CheckVerdict | Failed {
  try {
    return classifyCheck(out, cfg.timeouts.checkMs);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return failed(`${what}: ${clip(e.message)}`);
  }
}

/** The output of a check as the failure keeps it: stdout, then stderr. */
const outputOf = (out: ShellOutput): string => [out.stdout, out.stderr].filter((s) => s.trim() !== "").join("\n");

/** The detail of a timeout or of a check that could not run: the classification's own text, and for an `error` the
 * last line of stderr (one line, at most ERROR_LINE_BYTES), where the marking or the shell says why. */
const ERROR_LINE_BYTES = 300;
function verdictDetail(v: { outcome: "timeout" | "error"; detail: string }, out: ShellOutput): string {
  if (v.outcome !== "error") return v.detail;
  const last = out.stderr.split("\n").map(oneLine).filter((l) => l !== "").at(-1);
  return last === undefined ? v.detail : `${v.detail}: ${clip(last, ERROR_LINE_BYTES)}`;
}

/** The failure a check's verdict stands for, or null for a pass. A timeout or a check that could not
 * run carries the classification's own detail; a failing check the last 8 KiB of its output. */
function checkFailure(kind: FailureKind, v: CheckVerdict, out: ShellOutput): AttemptFailure | null {
  switch (v.outcome) {
    case "pass": return null;
    case "fail": return { kind, detail: checkTail(outputOf(out)), findings: [] };
    case "timeout":
    case "error": return { kind, detail: verdictDetail(v, out), findings: [] };
  }
}

/** The kinds whose detail is a check's output: a message shows its last kilobyte, where a summary comes
 * last; any other detail shows its first. */
const OUTPUT_KINDS: readonly FailureKind[] = ["not_red", "check_failed", "regression", "tool_claim", "commit_failed"];

/** What an implementer turn's agent failure (pew `AGENT_FAILED`, `AGENT_TIMEOUT`, `RESULT_INVALID`, the turn
 * budget; spec §15) is, by the step awaited. A red turn that failed leaves no red check: `not_red`, so that red
 * is required again (R4); a green or a fix turn is the implementer's `agent_failed`. */
const AGENT_FAULTS = new Map<string, { kind: FailureKind; lead: string }>([
  ["red", { kind: "not_red", lead: "the red turn failed: " }],
  ["green", { kind: "agent_failed", lead: "" }],
  ["fix", { kind: "agent_failed", lead: "" }],
]);

/** The steps whose failure comes before the checkout was read: the failed turn (red, green or fix) may have
 * committed, or left the branch, so that the next attempt verifies the tree first; so may the commit, whose
 * ref can move before a hook ends it (`timeout`), and a blocked review gate, the step `evidence` (v0.2.1: pew committed the
 * staged index after the reviewer, its runtime snapshot; spec §3 R4). A failure of the other gates leaves the folded index
 * as it is. `head`'s own violation (v0.2.1 review M1): the turn left the slice's branch or moved HEAD off its base, and pew
 * committed the turn's work on whatever HEAD names; the checkout is read again and, still out of bounds, the slice stops, so
 * that no further agent works (and is snapshot) in a checkout the run does not own. An answered turn (`answer`) is the turn. */
const BEFORE_CHECKOUT: ReadonlySet<string> = new Set(["red", "red_check", "green", "answer", "fix", "commit", "evidence", "head"]);

/** The message of a read or git command that exited with a code the attempt (or its caller) does not handle: the run fails. */
export function exitMessage(what: string, out: ShellOutput): string {
  const why = out.stderr.trim();
  return `${what} ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`;
}

// ---- after a failure ----

/** What follows a failed attempt: the attempt that runs next with the failure its fix is told, or the message of the slice's stop. */
export type NextAttempt = { readonly next: Where; readonly fail: AttemptFailure } | { readonly stop: string };

/** The attempt `w` failed with `f` (spec §3 R3, §5.2): the ladder answers with the next rung or
 * the end. The failure goes into the history with whether red was established (R4); the next attempt is
 * red-first (`red` false) iff `redRequired` over that history, else a fix on the rung, which is told of the majors in `left` too. */
export function nextAttempt(cfg: SdlcConfig, c: AttemptCtx, w: Where, f: AttemptFailure): NextAttempt {
  const history = [...w.history, { rung: w.rung, failure: { kind: f.kind, sig: sigOf(f.kind, f.detail) }, red: w.red }];
  const next = nextRung(cfg, w.rungs, history);
  if ("stop" in next) return { stop: endMessage(c, w, f, next.why) };
  const { left, ...rest } = w;
  return { next: { ...rest, a: w.a + 1, rung: next.rung, red: !redRequired(history), history }, fail: left === undefined ? f : { ...f, also: [...left, ...(f.also ?? [])] } };
}

/** The attempt `w` failed with `f`: the next one, or the slice's stop. `settle`: the checkout may not be what the attempt left at
 * its last read of it, so that it is read again first; a red-first attempt always reads it. */
function failAttempt(cfg: SdlcConfig, c: AttemptCtx, w: Where, f: AttemptFailure, settle: boolean): Unasked {
  const n = nextAttempt(cfg, c, w, f);
  if ("stop" in n) return stopped(w.a, n.stop);
  if (settle || !n.next.red) return ask(cfg, c, { step: "settle_head", w: n.next, fail: n.fail }, `verify:${c.slice.id}:${n.next.a}`, () => headCmd(w.base));
  return askFixDiff(cfg, c, n.next, n.fail);
}

/** The run's message when the ladder ends (spec §5.2): the failed attempt's kind, whether the rungs ran out or
 * the environment is stuck, and the failure's detail (a check's output: its last kilobyte; any other: its first). */
function endMessage(c: AttemptCtx, w: Where, f: AttemptFailure, why: "exhausted" | "stuck"): string {
  const shown = OUTPUT_KINDS.includes(f.kind) ? checkTail(f.detail, CLIP_BYTES).trimEnd() : clip(f.detail);
  const end = why === "stuck" ? "the environment is stuck (the same commit failure twice)" : "the ladder ends here";
  const head = `slice ${c.slice.id}: attempt ${w.a} failed with ${f.kind}; ${end}`;
  return shown === "" ? head : `${head}\n${shown}`;
}

/** What the failed attempt `a` left, in one clause: its kind and the first line of its detail. */
function earlier(a: number, f: AttemptFailure): string {
  const line = clip(f.detail.split("\n", 1)[0].trim(), 200);
  return `attempt ${a} failed with ${f.kind}${line === "" ? "" : `: ${line}`}`;
}

/** A red-first attempt `to` after a failed one starts on the slice's base (R4): the tree is reset to it. */
const askReset = (cfg: SdlcConfig, c: AttemptCtx, to: Where): Unasked =>
  ask(cfg, c, { step: "reset", w: to }, `reset:${c.slice.id}:${to.a}`, () => gitCmd(`git reset -q --hard ${q(to.base)} && git clean -fdq`));

/** The commits the failed turn made are folded back into the index (as after the green turn, R3). */
const askFold = (cfg: SdlcConfig, c: AttemptCtx, to: Where, fail: AttemptFailure): Unasked =>
  ask(cfg, c, { step: "settle_fold", w: to, fail }, `fold:${c.slice.id}:${to.a}`, () => gitCmd(`git reset -q --soft ${q(to.base)}`));

/** The staged diff the fix prompt carries (spec §5.2): read before every fix, from the tree the fix works on. */
const askFixDiff = (cfg: SdlcConfig, c: AttemptCtx, to: Where, fail: AttemptFailure, resume?: Resume): Unasked =>
  ask(cfg, c, { step: "fix_diff", w: to, fail, ...(resume === undefined ? {} : { resume }) }, `fix-diff:${c.slice.id}:${to.a}`, () => readCmd(FIX_DIFF_CMD));

// ---- the turns ----

const stepOf = (turn: Turn): "implement" | "fix" => (turn === "fix" ? "fix" : "implement");
/** The guides of a handle that is created now. */
const newGuides = (cfg: SdlcConfig, c: AttemptCtx, turn: Turn): string[] => guidesOf(cfg, c, stepOf(turn));

/** A send of `turn` (its prompt, or the answers to its questions) on the attempt's handle for it: the red and the green turn share
 * `<sliceId>-a<a>`, a fix turn has `<sliceId>-f<a>`; in a wave the name ends in `w<wave>`. */
function turnAgent(c: AttemptCtx, w: Where, turn: Turn, prompt: string, guides: readonly string[]): Effect {
  const step = stepOf(turn);
  return {
    kind: "agent",
    label: `${step}:${c.slice.id}:${w.a}`,
    step,
    model: w.rungs[w.rung],
    prompt,
    schema: stepSchema(step),
    worktree: c.name,
    session: `${c.slice.id}-${turn === "fix" ? "f" : "a"}${w.a}${w.wave === null ? "" : `w${w.wave}`}`,
    retries: stepRetries(step),
    guides: [...guides],
  };
}

/** The red or the green turn's prompt; `redOutput` for a session that has not seen the red check. */
const turnPrompt = (cfg: SdlcConfig, c: AttemptCtx, w: Where, turn: "red" | "green", redOutput?: string): string =>
  implementPrompt(c.input, c.design, c.slice, turn, c.suiteCheck, redOutput, { ...extrasOf(cfg, c, null), again: w.again });

/** The fix turn's prompt (spec §3 row 7, R4): the failure's kind and detail, the findings of every blocking chunk, the other majors
 * of the attempt's gates and the staged diff (`null`: too large to read). After a `test_tamper` it carries the flags of the diff it shows: those that
 * failed the attempt, or, for a turn that is asked again, what is left of them; after a round cap the questions still blocking, by their text. */
function fixText(cfg: SdlcConfig, c: AttemptCtx, f: AttemptFailure, diff: string | null): string {
  const flags = f.kind === "test_tamper" && diff !== null ? diffFlags(diff, cfg.review, c.slice) : null;
  const failure = { kind: f.kind, detail: f.detail, blocking: f.blocking ?? [], also: f.also ?? [] };
  return fixPrompt(c.input, c.slice, failure, f.findings, diff, c.suiteCheck, extrasOf(cfg, c, flags));
}

/** The staged diff was read: the fix turn, or the fix turn that is asked again. */
function sendFix(cfg: SdlcConfig, c: AttemptCtx, s: Extract<AttemptState, { step: "fix_diff" }>, diff: string | null): Unasked {
  const { w, fail, resume } = s;
  const guides = newGuides(cfg, c, "fix");
  const prompt = fixText(cfg, c, fail, diff);
  if (resume === undefined) return effect({ step: "fix", w, guides, fail }, turnAgent(c, w, "fix", prompt, guides));
  return answerTurn(c, { turn: "fix", w, round: resume.round, guides, fail }, prompt + resume.text);
}

/** The turn whose result is awaited: its first result (no round yet) or that of an answer. */
function turnOf(s: Extract<AttemptState, { step: "red" | "green" | "fix" | "answer" }>): AskedTurn {
  switch (s.step) {
    case "red": return { turn: "red", w: s.w, round: 0, guides: s.guides };
    case "green": return { turn: "green", w: s.w, round: 0, guides: s.guides, redOutput: s.redOutput };
    case "fix": return { turn: "fix", w: s.w, round: 0, guides: s.guides, fail: s.fail };
    case "answer": {
      const { step: _step, ...turn } = s;
      return turn;
    }
  }
}

/** The result of the red, the green or the fix turn, or of an answer to it, which counts as the turn's (spec R7): with a blocking
 * question (and the guardian on: off, no question blocks) the turn is handed over, in its next round;
 * else it goes on: the red check, or the checkout read. */
function afterTurn(cfg: SdlcConfig, c: AttemptCtx, t: AskedTurn, report: Required<ImplReport>): AttemptStep {
  const { w, turn } = t;
  const source: LedgerSource = { step: stepOf(turn), sliceId: c.slice.id, attempt: w.a, turn, gate: null, chunk: null };
  const raised = raisedBy(report.questions, source);
  if (raised !== null && cfg.workflows.hybrid.guardian.enable && report.questions.some((x) => blocksTurn(x, source))) {
    return { kind: "asked", ...NO_NEWS, raised, turn: { ...t, round: t.round + 1 } };
  }
  const next = turn === "red"
    ? ask(cfg, c, { step: "red_check", w, guides: t.guides }, `red-check:${c.slice.id}:${w.a}`, bounded(cfg, c.slice.check))
    : ask(cfg, c, { step: "head", w, report }, `head:${c.slice.id}:${w.a}`, () => headCmd(w.base));
  return withNews(next, { raised });
}
const raisedBy = (questions: readonly Question[], source: LedgerSource): Raised | null => (questions.length === 0 ? null : { questions, source });

// ---- where an attempt begins or goes on ----

/** The first attempt of the slice at `index` of the plan, from the commit `base`, in `wave` (null: the serial run). */
export const firstWhere = (cfg: SdlcConfig, c: AttemptCtx, at: Pick<Where, "index" | "base" | "wave">): Where =>
  ({ ...at, a: 0, rung: 0, red: false, rungs: rungs(cfg, c.tier, c.slice.startAtCloud), history: [] });

/** An attempt that starts with the red turn (R4): the first one, one after `not_red`, or one begun again. The tree is at its base. */
export function redAttempt(cfg: SdlcConfig, c: AttemptCtx, w: Where): Unasked {
  const guides = newGuides(cfg, c, "red");
  return effect({ step: "red", w: { ...w, red: false }, guides }, turnAgent(c, w, "red", turnPrompt(cfg, c, w, "red"), guides));
}

/** The fix attempt `w` for the failure `fail` (`nextAttempt` made `w` of it): the staged-diff read, then the fix turn. The tree holds
 * the slice's work, staged or not, on its base. */
export const fixAttempt = (cfg: SdlcConfig, c: AttemptCtx, w: Where, fail: AttemptFailure): Unasked => askFixDiff(cfg, c, w, fail);

/** Goes on with a turn that asked, on its own handle: `prompt` is the whole send. */
export const answerTurn = (c: AttemptCtx, t: AskedTurn, prompt: string): Unasked =>
  effect({ step: "answer", ...t }, turnAgent(c, t.w, t.turn, prompt, t.guides));

/** Goes on with a turn that asked, in a session that has not seen it (`t.w` names another wave than the one it asked in, and the base
 * the tree stands on now): the turn's own prompt, then `text` as it is. A fix turn's staged diff is read again first. */
export function resumeTurn(cfg: SdlcConfig, c: AttemptCtx, t: AskedTurn, text: string): Unasked {
  if (t.turn === "fix") return askFixDiff(cfg, c, t.w, t.fail, { round: t.round, text });
  const own = turnPrompt(cfg, c, t.w, t.turn, t.turn === "green" ? t.redOutput : undefined);
  return answerTurn(c, { ...t, guides: newGuides(cfg, c, t.turn) }, own + text);
}

/** Ends a turn whose questions nobody answers any more (the round cap, spec R7): its attempt fails (`not_red` at red, `agent_failed`
 * at green and fix) on the questions in `open`, by the names they have for the reader of the message, with their texts for the fix prompt. */
export function capTurn(cfg: SdlcConfig, c: AttemptCtx, t: AskedTurn, open: readonly { readonly name: string; readonly text: string }[]): Unasked {
  const detail = `the ${t.turn} turn failed: questions still blocking after ${t.round - 1} rounds: ${open.map((x) => x.name).join(", ")}`;
  // the questions stay in the failure of every turn; only a fix prompt reads them (a red cap's next attempt is red-first)
  const fail: AttemptFailure = { kind: t.turn === "red" ? "not_red" : "agent_failed", detail, findings: [], blocking: open.map((x) => x.text) };
  return failAttempt(cfg, c, t.w, fail, true);
}

// ---- the checkout, the gates and the commit ----

/** The paths a `git status --porcelain -z` lists, in order: `XY path` per entry, NUL-terminated, and for a
 * rename or a copy (a staged one: the phase never stages before the scope gate, an implementer may have)
 * the path it came from as the next field. `-z` quotes no path. Null for text that is no such listing. */
export function parseStatus(text: string): string[] | null {
  if (text === "") return [];
  const fields = text.split("\u0000");
  if (fields.pop() !== "") return null;
  const codes = " MTADRCU?!";
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4 || !codes.includes(entry[0]) || !codes.includes(entry[1]) || entry[2] !== " ") return null;
    paths.push(entry.slice(3));
    if ("RC".includes(entry[0]) || "RC".includes(entry[1])) {
      const origin = fields[++i];
      if (origin === undefined || origin === "") return null;
      paths.push(origin);
    }
  }
  return paths;
}

/** The paths among `paths` that are no path of the slice's files or tests, each once, sorted. */
function outsideScope(slice: Slice, paths: readonly (string | null)[]): string[] {
  const scope = new Set([...slice.files, ...slice.tests]);
  return [...new Set(paths.filter((p): p is string => p !== null && p !== "" && !scope.has(p)))].sort();
}

/** The read after the green turn (spec R3 (a)): the branch HEAD is on (empty when detached), HEAD, and whether
 * `base` is an ancestor of it (1 or 0), one per line. Git plumbing: the output is three short lines. */
export const headCmd = (base: string): ShellCommand =>
  gitCmd(
    `b=$(git symbolic-ref -q HEAD); h=$(git rev-parse HEAD) || exit $?; ` +
      `git merge-base --is-ancestor ${q(base)} "$h"; s=$?; case $s in 0) d=1;; 1) d=0;; *) exit $s;; esac; ` +
      `printf '%s\\n%s\\n%s\\n' "$b" "$h" "$d"`,
  );

/** The three lines of `headCmd`, or null for any other text. */
export function parseHead(text: string): { ref: string; head: string; descends: boolean } | null {
  const lines = text.split("\n");
  if (lines.length !== 4 || lines[3] !== "") return null;
  const [ref, head, d] = lines;
  return COMMIT_ID.test(head) && (d === "0" || d === "1") ? { ref, head, descends: d === "1" } : null;
}

/** What the checkout read says (R3): HEAD is at the base, ahead of it (the base is its ancestor), or the checkout
 * is out of bounds (`detail` says how). A read that failed or that no one can read ends the run. */
type Checkout = { at: "base" } | { at: "ahead" } | { at: "violation"; detail: string };

function readCheckout(c: AttemptCtx, w: Where, what: string, out: ShellOutput): Checkout | Failed {
  if (out.exitCode !== 0) return failed(exitMessage(what, out));
  const read = parseHead(out.stdout);
  if (read === null) return failed(`${what}: unexpected result (the branch, HEAD and ancestry)`);
  if (read.ref !== `refs/heads/${c.branch}`) return { at: "violation", detail: `the checkout left branch ${c.branch}` };
  if (read.head === w.base) return { at: "base" };
  return read.descends ? { at: "ahead" } : { at: "violation", detail: `HEAD is not a descendant of ${w.base}` };
}

/** The status read, the first gate of the attempt. */
const askStatus = (cfg: SdlcConfig, c: AttemptCtx, w: Where, report: ImplReport): Unasked =>
  ask(cfg, c, { step: "status", w, report }, `status:${c.slice.id}:${w.a}`, () => readCmd(STATUS_CMD));

/** The record of the slice's check that passed (`SliceOutcome.checks`). The core has no clock: its duration is 0. */
const recordOf = (out: ShellOutput) => classifyShellGateCheck({ gateId: "slice_gate", scope: "slice_gate", exitCode: out.exitCode, durationMs: 0 });

/** The suiteCheck iff the plan has one, else the staged diff. */
function afterCheck(cfg: SdlcConfig, c: AttemptCtx, w: Where, report: ImplReport, checked: CheckRecord): Unasked {
  const suite = c.suiteCheck;
  if (suite === null) return askDiff(cfg, c, w, report, checked);
  return ask(cfg, c, { step: "suite", w, report, checked }, `suite:${c.slice.id}:${w.a}`, bounded(cfg, suite));
}

/** The scope gate's read (spec R3 (a)); finalize's cleanup gate reads the same (§9). */
export const STATUS_CMD = "git status --porcelain -z --untracked-files=all";
/** The staged diff a fix prompt shows. `core.quotePath=true` (git's default, pinned: v0.2.2 review L2): a header quotes a path
 * with a byte above 0x7f in octal, so that a worker-made name with a line separator, C1 or bidi character cannot add or reorder a
 * line of the prompt under a user's `core.quotePath=false` (`parseDiff` decodes the quoting). */
const FIX_DIFF_CMD = "git add -A && git -c diff.suppressBlankEmpty=false -c diff.renames=true -c diff.orderFile=/dev/null -c core.quotePath=true diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv";
/** The staged diff the gates review, after the tree of the staged index on a line of its own (v0.2.1: the reviewed tree, which the
 * commit must find again; spec §3 R3 (e)). */
const DIFF_CMD = FIX_DIFF_CMD.replace("git add -A && ", "git add -A && git write-tree && ");

/** The diff read's output: the reviewed tree (its first line) and the diff after it; null for any other text. */
export function parseStaged(text: string): { tree: string; diff: string } | null {
  const nl = text.indexOf("\n");
  if (nl === -1) return null;
  const tree = text.slice(0, nl);
  return COMMIT_ID.test(tree) ? { tree, diff: text.slice(nl + 1) } : null;
}

const askDiff = (cfg: SdlcConfig, c: AttemptCtx, w: Where, report: ImplReport, checked: CheckRecord): Unasked =>
  ask(cfg, c, { step: "diff", w, report, checked }, `diff:${c.slice.id}:${w.a}`, () => readCmd(DIFF_CMD));

/** A step of a gate run (`slice-review.ts`). */
const gateStep = (g: GateRun<Where>): Unasked => ("lost" in g ? failed(lostFact(g.lost)) : effect(g.state, g.effect));

/** The slice commit (spec §3 R3 (e), v0.2.1): pew committed the worktree after every agent of the scope, so the commit first checks
 * that the checkout is on the slice's `branch` and descends from its `base` (else the soft reset would move a branch the run does not
 * own, or drop a commit that is not the run's), folds whatever was committed since the base back into the index, requires the index to be
 * the reviewed `tree`, then commits it with `message`. The repository's hooks run; a commit whose tree is not the reviewed one (a
 * pre-commit hook changed the index; v0.2.1 review M2) is undone with a soft reset to the base and refused. Every refusal exits 1 and
 * says that nothing was committed, or kept; a tree refusal adds git's stat of the two trees after its line (at most five files, so that
 * the line stays within the end message's last kilobyte). */
export function commitCmd(branch: string, base: string, tree: string, message: string): string {
  if (!COMMIT_ID.test(tree)) throw new RangeError(`commitCmd: ${JSON.stringify(tree)} is no tree id`);
  const stat = (other: string): string => `git -c core.quotePath=true diff --no-color --stat=80 --stat-count=5 ${q(tree)} "${other}" >&2; `;
  return (
    `[ "$(git symbolic-ref -q HEAD)" = ${q(`refs/heads/${branch}`)} ] || { echo ${q(`the checkout is not on ${branch}: nothing was committed`)} >&2; exit 1; }; ` +
    `git merge-base --is-ancestor ${q(base)} HEAD || { echo ${q(`HEAD is not a descendant of ${base}: nothing was committed`)} >&2; exit 1; }; ` +
    `git reset -q --soft ${q(base)} || exit $?; ` +
    "t=$(git write-tree) || exit $?; " +
    `[ "$t" = ${q(tree)} ] || { echo "the index (tree $t) is not the reviewed tree ${tree}: nothing was committed" >&2; ${stat("$t")}exit 1; }; ` +
    `git -c commit.gpgsign=false commit -q -m ${q(message)} || exit $?; ` +
    "h=$(git rev-parse -q --verify 'HEAD^{tree}'); " +
    `[ "$h" = ${q(tree)} ] || { git reset -q --soft ${q(base)} || exit $?; ` +
    `echo "the commit's tree $h is not the reviewed tree ${tree}: a commit hook changed the committed tree; the commit was undone, nothing was kept" >&2; ${stat("$h")}exit 1; }`
  );
}

function askCommit(cfg: SdlcConfig, c: AttemptCtx, w: Where, r: Omit<Reviewed, "audited">): Unasked {
  const audited = gatesOf(cfg, c, w).some((g) => g.step === "audit");
  // One line, quoted as a whole: the goal is the plan's text, not ours. The tree is what the diff read staged and the gates
  // reviewed: no second `git add`, so what is committed is what was reviewed.
  const message = `sdlc(${c.input.slug}/${c.slice.id}): ${c.slice.goal.replace(/\s+/g, " ").trim()}`;
  const s: AttemptState = { step: "commit", w, implLines: r.implLines, audited, tree: r.tree, checked: r.checked };
  return ask(cfg, c, s, `commit:${c.slice.id}:${w.a}`, () => checkCmd(commitCmd(c.branch, w.base, r.tree, message), cfg.timeouts.checkMs));
}

/** The attempt goes on with the result `r` of the effect that `s` awaits (`isAttemptState` holds for `s`). */
export function advanceAttempt(cfg: SdlcConfig, c: AttemptCtx, s: AttemptState, r: EffectResult): AttemptStep {
  const { w } = s;
  const what = (): string => whatOf(s, cfg, c);
  const failOn = (f: AttemptFailure): Unasked => failAttempt(cfg, c, w, f, BEFORE_CHECKOUT.has(s.step));
  const fail = (kind: FailureKind, detail: string): Unasked => failOn({ kind, detail, findings: [] });
  if (!r.ok) {
    const agentFault = r.code === "AGENT_FAILED" || r.code === "AGENT_TIMEOUT" || r.code === "RESULT_INVALID";
    // an answer send is its turn's: its failure is the turn's (R7)
    const fault = agentFault ? AGENT_FAULTS.get(s.step === "answer" ? s.turn : s.step) : undefined;
    if (fault !== undefined) return fail(fault.kind, `${fault.lead}${r.code}: ${clip(r.message)}`);
    return failed(`${what()}: ${clip(`${r.code}: ${r.message}`)}`);
  }
  const unexpected = (expected: string): Failed => failed(`${what()}: unexpected result (${expected})`);

  switch (s.step) {
    case "red":
    case "green":
    case "fix":
    case "answer": {
      const report = implValue(r.value);
      return report === null ? unexpected("an ImplReport") : afterTurn(cfg, c, turnOf(s), report);
    }
    case "review": {
      const review = reviewValue(r.value);
      if (review === null) return unexpected("a Review");
      // A reviewer's questions are queued (never blocking) and never change the gate's verdict (R7).
      const gate = gatesOf(cfg, c, w)[s.gate];
      const raised = gate === undefined ? null
        : raisedBy(review.questions, { step: gate.step, sliceId: c.slice.id, attempt: w.a, turn: null, gate: gate.name, chunk: s.chunk });
      return withNews(gateStep(afterReview(cfg, c, s, review)), { raised });
    }
    case "evidence": {
      const j = judgeEvidence(cfg, c, s);
      if ("lost" in j) return failed(lostFact(j.lost));
      if (j.failure !== null) return withNews(failOn(j.failure), { evidence: [j.kept] });
      const on: Where = j.majors.length === 0 ? w : { ...w, left: [...(w.left ?? []), ...j.majors] };
      return withNews(j.more ? gateStep(askReview(cfg, c, on, s, s.gate + 1, 1, [])) : askCommit(cfg, c, on, s), { evidence: [j.kept] });
    }
  }
  const out = shellValue(r.value);
  if (out === null) return unexpected("a shell result");
  const exitFailed = (): Failed => failed(exitMessage(what(), out));
  switch (s.step) {
    case "red_check": {
      const verdict = classify(what(), out, cfg);
      if ("kind" in verdict) return verdict;
      switch (verdict.outcome) {
        case "pass":
          return fail("not_red", checkTail(outputOf(out)));
        case "error":
          return fail("not_red", verdictDetail(verdict, out));
        case "fail":
        case "timeout": {
          const next: AttemptState = { step: "green", w: { ...w, red: true }, guides: s.guides, redOutput: checkTail(outputOf(out)) };
          return effect(next, turnAgent(c, w, "green", turnPrompt(cfg, c, w, "green"), s.guides));
        }
        default:
          return verdict satisfies never;
      }
    }
    case "head": {
      const read = readCheckout(c, w, what(), out);
      if ("kind" in read) return read;
      switch (read.at) {
        case "violation": return fail("out_of_scope", read.detail);
        case "base": return askStatus(cfg, c, w, s.report);
        case "ahead": return ask(cfg, c, { step: "uncommit", w, report: s.report }, `uncommit:${c.slice.id}:${w.a}`, () => gitCmd(`git reset -q --soft ${q(w.base)}`));
        default: return read satisfies never;
      }
    }
    case "uncommit":
      return out.exitCode === 0 ? askStatus(cfg, c, w, s.report) : exitFailed();
    case "settle_head": {
      const read = readCheckout(c, w, what(), out);
      if ("kind" in read) return read;
      // The failed attempt has its failure: a checkout out of bounds here is no attempt's failure to climb on (nothing
      // would repair it): the slice stops, with the failure that led here in its message (spec §3 R4).
      if (read.at === "violation") return stopped(w.a - 1, `${what()}: ${read.detail} (${earlier(w.a - 1, s.fail)})`);
      // A red-first attempt starts on the base, so that whatever the failed one committed is discarded with the rest.
      if (!w.red) return askReset(cfg, c, w);
      return read.at === "ahead" ? askFold(cfg, c, w, s.fail) : askFixDiff(cfg, c, w, s.fail);
    }
    case "settle_fold":
      return out.exitCode === 0 ? askFixDiff(cfg, c, w, s.fail) : exitFailed();
    case "reset":
      return out.exitCode === 0 ? redAttempt(cfg, c, w) : exitFailed();
    case "fix_diff": {
      const read = classifyRead(out);
      return read === "error" ? exitFailed() : sendFix(cfg, c, s, read === "oversized" ? null : out.stdout);
    }
    case "status": {
      const read = classifyRead(out);
      if (read === "oversized") return fail("out_of_scope", "oversized path list");
      if (read === "error") return exitFailed();
      const paths = parseStatus(out.stdout);
      if (paths === null) return unexpected("git status --porcelain -z output");
      if (paths.length === 0) return fail("empty_diff", "the attempt left no change in the tree");
      const outside = outsideScope(c.slice, paths);
      // each path escaped (quotePath, as every message that repeats a rejected or worker-made path): a worker-made name cannot add lines to the fix prompt
      if (outside.length > 0) return fail("out_of_scope", outside.map(quotePath).join("\n"));
      return ask(cfg, c, { step: "check", w, report: s.report }, `check:${c.slice.id}:${w.a}`, bounded(cfg, c.slice.check));
    }
    case "check":
    case "suite": {
      const verdict = classify(what(), out, cfg);
      if ("kind" in verdict) return verdict;
      const base: FailureKind = s.step === "check" ? "check_failed" : "regression";
      // A claim of a pass is a false one only where the machine's run failed: a timeout or a check that could not run keeps its kind.
      const failure = checkFailure(s.report.claimedPassed && verdict.outcome === "fail" ? "tool_claim" : base, verdict, out);
      if (failure !== null) return failOn(failure);
      if (s.step === "suite") return askDiff(cfg, c, w, s.report, s.checked);
      const checked = recordOf(out);
      return checked.ok ? afterCheck(cfg, c, w, s.report, checked.value) : failed(`${what()}: ${checked.error}`);
    }
    case "diff": {
      const read = classifyRead(out);
      if (read === "oversized") return fail("out_of_scope", "oversized staged diff");
      if (read === "error") return exitFailed();
      const staged = parseStaged(out.stdout);
      // a run begun under 0.2.0 replays its journaled diff read, which has no tree line (resume replays from the start)
      if (staged === null) return unexpected("the reviewed tree, then the staged diff; a run begun before pi-sdlc 0.2.1 cannot be resumed: relaunch it");
      const { tree, diff } = staged;
      const chunked = chunksOf(cfg, c, diff, s.report);
      if (chunked.chunks.length === 0) return fail("empty_diff", "the staged diff has no file section");
      // What the commit takes is this tree: its paths are checked as the status read's were (R3 (a)).
      const outside = outsideScope(c.slice, parseDiff(diff).flatMap((f) => [f.oldPath, f.newPath]));
      if (outside.length > 0) return fail("out_of_scope", outside.map(quotePath).join("\n"));
      // R3 (c′): with `review.tamper = "fail"` the first tamper flag in diff order ends the attempt before any gate; else the
      // gates carry the flags (the review part reads them from the same diff). The flags are counted here, once per attempt,
      // and kept for the report (spec §11 Flags): an attempt whose diff has one, with whether it failed on them.
      const flags = diffFlags(diff, cfg.review, c.slice);
      const tamper = cfg.review.tamper === "fail" ? flags.tamper[0] : undefined;
      const flagged: AttemptFlags[] = flags.hygiene.length + flags.tamper.length === 0 ? [] : [{
        sliceId: c.slice.id, attempt: w.a, hygiene: flags.hygiene.length, tamper: flags.tamper.length, lines: flagLines(flags), failed: tamper !== undefined,
      }];
      if (tamper !== undefined) return withNews(fail("test_tamper", `test tamper: ${tamper.file}:${tamper.line}: ${tamper.kind}`), { flags: flagged });
      const rest = { report: s.report, checked: s.checked, diff, tree, implLines: countImplLines(diff, c.slice, cfg.review.testPathMarkers) };
      const next = gatesOf(cfg, c, w).length === 0 ? askCommit(cfg, c, w, rest) : gateStep(askReview(cfg, c, w, rest, 0, 1, [], chunked));
      return withNews(next, { flags: flagged });
    }
    case "commit": {
      const verdict = classify(what(), out, cfg);
      if ("kind" in verdict) return verdict;
      const failure = checkFailure("commit_failed", verdict, out);
      if (failure !== null) return failOn(failure);
      return ask(cfg, c, { ...s, step: "commit_id" }, `commit-id:${c.slice.id}:${w.a}`, () => gitCmd("git rev-parse HEAD"));
    }
    case "commit_id": {
      if (out.exitCode !== 0) return exitFailed();
      const commit = out.stdout.trim();
      if (!COMMIT_ID.test(commit)) return unexpected("a commit id");
      const model = physical(cfg, w.rungs[w.rung]);
      if (model === undefined) throw new TypeError(`config.aliases has no alias ${JSON.stringify(w.rungs[w.rung])}`);
      const outcome: SliceOutcome = { id: c.slice.id, commit, implLines: s.implLines, audited: s.audited, attempts: w.a + 1, finalModel: model, checks: [s.checked] };
      return { kind: "accepted", ...NO_NEWS, outcome };
    }
  }
}

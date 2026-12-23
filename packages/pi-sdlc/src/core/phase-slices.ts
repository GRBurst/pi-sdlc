// The slices phase (spec §3 rows 5 to 7, R3 to R5, §5.2, §5.4, §5.5, §9, §15): the slices in plan order. A
// slice starts with `git merge --ff-only` of the one before it (k > 1), then the attempt: the red turn and
// its check (which must fail), the green turn in the same session, the checkout (the slice's branch; the
// implementer's own commits are folded back into the index), and the gates in order: scope, the slice's
// check, the suite check, the staged diff (its paths too; with `review.tamper = "fail"` a tamper flag of it ends the attempt
// as `test_tamper`, R3 (c′)) in chunks and every active review gate (one agent per chunk, carrying the diff's flags, one
// evidence per gate), then the commit of the reviewed tree and the commit's id. pew commits the worktree after every agent of the
// scope (its runtime snapshot, v0.2.1): the diff read records the tree the gates review, and the commit folds whatever was committed
// since back into the index and commits that tree only (spec §3 R3 (e)). Every agent of a slice carries the prompt
// extras and the guides of the slice's languages (`slice-review.ts`); a fix runs on its own handle `<sliceId>-f<a>`. Every effect
// runs in the slice's own scope (the partial branch of a `human_stop` and a consult apart); the phase never reads usage
// and never seals its end (the machine does both).
//
// Questions (spec R7, §5.6): a red, green or fix turn whose result asks a blocking question runs no red check and no
// gate for it: the consult machine (`consult.ts`) runs outside every scope, then the answers go back to the asking handle
// in the slice's scope, whose next result is handled as the turn's first, at most `guardian.maxRoundsPerTurn` rounds a
// turn. An answered consult's `scopeDelta` extends the asking slice in `run.plan` (`extendSlice`, §5.6 Applying), which
// every later reader of the slice reads; a handle keeps the guides of its create. Non-blocking questions (a turn's, a
// review gate's) go to the queue; the guardian off drops them all. The consult's `stop` is this phase's ordinary
// `human_stop`, with the partial branch of the accepted slices.
//
// Where an attempt fails, `failAttempt` is the one place that decides what follows (spec §5.2): the ladder
// (`nextRung` over the rungs `R` and the history the state keeps) names the next rung, or the slice ends in
// `human_stop` (with `git branch <prefix><slug>-partial` iff a slice was accepted). The next attempt is a fix
// (the staged diff is read, then the fix turn runs on the new rung in a fresh session, the tree kept) or,
// after `not_red`, a red-first attempt on a tree reset to the slice's base. Before either, a checkout that
// the failed turn may have changed is verified (R3, R4). A review agent that fails is not an attempt's
// failure (spec §15): the run fails.
// Pure: no node, pi or pew imports.
import { checkCmd, classifyCheck, classifyRead, gitCmd, q, readCmd, userCheckCmd } from "./commands.ts";
import type { CheckVerdict, ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { beginConsult, enterAsked, extendSlice, isConsultState, normalise, stepConsult } from "./consult.ts";
import type { AskedQuestion, ConsultAnswer, ConsultState, ConsultStep } from "./consult.ts";
import { CLIP_BYTES, COMMIT_ID, clip, findingValue, implValue, isObj, reviewValue, shellValue } from "./decode.ts";
import { oneLine } from "./text.ts";
import { nextRung, redRequired, rungs } from "./ladder.ts";
import type { Attempt } from "./ladder.ts";
import { countImplLines, featureBranch, parseDiff, quotePath } from "./plan.ts";
import { fixPrompt, implementPrompt } from "./prompts.ts";
import { diffFlags, flagLines } from "./review-flags.ts";
import { physical } from "./routing.ts";
import { checkTail, sig as sigOf } from "./signature.ts";
import type { FailureDetail } from "./signature.ts";
import { failedEffect, finish, handOver, openedPlan, proceed, sliceWorktreeName } from "./state.ts";
import type { Continue, Finished, OpenedPlan, Phase, PhaseAdvance, RunFacts, RunState, SliceOutcome } from "./state.ts";
import { askReview, afterReview, at, chunksOf, evidenceLabel, extrasOf, gatesOf, guidesOf, judgeEvidence, lost } from "./slice-review.ts";
import type { EvidenceStep, ReviewStep } from "./slice-review.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import { FAILURE_KINDS } from "./types.ts";
import type { Effect, EffectResult, FailureKind, Finding, ImplReport, LedgerSource, Question, Review, ScopePath, Slice } from "./types.ts";

/** A failed attempt as the history keeps it: the ladder's record (the rung it ran on and the failure it
 * left) and `red`, whether red was established in it (R4). */
export interface FailedAttempt extends Attempt {
  readonly red: boolean;
}

/** One attempt of one slice, with what the ladder needs (spec §5.2): the slice's position, the attempt's
 * number `a`, the rung it runs on (an index into `rungs`, which is `R` as aliases, kept here and never
 * computed again), `red` (red is established on the tree the attempt works on: its red check failed, or it
 * is a fix, which follows an attempt whose red was established, R4) and the failed attempts `0..a-1`. */
export interface Where {
  readonly index: number;
  readonly a: number;
  readonly rung: number;
  readonly red: boolean;
  readonly rungs: readonly string[];
  readonly history: readonly FailedAttempt[];
}

/** What a failed attempt leaves (spec §5.2): its kind, the text that identifies it (the signature's
 * detail) and the findings of the reviews that blocked it (a fix prompt carries them); after a round cap the
 * text of each question still blocking, in id order (the fix prompt lists them, M6.21a review M2). */
export interface AttemptFailure extends FailureDetail {
  readonly findings: readonly Finding[];
  readonly blocking?: readonly string[];
}

/** Which effect the phase awaits. Every step but the first and the last belongs to one attempt, `w`. A
 * `report` is the green turn's answer. In a `review` step the effect is chunk `chunk` (1-based, of `total`)
 * of the gate at position `gate` of the attempt's active gates and `reviews` are the answers for the chunks
 * before it; the gates and the chunks are worked out again from `diff` and the config, which hold the
 * same facts at every step. In an `evidence` step the gate's `reviews` (every chunk's) are being stored as
 * `content`. `done` is the hand-over, after which the phase is never advanced.
 *
 * After a failed attempt (the ladder named a rung) `w` is the attempt that runs next and `fail` what the
 * failed one left. `settle_head` reads the checkout, which a turn of the failed attempt may have changed;
 * it leads to `reset` (a red-first attempt: the tree back to the slice's base) or, for a fix, to
 * `settle_fold` (HEAD is ahead of the base: fold the commits into the index) and `fix_diff` (the staged
 * diff the fix prompt carries); `fix` is the fix turn. A fix after a failure that came after the
 * checkout was read goes to `fix_diff` at once. `partial` is the branch a `human_stop` leaves, with the
 * run's message.
 *
 * A `consult` is the consult machine's state `cs` for the blocking questions of the `turn` of attempt `w`, in `round`
 * (1-based) of that turn; `answer` is the send of its answers on the turn's handle, whose result is the turn's. */
type Sub =
  | { step: "phase" }
  | { step: "merge"; w: Where }
  | { step: "red"; w: Where }
  | { step: "red_check"; w: Where }
  | { step: "green"; w: Where }
  | { step: "settle_head"; w: Where; fail: AttemptFailure }
  | { step: "settle_fold"; w: Where; fail: AttemptFailure }
  | { step: "reset"; w: Where }
  | { step: "fix_diff"; w: Where; fail: AttemptFailure }
  | { step: "fix"; w: Where }
  | { step: "partial"; w: Where; message: string }
  | { step: "consult"; w: Where; turn: Turn; round: number; cs: ConsultState }
  | { step: "answer"; w: Where; turn: Turn; round: number }
  | { step: "head"; w: Where; report: ImplReport }
  | { step: "uncommit"; w: Where; report: ImplReport }
  | { step: "status"; w: Where; report: ImplReport }
  | { step: "check"; w: Where; report: ImplReport }
  | { step: "suite"; w: Where; report: ImplReport }
  | { step: "diff"; w: Where; report: ImplReport }
  | ReviewStep<Where>
  | EvidenceStep<Where>
  | { step: "commit"; w: Where; implLines: number; audited: boolean; tree: string }
  | { step: "commit_id"; w: Where; implLines: number; audited: boolean }
  | { step: "done" };

type Working = Exclude<Sub, { step: "phase" } | { step: "done" }>;

/** The turns that may ask a blocking question here (spec R7): the red and the green turn on the attempt's implement
 * handle, the fix turn on its fix handle. */
type Turn = "red" | "green" | "fix";

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isStr = (v: unknown): v is string => typeof v === "string";
const isTurn = (v: unknown): v is Turn => v === "red" || v === "green" || v === "fix";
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

function isWhere(x: unknown): x is Where {
  if (!isObj(x) || !isCount(x.index) || !isCount(x.a) || !isCount(x.rung) || typeof x.red !== "boolean") return false;
  if (!Array.isArray(x.rungs) || !x.rungs.every(isStr) || x.rung >= x.rungs.length) return false;
  if (!Array.isArray(x.history) || x.history.length !== x.a || !x.history.every(isFailedAttempt)) return false;
  return climbs(x.rung, x.history as FailedAttempt[]);
}

function isFailure(x: unknown): x is AttemptFailure {
  const findings: unknown = isObj(x) ? x.findings : null;
  const blocking: unknown = isObj(x) ? x.blocking : undefined;
  return (
    isObj(x) && isKind(x.kind) && isStr(x.detail) && Array.isArray(findings) && findings.every((f) => findingValue(f) !== null) &&
    (blocking === undefined || (Array.isArray(blocking) && blocking.every(isStr)))
  );
}

/** A turn on its handle: a fix turn's consult or answer belongs to a fix attempt (a ≥ 1). */
const isTurnOf = (x: Readonly<Record<string, unknown>>): boolean => isWhere(x.w) && isTurn(x.turn) && (x.turn !== "fix" || x.w.a >= 1);

const isReport = (x: unknown): x is ImplReport => implValue(x) !== null;
/** A tree id as `git write-tree` prints it (the object format of a commit id). */
const isTree = (x: unknown): x is string => isStr(x) && COMMIT_ID.test(x);
const isReviews = (x: unknown): x is Review[] => Array.isArray(x) && x.every((r) => reviewValue(r) !== null);

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (!isObj(x) || !isStr(x.step)) return false;
  switch (x.step) {
    case "phase":
    case "done":
      return true;
    case "merge":
    case "red":
    case "red_check":
    case "green":
      return isWhere(x.w);
    case "reset":
    case "fix":
      return isWhere(x.w) && x.w.a >= 1;
    case "settle_head":
    case "settle_fold":
    case "fix_diff":
      return isWhere(x.w) && x.w.a >= 1 && isFailure(x.fail);
    case "partial":
      return isWhere(x.w) && isStr(x.message);
    case "consult":
      // the consult's own guard: a state the phase did not build fails the run (M6.21a review L4)
      return isTurnOf(x) && isRound(x.round) && isConsultState(x.cs, "blocking");
    case "answer":
      return isTurnOf(x) && isRound(x.round);
    case "head":
    case "uncommit":
    case "status":
    case "check":
    case "suite":
    case "diff":
      return isWhere(x.w) && isReport(x.report);
    case "review":
      return (
        isWhere(x.w) && isReport(x.report) && isStr(x.diff) && isTree(x.tree) && isCount(x.implLines) && isCount(x.gate) &&
        isCount(x.chunk) && isCount(x.total) && x.chunk >= 1 && x.chunk <= x.total && isReviews(x.reviews)
      );
    case "evidence":
      return (
        isWhere(x.w) && isReport(x.report) && isStr(x.diff) && isTree(x.tree) && isCount(x.implLines) && isCount(x.gate) &&
        isReviews(x.reviews) && isStr(x.content)
      );
    case "commit":
      return isWhere(x.w) && isCount(x.implLines) && typeof x.audited === "boolean" && isTree(x.tree);
    case "commit_id":
      return isWhere(x.w) && isCount(x.implLines) && typeof x.audited === "boolean";
    default:
      return false;
  }
}

/** The slice an attempt works on, with the plan it belongs to and its scope. */
interface Ctx {
  readonly opened: OpenedPlan;
  readonly slice: Slice;
  readonly name: string;
  readonly seed: string;
}

type Looked = ({ ok: true } & Ctx) | { ok: false; missing: string };

function look(run: RunFacts, index: number): Looked {
  const opened = openedPlan(run);
  if (opened === null) return { ok: false, missing: "opened plan" };
  const slice = opened.plan.slices[index];
  if (slice === undefined) return { ok: false, missing: `slice #${index + 1}` };
  return { ok: true, opened, slice, name: sliceWorktreeName(slice.id), seed: run.input.seed };
}

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** How a failure names the effect that was awaited (spec §15). */
function whatOf(sub: Working, c: Ctx, cfg: SdlcConfig): string {
  const id = c.slice.id;
  const on = `slice ${id} (attempt ${sub.w.a})`;
  switch (sub.step) {
    case "merge": return `merge of slice ${c.opened.plan.slices[sub.w.index - 1]?.id ?? "before it"} into slice ${id}`;
    case "red": return `red turn of ${on}`;
    case "red_check": return `red check of ${on}`;
    case "green": return `green turn of ${on}`;
    case "settle_head": return `checkout of slice ${id} before attempt ${sub.w.a}`;
    case "settle_fold": return `folding the commits of slice ${id} into the tree before attempt ${sub.w.a}`;
    case "reset": return `reset of slice ${id} before attempt ${sub.w.a}`;
    case "fix_diff": return `staged diff of slice ${id} before attempt ${sub.w.a}`;
    case "fix": return `fix turn of ${on}`;
    case "partial": return `partial branch of slice ${id}`;
    case "consult": return `guardian consult of the ${sub.turn} turn of ${on}`;
    case "answer": return `answer to the ${sub.turn} turn of ${on}`;
    case "head": return `git HEAD of ${on}`;
    case "uncommit": return `folding the commits of ${on} into the tree`;
    case "status": return `git status of ${on}`;
    case "check": return `check of ${on}`;
    case "suite": return `suiteCheck of ${on}`;
    case "diff": return `staged diff of ${on}`;
    case "review": return `review gate ${gatesOf(cfg, c, sub.w)[sub.gate]?.name ?? "?"}, chunk ${sub.chunk}/${sub.total} of ${on}`;
    case "evidence": return `evidence ${evidenceLabel(gatesOf(cfg, c, sub.w)[sub.gate]?.name ?? "?", c, sub.w)}`;
    case "commit": return `commit of ${on}`;
    case "commit_id": return `HEAD of slice ${id} after its commit`;
  }
}

/** The shell effect of step `sub`, in the slice's scope (or in none: `scope` null). A command the config cannot
 * bound (or a text that cannot be quoted) is a RangeError of the builders: the run fails instead of throwing,
 * as in the plan phase. */
function ask(
  run: RunFacts, sub: Working, c: Ctx, cfg: SdlcConfig, label: string, build: () => ShellCommand, scope: string | null = c.name,
): PhaseAdvance {
  const state = at(run, sub);
  try {
    return proceed(state, { kind: "shell", label, worktree: scope, ...build() });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(state, "failed", `${whatOf(sub, c, cfg)}: ${clip(e.message)}`);
  }
}

/** A command text of the plan that is run as a check: bounded by the config's check timeout, the checkout's new files marked
 * intent-to-add first (v0.1.1, spec §5.5: a check that reads the index must see what the agents just created). */
const bounded = (cfg: SdlcConfig, cmd: string): (() => ShellCommand) => () => userCheckCmd(cmd, cfg.timeouts.checkMs);

/** A check's verdict, or the run's failure when the command cannot be classified with this config. */
function classify(state: RunState<Sub>, what: string, out: ShellOutput, cfg: SdlcConfig): CheckVerdict | Finished {
  try {
    return classifyCheck(out, cfg.timeouts.checkMs);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return finish(state, "failed", `${what}: ${clip(e.message)}`);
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

/** The attempt `w` of slice `c` failed with `f` (spec §3 R3, §5.2): the ladder answers with the next rung or
 * the end. The failure goes into the history with whether red was established (R4); the next attempt is
 * red-first iff `redRequired` over that history, else a fix on the rung. */
function failAttempt(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, w: Where, f: AttemptFailure): PhaseAdvance {
  const failed: FailedAttempt = { rung: w.rung, failure: { kind: f.kind, sig: sigOf(f.kind, f.detail) }, red: w.red };
  const history = [...w.history, failed];
  const next = nextRung(cfg, w.rungs, history);
  if ("stop" in next) return stopSlice(state, cfg, c, w, w.a, endMessage(c, w, f, next.why));
  const redFirst = redRequired(history);
  const to: Where = { ...w, a: w.a + 1, rung: next.rung, red: !redFirst, history };
  if (redFirst || BEFORE_CHECKOUT.has(state.sub.step)) return askCheckout(state.run, cfg, c, to, f);
  return askFixDiff(state.run, cfg, c, to, f);
}

/** The branch a `human_stop` leaves for the accepted slices (spec §9). */
const partialName = (cfg: SdlcConfig, run: RunFacts): string => `${featureBranch(cfg.featureBranchPrefix, run.input.slug)}-partial`;

/** The partial branch of a `human_stop` (spec §9), for this phase and the adjust phase (M6.22): `none` when no slice was accepted
 * (the run stops without one), `lost` when the state has no worktree for the last accepted slice, else the command
 * `git branch <prefix><slug>-partial <branch of the last accepted slice>` (run outside every scope; a builder, so that a text
 * that cannot be quoted fails the run where the caller asks for it, RangeError). */
export type PartialBranch =
  | { readonly kind: "none" }
  | { readonly kind: "lost"; readonly fact: string }
  | { readonly kind: "branch"; readonly build: () => ShellCommand };
export function partialBranch(cfg: SdlcConfig, run: RunFacts): PartialBranch {
  const last = run.slices.at(-1);
  if (last === undefined) return { kind: "none" };
  const accepted = run.worktrees.find((x) => x.id === last.id);
  if (accepted === undefined) return { kind: "lost", fact: `worktree of slice ${last.id}` };
  const name = partialName(cfg, run);
  return { kind: "branch", build: () => gitCmd(`git branch ${q(name)} ${q(accepted.branch)}`) };
}

/** The run's end once the partial branch's `git branch` answered `out` (spec §9): `human_stop` with `message` and the branch;
 * when git refused it, `human_stop` all the same, no branch, and a warning. */
export function afterPartial(state: RunState, cfg: SdlcConfig, out: ShellOutput, message: string): Finished {
  const { run } = state;
  const name = partialName(cfg, run);
  if (out.exitCode === 0) {
    const done = finish(state, "human_stop", message);
    return { ...done, result: { ...done.result, partialBranch: name } };
  }
  const why = out.stderr.trim();
  const warning = `partial branch ${name} was not created: git branch ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`;
  return finish({ ...state, run: { ...run, warnings: [...run.warnings, warning] } }, "human_stop", message);
}

/** The run's message when the ladder ends (spec §5.2): the failed attempt's kind, whether the rungs ran out or
 * the environment is stuck, and the failure's detail (a check's output: its last kilobyte; any other: its first). */
function endMessage(c: Ctx, w: Where, f: AttemptFailure, why: "exhausted" | "stuck"): string {
  const shown = OUTPUT_KINDS.includes(f.kind) ? checkTail(f.detail, CLIP_BYTES).trimEnd() : clip(f.detail);
  const end = why === "stuck" ? "the environment is stuck (the same commit failure twice)" : "the ladder ends here";
  const head = `slice ${c.slice.id}: attempt ${w.a} failed with ${f.kind}; ${end}`;
  return shown === "" ? head : `${head}\n${shown}`;
}

/** The slice ends in `human_stop` with `message` (spec §9): the ladder has no rung left, the environment is stuck,
 * or the checkout before attempt `failed + 1` is out of bounds. Iff a slice was accepted,
 * `git branch <prefix><slug>-partial <branch of the last accepted slice>` first, outside every scope; the
 * worktrees are kept and listed by the result. `failed` is the number of the attempt that failed last. */
function stopSlice(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, w: Where, failed: number, message: string): PhaseAdvance {
  const p = partialBranch(cfg, state.run);
  if (p.kind === "none") return finish(state, "human_stop", message);
  if (p.kind === "lost") return lost(state, p.fact);
  return ask(state.run, { step: "partial", w, message }, c, cfg, `partial:${c.slice.id}:${failed}`, p.build, null);
}

/** What the failed attempt `a` left, in one clause: its kind and the first line of its detail. */
function earlier(a: number, f: AttemptFailure): string {
  const line = clip(f.detail.split("\n", 1)[0].trim(), 200);
  return `attempt ${a} failed with ${f.kind}${line === "" ? "" : `: ${line}`}`;
}

/** The read of the checkout before the next attempt `to` (R3's read; for a red-first attempt it precedes the reset,
 * R4). */
function askCheckout(run: RunFacts, cfg: SdlcConfig, c: Ctx, to: Where, fail: AttemptFailure): PhaseAdvance {
  const sub: Working = { step: "settle_head", w: to, fail };
  const base = baseOf(run, c, to.index);
  if (base === null) return lost(at(run, sub), `commit of slice #${to.index}`);
  return ask(run, sub, c, cfg, `verify:${c.slice.id}:${to.a}`, () => headCmd(base));
}

/** A red-first attempt `to` (a ≥ 1) starts on the slice's base (R4): the tree is reset to it. */
function askReset(run: RunFacts, cfg: SdlcConfig, c: Ctx, to: Where): PhaseAdvance {
  const sub: Working = { step: "reset", w: to };
  const base = baseOf(run, c, to.index);
  if (base === null) return lost(at(run, sub), `commit of slice #${to.index}`);
  return ask(run, sub, c, cfg, `reset:${c.slice.id}:${to.a}`, () => gitCmd(`git reset -q --hard ${q(base)} && git clean -fdq`));
}

/** The commits the failed turn made are folded back into the index (as after the green turn, R3). */
function askFold(run: RunFacts, cfg: SdlcConfig, c: Ctx, to: Where, base: string, fail: AttemptFailure): PhaseAdvance {
  return ask(run, { step: "settle_fold", w: to, fail }, c, cfg, `fold:${c.slice.id}:${to.a}`, () => gitCmd(`git reset -q --soft ${q(base)}`));
}

/** The staged diff the fix prompt carries (spec §5.2): read before every fix, from the tree the fix works on. */
function askFixDiff(run: RunFacts, cfg: SdlcConfig, c: Ctx, to: Where, fail: AttemptFailure): PhaseAdvance {
  return ask(run, { step: "fix_diff", w: to, fail }, c, cfg, `fix-diff:${c.slice.id}:${to.a}`, () => readCmd(FIX_DIFF_CMD));
}

/** The fix turn (spec §3 row 7, R4): the failure's kind and detail, the findings of every blocking chunk and the
 * staged diff (`null`: too large to read) in the prompt, on the handle `<sliceId>-f<a>`, created for this turn, on the rung the
 * ladder named. After a `test_tamper` the prompt carries the flags of the diff it shows (the tree is the one the failed attempt
 * left, so they are the flags that failed it); after a round cap the questions still blocking, by their text. */
function fixAgent(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, f: AttemptFailure, diff: string | null): Effect {
  const flags = f.kind === "test_tamper" && diff !== null ? diffFlags(diff, cfg.review, c.slice) : null;
  const failure = { kind: f.kind, detail: f.detail, blocking: f.blocking ?? [] };
  return fixEffect(run, cfg, c, w, fixPrompt(run.input, c.slice, failure, f.findings, diff, c.opened.plan.suiteCheck, extrasOf(run, cfg, c, flags)));
}

/** A send on the fix handle `<sliceId>-f<a>` (`prompt`: the fix turn's prompt, or the answers to its questions). */
function fixEffect(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, prompt: string): Effect {
  return {
    kind: "agent",
    label: `fix:${c.slice.id}:${w.a}`,
    step: "fix",
    model: w.rungs[w.rung],
    prompt,
    schema: stepSchema("fix"),
    worktree: c.name,
    session: `${c.slice.id}-f${w.a}`,
    retries: stepRetries("fix"),
    guides: handleGuides(run, cfg, c, w, "fix"),
  };
}

/** The slice as attempt `w`'s handle was created with it (spec §5.6 Applying; rev 6.17 N3: every send on a handle carries
 * its create's guides): the slice without the paths that the consults of this attempt's turns added. An attempt has one
 * handle (the implement handle of a red-first attempt, the fix handle of a fix) and a blocking question's entry has the
 * one source that asked it; an agent created later (a review, the next attempt) reads the extended slice. */
function handleSlice(run: RunFacts, c: Ctx, w: Where): Slice {
  const ours = (s: LedgerSource | undefined): boolean =>
    s !== undefined && s.sliceId === c.slice.id && s.attempt === w.a && (s.step === "implement" || s.step === "fix");
  const added = new Set(run.ledger.flatMap((e) => (ours(e.sources[0]) ? e.scopeDelta.map((p) => p.path) : [])));
  if (added.size === 0) return c.slice;
  const kept = (ps: readonly string[]): string[] => ps.filter((p) => !added.has(p));
  return { ...c.slice, files: kept(c.slice.files), tests: kept(c.slice.tests) };
}
const handleGuides = (run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, step: "implement" | "fix"): string[] =>
  guidesOf(cfg, { ...c, slice: handleSlice(run, c, w) }, step);

/** A read or git command that exited with a code the phase does not handle: the run fails. */
function exitFailed(state: RunState<Sub>, what: string, out: ShellOutput): Finished {
  const why = out.stderr.trim();
  return finish(state, "failed", `${what} ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`);
}

/** The agent of an implement turn: the red and the green turn of an attempt share one session, and so do the answers to
 * their questions (`prompt`: the turn's prompt, or the answers). */
function implementAgent(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, prompt: string): Effect {
  return {
    kind: "agent",
    label: `implement:${c.slice.id}:${w.a}`,
    step: "implement",
    model: w.rungs[w.rung],
    prompt,
    schema: stepSchema("implement"),
    worktree: c.name,
    session: `${c.slice.id}-a${w.a}`,
    retries: stepRetries("implement"),
    guides: handleGuides(run, cfg, c, w, "implement"),
  };
}
const turnAgent = (run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, turn: "red" | "green"): Effect =>
  implementAgent(run, cfg, c, w, implementPrompt(run.input, c.opened.design, c.slice, turn, c.opened.plan.suiteCheck, undefined, extrasOf(run, cfg, c, null)));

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

/** The result of the red, the green or the fix turn, or of an answer to it, which counts as the turn's (spec R7): its
 * questions heard; a blocking one is consulted in the next round, or past `guardian.maxRoundsPerTurn` rounds ends the attempt
 * (`not_red` at red, `agent_failed` at green and fix, with the questions' text for the fix prompt), its ids entered in the
 * ledger; else the turn goes on: the red check, or the checkout read. */
function afterTurn(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, w: Where, turn: Turn, round: number, report: Required<ImplReport>): PhaseAdvance {
  const step = turn === "fix" ? "fix" : "implement";
  const source: LedgerSource = { step, sliceId: c.slice.id, attempt: w.a, turn, gate: null, chunk: null };
  const { run, asked } = hear(state.run, cfg, report.questions, source);
  if (asked.length > 0) {
    if (round >= cfg.workflows.hybrid.guardian.maxRoundsPerTurn) {
      const detail = `the ${turn} turn failed: questions still blocking after ${round} rounds: ${asked.map((a) => a.qid).join(", ")}`;
      const kind: FailureKind = turn === "red" ? "not_red" : "agent_failed";
      // the questions stay in the failure of every turn; only a fix prompt reads them (a red cap's next attempt is red-first)
      const blocking = asked.map((a) => a.question.question);
      return failAttempt(at(enterAsked(run, asked, source), state.sub), cfg, c, w, { kind, detail, findings: [], blocking });
    }
    return consulting(at(run, state.sub), cfg, c, w, turn, round + 1, beginConsult(run, cfg, "blocking", asked, source));
  }
  if (turn === "red") return ask(run, { step: "red_check", w }, c, cfg, `red-check:${c.slice.id}:${w.a}`, bounded(cfg, c.slice.check));
  return askHead(run, cfg, c, w, report);
}

/** The slice at `index` of `run.plan` as `delta` extends it (spec §5.6 Applying); the approved plan stays in its evidence. */
function applyScope(run: RunFacts, index: number, delta: readonly ScopePath[]): RunFacts {
  if (delta.length === 0 || run.plan === null) return run;
  const slices = run.plan.slices.map((s, i) => (i === index ? extendSlice(s, delta) : s));
  return { ...run, plan: { ...run.plan, slices } };
}

/** A step of the consult of the `turn`'s questions in `round` (spec §5.6): its next effect (outside every scope), the answers
 * sent on the turn's handle (after the consult's `scopeDelta` extended the slice; a ruling past `slices.maxFiles` added
 * nothing and warned already, in the consult), the phase's ordinary stop (`human_stop`, the partial branch), or the run's
 * failure. */
function consulting(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, w: Where, turn: Turn, round: number, s: ConsultStep): PhaseAdvance {
  switch (s.kind) {
    case "effect":
      return proceed(at(s.run, { step: "consult", w, turn, round, cs: s.cs }), s.effect);
    case "done": {
      if (s.outcome.kind !== "answered") {
        return finish(at(s.run, state.sub), "failed", `guardian consult of the ${turn} turn of slice ${c.slice.id} (attempt ${w.a}): unexpected outcome ${s.outcome.kind}`);
      }
      // the answer is a send on the turn's handle: it carries the handle's guides, whatever the delta added (`handleSlice`)
      const run = applyScope(s.run, w.index, s.outcome.scopeDelta);
      const prompt = answerPrompt(s.outcome.answers, turn, s.outcome.declined);
      return proceed(at(run, { step: "answer", w, turn, round }), turn === "fix" ? fixEffect(run, cfg, c, w, prompt) : implementAgent(run, cfg, c, w, prompt));
    }
    case "stop":
      return stopSlice(at(s.run, state.sub), cfg, c, w, w.a, s.message);
    case "failed":
      return finish(at(s.run, state.sub), "failed", s.message);
  }
}

/** The attempt starts with the red turn (R4: attempt 0). */
function beginAttempt(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where): Continue {
  return proceed(at(run, { step: "red", w }), turnAgent(run, cfg, c, w, "red"));
}

/** Slice `index`: its first attempt, after the merge of the slice before it (spec §9, stacking). */
function startSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const c = look(run, index);
  if (!c.ok) return lost(at(run, { step: "phase" }), c.missing);
  const w: Where = { index, a: 0, rung: 0, red: false, rungs: rungs(cfg, c.opened.tier, c.slice.startAtCloud), history: [] };
  if (index === 0) return beginAttempt(run, cfg, c, w);
  const previous = run.worktrees[index - 1];
  if (previous === undefined) return lost(at(run, { step: "phase" }), `worktree of slice #${index}`);
  return ask(run, { step: "merge", w }, c, cfg, `merge:${c.slice.id}:0`, () => gitCmd(`git merge --ff-only ${q(previous.branch)}`));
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

/** The commit slice `index` starts from: the launch HEAD for the first slice, else the commit of the slice
 * before it (spec §9: after its merge the branch is at that commit). Null when the facts hold none. */
function baseOf(run: RunFacts, c: Ctx, index: number): string | null {
  return index === 0 ? c.opened.launchHead : (run.slices[index - 1]?.commit ?? null);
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
type Checkout = { at: "base" } | { at: "ahead"; base: string } | { at: "violation"; detail: string };

function readCheckout(state: RunState<Sub>, c: Ctx, w: Where, what: string, out: ShellOutput): Checkout | Finished {
  if (out.exitCode !== 0) return exitFailed(state, what, out);
  const read = parseHead(out.stdout);
  if (read === null) return finish(state, "failed", `${what}: unexpected result (the branch, HEAD and ancestry)`);
  const base = baseOf(state.run, c, w.index);
  const branch = c.opened.worktrees[w.index]?.branch;
  if (base === null || branch === undefined) return lost(state, base === null ? `commit of slice #${w.index}` : `worktree of slice #${w.index + 1}`);
  if (read.ref !== `refs/heads/${branch}`) return { at: "violation", detail: `the checkout left branch ${branch}` };
  if (read.head === base) return { at: "base" };
  if (!read.descends) return { at: "violation", detail: `HEAD is not a descendant of ${base}` };
  return { at: "ahead", base };
}

/** The status read, the first gate of the attempt. */
function askStatus(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  return ask(run, { step: "status", w, report }, c, cfg, `status:${c.slice.id}:${w.a}`, () => readCmd(STATUS_CMD));
}

/** The checkout after an implementer turn (spec R3 (a), R4): the read of the branch and HEAD, before any gate
 * looks at the tree. */
function askHead(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  const base = baseOf(run, c, w.index);
  if (base === null) return lost(at(run, { step: "head", w, report }), `commit of slice #${w.index}`);
  return ask(run, { step: "head", w, report }, c, cfg, `head:${c.slice.id}:${w.a}`, () => headCmd(base));
}

/** The slice's check, once the scope gate passed. */
function afterScope(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  return ask(run, { step: "check", w, report }, c, cfg, `check:${c.slice.id}:${w.a}`, bounded(cfg, c.slice.check));
}

/** The suiteCheck iff the plan has one, else the staged diff. */
function afterCheck(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  const suite = c.opened.plan.suiteCheck;
  if (suite === null) return askDiff(run, cfg, c, w, report);
  return ask(run, { step: "suite", w, report }, c, cfg, `suite:${c.slice.id}:${w.a}`, bounded(cfg, suite));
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

function askDiff(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  return ask(run, { step: "diff", w, report }, c, cfg, `diff:${c.slice.id}:${w.a}`, () => readCmd(DIFF_CMD));
}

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

function askCommit(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, implLines: number, tree: string): PhaseAdvance {
  const audited = gatesOf(cfg, c, w).some((g) => g.step === "audit");
  const sub: Working = { step: "commit", w, implLines, audited, tree };
  const base = baseOf(run, c, w.index);
  const branch = c.opened.worktrees[w.index]?.branch;
  if (base === null || branch === undefined) return lost(at(run, sub), base === null ? `commit of slice #${w.index}` : `worktree of slice #${w.index + 1}`);
  // One line, quoted as a whole: the goal is the plan's text, not ours. The tree is what the diff read staged and the gates
  // reviewed: no second `git add`, so what is committed is what was reviewed.
  const message = `sdlc(${run.input.slug}/${c.slice.id}): ${c.slice.goal.replace(/\s+/g, " ").trim()}`;
  return ask(run, sub, c, cfg, `commit:${c.slice.id}:${w.a}`, () => checkCmd(commitCmd(branch, base, tree, message), cfg.timeouts.checkMs));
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
  const what = (): string => whatOf(sub, c, cfg);
  // The consult takes every result of its effects, a failed one too (its own retry and failure rules, spec §5.6).
  if (sub.step === "consult") return consulting(state, cfg, c, w, sub.turn, sub.round, stepConsult(run, sub.cs, r, cfg));
  if (!r.ok) {
    const agentFault = r.code === "AGENT_FAILED" || r.code === "AGENT_TIMEOUT" || r.code === "RESULT_INVALID";
    // an answer send is its turn's: its failure is the turn's (R7)
    const fault = agentFault ? AGENT_FAULTS.get(sub.step === "answer" ? sub.turn : sub.step) : undefined;
    if (fault !== undefined) {
      return failAttempt(state, cfg, c, w, { kind: fault.kind, detail: `${fault.lead}${r.code}: ${clip(r.message)}`, findings: [] });
    }
    return failedEffect(state, what(), r);
  }
  const unexpected = (expected: string): Finished => finish(state, "failed", `${what()}: unexpected result (${expected})`);
  const fail = (kind: FailureKind, detail: string): PhaseAdvance => failAttempt(state, cfg, c, w, { kind, detail, findings: [] });

  switch (sub.step) {
    case "merge": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      return out.exitCode === 0 ? beginAttempt(run, cfg, c, w) : exitFailed(state, what(), out);
    }
    case "red":
    case "green":
    case "answer": {
      const report = implValue(r.value);
      if (report === null) return unexpected("an ImplReport");
      return sub.step === "answer" ? afterTurn(state, cfg, c, w, sub.turn, sub.round, report) : afterTurn(state, cfg, c, w, sub.step, 0, report);
    }
    case "red_check": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const verdict = classify(state, what(), out, cfg);
      if ("effect" in verdict) return verdict;
      switch (verdict.outcome) {
        case "pass":
          return fail("not_red", checkTail(outputOf(out)));
        case "error":
          return fail("not_red", verdictDetail(verdict, out));
        case "fail":
        case "timeout": {
          const established = { ...w, red: true };
          return proceed(at(run, { step: "green", w: established }), turnAgent(run, cfg, c, established, "green"));
        }
        default:
          return verdict satisfies never;
      }
    }
    case "head": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = readCheckout(state, c, w, what(), out);
      if ("effect" in read) return read;
      switch (read.at) {
        case "violation": return fail("out_of_scope", read.detail);
        case "base": return askStatus(run, cfg, c, w, sub.report);
        case "ahead": {
          const { base } = read;
          return ask(run, { step: "uncommit", w, report: sub.report }, c, cfg, `uncommit:${c.slice.id}:${w.a}`, () => gitCmd(`git reset -q --soft ${q(base)}`));
        }
        default: return read satisfies never;
      }
    }
    case "uncommit": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      return out.exitCode === 0 ? askStatus(run, cfg, c, w, sub.report) : exitFailed(state, what(), out);
    }
    case "settle_head": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = readCheckout(state, c, w, what(), out);
      if ("effect" in read) return read;
      // The failed attempt has its failure: a checkout out of bounds here is no attempt's failure to climb on (nothing
      // would repair it): the run ends human_stop, with the failure that led here in its message (spec §3 R4).
      if (read.at === "violation") return stopSlice(state, cfg, c, w, w.a - 1, `${what()}: ${read.detail} (${earlier(w.a - 1, sub.fail)})`);
      // A red-first attempt starts on the base, so that whatever the failed one committed is discarded with the rest.
      if (!w.red) return askReset(run, cfg, c, w);
      return read.at === "ahead" ? askFold(run, cfg, c, w, read.base, sub.fail) : askFixDiff(run, cfg, c, w, sub.fail);
    }
    case "settle_fold": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      return out.exitCode === 0 ? askFixDiff(run, cfg, c, w, sub.fail) : exitFailed(state, what(), out);
    }
    case "reset": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      return out.exitCode === 0 ? beginAttempt(run, cfg, c, w) : exitFailed(state, what(), out);
    }
    case "fix_diff": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = classifyRead(out);
      if (read === "error") return exitFailed(state, what(), out);
      return proceed(at(run, { step: "fix", w }), fixAgent(run, cfg, c, w, sub.fail, read === "oversized" ? null : out.stdout));
    }
    case "fix": {
      const report = implValue(r.value);
      if (report === null) return unexpected("an ImplReport");
      return afterTurn(state, cfg, c, w, "fix", 0, report);
    }
    case "partial": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      // The ladder ended all the same when git refuses: the run stays `human_stop`, and the missing branch is a warning.
      return afterPartial(state, cfg, out, sub.message);
    }
    case "status": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = classifyRead(out);
      if (read === "oversized") return fail("out_of_scope", "oversized path list");
      if (read === "error") return exitFailed(state, what(), out);
      const paths = parseStatus(out.stdout);
      if (paths === null) return unexpected("git status --porcelain -z output");
      if (paths.length === 0) return fail("empty_diff", "the attempt left no change in the tree");
      const outside = outsideScope(c.slice, paths);
      // each path escaped (quotePath, as every message that repeats a rejected or worker-made path): a worker-made name cannot add lines to the fix prompt
      if (outside.length > 0) return fail("out_of_scope", outside.map(quotePath).join("\n"));
      return afterScope(run, cfg, c, w, sub.report);
    }
    case "check":
    case "suite": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const verdict = classify(state, what(), out, cfg);
      if ("effect" in verdict) return verdict;
      const base: FailureKind = sub.step === "check" ? "check_failed" : "regression";
      // A claim of a pass is a false one only where the machine's run failed: a timeout or a check that could not run keeps its kind.
      const failure = checkFailure(sub.report.claimedPassed && verdict.outcome === "fail" ? "tool_claim" : base, verdict, out);
      if (failure !== null) return failAttempt(state, cfg, c, w, failure);
      return sub.step === "check" ? afterCheck(run, cfg, c, w, sub.report) : askDiff(run, cfg, c, w, sub.report);
    }
    case "diff": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = classifyRead(out);
      if (read === "oversized") return fail("out_of_scope", "oversized staged diff");
      if (read === "error") return exitFailed(state, what(), out);
      const staged = parseStaged(out.stdout);
      // a run begun under 0.2.0 replays its journaled diff read, which has no tree line (resume replays from the start)
      if (staged === null) return unexpected("the reviewed tree, then the staged diff; a run begun before pi-sdlc 0.2.1 cannot be resumed: relaunch it");
      const { tree, diff } = staged;
      const chunked = chunksOf(cfg, c, diff, sub.report);
      if (chunked.chunks.length === 0) return fail("empty_diff", "the staged diff has no file section");
      // What the commit takes is this tree: its paths are checked as the status read's were (R3 (a)).
      const outside = outsideScope(c.slice, parseDiff(diff).flatMap((f) => [f.oldPath, f.newPath]));
      if (outside.length > 0) return fail("out_of_scope", outside.map(quotePath).join("\n"));
      // R3 (c′): with `review.tamper = "fail"` the first tamper flag in diff order ends the attempt before any gate; else the
      // gates carry the flags (the review part reads them from the same diff). The flags are counted here, once per attempt,
      // and kept for the report (spec §11 Flags): an attempt whose diff has one, with whether it failed on them.
      const flags = diffFlags(diff, cfg.review, c.slice);
      const tamper = cfg.review.tamper === "fail" ? flags.tamper[0] : undefined;
      const flagged: RunFacts = flags.hygiene.length + flags.tamper.length === 0 ? run : {
        ...run,
        flags: [...run.flags, {
          sliceId: c.slice.id, attempt: w.a, hygiene: flags.hygiene.length, tamper: flags.tamper.length, lines: flagLines(flags), failed: tamper !== undefined,
        }],
      };
      if (tamper !== undefined) return failAttempt({ ...state, run: flagged }, cfg, c, w, { kind: "test_tamper", detail: `test tamper: ${tamper.file}:${tamper.line}: ${tamper.kind}`, findings: [] });
      const implLines = countImplLines(diff, c.slice, cfg.review.testPathMarkers);
      if (gatesOf(cfg, c, w).length === 0) return askCommit(flagged, cfg, c, w, implLines, tree);
      return askReview(flagged, cfg, c, w, { report: sub.report, diff, tree, implLines }, 0, 1, [], chunked);
    }
    case "review": {
      const review = reviewValue(r.value);
      if (review === null) return unexpected("a Review");
      // A reviewer's questions are queued (never blocking) and never change the gate's verdict (R7).
      const gate = gatesOf(cfg, c, w)[sub.gate];
      const source: LedgerSource | null = gate === undefined ? null
        : { step: gate.step, sliceId: c.slice.id, attempt: w.a, turn: null, gate: gate.name, chunk: sub.chunk };
      const heard = source === null ? run : hear(run, cfg, review.questions, source).run;
      return afterReview(at(heard, sub), cfg, c, sub, review);
    }
    case "evidence": {
      const j = judgeEvidence(state, cfg, c, sub);
      if ("effect" in j) return j;
      if (j.failure !== null) return failAttempt(at(j.kept, sub), cfg, c, w, j.failure);
      const rest = { report: sub.report, diff: sub.diff, tree: sub.tree, implLines: sub.implLines };
      return j.more ? askReview(j.kept, cfg, c, w, rest, sub.gate + 1, 1, []) : askCommit(j.kept, cfg, c, w, sub.implLines, sub.tree);
    }
    case "commit": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const verdict = classify(state, what(), out, cfg);
      if ("effect" in verdict) return verdict;
      const failure = checkFailure("commit_failed", verdict, out);
      if (failure !== null) return failAttempt(state, cfg, c, w, failure);
      const next: Working = { step: "commit_id", w, implLines: sub.implLines, audited: sub.audited };
      return ask(run, next, c, cfg, `commit-id:${c.slice.id}:${w.a}`, () => gitCmd("git rev-parse HEAD"));
    }
    case "commit_id": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      if (out.exitCode !== 0) return exitFailed(state, what(), out);
      const commit = out.stdout.trim();
      if (!COMMIT_ID.test(commit)) return unexpected("a commit id");
      const model = physical(cfg, w.rungs[w.rung]);
      if (model === undefined) throw new TypeError(`config.aliases has no alias ${JSON.stringify(w.rungs[w.rung])}`);
      const outcome: SliceOutcome = { id: c.slice.id, commit, implLines: sub.implLines, audited: sub.audited, attempts: w.a + 1, finalModel: model, checks: [] };
      return nextSlice({ ...run, slices: [...run.slices, outcome] }, cfg, w.index + 1);
    }
  }
}

export const phaseSlices: Phase<Sub> = { next: "adjust", start, advance };

// The slices phase (spec §3 rows 5 to 7, R3 to R5, §5.2, §5.4, §5.5, §9, §15): the slices in plan order. A
// slice starts with `git merge --ff-only` of the one before it (k > 1), then the attempt: the red turn and
// its check (which must fail), the green turn in the same session, the checkout (the slice's branch; the
// implementer's own commits are folded back into the index), and the gates in order: scope, the slice's
// check, the suite check, the staged diff (its paths too) in chunks and every active review gate (one agent
// per chunk, one evidence per gate), then the commit of the reviewed index and the commit's id. Every effect
// runs in the slice's own scope (the partial branch of a `human_stop` apart); the phase never reads usage
// and never seals its end (the machine does both).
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
import { CLIP_BYTES, COMMIT_ID, clip, findingValue, implValue, isObj, reviewValue, shellValue } from "./decode.ts";
import { oneLine } from "./text.ts";
import { activeGates, blockingFindings, gateFailure, gateLabel, reviewBlocks } from "./gates.ts";
import { nextRung, redRequired, rungs } from "./ladder.ts";
import type { Attempt } from "./ladder.ts";
import { countImplLines, featureBranch, parseDiff } from "./plan.ts";
import { fixPrompt, implementPrompt, reviewPrompt } from "./prompts.ts";
import { chunkDiff } from "./review-chunks.ts";
import { physical, roleAlias } from "./routing.ts";
import { checkTail, sig as sigOf } from "./signature.ts";
import type { FailureDetail } from "./signature.ts";
import { failedEffect, finish, handOver, openedPlan, proceed, sliceWorktreeName, withEvidence } from "./state.ts";
import type { Continue, Finished, OpenedPlan, Phase, PhaseAdvance, RunFacts, RunState, SliceOutcome } from "./state.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import { FAILURE_KINDS } from "./types.ts";
import type { Effect, EffectResult, FailureKind, Finding, ImplReport, Review, ReviewGate, Slice } from "./types.ts";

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
 * detail) and the findings of the reviews that blocked it (a fix prompt carries them). */
export interface AttemptFailure extends FailureDetail {
  readonly findings: readonly Finding[];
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
 * run's message. */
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
  | { step: "head"; w: Where; report: ImplReport }
  | { step: "uncommit"; w: Where; report: ImplReport }
  | { step: "status"; w: Where; report: ImplReport }
  | { step: "check"; w: Where; report: ImplReport }
  | { step: "suite"; w: Where; report: ImplReport }
  | { step: "diff"; w: Where; report: ImplReport }
  | { step: "review"; w: Where; report: ImplReport; diff: string; implLines: number; gate: number; chunk: number; total: number; reviews: Review[] }
  | { step: "evidence"; w: Where; report: ImplReport; diff: string; implLines: number; gate: number; reviews: Review[]; content: string }
  | { step: "commit"; w: Where; implLines: number; audited: boolean }
  | { step: "commit_id"; w: Where; implLines: number; audited: boolean }
  | { step: "done" };

type Working = Exclude<Sub, { step: "phase" } | { step: "done" }>;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isStr = (v: unknown): v is string => typeof v === "string";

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
  return isObj(x) && isKind(x.kind) && isStr(x.detail) && Array.isArray(findings) && findings.every((f) => findingValue(f) !== null);
}

const isReport = (x: unknown): x is ImplReport => implValue(x) !== null;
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
    case "head":
    case "uncommit":
    case "status":
    case "check":
    case "suite":
    case "diff":
      return isWhere(x.w) && isReport(x.report);
    case "review":
      return (
        isWhere(x.w) && isReport(x.report) && isStr(x.diff) && isCount(x.implLines) && isCount(x.gate) &&
        isCount(x.chunk) && isCount(x.total) && x.chunk >= 1 && x.chunk <= x.total && isReviews(x.reviews)
      );
    case "evidence":
      return (
        isWhere(x.w) && isReport(x.report) && isStr(x.diff) && isCount(x.implLines) && isCount(x.gate) &&
        isReviews(x.reviews) && isStr(x.content)
      );
    case "commit":
    case "commit_id":
      return isWhere(x.w) && isCount(x.implLines) && typeof x.audited === "boolean";
    default:
      return false;
  }
}

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "slices", run, sub });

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

const lost = (state: RunState<Sub>, fact: string): Finished => finish(state, "failed", `slices phase: the state has no ${fact}`);

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** The gates that run at this attempt (spec §5.4), in list order. */
const gatesOf = (cfg: SdlcConfig, c: Ctx, w: Where): ReviewGate[] =>
  activeGates(cfg.workflows.hybrid.reviews[c.opened.tier], w.a, c.seed, c.slice.id);

/** The chunks of the staged diff, as the review gates see them (the implementer's report is labelled in the summary). */
const chunksOf = (cfg: SdlcConfig, c: Ctx, diff: string, report: ImplReport) => chunkDiff(diff, cfg.review, c.slice, report.summary);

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
 * ref can move before a hook ends it (`timeout`). A failure after the read (the gates) leaves the folded index
 * as it is; `head`'s own violation is repaired by the fix. */
const BEFORE_CHECKOUT: ReadonlySet<string> = new Set(["red", "red_check", "green", "fix", "commit"]);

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
const partialBranch = (cfg: SdlcConfig, run: RunFacts): string => `${featureBranch(cfg.featureBranchPrefix, run.input.slug)}-partial`;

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
  const { run } = state;
  const last = run.slices.at(-1);
  if (last === undefined) return finish(state, "human_stop", message);
  const accepted = run.worktrees.find((x) => x.id === last.id);
  if (accepted === undefined) return lost(state, `worktree of slice ${last.id}`);
  const name = partialBranch(cfg, run);
  return ask(
    run, { step: "partial", w, message }, c, cfg, `partial:${c.slice.id}:${failed}`, () => gitCmd(`git branch ${q(name)} ${q(accepted.branch)}`), null,
  );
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
  return ask(run, { step: "fix_diff", w: to, fail }, c, cfg, `fix-diff:${c.slice.id}:${to.a}`, () => readCmd(DIFF_CMD));
}

/** The fix turn (spec §3 row 7): the failure's kind and detail, the findings of every blocking chunk and the
 * staged diff (`null`: too large to read) in the prompt, in a fresh session, on the rung the ladder named. */
function fixAgent(run: RunFacts, c: Ctx, w: Where, f: AttemptFailure, diff: string | null): Effect {
  return {
    kind: "agent",
    label: `fix:${c.slice.id}:${w.a}`,
    step: "fix",
    model: w.rungs[w.rung],
    prompt: fixPrompt(run.input, c.slice, { kind: f.kind, detail: f.detail }, f.findings, diff, c.opened.plan.suiteCheck),
    schema: stepSchema("fix"),
    worktree: c.name,
    session: null,
    retries: stepRetries("fix"),
  };
}

/** A read or git command that exited with a code the phase does not handle: the run fails. */
function exitFailed(state: RunState<Sub>, what: string, out: ShellOutput): Finished {
  const why = out.stderr.trim();
  return finish(state, "failed", `${what} ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`);
}

/** The agent of an implement turn: the red and the green turn of an attempt share one session. */
function implementAgent(run: RunFacts, c: Ctx, w: Where, turn: "red" | "green"): Effect {
  return {
    kind: "agent",
    label: `implement:${c.slice.id}:${w.a}`,
    step: "implement",
    model: w.rungs[w.rung],
    prompt: implementPrompt(run.input, c.opened.design, c.slice, turn, c.opened.plan.suiteCheck),
    schema: stepSchema("implement"),
    worktree: c.name,
    session: `${c.slice.id}-a${w.a}`,
    retries: stepRetries("implement"),
  };
}

/** The alias of the model of `gate`'s role at the tier; a config without one is broken (a throw, as a missing fixed role). */
function modelOf(cfg: SdlcConfig, c: Ctx, gate: ReviewGate): string {
  const model = roleAlias(cfg, gate.role, c.opened.tier);
  if (model === undefined) throw new RangeError(`config has no model for role ${gate.role}`);
  return model;
}

/** The label of a gate's evidence (spec §14.3): one per gate run, `review:<gate>:<slice>:<attempt>`. */
const evidenceLabel = (gate: string, c: Ctx, w: Where): string => `review:${gate}:${c.slice.id}:${w.a}`;

/** What a gate run stores (R6): who reviewed, how many chunks, and every chunk's review with its verdict. */
function gateEvidence(cfg: SdlcConfig, c: Ctx, w: Where, gate: ReviewGate, reviews: readonly Review[]): string {
  return JSON.stringify({
    slice: c.slice.id, attempt: w.a, gate: gate.name, step: gate.step, model: modelOf(cfg, c, gate), chunks: reviews.length,
    blocked: reviews.some(reviewBlocks),
    reviews: reviews.map((r, i) => ({ chunk: i + 1, verdict: r.verdict, findings: r.findings })),
  }, null, 2);
}

/** The agent of chunk `k` of `gate`: its step's instructions and schema, the model of its role at the tier. */
function reviewAgent(cfg: SdlcConfig, c: Ctx, w: Where, gate: ReviewGate, chunked: ReturnType<typeof chunksOf>, k: number): Effect {
  return {
    kind: "agent",
    label: gateLabel(gate, c.slice.id, w.a, k),
    step: gate.step,
    model: modelOf(cfg, c, gate),
    prompt: reviewPrompt(gate, chunked, k),
    schema: stepSchema(gate.step),
    worktree: c.name,
    session: null,
    retries: stepRetries(gate.step),
  };
}

/** The attempt starts with the red turn (R4: attempt 0). */
function beginAttempt(run: RunFacts, c: Ctx, w: Where): Continue {
  return proceed(at(run, { step: "red", w }), implementAgent(run, c, w, "red"));
}

/** Slice `index`: its first attempt, after the merge of the slice before it (spec §9, stacking). */
function startSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const c = look(run, index);
  if (!c.ok) return lost(at(run, { step: "phase" }), c.missing);
  const w: Where = { index, a: 0, rung: 0, red: false, rungs: rungs(cfg, c.opened.tier, c.slice.startAtCloud), history: [] };
  if (index === 0) return beginAttempt(run, c, w);
  const previous = run.worktrees[index - 1];
  if (previous === undefined) return lost(at(run, { step: "phase" }), `worktree of slice #${index}`);
  return ask(run, { step: "merge", w }, c, cfg, `merge:${c.slice.id}:0`, () => gitCmd(`git merge --ff-only ${q(previous.branch)}`));
}

/** The slice after `index`, or the hand-over to finalize when it was the last. */
function nextSlice(run: RunFacts, cfg: SdlcConfig, index: number): PhaseAdvance {
  const opened = openedPlan(run);
  if (opened === null) return lost(at(run, { step: "phase" }), "opened plan");
  return index < opened.plan.slices.length ? startSlice(run, cfg, index) : handOver(at(run, { step: "done" }));
}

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
const DIFF_CMD = "git add -A && git diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv";

function askDiff(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, report: ImplReport): PhaseAdvance {
  return ask(run, { step: "diff", w, report }, c, cfg, `diff:${c.slice.id}:${w.a}`, () => readCmd(DIFF_CMD));
}

/** Chunk `chunk` of the gate at position `gate`; `reviews` are the answers for the chunks before it. */
function askReview(
  run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, rest: { report: ImplReport; diff: string; implLines: number },
  gate: number, chunk: number, reviews: Review[], chunked: ReturnType<typeof chunksOf> = chunksOf(cfg, c, rest.diff, rest.report),
): PhaseAdvance {
  const total = chunked.chunks.length;
  const state = at(run, { step: "review", w, ...rest, gate, chunk, total, reviews });
  const g = gatesOf(cfg, c, w)[gate];
  if (g === undefined || chunk > total) return lost(state, `gate #${gate + 1} with chunk ${chunk}`);
  return proceed(state, reviewAgent(cfg, c, w, g, chunked, chunk));
}

function askCommit(run: RunFacts, cfg: SdlcConfig, c: Ctx, w: Where, implLines: number): PhaseAdvance {
  const audited = gatesOf(cfg, c, w).some((g) => g.step === "audit");
  // One line, quoted as a whole: the goal is the plan's text, not ours. The index is what the diff read staged
  // and the gates reviewed: no second `git add`, so what is committed is what was reviewed.
  const message = `sdlc(${run.input.slug}/${c.slice.id}): ${c.slice.goal.replace(/\s+/g, " ").trim()}`;
  return ask(
    run, { step: "commit", w, implLines, audited }, c, cfg, `commit:${c.slice.id}:${w.a}`,
    () => checkCmd(`git -c commit.gpgsign=false commit -q -m ${q(message)}`, cfg.timeouts.checkMs),
  );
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
  if (!r.ok) {
    const agentFault = r.code === "AGENT_FAILED" || r.code === "AGENT_TIMEOUT" || r.code === "RESULT_INVALID";
    const fault = agentFault ? AGENT_FAULTS.get(sub.step) : undefined;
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
      return out.exitCode === 0 ? beginAttempt(run, c, w) : exitFailed(state, what(), out);
    }
    case "red": {
      if (implValue(r.value) === null) return unexpected("an ImplReport");
      return ask(run, { step: "red_check", w }, c, cfg, `red-check:${c.slice.id}:${w.a}`, bounded(cfg, c.slice.check));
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
          return proceed(at(run, { step: "green", w: established }), implementAgent(run, c, established, "green"));
        }
        default:
          return verdict satisfies never;
      }
    }
    case "green": {
      const report = implValue(r.value);
      if (report === null) return unexpected("an ImplReport");
      return askHead(run, cfg, c, w, report);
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
      return out.exitCode === 0 ? beginAttempt(run, c, w) : exitFailed(state, what(), out);
    }
    case "fix_diff": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const read = classifyRead(out);
      if (read === "error") return exitFailed(state, what(), out);
      return proceed(at(run, { step: "fix", w }), fixAgent(run, c, w, sub.fail, read === "oversized" ? null : out.stdout));
    }
    case "fix": {
      const report = implValue(r.value);
      if (report === null) return unexpected("an ImplReport");
      return askHead(run, cfg, c, w, report);
    }
    case "partial": {
      const out = shellValue(r.value);
      if (out === null) return unexpected("a shell result");
      const name = partialBranch(cfg, run);
      if (out.exitCode === 0) {
        const done = finish(state, "human_stop", sub.message);
        return { ...done, result: { ...done.result, partialBranch: name } };
      }
      // The ladder ended all the same: the run stays `human_stop`, and the missing branch is a warning.
      const why = out.stderr.trim();
      const warning = `partial branch ${name} was not created: git branch ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`;
      return finish(at({ ...run, warnings: [...run.warnings, warning] }, sub), "human_stop", sub.message);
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
      if (outside.length > 0) return fail("out_of_scope", outside.join("\n"));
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
      const chunked = chunksOf(cfg, c, out.stdout, sub.report);
      if (chunked.chunks.length === 0) return fail("empty_diff", "the staged diff has no file section");
      // What the commit takes is this index: its paths are checked as the status read's were (R3 (a)).
      const outside = outsideScope(c.slice, parseDiff(out.stdout).flatMap((f) => [f.oldPath, f.newPath]));
      if (outside.length > 0) return fail("out_of_scope", outside.join("\n"));
      const implLines = countImplLines(out.stdout, c.slice, cfg.review.testPathMarkers);
      if (gatesOf(cfg, c, w).length === 0) return askCommit(run, cfg, c, w, implLines);
      return askReview(run, cfg, c, w, { report: sub.report, diff: out.stdout, implLines }, 0, 1, [], chunked);
    }
    case "review": {
      const review = reviewValue(r.value);
      if (review === null) return unexpected("a Review");
      const gates = gatesOf(cfg, c, w);
      const gate = gates[sub.gate];
      if (gate === undefined) return lost(state, `gate #${sub.gate + 1}`);
      const reviews = [...sub.reviews, review];
      if (sub.chunk < sub.total) {
        return askReview(run, cfg, c, w, { report: sub.report, diff: sub.diff, implLines: sub.implLines }, sub.gate, sub.chunk + 1, reviews);
      }
      // Every chunk of the gate is reviewed, then the gate is stored and judged (R3 (d), R6).
      const content = gateEvidence(cfg, c, w, gate, reviews);
      const next: Sub = { step: "evidence", w, report: sub.report, diff: sub.diff, implLines: sub.implLines, gate: sub.gate, reviews, content };
      return proceed(at(run, next), { kind: "evidence", label: evidenceLabel(gate.name, c, w), content });
    }
    case "evidence": {
      const gates = gatesOf(cfg, c, w);
      const gate = gates[sub.gate];
      if (gate === undefined) return lost(state, `gate #${sub.gate + 1}`);
      const kept = withEvidence(run, evidenceLabel(gate.name, c, w), sub.content);
      if (sub.reviews.some(reviewBlocks)) {
        const findings = blockingFindings(sub.reviews);
        return failAttempt(at(kept, sub), cfg, c, w, { ...gateFailure(gate, findings), findings });
      }
      const rest = { report: sub.report, diff: sub.diff, implLines: sub.implLines };
      return sub.gate + 1 < gates.length ? askReview(kept, cfg, c, w, rest, sub.gate + 1, 1, []) : askCommit(kept, cfg, c, w, sub.implLines);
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
      const outcome: SliceOutcome = { id: c.slice.id, commit, implLines: sub.implLines, audited: sub.audited, attempts: w.a + 1, finalModel: model };
      return nextSlice({ ...run, slices: [...run.slices, outcome] }, cfg, w.index + 1);
    }
  }
}

export const phaseSlices: Phase<Sub> = { next: "finalize", start, advance };

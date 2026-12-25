// The serial merge queue of a wave (amendments C7, C8): it lands finished slices, one after the other, on the integration
// worktree. One landing is `merge-tree` of the tip and the slice's commit, the merge commit, the slice's check and the suite
// check on a detached, clean checkout of that commit, a clean checkout once more, the compare-and-swap of the integration
// branch, and the re-attach. A conflict or a failing gate evicts the slice and the queue goes on; anything else that goes wrong
// is infrastructure and ends it. The slice has landed once the branch has moved, whatever follows: when the answer of the move
// is lost, the branch is read.
// Every end but an infraError leaves the integration worktree on its branch, clean, at `integration.commit`, and each switch
// proves it (`CLEAN`, `merge-queue.ts`); an infraError before the branch has moved puts the checkout back first. All effects are
// shells in the integration worktree, and each may run twice. Pure: no node, pi or pew imports; the state is plain data.
import { classifyCheck, userCheckCmd } from "./commands.ts";
import type { ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { clip, isObj, isStr, isStrs, shellValue } from "./decode.ts";
import {
  casUpdateRefCmd, checkoutBranchCmd, classifyMergeTreeCheck, classifyShellGateCheck, commitTreeCmd, detachCheckoutCmd, gateCmd, isGitOid,
  isSafeBranch, mergeTreeCmd, parseCheckout, parseMergeTreeResult, readRefCmd,
} from "./merge-queue.ts";
import type { MergeTreeOutcome } from "./merge-queue.ts";
import { quotePath } from "./plan.ts";
import { CHECK_TAIL_BYTES, checkTail } from "./signature.ts";
import type { IntegrationTip, SliceOutcome } from "./state.ts";
import { oneLine, utf8Bytes } from "./text.ts";
import { CHECK_SCOPES, CHECK_STATUSES } from "./types.ts";
import type { CheckRecord, CheckRecordResult, Effect, EffectResult, TddPlan } from "./types.ts";

/** A finished slice: its own commit, and in `checks` its one `slice_gate` record. */
export interface MergeCandidate {
  readonly outcome: SliceOutcome;
}

/** A slice that did not land: `detail` is the text for its next prompt, `record` the `post_merge` record of what failed,
 * `files` the paths of a conflict (absent for a failed gate, and in a state of 0.4.0). */
export interface MergeEviction {
  readonly sliceId: string;
  readonly why: "conflict" | "gate";
  readonly detail: string;
  readonly record: CheckRecord;
  readonly files?: readonly string[];
}

export interface MergeQueueContext {
  readonly slug: string;
  readonly launchHead: string;
  readonly cfg: SdlcConfig;
  /** The plan with its slices as extended: their paths order the queue, their checks and `suiteCheck` are the gates. */
  readonly plan: TddPlan;
}

/** `landed` in the order of landing, each with its `slice_gate` and its `post_merge` record; `integration` holds them all. After
 * an `infraError` a candidate may be in neither list: it was not tried, or not to its end. */
export interface MergeQueueResult {
  readonly integration: IntegrationTip;
  readonly landed: readonly SliceOutcome[];
  readonly evicted: readonly MergeEviction[];
  readonly infraError: string | null;
}

/** A merge commit that passed the gates, with the record of the last one. */
interface Verified {
  readonly merge: string;
  readonly record: CheckRecord;
}

/** The shell that is awaited. `attach` follows a landing (`parents`: what the merge must have) or an eviction (null). `look`
 * reads the branch after a move that failed with `why`. `abandon` is the re-attach before the queue ends with `why`; `tried` is
 * the merge the branch may have moved to, as long as nothing has told. */
type Step =
  | { readonly at: "tree" | "commit" }
  | { readonly at: "check" | "suite"; readonly merge: string }
  | ({ readonly at: "clean" | "ref" } & Verified)
  | { readonly at: "attach"; readonly parents: readonly string[] | null }
  | ({ readonly at: "look"; readonly why: string } & Verified)
  | { readonly at: "abandon"; readonly why: string; readonly tried: Verified | null };

/** `candidates` in the order they are tried, `index` the one that is landing. */
export interface MergeQueueState {
  readonly candidates: readonly MergeCandidate[];
  readonly index: number;
  readonly integration: IntegrationTip;
  readonly landed: readonly SliceOutcome[];
  readonly evicted: readonly MergeEviction[];
  readonly step: Step;
}

export type MergeQueueAdvance =
  | { readonly done: false; readonly state: MergeQueueState; readonly effect: Effect }
  | { readonly done: true; readonly result: MergeQueueResult };

const isCount = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0;
const isOid = (x: unknown): x is string => isStr(x) && isGitOid(x);
const isListOf = (x: unknown, item: (v: unknown) => boolean): x is unknown[] => Array.isArray(x) && x.every(item);

function isRecord(x: unknown): x is CheckRecord {
  if (!isObj(x) || !isStr(x.gateId) || !CHECK_SCOPES.some((s) => s === x.scope) || !CHECK_STATUSES.some((s) => s === x.status)) return false;
  if (!isCount(x.durationMs) || !(x.exitCode === null || typeof x.exitCode === "number")) return false;
  return [x.command, x.skipReason, x.artifactSha256, x.failureSignature].every((t) => t === null || isStr(t));
}

export const isOutcome = (x: unknown): x is SliceOutcome =>
  isObj(x) && isStr(x.id) && isOid(x.commit) && isCount(x.implLines) && typeof x.audited === "boolean" && isCount(x.attempts) && isStr(x.finalModel) &&
  isListOf(x.checks, isRecord);

const isEviction = (x: unknown): boolean =>
  isObj(x) && isStr(x.sliceId) && (x.why === "conflict" || x.why === "gate") && isStr(x.detail) && isRecord(x.record) &&
  (x.files === undefined || isStrs(x.files));

function isTip(x: unknown): x is IntegrationTip {
  if (!isObj(x) || !isOid(x.commit) || !isObj(x.worktree)) return false;
  const { id, name, path, branch } = x.worktree;
  return isStrs([id, name, path]) && isStr(branch) && isSafeBranch(branch);
}

const isVerified = (x: unknown): boolean => isObj(x) && isOid(x.merge) && isRecord(x.record);

function isStep(x: unknown): x is Step {
  if (!isObj(x)) return false;
  switch (x.at) {
    case "tree":
    case "commit":
      return true;
    case "check":
    case "suite":
      return isOid(x.merge);
    case "clean":
    case "ref":
      return isVerified(x);
    case "look":
      return isStr(x.why) && isVerified(x);
    case "attach":
      return x.parents === null || isListOf(x.parents, isOid);
    case "abandon":
      return isStr(x.why) && (x.tried === null || isVerified(x.tried));
    default:
      return false;
  }
}

/** A state of this queue, as far as `advanceMergeQueue` reads it. */
export function isMergeQueueState(x: unknown): x is MergeQueueState {
  if (!isObj(x) || !isListOf(x.candidates, (c) => isObj(c) && isOutcome(c.outcome)) || !isCount(x.index) || x.index >= x.candidates.length) return false;
  return isTip(x.integration) && isListOf(x.landed, isOutcome) && isListOf(x.evicted, isEviction) && isStep(x.step);
}

const current = (s: MergeQueueState): SliceOutcome => s.candidates[s.index].outcome;

/** How a failure names the shell that was awaited. */
function whatOf(s: MergeQueueState): string {
  const { id } = current(s);
  switch (s.step.at) {
    case "tree": return `merge of slice ${id} with the accepted slices`;
    case "commit": return `merge commit of slice ${id}`;
    case "check": return `check of slice ${id} after its merge`;
    case "suite": return `suiteCheck after the merge of slice ${id}`;
    case "clean": return `clean checkout of the merge of slice ${id}`;
    case "ref": return `move of the integration branch to slice ${id}`;
    case "look": return `read of the integration branch after slice ${id}`;
    case "attach":
    case "abandon": return `checkout of the integration branch after slice ${id}`;
  }
}

/** The label is unique in the run: a slice that comes back in a later wave has made another attempt. */
function ask(from: MergeQueueState, step: Step, build: () => ShellCommand): MergeQueueAdvance {
  const state = { ...from, step };
  const { id, attempts } = current(state);
  const label = `merge-${step.at === "abandon" ? "attach" : step.at}:${id}:${attempts - 1}`;
  try {
    return { done: false, state, effect: { kind: "shell", label, worktree: state.integration.worktree.name, ...build() } };
  } catch (e) {
    // a text that cannot be quoted or bounded ends the run, it does not throw (as in the slices phase)
    if (!(e instanceof RangeError)) throw e;
    return fail(state, `${whatOf(state)}: ${clip(e.message)}`);
  }
}

function ended(s: MergeQueueState, infraError: string | null): MergeQueueAdvance {
  const { integration, landed, evicted } = s;
  return { done: true, result: { integration, landed, evicted, infraError } };
}

/** The queue ends with an infraError; a checkout that the landing has taken off its branch is put back first. */
function fail(s: MergeQueueState, why: string): MergeQueueAdvance {
  const { step } = s;
  switch (step.at) {
    case "tree":
    case "commit": // the checkout was not touched
    case "attach": // nothing is left to try
      return ended(s, why);
    case "abandon":
      return ended(s, `${step.why}; ${why}${step.tried === null ? "" : `; it is not known whether slice ${current(s).id} has landed`}`);
    case "check":
    case "suite":
    case "clean":
      return abandon(s, why, null);
    case "ref":
      return ask(s, { ...step, at: "look", why }, () => readRefCmd(refOf(s)));
    case "look":
      return abandon(s, `${step.why}; ${why}`, { merge: step.merge, record: step.record });
  }
}

const refOf = (s: MergeQueueState): string => `refs/heads/${s.integration.worktree.branch}`;
const abandon = (s: MergeQueueState, why: string, tried: Verified | null): MergeQueueAdvance =>
  ask(s, { at: "abandon", why, tried }, () => checkoutBranchCmd(s.integration.worktree.branch));

function tryNext(s: MergeQueueState, ctx: MergeQueueContext): MergeQueueAdvance {
  if (s.index >= s.candidates.length) return ended(s, null);
  const commits = { baseCommit: ctx.launchHead, tipCommit: s.integration.commit, sliceCommit: current(s).commit };
  return ask(s, { at: "tree" }, () => mergeTreeCmd(commits));
}
const afterCurrent = (s: MergeQueueState, ctx: MergeQueueContext): MergeQueueAdvance => tryNext({ ...s, index: s.index + 1 }, ctx);

function askGate(s: MergeQueueState, ctx: MergeQueueContext, at: "check" | "suite", merge: string): MergeQueueAdvance {
  const { id } = current(s);
  const command = at === "suite" ? ctx.plan.suiteCheck : ctx.plan.slices.find((x) => x.id === id)?.check;
  if (command === null || command === undefined) return fail(s, `merge queue: the plan has no ${at} for slice ${id}`);
  return ask(s, { at, merge }, () => gateCmd(merge, userCheckCmd(command, ctx.cfg.timeouts.checkMs)));
}

const askAttach = (s: MergeQueueState, parents: readonly string[] | null): MergeQueueAdvance =>
  ask(s, { at: "attach", parents }, () => checkoutBranchCmd(s.integration.worktree.branch));

const evict = (s: MergeQueueState, e: Omit<MergeEviction, "sliceId">): MergeQueueState => ({ ...s, evicted: [...s.evicted, { sliceId: current(s).id, ...e }] });

/** The branch has moved to the merge: the slice has landed. */
function land(s: MergeQueueState, { merge, record }: Verified): MergeQueueState {
  const c = current(s);
  return { ...s, integration: { ...s.integration, commit: merge }, landed: [...s.landed, { ...c, checks: [...c.checks, record] }] };
}

/** Why the checkout that a re-attach printed is not the integration branch at its tip (with `parents`, when they are known), or null. */
function misplaced(s: MergeQueueState, out: ShellOutput, parents: readonly string[] | null): string | null {
  const read = parseCheckout(out.stdout);
  if (read === null) return "unexpected result (the branch, HEAD and its parents)";
  const { branch } = s.integration.worktree;
  if (read.ref !== refOf(s)) return `HEAD is on ${read.ref}, not on ${branch}`;
  if (read.head !== s.integration.commit) return `${branch} is at ${read.head}, not at ${s.integration.commit}`;
  if (parents !== null && read.parents.join(" ") !== parents.join(" ")) return `the parents of ${read.head} are not ${parents.join(" and ")}`;
  return null;
}

const outputOf = (out: ShellOutput): string => [out.stdout, out.stderr].filter((t) => t.trim() !== "").join("\n");

/** The records are built from fixed ids and an exit code: one that is refused is a bug here, not a run's failure. */
function recordOf(r: CheckRecordResult): CheckRecord {
  if (!r.ok) throw new TypeError(`merge queue: ${r.error}`);
  return r.value;
}

/** One line per conflict, as git tells it; the paths when it tells none. */
function conflictDetail(outcome: Extract<MergeTreeOutcome, { kind: "conflict" }>): string {
  const told = outcome.messages.filter((m) => m.conflictType.startsWith("CONFLICT")).map((m) => oneLine(m.message));
  const lines = told.length > 0 ? told : outcome.conflictedPaths.map(quotePath);
  return clip(["the slice does not merge with the accepted slices:", ...lines].join("\n"), CHECK_TAIL_BYTES);
}

/** Label and tail together stay within what a fix prompt shows, which cuts at the front. */
function gateDetail(at: "check" | "suite", text: string): string {
  const label = `the ${at === "check" ? "slice's" : "suite"} check failed after the merge with the accepted slices:\n`;
  return label + checkTail(text, CHECK_TAIL_BYTES - utf8Bytes(label));
}

/** Lands `candidates` on `integration`, whose worktree is on its branch, clean, at its commit: the fewest paths first (the
 * smallest chance of a conflict for those after it), then by id. */
export function startMergeQueue(candidates: readonly MergeCandidate[], integration: IntegrationTip, ctx: MergeQueueContext): MergeQueueAdvance {
  const paths = new Map(ctx.plan.slices.map((s) => [s.id, s.files.length + s.tests.length]));
  const size = (c: MergeCandidate): number => paths.get(c.outcome.id) ?? 0;
  const ordered = [...candidates].sort((a, b) => size(a) - size(b) || (a.outcome.id < b.outcome.id ? -1 : a.outcome.id > b.outcome.id ? 1 : 0));
  const s: MergeQueueState = { candidates: ordered, index: 0, integration, landed: [], evicted: [], step: { at: "tree" } };
  const lost = ordered.find((c) => !paths.has(c.outcome.id));
  if (lost !== undefined) return ended(s, `merge queue: slice ${lost.outcome.id} is not in the plan`);
  const { branch } = integration.worktree;
  if (!isSafeBranch(branch)) return ended(s, `merge queue: the integration branch ${JSON.stringify(branch)} is none it may move`);
  return tryNext(s, ctx);
}

/** The step after the awaited shell answered `r`. */
export function advanceMergeQueue(s: MergeQueueState, r: EffectResult, ctx: MergeQueueContext): MergeQueueAdvance {
  const { step } = s;
  const c = current(s);
  const failed = (why: string): MergeQueueAdvance => fail(s, `${whatOf(s)}: ${why}`);
  if (!r.ok) return failed(clip(`${r.code}: ${r.message}`));
  const out = shellValue(r.value);
  if (out === null) return failed("unexpected result (a shell result)");
  const exitFailed = (): MergeQueueAdvance => {
    const why = out.stderr.trim();
    return failed(`${out.exitCode === null ? "ended by a signal" : `exited ${out.exitCode}`}${why === "" ? "" : `: ${clip(why)}`}`);
  };

  switch (step.at) {
    case "tree": {
      if (out.exitCode === null) return exitFailed();
      const outcome = parseMergeTreeResult(out.exitCode, out.stdout, out.stderr);
      switch (outcome.kind) {
        case "clean": {
          const message = `sdlc(${ctx.slug}): merge ${c.id}`;
          return ask(s, { at: "commit" }, () => commitTreeCmd({ treeOid: outcome.treeOid, parents: [s.integration.commit, c.commit], message }));
        }
        case "conflict": {
          const record = recordOf(classifyMergeTreeCheck({ gateId: "merge-tree", outcome, durationMs: 0 }));
          return afterCurrent(evict(s, { why: "conflict", detail: conflictDetail(outcome), record, files: outcome.conflictedPaths }), ctx);
        }
        case "infra_error":
          return failed(clip(outcome.message));
        default:
          return outcome satisfies never;
      }
    }
    case "commit": {
      if (out.exitCode !== 0) return exitFailed();
      const merge = out.stdout.trim();
      return isGitOid(merge) ? askGate(s, ctx, "check", merge) : failed("unexpected result (a commit id)");
    }
    case "check":
    case "suite": {
      // the check's own signals are exit codes of its wrapper: here the wrapper was killed, and nothing was judged
      if (out.exitCode === null) return exitFailed();
      const { at, merge } = step;
      const verdict = classifyCheck(out, ctx.cfg.timeouts.checkMs);
      if (verdict.outcome === "error") {
        const why = clip(oneLine(checkTail(outputOf(out), 1000)));
        return failed(`${verdict.detail}${why === "" ? "" : `: ${why}`}`);
      }
      const gateId = at === "check" ? "check" : "suiteCheck";
      const timedOut = verdict.outcome === "timeout";
      const record = recordOf(classifyShellGateCheck({ gateId, scope: "post_merge", exitCode: out.exitCode, durationMs: 0, timedOut }));
      if (verdict.outcome === "pass") {
        if (at === "check" && ctx.plan.suiteCheck !== null) return askGate(s, ctx, "suite", merge);
        // off whatever branch the check has switched to, before the integration branch moves
        return ask(s, { at: "clean", merge, record }, () => detachCheckoutCmd(merge));
      }
      const detail = gateDetail(at, verdict.outcome === "timeout" ? verdict.detail : outputOf(out));
      return askAttach(evict(s, { why: "gate", detail, record }), null);
    }
    case "clean": {
      if (out.exitCode !== 0) return exitFailed();
      const { merge, record } = step;
      const move = { ref: refOf(s), newOid: merge, expectedOldOid: s.integration.commit };
      return ask(s, { at: "ref", merge, record }, () => casUpdateRefCmd(move));
    }
    case "ref":
      return out.exitCode === 0 ? askAttach(land(s, step), [s.integration.commit, c.commit]) : exitFailed();
    case "attach": {
      if (out.exitCode !== 0) return exitFailed();
      const wrong = misplaced(s, out, step.parents);
      return wrong === null ? afterCurrent(s, ctx) : failed(wrong);
    }
    case "look": {
      if (out.exitCode !== 0) return exitFailed();
      const tip = out.stdout.trim();
      if (!isGitOid(tip)) return failed("unexpected result (a commit id)");
      return abandon(tip === step.merge ? land(s, step) : s, step.why, null);
    }
    case "abandon": {
      const { why, tried } = step;
      // HEAD is printed before the clean, which may fail
      const head = parseCheckout(out.stdout)?.head;
      if (tried !== null && head !== undefined) return advanceMergeQueue({ ...(head === tried.merge ? land(s, tried) : s), step: { at: "abandon", why, tried: null } }, r, ctx);
      if (out.exitCode !== 0) return exitFailed();
      const wrong = misplaced(s, out, null);
      return wrong === null ? ended(s, why) : failed(wrong);
    }
    default:
      return step satisfies never;
  }
}

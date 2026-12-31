// The finalize phase (spec §3 row 8, §9 cleanup, artifacts and finalize (1)–(6), §11, §14.3, §15): every slice is
// accepted, in any order. One worktree holds them all (`tipWorktree`): the integration worktree of a run that has one,
// else the last accepted slice's, on whose branch the others are stacked; "the last" in this module is that worktree.
// In its scope the cleanup agent runs (iff `finalizeCleanup`); the checkout is read as after an implementer turn (its
// own commits are folded back), then the scope gate over every slice's files and tests, every slice's check and the
// suiteCheck, the staged paths, and the commit `sdlc(<slug>): cleanup`; any failure there
// discards the cleanup (`git reset --hard` to the commit it started from, `git clean`; a warning) and the run goes
// on. The scope gate, the checks and the cleanup's languages read `run.plan`: every slice's files and tests as the
// S2 scope deltas left them, the adjustment slice's among them. Then the artifacts (iff `artifacts.commit`):
// overview.md, design.md and plan.md, and ledger.md iff the ledger is non-empty, written into the worktree and committed;
// a write or a commit that fails is reset, with a warning. Then, outside every scope: (1) the caller's
// HEAD and tree (a change, or a read that cannot be trusted, is a warning, no more: the run needs nothing of that checkout), (2)
// the accepted commit and the branch of every other slice of the plan ancestors of the last, (3) the feature branch, iff
// the last still holds the commit with the accepted work (the cleanup's once committed), then the partial branch deleted,
// then the final check: the run's `finalCheck`, once, on a clean checkout of the feature branch's commit in the last
// worktree (`branchGateCmd`, which moves no branch); a check that is not green, over its time or that cannot run ends the
// run `failed` with the feature branch and every worktree kept, and the end of its output is in the message; without a
// `finalCheck` the step is left out. (4) each worktree of the run removed (`runWorktrees`: the slices', then the moved-HEAD worktree of an
// adjustment slice that could not be opened, which is in no plan, spec §5.6 (6), then the integration worktree), then its
// branch deleted (two effects; the branch only once its worktree is gone, and a failure of either half is named as that
// half), (5) the usage, (6) the archive iff `archiveDir`. A failing (2) or (3) ends the run `failed` with the rest listed; the machine
// reads the usage then.
//
// Destructive git only ever touches the run's own worktrees and branches: the resets run in the last worktree's scope
// behind a guard that refuses any checkout not on its branch, and a worktree is removed (and then its branch) only when
// its branch is the one pew made for this worktree and the worktree at the stored path is checked out on it (tested in
// the removal's own command, so a wrong path in the state removes nothing, and no branch is deleted for it).
//
// A command that was cut runs again on the state it left (pew records an answer, not the work): the commits, the feature branch, the
// removals and the deletions take their own work for done, and nothing else.
// Pure: no node, pi or pew imports.
import { READ_CAP, checkCmd, classifyCheck, classifyRead, gitCmd, q, readCmd, userCheckCmd } from "./commands.ts";
import type { CheckVerdict, ShellCommand, ShellOutput } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { COMMIT_ID, clip, isObj, shellValue, textValue, usageRead, writeValue } from "./decode.ts";
import { guidesFor, pathLanguages } from "./languages.ts";
import { ledgerJson, ledgerMarkdown } from "./ledger.ts";
import { featureBranch, quotePath } from "./plan.ts";
import { branchGateCmd } from "./merge-queue.ts";
import { finalCheckProblem } from "./repo-checks.ts";
import { deletePartial, orThere, partialDeleted } from "./partial-branch.ts";
import { STATUS_CMD, headCmd, parseHead, parseStatus } from "./phase-slices.ts";
import { cleanupPrompt, indentRest, requirementLine } from "./prompts.ts";
import { isUsageReport, renderReport, reportFacts } from "./report.ts";
import { checkTail } from "./signature.ts";
import { designMarkdown } from "./brief.ts";
import { inline, oneLine, span } from "./text.ts";
import {
  INTEGRATION_WORKTREE_ID, INTEGRATION_WORKTREE_NAME, adjustmentSlice, finish, freshAgent, hasLedger, openedPlan, proceed, resultOf,
  runWorktrees, sliceWorktreeName, tipWorktree,
} from "./state.ts";
import type { Finished, OpenedPlan, Phase, PhaseAdvance, RunFacts, RunState, SliceWorktree } from "./state.ts";
import { CLEANUP_OUTCOMES } from "./types.ts";
import type { CleanupOutcome, Design, Effect, EffectResult, SdlcResult, Status, TddPlan, Tier, UsageReport } from "./types.ts";

/** What finalize has decided so far, carried from step to step: the cleanup's outcome, the commit the last worktree's
 * branch is at (the one that holds every slice, or the cleanup's once committed), the feature branch once created, the ids of
 * the worktrees whose directory is gone (its branch may still be there), the failed steps' lines and the usage read (5). */
interface Fin {
  readonly cleanup: CleanupOutcome | null;
  readonly tip: string;
  readonly featureBranch: string | null;
  readonly removed: readonly string[];
  readonly problems: readonly string[];
  readonly usage: UsageRead | null;
}

type UsageRead = { usage: UsageReport | null; usageError: string | null };

/** Which effect the phase awaits. `cleanup_head` carries the agent's failure when it failed (the checkout is read all
 * the same, then the cleanup is discarded); a reset carries the reason of its warning; `index` is a slice's position
 * in the plan, of a removal a worktree's in `runWorktrees`. */
type Sub =
  | { step: "phase"; fin: Fin }
  | { step: "cleanup"; fin: Fin }
  | { step: "cleanup_head"; fin: Fin; failure: string | null }
  | { step: "cleanup_fold"; fin: Fin }
  | { step: "cleanup_status"; fin: Fin }
  | { step: "cleanup_check"; fin: Fin; index: number }
  | { step: "cleanup_suite"; fin: Fin }
  | { step: "cleanup_staged"; fin: Fin }
  | { step: "cleanup_commit"; fin: Fin }
  | { step: "cleanup_commit_id"; fin: Fin }
  | { step: "cleanup_reset"; fin: Fin; reason: string }
  | { step: "artifacts_write"; fin: Fin }
  | { step: "artifacts_commit"; fin: Fin }
  | { step: "artifacts_reset"; fin: Fin; reason: string }
  | { step: "caller"; fin: Fin }
  | { step: "ancestry"; fin: Fin; index: number }
  | { step: "branch"; fin: Fin }
  | { step: "delete_partial"; fin: Fin }
  | { step: "final_check"; fin: Fin }
  | { step: "remove"; fin: Fin; index: number }
  | { step: "delete_branch"; fin: Fin; index: number }
  | { step: "usage"; fin: Fin }
  | { step: "archive"; fin: Fin };

type Step = Sub["step"];

const PLAIN: Readonly<Record<Step, "plain" | "index" | "failure" | "reason">> = {
  phase: "plain", cleanup: "plain", cleanup_head: "failure", cleanup_fold: "plain", cleanup_status: "plain",
  cleanup_check: "index", cleanup_suite: "plain", cleanup_staged: "plain", cleanup_commit: "plain", cleanup_commit_id: "plain",
  cleanup_reset: "reason", artifacts_write: "plain", artifacts_commit: "plain", artifacts_reset: "reason", caller: "plain",
  ancestry: "index", branch: "plain", delete_partial: "plain", final_check: "plain", remove: "index", delete_branch: "index", usage: "plain", archive: "plain",
};

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const orNull = (v: unknown, is: (x: unknown) => boolean): boolean => v === null || is(v);

const isUsageRead = (u: unknown): u is UsageRead =>
  isObj(u) && ((isUsageReport(u.usage) && u.usageError === null) || (u.usage === null && isStr(u.usageError)));

function isFin(x: unknown): x is Fin {
  if (!isObj(x) || !orNull(x.cleanup, (c) => CLEANUP_OUTCOMES.some((o) => o === c)) || !isStr(x.tip) || !COMMIT_ID.test(x.tip)) return false;
  if (!orNull(x.featureBranch, isStr) || !isStrs(x.removed) || !isStrs(x.problems)) return false;
  return orNull(x.usage, isUsageRead);
}

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (!isObj(x) || !isStr(x.step) || !Object.hasOwn(PLAIN, x.step) || !isFin(x.fin)) return false;
  switch (PLAIN[x.step as Step]) {
    case "plain": return true;
    case "index": return isCount(x.index);
    case "failure": return "failure" in x && orNull(x.failure, isStr);
    case "reason": return isStr(x.reason);
  }
}

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "finalize", run, sub });

const lost = (state: RunState, fact: string): Finished => finish(state, "failed", `finalize phase: the state has no ${fact}`);

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** A slice of the plan (by its position) that the last branch must hold: its worktree and its accepted commit. */
interface Held {
  readonly index: number;
  readonly worktree: SliceWorktree;
  readonly commit: string;
}

/** The plan, the worktree that holds all its slices with the commit they are in, the slices it must hold (all but the last
 * worktree's own, in the plan's order), and the run's facts every step relies on. */
interface Ctx {
  readonly opened: OpenedPlan;
  readonly last: SliceWorktree;
  readonly tip: string;
  readonly held: readonly Held[];
}

/** The context of a run whose slices are all accepted, in any order; else the fact that is missing. */
function look(run: RunFacts): Ctx | { missing: string } {
  const opened = openedPlan(run);
  if (opened === null) return { missing: "opened plan" };
  const last = tipWorktree(run);
  const tip = run.integration === null ? run.slices.at(-1)?.commit : run.integration.commit;
  const planned = opened.worktrees.flatMap((worktree, index): Held[] => {
    const outcome = run.slices.find((s) => s.id === worktree.id);
    return outcome === undefined ? [] : [{ index, worktree, commit: outcome.commit }];
  });
  const count = opened.plan.slices.length;
  if (run.slices.length !== count || planned.length !== count || last === null || tip === undefined) return { missing: "accepted slices" };
  return { opened, last, tip, held: planned.filter((h) => h.worktree.id !== last.id) };
}

const isIntegration = (w: SliceWorktree): boolean => w.id === INTEGRATION_WORKTREE_ID;
/** A worktree as a message names it: by its slice, or as the integration worktree. */
const ownerOf = (w: SliceWorktree): string => (isIntegration(w) ? "the integration worktree" : `slice ${w.id}`);
const worktreeOf = (w: SliceWorktree): string => (isIntegration(w) ? ownerOf(w) : `the worktree of ${ownerOf(w)}`);

const featureName = (cfg: SdlcConfig, run: RunFacts): string => featureBranch(cfg.featureBranchPrefix, run.input.slug);

/** The checks the run kept to: every slice's check in plan order, then the suiteCheck, then the finalCheck when the run
 * names one (spec §14.3 `checks`). */
const checksOf = (plan: TddPlan, finalCheck: string | undefined): string[] => [
  ...plan.slices.map((s) => s.check), ...(plan.suiteCheck === null ? [] : [plan.suiteCheck]), ...(finalCheck === undefined ? [] : [finalCheck]),
];

/** How a failure names the effect that was awaited (spec §15). */
function whatOf(sub: Sub, c: Ctx, cfg: SdlcConfig, run: RunFacts): string {
  const last = ownerOf(c.last);
  const idAt = (i: number): string => c.opened.plan.slices[i]?.id ?? "?";
  const removal = (i: number, what: (w: SliceWorktree) => string): string => {
    const w = runWorktrees(run)[i];
    return w === undefined ? "?" : what(w);
  };
  switch (sub.step) {
    case "phase": return "phase finalize";
    case "cleanup": return "cleanup agent";
    case "cleanup_head": return `checkout of ${last} after the cleanup`;
    case "cleanup_fold": return `folding the cleanup's commits of ${last}`;
    case "cleanup_status": return "git status of the cleanup";
    case "cleanup_check": return `check of slice ${idAt(sub.index)} after the cleanup`;
    case "cleanup_suite": return "suiteCheck after the cleanup";
    case "cleanup_staged": return "staged paths of the cleanup";
    case "cleanup_commit": return "cleanup commit";
    case "cleanup_commit_id": return "HEAD after the cleanup commit";
    case "cleanup_reset": return `reset of ${last} after the cleanup`;
    case "artifacts_write": return "writing the artifacts";
    case "artifacts_commit": return "artifacts commit";
    case "artifacts_reset": return `reset of ${last} after the artifacts`;
    case "caller": return "the caller's checkout";
    case "ancestry": return `ancestry of slice ${idAt(sub.index)}`;
    case "branch": return `it is not known whether the feature branch ${featureName(cfg, run)} was created`;
    case "delete_partial": return "deleting the partial branch";
    case "final_check": return "final check";
    case "remove": return removal(sub.index, (w) => `removal of ${worktreeOf(w)}`);
    case "delete_branch": return removal(sub.index, (w) => `${worktreeOf(w)} was removed; deleting its branch ${w.branch}`);
    case "usage": return "usage";
    case "archive": return "archive";
  }
}

/** The run's end, as finalize knows it: the fields of `resultOf` plus what finalize decided. The worktrees it did not
 * remove are listed (spec §9: kept and listed): a worktree whose directory is gone is not, whatever became of its
 * branch (a branch kept after its worktree was removed is named in the failure line); a completed run has removed them
 * all. */
function ended(state: RunState<Sub>, c: Ctx, fin: Fin, status: Status, message: string, archive: string | null = null): Finished {
  const removed = new Set(fin.removed);
  const result: SdlcResult = {
    ...resultOf(state.run, status, message),
    featureBranch: fin.featureBranch,
    checks: checksOf(c.opened.plan, state.run.input.finalCheck),
    worktrees: runWorktrees(state.run).filter((w) => !removed.has(w.id)).map(({ name, path, branch }) => ({ name, path, branch })),
    cleanup: fin.cleanup,
    usage: fin.usage?.usage ?? null,
    usageError: fin.usage?.usageError ?? null,
    archive,
  };
  return { state, effect: null, result };
}

/** The message of a run that finalize ends `failed`: the failed steps, the steps skipped, and the feature branch when it exists. */
function failMessage(fin: Fin, skipped: readonly string[]): string {
  return [
    ...fin.problems,
    ...(skipped.length === 0 ? [] : [`skipped: ${skipped.join(", ")}`]),
    ...(fin.featureBranch === null ? [] : [`feature branch ${fin.featureBranch} created`]),
  ].join("\n");
}

/** The run fails with `line` (and the steps it skips listed). */
function failed(state: RunState<Sub>, c: Ctx, fin: Fin, line: string, skipped: readonly string[] = []): Finished {
  const next = { ...fin, problems: [...fin.problems, line] };
  return ended(state, c, next, "failed", failMessage(next, skipped));
}

/** The failure line of a shell effect that exited with a code the step does not handle; git's stderr clipped to `max`
 * bytes (spec §11). */
const exitLine = (what: string, out: ShellOutput, max?: number): string => {
  const why = out.stderr.trim();
  return `${what} ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why, max)}`}`;
};

/** A failed removal's stderr in the result: one line per slice and up to 50 slices, so that the result stays far below
 * its 96 KiB (spec §11). */
const REMOVAL_STDERR_BYTES = 200;

/** The steps (2)–(6) that a failure at finalize step `from` (the ancestry check of slice `index`, for `ancestry`) skips
 * (spec §9: a failing (2) or (3) lists the rest); the usage is never among them (the machine reads it). */
function skippedAfter(from: "caller" | "ancestry" | "branch", c: Ctx, cfg: SdlcConfig, run: RunFacts, index = 0): string[] {
  const later = from === "ancestry" ? c.held.filter((h) => h.index > index).map((h) => h.worktree.id) : [];
  return [
    ...(from === "caller" && c.held.length > 0 ? ["the ancestry checks"] : []),
    ...(later.length === 0 ? [] : [later.length === 1 ? `the ancestry check of slice ${later[0]}` : `the ancestry checks of slices ${later.join(", ")}`]),
    ...(from === "branch" ? [] : [`the feature branch ${featureName(cfg, run)}`]),
    "removing the worktrees",
    ...(cfg.artifacts.archiveDir === null ? [] : ["the archive"]),
  ];
}

/** What a failing removal of the run's worktree `index` skips: the removals after it (an adjustment slice's moved-HEAD
 * worktree and the integration's among them) and the archive. */
function skippedRemovals(run: RunFacts, cfg: SdlcConfig, index: number): string[] {
  const left = runWorktrees(run).slice(index + 1);
  const rest = left.filter((w) => !isIntegration(w)).map((w) => w.id);
  const removals = rest.length === 0 ? [] : [rest.length === 1 ? `removing the worktree of slice ${rest[0]}` : `removing the worktrees of slices ${rest.join(", ")}`];
  return [...removals, ...left.filter(isIntegration).map((w) => `removing ${worktreeOf(w)}`), ...(cfg.artifacts.archiveDir === null ? [] : ["the archive"])];
}

/** The shell effect of step `sub` in `scope` (the last worktree's, or none). A command the config cannot bound is a
 * RangeError of the builders: the run fails instead of throwing, as in the other phases. */
function ask(run: RunFacts, sub: Sub, c: Ctx, cfg: SdlcConfig, label: string, build: () => ShellCommand, scope: string | null): PhaseAdvance {
  const state = at(run, sub);
  try {
    return proceed(state, { kind: "shell", label, worktree: scope, ...build() });
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return failed(state, c, sub.fin, `${whatOf(sub, c, cfg, run)}: ${clip(e.message)}`);
  }
}

const inLast = (run: RunFacts, sub: Sub, c: Ctx, cfg: SdlcConfig, label: string, build: () => ShellCommand): PhaseAdvance =>
  ask(run, sub, c, cfg, label, build, c.last.name);
const outside = (run: RunFacts, sub: Sub, c: Ctx, cfg: SdlcConfig, label: string, build: () => ShellCommand): PhaseAdvance =>
  ask(run, sub, c, cfg, label, build, null);

const withWarning = (run: RunFacts, warning: string): RunFacts => ({ ...run, warnings: [...run.warnings, clip(warning)] });

/** A check's output as a warning shows it: stdout, then stderr, each trimmed. */
const outputOf = (out: ShellOutput): string => [out.stdout, out.stderr].map((s) => s.trim()).filter((s) => s !== "").join("\n");

/** Why a check or a commit did not pass, for a warning: the exit (or the classification's detail), then the last
 * 512 bytes of its output. */
function checkReason(name: string, v: CheckVerdict, out: ShellOutput): string {
  const head = v.outcome === "timeout" || v.outcome === "error" ? `${name}: ${v.detail}` : `${name} ${exited(out.exitCode)}`;
  const tail = checkTail(outputOf(out), 512).trim();
  return tail === "" ? head : `${head}\n${tail}`;
}

/** A check's verdict, or the run's failure when the command cannot be classified with this config. */
function classify(state: RunState<Sub>, c: Ctx, what: string, out: ShellOutput, cfg: SdlcConfig): CheckVerdict | Finished {
  try {
    return classifyCheck(out, cfg.timeouts.checkMs);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return failed(state, c, state.sub.fin, `${what}: ${clip(e.message)}`);
  }
}

/** The paths among `paths` that no slice of the plan names, each once, sorted (spec §9: ∪ (files ∪ tests)). A warning names them
 * as `quotePath` writes them: they are the cleanup agent's file names, and the warnings reach the main model (v0.2.2 review L2). */
function outsidePlan(plan: TddPlan, paths: readonly string[]): string[] {
  const scope = new Set(plan.slices.flatMap((s) => [...s.files, ...s.tests]));
  return [...new Set(paths.filter((p) => p !== "" && !scope.has(p)))].sort();
}

/** The paths `git diff --name-only -z` prints, each NUL-terminated; null for any other text. */
function parseNames(text: string): string[] | null {
  if (text === "") return [];
  const names = text.split("\u0000");
  if (names.pop() !== "" || names.some((n) => n === "")) return null;
  return names;
}

/** Back to `base` on the last worktree's branch, the tree and untracked files dropped (spec §9 discard). The guard
 * refuses any checkout that is not on that branch, so the reset can never move a branch the run does not own. */
function resetCmd(branch: string, base: string): ShellCommand {
  return gitCmd(
    `[ "$(git symbolic-ref -q HEAD)" = ${q(`refs/heads/${branch}`)} ] || { echo ${q(`the checkout is not on ${branch}: nothing was reset`)} >&2; exit 1; }; ` +
      `git reset -q --hard ${q(base)} && git clean -fdq`,
  );
}

/** Commits what is staged, in a check's shell, unless that is done: pew runs a shell again that was cut, and its first run may still be
 * going on (a shell outlives a killed pi), so a commit that fails looks once more. (A `git add` before it does not: it fails on the
 * other one's index.lock, before there is a commit to see.) Done means one commit on `tip` alone, on `branch`, which is checked out,
 * with the very tree of the index, whatever a commit hook made of that tree and of the message. In any other state git commits or
 * refuses as it does for the first run, and nothing that is staged is passed over. Known limit: after a post-commit hook that commits
 * by itself the branch is two commits past `tip`, and the second run fails with "nothing to commit". */
function commitOnce(branch: string, tip: string, message: string): string {
  const ref = q(`refs/heads/${branch}`);
  return (
    `made() { [ "$(git symbolic-ref -q HEAD)" = ${ref} ] && [ "$(git for-each-ref --format='%(parent) %(tree)' ${ref})" = ` +
    `${q(`${tip} `)}"$(git write-tree 2>/dev/null)" ]; }; ` +
    `made || git -c commit.gpgsign=false commit -q -m ${q(message)} || { s=$?; made || exit $s; }`
  );
}

const CALLER_CMD = "git rev-parse HEAD && git status --porcelain -z --untracked-files=normal";
const STAGED_CMD = "git add -A && git diff --cached --name-only -z --no-renames";

// --- the cleanup (spec §9), in the last worktree's scope ---

/** The cleanup's languages (spec §6, L3): those of the cleanup's scope, the files and tests of every slice of the plan, by
 * the slice rule (extensions only; a manifest name counts not). */
const cleanupLanguages = (plan: TddPlan, cfg: SdlcConfig): string[] =>
  pathLanguages(plan.slices.flatMap((s) => [...s.files, ...s.tests]), cfg);

function askCleanup(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  const guides = guidesFor("cleanup", cleanupLanguages(c.opened.plan, cfg), cfg);
  const fresh = freshAgent(cfg, "cleanup", "cleanup", c.opened.tier, 0, cleanupPrompt(run.input, c.opened.plan), guides);
  const agent: Effect = fresh.kind === "agent" ? { ...fresh, worktree: c.last.name } : fresh;
  return proceed(at(run, { step: "cleanup", fin }), agent);
}

/** The checkout after the cleanup agent (R3's read: the agent has bash too), against the commit that holds every slice. */
const askHead = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, failure: string | null): PhaseAdvance =>
  inLast(run, { step: "cleanup_head", fin, failure }, c, cfg, "cleanup-head:-:0", () => headCmd(fin.tip));

const askStatus = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance =>
  inLast(run, { step: "cleanup_status", fin }, c, cfg, "cleanup-status:-:0", () => readCmd(STATUS_CMD));

function askCheck(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, index: number): PhaseAdvance {
  const { slices, suiteCheck } = c.opened.plan;
  const s = slices[index];
  if (s !== undefined) {
    return inLast(run, { step: "cleanup_check", fin, index }, c, cfg, `cleanup-check:${s.id}:0`, () => userCheckCmd(s.check, cfg.timeouts.checkMs));
  }
  if (suiteCheck !== null) {
    return inLast(run, { step: "cleanup_suite", fin }, c, cfg, "cleanup-suite:-:0", () => userCheckCmd(suiteCheck, cfg.timeouts.checkMs));
  }
  return askStaged(run, cfg, c, fin);
}

const askStaged = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance =>
  inLast(run, { step: "cleanup_staged", fin }, c, cfg, "cleanup-staged:-:0", () => readCmd(STAGED_CMD));

/** Discards the cleanup (spec §9): the last worktree's branch back to the commit the cleanup started from. */
const askReset = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, reason: string): PhaseAdvance =>
  inLast(run, { step: "cleanup_reset", fin, reason }, c, cfg, "cleanup-reset:-:0", () => resetCmd(c.last.branch, fin.tip));

/** A cleanup that changed nothing: no commit, nothing to discard. */
const noChange = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance =>
  toArtifacts(withWarning(run, "cleanup made no change"), cfg, c, { ...fin, cleanup: "skipped" });

// --- the artifacts (spec §9, OQ6), in the last worktree's scope ---

/** `artifacts.dir` as path segments: a trailing or doubled slash adds no empty segment. */
const artifactsDir = (cfg: SdlcConfig): string => cfg.artifacts.dir.split("/").filter((s) => s !== "").join("/");

/** plan.md: the suite check and every slice with its goal, the slices it depends on, paths, check, the requirement ids it covers,
 * and a line that marks the adjustment slice (`adjustment`: its id, null when none was opened), which stands on all the others whatever
 * its planner listed. */
function planMarkdown(plan: TddPlan, adjustment: string | null): string {
  const lines = ["# Plan", "", `Suite check: ${plan.suiteCheck === null ? "none" : span(plan.suiteCheck)}`, ""];
  for (const s of plan.slices) {
    lines.push(
      `## Slice ${s.id}`, "", `- goal: ${inline(s.goal)}`, ...(s.id !== adjustment && s.dependsOn?.length ? [`- depends on: ${s.dependsOn.join(", ")}`] : []),
      `- files: ${s.files.map(span).join(", ")}`, `- tests: ${s.tests.map(span).join(", ")}`, `- check: ${span(s.check)}`,
      `- estimated implementation lines: ${s.estImplLines}`, `- covers: ${s.covers.join(", ")}`,
      ...(s.mechanical === true ? ["- mechanical: yes"] : []), ...(s.startAtCloud === true ? ["- starts at the cloud rung: yes"] : []),
      ...(s.id === adjustment ? ["- adjustment slice: yes, built on all the others"] : []), "",
    );
  }
  return lines.join("\n");
}

/** The texts of the artifacts and the archive, by file name (spec §9: overview.md, design.md and plan.md, and ledger.md iff the
 * ledger is non-empty: the entries decide, not the events nor the file the last ledger write answered). */
const documents = (run: RunFacts, c: Ctx): [string, string][] => [
  ["overview.md", c.opened.overview.text],
  ["design.md", designMarkdown(c.opened.design, c.opened.tier)],
  ["plan.md", planMarkdown(c.opened.plan, adjustmentSlice(run))],
  ...(!hasLedger(run) ? [] : [["ledger.md", ledgerMarkdown(run.ledger, run.ledgerEvents)] as [string, string]]),
];

function toArtifacts(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  if (!cfg.artifacts.commit) return askCaller(run, cfg, c, fin);
  const dir = `${artifactsDir(cfg)}/${run.input.slug}`;
  const files = Object.fromEntries(documents(run, c).map(([name, text]) => [`${dir}/${name}`, text]));
  return proceed(at(run, { step: "artifacts_write", fin }), { kind: "writeFiles", target: "worktree", worktree: c.last.name, files });
}

/** Undoes a partial or refused artifacts step (spec §9): the last worktree's branch back to the commit it was at. */
const askArtifactsReset = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, reason: string): PhaseAdvance =>
  inLast(run, { step: "artifacts_reset", fin, reason }, c, cfg, "artifacts-reset:-:0", () => resetCmd(c.last.branch, fin.tip));

function askArtifactsCommit(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  const dir = `${artifactsDir(cfg)}/${run.input.slug}`;
  const docs = documents(run, c);
  const paths = docs.map(([name]) => q(`${dir}/${name}`)).join(" ");
  const message = `sdlc(${run.input.slug}): ${!hasLedger(run) ? "overview, design and plan" : "overview, design, plan and ledger"}`;
  return inLast(
    run, { step: "artifacts_commit", fin }, c, cfg, "artifacts-commit:-:0",
    () => checkCmd(`git add -- ${paths} && { ${commitOnce(c.last.branch, fin.tip, message)}; }`, cfg.timeouts.checkMs),
  );
}

// --- finalize (1)–(6) (spec §9), outside every scope ---

const askCaller = (run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance =>
  outside(run, { step: "caller", fin }, c, cfg, "caller:-:0", () => readCmd(CALLER_CMD));

/** The paths of a listing, sorted, the first ten named (each as `quotePath` writes it: the caller's file names reach the main
 * model's result, v0.2.2 review L2) and the rest counted. */
function listed(paths: readonly string[]): string {
  const all = [...new Set(paths)].sort();
  const shown = all.slice(0, 10).map(quotePath).join(", ");
  return all.length > 10 ? `${shown} and ${all.length - 10} more` : shown;
}

/** The room of what a warning about the caller's checkout quotes, so that what to do about it is never cut. */
const CALLER_BYTES = 500;

const unread = (launchHead: string, why: string): string =>
  `your checkout could not be read at the end of the run: ${clip(why, CALLER_BYTES)}. The feature branch starts at ${launchHead}: if your HEAD has moved, rebase it or merge it.`;

/** What finalize (1) says: null when the caller's HEAD is the launch HEAD and its tree is clean. */
function callerWarning(out: ShellOutput, launchHead: string): string | null {
  if (out.exitCode === 125) return unread(launchHead, `its status lists more than ${READ_CAP} bytes`);
  if (out.exitCode !== 0) return unread(launchHead, exitLine("it", out));
  const nl = out.stdout.indexOf("\n");
  const head = nl === -1 ? "" : out.stdout.slice(0, nl);
  const paths = nl === -1 ? null : parseStatus(out.stdout.slice(nl + 1));
  if (!COMMIT_ID.test(head) || paths === null) return unread(launchHead, "unexpected output");
  const changes = [
    ...(head === launchHead ? [] : [`moved during the run: HEAD from ${launchHead} to ${head}. The feature branch starts at ${launchHead}: rebase it or merge it.`]),
    ...(paths.length === 0 ? [] : [`has changes that were not there at the start: ${clip(listed(paths), CALLER_BYTES)}. The run did not need them; look whether they are yours.`]),
  ];
  return changes.length === 0 ? null : `your checkout ${changes.join(" It ")}`;
}

/** Whether `into` holds the slice: its accepted commit, and its branch, which may have been moved since. Exit 1 when one of the
 * two is no ancestor, which stdout then names; any other code is git's. */
const heldCmd = (h: Held, into: string): ShellCommand =>
  gitCmd(
    `for r in ${q(h.commit)} ${q(h.worktree.branch)}; do git merge-base --is-ancestor "$r" ${q(into)}; s=$?; ` +
      `[ $s -ne 1 ] || printf '%s\\n' "$r"; [ $s -eq 0 ] || exit $s; done`,
  );

/** The feature branch `name` from `last`, but only when `last` holds `tip`. Exit 1 with `tip` on stdout when it does not: no
 * branch is made, so nothing is removed after it either. A branch that is at the commit of `last` already is the run's own. */
const branchCmd = (name: string, last: string, tip: string): ShellCommand =>
  gitCmd(
    `git merge-base --is-ancestor ${q(tip)} ${q(last)} || { s=$?; [ $s -ne 1 ] || printf '%s\\n' ${q(tip)}; exit $s; }; ` +
      `git branch --no-track ${q(name)} ${q(last)}${orThere(name, last)}`,
  );

/** What `heldCmd` printed as missing, as the failure names it. */
function missingOf(h: Held, stdout: string): string {
  const { branch } = h.worktree;
  switch (stdout.trim()) {
    case h.commit: return `the commit ${h.commit}`;
    case branch: return `the branch ${branch}`;
    default: return `the commit ${h.commit} or the branch ${branch}`;
  }
}

/** Step (2) for the first slice from position `from` on that has a check, or step (3) once each has passed. */
function askAncestry(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, from: number): PhaseAdvance {
  const next = c.held.find((h) => h.index >= from);
  if (next === undefined) {
    const name = featureName(cfg, run);
    return outside(run, { step: "branch", fin }, c, cfg, "branch:-:0", () => branchCmd(name, c.last.branch, fin.tip));
  }
  return outside(
    run, { step: "ancestry", fin, index: next.index }, c, cfg, `ancestry:${next.worktree.id}:0`,
    () => heldCmd(next, c.last.branch),
  );
}

/** The root of every branch pew makes for a worktree: `<root>/<safePart(runId)>/<16 hex>` (`pew:store.ts:416`). The one
 * spelling: the run loop builds its namespace `<root>/<runId>/` from it, after it has refused a runId that `safePart`
 * would change (not a single `[A-Za-z0-9._-]+` segment), so the raw runId is pew's. */
export const PEW_BRANCH_ROOT = "pi-extensible-workflows";

/** The branch pew made for this worktree, as its `openWorktree` answered it, has the shape of a run's own:
 * `<PEW_BRANCH_ROOT>/<runId>/<16 hex>` (runtime-facts U6) or spec §9's `…/<runId>/<scope>`, a run id of one
 * non-empty segment, and nothing after it; the scope is `slice-<id>`, and `integration` only under the integration's own
 * id. The core is runId-free: the run loop refuses an answer outside `<PEW_BRANCH_ROOT>/<runId>/` of its own run (M2.5). */
function ownBranchShape(w: SliceWorktree): boolean {
  const [root, runId, last, ...more] = w.branch.split("/");
  return (
    w.name === (isIntegration(w) ? INTEGRATION_WORKTREE_NAME : sliceWorktreeName(w.id)) && root === PEW_BRANCH_ROOT && runId !== undefined && runId !== "" &&
    (last === w.name || /^[0-9a-f]{16}$/.test(last ?? "")) && more.length === 0
  );
}

/** Why the worktree at `index` of `all` is not removed, or null when it is: a branch of another shape is not one this run
 * created; the same branch recorded by an earlier worktree is a duplicate record of the run's own (removed with the first). */
function notRemoved(w: SliceWorktree, index: number, all: readonly SliceWorktree[]): string | null {
  if (!ownBranchShape(w)) return `${worktreeOf(w)} was not removed: its branch ${w.branch} is not one this run created`;
  const first = all.findIndex((o) => o.branch === w.branch);
  if (first === index) return null;
  return `${worktreeOf(w)} was not removed: ${ownerOf(all[first])} records the same branch ${w.branch} (a duplicate record)`;
}

/** Removes the worktree, but only one that is checked out on that branch: the stored path is not trusted, and
 * `worktree remove --force` would delete any linked worktree, uncommitted work included.
 *
 * It also takes what a removal that was cut leaves. git deletes the files first, the link `.git` among them at any time, and then its
 * own record, so for a path that is no checkout the record decides (`$e`: its lines, each with a `;`):
 * - It names the branch, and there is nothing at the path, or a directory without a `.git` that is no bare repository either: the rest
 *   of this worktree. git refuses to remove one without a link, so its files go first; a locked one is left to git's refusal. One that
 *   was moved with a plain `mv` looks the same, and only git's record of it goes.
 * - It has lost its HEAD, or there is none, and neither is there anything at the path nor is the branch checked out elsewhere: the
 *   worktree is gone, but for that record.
 * Whatever else is there is not this worktree. */
function removeCmd(w: SliceWorktree): ShellCommand {
  return gitCmd(
    `p=${q(w.path)}; b=${q(`refs/heads/${w.branch}`)}; no() { echo ${q(`the worktree ${w.path} is not on ${w.branch}: nothing was removed`)} >&2; exit 1; }; ` +
      `[ "$(git -C "$p" symbolic-ref -q HEAD 2>/dev/null)" = "$b" ] || { ` +
      // the record has the path without links
      `r="$(cd "\${p%/*}" 2>/dev/null && pwd -P)/\${p##*/}"; l=$(git worktree list --porcelain) || exit $?; ` +
      `e=$(printf '%s\\n\\n' "$l" | while IFS= read -r x; do [ "$x" != "worktree $r" ] || while IFS= read -r x && [ -n "$x" ]; do printf '%s;' "$x"; done; done); ` +
      `case $e in ` +
      `*";branch $b;locked"*) ;; ` +
      `*";branch $b;"*) { [ -d "$p" ] || [ ! -e "$p" ]; } && [ ! -L "$p" ] && [ ! -e "$p/.git" ] && ! git rev-parse --resolve-git-dir "$p" >/dev/null 2>&1 || no; ` +
      `rm -rf "$p";; ` +
      `'' | 'HEAD 000000000000'*';detached;'*) [ ! -e "$p" ] && [ ! -L "$p" ] && [ -z "$(git for-each-ref --format='%(worktreepath)' "$b")" ] || no; [ -n "$e" ] || exit 0;; ` +
      `*) no;; esac; }; ` +
      `git worktree remove --force ${q(w.path)}`,
  );
}

/** Deletes the branch of a worktree that `removeCmd` has just removed (an effect of its own: M1.14 review F11, so that
 * a failure names the half that failed). The branch's shape was checked by `notRemoved`, and the guard of `removeCmd`
 * has shown that the worktree was on exactly this branch. A branch that is gone is a success, for a run that was cut; one that git
 * cannot read is not gone (git warns of it). */
const deleteBranchCmd = (w: SliceWorktree): ShellCommand =>
  gitCmd(`git branch -D ${q(w.branch)} || { s=$?; [ -z "$(git for-each-ref ${q(`refs/heads/${w.branch}`)} 2>&1)" ] || exit $s; }`);

/** Step (4) from the run's worktree `index` on (`runWorktrees`: the slices' in plan order, then the moved-HEAD worktree of an
 * adjustment slice that was not opened, spec §5.6 (6), then the integration's): each worktree is removed, then its branch
 * deleted, except for one whose branch is not the run's (kept, and the run fails; a path that is not that branch's worktree is
 * refused by the command itself, and then no branch is deleted); then step (5). */
function askRemove(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, index: number): PhaseAdvance {
  const all = runWorktrees(run);
  let next = fin;
  for (let i = index; i < all.length; i++) {
    const w = all[i];
    const why = notRemoved(w, i, all);
    if (why === null) {
      return outside(
        run, { step: "remove", fin: next, index: i }, c, cfg, `remove:${w.id}:0`,
        () => removeCmd(w),
      );
    }
    next = { ...next, problems: [...next.problems, why] };
  }
  return proceed(at(run, { step: "usage", fin: next }), { kind: "usage" });
}

/** Between steps (3) and (4) the partial branch is deleted (`partial-branch.ts`): the feature branch is there by then, so a run that is cut at
 * any point has the accepted slices on one of the two, and nothing of the run is removed before that. Whatever becomes of it, the run goes on. */
function askDeletePartial(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  const command = deletePartial(cfg, run);
  // A run that never made the branch has none to speak of: what an earlier look said of the name is old news once the feature branch is there.
  if (command === null) {
    const { kept: _kept, ...without } = run;
    return askFinalCheck(without, cfg, c, fin);
  }
  return proceed(at(run, { step: "delete_partial", fin }), { kind: "shell", label: "delete-partial:-:0", worktree: null, ...command });
}

/** The final check, once, in the last worktree's scope, on a clean checkout of the feature branch's commit (`branchGateCmd`);
 * it needs the worktree, so it comes before the removals, and the feature branch is there first, so a stop or a red check always
 * leaves it. No `finalCheck` in the call: on to the removals, as before. */
function askFinalCheck(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  const finalCheck = run.input.finalCheck;
  if (finalCheck === undefined) return askRemove(run, cfg, c, fin, 0);
  return inLast(
    run, { step: "final_check", fin }, c, cfg, "final-check:-:0",
    () => branchGateCmd(c.last.branch, featureName(cfg, run), userCheckCmd(finalCheck, cfg.timeouts.checkMs), cfg.timeouts.checkMs),
  );
}

/** The deletion of the branch of the run's worktree `index`, which was removed. */
function askDeleteBranch(run: RunFacts, cfg: SdlcConfig, c: Ctx, fin: Fin, index: number): PhaseAdvance {
  const w = runWorktrees(run)[index];
  return outside(run, { step: "delete_branch", fin, index }, c, cfg, `delete-branch:${w.id}:0`, () => deleteBranchCmd(w));
}

/** Step (6) iff `archiveDir`, else the end. */
function afterUsage(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, fin: Fin): PhaseAdvance {
  const { run } = state;
  if (cfg.artifacts.archiveDir === null) return conclude(at(run, { step: "usage", fin }), cfg, c, fin, null);
  const files = Object.fromEntries(documents(run, c));
  // The ledger's two files iff a question was kept (the launch dir has none otherwise), then every proposal the run wrote.
  if (hasLedger(run)) files["ledger.json"] = ledgerJson(run.ledger, run.ledgerEvents);
  for (const p of run.proposals) files[p.name] = p.text;
  // The report as the run stands before the archive write: its own dir and a later write failure are not in it.
  files["report.md"] = renderReport(conclude(state, cfg, c, fin, null).result, run.input.startContext, reportFacts(run, cfg));
  for (const e of run.evidence) files[`evidence/${e.label.replaceAll(":", ".").replace(/[^A-Za-z0-9._-]/g, "_")}.txt`] = e.content;
  return proceed(at(run, { step: "archive", fin }), { kind: "writeFiles", target: "archive", worktree: null, files });
}

/** The end of a run that went through every step: `completed` iff each held (spec §9). */
function conclude(state: RunState<Sub>, cfg: SdlcConfig, c: Ctx, fin: Fin, archive: string | null): Finished {
  if (fin.problems.length > 0 || fin.featureBranch === null) {
    return ended(state, c, fin, "failed", failMessage(fin, []), archive);
  }
  const n = state.run.slices.length;
  const final = state.run.input.finalCheck;
  const message = `Feature branch ${fin.featureBranch}: ${n} slice${n === 1 ? "" : "s"} accepted, cleanup ${fin.cleanup ?? "skipped"}${final === undefined ? "" : ", final check green"}.`;
  return ended(state, c, fin, "completed", message, archive);
}

function start(run: RunFacts): PhaseAdvance {
  const state: RunState = { phase: "finalize", run, sub: null };
  const c = look(run);
  if ("missing" in c) {
    const why = c.missing === "opened plan" ? "started without an opened plan" : "started before every slice of the plan was accepted";
    return finish(state, "failed", `finalize phase: ${why}`);
  }
  const fin: Fin = { cleanup: null, tip: c.tip, featureBranch: null, removed: [], problems: [], usage: null };
  return proceed(at(run, { step: "phase", fin }), { kind: "phase", name: "finalize" });
}

/** The agent failures of the cleanup that discard it (spec §15); any other code fails the run. */
const AGENT_FAULTS: ReadonlySet<string> = new Set(["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID"]);

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "finalize phase: unknown sub-state");
  const sub = unchecked;
  const { run } = state;
  const c = look(run);
  if ("missing" in c) return lost(state, c.missing);
  // A removal's index counts the run's worktrees (an unopened adjustment's moved-HEAD one is beyond the plan), every other index the plan's slices.
  if ("index" in sub) {
    const known = sub.step === "remove" || sub.step === "delete_branch" ? runWorktrees(run)[sub.index] : c.opened.plan.slices[sub.index];
    if (known === undefined) return lost(state, `slice #${sub.index + 1}`);
  }
  const { fin } = sub;
  const what = whatOf(sub, c, cfg, run);
  const fail = (line: string): Finished => failed(state, c, fin, line);

  if (sub.step === "usage") return afterUsage(state, cfg, c, { ...fin, usage: usageRead(r) });
  if (sub.step === "delete_partial") return askFinalCheck(partialDeleted(cfg, run, featureName(cfg, run), r), cfg, c, fin);
  if (!r.ok) {
    const line = `${what}: ${clip(`${r.code}: ${r.message}`)}`;
    switch (sub.step) {
      case "cleanup":
        return AGENT_FAULTS.has(r.code) ? askHead(run, cfg, c, fin, `the cleanup agent failed: ${r.code}: ${r.message}`) : fail(line);
      case "archive":
        return conclude(state, cfg, c, { ...fin, problems: [...fin.problems, line] }, null);
      case "artifacts_write":
        return r.code === "CANCELLED" ? fail(line) : askArtifactsReset(run, cfg, c, fin, `the write failed: ${clip(`${r.code}: ${r.message}`)}`);
      case "caller":
        // A read that failed otherwise (a timeout, a spawn error) is one that cannot be trusted, as for exit ≠ 0.
        if (r.code !== "CANCELLED") return askAncestry(withWarning(run, unread(c.opened.launchHead, `${r.code}: ${r.message}`)), cfg, c, fin, 0);
        return failed(state, c, fin, line, skippedAfter("caller", c, cfg, run));
      case "ancestry":
        return failed(state, c, fin, line, skippedAfter("ancestry", c, cfg, run, sub.index));
      case "branch":
        return failed(state, c, fin, line, skippedAfter("branch", c, cfg, run));
      case "final_check":
        // The effect itself failed: the reason is its own, and there is no output to show.
        return failed(state, c, fin, finalCheckProblem(run.input.finalCheck ?? "", clip(`${r.code}: ${r.message}`), null), skippedAfter("branch", c, cfg, run));
      case "remove":
      case "delete_branch":
        return failed(state, c, fin, line, skippedRemovals(run, cfg, sub.index));
      default:
        return fail(line);
    }
  }
  const unexpected = (expected: string): string => `${what}: unexpected result (${expected})`;

  switch (sub.step) {
    case "phase":
      return cfg.workflows.hybrid.finalizeCleanup ? askCleanup(run, cfg, c, fin) : toArtifacts(run, cfg, c, { ...fin, cleanup: "skipped" });
    case "cleanup":
      return textValue(r.value) === null ? fail(unexpected("the agent's text")) : askHead(run, cfg, c, fin, null);
    case "artifacts_write":
      return writeValue(r.value) === null ? askArtifactsReset(run, cfg, c, fin, "the write answered an unexpected result") : askArtifactsCommit(run, cfg, c, fin);
    case "archive": {
      const written = writeValue(r.value);
      if (written === null) return conclude(state, cfg, c, { ...fin, problems: [...fin.problems, unexpected("{dir, files} with absolute paths")] }, null);
      return conclude(state, cfg, c, fin, written.dir);
    }
    default:
      break;
  }

  const out = shellValue(r.value);
  if (out === null) {
    const line = unexpected("a shell result");
    switch (sub.step) {
      case "caller":
        return askAncestry(withWarning(run, unread(c.opened.launchHead, "unexpected result")), cfg, c, fin, 0);
      case "ancestry":
        return failed(state, c, fin, line, skippedAfter("ancestry", c, cfg, run, sub.index));
      case "branch":
        return failed(state, c, fin, line, skippedAfter("branch", c, cfg, run));
      case "final_check":
        return failed(state, c, fin, finalCheckProblem(run.input.finalCheck ?? "", "unexpected result (a shell result)", null), skippedAfter("branch", c, cfg, run));
      case "remove":
      case "delete_branch":
        return failed(state, c, fin, line, skippedRemovals(run, cfg, sub.index));
      default:
        return fail(line);
    }
  }

  switch (sub.step) {
    case "final_check": {
      const verdict = classify(state, c, what, out, cfg);
      if ("effect" in verdict) return verdict;
      if (verdict.outcome === "pass") return askRemove(run, cfg, c, fin, 0);
      const why = verdict.outcome === "timeout" || verdict.outcome === "error" ? verdict.detail : exited(out.exitCode);
      return failed(state, c, fin, finalCheckProblem(run.input.finalCheck ?? "", why, out), skippedAfter("branch", c, cfg, run));
    }
    case "cleanup_head": {
      if (out.exitCode !== 0) return fail(exitLine(what, out));
      const read = parseHead(out.stdout);
      if (read === null) return fail(unexpected("the branch, HEAD and ancestry"));
      // A checkout off the last worktree's branch: no reset could be confined to the run's own branch, so nothing is reset
      // and the run keeps everything for the owner (accepted work is never thrown away).
      if (read.ref !== `refs/heads/${c.last.branch}`) {
        return fail(`cleanup: the checkout of ${ownerOf(c.last)} left branch ${c.last.branch}; nothing was reset, every worktree and branch is kept`);
      }
      if (sub.failure !== null) return askReset(run, cfg, c, fin, sub.failure);
      if (read.head === fin.tip) return askStatus(run, cfg, c, fin);
      if (!read.descends) return askReset(run, cfg, c, fin, `HEAD is not a descendant of ${fin.tip}`);
      return inLast(run, { step: "cleanup_fold", fin }, c, cfg, "cleanup-fold:-:0", () => gitCmd(`git reset -q --soft ${q(fin.tip)}`));
    }
    case "cleanup_fold":
      return out.exitCode === 0 ? askStatus(run, cfg, c, fin) : fail(exitLine(what, out));
    case "cleanup_status": {
      const read = classifyRead(out);
      if (read === "oversized") return askReset(run, cfg, c, fin, "oversized path list");
      if (read === "error") return fail(exitLine(what, out));
      const paths = parseStatus(out.stdout);
      if (paths === null) return fail(unexpected("git status --porcelain -z output"));
      if (paths.length === 0) return noChange(run, cfg, c, fin);
      const stray = outsidePlan(c.opened.plan, paths);
      return stray.length > 0 ? askReset(run, cfg, c, fin, `paths outside the scope: ${stray.map(quotePath).join(", ")}`) : askCheck(run, cfg, c, fin, 0);
    }
    case "cleanup_check":
    case "cleanup_suite": {
      const verdict = classify(state, c, what, out, cfg);
      if ("effect" in verdict) return verdict;
      if (verdict.outcome === "pass") {
        return sub.step === "cleanup_check" ? askCheck(run, cfg, c, fin, sub.index + 1) : askStaged(run, cfg, c, fin);
      }
      const name = sub.step === "cleanup_check" ? `check of slice ${c.opened.plan.slices[sub.index].id}` : "suiteCheck";
      return askReset(run, cfg, c, fin, checkReason(name, verdict, out));
    }
    case "cleanup_staged": {
      const read = classifyRead(out);
      if (read === "oversized") return askReset(run, cfg, c, fin, "oversized staged path list");
      if (read === "error") return fail(exitLine(what, out));
      const paths = parseNames(out.stdout);
      if (paths === null) return fail(unexpected("git diff --name-only -z output"));
      if (paths.length === 0) return noChange(run, cfg, c, fin);
      const stray = outsidePlan(c.opened.plan, paths);
      if (stray.length > 0) return askReset(run, cfg, c, fin, `staged paths outside the scope: ${stray.map(quotePath).join(", ")}`);
      const message = `sdlc(${run.input.slug}): cleanup`;
      return inLast(
        run, { step: "cleanup_commit", fin }, c, cfg, "cleanup-commit:-:0",
        () => checkCmd(commitOnce(c.last.branch, fin.tip, message), cfg.timeouts.checkMs),
      );
    }
    case "cleanup_commit": {
      const verdict = classify(state, c, what, out, cfg);
      if ("effect" in verdict) return verdict;
      if (verdict.outcome !== "pass") return askReset(run, cfg, c, fin, checkReason("the cleanup commit", verdict, out));
      return inLast(run, { step: "cleanup_commit_id", fin }, c, cfg, "cleanup-commit-id:-:0", () => gitCmd("git rev-parse HEAD"));
    }
    case "cleanup_commit_id": {
      if (out.exitCode !== 0) return fail(exitLine(what, out));
      const id = out.stdout.trim();
      if (!COMMIT_ID.test(id)) return fail(unexpected("a commit id"));
      return toArtifacts(run, cfg, c, { ...fin, cleanup: "committed", tip: id });
    }
    case "cleanup_reset":
      if (out.exitCode !== 0) return fail(exitLine(what, out));
      return toArtifacts(withWarning(run, `cleanup discarded: ${sub.reason}`), cfg, c, { ...fin, cleanup: "discarded" });
    case "artifacts_commit": {
      const verdict = classify(state, c, what, out, cfg);
      if ("effect" in verdict) return verdict;
      if (verdict.outcome === "pass") return askCaller(run, cfg, c, fin);
      return askArtifactsReset(run, cfg, c, fin, checkReason("the commit", verdict, out));
    }
    case "artifacts_reset":
      if (out.exitCode !== 0) return fail(exitLine(what, out));
      return askCaller(withWarning(run, `artifacts were not committed: ${sub.reason}`), cfg, c, fin);
    case "caller": {
      const warning = callerWarning(out, c.opened.launchHead);
      return askAncestry(warning === null ? run : withWarning(run, warning), cfg, c, fin, 0);
    }
    case "ancestry": {
      if (out.exitCode === 0) return askAncestry(run, cfg, c, fin, sub.index + 1);
      const asked = c.held.find((h) => h.index === sub.index);
      const line = out.exitCode === 1 && asked !== undefined
        ? `${missingOf(asked, out.stdout)} of slice ${asked.worktree.id} is not an ancestor of ${c.last.branch} (${ownerOf(c.last)})`
        : exitLine(what, out);
      return failed(state, c, fin, line, skippedAfter("ancestry", c, cfg, run, sub.index));
    }
    case "branch": {
      const name = featureName(cfg, run);
      if (out.exitCode !== 0) {
        const line = out.exitCode === null ? `${what}: ${exitLine("git branch", out)}` : out.exitCode === 1 && out.stdout.trim() === fin.tip
          ? `the feature branch ${name} was not created: the commit ${fin.tip} with the accepted work is not an ancestor of ${c.last.branch} (${ownerOf(c.last)})`
          : exitLine(`the feature branch ${name} was not created: git branch`, out);
        return failed(state, c, fin, line, skippedAfter("branch", c, cfg, run));
      }
      return askDeletePartial(run, cfg, c, { ...fin, featureBranch: name });
    }
    case "remove": {
      const w = runWorktrees(run)[sub.index];
      // Worktree and branch kept: no branch is deleted for a worktree that is still there.
      if (out.exitCode !== 0) {
        const next = { ...fin, problems: [...fin.problems, exitLine(`removing ${worktreeOf(w)} failed: git`, out, REMOVAL_STDERR_BYTES)] };
        return askRemove(run, cfg, c, next, sub.index + 1);
      }
      return askDeleteBranch(run, cfg, c, { ...fin, removed: [...fin.removed, w.id] }, sub.index);
    }
    case "delete_branch": {
      // The worktree is gone (`removed`, so not listed as kept); only the branch is left, and the line names it.
      const w = runWorktrees(run)[sub.index];
      const next = out.exitCode === 0
        ? fin
        : { ...fin, problems: [...fin.problems, exitLine(`${worktreeOf(w)} was removed; deleting its branch ${w.branch} failed: git`, out, REMOVAL_STDERR_BYTES)] };
      return askRemove(run, cfg, c, next, sub.index + 1);
    }
    default:
      return sub satisfies never;
  }
}

export const phaseFinalize: Phase<Sub> = { next: null, start, advance };

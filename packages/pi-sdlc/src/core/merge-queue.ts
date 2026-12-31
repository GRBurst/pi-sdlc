// The merge queue's pure core (spec §2.1–§2.4): OID and ref guards, the byte-identical landing git commands, and
// the strict `-z` parser of `git merge-tree --write-tree`. Every command is safe to run twice, whole or after a run that was
// cut: pew may run the shell in flight again after a stop. None fires a hook of the user's: one that fails or edits a file
// would decide a landing. Pure: it imports from commands.ts, config.ts, text.ts, verification.ts and types.ts only (no
// node, pi or pew imports), and every shell string it returns goes through `gitCmd` and `q`.
import { GIT_TIMEOUT_MS, gitCmd, q } from "./commands.ts";
import type { ShellCommand } from "./commands.ts";
import { MAX_TIMER_MS } from "./config.ts";
import { utf8Bytes } from "./text.ts";
import { makeCheckRecord } from "./verification.ts";
import type { CheckRecord, CheckRecordResult, CheckScope } from "./types.ts";

export interface MergeTreeMessage {
  readonly paths: readonly string[];
  readonly conflictType: string;
  readonly message: string;
}

/** One `merge-tree` run read as an outcome. A conflict always has its tree; an infra_error is not a conflict. */
export type MergeTreeOutcome =
  | { readonly kind: "clean"; readonly treeOid: string }
  | {
      readonly kind: "conflict";
      readonly treeOid: string;
      readonly conflictedPaths: readonly string[];
      readonly messages: readonly MergeTreeMessage[];
      readonly hasSubmoduleConflict: boolean;
    }
  | { readonly kind: "infra_error"; readonly exitCode: number; readonly message: string };

export interface MergeTreeCmdInput {
  readonly baseCommit: string;
  readonly tipCommit: string;
  readonly sliceCommit: string;
}

export interface CommitTreeCmdInput {
  readonly treeOid: string;
  readonly parents: readonly [string, string];
  readonly message: string;
}

export interface CasUpdateRefCmdInput {
  readonly ref: string;
  readonly newOid: string;
  readonly expectedOldOid: string;
}

/** One shell gate's run, as the runner measured it; `timedOut` and `infraError` win over the exit code. */
export interface ShellGateInput {
  readonly gateId: string;
  readonly scope: CheckScope;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut?: boolean;
  readonly infraError?: boolean;
  readonly artifactSha256?: string | null;
  readonly failureSignature?: string | null;
}

export interface MergeTreeCheckInput {
  readonly gateId: string;
  readonly outcome: MergeTreeOutcome;
  readonly durationMs: number;
  readonly artifactSha256?: string | null;
}

/** What the re-attach reads back: the branch HEAD is on, HEAD and its parents. */
export interface Checkout {
  readonly ref: string;
  readonly head: string;
  readonly parents: readonly string[];
}

/** A record's share of the result's size cap (`state.ts` `WARNINGS_MAX_BYTES`), in bytes of the JSON string. */
export const MAX_GATE_ID_JSON_BYTES = 64;
export const MAX_FAILURE_SIGNATURE_JSON_BYTES = 128;

/** git as pew runs its own: without the repository's hooks. A check's git keeps them. */
export const GIT = "git -c core.hooksPath=/dev/null";
const GIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ZERO_OID = /^0+$/;
const NUL = "\u0000";
const BRANCH_REF_PREFIX = "refs/heads/";
const PROTECTED_REFS: readonly string[] = ["refs/heads/main", "refs/heads/master"];
/** Control characters, whitespace, and the characters git forbids in a ref name (`~ ^ : ? * [ \`). */
const UNSAFE_REF_CHARS = /[\s\u0000-\u001f\u007f~^:?*[\\]/;
/** A `<mode> <oid> <stage>\t<path>` entry of ls-files, at stages 1 to 3; `s` so that a path may hold a line end. */
const LS_FILES_ENTRY = /^[0-7]{6} [0-9a-f]{40,64} [1-3]\t(.+)$/s;
const SUBMODULE_CONFLICT = "CONFLICT (submodule";
const SUBMODULE_FAILED = "Failed to merge submodule";

/** A 40-hex (SHA-1) or 64-hex (SHA-256) lower-case object id. */
export function isGitOid(value: string): boolean {
  return GIT_OID.test(value);
}

/** A branch ref the queue may move: under `refs/heads/`, not `main` or `master`, and git-valid (spec §2.2). */
export function isSafeBranchRef(ref: string): boolean {
  if (!ref.startsWith(BRANCH_REF_PREFIX) || PROTECTED_REFS.includes(ref)) return false;
  const suffix = ref.slice(BRANCH_REF_PREFIX.length);
  if (suffix === "" || suffix.endsWith("/") || suffix.endsWith(".")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{") || UNSAFE_REF_CHARS.test(ref)) return false;
  return suffix.split("/").every((component) => component !== "" && !component.startsWith(".") && !component.endsWith(".lock"));
}

/** A branch the queue may move, by its short name, as `git checkout` takes it. */
export function isSafeBranch(branch: string): boolean {
  return !branch.startsWith("-") && !branch.startsWith("refs/") && isSafeBranchRef(BRANCH_REF_PREFIX + branch);
}

/** The bytes of `value` as a JSON string in UTF-8, its two quotes and every escape counted. */
export function utf8JsonBytes(value: string): number {
  return utf8Bytes(JSON.stringify(value));
}

/** `value`, or its longest prefix of whole code points that takes at most `maxJsonBytes` as a JSON string. */
export function clipJsonBytes(value: string, maxJsonBytes: number): string {
  if (!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < 2) throw new RangeError(`clipJsonBytes: no room for a JSON string: ${maxJsonBytes}`);
  let out = "";
  let used = 2;
  for (const ch of value) {
    used += utf8JsonBytes(ch) - 2;
    if (used > maxJsonBytes) break;
    out += ch;
  }
  return out;
}

/** The landing's conflict probe. `--attr-source` and the empty attributes file pin the attributes to the base, and
 * `--merge-base` is never passed: git then computes its virtual merge base (spec §2.2). The slice is its commit, not its
 * branch: a branch can move, and a tag can shadow its name. */
export function mergeTreeCmd(input: MergeTreeCmdInput): ReturnType<typeof gitCmd> {
  const { baseCommit, tipCommit, sliceCommit } = input;
  if (!isGitOid(baseCommit) || !isGitOid(tipCommit) || !isGitOid(sliceCommit)) throw new RangeError("mergeTreeCmd: commits must be OIDs");
  return gitCmd(
    `${GIT} --attr-source=${q(baseCommit)} -c core.attributesFile=/dev/null merge-tree --write-tree -z --messages --name-only ${q(tipCommit)} ${q(sliceCommit)}`,
  );
}

/** The landing merge commit: one tree, two parents in order (the integration tip, then the slice). */
export function commitTreeCmd(input: CommitTreeCmdInput): ReturnType<typeof gitCmd> {
  const [first, second] = input.parents;
  if (!isGitOid(input.treeOid) || !isGitOid(first) || !isGitOid(second)) throw new RangeError("commitTreeCmd: tree and parents must be OIDs");
  if (input.message.trim().length === 0) throw new RangeError("commitTreeCmd: message is blank");
  return gitCmd(`${GIT} commit-tree ${q(input.treeOid)} -p ${q(first)} -p ${q(second)} -m ${q(input.message)}`);
}

/** What a forced checkout leaves to do, and the proof that it is done.
 * - A submodule that a check has populated and that is not at its commit is made what it is in a fresh worktree, an empty
 *   directory. No `submodule deinit`: it edits the config that the user's checkout shares. A changed entry with both modes
 *   160000 is a directory inside this worktree: git reports one behind a link as deleted. A path that git quotes is not found.
 * - The second `-f` takes nested repositories too, which git else keeps (and a later `git add -A` would record as gitlinks).
 * - Whatever is left (a process of the check that goes on writing, line endings that cannot settle, a submodule above) fails
 *   the command, with the first paths on stderr. */
export const CLEAN =
  `{ ${GIT} -c core.quotePath=false diff-files --ignore-submodules=none | while IFS= read -r l; do case $l in ":160000 160000 "*) p="./\${l#*\t}"; rm -rf "$p" && mkdir "$p";; esac; done; :; } && ` +
  `${GIT} clean -ffdq && s=$(${GIT} status --porcelain --untracked-files=normal --ignore-submodules=none) && ` +
  `{ [ -z "$s" ] || { printf '%s\\n' 'not clean:' "$s" | head -n 6 >&2; false; }; }`;

/** A clean, detached checkout of a commit by OID, whatever a check left: files, or HEAD on some branch. No `reset --hard`,
 * which would move that branch. */
export function detachCheckoutCmd(commitOid: string): ReturnType<typeof gitCmd> {
  if (!isGitOid(commitOid)) throw new RangeError("detachCheckoutCmd: not an OID");
  return gitCmd(`${GIT} checkout -q --force --detach ${q(commitOid)} && ${CLEAN}`);
}

/** `check` on a clean checkout of `commitOid`, in one shell: a check that was cut may have left another tree or another HEAD,
 * and its second run would judge that. A checkout that fails is exit 125: the check could not run. */
export function gateCmd(commitOid: string, check: ShellCommand): ShellCommand {
  const checkout = detachCheckoutCmd(commitOid);
  return {
    cmd: `{ ${checkout.cmd}; } || exit 125; ${check.cmd}`,
    bare: `{ ${checkout.bare}; } || exit 125; ${check.bare}`,
    timeoutMs: Math.min(checkout.timeoutMs + check.timeoutMs, MAX_TIMER_MS),
  };
}

/** `check` on a clean checkout of the commit `feature` is at, in the worktree of `branch`, all in one shell: the sibling of
 * `gateCmd` for a run's final check, which must leave the worktree on its own branch (`removeCmd` refuses another) and moves no
 * branch. A preparation that fails — a checkout refused, HEAD at another commit than `feature`'s, a tree that will not clean —
 * is exit 125 before the check has started: the check could not run, and its reason is the one line on stderr. `checkMs` is
 * the bound the check was built with; the timer is the sum of the git bound and it, at most `MAX_TIMER_MS`, as in `gateCmd`. */
export function branchGateCmd(branch: string, feature: string, check: ShellCommand, checkMs: number): ShellCommand {
  if (!isSafeBranch(branch)) throw new RangeError(`branchGateCmd: unsafe branch ${JSON.stringify(branch)}`);
  const ref = `refs/heads/${feature}`;
  if (!isSafeBranchRef(ref)) throw new RangeError(`branchGateCmd: unsafe ref ${JSON.stringify(ref)}`);
  const prep =
    `${GIT} checkout -q --force ${q(branch)} && ` +
    `[ "$(${GIT} rev-parse HEAD)" = "$(${GIT} rev-parse -q --verify ${q(ref)})" ] || ` +
    `{ echo ${q(`HEAD is not the commit of ${feature}`)} >&2; false; } && ${CLEAN}`;
  return {
    cmd: `{ ${prep}; } || exit 125; ${check.cmd}`,
    bare: `{ ${prep}; } || exit 125; ${check.bare}`,
    timeoutMs: Math.min(GIT_TIMEOUT_MS + checkMs, MAX_TIMER_MS),
  };
}

/** Puts the checkout on `branch` (its short name; git prefers it to a tag's) and prints what `parseCheckout` reads. Forced: a
 * run that was cut leaves half a switch. The clean comes after it: what the commit before ignored may be untracked now; and
 * last, so that one that fails does not hide where HEAD is. */
export function checkoutBranchCmd(branch: string): ReturnType<typeof gitCmd> {
  if (!isSafeBranch(branch)) throw new RangeError(`checkoutBranchCmd: unsafe branch ${JSON.stringify(branch)}`);
  return gitCmd(`${GIT} checkout -q --force ${q(branch)} && ${GIT} symbolic-ref HEAD && ${GIT} rev-list --parents -n 1 HEAD && ${CLEAN}`);
}

/** The two lines of `checkoutBranchCmd`: the branch's full ref, then HEAD and its parents. Null for any other text. */
export function parseCheckout(text: string): Checkout | null {
  const lines = text.split("\n");
  if (lines.length !== 3 || lines[2] !== "") return null;
  const [head = "", ...parents] = (lines[1] ?? "").split(" ");
  return [head, ...parents].every(isGitOid) ? { ref: lines[0] ?? "", head, parents } : null;
}

/** Moves a branch from `expectedOldOid` to `newOid`: git refuses the update when the ref holds another value. A ref that is at
 * `newOid` already is a success: the run before a resume has moved it (not told apart: another writer's commit on top of that). */
export function casUpdateRefCmd(input: CasUpdateRefCmdInput): ReturnType<typeof gitCmd> {
  if (!isSafeBranchRef(input.ref)) throw new RangeError(`casUpdateRefCmd: unsafe ref ${JSON.stringify(input.ref)}`);
  if (!isGitOid(input.newOid) || !isGitOid(input.expectedOldOid)) throw new RangeError("casUpdateRefCmd: values must be OIDs");
  // an all-zero new value would delete the ref; an all-zero old value means the ref must not exist yet (allowed)
  if (ZERO_OID.test(input.newOid)) throw new RangeError("casUpdateRefCmd: newOid is all zero (would delete the ref)");
  // --no-deref: a branch that is a symbolic ref is replaced itself, not the ref it points to
  return gitCmd(
    `${GIT} update-ref --no-deref ${q(input.ref)} ${q(input.newOid)} ${q(input.expectedOldOid)} || [ "$(${readRefCmd(input.ref).cmd})" = ${q(input.newOid)} ]`,
  );
}

/** Prints the commit a branch is at. */
export function readRefCmd(ref: string): ReturnType<typeof gitCmd> {
  if (!isSafeBranchRef(ref)) throw new RangeError(`readRefCmd: unsafe ref ${JSON.stringify(ref)}`);
  return gitCmd(`${GIT} rev-parse -q --verify ${q(ref)}`);
}

/** The bare path of an ls-files entry, or the token itself (`--name-only`). */
function conflictPath(token: string): string {
  const entry = LS_FILES_ENTRY.exec(token);
  return entry?.[1] ?? token;
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function infra(exitCode: number, stderr: string, fallback: string): MergeTreeOutcome {
  return { kind: "infra_error", exitCode, message: stderr.trim() || fallback };
}

/** Records after the file info: `<count>NUL<paths…>NUL<type>NUL<message>NUL`. Framing that does not hold is one
 * `unparsed` message with what is left, never a throw. */
function parseMessages(tokens: readonly string[], start: number): MergeTreeMessage[] {
  const messages: MergeTreeMessage[] = [];
  let i = start;
  while (i < tokens.length && tokens[i] !== "") {
    const count = Number(tokens[i]);
    if (/^\d+$/.test(tokens[i] ?? "") && Number.isSafeInteger(count) && i + count + 2 < tokens.length) {
      messages.push({
        paths: tokens.slice(i + 1, i + 1 + count),
        conflictType: tokens[i + 1 + count] ?? "",
        message: tokens[i + 2 + count] ?? "",
      });
      i += count + 3;
    } else {
      const rest = tokens.slice(i).filter((token) => token !== "");
      messages.push({ paths: [], conflictType: "unparsed", message: rest.join(" ") });
      break;
    }
  }
  return messages;
}

function parseConflict(tokens: readonly string[], treeOid: string): MergeTreeOutcome {
  const paths = new Set<string>();
  let i = 1;
  while (i < tokens.length && tokens[i] !== "") {
    paths.add(conflictPath(tokens[i] ?? ""));
    i += 1;
  }
  if (i < tokens.length && tokens[i] === "") i += 1;
  const messages = parseMessages(tokens, i);
  const hasSubmoduleConflict = messages.some(
    (m) => m.conflictType.includes(SUBMODULE_CONFLICT) || m.message.includes(SUBMODULE_CONFLICT) || m.message.includes(SUBMODULE_FAILED),
  );
  return {
    kind: "conflict",
    treeOid,
    conflictedPaths: [...paths].sort(asciiCompare),
    messages,
    hasSubmoduleConflict,
  };
}

/** Reads one `git merge-tree --write-tree -z --messages --name-only` run (spec §2.3). Exit 0 is clean, exit 1 is a
 * conflict whenever its first token is a tree OID (an empty file info included), and any other exit, or an exit 1
 * without a tree (an unknown ref or OID), is an infra_error. Conflicts are never found by markers in the text. */
export function parseMergeTreeResult(exitCode: number, stdout: string, stderr: string): MergeTreeOutcome {
  const tokens = stdout.split(NUL);
  const treeOid = tokens[0] ?? "";
  if (exitCode === 0) {
    return isGitOid(treeOid)
      ? { kind: "clean", treeOid }
      : { kind: "infra_error", exitCode: 0, message: "merge-tree exited 0 without a valid toplevel tree OID" };
  }
  if (exitCode === 1) {
    return isGitOid(treeOid)
      ? parseConflict(tokens, treeOid)
      : infra(1, stderr, "merge-tree exited 1 without a tree OID");
  }
  return infra(exitCode, stderr, `git merge-tree failed with exit code ${String(exitCode)}`);
}

/** The compact record of a gate run: `command` and `skipReason` are always null and the two texts are cut to their share, so a
 * record is a few hundred bytes. */
type GateFields = Omit<CheckRecord, "command" | "skipReason">;

function compactRecord(fields: GateFields): CheckRecordResult {
  const { gateId, failureSignature } = fields;
  return makeCheckRecord({
    ...fields,
    gateId: clipJsonBytes(gateId.trim(), MAX_GATE_ID_JSON_BYTES),
    failureSignature: failureSignature === null ? null : clipJsonBytes(failureSignature, MAX_FAILURE_SIGNATURE_JSON_BYTES),
    command: null,
    skipReason: null,
  });
}

/** What names a conflict: the submodule, else its first path, else the first CONFLICT message's type (`Auto-merging`
 * can come first), else `tree` (spec §2.4). */
function mergeConflictSignature(outcome: Extract<MergeTreeOutcome, { kind: "conflict" }>): string {
  if (outcome.hasSubmoduleConflict) return "merge-conflict:submodule";
  const [first] = outcome.conflictedPaths;
  if (first !== undefined) return `merge-conflict:${first}`;
  const split = outcome.messages.find((m) => m.conflictType.startsWith("CONFLICT"));
  return `merge-conflict:${split?.conflictType ?? "tree"}`;
}

/** The post-merge record of a landing's `merge-tree` run (spec §2.4). */
export function classifyMergeTreeCheck(input: MergeTreeCheckInput): CheckRecordResult {
  const common = {
    gateId: input.gateId,
    scope: "post_merge" as const,
    durationMs: input.durationMs,
    artifactSha256: input.artifactSha256 ?? null,
  };
  const outcome = input.outcome;
  switch (outcome.kind) {
    case "clean":
      return compactRecord({ ...common, status: "PASS", exitCode: 0, failureSignature: null });
    case "conflict":
      return compactRecord({
        ...common,
        status: "FAIL_MERGE_CONFLICT",
        exitCode: 1,
        failureSignature: mergeConflictSignature(outcome),
      });
    case "infra_error":
      return compactRecord({
        ...common,
        status: "INFRA_ERROR",
        exitCode: outcome.exitCode,
        failureSignature: `merge-tree-infra:${String(outcome.exitCode)}`,
      });
    default:
      return outcome satisfies never;
  }
}

/** The status, exit code and signature of a shell gate, by precedence: timeout, infra error, exit 0, no exit code,
 * then a non-zero exit (FAIL_INTEGRATION after the merge, FAIL_CODE before it). */
function shellGateFields(input: ShellGateInput): Pick<GateFields, "status" | "exitCode" | "failureSignature"> {
  if (input.timedOut === true) {
    return { status: "TIMED_OUT", exitCode: input.exitCode, failureSignature: input.failureSignature ?? "timed-out" };
  }
  if (input.infraError === true) {
    return { status: "INFRA_ERROR", exitCode: input.exitCode, failureSignature: input.failureSignature ?? "infra-error" };
  }
  if (input.exitCode === 0) return { status: "PASS", exitCode: 0, failureSignature: null };
  if (input.exitCode === null) {
    return { status: "NOT_RUN", exitCode: null, failureSignature: input.failureSignature ?? "no-exit-code" };
  }
  return {
    status: input.scope === "post_merge" ? "FAIL_INTEGRATION" : "FAIL_CODE",
    exitCode: input.exitCode,
    failureSignature: input.failureSignature ?? `exit-${String(input.exitCode)}`,
  };
}

/** The record of one shell gate run (spec §2.4). */
export function classifyShellGateCheck(input: ShellGateInput): CheckRecordResult {
  return compactRecord({
    gateId: input.gateId,
    scope: input.scope,
    durationMs: input.durationMs,
    artifactSha256: input.artifactSha256 ?? null,
    ...shellGateFields(input),
  });
}

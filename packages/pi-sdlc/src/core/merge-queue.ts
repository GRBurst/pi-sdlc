// The merge queue's pure core (spec §2.1–§2.4): OID and ref guards, the byte-identical landing git commands, and
// the strict `-z` parser of `git merge-tree --write-tree`. Pure: it imports from commands.ts only (no node, pi or pew
// imports), and every shell string it returns goes through `gitCmd` and `q`.
import { gitCmd, q } from "./commands.ts";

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
  readonly sliceBranch: string;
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

const GIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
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

/** A slice branch name as a git argument: non-empty, no whitespace or control character, not a leading dash. */
function isSafeArgument(value: string): boolean {
  return value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value) && !value.startsWith("-");
}

/** The landing's conflict probe. `--attr-source` and the empty attributes file pin the attributes to the base, and
 * `--merge-base` is never passed: git then computes its virtual merge base (spec §2.2). */
export function mergeTreeCmd(input: MergeTreeCmdInput): ReturnType<typeof gitCmd> {
  if (!isGitOid(input.baseCommit) || !isGitOid(input.tipCommit)) throw new RangeError("mergeTreeCmd: commits must be OIDs");
  if (!isSafeArgument(input.sliceBranch)) throw new RangeError(`mergeTreeCmd: invalid slice branch ${JSON.stringify(input.sliceBranch)}`);
  return gitCmd(
    `git --attr-source=${q(input.baseCommit)} -c core.attributesFile=/dev/null merge-tree --write-tree -z --messages --name-only ${q(input.tipCommit)} ${q(input.sliceBranch)}`,
  );
}

/** The landing merge commit: one tree, two parents in order (the integration tip, then the slice). */
export function commitTreeCmd(input: CommitTreeCmdInput): ReturnType<typeof gitCmd> {
  const [first, second] = input.parents;
  if (!isGitOid(input.treeOid) || !isGitOid(first) || !isGitOid(second)) throw new RangeError("commitTreeCmd: tree and parents must be OIDs");
  if (input.message.trim().length === 0) throw new RangeError("commitTreeCmd: message is blank");
  return gitCmd(`git commit-tree ${q(input.treeOid)} -p ${q(first)} -p ${q(second)} -m ${q(input.message)}`);
}

/** Checks out a commit by OID, detached. */
export function detachCheckoutCmd(commitOid: string): ReturnType<typeof gitCmd> {
  if (!isGitOid(commitOid)) throw new RangeError("detachCheckoutCmd: not an OID");
  return gitCmd(`git checkout --detach ${q(commitOid)}`);
}

/** Moves a branch from `expectedOldOid` to `newOid`: git refuses the update when the ref holds another value. */
export function casUpdateRefCmd(input: CasUpdateRefCmdInput): ReturnType<typeof gitCmd> {
  if (!isSafeBranchRef(input.ref)) throw new RangeError(`casUpdateRefCmd: unsafe ref ${JSON.stringify(input.ref)}`);
  if (!isGitOid(input.newOid) || !isGitOid(input.expectedOldOid)) throw new RangeError("casUpdateRefCmd: values must be OIDs");
  return gitCmd(`git update-ref ${q(input.ref)} ${q(input.newOid)} ${q(input.expectedOldOid)}`);
}

/** Fast-forwards the integration checkout to a commit; a merge that is not a fast-forward is refused by git. */
export function ffIntegrationCmd(integrationCommit: string): ReturnType<typeof gitCmd> {
  if (!isGitOid(integrationCommit)) throw new RangeError("ffIntegrationCmd: not an OID");
  return gitCmd(`git merge --ff-only ${q(integrationCommit)}`);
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

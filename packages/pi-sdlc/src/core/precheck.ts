// The launch prechecks P0–P14 of `/sdlc-hybrid` (spec §7). Pure: the host gathers the facts (`git` via
// `execFile` in `ctx.cwd`, `fetch`, stat) and this module judges them; no node, pi or pew imports.
// Every failing check is reported, not the first one (the owner fixes them in one go).
import { clip } from "./decode.ts";
import type { ParsedArgs } from "./launch-args.ts";
import { CHECKS_PATH } from "./repo-checks.ts";
import type { ChecksFile } from "./repo-checks.ts";
import { oneLine } from "./text.ts";

/** P3: the longest task, in UTF-16 code units. */
export const TASK_MAX_CHARS = 4000;
/** P9: the local server's answer time, in ms (the host's fetch timeout and the message read this). */
export const LOCAL_HEALTH_TIMEOUT_MS = 3000;
/** P12: the `--context` files together, in bytes (256 KiB). */
export const CONTEXT_MAX_BYTES = 262144;
/** P13: the git that knows `--attr-source`, which merging slices built in parallel needs. */
const MIN_GIT = { major: 2, minor: 41 } as const;
/** P6–P8, P13, P14: the longest git error text in a message, in UTF-8 bytes (one line, then clipped). */
export const GIT_ERROR_MAX_BYTES = 300;

/** One `--context` file as `stat` saw it. `bytes` is its size (0 when it does not exist). */
export interface ContextFileFact {
  arg: string; // the path as typed
  exists: boolean;
  /** With `exists: false`: the errno code when `stat` failed for another reason than "not there"
   * (EACCES/EPERM: a denied parent, ELOOP: a symlink loop, …); absent = not found. */
  error?: string;
  regular: boolean;
  readable: boolean;
  bytes: number;
}

/** What `git` said inside `ctx.cwd`; absent (`null` in the facts) when `rev-parse --show-toplevel` failed. */
export interface GitFacts {
  toplevel: string; // `git rev-parse --show-toplevel`
  commonDir: string; // `realpath(git rev-parse --git-common-dir)`
  hasHead: boolean; // `git rev-parse --verify HEAD` = 0
  head: string | null; // the id it printed
  /** `rev-parse --verify HEAD` answered neither 0 nor 1 (1 = no HEAD): its exit and stderr; P6 fails naming it. */
  headError?: string;
  porcelain: string; // `git status --porcelain --untracked-files=normal`, as printed
  /** `git status` did not exit 0: its exit and stderr; P7 fails naming it (fail closed), whatever `porcelain` holds. */
  statusError?: string;
}

/** P8's fact, for one of the two branches a run of this task would use: the ref (`featureBranchRef` or `partialBranchRef` of
 * `featureBranchPrefix` and the call slug) and whether it exists
 * (`show-ref --verify --quiet`: 0 = exists, 1 = absent). `error`: any other outcome (another exit code,
 * a signal, a timeout, a spawn error) with git's stderr: unknown, so P8 fails (closed). */
export interface BranchFact {
  ref: string;
  exists: boolean;
  error?: string;
}

/** P13's fact: what `git --version` printed. `error`: it did not exit 0, with git's stderr. */
export interface VersionFact {
  printed: string;
  error?: string;
}

/** Paths: the host passes `realpath` of `cwd`, `home` and every `gitDotDirs` entry (git gives `toplevel` and
 * `commonDir` real already); the checks compare them literally (trailing slashes aside), so a symlinked
 * `$HOME` or git-dot directory would otherwise pass P5, and a symlinked `ctx.cwd` would fail P4. */
export interface PrecheckFacts {
  pewLoaded: boolean; // P0: `pi.getAllTools()` has `workflow`
  idle: boolean; // P1: `ctx.isIdle()`
  config: { ok: true } | { ok: false; errors: string[] }; // P2: the config file's verdict
  args: ParsedArgs; // P3
  cwd: string; // `ctx.cwd`
  home: string; // `$HOME`
  gitDotDirs: string[]; // config `gitDotDirs`
  gitEnvSet: boolean; // `GIT_DIR` or `GIT_WORK_TREE` is set
  git: GitFacts | null; // P4 to P7
  branch: BranchFact | null; // P8: null = not computable (the config or the arguments are invalid: P2/P3 fail), skipped
  partial: BranchFact | null; // P8: `<prefix><slug>-partial`, null when `branch` is
  localHealth: { url: string; status: number | null } | null; // P9: null = skipped (`localHealthUrl = null`); status null = no answer
  identityOk: boolean; // P10: `git var GIT_COMMITTER_IDENT` = 0
  readToolsActive: boolean; // P11: grep, find and ls active after the handler's activation step
  contextFiles: ContextFileFact[]; // P12, in argument order
  gitVersion: VersionFact | null; // P13: null = not asked (no two slices are built at the same time, or P2 fails)
  checks: ChecksFile | null; // P14: `.pi-sdlc/checks.json` in the commit HEAD names; null = it has none (or there is no commit)
}

export type PrecheckId = `P${0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14}`;
export interface PrecheckError {
  check: PrecheckId;
  message: string;
}
export interface PrecheckVerdict {
  ok: boolean;
  errors: PrecheckError[]; // in check order, argument order within a check
}

const trimSlashes = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
/** git's text in a message: one line, at most `GIT_ERROR_MAX_BYTES`. */
const gitText = (s: string): string => clip(oneLine(s), GIT_ERROR_MAX_BYTES);

const shortName = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** P8 for a partial branch that is there: what it can be and what the owner can do with it. Nothing here tells whose it is: a slug is a
 * task's first characters, and a task whose name ends in "partial" has its feature branch here. Only what /workflow offers to resume goes on:
 * a stopped run is final. The forced delete is named as one that loses work, never as the command to copy. Short: it is read at a launch. */
function partialThere(ref: string): string {
  const name = shortName(ref);
  return (
    `the partial branch ${ref} already exists. A run of this task, or of one that begins the same, keeps its accepted slices there ` +
    `(a task ending in "partial" has its feature branch there). See git log ${name}. Let a working run end; resume an interrupted one, ` +
    `or any /workflow offers to resume. A stopped or ended run cannot be resumed: rename its branch (git branch -m ${name} <new-name>) ` +
    `or delete it (git branch -d ${name} refuses unmerged work; -D drops it too)`
  );
}

/** P8 for a feature branch that is there. One whose name ends as a partial branch's may be just that, of a run that works. */
function featureThere(ref: string): string {
  const name = shortName(ref);
  const other = /([^/]+)-partial$/.exec(name)?.[1];
  const hint = other === undefined ? "" : `: a run of a task named ${other} keeps its accepted slices on a branch of this name. Look at it (git log ${name}) before you rename or delete it`;
  return `the feature branch ${ref} already exists${hint}`;
}

/** P3's rule for a parsed task (the one source: the checks and the host's P8 gate): the reason, or null. */
export function taskError(task: string): string | null {
  if (task.trim() === "") return "the task is empty";
  if (task.length > TASK_MAX_CHARS) return `the task has ${task.length} characters, at most ${TASK_MAX_CHARS} are allowed`;
  return null;
}

/** Judge the facts: every failing check yields its error(s). Without a repository (`git` null) only
 * P4 (and the environment rule of P5) speaks for git: the checks that read the repository are skipped. */
export function evaluatePrechecks(f: PrecheckFacts): PrecheckVerdict {
  const errors: PrecheckError[] = [];
  const fail = (check: PrecheckId, message: string): void => void errors.push({ check, message });

  if (!f.pewLoaded) fail("P0", "pew is not loaded: no `workflow` tool (pi-extensible-workflows must be installed)");
  if (!f.idle) fail("P1", "the session is not idle: wait for the running turn to end");
  if (!f.config.ok) fail("P2", `config: ${f.config.errors.join("; ")}`);

  if (!f.args.ok) for (const e of f.args.errors) fail("P3", `arguments: ${e}`);
  else {
    const why = taskError(f.args.task);
    if (why !== null) fail("P3", why);
  }

  const git = f.git;
  if (git === null) fail("P4", "not inside a git repository (`git rev-parse --show-toplevel` failed); git-dot is unsupported");
  else if (trimSlashes(f.cwd) !== trimSlashes(git.toplevel)) {
    fail("P4", `the working directory ${f.cwd} is not the repository root ${git.toplevel}: start pi there`);
  }

  if (git !== null && trimSlashes(git.toplevel) === trimSlashes(f.home)) {
    fail("P5", "the repository root is $HOME: git-dot is unsupported");
  }
  if (git !== null && f.gitDotDirs.some((d) => trimSlashes(d) === trimSlashes(git.commonDir))) {
    fail("P5", `the git directory ${git.commonDir} is a git-dot directory: git-dot is unsupported`);
  }
  if (f.gitEnvSet) fail("P5", "GIT_DIR or GIT_WORK_TREE is set: git-dot is unsupported (unset it)");

  if (git !== null) {
    if (git.headError !== undefined) fail("P6", `cannot verify HEAD (${gitText(git.headError)})`);
    else if (!git.hasHead) fail("P6", "the repository has no commit yet (HEAD does not exist)");
    if (git.statusError !== undefined) fail("P7", `cannot read the working tree's state (${gitText(git.statusError)})`);
    else if (git.porcelain !== "") fail("P7", "the working tree is not clean (`git status --porcelain` is not empty): commit or stash first");
    if (f.branch?.error !== undefined) fail("P8", `cannot check the feature branch ${f.branch.ref} (${gitText(f.branch.error)})`);
    else if (f.branch !== null && f.branch.exists) fail("P8", featureThere(f.branch.ref));
    if (f.partial?.error !== undefined) fail("P8", `cannot check the partial branch ${f.partial.ref} (${gitText(f.partial.error)})`);
    else if (f.partial !== null && f.partial.exists) fail("P8", partialThere(f.partial.ref));
  }

  if (f.localHealth !== null && f.localHealth.status !== 200) {
    const got = f.localHealth.status === null ? `no answer within ${LOCAL_HEALTH_TIMEOUT_MS / 1000} s` : `status ${f.localHealth.status}`;
    fail("P9", `the local server is not healthy: GET ${f.localHealth.url} gave ${got}, expected 200 within ${LOCAL_HEALTH_TIMEOUT_MS / 1000} s`);
  }
  if (!f.identityOk) fail("P10", "no git identity (`git var GIT_COMMITTER_IDENT` failed): set user.name and user.email");
  if (!f.readToolsActive) fail("P11", "the read tools grep, find and ls are not all active");

  let total = 0;
  for (const c of f.contextFiles) {
    if (!c.exists) fail("P12", `context file ${c.arg} ${missingWhy(c.error)}`);
    else {
      if (!c.regular) fail("P12", `context file ${c.arg} is not a regular file`);
      else {
        total += c.bytes; // only a regular file is ever copied
        if (!c.readable) fail("P12", `context file ${c.arg} is not readable`);
      }
    }
  }
  if (total > CONTEXT_MAX_BYTES) {
    fail("P12", `the context files total ${total} B, over the cap of ${CONTEXT_MAX_BYTES} B (256 KiB)`);
  }

  const oldGit = f.gitVersion === null ? null : gitVersionError(f.gitVersion);
  if (oldGit !== null) fail("P13", oldGit);

  if (f.checks !== null && !f.checks.ok) for (const e of f.checks.errors) fail("P14", e);

  return { ok: errors.length === 0, errors };
}

/** P14: the checks file could not be read; `said` is git's text. */
export const checksUnreadable = (said: string): ChecksFile => ({ ok: false, errors: [`cannot read ${CHECKS_PATH} (${gitText(said)})`] });

/** P13's rule: why this git cannot merge slices built in parallel, or null. A version that cannot be read
 * fails too: refusing is cheap before a run, a late failure is not. */
function gitVersionError({ printed, error }: VersionFact): string | null {
  const found = error === undefined ? /^git version (\d+)\.(\d+)/.exec(printed) : null;
  if (found !== null) {
    const [major, minor] = [Number(found[1]), Number(found[2])];
    if (major > MIN_GIT.major || (major === MIN_GIT.major && minor >= MIN_GIT.minor)) return null;
  }
  const what =
    found === null
      ? `cannot read git's version (${gitText(error ?? `git --version printed: ${printed}`)})`
      : `git is too old (${gitText(printed)})`;
  return `${what}: slices built in parallel need git ${MIN_GIT.major}.${MIN_GIT.minor} or newer (--attr-source); update git, or set slices.maxParallel = 1`;
}

/** P12's wording for a file `stat` could not take (M2.3a review F4). */
function missingWhy(error: string | undefined): string {
  if (error === undefined) return "not found";
  if (error === "EACCES" || error === "EPERM") return `is not accessible (access denied, ${error})`;
  if (error === "ELOOP") return `cannot be resolved (a symbolic link loop, ${error})`;
  return `cannot be checked (${error})`;
}

/** The text of the error notification: every failure, one line each. */
export function formatPrecheckFailure(errors: readonly PrecheckError[]): string {
  return `sdlc-hybrid: cannot start${errors.map((e) => `\n- ${e.check} ${e.message}`).join("")}`;
}

// Bounded shell commands (spec §5.5). Pure: no node, pi or pew imports. Every shell effect the core
// emits goes through one of three wrappers: a check (bounded by `timeout`, its output tailed through a
// temp file; the user's own commands also mark the checkout's new files intent-to-add, see `userCheckCmd`), a read
// (its output printed only up to READ_CAP; a configured command's is also bounded by `timeout`) or git plumbing
// (unwrapped). pew runs the text with `spawn(cmd, {shell: true})` and resolves `{exitCode, stdout, stderr}` for any exit.
import { CHECK_GRACE_MS, MAX_TIMER_MS } from "./config.ts";
import type { Effect } from "./types.ts";

export { CHECK_GRACE_MS };

/** What a shell effect carries besides its label and worktree. */
export type ShellCommand = Pick<Extract<Effect, { kind: "shell" }>, "cmd" | "bare" | "timeoutMs">;

/** What pew resolves for a shell effect; `exitCode` is null when a signal ended the shell. */
export interface ShellOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type CheckOutcome = "pass" | "fail" | "timeout" | "error";
/** A classified check: `timeout` and `error` carry the gate's failure detail; a `fail` is told by its
 * output. */
export type CheckVerdict = { outcome: "pass" | "fail" } | { outcome: "timeout" | "error"; detail: string };
export type ReadOutcome = "ok" | "oversized" | "error";

/** A read prints at most this many bytes; more exits 125. */
export const READ_CAP = 1024 * 1024;
/** The last bytes of a read's stderr that reach pew. */
export const READ_STDERR_BYTES = 8192;
/** The bytes of a check's output (stdout and stderr together) that reach pew. */
export const CHECK_OUTPUT_BYTES = 65536;
/** `timeout -k`: seconds between TERM and KILL. */
export const CHECK_KILL_AFTER_S = 10;
export const READ_TIMEOUT_MS = 120000;
export const GIT_TIMEOUT_MS = 120000;

/** POSIX single-quote quoting: one shell word whose value is `s`. A NUL cannot be part of a shell
 * word (nor of a spawn argument): RangeError. */
export function q(s: string): string {
  if (s.includes("\u0000")) throw new RangeError("q: a shell word cannot contain NUL");
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** The whole milliseconds a check is bounded by: `ms` rounded up, in (0, MAX_TIMER_MS - CHECK_GRACE_MS]
 * so that pew's `timeoutMs` stays a valid timer; anything else is a RangeError. */
function checkMillis(ms: number): number {
  const n = Math.ceil(ms);
  if (!Number.isFinite(ms) || ms <= 0 || n > MAX_TIMER_MS - CHECK_GRACE_MS) {
    throw new RangeError(`check timeout out of range: ${ms} ms`);
  }
  return n;
}

/** `<s>` of §5.5: the check's bound in seconds, in plain decimals (`1500` → `1.5`, `1` → `0.001`). */
export function checkSeconds(ms: number): string {
  return seconds(checkMillis(ms));
}

function seconds(n: number): string {
  const frac = String(n % 1000).padStart(3, "0").replace(/0+$/, "");
  return frac === "" ? String(Math.floor(n / 1000)) : `${Math.floor(n / 1000)}.${frac}`;
}

/** v0.1.1: the checkout's untracked, non-ignored files recorded as intent-to-add (`git add -N`: the path, no content), so
 * that a check that reads the index sees them: a Nix flake in a git work tree evaluates only the files git lists, and
 * the machine stages nothing before its checks (the staged diff read comes after them). The list goes through `$f`,
 * NUL-separated (no name is cut, unquoted or read as a glob: `--literal-pathspecs`), and nothing is run for an empty
 * list. A marking that fails (git cannot list or lock the index) is exit 125 before the check has started: the wrapper's
 * own failure, `error` to `classifyCheck`; a TERM during it removes `$f` (143), never a `fail` of the user's check. */
const MARK_NEW_FILES =
  `git ls-files -z --others --exclude-standard >"$f" && ` +
  `{ [ ! -s "$f" ] || git -c advice.addEmbeddedRepo=false --literal-pathspecs add -N --pathspec-from-file="$f" --pathspec-file-nul; } || ` +
  `{ echo 'sdlc: marking new files (git add -N) failed' >&2; rm -f "$f"; exit 125; }; `;

/** A temp file's name, which always reaches the shell: `mktemp` ignores the TERM of a cancel, which would else end it between
 * making the file and printing its name. The shell's own trap runs after the assignment. */
const MKTEMP = `$(trap '' TERM; exec mktemp)`;

/** What a wrapper does on TERM that has `timeout` in the background, right at any step of it: a name in `files` is empty until
 * the file is made, `$!` until the check is forked. The check's group gets the TERM (`timeout` follows with its KILL). No such
 * group: `timeout` has not made it yet, and the forked process may have missed the TERM (some shells lose one there), so it is
 * killed, with the group it may just have made, and waited for: its redirection would make `$f` anew after the `rm`. */
const onTerm = (files: string): string => `{ kill -TERM -$! || { kill -KILL $! -$!; wait $!; }; } 2>/dev/null; rm -f ${files}; exit 143`;
/** The same once the check has been waited for: its pid may be another process's by then, so only what is left of its group gets
 * the TERM. */
const onTermEnded = (files: string): string => `kill -TERM -$! 2>/dev/null; rm -f ${files}; exit 143`;

/** The user's or the plan's text under `timeout`, which puts it in a process group of its own. */
const underTimeout = (cmd: string, n: number): string => `timeout -k ${CHECK_KILL_AFTER_S} ${seconds(n)} /bin/sh -c ${q(cmd)}`;

/** The same as a program and its arguments, for the check at launch, which is no effect of a run. */
export const checkArgv = (cmd: string, ms: number): string[] => ["timeout", "-k", String(CHECK_KILL_AFTER_S), checkSeconds(ms), "/bin/sh", "-c", cmd];

/** `mark` (empty or MARK_NEW_FILES) is run between the temp file and `timeout`; the temp file is reused after it. */
function boundedCheck(cmd: string, ms: number, mark: string): ShellCommand {
  const n = checkMillis(ms);
  return {
    bare: cmd,
    cmd: `f=; trap '${onTerm('"$f"')}' TERM; f=${MKTEMP} || exit 125; ` +
      `${mark}${underTimeout(cmd, n)} >"$f" 2>&1 & wait $!; c=$?; trap '${onTermEnded('"$f"')}' TERM; ` +
      `tail -c ${CHECK_OUTPUT_BYTES} "$f"; rm -f "$f"; exit $c`,
    timeoutMs: n + CHECK_GRACE_MS,
  };
}

/** A check: bounded by `timeout -k 10 <s>` in the background, stdout and stderr into a temp file, its
 * last 64 KiB printed, its exit code kept (125 when no temp file). `timeout` puts the check in its own
 * process group, which pew's cancel kill would miss: a TERM to the wrapper, whenever it comes, is forwarded
 * to that group, the temp file removed, and the wrapper exits 143. pew KILLs the wrapper's group 1 s after
 * the TERM: only a tool of the wrapper itself (mktemp, git) that outlives the TERM by that second still
 * leaves the file. For the machine's own git commands (the commits). */
export function checkCmd(cmd: string, ms: number): ShellCommand {
  return boundedCheck(cmd, ms, "");
}

/** A check of a command the user's plan names (red, slice and suite checks, the baseline, the cleanup's checks): `checkCmd`
 * with the new files marked intent-to-add first (v0.1.1, spec §5.5). */
export function userCheckCmd(cmd: string, ms: number): ShellCommand {
  return boundedCheck(cmd, ms, MARK_NEW_FILES);
}

/** A read's two temp files, `$f` for stdout and `$e` for stderr. */
const READ_FILES = '"$f" "$e"';
const MAKE_READ_FILES = `f=${MKTEMP} || exit 126; e=${MKTEMP} || { rm -f "$f"; exit 126; }; `;
/** The end of a read's wrapper, `$c` being the command's exit code. */
const PRINT_READ = `[ $c -eq 125 ] && c=1; ` +
  `if [ $c -eq 0 ]; then if n=$(wc -c <"$f"); then if [ $n -le ${READ_CAP} ]; then cat "$f" || c=126; ` +
  `else c=125; fi; else c=126; fi; fi; tail -c ${READ_STDERR_BYTES} "$e" >&2; rm -f ${READ_FILES}; exit $c`;

/** A read: stdout into a temp file, printed iff it holds ≤ READ_CAP bytes, else exit 125; stderr into
 * a second temp file, whose last READ_STDERR_BYTES go to stderr. 125 means oversized only: the
 * command's own 125 becomes 1, and the wrapper's own failures (mktemp, wc, cat) exit 126. Any other
 * failure keeps the command's exit code. Both files are removed on every exit, and on TERM (143) at any
 * step, unless the command is still running when pew's KILL comes, 1 s after the TERM: it ignored the TERM, or
 * it was being forked and missed it (rare; the KILL ends it either way). */
export function readCmd(cmd: string): ShellCommand {
  return {
    bare: cmd,
    cmd: `f= e=; trap 'rm -f ${READ_FILES}; exit 143' TERM; ${MAKE_READ_FILES}/bin/sh -c ${q(cmd)} >"$f" 2>"$e"; c=$?; ${PRINT_READ}`,
    timeoutMs: READ_TIMEOUT_MS,
  };
}

/** A read of a command that is not the machine's own and may hang: `readCmd`, bounded like a check. `timeout` ends it with 124
 * (137 if it took the KILL) before pew's timer would: pew records an exit code, and a resumed run gets it again, while a shell
 * that pew's own timer ended is not recorded and would be run a second time, perhaps with another answer. The command's own 124 reads as a timeout. */
export function boundedReadCmd(cmd: string, ms: number): ShellCommand {
  const n = checkMillis(ms);
  return {
    bare: cmd,
    cmd: `f= e=; trap '${onTerm(READ_FILES)}' TERM; ${MAKE_READ_FILES}` +
      `${underTimeout(cmd, n)} >"$f" 2>"$e" & wait $!; c=$?; trap '${onTermEnded(READ_FILES)}' TERM; ${PRINT_READ}`,
    timeoutMs: n + CHECK_GRACE_MS,
  };
}

/** Git plumbing: the command as it is, bounded by pew's timer only. */
export function gitCmd(cmd: string): ShellCommand {
  return { cmd, bare: cmd, timeoutMs: GIT_TIMEOUT_MS };
}

/** A check's result, `ms` being the bound its checkCmd was built with (RangeError as there): 0 → pass;
 * 124 (`timeout` sent TERM) → timeout; 137 (KILL: after `-k`, or the OOM killer) → timeout that does
 * not assert the cause; 125, 126, 127 (mktemp, the marking of new files, `timeout` or `sh` could not run the check) → error; any
 * other code, or a signal → fail. */
export function classifyCheck(r: ShellOutput, ms: number): CheckVerdict {
  const s = checkSeconds(ms);
  switch (r.exitCode) {
    case 0:
      return { outcome: "pass" };
    case 124:
      return { outcome: "timeout", detail: `timeout after ${s} s` };
    case 137:
      return { outcome: "timeout", detail: `killed after at most ${s} s (timeout or out of memory)` };
    case 125:
    case 126:
    case 127:
      return { outcome: "error", detail: `check could not run (exit ${r.exitCode})` };
    default:
      return { outcome: "fail" };
  }
}

/** 0 → ok; 125 → oversized; any other code, or a signal → error. */
export function classifyRead(r: ShellOutput): ReadOutcome {
  if (r.exitCode === 0) return "ok";
  return r.exitCode === 125 ? "oversized" : "error";
}

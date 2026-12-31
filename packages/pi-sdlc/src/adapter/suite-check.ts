// The repository's own check at launch: one command in a worktree of the launch commit, with the time limit of a run's checks
// and pi's environment, as pew gives it to a run's shells. No model is involved, and nothing of pew.
// Each program gets a process group of its own, so that all it has started can be ended with it: at the end, when the owner stops
// the check and when pi quits. A program that makes a session of its own (a daemon) gets away, as in a run.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CHECK_OUTPUT_BYTES, checkArgv, classifyCheck } from "../core/commands.ts";
import { clip } from "../core/decode.ts";
import { plainOutput } from "../core/repo-checks.ts";
import { checkTail } from "../core/signature.ts";
import { oneLine } from "../core/text.ts";
import { message } from "./config-io.ts";

export interface SuiteWork {
  readonly repo: string;
  /** The launch directory: the worktree is made in it. */
  readonly dir: string;
  readonly command: string;
  /** The commit's id. */
  readonly head: string;
  readonly ms: number;
}

/** `why`: one line. `output`: the last 64 KiB, `plainOutput`. */
export type SuiteOutcome =
  | { kind: "green" }
  | { kind: "red"; why: string; output: string }
  | { kind: "error"; why: string }
  | { kind: "stopped" };
export interface SuiteEnd {
  readonly outcome: SuiteOutcome;
  /** The worktree, when it could not be removed. */
  readonly left: string | null;
}
export type RunSuiteCheck = typeof runSuiteCheck;

/** How long a group may take to end after TERM, then after KILL. Short, as pew's: pi itself ends 5 s after it has lost its terminal. */
const GRACE_MS = 1000;
const POLL_MS = 20;
/** The bounds of git's work on the worktree; a big repository takes its time. */
const ADD_S = "300";
const REMOVE_S = "60";
const REASON_BYTES = 300;

const underTimeout = (seconds: string, ...argv: string[]): string[] => ["timeout", "-k", "10", seconds, ...argv];

function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-leader, signal);
  } catch {
    return false; // nothing of it is left
  }
}

async function endGroup(leader: number): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!signalGroup(leader, signal)) return;
    for (let waited = 0; waited < GRACE_MS && signalGroup(leader, 0); waited += POLL_MS) await delay(POLL_MS);
  }
}

/** Runs a program until it ends or `stop` is aborted; then nothing of its group is left. The exit code, 128 + n for signal n (as a
 * shell has it), null when it was stopped; rejects when it cannot be started. */
async function runGroup(argv: readonly string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string; stop?: AbortSignal }): Promise<number | null> {
  if (o.stop?.aborted === true) return null;
  const log = openSync(o.log, "w", 0o600);
  const child = spawn(argv[0], argv.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  const end = await new Promise<number | null>((done, failed) => {
    o.stop?.addEventListener("abort", () => done(null), { once: true });
    child.once("error", failed);
    child.once("exit", (code, signal) => done(code ?? 128 + (signal === null ? 0 : constants.signals[signal])));
  });
  if (child.pid !== undefined) await endGroup(child.pid);
  return end;
}

/** What a program has printed: the last 64 KiB. */
async function printed(log: string): Promise<string> {
  const file = await open(log, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, CHECK_OUTPUT_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return plainOutput(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

const reason = (what: string, output: string): string => (output === "" ? what : `${what}: ${clip(oneLine(checkTail(output, REASON_BYTES)), REASON_BYTES)}`);

/** Never rejects: what goes wrong before the check has a verdict is an `error`. */
export async function runSuiteCheck({ repo, dir, command, head, ms }: SuiteWork, stop: AbortSignal, env: NodeJS.ProcessEnv): Promise<SuiteEnd> {
  const tree = join(dir, "suite");
  const log = join(dir, "suite.log");

  async function check(): Promise<SuiteOutcome> {
    const added = await runGroup(underTimeout(ADD_S, "git", "worktree", "add", "--quiet", "--detach", tree, head), { cwd: repo, env, log, stop });
    if (added === null) return { kind: "stopped" };
    if (added !== 0) return { kind: "error", why: reason(`git worktree add exited ${added}`, await printed(log)) };
    const begun = performance.now();
    const exitCode = await runGroup(checkArgv(command, ms), { cwd: tree, env, log, stop });
    const inTime = performance.now() - begun < ms;
    if (exitCode === null) return { kind: "stopped" };
    const verdict = classifyCheck({ exitCode, stdout: "", stderr: "" }, ms);
    const output = await printed(log);
    switch (verdict.outcome) {
      case "pass":
        return { kind: "green" };
      case "fail":
        return { kind: "red", why: `exited ${exitCode}`, output };
      case "timeout":
        return { kind: "red", why: exitCode === 124 && inTime ? "exited 124" : verdict.detail, output }; // the command's own 124
      case "error":
        return { kind: "error", why: reason(verdict.detail, output) };
    }
  }

  /** git's own removal, also of a worktree with changes or submodules; what it refuses goes by hand. */
  async function removeTree(): Promise<string | null> {
    if (!existsSync(tree)) return null;
    const git = (...args: string[]): Promise<number | null> => runGroup(underTimeout(REMOVE_S, "git", "worktree", ...args), { cwd: repo, env, log });
    if ((await git("remove", "--force", "--force", tree)) !== 0) {
      await rm(tree, { recursive: true, force: true });
      await git("prune");
    }
    return null;
  }

  const outcome = await check().catch((e: unknown): SuiteOutcome => ({ kind: "error", why: message(e) }));
  const left = await removeTree().catch(() => tree);
  await rm(log, { force: true }).catch(() => undefined);
  return { outcome, left };
}

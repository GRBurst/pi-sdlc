// A hermetic git for the tests that run real git against a scratch repository (M1.14 review F2). git exports GIT_DIR,
// GIT_WORK_TREE, GIT_INDEX_FILE and more to the hooks it runs, and reads the user's and the system's configuration; a
// test run from a hook, or on a machine with a global `core.hooksPath`, would otherwise act on the outer repository or
// run the user's hooks. Every real-git spawn in the tests goes through here.
import { spawn, spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** `base` without any `GIT_*` variable and without `XDG_CONFIG_HOME`, `HOME` set to `home`, no global or system
 * configuration, no hooks, no signing, a fixed author, and git never looking for a repository above `ceiling`. */
export function gitEnv(base: NodeJS.ProcessEnv, home: string, ceiling: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith("GIT_") && key !== "XDG_CONFIG_HOME") env[key] = value;
  }
  return {
    ...env,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CEILING_DIRECTORIES: ceiling,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** What pew's shell resolves for any exit (`pew:execution.ts:523`); `exitCode` is null when a signal ended the shell. */
export interface ShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** What pew's shell rejects with: `SHELL_FAILED` (its timer, a spawn error), `CANCELLED` (the abort) or `RPC_LIMIT_EXCEEDED`. */
export class ShellError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ExecOptions {
  cwd?: string;
  /** pew's `timeoutMs`: the process group is TERMed, and KILLed 1 s later. */
  timeoutMs?: number;
  /** pew's cancel: the same kill, then `CANCELLED`. */
  signal?: AbortSignal;
  /** Added to the scrubbed environment (pew adds the options' `env` to `process.env`). */
  env?: Record<string, string>;
}

const RPC_LIMIT_BYTES = 10 * 1024 * 1024;

/** A scratch directory `dir` for one test's repositories, with the home it runs git under next to it; `remove()` deletes
 * both. `base` holds `dir`, `home` and whatever else a test puts beside them. */
export interface GitSandbox {
  readonly base: string;
  readonly dir: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /** git in `cwd` (default `dir`), `extra` added to the scrubbed environment (pew's snapshot identity); a non-zero exit fails
   * the test; the trimmed stdout. */
  git(cwd?: string, extra?: Readonly<Record<string, string>>): (...args: string[]) => string;
  /** `sh -c cmd` in `cwd` (default `dir`), as the adapter would run an effect's command. */
  sh(cmd: string, cwd?: string): SpawnSyncReturns<string>;
  /** pew's `executeShellCommand` (`pew:execution.ts:482-535`) under the scrubbed environment: `spawn(cmd, {shell: true})` in
   * its own process group, stdio piped, the group killed on the timer and on the abort, the 10 MB limit. */
  exec(cmd: string, options?: ExecOptions): Promise<ShellResult>;
  remove(): void;
}

export function gitSandbox(prefix: string): GitSandbox {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const dir = join(base, "work");
  const home = join(base, "home");
  mkdirSync(dir);
  mkdirSync(home);
  const env = gitEnv(process.env, home, base);
  return {
    base,
    dir,
    home,
    env,
    git: (cwd = dir, extra = {}) => (...args) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: exit ${r.status}: ${r.stderr}`);
      return r.stdout.trim();
    },
    sh: (cmd, cwd = dir) => spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", env }),
    exec: (cmd, options = {}) => execShell(cmd, { ...options, cwd: options.cwd ?? dir }, { ...env, ...options.env }),
    remove: () => rmSync(base, { recursive: true, force: true }),
  };
}

/** TERM to the whole process group of `child`, KILL after 1 s (`shellProcessKill`). */
function killGroup(child: ReturnType<typeof spawn>): void {
  const send = (signal: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal);
    } catch {
      // the group is gone already
    }
  };
  send("SIGTERM");
  const force = setTimeout(() => send("SIGKILL"), 1000);
  force.unref();
  child.once("close", () => clearTimeout(force));
}

function execShell(cmd: string, options: ExecOptions & { cwd: string }, env: NodeJS.ProcessEnv): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, cwd: options.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const { signal, timeoutMs } = options;
    let settled = false;
    let timedOut = false;
    let bytes = 0;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const out = new StringDecoder("utf8");
    const err = new StringDecoder("utf8");
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (e: ShellError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killGroup(child);
      reject(e);
    };
    const onAbort = (): void => fail(new ShellError("CANCELLED", "Workflow cancelled"));
    const capture = (to: "stdout" | "stderr", chunk: Buffer): void => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > RPC_LIMIT_BYTES) return fail(new ShellError("RPC_LIMIT_EXCEEDED", "Shell result exceeds the 10 MB JSON boundary"));
      if (to === "stdout") stdout += out.write(chunk);
      else stderr += err.write(chunk);
    };
    child.stdout?.on("data", (c: Buffer) => capture("stdout", c));
    child.stderr?.on("data", (c: Buffer) => capture("stderr", c));
    child.once("error", (e) => fail(new ShellError("SHELL_FAILED", e.message)));
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted === true) return reject(new ShellError("CANCELLED", "Workflow cancelled"));
      if (timedOut) return reject(new ShellError("SHELL_FAILED", `Shell command timed out after ${String(timeoutMs)}ms`));
      resolve({ exitCode, stdout: stdout + out.end(), stderr: stderr + err.end() });
    });
    if (signal?.aborted === true) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child);
      }, timeoutMs);
    }
  });
}

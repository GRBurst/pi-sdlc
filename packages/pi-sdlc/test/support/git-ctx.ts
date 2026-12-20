// A git-backed pew context for the end-to-end tests (M2.6, AC7): `fake-ctx.ts`'s checks and records on top of a REAL
// repository. What is real: `shell` runs `/bin/sh -c` in the scope's directory (pew's `executeShellCommand`, its own
// process group, its timer, `gitSandbox().exec`), and `withWorktree` makes pew's worktrees from the caller's current HEAD
// by pew's own sequence (`pew:store.ts:675-711`: `git branch <branch> <HEAD>`, `git worktree add --no-checkout`, `git
// checkout --force`), refusing a dirty caller tree (`WORKTREE_FAILED`, the message of `store.ts:688`). The path is
// `<worktreeRoot>/<16 hex>`, the branch `pi-extensible-workflows/<runId>/<16 hex>` (runtime-facts U6; the key is a hash of
// session, run and name as pew's, spelled here, not pew's text); a re-entry gets the same worktree. What is scripted: the
// agents (`agent` gets the call and the directory it runs in, and returns the answer or throws a pew error; an answer
// that does not satisfy the call's `outputSchema` is `RESULT_INVALID`, as pew's), the checkpoints. Every spawn goes
// through `GitSandbox` (the guard in git-support.test.ts).
// pew's worktree snapshot (v0.2.1): after EVERY agent call (a one-off agent or a handle send) that runs in a worktree scope,
// pew commits the worktree (`pew:agent-execution.js:1364-1367` `onBeforeComplete` on completion; `:1459-1460` after a failed
// attempt unless its code is `WORKTREE_FAILED`, a snapshot error then swallowed; `pew:store.js:830-850` `snapshotWorktree`:
// up to 3 times `git add -A`, stop when `git status --porcelain` is empty, else `git commit -m "pi-extensible-workflows runtime
// snapshot"` under pew's fixed identity (`pew:io.js:41-44`), then `git rev-parse HEAD`; a throw is `WORKTREE_FAILED`). This
// context does the same, in the same order, and records each one in `snapshots`.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeFakeCtx, workflowError } from "./fake-ctx.ts";
import type { FakeCall, FakeCtx, FakeRun, WorktreeRef } from "./fake-ctx.ts";
import type { GitSandbox, ShellError } from "./git.ts";
import { schemaErrors } from "./schema-validate.ts";

/** An agent call as the script sees it: the step and label the run loop gave it, the prompt, and where it runs. */
export interface AgentCall {
  step: string;
  label: string;
  prompt: string;
  model: string;
  /** The call's `outputSchema` (null: the agent answers with text). */
  schema: unknown;
  /** The session handle's name, null for a one-off `agent()` call. */
  handle: string | null;
  scope: string | null;
  /** The scope's worktree, else the caller's repository: where a real agent's tools would write. */
  cwd: string;
  /** The number of the `withWorktree` entry it runs in (1-based), 0 outside every scope. */
  entry: number;
  /** The call's options as pew sees them (a send: the handle's options merged with the send's), e.g. `sdlcTurnToken`. */
  options: Record<string, unknown>;
}

/** A shell call before it runs; the hook may change the command or the timer (a hung read, a lock planted). */
export interface ShellCall {
  command: string;
  cwd: string;
  scope: string | null;
  timeoutMs: number | undefined;
  entry: number;
}
export type ShellAction = void | { command?: string; timeoutMs?: number };

export interface Created extends WorktreeRef {
  name: string;
  /** The commit it was made from (the caller's HEAD at that moment). */
  base: string;
  entry: number;
}

export type Logged =
  | { op: "agent"; entry: number; scope: string | null; step: string; label: string; handle: string | null }
  | { op: "shell"; entry: number; scope: string | null; command: string; cwd: string }
  | { op: "checkpoint"; name: string; prompt: string; context: unknown }
  | { op: "withWorktree"; entry: number; name: string };

/** One pew snapshot after an agent call in a scope: the HEAD it left, and whether it committed. */
export interface Snapshot {
  scope: string;
  entry: number;
  label: string;
  committed: boolean;
  head: string;
}

/** pew's identity of its snapshot commits (`pew:io.js:41-44`). */
export const PEW_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "pi-extensible-workflows", GIT_AUTHOR_EMAIL: "pi-extensible-workflows@localhost",
  GIT_COMMITTER_NAME: "pi-extensible-workflows", GIT_COMMITTER_EMAIL: "pi-extensible-workflows@localhost",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
};
export const SNAPSHOT_MESSAGE = "pi-extensible-workflows runtime snapshot";

export interface GitCtxOptions {
  box: GitSandbox;
  /** The caller's repository, the run's `cwd` (default: the sandbox's `dir`). */
  repo?: string;
  run?: Partial<FakeRun>;
  agent: (call: AgentCall, g: GitCtx) => unknown | Promise<unknown>;
  shell?: (call: ShellCall, g: GitCtx) => ShellAction | Promise<ShellAction>;
  /** The owner's answer to a checkpoint (default: approve). */
  checkpoint?: (input: { name: string; prompt: string; context: unknown }) => boolean;
  /** Where pew's worktrees go (default `<sandbox>/pew/worktrees`, beside the repository). */
  worktreeRoot?: string;
}

export interface GitCtx {
  readonly ctx: FakeCtx;
  readonly repo: string;
  readonly runId: string;
  /** Every worktree made, in order. */
  readonly created: Created[];
  readonly log: Logged[];
  /** pew's snapshot after every agent call in a scope, in order. */
  readonly snapshots: Snapshot[];
  /** The scope entered by each `withWorktree` call, in order (entry number n is `entries[n - 1]`). */
  readonly entries: string[];
  /** The path of the worktree made for `name`. */
  pathOf(name: string): string | undefined;
}

export function makeGitCtx(o: GitCtxOptions): GitCtx {
  const { box } = o;
  const repo = o.repo ?? box.dir;
  const root = o.worktreeRoot ?? join(box.base, "pew", "worktrees");
  const created: Created[] = [];
  const log: Logged[] = [];
  const snapshots: Snapshot[] = [];
  const entries: string[] = [];
  let entry = 0;
  let g!: GitCtx;

  const cwdOf = (scope: string): string => {
    const p = g.pathOf(scope);
    if (p === undefined) throw new Error(`scope ${scope} has no worktree`);
    return p;
  };

  const where = (): { scope: string | null; cwd: string; entry: number } => {
    const scope = ctx.scope;
    return { scope, cwd: scope === null ? repo : cwdOf(scope), entry: scope === null ? 0 : entry };
  };

  function worktreeFor(name: string): WorktreeRef {
    const known = created.find((c) => c.name === name);
    if (known !== undefined) return { path: known.path, branch: known.branch };
    const run = ctx.run;
    const fail = (e: unknown): never => {
      throw workflowError("WORKTREE_FAILED", e instanceof Error ? e.message : String(e));
    };
    try {
      const git = box.git(repo);
      const dirty = git("status", "--porcelain", "--untracked-files=normal");
      if (dirty !== "") {
        // pew's own text trims the porcelain output and slices 3 chars off the first line (` M a.txt` → `.txt`), and appends ", and N more" after 10 paths; this fake is cleaner (strips the status prefix, no "more" suffix), so it is not pew's exact message
        const paths = dirty.split("\n").filter(Boolean).map((l) => l.replace(/^[ MADRCU?!]{1,2} /, ""));
        throw new Error(`repository ${repo} has uncommitted changes at worktree creation; commit or stash them first: ${paths.slice(0, 10).join(", ")}`);
      }
      const base = git("rev-parse", "--verify", "HEAD^{commit}");
      const key = createHash("sha256").update(`${run.sessionId}\0${run.runId}\0${name}`).digest("hex").slice(0, 16);
      const path = join(root, key);
      const branch = `pi-extensible-workflows/${run.runId}/${key}`;
      mkdirSync(root, { recursive: true });
      git("branch", branch, base);
      git("worktree", "add", "--no-checkout", path, branch);
      box.git(path)("checkout", "--force", branch);
      created.push({ name, path, branch, base, entry });
      return { path, branch };
    } catch (e) {
      return fail(e);
    }
  }

  async function shell(call: Extract<FakeCall, { op: "shell" }>): Promise<unknown> {
    const at = where();
    let command = call.command;
    let timeoutMs = typeof call.options.timeoutMs === "number" ? call.options.timeoutMs : undefined;
    const action = await o.shell?.({ command, cwd: at.cwd, scope: at.scope, timeoutMs, entry: at.entry }, g);
    if (action !== undefined) {
      command = action.command ?? command;
      timeoutMs = action.timeoutMs ?? timeoutMs;
    }
    log.push({ op: "shell", entry: at.entry, scope: at.scope, command, cwd: at.cwd });
    try {
      return await box.exec(command, { cwd: at.cwd, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    } catch (e) {
      const err = e as ShellError;
      throw workflowError(err.code, err.message);
    }
  }

  /** pew's `snapshotWorktree` (`pew:store.js:830-850`) in the scope's worktree; a throw is `WORKTREE_FAILED`. */
  function snapshot(at: { scope: string; cwd: string; entry: number }, label: string): void {
    const git = box.git(at.cwd, PEW_IDENTITY);
    try {
      let committed = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        git("add", "-A");
        if (!git("status", "--porcelain")) break;
        try {
          git("commit", "-q", "-m", SNAPSHOT_MESSAGE);
          committed = true;
          break;
        } catch (e) {
          if (attempt === 2) throw e;
        }
      }
      snapshots.push({ scope: at.scope, entry: at.entry, label, committed, head: git("rev-parse", "HEAD") });
    } catch (e) {
      throw workflowError("WORKTREE_FAILED", e instanceof Error ? e.message : String(e));
    }
  }

  async function agent(call: Extract<FakeCall, { op: "agent" | "send" }>): Promise<unknown> {
    const options = call.op === "agent" ? call.options : call.merged;
    const at = where();
    const step = String(options.sdlcStep);
    const label = String(options.label);
    const handle = call.op === "send" ? call.handle : null;
    log.push({ op: "agent", entry: at.entry, scope: at.scope, step, label, handle });
    const schema = options.outputSchema ?? null;
    const scoped = at.scope === null ? null : { scope: at.scope, cwd: at.cwd, entry: at.entry };
    let answer: unknown;
    try {
      answer = await o.agent(
        { step, label, prompt: call.prompt, model: String(options.model), schema, handle, scope: at.scope, cwd: at.cwd, entry: at.entry, options },
        g,
      );
    } catch (e) {
      // a failed attempt: pew snapshots all the same unless it failed with WORKTREE_FAILED, and swallows a snapshot error
      if (scoped !== null && (e as { code?: unknown }).code !== "WORKTREE_FAILED") {
        try {
          snapshot(scoped, label);
        } catch {
          /* pew: `.catch(() => undefined)` */
        }
      }
      throw e;
    }
    if (scoped !== null) snapshot(scoped, label); // onBeforeComplete: its error is the call's
    if (schema !== null) {
      const errors = schemaErrors(schema, answer);
      if (errors.length > 0) throw workflowError("RESULT_INVALID", `the answer of ${label} does not satisfy its schema: ${errors.join("; ")}`);
    }
    return answer;
  }

  const ctx: FakeCtx = makeFakeCtx({
    run: { cwd: repo, ...o.run },
    respond: async (call) => {
      switch (call.op) {
        case "withWorktree":
          log.push({ op: "withWorktree", entry, name: call.name });
          return worktreeFor(call.name);
        case "shell":
          return shell(call);
        case "agent":
        case "send":
          return agent(call);
        case "checkpoint": {
          const input = call.input as { name: string; prompt: string; context: unknown };
          log.push({ op: "checkpoint", name: input.name, prompt: input.prompt, context: input.context });
          return o.checkpoint === undefined ? true : o.checkpoint(input);
        }
        case "evidence":
          return { ref: "ref:sha256:0", sha256: "0", path: "/evidence/0.txt", bytes: 0 };
        default:
          return null;
      }
    },
  });
  const enter = ctx.withWorktree.bind(ctx);
  ctx.withWorktree = (async (name: string, callback: (ref: WorktreeRef) => unknown) => {
    entries.push(name);
    entry = entries.length;
    return enter(name, callback);
  }) as FakeCtx["withWorktree"];

  g = {
    ctx,
    repo,
    get runId() {
      return ctx.run.runId;
    },
    created,
    log,
    snapshots,
    entries,
    pathOf: (name) => created.find((c) => c.name === name)?.path,
  };
  return g;
}

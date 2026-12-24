// The effect interpreter (spec §9, §14.3): one core `Effect` → one pew primitive → one `EffectResult`.
// It decides nothing: options come from the effect and the config's timeouts, every pew error becomes
// `{ok: false, code, message}` for the core to judge, and nothing throws. Scope grouping and
// `openWorktree` are the run loop's (M2.5).
// Adapter: no pew or typebox import; `PewContext` is the structural part of pew's function context
// this file touches (pi-extensible-workflows 6.4.0, `src/types.ts`).
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { SdlcConfig } from "../core/config.ts";
import { SCHEMAS } from "../core/schemas.ts";
import type { Effect, EffectResult, UsageReport } from "../core/types.ts";
import { makeContextTokenEntries, readRecorded, RECORD_FILE, writeRecorded } from "./context-tokens.ts";
import type { ContextTokenEntries } from "./context-tokens.ts";
import type { LaneKind, LaneScheduler } from "./lanes.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Options = { [key: string]: Json };

export interface PewHandle {
  send(prompt: string, options?: Options): Promise<unknown>;
}

export interface PewContext {
  /** pew's `ctx.run`: the run id makes a send's turn token unique across concurrent runs of one process; the signal aborts
   * when the run is stopped. */
  readonly run: { readonly runId: string; readonly signal?: AbortSignal };
  agent: ((prompt: string, options?: Options) => Promise<unknown>) & { create(options: Options): PewHandle };
  shell(command: string, options?: Options): Promise<unknown>;
  phase(name: string): void;
  checkpoint(input: { name: string; prompt: string; context: string[] }): Promise<boolean>;
  /** Optional in pew's type (always defined for registered functions, `pew:registry.ts:189`); stores by content hash. */
  evidence?: (content: Json) => Promise<unknown>;
}

/** The hook's turn-budget marks (spec §5.3, M2.8 fills it): `take` reads the limit the hook aborted
 * a send at, for the agent's `sdlcTurnToken`, and clears it. */
export interface BudgetMarks {
  take(token: string): number | undefined;
}

export interface InterpreterDeps {
  timeouts: Pick<SdlcConfig["timeouts"], "agentMs" | "implementMs">;
  budgetMarks: BudgetMarks;
  /** The guardian sends' contexts the setup hook keeps (one store per activate, M6.28). Absent → no send is ever seen live,
   * so every guardian handle send fails closed (`RESUME_STATE`) and a variant-F guardian answers null. */
  contextTokens?: ContextTokenEntries;
  /** This run's usage read (M2.4); a throw is a failed effect, the core reports it as `usageError`. */
  readUsage(): Promise<{ usage: UsageReport | null; usageError: string | null }>;
  /** M2.2a's display of a checkpoint's `view` (C1's overview.md, the proposals q<n>.md and adjust.md, M6.30: one path, the file's name as title); absent → a checkpoint's `view` is ignored. A throw is the `viewWarning`. */
  showOverview?: (path: string) => Promise<void>;
  /** Absent → every `writeFiles` is refused. */
  dirs?: WriteDirs;
  /** Every agent call waits for a slot of its model alias's lane (a shell never does); absent → pew is called at once. */
  lanes?: { scheduler: LaneScheduler; laneOf(alias: string): LaneKind };
}

/** The absolute directories a `writeFiles` effect lands in (M2.5 binds them per run). */
export interface WriteDirs {
  /** `<agentDir>/pi-sdlc/launch/<nonce>/` of this run. */
  launch(): string;
  archive(): string;
  /** The path of the worktree the loop opened under this name; undefined when it opened none. */
  worktree(name: string): string | undefined;
}

export type Interpret = (effect: Effect) => Promise<EffectResult>;

type AgentEffect = Extract<Effect, { kind: "agent" }>;

const ok = (value: unknown): EffectResult => ({ ok: true, value });

/** pew throws `WorkflowError`s with a string `code`; anything else is an adapter-side fault. */
export function failure(err: unknown): EffectResult {
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  return {
    ok: false,
    code: typeof code === "string" && code !== "" ? code : "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : String(err),
  };
}

const refused = (message: string): EffectResult => ({ ok: false, code: "INTERNAL_ERROR", message });
/** Creates the directories of `rel` below `root` (a real path) one segment at a time and refuses a symbolic link on the way,
 * the file itself included (its open adds `O_NOFOLLOW` against a swap in between). */
async function prepare(root: string, rel: string): Promise<void> {
  let at = root;
  for (const segment of dirname(rel) === "." ? [] : dirname(rel).split(sep)) {
    at = join(at, segment);
    const info = await lstat(at).catch((err: { code?: string }) => (err.code === "ENOENT" ? null : Promise.reject(err)));
    if (info === null) await mkdir(at);
    else if (info.isSymbolicLink()) throw new Error(`${at} is a symbolic link`);
    else if (!info.isDirectory()) throw new Error(`ENOTDIR: ${at} is not a directory`);
  }
  const target = join(root, rel);
  const info = await lstat(target).catch((err: { code?: string }) => (err.code === "ENOENT" ? null : Promise.reject(err)));
  if (info?.isSymbolicLink() === true) throw new Error(`${target} is a symbolic link`);
}

const fault = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** pew's words for a checkpoint of a run it has marked stopped or interrupted (`host-runtime.ts:74`). Its code there is `RESUME_INCOMPATIBLE`;
 * every other call of such a run is `CANCELLED`, and the run's signal may not have aborted yet. */
const ENDED_RUN = /^Cannot await input for (stopped|interrupted) run$/;

const resumeState = (message: string): EffectResult => ({ ok: false, code: "RESUME_STATE", message: `contextTokens: ${message}` });
const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One interpreter per run: it keeps the run's session handles, so a session name is created once. */
export function makeInterpreter(ctx: PewContext, deps: InterpreterDeps): Interpret {
  const handles = new Map<string, { handle: PewHandle; config: string }>();
  /** Per session name: the sends of this function invocation, so `k` = pew's `turn:<k>` (a resumed invocation counts its
   * replayed sends again, in the same order). */
  const sends = new Map<string, number>();
  const entries = deps.contextTokens ?? makeContextTokenEntries(); // not wired: never live, so fail closed

  /** The `contextTokens` of a guardian send that answered `ok` (spec §5.3), from `live`, the hook's entry taken after the send:
   * present (a live send) → written to the record, then returned; absent (pew replayed the send) → the record's value; variant F
   * (no session): the live value or null, the record untouched. */
  async function withContext(e: AgentEffect, live: { readonly tokens: number | null } | undefined, k: number, outcome: Extract<EffectResult, { ok: true }>): Promise<EffectResult> {
    if (e.session === null) return { ...outcome, contextTokens: live?.tokens ?? null };
    const runId = ctx.run.runId;
    const what = `send ${String(k)} on ${e.session} of run ${runId}`;
    let dir: string | undefined;
    try {
      dir = deps.dirs?.launch();
    } catch (err) {
      return resumeState(`no launch dir to keep ${RECORD_FILE} in (${what}): ${why(err)}`);
    }
    if (dir === undefined || !isAbsolute(dir)) return resumeState(`no launch dir to keep ${RECORD_FILE} in (${what})`);
    if (live !== undefined) {
      try {
        await writeRecorded(dir, runId, e.session, k, live.tokens);
      } catch (err) {
        return resumeState(`cannot write ${join(dir, RECORD_FILE)} (${what}): ${why(err)}`);
      }
      return { ...outcome, contextTokens: live.tokens };
    }
    let recorded: number | null | undefined;
    try {
      recorded = await readRecorded(dir, runId, e.session, k);
    } catch (err) {
      return resumeState(`cannot read ${join(dir, RECORD_FILE)} (${what}, a replayed send): ${why(err)}`);
    }
    if (recorded === undefined) return resumeState(`no record of ${what} in ${join(dir, RECORD_FILE)} (a replayed send); relaunch`);
    return { ...outcome, contextTokens: recorded };
  }

  /** The handle of `session`, created on first use; the create config is every later send's, so a
   * session named again with other metadata is a core fault, caught before it reaches a send. The guides (`sdlcGuides`) are part of
   * the create config: every later send on a handle must carry its create's guides. */
  function handleFor(session: string, meta: Options, worktree: string | null): PewHandle {
    const config = JSON.stringify([meta, worktree]); // pew refuses a send from another scope; the worktree is the scope's key
    const known = handles.get(session);
    if (known === undefined) {
      const handle = ctx.agent.create({ name: session, ...meta });
      handles.set(session, { handle, config });
      return handle;
    }
    if (known.config !== config) {
      throw fault("INVALID_METADATA", `session ${session} was created with other label, model, step, guides, retries or worktree`);
    }
    return known.handle;
  }

  /** Runs `call` in a slot of the effect's lane. A run stopped before `call` began is `CANCELLED`, as pew answers it (the
   * signal's own reason carries no pew code); once it began, pew's answer stands. */
  async function inLane(e: AgentEffect, call: () => Promise<unknown>): Promise<unknown> {
    const lanes = deps.lanes;
    if (lanes === undefined) return call();
    const signal = ctx.run.signal;
    let began = false;
    try {
      return await lanes.scheduler.run({ lane: lanes.laneOf(e.model), key: e.worktree ?? e.session ?? e.step, priority: e.priority, signal }, async () => {
        signal?.throwIfAborted(); // the scheduler stops watching the signal at the grant
        began = true;
        return call();
      });
    } catch (err) {
      if (!began && signal?.aborted) throw fault("CANCELLED", "Workflow cancelled");
      throw err;
    }
  }

  async function agent(e: AgentEffect): Promise<EffectResult> {
    const token = `${ctx.run.runId}:${e.session ?? e.label}`; // the marks are one store per extension, shared by runs
    const timeoutMs = e.step === "implement" || e.step === "fix" ? deps.timeouts.implementMs : deps.timeouts.agentMs;
    const meta: Options = { label: e.label, model: e.model, sdlcStep: e.step, sdlcTurnToken: token, sdlcGuides: [...e.guides], retries: e.retries };
    const answer: Options = e.schema === null ? { timeoutMs } : { outputSchema: SCHEMAS[e.schema], timeoutMs };
    const guardian = e.step === "guardian";
    let k = 0;
    if (guardian) entries.clear(token); // an entry of an earlier send is never this send's
    // The handle and the count belong to the call, not to the wait for a slot: a send that never reached pew is no turn.
    const call = async (): Promise<unknown> => {
      // `handle.send` takes only outputSchema and timeoutMs (pew: INVALID_METADATA); the rest is the create config.
      if (e.session === null) return ctx.agent(e.prompt, { ...meta, ...answer });
      const handle = handleFor(e.session, meta, e.worktree);
      k = (sends.get(e.session) ?? 0) + 1;
      sends.set(e.session, k);
      return handle.send(e.prompt, answer);
    };
    let outcome: EffectResult;
    try {
      outcome = ok(await inLane(e, call));
    } catch (err) {
      outcome = failure(err);
    }
    // The mark and the entry are per send: read them after every call, so that a stale one never meets a later send.
    const limit = deps.budgetMarks.take(token);
    const live = guardian ? entries.take(token) : undefined;
    if (!outcome.ok && outcome.code === "RESULT_INVALID" && limit !== undefined) {
      return { ok: false, code: "AGENT_FAILED", message: `turn_budget:${String(limit)}` };
    }
    return guardian && outcome.ok ? withContext(e, live, k, outcome) : outcome;
  }

  async function checkpoint(e: Extract<Effect, { kind: "checkpoint" }>): Promise<EffectResult> {
    let viewWarning: string | null = null;
    if (e.view !== null && deps.showOverview !== undefined) {
      try {
        await deps.showOverview(e.view);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        viewWarning = `overview: ${why === "" ? "it could not be shown" : why}`;
      }
    }
    // pew's input is exactly {name, prompt, context}: the view and the overview text never go in.
    const approved = await ctx.checkpoint({ name: e.name, prompt: e.prompt, context: e.context }).catch((err: unknown) => {
      throw err instanceof Error && ENDED_RUN.test(err.message) ? fault("CANCELLED", err.message) : err;
    });
    return ok({ approved, viewWarning });
  }

  async function writeFiles(e: Extract<Effect, { kind: "writeFiles" }>): Promise<EffectResult> {
    const dirs = deps.dirs;
    if (dirs === undefined) return refused("writeFiles: no target directories were given");
    let dir: string | undefined;
    if (e.target === "launch") dir = dirs.launch();
    else if (e.target === "archive") dir = dirs.archive();
    else dir = e.worktree === null ? undefined : dirs.worktree(e.worktree);
    if (dir === undefined || !isAbsolute(dir)) return refused(`writeFiles: no absolute directory for target ${e.target === "worktree" ? `worktree ${String(e.worktree)}` : e.target}`);
    const base = resolve(dir); // normalized once: `dir` and every file path agree (the core's launch check compares them)
    const names = Object.keys(e.files);
    const rels: string[] = [];
    for (const name of names) {
      const rel = normalize(name);
      if (isAbsolute(name) || rel === ".." || rel.startsWith("../") || rel === ".") return refused(`writeFiles: ${name} is not a name inside the target`);
      rels.push(rel);
    }
    try {
      // Every name is checked before the first byte is written; a symlink anywhere refuses the whole effect.
      await mkdir(base, { recursive: true });
      const root = await realpath(base);
      for (const rel of rels) await prepare(root, rel);
      const written: string[] = [];
      for (let i = 0; i < rels.length; i++) {
        const handle = await open(join(root, rels[i]), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW);
        try {
          await handle.writeFile(e.files[names[i]]);
        } finally {
          await handle.close();
        }
        written.push(join(base, rels[i]));
      }
      return ok({ dir: base, files: written });
    } catch (err) {
      return refused(`writeFiles: ${err instanceof Error ? err.message : String(err)}`); // fs codes stay in the message, never the effect's code
    }
  }

  async function run(e: Effect): Promise<EffectResult> {
    switch (e.kind) {
      case "agent":
        return agent(e);
      case "shell":
        return ok(await ctx.shell(e.cmd, { timeoutMs: e.timeoutMs }));
      case "phase":
        ctx.phase(e.name); // pew defers a phase failure to the end of the function: it never throws here
        return ok(null);
      case "evidence":
        // `{label, content}`: pew's evidence takes no label and names files by hash (docs/runtime-facts.md).
        if (ctx.evidence !== undefined) await ctx.evidence({ label: e.label, content: e.content });
        return ok(null);
      case "usage":
        return ok(await deps.readUsage());
      case "openWorktree":
        return refused("openWorktree is answered by the run loop, not the interpreter");
      case "runWave":
        return refused("runWave is answered by the run loop, not the interpreter");
      case "checkpoint":
        return checkpoint(e);
      case "writeFiles":
        return writeFiles(e);
      default:
        throw new Error(`unknown effect kind: ${String((e as { kind?: unknown }).kind)}`);
    }
  }

  return async (effect) => {
    try {
      return await run(effect);
    } catch (err) {
      return failure(err);
    }
  };
}

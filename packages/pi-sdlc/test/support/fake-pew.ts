// A pew run across pi processes, for the `contextTokens` record (spec §5.3 rev 6.2; plan M6.28's fake-ctx requirements
// (a)–(c), rev 6.4; probe P6b in m6-probes.md). `PewDisk` is what outlives a crash: the run's journal (one value per answered
// send, `pew:host.ts:1126-1127` holds `{path, value}` only) and every handle's prepared configuration. `pewProcess` is one pi
// process's view of it, built on `makeFakeCtx` (its scope rules and option checks stay): a send whose journal key is on disk is
// answered from the journal at once, with no preparation and no setup hook (P6b: "no setup hook and no prepare in the new
// process"); any other send runs live: the handle is prepared once across processes (pew `agent-execution.ts:1065-1069`: a
// stored configuration is reused, so after a cold resume no preparation hook runs for a known handle), the setup hook gets the
// merged options and `identity {handle, turn}` (`turn` = the send's ordinal on the handle, the journal's `turn:<k>`), the
// transport the hook may have wrapped creates the session with the stored configuration, and the child's scripted events go to
// the session's subscribers before the value is journaled. A send the child fails (`fail`) is never journaled: pew completes
// a journal entry only on an `ok` outcome (`pew:host.ts:1152-1153`), so after a resume it runs live again, as the same turn (a
// turn is counted per invocation, after the send's validations, `pew:host-runtime.ts:384-410`). A plain `ctx.agent` (variant F)
// is prepared per call, its setup identity has no handle. Test support only: it models what the adapter can observe, not pew's code.
// An orderly shutdown of pi aborts the run's `signal`: every later call is `CANCELLED`, before the journal is asked (`pew:host.ts:586,1118-1125`,
// `pew:host-runtime.ts:62`). `invokeFunction` is pew's call of the registered function, whose returned result is stored and replayed.
// It has no repository: pew's worktree snapshot after every agent in a worktree scope (a `git add -A` and a commit, v0.2.1) is
// modelled by `git-ctx.ts`, the context of the end-to-end tests on real git.
import type { TurnBudgetHook, TurnSession, TurnSetupContext, TurnTransport } from "../../src/adapter/turn-budget.ts";
import { makeFakeCtx, workflowError } from "./fake-ctx.ts";
import type { FakeCall, FakeCtx } from "./fake-ctx.ts";

/** What survives a KILL of pi: the journal and the prepared configurations (both in pew's run dir), and the repository. */
export interface PewDisk {
  readonly journal: Map<string, unknown>;
  readonly prepared: Map<string, unknown>;
  /** The journal's shells, apart from the sends that `journal` counts: the answers by pew's identity (`identities` of the fake ctx). */
  readonly shells: Map<string, unknown>;
  /** The function's own journal entry: the result it returned, once it has. */
  readonly completed: { result?: unknown };
  /** What the run's shells did to the repository: the branches created, the paths of the worktrees removed. Kept by the world (slice-world.ts). */
  readonly repository: { readonly branches: Set<string>; readonly removed: Set<string> };
}
export const pewDisk = (): PewDisk => ({
  journal: new Map(), prepared: new Map(), shells: new Map(), completed: {}, repository: { branches: new Set(), removed: new Set() },
});

/** pew's `invokeFunction` (`host-runtime.ts:324,428-430`, `registry.ts:181-195`): a stored result is answered and the function does not run;
 * a returned one is stored, whatever the run's state by then; a throw stores nothing. */
export async function invokeFunction<T>({ completed }: PewDisk, run: () => Promise<T>): Promise<T> {
  if (completed.result === undefined) completed.result = structuredClone(await run());
  return structuredClone(completed.result) as T;
}

/** One live send as the child sees it. `ordinal`: the run's agent sends so far, this one included (journal size + 1). */
export interface ChildSend {
  readonly handle: string | null;
  readonly turn: number;
  readonly ordinal: number;
  readonly prompt: string;
  readonly options: Readonly<Record<string, unknown>>;
}
/** The child's session events (sent to every subscriber, in order), then the send's value or its failure (a pew error code:
 * the send's call throws it, nothing is journaled). */
export type ChildAnswer =
  | { readonly events: readonly unknown[]; readonly value: unknown }
  | { readonly events: readonly unknown[]; readonly fail: { readonly code: string; readonly message: string } };

export interface PewProcessLog {
  /** The journal keys this process answered from the journal. */
  readonly replayed: string[];
  /** The handles (pew ids) this process prepared, in order; a plain agent is `agent:<n>`. */
  readonly prepared: string[];
  /** Every setup hook call of this process: the pew handle id (null: a plain agent), `identity.turn`, `sdlcTurnToken`. */
  readonly setups: { handle: string | null; turn: number | null; token: unknown }[];
  /** The configuration each live send's session was created with. */
  readonly sessions: unknown[];
}

export interface PewProcessOptions {
  readonly disk: PewDisk;
  /** The setup hook (`sdlcTurns`) of this process: a fresh one per process. */
  readonly hook: TurnBudgetHook;
  readonly child: (send: ChildSend) => ChildAnswer;
  /** The preparation hook's configuration for a handle (or a plain agent), tagged by the process that made it. */
  readonly name: string;
  readonly runId?: string;
  /** The run's args (`ctx.run.args`), for a run of the registered function (G2 compares them with its input). */
  readonly args?: unknown;
  /** The run's signal (`ctx.run.signal`). */
  readonly signal?: AbortSignal;
  /** KILL pi right after pew journaled this ordinal: the send's call throws, nothing after it runs in this process. */
  readonly killAfterJournal?: number;
  /** The answer of a call that is no agent send (shell, checkpoint, `withWorktree`, evidence). Of these this fake journals a shell that answered, as pew does
   * (host.ts:639-641,672), but no checkpoint (pew does: host.ts:941): a resumed process answers it live again, alike only because the world is deterministic
   * (M6.29). Absent: the defaults below. */
  readonly other?: (call: FakeCall) => unknown;
}

/** pew's handle id: `operationPath("function-handle", digest([path, structuralPath, worktreeOwner]), name)` (`host-runtime.ts:375`); no run id. */
export const handleId = (scope: string | null, name: string): string => `function-handle/${scope ?? "-"}/${name}`;

export class Killed extends Error {}

export function pewProcess(opts: PewProcessOptions): { ctx: FakeCtx; log: PewProcessLog } {
  const log: PewProcessLog = { replayed: [], prepared: [], setups: [], sessions: [] };
  const turns = new Map<string, number>();
  let plain = 0;
  let ctx: FakeCtx | undefined;

  async function live(key: string, id: string | null, turn: number, call: Extract<FakeCall, { op: "send" | "agent" }>): Promise<unknown> {
    const options = Object.freeze(structuredClone(call.op === "send" ? call.merged : call.options));
    const prepKey = id ?? key;
    let configuration = id === null ? undefined : opts.disk.prepared.get(id);
    if (configuration === undefined) {
      configuration = Object.freeze({ preparedBy: opts.name, for: prepKey });
      if (id !== null) opts.disk.prepared.set(id, configuration);
      log.prepared.push(prepKey);
    }
    const listeners: ((event: { readonly type: string }) => void)[] = [];
    const session: TurnSession = {
      subscribe(l) {
        listeners.push(l);
        return () => undefined;
      },
      abort: async () => undefined,
      dispose: () => undefined,
    };
    const created: unknown[] = [];
    const transport: TurnTransport = Object.freeze({
      id: "pi",
      createSession: async (prepared: unknown) => (created.push(prepared), session),
    });
    const agent = { options, transport };
    const context: TurnSetupContext & { identity: { turn?: number } } = {
      run: { runId: opts.runId ?? "r1" },
      identity: id === null ? {} : { handle: id, turn },
    };
    await opts.hook.setup(agent, context);
    log.setups.push({ handle: id, turn: id === null ? null : turn, token: options.sdlcTurnToken });
    await agent.transport.createSession(configuration, {});
    log.sessions.push(...created);
    const answer = opts.child({ handle: id, turn, ordinal: opts.disk.journal.size + 1, prompt: call.prompt, options });
    for (const event of answer.events) for (const l of listeners) l(event as { readonly type: string });
    if ("fail" in answer) throw workflowError(answer.fail.code, answer.fail.message); // the events were seen; no journal entry
    opts.disk.journal.set(key, structuredClone(answer.value));
    if (opts.killAfterJournal === opts.disk.journal.size) throw new Killed(`pi was killed after pew journaled ${key}`);
    return structuredClone(answer.value);
  }

  const respond = async (call: FakeCall): Promise<unknown> => {
    if (opts.signal?.aborted) throw workflowError("CANCELLED", "Run is interrupted");
    if (call.op === "shell") {
      const shell = ctx?.identities.at(-1) ?? ""; // this call's: it was recorded just now
      const { shells } = opts.disk;
      if (!shells.has(shell)) shells.set(shell, structuredClone(await opts.other?.(call)) ?? null);
      return structuredClone(shells.get(shell));
    }
    if (call.op !== "send" && call.op !== "agent") {
      if (opts.other !== undefined) return opts.other(call);
      return call.op === "checkpoint" ? true : call.op === "evidence" ? { ref: "ref:sha256:0" } : null;
    }
    let key: string;
    let id: string | null;
    let turn: number;
    if (call.op === "send") {
      id = handleId(ctx?.scope ?? null, call.handle);
      turn = (turns.get(id) ?? 0) + 1;
      turns.set(id, turn);
      key = `${id}/turn:${turn}`;
    } else {
      id = null;
      turn = 1;
      // in a `parallel` the agents are counted per task (its structural path), whatever the order between the tasks
      const identity = ctx?.identities.at(-1) ?? "";
      key = identity.startsWith("agent  #") ? `agent:${++plain}` : identity;
    }
    if (opts.disk.journal.has(key)) {
      log.replayed.push(key);
      return structuredClone(opts.disk.journal.get(key));
    }
    return live(key, id, turn, call);
  };
  ctx = makeFakeCtx({ respond, run: { runId: opts.runId ?? "r1", signal: opts.signal, ...(opts.args === undefined ? {} : { args: opts.args }) } });
  return { ctx, log };
}

// ---- the child's events (P4: pi 1.10.0's local transport) ----

/** An assistant request's `message_end`: the context is `input + cacheRead + cacheWrite`; `output` is not part of it. */
export const requestEnd = (context: number, stopReason = "toolUse", output = 1500): unknown => {
  const cacheWrite = Math.min(500, Math.max(0, context - 60));
  const input = Math.min(60, context);
  return {
    type: "message_end",
    message: { role: "assistant", stopReason, usage: { input, output, cacheRead: context - input - cacheWrite, cacheWrite, cost: { total: 0.01 } } },
  };
};
/** pew aborts the session after `workflow_result`: every send ends with an aborted assistant `message_end` of zero usage (P4 trap). */
export const abortedEnd: unknown = {
  type: "message_end",
  message: { role: "assistant", stopReason: "aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } },
};
/** A send of two real requests (`first`, then `last`), each its own turn, then pew's aborted end. */
export const sendEvents = (first: number, last: number): unknown[] => [
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "message_end", message: { role: "user", content: "the consult" } },
  { type: "message_update" },
  requestEnd(first),
  { type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false },
  { type: "turn_end" },
  { type: "turn_start" },
  requestEnd(last, "stop"),
  { type: "turn_end" },
  abortedEnd,
  { type: "agent_end" },
];

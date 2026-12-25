// The pew setup hook `sdlcTurns` (spec §5.3, U14; docs/runtime-facts.md "Turn budget"): an implement or fix
// agent gets `budget.implementTurns` turns per handle. The hook wraps the transport, counts the child
// session's `turn_end` and, from the limit on, aborts at every `turn_start` (one abort only makes pew ask for
// the result, and the agent completes); pew then rejects the send with `RESULT_INVALID`, and the mark set here
// under the send's `sdlcTurnToken` lets the interpreter tell a budget stop from an invalid result.
// Scope: pi's local transport events (`turn_start`, `turn_end`); Herdr and other transports use other event names
// and get no budget. Counts live in memory of one process: a restart forgets them.
// v0.2.0 (spec §5.3, M6.28): a guardian agent gets `budget.guardianTurns` per send (the count of its handle is reset at each
// send), and the hook keeps its send's context for the interpreter: the entry under the send's token is opened (null) at
// setup and set by every real request's `message_end` (P4: the last one wins; `requestContext`).
// Adapter: no pew import; the shapes below are the structural part of pew's `AgentSetupHook` this hook touches.
import type { LoadResult } from "./config-io.ts";
import { requestContext } from "./context-tokens.ts";
import type { ContextTokenEntries } from "./context-tokens.ts";
import type { BudgetMarks } from "./interpreter.ts";

export interface TurnSession {
  subscribe(listener: (event: { readonly type: string }) => void): () => void;
  abort(): Promise<void>;
  dispose(): Promise<void> | void;
}

export interface TurnTransport {
  /** pew compares `session.reference.transport` with it (`pi-runtime-runner.ts:276`): the wrapper must keep it. */
  readonly id: string;
  createSession(prepared: unknown, context: unknown): Promise<TurnSession>;
}

export interface TurnSetup {
  readonly options: Readonly<Record<string, unknown>>;
  transport: TurnTransport;
}

export interface TurnSetupContext {
  readonly run: { readonly runId: string };
  readonly identity: { readonly handle?: string };
  /** pew's `prepareAgentSetupForInspection` runs the hooks with `mode: "inspection"` and sends nothing (`pew:agent-execution.ts`). */
  readonly mode?: string;
}

export interface TurnBudgetHook {
  setup(agent: TurnSetup, context: TurnSetupContext): Promise<void>;
}

/** The marks the hook writes and the interpreter takes: the limit a send was stopped at, by `sdlcTurnToken`. */
export interface BudgetMarkStore extends BudgetMarks {
  set(token: string, limit: number): void;
}

/** One store per extension, shared by the hook and the interpreter (M2.9). */
export function makeBudgetMarks(): BudgetMarkStore {
  const marks = new Map<string, number>();
  return {
    set: (token, limit) => void marks.set(token, limit),
    take(token) {
      const limit = marks.get(token);
      marks.delete(token);
      return limit;
    },
  };
}

export interface TurnBudgetDeps {
  budgetMarks: BudgetMarkStore;
  /** The guardian sends' contexts, shared with the run's interpreter (one store per activate). */
  contextTokens: ContextTokenEntries;
  /** The config of the run, asked per send of an implement, fix or guardian agent (`RunConfigs.of`). */
  cfg: (runId: string) => Promise<LoadResult>;
}

const BUDGETED: ReadonlySet<unknown> = new Set(["implement", "fix", "guardian"]);

export function makeTurnBudgetHook(deps: TurnBudgetDeps): TurnBudgetHook {
  // Per [runId, handle]: pew's handle id has no run id in it and repeats in a later run of the same function.
  // A handle-less agent (a fix) counts per attempt: a provider retry of it starts at 0 (bounded by pew's retries).
  const counts = new Map<string, { turns: number }>();
  return {
    async setup(agent, context) {
      if (context.mode === "inspection") return; // no send follows: it must not reset a live send's entry or count a turn
      if (!BUDGETED.has(agent.options.sdlcStep)) return;
      const token = agent.options.sdlcTurnToken;
      if (typeof token !== "string") throw new Error(`sdlcTurns: the ${String(agent.options.sdlcStep)} agent has no sdlcTurnToken`);
      const loaded = await deps.cfg(context.run.runId);
      if (!loaded.ok) throw new Error(`sdlcTurns: ${loaded.error}`);
      const guardian = agent.options.sdlcStep === "guardian";
      const limit = guardian ? loaded.value.budget.guardianTurns : loaded.value.budget.implementTurns;
      const handle = context.identity.handle;
      const key = handle === undefined ? undefined : JSON.stringify([context.run.runId, handle]);
      // no handle: this send's own; a guardian handle: reset at each send
      const count = (key === undefined || guardian ? undefined : counts.get(key)) ?? { turns: 0 };
      if (key !== undefined) counts.set(key, count);
      if (guardian) deps.contextTokens.open(token);
      const inner = agent.transport;
      // A typed literal, not `Object.create(inner)` (an `any` that would hide a lost `id`); pew calls only `id` and `createSession`.
      const wrapped: TurnTransport = {
        id: inner.id,
        createSession: async (prepared: unknown, tctx: unknown) => {
          const session = await inner.createSession(prepared, tctx);
          try {
            session.subscribe((event) => {
              if (guardian && event.type === "message_end") {
                const tokens = requestContext(event);
                if (tokens !== undefined) deps.contextTokens.update(token, tokens);
              }
              if (event.type === "turn_end") count.turns += 1;
              else if (event.type === "turn_start" && count.turns >= limit) {
                deps.budgetMarks.set(token, limit);
                void session.abort().catch(() => undefined); // as pew aborts; the stop shows as pew's RESULT_INVALID, not here
              }
            });
          } catch (err) {
            await Promise.resolve(session.dispose()).catch(() => undefined); // pew never sees this session: nothing else frees it
            throw err;
          }
          return session;
        },
      };
      agent.transport = wrapped;
    },
  };
}

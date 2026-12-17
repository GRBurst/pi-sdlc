// The pew setup hook `sdlcTurns` (spec §5.3, U14; docs/runtime-facts.md "Turn budget"): an implement or fix
// agent gets `budget.implementTurns` turns per handle. The hook wraps the transport, counts the child
// session's `turn_end` and, from the limit on, aborts at every `turn_start` (one abort only makes pew ask for
// the result, and the agent completes); pew then rejects the send with `RESULT_INVALID`, and the mark set here
// under the send's `sdlcTurnToken` lets the interpreter tell a budget stop from an invalid result.
// Scope: pi's local transport events (`turn_start`, `turn_end`); Herdr and other transports use other event names
// and get no budget. Counts live in memory of one process: a restart forgets them.
// Adapter: no pew import; the shapes below are the structural part of pew's `AgentSetupHook` this hook touches.
import type { LoadResult } from "./config-io.ts";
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
  /** The config, read per send of an implement or fix agent (M2.9: `() => loadConfig(io)`). */
  cfg: () => Promise<LoadResult>;
}

const BUDGETED: ReadonlySet<unknown> = new Set(["implement", "fix"]);

export function makeTurnBudgetHook(deps: TurnBudgetDeps): TurnBudgetHook {
  // Per [runId, handle]: pew's handle id has no run id in it and repeats in a later run of the same function.
  // A handle-less agent (a fix) counts per attempt: a provider retry of it starts at 0 (bounded by pew's retries).
  const counts = new Map<string, { turns: number }>();
  return {
    async setup(agent, context) {
      if (!BUDGETED.has(agent.options.sdlcStep)) return;
      const token = agent.options.sdlcTurnToken;
      if (typeof token !== "string") throw new Error(`sdlcTurns: the ${String(agent.options.sdlcStep)} agent has no sdlcTurnToken`);
      const loaded = await deps.cfg();
      if (!loaded.ok) throw new Error(`sdlcTurns: ${loaded.error}`);
      const limit = loaded.value.budget.implementTurns;
      const handle = context.identity.handle;
      const key = handle === undefined ? undefined : JSON.stringify([context.run.runId, handle]);
      const count = (key === undefined ? undefined : counts.get(key)) ?? { turns: 0 }; // no handle: this send's own
      if (key !== undefined) counts.set(key, count);
      const inner = agent.transport;
      // A typed literal, not `Object.create(inner)` (an `any` that would hide a lost `id`); pew calls only `id` and `createSession`.
      const wrapped: TurnTransport = {
        id: inner.id,
      createSession: async (prepared: unknown, tctx: unknown) => {
          const session = await inner.createSession(prepared, tctx);
          try {
            session.subscribe((event) => {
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

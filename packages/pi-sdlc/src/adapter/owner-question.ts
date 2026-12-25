// Asks the owner about a run that this build cannot continue (`core/cannot-continue.ts`; amendment A5), in a dialog of pi and never by a
// checkpoint: pew would keep a checkpoint's answer in the run's journal, and the version that began the run counts what is there.
// pi hands its UI to the handlers of its events, not to a workflow function, so `activate` passes on the context of `session_start`.
// pi loads the extension again for every session it opens; a run of another session than that context's is not asked about in it.
// pi keeps the dialogs that are open at once apart, so two runs may ask at the same time.
// Adapter: no pi or pew import; `SessionContext` is the structural part of pi's `ExtensionContext` it touches (pi 1.10.0).
import { END, KEEP } from "../core/cannot-continue.ts";
import type { Question } from "../core/cannot-continue.ts";
import { cancelled } from "./effect-record.ts";

export interface SessionContext {
  /** False in pi's print and JSON modes. */
  readonly hasUI: boolean;
  readonly ui: { select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> };
  readonly sessionManager: { getSessionId(): string };
}

/** What the question needs of the workflow function's context. `log` shows a line of the run; pew keeps it with the run's state, not in
 * its journal. */
export interface AskingRun {
  readonly run: { readonly sessionId: string; readonly signal?: AbortSignal };
  log(message: string): void;
}

/** One per `activate`. */
export function makeOwnerQuestion() {
  let session: SessionContext | undefined;
  let tell: () => void = () => undefined;
  const told = new Promise<void>((done) => (tell = done));

  /** Whether the owner answers "End it". */
  async function isEnded({ run }: AskingRun, { dialog }: Question): Promise<boolean> {
    await told; // pew may resume a run before pi has called our handler
    if (run.signal?.aborted || session?.hasUI !== true || session.sessionManager.getSessionId() !== run.sessionId) return false;
    return (await session.ui.select(dialog, [KEEP, END], { signal: run.signal })) === END;
  }

  return {
    /** pi's `session_start`. */
    started(ctx: SessionContext): void {
      session = ctx;
      tell();
    },

    /** Resolves when the owner ends the run. Kept, it waits, and rejects with `CANCELLED` when the run is stopped, as pi's end does. */
    async end(ctx: AskingRun, question: Question): Promise<void> {
      const { signal } = ctx.run;
      const stopped = new Promise<never>((_, reject) => {
        const stop = (): void => reject(cancelled());
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
      const ended = await Promise.race([stopped, isEnded(ctx, question).catch(() => false)]);
      if (ended && signal?.aborted !== true) return;
      if (signal?.aborted !== true) ctx.log(question.waiting);
      await stopped;
    },
  };
}

export type OwnerQuestion = ReturnType<typeof makeOwnerQuestion>;

// Esc, quitting pi and leaving the session keep a run resumable. All of them abort the call that a run is attached to, and pew makes the
// run `stopped` then, for good; so does "Abort workflow" in its dialog after a provider error. What a crash leaves is `interrupted` at the
// next start, and pew offers it. So this sets such a run back to that at once, and says in the transcript how to go on with it. It is the
// one place that writes pew's state.
// Which stop it was, pew's event says: the code `CANCELLED` for an aborted run, `stopped` for Stop in `/workflow`, which is final
// (6.4.0 `host.ts:878,1437`). It is sent once the state is stored.
// pew's lock of a run is a lane inside its own `RunStore` object (`store.ts:52`), which another object does not share. So this writes
// only when nothing of the stop is left for pew to write, which its last fields show.
// Another pew may do all of this differently. Whatever is not as here means that nothing is written, and the run stays stopped.
// Adapter: no pew or pi import; `Store` is the structural part of pew's `RunStore` it touches.
import { ended, over, waits } from "../core/stopped-run.ts";
import type { RunStoreClass, RunStoreLike } from "./usage.ts";

/** pew's event on `pi.events` (`types.ts:21,82`). */
export const RUN_STATE_EVENT = "workflow:run-state-changed";

/** How long the end of the call may wait for pew: at most READS - 1 times. */
const READS = 11;
const INTERVAL_MS = 100;

export interface QuitDeps {
  RunStore: RunStoreClass;
  /** This session's runs of the workflow and their slugs (`workflow.ts` fills it). */
  runs: ReadonlyMap<string, string>;
  /** Puts a message into the transcript, for the owner and for the model's next request; it starts no turn. */
  tell(text: string): void;
  sleep(ms: number): Promise<void>;
}

interface Store extends RunStoreLike {
  updateState(update: (run: unknown) => unknown): Promise<unknown>;
}

/** The state of a delivery whose run has not ended, by its mode. */
const MODES: ReadonlyMap<unknown, string> = new Map([["foreground", "attached"], ["background", "pending"]]);

type Fields = Record<string, unknown>;
const isObj = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** What an aborted run leaves when pew has written all of it: the state, then the error, then the delivery; a shell that was cut counts
 * until its end is written. The delivery is `foreground` for a run that hangs on a call. */
function isCut(run: unknown): run is Fields & { delivery: Fields } {
  if (!isObj(run) || run.state !== "stopped" || run.activeShells !== undefined) return false;
  const { error, delivery } = run;
  return isObj(error) && error.code === "CANCELLED" && isObj(delivery) && MODES.has(delivery.mode) && delivery.state === "delivered";
}

/** The same run as a crash leaves it. */
function interrupted(run: unknown): Fields {
  if (!isCut(run)) throw new Error("the run has changed");
  const { error: _error, failedAt: _failedAt, ...rest } = run;
  return { ...rest, state: "interrupted", delivery: { ...run.delivery, state: MODES.get(run.delivery.mode) } };
}

interface Call {
  hasEnded: boolean;
}

/** One per `activate`: the listener for pew's event, and what pi's events wait for. Neither throws or rejects: what fails leaves the run as
 * pew has it, and pi goes on or ends as it would have. */
export function makeQuit({ RunStore, runs, tell, sleep }: QuitDeps) {
  /** The runs that are being set back. */
  const jobs = new Map<Call, Promise<void>>();
  const ignore = (): void => undefined;

  function say(text: string): void {
    try {
      tell(text);
    } catch {
      // pi has given the session up
    }
  }

  async function setBack(store: Store, call: Call): Promise<void> {
    for (let late = 0; !isCut(await store.loadStatus()); ) {
      if (call.hasEnded && ++late === READS) throw new Error("pew's state does not show the stop");
      await sleep(INTERVAL_MS);
    }
    await store.updateState(interrupted);
  }

  return {
    stateChanged(event: unknown): void {
      if (!isObj(event) || event.state !== "stopped") return;
      const { runId, cwd, sessionId, reason } = event;
      const slug = typeof runId === "string" ? runs.get(runId) : undefined;
      if (typeof runId !== "string" || slug === undefined || typeof cwd !== "string" || typeof sessionId !== "string") return;
      const run = { slug, runId };
      if (reason === "stopped") say(ended(run));
      if (reason !== "CANCELLED") return;
      // Between Ctrl-C twice and its exit pi has given the terminal back, for a second or more on a busy machine, and has no listener for
      // SIGINT: a further Ctrl-C would end it at once, with the run `stopped` for good. So SIGINT does nothing until the run is set back.
      if (jobs.size === 0) process.on("SIGINT", ignore);
      const call: Call = { hasEnded: false };
      const job = (async () => setBack(new RunStore(cwd, sessionId, runId) as Store, call))().then(() => waits(run), () => over(run)).then((text) => {
        jobs.delete(call);
        if (jobs.size === 0) process.off("SIGINT", ignore);
        say(text);
      });
      jobs.set(call, job);
    },

    /** Resolves once every run is dealt with, and the transcript has the word of it. pi waits for it before the model's next request, and
     * before it ends or leaves the session. */
    async callEnded(): Promise<void> {
      for (const call of jobs.keys()) call.hasEnded = true;
      await Promise.all(jobs.values());
    },
  };
}

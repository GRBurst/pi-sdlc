// Esc, quitting pi and leaving the session keep a run resumable. All of them abort the call that a run is attached to, and pew makes the
// run `stopped` then, for good; so does "Abort workflow" in its dialog after a provider error. What a crash leaves is `interrupted` at the
// next start, and pew offers it. So this sets such a run back to that at once, and says in the transcript how to go on with it. It is the
// one place that writes pew's state.
// Which stop it was, pew's event says: the code `CANCELLED` for an aborted run, `stopped` for Stop in `/workflow`, which is final
// (6.4.0 `host.ts:878,1437`). It is sent once the state is stored.
// pew's lock of a run is a lane inside its own `RunStore` object (`store.ts:52`), which another object does not share. So this writes
// only when nothing of the stop is left for pew to write, which its last fields show.
// A run is `stopped` before all of its work has ended: pew's git that makes a worktree hears of no stop (`store.ts:679-705`). A resume in the
// same process would make that worktree a second time, and the run would fail. So pi, when it goes on without this session, waits for it.
// Another pew may do all of this differently. Whatever is not as here means that nothing is written, and the run stays stopped.
// Adapter: no pew or pi import; `Store` is the structural part of pew's `RunStore` it touches.
import { LAUNCH_NAME } from "../core/launch.ts";
import { slugify } from "../core/plan.ts";
import { ended, notBegun, over, waits } from "../core/stopped-run.ts";
import type { StoppedRun } from "../core/stopped-run.ts";
import { cancelled } from "./effect-record.ts";
import type { LaunchStore } from "./launch-store.ts";
import type { RunStoreClass, RunStoreLike } from "./usage.ts";

/** pew's event on `pi.events` (`types.ts:21,82`). */
export const RUN_STATE_EVENT = "workflow:run-state-changed";

/** How long the end of the call may wait for pew: at most READS - 1 times. */
const READS = 11;
const INTERVAL_MS = 100;
/** How often `leave` looks at most, so ten minutes: pew's own limit for one command that sets a worktree up (`io.ts:73`). Its git has none. */
const LOOKS = 6_000;
/** The look at which the owner is told why it takes long. */
const TELLS_AT = 10;
const WAITS_FOR_GIT = "pi-sdlc waits until git has made a worktree of the run. Then pi goes on.";

export interface QuitDeps {
  RunStore: RunStoreClass;
  /** This session's runs of the workflow and their slugs (`workflow.ts` fills it). */
  runs: ReadonlyMap<string, string>;
  launches: Pick<LaunchStore, "discard">;
  /** Puts a message into the transcript, for the owner and for the model's next request; it starts no turn. */
  tell(text: string): void;
  sleep(ms: number): Promise<void>;
}

interface Store extends RunStoreLike {
  load(): Promise<{ snapshot: { args: { nonce: string; slug: string } } }>;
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

/** An effect of a run that is at work. */
interface Work {
  readonly runId: string;
  readonly signal?: AbortSignal;
  /** pew was asked for a worktree that it may have to make. The run asks for nothing else meanwhile. */
  opens: boolean;
}

/** One per `activate`: the listener for pew's event, and what pi's events wait for. Neither throws or rejects: what fails leaves the run as
 * pew has it, and pi goes on or ends as it would have. */
export function makeQuit({ RunStore, runs, launches, tell, sleep }: QuitDeps) {
  /** The runs that are being set back. */
  const jobs = new Map<Call, Promise<void>>();
  const work = new Set<Work>();
  const paused = new Set<string>();
  let isLeaving = false;
  const ignore = (): void => undefined;

  function say(text: string, to = tell): void {
    try {
      to(text);
    } catch {
      // pi has given the session up
    }
  }

  /** Whether it ends without anybody's help. Not the work of a run that nobody has stopped, which may take hours: pew's handler of the
   * session's end comes after ours and stops it. Only the making of a worktree ends by itself, but in a paused run it has not begun. */
  const isEnding = ({ runId, signal, opens }: Work): boolean => signal?.aborted === true || (opens && !paused.has(runId));

  /** Awaited before a worktree is made. None is begun once pi leaves: pew's stop would come in the middle of it. */
  async function opening(w: Work): Promise<void> {
    if (isLeaving) {
      await new Promise<void>((done) => (w.signal?.aborted ? done() : w.signal?.addEventListener("abort", () => done(), { once: true })));
      throw cancelled();
    }
    w.opens = true;
  }

  async function setBack(store: Store, call: Call): Promise<void> {
    for (let late = 0; !isCut(await store.loadStatus()); ) {
      if (call.hasEnded && ++late === READS) throw new Error("pew's state does not show the stop");
      await sleep(INTERVAL_MS);
    }
    await store.updateState(interrupted);
  }

  /** Deals with a run that was cancelled; resolves with the word for it. `slug` is unknown when the workflow function was not called for it.
   * It never was then: pew cancels only the call that launched a run (6.4.0 `host.ts:1437`), so this is no resumed one. Nobody may start it
   * by its launch any more. */
  async function cancel(store: Store, call: Call, { slug, runId }: StoppedRun): Promise<string> {
    if (slug === undefined) {
      const { args } = (await store.load()).snapshot;
      launches.discard(args.nonce);
      return notBegun({ slug: slugify(args.slug), runId });
    }
    await setBack(store, call);
    return waits({ slug, runId });
  }

  return {
    stateChanged(event: unknown): void {
      if (!isObj(event) || event.workflowName !== LAUNCH_NAME) return;
      const { runId, cwd, sessionId, state, reason } = event;
      if (typeof runId !== "string" || typeof cwd !== "string" || typeof sessionId !== "string") return;
      if (state === "paused") paused.add(runId);
      else paused.delete(runId);
      if (state !== "stopped") return;
      const run = { slug: runs.get(runId), runId };
      if (reason === "stopped") say(ended(run));
      if (reason !== "CANCELLED") return;
      // Between Ctrl-C twice and its exit pi has given the terminal back, for a second or more on a busy machine, and has no listener for
      // SIGINT: a further Ctrl-C would end it at once, with the run `stopped` for good. So SIGINT does nothing until the run is set back.
      if (jobs.size === 0) process.on("SIGINT", ignore);
      const call: Call = { hasEnded: false };
      const job = (async () => cancel(new RunStore(cwd, sessionId, runId) as Store, call, run))().catch(() => over(run)).then((text) => {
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

    /** Runs an effect of a run. It awaits `opening` before pew makes a worktree for it. */
    async during<T>({ runId, signal }: Pick<Work, "runId" | "signal">, effect: (opening: () => Promise<void>) => Promise<T>): Promise<T> {
      const w: Work = { runId, signal, opens: false };
      work.add(w);
      try {
        return await effect(() => opening(w));
      } finally {
        work.delete(w);
      }
    },

    /** pi leaves the session and goes on. Resolves once no work is left that a resume in this process would meet. */
    async leave(notify: (text: string) => void): Promise<void> {
      isLeaving = true;
      for (let look = 0; look < LOOKS && [...work].some(isEnding); look++) {
        if (look === TELLS_AT) say(WAITS_FOR_GIT, notify);
        await sleep(INTERVAL_MS);
      }
    },
  };
}

export type Quit = ReturnType<typeof makeQuit>;

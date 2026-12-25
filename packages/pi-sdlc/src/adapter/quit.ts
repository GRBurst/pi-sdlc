// Quitting pi leaves a run resumable. pi aborts the call that a run is attached to, and only then tells the extensions
// (`session_shutdown`), so pew has made the run `stopped` by then, for good, as after Esc. What a crash leaves is `interrupted` at
// the next start, and pew offers it. This takes the `stopped` of a quit back to that. It is the one place that writes pew's state.
// Which stop it was, pew's event says: the code `CANCELLED` for an aborted call, `stopped` for Stop in `/workflow`
// (6.4.0 `host.ts:878,1437`). It is sent once the state is stored. A quit follows its abort at once, Esc is older: 10 s decide.
// pew's lock of a run is a lane inside its own `RunStore` object (`store.ts:52`), which another object does not share. So this writes
// only when nothing of the stop is left for pew to write, which its last fields show; pi waits for the call to end before the event.
// Another pew may do all of this differently. Whatever is not as here means that nothing is written, and the run stays stopped.
// Adapter: no pew or pi import; `Store` is the structural part of pew's `RunStore` it touches.
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunStoreClass, RunStoreLike } from "./usage.ts";

/** pew's event on `pi.events` (`types.ts:21,82`). */
export const RUN_STATE_EVENT = "workflow:run-state-changed";

/** The ends of a session that abort its call. A `reload` does not: pi refuses it while a call runs. */
const LEAVES = new Set<unknown>(["quit", "new", "resume", "fork"]);
const FRESH_MS = 10_000;
/** How long pi's end may wait for pew: at most READS - 1 times. */
const READS = 11;
const INTERVAL_MS = 100;

export interface QuitDeps {
  RunStore: RunStoreClass;
  /** This session's runs of the workflow (`workflow.ts` fills it). */
  runs: ReadonlySet<string>;
  sleep(ms: number): Promise<void>;
  /** The wall clock: a machine that was asleep has aged an Esc. */
  now?(): number;
}

interface Store extends RunStoreLike {
  readonly directory?: unknown;
  updateState?(update: (run: unknown) => unknown): Promise<unknown>;
  loadSummary?(): Promise<unknown>;
}
interface Stopped {
  readonly cwd: string;
  readonly sessionId: string;
  readonly at: number;
}

type Fields = Record<string, unknown>;
const isObj = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** What an aborted foreground call leaves when pew has written all of it: the state, then the error, then the delivery; a shell that
 * was cut counts until its end is written. */
function isCut(run: unknown): run is Fields & { delivery: Fields } {
  if (!isObj(run) || run.state !== "stopped" || run.activeShells !== undefined) return false;
  const { error, delivery } = run;
  return isObj(error) && error.code === "CANCELLED" && isObj(delivery) && delivery.mode === "foreground" && delivery.state === "delivered";
}

/** The same run as a crash leaves it. */
function interrupted(run: unknown): Fields {
  if (!isCut(run)) throw new Error("the run has changed");
  const { error: _error, failedAt: _failedAt, ...rest } = run;
  return { ...rest, state: "interrupted", delivery: { ...run.delivery, state: "attached" } };
}

/** pew keeps the first end time of its summary for good (`store.ts:33`), so the resumed run would seem to have ended at the quit. */
async function forgetEnd(store: Store): Promise<void> {
  const summary = await store.loadSummary?.(); // waits for the summary that pew writes after the state
  if (!isObj(summary) || summary.terminalAt === undefined || typeof store.directory !== "string") return;
  const { terminalAt: _terminalAt, ...rest } = summary;
  const file = join(store.directory, "summary.json");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`; // the name of pew's own, which its cleanup knows (`io.ts:41`)
  try {
    await writeFile(temporary, `${JSON.stringify(rest)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** One per `activate`: the listener for pew's event and the handler of pi's `session_shutdown`. */
export function makeQuit({ RunStore, runs, sleep, now = Date.now }: QuitDeps) {
  const stopped = new Map<string, Stopped>();

  function stateChanged(event: unknown): void {
    if (!isObj(event) || event.state !== "stopped" || event.reason !== "CANCELLED") return;
    const { runId, cwd, sessionId } = event;
    if (typeof runId !== "string" || !runs.has(runId) || typeof cwd !== "string" || typeof sessionId !== "string") return;
    stopped.set(runId, { cwd, sessionId, at: now() });
  }

  async function takeBack(runId: string, { cwd, sessionId }: Stopped): Promise<void> {
    const store: Store = new RunStore(cwd, sessionId, runId);
    for (let read = 1; !isCut(await store.loadStatus()); read++) {
      if (read === READS) return;
      await sleep(INTERVAL_MS);
    }
    if (typeof store.updateState !== "function") return;
    await store.updateState(interrupted);
    await forgetEnd(store);
  }

  /** Never rejects: what fails leaves the run as pew has it, and pi ends as it would have. */
  async function shutdown({ reason }: { readonly reason?: unknown }): Promise<void> {
    if (!LEAVES.has(reason)) return;
    const fresh = [...stopped].filter(([, { at }]) => now() - at < FRESH_MS);
    await Promise.allSettled(fresh.map(([runId, run]) => takeBack(runId, run)));
  }

  return { stateChanged, shutdown };
}

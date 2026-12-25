// The parallel wave runner (Package 2A spec §3.3): one `runWave` effect → one `ctx.parallel`, each branch a machine of its own
// in one worktree of its own, its effects strictly one after the other. pew numbers a branch's entries by their order at the
// structural path `wave-<index>/<branch id>`, so a resumed run finds them whatever the timing between the branches.
// A branch may ask for little (`breach`); one that breaks a rule, throws or cannot have its worktree ends as a `failed` outcome
// and its siblings run on: pew's `parallel` throws every result away when one task throws or answers no JSON. The exceptions end
// every branch: a stopped run, known by its signal or, just before that aborts, by a `CANCELLED`, and a run that cannot go on from
// its record (`RecordError`). Then the branches throw, and so does the wave. After a `RecordError` pew's `parallel` waits for the
// siblings: an effect of theirs that has begun, a paid turn too, ends first and is recorded; the next one does not start.
// After a resume nothing new runs in any branch before every branch has taken over what its record holds: a step that differs from its
// recorded one then stops the wave before it has added an entry, and the run's own configuration can still go on with it.
// Adapter: no pew import; `WaveContext` is the structural part of pew's function context it touches (6.4.0).
import { WAVE_ALLOWED_EFFECT_KINDS } from "../core/types.ts";
import type {
  Effect, EffectResult, RunWaveEffect, WaveAllowedEffect, WaveBranchFinish, WaveBranchOutcome, WaveBranchSpec, WaveBranchStep, WaveJsonValue, WaveRunResult, WaveWorktreeInfo,
} from "../core/types.ts";
import { RecordError } from "./effect-record.ts";
import { failure } from "./interpreter.ts";
import type { PewContext } from "./interpreter.ts";
import type { Perform } from "./run-effects.ts";
import type { WorktreeRef } from "./workflow.ts";

export interface WaveContext {
  readonly run: PewContext["run"];
  parallel(name: string, tasks: Record<string, () => Promise<WaveBranchOutcome>>): Promise<Record<string, WaveBranchOutcome>>;
}

/** What the run loop lends the wave: all of it is the run's own, shared with the effects outside the wave. */
export interface WaveDeps {
  readonly ctx: WaveContext;
  readonly perform: Perform;
  /** The run's worktrees by name, as their `openWorktree` was answered. */
  readonly opened: ReadonlyMap<string, WorktreeRef>;
}

const isBlank = (s: string): boolean => s.trim() === "";
const repeated = (names: readonly string[]): string | undefined => names.find((name, i) => names.indexOf(name) !== i);

/** Why the wave may not start, or null. */
function invalid({ waveIndex, branches }: RunWaveEffect): string | null {
  if (!Number.isSafeInteger(waveIndex) || waveIndex < 0) return `the wave index ${String(waveIndex)} is not an integer from 0`;
  if (branches.length === 0) return "the wave has no branches";
  if (branches.some((b) => isBlank(b.id))) return "a branch has a blank id";
  const nameless = branches.find((b) => isBlank(b.worktree));
  if (nameless !== undefined) return `branch ${nameless.id} has a blank worktree`;
  const id = repeated(branches.map((b) => b.id));
  if (id !== undefined) return `two branches have the id ${id}`;
  const worktree = repeated(branches.map((b) => b.worktree.trim())); // pew trims: "w" and "w " are one worktree
  if (worktree !== undefined) return `two branches have the worktree ${worktree}`;
  return null;
}

const isAllowed = (e: Effect): e is WaveAllowedEffect => (WAVE_ALLOWED_EFFECT_KINDS as readonly string[]).includes(e.kind);

/** Whether a branch may use `session`: none, or a name of its own, `<branch id>-…`. pew allows a handle that is created and used
 * inside one branch; the guardian's (`guardian-g<n>`) are the run's, whatever the branch is called. */
export function isAllowedBranchSession(branchId: string, session: string | null): boolean {
  if (session === null) return true;
  const prefix = `${branchId}-`;
  return session.trim() === session && session.length > prefix.length && session.startsWith(prefix) && !/^guardian-g\d+$/.test(session);
}

/** The one branch of `ids` a session belongs to: `a-b-a0` has the prefix of `a` and of `a-b`, and is the longest id's. Judged by the
 * ids alone: refusing whichever branch comes second would depend on the timing, and a replay's differs. */
const ownerOf = (session: string, ids: readonly string[]): string | undefined =>
  ids.filter((id) => isAllowedBranchSession(id, session)).sort((a, b) => b.length - a.length)[0];

/** The firewall: why the branch `id` in `worktree` may not ask for `e`, or null. `ids` are all the wave's. */
function breach(e: WaveAllowedEffect, { id, worktree, ids }: { readonly id: string; readonly worktree: string; readonly ids: readonly string[] }): string | null {
  if (e.kind === "evidence") return null;
  if (e.kind === "agent" && e.session !== null) {
    const has = `agent ${e.label} has the session "${e.session}"`;
    const owner = ownerOf(e.session, ids);
    if (owner === undefined) return `${has}: a session of the branch ${id} is "${id}-" and at least one more character, without spaces around it, and never guardian-g<n>`;
    if (owner !== id) return `${has}: it belongs to the branch ${owner}`;
  }
  if (e.kind === "writeFiles" && e.target !== "worktree") return `writeFiles to ${e.target}: a branch writes only into its worktree`;
  if (e.worktree?.trim() !== worktree) return `${e.kind} in ${e.worktree === null ? "no worktree" : `the worktree ${e.worktree}`}: the branch's is ${worktree}`;
  return null;
}

/** pew's `jsonValue` (`utils.ts:32`), which decides whether `ctx.parallel` accepts a task's result. */
function isJson(value: unknown, above: ReadonlySet<object> = new Set()): value is WaveJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || above.has(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key === "symbol")) return false;
  const items: unknown[] = Array.isArray(value) ? Array.from(value) : keys.map((key) => Reflect.get(value, key)); // `from`: a hole is an undefined
  const path = new Set(above).add(value);
  return items.every((item) => isJson(item, path));
}

const isCancelled = (r: EffectResult): boolean => !r.ok && r.code === "CANCELLED";

/** What a branch shares with its wave. */
interface Shared {
  /** The ids of all branches, its own among them. */
  readonly ids: readonly string[];
  /** Hears of the session of every agent, of one without a session the label. */
  usesLabel(label: string): void;
  /** The first `CANCELLED` or `RecordError` a branch met. It is kept beside the call because pew's `parallel` makes an
   * `INTERNAL_ERROR` of every error that is not its own, and the siblings see it here at once. */
  readonly cancellation: { first?: unknown };
  /** The branch `id` has come to the end of its record. Resolves when every branch has. */
  replayed(id: string): Promise<void>;
}

/** `Shared.replayed` of a wave of `ids`. */
function makeGate(ids: readonly string[]): Shared["replayed"] {
  const replaying = new Set(ids);
  let open: () => void = () => undefined;
  const opened = new Promise<void>((done) => (open = done));
  return (id) => {
    replaying.delete(id);
    if (replaying.size === 0) open();
    return opened;
  };
}

/** Runs one branch to its end. Rejects only when the run was stopped or cannot go on: with an effect's `CANCELLED` or
 * `RecordError`, or with an error with that code thrown by the machine itself. */
async function runBranch(branch: WaveBranchSpec, { ctx, perform, opened }: WaveDeps, { ids, usesLabel, cancellation, replayed }: Shared): Promise<WaveBranchOutcome> {
  const { signal } = ctx.run;
  const { id } = branch;
  const name = branch.worktree.trim();
  let worktree: WaveWorktreeInfo | null = null; // set by the first effect in it, for the rest of the branch

  const failed = (code: string, message: string): WaveBranchOutcome => ({ id, status: "failed", code, message, payload: null, worktree });

  function finished(finish: WaveBranchFinish): WaveBranchOutcome {
    const outcome = { ...finish, id, worktree };
    if (isJson(outcome)) return outcome;
    const said = finish.status === "failed" ? `failed (${finish.code}: ${finish.message})` : finish.status;
    return failed("RESULT_INVALID", `the branch ended as ${said}, but its outcome is no JSON`);
  }

  /** Throws once the run is stopped or the wave cancelled: a branch asks for nothing more. */
  function throwIfStopped(): void {
    signal?.throwIfAborted();
    if (cancellation.first !== undefined) throw cancellation.first;
  }

  /** `e` as this branch may ask for it: in its worktree, an agent with its priority. */
  function own(e: WaveAllowedEffect): WaveAllowedEffect {
    if (e.kind === "evidence") return e;
    if (e.kind === "agent") return { ...e, worktree: name, priority: e.priority ?? branch.priority };
    return { ...e, worktree: name };
  }

  /** Before the first new step, and every later one. */
  async function ready(): Promise<void> {
    await replayed(id);
    throwIfStopped();
  }

  /** Runs the machine to its end. The signal alone does not tell of a stop: pew marks the run stopped before it aborts the signal
   * (`host.ts:878-879`), and an effect in between rejects with `CANCELLED` already. A sibling that waits for a lane by then may
   * still reach pew, but asks for nothing after it. */
  async function drive(): Promise<WaveBranchOutcome> {
    throwIfStopped();
    let step = branch.start();
    while (!step.done) {
      const e = step.effect;
      if (!isAllowed(e)) return failed("INVALID_WAVE_EFFECT", `a branch may not ask for ${e.kind}`);
      const why = breach(e, { id, worktree: name, ids });
      if (why !== null) return failed("INVALID_WAVE_EFFECT", why);
      if (e.kind !== "evidence" && e.kind !== "openWorktree" && !opened.has(name)) return failed("WORKTREE_NOT_OPENED", `the worktree ${name} was not opened by this run: no openWorktree answered it`);
      if (e.kind === "agent") usesLabel(e.session ?? e.label);
      const result = await perform(own(e), ready);
      throwIfStopped();
      if (e.kind === "openWorktree" && !result.ok) return failed(result.code, result.message);
      const ref = opened.get(name);
      if (e.kind !== "evidence" && ref !== undefined) worktree = { id, name, ...ref };
      step = branch.advance(step.state, result);
    }
    return finished(step.outcome);
  }

  try {
    return await drive();
  } catch (err) {
    if (isCancelled(failure(err)) || err instanceof RecordError) throw (cancellation.first ??= err); // the first one is what every branch throws
    if (signal?.aborted) throw err;
    return failed("BRANCH_THROWN", err instanceof Error ? err.message : String(err));
  } finally {
    void replayed(id);
  }
}

/** The answer to a `runWave`: a `WaveRunResult`, or a failure when the wave could not run at all. Rejects only when the run was
 * stopped or with the first `CANCELLED` or `RecordError` of a branch, also one that its machine threw. To be called outside every
 * worktree scope. */
export async function executeWave(e: RunWaveEffect, deps: WaveDeps): Promise<EffectResult> {
  const why = invalid(e);
  if (why !== null) return { ok: false, code: "INVALID_WAVE", message: why };
  const { ctx } = deps;
  const branches = [...e.branches].sort((a, b) => (a.id < b.id ? -1 : 1)); // code units, not localeCompare: same order everywhere

  const ids = branches.map((b) => b.id);
  const usersOf = new Map<string, Set<string>>(); // agent session, else label → the ids of the branches that used it
  const uses = (id: string) => (label: string): void => void usersOf.set(label, (usersOf.get(label) ?? new Set()).add(id));
  const cancellation: Shared["cancellation"] = {};
  const replayed = makeGate(ids);
  const tasks = Object.fromEntries(branches.map((b) => [b.id, () => runBranch(b, deps, { ids, usesLabel: uses(b.id), cancellation, replayed })]));
  let results: Record<string, WaveBranchOutcome>;
  try {
    results = await ctx.parallel(`wave-${String(e.waveIndex)}`, tasks);
  } catch (err) {
    if (cancellation.first !== undefined) throw cancellation.first;
    const failed = failure(err);
    if (ctx.run.signal?.aborted || isCancelled(failed)) throw err;
    return failed;
  }

  // The turn token of an agent is its session, else its label (`interpreter.ts`): two branches with one token take each other's budget marks.
  // Judged after the wave and against both: refusing whichever comes second would depend on the timing, and a replay's differs.
  const shared = [...usersOf].filter(([, users]) => users.size > 1).sort(([a], [b]) => (a < b ? -1 : 1));
  const outcomes = branches.map(({ id }): WaveBranchOutcome => {
    const clash = shared.find(([, users]) => users.has(id));
    if (clash === undefined) return results[id];
    const [label, users] = clash;
    return { id, status: "failed", code: "INVALID_WAVE_EFFECT", message: `the agent label or session ${label} is used by the branches ${[...users].sort().join(", ")}`, payload: null, worktree: results[id].worktree };
  });
  const value: WaveRunResult = { waveIndex: e.waveIndex, outcomes };
  return { ok: true, value };
}

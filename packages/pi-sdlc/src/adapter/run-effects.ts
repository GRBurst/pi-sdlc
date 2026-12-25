// How a run gets the outcome of an effect: from its record (`effect-record.ts`), where an earlier life of the run has left it, else
// live, in the worktree it names. The run loop asks here and so do the branches of a wave.
// A replay touches nothing, so a resumed run needs no worktree, branch or file that has gone since. A live effect that names a
// worktree enters it for itself, only when an `openWorktree` of this run was answered for it (pew would make any other), and only at
// the path of that answer.
// Adapter: no pew import; `EffectContext` is the structural part of pew's function context it touches (6.4.0).
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PEW_BRANCH_ROOT } from "../core/phase-finalize.ts";
import type { EffectResult } from "../core/types.ts";
import { RecordError, stepOf } from "./effect-record.ts";
import type { EffectContext, EffectRecord, Invoker, RecordedEffect } from "./effect-record.ts";
import { failure } from "./interpreter.ts";
import type { Interpreter } from "./interpreter.ts";
import type { WorktreeRef } from "./workflow.ts";

/** The outcome of an effect. Rejects with `CANCELLED` when the run was stopped, with a `RecordError` when it cannot go on. `ready` is
 * awaited before an effect that the record does not hold; when it rejects, the effect does not run. */
export type Perform = (e: RecordedEffect, ready?: () => Promise<void>) => Promise<EffectResult>;

const worktreeFailed = (message: string): EffectResult => ({ ok: false, code: "WORKTREE_FAILED", message });

/** A git that was killed leaves its index.lock or HEAD.lock, and every later git in that worktree refuses to work. Only the locks of the
 * worktree itself go: its git directory, which the file `.git` names, is nobody else's. In the owner's checkout `.git` is a directory,
 * and a lock in the common one may be the owner's own git at work; that, and what cannot be removed, is left to the next git, which says so. */
export async function removeLocks(worktree: string): Promise<void> {
  const pointer = await readFile(join(worktree, ".git"), "utf8").catch(() => "");
  const gitDir = /^gitdir: (.+)$/m.exec(pointer)?.[1];
  if (gitDir === undefined) return;
  for (const lock of ["index.lock", "HEAD.lock"]) await rm(join(resolve(worktree, gitDir), lock), { force: true }).catch(() => undefined);
}

export interface RunEffects {
  readonly record: EffectRecord;
  readonly interpreter: Interpreter;
  /** The run's worktrees by name, as their `openWorktree` was answered; filled here. */
  readonly opened: Map<string, WorktreeRef>;
}

/** One per run. */
export function makePerform(ctx: Invoker & { log(message: string): void }, { record, interpreter, opened }: RunEffects): Perform {
  const left = new Set<string>(); // the worktrees of an earlier life of the run that this one has not used yet
  const failedSend = new Map<string, string>(); // session → the send on it that failed
  const checkpoints = new Set<string>(); // the names asked so far
  let taken = 0; // the outcomes the record gave before the first new step
  let isLive = false;

  /** A run that goes on from its record says so, once, when it comes to its first new step. */
  function begin(e: RecordedEffect): void {
    if (!isLive && taken > 0) ctx.log(`resumed: ${taken} recorded steps are taken over, the first new one is ${stepOf(e)}`);
    isLive = true;
  }

  /** pew's answer, if its branch is this run's (U6: `pi-extensible-workflows/<runId>/<16 hex>`): finalize removes a worktree with its
   * recorded branch, so a branch outside the run's namespace is refused here, where the runId is known. A refused worktree exists on
   * disk but is named only in this message: the core would remove it. */
  const prefix = `${PEW_BRANCH_ROOT}/${ctx.run.runId}/`;
  const openAnswer = (name: string, { path, branch }: WorktreeRef): EffectResult =>
    branch.startsWith(prefix) && branch !== prefix
      ? { ok: true, value: { path, branch } }
      : worktreeFailed(`worktree ${name} at ${path} is on ${branch}, not a branch under ${prefix}`);

  async function live(e: RecordedEffect, inner: EffectContext): Promise<EffectResult> {
    if (e.kind === "runWave") return { ok: true, value: null }; // its entry names its slices; their work is their branches'
    const name = "worktree" in e ? e.worktree : null;
    if (name === null) return interpreter.run(e, inner);
    const known = opened.get(name);
    if (known === undefined && e.kind !== "openWorktree") return worktreeFailed(`the worktree ${name} was not opened by this run: no openWorktree answered it`);

    async function inside(ref: WorktreeRef): Promise<EffectResult> {
      if (ctx.run.signal?.aborted === true) return { ok: false, code: "CANCELLED", message: "Workflow cancelled" }; // entering took time
      if (known !== undefined && known.path !== ref.path) return worktreeFailed(`the worktree ${String(name)} is at ${ref.path}, it was opened at ${known.path}`);
      if (e.kind === "openWorktree") return openAnswer(e.worktree, ref);
      if (left.delete(String(name))) await removeLocks(ref.path);
      return interpreter.run(e, inner);
    }
    let outcome: Promise<EffectResult> | undefined;
    try {
      await inner.withWorktree(name, async (ref) => {
        outcome = inside(ref);
        await outcome;
        return null;
      });
    } catch (err) {
      if (outcome !== undefined) throw err;
      return failure(err); // it could not be entered: the effect fails
    }
    return outcome ?? worktreeFailed(`withWorktree(${name}) returned without entering its callback`);
  }

  /** What the core never asks, because a resume could not answer it rightly. */
  function refuse(e: RecordedEffect): void {
    // pew keeps an answer by the checkpoint's name and counts only what this process asked: an old Yes would answer the new question
    if (e.kind === "checkpoint" && checkpoints.has(e.name)) throw new RecordError(`programming error: the ${stepOf(e)} is asked twice in a run`);
    // pew keeps no turn that failed, so a resume could not bring the session to where this send would find it
    const failed = e.kind === "agent" && e.session !== null ? failedSend.get(e.session) : undefined;
    if (failed !== undefined) throw new RecordError(`programming error: ${stepOf(e)} would go on in the session of ${failed}, which failed`);
  }

  return async (e, ready) => {
    refuse(e);
    if (e.kind === "checkpoint") checkpoints.add(e.name);
    const { outcome, replayed } = await record.ask(ctx, e, async (inner) => {
      await ready?.();
      begin(e);
      return live(e, inner);
    });
    if (replayed) {
      taken++;
      interpreter.replayed(e);
    }
    if (e.kind === "agent" && e.session !== null && !outcome.ok) failedSend.set(e.session, stepOf(e));
    if (e.kind === "openWorktree" && outcome.ok) {
      opened.set(e.worktree, outcome.value as WorktreeRef);
      if (replayed) left.add(e.worktree);
    }
    return outcome;
  };
}

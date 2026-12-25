// The record of a run's effects: every effect is one entry of pew's journal, a failure too. pew alone cannot carry a run over a stop:
// it stores no agent call that failed, and it answers a shell by its position, not by its command, so that after a resume one failed
// turn that succeeds now would give every later question the answer to another one.
// `sdlcEffect` is a registered function, which the workflow function calls by pew's `invoke`: pew stores what it returns, `{key,
// outcome}`, and answers with that on a resume without running it (`host-runtime.ts:341-355,428-430`). The key names the effect. A
// recorded outcome whose key is not the asked one never reaches the core.
// A gap stays: pew enters an agent's, a shell's or a checkpoint's answer by its position, without a key, some milliseconds before the
// effect's own entry. After a stop between the two the effect runs again and pew gives it that answer, also when the configuration was
// changed and the effect at this position is another one now.
// A call's input is JSON and the effect is not, so it carries a ticket for the job that waits here.
// Adapter: no pew import; `EffectContext` is the structural part of pew's function context an effect runs in (6.4.0).
import { createHash } from "node:crypto";
import type { Effect, EffectResult } from "../core/types.ts";
import { failure } from "./interpreter.ts";
import type { PewContext } from "./interpreter.ts";
import type { WorktreeRef } from "./workflow.ts";

export const EFFECT_FUNCTION = "sdlcEffect";

/** `phase` alone stays outside: pew needs the call each time. */
export type RecordedEffect = Exclude<Effect, { kind: "phase" }>;

/** The context pew gives the invoked function. Its agents and shells are counted from 1, so what pew has stored of an effect that
 * was cut is found again. Only a session's calls belong to the workflow function's own: a handle dies with its invocation. */
export interface EffectContext extends PewContext {
  withWorktree(name: string, callback: (ref: WorktreeRef) => Promise<null>): Promise<unknown>;
}

/** The workflow function's context, as far as the record uses it. */
export interface Invoker extends Pick<PewContext, "run"> {
  invoke(name: string, input: { readonly ticket: string }, label?: string): Promise<unknown>;
}

type Part = string | number | null | readonly string[];
/** An effect by name: its kind, then what the step is and where it runs. */
export type EffectKey = readonly [kind: string, ...rest: Part[]];

export interface Answer {
  readonly outcome: EffectResult;
  /** Answered from the record: nothing ran. */
  readonly replayed: boolean;
}

/** Runs an effect that the record does not hold. */
export type Live = (ctx: EffectContext) => Promise<EffectResult>;

/** The run cannot go on with its record. No outcome for the core: it ends every branch of a wave, then the run. */
export class RecordError extends Error {}

/** The record's next entry is another step's than the one asked for: the configuration or the build changed, and the owner decides. */
export class OtherStep extends RecordError {
  /** Names both steps. */
  readonly differs: string;
  constructor(differs: string) {
    super(`the run cannot go on from its record: ${differs}; the configuration or the build changed since the run began`);
    this.differs = differs;
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const subjectOf = ({ subject }: { readonly subject?: string }): string[] => (subject === undefined ? [] : [sha256(subject)]);

/** What must be the same for a recorded outcome to answer `e`. Not in it, so that a run may go on after a change of them: timeouts,
 * models, prompts, guides, and contents that follow from recorded outcomes. Where a setting decides what an outcome was given for, the
 * core says so in the effect's `subject`. */
export function keyOf(e: RecordedEffect): EffectKey {
  switch (e.kind) {
    case "shell":
      return ["shell", e.label, e.worktree, sha256(e.bare)];
    case "agent":
      return ["agent", e.label, e.step, e.session, e.worktree, e.schema, ...subjectOf(e)];
    case "checkpoint":
      return ["checkpoint", e.name, sha256(JSON.stringify([e.prompt, e.context]))];
    case "writeFiles":
      return ["writeFiles", e.target, e.worktree, Object.keys(e.files), ...subjectOf(e)];
    case "evidence":
      return ["evidence", e.label];
    case "openWorktree":
      return ["openWorktree", e.worktree];
    case "usage":
      return ["usage"];
    case "runWave":
      return ["runWave", e.waveIndex, e.branches.map((b) => b.id)];
    default:
      return e satisfies never;
  }
}

/** An effect in a message. */
export const stepOf = (e: RecordedEffect): string => nameOf(keyOf(e));

function nameOf([kind, first, ...rest]: EffectKey): string {
  const names = rest.filter((part) => Array.isArray(part)).flat();
  return [kind, ...(first === undefined ? [] : [String(first)]), ...(names.length === 0 ? [] : [`(${names.join(", ")})`])].join(" ");
}

function mismatch(recorded: EffectKey, asked: EffectKey): OtherStep {
  const [was, is] = [nameOf(recorded), nameOf(asked)];
  const now = was === is ? "asks for the same step with another command, text or place" : `asks for ${is}`;
  return new OtherStep(`the record has ${was} where the run now ${now}`);
}

interface Entry {
  readonly key: EffectKey;
  readonly outcome: EffectResult;
  /** The outcome is a killed shell's and no answer: the next entry is the same effect again. */
  readonly again?: true;
}

/** A shell that a signal ended has no exit code, or 143 when it ended the command's wrapper (commands.ts traps it). */
function wasKilled(e: RecordedEffect, r: EffectResult): boolean {
  if (e.kind !== "shell" || !r.ok) return false;
  const exitCode = (r.value as { exitCode?: unknown } | null)?.exitCode;
  return exitCode === null || exitCode === 143;
}

export const cancelled = (message = "Workflow cancelled"): Error => Object.assign(new Error(message), { code: "CANCELLED" });

const INPUT = { type: "object", additionalProperties: false, required: ["ticket"], properties: { ticket: { type: "string" } } };
const OUTPUT = {
  type: "object", additionalProperties: false, required: ["key", "outcome"],
  properties: { key: { type: "array", minItems: 1 }, outcome: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } }, again: { type: "boolean" } },
};

/** One per `activate`: the function to register and the way to ask through it. */
export function makeEffectRecord() {
  const jobs = new Map<string, { readonly key: EffectKey; readonly live: Live; readonly undecided: (r: EffectResult) => boolean }>();
  let tickets = 0;

  /** Rejects with `CANCELLED`, and pew stores nothing, when the effect was cancelled or failed after the run's signal had aborted:
   * the stop is no failure of the step. */
  async function run(input: { readonly ticket?: unknown }, ctx: EffectContext): Promise<Entry> {
    const job = jobs.get(String(input.ticket));
    if (job === undefined) throw new Error(`${EFFECT_FUNCTION} runs only inside sdlcHybrid`);
    const outcome = await job.live(ctx);
    if (!outcome.ok && outcome.code === "CANCELLED") throw cancelled(outcome.message);
    if (!outcome.ok && ctx.run.signal?.aborted === true) throw cancelled();
    return { key: job.key, outcome, ...(job.undecided(outcome) ? { again: true } : {}) };
  }

  /** The recorded outcome of `e`, else the one `live` gives, recorded. Rejects with `CANCELLED` when the run was stopped, with a
   * `RecordError` when the entry is another effect's or could not be stored.
   * A machine that shuts down may end a shell before pew hears of it, and pew has then stored that end. So a killed shell is asked
   * again, as the next entry, by this process or the next one. Only when it is killed twice in one process, with no stop, was it the
   * command itself. On a replay the entries alone decide. */
  async function ask(ctx: Invoker, e: RecordedEffect, live: Live): Promise<Answer> {
    const stopped = (): boolean => ctx.run.signal?.aborted === true;
    let killed = false; // in this process
    for (;;) {
      const { entry, ran } = await entryOf(ctx, e, live, (r) => wasKilled(e, r) && (!killed || stopped()));
      if (entry.again !== true) return { outcome: entry.outcome, replayed: !ran };
      if (ran && stopped()) throw cancelled();
      killed ||= ran;
    }
  }

  async function entryOf(ctx: Invoker, e: RecordedEffect, live: Live, undecided: (r: EffectResult) => boolean): Promise<{ entry: Entry; ran: boolean }> {
    const key = keyOf(e);
    const ticket = String(++tickets);
    let ran = false;
    jobs.set(ticket, { key, live: (inner) => ((ran = true), live(inner)), undecided });
    try {
      const entry = (await ctx.invoke(EFFECT_FUNCTION, { ticket }, "label" in e ? e.label : stepOf(e))) as Entry;
      if (JSON.stringify(entry.key) !== JSON.stringify(key)) throw mismatch(entry.key, key);
      return { entry, ran };
    } catch (err) {
      const why = failure(err);
      if (err instanceof RecordError || why.ok || why.code === "CANCELLED") throw err;
      throw new RecordError(`the step ${stepOf(e)} could not be recorded: ${why.code}: ${why.message}`, { cause: err });
    } finally {
      jobs.delete(ticket);
    }
  }

  return { fn: { description: "Internal to sdlcHybrid: runs one step of a run and records it.", input: INPUT, output: OUTPUT, run }, ask };
}

export type EffectRecord = ReturnType<typeof makeEffectRecord>;

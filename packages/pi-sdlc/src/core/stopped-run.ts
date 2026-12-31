// A run that was stopped while it worked, by Esc or by Stop in `/workflow` (0.6, stop.md part A): what the transcript says of it, to the owner
// and to the main model, whose tool result has only pew's word that the run was cancelled.
// Pure: no node, pi or pew imports.
import { short } from "./cannot-continue.ts";

export interface StoppedRun {
  /** Made by `slugify`; absent when this pi has not worked on the run. */
  readonly slug?: string | undefined;
  readonly runId: string;
}

const named = ({ slug, runId }: StoppedRun): string => `The run ${slug === undefined ? short(runId) : `${slug} (${short(runId)})`}`;

/** The ways are those that work: until pi has loaded the session again, pew does not know the run any more. A clone of the session has
 * this text too, but not the run. */
export const waits = (run: StoppedRun): string =>
  `${named(run)} waits. It is not over, and what it has finished is kept. ` +
  "To go on, type /reload in the session in which it was started, or start pi again there, and choose Resume. " +
  "To end it, choose Skip there, then Stop in /workflow. Before that, neither Resume nor Stop works in /workflow.\n\n" +
  "For the model: Do not start the run again, do not do its work, and leave its worktrees and branches alone, unless the owner asks for it. " +
  'Until its session is loaded again, the tool workflow_stop answers "stopped" but does not end it.';

export const ended = (run: StoppedRun): string => `${named(run)} has ended.`;

/** Stopped before the workflow function was called. */
export const notBegun = (run: StoppedRun): string =>
  `${named(run)} was stopped before it began. Nothing was done, and it cannot be resumed. To start it again, type /sdlc-hybrid with the task.`;

export const over = (run: StoppedRun): string => `${named(run)} is over and cannot be resumed. Next time use /workflow → Pause, or quit pi.`;

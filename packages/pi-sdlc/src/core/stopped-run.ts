// A run that was stopped while it worked, by Esc or by Stop in `/workflow` (0.6, stop.md part A): what the transcript says of it, to the owner
// and to the main model, whose tool result has only pew's word that the run was cancelled.
// Pure: no node, pi or pew imports.
import { short } from "./cannot-continue.ts";

export interface StoppedRun {
  /** Made by `slugify`. */
  readonly slug: string;
  readonly runId: string;
}

const named = ({ slug, runId }: StoppedRun): string => `The run ${slug} (${short(runId)})`;

/** The ways are those that work: until pi has loaded the session again, pew does not know the run any more. */
export const waits = (run: StoppedRun): string =>
  `${named(run)} waits. It is not over, and what it has finished is kept. ` +
  "To go on, type /reload, or start pi again in this session, and choose Resume. " +
  "To end it, choose Skip there, then Stop in /workflow. Before that, neither Resume nor Stop works in /workflow.\n\n" +
  "For the model: Do not start the run again, do not do its work, and leave its worktrees and branches alone, unless the owner asks for it.";

export const ended = (run: StoppedRun): string => `${named(run)} has ended.`;

export const over = (run: StoppedRun): string => `${named(run)} is over and cannot be resumed. Next time use /workflow → Pause, or quit pi.`;

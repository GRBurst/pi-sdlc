// A run that this build cannot continue (follow-ups 0.5, resume.md D3; amendment A5): another version of pi-sdlc began it, the
// configuration cannot be used, or a step differs from the one its record has. What its owner is asked, what the run's log says while it waits, and what its result says once
// the owner has ended it. No text promises a branch: another version's record is not read, and git may refuse one.
// Pure: no node, pi or pew imports.
import { clip } from "./decode.ts";
import { PEW_BRANCH_ROOT } from "./phase-finalize.ts";
import { partialBranchName } from "./plan.ts";
import { oneLine } from "./text.ts";

/** The answers, the default first. Any end of the dialog but the second one keeps the run. */
export const KEEP = "Keep it: it waits, nothing is changed, and you are asked again when it is resumed";
export const END = "End it: it ends as failed and cannot be resumed";

export interface Question {
  /** One fact a line. */
  readonly dialog: string;
  /** For the run's log. */
  readonly waiting: string;
  /** The message of the result. */
  readonly ended: string;
}

interface Run {
  readonly slug: string;
  readonly runId: string;
}

/** The accepted slices of a run by the subjects of their commits, as in the README. */
export const branchesOf = (runId: string): string => `git branch --list '${PEW_BRANCH_ROOT}/${runId}/*' --format='%(refname:short) %(contents:subject)'`;

interface Parts {
  readonly begun: string;
  readonly installed: string;
  readonly why: readonly string[];
  /** What the owner does before the run is resumed. */
  readonly before: string;
  /** What ending the run does, and what its result says of it. */
  readonly end?: { readonly does: string; readonly did?: string };
}

function question({ slug, runId }: Run, { begun, installed, why, before, end }: Parts): Question {
  const facts = [`pi-sdlc cannot continue the run ${slug} (${runId}).`, `It was begun by pi-sdlc ${begun}.`, `pi-sdlc ${installed} is installed.`, ...why];
  const finish = `To finish it: keep it, quit pi, ${before}, start pi in this session again and resume the run.`;
  const slices = `The slices that it has accepted are commits on its own branches, which this command lists: ${branchesOf(runId)}`;
  return {
    dialog: [...facts, finish, slices, ...(end === undefined ? [] : [end.does])].join("\n"),
    waiting: [...facts, finish, "Until then it waits: nothing runs in it and its record stays as it is.", slices].join(" "),
    ended: [...facts, ...(end?.did === undefined ? [] : [end.did]), slices].join(" "),
  };
}

/** `begun`: null for 0.4 or older, which wrote no version. */
export const otherVersion = ({ begun, installed, ...run }: Run & { readonly begun: string | null; readonly installed: string }): Question =>
  question(run, {
    begun: begun ?? "0.4 or older",
    installed,
    why: ["Only the version that began a run can go on with it, because another one may take other steps."],
    before: `install ${begun === null ? "the pi-sdlc that began it" : `pi-sdlc ${begun}`}`,
  });

/** `error` names the file. The prefix of the partial branch is in the configuration, so a branch that an earlier life of the run has
 * made is looked for by the rest of its name. */
export const noConfig = ({ version, error, ...run }: Run & { readonly version: string; readonly error: string }): Question => {
  const look = `already, this command lists it: git branch --list '${partialBranchName("*", run.slug)}'`;
  return question(run, {
    begun: version,
    installed: version,
    why: [`The configuration cannot be used: ${clip(oneLine(error))}.`],
    before: "repair that file",
    end: { does: `Ending it makes no partial branch. If it has one ${look}`, did: `Its end made no partial branch. If it had one ${look}` },
  });
};

export interface OtherStep extends Run {
  readonly version: string;
  /** The recorded step and the one the run asks for. */
  readonly differs: string;
  /** The slices the run had accepted when it came to the step: its record may hold more, which nobody has read. */
  readonly accepted: readonly string[];
  /** Where they go when the run is ended. */
  readonly branch: string;
}

export function otherStep({ version, differs, accepted, branch, ...run }: OtherStep): Question {
  const slices = `the slices accepted before this step (${accepted.join(", ")})`;
  return question(run, {
    begun: version,
    installed: version,
    why: [`${clip(oneLine(differs.charAt(0).toUpperCase() + differs.slice(1)))}.`, "The configuration or the build changed since the run began."],
    before: "restore the configuration and the build that it began with",
    end: accepted.length === 0
      ? { does: "No slice was accepted before this step, so ending the run makes no partial branch." }
      : { does: `If you end it, ${slices} also go on the branch ${branch}.`, did: `The partial branch, if this result names one, holds ${slices}.` },
  });
}

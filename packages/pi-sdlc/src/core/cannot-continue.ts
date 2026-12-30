// A run that this build cannot continue (follow-ups 0.5, resume.md D3; amendment A5): another version of pi-sdlc began it, the
// configuration cannot be used, or a step differs from the one its record has. What its owner is asked, what the run's log says while it
// waits, and what its result says once the owner has ended it. Nobody has looked where its accepted slices are: the texts name the places,
// the one that holds most of them first, and one command that shows which of them there are.
// Pure: no node, pi or pew imports.
import { clip } from "./decode.ts";
import { PEW_BRANCH_ROOT } from "./phase-finalize.ts";
import { featureBranch, partialBranchName } from "./plan.ts";
import { oneLine } from "./text.ts";

/** The answers, the default first. Any end of the dialog but the second one keeps the run. */
export const KEEP = "Keep it: it waits, nothing is changed, and you can resume it after a restart of pi";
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
  /** Made by `slugify`: it stands in a command. */
  readonly slug: string;
  readonly runId: string;
}

/** Enough of pew's run id, a UUID, to tell a run's branches. The commands have to fit the 78 columns that pi's dialog has in a terminal of
 * 80: where it breaks a line, a paste runs two commands. */
export const short = (runId: string): string => runId.slice(0, 8);

/** Lists the feature branch, the partial branch and the run's own ones, under whatever prefix. */
export const whereCommand = ({ slug, runId }: Run): string => `git branch -lv '*/${slug}*' '*/${short(runId)}*'`;

/** Two lines that make a branch where all slices are that the run has accepted, from its own branches alone: at the last commit of the run
 * as a whole (a merge, the cleanup), else at that of the last slice, for before the first merge each slice starts on the one before it.
 * Without a slice git refuses the empty name. */
export function ownBranch(runId: string): { readonly name: string; readonly commands: readonly [string, string] } {
  const name = `my-${short(runId)}`;
  return {
    name,
    commands: [
      `own() { git rev-list -1 -E --branches='*/${short(runId)}*' --grep="$1" --not HEAD; }`,
      `git branch ${name} "$(own '^sdlc[(][^/]*[)]' | grep . || own '^sdlc[(]')"`,
    ],
  };
}

interface Parts {
  readonly begun: string;
  readonly installed: string;
  readonly why: readonly string[];
  /** What the owner does before the run is resumed. */
  readonly before: string;
  /** What ending the run does to its branches, and what its result says of that. */
  readonly end?: { readonly does: string; readonly did: string };
  /** Going on may fail even so: when, and the slices are to be on a branch of the owner's own first. */
  readonly risk?: string;
}

const NO_CHANGE = { does: "Ending it changes no branch.", did: "Its end changed no branch." };

function question(run: Run, { begun, installed, why, before, end = NO_CHANGE, risk }: Parts): Question {
  const { slug, runId } = run;
  const facts = [`pi-sdlc cannot continue the run ${slug} (${runId}).`, `It was begun by pi-sdlc ${begun}.`, `pi-sdlc ${installed} is installed.`, ...why];
  const go = `quit pi, ${before}, start pi in this session again and resume the run.`;
  const finish = risk === undefined
    ? [`To finish it: keep it, ${go}`]
    : [risk, `To finish it: first make a branch of your own from its accepted slices (below), then keep the run, ${go}`];
  const command = whereCommand(run);
  const lists = "the branches that can hold its accepted slices";
  const first =
    `Look first at the feature branch, which ends in /${slug}: the run makes it last, from all its slices. ` +
    `If it is not there, look at the partial branch, which ends in /${partialBranchName("", slug)}, then at the run's own, ${PEW_BRANCH_ROOT}/${short(runId)}….`;
  const { name, commands } = ownBranch(runId);
  const own =
    `If the feature branch is not there, these two lines make a branch of your own, ${name}, that holds the slices accepted so far, and amid parallel slices maybe one that is committed but not accepted yet. ` +
    "Run them where the run was started, on the branch it was started on:";
  const lines = [`This lists ${lists}:`, command, first, ...(risk === undefined ? [] : [own, ...commands])];
  const line = [`\`${command}\` lists ${lists}. ${first}`, ...(risk === undefined ? [] : [`${own} \`${commands.join("; ")}\`.`])];
  return {
    dialog: [...facts, ...finish, ...lines, end.does].join("\n"),
    waiting: [...facts, ...finish, "Until then it waits: nothing runs in it and its record stays as it is.", ...line].join(" "),
    ended: [...facts, ...line, end.did].join(" "),
  };
}

/** `begun`: null for 0.4 or older, which wrote no version. */
export const otherVersion = ({ begun, installed, ...run }: Run & { readonly begun: string | null; readonly installed: string }): Question =>
  question(run, {
    begun: begun ?? "0.4 or older",
    installed,
    why: ["Only the version that began a run can go on with it, because another one may take other steps."],
    before: `install ${begun === null ? "the pi-sdlc that began it" : `pi-sdlc ${begun}`}`,
    // it keeps no turn that failed and enters every worktree again (resume.md C1, C2)
    ...(begun !== null ? {} : { risk: "That version may fail to finish it, too: if an agent turn had failed before, or if the run was stopped while finalize removed worktrees." }),
  });

/** `error` names the file. */
export const noConfig = ({ version, error, ...run }: Run & { readonly version: string; readonly error: string }): Question =>
  question(run, {
    begun: version,
    installed: version,
    why: [`The configuration cannot be used: ${clip(oneLine(error))}.`],
    before: "repair that file",
  });

export interface OtherStep extends Run {
  readonly version: string;
  /** The recorded step and the one the run asks for. */
  readonly differs: string;
  /** The slices the run had accepted when it came to the step: its record may hold more, which nobody has read. */
  readonly accepted: readonly string[];
  /** Of the branches. */
  readonly prefix: string;
}

export function otherStep({ version, differs, accepted, prefix, ...run }: OtherStep): Question {
  const slices = `the slices accepted before this step (${accepted.join(", ")})`;
  return question(run, {
    begun: version,
    installed: version,
    why: [`${clip(oneLine(differs.charAt(0).toUpperCase() + differs.slice(1)))}.`, "The configuration or the build changed since the run began."],
    before: "restore the configuration and the build that it began with",
    end: accepted.length === 0
      ? { does: "No slice was accepted before this step, so ending it changes no branch.", did: "No slice was accepted before this step, so its end changed no branch." }
      : {
        does: `Ending it brings ${slices} to the partial branch ${partialBranchName(prefix, run.slug)}, unless it or the feature branch ${featureBranch(prefix, run.slug)} holds them; the result names the one that does, or has a warning. Another branch of that list may hold more.`,
        did: `The feature or partial branch that this result names, if any, holds ${slices}, and may hold later ones. Another branch of that list may hold more.`,
      },
  });
}

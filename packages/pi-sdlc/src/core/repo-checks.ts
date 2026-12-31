// The repository's own checks, named in the committed `.pi-sdlc/checks.json`: `suiteCheck`, run at launch before any model is
// called, and `finalCheck`, run once at the end of the run. A strict parser, the texts the owner reads, and what the run
// makes of the verdicts. Pure.
import { q } from "./commands.ts";
import { clip } from "./decode.ts";
import { commandProblem } from "./plan.ts";
import { ANSI, checkTail } from "./signature.ts";
import { oneLine, rawLines, utf8Bytes } from "./text.ts";
import type { LaunchSuite, TddPlan } from "./types.ts";

/** The file's path in the repository, and the prefix every parse error carries. */
export const CHECKS_PATH = ".pi-sdlc/checks.json";
/** How much of a red check's output the owner is shown. */
const SHOWN_OUTPUT_BYTES = 1024;
/** How much of the final check's output the run's message shows (the message has a bigger share than a dialog). */
const FINAL_SHOWN_OUTPUT_BYTES = 4096;
/** The longest command in a line of text (pi-web refuses a dialog text over 1000 characters). */
const SHOWN_COMMAND_BYTES = 300;
const SHOWN_KEY_BYTES = 100;
const SHOWN_PATH_BYTES = 200;
/** How much of a command one dialog shows, with the text around it (see above). */
const CONSENT_PART_CHARS = 600;
/** The longest file content a result's message offers to copy: a cut one is no file. */
const READY_FILE_BYTES = 2048;

/** What the file said: `finalCheck` is there only when the file names one. */
export type ChecksFile = { ok: true; suiteCheck: string; finalCheck?: string } | { ok: false; errors: string[] };

const KEYS: ReadonlySet<string> = new Set(["version", "suiteCheck", "finalCheck"]);
const line = (path: string, message: string): string => `${CHECKS_PATH}: ${path}: ${message}`;

/** The rule both commands follow: a text that is not blank and that `sh -c` runs as it stands. */
function checkProblem(v: unknown): string | null {
  return typeof v !== "string" || v.trim() === "" ? "must be a command (a text that is not blank)" : commandProblem(v);
}

/** Parses `.pi-sdlc/checks.json` strictly. The command is kept as written. */
export function parseChecksFile(text: string): ChecksFile {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, errors: [line("(root)", "not JSON")] };
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { ok: false, errors: [line("(root)", "must be an object")] };
  const { version, suiteCheck, finalCheck } = doc as Record<string, unknown>;
  const errors = Object.keys(doc).filter((key) => !KEYS.has(key)).map((key) => line(clip(oneLine(key), SHOWN_KEY_BYTES), "unknown key"));
  if (version === undefined) errors.push(line("version", "missing"));
  else if (version !== 1) errors.push(line("version", "must be 1"));
  const suiteProblem = suiteCheck === undefined ? "missing" : checkProblem(suiteCheck);
  if (suiteProblem !== null) errors.push(line("suiteCheck", suiteProblem));
  const finalProblem = finalCheck === undefined ? null : checkProblem(finalCheck);
  if (finalProblem !== null) errors.push(line("finalCheck", finalProblem));
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, suiteCheck: suiteCheck as string, ...(finalCheck === undefined ? {} : { finalCheck: finalCheck as string }) };
}

/** The content of a `.pi-sdlc/checks.json` that names `command`. */
export const checksFileText = (command: string): string => JSON.stringify({ version: 1, suiteCheck: command });

export const NO_CHECKS_HINT =
  "This repository names no check, so its checks run only after the plan. To run them first, " +
  `commit ${CHECKS_PATH}: ${checksFileText("<command>")}`;

/** A commit's id as a text shows it. */
export const shortId = (commit: string): string => commit.slice(0, 7);
export const shownCommand = (command: string): string => clip(oneLine(command), SHOWN_COMMAND_BYTES);

/** The whole command, in parts. Every character but plain ASCII stands as its code: it could be invisible, turn the text around, look
 * like another one or steer a terminal. */
function commandParts(command: string): string[] {
  const parts = [""];
  for (const c of command) {
    const shown = /[ -~]/.test(c) ? c : `<U+${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}>`;
    if (parts[parts.length - 1].length + shown.length > CONSENT_PART_CHARS) parts.push("");
    parts[parts.length - 1] += shown;
  }
  return parts;
}

/** The dialogs of one command of a project pi does not trust: one after the other, until the owner has seen the whole command.
 * `what` and `when` say which command it is and when it would run. */
function trustDialogs(what: string, when: string, command: string, head: string, repo: string): string[] {
  return commandParts(command).map((part, i, { length }) =>
    `pi does not trust this project. ${what} that its commit ${shortId(head)} names in ${CHECKS_PATH} ${when}, with your rights.\n` +
    `Repository: ${clip(oneLine(repo), SHOWN_PATH_BYTES)}\nCommand${length === 1 ? "" : `, part ${i + 1} of ${length}`}: ${part}`);
}

/** What the owner is asked where pi does not trust the project, before the repository's check runs. */
export const consentQuestions = (command: string, head: string, repo: string): string[] =>
  trustDialogs("The check", "would run now", command, head, repo);

/** What the owner is asked where pi does not trust the project, before the final check runs at the end of the run. */
export const finalConsentQuestions = (command: string, head: string, repo: string): string[] =>
  trustDialogs("The final check", "would run at the end of the run", command, head, repo);

const limit = (ms: number): string => (ms < 60_000 ? `${ms / 1000} s` : `${Number((ms / 60_000).toFixed(1))} min`);

export const checkingNotice = (command: string, head: string, ms: number): string =>
  `Checking the repository first: ${shownCommand(command)} at ${shortId(head)} (at most ${limit(ms)}). No model is called before it ends.`;

export const runningTitle = (command: string, escStops: boolean): string =>
  `The repository's check is running: ${shownCommand(command)}.${escStops ? " Esc stops it." : ""}`;

/** The footer's line. */
export function runningStatus(head: string, elapsedMs: number, ms: number): string {
  const s = Math.floor(elapsedMs / 1000);
  return `sdlc-hybrid: checking ${shortId(head)}, ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} of at most ${limit(ms)}`;
}

/** What a program printed, without what would steer a terminal; its lines and their indentation stay. */
export const plainOutput = (output: string): string => rawLines(output.replace(ANSI, "")).join("\n");

/** `output`: `plainOutput`. */
export const redNotice = (command: string, head: string, why: string, output: string): string =>
  `The repository's check is red at ${shortId(head)} (${why}): ${shownCommand(command)}\n` +
  (output === "" ? "It printed nothing." : checkTail(output, SHOWN_OUTPUT_BYTES));

export const redQuestion = (command: string, head: string, why: string): string =>
  `The repository's check is red at ${shortId(head)} (${why}): ${shownCommand(command)}. The end of its output is shown above. Start the run?`;

/** The final check's output: stdout, then stderr, in the check's own order. */
const finalOutput = (output: { stdout: string; stderr: string }): string =>
  [output.stdout, output.stderr].filter((t) => t.trim() !== "").join("\n");

/** What the owner reads when the run's final check is not green. `output` is null when the check could not run or its result is
 * no shell result: then there is no output to show. */
export function finalCheckProblem(command: string, why: string, output: { stdout: string; stderr: string } | null): string {
  const head = `the final check did not pass (${why}): ${shownCommand(command)}\nIt is not run at launch, so it may have been red before this run.`;
  if (output === null) return head;
  const shown = checkTail(plainOutput(finalOutput(output)), FINAL_SHOWN_OUTPUT_BYTES);
  return `${head}\n${shown === "" ? "It printed nothing." : `The end of its output:\n${shown}`}`;
}

/** For the check's worktree when git and pi-sdlc could not remove it, as with the read-only directories of Go's module cache. */
export const leftNotice = (tree: string, repo: string): string =>
  `the worktree of the repository's check could not be removed: ${tree}. To remove it: chmod -R u+w ${q(tree)} && rm -rf ${q(tree)} && git -C ${q(repo)} worktree prune`;

/** The plan with the suite check of the run: the repository's own when it was green at launch, none when it was red (no slice fails
 * because of an old error), else the planner's. */
export function withLaunchSuite(plan: TddPlan, suite: LaunchSuite | undefined): TddPlan {
  return suite === undefined ? plan : { ...plan, suiteCheck: suite.verdict === "green" ? suite.command : null };
}

export const suiteWarning = (suite: LaunchSuite | undefined): string | null =>
  suite?.verdict === "red" ? `The repository's check was red at launch and was not used in this run: ${shownCommand(suite.command)}` : null;

/** For a check that was red only after the plan, in a repository without the file; null when the file is too long to show whole. */
export function lateRedHint(command: string): string | null {
  const file = checksFileText(command);
  return utf8Bytes(file) > READY_FILE_BYTES ? null
    : `To run this check before anything is paid, commit ${CHECKS_PATH}: ${file} (look at the command first: a model wrote it)`;
}

const indented = (command: string): string => command.split("\n").map((l) => `  ${l}`).join("\n");
const redFacts = (command: string, output: string): string =>
  `The repository's own check was red at the launch commit, before this run changed anything:\n${indented(command)}\n` +
  `The end of its output is in ${output}. If the task repairs this, the slice that repairs it has this command as its check.`;

/** What the design is told; "" for nothing: a green check is no fact it needs. */
export const designSuiteNote = (suite: LaunchSuite | undefined): string =>
  suite?.verdict === "red" ? `${redFacts(suite.command, suite.output)} If not, say so in the assumptions.` : "";

export function planSuiteNote(suite: LaunchSuite | undefined): string {
  if (suite === undefined) return "";
  return suite.verdict === "red"
    ? `${redFacts(suite.command, suite.output)} \`suiteCheck\` is not read: this run has no suite check. Answer null.`
    : `\`suiteCheck\` is not read: the machine takes the repository's own check, which is green at the launch commit:\n${indented(suite.command)}\n` +
      "Answer null. What the plan needs beyond it goes into the `check` of a slice.";
}

export function reviewSuiteNote(suite: LaunchSuite | undefined): string {
  if (suite === undefined) return "";
  return suite.verdict === "red"
    ? "The repository's own check was red at launch, and the owner started the run all the same: so it has no suite check. The planner did " +
        `not decide that; report nothing about that. The command:\n${indented(suite.command)}\n` +
        "The planner was told: if the task repairs this, the slice that repairs it has this command as its check. That check is right, although " +
        "it runs more than the slice's own tests."
    : "The suite check is the repository's own, green at launch. The planner did not choose it; report nothing about it.";
}

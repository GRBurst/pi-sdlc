// The repository's own check, named in the committed `.pi-sdlc/checks.json` and run at launch, before any model is
// called: a strict parser and the texts the owner reads. Pure.
import { clip } from "./decode.ts";
import { commandProblem } from "./plan.ts";
import { ANSI, checkTail } from "./signature.ts";
import { oneLine, rawLines } from "./text.ts";

/** The file's path in the repository, and the prefix every parse error carries. */
export const CHECKS_PATH = ".pi-sdlc/checks.json";
/** How much of a red check's output the owner is shown. */
const SHOWN_OUTPUT_BYTES = 1024;
/** The longest command in a line of text (pi-web refuses a dialog text over 1000 characters). */
const SHOWN_COMMAND_BYTES = 300;
const SHOWN_KEY_BYTES = 100;

export type ChecksFile = { ok: true; suiteCheck: string } | { ok: false; errors: string[] };

const KEYS: ReadonlySet<string> = new Set(["version", "suiteCheck"]);
const line = (path: string, message: string): string => `${CHECKS_PATH}: ${path}: ${message}`;

function suiteCheckProblem(v: unknown): string | null {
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
  const { version, suiteCheck } = doc as Record<string, unknown>;
  const errors = Object.keys(doc).filter((key) => !KEYS.has(key)).map((key) => line(clip(oneLine(key), SHOWN_KEY_BYTES), "unknown key"));
  if (version === undefined) errors.push(line("version", "missing"));
  else if (version !== 1) errors.push(line("version", "must be 1"));
  const problem = suiteCheck === undefined ? "missing" : suiteCheckProblem(suiteCheck);
  if (problem !== null) errors.push(line("suiteCheck", problem));
  return errors.length > 0 ? { ok: false, errors } : { ok: true, suiteCheck: suiteCheck as string };
}

/** The content of a `.pi-sdlc/checks.json` that names `command`. */
export const checksFileText = (command: string): string => JSON.stringify({ version: 1, suiteCheck: command });

export const NO_CHECKS_HINT =
  "This repository names no check, so its checks run only after the plan. To run them first, " +
  `commit ${CHECKS_PATH}: ${checksFileText("<command>")}`;

/** A commit's id as a text shows it. */
export const shortId = (commit: string): string => commit.slice(0, 7);
export const shownCommand = (command: string): string => clip(oneLine(command), SHOWN_COMMAND_BYTES);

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

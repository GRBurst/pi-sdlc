// What the owner sees and answers while the repository's own check runs at launch (0.6, part A). pi stays alive while a command
// works, but shows nothing of it: so a dialog tells what runs and can stop it, and the terminal's footer counts the time.
// `quit` is aborted when pi ends or opens another session: every wait here ends with it, and the session is not touched after it
// (pi throws for a context it has replaced).
import { join } from "node:path";
import { checkingNotice, consentQuestions, finalConsentQuestions, leftNotice, redNotice, redQuestion, runningStatus, runningTitle } from "../core/repo-checks.ts";
import type { LaunchSuite } from "../core/types.ts";
import type { NotifyType } from "./command.ts";
import type { RunSuiteCheck, SuiteEnd, SuiteWork } from "./suite-check.ts";

/** The part of pi's `ExtensionCommandContext` the check's launch touches. */
export interface CheckContext {
  /** pi-web is an "rpc" client. */
  readonly mode: "tui" | "rpc" | "json" | "print";
  /** False in pi's print and JSON modes. */
  readonly hasUI: boolean;
  /** Absent in an older pi: then nothing says that the owner trusts the project. */
  isProjectTrusted?(): boolean;
  readonly ui: {
    notify(message: string, type?: NotifyType): void;
    /** `undefined`: closed without an answer, by the owner, by the client or by `signal`. */
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    setStatus(key: string, text: string | undefined): void;
  };
}

export interface CheckDeps {
  runSuite(work: SuiteWork, stop: AbortSignal): ReturnType<RunSuiteCheck>;
  /** Writes a file of the launch directory, for the owner alone. */
  writeOutput(path: string, text: string): Promise<void>;
}

/** The verdict for the call, or why no run starts: a failure (`error`) or the owner's wish. */
export type Checked = { ok: true; suite: LaunchSuite } | { ok: false; why: string; type: "error" | "info" };

const STATUS_KEY = "sdlc-check";
const KEEP = "Keep checking, close this dialog";
const STOP = "Stop the check, do not start";
const DO_NOT_START = "Do not start";
const START_ANYWAY = "Start anyway: the task repairs it";
const RUN_IT = "Run it";
const NEXT_PART = "Show the next part";

/** Nobody is told: pi has ended, or the session is another one. */
export const QUIT = { ok: false, why: "pi has ended", type: "info" } as const satisfies Checked;
const noRun = (why: string, type: "error" | "info"): Checked => ({ ok: false, why, type });

/** Asks before the commands of a project that pi does not trust run: the check's dialogs, then, when a final check is named, its own.
 * Null: they may. */
async function refusal(ctx: CheckContext, { command, head, repo }: SuiteWork, finalCheck: string | undefined, quit: AbortSignal): Promise<Checked | null> {
  if (ctx.isProjectTrusted?.() === true) return null;
  if (!ctx.hasUI) return noRun("pi does not trust this project, and there is no dialog here to ask whether the repository's check may run", "error");
  const ask = async (questions: string[], what: string): Promise<Checked | null> => {
    for (const [i, question] of questions.entries()) {
      const yes = i === questions.length - 1 ? RUN_IT : NEXT_PART;
      const answer = await ctx.ui.select(question, [DO_NOT_START, yes], { signal: quit });
      if (quit.aborted) return QUIT;
      if (answer !== yes) return noRun(`you did not let the repository's ${what} run`, "info");
    }
    return null;
  };
  const suite = await ask(consentQuestions(command, head, repo), "check");
  return suite ?? (finalCheck === undefined ? null : await ask(finalConsentQuestions(finalCheck, head, repo), "final check"));
}

/** The check, shown while it runs. */
async function runShown(deps: CheckDeps, ctx: CheckContext, work: SuiteWork, quit: AbortSignal): Promise<SuiteEnd> {
  const stop = new AbortController();
  const over = new AbortController();
  const inTerminal = ctx.mode === "tui";
  const begun = performance.now();
  const count = (): void => ctx.ui.setStatus(STATUS_KEY, runningStatus(work.head, performance.now() - begun, work.ms));
  const clock = inTerminal ? setInterval(() => !quit.aborted && count(), 1000).unref() : undefined;
  if (inTerminal) count();
  if (ctx.hasUI) {
    void ctx.ui.select(runningTitle(work.command, inTerminal), [KEEP, STOP], { signal: AbortSignal.any([over.signal, quit]) }).then(
      // a client may close a dialog by itself (pi-web does after 5 min): only the terminal's Esc is a stop
      (answer) => !over.signal.aborted && (answer === STOP || (answer === undefined && inTerminal)) && stop.abort(),
      () => undefined, // without its dialog the check still has its time limit
    );
  }
  try {
    return await deps.runSuite(work, AbortSignal.any([stop.signal, quit]));
  } finally {
    over.abort();
    clearInterval(clock);
    if (inTerminal && !quit.aborted) ctx.ui.setStatus(STATUS_KEY, undefined);
  }
}

export async function checkFirst(deps: CheckDeps, ctx: CheckContext, work: SuiteWork, quit: AbortSignal, finalCheck?: string): Promise<Checked> {
  const { command, head } = work;
  const refused = await refusal(ctx, work, finalCheck, quit);
  if (refused !== null) return refused;
  ctx.ui.notify(checkingNotice(command, head, work.ms), "info");
  const { outcome, left } = await runShown(deps, ctx, work, quit);
  if (quit.aborted) return QUIT;
  if (left !== null) ctx.ui.notify(leftNotice(left, work.repo), "warning");
  switch (outcome.kind) {
    case "green":
      return { ok: true, suite: { command, head, verdict: "green" } };
    case "stopped":
      return noRun("you stopped the repository's check", "info");
    case "error":
      return noRun(`the repository's check gave no verdict: ${outcome.why}`, "error");
    case "red": {
      ctx.ui.notify(redNotice(command, head, outcome.why, outcome.output), "error");
      const answer = ctx.hasUI ? await ctx.ui.select(redQuestion(command, head, outcome.why), [DO_NOT_START, START_ANYWAY], { signal: quit }) : undefined;
      if (quit.aborted) return QUIT;
      if (answer !== START_ANYWAY) return noRun("the repository's check is red", "info");
      const output = join(work.dir, "suite.txt");
      await deps.writeOutput(output, `${outcome.output}\n`);
      return { ok: true, suite: { command, head, verdict: "red", output } };
    }
  }
}

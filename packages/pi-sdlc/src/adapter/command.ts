// The `/sdlc-hybrid` command (spec §7, §15): the handler activates the read tools (P11), gathers the
// facts of P0–P14 with host code and judges them with the pure `evaluatePrechecks`; any failure is one
// error notification and nothing else (no message, no model turn, no launch dir). On success: (0)
// START_NOTICE and, at times, the tier audit's notice, (1) seed and nonce, (1b) the launch dir with the starting context, (2) the call,
// (3) recorded as pending (call.json), (4) one TUI-only launch line (an entry) and one launch message, both only while the session is still idle.
// A failing step after (0) is one error notification and no message; after (1b) it also removes the launch
// dir this call created and discards the nonce if it was recorded (M2.7 review H2, M1).
// A repository that names its check (P14) has it run between (1b) and (2): suite-launch.ts. Then START_NOTICE comes after it, and the
// prechecks run once more.
// Every git fact fails closed: an exit code other than the expected ones, a signal, a timeout or a spawn
// error fails its check, naming git's stderr (M2.7 review H1, L5).
// Adapter: no pew or typebox import; every I/O is injected (`exec` for git, `fetch`, `realpath`, the
// config read, `contextFacts`, `createLaunchDir`, `removeLaunchDir`, the launch store, `tierNotice`, `random`). `CommandPi`/`CommandContext` are the structural parts of pi's
// `ExtensionAPI` and `ExtensionCommandContext` it touches (pi 1.10.0, docs/extensions.md).
import { resolve } from "node:path";
import { batchWidth, launchConcurrency } from "../core/config.ts";
import type { SdlcConfig } from "../core/config.ts";
import { LAUNCH_ENTRY, START_NOTICE, buildLaunchCall, buildLaunchEntry, buildLaunchMessage } from "../core/launch.ts";
import type { LaunchParams } from "../core/launch.ts";
import { parseCommandArgs } from "../core/launch-args.ts";
import { featureBranchRef, partialBranchRef, slugify } from "../core/plan.ts";
import { LOCAL_HEALTH_TIMEOUT_MS, checksUnreadable, evaluatePrechecks, formatPrecheckFailure, taskError } from "../core/precheck.ts";
import type { BranchFact, ContextFileFact, GitFacts, PrecheckFacts, VersionFact } from "../core/precheck.ts";
import { CHECKS_PATH, NO_CHECKS_HINT, parseChecksFile, shortId } from "../core/repo-checks.ts";
import type { ChecksFile } from "../core/repo-checks.ts";
import { expandHome, loadConfig, message } from "./config-io.ts";
import type { IoDeps } from "./config-io.ts";
import { resolveContextPath } from "./launch-dir.ts";
import type { LaunchDirResult } from "./launch-dir.ts";
import type { LaunchStore } from "./launch-store.ts";
import { QUIT, checkFirst } from "./suite-launch.ts";
import type { CheckContext, CheckDeps, Checked } from "./suite-launch.ts";
import type { SuiteWork } from "./suite-check.ts";

export const COMMAND_NAME = "sdlc-hybrid";
export const COMMAND_DESCRIPTION =
  "Start the pi-sdlc hybrid workflow: /sdlc-hybrid [--tier low|standard|critical] [--context <path>]… [--] <task…>";
/** P11: the read tools every class-`read` child needs (runtime-facts U4, F-read). */
export const READ_TOOLS = ["grep", "find", "ls"] as const;
/** Every git call's bound, in ms (passed to `exec`): a hung git (fsmonitor, a network fs, a lock) ends
 * as `code: null`, and its fact fails closed. */
export const GIT_TIMEOUT_MS = 15_000;

export type NotifyType = "info" | "warning" | "error";

/** The part of pi's `ExtensionAPI` the command touches. */
export interface CommandPi {
  getAllTools(): ReadonlyArray<{ readonly name: string }>;
  getActiveTools(): string[];
  /** Ignores unknown and hidden tools (pi: extensions.md). */
  setActiveTools(names: string[]): void;
  /** The TUI-only launch line: an entry that is never sent to the model (pi: extensions.md). Synchronous in pi. */
  appendEntry(customType: string, data?: unknown): void;
  /** pi's returns void and never throws for a delivery error: it is fire-and-forget, and a message it cannot
   * deliver (a run already active, compaction, no model) ends as a pi extension error the handler never
   * sees. Hence the idle check right before it, with no await in between (M2.7 review H2). */
  sendUserMessage(content: string): void;
}

/** The part of pi's `ExtensionCommandContext` the command touches. */
export interface CommandContext extends CheckContext {
  readonly cwd: string;
  isIdle(): boolean;
  waitForIdle(): Promise<void>;
}

/** A finished process: `code` is its exit code, `null` when a signal or the timeout ended it or it did not start. */
export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface FactDeps {
  pi: Pick<CommandPi, "getAllTools" | "getActiveTools" | "setActiveTools">;
  /** The config read (`<agentDir>/pi-sdlc/config.json`), `$HOME` and the environment (`GIT_DIR`, `GIT_WORK_TREE`). */
  io: IoDeps;
  /** Runs `file args…` in `cwd` without a shell, killed after `timeoutMs` (then `code: null`), with a bounded
   * output buffer; never throws (a failure is a result). M2.9: `execFile` with `timeout`, `maxBuffer`. */
  exec(file: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<ExecResult>;
  /** P9's GET (pi's global `fetch` fits): the handler passes `redirect: "manual"` (a 3xx is the answer) and the
   * abort signal of its 3 s bound, which it enforces itself, and cancels the body it gets. */
  fetch(url: string, init: { signal: AbortSignal; redirect: "manual" }): Promise<HealthAnswer>;
  realpath(path: string): Promise<string>;
  /** P12 (M2.3a's `contextFacts`). */
  contextFacts(paths: readonly string[], cwd: string): Promise<ContextFileFact[]>;
}

/** The part of a fetch `Response` P9 reads; `body` is cancelled so that no connection is kept. */
export interface HealthAnswer {
  status: number;
  body?: { cancel(): Promise<void> } | null;
}

export interface LaunchDeps extends CheckDeps {
  /** Step (1b) (M2.3a's `createLaunchDir`): `paths` absolute, in argument order. */
  createLaunchDir(agentDir: string, nonce: string, paths: readonly string[]): Promise<LaunchDirResult>;
  /** Removes a launch dir recursively (M2.9: `rm(dir, {recursive: true, force: true})`). Called only with the
   * `dir` this call's `createLaunchDir` returned, after a later step failed; a throw is named in the error. */
  removeLaunchDir(dir: string): Promise<void>;
  /** Step (3) (M2.3's store, the same instance as G1's and G2's); `discard` drops this call's pending nonce;
   * `agentDir` is the one source of the launch dir (step 1b). */
  launches: Pick<LaunchStore, "record" | "discard" | "agentDir">;
  /** The installed version, named in the launch line. */
  version: string;
  /** Prints a line on stderr and has pi end with exit code 1. */
  fail(text: string): void;
  /** F4: the notice about the tier question's rate over earlier runs, or null (`readTierNotice`). */
  tierNotice(): Promise<string | null>;
  /** `bytes(4)` → the seed (8 hex chars), `uuid()` → the nonce. */
  random: { bytes(n: number): Uint8Array; uuid(): string };
}

export type CommandDeps = FactDeps & LaunchDeps & { pi: CommandPi };

const SEED_BYTES = 4;
const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const cannotStart = (why: string): string => `${COMMAND_NAME}: cannot start: ${why}`;
const notStarted = (why: string): string => `${COMMAND_NAME}: not started: ${why}`;

const realOr = async (deps: FactDeps, path: string): Promise<string> => {
  try {
    return await deps.realpath(path);
  } catch {
    return path; // the literal path: the check compares it as given
  }
};

/** Before the facts, only while idle (P1 reports otherwise and nothing changes): activate the missing
 * read tools and name the ones that became active in one info line. */
function activateReadTools(deps: FactDeps, ctx: CommandContext): void {
  if (!ctx.isIdle()) return;
  const active = deps.pi.getActiveTools();
  const missing = READ_TOOLS.filter((t) => !active.includes(t));
  if (missing.length === 0) return;
  deps.pi.setActiveTools([...active, ...missing]);
  const now = deps.pi.getActiveTools();
  const added = missing.filter((t) => now.includes(t));
  if (added.length > 0) {
    ctx.ui.notify(`${COMMAND_NAME}: activated the read tools ${added.join(", ")} (read-only; they stay active in this session)`, "info");
  }
}

const git = (deps: FactDeps, cwd: string, ...args: string[]): Promise<ExecResult> => deps.exec("git", args, cwd, GIT_TIMEOUT_MS);

/** A git call that did not give an expected answer, for the facts' `error` fields (the core makes it one line and caps it). */
function gitFailure(what: string, r: ExecResult): string {
  const how = r.code === null ? `did not finish (a signal, the ${GIT_TIMEOUT_MS / 1000} s timeout or a spawn error)` : `exited ${r.code}`;
  const stderr = r.stderr.trim();
  return `${what} ${how}${stderr === "" ? "" : `: ${stderr}`}`;
}

/** P9: GET the URL as configured without following a redirect (a 3xx is its status), bounded by
 * LOCAL_HEALTH_TIMEOUT_MS whether or not `fetch` honours the abort; every body is cancelled, a late one's too.
 * A rejection or a throw is no answer (`null`). */
async function probeHealth(deps: FactDeps, url: string): Promise<number | null> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((done) => {
    timer = setTimeout(() => {
      abort.abort();
      done(null);
    }, LOCAL_HEALTH_TIMEOUT_MS);
  });
  const answer = (async () => deps.fetch(url, { signal: abort.signal, redirect: "manual" }))().then(
    (r) => {
      try {
        void r.body?.cancel().catch(() => {});
      } catch {
        // a body that cannot be cancelled holds nothing P9 needs
      }
      return r.status;
    },
    () => null,
  );
  try {
    return await Promise.race([answer, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function gitFacts(deps: FactDeps, cwd: string): Promise<GitFacts | null> {
  const top = await git(deps, cwd, "rev-parse", "--show-toplevel", "--git-common-dir");
  const lines = top.stdout.split("\n");
  // exactly two lines and the final newline: a path holding a newline fails P4 (closed)
  if (top.code !== 0 || lines.length !== 3 || lines[2] !== "" || lines[0] === "" || lines[1] === "") return null;
  const toplevel = lines[0];
  const commonDir = await realOr(deps, resolve(cwd, lines[1])); // git prints it relative to cwd
  const head = await git(deps, cwd, "rev-parse", "--verify", "--quiet", "HEAD");
  const status = await git(deps, cwd, "status", "--porcelain", "--untracked-files=normal");
  return {
    toplevel,
    commonDir,
    hasHead: head.code === 0,
    head: head.code === 0 ? head.stdout.trim() : null,
    // 1 = no HEAD (git's verdict, silent under --quiet); anything else is unknown: P6 fails naming it
    ...(head.code === 0 || head.code === 1 ? {} : { headError: gitFailure("git rev-parse --verify HEAD", head) }),
    porcelain: status.stdout,
    // a failing status is not clean (fail closed): P7 names it
    ...(status.code === 0 ? {} : { statusError: gitFailure("git status", status) }),
  };
}

/** P8: `show-ref --verify --quiet`: 0 = exists, 1 = absent; anything else is unknown (H1). */
async function branchFact(deps: FactDeps, cwd: string, ref: string): Promise<BranchFact> {
  const r = await git(deps, cwd, "show-ref", "--verify", "--quiet", ref);
  if (r.code === 0 || r.code === 1) return { ref, exists: r.code === 0 };
  return { ref, exists: false, error: gitFailure("git show-ref", r) };
}

/** P14: the file as the checked commit holds it. git lists nothing for a path that is not there. */
async function checksFact(deps: FactDeps, cwd: string, head: string): Promise<ChecksFile | null> {
  const listed = await git(deps, cwd, "ls-tree", "-z", "--full-tree", head, "--", CHECKS_PATH);
  if (listed.code !== 0) return checksUnreadable(gitFailure("git ls-tree", listed));
  if (listed.stdout === "") return null;
  const blob = /^100\d{3} blob ([0-9a-f]+)\t/.exec(listed.stdout)?.[1];
  if (blob === undefined) return checksUnreadable("it is not a regular file");
  const file = await git(deps, cwd, "cat-file", "blob", blob);
  return file.code === 0 ? parseChecksFile(file.stdout) : checksUnreadable(gitFailure("git cat-file", file));
}

async function versionFact(deps: FactDeps, cwd: string): Promise<VersionFact> {
  const r = await git(deps, cwd, "--version");
  return { printed: r.stdout, ...(r.code === 0 ? {} : { error: gitFailure("git --version", r) }) };
}

/** The facts and the config they were judged with (null: P2 fails), so that a launch reads the config once. */
interface Gathered {
  readonly facts: PrecheckFacts;
  readonly cfg: SdlcConfig | null;
}

/** Activate the read tools (P11), then gather P0–P14's facts. `text` is the command's argument text. */
export async function gather(deps: FactDeps, text: string, ctx: CommandContext): Promise<Gathered> {
  activateReadTools(deps, ctx);
  const idle = ctx.isIdle();
  const pewLoaded = deps.pi.getAllTools().some((t) => t.name === "workflow");
  const loaded = await loadConfig(deps.io);
  const cfg = loaded.ok ? loaded.value : null;
  const parsed = parseCommandArgs(text);
  // pi passes the words unexpanded: a leading `~` or `~/` of a `--context` path is the home, here once for P12 and the launch (v0.2.1)
  const args = parsed.ok ? { ...parsed, context: parsed.context.map((p) => expandHome(p, deps.io.home)) } : parsed;

  const healthUrl = cfg?.localHealthUrl ?? null;
  // started before git, so the 3 s run concurrently with it
  const health = healthUrl === null ? Promise.resolve(null) : probeHealth(deps, healthUrl).then((status) => ({ url: healthUrl, status }));

  const repo = await gitFacts(deps, ctx.cwd);
  let branch: BranchFact | null = null;
  let partial: BranchFact | null = null;
  if (cfg !== null && args.ok && taskError(args.task) === null && repo !== null) {
    // P8 is skipped (null) while P2 or P3 fails: the names need the prefix and a valid task
    const slug = slugify(args.task);
    branch = await branchFact(deps, ctx.cwd, featureBranchRef(cfg.featureBranchPrefix, slug));
    partial = await branchFact(deps, ctx.cwd, partialBranchRef(cfg.featureBranchPrefix, slug));
  }
  const identity = await git(deps, ctx.cwd, "var", "GIT_COMMITTER_IDENT");
  // only slices built at the same time are merged, and only merging needs a newer git than 0.3 did
  const gitVersion = cfg !== null && batchWidth(cfg) > 1 ? await versionFact(deps, ctx.cwd) : null;
  const checks = repo === null || repo.head === null ? null : await checksFact(deps, ctx.cwd, repo.head);
  const contextFiles = args.ok ? await deps.contextFacts(args.context, ctx.cwd) : [];
  const now = deps.pi.getActiveTools();

  const facts: PrecheckFacts = {
    pewLoaded,
    idle,
    config: loaded.ok ? { ok: true } : { ok: false, errors: [loaded.error] },
    args,
    cwd: await realOr(deps, ctx.cwd),
    home: await realOr(deps, deps.io.home),
    gitDotDirs: await Promise.all((cfg?.gitDotDirs ?? []).map((d) => realOr(deps, d))),
    gitEnvSet: deps.io.env.GIT_DIR !== undefined || deps.io.env.GIT_WORK_TREE !== undefined,
    git: repo,
    branch,
    partial,
    localHealth: await health,
    identityOk: identity.code === 0,
    readToolsActive: READ_TOOLS.every((t) => now.includes(t)),
    contextFiles,
    gitVersion,
    checks,
  };
  return { facts, cfg };
}

/** Best effort: "" when the dir is gone, else the clause that names the failed removal. */
async function removeLaunchDir(deps: LaunchDeps, dir: string): Promise<string> {
  try {
    await deps.removeLaunchDir(dir);
    return "";
  } catch (e) {
    return `; the launch dir ${dir} could not be removed: ${message(e)}`;
  }
}

/** F4: a hint about the rules, never a reason not to launch: a failing audit shows nothing. */
async function showTierNotice(deps: LaunchDeps, ctx: CommandContext): Promise<void> {
  try {
    const notice = await deps.tierNotice();
    if (notice !== null) ctx.ui.notify(notice, "warning");
  } catch {
    // nothing the launch needs
  }
}

/** The check that the facts name, for a commit they name too; null when the repository names none. */
function namedCheck({ checks, git }: PrecheckFacts): Pick<SuiteWork, "repo" | "command" | "head"> | null {
  return checks?.ok === true && git !== null && git.head !== null ? { repo: git.toplevel, command: checks.suiteCheck, head: git.head } : null;
}

/** The command `{description, handler}` for `pi.registerCommand(COMMAND_NAME, …)`; `close` for pi's `session_shutdown`. */
export function makeCommand(deps: CommandDeps) {
  const closing = new AbortController();
  const quit = closing.signal;
  const quitting = new Promise<void>((done) => quit.addEventListener("abort", () => done(), { once: true }));
  /** The launch that is not done yet. */
  let active: Promise<void> | null = null;

  /** The check, then, minutes later, what the first prechecks said once more. `finalCheck` is named for the call, not for this. */
  async function checked(text: string, ctx: CommandContext, work: SuiteWork, finalCheck: string | undefined): Promise<Checked> {
    const r = await checkFirst(deps, ctx, work, quit, finalCheck);
    if (!r.ok) return r;
    if (!ctx.isIdle()) ctx.ui.notify("The repository's check is done. The run starts when this session is idle.", "info");
    await Promise.race([ctx.waitForIdle(), quitting]);
    const again = quit.aborted ? undefined : await Promise.race([gather(deps, text, ctx), quitting]);
    if (again === undefined) return QUIT;
    const { facts } = again;
    const head = facts.git?.head ?? null;
    if (head !== null && head !== work.head) {
      return { ok: false, type: "error", why: `HEAD moved from ${shortId(work.head)} to ${shortId(head)} while the repository's check ran; run /sdlc-hybrid again` };
    }
    const verdict = evaluatePrechecks(facts);
    return verdict.ok ? r : { ok: false, type: "error", why: `since the repository's check began, this has changed:${verdict.errors.map((e) => `\n- ${e.check} ${e.message}`).join("")}` };
  }

  async function launch(text: string, ctx: CommandContext): Promise<void> {
    const gathered = await Promise.race([gather(deps, text, ctx), quitting]);
    if (gathered === undefined) return;
    const { facts, cfg } = gathered;
    const verdict = evaluatePrechecks(facts);
    const args = facts.args;
    if (!verdict.ok || !args.ok || cfg === null) {
      ctx.ui.notify(formatPrecheckFailure(verdict.errors), "error");
      return;
    }
    const announce = async (notice: string): Promise<void> => {
      ctx.ui.notify(notice, "info");
      await showTierNotice(deps, ctx);
    };
    const check = namedCheck(facts);
    if (check === null) await announce(`${START_NOTICE}\n${NO_CHECKS_HINT}`); // one text: of two in a row pi's terminal keeps the last
    const seed = hex(deps.random.bytes(SEED_BYTES));
    const nonce = deps.random.uuid();
    const paths = args.context.map((arg) => resolveContextPath(ctx.cwd, arg)); // as P12 stat'ed them
    const dir = await deps.createLaunchDir(deps.launches.agentDir, nonce, paths);
    if (!dir.ok) {
      ctx.ui.notify(cannotStart(dir.reason), "error");
      return;
    }
    const giveUp = async (why: string, type: "error" | "info"): Promise<void> => {
      const text = why + (await removeLaunchDir(deps, dir.dir));
      if (!quit.aborted) ctx.ui.notify(type === "error" ? cannotStart(text) : notStarted(text), type);
    };
    let suite: Pick<LaunchParams, "suite"> = {};
    // the final check runs at the end of the run, never here: it goes into the call as the launch commit names it
    const finalCheck = facts.checks?.ok === true ? facts.checks.finalCheck : undefined;
    if (check !== null) {
      const first = await checked(text, ctx, { ...check, dir: dir.dir, ms: cfg.timeouts.checkMs }, finalCheck)
        .catch((e: unknown): Checked => ({ ok: false, why: message(e), type: "error" }));
      if (!first.ok) return giveUp(first.why, first.type);
      suite = { suite: first.suite };
      await announce(START_NOTICE);
    }
    const tier = args.tier === undefined ? {} : { tierFloor: args.tier };
    const repo = facts.git === null ? {} : { repo: facts.git.toplevel };
    let recorded = false;
    let why: string;
    try {
      const call = buildLaunchCall({ task: args.task, ...tier, seed, nonce, startContext: dir.startContext, ...repo, ...suite, ...(finalCheck === undefined ? {} : { finalCheck }) }, launchConcurrency(cfg));
      const r = await deps.launches.record(call);
      recorded = r.ok;
      if (!r.ok) why = r.reason;
      else if (quit.aborted) why = QUIT.why;
      // H2: no await between this check and the send (pi rejects a message during a run outside this handler)
      else if (!ctx.isIdle()) why = "the session became busy while the launch was prepared; run /sdlc-hybrid again";
      else {
        // v0.2.2: the launch line comes after the idle check, in the same synchronous step as the send (no await), so a
        // launch that fails never leaves one; a failing append is only a missing line and never blocks the launch
        try {
          deps.pi.appendEntry(LAUNCH_ENTRY, buildLaunchEntry(call, deps.version));
        } catch {
          // a line the owner does not see changes nothing the run needs
        }
        deps.pi.sendUserMessage(buildLaunchMessage(call));
        return;
      }
    } catch (e) {
      why = message(e);
    }
    // M1: undo this call's own steps only: its pending nonce (never one a throwing record did not record), its dir
    if (recorded) deps.launches.discard(nonce);
    await giveUp(why, "error");
  }

  /** Never throws: an unexpected error (a programming error of a step) is one error notification. */
  async function handler(text: string, ctx: CommandContext): Promise<void> {
    if (quit.aborted) return; // while pi ends it still starts a command that waited in its queue
    if (!ctx.hasUI) return deps.fail(cannotStart("in this mode pi ends before a run can begin; launch in the terminal, in pi-web or in RPC mode"));
    if (active !== null) {
      ctx.ui.notify(cannotStart("another launch of this session is not done yet"), "error");
      return;
    }
    active = launch(text, ctx)
      .catch((e: unknown) => {
        if (!quit.aborted) ctx.ui.notify(cannotStart(message(e)), "error");
      })
      .finally(() => (active = null));
    await active;
  }

  /** pi's `session_shutdown`: ends a check and what it has started, and removes what the launch has made. */
  async function close(): Promise<void> {
    closing.abort();
    if (active === null) return;
    const ignore = (): void => undefined; // pi listens no more: a further Ctrl-C would end it with the check still running
    process.on("SIGINT", ignore);
    await active;
    process.off("SIGINT", ignore);
  }
  return { description: COMMAND_DESCRIPTION, handler, close };
}

// M2.7: a fake world for the `/sdlc-hybrid` command handler: pi (tools, messages), the command context
// (cwd, idle, notifications), `git` through a scripted `exec`, `fetch`, `realpath`, the config file and
// the `--context` facts. Every call is recorded. The default world passes every precheck P0–P14 in
// `/repo` (`git` answers a clean repo with a commit and an identity, no feature branch, version 2.41.0).
import type { SuiteEnd, SuiteWork } from "../../src/adapter/suite-check.ts";
import type { LaunchCall } from "../../src/core/launch.ts";
import type { ContextFileFact } from "../../src/core/precheck.ts";
import { defaultConfig } from "./config-fixture.ts";

export interface ExecAnswer {
  code: number | null;
  stdout?: string;
  stderr?: string;
}
export type Note = { message: string; type: string };

export interface WorldOptions {
  cwd?: string;
  home?: string;
  /** `ctx.isIdle()`; a function gets the 0-based index of the call (the handler asks more than once). */
  idle?: boolean | ((call: number) => boolean);
  env?: Record<string, string | undefined>;
  /** Tools pi knows (`getAllTools`), by name. */
  tools?: string[];
  /** Active at the start (`getActiveTools`). */
  active?: string[];
  /** Names `setActiveTools` ignores (pi: unknown and hidden tools). */
  ignored?: string[];
  /** The config object written as JSON (`defaultConfig()` mutated), or a read error. */
  config?: ((c: ReturnType<typeof defaultConfig>) => void) | { readError: string } | { text: string };
  /** `git <args…>` → answer; key = the args joined with one blank. Unlisted → exit 1. */
  git?: Record<string, ExecAnswer>;
  /** realpath: path → real path (others are real already); listed with `null` → ENOENT. */
  real?: Record<string, string | null>;
  /** fetch: status (also a 3xx: the fake never follows), or `null` = no answer (the request rejects). */
  health?: number | null;
  /** contextFacts' answer per argument; absent → a regular readable 10-byte file. */
  context?: Record<string, Partial<ContextFileFact>>;
  /** createLaunchDir fails with this reason. */
  launchDirFails?: string;
  /** launches.record fails with this reason. */
  recordFails?: string;
  /** The launch store's agent dir (activate's one source, M2.9); absent → `<home>/.pi/agent`. */
  agentDir?: string;
  /** removeLaunchDir fails with this message. */
  removeFails?: string;
  /** The repository's check: how it ends (absent → green); a function gets the stop signal. */
  suite?: SuiteEnd | ((work: SuiteWork, stop: AbortSignal) => Promise<SuiteEnd>);
  /** The owner's answer to a dialog, by its title; `undefined` closes it (Esc). A dialog of a title that is not matched stays open until it is closed. */
  answers?: readonly (readonly [RegExp, string | undefined])[];
  /** pi's mode (absent → "tui"); "print" has no dialog. */
  mode?: "tui" | "rpc" | "print";
  /** `ctx.isProjectTrusted()` (absent → true); "unknown": a pi without the function. */
  trusted?: boolean | "unknown";
  /** `ctx.waitForIdle()` (absent → at once). */
  untilIdle?: () => Promise<void>;
  /** The tier audit's answer (`tierNotice`): a notice, none (absent), or a function that may throw. */
  tierNotice?: string | (() => Promise<string | null>);
}

export const SEED_BYTES = [0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04];
export const NONCE = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

/** The id of `HEAD`, and git's question for the checks file in it. */
export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const CHECKS_KEY = `ls-tree -z --full-tree ${HEAD} -- .pi-sdlc/checks.json`;
/** git's answers for a repository whose checks file holds `text`. */
export const checksFile = (text: string): Record<string, ExecAnswer> => ({
  [CHECKS_KEY]: { code: 0, stdout: `100644 blob ${"b".repeat(40)}\t.pi-sdlc/checks.json\0` },
  [`cat-file blob ${"b".repeat(40)}`]: { code: 0, stdout: text },
});

export const REPO = "/repo";
export const HOME = "/home/u";
export const ALL_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "workflow"];

/** The version the world's command gives the launch line. */
export const WORLD_VERSION = "9.8.7";

/** `git` 2.41.0 in a clean repository at `top`: a commit without a checks file, no feature branch, an identity. */
export function cleanRepo(top = REPO): Record<string, ExecAnswer> {
  return {
    "rev-parse --show-toplevel --git-common-dir": { code: 0, stdout: `${top}\n.git\n` },
    "rev-parse --verify --quiet HEAD": { code: 0, stdout: `${HEAD}\n` },
    [CHECKS_KEY]: { code: 0, stdout: "" },
    "status --porcelain --untracked-files=normal": { code: 0, stdout: "" },
    "var GIT_COMMITTER_IDENT": { code: 0, stdout: "U <u@example.org> 1700000000 +0000\n" },
    "--version": { code: 0, stdout: "git version 2.41.0\n" },
  };
}

export function makeWorld(o: WorldOptions = {}) {
  const log = {
    exec: [] as { file: string; args: string[]; cwd: string; timeoutMs: number }[],
    fetch: [] as string[],
    fetchInit: [] as { signal: AbortSignal; redirect: string }[],
    /** Bodies `cancel`led (one per answered fetch is expected). */
    cancelled: 0,
    removed: [] as string[],
    discarded: [] as string[],
    setActiveTools: [] as string[][],
    sent: [] as unknown[],
    /** `pi.appendEntry(type, data)` calls. */
    entries: [] as { type: string; data: unknown }[],
    notes: [] as Note[],
    /** `fail`: what was printed on stderr. */
    failed: [] as string[],
    /** Dialogs, in order; `closed`: their signal was aborted. */
    asked: [] as { title: string; options: string[]; closed: boolean }[],
    /** `ctx.ui.setStatus` texts, `undefined` when it is cleared. */
    status: [] as (string | undefined)[],
    suites: [] as SuiteWork[],
    outputs: [] as { path: string; text: string }[],
    contextFacts: [] as { paths: string[]; cwd: string }[],
    reads: [] as string[],
    launchDirs: [] as { agentDir: string; nonce: string; paths: string[] }[],
    records: [] as LaunchCall[],
    /** `tierNotice()` calls. */
    tierNotices: 0,
    random: [] as string[],
    /** The order of the visible steps: `notify:<type>`, `ask`, `launchDir`, `suite`, `output`, `record`, `entry`, `send`. */
    events: [] as string[],
  };
  const tools = o.tools ?? ALL_TOOLS;
  let active = [...(o.active ?? ALL_TOOLS)];
  const ignored = new Set(o.ignored ?? []);
  const git = o.git ?? cleanRepo();
  const real = o.real ?? {};
  let idleCalls = 0;

  const pi = {
    getAllTools: () => tools.map((name) => ({ name, description: `${name} tool` })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      log.setActiveTools.push([...names]);
      active = names.filter((n) => tools.includes(n) && !ignored.has(n));
    },
    appendEntry: (type: string, data?: unknown) => void (log.events.push("entry"), log.entries.push({ type, data })),
    sendUserMessage: (content: unknown) => void (log.events.push("send"), log.sent.push(content)),
  };
  const ctx = {
    cwd: o.cwd ?? REPO,
    isIdle: () => {
      const n = idleCalls++;
      return typeof o.idle === "function" ? o.idle(n) : (o.idle ?? true);
    },
    mode: o.mode ?? "tui",
    hasUI: o.mode !== "print",
    ...(o.trusted === "unknown" ? {} : { isProjectTrusted: () => o.trusted !== false }),
    waitForIdle: o.untilIdle ?? (async () => undefined),
    ui: {
      notify: (message: string, type?: string) =>
        void (log.events.push(`notify:${type ?? "info"}`), log.notes.push({ message, type: type ?? "info" })),
      setStatus: (_key: string, text: string | undefined) => void log.status.push(text),
      select: (title: string, options: string[], { signal }: { signal?: AbortSignal } = {}): Promise<string | undefined> => {
        log.events.push("ask");
        const dialog = { title, options, closed: false };
        log.asked.push(dialog);
        const answer = o.answers?.find(([about]) => about.test(title));
        return new Promise((done) => {
          signal?.addEventListener("abort", () => (dialog.closed = true, done(undefined)), { once: true });
          if (answer !== undefined) done(answer[1]);
        });
      },
    },
  };
  const cfgOpt = o.config;
  const deps = {
    pi,
    io: {
      env: o.env ?? {},
      home: o.home ?? HOME,
      readFile: async (path: string) => {
        log.reads.push(path);
        if (cfgOpt !== undefined && typeof cfgOpt === "object" && "readError" in cfgOpt) throw new Error(cfgOpt.readError);
        if (cfgOpt !== undefined && typeof cfgOpt === "object" && "text" in cfgOpt) return cfgOpt.text;
        const c = defaultConfig();
        if (typeof cfgOpt === "function") cfgOpt(c);
        return JSON.stringify(c);
      },
    },
    exec: async (file: string, args: readonly string[], cwd: string, timeoutMs: number) => {
      log.exec.push({ file, args: [...args], cwd, timeoutMs });
      const a = file === "git" ? git[args.join(" ")] : undefined;
      return { code: a === undefined ? 1 : a.code, stdout: a?.stdout ?? "", stderr: a?.stderr ?? "" };
    },
    fetch: async (url: string, init: { signal: AbortSignal; redirect: "manual" }) => {
      log.fetch.push(url);
      log.fetchInit.push(init);
      if (!(init.signal instanceof AbortSignal)) throw new Error("fetch without an abort signal");
      if (o.health === null) throw new TypeError("fetch failed");
      return { status: o.health ?? 200, body: { cancel: async (): Promise<void> => void log.cancelled++ } };
    },
    realpath: async (path: string) => {
      if (!(path in real)) return path;
      const r = real[path];
      if (r === null) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return r;
    },
    contextFacts: async (paths: readonly string[], cwd: string): Promise<ContextFileFact[]> => {
      log.contextFacts.push({ paths: [...paths], cwd });
      return paths.map((arg) => ({ arg, exists: true, regular: true, readable: true, bytes: 10, ...(o.context?.[arg] ?? {}) }));
    },
    createLaunchDir: async (agentDir: string, nonce: string, paths: readonly string[]) => {
      log.events.push("launchDir");
      log.launchDirs.push({ agentDir, nonce, paths: [...paths] });
      if (o.launchDirFails !== undefined) return { ok: false as const, reason: o.launchDirFails };
      const dir = `${agentDir}/pi-sdlc/launch/${nonce}`;
      return { ok: true as const, dir, startContext: paths.map((p, i) => ({ path: `${dir}/context/${i + 1}-${p.split("/").pop()}`, bytes: 10 * (i + 1) })) };
    },
    runSuite: async (work: SuiteWork, stop: AbortSignal): Promise<SuiteEnd> => {
      log.events.push("suite");
      log.suites.push(work);
      return typeof o.suite === "function" ? o.suite(work, stop) : (o.suite ?? { outcome: { kind: "green" }, left: null });
    },
    fail: (text: string): void => void log.failed.push(text),
    writeOutput: async (path: string, text: string): Promise<void> => void (log.events.push("output"), log.outputs.push({ path, text })),
    tierNotice: (): Promise<string | null> => {
      log.tierNotices++;
      const n = o.tierNotice;
      return typeof n === "function" ? n() : Promise.resolve(n ?? null);
    },
    removeLaunchDir: async (path: string) => {
      log.events.push("removeLaunchDir");
      log.removed.push(path);
      if (o.removeFails !== undefined) throw new Error(o.removeFails);
    },
    version: WORLD_VERSION,
    launches: {
      agentDir: o.agentDir ?? `${o.home ?? HOME}/.pi/agent`,
      discard: (nonce: string) => (log.events.push("discard"), log.discarded.push(nonce), true),
      record: async (call: LaunchCall) => {
        log.events.push("record");
        log.records.push(structuredClone(call));
        if (o.recordFails !== undefined) return { ok: false as const, reason: o.recordFails };
        return { ok: true as const, path: `/agent/pi-sdlc/launch/${call.args.nonce}/call.json` };
      },
    },
    random: {
      bytes: (n: number) => (log.random.push(`bytes(${n})`), Uint8Array.from(SEED_BYTES.slice(0, n))),
      uuid: () => (log.random.push("uuid"), NONCE),
    },
  };
  return { deps, ctx, log, git, activeNow: () => [...active] };
}

/** The check ids of an error notification made by `formatPrecheckFailure` (`- P<n> …` lines). */
export function failedChecks(message: string): string[] {
  return message
    .split("\n")
    .slice(1)
    .map((l) => /^- (P\d+) /.exec(l)?.[1] ?? `?${l}`);
}

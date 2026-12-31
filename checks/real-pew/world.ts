// A whole installation in one scratch directory: pi's own CLI in RPC mode, pew and pi-sdlc loaded as the module of this repository
// loads them, a real git repository. The models are the one thing imitated: every provider of `models.json` is the server below,
// which speaks the OpenAI chat protocol and answers each request with what the test's script says (a tool call or a text). So
// pi's agent loop, its tools and its session files, pew's host, scheduler, journal, worktrees, snapshots and shells, the
// extension's command, guards and hooks and the launch by the main model all run as in production.
//
// A `git` before the real one on PATH writes every call into a log and can end pi there: right before or right after the command,
// with the shell it runs in, as a machine that loses its power does. It can also take its time, as in a big repository.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { defaultConfig } from "../../packages/pi-sdlc/test/support/config-fixture.ts";
import { gitSandbox } from "../../packages/pi-sdlc/test/support/git.ts";
import type { GitSandbox } from "../../packages/pi-sdlc/test/support/git.ts";
import type { SdlcConfig } from "../../packages/pi-sdlc/src/core/config.ts";
import { STEPS } from "../../packages/pi-sdlc/src/core/types.ts";
import type { SdlcResult } from "../../packages/pi-sdlc/src/core/types.ts";

const PACKAGE = join(import.meta.dirname, "..", "..", "packages", "pi-sdlc");
/** node_modules with pi and pew (checks/npm `withPew`). */
const MODULES = process.env.MODULES ?? "";
if (MODULES === "") throw new Error("MODULES is required: node_modules with pi and pew");

/** One request of an agent, as its model sees it. */
export interface Request {
  /** The step's name, from its instructions in the system prompt. */
  readonly step: string;
  /** The last user message: the prompt of the send. */
  readonly prompt: string;
  /** The user messages of the session so far, this prompt included: 1 in the first send of a handle, 2 in its second. */
  readonly send: number;
  /** The tool calls that this send has made already. */
  readonly calls: number;
  /** Everything the model is shown, as JSON. */
  readonly transcript: string;
}
export type Answer = { readonly tool: string; readonly args: unknown } | { readonly text: string };
export type Script = (r: Request) => Answer | Promise<Answer>;

interface Message { role: string; content?: unknown; tool_calls?: unknown[] }

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (c as { text?: string }).text ?? "").join("\n") : "";

/** What the main model does: the launch message holds the call, and so may a test's message in the same form for another tool; after the tool's answer it stops. */
function mainAnswer(messages: readonly Message[]): Answer {
  const last = messages.at(-1);
  const text = textOf(last?.content);
  const tool = /^Call the `(\w+)` tool exactly once/.exec(text)?.[1];
  if (last?.role === "user" && tool !== undefined) return { tool, args: JSON.parse(text.slice(text.indexOf("\n") + 1)) };
  return { text: "Noted." };
}

/** What every request costs. */
export const TOKENS = { input: 100, output: 10 };

function send(res: ServerResponse, model: string, a: Answer): void {
  const base = { id: "c1", object: "chat.completion.chunk", created: 1, model };
  const delta = "text" in a
    ? { role: "assistant", content: a.text }
    : { role: "assistant", tool_calls: [{ index: 0, id: `call_${String(Math.random()).slice(2)}`, type: "function", function: { name: a.tool, arguments: JSON.stringify(a.args) } }] };
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in a ? "stop" : "tool_calls" }] },
    { ...base, choices: [], usage: { prompt_tokens: TOKENS.input, completion_tokens: TOKENS.output, total_tokens: TOKENS.input + TOKENS.output } },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`);
}

/** pew offers the interrupted runs while the session starts. pi's RPC mode reads its input only after that (1.10.0) and would end; so
 * this extension gives the owner's answer in its place, resume it, or all, or skip it, and keeps what pew has on disk by then in a new
 * directory under `offered`. In a terminal it answers the checkpoints, too. Every other dialog goes to the client. At pi's end it takes `endsIn` ms before the next extension hears of it.
 * Its command `/again` is `/reload`, which the RPC mode does not have. With `cuts` the owner presses Esc as soon as pew has made a run. */
const owner = (workflows: string, offered: string, { endsIn = 0, skips = false, cuts = false }: WorldOptions): string => `import { cpSync, existsSync, mkdirSync, renameSync } from "node:fs";
const next = (n) => (existsSync(${JSON.stringify(offered)} + "/" + n) ? next(n + 1) : ${JSON.stringify(offered)} + "/" + n);
export default (pi) => (pi.on("session_shutdown", () => new Promise((done) => setTimeout(done, ${endsIn}))), pi.on("session_start", (_event, { ui, mode, abort }) => {
  if (${cuts}) pi.events.on("workflow:run-started", () => abort());
  const select = ui.select.bind(ui);
  ui.select = (title, options, ...rest) => {
    if (mode === "tui" && options[0] === "Approve") return Promise.resolve(title.includes("critical") ? "Reject" : "Approve");
    if (!options[0].startsWith("Resume: ")) return select(title, options, ...rest);
    cpSync(${JSON.stringify(workflows)}, ${JSON.stringify(`${offered}.part`)}, { recursive: true, filter: (path) => !path.endsWith("/worktrees") });
    mkdirSync(${JSON.stringify(offered)}, { recursive: true });
    renameSync(${JSON.stringify(`${offered}.part`)}, next(1));
    return Promise.resolve(${skips} ? "Skip" : options.includes("Resume all") ? "Resume all" : options[0]);
  };
}), pi.registerCommand("again", { handler: (_args, ctx) => ctx.reload() }));
`;

const MARK = "SCRIPTED-STEP ";

async function modelServer(script: Script, main: string[]): Promise<Server> {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; messages: Message[] };
    const system = body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n");
    const step = new RegExp(`${MARK}(\\w+)`).exec(system)?.[1];
    if (step === undefined) {
      main.push(JSON.stringify(body.messages));
      return send(res, body.model, mainAnswer(body.messages));
    }
    const talk = body.messages.filter((m) => m.role !== "system" && m.role !== "developer");
    const at = talk.findLastIndex((m) => m.role === "user");
    const request: Request = {
      step,
      prompt: textOf(talk[at]?.content),
      send: talk.filter((m) => m.role === "user").length,
      calls: talk.slice(at).filter((m) => m.role === "assistant" && (m.tool_calls?.length ?? 0) > 0).length,
      transcript: JSON.stringify(talk),
    };
    send(res, body.model, await script(request));
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `script: ${e instanceof Error ? e.stack : String(e)}` } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

/** A dialog about a run that this build cannot continue. */
export interface Question {
  readonly id: unknown;
  readonly title: string;
  readonly options: readonly string[];
}

/** What one pi process says. */
export interface Pi {
  /** Those dialogs, in order. They stay open until `answer` is called. */
  readonly questions: Question[];
  /** Answers with an option; without one the dialog is closed, as by Escape. */
  answer(question: Question, option?: string): void;
  readonly child: ChildProcess;
  readonly records: Record<string, unknown>[];
  readonly stderr: () => string;
  say(record: object): void;
  /** Says a command and waits for its response; a pi that has started a session answers after the session's start. */
  ask(type: string, more?: object): Promise<Record<string, unknown>>;
  readonly exited: Promise<void>;
}

/** pi as a person has it: its own interface in a terminal. */
export interface Terminal {
  type(keys: string): void;
  /** Until pi has drawn a text that holds this, after the first `from` characters; fails when the terminal ends before, and after LOOKS_MS. */
  sees(text: string, from?: number): Promise<void>;
  /** How many characters pi has drawn. */
  drawn(): number;
  /** Closes the window: the kernel hangs up on pi. */
  close(): void;
  /** pi itself has ended. */
  readonly exited: Promise<void>;
}

/** What pew has on disk for the one run. */
export interface RunOnDisk {
  readonly runId: string;
  readonly dir: string;
  readonly state: string;
  readonly error?: unknown;
}

export interface World {
  readonly box: GitSandbox;
  readonly repo: string;
  readonly requests: Request[];
  /** What the main model was shown, as JSON, by request. */
  readonly main: readonly string[];
  /** Every pi started so far; the last one is the one that runs, if one does. */
  readonly lives: readonly Pi[];
  stopAt(stop: GitStop): void;
  /** The next git command whose arguments match the shell pattern takes this many seconds more. The function tells whether it has `begun` or `ended` that wait. */
  slowGit(args: string, seconds: number): (is: "begun" | "ended") => boolean;
  /** Puts another version of the extension in place; a pi that starts later loads it. */
  install(version: string): void;
  /** Changes the configuration; a pi that starts later reads it. */
  configure(change: (cfg: SdlcConfig) => void): void;
  /** Where each git call that ended pi ran, in order: the name of the worktree in the run, for any other directory its own. */
  kills(): string[];
  /** Starts pi on the one session; a run that is interrupted is resumed. */
  start(...flags: string[]): Pi;
  /** The same in a terminal (`script` of util-linux makes one). */
  terminal(): Terminal;
  /** Launches in one of pi's modes without a client, which ends by itself. */
  once(mode: "print" | "json", task: string): Promise<{ readonly code: number | null; readonly stderr: string }>;
  /** Launches with the command; ends when the process does or the run has ended. */
  launch(pi: Pi, task: string): void;
  /** All runs, by their ids, and the one of a world that has one. */
  runs(): RunOnDisk[];
  run(): RunOnDisk | null;
  /** The run's log, as pew keeps it. */
  logged(run?: RunOnDisk | null): string[];
  /** All that a resume reads of the run: pew's journal and the launch's record. */
  kept(): string;
  /** What pew had on disk each time that it offered to resume the run. */
  offered(): RunOnDisk[];
  result(): SdlcResult;
  /** Whether pew has journaled an operation (an agent's turn, a shell) whose path holds `part`: a resume replays it. */
  journaled(part: string): boolean;
  /** Until `holds` answers true; fails when pi ends before. */
  until(what: string, pi: Pi, holds: () => boolean): Promise<void>;
  /** What has happened, for the message of a failure. */
  log(): string;
  /** Ends every pi; fails when a process of this world outlives them. */
  close(): Promise<void>;
}

export interface WorldOptions {
  readonly script: Script;
  readonly cfg?: (cfg: SdlcConfig) => void;
  readonly files?: Readonly<Record<string, string>>;
  /** The owner's answer to a checkpoint, by its prompt; undefined leaves the question open. */
  readonly approve?: (prompt: string) => boolean | undefined;
  /** The owner's choice in any other list; without it the first entry. */
  readonly choose?: (options: readonly string[]) => string;
  /** How long pi's end lasts at least, in ms, before pi-sdlc hears of it: on a busy machine pi takes its time too. */
  readonly endsIn?: number;
  /** The owner does not resume the runs that pew offers. */
  readonly skips?: boolean;
  /** The owner presses Esc when a run is made, before its function is called. */
  readonly cuts?: boolean;
}

/** A way to end pi: at the next git command whose arguments match the shell pattern. */
export interface GitStop {
  /** `before` it runs or `after` it has: pi and the shell are killed. `quit`: pi is asked to end (SIGTERM) and the command hangs until pew cancels its shell.
   * `shutdown`: both are asked to end at once, as by a machine that goes down: the shell may answer before pew cancels it. */
  readonly when: "before" | "after" | "quit" | "shutdown";
  readonly args: string;
  /** Only in this worktree, which the run has opened in an earlier life. A command that matches in another one waits until pi has
   * ended and ends with it, so that no other slice goes on in the meantime. */
  readonly in?: string;
}

/** Every commit of two runs with the same content has the same id. */
const DATES = { GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" };
/** The longest wait. It measures nothing: a run takes seconds, or minutes on a busy machine. */
const HANGS_MS = 900_000;
/** The same for one thing that is to be seen, on a screen or on disk. */
export const LOOKS_MS = 300_000;
export const SESSION = "0196f0a0-0000-7000-8000-000000000001";
/** How the dialog about a run that cannot go on begins. */
const QUESTION = "pi-sdlc cannot continue the run ";

export async function world(o: WorldOptions): Promise<World> {
  const box = gitSandbox("sdlc-pew-");
  const { base, home, dir: repo } = box;
  const at = (...p: string[]): string => join(base, ...p);
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const requests: Request[] = [];
  const main: string[] = [];
  const server = await modelServer((r) => {
    requests.push(r);
    return o.script(r);
  }, main);

  const git = box.git(repo, DATES);
  git("init", "-q", "-b", "main");
  put(join(repo, "README.md"), "# a toy project\n");
  for (const [path, text] of Object.entries(o.files ?? {})) put(join(repo, path), text);
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  // the extension as packages/pi-sdlc/package.nix installs it
  for (const part of ["index.ts", "src", "steps", "lang", "package.json"]) cpSync(join(PACKAGE, part), at("ext", part), { recursive: true });
  spawnSync("chmod", ["-R", "u+w", at("ext")]); // a source in the nix store is read-only, and so is its copy
  mkdirSync(at("ext", "node_modules"));
  symlinkSync(join(MODULES, "pi-extensible-workflows"), at("ext", "node_modules", "pi-extensible-workflows"));

  // the agent directory as modules/pi-sdlc.nix fills it
  const agentDir = join(home, ".pi", "agent");
  const cfg = defaultConfig();
  cfg.childExtensions = { base: [], research: [] };
  cfg.languages.guides = [];
  for (const step of STEPS) {
    cfg.steps[step] = { ...cfg.steps[step], instructions: at("steps", `${step}.md`) };
    put(at("steps", `${step}.md`), `${MARK}${step}\n\n${readFileSync(join(PACKAGE, "steps", `${step}.md`), "utf8")}`);
  }
  o.cfg?.(cfg);
  const models = [...new Set(Object.values(cfg.aliases).map((ref) => ref.slice(0, ref.lastIndexOf(":"))))];
  const { port } = server.address() as AddressInfo;
  const providerOf = (name: string): object => ({
    baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "none",
    models: models.filter((m) => m.startsWith(`${name}/`)).map((m) => ({ id: m.slice(name.length + 1), reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, contextWindow: 200000, maxTokens: 8000 })),
  });
  const { local, cloud } = cfg.workflows.hybrid.concurrency;
  const pewLink = join(agentDir, "pi-sdlc", "pi-extensible-workflows");
  put(join(agentDir, "pi-sdlc", "config.json"), JSON.stringify(cfg));
  symlinkSync(join(MODULES, "pi-extensible-workflows"), pewLink);
  put(join(agentDir, "pi-extensible-workflows", "settings.json"), JSON.stringify({ concurrency: local + cloud, modelAliases: cfg.aliases }));
  put(join(agentDir, "models.json"), JSON.stringify({ providers: { local: providerOf("local"), cloud: providerOf("cloud") } }));
  put(at("owner.js"), owner(join(home, ".pi", "workflows"), at("offered"), o));
  put(join(agentDir, "settings.json"), JSON.stringify({
    extensions: [at("owner.js"), at("ext", "index.ts")],
    packages: [{ source: pewLink, extensions: ["-dist/starter/index.js", "-dist/subagents/index.js", "-dist/trajectory/index.js"], prompts: [], skills: [] }],
  }));

  // git, watched
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  put(at("bin", "git"), `#!/bin/sh
printf '%s\\t%s\\n' "\${PWD##*/}" "$(printf '%s' "$*" | tr '\\n' ' ')" >>${at("git.log")}
if [ -f ${at("slow")} ]; then
  { read -r seconds; read -r pattern; } <${at("slow")}
  case "$*" in $pattern)
    if rm ${at("slow")} 2>/dev/null; then : >${at("slow.begun")}; sleep "$seconds"; : >${at("slow.ended")}; fi;;
  esac
fi
if [ -f ${at("kill")} ]; then
  { read -r when; read -r dir; read -r pattern; } <${at("kill")}
  case "$*" in $pattern)
    pi=$(cat ${at("pi.pid")})
    case "\${PWD##*/}" in $dir) ;; *)
      while kill -0 "$pi" 2>/dev/null; do sleep 0.05; done
      kill -9 0;;
    esac
    if rm ${at("kill")} 2>/dev/null; then
      printf '%s\\n' "\${PWD##*/}" >>${at("killed")}
      if [ "$when" = quit ]; then kill -TERM "$pi"; exec sleep 600; fi
      if [ "$when" = shutdown ]; then kill -TERM "$pi" 0; exec sleep 600; fi
      [ "$when" = before ] || ${realGit} "$@"
      kill -9 "$pi"
      kill -9 0
    fi;;
  esac
fi
exec ${realGit} "$@"
`);
  chmodSync(at("bin", "git"), 0o755);

  const env: NodeJS.ProcessEnv = {
    ...box.env, ...DATES, PATH: `${at("bin")}:${process.env.PATH ?? ""}`, PI_OFFLINE: "1",
    TMPDIR: at("tmp"), // a pi that is killed leaves the directory of pew's worker there
  };
  mkdirSync(at("tmp"));
  for (const key of Object.keys(env)) if (key.startsWith("PI_") && key !== "PI_OFFLINE") delete env[key];
  const cli = join(MODULES, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  const session = ["--model", "local/fast", "--session-id", SESSION];
  const windows: ChildProcess[] = [];
  const alive = new Set<Pi>();
  const lives: Pi[] = [];
  let closed = false;

  /** The processes whose environment names this directory, with their command lines. */
  const processes = (): string[] =>
    readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p)).flatMap((p) => {
      try {
        return readFileSync(join("/proc", p, "environ"), "utf8").includes(base) ? [`${p} ${readFileSync(join("/proc", p, "cmdline"), "utf8").replaceAll("\0", " ")}`] : [];
      } catch { return []; } // it has ended, or is another user's
    });

  function start(...flags: string[]): Pi {
    if (closed) throw new Error("the world is closed");
    const child = spawn(process.execPath, [cli, "--mode", "rpc", ...session, ...flags], { cwd: repo, env, detached: true, stdio: ["pipe", "pipe", "pipe"] }); // its own group: a git of pew's own ends no more than it
    writeFileSync(at("pi.pid"), String(child.pid));
    const records: Record<string, unknown>[] = [];
    let err = "";
    let rest = "";
    let asked = 0;
    const answers = new Map<string, (response: Record<string, unknown>) => void>();
    const decoder = new StringDecoder("utf8");
    const say = (record: object): void => void child.stdin.write(`${JSON.stringify(record)}\n`);
    const pi: Pi = {
      child, records, stderr: () => err, say,
      questions: [],
      answer: ({ id }, value) => say({ type: "extension_ui_response", id, ...(value === undefined ? { cancelled: true } : { value }) }),
      ask: (type, more = {}) => new Promise((done) => {
        const id = `ask-${++asked}`;
        answers.set(id, done);
        say({ id, type, ...more });
      }),
      exited: new Promise((done) => child.once("close", () => { alive.delete(pi); done(); })),
    };
    alive.add(pi);
    lives.push(pi);
    child.stdin.on("error", () => undefined); // it was killed
    child.stderr.on("data", (c: Buffer) => { err += c.toString("utf8"); });
    child.stdout.on("data", (c: Buffer) => {
      const lines = (rest + decoder.write(c)).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const r = JSON.parse(line) as Record<string, unknown>;
        records.push(r);
        if (r.type === "response") answers.get(String(r.id))?.(r);
        if (r.type !== "extension_ui_request") continue;
        if (r.method === "confirm") pi.say({ type: "extension_ui_response", id: r.id, confirmed: true });
        if (r.method !== "select") continue;
        const options = r.options as string[];
        const title = String(r.title);
        if (title.startsWith(QUESTION)) {
          pi.questions.push({ id: r.id, title, options });
          continue;
        }
        const yes = options[0] !== "Approve" || o.approve === undefined || o.approve(title);
        if (yes !== undefined) pi.say({ type: "extension_ui_response", id: r.id, value: yes ? (options[0] === "Approve" ? "Approve" : (o.choose?.(options) ?? options[0])) : "Reject" });
      }
    });
    return pi;
  }

  function terminal(): Terminal {
    const command = `stty cols 120 rows 40; echo $$ >${at("pi.pid")}; exec ${[process.execPath, cli, ...session].join(" ")}`;
    const child = spawn("script", ["-qfec", command, "/dev/null"], { cwd: repo, env: { ...env, TERM: "xterm-256color", SHELL: "/bin/sh" }, detached: true, stdio: ["pipe", "pipe", "inherit"] });
    windows.push(child);
    let drawn = "";
    let closed = false;
    child.stdin.on("error", () => undefined); // it was closed
    child.stdout.on("data", (c: Buffer) => { drawn += c.toString("utf8"); });
    child.once("close", () => { closed = true; });
    const text = (): string => drawn.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
    const look = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
    return {
      type: (keys) => void child.stdin.write(keys),
      drawn: () => text().length,
      async sees(what, from = 0) {
        const begun = Date.now();
        while (!text().includes(what, from)) {
          if (closed || Date.now() - begun > LOOKS_MS) throw new Error(`the terminal ${closed ? "ended before it showed" : "does not show"} ${what}:\n${text().slice(-2000)}`);
          await look();
        }
      },
      close: () => void child.kill("SIGKILL"),
      get exited() {
        const pid = readFileSync(at("pi.pid"), "utf8").trim();
        return (async () => { while (existsSync(join("/proc", pid))) await look(); })();
      },
    };
  }

  async function once(mode: "print" | "json", task: string): Promise<{ code: number | null; stderr: string }> {
    const child = spawn(process.execPath, [cli, ...(mode === "json" ? ["--mode", "json"] : ["-p"]), ...session, `/sdlc-hybrid ${task}`], { cwd: repo, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    return { code: await new Promise((done) => child.once("close", done)), stderr };
  }

  function runs(workflows = join(home, ".pi", "workflows")): RunOnDisk[] {
    const found: RunOnDisk[] = [];
    const projects = join(workflows, "projects");
    if (!existsSync(projects)) return found;
    for (const p of readdirSync(projects)) {
      const dir = join(projects, p, "sessions", SESSION, "runs");
      for (const id of existsSync(dir) ? readdirSync(dir).sort() : []) {
        const file = join(dir, id, "state.json");
        if (id.startsWith(".") || !existsSync(file)) continue;
        const s = JSON.parse(readFileSync(file, "utf8")) as { state: string; error?: unknown };
        found.push({ runId: id, dir: join(dir, id), state: s.state, error: s.error });
      }
    }
    return found;
  }
  const run = (): RunOnDisk | null => runs()[0] ?? null;

  /** The run's worktrees: the name each was opened by, and its directory (pew keeps the record when git has removed it). */
  const worktrees = (): { name: string; dir: string }[] =>
    (JSON.parse(readFileSync(join(run()?.dir ?? "", "worktrees.json"), "utf8")) as { owner: string; path: string }[])
      .map(({ owner, path }) => ({ name: decodeURIComponent(basename(owner)), dir: basename(path) }));

  const log = (): string => [
    `run ${JSON.stringify(run())}`,
    `requests ${requests.map((r) => `${r.step}:${r.send}.${r.calls}`).join(" ")}`,
    "git",
    ...(existsSync(at("git.log")) ? readFileSync(at("git.log"), "utf8").trimEnd().split("\n").slice(-60).map((l) => `  ${l.slice(0, 300)}`) : []),
    ...lives.flatMap((pi, i) => [`pi ${i + 1} (exit ${pi.child.exitCode ?? pi.child.signalCode ?? "none"})`, pi.stderr().slice(-2000), ...pi.records.slice(-3).map((r) => `  ${JSON.stringify(r).slice(0, 1500)}`)]),
  ].join("\n");

  return {
    box, repo, requests, main, lives, start, terminal, once, run, log,
    runs: () => runs(),
    logged: (of = run()) => {
      const { events = [] } = JSON.parse(readFileSync(join(of?.dir ?? "", "state.json"), "utf8")) as { events?: { type: string; message: string }[] };
      return events.filter((e) => e.type === "log").map((e) => e.message);
    },
    kept: () => {
      const launches = join(agentDir, "pi-sdlc", "launch");
      return [join(run()?.dir ?? "", "journal.json"), ...readdirSync(launches).map((nonce) => join(launches, nonce, "call.json"))].map((file) => readFileSync(file, "utf8")).join("\n");
    },
    install: (version) => {
      const file = at("ext", "src", "adapter", "activate.ts");
      const text = readFileSync(file, "utf8");
      const other = text.replace(/^export const VERSION = .*$/m, `export const VERSION = ${JSON.stringify(version)};`);
      if (!other.includes(JSON.stringify(version))) throw new Error("activate.ts names no VERSION");
      writeFileSync(file, other);
    },
    offered: () => (existsSync(at("offered")) ? readdirSync(at("offered")) : []).flatMap((n) => runs(at("offered", n))),
    journaled: (part) => {
      const file = join(run()?.dir ?? "", "journal.json");
      return existsSync(file) && Object.keys((JSON.parse(readFileSync(file, "utf8")) as { completed: object }).completed).some((path) => path.includes(part));
    },
    stopAt: ({ when, args, in: name }) => {
      const dir = name === undefined ? "*" : worktrees().find((w) => w.name === name)?.dir;
      if (dir === undefined) throw new Error(`the run has no worktree ${name}`);
      writeFileSync(at("kill"), `${when}\n${dir}\n${args}\n`);
    },
    slowGit: (args, seconds) => {
      for (const is of ["begun", "ended"]) rmSync(at(`slow.${is}`), { force: true });
      writeFileSync(at("slow"), `${seconds}\n${args}\n`);
      return (is) => existsSync(at(`slow.${is}`));
    },
    configure: (change) => {
      change(cfg);
      writeFileSync(join(agentDir, "pi-sdlc", "config.json"), JSON.stringify(cfg));
    },
    kills: () => (existsSync(at("killed")) ? readFileSync(at("killed"), "utf8").trimEnd().split("\n") : []).map((dir) => worktrees().find((w) => w.dir === dir)?.name ?? dir),
    launch: (pi, task) => pi.say({ type: "prompt", message: `/sdlc-hybrid ${task}` }),
    result: () => JSON.parse(readFileSync(join(run()?.dir ?? "", "result.json"), "utf8")) as SdlcResult,
    async until(what, pi, holds) {
      let ended = false;
      void pi.exited.then(() => { ended = true; });
      const begun = Date.now();
      while (!holds()) {
        if (ended && !holds()) throw new Error(`pi ended before: ${what}`);
        if (Date.now() - begun > HANGS_MS) throw new Error(`still waiting for: ${what}`);
        await new Promise((done) => setTimeout(done, 20));
      }
    },
    async close() {
      closed = true;
      for (const child of windows) child.kill("SIGKILL");
      for (const pi of alive) {
        pi.child.kill("SIGKILL");
        await pi.exited;
      }
      server.closeAllConnections();
      server.close();
      // pew's own children end when they lose it
      for (let waited = 0; processes().length > 0; waited++) {
        if (waited === 600) throw new Error(`still running:\n${processes().join("\n")}`);
        await new Promise((done) => setTimeout(done, 100));
      }
      box.remove();
    },
  };
}

// A whole installation in one scratch directory: pi's own CLI in RPC mode, pew and pi-sdlc loaded as the module of this repository
// loads them, a real git repository. The models are the one thing imitated: every provider of `models.json` is the server below,
// which speaks the OpenAI chat protocol and answers each request with what the test's script says (a tool call or a text). So
// pi's agent loop, its tools and its session files, pew's host, scheduler, journal, worktrees, snapshots and shells, the
// extension's command, guards and hooks and the launch by the main model all run as in production.
//
// A `git` before the real one on PATH writes every call into a log and can end pi there: right before or right after the command,
// with the shell it runs in, as a machine that loses its power does.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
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

/** What the main model does: the launch message holds the call; after the tool's answer it stops. */
function mainAnswer(messages: readonly Message[]): Answer {
  const last = messages.at(-1);
  const text = textOf(last?.content);
  if (last?.role === "user" && text.startsWith("Call the `workflow` tool exactly once")) return { tool: "workflow", args: JSON.parse(text.slice(text.indexOf("\n") + 1)) };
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

/** pew offers an interrupted run while the session starts. pi's RPC mode reads its input only after that (1.10.0) and would end; so
 * this extension gives the owner's answer, "Resume", in its place. Every other dialog goes to the client. */
const OWNER = `export default (pi) => pi.on("session_start", (_event, { ui }) => {
  const select = ui.select.bind(ui);
  ui.select = (title, options, ...rest) => (options[0].startsWith("Resume: ") ? Promise.resolve(options[0]) : select(title, options, ...rest));
});
`;

const MARK = "SCRIPTED-STEP ";

async function modelServer(script: Script): Promise<Server> {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { model: string; messages: Message[] };
    const system = body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n");
    const step = new RegExp(`${MARK}(\\w+)`).exec(system)?.[1];
    if (step === undefined) return send(res, body.model, mainAnswer(body.messages));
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

/** What one pi process says. */
interface Pi {
  readonly child: ChildProcess;
  readonly records: Record<string, unknown>[];
  readonly stderr: () => string;
  say(record: object): void;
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
  stopAt(stop: GitStop): void;
  /** Changes the configuration; a pi that starts later reads it. */
  configure(change: (cfg: SdlcConfig) => void): void;
  /** Where each git call that ended pi ran, in order: the name of the worktree in the run, for any other directory its own. */
  kills(): string[];
  /** Starts pi on the one session; a run that is interrupted is resumed. */
  start(): Pi;
  /** Launches with the command; ends when the process does or the run has ended. */
  launch(pi: Pi, task: string): void;
  run(): RunOnDisk | null;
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
  /** The owner's answer to a checkpoint, by its prompt. */
  readonly approve?: (prompt: string) => boolean;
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
const SESSION = "0196f0a0-0000-7000-8000-000000000001";

export async function world(o: WorldOptions): Promise<World> {
  const box = gitSandbox("sdlc-pew-");
  const { base, home, dir: repo } = box;
  const at = (...p: string[]): string => join(base, ...p);
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const requests: Request[] = [];
  const server = await modelServer((r) => {
    requests.push(r);
    return o.script(r);
  });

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
  put(at("owner.js"), OWNER);
  put(join(agentDir, "settings.json"), JSON.stringify({
    extensions: [at("owner.js"), at("ext", "index.ts")],
    packages: [{ source: pewLink, extensions: ["-dist/starter/index.js", "-dist/subagents/index.js", "-dist/trajectory/index.js"], prompts: [], skills: [] }],
  }));

  // git, watched
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  put(at("bin", "git"), `#!/bin/sh
printf '%s\\t%s\\n' "\${PWD##*/}" "$(printf '%s' "$*" | tr '\\n' ' ')" >>${at("git.log")}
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
  };
  for (const key of Object.keys(env)) if (key.startsWith("PI_") && key !== "PI_OFFLINE") delete env[key];
  const cli = join(MODULES, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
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

  function start(): Pi {
    if (closed) throw new Error("the world is closed");
    const child = spawn(process.execPath, [cli, "--mode", "rpc", "--model", "local/fast", "--session-id", SESSION], { cwd: repo, env, detached: true, stdio: ["pipe", "pipe", "pipe"] }); // its own group: a git of pew's own ends no more than it
    writeFileSync(at("pi.pid"), String(child.pid));
    const records: Record<string, unknown>[] = [];
    let err = "";
    let rest = "";
    const decoder = new StringDecoder("utf8");
    const pi: Pi = {
      child, records, stderr: () => err,
      say: (record) => void child.stdin.write(`${JSON.stringify(record)}\n`),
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
        if (r.type !== "extension_ui_request" || r.method !== "select") continue;
        pi.say({ type: "extension_ui_response", id: r.id, value: o.approve?.(String(r.title)) === false ? "Reject" : "Approve" });
      }
    });
    return pi;
  }

  function run(): RunOnDisk | null {
    const projects = join(home, ".pi", "workflows", "projects");
    if (!existsSync(projects)) return null;
    for (const p of readdirSync(projects)) {
      const runs = join(projects, p, "sessions", SESSION, "runs");
      for (const id of existsSync(runs) ? readdirSync(runs) : []) {
        const file = join(runs, id, "state.json");
        if (id.startsWith(".") || !existsSync(file)) continue;
        const s = JSON.parse(readFileSync(file, "utf8")) as { state: string; error?: unknown };
        return { runId: id, dir: join(runs, id), state: s.state, error: s.error };
      }
    }
    return null;
  }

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
    box, repo, requests, start, run, log,
    journaled: (part) => {
      const file = join(run()?.dir ?? "", "journal.json");
      return existsSync(file) && Object.keys((JSON.parse(readFileSync(file, "utf8")) as { completed: object }).completed).some((path) => path.includes(part));
    },
    stopAt: ({ when, args, in: name }) => {
      const dir = name === undefined ? "*" : worktrees().find((w) => w.name === name)?.dir;
      if (dir === undefined) throw new Error(`the run has no worktree ${name}`);
      writeFileSync(at("kill"), `${when}\n${dir}\n${args}\n`);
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
      while (!holds()) {
        if (ended && !holds()) throw new Error(`pi ended before: ${what}`);
        await new Promise((done) => setTimeout(done, 20));
      }
    },
    async close() {
      closed = true;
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

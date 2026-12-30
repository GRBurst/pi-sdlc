// The record of a run (effect-record.ts) on pew's own code: the registered functions run through pew's `withWorkflowFunctions` over
// pew's `RunStore`, on disk, with real git worktrees and real shells. The run loop is the package's; its machine here asks a list of
// effects, and a model or the owner is a function of the test. What no fake can show is checked: by which counter and in which
// context pew finds what it has stored.
// pew's host cannot be loaded without pi, so the bridge below repeats its few lines (`host.ts:627-690,918-970,1118-1140`); the host
// itself is under test in real-pew/.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeContextTokenEntries } from "../packages/pi-sdlc/src/adapter/context-tokens.ts";
import { EFFECT_FUNCTION, makeEffectRecord } from "../packages/pi-sdlc/src/adapter/effect-record.ts";
import { makeSdlcHybrid } from "../packages/pi-sdlc/src/adapter/workflow.ts";
import type { SdlcHybridDeps } from "../packages/pi-sdlc/src/adapter/workflow.ts";
import type { Question } from "../packages/pi-sdlc/src/core/cannot-continue.ts";
import type { SdlcConfig } from "../packages/pi-sdlc/src/core/config.ts";
import { advance } from "../packages/pi-sdlc/src/core/machine.ts";
import type { Machine } from "../packages/pi-sdlc/src/core/machine.ts";
import { initialFacts, resultOf } from "../packages/pi-sdlc/src/core/state.ts";
import type { RunState } from "../packages/pi-sdlc/src/core/state.ts";
import type { Effect, EffectResult, SdlcResult, WaveBranchSpec } from "../packages/pi-sdlc/src/core/types.ts";
import { defaultConfig } from "../packages/pi-sdlc/test/support/config-fixture.ts";
import { gitSandbox } from "../packages/pi-sdlc/test/support/git.ts";
import type { GitSandbox } from "../packages/pi-sdlc/test/support/git.ts";
import { baseInput } from "../packages/pi-sdlc/test/support/sim.ts";

/** node_modules with pew (checks/npm `withPew`). */
const PEW = `${process.env.MODULES ?? ""}/pi-extensible-workflows/dist/src`;
const { RunLifecycle, evidenceBridge, nextNamedOccurrence, withWorkflowFunctions, workflowRunContext } = await import(`${PEW}/host-runtime.js`);
const { RunStore, structuralPath } = await import(`${PEW}/persistence.js`);
const { WorkflowRegistry } = await import(`${PEW}/registry.js`);
const { agentIdentityPath, executeShellCommand, shellIdentityPath } = await import(`${PEW}/execution.js`);
const { WorkflowError } = await import(`${PEW}/types.js`);
const { createLaunchSnapshot } = await import(`${PEW}/utils.js`);

const INPUT = baseInput();
const RUN = "r1";

// ---------------------------------------------------------------- the effects a run asks
/** The sends of a session are told apart by their prompts: the label is the session's. */
const agent = (prompt: string, worktree: string | null, session: string | null): Effect => ({ kind: "agent", label: session ?? prompt, step: "implement", model: "local/m:high", prompt, schema: null, worktree, session, retries: 0, guides: [] });
const shell = (label: string, cmd: string, worktree: string | null = null): Effect => ({ kind: "shell", label, worktree, cmd, bare: cmd, timeoutMs: 60_000 });
const open = (worktree: string): Effect => ({ kind: "openWorktree", worktree });
const ask = (name: string, prompt: string): Effect => ({ kind: "checkpoint", name, prompt, context: [], view: null });
const branch = (id: string, effects: readonly Effect[]): WaveBranchSpec<string[]> => {
  const at = (seen: string[]) => seen.length < effects.length
    ? { done: false as const, state: seen, effect: effects[seen.length] }
    : { done: true as const, outcome: { status: "completed" as const, payload: seen } };
  return { id, worktree: `slice-${id}`, start: () => at([]), advance: (seen, r) => at([...seen, said(r)]) };
};
const wave = (...branches: WaveBranchSpec<string[]>[]): Effect => ({ kind: "runWave", waveIndex: 0, branches: branches as WaveBranchSpec[] });

/** An outcome in short: what a shell printed, else its code; what a model or the owner said; the paths left out. */
function said(r: EffectResult): string {
  if (!r.ok) return r.code;
  const v = r.value as { stdout?: string; exitCode?: number; result?: string; approved?: boolean; path?: string; outcomes?: { id: string; payload: string[] }[] } | null;
  if (v?.outcomes !== undefined) return v.outcomes.map((o) => `${o.id}(${o.payload.join(" ")})`).join(" ");
  if (v?.approved !== undefined) return v.approved ? "yes" : "no";
  if (v?.path !== undefined) return "opened";
  return v?.stdout?.trim() || (v?.exitCode !== undefined ? `exit ${String(v.exitCode)}` : String(v?.result ?? v));
}

// ---------------------------------------------------------------- one run on disk, and the processes that work on it
interface Installation { readonly box: GitSandbox; readonly repo: string; readonly home: string }
const boxes: GitSandbox[] = [];
after(() => boxes.forEach((box) => box.remove()));

async function installation(): Promise<Installation> {
  const box = gitSandbox("sdlc-record-");
  boxes.push(box);
  const git = box.git(box.dir);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const home = join(box.base, "home");
  const state = { id: RUN, workflowName: "sdlc-hybrid", cwd: box.dir, sessionId: "s", state: "running", agentSessions: [], agents: [] };
  const snapshot = createLaunchSnapshot({ script: "", args: INPUT, metadata: { name: "sdlc-hybrid", description: "" }, settings: { concurrency: 4 }, models: [], tools: [], agentConfigurations: {}, schemas: [] });
  await new RunStore(box.dir, "s", RUN, home).create(state, snapshot);
  return { box, repo: box.dir, home };
}

/** The world outside of pew, asked live only. `never` leaves the process as a KILL does: what it had begun has no answer. */
interface Outside {
  model?(prompt: string, stop: Stop): string | Promise<string>;
  /** Before a shell runs, and when it has ended, before pew stores its result. */
  shell?(command: string, stop: Stop): void | Promise<void>;
  shellEnded?(command: string, stop: Stop): void | Promise<void>;
  owner?(prompt: string): boolean;
}
interface Stop {
  /** pi is killed here. */
  readonly kill: () => Promise<never>;
  /** pew's shutdown: the run is marked, then its signal aborts. */
  readonly shutdown: () => Promise<void>;
}
interface Life {
  /** Every outcome the core got, in short. */
  readonly told: string[];
  /** What was asked live. */
  readonly live: string[];
  /** `killed`, the code of a rejection, else the result's status and message. */
  readonly end: string;
}

/** One process on the run: until its end, or its stop. */
async function life({ repo, home }: Installation, effects: readonly Effect[], outside: Outside = {}): Promise<Life> {
  const store = new RunStore(repo, "s", RUN, home);
  const lifecycle = new RunLifecycle();
  const abort = new AbortController();
  const live: string[] = [];
  const told: string[] = [];
  let killed: () => void = () => undefined;
  const dead = new Promise<string>((done) => { killed = () => done("killed"); });
  const stop: Stop = {
    kill: () => (killed(), new Promise<never>(() => undefined)),
    shutdown: async () => (await lifecycle.terminal("interrupted"), abort.abort()),
  };

  /** pew's host: a call is answered by what is stored under its path, else it runs and what it gives is stored; a failure is not. */
  const stored = async (path: string, run: () => Promise<unknown>): Promise<unknown> => {
    await lifecycle.enter();
    try {
      const replayed = await store.replay(path);
      if (replayed !== undefined) return replayed.value;
      const value = await run();
      await store.complete(path, value);
      return value;
    } finally {
      await lifecycle.leave();
    }
  };
  const checkpoints = new Map<string, number>();
  const bridge = {
    agent: (prompt: string, _options: unknown, _signal: AbortSignal, identity: object) =>
      stored(agentIdentityPath(identity), async () => (live.push(`model ${prompt}`), outside.model?.(prompt, stop) ?? `${prompt} done`)),
    shell: (command: string, options: object, signal: AbortSignal, identity: { worktreeOwner?: string }) =>
      stored(shellIdentityPath(identity), async () => {
        live.push(`shell ${command}`);
        await outside.shell?.(command, stop);
        const result: unknown = await executeShellCommand(command, options, signal, identity.worktreeOwner === undefined ? repo : (await store.worktree(identity.worktreeOwner)).path);
        await outside.shellEnded?.(command, stop);
        return result;
      }),
    checkpoint: async ({ name, ...rest }: { name: string; prompt: string }) => {
      const label = nextNamedOccurrence(checkpoints, name);
      const path = structuralPath("checkpoint", label);
      const known = await store.awaitCheckpoint({ ...rest, name: label, path });
      if (known !== undefined) return known;
      live.push(`owner ${rest.prompt}`);
      await store.answerCheckpoint(label, outside.owner?.(rest.prompt) ?? true);
      return store.awaitCheckpoint({ ...rest, name: label, path });
    },
    worktree: async (owner: string) => store.worktree(owner),
    evidence: evidenceBridge(store, lifecycle),
    phase: () => undefined,
  };

  const end: SdlcResult = { ...resultOf(initialFacts(INPUT, true), "completed", "the end of the list"), usageError: "none here" };
  const at = (i: number) => ({ state: { phase: "design" as const, run: initialFacts(INPUT, true), sub: i }, ...(i < effects.length ? { effect: effects[i], result: null } : { effect: null, result: end }) });
  const machine = {
    start: () => at(0),
    advance: (state: RunState, r: EffectResult, cfg: SdlcConfig) => (state.end !== undefined ? advance(state, r, cfg) : (told.push(said(r)), at((state.sub as number) + 1))),
  } as unknown as Machine;
  const record = makeEffectRecord();
  const deps = {
    io: { env: {}, home, readFile: async () => JSON.stringify(defaultConfig()) },
    launches: { agentDir: join(home, ".pi", "agent"), consume: async () => ({ status: "ok", version: "1.0.0", resumed: false }) },
    configs: { keep: () => () => undefined }, runs: new Map<string, string>(), version: "1.0.0", owner: { end: async (_run: unknown, q: Question) => void live.push(`owner ${q.dialog}`) }, budgetMarks: { take: () => undefined }, contextTokens: makeContextTokenEntries(),
    RunStore, sleep: async () => undefined, machine, record,
  } as unknown as SdlcHybridDeps;
  const registry = new WorkflowRegistry();
  registry.register({ version: "0.0.0", headline: "pi-sdlc", functions: { sdlcHybrid: makeSdlcHybrid(deps), [EFFECT_FUNCTION]: record.fn } });
  const run = workflowRunContext(repo, "s", RUN, { name: "sdlc-hybrid", description: "" }, INPUT, abort.signal);
  const functions = withWorkflowFunctions(bridge, store, run, registry);
  const ended = functions.function("sdlcHybrid", INPUT, abort.signal, { path: structuralPath("function", "sdlcHybrid", "1"), structuralPath: [], occurrence: 1 })
    .then((r: SdlcResult) => `${r.status}: ${r.message}`, (e: { code?: string }) => e.code ?? String(e));
  return { end: await Promise.race([dead, ended]), told: [...told], live: [...live] };
}

const DONE = "completed: the end of the list";
/** What is live after a kill at the first call that contains `at`. */
const killAt = (at: string): Outside => {
  const reach = (what: string, stop: Stop): Promise<never> | undefined => (what.includes(at) ? stop.kill() : undefined);
  return { model: (p, stop) => reach(p, stop) ?? `${p} done`, shell: (c, stop) => reach(c, stop) };
};

describe("a run resumed on pew's own record", { concurrency: true }, () => {
  const SESSION = [open("slice-a"), agent("red", "slice-a", "a-a0"), shell("one", "echo one", "slice-a"), agent("green", "slice-a", "a-a0"), shell("two", "echo two", "slice-a")];

  test("a session goes on: pew answers its red turn, the model is asked for the green one alone", async () => {
    const run = await installation();
    const first = await life(run, SESSION, killAt("green"));
    assert.deepEqual([first.end, first.live], ["killed", ["model red", "shell echo one", "model green"]]);
    const second = await life(run, SESSION);
    assert.equal(second.end, DONE);
    assert.deepEqual(second.live, ["model green", "shell echo two"]);
    assert.deepEqual(second.told, ["opened", "red done", "one", "green done", "two"]);
  });

  test("a failed agent, with and without a session, is not asked again, and every later answer belongs to its question", async () => {
    const run = await installation();
    const effects = [open("slice-a"), agent("red", "slice-a", "a-a0"), agent("recon", null, null), shell("one", "echo one"), agent("again", "slice-a", "a-a1"), shell("two", "echo two"), shell("three", "echo three")];
    const fails: Outside = { model: (p) => { if (p !== "again") throw new WorkflowError("AGENT_FAILED", "no answer"); return "ok now"; } };
    const first = await life(run, effects, { ...fails, shell: killAt("three").shell });
    assert.equal(first.end, "killed");
    const second = await life(run, effects); // now every model would answer
    assert.equal(second.end, DONE);
    assert.deepEqual(second.live, ["shell echo three"]);
    assert.deepEqual(second.told, ["opened", "AGENT_FAILED", "AGENT_FAILED", "one", "ok now", "two", "three"]);
  });

  test("the shell, and the agent without a session, that was cut has its own answer, not the one of the call before it", async () => {
    for (const [effects, live, told] of [
      [["one", "two", "three"].map((x) => shell(x, `echo ${x}`)), ["shell echo two", "shell echo three"], ["one", "two", "three"]],
      [["one", "two", "three"].map((x) => agent(x, null, null)), ["model two", "model three"], ["one done", "two done", "three done"]],
    ] as const) {
      const run = await installation();
      assert.equal((await life(run, effects, killAt("two"))).end, "killed");
      const second = await life(run, effects);
      assert.deepEqual([second.told, second.live], [told, live]);
    }
  });

  test("branches that come to their effects in another order than before the stop", async () => {
    const run = await installation();
    const work = (id: string) => branch(id, [open(`slice-${id}`), shell(`s:${id}`, `echo ${id}1`, `slice-${id}`), agent(`red ${id}`, `slice-${id}`, `${id}-a0`), agent(`green ${id}`, `slice-${id}`, `${id}-a0`), shell(`t:${id}`, `echo ${id}2`, `slice-${id}`)]);
    const effects = [wave(work("a"), work("b"), work("c")), shell("last", "echo last")];
    const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
    const begun = new Set<string>();
    const first = await life(run, effects, { shell: async (c, stop) => { // a, then b, then c; c's last shell is cut once the others are at theirs
      const [id, n] = c.replace("echo ", "");
      begun.add(id + n);
      while (n === "1" ? id !== "a" && !begun.has(id === "b" ? "a1" : "b1") : id === "c" && !(begun.has("a2") && begun.has("b2"))) await pause(5);
      if (c === "echo c2") await stop.kill();
    } });
    assert.equal(first.end, "killed");
    const second = await life(run, effects, { shell: (c) => pause(80 * "cba".indexOf(c.at(5) ?? "")) });
    assert.equal(second.end, DONE);
    const branches = ["a", "b", "c"].map((id) => `${id}(opened ${id}1 red ${id} done green ${id} done ${id}2)`).join(" ");
    assert.deepEqual(second.told, [branches, "last"]);
    assert.equal(second.live.filter((x) => x.startsWith("model")).length, 0, second.live.join(", "));
  });

  test("a wave of other slices, a shell with another command: no outcome reaches the core, nothing runs or is recorded before the owner is asked", async () => {
    const work = (id: string, cmd = `echo ${id}`) => branch(id, [open(`slice-${id}`), shell(`s:${id}`, cmd, `slice-${id}`), shell(`t:${id}`, cmd, `slice-${id}`)]);
    const all = (...waves: Effect[]): Effect[] => [shell("x", "echo x"), ...waves, shell("end", "echo end")];
    for (const [now, message] of [
      [all(wave(work("a"))), /The record has runWave 0 \(a, b\) where the run now asks for runWave 0 \(a\)\. The configuration or the build changed/],
      [all(wave(work("a"), work("b", "echo c"))), /The record has shell s:b where the run now asks for the same step with another command/],
    ] as const) {
      const run = await installation();
      assert.equal((await life(run, all(wave(work("a"), work("b"))), killAt("end"))).end, "killed");
      const other = await life(run, now); // its owner ends it
      assert.match(other.end, /^failed: pi-sdlc cannot continue the run /);
      assert.match(other.end, message);
      assert.deepEqual([other.told, other.live.length], [["x"], 1]);
      assert.match(other.live[0].replaceAll("\n", " "), message);
    }
  });

  test("an aborted invocation: the step in progress leaves nothing in the record, a finished one does", async () => {
    const run = await installation();
    const effects = [shell("one", "echo one"), shell("two", "sleep 0.2; echo two"), shell("three", "echo three")];
    const first = await life(run, effects, { shell: (c, stop) => void (c.includes("two") && setTimeout(() => void stop.shutdown(), 50)) });
    assert.deepEqual([first.end, first.told], ["CANCELLED", ["one"]]);
    const second = await life(run, effects);
    assert.equal(second.end, DONE);
    assert.deepEqual([second.told, second.live], [["one", "two", "three"], ["shell sleep 0.2; echo two", "shell echo three"]]);
  });

  /** Until `flag` exists it is ended by a TERM, as by the machine's. */
  const killable = (flag: string): string => `[ -e ${flag} ] || kill -TERM $$; echo two`;

  test("three shutdowns that end the same shell before pew, in the loop and in a branch: it is asked again each time, and its own answer counts", async () => {
    for (const inWave of [false, true]) {
      const run = await installation();
      const flag = join(run.box.base, "go");
      const own = [open("slice-a"), shell("one", "echo one", "slice-a"), shell("two", killable(flag), "slice-a"), shell("three", "echo three", "slice-a")];
      const effects = inWave ? [wave(branch("a", own), branch("b", [open("slice-b"), shell("b", "echo b", "slice-b")]))] : own;
      const down: Outside = { shellEnded: (c, stop) => (c === killable(flag) ? stop.shutdown() : undefined) };
      for (const n of [1, 2, 3]) {
        const cut = await life(run, effects, down);
        assert.deepEqual([cut.end, cut.told], ["CANCELLED", inWave ? [] : ["opened", "one"]], `shutdown ${String(n)}`);
        assert.equal(cut.live.filter((x) => x.includes("kill")).length, 1);
      }
      writeFileSync(flag, "");
      const last = await life(run, effects);
      assert.deepEqual([last.end, last.told], [DONE, inWave ? ["a(opened one two three) b(opened b)"] : ["opened", "one", "two", "three"]]);
      assert.equal(last.live.length, 2, last.live.join("; "));
    }
  });

  test("a command that ends itself by a signal runs twice, and that is its answer; a replay runs nothing", async () => {
    const run = await installation();
    const effects = [shell("one", killable("/nowhere")), shell("two", "echo two"), shell("three", "echo three")];
    const first = await life(run, effects, killAt("three"));
    assert.deepEqual([first.told, first.live.length], [["exit null", "two"], 4]);
    const second = await life(run, effects);
    assert.deepEqual([second.told, second.live], [["exit null", "two", "three"], ["shell echo three"]]);
  });

  test("two questions of one name: the owner is asked for both, or the run ends; an old Yes answers nothing", async () => {
    const [one, two] = [await installation(), await installation()];
    const effects = (second: string) => [ask("sdlc-x", "Go on?"), shell("one", "echo one"), ask(second, "Delete it all?"), shell("two", "echo two")];
    const owner = (p: string): boolean => p === "Go on?";
    for (const [run, second] of [[one, "sdlc-y"], [two, "sdlc-x"]] as const) assert.equal((await life(run, effects(second), { owner, ...killAt("one") })).end, "killed");
    const named = await life(one, effects("sdlc-y"), { owner });
    assert.deepEqual([named.told, named.live], [["yes", "one", "no", "two"], ["shell echo one", "owner Delete it all?", "shell echo two"]]);
    const same = await life(two, effects("sdlc-x"), { owner });
    assert.deepEqual([same.end, same.told], ["failed: programming error: the checkpoint sdlc-x is asked twice in a run", ["yes", "one"]]);
  });
});

// The configuration of a working run: its agents are prepared with the one the run has read when it was started or resumed, whatever
// becomes of the file. `activate` wires the workflow function and the two hooks as in production; pew's side of an agent (preparation,
// setup, the child's turns) is played here, and the machine only asks for two implement agents.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { activate } from "../src/adapter/activate.ts";
import type { Registration } from "../src/adapter/activate.ts";
import { EFFECT_FUNCTION } from "../src/adapter/effect-record.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import type { Machine } from "../src/core/machine.ts";
import { initialFacts, resultOf } from "../src/core/state.ts";
import type { Advance } from "../src/core/state.ts";
import type { Effect, SdlcResult } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import { baseInput } from "./support/sim.ts";

const INPUT = baseInput();
/** A configuration that can be told by what an implement agent gets: its instructions and its turns. */
const settings = (instructions: string, implementTurns: number): string => {
  const cfg = defaultConfig();
  cfg.steps.implement.instructions = instructions;
  cfg.budget.implementTurns = implementTurns;
  return JSON.stringify(cfg);
};
const OLD = settings("/old.md", 1);
const NEW = settings("/new.md", 2);
const WITH_OLD = "/old.md, 1 turns";
const WITH_NEW = "/new.md, 2 turns";
const BROKEN = "{";

const implement = (nth: number): Effect => ({
  kind: "agent", label: `implement:a:${nth}`, step: "implement", model: "m", prompt: "p", schema: null, worktree: null, session: null, retries: 0, guides: [],
});
const twoAgents = (): Machine => {
  const at = (i: number): Advance => {
    const state = { phase: "design" as const, run: initialFacts(INPUT, true), sub: i };
    return i < 2 ? { state, effect: implement(i), result: null } : { state, effect: null, result: resultOf(state.run, "failed", "the end") };
  };
  return { start: () => at(0), advance: (state) => at((state.sub as number) + 1) };
};

/** An installation in one pi process whose configuration file holds `file`. */
function installation(file: string) {
  const at = { file };
  let registered: Registration | undefined;
  const nothing = (): void => undefined;
  const pi = { on: nothing, registerCommand: nothing, registerEntryRenderer: nothing, appendEntry: nothing, getAllTools: () => [], getActiveTools: () => [], setActiveTools: nothing, sendUserMessage: nothing, sendMessage: nothing };
  const Node = class { addChild = nothing; };
  activate(pi, {
    register: (r) => void (registered = r),
    RunStore: class { async loadStatus() { return {}; } },
    source: "file:///x/index.ts",
    tui: { Box: Node, Text: Node, Markdown: Node, getMarkdownTheme: () => null } as never,
    system: { env: {}, home: "/h", readFile: async (p) => (p === "/h/.pi/agent/pi-sdlc/config.json" ? at.file : p) },
    factories: {
      makeSdlcHybrid: (d) => makeSdlcHybrid({ ...d, machine: twoAgents(), launches: { agentDir: "/h/.pi/agent", consume: async () => ({ status: "ok", version: d.version, resumed: false }) } }),
    },
  });
  assert.ok(registered !== undefined);
  const { functions, agentPreparationHooks: { sdlcStep }, agentSetupHooks: { sdlcTurns } } = registered;

  /** What pew does for an agent of the run `runId`; the child works until it is told to stop. */
  async function agent(runId: string, options: Record<string, unknown>): Promise<string> {
    const configuration = { tools: [], skills: [], extensions: [], systemPromptAppend: "" };
    await sdlcStep.prepare(configuration, { options });
    let turn: (event: { type: string }) => void = nothing;
    let turns = 0;
    let stopped = false;
    const session = { subscribe: (l: typeof turn) => ((turn = l), nothing), abort: async () => void (stopped = true), dispose: nothing };
    const setup = { options, transport: { id: "pi", createSession: async () => session } };
    await sdlcTurns.setup(setup, { run: { runId }, identity: {} });
    await setup.transport.createSession();
    for (;;) {
      turn({ type: "turn_start" });
      if (stopped) return `${configuration.systemPromptAppend}, ${turns} turns`;
      turns++;
      turn({ type: "turn_end" });
    }
  }

  /** Starts or resumes a run. Its first agent holds its answer until `goOn`. */
  function run(runId: string) {
    const agents: string[] = [];
    const stop = new AbortController();
    let release = nothing;
    const released = new Promise<void>((done) => { release = done; });
    let began = nothing;
    const works = new Promise<void>((done) => { began = done; });
    const ctx = makeFakeCtx({
      run: { runId, args: structuredClone(INPUT), signal: stop.signal },
      respond: async (call) => {
        if (call.op !== "agent") throw new Error(`programming error: ${call.op}`);
        agents.push(await agent(runId, call.options).catch((e: Error) => e.message));
        began();
        await released;
        if (stop.signal.aborted) throw workflowError("CANCELLED", "Workflow cancelled");
        return "done";
      },
    });
    ctx.functions[EFFECT_FUNCTION] = functions.sdlcEffect;
    const ended = functions.sdlcHybrid.run(structuredClone(INPUT), ctx);
    ended.catch(nothing); // told by `goOn`
    return { agents, works, stop: () => stop.abort(), goOn: (): Promise<SdlcResult> => (release(), ended) };
  }
  return { at, agent, run };
}

const FOREIGN = { sdlcStep: "implement", sdlcTurnToken: "t" };

describe("the configuration of a working run", () => {
  test("two runs work in one process, each with its own; a file broken in the middle does no harm", async () => {
    const pi = installation(OLD);
    const first = pi.run("r1");
    await first.works;
    pi.at.file = NEW;
    const second = pi.run("r2");
    await second.works;
    pi.at.file = BROKEN;
    await first.goOn();
    await second.goOn();
    assert.deepEqual(first.agents, [WITH_OLD, WITH_OLD]);
    assert.deepEqual(second.agents, [WITH_NEW, WITH_NEW]);
  });

  test("a run that is resumed in the same process takes the file's, also while its stopped invocation has not ended yet", async () => {
    const pi = installation(OLD);
    const stopped = pi.run("r1");
    await stopped.works;
    stopped.stop();
    pi.at.file = NEW;
    const resumed = pi.run("r1");
    await resumed.works;
    await assert.rejects(stopped.goOn(), { code: "CANCELLED" });
    pi.at.file = BROKEN;
    await resumed.goOn();
    assert.deepEqual(resumed.agents, [WITH_NEW, WITH_NEW]);
  });

  test("an agent of another workflow gets the file's, also while a run works, and fails if the file is broken", async () => {
    const pi = installation(OLD);
    const run = pi.run("r1");
    await run.works;
    pi.at.file = NEW;
    assert.equal(await pi.agent("other", FOREIGN), WITH_NEW);
    pi.at.file = BROKEN;
    await assert.rejects(pi.agent("other", FOREIGN), /^Error: sdlcStep: \/h\/\.pi\/agent\/pi-sdlc\/config\.json is not valid JSON/);
    await run.goOn();
  });

  for (const [how, end] of Object.entries({
    "has ended": async (run: { goOn(): Promise<unknown> }) => void (await run.goOn()),
    "was stopped": async (run: { goOn(): Promise<unknown>; stop(): void }) => (run.stop(), assert.rejects(run.goOn(), { code: "CANCELLED" })),
  })) {
    test(`nothing is kept of a run that ${how}`, async () => {
      const pi = installation(OLD);
      const run = pi.run("r1");
      await run.works;
      await end(run);
      pi.at.file = NEW;
      assert.equal(await pi.agent("r1", { sdlcStep: "implement", sdlcTurnToken: "r1:implement:a:2" }), WITH_NEW);
    });
  }
});

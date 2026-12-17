// The machine and the design phase (spec §13, §3 phases 1 and 2, §8, §15; plan M1.11). The machine
// is scripted: a responder answers every effect it emits, in the shapes the adapter will give
// (spec §14.3), and the tests read the effect sequence and the final result. The machine only
// dispatches on the current phase and hands over to the phase's successor; the dispatch tests run
// it over fake phase modules, so that no phase logic can hide in `machine.ts`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { c1Checkpoint, briefPrompt } from "../src/core/brief.ts";
import { GIT_TIMEOUT_MS } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, advance, createMachine, start } from "../src/core/machine.ts";
import { phaseDesign } from "../src/core/phase-design.ts";
import { contextListing, designPrompt, reconPrompt } from "../src/core/prompts.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { approvedDesign, finish, handOver, initialFacts, proceed } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import type { Design, Effect, EffectResult, RunInput, SdlcResult, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { utf8Bytes } from "../src/core/text.ts";
import { pewInput, validateCheckpoint } from "./support/pew-validation.ts";
import { USAGE } from "./support/usage-fixture.ts";

const TASK = "Add a --context flag to /sdlc-hybrid";
const INPUT: RunInput = { task: TASK, slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const SENTINEL = { path: "/agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md", bytes: 4096 };
const withContext: RunInput = { ...INPUT, startContext: [SENTINEL] };

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const RECON = "The command lives in src/adapter/command.ts; the design must decide where the copies go.";
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  acceptance: ["--context a.md b.md copies both", "no context is a [] startContext"],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
const OVERVIEW = "# A --context flag\n\nTier: standard.\n\n- Both files are copied.\n- Nothing else changes.\n";
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW_PATH = `${LAUNCH_DIR}/overview.md`;

/** What the usage reader reports (the shape is M1.16's; the machine only passes it on). */

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const gitHead = (stdout: string, exitCode: number | null = 0, stderr = ""): EffectResult =>
  ok({ exitCode, stdout, stderr });

/** What the responder answers per effect; each field is one scripted answer. */
interface Answers {
  head: EffectResult;
  phase: EffectResult;
  recon: EffectResult;
  design: EffectResult;
  brief: EffectResult;
  write: EffectResult;
  evidence: (label: string) => EffectResult;
  c1: EffectResult;
  c2: EffectResult;
  usage: EffectResult;
}

const happy = (): Answers => ({
  head: gitHead(`${HEAD}\n`),
  phase: ok(null),
  recon: ok(RECON),
  design: ok({ ...DESIGN }),
  brief: ok({ overview: OVERVIEW }),
  write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH] }),
  evidence: () => ok(null),
  c1: ok({ approved: true, viewWarning: null }),
  c2: ok({ approved: false, viewWarning: null }),
  usage: ok({ usage: USAGE, usageError: null }),
});

function respond(a: Answers, e: Effect): EffectResult {
  switch (e.kind) {
    case "shell": return a.head;
    case "phase": return a.phase;
    case "agent":
      if (e.step === "recon") return a.recon;
      if (e.step === "design") return a.design;
      if (e.step === "brief") return a.brief;
      throw new Error(`the design phase emitted an agent for step ${e.step}`);
    case "evidence": return a.evidence(e.label);
    case "writeFiles": return a.write;
    case "checkpoint": return e.name === "sdlc-approve-design" ? a.c1 : a.c2;
    case "usage": return a.usage;
    default: throw new Error(`the design phase emitted a ${e.kind} effect`);
  }
}

interface Machine {
  start: typeof start;
  advance: typeof advance;
}

interface Driven {
  effects: Effect[];
  result: SdlcResult;
  /** The state the machine returned with the result. */
  last: Advance;
  /** The state that carried the run's last effect (the usage read). */
  pending: RunState;
}

/** Runs the machine to its result; every effect is answered by `a`. */
function drive(input: RunInput, cfg: SdlcConfig, a: Answers, m: Machine): Driven {
  const effects: Effect[] = [];
  let adv: Advance = m.start(input, cfg);
  let pending = adv.state;
  while (adv.effect !== null) {
    assert.ok(effects.length < 40, "the run does not end");
    effects.push(adv.effect);
    pending = adv.state;
    adv = m.advance(adv.state, respond(a, adv.effect), cfg);
  }
  return { effects, result: adv.result, last: adv, pending };
}

/** Runs on from `adv`, answering the usage effect and nothing else (any other effect fails the test). */
function finishFrom(adv: Advance, cfg: SdlcConfig, m: Machine, usage: EffectResult = ok({ usage: USAGE, usageError: null })): SdlcResult {
  for (let i = 0; i < 3 && adv.effect !== null; i++) {
    assert.deepEqual(adv.effect, { kind: "usage" });
    adv = m.advance(adv.state, usage, cfg);
  }
  assert.equal(adv.effect, null, "the run ends after its usage read");
  return adv.result;
}

/** A successor that records the facts it is started with and ends the run at once, with the usage
 * read (as finalize will: the machine reads it only for a result that has none). */
function recordingPlan(seen: RunFacts[]): Phase {
  return {
    next: null,
    start(run) {
      seen.push(run);
      const done = finish({ phase: "plan", run, sub: null }, "completed", "plan stub");
      return { ...done, result: { ...done.result, usage: USAGE } };
    },
    advance(state) {
      return finish(state, "failed", "the plan stub is never advanced");
    },
  };
}

/** The design phase and a recording stand-in for the plan phase (a later task). */
function withPlan(seen: RunFacts[] = []): Machine {
  return createMachine({ design: phaseDesign, plan: recordingPlan(seen) });
}

/** Runs to the hand-over and returns what the plan phase was started with. */
function handedOver(input: RunInput, cfg: SdlcConfig, a: Answers): { effects: Effect[]; run: RunFacts } {
  const seen: RunFacts[] = [];
  const { effects, result } = drive(input, cfg, a, withPlan(seen));
  assert.equal(result.message, "plan stub", "the run reached the plan phase");
  assert.equal(seen.length, 1);
  return { effects, run: seen[0] };
}

const agentOf = (effects: readonly Effect[], step: string): Extract<Effect, { kind: "agent" }> => {
  const e = effects.find((x) => x.kind === "agent" && x.step === step);
  if (e === undefined || e.kind !== "agent") throw new Error(`no agent effect for ${step}`);
  return e;
};
const checkpoints = (effects: readonly Effect[]): Extract<Effect, { kind: "checkpoint" }>[] =>
  effects.filter((e): e is Extract<Effect, { kind: "checkpoint" }> => e.kind === "checkpoint");

/** Per-tier aliases for the three design roles, so that the tier a cell was read at shows. */
function tieredConfig(): SdlcConfig {
  const cfg = defaultConfig();
  for (const role of ["recon", "design", "brief"]) {
    cfg.workflows.hybrid.models[role] = { low: `${role}-low`, standard: `${role}-std`, critical: `${role}-crit` };
  }
  return cfg;
}

function deepFreeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

/** A result is strict JSON with exactly the schema's keys (spec §15). */
function assertResultShape(r: SdlcResult): void {
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
  assert.deepEqual(Object.keys(r).sort(), [...SCHEMAS.sdlcResult.required].sort());
}

describe("start", () => {
  test("the first effect reads the launch HEAD, outside every scope", () => {
    const adv = start(INPUT, defaultConfig());
    assert.deepEqual(adv.effect, {
      kind: "shell", label: "launch-head", cmd: "git rev-parse HEAD", worktree: null, timeoutMs: GIT_TIMEOUT_MS,
    });
    assert.equal(adv.result, null);
    assert.equal(adv.state.phase, "design");
  });

  test("the default machine registers the design phase and starts the same", () => {
    assert.ok(PHASES.design !== undefined);
    assert.deepEqual(createMachine(PHASES).start(INPUT, defaultConfig()), start(INPUT, defaultConfig()));
  });
});

describe("the happy path", () => {
  test("recon, design, brief, write, C1 and C2 in order, then the plan phase starts", () => {
    const cfg = defaultConfig();
    const { effects } = handedOver(INPUT, cfg, happy());
    assert.deepEqual(effects, [
      { kind: "shell", label: "launch-head", cmd: "git rev-parse HEAD", worktree: null, timeoutMs: GIT_TIMEOUT_MS },
      { kind: "phase", name: "design" },
      {
        kind: "agent", label: "recon:-:0", step: "recon", model: "sdlc-hybrid-recon", prompt: reconPrompt(INPUT),
        schema: null, worktree: null, session: null, retries: 0,
      },
      {
        kind: "agent", label: "design:-:0", step: "design", model: "sdlc-hybrid-design",
        prompt: designPrompt(INPUT, RECON), schema: "design", worktree: null, session: null, retries: 0,
      },
      { kind: "evidence", label: "design", content: JSON.stringify(DESIGN, null, 2) },
      {
        kind: "agent", label: "brief:-:0", step: "brief", model: "sdlc-hybrid-brief",
        prompt: briefPrompt(TASK, DESIGN, "standard", undefined, []), schema: "brief", worktree: null,
        session: null, retries: 1,
      },
      { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": OVERVIEW } },
      { kind: "evidence", label: "overview", content: OVERVIEW },
      { kind: "checkpoint", ...c1Checkpoint(DESIGN, "standard", OVERVIEW_PATH, OVERVIEW) },
      {
        kind: "checkpoint", name: "sdlc-raise-critical",
        prompt: "Raise this run to tier critical? It is at tier standard.", context: [], view: null,
      },
    ]);
  });

  test("the plan phase starts with everything the design phase learned", () => {
    const { run } = handedOver(INPUT, defaultConfig(), happy());
    assert.deepEqual(run, {
      input: INPUT,
      launchHead: HEAD,
      launchDir: LAUNCH_DIR,
      overview: { path: OVERVIEW_PATH, text: OVERVIEW },
      design: DESIGN,
      tier: "standard",
      warnings: [],
      evidence: [
        { label: "design", content: JSON.stringify(DESIGN, null, 2) },
        { label: "overview", content: OVERVIEW },
      ],
      plan: null,
      worktrees: [],
      baseline: null,
      slices: [],
    });
  });

  test("recon and design list the starting context", () => {
    const { effects } = handedOver(withContext, defaultConfig(), happy());
    const listing = contextListing(withContext.startContext);
    assert.ok(listing !== "");
    for (const step of ["recon", "design", "brief"]) {
      assert.ok(agentOf(effects, step).prompt.includes(listing), `${step} lists the context`);
    }
    assert.equal(agentOf(effects, "recon").prompt, reconPrompt(withContext));
    assert.equal(agentOf(effects, "design").prompt, designPrompt(withContext, RECON));
    assert.equal(agentOf(effects, "brief").prompt, briefPrompt(TASK, DESIGN, "standard", undefined, withContext.startContext));
  });

  test("C1 names the path the writeFiles result gave, and its dir is kept as the launch dir", () => {
    const a = happy();
    a.write = ok({ dir: "/other/launch/n-1", files: ["/other/launch/n-1/overview.md"] });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    const [c1] = checkpoints(effects);
    assert.equal(c1.view, "/other/launch/n-1/overview.md");
    assert.ok(c1.prompt.endsWith("Overview: /other/launch/n-1/overview.md"));
    assert.equal(run.launchDir, "/other/launch/n-1");
    assert.equal(run.overview?.path, "/other/launch/n-1/overview.md");
  });

  test("both checkpoints pass pew's checkpoint validation", () => {
    const { effects } = handedOver(INPUT, defaultConfig(), happy());
    const cps = checkpoints(effects);
    assert.equal(cps.length, 2);
    for (const cp of cps) validateCheckpoint(pewInput(cp));
  });

  test("a display warning of C1 becomes a warning of the run and the run goes on", () => {
    const a = happy();
    a.c1 = ok({ approved: true, viewWarning: "the overview could not be shown" });
    const { run } = handedOver(INPUT, defaultConfig(), a);
    assert.deepEqual(run.warnings, ["the overview could not be shown"]);
  });

  test("a viewWarning that is no text is no warning", () => {
    for (const viewWarning of [42, "", undefined, { a: 1 }]) {
      const a = happy();
      a.c1 = ok({ approved: true, viewWarning });
      assert.deepEqual(handedOver(INPUT, defaultConfig(), a).run.warnings, []);
    }
  });
});

describe("models", () => {
  test("recon and design read the standard cell, or the floor's when it is higher; brief reads the effective tier", () => {
    const cfg = tieredConfig();
    const { effects } = handedOver(INPUT, cfg, happy());
    assert.equal(agentOf(effects, "recon").model, "recon-std");
    assert.equal(agentOf(effects, "design").model, "design-std");
    assert.equal(agentOf(effects, "brief").model, "brief-std");

    const floored = handedOver({ ...INPUT, tierFloor: "critical" }, cfg, happy());
    assert.equal(agentOf(floored.effects, "recon").model, "recon-crit");
    assert.equal(agentOf(floored.effects, "design").model, "design-crit");
    assert.equal(agentOf(floored.effects, "brief").model, "brief-crit");

    const low = happy();
    low.design = ok({ ...DESIGN, tier: "low" });
    const lowRun = handedOver({ ...INPUT, tierFloor: "low" }, cfg, low);
    assert.equal(agentOf(lowRun.effects, "recon").model, "recon-std", "a floor never lowers the cell");
    assert.equal(agentOf(lowRun.effects, "brief").model, "brief-low");
  });
});

describe("tier", () => {
  test("the floor raises the proposal; the brief and C1 use the effective tier", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, tier: "low" });
    const input: RunInput = { ...INPUT, tierFloor: "standard" };
    const { effects, run } = handedOver(input, defaultConfig(), a);
    const design = { ...DESIGN, tier: "low" as Tier };
    assert.equal(agentOf(effects, "brief").prompt, briefPrompt(TASK, design, "standard", "standard", []));
    const [c1] = checkpoints(effects);
    assert.deepEqual(c1, { kind: "checkpoint", ...c1Checkpoint(design, "standard", OVERVIEW_PATH, OVERVIEW) });
    assert.ok(c1.prompt.includes("at tier standard?"));
    assert.equal(run.tier, "standard");
    assert.equal(run.design?.tier, "low", "the proposal is kept as it was");
  });

  const names = (effects: readonly Effect[]): string[] => checkpoints(effects).map((c) => c.name);
  const ASK = ["sdlc-approve-design", "sdlc-raise-critical"];
  const ONLY_C1 = ["sdlc-approve-design"];

  test("C2 is offered after C1 at a tier below critical; declined, the tier stays", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.askRaiseToCritical = true;
    const { effects, run } = handedOver(INPUT, cfg, happy());
    assert.deepEqual(names(effects), ASK);
    assert.equal(run.tier, "standard");
  });

  test("C2 approved makes the tier critical, and the design's proposal is kept", () => {
    const a = happy();
    a.c2 = ok({ approved: true, viewWarning: null });
    const { run } = handedOver(INPUT, defaultConfig(), a);
    assert.equal(run.tier, "critical");
    assert.equal(run.design?.tier, "standard");
  });

  test("C2 is not offered when askRaiseToCritical is off", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.askRaiseToCritical = false;
    const a = happy();
    a.c2 = ok({ approved: true, viewWarning: null });
    const { effects, run } = handedOver(INPUT, cfg, a);
    assert.deepEqual(names(effects), ONLY_C1);
    assert.equal(run.tier, "standard");
  });

  test("C2 is not offered when the design proposes critical", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, tier: "critical" });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    assert.deepEqual(names(effects), ONLY_C1);
    assert.equal(run.tier, "critical");
  });

  test("C2 is not offered when the floor is critical", () => {
    const { effects, run } = handedOver({ ...INPUT, tierFloor: "critical" }, defaultConfig(), happy());
    assert.deepEqual(names(effects), ONLY_C1);
    assert.equal(run.tier, "critical");
  });

  test("C2 names the tier the run is at", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, tier: "low" });
    const { effects } = handedOver(INPUT, defaultConfig(), a);
    const c2 = checkpoints(effects)[1];
    assert.equal(c2.prompt, "Raise this run to tier critical? It is at tier low.");
  });
});

describe("rejection", () => {
  test("C1 rejected ends the run as rejected, with C2 never asked", () => {
    const a = happy();
    a.c1 = ok({ approved: false, viewWarning: null });
    const { effects, result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.deepEqual(checkpoints(effects).map((c) => c.name), ["sdlc-approve-design"]);
    assert.deepEqual(result, {
      status: "rejected", tier: "standard", featureBranch: null, partialBranch: null, checks: [], slices: [],
      worktrees: [], warnings: [], cleanup: null, usage: USAGE, usageError: null, evidence: ["design", "overview"],
      archive: null, overview: OVERVIEW_PATH, launchDir: LAUNCH_DIR, message: result.message,
    });
    assert.match(result.message, /rejected at C1/);
    assertResultShape(result);
    assert.deepEqual(effects.at(-1), { kind: "usage" }, "the usage is read before the result, as for every status");
    assert.equal(effects.filter((e) => e.kind === "usage").length, 1);
  });

  test("a display warning of a rejected C1 is in the result", () => {
    const a = happy();
    a.c1 = ok({ approved: false, viewWarning: "the overview could not be shown" });
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.equal(result.status, "rejected");
    assert.deepEqual(result.warnings, ["the overview could not be shown"]);
  });

  test("C2 declined is no rejection", () => {
    const { result } = drive(INPUT, defaultConfig(), happy(), withPlan());
    assert.equal(result.status, "completed");
  });
});

describe("failures", () => {
  const cases: {
    name: string;
    answers: Partial<Answers>;
    message: RegExp;
    evidence: string[];
    reachedLaunchDir: boolean;
  }[] = [
    { name: "git rev-parse HEAD exits non-zero", answers: { head: gitHead("", 128, "fatal: not a repository") }, message: /launch HEAD.*exited 128.*not a repository/, evidence: [], reachedLaunchDir: false },
    { name: "git rev-parse HEAD is ended by a signal", answers: { head: gitHead("", null) }, message: /launch HEAD.*ended by a signal/, evidence: [], reachedLaunchDir: false },
    { name: "git rev-parse HEAD prints no commit id", answers: { head: gitHead("HEAD\n") }, message: /launch HEAD.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the shell effect fails", answers: { head: err("SHELL_FAILED", "spawn error") }, message: /launch HEAD.*SHELL_FAILED.*spawn error/, evidence: [], reachedLaunchDir: false },
    { name: "the phase effect fails", answers: { phase: err("CANCELLED", "cancelled") }, message: /phase design.*CANCELLED/, evidence: [], reachedLaunchDir: false },
    { name: "the recon agent fails", answers: { recon: err("AGENT_FAILED", "no answer") }, message: /recon.*AGENT_FAILED.*no answer/, evidence: [], reachedLaunchDir: false },
    { name: "the recon agent answers no text", answers: { recon: ok({ text: "x" }) }, message: /recon.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design agent fails", answers: { design: err("AGENT_TIMEOUT", "too slow") }, message: /design.*AGENT_TIMEOUT.*too slow/, evidence: [], reachedLaunchDir: false },
    { name: "the design is no Design", answers: { design: ok({ ...DESIGN, tier: "urgent" }) }, message: /design.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design lacks a field", answers: { design: ok({ title: "x" }) }, message: /design.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design evidence fails", answers: { evidence: () => err("RESULT_INVALID", "bad") }, message: /evidence design.*RESULT_INVALID/, evidence: [], reachedLaunchDir: false },
    { name: "the brief agent fails after its retry", answers: { brief: err("AGENT_FAILED", "twice") }, message: /brief.*AGENT_FAILED.*twice/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the brief is empty", answers: { brief: ok({ overview: "" }) }, message: /brief.*unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the brief is longer than the schema allows", answers: { brief: ok({ overview: "x".repeat(32769) }) }, message: /brief.*unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles fails", answers: { write: err("SHELL_FAILED", "disk full") }, message: /^writing overview\.md: SHELL_FAILED: disk full/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names no overview.md", answers: { write: ok({ dir: LAUNCH_DIR, files: [] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names a relative path", answers: { write: ok({ dir: LAUNCH_DIR, files: ["overview.md"] }) }, message: /overview\.md.*unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result puts overview.md outside its dir", answers: { write: ok({ dir: LAUNCH_DIR, files: ["/elsewhere/overview.md"] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result puts overview.md in a sibling dir that shares the prefix", answers: { write: ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}2/overview.md`] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names two overview.md paths", answers: { write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH, "/elsewhere/overview.md"] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names overview.md twice", answers: { write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH, OVERVIEW_PATH] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the overview evidence fails", answers: { evidence: (l) => (l === "overview" ? err("RESULT_INVALID", "bad") : ok(null)) }, message: /evidence overview.*RESULT_INVALID/, evidence: ["design"], reachedLaunchDir: true },
    { name: "C1 fails", answers: { c1: err("CANCELLED", "cancelled") }, message: /C1.*CANCELLED/, evidence: ["design", "overview"], reachedLaunchDir: true },
    { name: "C1 answers no decision", answers: { c1: ok({ approved: "yes" }) }, message: /C1.*unexpected result/, evidence: ["design", "overview"], reachedLaunchDir: true },
    { name: "C2 fails", answers: { c2: err("CANCELLED", "cancelled") }, message: /C2.*CANCELLED/, evidence: ["design", "overview"], reachedLaunchDir: true },
  ];

  for (const c of cases) {
    test(`${c.name} → failed`, () => {
      const a = { ...happy(), ...c.answers };
      const cfg = defaultConfig();
      const { effects, result } = drive(INPUT, cfg, a, withPlan());
      assert.equal(result.status, "failed");
      assert.match(result.message, c.message);
      assert.equal(result.launchDir, c.reachedLaunchDir ? LAUNCH_DIR : null);
      assert.equal(result.overview, c.reachedLaunchDir ? OVERVIEW_PATH : null);
      assert.deepEqual(result.evidence, c.evidence);
      assertResultShape(result);
      assert.deepEqual(result.usage, USAGE, "a failed run reports its usage too");
      assert.equal(result.usageError, null);
      assert.deepEqual(effects.filter((e) => e.kind === "usage"), [{ kind: "usage" }]);
      assert.deepEqual(effects.at(-1), { kind: "usage" }, "the usage is the last effect, before the result");
      assert.equal(effects.some((e) => e.kind === "agent" && e.step !== "recon" && e.step !== "design" && e.step !== "brief"), false);
    });
  }

  test("a failure after the design carries its tier", () => {
    const a = { ...happy(), brief: err("AGENT_FAILED", "x") };
    const { result } = drive({ ...INPUT, tierFloor: "critical" }, defaultConfig(), a, withPlan());
    assert.equal(result.status, "failed");
    assert.equal(result.tier, "critical");
    const early = drive(INPUT, defaultConfig(), { ...happy(), recon: err("AGENT_FAILED", "x") }, withPlan());
    assert.equal(early.result.tier, null);
  });

  test("a C1 path that leaves no room in the prompt fails the run instead of throwing, keeping what was written", () => {
    const a = happy();
    const dir = `/${"d".repeat(1100)}`;
    a.write = ok({ dir, files: [`${dir}/overview.md`] });
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.equal(result.status, "failed");
    assert.match(result.message, /^C1 prompt: the overview path/, "the message names C1 once");
    assert.equal(result.launchDir, dir);
    assert.equal(result.overview, `${dir}/overview.md`);
    assert.deepEqual(result.evidence, ["design", "overview"]);
  });
});

describe("determinism", () => {
  test("the same results give the same effects, on frozen inputs and a copied state", () => {
    const run = (input: RunInput, cfg: SdlcConfig, a: Answers, copy: boolean) => {
      const m = withPlan();
      const effects: Effect[] = [];
      let adv = m.start(input, cfg);
      while (adv.effect !== null) {
        effects.push(adv.effect);
        const state = copy ? structuredClone(adv.state) : adv.state;
        adv = m.advance(deepFreeze(state), respond(a, adv.effect), cfg);
      }
      return { effects, result: adv.result };
    };
    const first = run(deepFreeze(structuredClone(withContext)), deepFreeze(defaultConfig()), deepFreeze(happy()), false);
    const second = run(structuredClone(withContext), defaultConfig(), happy(), true);
    assert.deepEqual(first, second);
    assert.ok(first.effects.length > 8);
  });
});

/** A recording stand-in for a phase: it emits one effect per `advance` until its script runs out. */
function scripted(next: Phase["next"], log: string[], name: string, effects: Effect[]): Phase<number> {
  return {
    next,
    start(run) {
      log.push(`${name}.start`);
      return proceed({ phase: "design", run, sub: 0 }, effects[0]);
    },
    advance(state, result) {
      log.push(`${name}.advance ${JSON.stringify(result)}`);
      const i = state.sub + 1;
      return i < effects.length ? proceed({ ...state, sub: i }, effects[i]) : handOver(state);
    },
  };
}

describe("the machine holds no phase logic", () => {
  const ping = (name: string): Effect => ({ kind: "phase", name });

  test("it starts the first phase, dispatches results on the current phase and hands over to the successor", () => {
    const log: string[] = [];
    const design = scripted("plan", log, "design", [ping("d0"), ping("d1")]);
    const planPhase: Phase<number> = {
      next: null,
      start(run) {
        log.push("plan.start");
        return proceed({ phase: "plan", run, sub: 0 }, ping("p0"));
      },
      advance(state, result) {
        log.push(`plan.advance ${JSON.stringify(result)}`);
        return finish(state, "completed", "plan done");
      },
    };
    const m = createMachine({ design, plan: planPhase });
    const cfg = defaultConfig();
    let adv = m.start(INPUT, cfg);
    assert.deepEqual(adv.effect, ping("d0"));
    adv = m.advance(adv.state, ok(1), cfg);
    assert.deepEqual(adv.effect, ping("d1"));
    assert.equal(adv.state.phase, "design");
    adv = m.advance(adv.state, ok(2), cfg);
    assert.deepEqual(adv.effect, ping("p0"), "the successor's first effect, in the same step");
    assert.equal(adv.state.phase, "plan");
    adv = m.advance(adv.state, ok(3), cfg);
    assert.deepEqual(adv.effect, { kind: "usage" }, "the machine reads the usage of a result that has none");
    assert.equal(adv.result, null);
    adv = m.advance(adv.state, ok({ usage: USAGE, usageError: null }), cfg);
    assert.equal(adv.effect, null);
    assert.equal(adv.result?.status, "completed");
    assert.deepEqual(adv.result?.usage, USAGE);
    assert.deepEqual(log, [
      "design.start", 'design.advance {"ok":true,"value":1}', 'design.advance {"ok":true,"value":2}',
      "plan.start", 'plan.advance {"ok":true,"value":3}',
    ]);
  });

  test("a phase that is done at once hands over without an effect of its own", () => {
    const empty: Phase = { next: "plan", start: (run) => handOver({ phase: "design", run, sub: null }), advance: (s) => handOver(s) };
    const seen: RunFacts[] = [];
    const m = createMachine({ design: empty, plan: recordingPlan(seen) });
    const adv = m.start(INPUT, defaultConfig());
    assert.equal(adv.result?.message, "plan stub");
    assert.equal(seen[0].input, INPUT);
  });

  test("a successor that no table entry names fails the run", () => {
    const { result } = drive(INPUT, defaultConfig(), happy(), createMachine({ design: phaseDesign }));
    assert.equal(result.status, "failed");
    assert.match(result.message, /plan/);
    assert.equal(result.launchDir, LAUNCH_DIR, "the facts of the design phase are kept");
    assertResultShape(result);
  });

  test("a phase that ends with no successor and no result fails the run", () => {
    const dead: Phase = { next: null, start: (run) => handOver({ phase: "design", run, sub: null }), advance: (s) => handOver(s) };
    const { result } = drive(INPUT, defaultConfig(), happy(), createMachine({ design: dead }));
    assert.equal(result.status, "failed");
    assert.match(result.message, /design/);
    assert.deepEqual(result.usage, USAGE);
  });

  test("a hand-over cycle ends in a failed run", () => {
    const loop: Phase = { next: "design", start: (run) => handOver({ phase: "design", run, sub: null }), advance: (s) => handOver(s) };
    const { result } = drive(INPUT, defaultConfig(), happy(), createMachine({ design: loop }));
    assert.equal(result.status, "failed");
    assert.match(result.message, /cycle/);
  });

  test("a machine without the first phase fails at start; a state in an unknown phase fails at advance", () => {
    const empty = createMachine({});
    const cfg = defaultConfig();
    const { result } = drive(INPUT, cfg, happy(), empty);
    assert.equal(result.status, "failed");
    assert.match(result.message, /design/);
    const state: RunState = { phase: "slices", run: initialFacts(INPUT), sub: null };
    const lost = drive(INPUT, cfg, happy(), { start: () => proceed(state, { kind: "phase", name: "x" }), advance: empty.advance });
    assert.equal(lost.result.status, "failed");
    assert.match(lost.result.message, /slices/);
  });
});

describe("a launch dir with a trailing slash (spec §14.3 writes launch/<nonce>/)", () => {
  test("overview.md is the file in that dir; the dir is kept as the launch dir", () => {
    for (const dir of ["/agent/pi-sdlc/launch/n-1/", "/"]) {
      const a = happy();
      const path = `${dir.replace(/\/+$/, "")}/overview.md`;
      a.write = ok({ dir, files: [path] });
      const { run } = handedOver(INPUT, defaultConfig(), a);
      assert.equal(run.launchDir, dir);
      assert.equal(run.overview?.path, path);
    }
  });
});

describe("a brief's length counts code points, as JSON Schema's maxLength does", () => {
  const MAX = SCHEMAS.brief.properties.overview.maxLength;
  test("an overview of MAX astral characters (2 × MAX UTF-16 units) is accepted, MAX + 1 is not", () => {
    const a = happy();
    a.brief = ok({ overview: "😀".repeat(MAX) });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text, "😀".repeat(MAX));
    const b = happy();
    b.brief = ok({ overview: "😀".repeat(MAX + 1) });
    const { result } = drive(INPUT, defaultConfig(), b, withPlan());
    assert.equal(result.status, "failed");
    assert.match(result.message, /^brief: unexpected result/);
  });

  test("MAX plain characters are accepted", () => {
    const a = happy();
    a.brief = ok({ overview: "x".repeat(MAX) });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text.length, MAX);
  });
});

describe("messages that quote a tool are clipped (spec §11: the result stays within 50 KiB)", () => {
  const CAP = 1024;
  const wholePoints = (text: string): boolean => [...text].every((ch) => {
    const cp = ch.codePointAt(0) as number;
    return cp < 0xd800 || cp > 0xdfff;
  });

  test("a long pew error message is cut at a code-point boundary, within the cap, with an ellipsis", () => {
    for (const unit of ["x", "é", "€", "😀"]) {
      const a = { ...happy(), recon: err("AGENT_FAILED", unit.repeat(100_000)) };
      const { result } = drive(INPUT, defaultConfig(), a, withPlan());
      assert.match(result.message, /^recon: AGENT_FAILED: /);
      assert.ok(utf8Bytes(result.message) <= "recon: ".length + CAP, `${unit}: ${utf8Bytes(result.message)} bytes`);
      assert.ok(result.message.endsWith("…"));
      assert.ok(wholePoints(result.message), "no code point is cut in half");
    }
  });

  test("a short message is untouched", () => {
    const a = { ...happy(), recon: err("AGENT_FAILED", "no answer") };
    assert.equal(drive(INPUT, defaultConfig(), a, withPlan()).result.message, "recon: AGENT_FAILED: no answer");
  });

  test("the stderr of git is clipped by the same rule", () => {
    const a = { ...happy(), head: gitHead("", 128, "é".repeat(100_000)) };
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.ok(utf8Bytes(result.message) <= "launch HEAD: git rev-parse HEAD exited 128: ".length + CAP);
    assert.ok(result.message.endsWith("…"));
  });

  test("a display warning is clipped, in an approved and in a rejected run", () => {
    for (const approved of [true, false]) {
      const a = happy();
      a.c1 = ok({ approved, viewWarning: "w".repeat(100_000) });
      const { result } = drive(INPUT, defaultConfig(), a, withPlan());
      assert.equal(result.warnings.length, 1);
      assert.ok(utf8Bytes(result.warnings[0]) <= CAP);
      assert.ok(result.warnings[0].endsWith("…"));
    }
  });

  test("a usage error is clipped too", () => {
    const a = { ...happy(), usage: err("USAGE_UNREADABLE", "u".repeat(100_000)) };
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.ok(utf8Bytes(result.usageError ?? "") <= "usage: ".length + CAP);
  });
});

describe("usage on every terminal status (spec §11, §15: the machine reads it)", () => {
  const rejected = (): Answers => ({ ...happy(), c1: ok({ approved: false, viewWarning: null }) });
  const cases: [string, Answers, SdlcResult["status"]][] = [
    ["rejected at C1", rejected(), "rejected"],
    ["failed design", { ...happy(), design: err("AGENT_FAILED", "no design") }, "failed"],
    ["failed writeFiles", { ...happy(), write: err("SHELL_FAILED", "disk full") }, "failed"],
    ["failed before any agent", { ...happy(), head: err("SHELL_FAILED", "spawn error") }, "failed"],
  ];

  for (const [name, answers, status] of cases) {
    test(`${name}: exactly one usage effect, then the result with its report`, () => {
      const { effects, result } = drive(INPUT, defaultConfig(), answers, withPlan());
      assert.deepEqual(effects.filter((e) => e.kind === "usage"), [{ kind: "usage" }]);
      assert.deepEqual(effects.at(-1), { kind: "usage" });
      assert.equal(result.status, status);
      assert.deepEqual(result.usage, USAGE);
      assert.equal(result.usageError, null);
    });
  }

  test("a usage that cannot be read sets usageError and leaves the status alone", () => {
    for (const [answers, status] of [[rejected(), "rejected"], [{ ...happy(), design: err("AGENT_FAILED", "x") }, "failed"]] as const) {
      const a = { ...answers, usage: err("USAGE_UNREADABLE", "the store is gone") };
      const { result } = drive(INPUT, defaultConfig(), a, withPlan());
      assert.equal(result.status, status);
      assert.equal(result.usage, null);
      assert.equal(result.usageError, "usage: USAGE_UNREADABLE: the store is gone");
      assertResultShape(result);
    }
  });

  test("a report that carries its own usageError (agents still running) is passed on", () => {
    const a = { ...rejected(), usage: ok({ usage: null, usageError: "agent implement:s1:0 is still running" }) };
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.equal(result.status, "rejected");
    assert.equal(result.usage, null);
    assert.equal(result.usageError, "agent implement:s1:0 is still running");
  });

  test("a usage value of no known shape is a usageError, never a throw", () => {
    for (const value of ["nope", null, 7, {}, { usage: null, usageError: null }, { usage: USAGE, usageError: "both" }, { usage: 3, usageError: null }, { usage: null, usageError: "" }]) {
      const { result } = drive(INPUT, defaultConfig(), { ...rejected(), usage: ok(value) }, withPlan());
      assert.equal(result.status, "rejected");
      assert.equal(result.usage, null);
      assert.match(result.usageError ?? "", /^usage: unexpected result/, JSON.stringify(value));
    }
  });

  test("a phase that read the usage itself is not read again", () => {
    for (const patch of [{ usage: USAGE }, { usageError: "usage: the store is gone" }]) {
      const done: Phase = {
        next: null,
        start(run) {
          const f = finish({ phase: "design", run, sub: null }, "completed", "read");
          return { ...f, result: { ...f.result, ...patch } };
        },
        advance: (state) => finish(state, "failed", "never advanced"),
      };
      const adv = createMachine({ design: done }).start(INPUT, defaultConfig());
      assert.equal(adv.effect, null);
      assert.equal(adv.result?.status, "completed");
      assert.deepEqual(adv.result?.usage ?? null, "usage" in patch ? USAGE : null);
    }
  });

  test("the machine's own failures read the usage too", () => {
    const m = createMachine({});
    const adv = m.start(INPUT, defaultConfig());
    assert.deepEqual(adv.effect, { kind: "usage" });
    const result = finishFrom(adv, defaultConfig(), m);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.usage, USAGE);
  });
});

describe("a finished run stays finished (sealed)", () => {
  const rejected = (): Answers => ({ ...happy(), c1: ok({ approved: false, viewWarning: null }) });
  const runs: [string, Answers][] = [
    ["rejected", rejected()],
    ["failed", { ...happy(), brief: err("AGENT_FAILED", "twice") }],
    ["completed (the stand-in plan phase read the usage itself)", happy()],
  ];
  const replays: EffectResult[] = [
    ok({ approved: true, viewWarning: null }), ok({ usage: { other: 1 }, usageError: null }), ok(null), err("CANCELLED", "late"),
  ];

  for (const [name, answers] of runs) {
    test(`the state of a ${name} run advances to the same result and no effect`, () => {
      const m = withPlan();
      const cfg = defaultConfig();
      const { result, last } = drive(INPUT, cfg, answers, m);
      for (const replay of replays) {
        const again = m.advance(last.state, replay, cfg);
        assert.equal(again.effect, null);
        assert.deepEqual(again.result, result);
        assert.deepEqual(again.state, last.state);
      }
    });
  }

  test("a decision replayed to the run that waits for its usage does not revive it (no C2, no plan)", () => {
    const m = withPlan();
    const cfg = defaultConfig();
    const { pending } = drive(INPUT, cfg, rejected(), m);
    const adv = m.advance(pending, ok({ approved: true, viewWarning: null }), cfg);
    assert.equal(adv.effect, null, "the usage slot takes the replayed result and ends the run");
    assert.equal(adv.result?.status, "rejected");
    assert.match(adv.result?.usageError ?? "", /^usage: unexpected result/);
  });

  test("a state is plain data: a copy of the finished state is as sealed", () => {
    const m = withPlan();
    const cfg = defaultConfig();
    const { result, last } = drive(INPUT, cfg, rejected(), m);
    const again = m.advance(structuredClone(last.state), ok(null), cfg);
    assert.deepEqual(again.result, result);
  });
});

describe("a malformed sub-state fails the run instead of throwing (the state is plain data an adapter may copy)", () => {
  const cfg = defaultConfig();
  const m = createMachine(PHASES);
  const bad: [string, unknown][] = [
    ["an unknown step", { step: "bogus" }],
    ["null", null],
    ["a string", "recon"],
    ["no step", {}],
    ["a step that is no string", { step: 3 }],
    ["a write step without its overview", { step: "write" }],
    ["an inherited key as the step", { step: "toString" }],
  ];
  for (const [name, sub] of bad) {
    test(`${name}`, () => {
      const state: RunState = { phase: "design", run: initialFacts(INPUT), sub };
      const result = finishFrom(m.advance(state, ok(null), cfg), cfg, m);
      assert.equal(result.status, "failed");
      assert.match(result.message, /^design phase: unknown sub-state/);
    });
  }

  test("a step that needs the design, in a state without it, fails", () => {
    for (const step of ["design_evidence", "overview_evidence", "c1"]) {
      const state: RunState = { phase: "design", run: initialFacts(INPUT), sub: { step } };
      const result = finishFrom(m.advance(state, ok({ approved: true, viewWarning: null }), cfg), cfg, m);
      assert.equal(result.status, "failed", step);
      assert.match(result.message, /design phase: .*(no design|no overview)/, step);
    }
  });

  test("a design phase advanced after its end fails", () => {
    const state: RunState = { phase: "design", run: initialFacts(INPUT), sub: { step: "approved" } };
    const result = finishFrom(m.advance(state, ok(null), cfg), cfg, m);
    assert.equal(result.status, "failed");
    assert.match(result.message, /advanced after its end/);
  });
});

describe("approvedDesign: the one narrowing of the hand-over from the design phase (a later phase's seam)", () => {
  test("it gives the facts every later phase needs, without a null", () => {
    const { run } = handedOver(INPUT, defaultConfig(), happy());
    assert.deepEqual(approvedDesign(run), {
      launchHead: HEAD, launchDir: LAUNCH_DIR, overview: { path: OVERVIEW_PATH, text: OVERVIEW }, design: DESIGN, tier: "standard",
    });
  });

  test("it carries the effective tier, raised by C2", () => {
    const a = happy();
    a.c2 = ok({ approved: true, viewWarning: null });
    const { run } = handedOver(INPUT, defaultConfig(), a);
    assert.equal(approvedDesign(run)?.tier, "critical");
  });

  test("it is null when any of the facts is missing", () => {
    const { run } = handedOver(INPUT, defaultConfig(), happy());
    assert.equal(approvedDesign(initialFacts(INPUT)), null);
    for (const key of ["launchHead", "launchDir", "overview", "design", "tier"] as const) {
      assert.equal(approvedDesign({ ...run, [key]: null }), null, key);
    }
  });

  /** A later phase: it starts from the approved design, or fails the run (never throws). */
  const nextPhase: Phase = {
    next: null,
    start(run) {
      const approved = approvedDesign(run);
      const state: RunState = { phase: "plan", run, sub: null };
      if (approved === null) return finish(state, "failed", "plan phase: started without an approved design");
      const done = finish(state, "completed", `plan for ${approved.design.title} at ${approved.tier}`);
      return { ...done, result: { ...done.result, usage: USAGE } };
    },
    advance: (state) => finish(state, "failed", "never advanced"),
  };

  test("a successor that starts after the design phase has what it needs", () => {
    const { result } = drive(INPUT, defaultConfig(), happy(), createMachine({ design: phaseDesign, plan: nextPhase }));
    assert.equal(result.status, "completed");
    assert.equal(result.message, "plan for A --context flag at standard");
  });

  test("a successor started with facts that lack the design fails the run, and does not throw", () => {
    const handsOver: Phase = { next: "plan", start: (run) => handOver({ phase: "design", run, sub: null }), advance: (s) => handOver(s) };
    const { result } = drive(INPUT, defaultConfig(), happy(), createMachine({ design: handsOver, plan: nextPhase }));
    assert.equal(result.status, "failed");
    assert.equal(result.message, "plan phase: started without an approved design");
  });
});

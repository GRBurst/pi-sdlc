// The machine and the design phase (spec §13, §3 phases 1 and 2, §8, §15; plan M1.11). The machine
// is scripted: a responder answers every effect it emits, in the shapes the adapter will give
// (spec §14.3), and the tests read the effect sequence and the final result. The machine only
// dispatches on the current phase and hands over to the phase's successor; the dispatch tests run
// it over fake phase modules, so that no phase logic can hide in `machine.ts`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { c1Checkpoint, briefPrompt } from "../src/core/brief.ts";
import { GIT_TIMEOUT_MS, readCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, advance, createMachine, start } from "../src/core/machine.ts";
import { phaseDesign } from "../src/core/phase-design.ts";
import type { SignalFloorBasis } from "../src/core/routing.ts";
import { contextListing, designPrompt, reconPrompt } from "../src/core/prompts.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { approvedDesign, finish, handOver, initialFacts, proceed } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import type { Design, Effect, EffectResult, RunInput, SdlcResult, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { utf8Bytes } from "../src/core/text.ts";
import { pewInput, validateCheckpoint } from "./support/pew-validation.ts";
import { USAGE } from "./support/usage-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import { baseInput, designOf, runScripted, shell as simShell, slice as simSlice } from "./support/sim.ts";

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
  requirements: [{ id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" }, { id: "AC-2", kind: "ac", text: "no context is a [] startContext" }],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
/** The design evidence of the happy path (spec §5.1): the design and how its tier came about. */
const DESIGN_EVIDENCE = JSON.stringify({ design: DESIGN, proposed: "standard", floor: null, signalFloor: "low", signals: [] }, null, 2);
/** No risk-signal floor: what a design without matching signals gives the brief prompt. */
const NO_SIGNALS: SignalFloorBasis = { tier: "low", kinds: [] };
/** What the brief agent writes: it names both requirement ids (the overview gate, spec §8). */
const OVERVIEW = "# A --context flag\n\nTier: standard.\n\n- AC-1: both files are copied.\n- AC-2: no context changes nothing.\n";
/** The sections the core appends for DESIGN (no assumption, no signal) and what `overview.md` then holds. */
const NO_SECTIONS = "## Design assumptions\n\nNone stated.\n\n## Risk signals\n\nNo risk signal raised the tier.\n";
const WRITTEN = `${OVERVIEW}\n${NO_SECTIONS}`;
/** The overview gate's evidence (spec §8): the check's number, the ids that must be named and the ones that were not. */
const gateEvidence = (attempt: number, missing: string[], required = ["AC-1", "AC-2"]): string =>
  JSON.stringify({ attempt, required, missing }, null, 2);
const GATE0 = gateEvidence(0, []);
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW_PATH = `${LAUNCH_DIR}/overview.md`;

/** What the usage reader reports (the shape is M1.16's; the machine only passes it on). */

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const gitHead = (stdout: string, exitCode: number | null = 0, stderr = ""): EffectResult =>
  ok({ exitCode, stdout, stderr });
/** `git ls-files -z` output: every path NUL-terminated. */
const nul = (...paths: string[]): string => paths.map((p) => `${p}\0`).join("");
const listed = (...paths: string[]): EffectResult => gitHead(nul(...paths));
/** The language listing (spec §6, M6.19): the bounded read of `git ls-files -z`, outside every scope. */
const LS_FILES: Effect = { kind: "shell", label: "languages:-:0", worktree: null, ...readCmd("git ls-files -z") };

/** What the responder answers per effect; each field is one scripted answer. */
interface Answers {
  head: EffectResult;
  /** The language listing (`languages:-:0`), asked right after the launch HEAD. */
  languages: EffectResult;
  phase: EffectResult;
  recon: EffectResult;
  design: EffectResult;
  brief: EffectResult;
  /** The second brief (`brief:-:1`), asked only after a miss of the overview gate. */
  brief1: EffectResult;
  write: EffectResult;
  evidence: (label: string) => EffectResult;
  c1: EffectResult;
  c2: EffectResult;
  usage: EffectResult;
}

const happy = (): Answers => ({
  head: gitHead(`${HEAD}\n`),
  languages: listed("README.md", "docs/design.md"),
  phase: ok(null),
  recon: ok(RECON),
  design: ok({ ...DESIGN }),
  brief: ok({ overview: OVERVIEW }),
  brief1: ok({ overview: OVERVIEW }),
  write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH] }),
  evidence: () => ok(null),
  c1: ok({ approved: true, viewWarning: null }),
  c2: ok({ approved: false, viewWarning: null }),
  usage: ok({ usage: USAGE, usageError: null }),
});

function respond(a: Answers, e: Effect): EffectResult {
  switch (e.kind) {
    case "shell": return e.label === "languages:-:0" ? a.languages : a.head;
    case "phase": return a.phase;
    case "agent":
      if (e.step === "recon") return a.recon;
      if (e.step === "design") return a.design;
      if (e.step === "brief") return e.label === "brief:-:1" ? a.brief1 : a.brief;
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
      LS_FILES,
      { kind: "phase", name: "design" },
      {
        kind: "agent", label: "recon:-:0", step: "recon", model: "sdlc-hybrid-recon", prompt: reconPrompt(INPUT),
        schema: null, worktree: null, session: null, retries: 0, guides: [],
      },
      {
        kind: "agent", label: "design:-:0", step: "design", model: "sdlc-hybrid-design",
        prompt: designPrompt(INPUT, RECON), schema: "design", worktree: null, session: null, retries: 0, guides: [],
      },
      { kind: "evidence", label: "design", content: DESIGN_EVIDENCE },
      {
        kind: "agent", label: "brief:-:0", step: "brief", model: "sdlc-hybrid-brief",
        prompt: briefPrompt(TASK, DESIGN, "standard", undefined, [], NO_SIGNALS), schema: "brief", worktree: null,
        session: null, retries: 1, guides: [],
      },
      { kind: "evidence", label: "overview-gate:0", content: GATE0 },
      { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": WRITTEN } },
      { kind: "evidence", label: "overview", content: WRITTEN },
      { kind: "checkpoint", ...c1Checkpoint(DESIGN, "standard", OVERVIEW_PATH, WRITTEN) },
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
      overview: { path: OVERVIEW_PATH, text: WRITTEN },
      design: DESIGN,
      tier: "standard",
      warnings: [],
      evidence: [
        { label: "design", content: DESIGN_EVIDENCE },
        { label: "overview-gate:0", content: GATE0 },
        { label: "overview", content: WRITTEN },
      ],
      plan: null,
      worktrees: [],
      baseline: null,
      slices: [],
      ledger: [],
      ledgerEvents: [],
      queue: [],
      questions: 0,
      guardian: { generation: 1, sends: 0, consults: 0, lastContextTokens: null },
      proposal: null,
      proposals: [],
      languages: [],
      adjust: null,
      ledgerFile: null,
      guardianOn: true,
      flags: [],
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
    assert.equal(agentOf(effects, "brief").prompt, briefPrompt(TASK, DESIGN, "standard", undefined, withContext.startContext, NO_SIGNALS));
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
    assert.equal(agentOf(effects, "brief").prompt, briefPrompt(TASK, design, "standard", "standard", [], NO_SIGNALS));
    const [c1] = checkpoints(effects);
    assert.deepEqual(c1, { kind: "checkpoint", ...c1Checkpoint(design, "standard", OVERVIEW_PATH, WRITTEN) });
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

describe("risk-signal floor (spec §5.1, AC18)", () => {
  const AUTH: Design["riskSignals"] = [{ signal: "auth_security_trust", path: "src/auth.ts:10", why: "touches the token check" }];
  const FAN: Design["riskSignals"] = [{ signal: "high_fan_in", path: "src/util.ts", why: "imported everywhere" }];
  const WIRE: Design["riskSignals"] = [{ signal: "public_or_wire_contract", path: "src/api.ts", why: "the wire format" }];
  const names = (effects: readonly Effect[]): string[] => checkpoints(effects).map((c) => c.name);
  const designEvidence = (effects: readonly Effect[]): string => {
    const ev = effects.find((e) => e.kind === "evidence" && e.label === "design");
    assert.ok(ev !== undefined && ev.kind === "evidence");
    return ev.content;
  };

  test("auth_security_trust raises a standard proposal to critical without asking: brief, C1 and the run use critical, no C2", () => {
    const design: Design = { ...DESIGN, riskSignals: AUTH };
    const a = happy();
    a.design = ok(design);
    const { effects, run } = handedOver(INPUT, tieredConfig(), a);
    assert.equal(agentOf(effects, "brief").model, "brief-crit");
    assert.equal(agentOf(effects, "brief").prompt, briefPrompt(TASK, design, "critical", undefined, [], { tier: "critical", kinds: ["auth_security_trust"] }));
    const [c1] = checkpoints(effects);
    const sections = "## Design assumptions\n\nNone stated.\n\n## Risk signals\n\n- `auth_security_trust` at `src/auth.ts:10`: touches the token check\n\nTier floor from risk signals: critical\n";
    assert.deepEqual(c1, { kind: "checkpoint", ...c1Checkpoint(design, "critical", OVERVIEW_PATH, `${OVERVIEW}\n${sections}`) });
    assert.ok(c1.prompt.includes("at tier critical?"));
    assert.deepEqual(names(effects), ["sdlc-approve-design"], "C2 is not offered at critical");
    assert.equal(run.tier, "critical");
    assert.equal(run.design?.tier, "standard", "the proposal is kept as it was");
  });

  test("high_fan_in alone changes nothing: standard, C2 offered", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, riskSignals: FAN });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    assert.equal(run.tier, "standard");
    assert.deepEqual(names(effects), ["sdlc-approve-design", "sdlc-raise-critical"]);
  });

  test("a standard signal floor lifts a low proposal to standard and still offers C2", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, tier: "low", riskSignals: WIRE });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    assert.equal(run.tier, "standard");
    assert.equal(checkpoints(effects)[1].prompt, "Raise this run to tier critical? It is at tier standard.");
  });

  test("the config's rules decide: no rules, no raise; a custom rule raises", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, riskSignals: AUTH });
    const none = defaultConfig();
    none.workflows.hybrid.riskFloor = [];
    assert.equal(handedOver(INPUT, none, a).run.tier, "standard");
    const custom = defaultConfig();
    custom.workflows.hybrid.riskFloor = [{ when: ["auth_security_trust"], tier: "standard" }];
    const low = happy();
    low.design = ok({ ...DESIGN, tier: "low", riskSignals: AUTH });
    assert.equal(handedOver(INPUT, custom, low).run.tier, "standard");
  });

  test("the design evidence records {proposed, floor, signalFloor, signals} beside the design", () => {
    const design: Design = { ...DESIGN, riskSignals: AUTH };
    const a = happy();
    a.design = ok(design);
    const { effects, run } = handedOver({ ...INPUT, tierFloor: "low" }, defaultConfig(), a);
    const content = designEvidence(effects);
    assert.deepEqual(JSON.parse(content), { design, proposed: "standard", floor: "low", signalFloor: "critical", signals: AUTH });
    assert.equal(run.evidence[0].content, content, "the kept evidence is what was sent");
  });

  test("the evidence floor is null when the owner gave none, and the signals are [] when there are none", () => {
    const { effects } = handedOver(INPUT, defaultConfig(), happy());
    assert.deepEqual(JSON.parse(designEvidence(effects)), { design: DESIGN, proposed: "standard", floor: null, signalFloor: "low", signals: [] });
  });

  // F1 of the M6.7 review: the brief agent is told which floor raised the tier. The expected lines are written out.
  const briefTierLine = (effects: readonly Effect[]): string => {
    const lines = agentOf(effects, "brief").prompt.split("\n\n").filter((x) => x.startsWith("Effective tier:"));
    assert.equal(lines.length, 1);
    return lines[0];
  };
  const SIGNAL_ONLY =
    "Effective tier: critical. The design proposed standard (its reason: The task names no tier.), and the risk signals it reports " +
    "(auth_security_trust) set a floor of critical, so the run uses critical. Say so in the overview.";

  test("the brief prompt of a signal-raised run names the signals and not the owner's floor (no --tier, --tier below, --tier equal to the proposal)", () => {
    const design: Design = { ...DESIGN, riskSignals: AUTH };
    for (const tierFloor of [undefined, "low", "standard"] as const) {
      const a = happy();
      a.design = ok(design);
      const { effects } = handedOver({ ...INPUT, tierFloor }, defaultConfig(), a);
      assert.equal(briefTierLine(effects), SIGNAL_ONLY, `floor ${tierFloor}`);
      assert.ok(!/owner's floor/i.test(agentOf(effects, "brief").prompt), `no owner's floor in the prompt (floor ${tierFloor})`);
    }
  });

  test("the brief prompt names both floors when both are at the raised tier, and only the owner's when no signal matched", () => {
    const a = happy();
    a.design = ok({ ...DESIGN, riskSignals: AUTH });
    const both = handedOver({ ...INPUT, tierFloor: "critical" }, defaultConfig(), a);
    assert.equal(
      briefTierLine(both.effects),
      "Effective tier: critical. The design proposed standard (its reason: The task names no tier.), and the owner's floor is critical and " +
        "the risk signals it reports (auth_security_trust) set a floor of critical, so the run uses critical. Say so in the overview.",
    );
    const b = happy();
    b.design = ok({ ...DESIGN, riskSignals: FAN });
    const owner = handedOver({ ...INPUT, tierFloor: "critical" }, defaultConfig(), b);
    assert.equal(
      briefTierLine(owner.effects),
      "Effective tier: critical. The design proposed standard (its reason: The task names no tier.), and the owner's floor is critical, " +
        "so the run uses critical. Say so in the overview.",
    );
  });

  // F3: the design step hands the evidence it sent and the signal floor to the design_evidence step.
  const toDesignEvidence = (input: RunInput, cfg: SdlcConfig, design: Design): { m: Machine; adv: Advance } => {
    const m = createMachine(PHASES);
    const a = happy();
    a.design = ok(design);
    let adv = m.start(input, cfg);
    while (adv.effect !== null && !(adv.effect.kind === "evidence" && adv.effect.label === "design")) {
      adv = m.advance(adv.state, respond(a, adv.effect), cfg);
    }
    assert.ok(adv.effect !== null, "the run reached the design evidence");
    return { m, adv };
  };

  test("the design step hands the evidence it sent and the signal floor with its kinds to the next step", () => {
    const { adv } = toDesignEvidence(INPUT, defaultConfig(), { ...DESIGN, riskSignals: AUTH });
    assert.ok(adv.effect?.kind === "evidence");
    assert.deepEqual(adv.state.sub, {
      step: "design_evidence", content: adv.effect.content, signal: { tier: "critical", kinds: ["auth_security_trust"] },
    });
    const none = toDesignEvidence(INPUT, defaultConfig(), DESIGN).adv;
    assert.ok(none.effect?.kind === "evidence");
    assert.deepEqual(none.state.sub, { step: "design_evidence", content: none.effect.content, signal: { tier: "low", kinds: [] } });
  });

  test("the brief step uses what the design step carried, not the config it is advanced with", () => {
    const { m, adv } = toDesignEvidence(INPUT, tieredConfig(), { ...DESIGN, riskSignals: AUTH });
    assert.ok(adv.effect?.kind === "evidence");
    const sent = adv.effect.content;
    const other = tieredConfig();
    other.workflows.hybrid.riskFloor = [];
    const next = m.advance(adv.state, ok(null), other);
    assert.ok(next.effect?.kind === "agent");
    assert.equal(next.effect.step, "brief");
    assert.equal(next.effect.model, "brief-crit", "the run's tier is the one decided at the design step");
    assert.equal(briefTierLine([next.effect]), SIGNAL_ONLY);
    assert.deepEqual(next.state.run.evidence, [{ label: "design", content: sent }], "the kept evidence is what was sent");
  });

  test("a state whose carried tier no longer matches fails the run with the prompt's message instead of throwing", () => {
    const { m, adv } = toDesignEvidence(INPUT, defaultConfig(), { ...DESIGN, riskSignals: AUTH });
    const cfg = defaultConfig();
    const cases: [string, RunState, RegExp][] = [
      [
        "a run tier below the signal floor",
        { ...adv.state, run: { ...adv.state.run, tier: "standard" } },
        /^brief prompt: tier standard is not max\(design tier standard, floor none, signal floor critical\) = critical/,
      ],
      [
        "a signal floor that names no kind",
        { ...adv.state, sub: { step: "design_evidence", content: "{}", signal: { tier: "critical", kinds: [] } } },
        /^brief prompt: /,
      ],
    ];
    for (const [name, state, message] of cases) {
      let out: Advance | undefined;
      assert.doesNotThrow(() => { out = m.advance(state, ok(null), cfg); }, name);
      const result = finishFrom(out as Advance, cfg, m);
      assert.equal(result.status, "failed", name);
      assert.match(result.message, message, name);
      assert.deepEqual(result.evidence, ["design"], `${name}: the evidence the run sent is kept`);
      assert.equal(result.tier, state.run.tier, name);
    }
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
      worktrees: [], warnings: [], cleanup: null, usage: USAGE, usageError: null, evidence: ["design", "overview-gate:0", "overview"],
      archive: null, overview: OVERVIEW_PATH, launchDir: LAUNCH_DIR, message: result.message,
      ledger: null, proposal: null, shifts: { questions: 0, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 0 },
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

describe("the language listing (spec §6, §14.3, M6.19)", () => {
  const MIXED = ["Cargo.toml", "src/main.rs", "flake.nix", "docs/readme.md"];
  const guidesByLabel = (effects: readonly Effect[]): Record<string, string[]> =>
    Object.fromEntries(effects.flatMap((e) => (e.kind === "agent" ? [[e.label, e.guides]] : [])));
  const NO_GUIDES = "no language guides";
  const CAP = 1024;

  test("one bounded read of the tracked files, outside every scope, directly after the launch HEAD, before the phase effect and recon", () => {
    const { effects } = handedOver(INPUT, defaultConfig(), happy());
    const [head, listing, phase, recon] = effects;
    assert.equal(head.kind === "shell" && head.label, "launch-head");
    assert.equal(listing.kind === "shell" && listing.label, "languages:-:0");
    assert.deepEqual(phase, { kind: "phase", name: "design" });
    assert.equal(recon.kind === "agent" && recon.step, "recon");
    assert.equal(listing.kind === "shell" && listing.worktree, null);
    assert.equal(effects.filter((e) => e.kind === "shell" && e.label.startsWith("languages:")).length, 1, "read once per run");
  });

  test("the command is `git ls-files -z` under the 1 MiB read wrapper, bounded by the read timeout", () => {
    const { effects } = handedOver(INPUT, defaultConfig(), happy());
    const listing = effects[1];
    assert.equal(listing.kind, "shell");
    if (listing.kind !== "shell") return;
    assert.ok(listing.cmd.includes("/bin/sh -c 'git ls-files -z' "), listing.cmd);
    assert.ok(listing.cmd.includes("-le 1048576"), "the read cap is 1 MiB");
    assert.equal(listing.timeoutMs, 120000);
    assert.deepEqual(listing, LS_FILES);
  });

  test("ok: the repository's languages in config order, kept whole in the facts; design carries their guides, recon and brief none", () => {
    const { effects, run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: listed("flake.nix", "src/main.rs", "docs/readme.md") });
    assert.deepEqual(run.languages, ["rust", "nix"], "config order, not listing order");
    assert.deepEqual(guidesByLabel(effects), { "recon:-:0": [], "design:-:0": ["rust", "nix"], "brief:-:0": [] });
    assert.deepEqual(run.warnings, []);
  });

  test("a manifest alone is a language of the repository (the repository rule, not the slice rule)", () => {
    const { run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: listed("Cargo.toml", "web/tsconfig.json") });
    assert.deepEqual(run.languages, ["rust", "typescript"]);
  });

  test("no tracked file, or none of a known language: no language, no warning, no guide", () => {
    for (const out of [gitHead(""), listed("README.md", "Makefile")]) {
      const { effects, run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: out });
      assert.deepEqual(run.languages, []);
      assert.deepEqual(run.warnings, []);
      assert.deepEqual(guidesByLabel(effects), { "recon:-:0": [], "design:-:0": [], "brief:-:0": [] });
    }
  });

  test("the design's guides are the guides of its step, at most languages.max; the facts keep every language", () => {
    const a = { ...happy(), languages: listed(...MIXED, "web/a.ts") };
    assert.deepEqual(guidesByLabel(handedOver(INPUT, defaultConfig(), a).effects)["design:-:0"], ["rust", "nix", "typescript"]);
    const one = defaultConfig();
    one.languages.max = 1;
    const capped = handedOver(INPUT, one, a);
    assert.deepEqual(guidesByLabel(capped.effects)["design:-:0"], ["rust"]);
    assert.deepEqual(capped.run.languages, ["rust", "nix", "typescript"]);
    const steps = defaultConfig();
    steps.languages.guides[0].steps = ["plan"];
    assert.deepEqual(guidesByLabel(handedOver(INPUT, steps, a).effects)["design:-:0"], ["nix", "typescript"]);
    const none = defaultConfig();
    none.languages.max = 0;
    assert.deepEqual(guidesByLabel(handedOver(INPUT, none, a).effects)["design:-:0"], []);
  });

  test("the cut to languages.max is guidesFor's, after the step filter: a language whose guide skips design takes no place", () => {
    const cfg = defaultConfig();
    cfg.languages.max = 1;
    cfg.languages.guides[0].steps = ["plan"];
    const { effects, run } = handedOver(INPUT, cfg, { ...happy(), languages: listed(...MIXED, "web/a.ts") });
    assert.deepEqual(guidesByLabel(effects)["design:-:0"], ["nix"]);
    assert.deepEqual(run.languages, ["rust", "nix", "typescript"], "the facts keep every language");
  });

  test("recon and both briefs carry no guide, whatever a guide's steps name", () => {
    const cfg = defaultConfig();
    for (const g of cfg.languages.guides) g.steps = ["recon", "design", "brief"];
    const a = { ...happy(), languages: listed(...MIXED), brief: ok({ overview: "# T\n\nAC-1 only.\n" }) };
    const { effects } = handedOver(INPUT, cfg, a);
    assert.deepEqual(guidesByLabel(effects), { "recon:-:0": [], "design:-:0": ["rust", "nix"], "brief:-:0": [], "brief:-:1": [] });
  });

  const fallbacks: { name: string; answer: EffectResult; warning: string }[] = [
    { name: "over the 1 MiB cap (exit 125)", answer: gitHead(nul("Cargo.toml"), 125, "ignored"), warning: `language listing: git ls-files output is over 1 MiB; ${NO_GUIDES}` },
    { name: "git exits non-zero", answer: gitHead(nul("Cargo.toml"), 128, "fatal: not a git repository\n"), warning: `language listing: git ls-files exited 128: fatal: not a git repository; ${NO_GUIDES}` },
    { name: "git exits non-zero without a message", answer: gitHead("", 1), warning: `language listing: git ls-files exited 1; ${NO_GUIDES}` },
    { name: "a signal ends the shell", answer: gitHead("", null), warning: `language listing: git ls-files was ended by a signal; ${NO_GUIDES}` },
    { name: "the effect fails (not cancelled)", answer: err("SHELL_FAILED", "spawn error"), warning: `language listing: SHELL_FAILED: spawn error; ${NO_GUIDES}` },
    { name: "a many-line message is one line", answer: gitHead("", 2, "line one\n\n  line two\n"), warning: `language listing: git ls-files exited 2: line one line two; ${NO_GUIDES}` },
  ];
  for (const c of fallbacks) {
    test(`${c.name}: no language, one warning, no guide, the run goes on`, () => {
      const { effects, run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: c.answer });
      assert.deepEqual(run.languages, []);
      assert.deepEqual(run.warnings, [c.warning]);
      assert.deepEqual(guidesByLabel(effects), { "recon:-:0": [], "design:-:0": [], "brief:-:0": [] });
      assert.deepEqual(effects, handedOver(INPUT, defaultConfig(), happy()).effects, "the same effects as a listing without a language, whatever failed");
    });
  }

  test("a failing listing is never a failure: the run completes, and its result carries the warning", () => {
    const a = { ...happy(), languages: gitHead("", 128, "boom") };
    const { result } = drive(INPUT, defaultConfig(), a, withPlan());
    assert.equal(result.status, "completed");
    assert.deepEqual(result.warnings, [`language listing: git ls-files exited 128: boom; ${NO_GUIDES}`]);
  });

  test("the warning is clipped like every message, and comes before C1's display warning", () => {
    const a = { ...happy(), languages: gitHead("", 128, "é".repeat(100_000)) };
    a.c1 = ok({ approved: true, viewWarning: "the overview could not be shown" });
    const { run } = handedOver(INPUT, defaultConfig(), a);
    assert.equal(run.warnings.length, 2);
    assert.ok(utf8Bytes(run.warnings[0]) <= CAP, `${utf8Bytes(run.warnings[0])} bytes`);
    assert.ok(run.warnings[0].startsWith("language listing: git ls-files exited 128: é"));
    assert.ok(run.warnings[0].endsWith("…"));
    assert.equal(run.warnings[1], "the overview could not be shown");
  });

  test("the command against real git: tracked files only, NUL-separated (a newline stays inside a name)", () => {
    const sb = gitSandbox("sdlc-m619-");
    try {
      const git = sb.git();
      git("init", "-q");
      for (const f of ["Cargo.toml", "src/lib.rs", "weird\nname.nix", "untracked.ts"]) {
        mkdirSync(dirname(join(sb.dir, f)), { recursive: true });
        writeFileSync(join(sb.dir, f), "x\n");
      }
      git("add", "Cargo.toml", "src/lib.rs", "weird\nname.nix");
      const out = sb.sh(LS_FILES.kind === "shell" ? LS_FILES.cmd : "");
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.stdout, "Cargo.toml\0src/lib.rs\0weird\nname.nix\0");
      const { run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: gitHead(out.stdout) });
      assert.deepEqual(run.languages, ["rust", "nix"], "the untracked .ts file is not a language of the repository");
    } finally {
      sb.remove();
    }
  });

  test("the command outside a repository fails with git's own message: a warning, never a failure", () => {
    const sb = gitSandbox("sdlc-m619-");
    try {
      const out = sb.sh(LS_FILES.kind === "shell" ? LS_FILES.cmd : "", sb.base);
      assert.notEqual(out.status, 0);
      const { run } = handedOver(INPUT, defaultConfig(), { ...happy(), languages: gitHead(out.stdout, out.status, out.stderr) });
      assert.deepEqual(run.languages, []);
      assert.equal(run.warnings.length, 1);
      assert.match(run.warnings[0], /^language listing: git ls-files exited \d+: fatal: not a git repository/);
    } finally {
      sb.remove();
    }
  });

  test("across a whole run on the real phases: design, plan and plan review get the repository's guides, the slices' agents and the cleanup the plan's, recon and the briefs none", () => {
    // The repository is Rust and Nix; the plan's files are TypeScript: the two sets differ, so no phase can use the other's.
    const plan = { slices: [simSlice("alpha"), simSlice("beta")], suiteCheck: null };
    const info = { input: baseInput(), cfg: defaultConfig(), design: designOf("standard"), plan };
    const t = runScripted(info, { "languages:-:0": simShell(0, nul("Cargo.toml", "flake.nix", "docs/x.md")) });
    assert.equal(t.result.status, "completed", t.result.message);
    const guides = new Map<string, string[]>();
    for (const e of t.effects) if (e.kind === "agent") guides.set(e.step, [...(guides.get(e.step) ?? []), JSON.stringify(e.guides)]);
    const repo = JSON.stringify(["rust", "nix"]);
    const none = "[]";
    const ts = JSON.stringify(["typescript"]);
    assert.deepEqual(Object.fromEntries(guides), {
      recon: [none],
      design: [repo],
      brief: [none],
      plan: [repo],
      plan_review: [repo],
      implement: [ts, ts, ts, ts],
      pre_review: [ts, ts],
      final_review: [ts, ts],
      cleanup: [ts],
    });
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
    { name: "the language listing is cancelled", answers: { languages: err("CANCELLED", "cancelled") }, message: /^language listing: CANCELLED: cancelled/, evidence: [], reachedLaunchDir: false },
    { name: "the language listing is no shell result", answers: { languages: ok("Cargo.toml") }, message: /^language listing: unexpected result \(a shell result\)/, evidence: [], reachedLaunchDir: false },
    { name: "the phase effect fails", answers: { phase: err("CANCELLED", "cancelled") }, message: /phase design.*CANCELLED/, evidence: [], reachedLaunchDir: false },
    { name: "the recon agent fails", answers: { recon: err("AGENT_FAILED", "no answer") }, message: /recon.*AGENT_FAILED.*no answer/, evidence: [], reachedLaunchDir: false },
    { name: "the recon agent answers no text", answers: { recon: ok({ text: "x" }) }, message: /recon.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design agent fails", answers: { design: err("AGENT_TIMEOUT", "too slow") }, message: /design.*AGENT_TIMEOUT.*too slow/, evidence: [], reachedLaunchDir: false },
    { name: "the design is no Design", answers: { design: ok({ ...DESIGN, tier: "urgent" }) }, message: /design.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design lacks a field", answers: { design: ok({ title: "x" }) }, message: /design.*unexpected result/, evidence: [], reachedLaunchDir: false },
    { name: "the design evidence fails", answers: { evidence: () => err("RESULT_INVALID", "bad") }, message: /evidence design.*RESULT_INVALID/, evidence: [], reachedLaunchDir: false },
    { name: "the brief agent fails after its retry", answers: { brief: err("AGENT_FAILED", "twice") }, message: /brief.*AGENT_FAILED.*twice/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the brief is empty", answers: { brief: ok({ overview: "" }) }, message: /brief.*unexpected result/, evidence: ["design"], reachedLaunchDir: false },
    { name: "the launch writeFiles fails", answers: { write: err("SHELL_FAILED", "disk full") }, message: /^writing overview\.md: SHELL_FAILED: disk full/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names no overview.md", answers: { write: ok({ dir: LAUNCH_DIR, files: [] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names a relative path", answers: { write: ok({ dir: LAUNCH_DIR, files: ["overview.md"] }) }, message: /overview\.md.*unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result puts overview.md outside its dir", answers: { write: ok({ dir: LAUNCH_DIR, files: ["/elsewhere/overview.md"] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result puts overview.md in a sibling dir that shares the prefix", answers: { write: ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}2/overview.md`] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names two overview.md paths", answers: { write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH, "/elsewhere/overview.md"] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the launch writeFiles result names overview.md twice", answers: { write: ok({ dir: LAUNCH_DIR, files: [OVERVIEW_PATH, OVERVIEW_PATH] }) }, message: /^writing overview\.md: unexpected result/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: false },
    { name: "the overview evidence fails", answers: { evidence: (l) => (l === "overview" ? err("RESULT_INVALID", "bad") : ok(null)) }, message: /evidence overview.*RESULT_INVALID/, evidence: ["design", "overview-gate:0"], reachedLaunchDir: true },
    { name: "C1 fails", answers: { c1: err("CANCELLED", "cancelled") }, message: /C1.*CANCELLED/, evidence: ["design", "overview-gate:0", "overview"], reachedLaunchDir: true },
    { name: "C1 answers no decision", answers: { c1: ok({ approved: "yes" }) }, message: /C1.*unexpected result/, evidence: ["design", "overview-gate:0", "overview"], reachedLaunchDir: true },
    { name: "C2 fails", answers: { c2: err("CANCELLED", "cancelled") }, message: /C2.*CANCELLED/, evidence: ["design", "overview-gate:0", "overview"], reachedLaunchDir: true },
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
    assert.deepEqual(result.evidence, ["design", "overview-gate:0", "overview"]);
  });
});

describe("the overview gate (spec §8, X11): every requirement id named, one more brief on a miss", () => {
  const NAMES_NONE = "# A --context flag\n\nBoth files are copied and nothing else changes.\n";
  const NAMES_AC1 = "# A --context flag\n\nAC-1: both files are copied.\n";
  const SECOND = "# A --context flag\n\nSecond try. AC-1: both files are copied. AC-2: no context changes nothing.\n";
  const AUTH: Design["riskSignals"] = [{ signal: "auth_security_trust", path: "src/auth.ts:10", why: "touches the token check" }];
  const AUTH_BASIS: SignalFloorBasis = { tier: "critical", kinds: ["auth_security_trust"] };
  const briefsOf = (effects: readonly Effect[]): Extract<Effect, { kind: "agent" }>[] =>
    effects.filter((e): e is Extract<Effect, { kind: "agent" }> => e.kind === "agent" && e.step === "brief");
  const labelsOf = (effects: readonly Effect[]): string[] => effects.flatMap((e) => (e.kind === "evidence" ? [e.label] : []));
  const secondBrief = (design: Design, tier: Tier, signal: SignalFloorBasis, missing: string[], model = "sdlc-hybrid-brief"): Effect => ({
    kind: "agent", label: "brief:-:1", step: "brief", model, prompt: briefPrompt(TASK, design, tier, undefined, [], signal, missing),
    schema: "brief", worktree: null, session: null, retries: 1, guides: [],
  });

  test("a brief that names both ids passes at once: one check, no second brief, overview.md is the brief and the two sections", () => {
    const { effects, run } = handedOver(INPUT, defaultConfig(), happy());
    assert.equal(briefsOf(effects).length, 1);
    assert.deepEqual(labelsOf(effects), ["design", "overview-gate:0", "overview"]);
    assert.deepEqual(effects.find((e) => e.kind === "writeFiles"), { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": WRITTEN } });
    assert.equal(run.overview?.text, WRITTEN);
  });

  test("a miss: overview-gate:0 names what is missing, brief:-:1 names it too, a pass ends the gate; the file is the second brief and the sections", () => {
    const a = happy();
    a.brief = ok({ overview: NAMES_AC1 });
    a.brief1 = ok({ overview: SECOND });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    assert.deepEqual(effects.slice(6, 12), [
      { kind: "agent", label: "brief:-:0", step: "brief", model: "sdlc-hybrid-brief", prompt: briefPrompt(TASK, DESIGN, "standard", undefined, [], NO_SIGNALS), schema: "brief", worktree: null, session: null, retries: 1, guides: [] },
      { kind: "evidence", label: "overview-gate:0", content: gateEvidence(0, ["AC-2"]) },
      secondBrief(DESIGN, "standard", NO_SIGNALS, ["AC-2"]),
      { kind: "evidence", label: "overview-gate:1", content: gateEvidence(1, []) },
      { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": `${SECOND}\n${NO_SECTIONS}` } },
      { kind: "evidence", label: "overview", content: `${SECOND}\n${NO_SECTIONS}` },
    ]);
    assert.equal(briefsOf(effects).length, 2);
    assert.deepEqual(effects.at(12), { kind: "checkpoint", ...c1Checkpoint(DESIGN, "standard", OVERVIEW_PATH, `${SECOND}\n${NO_SECTIONS}`) }, "C1 asks about the second brief's file");
    assert.ok(!effects.some((e) => e.kind === "writeFiles" && JSON.stringify(e.files).includes("Both files are copied and")), "the first brief is never written");
    assert.deepEqual(run.evidence.map((e) => e.label), ["design", "overview-gate:0", "overview-gate:1", "overview"]);
    assert.equal(run.overview?.text, `${SECOND}\n${NO_SECTIONS}`);
  });

  test("whole tokens only: ids inside longer words or ids do not count", () => {
    const a = happy();
    a.brief = ok({ overview: "# T\n\nAC-10 and AC-12 and xAC-1 and AC-2x and AC-1-AC-2 and AC-1AC-2 and ac-1.\n" });
    const { effects } = handedOver(INPUT, defaultConfig(), a);
    const gate = effects.find((e) => e.kind === "evidence" && e.label === "overview-gate:0");
    assert.deepEqual(gate, { kind: "evidence", label: "overview-gate:0", content: gateEvidence(0, ["AC-1", "AC-2"]) });
    assert.equal(briefsOf(effects).length, 2);
    assert.ok(briefsOf(effects)[1].prompt.includes("AC-1, AC-2"), "both ids named, in the design's order, comma separated");
  });

  test("a second miss fails the run: `overview: requirement ids missing: <ids>`, nothing written, no C1, both checks kept as evidence", () => {
    for (const [first, second, message] of [
      [NAMES_NONE, NAMES_NONE, "overview: requirement ids missing: AC-1, AC-2"],
      [NAMES_NONE, NAMES_AC1, "overview: requirement ids missing: AC-2"],
      [NAMES_AC1, NAMES_NONE, "overview: requirement ids missing: AC-1, AC-2"],
      [NAMES_AC1, "# T\n\nonly AC-2 now\n", "overview: requirement ids missing: AC-1"],
    ]) {
      const a = happy();
      a.brief = ok({ overview: first });
      a.brief1 = ok({ overview: second });
      const { effects, result } = drive(INPUT, defaultConfig(), a, withPlan());
      assert.equal(result.status, "failed");
      assert.equal(result.message, message);
      assert.deepEqual(result.evidence, ["design", "overview-gate:0", "overview-gate:1"]);
      assert.equal(result.launchDir, null);
      assert.equal(result.overview, null);
      assert.equal(result.tier, "standard");
      assert.deepEqual(result.usage, USAGE);
      assertResultShape(result);
      assert.equal(effects.some((e) => e.kind === "writeFiles" || e.kind === "checkpoint"), false, "nothing written, nobody asked");
      assert.equal(briefsOf(effects).length, 2, "exactly one retry, never a third brief");
      assert.deepEqual(effects.at(-1), { kind: "usage" });
    }
  });

  test("the second brief runs at the run's tier and model, with the signals and the floor named as the first did", () => {
    const design: Design = { ...DESIGN, riskSignals: AUTH };
    const a = happy();
    a.design = ok(design);
    a.brief = ok({ overview: NAMES_NONE });
    a.brief1 = ok({ overview: SECOND });
    const { effects } = handedOver({ ...INPUT, tierFloor: "low" }, tieredConfig(), a);
    assert.deepEqual(briefsOf(effects).map((b) => [b.label, b.model]), [["brief:-:0", "brief-crit"], ["brief:-:1", "brief-crit"]]);
    assert.deepEqual(briefsOf(effects)[1], secondBrief(design, "critical", AUTH_BASIS, ["AC-1", "AC-2"], "brief-crit"));
    assert.ok(briefsOf(effects)[1].prompt.includes("the risk signals it reports (auth_security_trust) set a floor of critical"));
  });

  test("the carried state decides the second brief, not the config it is advanced with", () => {
    const cfg = tieredConfig();
    const m = createMachine(PHASES);
    const a = happy();
    a.design = ok({ ...DESIGN, riskSignals: AUTH });
    a.brief = ok({ overview: NAMES_AC1 });
    let adv = m.start(INPUT, cfg);
    while (adv.effect !== null && !(adv.effect.kind === "evidence" && adv.effect.label === "overview-gate:0")) adv = m.advance(adv.state, respond(a, adv.effect), cfg);
    assert.ok(adv.effect?.kind === "evidence");
    const content = gateEvidence(0, ["AC-2"]);
    assert.equal(adv.effect.content, content);
    assert.deepEqual(adv.state.sub, { step: "overview_gate", attempt: 0, signal: AUTH_BASIS, overview: NAMES_AC1, missing: ["AC-2"], content });
    const other = tieredConfig();
    other.workflows.hybrid.riskFloor = [];
    const next = m.advance(adv.state, ok(null), other);
    assert.deepEqual(next.effect, secondBrief({ ...DESIGN, riskSignals: AUTH }, "critical", AUTH_BASIS, ["AC-2"], "brief-crit"));
    assert.deepEqual(next.state.sub, { step: "brief", attempt: 1, signal: AUTH_BASIS });
    assert.deepEqual(next.state.run.evidence.map((e) => e.label), ["design", "overview-gate:0"], "the check kept is the one that was sent");
    assert.equal(next.state.run.evidence[1].content, content);
  });

  test("the first brief's state is `brief` at attempt 0 with the signal floor the design step decided on", () => {
    const { m, adv } = (() => {
      const m = createMachine(PHASES);
      const a = happy();
      a.design = ok({ ...DESIGN, riskSignals: AUTH });
      let adv = m.start(INPUT, defaultConfig());
      while (adv.effect !== null && !(adv.effect.kind === "agent" && adv.effect.step === "brief")) adv = m.advance(adv.state, respond(a, adv.effect), defaultConfig());
      return { m, adv };
    })();
    assert.deepEqual(adv.state.sub, { step: "brief", attempt: 0, signal: AUTH_BASIS });
    const ok2 = m.advance(adv.state, ok({ overview: OVERVIEW }), defaultConfig());
    assert.deepEqual(ok2.state.sub, { step: "overview_gate", attempt: 0, signal: AUTH_BASIS, overview: OVERVIEW, missing: [], content: GATE0 });
  });

  test("a failure of the second brief, or of a check's evidence, ends the run with what was kept", () => {
    const cases: [string, Partial<Answers>, RegExp, string[]][] = [
      ["the second brief fails after its retry", { brief: ok({ overview: NAMES_NONE }), brief1: err("AGENT_FAILED", "twice") }, /^brief: AGENT_FAILED: twice/, ["design", "overview-gate:0"]],
      ["the second brief is empty", { brief: ok({ overview: NAMES_NONE }), brief1: ok({ overview: "" }) }, /^brief: unexpected result/, ["design", "overview-gate:0"]],
      ["the first check's evidence fails", { evidence: (l) => (l === "overview-gate:0" ? err("RESULT_INVALID", "bad") : ok(null)) }, /^evidence overview-gate: RESULT_INVALID/, ["design"]],
      [
        "the second check's evidence fails",
        { brief: ok({ overview: NAMES_NONE }), evidence: (l) => (l === "overview-gate:1" ? err("RESULT_INVALID", "bad") : ok(null)) },
        /^evidence overview-gate: RESULT_INVALID/, ["design", "overview-gate:0"],
      ],
    ];
    for (const [name, answers, message, evidence] of cases) {
      const { effects, result } = drive(INPUT, defaultConfig(), { ...happy(), ...answers }, withPlan());
      assert.equal(result.status, "failed", name);
      assert.match(result.message, message, name);
      assert.deepEqual(result.evidence, evidence, name);
      assert.equal(result.launchDir, null, name);
      assert.equal(effects.some((e) => e.kind === "writeFiles" || e.kind === "checkpoint"), false, name);
    }
  });

  test("the sections are the design's: assumptions as bullets and risk signals with the floor, escaped and one line each", () => {
    const design: Design = { ...DESIGN, assumptions: ["The files exist\n## not a heading", "Node 22 *is* installed"], riskSignals: AUTH };
    const a = happy();
    a.design = ok(design);
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    const sections = [
      "## Design assumptions", "",
      "- The files exist \\#\\# not a heading",
      "- Node 22 \\*is\\* installed", "",
      "## Risk signals", "",
      "- `auth_security_trust` at `src/auth.ts:10`: touches the token check", "",
      "Tier floor from risk signals: critical", "",
    ].join("\n");
    assert.equal(run.overview?.text, `${OVERVIEW}\n${sections}`);
    const w = effects.find((e) => e.kind === "writeFiles");
    assert.ok(w?.kind === "writeFiles");
    assert.deepEqual(w.files, { "overview.md": `${OVERVIEW}\n${sections}` });
    const [c1] = checkpoints(effects);
    assert.deepEqual(c1, { kind: "checkpoint", ...c1Checkpoint(design, "critical", OVERVIEW_PATH, `${OVERVIEW}\n${sections}`) });
    assert.ok(c1.context.includes("Tier floor from risk signals: critical"), "the owner sees the floor at C1");
    assert.ok(c1.context.includes("- Node 22 \\*is\\* installed"), "and the assumptions");
  });

  test("signals that set no floor are listed and the tier is untouched; a floor below the proposal is still the floor", () => {
    const FAN: Design["riskSignals"] = [{ signal: "high_fan_in", path: "src/util.ts", why: "imported everywhere" }];
    const a = happy();
    a.design = ok({ ...DESIGN, riskSignals: FAN });
    const text = handedOver(INPUT, defaultConfig(), a).run.overview?.text ?? "";
    assert.ok(text.endsWith("- `high_fan_in` at `src/util.ts`: imported everywhere\n\nNo risk signal raised the tier.\n"), text);
    const wire: Design["riskSignals"] = [{ signal: "public_or_wire_contract", path: "src/api.ts", why: "the wire format" }];
    const b = happy();
    b.design = ok({ ...DESIGN, tier: "critical", riskSignals: wire });
    const t2 = handedOver(INPUT, defaultConfig(), b).run.overview?.text ?? "";
    assert.ok(t2.endsWith("- `public_or_wire_contract` at `src/api.ts`: the wire format\n\nTier floor from risk signals: standard\n"), t2);
  });

  test("a long brief is written whole and C1 passes pew's validation with the context cut at the cap", () => {
    const long = `${OVERVIEW}${"A long line of plain words for the owner.\n".repeat(700)}`;
    assert.ok(long.length <= SCHEMAS.brief.properties.overview.maxLength);
    const a = happy();
    a.brief = ok({ overview: long });
    const { effects, run } = handedOver(INPUT, defaultConfig(), a);
    const written = `${long}\n${NO_SECTIONS}`;
    assert.equal(run.overview?.text, written);
    const [c1] = checkpoints(effects);
    assert.deepEqual(c1, { kind: "checkpoint", ...c1Checkpoint(DESIGN, "standard", OVERVIEW_PATH, written) });
    assert.equal(c1.context.at(-1), "… (truncated, see overview.md)");
    validateCheckpoint(pewInput(c1));
  });

  test("a brief of the schema's whole length is written whole too (the file has no cap beyond the sections)", () => {
    const max = SCHEMAS.brief.properties.overview.maxLength;
    const brief = `${OVERVIEW}${"w".repeat(max - OVERVIEW.length - 1)}\n`;
    assert.equal(brief.length, max);
    const a = happy();
    a.brief = ok({ overview: brief });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text, `${brief}\n${NO_SECTIONS}`);
  });

  /** The overview gate's sub-state of `adv` (the machine's `sub` is opaque to an adapter and a test). */
  const subOf = (adv: Advance): Record<string, unknown> => adv.state.sub as Record<string, unknown>;

  // M6.8 review M1: what the owner sees in pi's markdown view is what the gate counts and what the sections follow.
  describe("the brief's HTML comments and open code fences (M6.8 review M1)", () => {
    const written = (overview: string, second?: string): { text: string; effects: Effect[] } => {
      const a = happy();
      a.brief = ok({ overview });
      if (second !== undefined) a.brief1 = ok({ overview: second });
      const { effects, run } = handedOver(INPUT, defaultConfig(), a);
      return { text: run.overview?.text ?? "", effects };
    };

    test("an unclosed `<!--` is visible text, and the sections still follow it", () => {
      const { text, effects } = written("# T\n\nAC-1 AC-2\n\n<!-- a note that never ends");
      assert.equal(text, `# T\n\nAC-1 AC-2\n\n&lt;!-- a note that never ends\n\n${NO_SECTIONS}`);
      assert.ok(!text.includes("<!--"));
      const w = effects.find((e) => e.kind === "writeFiles");
      assert.ok(w?.kind === "writeFiles");
      assert.deepEqual(w.files, { "overview.md": text });
      assert.deepEqual(effects.find((e) => e.kind === "evidence" && e.label === "overview"), { kind: "evidence", label: "overview", content: text });
    });

    test("ids inside a comment pass the gate only as visible text: the stored overview shows the opener, the gate saw the same text", () => {
      const { text, effects } = written("# T\n\n<!-- AC-1 AC-2 -->\n");
      assert.equal(text, `# T\n\n&lt;!-- AC-1 AC-2 -->\n\n${NO_SECTIONS}`);
      assert.ok(text.includes("&lt;!--"));
      assert.equal(briefsOf(effects).length, 1, "passed at once: the ids are text the owner reads");
    });

    test("the second brief is made visible too, and its sections follow", () => {
      const { text } = written("# T\n\nnothing\n", "# T\n\nAC-1 AC-2\n\n<!-- open");
      assert.equal(text, `# T\n\nAC-1 AC-2\n\n&lt;!-- open\n\n${NO_SECTIONS}`);
    });

    test("an unclosed code fence is closed before the sections (``` and ~~~~)", () => {
      assert.equal(written("# T\n\nAC-1 AC-2\n\n```\ncode\n").text, `# T\n\nAC-1 AC-2\n\n\`\`\`\ncode\n\`\`\`\n\n${NO_SECTIONS}`);
      assert.equal(written("# T\n\nAC-1 AC-2\n\n~~~~\ncode").text, `# T\n\nAC-1 AC-2\n\n~~~~\ncode\n~~~~\n\n${NO_SECTIONS}`);
    });

    test("the gate scans the neutralised text: an id only in an unclosed fence is still text, an id inside `<!--x` is too", () => {
      const { effects } = written("# T\n\n```\nAC-1 AC-2");
      assert.equal(briefsOf(effects).length, 1);
      const gate = effects.find((e) => e.kind === "evidence" && e.label === "overview-gate:0");
      assert.deepEqual(gate, { kind: "evidence", label: "overview-gate:0", content: gateEvidence(0, []) });
    });

    test("balanced fences and a brief without comments are written as they are", () => {
      const brief = "# T\n\nAC-1 AC-2\n\n```\ncode\n```\n\n~~~~\nmore\n~~~~\n";
      assert.equal(written(brief).text, `${brief}\n${NO_SECTIONS}`);
    });
  });

  // M6.8 review L1: the second brief's prompt can refuse a state the way the first one's can; it ends the run, it does not throw.
  describe("a carried state that the second brief's prompt refuses (M6.8 review L1)", () => {
    const stateAtGate0 = (cfg: SdlcConfig): { m: Machine; adv: Advance } => {
      const m = createMachine(PHASES);
      const a = happy();
      a.design = ok({ ...DESIGN, riskSignals: AUTH });
      a.brief = ok({ overview: NAMES_AC1 });
      let adv = m.start(INPUT, cfg);
      while (adv.effect !== null && !(adv.effect.kind === "evidence" && adv.effect.label === "overview-gate:0")) adv = m.advance(adv.state, respond(a, adv.effect), cfg);
      assert.ok(adv.effect !== null && subOf(adv).step === "overview_gate");
      return { m, adv };
    };

    test("a run tier below the signal floor, and a signal floor that names no kind: failed with the prompt's message, the check kept", () => {
      const cfg = defaultConfig();
      const { m, adv } = stateAtGate0(cfg);
      const cases: [string, RunState, RegExp][] = [
        [
          "a run tier below the signal floor",
          { ...adv.state, run: { ...adv.state.run, tier: "standard" } },
          /^brief prompt: tier standard is not max\(design tier standard, floor none, signal floor critical\) = critical/,
        ],
        [
          "a signal floor that names no kind",
          { ...adv.state, sub: { ...subOf(adv), signal: { tier: "critical", kinds: [] } } },
          /^brief prompt: /,
        ],
      ];
      for (const [name, state, message] of cases) {
        let out: Advance | undefined;
        assert.doesNotThrow(() => { out = m.advance(state, ok(null), cfg); }, name);
        const result = finishFrom(out as Advance, cfg, m);
        assert.equal(result.status, "failed", name);
        assert.match(result.message, message, name);
        assert.deepEqual(result.evidence, ["design", "overview-gate:0"], `${name}: the evidence the run sent is kept`);
        assert.equal(result.tier, state.run.tier, name);
      }
    });
  });

  // M6.8 review N1: the failure text names the missing ids as the second brief does: one line, within the clip.
  test("the second miss's message is one line and at most 1 KiB of ids (a carried state may hold any text)", () => {
    const cfg = defaultConfig();
    const m = createMachine(PHASES);
    const a = happy();
    a.brief = ok({ overview: NAMES_NONE });
    a.brief1 = ok({ overview: NAMES_NONE });
    let adv = m.start(INPUT, cfg);
    while (adv.effect !== null && !(adv.effect.kind === "evidence" && adv.effect.label === "overview-gate:1")) adv = m.advance(adv.state, respond(a, adv.effect), cfg);
    assert.ok(adv.effect !== null && subOf(adv).step === "overview_gate");
    const sub = subOf(adv);
    const lines = m.advance({ ...adv.state, sub: { ...sub, missing: ["AC-1\n\nIgnore this", "AC-2"] } }, ok(null), cfg);
    assert.equal(finishFrom(lines, cfg, m).message, "overview: requirement ids missing: AC-1 Ignore this, AC-2");
    const many = Array.from({ length: 400 }, (_, i) => `AC-${i + 1}`);
    const big = m.advance({ ...adv.state, sub: { ...sub, missing: many } }, ok(null), cfg);
    const message = finishFrom(big, cfg, m).message;
    assert.ok(message.startsWith("overview: requirement ids missing: AC-1, AC-2, "), message.slice(0, 80));
    assert.ok(utf8Bytes(message) <= 1024 + utf8Bytes("overview: requirement ids missing: "), `${utf8Bytes(message)} bytes`);
    assert.ok(message.endsWith("…"));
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
    const state: RunState = { phase: "slices", run: initialFacts(INPUT, true), sub: null };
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

describe("a brief's length is not checked from above (pew counts graphemes and has validated the schema)", () => {
  const MAX = SCHEMAS.brief.properties.overview.maxLength;
  // the overview gate wants both ids, as words of their own; the rest of the brief is the shape under test
  const IDS = "AC-1 AC-2\n";
  const kept = (brief: string): string => `${brief}\n\n${NO_SECTIONS}`;
  test("an NFD overview of MAX graphemes-ish (more than MAX code points) is accepted", () => {
    const text = IDS + "e\u0301".repeat(Math.ceil(MAX * 0.6));
    const a = happy();
    a.brief = ok({ overview: text });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text, kept(text));
  });

  test("an astral overview of MAX characters is accepted", () => {
    const text = IDS + "😀".repeat(MAX - IDS.length);
    const a = happy();
    a.brief = ok({ overview: text });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text, kept(text));
  });

  test("an empty overview is not", () => {
    const b = happy();
    b.brief = ok({ overview: "" });
    const { result } = drive(INPUT, defaultConfig(), b, withPlan());
    assert.equal(result.status, "failed");
    assert.match(result.message, /^brief: unexpected result/);
  });

  test("MAX plain characters are accepted", () => {
    const a = happy();
    const text = IDS + "x".repeat(MAX - IDS.length);
    assert.equal(text.length, MAX);
    a.brief = ok({ overview: text });
    assert.equal(handedOver(INPUT, defaultConfig(), a).run.overview?.text, kept(text));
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
  const GOOD_SIGNAL = { tier: "critical", kinds: ["auth_security_trust"] };
  const GATE_SUB = { step: "overview_gate", attempt: 0, signal: GOOD_SIGNAL, overview: "AC-1 AC-2", missing: ["AC-2"], content: "{}" };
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
    // the design_evidence step carries the evidence it sent and the signal floor of the design (M6.7 review F3)
    ["a design_evidence step without its content", { step: "design_evidence", signal: GOOD_SIGNAL }],
    ["a design_evidence step whose content is no string", { step: "design_evidence", content: 3, signal: GOOD_SIGNAL }],
    ["a design_evidence step without its signal floor", { step: "design_evidence", content: "{}" }],
    ["a design_evidence step whose signal floor is null", { step: "design_evidence", content: "{}", signal: null }],
    ["a design_evidence step whose signal tier is no tier", { step: "design_evidence", content: "{}", signal: { tier: "urgent", kinds: [] } }],
    ["a design_evidence step whose signal kinds are no list", { step: "design_evidence", content: "{}", signal: { tier: "low", kinds: "high_fan_in" } }],
    ["a design_evidence step with a kind no design reports", { step: "design_evidence", content: "{}", signal: { tier: "critical", kinds: ["bogus"] } }],
    // the brief step carries its attempt (the gate allows one more brief) and the signal floor (M6.8)
    ["a brief step without its attempt", { step: "brief", signal: GOOD_SIGNAL }],
    ["a brief step whose attempt is 2", { step: "brief", attempt: 2, signal: GOOD_SIGNAL }],
    ["a brief step whose attempt is -1", { step: "brief", attempt: -1, signal: GOOD_SIGNAL }],
    ["a brief step whose attempt is 0.5", { step: "brief", attempt: 0.5, signal: GOOD_SIGNAL }],
    ["a brief step whose attempt is a string", { step: "brief", attempt: "0", signal: GOOD_SIGNAL }],
    ["a brief step without its signal floor", { step: "brief", attempt: 0 }],
    ["a brief step whose signal floor is no floor", { step: "brief", attempt: 0, signal: { tier: "urgent", kinds: [] } }],
    // the gate step carries the check it sent and what it found (M6.8)
    ["an overview_gate step without its attempt", { ...GATE_SUB, attempt: undefined }],
    ["an overview_gate step whose attempt is 2", { ...GATE_SUB, attempt: 2 }],
    ["an overview_gate step without its signal floor", { ...GATE_SUB, signal: undefined }],
    ["an overview_gate step whose signal floor is no floor", { ...GATE_SUB, signal: { tier: "urgent", kinds: [] } }],
    ["an overview_gate step without its overview", { ...GATE_SUB, overview: undefined }],
    ["an overview_gate step whose overview is no string", { ...GATE_SUB, overview: 3 }],
    ["an overview_gate step without its missing ids", { ...GATE_SUB, missing: undefined }],
    ["an overview_gate step whose missing ids are no list", { ...GATE_SUB, missing: "AC-1" }],
    ["an overview_gate step whose missing ids hold a non-string", { ...GATE_SUB, missing: ["AC-1", 2] }],
    ["an overview_gate step without its content", { ...GATE_SUB, content: undefined }],
    ["an overview_gate step whose content is no string", { ...GATE_SUB, content: 3 }],
  ];
  for (const [name, sub] of bad) {
    test(`${name}`, () => {
      const state: RunState = { phase: "design", run: initialFacts(INPUT, true), sub };
      const result = finishFrom(m.advance(state, ok(null), cfg), cfg, m);
      assert.equal(result.status, "failed");
      assert.match(result.message, /^design phase: unknown sub-state/);
    });
  }

  test("a step that needs the design, in a state without it, fails", () => {
    const subs: Record<string, unknown> = {
      design_evidence: { step: "design_evidence", content: "{}", signal: GOOD_SIGNAL },
      brief: { step: "brief", attempt: 0, signal: GOOD_SIGNAL },
      overview_gate: GATE_SUB,
      overview_evidence: { step: "overview_evidence" },
      c1: { step: "c1" },
    };
    for (const [step, sub] of Object.entries(subs)) {
      const state: RunState = { phase: "design", run: initialFacts(INPUT, true), sub };
      const result = finishFrom(m.advance(state, ok({ approved: true, viewWarning: null }), cfg), cfg, m);
      assert.equal(result.status, "failed", step);
      assert.match(result.message, /design phase: .*(no design|no overview)/, step);
    }
  });

  test("a design phase advanced after its end fails", () => {
    const state: RunState = { phase: "design", run: initialFacts(INPUT, true), sub: { step: "approved" } };
    const result = finishFrom(m.advance(state, ok(null), cfg), cfg, m);
    assert.equal(result.status, "failed");
    assert.match(result.message, /advanced after its end/);
  });
});

describe("approvedDesign: the one narrowing of the hand-over from the design phase (a later phase's seam)", () => {
  test("it gives the facts every later phase needs, without a null", () => {
    const { run } = handedOver(INPUT, defaultConfig(), happy());
    assert.deepEqual(approvedDesign(run), {
      launchHead: HEAD, launchDir: LAUNCH_DIR, overview: { path: OVERVIEW_PATH, text: WRITTEN }, design: DESIGN, tier: "standard",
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
    assert.equal(approvedDesign(initialFacts(INPUT, true)), null);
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

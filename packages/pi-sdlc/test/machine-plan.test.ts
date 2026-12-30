// The plan phase (spec §3 phases 3 and 4, §5.3, §9, §15; plan M1.11a). The machine is scripted as in
// machine-design.test.ts: a responder answers every effect in the shapes the adapter will give (spec
// §14.3), and the tests read the effect sequence, the final result and the facts the next phase is
// started with. A stand-in design phase hands over approved facts, so that these tests hold the plan
// phase alone; one integration test runs the real design phase into it.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { userCheckCmd, GIT_TIMEOUT_MS } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { clip, findingValue, planValue, reviewValue, worktreeValue } from "../src/core/decode.ts";
import { applyRefs, applySurfaces, applyTree, commandShell, refsShell, scoreEvidence, scoreOf, scoreStart, surfacesShell, treeShell } from "../src/core/extract.ts";
import type { ScoreState } from "../src/core/extract.ts";
import { PHASES, createMachine } from "../src/core/machine.ts";
import { phaseDesign } from "../src/core/phase-design.ts";
import { phasePlan } from "../src/core/phase-plan.ts";
import { validatePlan } from "../src/core/plan.ts";
import { contextListing, planPrompt, planReviewPrompt, planSubject } from "../src/core/prompts.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { finish, handOver, initialFacts, openedPlan, proceed } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import { parseTierRecord } from "../src/core/tier-audit.ts";
import type { Design, Effect, EffectResult, Finding, Review, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { overviewOf } from "./support/overview-fixture.ts";
import { USAGE } from "./support/usage-fixture.ts";

const INPUT: RunInput = { task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const SENTINEL = { path: "/agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md", bytes: 4096 };
const withContext: RunInput = { ...INPUT, startContext: [SENTINEL] };

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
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
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW = { path: `${LAUNCH_DIR}/overview.md`, text: overviewOf({ title: "# A --context flag", opening: "Start a run from notes: ünïcode ✓." }) };

const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, covers: ["AC-1", "AC-2"], ...over,
});
const PLAN: TddPlan = { slices: [slice("alpha"), slice("beta")], suiteCheck: "npm test" };
const PLAN_B: TddPlan = { slices: [slice("gamma")], suiteCheck: null };
const PASS: Review = { verdict: "pass", findings: [] };
const BLOCKER: Finding = { severity: "blocker", file: "plan", message: "beta has no red check" };
const MAJOR: Finding = { severity: "major", file: "plan", message: "alpha is two changes" };
const FAIL: Review = { verdict: "fail", findings: [BLOCKER, MAJOR] };

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });
const worktree = (name: string): EffectResult => ok({ path: `/runs/r1/${name}`, branch: `pi-extensible-workflows/r1/${name}` });

/** What the responder answers per effect; the agents' answers depend on the round (the label's last part). */
interface Answers {
  phase: EffectResult;
  plan: (round: number) => EffectResult;
  review: (round: number) => EffectResult;
  evidence: (label: string) => EffectResult;
  open: (name: string) => EffectResult;
  head: (name: string) => EffectResult;
  baseline: EffectResult;
  /** The write of the tier record. */
  record: EffectResult;
  usage: EffectResult;
}

const happy = (): Answers => ({
  phase: ok(null),
  plan: () => ok(structuredClone(PLAN)),
  review: () => ok(structuredClone(PASS)),
  evidence: () => ok(null),
  open: worktree,
  head: () => shell(0, `${HEAD}\n`),
  baseline: shell(0, "ok\n"),
  record: ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}/tier.json`] }),
  usage: ok({ usage: USAGE, usageError: null }),
});

const roundOf = (label: string): number => Number(label.split(":")[2]);

function respond(a: Answers, e: Effect): EffectResult {
  switch (e.kind) {
    case "phase": return a.phase;
    case "agent":
      if (e.step === "plan") return a.plan(roundOf(e.label));
      if (e.step === "plan_review") return a.review(roundOf(e.label));
      throw new Error(`the plan phase emitted an agent for step ${e.step}`);
    case "evidence": return a.evidence(e.label);
    case "openWorktree": return a.open(e.worktree);
    case "shell":
      if (e.label.startsWith("score-")) return shell(0, "");
      return e.cmd === "git rev-parse HEAD" ? a.head(e.worktree ?? "-") : a.baseline;
    case "usage": return a.usage;
    case "writeFiles": return a.record;
    default: throw new Error(`the plan phase emitted a ${e.kind} effect`);
  }
}

/** Each effect as one line: its kind, its label or name, and the scope it runs in. */
function tag(e: Effect): string {
  switch (e.kind) {
    case "phase": return `phase ${e.name}`;
    case "agent": return `agent ${e.label}`;
    case "evidence": return `evidence ${e.label}`;
    case "openWorktree": return `open ${e.worktree}`;
    case "shell": return `shell ${e.label} @${e.worktree ?? "-"}`;
    case "usage": return "usage";
    case "writeFiles": return `write ${e.target} ${Object.keys(e.files).join(",")}`;
    default: return e.kind;
  }
}

const RECORD = "write launch tier.json";
/** The effect lines as 0.4.0 emitted them, the tier record's write taken out: what `trace` holds (F4 AC-6). */
const traceOf = (effects: readonly Effect[]): string[] => effects.map(tag).filter((t) => t !== RECORD);

/** What the stand-in design phase hands over: an approved design, at `tier`. */
const approved = (tier: Tier = "standard"): Partial<RunFacts> => ({
  launchHead: HEAD, launchDir: LAUNCH_DIR, overview: OVERVIEW, design: DESIGN, tier,
});

function stubDesign(facts: Partial<RunFacts> = approved()): Phase {
  return {
    next: "plan",
    start: (run) => handOver({ phase: "design", run: { ...run, ...facts }, sub: null }),
    advance: (state) => finish(state, "failed", "the design stub is never advanced"),
  };
}

/** A successor that records the facts it is started with and ends the run, usage read (as the slices phase will). */
function recordingSlices(seen: RunFacts[]): Phase {
  return {
    next: null,
    start(run) {
      seen.push(run);
      const done = finish({ phase: "slices", run, sub: null }, "completed", "slices stub");
      return { ...done, result: { ...done.result, usage: USAGE } };
    },
    advance: (state) => finish(state, "failed", "the slices stub is never advanced"),
  };
}

const planMachine = (seen: RunFacts[] = [], facts: Partial<RunFacts> = approved()) =>
  createMachine({ design: stubDesign(facts), plan: phasePlan, slices: recordingSlices(seen) });

interface Driven {
  effects: Effect[];
  trace: string[];
  result: SdlcResult;
  last: Advance;
}

function drive(a: Answers, cfg: SdlcConfig = defaultConfig(), input: RunInput = INPUT, m = planMachine()): Driven {
  const effects: Effect[] = [];
  let adv: Advance = m.start(input, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 60, "the run does not end");
    effects.push(adv.effect);
    adv = m.advance(adv.state, respond(a, adv.effect), cfg);
  }
  return { effects, trace: traceOf(effects), result: adv.result, last: adv };
}

/** Runs to the hand-over and returns what the slices phase was started with. */
function handedOver(a: Answers, cfg: SdlcConfig = defaultConfig(), input: RunInput = INPUT, facts: Partial<RunFacts> = approved()) {
  const seen: RunFacts[] = [];
  const driven = drive(a, cfg, input, planMachine(seen, facts));
  assert.equal(driven.result.message, "slices stub", `the run reached the slices phase: ${driven.result.message}`);
  assert.equal(seen.length, 1);
  return { ...driven, run: seen[0] };
}

const agentOf = (effects: readonly Effect[], step: string, round = 0): Extract<Effect, { kind: "agent" }> => {
  const e = effects.find((x) => x.kind === "agent" && x.step === step && x.label === `${step}:-:${round}`);
  if (e === undefined || e.kind !== "agent") throw new Error(`no agent effect for ${step} round ${round}`);
  return e;
};

const HAPPY_TRACE = [
  "phase plan",
  "agent plan:-:0",
  "agent plan_review:-:0",
  "evidence plan-review-1",
  "evidence plan",
  "shell score-tree:-:0 @-",
  "evidence score",
  "open slice-alpha",
  "shell slice-head:alpha:0 @slice-alpha",
  "open slice-beta",
  "shell slice-head:beta:0 @slice-beta",
  "shell baseline:alpha:0 @slice-alpha",
];

const deepFreeze = <T>(x: T): T => {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
};

/** Per-tier aliases for the two plan roles, so that the tier a cell was read at shows. */
function tieredConfig(): SdlcConfig {
  const cfg = defaultConfig();
  for (const role of ["plan", "planReview"]) {
    cfg.workflows.hybrid.models[role] = { low: `${role}-low`, standard: `${role}-std`, critical: `${role}-crit` };
  }
  return cfg;
}

describe("the phase", () => {
  test("the default machine has the plan phase, which hands over to slices", () => {
    assert.equal(PHASES.plan, phasePlan);
    assert.equal(phasePlan.next, "slices");
  });

  test("it starts with the phase effect, named plan, outside every scope", () => {
    const adv = createMachine({ design: stubDesign(), plan: phasePlan }).start(INPUT, defaultConfig());
    assert.deepEqual(adv.effect, { kind: "phase", name: "plan" });
    assert.equal(adv.state.phase, "plan");
  });

  test("started without an approved design it fails the run and does not throw", () => {
    const { result, trace } = drive(happy(), defaultConfig(), INPUT, planMachine([], {}));
    assert.equal(result.status, "failed");
    assert.equal(result.message, "plan phase: started without an approved design");
    assert.deepEqual(trace, ["usage"]);
  });

  test("the happy path: plan, review, evidence, every slice opened and checked in order, the baseline, the hand-over", () => {
    assert.deepEqual(handedOver(happy()).trace, HAPPY_TRACE);
  });
});

describe("the plan step", () => {
  test("the prompt is planPrompt at the effective tier, with the starting context listed", () => {
    const cfg = defaultConfig();
    const { effects } = handedOver(happy(), cfg, withContext);
    const plan = agentOf(effects, "plan");
    assert.equal(plan.prompt, planPrompt(withContext, DESIGN, cfg, "standard"));
    assert.ok(plan.prompt.includes(contextListing([SENTINEL])));
    assert.ok(plan.prompt.includes(SENTINEL.path));
  });

  test("a fresh session outside every scope, schema plan, no retry, the plan role at the tier", () => {
    for (const tier of ["low", "standard", "critical"] as const) {
      const cfg = tieredConfig();
      const { effects } = handedOver(happy(), cfg, INPUT, approved(tier));
      const plan = agentOf(effects, "plan");
      assert.deepEqual(
        { ...plan, prompt: "" },
        { kind: "agent", label: "plan:-:0", step: "plan", model: `plan-${{ low: "low", standard: "std", critical: "crit" }[tier]}`,
          prompt: "", schema: "plan", worktree: null, session: null, retries: 0, guides: [] },
      );
    }
  });

  test("a plan the shape of which is wrong fails the run", () => {
    for (const value of [null, "a plan", { slices: "x", suiteCheck: null }, { slices: [] }, { slices: [{ id: "a" }], suiteCheck: null }]) {
      const { result, trace } = drive({ ...happy(), plan: () => ok(value) });
      assert.equal(result.status, "failed");
      assert.match(result.message, /^plan: unexpected result \(a TddPlan\)/);
      assert.deepEqual(trace, ["phase plan", "agent plan:-:0", "usage"]);
    }
  });
});

describe("the plan review step", () => {
  test("the prompt is planReviewPrompt: the checks and the size warnings, no context files", () => {
    const cfg = defaultConfig();
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 }), slice("beta")], suiteCheck: "npm test" };
    const warnings = validatePlan(big, cfg, "standard", DESIGN.requirements.map((q) => q.id)).warnings;
    assert.equal(warnings.length, 1);
    const { effects } = handedOver({ ...happy(), plan: () => ok(structuredClone(big)) }, cfg, withContext);
    const review = agentOf(effects, "plan_review");
    assert.equal(review.prompt, planReviewPrompt(withContext, DESIGN, big, warnings, cfg));
    assert.ok(review.prompt.includes("slice alpha: node --test test/alpha.test.ts"));
    assert.ok(review.prompt.includes("suiteCheck: npm test"));
    assert.ok(review.prompt.includes(warnings[0]));
    assert.ok(!review.prompt.includes(SENTINEL.path), "no context file");
    assert.ok(!review.prompt.includes(contextListing([SENTINEL])), "no context listing");
  });

  test("a fresh session outside every scope, schema review, the planReview role at the tier", () => {
    const cfg = tieredConfig();
    const { effects } = handedOver(happy(), cfg, INPUT, approved("critical"));
    assert.deepEqual(
      { ...agentOf(effects, "plan_review"), prompt: "" },
      { kind: "agent", label: "plan_review:-:0", step: "plan_review", model: "planReview-crit", prompt: "",
        schema: "review", worktree: null, session: null, retries: 0, guides: [], subject: planSubject(cfg, []) },
    );
  });

  test("what the review stands for: the limits the plan is over, and whether slices are built at the same time", () => {
    const subject = (over: Partial<SdlcConfig["slices"]>): string | undefined => {
      const cfg = defaultConfig();
      Object.assign(cfg.slices, over);
      return agentOf(handedOver(happy(), cfg).effects, "plan_review").subject;
    };
    assert.equal(subject({ maxFiles: 9 }), subject({}));
    assert.equal(new Set([subject({}), subject({ maxImplLines: 1 }), subject({ maxParallel: 1 })]).size, 3);
  });

  test("the plan and the review both read the effective tier: startAtCloud is valid at critical only", () => {
    const cloud: TddPlan = { slices: [slice("alpha", { startAtCloud: true })], suiteCheck: null };
    const answers = { ...happy(), plan: () => ok(structuredClone(cloud)) };
    const on = defaultConfig();
    on.workflows.hybrid.startAtCloud = true;
    const crit = handedOver(answers, on, INPUT, approved("critical"));
    assert.equal(agentOf(crit.effects, "plan").prompt, planPrompt(INPUT, DESIGN, on, "critical"));
    assert.deepEqual(crit.trace.slice(0, 3), ["phase plan", "agent plan:-:0", "agent plan_review:-:0"]);

    const std = drive(answers, on);
    const errors = validatePlan(cloud, on, "standard", DESIGN.requirements.map((q) => q.id)).errors;
    assert.equal(errors.length, 1);
    assert.equal(agentOf(std.effects, "plan", 1).prompt, planPrompt(INPUT, DESIGN, on, "standard", { plan: cloud, findings: errors }));
    assert.ok(!std.trace.includes("agent plan_review:-:0"), "an invalid plan is not reviewed");
  });

  test("every review is kept as evidence, passing or not, before anything else happens", () => {
    const a = { ...happy(), review: (n: number) => ok(n === 0 ? structuredClone(FAIL) : structuredClone(PASS)) };
    const { trace, effects } = handedOver(a);
    assert.deepEqual(trace.slice(0, 7), [
      "phase plan", "agent plan:-:0", "agent plan_review:-:0", "evidence plan-review-1",
      "agent plan:-:1", "agent plan_review:-:1", "evidence plan-review-2",
    ]);
    const evidence = effects.filter((e): e is Extract<Effect, { kind: "evidence" }> => e.kind === "evidence");
    assert.deepEqual(JSON.parse(evidence[0].content), { round: 1, plan: PLAN, sizeWarnings: [], review: FAIL });
    assert.deepEqual(JSON.parse(evidence[1].content), { round: 2, plan: PLAN, sizeWarnings: [], review: PASS });
  });

  test("a review's evidence holds the plan it judged and that plan's size warnings, so that a rejected plan is kept", () => {
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 })], suiteCheck: null };
    const cfg = defaultConfig();
    const a = {
      ...happy(),
      plan: (n: number) => ok(structuredClone(n === 0 ? PLAN : big)),
      review: (n: number) => ok(structuredClone(n === 0 ? FAIL : PASS)),
    };
    const { effects } = handedOver(a, cfg);
    const reviews = effects.filter((e): e is Extract<Effect, { kind: "evidence" }> => e.kind === "evidence" && e.label.startsWith("plan-review-"));
    assert.deepEqual(reviews.map((e) => e.label), ["plan-review-1", "plan-review-2"]);
    const [first, second] = reviews.map((e) => JSON.parse(e.content));
    assert.deepEqual(first.plan, PLAN);
    assert.deepEqual(second.plan, big);
    assert.deepEqual(second.sizeWarnings, validatePlan(big, cfg, "standard", DESIGN.requirements.map((q) => q.id)).warnings);
    assert.equal(second.sizeWarnings.length, 1);
  });

  test("a review that is no review fails the run", () => {
    for (const value of [null, { verdict: "maybe", findings: [] }, { verdict: "pass" }, { verdict: "fail", findings: [{ severity: "huge", file: "f", message: "m" }] }]) {
      const { result, trace } = drive({ ...happy(), review: () => ok(value) });
      assert.equal(result.status, "failed");
      assert.match(result.message, /^plan review: unexpected result \(a Review\)/);
      assert.deepEqual(trace, ["phase plan", "agent plan:-:0", "agent plan_review:-:0", "usage"]);
    }
  });
});

describe("language guides (spec §6, M6.19)", () => {
  const MIXED = { ...approved(), languages: ["rust", "nix", "typescript"] };
  const guidesOf = (effects: readonly Effect[]): Record<string, string[]> =>
    Object.fromEntries(effects.flatMap((e) => (e.kind === "agent" ? [[e.label, e.guides]] : [])));

  test("the plan and its review carry the run's languages' guides for their own step", () => {
    const { effects } = handedOver(happy(), defaultConfig(), INPUT, MIXED);
    assert.deepEqual(guidesOf(effects), { "plan:-:0": ["rust", "nix", "typescript"], "plan_review:-:0": ["rust", "nix", "typescript"] });
  });

  test("filtered by each guide's steps, in config order, at most languages.max", () => {
    const cfg = defaultConfig();
    cfg.languages.guides[0].steps = ["plan"];
    cfg.languages.guides[1].steps = ["plan_review"];
    cfg.languages.guides[2].steps = ["design", "implement"];
    assert.deepEqual(guidesOf(handedOver(happy(), cfg, INPUT, MIXED).effects), { "plan:-:0": ["rust"], "plan_review:-:0": ["nix"] });
    const one = defaultConfig();
    one.languages.max = 2;
    assert.deepEqual(guidesOf(handedOver(happy(), one, INPUT, MIXED).effects), { "plan:-:0": ["rust", "nix"], "plan_review:-:0": ["rust", "nix"] });
    one.languages.max = 0;
    assert.deepEqual(guidesOf(handedOver(happy(), one, INPUT, MIXED).effects), { "plan:-:0": [], "plan_review:-:0": [] });
  });

  test("the cut to languages.max is guidesFor's, after the step filter: a language whose guide skips the step takes no place", () => {
    const skipPlan = defaultConfig();
    skipPlan.languages.max = 1;
    skipPlan.languages.guides[0].steps = ["design", "plan_review"];
    assert.deepEqual(guidesOf(handedOver(happy(), skipPlan, INPUT, MIXED).effects), { "plan:-:0": ["nix"], "plan_review:-:0": ["rust"] });
    const skipReview = defaultConfig();
    skipReview.languages.max = 1;
    skipReview.languages.guides[0].steps = ["design", "plan"];
    assert.deepEqual(guidesOf(handedOver(happy(), skipReview, INPUT, MIXED).effects), { "plan:-:0": ["rust"], "plan_review:-:0": ["nix"] });
  });

  test("a language the run lacks gives no guide: a repository of one language gets that one", () => {
    const { effects } = handedOver(happy(), defaultConfig(), INPUT, { ...approved(), languages: ["nix"] });
    assert.deepEqual(guidesOf(effects), { "plan:-:0": ["nix"], "plan_review:-:0": ["nix"] });
    assert.deepEqual(guidesOf(handedOver(happy(), defaultConfig()).effects), { "plan:-:0": [], "plan_review:-:0": [] });
  });

  test("every round's plan and review carry them, not the first only", () => {
    const answers = { ...happy(), review: (round: number) => ok(structuredClone(round === 0 ? FAIL : PASS)) };
    const { effects } = handedOver(answers, defaultConfig(), INPUT, MIXED);
    const all = ["rust", "nix", "typescript"];
    assert.deepEqual(guidesOf(effects), { "plan:-:0": all, "plan_review:-:0": all, "plan:-:1": all, "plan_review:-:1": all });
  });

  test("the languages the run has are not changed by the phase", () => {
    assert.deepEqual(handedOver(happy(), defaultConfig(), INPUT, MIXED).run.languages, ["rust", "nix", "typescript"]);
  });
});

describe("rounds (spec §3 R2)", () => {
  test("a failing review re-plans with the plan and every finding of the review", () => {
    const cfg = defaultConfig();
    const a = { ...happy(), review: (n: number) => ok(n === 0 ? structuredClone(FAIL) : structuredClone(PASS)) };
    const { effects, trace, run } = handedOver(a, cfg);
    assert.equal(agentOf(effects, "plan", 1).prompt, planPrompt(INPUT, DESIGN, cfg, "standard", { plan: PLAN, findings: [BLOCKER, MAJOR] }));
    assert.ok(agentOf(effects, "plan", 1).prompt.includes(BLOCKER.message));
    assert.equal(trace.filter((t) => t.startsWith("open ")).length, 2);
    assert.deepEqual(run.plan, PLAN);
  });

  test("the plan of the last round is the one that is kept", () => {
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? PLAN : PLAN_B)), review: (n: number) => ok(structuredClone(n === 0 ? FAIL : PASS)) };
    const { run, trace } = handedOver(a);
    assert.deepEqual(run.plan, PLAN_B);
    assert.deepEqual(trace.filter((t) => t.startsWith("open ")), ["open slice-gamma"]);
  });

  test("a review passes iff it does not block: major findings do not, a blocker in a passing review does, a failing review always does", () => {
    const cases: [string, Review, boolean][] = [
      ["pass without findings", PASS, false],
      ["pass with major and minor findings", { verdict: "pass", findings: [MAJOR, { ...MAJOR, severity: "minor" }] }, false],
      ["pass with a blocker", { verdict: "pass", findings: [BLOCKER] }, true],
      ["fail with only a minor finding", { verdict: "fail", findings: [{ ...MAJOR, severity: "minor" }] }, true],
      ["fail without findings", { verdict: "fail", findings: [] }, true],
    ];
    for (const [name, review, blocks] of cases) {
      const { trace } = drive({ ...happy(), review: () => ok(structuredClone(review)) });
      assert.equal(trace.includes("agent plan:-:1"), blocks, name);
    }
  });

  test("a failing review without findings is re-planned with a finding that says so", () => {
    const { effects } = drive({ ...happy(), review: () => ok({ verdict: "fail", findings: [] }) });
    assert.match(agentOf(effects, "plan", 1).prompt, /the plan review failed the plan without giving findings/);
  });

  test("rounds exhausted: plan_rejected, no worktree, tier and the last findings in the result", () => {
    const { result, trace } = drive({ ...happy(), review: () => ok(structuredClone(FAIL)) });
    assert.equal(result.status, "plan_rejected");
    assert.equal(result.tier, "standard");
    assert.match(result.message, /rejected in 2 rounds \(planReviewRounds 2\)/);
    assert.ok(result.message.includes(BLOCKER.message));
    assert.deepEqual(trace, [
      "phase plan", "agent plan:-:0", "agent plan_review:-:0", "evidence plan-review-1",
      "agent plan:-:1", "agent plan_review:-:1", "evidence plan-review-2", "usage",
    ]);
    assert.deepEqual(result.slices, []);
    assert.equal(result.usage !== null, true);
    assert.deepEqual(result.evidence, ["plan-review-1", "plan-review-2"]);
  });

  test("planReviewRounds is the number of plan+review rounds", () => {
    for (const rounds of [1, 2, 3]) {
      const cfg = defaultConfig();
      cfg.workflows.hybrid.planReviewRounds = rounds;
      const { trace, result } = drive({ ...happy(), review: () => ok(structuredClone(FAIL)) }, cfg);
      assert.equal(result.status, "plan_rejected");
      assert.equal(trace.filter((t) => t.startsWith("agent plan:")).length, rounds);
      assert.equal(trace.filter((t) => t.startsWith("agent plan_review:")).length, rounds);
    }
  });

  test("the last round may pass", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.planReviewRounds = 3;
    const { run } = handedOver({ ...happy(), review: (n: number) => ok(structuredClone(n < 2 ? FAIL : PASS)) }, cfg);
    assert.deepEqual(run.plan, PLAN);
  });

  test("a rejection names the findings, clipped, and no more than the cap", () => {
    const long: Review = { verdict: "fail", findings: [{ severity: "blocker", file: "f", message: "é".repeat(50_000) }] };
    const { result } = drive({ ...happy(), review: () => ok(structuredClone(long)) });
    assert.equal(result.status, "plan_rejected");
    assert.ok(utf8Bytes(result.message) < 2048, `${utf8Bytes(result.message)} bytes`);
    assert.ok(result.message.endsWith("…"));
  });

  test("a rejection lists the blockers first, so that clipping cannot cut one away; the re-plan prompt keeps the reviewer's order", () => {
    const cfg = defaultConfig();
    const minor: Finding = { severity: "minor", file: "f", message: `a long minor finding ${"é".repeat(50_000)}` };
    const second: Finding = { ...BLOCKER, message: "gamma has no test" };
    const review: Review = { verdict: "fail", findings: [minor, MAJOR, BLOCKER, second] };
    const { result, effects } = drive({ ...happy(), review: () => ok(structuredClone(review)) }, cfg);
    assert.equal(result.status, "plan_rejected");
    const at = (m: string): number => result.message.indexOf(m);
    assert.ok(at(BLOCKER.message) > 0 && at(second.message) > at(BLOCKER.message), "the blockers, in the reviewer's order");
    assert.ok(at(MAJOR.message) > at(second.message), "then the major finding");
    assert.ok(at("a long minor finding") > at(MAJOR.message), "the minor one last, and the one that is clipped");
    assert.ok(utf8Bytes(result.message) < 2048);
    assert.equal(agentOf(effects, "plan", 1).prompt, planPrompt(INPUT, DESIGN, cfg, "standard", { plan: PLAN, findings: review.findings }));
  });

  test("one round is not \"1 rounds\"", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.planReviewRounds = 1;
    const { result } = drive({ ...happy(), review: () => ok(structuredClone(FAIL)) }, cfg);
    assert.equal(result.status, "plan_rejected");
    assert.match(result.message, /^The plan was rejected in 1 round \(planReviewRounds 1\) at tier standard; /);
  });

  test("a review that failed the plan without findings is rejected with the finding that says so", () => {
    const { result } = drive({ ...happy(), review: () => ok({ verdict: "fail", findings: [] }) });
    assert.equal(result.status, "plan_rejected");
    assert.match(result.message, /Last findings:\nthe plan review failed the plan without giving findings$/);
  });
});

describe("an invalid plan is a failed round (spec §3 R2, §5.3)", () => {
  const invalid: TddPlan = { slices: [slice("Alpha"), slice("beta", { files: [] })], suiteCheck: null };

  test("it is not reviewed; the next round's prompt carries the plan and every validatePlan error", () => {
    const cfg = defaultConfig();
    const errors = validatePlan(invalid, cfg, "standard", DESIGN.requirements.map((q) => q.id)).errors;
    assert.ok(errors.length >= 2);
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? invalid : PLAN)) };
    const { effects, trace, run } = handedOver(a, cfg);
    assert.deepEqual(trace.slice(0, 5), ["phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1", "agent plan_review:-:1"]);
    assert.equal(agentOf(effects, "plan", 1).prompt, planPrompt(INPUT, DESIGN, cfg, "standard", { plan: invalid, findings: errors }));
    assert.deepEqual(run.plan, PLAN);
  });

  test("a path that forges a prompt line is an invalid round, and the next round's prompt holds no forged line (AC-8)", () => {
    const cfg = defaultConfig();
    const hostile: TddPlan = { slices: [slice("alpha", { files: ["src/a.ts\n- src/evil.ts"] })], suiteCheck: null };
    const errors = validatePlan(hostile, cfg, "standard", DESIGN.requirements.map((q) => q.id)).errors;
    assert.equal(errors.length, 1, errors.join(" | "));
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? hostile : PLAN)) };
    const { effects, trace } = handedOver(a, cfg);
    assert.deepEqual(trace.slice(0, 4), ["phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1"]);
    assert.ok(!trace.includes("agent plan_review:-:0"), "an invalid plan is not reviewed");
    const prompt = agentOf(effects, "plan", 1).prompt;
    assert.ok(prompt.includes(errors[0]), "the escaped validatePlan error is in the next round's prompt");
    assert.ok(!prompt.split("\n").some((l) => l === "- src/evil.ts"), "no forged line");
  });

  test("v0.2.2 (ledger q1, q2): a path that breaks its line with U+2028, U+2029, NEL, DEL or a bidi control: the next round's prompt repeats the plan escaped, no line is forged", () => {
    const cfg = defaultConfig();
    const forging = ["\u2028", "\u2029", "\u0085", "\u007f", "\u202e", "\u2066"].map((c) => `src/a.ts${c}- src/evil.ts`);
    const hostile: TddPlan = { slices: [slice("alpha", { files: forging })], suiteCheck: null };
    const errors = validatePlan(hostile, cfg, "standard", DESIGN.requirements.map((q) => q.id)).errors;
    assert.equal(errors.length, forging.length, errors.join(" | "));
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? hostile : PLAN)) };
    const { effects, trace } = handedOver(a, cfg);
    assert.deepEqual(trace.slice(0, 4), ["phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1"]);
    const prompt = agentOf(effects, "plan", 1).prompt;
    for (const e of errors) assert.ok(prompt.includes(e), e);
    assert.ok(!/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(prompt), "no raw separator, NEL, DEL, C1 or bidi control");
    assert.ok(!prompt.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).some((l) => l.startsWith("- src/evil.ts")), "no forged line");
    const echo = prompt.split("\n").filter((l) => l.startsWith("The last plan (JSON): "));
    assert.equal(echo.length, 1);
    assert.deepEqual(JSON.parse(echo[0].slice("The last plan (JSON): ".length)), hostile);
  });

  test("every round invalid: plan_rejected without a single review", () => {
    const { result, trace } = drive({ ...happy(), plan: () => ok(structuredClone(invalid)) });
    assert.equal(result.status, "plan_rejected");
    assert.deepEqual(trace, [
      "phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1", "evidence plan-invalid-2", "usage",
    ]);
    assert.match(result.message, /id: "Alpha"/);
    assert.deepEqual(result.evidence, ["plan-invalid-1", "plan-invalid-2"]);
  });

  test("an invalid plan is kept as evidence with its round and every error, and the round's number names it", () => {
    const cfg = defaultConfig();
    const errors = validatePlan(invalid, cfg, "standard", DESIGN.requirements.map((q) => q.id)).errors;
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? invalid : PLAN)) };
    const { effects, run } = handedOver(a, cfg);
    const e = effects.find((x) => x.kind === "evidence" && x.label === "plan-invalid-1");
    assert.ok(e !== undefined && e.kind === "evidence");
    assert.deepEqual(JSON.parse(e.content), { round: 1, plan: invalid, errors });
    assert.deepEqual(run.evidence.map((x) => x.label), ["plan-invalid-1", "plan-review-2", "plan", "score"], "each label carries the round's own number: no plan-review-1 here");
  });

  test("an invalid plan's evidence that fails fails the run", () => {
    const a = {
      ...happy(),
      plan: () => ok(structuredClone(invalid)),
      evidence: (l: string) => (l === "plan-invalid-1" ? err("EVIDENCE_FAILED", "full") : ok(null)),
    };
    const { result, trace } = drive(a);
    assert.equal(result.status, "failed");
    assert.match(result.message, /^evidence plan-invalid-1: EVIDENCE_FAILED: full/);
    assert.deepEqual(trace, ["phase plan", "agent plan:-:0", "evidence plan-invalid-1", "usage"]);
  });

  test("an invalid round and a blocking review count against the same rounds", () => {
    const a = { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? invalid : PLAN)), review: () => ok(structuredClone(FAIL)) };
    const { result, trace } = drive(a);
    assert.equal(result.status, "plan_rejected");
    assert.deepEqual(trace.filter((t) => t.startsWith("agent")), ["agent plan:-:0", "agent plan:-:1", "agent plan_review:-:1"]);
  });

  test("a size violation is invalid in reject mode (re-plan, then rejected) and a warning in warn mode", () => {
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 })], suiteCheck: null };
    const a = { ...happy(), plan: () => ok(structuredClone(big)) };

    const reject = defaultConfig();
    reject.slices.onExceed = "reject";
    const rejected = drive(a, reject);
    assert.equal(rejected.result.status, "plan_rejected");
    assert.deepEqual(rejected.trace, [
      "phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1", "evidence plan-invalid-2", "usage",
    ]);
    assert.match(agentOf(rejected.effects, "plan", 1).prompt, /exceeds maxImplLines 400/);

    const warn = defaultConfig();
    const { run, trace } = handedOver(a, warn);
    assert.ok(trace.includes("agent plan_review:-:0"));
    assert.deepEqual(run.warnings, validatePlan(big, warn, "standard", DESIGN.requirements.map((q) => q.id)).warnings);
    assert.equal(run.warnings.length, 1);
  });

  test("a mechanical slice may have more files in reject mode, as validatePlan says", () => {
    const files = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
    const cfg = defaultConfig();
    cfg.slices.onExceed = "reject";
    const mech: TddPlan = { slices: [slice("alpha", { files, mechanical: true })], suiteCheck: null };
    const plain: TddPlan = { slices: [slice("alpha", { files })], suiteCheck: null };
    assert.ok(handedOver({ ...happy(), plan: () => ok(structuredClone(mech)) }, cfg).trace.includes("open slice-alpha"));
    assert.equal(drive({ ...happy(), plan: () => ok(structuredClone(plain)) }, cfg).result.status, "plan_rejected");
  });
});

describe("what the approved plan leaves for the next phase", () => {
  test("the plan, the size warnings, the evidence labels and the baseline", () => {
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 })], suiteCheck: null };
    const { run } = handedOver({ ...happy(), plan: () => ok(structuredClone(big)) });
    assert.deepEqual(run.plan, big);
    assert.equal(run.warnings.length, 1);
    assert.deepEqual(run.evidence.map((e) => e.label), ["plan-review-1", "plan", "score"]);
    assert.equal(run.baseline, "skipped");
    assert.equal(run.tier, "standard");
    assert.equal(run.launchHead, HEAD);
  });

  test("the plan evidence holds the plan, every check command and the size warnings", () => {
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 }), slice("beta")], suiteCheck: "npm test" };
    const { effects, run } = handedOver({ ...happy(), plan: () => ok(structuredClone(big)) });
    const e = effects.find((x) => x.kind === "evidence" && x.label === "plan");
    assert.ok(e !== undefined && e.kind === "evidence");
    assert.ok(e.content.includes(JSON.stringify(big, null, 2)));
    for (const c of ["node --test test/alpha.test.ts", "node --test test/beta.test.ts", "npm test"]) assert.ok(e.content.includes(c), c);
    assert.ok(e.content.includes(run.warnings[0]));
  });

  test("the plan is stored without a size warning when there is none", () => {
    const { run, effects } = handedOver(happy());
    assert.deepEqual(run.warnings, []);
    const e = effects.find((x) => x.kind === "evidence" && x.label === "plan");
    assert.ok(e !== undefined && e.kind === "evidence");
    assert.match(e.content, /Size warnings\nnone/);
  });

  test("openedPlan narrows the facts a slices phase starts from, and is null when any is missing", () => {
    const { run } = handedOver(happy());
    assert.deepEqual(openedPlan(run), {
      launchHead: HEAD, launchDir: LAUNCH_DIR, overview: OVERVIEW, design: DESIGN, tier: "standard",
      plan: PLAN, baseline: "green",
      worktrees: [
        { id: "alpha", name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "pi-extensible-workflows/r1/slice-alpha" },
        { id: "beta", name: "slice-beta", path: "/runs/r1/slice-beta", branch: "pi-extensible-workflows/r1/slice-beta" },
      ],
    });
    assert.equal(openedPlan(initialFacts(INPUT, true)), null);
    assert.equal(openedPlan({ ...run, plan: null }), null);
    assert.equal(openedPlan({ ...run, baseline: null }), null);
    assert.equal(openedPlan({ ...run, design: null }), null);
    assert.equal(openedPlan({ ...run, worktrees: run.worktrees.slice(1) }), null);
    assert.equal(openedPlan({ ...run, worktrees: [...run.worktrees].reverse() }), null);
  });
});

describe("every answered evidence is in the facts, content included: the archive's source (spec §9, §14.3)", () => {
  const bad: TddPlan = { slices: [slice("Alpha")], suiteCheck: null };
  const cases: [string, Answers][] = [
    ["a plan that passes at once", happy()],
    ["a failing review, then a passing one", { ...happy(), review: (n: number) => ok(structuredClone(n === 0 ? FAIL : PASS)) }],
    ["an invalid plan, then a passing round", { ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? bad : PLAN)) }],
    ["every round rejected", { ...happy(), review: () => ok(structuredClone(FAIL)) }],
    ["a red baseline", { ...happy(), baseline: shell(1, "red") }],
    ["the plan's evidence that fails", { ...happy(), evidence: (l: string) => (l === "plan" ? err("EVIDENCE_FAILED", "full") : ok(null)) }],
  ];
  for (const [name, a] of cases) {
    test(name, () => {
      const { effects, last } = drive(a);
      const answeredOk = effects
        .filter((e): e is Extract<Effect, { kind: "evidence" }> => e.kind === "evidence")
        .filter((e) => a.evidence(e.label).ok)
        .map((e) => ({ label: e.label, content: e.content }));
      assert.ok(answeredOk.length > 0);
      assert.deepEqual(last.state.run.evidence, answeredOk);
      assert.ok(last.result !== null);
      assert.deepEqual(last.result.evidence, answeredOk.map((e) => e.label));
    });
  }
});

describe("the worktrees a stopped run leaves in place are in its result (spec §9, §14.3, §15)", () => {
  const kept = (...names: string[]) => names.map((name) => ({ name, path: `/runs/r1/${name}`, branch: `pi-extensible-workflows/r1/${name}` }));
  const cases: [string, Answers, string[]][] = [
    ["the plan is rejected: no worktree was opened", { ...happy(), review: () => ok(structuredClone(FAIL)) }, []],
    ["the plan agent fails before any", { ...happy(), plan: () => err("AGENT_FAILED", "x") }, []],
    ["the first worktree cannot be created", { ...happy(), open: () => err("WORKTREE_FAILED", "dirty") }, []],
    ["the second cannot be created", { ...happy(), open: (n: string) => (n === "slice-beta" ? err("WORKTREE_FAILED", "dirty") : worktree(n)) }, ["slice-alpha"]],
    ["the checkout changed at the first slice", { ...happy(), head: () => shell(0, `${OTHER_HEAD}\n`) }, ["slice-alpha"]],
    ["the checkout changed at the second slice", { ...happy(), head: (n: string) => shell(0, `${n === "slice-beta" ? OTHER_HEAD : HEAD}\n`) }, ["slice-alpha", "slice-beta"]],
    ["a red baseline", { ...happy(), baseline: shell(1, "red") }, ["slice-alpha", "slice-beta"]],
    ["a baseline that could not run", { ...happy(), baseline: shell(127) }, ["slice-alpha", "slice-beta"]],
  ];
  for (const [name, a, names] of cases) {
    test(`${name}: ${names.length === 0 ? "none listed" : names.join(", ")}`, () => {
      const { result } = drive(a);
      assert.notEqual(result.status, "completed");
      assert.deepEqual(result.worktrees, kept(...names));
    });
  }

  test("a baseline that cannot be bounded lists them too", () => {
    const cfg = defaultConfig();
    cfg.timeouts.checkMs = 0;
    assert.deepEqual(drive(happy(), cfg).result.worktrees, kept("slice-alpha", "slice-beta"));
  });
});

describe("opening the slices (spec §9)", () => {
  test("every slice in plan order: openWorktree, then git rev-parse HEAD in its scope, before any slice work", () => {
    const { effects } = handedOver(happy());
    const from = effects.findIndex((e) => e.kind === "openWorktree");
    assert.deepEqual(effects.slice(from, from + 4), [
      { kind: "openWorktree", worktree: "slice-alpha" },
      { kind: "shell", label: "slice-head:alpha:0", cmd: "git rev-parse HEAD", bare: "git rev-parse HEAD", worktree: "slice-alpha", timeoutMs: GIT_TIMEOUT_MS },
      { kind: "openWorktree", worktree: "slice-beta" },
      { kind: "shell", label: "slice-head:beta:0", cmd: "git rev-parse HEAD", bare: "git rev-parse HEAD", worktree: "slice-beta", timeoutMs: GIT_TIMEOUT_MS },
    ]);
    assert.ok(effects.slice(0, from).every((e) => e.kind !== "openWorktree"), "no worktree before the plan is approved");
    assert.ok(effects.every((e) => e.kind !== "agent" || e.step === "plan" || e.step === "plan_review"), "no implementer");
  });

  test("a plan of one slice opens one", () => {
    const { trace } = handedOver({ ...happy(), plan: () => ok(structuredClone(PLAN_B)) });
    assert.deepEqual(trace.slice(7), ["open slice-gamma", "shell slice-head:gamma:0 @slice-gamma"]);
  });

  test("a HEAD that differs from the launch HEAD fails the run: the checkout changed during the run", () => {
    for (const bad of ["alpha", "beta"]) {
      const a = { ...happy(), head: (n: string) => shell(0, `${n === `slice-${bad}` ? OTHER_HEAD : HEAD}\n`) };
      const { result, trace, last } = drive(a);
      assert.equal(result.status, "failed");
      assert.match(result.message, /^the checkout changed during the run/);
      assert.ok(result.message.includes(OTHER_HEAD) && result.message.includes(HEAD) && result.message.includes(`slice-${bad}`));
      assert.equal(trace.at(-1), "usage");
      assert.ok(!trace.some((t) => t.startsWith("shell baseline")), "no baseline");
      if (bad === "alpha") assert.ok(!trace.includes("open slice-beta"), "no slice after the first mismatch");
      assert.deepEqual(last.state.run.worktrees.map((w) => w.name), bad === "alpha" ? ["slice-alpha"] : ["slice-alpha", "slice-beta"]);
    }
  });

  test("WORKTREE_FAILED (e.g. a dirty tree) fails the run, naming the slice; what was opened stays in the state", () => {
    const a = { ...happy(), open: (n: string) => (n === "slice-beta" ? err("WORKTREE_FAILED", "the caller tree is dirty") : worktree(n)) };
    const { result, trace, last } = drive(a);
    assert.equal(result.status, "failed");
    assert.equal(result.message, "openWorktree slice-beta: WORKTREE_FAILED: the caller tree is dirty");
    assert.equal(trace.at(-1), "usage");
    assert.deepEqual(last.state.run.worktrees.map((w) => w.name), ["slice-alpha"]);
  });

  const failures: [string, Partial<Answers>, RegExp][] = [
    ["the phase effect fails", { phase: err("CANCELLED", "stop") }, /^phase plan: CANCELLED: stop/],
    ["the plan agent fails", { plan: () => err("AGENT_FAILED", "no plan") }, /^plan: AGENT_FAILED: no plan/],
    ["the review agent fails", { review: () => err("AGENT_TIMEOUT", "slow") }, /^plan review: AGENT_TIMEOUT: slow/],
    ["a review's evidence fails", { evidence: (l) => (l === "plan-review-1" ? err("EVIDENCE_FAILED", "full") : ok(null)) }, /^evidence plan-review-1: EVIDENCE_FAILED: full/],
    ["the plan's evidence fails", { evidence: (l) => (l === "plan" ? err("EVIDENCE_FAILED", "full") : ok(null)) }, /^evidence plan: EVIDENCE_FAILED: full/],
    ["a worktree value of the wrong shape", { open: () => ok({ path: "relative", branch: "" }) }, /^openWorktree slice-alpha: unexpected result \(a worktree/],
    ["no value for a worktree", { open: () => ok(null) }, /^openWorktree slice-alpha: unexpected result/],
    ["rev-parse cannot be spawned", { head: () => err("SHELL_FAILED", "spawn error") }, /^HEAD of slice-alpha: SHELL_FAILED: spawn error/],
    ["rev-parse exits non-zero", { head: () => shell(128, "", "fatal: bad object") }, /^HEAD of slice-alpha: git rev-parse HEAD exited 128: fatal: bad object/],
    ["rev-parse is ended by a signal", { head: () => shell(null) }, /^HEAD of slice-alpha: git rev-parse HEAD was ended by a signal/],
    ["rev-parse prints no commit id", { head: () => shell(0, "HEAD\n") }, /^HEAD of slice-alpha: unexpected result \(a commit id\)/],
    ["rev-parse gives no shell result", { head: () => ok("x") }, /^HEAD of slice-alpha: unexpected result \(a shell result\)/],
    ["the baseline cannot be spawned", { baseline: err("SHELL_FAILED", "spawn error") }, /^suiteCheck baseline: SHELL_FAILED: spawn error/],
    ["the baseline gives no shell result", { baseline: ok("x") }, /^suiteCheck baseline: unexpected result \(a shell result\)/],
  ];
  for (const [name, patch, message] of failures) {
    test(`${name}: failed, then one usage read, nothing else`, () => {
      const { result, trace } = drive({ ...happy(), ...patch });
      assert.equal(result.status, "failed");
      assert.match(result.message, message);
      assert.equal(trace.filter((t) => t === "usage").length, 1);
      assert.equal(trace.at(-1), "usage");
      assert.deepEqual(trace.filter((t) => t.startsWith("agent")).filter((t) => !/plan/.test(t)), []);
    });
  }
});

describe("the suite baseline (spec §9)", () => {
  test("without a suiteCheck: no baseline effect, baseline skipped, the hand-over follows the last HEAD", () => {
    const { trace, run } = handedOver({ ...happy(), plan: () => ok({ ...structuredClone(PLAN), suiteCheck: null }) });
    assert.deepEqual(trace.slice(-2), ["open slice-beta", "shell slice-head:beta:0 @slice-beta"]);
    assert.equal(run.baseline, "skipped");
  });

  test("with one: the bounded suiteCheck runs once in the first slice's scope, after every slice is opened", () => {
    const cfg = defaultConfig();
    const { effects, run } = handedOver(happy(), cfg);
    const bounded = userCheckCmd("npm test", cfg.timeouts.checkMs);
    assert.deepEqual(effects.at(-1), { kind: "shell", label: "baseline:alpha:0", worktree: "slice-alpha", ...bounded });
    assert.equal(effects.filter((e) => e.kind === "shell" && e.cmd === bounded.cmd).length, 1);
    assert.equal(run.baseline, "green");
  });

  describe("it runs in the worktree of the slice that the schedule builds first, wherever the plan lists it (2B-2 amendments C16)", () => {
    const of = (id: string, ...dependsOn: string[]): Slice => ({ ...structuredClone(PLAN.slices[0]), id, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], dependsOn });
    const cases: [string, Slice[], number | undefined, string][] = [
      ["the first one listed is the first one built", [of("beta"), of("alpha", "beta")], undefined, "beta"],
      ["a chain listed out of order", [of("beta", "alpha"), of("alpha")], undefined, "alpha"],
      ["independent slices, one at a time", [of("beta"), of("alpha")], 1, "alpha"],
      ["independent slices at the same time: the first by id of their wave", [of("beta"), of("alpha")], undefined, "alpha"],
      ["one that others need, listed last", [of("alpha", "gamma"), of("beta", "gamma"), of("gamma")], 1, "gamma"],
    ];
    for (const [name, slices, limit, id] of cases) {
      test(name, () => {
        const cfg = defaultConfig();
        if (limit !== undefined) cfg.slices.maxParallel = limit;
        const { trace, run } = handedOver({ ...happy(), plan: () => ok({ slices: structuredClone(slices), suiteCheck: "npm test" }) }, cfg);
        assert.equal(trace.at(-1), `shell baseline:${id}:0 @slice-${id}`);
        assert.deepEqual(run.worktrees.map((w) => w.id), slices.map((s) => s.id), "the worktrees are opened in the plan's order");
      });
    }

    test("a plan that has no schedule: the first one listed, and the slices phase says why it cannot go on", () => {
      const slices = [of("beta", "alpha"), of("alpha", "beta")];
      const worktrees = [{ id: "beta", name: "slice-beta", path: "/runs/r1/slice-beta", branch: "b" }, { id: "alpha", name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "a" }];
      const run: RunFacts = { ...initialFacts(INPUT, true), ...approved(), plan: { slices, suiteCheck: "npm test" }, worktrees };
      const next = phasePlan.advance({ phase: "plan", run, sub: { step: "head", index: 1 } }, shell(0, `${HEAD}\n`), defaultConfig());
      assert.ok("effect" in next && next.effect?.kind === "shell" && next.effect.label === "baseline:beta:0", JSON.stringify(next));
    });
  });

  describe("the repository's own check, run at launch (0.6)", () => {
    const COMMAND = "nix flake check";
    const withSuite = (suite: RunInput["suite"]): RunInput => ({ ...INPUT, suite });
    const green = withSuite({ command: COMMAND, head: HEAD, verdict: "green" });
    const red = withSuite({ command: COMMAND, head: HEAD, verdict: "red", output: `${LAUNCH_DIR}/suite.txt` });
    const planned = (suiteCheck: string | null): Answers => ({ ...happy(), plan: () => ok({ ...structuredClone(PLAN), suiteCheck }) });

    test("AC-A9: green at the launch commit: no baseline, and the command is the suite check whatever the planner said", () => {
      for (const said of ["npm test", null, "", "-x"]) {
        const { trace, run, effects } = handedOver(planned(said), defaultConfig(), green);
        assert.equal(trace.at(-1), "shell slice-head:beta:0 @slice-beta");
        assert.deepEqual([run.plan?.suiteCheck, run.baseline], [COMMAND, "green"]);
        assert.ok(agentOf(effects, "plan_review").prompt.includes(`- suiteCheck: ${COMMAND}\n`));
        const kept = effects.find((e) => e.kind === "evidence" && e.label === "plan");
        assert.ok(kept?.kind === "evidence" && kept.content.includes(`- suiteCheck: ${COMMAND}\n`));
      }
    });

    test("green at another commit: the baseline runs it, as without the file", () => {
      const moved = withSuite({ command: COMMAND, head: OTHER_HEAD, verdict: "green" });
      const { effects, run } = handedOver(planned(null), defaultConfig(), moved);
      const last = effects.at(-1);
      assert.ok(last?.kind === "shell" && last.label === "baseline:alpha:0" && last.bare === COMMAND, JSON.stringify(last));
      assert.equal(run.baseline, "green");
      const { result } = drive({ ...planned(null), baseline: shell(1, "red\n") }, defaultConfig(), moved);
      assert.equal(result.message, "suiteCheck red at launch HEAD (exited 1)\nred", "the file is there already");
    });

    test("AC-A10: red: no suite check whatever the planner said, so no baseline either", () => {
      for (const said of ["npm test", null, COMMAND]) {
        const { trace, run } = handedOver(planned(said), defaultConfig(), red);
        assert.equal(trace.at(-1), "shell slice-head:beta:0 @slice-beta");
        assert.deepEqual([run.plan?.suiteCheck, run.baseline], [null, "skipped"]);
      }
    });

    test("a rejected plan goes back to the planner with the command, not with its own answer", () => {
      const { effects } = drive({ ...planned("npm test"), review: (round) => ok(structuredClone(round === 0 ? FAIL : PASS)) }, defaultConfig(), green);
      assert.ok(agentOf(effects, "plan", 1).prompt.includes(`"suiteCheck":"${COMMAND}"`));
    });

    test("AC-A11: a late red baseline without the file: the message ends with the ready file", () => {
      for (const answer of [shell(1, "red\n"), shell(124, "red\n")]) {
        const { result } = drive({ ...happy(), baseline: answer });
        assert.ok(result.message.endsWith('\nred\nTo run this check before anything is paid, commit .pi-sdlc/checks.json: {"version":1,"suiteCheck":"npm test"} (look at the command first: a model wrote it)'), result.message);
      }
      const { result } = drive({ ...happy(), baseline: shell(127, "npm: not found\n") });
      assert.ok(!result.message.includes("checks.json"), "a command that does not run is no advice");
    });
  });

  test("a suiteCheck is quoted, never run as a shell fragment of ours", () => {
    const cmd = "npm test -- --grep 'it''s'; rm -rf /";
    const { effects } = handedOver({ ...happy(), plan: () => ok({ ...structuredClone(PLAN), suiteCheck: cmd }) });
    const e = effects.at(-1);
    assert.ok(e !== undefined && e.kind === "shell");
    assert.equal(e.cmd, userCheckCmd(cmd, defaultConfig().timeouts.checkMs).cmd);
  });

  const red: [string, EffectResult, RegExp][] = [
    ["exit 1", shell(1, "FAIL one\nFAIL two\n"), /^suiteCheck red at launch HEAD \(exited 1\)\nFAIL one\nFAIL two/],
    ["a signal", shell(null, "partial\n"), /^suiteCheck red at launch HEAD \(was ended by a signal\)\npartial/],
    ["a timeout (124)", shell(124, "slow test\n"), /^suiteCheck red at launch HEAD: timeout after \d.*\nslow test/],
    ["a kill (137)", shell(137, "out of memory\n"), /^suiteCheck red at launch HEAD: killed after at most \d.*\nout of memory/],
  ];
  for (const [name, answer, message] of red) {
    test(`${name}: failed, with the output tail, and no implementer`, () => {
      const { result, trace } = drive({ ...happy(), baseline: answer });
      assert.equal(result.status, "failed");
      assert.match(result.message, message);
      assert.deepEqual(trace.slice(-2), [HAPPY_TRACE.at(-1), "usage"]);
      assert.ok(trace.every((t) => !t.startsWith("agent") || /plan/.test(t)));
      assert.equal(result.usage !== null, true);
    });
  }

  test("a check that could not run is not called red", () => {
    for (const code of [125, 126, 127]) {
      const { result } = drive({ ...happy(), baseline: shell(code, "", "sh: not found") });
      assert.equal(result.status, "failed");
      assert.match(result.message, new RegExp(`^suiteCheck could not run at launch HEAD \\(exit ${code}\\)\\nsh: not found`));
      assert.equal(result.message.split("could not run").length - 1, 1, "said once");
      assert.ok(!result.message.includes("red"));
    }
  });

  test("the output tail is its last kilobyte, whole code points, and the message stays small", () => {
    const out = `${"é".repeat(20_000)}\nthe first red line\nthe last red line: 3 failed\n`;
    const { result } = drive({ ...happy(), baseline: shell(1, out) });
    assert.ok(result.message.includes("the last red line: 3 failed"));
    assert.ok(utf8Bytes(result.message) < 1300, `${utf8Bytes(result.message)} bytes`);
    assert.ok(!result.message.includes("\ufffd"));
  });

  test("a tail has the output's last bytes whichever of stdout and stderr holds them", () => {
    const { result } = drive({ ...happy(), baseline: shell(1, "from stdout\n", "from stderr\n") });
    assert.ok(result.message.includes("from stdout") && result.message.includes("from stderr"));
  });

  test("a red baseline keeps the size warnings, the evidence and the tier in its result", () => {
    const big: TddPlan = { slices: [slice("alpha", { estImplLines: 900 })], suiteCheck: "npm test" };
    const { result } = drive({ ...happy(), plan: () => ok(structuredClone(big)), baseline: shell(1, "red\n") });
    assert.equal(result.warnings.length, 1);
    assert.equal(result.tier, "standard");
    assert.deepEqual(result.evidence, ["plan-review-1", "plan", "score"]);
    assert.equal(result.launchDir, LAUNCH_DIR);
    assert.equal(result.overview, OVERVIEW.path);
  });

  test("a check that cannot be bounded fails the run instead of throwing", () => {
    const cfg = defaultConfig();
    cfg.timeouts.checkMs = 0;
    const { result, trace } = drive(happy(), cfg);
    assert.equal(result.status, "failed");
    assert.match(result.message, /^suiteCheck baseline: .*check timeout out of range/);
    assert.equal(trace.at(-1), "usage");
  });
});

describe("usage on every terminal status of the phase (spec §11: the machine reads it)", () => {
  const cases: [string, Answers, SdlcResult["status"]][] = [
    ["plan_rejected", { ...happy(), review: () => ok(structuredClone(FAIL)) }, "plan_rejected"],
    ["the checkout changed", { ...happy(), head: () => shell(0, `${OTHER_HEAD}\n`) }, "failed"],
    ["WORKTREE_FAILED", { ...happy(), open: () => err("WORKTREE_FAILED", "dirty") }, "failed"],
    ["a red baseline", { ...happy(), baseline: shell(1, "red") }, "failed"],
    ["the plan agent failing", { ...happy(), plan: () => err("AGENT_FAILED", "x") }, "failed"],
  ];
  for (const [name, a, status] of cases) {
    test(`${name}: exactly one usage effect, last, and the report in the result`, () => {
      const { trace, result } = drive(a);
      assert.deepEqual(trace.filter((t) => t === "usage"), ["usage"]);
      assert.equal(trace.at(-1), "usage");
      assert.equal(result.status, status);
      assert.deepEqual(result.usage, USAGE);
      assert.equal(result.usageError, null);
    });
  }

  test("an unreadable usage sets usageError and leaves the status alone", () => {
    const { result } = drive({ ...happy(), review: () => ok(structuredClone(FAIL)), usage: err("USAGE_UNREADABLE", "the store is gone") });
    assert.equal(result.status, "plan_rejected");
    assert.equal(result.usage, null);
    assert.match(result.usageError ?? "", /^usage: USAGE_UNREADABLE: the store is gone/);
  });
});

describe("hand-over to the slices phase", () => {
  test("a machine without a slices phase fails the run with the machine's message", () => {
    const m = createMachine({ design: stubDesign(), plan: phasePlan });
    const { result, trace } = drive(happy(), defaultConfig(), INPUT, m);
    assert.equal(result.status, "failed");
    assert.equal(result.message, "phase slices (after plan) is not part of this machine");
    assert.equal(trace.at(-1), "usage");
  });

  test("the slices phase is started once, with the plan phase's facts, and nothing else is emitted before it", () => {
    const { run, trace } = handedOver(happy());
    assert.deepEqual(trace, HAPPY_TRACE);
    assert.equal(run.worktrees.length, 2);
    assert.equal(run.baseline, "green");
    assert.deepEqual(run.evidence.map((e) => e.label), ["plan-review-1", "plan", "score"]);
  });

  test("a result that comes after the hand-over to a finished run revives nothing", () => {
    const { last } = drive(happy());
    const m = planMachine();
    const again = m.advance(last.state, ok(null), defaultConfig());
    assert.equal(again.effect, null);
    assert.equal(again.result?.message, "slices stub");
  });
});

describe("the real design phase into the plan phase (PHASES)", () => {
  test("approval hands over, the plan phase starts with the launch HEAD, tier and overview of the design phase", () => {
    const cfg = defaultConfig();
    const seen: RunFacts[] = [];
    const m = createMachine({ ...PHASES, slices: recordingSlices(seen) });
    const reply = (e: Effect): EffectResult => {
      switch (e.kind) {
        case "shell":
          if (e.label === "languages:-:0") return shell(0, PLAN.slices.flatMap((s) => [...s.files, ...s.tests]).map((p) => `${p}\0`).join(""));
          return e.label === "launch-head" ? shell(0, `${HEAD}\n`) : respond(happy(), e);
        case "agent":
          if (e.step === "recon") return ok("recon text");
          if (e.step === "design") return ok({ ...DESIGN });
          if (e.step === "brief") return ok({ overview: OVERVIEW.text });
          return respond(happy(), e);
        case "writeFiles": return ok({ dir: LAUNCH_DIR, files: [OVERVIEW.path] });
        case "checkpoint": return ok({ approved: e.name === "sdlc-approve-design", viewWarning: null });
        default: return respond(happy(), e);
      }
    };
    const effects: Effect[] = [];
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      effects.push(adv.effect);
      adv = m.advance(adv.state, reply(adv.effect), cfg);
      assert.ok(effects.length < 60);
    }
    assert.equal(adv.result.message, "slices stub");
    const trace = traceOf(effects);
    assert.equal(trace.indexOf("phase plan") > trace.findIndex((t) => t.startsWith("checkpoint")), true);
    assert.deepEqual(trace.slice(trace.indexOf("phase plan")), HAPPY_TRACE);
    assert.equal(seen[0].launchHead, HEAD);
    assert.equal(seen[0].tier, "standard");
    assert.deepEqual(seen[0].evidence.map((e) => e.label), ["design", "overview-gate:0", "overview", "plan-review-1", "plan", "score"]);
    assert.equal(openedPlan(seen[0])?.baseline, "green");
  });
});

describe("determinism", () => {
  test("the same results give the same effects, on frozen inputs and a copied state", () => {
    const run = (input: RunInput, cfg: SdlcConfig, a: Answers, copy: boolean) => {
      const m = planMachine();
      const effects: Effect[] = [];
      let adv = m.start(input, cfg);
      while (adv.effect !== null) {
        effects.push(adv.effect);
        const state = copy ? structuredClone(adv.state) : adv.state;
        adv = m.advance(deepFreeze(state), respond(a, adv.effect), cfg);
      }
      return { effects, result: adv.result };
    };
    const answers = (): Answers => ({ ...happy(), review: (n: number) => ok(structuredClone(n === 0 ? FAIL : PASS)) });
    const first = run(deepFreeze(structuredClone(withContext)), deepFreeze(defaultConfig()), deepFreeze(answers()), false);
    const second = run(structuredClone(withContext), defaultConfig(), answers(), true);
    assert.deepEqual(first, second);
    assert.ok(first.effects.length > 12);
  });

  test("a result is strict JSON with exactly the schema's keys", () => {
    for (const a of [{ ...happy(), review: () => ok(structuredClone(FAIL)) }, { ...happy(), baseline: shell(1, "red") }]) {
      const { result } = drive(a);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
      assert.deepEqual(Object.keys(result).sort(), [...SCHEMAS.sdlcResult.required].sort());
    }
  });
});

describe("a malformed sub-state fails the run instead of throwing (the state is plain data an adapter may copy)", () => {
  const cfg = defaultConfig();
  const m = createMachine({ design: stubDesign(), plan: phasePlan, slices: recordingSlices([]) });
  const facts: RunFacts = { ...initialFacts(INPUT, true), ...approved() } as RunFacts;
  const settle = (state: RunState, r: EffectResult = ok(null)): SdlcResult => {
    let adv = m.advance(state, r, cfg);
    for (let i = 0; i < 3 && adv.effect !== null; i++) {
      assert.deepEqual(adv.effect, { kind: "usage" });
      adv = m.advance(adv.state, ok({ usage: USAGE, usageError: null }), cfg);
    }
    assert.equal(adv.effect, null);
    return adv.result;
  };
  const bad: [string, unknown][] = [
    ["an unknown step", { step: "bogus" }],
    ["null", null],
    ["a string", "plan"],
    ["no step", {}],
    ["a step that is no string", { step: 3 }],
    ["an inherited key as the step", { step: "toString" }],
    ["a plan step without its round", { step: "plan", rejected: null }],
    ["a plan step with a negative round", { step: "plan", round: -1, rejected: null }],
    ["a plan step with a rejected plan of no shape", { step: "plan", round: 1, rejected: { plan: "x", findings: [] } }],
    ["a plan step with findings of no shape", { step: "plan", round: 1, rejected: { plan: PLAN, findings: [3] } }],
    ["a review step without a plan", { step: "review", round: 0, warnings: [] }],
    ["a review step with warnings of no shape", { step: "review", round: 0, plan: PLAN, warnings: [1] }],
    ["a review evidence step without its flag", { step: "review_evidence", round: 0, plan: PLAN, warnings: [], findings: [], content: "" }],
    ["a review evidence step without its content", { step: "review_evidence", round: 0, plan: PLAN, warnings: [], blocked: false, findings: [] }],
    ["a plan evidence step without its content", { step: "plan_evidence" }],
    ["a plan evidence step with a content of no shape", { step: "plan_evidence", content: 3 }],
    ["an invalid-plan evidence step without its errors", { step: "invalid_evidence", round: 0, plan: PLAN, content: "" }],
    ["an invalid-plan evidence step with errors of no shape", { step: "invalid_evidence", round: 0, plan: PLAN, errors: [1], content: "" }],
    ["an invalid-plan evidence step without its content", { step: "invalid_evidence", round: 0, plan: PLAN, errors: [] }],
    ["an open step without its index", { step: "open" }],
    ["an open step with a fractional index", { step: "open", index: 0.5 }],
  ];
  for (const [name, sub] of bad) {
    test(name, () => {
      const result = settle({ phase: "plan", run: facts, sub });
      assert.equal(result.status, "failed");
      assert.match(result.message, /^plan phase: unknown sub-state/);
    });
  }

  test("a step that needs the plan, in a state without it, fails", () => {
    for (const sub of [{ step: "plan_evidence", content: "# Plan" }, { step: "open", index: 0 }, { step: "head", index: 0 }, { step: "baseline" }]) {
      const result = settle({ phase: "plan", run: facts, sub });
      assert.equal(result.status, "failed", sub.step);
      assert.match(result.message, /^plan phase: the state has no plan/, sub.step);
    }
  });

  test("a head or an open step past the plan's slices, or a head step without its worktree, fails", () => {
    const planned: RunFacts = { ...facts, plan: PLAN };
    for (const [sub, what] of [
      [{ step: "open", index: 2 }, /no slice #3/],
      [{ step: "head", index: 5 }, /no slice #6/],
      [{ step: "head", index: 0 }, /no worktree for slice alpha/],
    ] as const) {
      const result = settle({ phase: "plan", run: planned, sub }, shell(0, `${HEAD}\n`));
      assert.equal(result.status, "failed");
      assert.match(result.message, /^plan phase: the state has/);
      assert.match(result.message, what);
    }
  });

  test("a head step whose worktree belongs to another slice fails", () => {
    const planned: RunFacts = { ...facts, plan: PLAN, worktrees: [{ id: "beta", name: "slice-beta", path: "/p", branch: "b" }] };
    const result = settle({ phase: "plan", run: planned, sub: { step: "head", index: 0 } }, shell(0, `${HEAD}\n`));
    assert.equal(result.status, "failed");
    assert.match(result.message, /^plan phase: the state has no worktree for slice alpha/);
  });

  test("a baseline answer read with another config than the one that built the command fails instead of throwing", () => {
    const good = defaultConfig();
    const bad = defaultConfig();
    bad.timeouts.checkMs = 0;
    const plain = planMachine();
    let adv: Advance = plain.start(INPUT, good);
    while (adv.effect !== null && !(adv.effect.kind === "shell" && adv.effect.label.startsWith("baseline:"))) {
      adv = plain.advance(adv.state, respond(happy(), adv.effect), good);
    }
    assert.ok(adv.effect !== null, "the run reached its baseline");
    let after = plain.advance(adv.state, shell(0, "ok\n"), bad);
    assert.deepEqual(after.effect, { kind: "usage" });
    after = plain.advance(after.state, ok({ usage: USAGE, usageError: null }), bad);
    assert.equal(after.result?.status, "failed");
    assert.match(after.result?.message ?? "", /^suiteCheck baseline: .*check timeout out of range/);
  });

  test("a state without the approved design fails at the first step that needs it", () => {
    const result = settle({ phase: "plan", run: initialFacts(INPUT, true), sub: { step: "phase" } });
    assert.equal(result.status, "failed");
    assert.match(result.message, /^plan phase: the state has no approved design/);
  });

  test("a plan phase advanced after its hand-over fails", () => {
    const result = settle({ phase: "plan", run: facts, sub: { step: "opened" } });
    assert.equal(result.status, "failed");
    assert.match(result.message, /advanced after its end/);
  });

  test("proceed and hand-over keep the state plain data", () => {
    const adv = proceed({ phase: "plan", run: facts, sub: { step: "phase" } }, { kind: "usage" });
    assert.deepEqual(JSON.parse(JSON.stringify(adv.state)), adv.state);
  });
});

describe("decoders of the plan phase (spec §14.3)", () => {
  test("planValue copies the plan, only its known fields, and leaves absent options absent", () => {
    const raw = { slices: [{ ...slice("alpha"), extra: 1 }], suiteCheck: null, more: true };
    const plan = planValue(raw);
    assert.deepEqual(plan, { slices: [slice("alpha")], suiteCheck: null });
    assert.ok(plan !== null);
    assert.deepEqual(Object.keys(plan.slices[0]), ["id", "goal", "files", "tests", "check", "estImplLines", "covers"]);
    plan.slices[0].files.push("x");
    assert.deepEqual(raw.slices[0].files, ["src/alpha.ts"], "a copy");
    assert.deepEqual(planValue({ slices: [slice("a", { mechanical: true, startAtCloud: false })], suiteCheck: "t" }),
      { slices: [slice("a", { mechanical: true, startAtCloud: false })], suiteCheck: "t" });
  });

  test("planValue copies `dependsOn` as a new array after `startAtCloud`; an absent `dependsOn` stays absent; `[]` stays `[]`", () => {
    const s = slice("alpha");
    const raw = { ...s, dependsOn: ["beta"] };
    const plan = planValue({ slices: [raw], suiteCheck: null });
    assert.ok(plan !== null);
    assert.deepEqual(plan.slices[0], raw);
    assert.deepEqual(Object.keys(plan.slices[0]), ["id", "goal", "files", "tests", "check", "estImplLines", "covers", "dependsOn"]);
    plan.slices[0].dependsOn?.push("gamma");
    assert.deepEqual(raw.dependsOn, ["beta"], "a copy");
    const full = planValue({ slices: [{ ...s, mechanical: true, startAtCloud: false, dependsOn: ["beta"] }], suiteCheck: null });
    assert.deepEqual(Object.keys(full?.slices[0] ?? {}), ["id", "goal", "files", "tests", "check", "estImplLines", "covers", "mechanical", "startAtCloud", "dependsOn"]);
    const absent = planValue({ slices: [{ ...s, mechanical: true, startAtCloud: false }], suiteCheck: null });
    assert.deepEqual(Object.keys(absent?.slices[0] ?? {}), ["id", "goal", "files", "tests", "check", "estImplLines", "covers", "mechanical", "startAtCloud"]);
    assert.deepEqual(planValue({ slices: [{ ...s, dependsOn: [] }], suiteCheck: null })?.slices[0].dependsOn, []);
  });

  test("planValue gives null for anything with a field of the wrong type, and takes shape only: constraints are validatePlan's", () => {
    const s = slice("alpha");
    const bad: unknown[] = [
      null, [], "x", { slices: [s] }, { slices: s, suiteCheck: null }, { slices: [s], suiteCheck: 1 }, { slices: [null], suiteCheck: null },
      { slices: [{ ...s, id: 1 }], suiteCheck: null }, { slices: [{ ...s, files: ["a", 2] }], suiteCheck: null },
      { slices: [{ ...s, tests: "t" }], suiteCheck: null }, { slices: [{ ...s, estImplLines: "40" }], suiteCheck: null },
      { slices: [{ ...s, estImplLines: Number.NaN }], suiteCheck: null }, { slices: [{ ...s, mechanical: "yes" }], suiteCheck: null },
      { slices: [{ ...s, startAtCloud: null }], suiteCheck: null }, { slices: [{ ...s, check: undefined }], suiteCheck: null },
      { slices: [{ ...s, dependsOn: null }], suiteCheck: null }, { slices: [{ ...s, dependsOn: "a" }], suiteCheck: null },
      { slices: [{ ...s, dependsOn: [1] }], suiteCheck: null },
    ];
    for (const v of bad) assert.equal(planValue(v), null, JSON.stringify(v));
    assert.deepEqual(planValue({ slices: [], suiteCheck: "" }), { slices: [], suiteCheck: "" });
    assert.deepEqual(planValue({ slices: [{ ...s, files: [], estImplLines: -3 }], suiteCheck: null })?.slices[0].estImplLines, -3);
  });

  test("reviewValue and findingValue", () => {
    // v0.2.0 (M6.3): absent questions decode as [] (spec §5.6, §14.3)
    assert.deepEqual(reviewValue({ verdict: "fail", findings: [{ ...BLOCKER, extra: 1 }] }), { verdict: "fail", findings: [BLOCKER], questions: [] });
    assert.deepEqual(reviewValue(PASS), { ...PASS, questions: [] });
    for (const v of [null, {}, { verdict: "pass" }, { verdict: "x", findings: [] }, { verdict: "pass", findings: [{}] }, { verdict: "pass", findings: "none" }]) {
      assert.equal(reviewValue(v), null, JSON.stringify(v));
    }
    assert.deepEqual(findingValue(MAJOR), MAJOR);
    assert.equal(findingValue({ severity: "major", file: "f" }), null);
    assert.equal(findingValue("blocker"), null);
  });

  test("worktreeValue: an absolute path and a branch", () => {
    assert.deepEqual(worktreeValue({ path: "/runs/r1/slice-a", branch: "b/c", more: 1 }), { path: "/runs/r1/slice-a", branch: "b/c" });
    for (const v of [null, {}, { path: "/x" }, { path: "x", branch: "b" }, { path: "/x", branch: "" }, { path: 1, branch: "b" }, { path: "/x", branch: 2 }]) {
      assert.equal(worktreeValue(v), null, JSON.stringify(v));
    }
  });
});

describe("requirement coverage is part of the plan's validity (X2)", () => {
  test("a plan that leaves an id uncovered is a failed round whose errors name it", () => {
    const partial: TddPlan = { slices: [slice("alpha", { covers: ["AC-1"] })], suiteCheck: null };
    const cfg = defaultConfig();
    const errors = validatePlan(partial, cfg, "standard", ["AC-1", "AC-2"]).errors;
    assert.deepEqual(errors, ['slices: requirement "AC-2" is covered by no slice']);
    const { trace, effects } = drive({ ...happy(), plan: (n: number) => ok(structuredClone(n === 0 ? partial : PLAN)) });
    assert.deepEqual(trace.slice(0, 4), ["phase plan", "agent plan:-:0", "evidence plan-invalid-1", "agent plan:-:1"]);
    assert.ok(agentOf(effects, "plan", 1).prompt.includes('slices: requirement "AC-2" is covered by no slice'), "the next round is told");
  });
});

/** Answers every effect; a score read gets `reads(label)` when it answers (else an empty listing), the checkpoint gets `tierAnswer`. */
function scored(
  facts: Partial<RunFacts>, tierAnswer: EffectResult = ok({ approved: true, viewWarning: null }), a: Answers = happy(),
  reads: (label: string) => EffectResult | undefined = () => undefined, cfg: SdlcConfig = defaultConfig(), input: RunInput = INPUT,
) {
  const effects: Effect[] = [];
  const seen: RunFacts[] = [];
  const m = planMachine(seen, facts);
  let adv: Advance = m.start(input, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 60, "the run does not end");
    const e = adv.effect;
    effects.push(e);
    const r = e.kind === "checkpoint" ? tierAnswer : (e.kind === "shell" ? reads(e.label) : undefined) ?? respond(a, e);
    adv = m.advance(adv.state, r, cfg);
  }
  return { effects, result: adv.result, run: seen[0], trace: traceOf(effects) };
}

describe("plan-time tier scoring (AC-1, AC-2, AC-5..AC-9)", () => {
  test("AC-1: after the plan evidence: the tree read, then the score evidence, before any worktree", () => {
    const { trace } = scored(approved("standard"));
    const i = trace.indexOf("evidence plan");
    assert.equal(trace[i + 1], "shell score-tree:-:0 @-");
    assert.equal(trace[i + 2], "evidence score");
    assert.equal(trace[i + 3], "open slice-alpha");
  });

  test("AC-5, AC-6: a keep decision records the score evidence and sets no question", () => {
    const { run, trace } = scored(approved("standard"));
    assert.equal(run.tier, "standard");
    assert.equal(run.tierQuestion, null);
    assert.ok(run.score !== null);
    assert.ok(run.evidence.some((e) => e.label === "score"));
    assert.ok(!trace.some((t) => t.startsWith("checkpoint")));
  });

  const critical = (): Partial<RunFacts> => ({ ...approved("critical"), design: { ...DESIGN, tier: "critical" } });

  test("AC-7: critical design, nothing scored: one sdlc-confirm-tier; approval lowers the tier and is recorded", () => {
    const { effects, run } = scored(critical());
    const asked = effects.filter((e) => e.kind === "checkpoint");
    assert.equal(asked.length, 1);
    assert.equal(asked[0].kind === "checkpoint" && asked[0].name, "sdlc-confirm-tier");
    assert.equal(run.tier, "low");
    assert.deepEqual(run.tierQuestion, { recommended: "low", previous: "critical", direction: "lower", approved: true });
    assert.equal(run.ledgerEvents.filter((e) => e.event === "tier_question").length, 1);
  });

  test("AC-7: a rejection keeps the previous tier", () => {
    const { run } = scored(critical(), ok({ approved: false, viewWarning: null }));
    assert.equal(run.tier, "critical");
    assert.equal(run.tierQuestion?.approved, false);
  });

  test("AC-8: a malformed checkpoint answer fails the run", () => {
    const { result } = scored(critical(), ok("yes"));
    assert.equal(result.message, "C3: unexpected result (an approval)");
  });

  test("AC-2: a rejected plan scores nothing", () => {
    const a = happy();
    a.review = () => ok(structuredClone(FAIL));
    const { trace, result } = scored(approved("standard"), undefined, a);
    assert.equal(result.status, "plan_rejected");
    assert.ok(!trace.some((t) => t.includes("score")));
  });

  test("AC-9: a malformed score sub-state is an unknown sub-state", () => {
    const cfg = defaultConfig();
    const state = { phase: "plan", run: { ...initialFacts(INPUT, true), ...approved() }, sub: { step: "score_refs", index: -1, score: {} } } as unknown as RunState<unknown>;
    const adv = phasePlan.advance(state as never, shell(0, ""), cfg);
    assert.equal(adv.result?.message, "plan phase: unknown sub-state");
  });
});

describe("the tier record (F4 AC-3..AC-6)", () => {
  type Write = Extract<Effect, { kind: "writeFiles" }>;
  const writes = (effects: readonly Effect[]): Write[] => effects.filter((e) => e.kind === "writeFiles");
  const recordOf = (effects: readonly Effect[]) => parseTierRecord(writes(effects)[0]?.files["tier.json"] ?? "");
  const critical = (): Partial<RunFacts> => ({ ...approved("critical"), design: { ...DESIGN, tier: "critical" } });
  const rejected = ok({ approved: false, viewWarning: null });

  test("AC-3: a kept tier: one write of tier.json alone, after the score evidence and before the first worktree", () => {
    const { effects } = scored(approved("standard"));
    const tags = effects.map(tag);
    assert.deepEqual(tags.slice(tags.indexOf("evidence score"), tags.indexOf("evidence score") + 3), ["evidence score", RECORD, "open slice-alpha"]);
    assert.equal(writes(effects).length, 1);
    const [write] = writes(effects);
    assert.deepEqual([write.target, write.worktree, Object.keys(write.files)], ["launch", null, ["tier.json"]]);
    const record = recordOf(effects);
    assert.deepEqual(record && [record.tier, record.design, record.floor, record.askable, record.question], ["standard", "standard", null, true, null]);
  });

  test("AC-3: an answered question: the write follows the answer and holds it, approved or rejected", () => {
    for (const [answer, tier] of [[undefined, "low"], [rejected, "critical"]] as const) {
      const { effects } = scored(critical(), answer);
      const tags = effects.map(tag);
      assert.deepEqual(tags.slice(tags.indexOf("checkpoint"), tags.indexOf("checkpoint") + 3), ["checkpoint", RECORD, "open slice-alpha"]);
      assert.equal(writes(effects).length, 1);
      const record = recordOf(effects);
      assert.deepEqual(record && [record.tier, record.design, record.askable, record.question],
        [tier, "critical", true, { recommended: "low", previous: "critical", direction: "lower", approved: answer === undefined }]);
    }
  });

  test("AC-3: a raise, approved or rejected, is recorded as askable: the tier before the answer counts", () => {
    const unread = (label: string): EffectResult | undefined => (label === "score-tree:-:0" ? shell(128, "", "fatal\n") : undefined);
    for (const [answer, tier] of [[undefined, "critical"], [rejected, "standard"]] as const) {
      const { effects } = scored(approved("standard"), answer, happy(), unread);
      const record = recordOf(effects);
      assert.deepEqual(record && [record.tier, record.askable, record.question],
        [tier, true, { recommended: "critical", previous: "standard", direction: "raise", approved: answer === undefined }]);
    }
  });

  test("AC-3: the owner's floor is recorded, and a critical one makes the run unaskable", () => {
    const { effects } = scored(critical(), undefined, happy(), () => undefined, defaultConfig(), { ...INPUT, tierFloor: "critical" });
    const record = recordOf(effects);
    assert.deepEqual(record && [record.tier, record.floor, record.askable, record.question], ["critical", "critical", false, null]);
  });

  test("AC-3: a rejected plan writes no record", () => {
    const { effects, result } = drive({ ...happy(), review: () => ok(structuredClone(FAIL)) });
    assert.equal(result.status, "plan_rejected");
    assert.deepEqual(writes(effects), []);
  });

  test("AC-4: a failed or unexpected write is one warning; the tier and every effect are the same", () => {
    const clean = handedOver(happy());
    assert.deepEqual(clean.run.warnings, []);
    const bad: [string, EffectResult, string][] = [
      ["a failed write", err("INTERNAL_ERROR", "writeFiles: ENOSPC"), "tier record: INTERNAL_ERROR: writeFiles: ENOSPC"],
      ["a failed effect of any code", err("EFFECT_FAILED", "boom"), "tier record: EFFECT_FAILED: boom"],
      ["no write result", ok(null), "tier record: INVALID_RESULT: not a writeFiles result"],
      ["a relative dir", ok({ dir: "x", files: [] }), "tier record: INVALID_RESULT: not a writeFiles result"],
    ];
    for (const [name, record, warning] of bad) {
      const failed = handedOver({ ...happy(), record });
      assert.deepEqual(failed.effects, clean.effects, name);
      assert.deepEqual(failed.run.warnings, [warning], name);
      assert.equal(failed.run.tier, clean.run.tier, name);
    }
  });

  test("AC-4: the warning is clipped", () => {
    const { run } = handedOver({ ...happy(), record: err("INTERNAL_ERROR", "x".repeat(10_000)) });
    assert.equal(run.warnings[0], clip(`tier record: INTERNAL_ERROR: ${"x".repeat(10_000)}`));
  });

  test("AC-4: a cancellation still ends the run", () => {
    const { result, trace } = drive({ ...happy(), record: err("CANCELLED", "stopped by the owner") });
    assert.equal(result.status, "failed");
    assert.match(result.message, /^tier record: .*stopped by the owner/);
    assert.ok(!trace.some((t) => t.startsWith("open ")), "no worktree");
  });

  test("AC-5: a malformed record sub-state is an unknown sub-state", () => {
    const run = { ...initialFacts(INPUT, true), ...approved() };
    for (const sub of [{ step: "tier_record" }, { step: "tier_record", content: 5 }]) {
      const adv = phasePlan.advance({ phase: "plan", run, sub } as never, ok({ dir: LAUNCH_DIR, files: [] }), defaultConfig());
      assert.equal(adv.result?.message, "plan phase: unknown sub-state", JSON.stringify(sub));
    }
  });

  test("F4b: a tree that was not read: the question claims nothing about a manifest, the record holds null", () => {
    const { effects } = scored(approved("standard"), undefined, happy(), (label) => (label === "score-tree:-:0" ? shell(128, "", "fatal\n") : undefined));
    const asked = effects.flatMap((e) => (e.kind === "checkpoint" ? [e] : []));
    assert.equal(asked.length, 1);
    assert.equal(asked[0].prompt, "Recommended tier critical (raise from standard) because the scoring could not decide: git ls-tree: exited 128: accept?");
    assert.ok(!asked[0].context.some((l) => l.includes("not measured")), asked[0].context.join("\n"));
    assert.equal(recordOf(effects)?.score.unmeasured, null);
  });

  test("AC-6: the same run writes the same record: advancing from the same state twice emits the same effect", () => {
    const [first, second] = [scored(critical()), scored(critical())].map((r) => writes(r.effects));
    assert.equal(first.length, 1);
    assert.deepEqual(first, second);
  });
});

describe("plan-time tier scoring: the reads, their failures and the decision (AC-1, AC-3..AC-9, NEG-1, NEG-2, NEG-4)", () => {
  const MANIFEST = ".pi-sdlc/surfaces.json";
  const TRACKED = ["src/alpha.ts", "src/beta.ts", MANIFEST].join("\0") + "\0";
  const SURFACES = JSON.stringify({ version: 1, surfaces: [] });
  /** The tree lists the plan's two sources and the manifest; the manifest is empty; nothing references them. */
  const tracked = (over: Record<string, EffectResult> = {}) => (label: string): EffectResult | undefined =>
    over[label] ?? (label === "score-tree:-:0" ? shell(0, TRACKED) : label === "score-surfaces:-:0" ? shell(0, SURFACES) : label.startsWith("score-refs:") ? shell(0, "") : undefined);
  const designAt = (tier: Tier): Partial<RunFacts> => ({ ...approved(tier), design: { ...DESIGN, tier } });
  const approve = ok({ approved: true, viewWarning: null });

  function run(facts: Partial<RunFacts>, reads = tracked(), tierAnswer: EffectResult = approve) {
    const r = scored(facts, tierAnswer, happy(), reads);
    const seen: RunFacts | undefined = r.run;
    return { ...r, run: seen };
  }
  /** The score state the reads above lead to, through the extractors themselves. */
  function expectedState(cfg: SdlcConfig = defaultConfig()): ScoreState {
    const s = cfg.workflows.hybrid.scoring;
    const m = cfg.review.testPathMarkers;
    let st = applyTree(scoreStart(PLAN, s, m), { exitCode: 0, stdout: TRACKED, stderr: "" }, m);
    st = applySurfaces(st, { exitCode: 0, stdout: SURFACES, stderr: "" });
    st = applyRefs(st, { exitCode: 0, stdout: "", stderr: "" }, HEAD, s, m);
    return applyRefs(st, { exitCode: 0, stdout: "", stderr: "" }, HEAD, s, m);
  }

  test("AC-1: tree, surfaces, one refs read per basename in order, the score evidence, then the first worktree", () => {
    const { effects, trace, run: r } = run(designAt("standard"));
    const i = trace.indexOf("evidence plan");
    assert.deepEqual(trace.slice(i + 1, i + 7), [
      "shell score-tree:-:0 @-", "shell score-surfaces:-:0 @-", "shell score-refs:-:0 @-", "shell score-refs:-:1 @-", "evidence score", "open slice-alpha",
    ]);
    const shells = effects.filter((e) => e.kind === "shell" && e.label.startsWith("score-"));
    assert.deepEqual(shells, [treeShell(HEAD), surfacesShell(HEAD), refsShell(HEAD, "alpha.ts", 0), refsShell(HEAD, "beta.ts", 1)]);
    const cfg = defaultConfig();
    const scoring = cfg.workflows.hybrid.scoring;
    const want = scoreOf(expectedState(cfg), scoring);
    const ev = effects.find((e) => e.kind === "evidence" && e.label === "score");
    assert.deepEqual(ev, { kind: "evidence", label: "score", content: scoreEvidence(want, scoring) });
    assert.deepEqual(r?.score, want, "AC-5: run.score is the final state's score");
    assert.deepEqual(r?.evidence.find((e) => e.label === "score"), { label: "score", content: scoreEvidence(want, scoring) });
  });

  test("AC-1: a tree without the manifest reads no surfaces; a basename shared by two files is read once", () => {
    const plan: TddPlan = { slices: [slice("alpha", { files: ["src/a/x.ts", "src/b/x.ts"] }), slice("beta")], suiteCheck: null };
    const a = { ...happy(), plan: () => ok(structuredClone(plan)) };
    const { trace } = scored(designAt("standard"), approve, a, (l) => (l === "score-tree:-:0" ? shell(0, "src/a/x.ts\0src/b/x.ts\0src/beta.ts\0") : undefined));
    assert.deepEqual(trace.filter((t) => t.startsWith("shell score-")), ["shell score-tree:-:0 @-", "shell score-refs:-:0 @-", "shell score-refs:-:1 @-"]);
  });

  test("AC-3: a failed tree read undecides the score (first line of the message), skips the other reads and scores critical", () => {
    const { trace, run: r, effects } = run(designAt("standard"), tracked({ "score-tree:-:0": err("EFFECT_FAILED", "boom\nsecond line") }));
    assert.equal(r?.score?.undecided, "git ls-tree: EFFECT_FAILED: boom");
    assert.equal(r?.score?.tier, "critical");
    assert.deepEqual(trace.filter((t) => t.includes("score")), ["shell score-tree:-:0 @-", "evidence score"]);
    assert.equal(effects.filter((e) => e.kind === "checkpoint" && e.name === "sdlc-confirm-tier").length, 1, "standard against critical: the one question");
    assert.equal(r?.tier, "critical", "approved raise");
  });

  test("AC-3: a failed surfaces or refs read names its read; the later refs are skipped", () => {
    const s = run(designAt("standard"), tracked({ "score-surfaces:-:0": err("EFFECT_FAILED", "no") }));
    assert.equal(s.run?.score?.undecided, ".pi-sdlc/surfaces.json: EFFECT_FAILED: no");
    assert.ok(!s.trace.some((t) => t.startsWith("shell score-refs")));
    const r0 = run(designAt("standard"), tracked({ "score-refs:-:0": err("TIMEOUT", "slow") }));
    assert.equal(r0.run?.score?.undecided, "git grep alpha.ts: TIMEOUT: slow");
    assert.ok(!r0.trace.includes("shell score-refs:-:1 @-"));
    assert.equal(r0.trace[r0.trace.indexOf("shell score-refs:-:0 @-") + 1], "evidence score");
    const r1 = run(designAt("standard"), tracked({ "score-refs:-:1": err("TIMEOUT", "slow") }));
    assert.equal(r1.run?.score?.undecided, "git grep beta.ts: TIMEOUT: slow");
    assert.equal(r1.run?.score?.tier, "critical");
  });

  test("AC-3: a CANCELLED read ends the run failed, named by its read", () => {
    const c = err("CANCELLED", "stop");
    assert.equal(run(designAt("standard"), tracked({ "score-tree:-:0": c })).result.message, "score tree: CANCELLED: stop");
    assert.equal(run(designAt("standard"), tracked({ "score-surfaces:-:0": c })).result.message, "score surfaces: CANCELLED: stop");
    assert.equal(run(designAt("standard"), tracked({ "score-refs:-:1": c })).result.message, "score refs 1: CANCELLED: stop");
    for (const label of ["score-tree:-:0", "score-surfaces:-:0", "score-refs:-:1"]) {
      const { result, trace } = run(designAt("standard"), tracked({ [label]: c }));
      assert.equal(result.status, "failed");
      assert.ok(!trace.includes("evidence score") && !trace.some((t) => t.startsWith("open ")));
    }
  });

  test("AC-4: a read that answers no shell result ends the run failed", () => {
    const odd = ok("not a shell result");
    assert.equal(run(designAt("standard"), tracked({ "score-tree:-:0": odd })).result.message, "score tree: unexpected result (a shell result)");
    assert.equal(run(designAt("standard"), tracked({ "score-surfaces:-:0": odd })).result.message, "score surfaces: unexpected result (a shell result)");
    assert.equal(run(designAt("standard"), tracked({ "score-refs:-:0": odd })).result.message, "score refs 0: unexpected result (a shell result)");
  });

  test("AC-5: a failed score evidence fails the run", () => {
    const a = { ...happy(), evidence: (l: string) => (l === "score" ? err("EFFECT_FAILED", "disk") : ok(null)) };
    const { result, trace } = scored(designAt("standard"), approve, a);
    assert.equal(result.message, "evidence score: EFFECT_FAILED: disk");
    assert.ok(!trace.some((t) => t.startsWith("open ") || t === "checkpoint"));
  });

  test("AC-6: design low, scored standard: the tier rises to standard, no question; design standard, scored low: stays standard", () => {
    const up = run(designAt("low"));
    assert.equal(up.run?.score?.tier, "standard");
    assert.equal(up.run?.tier, "standard");
    assert.equal(up.run?.tierQuestion, null);
    assert.deepEqual(up.run?.ledgerEvents, []);
    assert.equal(up.trace[up.trace.indexOf("evidence score") + 1], "open slice-alpha");
    const down = scored(designAt("standard"));
    assert.equal(down.run.score?.tier, "low");
    assert.equal(down.run.tier, "standard");
  });

  test("AC-7: the question's answer: the tier question, one ledger event, the clipped view warning, then the first worktree", () => {
    const warning = "w".repeat(100_000);
    const { run: r, trace } = scored(designAt("critical"), ok({ approved: true, viewWarning: warning }));
    const q = { recommended: "low", previous: "critical", direction: "lower", approved: true };
    assert.deepEqual(r.tierQuestion, q);
    assert.deepEqual(r.ledgerEvents, [{ event: "tier_question", ...q }]);
    assert.ok(r.warnings.includes(clip(warning)));
    assert.equal(trace[trace.indexOf("checkpoint") + 1], "open slice-alpha");
  });

  test("AC-8: a failed question fails the run with C3", () => {
    const { result } = scored(designAt("critical"), err("EFFECT_FAILED", "no ui"));
    assert.equal(result.message, "C3: EFFECT_FAILED: no ui");
    assert.equal(scored(designAt("critical"), err("CANCELLED", "stop")).result.message, "C3: CANCELLED: stop");
  });

  test("AC-9: malformed score and question sub-states are unknown sub-states", () => {
    const cfg = defaultConfig();
    const good = expectedState();
    const witness = { kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "fan_in", detail: "5 referencing files" };
    const subs: unknown[] = [
      { step: "score_refs", index: 1.5, score: good },
      { step: "score_refs", index: -1, score: good },
      { step: "score_tree", score: { ...good, witnesses: undefined } },
      { step: "score_surfaces", score: { ...good, witnesses: [{ ...witness, kind: "weird" }] } },
      { step: "score_surfaces", score: { ...good, witnesses: [{ ...witness, rule: "guess" }] } },
      { step: "score_evidence", score: good },
      { step: "tier_question", recommended: "low", previous: "critical", direction: "sideways" },
    ];
    for (const sub of subs) {
      const state = { phase: "plan", run: { ...initialFacts(INPUT, true), ...approved() }, sub } as unknown as RunState<unknown>;
      assert.equal(phasePlan.advance(state as never, shell(0, ""), cfg).result?.message, "plan phase: unknown sub-state", JSON.stringify(sub));
    }
    const fine = { phase: "plan", run: { ...initialFacts(INPUT, true), ...approved() }, sub: { step: "score_refs", index: 0, score: { ...good, witnesses: [witness] } } } as unknown as RunState<unknown>;
    assert.notEqual(phasePlan.advance(fine as never, shell(0, ""), cfg).result?.message, "plan phase: unknown sub-state");
  });

  test("NEG-1, NEG-2: a floor or a C2 raise keeps critical and asks nothing", () => {
    const floored = scored(designAt("critical"), approve, happy(), undefined, defaultConfig(), { ...INPUT, tierFloor: "critical" });
    assert.equal(floored.run.tier, "critical");
    assert.ok(!floored.trace.includes("checkpoint"));
    const c2 = scored({ ...approved("critical"), design: { ...DESIGN, tier: "standard" } });
    assert.equal(c2.run.score?.tier, "low");
    assert.equal(c2.run.tier, "critical", "never off critical after C2");
    assert.ok(!c2.trace.includes("checkpoint"));
    const low = scored(designAt("low"), approve, happy(), undefined, defaultConfig(), { ...INPUT, tierFloor: "standard" });
    assert.equal(low.run.tier, "standard", "never below the floor");
  });

  test("NEG-4: the score evidence ignores the design's signals, tier, text and rationale", () => {
    const contentOf = (facts: Partial<RunFacts>): string | undefined => {
      const e = run(facts).effects.find((x) => x.kind === "evidence" && x.label === "score");
      return e?.kind === "evidence" ? e.content : undefined;
    };
    const plain = contentOf(designAt("standard"));
    const other: Design = {
      ...DESIGN, tier: "low", design: "Something else entirely.", tierRationale: "Because.",
      riskSignals: [{ signal: "auth_security_trust", path: "src/alpha.ts", why: "tokens" }],
    };
    assert.ok(plain !== undefined);
    assert.equal(contentOf({ ...approved("low"), design: other }), plain);
  });
});

describe("configured witness commands in the plan phase (F3: AC-11, AC-13..AC-15, AC-17, NEG-1, NEG-2, NEG-4)", () => {
  const MANIFEST = ".pi-sdlc/surfaces.json";
  const COMMANDS = [{ name: "tokens", cmd: "scan --tokens 'src'" }, { name: "schema", cmd: "scan --schema" }];
  const withCommands = (commands: { name: string; cmd: string }[] | null = COMMANDS): SdlcConfig => {
    const cfg = defaultConfig();
    if (commands !== null) cfg.workflows.hybrid.scoring.commands = commands;
    return cfg;
  };
  const doc = (...witnesses: unknown[]): EffectResult => shell(0, `${JSON.stringify({ version: 1, witnesses })}\n`);
  const auth = { kind: "auth_security_trust", level: 2, path: "src/alpha.ts", rule: "command", detail: "x" };
  const designAt = (tier: Tier): Partial<RunFacts> => ({ ...approved(tier), design: { ...DESIGN, tier } });
  /** The tree lists the plan's sources, one of its tests and the manifest; the manifest grades nothing, no file references another. */
  const world = (over: Record<string, EffectResult> = {}) => (label: string): EffectResult | undefined => {
    if (over[label] !== undefined) return over[label];
    if (label === "score-tree:-:0") return shell(0, ["src/alpha.ts", "src/beta.ts", "test/alpha.test.ts", "test/beta.test.ts", MANIFEST, ""].join("\0"));
    if (label === "score-surfaces:-:0") return shell(0, JSON.stringify({ version: 1, surfaces: [] }));
    return label.startsWith("score-command:") ? doc() : label.startsWith("score-refs:") ? shell(0, "") : undefined;
  };
  const run = (over: Record<string, EffectResult> = {}, cfg: SdlcConfig = withCommands(), tier: Tier = "standard", a: Answers = happy()) => {
    const r = scored(designAt(tier), ok({ approved: true, viewWarning: null }), a, world(over), cfg);
    const seen: RunFacts | undefined = r.run;
    return { ...r, run: seen };
  };
  const reads = (trace: string[]): string[] => trace.filter((t) => t.includes("score")).map((t) => t.replace(/^shell score-(.*) @-$/, "$1"));

  test("AC-11, NEG-1: tree, surfaces, every command in the config's order, the references, the score evidence; each command as commandShell makes it", () => {
    const { trace, effects } = run();
    const i = trace.indexOf("evidence plan");
    assert.deepEqual(reads(trace.slice(i + 1, i + 8)), ["tree:-:0", "surfaces:-:0", "command:-:0", "command:-:1", "refs:-:0", "refs:-:1", "evidence score"]);
    assert.deepEqual(effects.filter((e) => e.kind === "shell" && e.label.startsWith("score-command:")), COMMANDS.map((c, n) => commandShell(c.cmd, n)));
  });

  test("AC-11: without a manifest the commands follow the tree; without a file to look up the score evidence follows them", () => {
    const { trace } = run({ "score-tree:-:0": shell(0, "") });
    assert.deepEqual(reads(trace), ["tree:-:0", "command:-:0", "command:-:1", "evidence score"]);
  });

  test("AC-11, NEG-2: without commands no command is run, and an empty list gives the effects and facts of none", () => {
    const none = run({}, withCommands(null));
    assert.deepEqual(reads(none.trace), ["tree:-:0", "surfaces:-:0", "refs:-:0", "refs:-:1", "evidence score"]);
    const empty = run({}, withCommands([]));
    assert.deepEqual([empty.effects, empty.run, empty.result], [none.effects, none.run, none.result]);
  });

  test("NEG-2: a score that is undecided before a command's turn runs none, and neither does a rejected plan", () => {
    for (const label of ["score-tree:-:0", "score-surfaces:-:0"]) {
      const { trace } = run({ [label]: shell(128) });
      assert.ok(!trace.some((t) => t.startsWith("shell score-command:")), label);
    }
    const { trace, result } = run({}, withCommands(), "standard", { ...happy(), review: () => ok(structuredClone(FAIL)) });
    assert.equal(result.status, "plan_rejected");
    assert.ok(!trace.some((t) => t.includes("score")));
  });

  test("AC-15, NEG-4: a level-2 finding vetoes: tier critical, asked once; the evidence has its known keys and names the command", () => {
    const { run: r, effects } = run({ "score-command:-:0": doc(auth, { ...auth, path: "src/unplanned.ts" }), "score-command:-:1": doc({ ...auth, kind: "high_fan_in", level: 1 }) });
    assert.deepEqual([r?.score?.levels.auth_security_trust, r?.score?.vetoes, r?.score?.tier, r?.tier], [2, ["auth_security_trust"], "critical", "critical"]);
    const witnesses = [
      { kind: "high_fan_in", level: 1, path: "src/alpha.ts", rule: "command", detail: "schema: x" },
      { kind: "auth_security_trust", level: 2, path: "src/alpha.ts", rule: "command", detail: "tokens: x" },
    ];
    const evidence = effects.find((e) => e.kind === "evidence" && e.label === "score");
    const shown = JSON.parse(evidence?.kind === "evidence" ? evidence.content : "null");
    assert.deepEqual(Object.keys(shown), ["tier", "score", "thresholds", "levels", "points", "vetoes", "undecided", "witnesses"]);
    assert.deepEqual([shown.witnesses, shown.undecided], [witnesses, null]);
    const asked = effects.filter((e) => e.kind === "checkpoint");
    assert.deepEqual(asked.map((e) => e.kind === "checkpoint" && [e.name, e.context]), [["sdlc-confirm-tier", [
      '- high_fan_in 1 at "src/alpha.ts": command schema: x', '- auth_security_trust 2 at "src/alpha.ts": command tokens: x',
    ]]]);
  });

  const FAILURES: [string, EffectResult, string][] = [
    ["too much output", shell(125), "command tokens: stdout over 1048576 bytes"],
    ["an exit code", shell(2, "", "no such option\n"), "command tokens: exited 2: no such option"],
    ["a signal", shell(null), "command tokens: exited by signal"],
    ["no output", shell(0), "command tokens: (root): not JSON"],
    ["a bad document beside a good witness", doc(auth, { ...auth, path: "/etc/passwd" }), "command tokens: witnesses.1.path: must be a toplevel-relative path"],
    ["a timeout", shell(124), "command tokens: timed out after 120 s"],
    ["pew's own timeout", err("TIMEOUT", "after 150000 ms\nkilled"), "command tokens: TIMEOUT: after 150000 ms"],
    ["a failed effect", err("EFFECT_FAILED", "spawn"), "command tokens: EFFECT_FAILED: spawn"],
  ];
  for (const [what, answer, undecided] of FAILURES) {
    test(`AC-13: ${what} undecides the score: no later command or reference read, tier critical, the run goes on`, () => {
      const { trace, run: r, result } = run({ "score-command:-:0": answer });
      assert.deepEqual(reads(trace), ["tree:-:0", "surfaces:-:0", "command:-:0", "evidence score"]);
      assert.deepEqual([r?.score?.undecided, r?.score?.tier, r?.score?.witnesses], [undecided, "critical", []]);
      assert.equal(result.message, "slices stub");
    });
  }

  test("AC-13: a later command's failure keeps what the ones before it found", () => {
    const { trace, run: r } = run({ "score-command:-:0": doc({ ...auth, level: 1 }), "score-command:-:1": shell(1) });
    assert.deepEqual(reads(trace), ["tree:-:0", "surfaces:-:0", "command:-:0", "command:-:1", "evidence score"]);
    assert.deepEqual([r?.score?.undecided, r?.score?.witnesses.map((w) => w.detail)], ["command schema: exited 1", ["tokens: x"]]);
  });

  test("AC-14: a cancelled command, and an answer that is no shell result, end the run failed, named by the command's position", () => {
    for (const [answer, message] of [[err("CANCELLED", "stop"), "score command 1: CANCELLED: stop"], [ok("odd"), "score command 1: unexpected result (a shell result)"]] as const) {
      const { result, trace } = run({ "score-command:-:1": answer });
      assert.deepEqual([result.status, result.message], ["failed", message]);
      assert.ok(!trace.includes("evidence score"));
    }
  });

  /** One step from a persisted state of the plan phase, as a resumed run takes it. */
  const resumed = (sub: unknown, r: EffectResult, cfg: SdlcConfig = withCommands()) => {
    const state = JSON.parse(JSON.stringify({ phase: "plan", run: { ...initialFacts(INPUT, true), ...approved(), plan: PLAN }, sub }));
    return phasePlan.advance(state, r, cfg);
  };
  const S = defaultConfig().workflows.hybrid.scoring;
  const midway = (): ScoreState => applyTree(scoreStart(PLAN, S, []), { exitCode: 0, stdout: `src/alpha.ts\0${MANIFEST}\0`, stderr: "" }, []);
  const witness = { ...auth, detail: "tokens: x" } as const;

  test("AC-17: a persisted command step goes on where it stopped, with the command witnesses it holds", () => {
    const at0 = resumed({ step: "score_command", index: 0, score: midway() }, doc(auth));
    assert.deepEqual(at0.effect, commandShell(COMMANDS[1].cmd, 1));
    const at1 = resumed({ step: "score_command", index: 1, score: { ...midway(), witnesses: [witness] } }, doc());
    assert.deepEqual(at1.effect, refsShell(HEAD, "alpha.ts", 0));
    assert.deepEqual((at1.state?.sub as { score: ScoreState }).score.witnesses, [witness]);
  });

  test("AC-17: a persisted command step with a wrong index or score, or a witness of an unknown rule, is an unknown sub-state", () => {
    const score = midway();
    const subs = [
      ...[-1, 0.5, "0", null, undefined].map((index) => ({ step: "score_command", index, score })),
      { step: "score_command", index: 0 }, { step: "score_command", index: 0, score: { ...score, planned: null } },
      { step: "score_command", index: 0, score: { ...score, witnesses: [{ ...witness, rule: "guess" }] } },
    ];
    for (const sub of subs) assert.equal(resumed(sub, doc()).result?.message, "plan phase: unknown sub-state", JSON.stringify(sub));
  });

  test("AC-13: a command the config no longer has is named by its position, and nothing is run in its place", () => {
    const { effect } = resumed({ step: "score_command", index: 3, score: midway() }, shell(1));
    assert.equal(effect?.kind === "evidence" && JSON.parse(effect.content).undecided, "command #3: exited 1");
    assert.deepEqual(resumed({ step: "score_command", index: 3, score: midway() }, doc()).effect, refsShell(HEAD, "alpha.ts", 0));
  });

  test("a state persisted by 0.4.0 at a score read is valid and runs the commands its config now has", () => {
    const { effect } = resumed({ step: "score_surfaces", score: midway() }, shell(0, JSON.stringify({ version: 1, surfaces: [] })));
    assert.deepEqual(effect, commandShell(COMMANDS[0].cmd, 0));
    const refs = resumed({ step: "score_refs", index: 0, score: midway() }, shell(0, ""));
    assert.equal(refs.effect?.kind, "evidence", "the reads after the commands' turn run none");
  });
});

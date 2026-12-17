// AC4's machine properties (spec §16 AC4, §9; plan M1.14a): the real phase table (`createMachine(PHASES)`) run through
// scripted runs that cover M1.11 to M1.14 (design, brief and C1, plan rounds, slices with escalation, finalize with
// discard, artifacts and archive, failures, human_stop) and through generated runs (random gate lists, 0 to 3 per tier,
// `when` and `sample` ∈ {0, 0.5, 1}, random plans, tiers, configs and answers; a seeded PRNG, so a failure reproduces by
// its run number). Every run is held to every property of test/support/ac4-properties.ts, and replayed on the same results.
// Each property is shown to catch a planted mutation of a trace (the RED evidence; the mutants are at the end).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { sampled } from "../src/core/audit.ts";
import { createMachine } from "../src/core/machine.ts";
import type { Machine } from "../src/core/machine.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES } from "../src/core/machine.ts";
import { contextListing } from "../src/core/prompts.ts";
import { GATE_STEPS, TIERS } from "../src/core/types.ts";
import type { Effect, EffectResult, ReviewGate, Slice, Status, TddPlan, Tier } from "../src/core/types.ts";
import { SYNC_PROPERTIES, describe as tag } from "./support/ac4-properties.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import * as sim from "./support/sim.ts";
import type { RunInfo, Script, Trace } from "./support/sim.ts";
import { Rng, SENTINEL, chaosPolicy, err, fileDiff, ok, shell, slice } from "./support/sim.ts";

const PLAN: TddPlan = { slices: [slice("alpha"), slice("beta")], suiteCheck: "npm test" };
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const blocker = (message: string, file = "src/alpha.ts"): EffectResult =>
  ok({ verdict: "fail", findings: [{ severity: "blocker", file, message }] });

/** Every property of AC4 over one run, and its replay on the same results (plain, and on a state copied through JSON). */
function violations(t: Trace): string[] {
  const out: string[] = [];
  for (const [name, check] of Object.entries(SYNC_PROPERTIES)) for (const v of check(t)) out.push(`${name}: ${v}`);
  out.push(...nondeterminism(t));
  return out;
}

function nondeterminism(t: Trace, m?: () => Machine): string[] {
  const out: string[] = [];
  for (const copy of [false, true]) {
    const again = sim.replay(t, copy, m?.());
    if (JSON.stringify(again.effects) !== JSON.stringify(t.effects)) out.push(`the replay (copy=${copy}) gave other effects`);
    if (JSON.stringify(again.result) !== JSON.stringify(t.result)) out.push(`the replay (copy=${copy}) gave another result`);
  }
  return out;
}

const report = (t: Trace, what: string): string =>
  `${what}\n${t.effects.map((e, i) => `  ${i} ${tag(e)}`).join("\n")}\nstatus ${t.result.status}: ${t.result.message}`;

// ---------------------------------------------------------------- the scripted corpus

interface Scenario {
  name: string;
  status: Status;
  /** Keys (`sim.keyOf`) the run must have asked: the proof that the run covers the path it is named for. */
  has?: string[];
  /** Label prefixes some effect of the run must have. */
  hasPrefix?: string[];
  hasNot?: string[];
  tier?: Tier;
  cfg?: (c: SdlcConfig) => void;
  input?: Partial<RunInfoInput>;
  plan?: TddPlan;
  script?: Script;
  policy?: sim.Policy;
}
type RunInfoInput = RunInfo["input"];

function infoOf(s: Scenario): RunInfo {
  const cfg = defaultConfig();
  cfg.artifacts.archiveDir = "/archive";
  cfg.artifacts.commit = true;
  s.cfg?.(cfg);
  return { input: sim.baseInput(s.input), cfg, design: sim.designOf(s.tier ?? "standard"), plan: s.plan ?? PLAN };
}

const failing = (kind: string): sim.Policy => (e) => (e.kind === "shell" && e.label.startsWith(`${kind}:`) ? shell(1, "FAIL: assertion\n") : undefined);
const THREE: TddPlan = {
  slices: [slice("alpha"), slice("beta", { mechanical: true }), slice("gamma", { startAtCloud: true })],
  suiteCheck: null,
};
const twoFinals = (c: SdlcConfig, tiers: readonly Tier[] = ["critical"]): void => {
  const gate = (name: string, step: ReviewGate["step"], role: string, when: ReviewGate["when"] = "every_attempt", sample = 1): ReviewGate =>
    ({ name, step, role, when, sample });
  for (const tier of tiers) {
    c.workflows.hybrid.reviews[tier] = [gate("pre_review", "pre_review", "preReview", "first_attempt"), gate("final_review", "final_review", "finalReview"), gate("final2", "final_review", "audit")];
  }
};

const SCENARIOS: Scenario[] = [
  // design, brief, C1, C2
  { name: "low tier, one slice, no suite", status: "completed", tier: "low", plan: { slices: [slice("alpha")], suiteCheck: null }, has: ["write archive"] },
  { name: "standard tier", status: "completed", tier: "standard", has: ["checkpoint sdlc-approve-design", "checkpoint sdlc-raise-critical"] },
  { name: "critical tier, two final reviews", status: "completed", tier: "critical", cfg: twoFinals, has: ["final2:alpha:0:1", "final2:beta:0:1"] },
  { name: "no context", status: "completed", input: { startContext: [] } },
  { name: "a critical floor over a standard design", status: "completed", input: { tierFloor: "critical" } },
  { name: "the brief fails", status: "failed", script: { "brief:-:0": err("AGENT_FAILED", "no brief") }, hasNot: ["checkpoint sdlc-approve-design"] },
  { name: "C1 rejected", status: "rejected", script: { "checkpoint sdlc-approve-design": ok({ approved: false, viewWarning: null }) }, hasNot: ["phase plan"] },
  { name: "C2 raises to critical", status: "completed", cfg: twoFinals, script: { "checkpoint sdlc-raise-critical": ok({ approved: true, viewWarning: null }) }, has: ["final2:alpha:0:1"] },
  { name: "the launch write fails", status: "failed", script: { "write launch": err("WRITE_FAILED", "disk full") }, hasNot: ["checkpoint sdlc-approve-design"] },
  { name: "the launch HEAD cannot be read", status: "failed", script: { "launch-head": shell(128, "", "fatal: not a git repository\n") }, hasNot: ["agent recon:-:0"] },
  { name: "the design agent fails", status: "failed", script: { "design:-:0": err("AGENT_FAILED", "no design") }, hasNot: ["brief:-:0"] },
  // plan rounds
  { name: "one plan review blocks, the second round passes", status: "completed", script: { "plan_review:-:0": blocker("the slices overlap", "docs/plan.md") }, has: ["plan:-:1"] },
  { name: "the plan is rejected in every round", status: "plan_rejected", policy: (e) => (e.kind === "agent" && e.step === "plan_review" ? blocker("no") : undefined), hasNot: ["openWorktree slice-alpha"] },
  {
    name: "an invalid plan is a failed round",
    status: "completed",
    script: { "plan:-:0": ok({ slices: [slice("alpha", { files: ["src/a.ts"], tests: ["src/a.ts"] })], suiteCheck: null }) },
    has: ["plan:-:1"], hasNot: ["plan_review:-:0"],
  },
  { name: "the checkout moved while the slices open", status: "failed", script: { "slice-head:beta:0": shell(0, `${MOVED}\n`) }, hasNot: ["implement:alpha:0"] },
  { name: "the suite is red at the baseline", status: "failed", script: { "baseline:alpha:0": shell(1, "FAIL\n") }, hasNot: ["implement:alpha:0"] },
  // slices: failures, escalation
  { name: "a pre-review blocks at attempt 0, the fix passes", status: "completed", script: { "pre_review:alpha:0:1": blocker("a missing await") }, has: ["fix:alpha:1"] },
  { name: "not red at attempt 0", status: "completed", script: { "red-check:alpha:0": shell(0, "ok\n") }, has: ["status:alpha:1"] },
  { name: "the check fails at attempt 0", status: "completed", script: { "check:alpha:0": (n) => (n === 0 ? shell(1, "FAIL: assertion\n") : shell(0, "ok\n")) }, has: ["fix:alpha:1"] },
  { name: "a timed-out check", status: "completed", script: { "check:alpha:0": (n) => (n === 0 ? shell(null, "", "timeout") : shell(0, "ok\n")) } },
  { name: "the suite regresses at attempt 0", status: "completed", script: { "suite:alpha:0": (n) => (n === 0 ? shell(1, "FAIL: regression\n") : shell(0, "ok\n")) }, has: ["fix:alpha:1"] },
  { name: "a path outside the scope", status: "completed", script: { "status:alpha:0": shell(0, "?? src/alpha.ts\u0000?? test/alpha.test.ts\u0000?? src/other.ts\u0000") }, has: ["fix:alpha:1"] },
  { name: "an empty diff", status: "completed", script: { "status:alpha:0": shell(0, "") }, has: ["fix:alpha:1"] },
  { name: "the ladder is exhausted", status: "human_stop", policy: failing("check"), has: ["fix:alpha:1", "fix:alpha:4"], hasNot: ["partial:alpha:4"] },
  { name: "a commit that keeps failing", status: "human_stop", policy: (e) => (e.kind === "shell" && e.label.startsWith("commit:") ? shell(1, "", "fatal\n") : undefined) },
  { name: "a review agent fails", status: "failed", script: { "pre_review:alpha:0:1": err("AGENT_FAILED", "crashed") }, hasNot: ["commit:alpha:0"] },
  {
    name: "the implementer's agent fails on every rung",
    status: "human_stop",
    policy: (e) => (e.kind === "agent" && (e.step === "implement" || e.step === "fix") ? err("AGENT_FAILED", "crashed") : undefined),
    has: ["implement:alpha:4"], hasNot: ["red-check:alpha:0"],
  },
  {
    name: "an implementer effect that fails outright",
    status: "failed",
    policy: (e) => (e.kind === "agent" && e.step === "implement" ? err("EFFECT_FAILED", "the session is gone") : undefined),
    hasNot: ["fix:alpha:1"],
  },
  { name: "three slices, the second one exhausts the ladder", status: "human_stop", tier: "critical", plan: THREE, policy: (e) => (e.kind === "shell" && e.label.startsWith("check:beta:") ? shell(1, "FAIL\n") : undefined), has: ["commit:alpha:0"], hasPrefix: ["partial:beta:"], hasNot: ["merge:gamma:0"] },
  { name: "three slices, a mechanical and a cloud-first one", status: "completed", tier: "critical", plan: THREE, has: ["commit-id:gamma:0"] },
  {
    name: "critical: a second final review blocks, the first-attempt gate is absent at attempt 1",
    status: "completed", tier: "critical", cfg: twoFinals, script: { "final2:alpha:0:1": blocker("a swallowed error") },
    has: ["final2:alpha:1:1"], hasNot: ["pre_review:alpha:1:1"],
  },
  {
    name: "a gate with sample 0 never runs, one with sample 1 always does",
    status: "completed",
    cfg: (c) => {
      c.workflows.hybrid.reviews.standard = [
        { name: "never", step: "audit", role: "audit", when: "every_attempt", sample: 0 },
        { name: "always", step: "final_review", role: "finalReview", when: "every_attempt", sample: 1 },
      ];
    },
    has: ["always:alpha:0:1"], hasNot: ["never:alpha:0:1"],
  },
  { name: "no gates at all", status: "completed", cfg: (c) => { c.workflows.hybrid.reviews.standard = []; }, hasNot: ["pre_review:alpha:0:1"] },
  // finalize
  { name: "the cleanup's check is red: discarded", status: "completed", script: { "cleanup-check:alpha:0": shell(1, "FAIL\n") }, has: ["cleanup-reset:-:0"] },
  { name: "the cleanup commit fails: discarded, with a warning", status: "completed", script: { "cleanup-commit:-:0": shell(1, "", "fatal\n") }, has: ["cleanup-reset:-:0"] },
  { name: "finalizeCleanup off", status: "completed", cfg: (c) => { c.workflows.hybrid.finalizeCleanup = false; }, hasNot: ["cleanup:-:0"] },
  { name: "artifacts off, no archive", status: "completed", cfg: (c) => { c.artifacts.commit = false; c.artifacts.archiveDir = null; }, hasNot: ["write archive", "artifacts-commit:-:0"] },
  { name: "the artifacts commit fails: a warning", status: "completed", script: { "artifacts-commit:-:0": shell(1, "", "fatal\n") } },
  { name: "the caller's checkout changed: failed, worktrees kept", status: "failed", script: { "caller:-:0": shell(0, `${MOVED}\n`) }, hasNot: ["remove:alpha:0", "delete-branch:alpha:0"] },
  { name: "an ancestry check fails", status: "failed", script: { "ancestry:alpha:0": shell(1, "", "fatal\n") } },
  { name: "the usage cannot be read", status: "completed", script: { usage: err("USAGE", "the meter is unreadable") } },
];

describe("scripted runs of the real machine (M1.11 to M1.14)", () => {
  for (const s of SCENARIOS) {
    test(s.name, () => {
      const t = sim.runScripted(infoOf(s), s.script, s.policy);
      assert.equal(t.result.status, s.status, report(t, `status ${t.result.status}, expected ${s.status}`));
      const keys = new Set(t.effects.map(sim.keyOf));
      for (const k of s.has ?? []) assert.ok(keys.has(k), report(t, `the run never asked for ${k}`));
      for (const k of s.hasPrefix ?? []) assert.ok([...keys].some((x) => x.startsWith(k)), report(t, `the run never asked for ${k}…`));
      for (const k of s.hasNot ?? []) assert.ok(!keys.has(k), report(t, `the run asked for ${k}`));
      assert.deepEqual(violations(t), [], report(t, "AC4 properties"));
    });
  }

  test("the corpus covers every status and every phase", () => {
    const traces = SCENARIOS.map((s) => sim.runScripted(infoOf(s), s.script, s.policy));
    assert.deepEqual(new Set(traces.map((t) => t.result.status)), new Set(["completed", "rejected", "plan_rejected", "human_stop", "failed"]));
    const phases = new Set(traces.flatMap((t) => t.effects.flatMap((e) => (e.kind === "phase" ? [e.name] : []))));
    assert.deepEqual(phases, new Set(["design", "plan", "slices", "finalize"]));
    // the sentinel listing is in the four prompts that may carry it, so that its absence elsewhere is not vacuous
    const listing = contextListing([SENTINEL]);
    const withListing = new Set(traces.flatMap((t) => t.effects.flatMap((e) => (e.kind === "agent" && e.prompt.includes(listing) ? [e.step] : []))));
    assert.deepEqual(withListing, new Set(["recon", "design", "brief", "plan"]));
    // the sentinel's path alone is quoted by later prompts: a path-substring test would be wrong
    const quoted = traces.flatMap((t) => t.effects.flatMap((e) => (e.kind === "agent" && !withListing.has(e.step) && e.prompt.includes(SENTINEL.path) ? [e.step] : [])));
    assert.ok(quoted.length > 0, "design and plan output quote the path in later prompts");
  });
});

// ---------------------------------------------------------------- generated runs

const GATE_NAMES = ["pre_review", "final_review", "audit", "peer", "second_final", "deep_audit"];
const GATE_ROLES = ["preReview", "finalReview", "audit", "planReview"];
const SAMPLES = [0, 0.5, 1];
const IDS = ["alpha", "beta", "gamma"];
const WHENS = ["first_attempt", "every_attempt"] as const;

const NASTY = ["plain words", "quote \" and backslash \\ and tab\t", "ünïcödé ✓ — “curly”", "emoji 😀🎉 astral", "line sep \u2028 and control \u0001", "", "x".repeat(300), "日本語のテキスト".repeat(20), "```ts\nconst a = 1;\n```"];
/** A markdown text of 1 to a few thousand characters: lines of newlines, quotes, backslashes, non-ASCII, astral characters. */
function nastyText(rng: Rng): string {
  const lines = Array.from({ length: rng.int(1, rng.chance(0.2) ? 400 : 30) }, () => rng.pick(NASTY));
  return lines.join("\n") || "x";
}

function genGates(rng: Rng): ReviewGate[] {
  const names = [...GATE_NAMES];
  for (let i = names.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [names[i], names[j]] = [names[j], names[i]];
  }
  return names.slice(0, rng.int(0, 3)).map((name) => ({ name, step: rng.pick(GATE_STEPS), role: rng.pick(GATE_ROLES), when: rng.pick(WHENS), sample: rng.pick(SAMPLES) }));
}

function genRun(rng: Rng, n: number): { info: RunInfo; policy: sim.Policy } {
  const cfg = defaultConfig();
  for (const tier of TIERS) {
    cfg.workflows.hybrid.reviews[tier] = genGates(rng);
    cfg.workflows.hybrid.ladder[tier] = cfg.workflows.hybrid.ladder[tier].slice(0, rng.int(1, 4));
  }
  cfg.workflows.hybrid.localRetryCap = rng.int(1, 3);
  cfg.workflows.hybrid.planReviewRounds = rng.int(1, 3);
  cfg.workflows.hybrid.askRaiseToCritical = rng.chance(0.5);
  cfg.workflows.hybrid.finalizeCleanup = rng.chance(0.7);
  cfg.artifacts.commit = rng.chance(0.5);
  cfg.artifacts.archiveDir = rng.chance(0.6) ? "/archive" : null;
  cfg.review.chunkLines = 20;
  const tier = rng.pick(TIERS);
  const slices: Slice[] = IDS.slice(0, rng.int(1, 3)).map((id) =>
    slice(id, {
      estImplLines: rng.int(5, 100),
      mechanical: rng.chance(0.3) ? true : undefined,
      startAtCloud: tier === "critical" && rng.chance(0.4) ? true : undefined,
      files: rng.chance(0.3) ? [`src/${id}.ts`, `src/${id}-more.ts`] : [`src/${id}.ts`],
    }),
  );
  const plan: TddPlan = { slices, suiteCheck: rng.chance(0.6) ? "npm test" : null };
  const input = sim.baseInput({
    seed: rng.int(0, 0xffffff).toString(16).padStart(8, "0"),
    tierFloor: rng.chance(0.3) ? rng.pick(TIERS) : undefined,
    startContext: rng.chance(0.7) ? [SENTINEL] : [],
  });
  const rate = [0, 0.4, 1, 2][n % 4];
  const design = { ...sim.designOf(tier), title: nastyText(rng).slice(0, rng.int(1, 600)).trim() || "T" };
  const chaos = chaosPolicy(rng, rate);
  const policy: sim.Policy = (e, k, nth) => {
    if (e.kind === "agent" && e.step === "brief" && !rng.chance(0.05)) return ok({ overview: nastyText(rng) });
    if (e.kind === "shell" && /^(fix-)?diff:/.test(e.label)) {
      const id = e.label.split(":")[1];
      return shell(0, fileDiff(`src/${id}.ts`, rng.int(3, 60)) + fileDiff(`test/${id}.test.ts`, rng.int(3, 60)));
    }
    return chaos(e, k, nth);
  };
  return { info: { input, cfg, design, plan }, policy };
}

const RUNS = 1000;
const SEED = 0x5d1c14a;
/** Run n's own generator: a run's content does not depend on the runs before it. */
const runRng = (n: number): Rng => new Rng(SEED ^ Math.imul(n + 1, 0x9e3779b1));

describe(`generated runs of the real machine (${RUNS}, seeded; random gate lists, plans, tiers, configs and answers)`, () => {
  const runs = Array.from({ length: RUNS }, (_, n) => {
    const { info, policy } = genRun(runRng(n), n);
    return { n, trace: sim.runScripted(info, {}, policy) };
  });

  test("every property holds on every run, and every run replays", () => {
    const bad = runs.flatMap(({ n, trace }) => {
      const v = violations(trace);
      return v.length === 0 ? [] : [report(trace, `run #${n} (seed ${trace.info.input.seed}): ${v.join("; ")}`)];
    });
    assert.deepEqual(bad.slice(0, 3), []);
  });

  test("the generator reaches every status, gates at attempt 1 and later, sampled gates both ways, runs that stop inside a slice", () => {
    const statuses = new Set(runs.map((r) => r.trace.result.status));
    for (const s of ["completed", "failed", "human_stop", "plan_rejected", "rejected"] as const) assert.ok(statuses.has(s), `no run ended ${s}`);
    const gateAgents = runs.flatMap((r) => r.trace.effects.flatMap((e) => (e.kind === "agent" && (GATE_STEPS as readonly string[]).includes(e.step) ? [e] : [])));
    assert.ok(gateAgents.some((e) => e.label.split(":")[2] !== "0"), "a gate agent at attempt ≥ 1");
    assert.ok(gateAgents.length > 500, `only ${gateAgents.length} gate agents`);
    assert.ok(gateAgents.some((e) => Number(e.label.split(":")[3]) >= 2), "a gate with two or more chunks");
    // over the committed attempts: a sample-0.5 gate that its attempt's `when` admits ran at some of them and not at others
    const half = runs.flatMap((r) => {
      const tier = r.trace.result.tier;
      if (tier === null) return [];
      const ran = new Set(r.trace.effects.flatMap((e) => (e.kind === "agent" && (GATE_STEPS as readonly string[]).includes(e.step) ? [e.label.split(":").slice(0, 3).join(":")] : [])));
      const list = r.trace.info.cfg.workflows.hybrid.reviews[tier];
      return r.trace.effects.flatMap((e) => {
        if (e.kind !== "shell" || !e.label.startsWith("commit:")) return [];
        const key = e.label.slice("commit:".length);
        const a = Number(key.split(":")[1]);
        return list.filter((x) => x.sample === 0.5 && (x.when === "every_attempt" || a === 0)).map((x) => ran.has(`${x.name}:${key}`));
      });
    });
    assert.ok(half.includes(true) && half.includes(false), "sample 0.5 gates that ran and that did not");
    const insideSlice = runs.filter((r) => {
      const last = r.trace.effects.at(-2);
      return r.trace.effects.at(-1)?.kind === "usage" && last !== undefined && "worktree" in last && typeof last.worktree === "string";
    });
    assert.ok(insideSlice.length >= 10, `${insideSlice.length} runs that stop inside a slice scope`);
    assert.ok(runs.some((r) => r.trace.effects.some((e) => e.kind === "checkpoint" && e.name === "sdlc-raise-critical")), "C2 asked");
    assert.ok(runs.some((r) => r.trace.effects.some((e) => e.kind === "shell" && e.label.startsWith("uncommit:"))), "a checkout past the base is folded (uncommit)");
    assert.ok(runs.some((r) => r.trace.steps.some((s) => !s.result.ok && s.result.code === "AGENT_TIMEOUT")), "an agent timeout");
    const c1 = runs.flatMap((r) => r.trace.effects.flatMap((e) => (e.kind === "checkpoint" && e.name === "sdlc-approve-design" ? [e] : [])));
    assert.ok(c1.some((e) => Buffer.byteLength(JSON.stringify(e.context)) > 3500), "a C1 whose context is cut at the cap");
    assert.ok(c1.some((e) => e.context.some((l) => l.includes("\u2028") || l.includes("😀"))), "a C1 with non-ASCII lines");
    for (const k of [0, 1, 2, 3]) assert.ok(runs.some((r) => TIERS.some((t) => r.trace.info.cfg.workflows.hybrid.reviews[t].length === k)), `a list of ${k} gates`);
  });

  test("a run's trace is a function of its results: the same run twice gives equal traces", () => {
    for (let n = 0; n < 20; n++) {
      const { info, policy } = genRun(runRng(n), n);
      assert.deepEqual(sim.runScripted(info, {}, policy).effects, runs[n].trace.effects);
    }
  });
});

// ---------------------------------------------------------------- RED: every property catches a planted mutation

/** A rich completed run: standard (C2 is asked, and declined), two final reviews, the second blocks at attempt 0 (a fix at attempt 1), two slices,
 * artifacts and archive. */
const rich = (): Trace =>
  sim.runScripted(
    infoOf({ name: "rich", status: "completed", tier: "standard", cfg: (c) => twoFinals(c, ["standard"]) }),
    { "final2:alpha:0:1": blocker("a swallowed error") },
  );
/** A run that stops inside a slice scope: the ladder ends at the first slice's check. */
const stopped = (): Trace => sim.runScripted(infoOf({ name: "stopped", status: "human_stop" }), {}, failing("check"));
/** Three slices; beta's ladder is exhausted, so the run ends with beta's `partial` branch, then `usage`. */
const exhausted = (): Trace =>
  sim.runScripted(infoOf({ name: "exhausted", status: "human_stop", tier: "critical", plan: THREE }), {}, (e) => (e.kind === "shell" && e.label.startsWith("check:beta:") ? shell(1, "FAIL\n") : undefined));
const isPartial = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("partial:");

type Es = Effect[];
const find = (es: readonly Effect[], pred: (e: Effect) => boolean, what = "the effect"): number => {
  const i = es.findIndex(pred);
  assert.notEqual(i, -1, `${what} is not in the base trace`);
  return i;
};
const key = (k: string) => (e: Effect): boolean => sim.keyOf(e) === k;
const withEffects = (t: Trace, f: (es: Es) => Es): Trace => ({ ...t, effects: f([...t.effects]) });
/** Moves the effect at `from` to just before (or after) the effect at `anchor`. */
function move(es: Es, from: number, anchor: number, where: "before" | "after"): Es {
  const [e] = es.splice(from, 1);
  const a = anchor > from ? anchor - 1 : anchor;
  es.splice(where === "before" ? a : a + 1, 0, e);
  return es;
}
const at = (es: Es, i: number, f: (e: Effect) => Effect): Es => {
  es[i] = f(es[i]);
  return es;
};
const inScope = (e: Effect, worktree: string | null): Effect => {
  assert.ok(e.kind === "agent" || e.kind === "shell" || e.kind === "writeFiles", "an effect with a worktree");
  return { ...e, worktree };
};
const withCfg = (t: Trace, f: (c: SdlcConfig) => void): Trace => {
  const cfg = structuredClone(t.info.cfg);
  f(cfg);
  return { ...t, info: { ...t.info, cfg } };
};
const asAgent = (e: Effect): Extract<Effect, { kind: "agent" }> => {
  assert.equal(e.kind, "agent");
  return e as Extract<Effect, { kind: "agent" }>;
};

interface Mutation {
  /** What is planted. */
  name: string;
  property: string;
  base: () => Trace;
  mutate: (t: Trace) => Trace;
}
const P = (name: string): string => {
  assert.ok(Object.hasOwn(SYNC_PROPERTIES, name), `no property ${name}`);
  return name;
};
const PHASES_IN_ORDER = P("phases in order, launch HEAD first");
const BEFORE_C1 = P("nothing but recon/design/brief before C1");
const APPROVAL = P("no openWorktree before plan approval");
const OPEN_FIRST = P("every openWorktree before the first slice work");
const AFTER_OPEN = P("every effect naming a slice after its openWorktree");
const CONTIGUOUS = P("slice contiguity from the first implementer effect to the commit");
const AFTER_USAGE = P("no effect naming a slice after the usage");
const USAGE_ENDS = P("one usage, only the archive write after it, the run ends outside every scope");
const CP_BEFORE_OPEN = P("every checkpoint before the first openWorktree");
const C1_AFTER = P("every C1 after the brief agent and the launch write");
const LISTING = P("the context listing only in recon, design, brief and plan");
const CP_VALID = P("every checkpoint passes the validateCheckpoint mirror");
const GATES = P("gate agents: active gates, list order, gate names");

const listing = contextListing([SENTINEL]);
const MUTATIONS: Mutation[] = [
  { name: "the first slice's `phase slices` announced before `phase plan`", property: PHASES_IN_ORDER, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("phase slices")), find(es, key("phase plan")), "before")) },
  { name: "the launch HEAD read is not first", property: PHASES_IN_ORDER, base: rich, mutate: (t) => withEffects(t, (es) => move(es, 0, 2, "after")) },
  { name: "C1 emitted after the first implementer agent", property: BEFORE_C1, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("checkpoint sdlc-approve-design")), find(es, key("implement:alpha:0")), "after")) },
  { name: "the plan agent before C1", property: BEFORE_C1, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("plan:-:0")), find(es, key("checkpoint sdlc-approve-design")), "before")) },
  { name: "the plan's approval comes after the first openWorktree", property: APPROVAL, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("evidence plan")), find(es, key("open slice-alpha")), "after")) },
  { name: "no approved plan at all", property: APPROVAL, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("evidence plan")(e))) },
  { name: "slice beta opened after slice alpha's first turn", property: OPEN_FIRST, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("open slice-beta")), find(es, key("implement:alpha:0")), "after")) },
  { name: "slice beta's openWorktree is missing", property: AFTER_OPEN, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("open slice-beta")(e))) },
  { name: "an effect names a scope that is no slice's", property: AFTER_OPEN, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("check:alpha:0")), (e) => inScope(e, "scratch"))) },
  { name: "slice alpha's check runs in slice beta's scope", property: CONTIGUOUS, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("check:alpha:0")), (e) => inScope(e, "slice-beta"))) },
  { name: "slice alpha's diff read runs outside every scope", property: CONTIGUOUS, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("diff:alpha:0")), (e) => inScope(e, null))) },
  { name: "the archive write names a slice, after the usage", property: AFTER_USAGE, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("write archive")), (e) => inScope(e, "slice-beta"))) },
  { name: "the usage is read before slice beta's commit", property: AFTER_USAGE, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("usage")), find(es, key("commit:beta:0")), "before")) },
  { name: "a shell effect in a slice scope after the usage of a stopped run", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => [...es, { kind: "shell", label: "late:alpha:0", cmd: "true", worktree: "slice-alpha", timeoutMs: 1000 }]) },
  { name: "the usage is never read", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => es.filter((e) => e.kind !== "usage")) },
  { name: "the archive write follows the usage of a stopped run (the usage is no longer its last effect)", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => [...es, { kind: "writeFiles", target: "archive", worktree: null, files: {} }]) },
  { name: "the usage is read twice", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => [...es, { kind: "usage" }]) },
  { name: "a cleanup effect follows the usage", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => [...es, { kind: "shell", label: "late:-:0", cmd: "true", worktree: null, timeoutMs: 1000 }]) },
  { name: "the run ends inside slice beta's scope (usage dropped, last effect in the slice)", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => e.kind !== "usage" && !(e.kind === "writeFiles" && e.target === "archive")).slice(0, find(es, key("remove:alpha:0")))) },
  { name: "C2 asked after the first openWorktree", property: CP_BEFORE_OPEN, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("checkpoint sdlc-raise-critical")), find(es, key("open slice-alpha")), "after")) },
  { name: "C1 emitted before the brief agent", property: C1_AFTER, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("checkpoint sdlc-approve-design")), find(es, key("brief:-:0")), "before")) },
  { name: "C1 emitted before the launch write", property: C1_AFTER, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("checkpoint sdlc-approve-design")), find(es, key("write launch")), "before")) },
  { name: "no launch write at all", property: C1_AFTER, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("write launch")(e))) },
  { name: "the plan review prompt carries the listing", property: LISTING, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("plan_review:-:0")), (e) => ({ ...asAgent(e), prompt: `${asAgent(e).prompt}\n${listing}\n` }))) },
  { name: "a fix prompt carries the listing's header line only", property: LISTING, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("fix:alpha:1")), (e) => ({ ...asAgent(e), prompt: `${listing.split("\n")[0]}\n${asAgent(e).prompt}` }))) },
  { name: "a gate review prompt carries the listing", property: LISTING, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final2:alpha:1:1")), (e) => ({ ...asAgent(e), prompt: asAgent(e).prompt + listing }))) },
  { name: "C2's prompt carries the listing", property: LISTING, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-raise-critical")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), context: listing.split("\n") }))) },
  { name: "C1's context over pew's cap, in non-ASCII (the encoded size)", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-approve-design")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), context: ["ü".repeat(1500), "✓".repeat(600)] }))) },
  { name: "C1's context just over the core's own 4000-byte margin", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-approve-design")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), context: ["x".repeat(4050)] }))) },
  { name: "a checkpoint prompt over 1024 bytes", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-raise-critical")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), prompt: "é".repeat(600) }))) },
  { name: "a checkpoint with a blank name", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-raise-critical")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), name: " " }))) },
  { name: "the context as one raw string (M1.10b's bug), not lines", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-approve-design")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), context: "a raw string" as unknown as string[] }))) },
  { name: "a relative view path", property: CP_VALID, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-approve-design")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), view: "overview.md" }))) },
  { name: "a gate agent of a gate the tier does not list", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final2:alpha:0:1")), (e) => ({ ...asAgent(e), label: "ghost:alpha:0:1" }))) },
  { name: "the gate agents of an attempt out of list order", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("pre_review:alpha:0:1")), find(es, key("final_review:alpha:0:1")), "after")) },
  { name: "a first_attempt gate runs at attempt 1", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final_review:alpha:1:1")), (e) => ({ ...asAgent(e), label: "pre_review:alpha:1:1", step: "pre_review" }))) },
  { name: "a gate with sample 0 ran", property: GATES, base: rich, mutate: (t) => withCfg(t, (c) => { c.workflows.hybrid.reviews.standard[1].sample = 0; }) },
  { name: "the list order differs from the order the gates ran in", property: GATES, base: rich, mutate: (t) => withCfg(t, (c) => c.workflows.hybrid.reviews.standard.reverse()) },
  { name: "an attempt commits after fewer gates than its active ones", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("final2:beta:0:1")(e))) },
  { name: "a gate agent on another model than its role's", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final2:alpha:0:1")), (e) => ({ ...asAgent(e), model: "sdlc-hybrid-implement" }))) },
  { name: "a gate agent on another step than its gate's", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final2:alpha:0:1")), (e) => ({ ...asAgent(e), step: "audit" }))) },
  { name: "a chunk number skipped", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("final2:alpha:0:1")), (e) => ({ ...asAgent(e), label: "final2:alpha:0:2" }))) },
  { name: "a gate agent in a run that has no tier", property: GATES, base: rich, mutate: (t) => ({ ...t, result: { ...t.result, tier: null } }) },
  { name: "no gate agent at all (every gate agent removed from a committed run)", property: GATES, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !(e.kind === "agent" && (GATE_STEPS as readonly string[]).includes(e.step)))) },
  { name: "the partial branch in the middle of beta's work (before its status)", property: CONTIGUOUS, base: exhausted, mutate: (t) => withEffects(t, (es) => move(es, find(es, isPartial, "beta's partial branch"), find(es, key("status:beta:0"), "beta's status"), "before")) },
  { name: "slice work after the partial branch of beta", property: CONTIGUOUS, base: exhausted, mutate: (t) => withEffects(t, (es) => { es.splice(find(es, isPartial, "beta's partial branch") + 1, 0, { kind: "shell", label: "slice-work:beta:4", cmd: "true", worktree: "slice-beta", timeoutMs: 1000 }); return es; }) },
  {
    name: "a sample-0.5 gate ran on a seed whose sampling says no",
    property: GATES,
    base: rich,
    mutate: (t) => {
      let seed = 0;
      while (sampled(seed.toString(16).padStart(8, "0"), "alpha", "final2", 0.5)) seed++;
      const c = withCfg(t, (x) => { x.workflows.hybrid.reviews.standard[2].sample = 0.5; });
      return { ...c, info: { ...c.info, input: { ...c.info.input, seed: seed.toString(16).padStart(8, "0") } } };
    },
  },
];

describe("RED: each property fails on a planted mutation and holds on its base trace", () => {
  for (const m of MUTATIONS) {
    test(`${m.property} — ${m.name}`, () => {
      const base = m.base();
      assert.deepEqual(SYNC_PROPERTIES[m.property](base), [], report(base, "the base trace violates the property"));
      const mutant = m.mutate(base);
      const found = SYNC_PROPERTIES[m.property](mutant);
      assert.ok(found.length > 0, report(mutant, "the property did not catch the mutation"));
    });
  }

  test("every property has at least one mutation", () => {
    assert.deepEqual(new Set(MUTATIONS.map((m) => m.property)), new Set(Object.keys(SYNC_PROPERTIES)));
  });

  test("the base traces are the paths the mutations need: attempt 1 with a fix, two final reviews, a stop inside a slice", () => {
    const r = new Set(rich().effects.map(sim.keyOf));
    for (const k of ["fix:alpha:1", "final2:alpha:1:1", "final2:beta:0:1", "write archive", "open slice-beta", "checkpoint sdlc-raise-critical"]) assert.ok(r.has(k), k);
    assert.ok(!r.has("pre_review:alpha:1:1"), "the first_attempt gate is absent at attempt 1");
    const s = stopped().effects;
    assert.equal(s.at(-1)?.kind, "usage");
    assert.equal((s.at(-2) as { worktree: string | null }).worktree, "slice-alpha");
  });

  test("the sentinel listing, not a path substring: a prompt that quotes the sentinel's path is no violation", () => {
    const t = rich();
    const quoted = withEffects(t, (es) => at(es, find(es, key("implement:alpha:0")), (e) => ({ ...asAgent(e), prompt: `${asAgent(e).prompt}\nSee ${SENTINEL.path} for the notes.\n` })));
    assert.deepEqual(SYNC_PROPERTIES[LISTING](quoted), []);
    assert.ok(quoted.effects.some((e) => e.kind === "agent" && e.step === "implement" && e.prompt.includes(SENTINEL.path)));
  });

  test("an outside-only effect ends the scope entry: a stopped run's last slice effect then usage is allowed", () => {
    assert.deepEqual(SYNC_PROPERTIES[USAGE_ENDS](stopped()), []);
    assert.deepEqual(SYNC_PROPERTIES[AFTER_USAGE](stopped()), []);
  });

  describe("determinism under replay", () => {
    let calls = 0; // hidden state shared by every machine made here: a clock
    const counter = (): Machine => {
      const m = createMachine(PHASES);
      const stamp = (a: ReturnType<Machine["start"]>) =>
        a.effect !== null && a.effect.kind === "shell" && calls++ % 7 === 6 ? { ...a, effect: { ...a.effect, label: `${a.effect.label}#${calls}` } } : a;
      return { start: (i, c) => stamp(m.start(i, c)), advance: (s, r, c) => stamp(m.advance(s, r, c)) };
    };

    test("the real machine replays equal, also on a state copied through JSON at every step", () => {
      assert.deepEqual(nondeterminism(rich()), []);
      assert.deepEqual(nondeterminism(stopped()), []);
    });

    test("a machine whose effects depend on a hidden counter is caught", () => {
      assert.ok(nondeterminism(rich(), counter).length > 0, "the real run replayed on the counter machine differs");
      const t = rich();
      const world = sim.happyWorld(t.info, new Map());
      const own = sim.runMachine(t.info, (e) => world(e), false, counter());
      assert.ok(nondeterminism(own, counter).length > 0, "the counter machine's own trace does not replay on a fresh one");
    });
  });
});

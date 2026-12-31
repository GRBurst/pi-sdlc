// AC4's machine properties (spec §16 AC4, §9; plan M1.14a): the real phase table (`createMachine(PHASES)`) run through
// scripted runs that cover M1.11 to M1.14 (design, brief and C1, plan rounds, slices with escalation, finalize with
// discard, artifacts and archive, failures, human_stop) and through generated runs (random gate lists, 0 to 3 per tier,
// `when` and `sample` ∈ {0, 0.5, 1}, random plans, tiers, configs and answers; a seeded PRNG, so a failure reproduces by
// its run number). Every run is held to every property of test/support/ac4-properties.ts, and replayed on the same results.
// Each property is shown to catch a planted mutation of a trace (the RED evidence; the mutants are at the end).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { sampled } from "../src/core/audit.ts";
import { implValue, reviewValue } from "../src/core/decode.ts";
import { oneLine } from "../src/core/text.ts";
import { guidesFor, lsFiles, pathLanguages, repoLanguages } from "../src/core/languages.ts";
import { createMachine } from "../src/core/machine.ts";
import type { Machine } from "../src/core/machine.ts";
import type { SdlcConfig, WitnessCommand } from "../src/core/config.ts";
import { PHASES } from "../src/core/machine.ts";
import { QUEUE_BATCH_MAX } from "../src/core/guardian.ts";
import { contextListing } from "../src/core/prompts.ts";
import { raiseOffered } from "../src/core/routing.ts";
import { GATE_STEPS, TIERS } from "../src/core/types.ts";
import { packWaves } from "../src/core/waves.ts";
import type { Effect, EffectResult, Finding, LedgerEntry, LedgerSource, Question, ReviewGate, RunInput, RunWaveEffect, ScopePath, Slice, Status, TddPlan, Tier, WaveBranchFinish, WaveBranchSpec, WaveBranchStep } from "../src/core/types.ts";
import type { RunState } from "../src/core/state.ts";
import { CONSULT_PROPERTIES, END_PROPERTIES, SYNC_PROPERTIES, WAVE_PROPERTIES, WAVE_SCRIPTS, describe as tag, fieldsOf, finalCheckLaws, isPartialWarning, traceWaveEffect } from "./support/ac4-properties.ts";
import type { WaveAnswer } from "./support/ac4-properties.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { overviewOf } from "./support/overview-fixture.ts";
import { OWNERS, SharedRef, asksPartial } from "./support/partial-ref.ts";
import * as sim from "./support/sim.ts";
import type { ListingKind, RunInfo, Script, Trace } from "./support/sim.ts";
import { Rng, SENTINEL, branchSteps, chaosPolicy, err, fileDiff, ok, shell, slice } from "./support/sim.ts";
import { unescaped } from "./support/markdown.ts";

const PLAN: TddPlan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const blocker = (message: string, file = "src/alpha.ts"): EffectResult =>
  ok({ verdict: "fail", findings: [{ severity: "blocker", file, message }] });

/** Every property of AC4 over one run, and its replay on the same results (plain, and on a state copied through JSON). */
function violations(t: Trace): string[] {
  const out: string[] = [];
  for (const [name, check] of Object.entries({ ...SYNC_PROPERTIES, ...CONSULT_PROPERTIES, ...WAVE_PROPERTIES, ...END_PROPERTIES })) for (const v of check(t)) out.push(`${name}: ${v}`);
  out.push(...nondeterminism(t));
  return out;
}

/** The run with each wave replaced by the steps of its branches, slice by slice: for the checks that read every effect in its order. */
function flat(t: Trace): Trace {
  if (t.run.waves === 0) return t;
  const steps = t.steps.flatMap((s): sim.Step[] => (s.effect.kind === "runWave" ? branchSteps(t, s.effect).map((x) => ({ ...x, run: s.run })) : [s]));
  return { ...t, steps, effects: steps.map((s) => s.effect) };
}

/** The effects as the replay compares them: a `runWave` by its traced branches under `answers` (its functions are not in JSON),
 * the default answers when none are given; the rest as they are. */
const normalised = (es: readonly Effect[], answers?: WaveAnswer): string => JSON.stringify(es.map((e) => (e.kind === "runWave" ? traceWaveEffect(e, answers) : e)));

function nondeterminism(t: Trace, m?: () => Machine): string[] {
  const out: string[] = [];
  for (const copy of [false, true]) {
    const again = sim.replay(t, copy, m?.());
    if (normalised(again.effects) !== normalised(t.effects)) out.push(`the replay (copy=${copy}) gave other effects`);
    for (const [name, answers] of Object.entries(WAVE_SCRIPTS)) {
      if (normalised(again.effects, answers()) !== normalised(t.effects, answers())) out.push(`the replay (copy=${copy}) gave other effects under the ${name} answers`);
    }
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
  /** Further assertions on the run (its dispositions, say), after the status, the keys and the properties. */
  then?: (t: Trace) => void;
}
type RunInfoInput = RunInfo["input"];

function infoOf(s: Scenario): RunInfo {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.startAtCloud = true; // THREE has a cloud-first slice (M6.6)
  cfg.artifacts.archiveDir = "/archive";
  cfg.artifacts.commit = true;
  s.cfg?.(cfg);
  return { input: sim.baseInput(s.input), cfg, design: sim.designOf(s.tier ?? "standard"), plan: s.plan ?? PLAN };
}

const failing = (kind: string): sim.Policy => (e) => (e.kind === "shell" && e.label.startsWith(`${kind}:`) ? shell(1, "FAIL: assertion\n") : undefined);
const THREE: TddPlan = {
  slices: [slice("alpha"), slice("beta", { mechanical: true, dependsOn: ["alpha"] }), slice("gamma", { startAtCloud: true, dependsOn: ["beta"] })],
  suiteCheck: null,
};
/** A foundation, then two slices that do not need each other: a wave. */
const WIDE: TddPlan = {
  slices: [slice("alpha"), slice("beta", { mechanical: true, dependsOn: ["alpha"] }), slice("gamma", { dependsOn: ["alpha"] })],
  suiteCheck: "npm test",
};
const twoFinals = (c: SdlcConfig, tiers: readonly Tier[] = ["critical"]): void => {
  const gate = (name: string, step: ReviewGate["step"], role: string, when: ReviewGate["when"] = "every_attempt", sample = 1): ReviewGate =>
    ({ name, step, role, when, sample });
  for (const tier of tiers) {
    c.workflows.hybrid.reviews[tier] = [gate("pre_review", "pre_review", "preReview", "first_attempt"), gate("final_review", "final_review", "finalReview"), gate("final2", "final_review", "audit")];
  }
};

/** An implement result that asks one question (spec R7). */
const asksQ = (blocking: boolean): EffectResult =>
  ok({ claimedPassed: false, summary: "asking", questions: [{ id: "unit", blocking, kind: "gap", question: "Seconds or milliseconds?", evidence: "", proposedDefault: "seconds" }] });
const IMPLEMENTED = ok({ claimedPassed: false, summary: "implemented" });
const guardianSays = (over: Parameters<typeof sim.s1Ruling>[1] = {}): EffectResult => ({ ok: true, value: { rulings: [sim.s1Ruling("q1", over)] }, contextTokens: 1000 });
/** The guardian's answer to a queue batch (M6.22): an S1 ruling for each id the prompt sends, disposed `backlog` (`moot` for those in `moot`).
 * (The simulated world disposes every id `backlog` since M6.26; this answer adds `moot`.) */
const queueAnswer = (moot: readonly string[] = []): sim.Policy => (e) => {
  if (e.kind !== "agent" || e.schema !== "queueRuling") return undefined;
  const ids = /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(e.prompt)?.[1].split(", ") ?? [];
  assert.ok(ids.length > 0, e.prompt);
  return {
    ok: true,
    value: {
      rulings: ids.map((id) => sim.s1Ruling(id)),
      dispositions: ids.map((id) => ({ id, disposition: moot.includes(id) ? "moot" : "backlog", why: `why ${id}` })),
      adjustment: null,
    },
    contextTokens: 1000,
  };
};
const S3_FLAGS = { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
/** A scope question (always blocking, spec §5.6) and the guardian's scope ruling on it, adding `sim.EXTRA_PATH` (M6.21b). */
const EXTRA_Q = ok({ claimedPassed: false, summary: "asking", questions: [{ id: "extra", blocking: true, kind: "scope", question: "May I add src/extra.ts?", evidence: "", proposedDefault: "no" }] });
const scopeSays = (shiftTier: 1 | 2 | 3): EffectResult =>
  guardianSays({ shiftTier, flags: { ...S3_FLAGS, changesAcceptance: false, needsScope: true }, addPaths: [{ path: sim.EXTRA_PATH, role: "file" }] });
/** The status and the staged diff of a slice whose worker also edited `sim.EXTRA_PATH`. */
const withExtra = (id: string): EffectResult => shell(0, [`src/${id}.ts`, sim.EXTRA_PATH, `test/${id}.test.ts`].map((p) => `?? ${p}\u0000`).join(""));
const extraDiff = (id: string): EffectResult => shell(0, sim.staged(fileDiff(`src/${id}.ts`, 3) + fileDiff(sim.EXTRA_PATH, 3) + fileDiff(`test/${id}.test.ts`, 3)));

/** `git merge-tree` of a slice that conflicts with those that have landed. */
const CONFLICT = shell(1, `${"3e9e".repeat(10)}\u0000src/shared.ts\u0000\u0000`);

const SCENARIOS: Scenario[] = [
  // design, brief, C1, C2
  { name: "low tier, one slice, no suite", status: "completed", tier: "low", plan: { slices: [slice("alpha")], suiteCheck: null }, has: ["write archive"] },
  { name: "standard tier", status: "completed", tier: "standard", has: ["checkpoint sdlc-approve-design", "checkpoint sdlc-raise-critical"] },
  { name: "critical tier, two final reviews", status: "completed", tier: "critical", cfg: twoFinals, has: ["final2:alpha:0:1", "final2:beta:0:1"] },
  { name: "no context", status: "completed", input: { startContext: [] } },
  { name: "a critical floor over a standard design", status: "completed", input: { tierFloor: "critical" } },
  { name: "the first brief is not in the form: one correction passes", status: "completed", script: { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }) }, has: ["brief:-:1", "evidence overview-gate:1"] },
  {
    name: "both briefs are not in the form: a warning, and the owner is asked",
    status: "completed",
    script: { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }), "brief:-:1": ok({ overview: "# T\n\nstill words\n" }) },
    has: ["evidence overview-gate:1", "write launch", "checkpoint sdlc-approve-design"],
    then: (t) => assert.equal(t.result.warnings.filter((w) => w.startsWith("overview: not in the form")).length, 1),
  },
  {
    name: "the correction fails: a warning, and the owner is asked about the first overview",
    status: "completed",
    script: { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }), "brief:-:1": err("AGENT_FAILED", "no brief") },
    has: ["brief:-:1", "write launch", "checkpoint sdlc-approve-design"], hasNot: ["evidence overview-gate:1"],
    then: (t) => assert.equal(t.result.warnings.filter((w) => w.startsWith("overview: not in the form asked for, and the correction failed (AGENT_FAILED: no brief): ")).length, 1),
  },
  {
    name: "the run is stopped during the correction",
    status: "failed",
    script: { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }), "brief:-:1": err("CANCELLED", "Workflow cancelled") },
    hasNot: ["write launch", "checkpoint sdlc-approve-design"],
  },
  { name: "the brief fails", status: "failed", script: { "brief:-:0": err("AGENT_FAILED", "no brief") }, hasNot: ["checkpoint sdlc-approve-design"] },
  { name: "C1 rejected", status: "rejected", script: { "checkpoint sdlc-approve-design": ok({ approved: false, viewWarning: null }) }, hasNot: ["phase plan"] },
  { name: "C2 raises to critical", status: "completed", cfg: twoFinals, script: { "checkpoint sdlc-raise-critical": ok({ approved: true, viewWarning: null }) }, has: ["final2:alpha:0:1"] },
  { name: "the launch write fails", status: "failed", script: { "write launch": err("WRITE_FAILED", "disk full") }, hasNot: ["checkpoint sdlc-approve-design"] },
  { name: "the launch HEAD cannot be read", status: "failed", script: { "launch-head": shell(128, "", "fatal: not a git repository\n") }, hasNot: ["agent recon:-:0"] },
  { name: "the design agent fails", status: "failed", script: { "design:-:0": err("AGENT_FAILED", "no design") }, hasNot: ["brief:-:0"] },
  {
    name: "the tier record write fails: one warning, the run goes on (F4 AC-4)", status: "completed",
    policy: (e) => (sim.isTierRecord(e) ? err("INTERNAL_ERROR", "writeFiles: disk full") : undefined),
    has: ["open slice-alpha"],
    then: (t) => assert.deepEqual(t.result.warnings.filter((w) => w.startsWith("tier record:")), ["tier record: INTERNAL_ERROR: writeFiles: disk full"]),
  },
  {
    name: "a cancelled tier record ends the run", status: "failed",
    policy: (e) => (sim.isTierRecord(e) ? err("CANCELLED", "stopped") : undefined), hasNot: ["open slice-alpha"],
  },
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
  // questions and the guardian (spec R7, §5.6; M6.21a)
  {
    name: "the red turn asks, the guardian answers, the turn goes on", status: "completed",
    script: { "implement:alpha:0": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED) }, has: ["guardian:-:1", "evidence guardian:1", "red-check:alpha:0"],
  },
  {
    name: "beta's green turn asks past the consult limit: human_stop with the partial branch", status: "human_stop",
    cfg: (c) => { c.workflows.hybrid.guardian.maxConsults = 1; },
    script: { "implement:alpha:0": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED), "implement:beta:0": (n) => (n === 1 ? asksQ(true) : IMPLEMENTED) },
    has: ["guardian:-:1", "partial:beta:0"],
  },
  {
    name: "the guardian fails twice in alpha: human_stop, no partial branch", status: "human_stop",
    script: { "implement:alpha:0": asksQ(true), "guardian:-:1": err("AGENT_FAILED", "crashed"), "guardian:-:2": err("AGENT_TIMEOUT", "slow") },
    has: ["guardian:-:2"], hasNot: ["red-check:alpha:0"],
  },
  {
    name: "the round cap at the green turn: agent_failed, the fix passes", status: "completed",
    cfg: (c) => { c.workflows.hybrid.guardian.maxRoundsPerTurn = 1; },
    script: { "implement:alpha:0": (n) => (n === 0 ? IMPLEMENTED : asksQ(true)) }, has: ["guardian:-:1", "verify:alpha:1", "fix:alpha:1"],
  },
  {
    name: "an S3 ruling asks the owner, Yes continues", status: "completed",
    script: { "implement:alpha:0": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED), "guardian:-:1": guardianSays({ shiftTier: 3, flags: S3_FLAGS }) },
    has: ["checkpoint sdlc-shift-q1", "evidence guardian:1"],
  },
  {
    // M6.22: consulted only after the slices, by the queue consult of the phase adjust, which the guardian answers here
    name: "non-blocking questions of a turn and a review are queued, consulted after the slices (phase adjust)", status: "completed",
    script: { "implement:alpha:0": (n) => (n === 0 ? asksQ(false) : IMPLEMENTED), "pre_review:alpha:0:1": ok({ verdict: "pass", findings: [], questions: [{ id: "r", blocking: false, kind: "gap", question: "Why?", evidence: "", proposedDefault: "as is" }] }) },
    policy: queueAnswer(["q2"]),
    has: ["phase adjust", "guardian:-:1", "evidence guardian:queue:1"],
    then: (t) => {
      assert.deepEqual(t.run.ledger.map((e) => [e.qid, e.route, e.decision, e.decidedBy, e.consult]), [["q1", "guardian", "backlog", "guardian", 1], ["q2", "guardian", "moot", "guardian", 1]]);
      assert.deepEqual(t.run.queue, []);
      assert.deepEqual(t.result.warnings, []);
      assert.deepEqual(t.run.ledgerEvents, []);
    },
  },
  // the fix turn, the owner route's scope, the scope delta (M6.21b)
  {
    name: "the fix turn asks, the guardian answers on the fix handle", status: "completed",
    script: { "check:alpha:0": shell(1, "FAIL: assertion\n"), "fix:alpha:1": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED) }, has: ["fix:alpha:1", "guardian:-:1", "head:alpha:1"],
  },
  {
    name: "an S2 scope ruling extends alpha, whose scope gate takes the added path", status: "completed",
    script: { "implement:alpha:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED), "guardian:-:1": scopeSays(2), "status:alpha:0": withExtra("alpha"), "diff:alpha:0": extraDiff("alpha") },
    has: ["check:alpha:0", "commit-id:alpha:0"], hasNot: ["fix:alpha:1"],
  },
  {
    name: "an S3 scope ruling beyond slices.maxFiles: the owner's Yes adds nothing, the edit fails out_of_scope, the fix passes", status: "completed",
    cfg: (c) => { c.slices.maxFiles = 1; },
    script: { "implement:alpha:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED), "guardian:-:1": scopeSays(2), "status:alpha:0": withExtra("alpha"), "diff:alpha:0": extraDiff("alpha") },
    has: ["checkpoint sdlc-shift-q1", "fix:alpha:1"], hasNot: ["check:alpha:0"],
  },
  // slices that do not depend on each other: waves (2B-2)
  { name: "a wave of two after a foundation: both land", status: "completed", plan: WIDE, has: ["sync:alpha:0", "runWave 0", "merge-suite:beta:0", "merge-ref:gamma:0", "remove:@integration:0"], hasNot: ["runWave 1"] },
  { name: "independent slices only, no suite", status: "completed", plan: { slices: [slice("alpha"), slice("beta")], suiteCheck: null }, has: ["runWave 0", "merge-check:beta:0"], hasNot: ["sync:alpha:0", "merge-suite:beta:0"] },
  {
    name: "a wave, critical: a second final review blocks in one branch, its fix passes there",
    status: "completed", tier: "critical", cfg: twoFinals, plan: WIDE, script: { "final2:beta:0:1": blocker("a swallowed error", "src/beta.ts") },
    has: ["final2:beta:1:1", "final2:gamma:0:1"], hasNot: ["pre_review:beta:1:1", "runWave 1"],
  },
  {
    name: "a wave: a scope ruling extends beta, which goes on in the next wave and may edit the added path", status: "completed", plan: WIDE,
    script: { "implement:beta:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED), "guardian:-:1": scopeSays(2), "status:beta:0": withExtra("beta"), "diff:beta:0": extraDiff("beta") },
    has: ["runWave 1", "carry:beta:0", "check:beta:0"], hasNot: ["fix:beta:1"],
  },
  {
    name: "a wave: the owner's No to one slice's shift: human_stop, its sibling is in the partial branch", status: "human_stop", plan: WIDE,
    script: { "implement:beta:0": asksQ(true), "guardian:-:1": guardianSays({ shiftTier: 3, flags: S3_FLAGS }), "checkpoint sdlc-shift-q1": ok({ approved: false, viewWarning: null }) },
    has: ["merge-ref:gamma:0", "partial:beta:0"], hasNot: ["runWave 1", "phase finalize"],
  },
  {
    name: "a wave: the suite is red on the merged tree: the fix lands with the next wave", status: "completed", plan: WIDE,
    script: { "merge-suite:gamma:0": shell(1, "FAIL: together\n") }, has: ["fix:gamma:1", "merge-ref:gamma:1"], hasNot: ["merge-ref:gamma:0"],
  },
  {
    name: "a wave: gamma does not merge with beta, which has landed: it begins again as its next attempt and lands with the next wave", status: "completed", plan: WIDE,
    policy: (_e, key, nth) => (key === "merge-tree:gamma:0" && nth === 0 ? CONFLICT : undefined),
    has: ["merge-ref:beta:0", "runWave 1", "start:gamma:1", "red-check:gamma:1", "merge-ref:gamma:1"], hasNot: ["merge-ref:gamma:0", "carry:gamma:0", "runWave 2"],
  },
  {
    name: "a wave: a ruling gives beta a path of gamma, which has finished: gamma begins again once beta has landed", status: "completed", plan: WIDE,
    script: {
      "implement:beta:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED),
      "guardian:-:1": guardianSays({ shiftTier: 2, flags: { ...S3_FLAGS, changesAcceptance: false, needsScope: true }, addPaths: [{ path: "src/gamma.ts", role: "file" }] }),
    },
    has: ["carry:beta:0", "merge-ref:beta:0", "runWave 2", "start:gamma:1", "red-check:gamma:1", "merge-ref:gamma:1"], hasNot: ["merge-tree:gamma:0", "carry:gamma:0", "runWave 3"],
  },
  { name: "a wave: one slice exhausts the ladder: human_stop, its sibling lands", status: "human_stop", plan: WIDE, policy: failing("check:beta"), has: ["merge-ref:gamma:0"], hasPrefix: ["partial:beta:"], hasNot: ["merge-tree:beta:0"] },
  {
    name: "a wave: questions of a review and of a turn are queued, consulted after the slices", status: "completed", plan: WIDE,
    script: { "implement:beta:0": (n) => (n === 0 ? asksQ(false) : IMPLEMENTED), "pre_review:gamma:0:1": ok({ verdict: "pass", findings: [], questions: [{ id: "r", blocking: false, kind: "gap", question: "Why?", evidence: "", proposedDefault: "as is" }] }) },
    has: ["phase adjust", "evidence guardian:queue:1"], hasNot: ["runWave 1"],
  },
  { name: "the caller's checkout changed during a wave: a warning, worktrees removed", status: "completed", plan: WIDE, script: { "caller:-:0": shell(0, `${MOVED}\n`) }, has: ["remove:beta:0", "remove:@integration:0"] },
  // finalize
  { name: "the cleanup's check is red: discarded", status: "completed", script: { "cleanup-check:alpha:0": shell(1, "FAIL\n") }, has: ["cleanup-reset:-:0"] },
  { name: "the cleanup commit fails: discarded, with a warning", status: "completed", script: { "cleanup-commit:-:0": shell(1, "", "fatal\n") }, has: ["cleanup-reset:-:0"] },
  { name: "finalizeCleanup off", status: "completed", cfg: (c) => { c.workflows.hybrid.finalizeCleanup = false; }, hasNot: ["cleanup:-:0"] },
  { name: "artifacts off, no archive", status: "completed", cfg: (c) => { c.artifacts.commit = false; c.artifacts.archiveDir = null; }, hasNot: ["write archive", "artifacts-commit:-:0"] },
  { name: "the artifacts commit fails: a warning", status: "completed", script: { "artifacts-commit:-:0": shell(1, "", "fatal\n") } },
  { name: "the caller's checkout changed: a warning, worktrees removed", status: "completed", script: { "caller:-:0": shell(0, `${MOVED}\n`) }, has: ["remove:alpha:0", "delete-branch:alpha:0"] },
  { name: "an ancestry check fails", status: "failed", script: { "ancestry:alpha:0": shell(1, "", "fatal\n") } },
  { name: "the usage cannot be read", status: "completed", script: { usage: err("USAGE", "the meter is unreadable") } },
];

describe("scripted runs of the real machine (M1.11 to M1.14)", () => {
  for (const s of SCENARIOS) {
    test(s.name, () => {
      const t = sim.runScripted(infoOf(s), s.script, s.policy);
      assert.equal(t.result.status, s.status, report(t, `status ${t.result.status}, expected ${s.status}`));
      const keys = new Set([...t.effects, ...flat(t).effects].map(sim.keyOf));
      for (const k of s.has ?? []) assert.ok(keys.has(k), report(t, `the run never asked for ${k}`));
      for (const k of s.hasPrefix ?? []) assert.ok([...keys].some((x) => x.startsWith(k)), report(t, `the run never asked for ${k}…`));
      for (const k of s.hasNot ?? []) assert.ok(!keys.has(k), report(t, `the run asked for ${k}`));
      assert.deepEqual(violations(t), [], report(t, "AC4 properties"));
      assert.deepEqual(consultViolations(flat(t)), [], report(t, "consult properties"));
      s.then?.(t);
    });
  }

  test("the corpus covers every status and every phase", () => {
    const traces = SCENARIOS.map((s) => sim.runScripted(infoOf(s), s.script, s.policy));
    assert.deepEqual(new Set(traces.map((t) => t.result.status)), new Set(["completed", "rejected", "plan_rejected", "human_stop", "failed"]));
    const phases = new Set(traces.flatMap((t) => t.effects.flatMap((e) => (e.kind === "phase" ? [e.name] : []))));
    assert.deepEqual(phases, new Set(["design", "plan", "slices", "adjust", "finalize"]));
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

/** What a generated run's language listing was answered with (null: the chaos policy failed the effect, or it never ran). */
interface Listed {
  kind: ListingKind | null;
}

const OWN = "nix flake check";
/** What the launch says of the repository's own check. */
const OWN_SUITES: readonly RunInput["suite"][] = [
  { command: OWN, head: sim.HEAD, verdict: "green" },
  { command: OWN, head: "9".repeat(40), verdict: "green" },
  { command: OWN, head: sim.HEAD, verdict: "red", output: "/l/suite.txt" },
];

const FINAL = "npm run test:all";
/** What a generated run's final check (the task's `finalCheck`, 0.6.1) answers with: green, red, or an effect that failed. */
type FinalAnswer = "green" | "red" | "failed";
const finalResult = (kind: FinalAnswer): EffectResult => {
  switch (kind) {
    case "green": return shell(0, "ok\n");
    case "red": return shell(1, "FAIL: a test that was already red\n");
    case "failed": return err("EFFECT_FAILED", "the session is gone");
  }
};

/** The plans of the generated runs: each slice depends on the one before it (serial), or on any of those before it (waves). */
type Graph = "chain" | "any";

function genRun(rng: Rng, n: number, graph: Graph = "chain"): { info: RunInfo; policy: sim.Policy; listed: Listed; asked: sim.AskLog } {
  const cfg = defaultConfig();
  for (const tier of TIERS) {
    cfg.workflows.hybrid.reviews[tier] = genGates(rng);
    cfg.workflows.hybrid.ladder[tier] = cfg.workflows.hybrid.ladder[tier].slice(0, rng.int(1, 4));
  }
  cfg.workflows.hybrid.localRetryCap = rng.int(1, 3);
  cfg.workflows.hybrid.planReviewRounds = rng.int(1, 3);
  cfg.workflows.hybrid.askRaiseToCritical = rng.chance(0.5);
  cfg.workflows.hybrid.startAtCloud = true; // the generated plans carry startAtCloud slices (M6.6)
  cfg.workflows.hybrid.finalizeCleanup = rng.chance(0.7);
  cfg.artifacts.commit = rng.chance(0.5);
  cfg.artifacts.archiveDir = rng.chance(0.6) ? "/archive" : null;
  cfg.review.chunkLines = 20;
  const tier = rng.pick(TIERS);
  // the risk signals and rules come from a stream of their own: the draws of the rest of a run stay what they were
  const risk = new Rng(SEED ^ Math.imul(n + 1, 0x85ebca6b));
  risk.chance(0.5); // the draw of the removed riskFloor rules: the later draws of this stream stay what they were
  const deps = new Rng(SEED ^ Math.imul(n + 1, 0x52dce729)); // a stream of its own, as above
  const slices: Slice[] = IDS.slice(0, graph === "chain" ? rng.int(1, 3) : 3).map((id, i, ids) =>
    slice(id, {
      dependsOn: i === 0 ? undefined : graph === "chain" ? [ids[i - 1]] : ids.slice(0, i).filter(() => deps.chance(0.5)),
      estImplLines: rng.int(5, 100),
      mechanical: rng.chance(0.3) ? true : undefined,
      startAtCloud: tier === "critical" && rng.chance(0.4) ? true : undefined,
      files: rng.chance(0.3) ? [`src/${id}.ts`, `src/${id}-more.ts`] : [`src/${id}.ts`],
    }),
  );
  const answered: TddPlan = { slices, suiteCheck: rng.chance(0.6) ? "npm test" : null };
  // which of the planned files exist already, and which plan forgets to mark its new ones, from a stream of its own, as above
  const files = new Rng(SEED ^ Math.imul(n + 1, 0x9fb21c65));
  const some = files.chance(0.3);
  const existing = slices.flatMap((s) => [...s.files, ...s.tests]).filter(() => some && files.chance(0.4));
  for (const s of slices) s.creates = s.creates?.filter((p) => !existing.includes(p));
  const forgets = { plan: files.chance(0.15), adjustment: files.chance(0.2) };
  const forgetful = (p: TddPlan): EffectResult => ok({ ...p, slices: p.slices.map(({ creates: _, ...s }) => s) });
  // the repository's own check (0.6), from a stream of its own: in half of the runs, green at the launch commit or at an earlier one, or red
  const own = new Rng(SEED ^ Math.imul(n + 1, 0x2545f491));
  const suite = own.pick([undefined, undefined, undefined, ...OWN_SUITES]);
  const plan: TddPlan = suite === undefined ? answered : { slices, suiteCheck: suite.verdict === "green" ? suite.command : null };
  // the final check (0.6.1), from a stream of its own: some runs name one in the call, and its one answer at the end comes of
  // the same stream; the policy asks it before the chaos policy, so the other draws of the run stay what they were
  const fin = new Rng(SEED ^ Math.imul(n + 1, 0x1b56c4fa));
  const finalCheck = fin.chance(0.4) ? FINAL : undefined;
  const finalKind: FinalAnswer = fin.pick(["green", "green", "red", "failed"]);
  const input = sim.baseInput({
    seed: rng.int(0, 0xffffff).toString(16).padStart(8, "0"),
    tierFloor: rng.chance(0.3) ? rng.pick(TIERS) : undefined,
    startContext: rng.chance(0.7) ? [SENTINEL] : [],
    ...(suite === undefined ? {} : { suite }),
    ...(finalCheck === undefined ? {} : { finalCheck }),
  });
  const rate = [0, 0.4, 1, 2][n % 4];
  const design = { ...sim.designOf(tier, sim.randomRiskSignals(risk)), title: nastyText(rng).slice(0, rng.int(1, 600)).trim() || "T" };
  const chaos = chaosPolicy(rng, rate);
  // the questions and the guardian (spec R7, §5.6; M6.21a) come from a stream of their own, its config too
  const qs = new Rng(SEED ^ Math.imul(n + 1, 0x27d4eb2f));
  const g = cfg.workflows.hybrid.guardian;
  g.enable = !qs.chance(0.1);
  g.maxRoundsPerTurn = qs.int(1, 2);
  g.maxConsults = qs.pick([1, 2, 3, 20]);
  g.rotateAfterSends = qs.pick([1, 2, 8]);
  g.queueMax = qs.pick([0, 1, 20]);
  // the path a scope ruling adds (M6.21b review M2), from a stream of its own: now and then of another language than the slices', so that its guides differ
  const extraRng = new Rng(SEED ^ Math.imul(n + 1, 0x85ebca6b));
  const asked = sim.emptyAskLog(extraRng.chance(0.5) ? sim.EXTRA_PATH_NIX : sim.EXTRA_PATH);
  // the phase adjust (M6.26): the guardian's queue and assess-only answers, the adjustment slice's planner and open, from a
  // stream of their own; now and then no adjustment is allowed (`guardian.adjustment` off, or the plan at maxSlices)
  const adj = new Rng(SEED ^ Math.imul(n + 1, 0x7feb352d));
  g.adjustment = !adj.chance(0.15);
  if (adj.chance(0.1)) cfg.maxSlices = slices.length;
  // a chatty run (two in five) queues many questions: several batches; its rates of failing batches and unopenable slices vary
  const chatty = g.enable && adj.chance(0.4);
  if (chatty) {
    g.queueMax = 20;
    g.maxConsults = 20;
  }
  const rates: sim.AdjustRates = { queueFailure: adj.pick([0.05, 0.3, 0.6]), unopenable: adj.pick([0.2, 0.5]), invalidPlan: sim.ADJUST_RATES.invalidPlan };
  const asking = sim.questionPolicy(qs, asked, { adjust: adj, rates, chatty });
  // the file bound a scope ruling meets (spec §5.6 Applying; M6.21b), from a stream of its own: now and then the plan's largest
  // slice is at slices.maxFiles, so that adding a path passes it
  const bound = new Rng(SEED ^ Math.imul(n + 1, 0x165667b1));
  if (bound.chance(0.5)) cfg.slices.maxFiles = Math.max(...slices.map((s) => s.files.length));
  // the language listing (spec §6, M6.19) comes from a stream of its own, and the chaos policy is asked as before: the draws of the rest of a run stay what they were
  const lang = new Rng(SEED ^ Math.imul(n + 1, 0xc2b2ae35));
  const listed: Listed = { kind: null };
  const left = new Rng(SEED ^ Math.imul(n + 1, 0x38495ab5)); // a stream of its own: what a passing review leaves behind
  const policy: sim.Policy = (e, k, nth) => {
    if (e.kind === "shell" && e.label === "languages:-:0") {
      const failed = chaos(e, k, nth);
      if (failed !== undefined) return failed;
      const answer = sim.randomLanguageListing(lang);
      listed.kind = answer.kind;
      if (!["empty", "unknown", "languages"].includes(answer.kind)) return answer.result;
      return shell(0, `${answerField(answer.result, "stdout")}${existing.map((p) => `${p}\0`).join("")}`);
    }
    // the overview gate: about one brief in six is not in the form (a correction follows; a second miss is a warning)
    if (e.kind === "agent" && e.step === "brief" && !rng.chance(0.05)) {
      const free = rng.chance(1 / 6);
      const text = nastyText(rng);
      return ok({ overview: free ? text : overviewOf({ Architecture: `x\n${text.replaceAll("`", "'").slice(0, 900)}` }) });
    }
    if (e.kind === "shell" && /^(fix-)?diff:/.test(e.label)) {
      const id = e.label.split(":")[1];
      // a worker whose scope question was ruled on edits the added path (M6.21b): its slice's scope gate decides
      const extra = asked.touched.includes(id) ? fileDiff(asked.extra, 3) : "";
      const diff = fileDiff(`src/${id}.ts`, rng.int(3, 60)) + extra + fileDiff(`test/${id}.test.ts`, rng.int(3, 60));
      return shell(0, e.label.startsWith("diff:") ? sim.staged(diff) : diff); // v0.2.1: the gates' read prints the reviewed tree first
    }
    if (e.kind === "shell" && e.label.startsWith("status:") && asked.touched.includes(e.label.split(":")[1])) {
      const id = e.label.split(":")[1];
      return chaos(e, k, nth) ?? shell(0, [`src/${id}.ts`, asked.extra, `test/${id}.test.ts`].map((p) => `?? ${p}\u0000`).join(""));
    }
    if (e.kind === "shell" && e.label === "final-check:-:0") return finalResult(finalKind);
    const other = chaos(e, k, nth) ?? asking(e, k, nth);
    if (k === "plan:-:0" && forgets.plan) return other ?? forgetful(answered);
    if (k === "plan:-:adj" && forgets.adjustment && other?.ok === true) return forgetful(other.value as TddPlan);
    if (other !== undefined || e.kind !== "agent") return other;
    if (/^plan:-:\d+$/.test(e.label)) return ok(structuredClone(answered));
    if (!(GATE_STEPS as readonly string[]).includes(e.step)) return undefined;
    return left.chance(0.3) ? ok(sim.leavingReview(left, `src/${e.label.split(":")[1]}.ts`)) : undefined;
  };
  return { info: { input, cfg, design, plan }, policy, listed, asked };
}

const RUNS = 1000;
const SEED = 0x5d1c14a;
/** Run n's own generator: a run's content does not depend on the runs before it. */
const runRng = (n: number): Rng => new Rng(SEED ^ Math.imul(n + 1, 0x9e3779b1));

const RANK: Record<Tier, number> = { low: 0, standard: 1, critical: 2 };
const rank = (t: Tier | undefined): number => (t === undefined ? 0 : RANK[t]);
/** The tier the design phase must decide on: the larger of the proposal and the owner's floor (spec §5.1, AC-11); risk signals do not count. */
const expectedTier = (t: Trace): Tier => TIERS[Math.max(rank(t.info.design.tier), rank(t.info.input.tierFloor))];

/** The languages the listing's answer gives (spec §6): the tracked files' languages when git exited 0, else none. Written
 * apart from the machine's own reading of the answer (the cap's exit 125 is a non-zero exit too). */
function listedLanguages(t: Trace): string[] {
  const answer = t.steps.find((s) => s.effect.kind === "shell" && s.effect.label === "languages:-:0")?.result;
  if (answer === undefined || !answer.ok) return [];
  const v: unknown = answer.value;
  if (typeof v !== "object" || v === null || !("exitCode" in v) || v.exitCode !== 0 || !("stdout" in v) || typeof v.stdout !== "string") return [];
  return repoLanguages(lsFiles(v.stdout), t.info.cfg);
}

/** The steps of a slice's own agents (spec §6, M6.20): the label's second part is the slice's id (`<step or gate>:<id>:<attempt>…`). */
const SLICE_STEPS: readonly string[] = ["implement", "fix", "pre_review", "final_review", "audit"];

/** The guides of every agent effect (spec §6, M6.19, M6.20, M6.21b): design, plan and plan review: the run's languages' for their
 * step; cleanup: those of the files and tests of the plan the run ends with (the slices as `scopeModel` extends them); a slice's
 * agent: a send on a session that was created before carries its create's guides (rev 6.17 N3: the adapter refuses others), any
 * other (a handle's first send, a gate) those of the slice's files and tests as the run holds them at that effect (`scopeModel`);
 * every other step none. */
function guideViolations(t: Trace): string[] {
  const out: string[] = [];
  const { cfg, plan } = t.info;
  const langs = listedLanguages(t);
  const scoped = (id: string, upto: number): string[] => {
    const s = scopeModel(t, id, upto)?.slice ?? plan.slices.find((x) => x.id === id);
    return s === undefined ? [] : [...s.files, ...s.tests];
  };
  const cleanup = pathLanguages(plan.slices.flatMap((s) => scoped(s.id, Infinity)), cfg);
  const created = new Map<string, string[]>();
  t.effects.forEach((e, i) => {
    if (e.kind !== "agent") return;
    const known = e.session === null ? undefined : created.get(e.session);
    const want = e.step === "design" || e.step === "plan" || e.step === "plan_review" ? guidesFor(e.step, langs, cfg)
      : e.step === "cleanup" ? guidesFor("cleanup", cleanup, cfg)
      : SLICE_STEPS.includes(e.step) ? known ?? guidesFor(e.step, pathLanguages(scoped(e.label.split(":")[1], i), cfg), cfg) : [];
    if (JSON.stringify(e.guides) !== JSON.stringify(want)) out.push(`${e.label} (#${i}) carries ${JSON.stringify(e.guides)}, not ${JSON.stringify(want)}`);
    if (e.session !== null && known === undefined && SLICE_STEPS.includes(e.step)) created.set(e.session, e.guides);
  });
  return out;
}

/** What a resume relies on (0.5, amendment A8): pew keeps an owner's answer by the checkpoint's name, so a name twice in a run could
 * give the second question the first one's; and it keeps no turn that failed, so a session that went on after one could not be
 * brought back. */
function resumeViolations(t: Trace): string[] {
  const out: string[] = [];
  const names = new Set<string>();
  const failed = new Set<string>();
  t.steps.forEach(({ effect: e, result }, i) => {
    if (e.kind === "checkpoint" && (names.has(e.name) || !names.add(e.name))) out.push(`#${i} the checkpoint ${e.name} is asked twice`);
    if (e.kind !== "agent" || e.session === null) return;
    if (failed.has(e.session)) out.push(`#${i} ${e.label} goes on in ${e.session} after a failed send`);
    if (!result.ok) failed.add(e.session);
  });
  return out;
}

/** The repository's own check, run at launch (0.6): green at the launch commit, the run has no baseline; red, the run warns, and runs the
 * command only as the check of a slice. Whatever the planner answered, an accepted plan has the launch's command, or none after a red one. */
function suiteViolations(t: Trace): string[] {
  const suite = t.info.input.suite;
  if (suite === undefined) return [];
  const out: string[] = [];
  const shells = t.effects.flatMap((e) => (e.kind === "shell" ? [e] : []));
  const want = suite.verdict === "green" ? suite.command : null;
  if (t.run.plan !== null && t.run.plan.suiteCheck !== want) out.push(`the plan's suite check is ${t.run.plan.suiteCheck}, not ${want}`);
  if (suite.verdict === "green" && suite.head === sim.HEAD && shells.some((e) => e.label.startsWith("baseline:"))) out.push("a baseline after a green check of the launch commit");
  if (suite.verdict === "red") {
    if (!t.result.warnings.some((w) => w.includes(suite.command))) out.push("no warning about the red check");
    if (!t.info.plan.slices.some((s) => s.check === suite.command) && shells.some((e) => e.bare === suite.command)) out.push("the red check is run");
  }
  return out;
}

/** The final check step of a run (0.6.1), if the run asked for one. */
const finalCheckStep = (t: Trace): sim.Step | undefined =>
  t.steps.find((s) => s.effect.kind === "shell" && s.effect.label === "final-check:-:0");

/** What became of a generated run's final check (0.6.1): `none`: its call names no final check and the run asked none;
 * `unasked`: the call names one, but the run never got as far as it; else the check's own verdict, from its answer alone. */
function finalKindOf(t: Trace): "none" | "unasked" | "green" | "red" | "failed" {
  const s = finalCheckStep(t);
  if (s === undefined) return t.info.input.finalCheck === undefined ? "none" : "unasked";
  if (!s.result.ok) return "failed";
  const v: unknown = s.result.value;
  return typeof v === "object" && v !== null && "exitCode" in v && v.exitCode === 0 ? "green" : "red";
}

/** Every send on one session carries the metadata of its create (the adapter's rule, `handleFor`: label, model, step, retries,
 * guides and worktree are the create config, and another on a later send is `INVALID_METADATA`, which fails the run; spec §6,
 * rev 6.17 N3; M6.21b review M2). */
function sessionViolations(t: Trace): string[] {
  const out: string[] = [];
  const first = new Map<string, string>();
  t.effects.forEach((e, i) => {
    if (e.kind !== "agent" || e.session === null) return;
    const meta = JSON.stringify([e.label, e.step, e.model, e.retries, e.guides, e.worktree]);
    const created = first.get(e.session);
    if (created === undefined) first.set(e.session, meta);
    else if (created !== meta) out.push(`#${i} ${e.label} on ${e.session} carries ${meta}, its create's ${created}`);
  });
  return out;
}

/** The tier of the design phase (AC18, spec §5.1, §8) in a trace: the design was kept as evidence, so the run has decided its tier.
 * C1 asks about it (the end of its prompt), the brief prompt names it, C2 is asked after an approved C1 iff `raiseOffered`,
 * and the result carries it, or critical once C2 was approved. */
function tierViolations(t: Trace): string[] {
  if (!t.effects.some((e) => e.kind === "evidence" && e.label === "design")) return [];
  const out: string[] = [];
  const want = expectedTier(t);
  const brief = t.effects.find((e) => e.kind === "agent" && e.step === "brief");
  if (brief?.kind === "agent" && !brief.prompt.split("\n\n").some((x) => x.startsWith(`Tier: ${want}, because`))) out.push(`the brief prompt does not name the tier ${want}`);
  const c1 = t.steps.findIndex((s) => s.effect.kind === "checkpoint" && s.effect.name === "sdlc-approve-design");
  let raised = false;
  if (c1 !== -1) {
    const e = t.steps[c1].effect;
    const seen = e.kind === "checkpoint" ? / at tier (low|standard|critical)\? Overview: \S+$/.exec(e.prompt)?.[1] : undefined;
    if (seen !== want) out.push(`C1 asks about tier ${seen}, not ${want}`);
    const r = t.steps[c1].result;
    const approved = r.ok && typeof r.value === "object" && r.value !== null && "approved" in r.value && r.value.approved === true;
    const next = t.steps[c1 + 1]?.effect;
    const asked = next?.kind === "checkpoint" && next.name === "sdlc-raise-critical";
    if (approved && asked !== raiseOffered(t.info.cfg, want)) out.push(`C2 ${asked ? "asked" : "not asked"} at tier ${want} (askRaiseToCritical ${t.info.cfg.workflows.hybrid.askRaiseToCritical})`);
    if (!approved && asked) out.push("C2 asked after a C1 that was not approved");
    if (asked) {
      const r2 = t.steps[c1 + 1].result;
      raised = r2.ok && typeof r2.value === "object" && r2.value !== null && "approved" in r2.value && r2.value.approved === true;
    }
  }
  const tier = raised ? "critical" : want;
  if (t.result.tier !== tier) out.push(`the result's tier is ${t.result.tier}, not ${tier}`);
  return out;
}

// ---- the consult in the slices phase (spec R7, §5.6, AC15; M6.21a) ----

type AgentEffect = Extract<Effect, { kind: "agent" }>;
const ANSWER_HEAD = "Answers to your questions:";
const isGuardianAgent = (e: Effect): e is AgentEffect => e.kind === "agent" && e.step === "guardian";
/** A worker's turn: the red or the green turn (step implement), or the fix turn (M6.21b), and the answers sent to them. */
const isWorkerAgent = (e: Effect): e is AgentEffect => e.kind === "agent" && (e.step === "implement" || e.step === "fix");
const isAnswerSend = (e: Effect): e is AgentEffect => isWorkerAgent(e) && e.prompt.startsWith(ANSWER_HEAD);
const isResume = (e: Effect): e is AgentEffect => isWorkerAgent(e) && e.prompt.includes("\nAn earlier session of this attempt asked these questions");
const isLedgerPair = (e: Effect | undefined): boolean =>
  e?.kind === "writeFiles" && e.target === "launch" && e.worktree === null && Object.keys(e.files).sort().join() === "ledger.json,ledger.md";
/** An effect of a consult between its guardian send and its end: another send, a launch write, a shift checkpoint, its evidence. */
const inConsult = (e: Effect): boolean =>
  isGuardianAgent(e) || (e.kind === "writeFiles" && e.target === "launch") || (e.kind === "checkpoint" && e.name.startsWith("sdlc-shift-")) ||
  (e.kind === "evidence" && e.label.startsWith("guardian:"));
/** The result of an implement turn asks a blocking question. */
const asksBlocking = (r: EffectResult): boolean => {
  if (!r.ok || typeof r.value !== "object" || r.value === null || !("questions" in r.value) || !Array.isArray(r.value.questions)) return false;
  return r.value.questions.some((q: unknown) => typeof q === "object" && q !== null && "blocking" in q && q.blocking === true);
};
/** The worker results (of `step`: implement, fix, or either) with a blocking question that no consult followed: the round cap
 * (the guardian on). */
function roundCaps(t: Trace, step: "implement" | "fix" | null = null): number {
  if (!t.info.cfg.workflows.hybrid.guardian.enable) return 0;
  return t.steps.filter((s, i) => {
    const next = t.steps[i + 1]?.effect;
    return isWorkerAgent(s.effect) && (step === null || s.effect.step === step) && asksBlocking(s.result) && next !== undefined && !isGuardianAgent(next) && !isLedgerPair(next);
  }).length;
}
const qNumber = (qid: string): number => Number(qid.slice(1));

/** One question a worker asked in a run, with the source the machine must record for it. */
interface Asked {
  q: Question;
  source: LedgerSource;
  /** The question is asked of the guardian (an implement turn's, blocking or of kind scope), else queued. */
  blocking: boolean;
}
/** Every question of every result the machine heard (spec R7, §5.6): a red, green, fix or answer result of a worker turn (the
 * answer's result is its turn's), and every chunk of every review gate. Written apart from the machine: the turn from the
 * trace (red until the attempt's red check ran; a fix agent's is the fix turn; an answer names its turn), the gate and the
 * chunk from the label. */
function askedIn(t: Trace): Asked[] {
  const out: Asked[] = [];
  const checked = new Set<string>(); // `<slice>:<attempt>` whose red check ran
  for (const s of t.steps) {
    const e = s.effect;
    if (e.kind === "shell" && e.label.startsWith("red-check:")) checked.add(e.label.slice("red-check:".length));
    if (e.kind !== "agent" || !s.result.ok) continue;
    const [gate, sliceId, a, chunk] = e.label.split(":");
    if (e.step === "fix") {
      const report = implValue(s.result.value);
      if (report === null) continue;
      const source: LedgerSource = { step: "fix", sliceId, attempt: Number(a), turn: "fix", gate: null, chunk: null };
      for (const q of report.questions) out.push({ q, source, blocking: q.blocking || q.kind === "scope" });
    } else if (e.step === "implement") {
      const report = implValue(s.result.value);
      if (report === null) continue;
      const named = /\nContinue the (red|green) turn and answer in the same format\.$/.exec(e.prompt)?.[1];
      const turn = isAnswerSend(e) ? (named === "red" || named === "green" ? named : null) : checked.has(`${sliceId}:${a}`) ? "green" : "red";
      const source: LedgerSource = { step: "implement", sliceId, attempt: Number(a), turn, gate: null, chunk: null };
      for (const q of report.questions) out.push({ q, source, blocking: q.blocking || q.kind === "scope" });
    } else if ((GATE_STEPS as readonly string[]).includes(e.step)) {
      const review = reviewValue(s.result.value);
      if (review === null) continue;
      const source: LedgerSource = { step: e.step as LedgerSource["step"], sliceId, attempt: Number(a), turn: null, gate, chunk: Number(chunk) };
      for (const q of review.questions) out.push({ q, source, blocking: false });
    }
  }
  return out;
}

/** The names the queue-full warnings give (`<ref> (<slice>, attempt <a>)`), one per question dropped. */
const droppedNames = (warnings: readonly string[]): string[] =>
  warnings.flatMap((w) => (w.startsWith("guardian queue full ") ? [...w.slice(w.indexOf(" not queued: ")).matchAll(/([^\s,]+ \([^,()]+, attempt [0-9]+\))/g)].map((m) => m[1]) : []));
const twin = (sliceId: string, text: string): string => `${sliceId}\n${oneLine(text)}`;

/** Question conservation (spec R7, §5.6; M6.21a review M1), the guardian on: every question asked ends in the ledger exactly
 * once, with its source, or is named in a queue-full warning. A blocking one is its own entry (`blocking: true`, the question
 * as asked, its one source); a non-blocking one is in exactly one queued entry with its text in its slice whose sources hold
 * its source (merged into a twin), or dropped by name. Nothing is invented: every blocking entry is one asked question, every
 * source of a queued entry is a source that asked its text, no source is listed twice, every dropped name is one asked
 * question, and every queued, unassessed entry is in `run.queue` once until the queue consult of the phase adjust takes every
 * queued id out (M6.22), and then in it no more. */
function questionViolations(t: Trace): string[] {
  const g = t.info.cfg.workflows.hybrid.guardian;
  if (!g.enable) return [];
  const out: string[] = [];
  const { ledger, queue, warnings } = t.run;
  // a queued entry leaves the queue at the queue consult (phase adjust), or, asked inside the adjustment slice (opened after
  // phase adjust), at the assess-only consult: the first queue-schema send after that slice's open (M6.23)
  const adjustAt = t.effects.findIndex((e) => e.kind === "phase" && e.name === "adjust");
  const consultedFor = (sliceId: string): boolean => {
    const open = t.effects.findIndex((e) => e.kind === "openWorktree" && e.worktree === `slice-${sliceId}`);
    // the queue consult's first send takes the queue (a `phase adjust` that failed sent none; M6.26)
    if (adjustAt === -1 || open < adjustAt) return t.effects.some((e, i) => i > adjustAt && adjustAt !== -1 && isGuardianAgent(e) && e.schema === "queueRuling");
    return t.effects.some((e, i) => i > open && isGuardianAgent(e) && e.schema === "queueRuling");
  };
  const asked = askedIn(t);
  const used = new Set<string>();
  const names = droppedNames(warnings);
  const where = (x: Asked): string => `${x.q.id} (${x.source.sliceId}, attempt ${x.source.attempt}, ${x.source.turn ?? `${x.source.gate}#${x.source.chunk}`})`;
  for (const x of asked) {
    if (x.blocking) {
      const e = ledger.find((y) => !used.has(y.qid) && y.question.blocking && isDeepStrictEqual(y.question, { ...x.q, blocking: true }) && isDeepStrictEqual(y.sources, [x.source]));
      if (e === undefined) out.push(`blocking ${where(x)} has no ledger entry of its own`);
      else used.add(e.qid);
      continue;
    }
    const holding = ledger.filter((y) => !y.question.blocking && twin(y.sources[0].sliceId, y.question.question) === twin(x.source.sliceId, x.q.question) && y.sources.some((s) => isDeepStrictEqual(s, x.source)));
    if (holding.length > 1) out.push(`non-blocking ${where(x)} is in ${holding.map((y) => y.qid).join(", ")}`);
    if (holding.length > 0) continue;
    const k = names.indexOf(`${x.q.id} (${x.source.sliceId}, attempt ${x.source.attempt})`);
    if (k === -1) out.push(`non-blocking ${where(x)} is neither queued nor dropped by name`);
    else names.splice(k, 1);
  }
  for (const e of ledger) {
    if (e.question.blocking) {
      if (!used.has(e.qid)) out.push(`${e.qid} is a blocking entry no worker asked`);
      continue;
    }
    e.sources.forEach((s, i) => {
      if (e.sources.findIndex((o) => isDeepStrictEqual(o, s)) !== i) out.push(`${e.qid} lists a source twice`);
      if (!asked.some((x) => !x.blocking && isDeepStrictEqual(x.source, s) && twin(x.source.sliceId, x.q.question) === twin(e.sources[0].sliceId, e.question.question))) {
        out.push(`${e.qid} has a source no worker asked it from`);
      }
    });
    const consulted = consultedFor(e.sources[0].sliceId);
    if (e.route === "queue" && e.decision === "unassessed" && queue.filter((q) => q === e.qid).length !== (consulted ? 0 : 1)) {
      out.push(consulted ? `queued ${e.qid} is still in the queue after the queue consult` : `queued ${e.qid} is not in the queue once`);
    }
  }
  if (names.length > 0) out.push(`dropped by name, never asked: ${names.join(", ")}`);
  return out;
}

/** The rounds of a turn (spec R7): at most `guardian.maxRoundsPerTurn` answers per turn of an attempt, each an answer send, or in a
 * wave a new session that is told them. */
function roundViolations(t: Trace): string[] {
  const max = t.info.cfg.workflows.hybrid.guardian.maxRoundsPerTurn;
  const per = new Map<string, number>();
  const checked = new Set<string>();
  for (const e of t.effects) {
    if (e.kind === "shell" && e.label.startsWith("red-check:")) checked.add(e.label.slice("red-check:".length));
    if (!isAnswerSend(e) && !isResume(e)) continue;
    const turn = /Continue the (\S+) turn/.exec(e.prompt)?.[1] ?? (e.step === "fix" ? "fix" : checked.has(e.label.slice("implement:".length)) ? "green" : "red");
    const k = `${e.label} ${turn}`;
    per.set(k, (per.get(k) ?? 0) + 1);
  }
  return [...per].filter(([, n]) => n > max).map(([k, n]) => `${n} answer sends at ${k} with maxRoundsPerTurn ${max}`);
}

/** The consult properties of one run (spec R7, §5.6, AC15), read from the trace and the facts it ended with. */
function consultViolations(t: Trace): string[] {
  const out: string[] = [];
  const g = t.info.cfg.workflows.hybrid.guardian;
  const { effects, steps, run, result } = t;
  const sends = effects.filter(isGuardianAgent);
  if (!g.enable && (sends.length > 0 || effects.some(isAnswerSend) || run.ledger.length > 0 || run.queue.length > 0 || run.questions !== 0)) {
    out.push("the guardian is off, yet a question was kept, consulted or answered");
  }
  // the guardian off: one warning per run at most; on: none
  const offWarnings = result.warnings.filter((w) => w.startsWith("guardian off: ")).length;
  if (offWarnings > (g.enable ? 0 : 1)) out.push(`${offWarnings} guardian-off warnings with the guardian ${g.enable ? "on" : "off"}`);
  // a code no retry can mend fails the run (spec §5.6 Guardian failure)
  if (/^guardian: (RESUME_STATE|UNKNOWN_MODEL|INVALID_METADATA): /.test(result.message) && result.status !== "failed") out.push(`a fatal guardian code ended ${result.status}`);
  for (const e of sends) {
    const gen = /^guardian:-:([1-9][0-9]*)$/.exec(e.label)?.[1];
    if (e.worktree !== null) out.push(`${e.label} runs in ${e.worktree}`);
    if (gen === undefined) out.push(`${e.label} is no guardian label`);
    else if (e.session !== (g.rotateAfterSends === 1 ? null : `guardian-g${gen}`)) out.push(`${e.label} on the handle ${e.session}`);
  }
  // every send counted; a blocking consult's first send never above the limit, its retry at most one above (M4); the queue
  // and the assess-only consult's sends (schema queueRuling, after phase adjust) are counted and never limited (spec §5.6 (b),
  // M6.22): at most two per batch each. A blocking consult's sends are the slices' (the adjustment slice's after phase adjust
  // too, M6.23): the schema tells them apart, never the position.
  if (run.guardian.consults !== sends.length) out.push(`${sends.length} guardian sends, ${run.guardian.consults} counted`);
  const blocking = sends.filter((e) => e.schema !== "queueRuling");
  if (blocking.length > g.maxConsults + 1) out.push(`${blocking.length} guardian sends with maxConsults ${g.maxConsults}`);
  const adjustAt = effects.findIndex((e) => e.kind === "phase" && e.name === "adjust");
  const adjustmentOpen = adjustAt === -1 ? -1 : effects.findIndex((e, i) => i > adjustAt && e.kind === "openWorktree");
  const queued = effects.flatMap((e, i) => (isGuardianAgent(e) && e.schema === "queueRuling" ? [i] : []));
  if (queued.some((i) => adjustAt === -1 || i < adjustAt)) out.push("a queue-schema guardian send before phase adjust");
  for (const [name, n] of [["queue", queued.filter((i) => adjustmentOpen === -1 || i < adjustmentOpen).length], ["assess-only", queued.filter((i) => adjustmentOpen !== -1 && i > adjustmentOpen).length]] as const) {
    if (n > 2 * Math.ceil(g.queueMax / QUEUE_BATCH_MAX)) out.push(`${n} ${name} consult sends with queueMax ${g.queueMax}`);
  }
  // the assess-only consult follows the adjustment slice's last commit: a queue-schema send inside its attempts (or in a slice that
  // never committed) is no consult's (M6.23 review L4)
  const opened = adjustmentOpen === -1 ? null : effects[adjustmentOpen];
  const slicePrefix = opened?.kind === "openWorktree" ? `commit-id:${opened.worktree.replace(/^slice-/, "")}:` : null;
  const commitAt = slicePrefix === null ? -1 : effects.findLastIndex((e) => e.kind === "shell" && e.label.startsWith(slicePrefix));
  const assessFrom = commitAt === -1 ? Infinity : commitAt;
  if (adjustmentOpen !== -1 && queued.some((i) => i > adjustmentOpen && i < assessFrom)) {
    out.push("a queue-schema guardian send inside the adjustment slice's attempts (not after its commit)");
  }
  const limit = /^guardian consult limit ([0-9]+) reached \(([0-9]+) guardian consults this run\)/.exec(result.message);
  if (limit !== null && (Number(limit[1]) !== g.maxConsults || Number(limit[2]) !== sends.length)) out.push(`the limit message names ${limit[1]} and ${limit[2]}`);
  // every issued id has exactly one entry; the queue holds queued entries only, in ledger order
  const ids = run.ledger.map((e) => e.qid).sort((a, b) => qNumber(a) - qNumber(b));
  if (JSON.stringify(ids) !== JSON.stringify(Array.from({ length: run.questions }, (_, i) => `q${i + 1}`))) out.push(`ledger ids ${ids.join(",")} for ${run.questions} issued`);
  for (const qid of run.queue) {
    const e = run.ledger.find((x) => x.qid === qid);
    if (e === undefined || e.route !== "queue" || e.decision !== "unassessed") out.push(`queued ${qid} is no queued ledger entry`);
  }
  effects.forEach((e, i) => {
    // a guardian result is written before the consult ends
    if (isGuardianAgent(e)) {
      let j = i + 1;
      let written = false;
      for (; j < effects.length && inConsult(effects[j]) && !isGuardianAgent(effects[j]); j++) written ||= isLedgerPair(effects[j]);
      if (!written) out.push(`#${i} ${e.label}: no ledger write before #${j}`);
    }
    // an answer: directly after the consult's evidence, on the asking turn's handle (red, green: `<id>-a<a>`; fix: `<id>-f<a>`),
    // naming its turn
    if (isAnswerSend(e)) {
      const prev = effects[i - 1];
      const [, id, a] = e.label.split(":");
      const fix = e.step === "fix";
      if (prev?.kind !== "evidence" || !/^guardian:[0-9]+$/.test(prev.label)) out.push(`#${i} the answer does not follow a consult's evidence`);
      if (e.session !== `${id}-${fix ? "f" : "a"}${a}` || e.worktree !== `slice-${id}`) out.push(`#${i} the answer on ${e.session} in ${e.worktree}`);
      if (!(fix ? /\nContinue the fix turn and answer in the same format\.$/ : /\nContinue the (red|green) turn and answer in the same format\.$/).test(e.prompt)) {
        out.push(`#${i} the answer names no turn of its ${e.step} handle`);
      }
    }
  });
  // a turn that asks a blocking question runs no red check and no gate for that result
  if (g.enable) {
    steps.forEach((s, i) => {
      const next = steps[i + 1]?.effect;
      if (isWorkerAgent(s.effect) && asksBlocking(s.result) && next?.kind === "shell" && /^(red-check|head):/.test(next.label)) {
        out.push(`#${i + 1} ${next.label} after a blocking question`);
      }
    });
  }
  // the consult's stop is the ordinary human_stop: the partial branch iff a slice was accepted (and git made it)
  if (/^guardian( consult limit |: [A-Z_]+: ).*still blocking$/.test(result.message)) {
    if (result.status !== "human_stop") out.push(`a consult stop ended ${result.status}`);
    const partial = effects.some((e) => e.kind === "shell" && e.label.startsWith("partial:"));
    if (partial !== run.slices.length > 0) out.push(`a consult stop with ${run.slices.length} accepted slices ${partial ? "made" : "made no"} partial branch`);
  }
  out.push(...questionViolations(t), ...roundViolations(t), ...scopeViolations(t));
  return out;
}

/** The paths of a `git status --porcelain -z` listing of untracked and changed files (no renames in these runs). */
const statusPaths = (stdout: string): string[] => stdout.split("\u0000").filter((x) => x !== "").map((x) => x.slice(3));

/** The scope of slice `id` that the run holds before effect `upto` (spec §5.6 Applying, H3), written apart from the machine:
 * the slice of the approved plan (its `plan` evidence), extended in ledger order by the rulings of every consult whose answer
 * was sent before `upto` (the answer follows the consult's evidence `guardian:<n>`, whose entries carry `consult: n`): a
 * ruling's added paths that the slice does not hold yet, all of them iff the slice's files stay within slices.maxFiles
 * (× mechanicalFactor for a mechanical slice; test paths do not count), else none. Also the delta each such entry should
 * carry. A slice of a wave gets no answer send, it goes on in the next wave: its consult counts from its evidence on, when
 * nothing in it was refused. Null when the run approved no plan. */
function scopeModel(t: Trace, id: string, upto: number): { slice: Slice; deltas: Map<string, ScopePath[]> } | null {
  const evidence = t.effects.find((e) => e.kind === "evidence" && e.label === "plan");
  if (evidence?.kind !== "evidence") return null;
  // the evidence is `# Plan`, the plan's JSON, then `## Check commands` (phase-plan.ts)
  const json = evidence.content.slice("# Plan\n\n".length, evidence.content.indexOf("\n\n## Check commands"));
  // the adjustment slice (M6.23): the planner's slice, in the evidence `plan:adjust` (`{adjustment, plan, …}`)
  const adjusted = t.effects.find((e) => e.kind === "evidence" && e.label === "plan:adjust");
  const adjustment = adjusted?.kind === "evidence" ? (JSON.parse(adjusted.content) as { plan: TddPlan }).plan.slices : [];
  const approved = [...(JSON.parse(json) as TddPlan).slices, ...adjustment].find((s) => s.id === id);
  if (approved === undefined) return null;
  const answered = new Set<number>();
  const taken = (n: number): boolean => t.run.ledger.every((e) => e.consult !== n || e.decision === "answered" || e.decision === "approved");
  let branched = false; // the slice has begun in a wave
  t.effects.forEach((e, i) => {
    if (e.kind === "shell" && e.label.startsWith(`start:${id}:`)) branched = true;
    const n = e.kind === "evidence" ? /^guardian:([0-9]+)$/.exec(e.label)?.[1] : undefined;
    if (n !== undefined && i + 1 < upto && (isAnswerSend(t.effects[i + 1]) || (branched && taken(Number(n))))) answered.add(Number(n));
  });
  const { maxFiles, mechanicalFactor } = t.info.cfg.slices;
  const limit = approved.mechanical === true ? maxFiles * mechanicalFactor : maxFiles;
  const slice: Slice = { ...approved, files: [...approved.files], tests: [...approved.tests] };
  const deltas = new Map<string, ScopePath[]>();
  for (const e of t.run.ledger) {
    if (e.consult === null || !answered.has(e.consult) || e.sources[0].sliceId !== id || e.ruling === null) continue;
    const adds = e.ruling.addPaths.filter((p) => !slice.files.includes(p.path) && !slice.tests.includes(p.path));
    const fits = adds.length > 0 && slice.files.length + adds.filter((p) => p.role === "file").length <= limit;
    deltas.set(e.qid, fits ? adds : []);
    if (!fits) continue;
    for (const p of adds) (p.role === "file" ? slice.files : slice.tests).push(p.path);
  }
  return { slice, deltas };
}

/** Scope (spec §5.6 Applying, H3; M6.21b): the plan the run ends with holds every slice as `scopeModel` extends it, each
 * answered entry's `scopeDelta` is the delta applied, and a status read whose listing names a path outside the slice's
 * scope at that point fails the attempt (its next effect is no `check:`), one within it goes on to the check. */
function scopeViolations(t: Trace): string[] {
  const out: string[] = [];
  const plan = t.run.plan;
  for (const s of plan?.slices ?? []) {
    const m = scopeModel(t, s.id, Infinity);
    if (m === null) continue;
    if (JSON.stringify(s) !== JSON.stringify(m.slice)) out.push(`the plan's slice ${s.id} is ${JSON.stringify([s.files, s.tests])}, not ${JSON.stringify([m.slice.files, m.slice.tests])}`);
    for (const [qid, delta] of m.deltas) {
      const e = t.run.ledger.find((x) => x.qid === qid);
      if (!isDeepStrictEqual(e?.scopeDelta, delta)) out.push(`${qid}'s scopeDelta ${JSON.stringify(e?.scopeDelta)} is not the applied ${JSON.stringify(delta)}`);
    }
  }
  t.steps.forEach((s, i) => {
    const e = s.effect;
    if (e.kind !== "shell" || !e.label.startsWith("status:") || !s.result.ok) return;
    const out0 = s.result.value as { exitCode: number | null; stdout: string };
    if (out0.exitCode !== 0 || out0.stdout === "") return;
    const [, id, a] = e.label.split(":");
    const m = scopeModel(t, id, i);
    if (m === null) return;
    const outside = statusPaths(out0.stdout).filter((p) => !m.slice.files.includes(p) && !m.slice.tests.includes(p));
    const next = t.effects[i + 1];
    const checked = next?.kind === "shell" && next.label === `check:${id}:${a}`;
    if (outside.length > 0 && checked) out.push(`#${i} ${e.label} lists ${outside.join(", ")} outside the scope, yet the check follows`);
    if (outside.length === 0 && !checked) out.push(`#${i} ${e.label} lists only paths of the scope, yet no check follows`);
  });
  return out;
}

/** Coverage minimums of the M6.21b paths over the generated runs: about half of what the seeded runs reach (measured
 * 2026-12-19: ruled 18, answered 16, capped 2, queued 8; guardian 7, owner 15, beyond 6, taken 16, refused 4). */
const FIX_MIN = { ruled: 9, answered: 8, capped: 1, queued: 4 };
const SCOPE_MIN = { guardian: 3, owner: 7, beyond: 3, taken: 8, refused: 2 };
/** Coverage minimums of the guides over the generated runs (M6.21b review M2; measured 2026-12-19 over the 470 runs with a .nix extra path: 13 handles extended, 8 by the owner). */
const SESSION_MIN = { extended: 6, owner: 4 };
/** Coverage minimums of the phase adjust and the consult count over the generated runs (M6.26): about half of what the seeded
 * runs reach (measured 2026-12-20: adjust 152, ruled 130, batches 25, retried 37, failedTwice 13, laterFailed 1, fatal 10, yes 24,
 * no 30, notAllowed 26, planned 36, invalid 7, opened 19, committed 14, refused 4, moved 4, assessed 6, blockingAdj 7,
 * retryPast 3, queuePast 12, onOff 512, offOn 66). A later batch failing twice is rare here; `T machine-properties`' scripted
 * `sevenQueued` runs hold it (`sevenQueued(["q6"])`: "batch 2 of 2 failed twice"). Since the risk signals no longer raise the
 * tier (AC-11) the seeded runs take other tiers and reach it 0 times in 1000 (and in 1500), so its minimum here is 0. */
const ADJUST_MIN = {
  adjust: 76, ruled: 65, batches: 12, retried: 18, failedTwice: 6, laterFailed: 0, fatal: 5, yes: 12, no: 15, notAllowed: 13, planned: 18, invalid: 3, opened: 9,
  committed: 7, refused: 2, moved: 2, assessed: 3, blockingAdj: 3, retryPast: 1, queuePast: 6, onOff: 250, offOn: 33,
};
/** A status read of the run lists `sim.EXTRA_PATH` and the scope gate took it (the check follows) or refused it. */
const extraAtStatus = (t: Trace, taken: boolean): boolean =>
  t.steps.some((s, i) => {
    const e = s.effect;
    if (e.kind !== "shell" || !e.label.startsWith("status:") || !s.result.ok) return false;
    const listed = JSON.stringify(s.result.value);
    if (!sim.EXTRA_PATHS.some((p) => listed.includes(p))) return false;
    const next = t.effects[i + 1];
    return (next?.kind === "shell" && next.label === `check:${e.label.slice("status:".length)}`) === taken;
  });

describe(`generated runs of the real machine (${RUNS}, seeded; random gate lists, plans, tiers, configs and answers)`, () => {
  const runs = Array.from({ length: RUNS }, (_, n) => {
    const { info, policy, listed, asked } = genRun(runRng(n), n);
    return { n, trace: sim.runScripted(info, {}, policy), listed, asked };
  });

  test("every property holds on every run, and every run replays", () => {
    const bad = runs.flatMap(({ n, trace }) => {
      const v = violations(trace);
      return v.length === 0 ? [] : [report(trace, `run #${n} (seed ${trace.info.input.seed}): ${v.join("; ")}`)];
    });
    assert.deepEqual(bad.slice(0, 3), []);
  });

  test("planned files that exist, that are new and that a plan forgot to mark: the generator reaches each, and a machine that forgets the listing breaks the law", () => {
    const having = (p: (t: Trace) => boolean): number => runs.filter((r) => p(r.trace)).length;
    const marks = (t: Trace): number => t.run.plan?.slices.reduce((n, s) => n + (s.creates?.length ?? 0), 0) ?? -1;
    const paths = (t: Trace): number => t.run.plan?.slices.reduce((n, s) => n + s.files.length + s.tests.length, 0) ?? 0;
    const warned = (t: Trace, what: string): boolean => t.result.warnings.some((w) => w.includes(what));
    const reached: [string, number, number][] = [
      ["an accepted plan with files that exist", having((t) => marks(t) >= 0 && marks(t) < paths(t)), 150],
      ["a second round because of a forgotten mark, then accepted", having((t) => marks(t) >= 0 && t.effects.some((e) => e.kind === "agent" && e.label === "plan:-:1" && e.prompt.includes("no slice lists it in `creates`"))), 20],
      ["a plan rejected for it", having((t) => t.result.status === "plan_rejected" && t.result.message.includes("they may belong to another repository")), 10],
      ["an unmarked plan accepted, the listing failed", having((t) => marks(t) === 0 && warned(t, "language listing:")), 5],
      ["an adjustment slice built without a mark", having((t) => t.run.adjust !== null && t.effects.some((e) => e.kind === "agent" && e.label === "plan_review:-:adj" && e.prompt.includes("does not mark as new"))), 5],
    ];
    assert.deepEqual(reached.filter(([, n, min]) => n < min), [], JSON.stringify(reached));
    const planPhase = PHASES.plan;
    assert.ok(planPhase !== undefined);
    const forgetting = createMachine({ ...PHASES, plan: { ...planPhase, start: (run, cfg) => planPhase.start({ ...run, tracked: null }, cfg) } });
    const found = Array.from({ length: 400 }, (_, n) => {
      const { info, policy } = genRun(runRng(n), n);
      return SYNC_PROPERTIES[PATHS_EXIST](sim.runScripted(info, {}, policy, 1, undefined, forgetting)).join("; ");
    });
    assert.ok(found.filter((v) => v.includes("the accepted plan names")).length >= 10, "the plan phase without the rule is caught");
    assert.ok(found.some((v) => v.includes("the adjustment slice names")), "the adjust phase without the rule is caught");
  });

  test("the repository's own check (0.6): its laws hold on every run, and the generator reaches each kind of it", () => {
    for (const { n, trace } of runs) assert.deepEqual(suiteViolations(trace), [], report(trace, `run #${n}`));
    const planned = runs.filter(({ trace: t }) => t.run.baseline !== null);
    for (const suite of OWN_SUITES) assert.ok(planned.filter(({ trace: t }) => t.info.input.suite === suite).length > 20, JSON.stringify(suite));
    assert.ok(planned.some(({ trace: t }) => t.info.input.suite === OWN_SUITES[1] && t.effects.some((e) => e.kind === "shell" && e.label.startsWith("baseline:"))));
  });

  test("the laws of the repository's own check catch planted mutations", () => {
    const base = (at: number): Trace => runs.find(({ trace: t }) => t.info.input.suite === OWN_SUITES[at] && t.result.status === "completed")!.trace;
    const caught = (t: Trace, why: RegExp): void => assert.ok(suiteViolations(t).some((v) => why.test(v)), JSON.stringify(suiteViolations(t)));
    const [green, moved, red] = [base(0), base(1), base(2)];
    caught({ ...moved, info: { ...moved.info, input: green.info.input } }, /a baseline after a green check/);
    caught({ ...red, result: { ...red.result, warnings: [] } }, /no warning about the red check/);
    caught(withEffects(red, (es) => es.map((e) => (e.kind === "shell" && e.label.startsWith("check:") ? { ...e, bare: OWN } : e))), /the red check is run/);
    caught({ ...red, run: { ...red.run, plan: green.run.plan } }, /the plan's suite check is nix flake check, not null/);
    caught({ ...green, run: { ...green.run, plan: red.run.plan } }, /the plan's suite check is null, not nix flake check/);
  });

  test("the final check (0.6.1): its law holds on every run, and the generator reaches no, green, red and failed checks", () => {
    for (const { n, trace } of runs) assert.deepEqual(finalCheckLaws(trace), [], report(trace, `run #${n}`));
    const kinds: Record<string, number> = { none: 0, unasked: 0, green: 0, red: 0, failed: 0 };
    for (const { trace } of runs) kinds[finalKindOf(trace)] += 1;
    assert.ok(kinds.none! > 200, `${kinds.none} runs whose call names no final check`);
    assert.ok(kinds.green! > 30, `${kinds.green} runs whose final check was answered green`);
    assert.ok(kinds.red! > 15, `${kinds.red} runs whose final check was answered red`);
    assert.ok(kinds.failed! > 10, `${kinds.failed} runs whose final check's effect failed`);
    assert.ok(kinds.unasked! > 10, `${kinds.unasked} runs that named one but never got as far as it`);
    // a run that named one and completed says so in its message; a run that named none does not
    for (const { n, trace } of runs) {
      const said = trace.result.message.includes("final check green");
      const want = finalKindOf(trace) === "green" && trace.result.status === "completed";
      assert.equal(said, want, `run #${n}: the message says ${trace.result.message}`);
    }
  });

  test("the final-check law catches planted mutations: a completed run with a red check, one without the check, and a removal after it", () => {
    const green = runs.find(({ trace: t }) => finalKindOf(t) === "green" && t.result.status === "completed")!.trace;
    const none = runs.find(({ trace: t }) => finalKindOf(t) === "none" && t.result.status === "completed")!.trace;
    const red = runs.find(({ trace: t }) => finalKindOf(t) === "red")!.trace;
    const caught = (t: Trace, why: RegExp): void => assert.ok(finalCheckLaws(t).some((v) => why.test(v)), JSON.stringify(finalCheckLaws(t)));
    // a completed run whose check was red: the answer turns red, the verdict stays completed
    caught({ ...green, steps: green.steps.map((s) => (s.effect.kind === "shell" && s.effect.label === "final-check:-:0" ? { ...s, result: shell(1, "FAIL: a test\n") } : s)) }, /not answered with exit code 0|was not green, and the run ended completed/);
    // a completed run without the check: the call names one, the trace never asks
    caught({ ...none, info: { ...none.info, input: { ...none.info.input, finalCheck: FINAL } } }, /not exactly one/);
    // a removal after a red check: the worktree goes although the suite was red
    const removal: sim.Step = { effect: { kind: "shell", label: "remove:-:0", cmd: "git worktree remove", bare: "git worktree remove", worktree: "w-1", timeoutMs: 1000 }, result: shell(0, ""), run: red.run };
    caught({ ...red, steps: [...red.steps, removal] }, /a removal after the final check/);
  });

  test("NEG-3: no agent prompt mentions the final check, and a run with one asks the same agents as the same run without it", () => {
    const agentPrompts = (t: Trace): string[] => t.effects.flatMap((e) => (e.kind === "agent" ? [`${e.label}\u0000${e.step}\u0000${e.prompt}`] : []));
    for (const { n, trace } of runs) {
      for (const e of trace.effects) {
        if (e.kind !== "agent") continue;
        assert.ok(!e.prompt.includes("finalCheck") && !e.prompt.includes(FINAL), `run #${n}: ${e.label} mentions the final check`);
      }
    }
    const withFin = runs.filter(({ trace }) => trace.info.input.finalCheck !== undefined);
    assert.ok(withFin.length > 100, `${withFin.length} runs whose call names a final check`);
    for (const { n, trace } of withFin) {
      const { info, policy } = genRun(runRng(n), n);
      const { finalCheck: _drop, ...rest } = info.input;
      const bare = sim.runScripted({ ...info, input: rest }, {}, policy);
      assert.deepEqual(agentPrompts(bare), agentPrompts(trace), `run #${n}: the run without the final check asks other agents`);
    }
  });

  test("AC-10, AC-11, NEG-1, NEG-2: the score reads, the score evidence and at most one sdlc-confirm-tier come in the plan phase, before the first worktree; the tier is never below the floor", () => {
    const rank = (t: Tier): number => TIERS.indexOf(t);
    const bad = runs.flatMap(({ n, trace: t }) => {
      const out: string[] = [];
      const es = t.effects;
      const planAt = es.findIndex((e) => e.kind === "phase" && e.name === "plan");
      const firstOpen = es.findIndex((e) => e.kind === "openWorktree");
      const end = firstOpen === -1 ? es.length : firstOpen;
      const scoring = es.flatMap((e, i) => ((e.kind === "shell" && /^score-(tree|surfaces|command|refs):/.test(e.label)) || (e.kind === "evidence" && e.label === "score") || (e.kind === "checkpoint" && e.name === "sdlc-confirm-tier") ? [i] : []));
      if (scoring.some((i) => i < planAt || i >= end)) out.push("a score effect outside the plan phase before the first worktree");
      const asked = es.filter((e) => e.kind === "checkpoint" && e.name === "sdlc-confirm-tier");
      if (asked.length > 1) out.push("two sdlc-confirm-tier checkpoints");
      if (es.some((e) => e.kind === "checkpoint" && e.name !== "sdlc-confirm-tier" && firstOpen !== -1 && es.indexOf(e) > firstOpen && e.name.startsWith("sdlc-confirm-"))) out.push("a confirm checkpoint after the first worktree");
      const floor = t.info.input.tierFloor;
      const tier = t.result.tier;
      if (tier !== null && floor !== undefined && rank(tier) < rank(floor)) out.push(`tier ${tier} below the floor ${floor}`);
      if (asked.length === 0 && tier !== null && rank(tier) < rank(t.info.design.tier)) out.push(`tier ${tier} below the design's ${t.info.design.tier} without a question`);
      return out.length === 0 ? [] : [`run #${n}: ${out.join("; ")}`];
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
    const open = (r: { trace: Trace }, s: Status): boolean => r.trace.result.status === s && r.trace.result.findings.length > 0;
    for (const s of ["completed", "failed", "human_stop"] as const) assert.ok(runs.filter((r) => open(r, s)).length >= 10, `${runs.filter((r) => open(r, s)).length} runs that ended ${s} with an open finding`);
    for (const k of [0, 1, 2, 3]) assert.ok(runs.some((r) => TIERS.some((t) => r.trace.info.cfg.workflows.hybrid.reviews[t].length === k)), `a list of ${k} gates`);
  });

  test("the run's tier is max(proposed, owner floor), whatever the risk signals, and C2 is offered iff it is below critical and askRaiseToCritical (AC-11, spec §5.1, §8)", () => {
    for (const { n, trace } of runs) assert.deepEqual(tierViolations(trace), [], report(trace, `run #${n}`));
    const reached = runs.filter((r) => r.trace.effects.some((e) => e.kind === "evidence" && e.label === "design"));
    const withSignals = reached.filter((r) => r.trace.info.design.riskSignals.some((s) => s.signal === "auth_security_trust"));
    assert.ok(withSignals.length >= 30, `${withSignals.length} runs whose design reports auth_security_trust`);
    const offered = (r: { trace: Trace }): boolean => r.trace.effects.some((e) => e.kind === "checkpoint" && e.name === "sdlc-raise-critical");
    assert.ok(withSignals.some((r) => offered(r) && expectedTier(r.trace) !== "critical"), "an auth_security_trust run below critical is asked C2");
    assert.ok(withSignals.some((r) => expectedTier(r.trace) === "low"), "an auth_security_trust run stays low");
    const raisedByOwner = reached.filter((r) => expectedTier(r.trace) !== r.trace.info.design.tier);
    assert.ok(raisedByOwner.length >= 10, `${raisedByOwner.length} runs the owner's floor raised`);
  });

  test("the tier property ignores the scoring config and catches a proposal or an owner floor the run did not have, and a flipped C2 policy", () => {
    const asked = (t: Trace, name: string): boolean => t.effects.some((e) => e.kind === "checkpoint" && e.name === name);
    const c1Approved = (t: Trace): boolean => t.steps.some((s) => s.effect.kind === "checkpoint" && s.effect.name === "sdlc-approve-design" && s.result.ok && JSON.stringify(s.result.value).includes('"approved":true'));
    const pick = (pred: (t: Trace) => boolean, what: string): Trace => {
      const found = runs.find((r) => asked(r.trace, "sdlc-approve-design") && pred(r.trace));
      assert.ok(found !== undefined, `no run: ${what}`);
      assert.deepEqual(tierViolations(found.trace), [], `the base run of "${what}" violates the property`);
      return found.trace;
    };
    const raised = pick((t) => t.info.design.riskSignals.length > 0 && c1Approved(t) && expectedTier(t) !== "critical", "a run with risk signals below critical and C1 approved");
    assert.deepEqual(tierViolations(withCfg(raised, (c) => { c.workflows.hybrid.scoring.thresholds.standard = 1; })), [], "the scoring config does not set the design tier");
    const proposal = { ...raised, info: { ...raised.info, design: { ...raised.info.design, tier: "critical" as const } } };
    assert.ok(tierViolations(proposal).length > 0, "a proposal the run did not have");
    assert.ok(tierViolations(withCfg(raised, (c) => { c.workflows.hybrid.askRaiseToCritical = !c.workflows.hybrid.askRaiseToCritical; })).length > 0, "C2 policy flipped");
    const below = pick((t) => expectedTier(t) !== "critical", "a tier below critical");
    const owner = { ...below, info: { ...below.info, input: { ...below.info.input, tierFloor: "critical" as const } } };
    assert.ok(tierViolations(owner).length > 0, "an owner floor the run did not have");
  });

  test("every agent effect carries the guides its step and the listing's languages give (spec §6, M6.19), and the generator covers them", () => {
    for (const { n, trace } of runs) assert.deepEqual(guideViolations(trace), [], report(trace, `run #${n}`));
    for (const { n, trace } of runs) assert.deepEqual([...sessionViolations(trace), ...resumeViolations(trace)], [], report(trace, `run #${n}`));
    const agents = (step: string) => runs.flatMap((r) => r.trace.effects.flatMap((e) => (e.kind === "agent" && e.step === step ? [e] : [])));
    const count = (what: string, n: number, min: number): void => assert.ok(n >= min, `${what}: ${n} runs, expected at least ${min}`);
    const kinds = new Map(sim.LISTING_KINDS.map((k) => [k, runs.filter((r) => r.listed.kind === k).length]));
    for (const k of sim.LISTING_KINDS) count(`listing kind ${k}`, kinds.get(k) ?? 0, 20);
    count("a design agent with a guide", agents("design").filter((e) => e.guides.length > 0).length, 300);
    count("a design agent with two or more guides", agents("design").filter((e) => e.guides.length >= 2).length, 150);
    count("a design agent without a guide", agents("design").filter((e) => e.guides.length === 0).length, 200);
    count("a plan agent with a guide", agents("plan").filter((e) => e.guides.length > 0).length, 300);
    count("a plan review agent with a guide", agents("plan_review").filter((e) => e.guides.length > 0).length, 300);
    count("a cleanup agent with a guide", agents("cleanup").filter((e) => e.guides.length > 0).length, 200);
    // M6.21b review M2: a scope ruling extends a slice with a path of another language, and an answer is sent on the handle it extended
    const sessionsExtended = (t: Trace): string[] => [...new Set(t.run.ledger.flatMap((x) => {
      const s = x.sources[0];
      return x.scopeDelta.length > 0 ? [`${s.sliceId}-${s.step === "fix" ? "f" : "a"}${s.attempt}`] : [];
    }))].filter((id) => t.effects.some((e) => isAnswerSend(e) && e.session === id));
    const nix = runs.filter((r) => r.asked.extra === sim.EXTRA_PATH_NIX);
    count("a run with a .nix extra path", nix.length, 300);
    count("a handle extended by a .nix path with an answer send", nix.filter((r) => sessionsExtended(r.trace).length > 0).length, SESSION_MIN.extended);
    count("a handle extended by an owner-approved .nix path with an answer send", nix.filter((r) => r.trace.run.ledger.some((x) => x.route === "owner" && x.scopeDelta.length > 0 && sessionsExtended(r.trace).length > 0)).length, SESSION_MIN.owner);
    count("a run that warned of its listing", runs.filter((r) => r.trace.result.warnings.some((w) => w.startsWith("language listing:"))).length, 120);
    count("a run that warned of its listing and went on to complete", runs.filter((r) => r.trace.result.status === "completed" && r.trace.result.warnings.some((w) => w.startsWith("language listing:"))).length, 50);
  });

  test("questions and the guardian (spec R7, §5.6, AC15; M6.21a): every run holds the consult properties, and the generator reaches every consult path", () => {
    for (const { n, trace } of runs) assert.deepEqual(consultViolations(trace), [], report(trace, `run #${n}`));
    const counted: string[] = [];
    const short: string[] = [];
    const count = (what: string, n: number, min: number): void => {
      counted.push(`${what}: ${n}`);
      if (n < min) short.push(`${what}: ${n}, expected at least ${min}`);
    };
    const having = (p: (t: Trace) => boolean): number => runs.filter((r) => p(r.trace)).length;
    const guardians = (t: Trace) => t.effects.flatMap((e) => (e.kind === "agent" && e.step === "guardian" ? [e] : []));
    count("runs with a guardian agent", having((t) => guardians(t).length > 0), 120);
    count("runs with two or more guardian agents", having((t) => guardians(t).length >= 2), 30);
    count("runs with a ledger write", having((t) => t.effects.some(isLedgerPair)), 120);
    count("runs with an answer send", having((t) => t.effects.some(isAnswerSend)), 90);
    count("runs with an answer send at the green turn", having((t) => t.effects.some((e) => isAnswerSend(e) && e.prompt.endsWith("Continue the green turn and answer in the same format."))), 40);
    count("runs with a round cap reached", having((t) => roundCaps(t) > 0), 10);
    count("runs stopped by the consult limit", having((t) => t.result.message.startsWith("guardian consult limit ")), 8);
    count("runs stopped by a guardian failing twice", having((t) => /^guardian: AGENT_(FAILED|TIMEOUT): .*; question q[0-9, q]+ still blocking$/.test(t.result.message)), 4);
    count("runs failed by a fatal guardian code", having((t) => t.result.message.startsWith("guardian: RESUME_STATE: ")), 5);
    count("consult stops with the partial branch (ledger, partial, usage)", having((t) => {
      const i = t.effects.findIndex((e) => e.kind === "shell" && e.label.startsWith("partial:"));
      return i > 0 && isLedgerPair(t.effects[i - 1]) && t.result.partialBranch !== null;
    }), 5);
    count("runs with an sdlc-shift checkpoint", having((t) => t.effects.some((e) => e.kind === "checkpoint" && e.name.startsWith("sdlc-shift-q"))), 25);
    count("runs stopped by an owner's No", having((t) => t.result.message.startsWith("shift proposal q") && t.result.status === "human_stop"), 10);
    for (const reason of ["sends", "tokens", "failure"] as const) {
      count(`runs with a rotation by ${reason}`, having((t) => t.run.ledgerEvents.some((x) => x.event === "rotation" && x.reason === reason)), 5);
    }
    count("variant F runs with two or more guardian sends", having((t) => guardians(t).length >= 2 && guardians(t).every((e) => e.session === null)), 10);
    count("runs whose questions were dropped, the guardian off", having((t) => t.result.warnings.some((w) => w.startsWith("guardian off: "))), 15);
    count("runs with a full queue", having((t) => t.result.warnings.some((w) => w.startsWith("guardian queue full "))), 30);
    // a queued question is a non-blocking entry: the queue consult of the phase adjust empties the queue (M6.22)
    count("runs with a queued question", having((t) => t.run.ledger.some((x) => !x.question.blocking)), 80);
    count("runs with a queued review question", having((t) => t.run.ledger.some((x) => !x.question.blocking && x.sources[0].turn === null)), 30);
    count("runs with a merged question", having((t) => t.run.ledger.some((x) => x.sources.length > 1)), 5);
    // the paths the conservation property watches (M6.21a review M1): a review chunk after the first, an answer's result that asks
    count("runs with a question of a review gate's chunk 2 or later", having((t) => askedIn(t).some((x) => (x.source.chunk ?? 0) >= 2)), 5);
    count("runs with a question of chunk 1 of a gate of two or more chunks", having((t) => askedIn(t).some((x) => x.source.chunk === 1 && t.effects.some((e) => e.kind === "agent" && e.label === `${x.source.gate}:${x.source.sliceId}:${x.source.attempt}:2`))), 5);
    count("runs with a question in an answer's result", having((t) => t.steps.some((s) => isAnswerSend(s.effect) && s.result.ok && (implValue(s.result.value)?.questions.length ?? 0) > 0)), 20);
    count("runs with a non-blocking question in an answer's result", having((t) => t.steps.some((s) => isAnswerSend(s.effect) && s.result.ok && (implValue(s.result.value)?.questions.some((q) => !q.blocking && q.kind !== "scope") ?? false))), 5);
    count("runs with an answer send naming a shared ref's id", having((t) => t.effects.some((e) => isAnswerSend(e) && / \(q[0-9]+\): /.test(e.prompt))), 3);
    // M6.21b: the fix turn asks; scope rulings of both routes extend a slice, or pass its file bound; the scope gate decides
    count("runs with a fix turn's question ruled by a consult", having((t) => t.run.ledger.some((x) => x.sources[0].step === "fix" && x.ruling !== null)), FIX_MIN.ruled);
    count("runs with an answer send on a fix handle", having((t) => t.effects.some((e) => isAnswerSend(e) && e.step === "fix")), FIX_MIN.answered);
    count("runs with a round cap at a fix turn", having((t) => roundCaps(t, "fix") > 0), FIX_MIN.capped);
    count("runs with a queued question of a fix turn", having((t) => t.run.ledger.some((x) => !x.question.blocking && x.sources.some((s) => s.step === "fix"))), FIX_MIN.queued);
    const extended = (t: Trace): boolean => t.run.plan?.slices.some((s) => sim.EXTRA_PATHS.some((p) => s.files.includes(p))) ?? false;
    count("runs whose guardian extended a slice", having((t) => extended(t) && t.run.ledger.some((x) => x.route === "guardian" && x.scopeDelta.length > 0)), SCOPE_MIN.guardian);
    count("runs whose owner approved a slice's extension", having((t) => extended(t) && t.run.ledger.some((x) => x.route === "owner" && x.decision === "approved" && x.scopeDelta.length > 0)), SCOPE_MIN.owner);
    count("runs whose owner approved a ruling beyond slices.maxFiles (nothing added)", having((t) => t.run.ledger.some((x) => x.route === "owner" && x.decision === "approved" && (x.ruling?.addPaths.length ?? 0) > 0 && x.scopeDelta.length === 0)), SCOPE_MIN.beyond);
    count("runs whose scope gate took an added path", having((t) => extraAtStatus(t, true)), SCOPE_MIN.taken);
    count("runs whose scope gate refused an added path", having((t) => extraAtStatus(t, false)), SCOPE_MIN.refused);
    // M6.24: the end flush, the final ledger write right before the usage (after a partial branch: AC4's other window end)
    const usageAt = (t: Trace): number => t.effects.findIndex((e) => e.kind === "usage");
    count("runs with the end flush after the partial branch", having((t) => {
      const u = usageAt(t);
      return u > 1 && isLedgerPair(t.effects[u - 1]) && t.effects[u - 2]?.kind === "shell" && (t.effects[u - 2] as { label: string }).label.startsWith("partial:");
    }), 3); // 6 of the 1000 generated runs (measured 2026-12-20, M6.26: 2 before the generator scripted the phase adjust)
    assert.deepEqual(short, [], counted.join("\n"));
  });

  test("the phase adjust and the consult count (spec §5.6, AC15, AC16; M6.26): the generator reaches every path of the queue consult, the owner's channel and the adjustment slice", () => {
    const counted: string[] = [];
    const short: string[] = [];
    const count = (what: string, n: number, min: number): void => {
      counted.push(`${what}: ${n}`);
      if (n < min) short.push(`${what}: ${n}, expected at least ${min}`);
    };
    const having = (p: (t: Trace) => boolean): number => runs.filter((r) => p(r.trace)).length;
    const has = (t: Trace, p: (e: Effect) => boolean): boolean => t.effects.some(p);
    const warned = (t: Trace, prefix: string): boolean => t.result.warnings.some((w) => w.includes(prefix));
    const evidence = (prefix: string) => (e: Effect): boolean => e.kind === "evidence" && e.label.startsWith(prefix);
    const answered = (t: Trace, name: string, yes: boolean): boolean =>
      t.steps.some((s) => s.effect.kind === "checkpoint" && s.effect.name === name && s.result.ok && (s.result.value as { approved: boolean }).approved === yes);
    const sends = (t: Trace): AgentEffect[] => t.effects.filter(isGuardianAgent);
    /** The count each guardian send makes (1-based), and whether it retries the send before it (only a ledger write between). */
    const counts = (t: Trace): { e: AgentEffect; n: number; retry: boolean }[] => {
      let prev = -1;
      return t.effects.flatMap((e, i) => {
        if (!isGuardianAgent(e)) return [];
        const retry = prev !== -1 && i === prev + 2 && isLedgerPair(t.effects[prev + 1]);
        prev = i;
        return [{ e, n: 0, retry }];
      }).map((x, k) => ({ ...x, n: k + 1 }));
    };
    const max = (t: Trace): number => t.info.cfg.workflows.hybrid.guardian.maxConsults;
    count("runs with a phase adjust", having((t) => has(t, (e) => e.kind === "phase" && e.name === "adjust")), ADJUST_MIN.adjust);
    count("runs with a queue batch that ruled", having((t) => has(t, evidence("guardian:queue:"))), ADJUST_MIN.ruled);
    count("runs with two or more queue batches", having((t) => has(t, evidence("guardian:queue:2"))), ADJUST_MIN.batches);
    count("runs with a queue batch retried", having((t) => counts(t).some((x) => x.retry && x.e.schema === "queueRuling")), ADJUST_MIN.retried);
    count("runs with a queue or assess-only batch failed twice", having((t) => warned(t, "failed twice")), ADJUST_MIN.failedTwice);
    count("runs with a later batch failed twice after one that ruled", having((t) => t.result.warnings.some((w) => /consult: batch [2-9] of/.test(w))), ADJUST_MIN.laterFailed);
    count("runs failed by a fatal code of a queue batch", having((t) => t.result.message.startsWith("guardian: RESUME_STATE: ") && has(t, (e) => e.kind === "phase" && e.name === "adjust")), ADJUST_MIN.fatal);
    count("runs with the owner's Yes at sdlc-adjust", having((t) => answered(t, "sdlc-adjust", true)), ADJUST_MIN.yes);
    count("runs with the owner's No at sdlc-adjust", having((t) => answered(t, "sdlc-adjust", false)), ADJUST_MIN.no);
    count("runs whose adjustment was not allowed", having((t) => warned(t, "an adjustment slice is not allowed")), ADJUST_MIN.notAllowed);
    count("runs with an adjustment plan", having((t) => has(t, (e) => e.kind === "agent" && e.label === "plan:-:adj")), ADJUST_MIN.planned);
    count("runs with an invalid or rejected adjustment plan", having((t) => warned(t, "adjustment slice plan ")), ADJUST_MIN.invalid);
    count("runs with an adjustment slice opened", having((t) => has(t, (e) => e.kind === "openWorktree" && e.worktree === `slice-${sim.ADJ_SLICE_ID}`) && !warned(t, "adjustment slice not opened")), ADJUST_MIN.opened);
    count("runs with an adjustment slice committed", having((t) => has(t, (e) => e.kind === "shell" && e.label.startsWith(`commit-id:${sim.ADJ_SLICE_ID}:`))), ADJUST_MIN.committed);
    count("runs with an adjustment slice refused (WORKTREE_FAILED)", having((t) => warned(t, "adjustment slice not opened: WORKTREE_FAILED")), ADJUST_MIN.refused);
    count("runs with an adjustment slice at a moved HEAD", having((t) => warned(t, "adjustment slice not opened: the checkout changed")), ADJUST_MIN.moved);
    count("runs with an assess-only batch that ruled", having((t) => has(t, evidence("guardian:assess:"))), ADJUST_MIN.assessed);
    count("runs with a blocking consult in the adjustment slice", having((t) => t.effects.some((e, i) => isGuardianAgent(e) && e.schema === "ruling" && t.effects.slice(0, i).some((x) => x.kind === "phase" && x.name === "adjust"))), ADJUST_MIN.blockingAdj);
    count("runs with a rotation retry past maxConsults (by 1)", having((t) => counts(t).some((x) => x.retry && x.e.schema === "ruling" && x.n === max(t) + 1)), ADJUST_MIN.retryPast);
    count("runs whose queue batches pass maxConsults (never refused)", having((t) => counts(t).some((x) => x.e.schema === "queueRuling" && x.n > max(t))), ADJUST_MIN.queuePast);
    count("question-free runs compared guardian on with off", having((t) => t.info.cfg.workflows.hybrid.guardian.enable && t.run.questions === 0 && !t.steps.some((s) => s.effect.kind === "agent" && s.result.ok && ((s.result.value as { questions?: unknown[] }).questions?.length ?? 0) > 0)), ADJUST_MIN.onOff);
    count("question-free runs compared guardian off with on", having((t) => !t.info.cfg.workflows.hybrid.guardian.enable && !t.result.warnings.some((w) => w.startsWith("guardian off: "))), ADJUST_MIN.offOn);
    assert.deepEqual(short, [], counted.join("\n"));
  });

  test("a run's trace is a function of its results: the same run twice gives equal traces", () => {
    for (let n = 0; n < 20; n++) {
      const { info, policy } = genRun(runRng(n), n);
      assert.deepEqual(sim.runScripted(info, {}, policy).effects, runs[n].trace.effects);
    }
  });
});

/** Whether some slices of the plan are built at the same time when nothing limits them. */
const fansOut = (plan: TddPlan): boolean => {
  const packed = packWaves(plan.slices);
  return packed.ok && packed.value.waves.some((w) => w.sliceIds.length > 1);
};
const WAVE_RUNS = 300;
/** The runs from this one on have a `slices.maxParallel` (2B-2 amendments C16), 1 and 2 in turn; those before it have none. */
const LIMITED_FROM = 200;
/** The generated run `n` with waves; `partial` answers the effects that ask for the partial branch, which draw nothing then. */
function waveRun(n: number, partial?: (e: Extract<Effect, { kind: "shell" }>) => EffectResult): Trace {
  const { info, policy } = genRun(runRng(n), n, "any");
  if (n >= LIMITED_FROM) info.cfg.slices.maxParallel = 1 + (n % 2);
  const merges = new Rng(SEED ^ Math.imul(n + 1, 0x1b873593)); // a stream of its own: now and then a slice does not merge with those that have landed
  return sim.runScripted(info, {}, (e, k, nth) => {
    if (partial !== undefined && asksPartial(e)) return partial(e);
    return k.startsWith("merge-tree:") && merges.chance(0.15) ? CONFLICT : policy(e, k, nth);
  }, n);
}
describe(`generated runs with waves (${WAVE_RUNS}, seeded: the same generator, slices that need any of those before them)`, () => {
  const runs = Array.from({ length: WAVE_RUNS }, (_, n) => {
    return { n, trace: waveRun(n) };
  });

  test("every property holds on every run, inside its branches too, and every run replays", () => {
    const bad = runs.flatMap(({ n, trace }) => {
      const each = flat(trace);
      const v = [...violations(trace), ...tierViolations(trace), ...suiteViolations(each), ...guideViolations(each), ...sessionViolations(each), ...resumeViolations(each), ...consultViolations(each)];
      return v.length === 0 ? [] : [report(trace, `run #${n} (seed ${trace.info.input.seed}): ${v.join("; ")}`)];
    });
    assert.deepEqual(bad.slice(0, 3), []);
  });

  test("whatever the owner does to the partial branch while a run works: the run is the same but for one warning, and it names the branch only where it is (A14)", () => {
    const seen = new Map<string, number>();
    for (const { n } of runs) {
      const ref = new SharedRef(new Rng(SEED ^ Math.imul(n + 1, 0x2545f491)));
      const [t, plain] = [waveRun(n, (e) => ref.answer(e)), waveRun(n, () => shell(0))];
      const why = report(t, `run #${n}`);
      const others = (x: Trace): string[] => x.effects.filter((e) => !asksPartial(e)).map(sim.keyOf);
      assert.deepEqual(others(t), others(plain), why);
      assert.deepEqual({ ...t.result, warnings: t.result.warnings.filter((w) => !isPartialWarning(w)), partialBranch: plain.result.partialBranch }, plain.result, why);
      assert.deepEqual(violations(t), [], why);
      const warned = t.result.warnings.some(isPartialWarning);
      const last = t.effects.filter(asksPartial).at(-1);
      if (t.result.partialBranch !== null) assert.ok(ref.at !== null && last?.cmd.includes(` '${ref.at}'`) && !warned, why);
      // beside a feature branch nothing is said of a branch of the name that is not the run's
      else if (t.run.slices.length > 0) assert.ok(warned || (t.result.featureBranch !== null && (ref.at === null || ref.at === OWNERS)), why);
      for (const what of ref.seen) seen.set(what, (seen.get(what) ?? 0) + 1);
      if (warned) seen.set("a warning", (seen.get("a warning") ?? 0) + 1);
    }
    const least: [string, number][] = [["made", 60], ["moved", 30], ["deleted", 15], ["checked out", 15], ["somebody else's", 15], ["lost, done", 10], ["lost, not done", 10], ["a warning", 20]];
    assert.deepEqual(least.filter(([what, n]) => (seen.get(what) ?? 0) < n), [], JSON.stringify([...seen]));
  });

  test("no batch is wider than the limit; at 1 there is no wave, no integration worktree, no merge, and one check record a slice", () => {
    const limitOf = (t: Trace): number => t.info.cfg.slices.maxParallel ?? Infinity;
    for (const { n, trace } of runs) for (const e of trace.effects) assert.ok(e.kind !== "runWave" || e.branches.length <= limitOf(trace), `run #${n}`);
    const wide = (t: Trace): boolean => t.run.schedule?.some((ids) => ids.length > 1) ?? false;
    const at = (limit: number): Trace[] => runs.map((r) => r.trace).filter((t) => limitOf(t) === limit);
    assert.ok(at(2).filter((t) => wide(t) && t.run.waves > 1).length >= 5, "runs at 2 with several batches");
    for (const t of at(1)) {
      assert.deepEqual([wide(t), t.run.waves, t.run.integration], [false, 0, null], t.info.input.seed);
      assert.deepEqual(t.effects.filter((e) => (e.kind === "shell" && /^(merge-|sync:|start:|carry:|apply:)/.test(e.label)) || (e.kind === "openWorktree" && e.worktree === "integration")), []);
      assert.ok(t.run.slices.every((s) => s.checks.length === 1), t.info.input.seed);
    }
    // of the runs at 1, those that had a wave without it
    const spared = at(1).filter((t) => t.run.schedule !== null && t.run.slices.length > 0 && fansOut(t.info.plan));
    const having = (p: (t: Trace) => boolean): number => spared.filter(p).length;
    const counted: [string, number, number][] = [
      ["completed", having((t) => t.result.status === "completed"), 5],
      ["stopped with a partial branch", having((t) => t.result.partialBranch !== null), 5],
      ["a consult", having((t) => t.effects.some((e) => isGuardianAgent(e) && e.schema === "ruling")), 5],
      ["a scope extended", having((t) => t.run.ledger.some((e) => e.scopeDelta.length > 0)), 1],
      ["an adjustment slice", having((t) => t.run.adjust !== null), 1],
    ];
    assert.deepEqual(counted.filter(([, n, min]) => n < min), [], counted.map(([what, n]) => `${what}: ${n}`).join("\n"));
  });

  test("the generator reaches the ends and the detours of a wave", () => {
    const having = (p: (t: Trace) => boolean): number => runs.filter((r) => r.trace.run.waves > 0 && p(r.trace)).length;
    const inBranch = (t: Trace, p: (e: Effect) => boolean): boolean => t.effects.some((e) => branchSteps(t, e).some((s) => p(s.effect)));
    const labelled = (re: RegExp) => (e: Effect): boolean => (e.kind === "shell" || e.kind === "agent") && re.test(e.label);
    const status = (s: Status) => (t: Trace): boolean => t.result.status === s;
    const counted: [string, number, number][] = [
      ["runs with a wave", having(() => true), 60],
      ["completed", having(status("completed")), 18],
      ["human_stop", having(status("human_stop")), 10],
      ["failed", having(status("failed")), 18],
      ["a slice inline before the wave", having((t) => t.effects.some(labelled(/^sync:/))), 9],
      ["a resumed slice", having((t) => inBranch(t, isResume)), 13],
      ["an open finding", having((t) => t.result.findings.length > 0), 20],
      ["an open finding of an earlier attempt", having((t) => t.result.findings.some((f) => f.earlier)), 2],
      ["an open finding of a slice that began again", having((t) => t.result.findings.some((f) => t.run.restarts?.some((r) => f.from.split(":")[2] === r.sliceId) ?? false)), 3],
      ["a slice that begins again", having((t) => inBranch(t, labelled(/^start:\w+:[1-9]/))), 12],
      ["a scope extended for a slice of a wave", having((t) => t.run.ledger.some((e) => e.scopeDelta.length > 0 && inBranch(t, labelled(new RegExp(`^start:${e.sources[0].sliceId}:`))))), 1],
      ["a gate of two or more chunks in a branch", having((t) => inBranch(t, (e) => e.kind === "agent" && (GATE_STEPS as readonly string[]).includes(e.step) && Number(e.label.split(":")[3]) >= 2)), 23],
      ["a fix in a branch", having((t) => inBranch(t, (e) => e.kind === "agent" && e.step === "fix")), 13],
      ["a branch with other guides than its sibling's", having((t) => inBranch(t, (e) => e.kind === "agent" && e.step === "implement" && e.guides.includes("nix"))), 1],
      ["a partial branch", having((t) => t.result.partialBranch !== null), 19],
      ["a queue consult after a wave", having((t) => t.effects.some((e) => isGuardianAgent(e) && e.schema === "queueRuling")), 8],
      ["an adjustment slice in a wave", having((t) => inBranch(t, labelled(new RegExp(`^start:${sim.ADJ_SLICE_ID}:`)))), 1],
      ["a cleanup committed on the integration's merge", having((t) => t.effects.some(labelled(/^cleanup-commit:/))), 13],
      ["the archive written after a wave", having((t) => t.effects.some((e) => e.kind === "writeFiles" && e.target === "archive")), 11],
    ];
    assert.deepEqual(counted.filter(([, n, min]) => n < min), [], counted.map(([what, n]) => `${what}: ${n}`).join("\n"));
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
/** The owner committed on his branch while the run worked. */
const visited = (): Trace => sim.runScripted(infoOf({ name: "visited", status: "completed" }), { "caller:-:0": shell(0, `${MOVED}\n`) });
/** Both attempts of alpha leave a major behind, the first one beside a blocker; so has the pre-review, which runs at the first only. */
const leaving = (): Trace =>
  sim.runScripted(infoOf({ name: "leaving", status: "completed" }), {
    "pre_review:alpha:0:1": ok({ verdict: "pass", findings: [MAJOR("the token is logged")] }),
    "final_review:alpha:0:1": ok({ verdict: "fail", findings: [MAJOR("of the attempt that failed"), { severity: "blocker", file: "src/alpha.ts", message: "a swallowed error" }] }),
    "final_review:alpha:1:1": ok({ verdict: "pass", findings: [MAJOR("not documented")] }),
  });
const MAJOR = (message: string): Finding => ({ severity: "major", file: "src/alpha.ts", message });
/** A run that stops inside a slice scope: the ladder ends at the first slice's check. */
const stopped = (): Trace => sim.runScripted(infoOf({ name: "stopped", status: "human_stop" }), {}, failing("check"));
/** Three slices; beta's ladder is exhausted, so the run ends with beta's `partial` branch, then `usage`. */
const exhausted = (): Trace =>
  sim.runScripted(infoOf({ name: "exhausted", status: "human_stop", tier: "critical", plan: THREE }), {}, (e) => (e.kind === "shell" && e.label.startsWith("check:beta:") ? shell(1, "FAIL\n") : undefined));
/** The first brief is not in the form: check 0 misses, brief:-:1 passes. */
const gated = (): Trace => sim.runScripted(infoOf({ name: "gated", status: "completed" }), { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }) });
/** Both briefs are not in the form: the run goes on with a warning. */
const missed = (): Trace =>
  sim.runScripted(infoOf({ name: "missed", status: "completed" }), { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }), "brief:-:1": ok({ overview: "# T\n\nstill words\n" }) });
/** The correction fails: the run goes on with the first overview. */
const uncorrected = (): Trace =>
  sim.runScripted(infoOf({ name: "uncorrected", status: "completed" }), { "brief:-:0": ok({ overview: "# T\n\nonly words\n" }), "brief:-:1": err("AGENT_FAILED", "no brief") });
const isPartial = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("partial:");

/** `t` with another value answered to the effect `k`. */
const withAnswer = (t: Trace, k: string, f: (value: unknown) => unknown): Trace => {
  assert.ok(t.steps.some((s) => key(k)(s.effect)), report(t, `no ${k}`));
  return { ...t, steps: t.steps.map((s) => (key(k)(s.effect) && s.result.ok ? { ...s, result: ok(f(s.result.value)) } : s)) };
};
const unmark = (plan: unknown): TddPlan => ({ ...(plan as TddPlan), slices: (plan as TddPlan).slices.map(({ creates: _, ...s }) => s) });
/** Alpha changes a tracked file and makes its test. */
const changing = (): Trace =>
  sim.runScripted(infoOf({ name: "changing", status: "completed", plan: { slices: [slice("alpha", { creates: ["test/alpha.test.ts"] })], suiteCheck: null } }), { "languages:-:0": shell(0, "src/alpha.ts\0") });
/** Alpha asks in passing, and an adjustment slice comes of it. */
const adjusted = (): Trace =>
  sim.runScripted(infoOf({ name: "adjusted", status: "completed" }), { "implement:alpha:0": (n) => (n === 0 ? asksQ(false) : IMPLEMENTED), "plan:-:adj": ok({ slices: [slice("omega")], suiteCheck: null }) },
    (e) => (e.kind === "agent" && e.schema === "queueRuling" ? sim.queueRulingAnswer(e.prompt, () => "adjustment") : undefined));

type Es = Effect[];
/** `t` with other files in the launch write of the overview. */
const editLaunch = (t: Trace, f: (files: Record<string, string>) => Record<string, string>): Trace =>
  withEffects(t, (es) => at(es, find(es, key("write launch")), (e) => ({ ...(e as Extract<Effect, { kind: "writeFiles" }>), files: f((e as Extract<Effect, { kind: "writeFiles" }>).files) })));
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
const LANGUAGES_FIRST = P("the language listing directly after the launch HEAD read, before recon");
const PATHS_EXIST = P("every path of an accepted plan is tracked or marked as new, or its review is asked");
const C1_AFTER = P("every C1 after the brief agent and the launch write");
const LISTING = P("the context listing only in recon, design, brief and plan");
const CP_VALID = P("every checkpoint passes the validateCheckpoint mirror");
const GATES = P("gate agents: active gates, list order, gate names");
const FINDINGS = P("what the last reviews of the accepted slices left, and nothing else, is told");
const OVERVIEW_GATE = P("the overview gate: checks, one correction, a warning, the core's section");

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
  { name: "a shell effect in a slice scope after the usage of a stopped run", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => [...es, { kind: "shell", label: "late:alpha:0", cmd: "true", bare: "true", worktree: "slice-alpha", timeoutMs: 1000 }]) },
  { name: "the usage is never read", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => es.filter((e) => e.kind !== "usage")) },
  { name: "the archive write follows the usage of a stopped run (the usage is no longer its last effect)", property: USAGE_ENDS, base: stopped, mutate: (t) => withEffects(t, (es) => [...es, { kind: "writeFiles", target: "archive", worktree: null, files: {} }]) },
  { name: "the usage is read twice", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => [...es, { kind: "usage" }]) },
  { name: "a cleanup effect follows the usage", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => [...es, { kind: "shell", label: "late:-:0", cmd: "true", bare: "true", worktree: null, timeoutMs: 1000 }]) },
  { name: "the run ends inside slice beta's scope (usage dropped, last effect in the slice)", property: USAGE_ENDS, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => e.kind !== "usage" && !(e.kind === "writeFiles" && e.target === "archive")).slice(0, find(es, key("remove:alpha:0")))) },
  { name: "C2 asked after the first openWorktree", property: CP_BEFORE_OPEN, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("checkpoint sdlc-raise-critical")), find(es, key("open slice-alpha")), "after")) },
  { name: "the check after the brief is dropped", property: OVERVIEW_GATE, base: rich, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("evidence overview-gate:0")(e))) },
  { name: "the check has another attempt's number", property: OVERVIEW_GATE, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("evidence overview-gate:0")), (e) => ({ ...(e as Extract<Effect, { kind: "evidence" }>), content: JSON.stringify({ attempt: 1, problems: [] }) }))) },
  { name: "the written overview names an id that no check found", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].replace("copies", "AC-2") })) },
  { name: "the written overview lacks a part that no check missed", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].replace("## Why this way", "Why") })) },
  { name: "the written overview ends before the core's section", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].split("\n\n## The full design")[0] + "\n" })) },
  { name: "the core's section miscounts", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].replace(/\d+ requirement/, "9 requirement") })) },
  { name: "design.md is not written", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ "overview.md": f["overview.md"] })) },
  { name: "design.md lacks a requirement", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "design.md": f["design.md"].replace("- AC-2 (", "- (") })) },
  { name: "a second brief that follows no miss", property: OVERVIEW_GATE, base: gated, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("evidence overview-gate:0")), (e) => ({ ...(e as Extract<Effect, { kind: "evidence" }>), content: JSON.stringify({ attempt: 0, problems: [] }) }))) },
  { name: "a second brief that is not told a problem", property: OVERVIEW_GATE, base: gated, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("brief:-:1")), (e) => ({ ...(e as Extract<Effect, { kind: "agent" }>), prompt: (e as Extract<Effect, { kind: "agent" }>).prompt.replace('\n- the part "## What must hold" is missing', "") }))) },
  { name: "no second brief after a miss", property: OVERVIEW_GATE, base: gated, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("brief:-:1")(e))) },
  { name: "a second miss without a warning", property: OVERVIEW_GATE, base: missed, mutate: (t) => ({ ...t, result: { ...t.result, warnings: [] } }) },
  { name: "a second miss that the overview does not tell", property: OVERVIEW_GATE, base: missed, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].replace(/ It is not in the form asked for, .*/, "") })) },
  { name: "an overview that passed says it is not in the form", property: OVERVIEW_GATE, base: rich, mutate: (t) => editLaunch(t, (f) => ({ ...f, "overview.md": f["overview.md"].replace("with the design.", "with the design. It is not in the form asked for, truly.") })) },
  { name: "C1 cuts the core's section", property: OVERVIEW_GATE, base: rich, mutate: (t) => withEffects(t, (es) => at(es, find(es, key("checkpoint sdlc-approve-design")), (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), context: (e as Extract<Effect, { kind: "checkpoint" }>).context.slice(0, -3) }))) },
  { name: "a failed correction ends the run", property: OVERVIEW_GATE, base: uncorrected, mutate: (t) => withEffects(t, (es) => [...es.slice(0, find(es, key("brief:-:1")) + 1), { kind: "usage" }]) },
  { name: "a failed correction without a warning", property: OVERVIEW_GATE, base: uncorrected, mutate: (t) => ({ ...t, result: { ...t.result, warnings: [] } }) },
  { name: "a warning after a correction that passed", property: OVERVIEW_GATE, base: gated, mutate: (t) => ({ ...t, result: { ...t.result, warnings: missed().result.warnings } }) },
  { name: "a second miss, and the overview is not written", property: OVERVIEW_GATE, base: missed, mutate: (t) => withEffects(t, (es) => es.filter((e) => !key("write launch")(e))) },
  { name: "the language listing comes after recon", property: LANGUAGES_FIRST, base: rich, mutate: (t) => withEffects(t, (es) => move(es, find(es, key("languages:-:0")), find(es, key("recon:-:0")), "after")) },
  { name: "the accepted plan marks nothing as new", property: PATHS_EXIST, base: rich, mutate: (t) => withAnswer(t, "plan:-:0", unmark) },
  { name: "a file that the plan changes is not in the listing", property: PATHS_EXIST, base: () => changing(), mutate: (t) => withAnswer(t, "languages:-:0", () => ({ exitCode: 0, stdout: "README.md\0", stderr: "" })) },
  { name: "the adjustment slice marks nothing as new, and its review is not asked", property: PATHS_EXIST, base: () => adjusted(), mutate: (t) => withAnswer(t, "plan:-:adj", unmark) },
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
  { name: "slice work after the partial branch of beta", property: CONTIGUOUS, base: exhausted, mutate: (t) => withEffects(t, (es) => { es.splice(find(es, isPartial, "beta's partial branch") + 1, 0, { kind: "shell", label: "slice-work:beta:4", cmd: "true", bare: "true", worktree: "slice-beta", timeoutMs: 1000 }); return es; }) },
  { name: "a major is not in the result", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, findings: [] } }) },
  { name: "the major of the attempt that failed is in the result too", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, findings: [{ ...t.result.findings[0], message: "of the attempt that failed" }, ...t.result.findings] } }) },
  { name: "the major of a gate that ran in an earlier attempt only is not in the result", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, findings: t.result.findings.filter((f) => !f.earlier) } }) },
  { name: "nothing marks the major of an earlier attempt", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, findings: t.result.findings.map((f) => ({ ...f, earlier: false })) } }) },
  { name: "the message does not say that a major is of an earlier attempt", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, message: t.result.message.replace(/ 1 of them is from an earlier attempt [^\n]*/, "") } }) },
  { name: "the blocker of an earlier attempt, which was the reason of a fix, is in the result", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, findings: [{ ...t.result.findings[0], severity: "blocker" as const }, ...t.result.findings] } }) },
  { name: "the message does not say that a finding is open", property: FINDINGS, base: leaving, mutate: (t) => ({ ...t, result: { ...t.result, message: t.result.message.split("\n")[0] } }) },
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

describe("RED: the property of the owner's checkout (P5), which replays the run, so it is asked of real traces only", () => {
  const check = END_PROPERTIES["another state of the owner's checkout changes the warnings only"];
  const faults: [string, (t: Trace) => Trace][] = [
    ["a checkout that moved keeps the worktrees", (t) => withEffects(t, (es) => es.filter((e) => !(e.kind === "shell" && /^(remove|delete-branch):/.test(e.label))))],
    ["a checkout that moved ends the run failed", (t) => ({ ...t, result: { ...t.result, status: "failed" } })],
    ["nothing is said of a checkout that moved", (t) => ({ ...t, result: { ...t.result, warnings: t.result.warnings.filter((w) => !w.startsWith("your checkout ")) } })],
  ];
  for (const [name, plant] of faults) {
    test(name, () => {
      const base = visited();
      assert.deepEqual(check(base), [], report(base, "the base trace violates the property"));
      assert.ok(check(plant(base)).length > 0, "the property did not catch the fault");
    });
  }
});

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

// ---------------------------------------------------------------- the v0.2.0 amendments (M6.20a, spec §16 AC4 rev 6.1, H1)
// Hand-built traces on the shapes M6.16 to M6.19 produce (guardian effects: `guardianEffect`; ledger writes: `writeLedger`; proposal
// writes: `proposalName`; checkpoints: `proposal.ts`). Each amendment has a control that passes and mutants that are the non-v0.2.0
// case and must still fail.

type AgentE = Extract<Effect, { kind: "agent" }>;
type WriteE = Extract<Effect, { kind: "writeFiles" }>;
const guardian = (n = 0): AgentE => ({ kind: "agent", model: "sdlc-hybrid-guardian", retries: 0, step: "guardian", worktree: null, session: `guardian-g${n}`, label: `guardian:-:${n}`, guides: [], prompt: "A worker asks.", schema: "ruling" });
const launchWrite = (files: Record<string, string>): WriteE => ({ kind: "writeFiles", target: "launch", worktree: null, files });
const proposalWrite = (q = "q1"): WriteE => launchWrite({ [`proposals/${q}.md`]: "# Proposal\n" });
const ledgerWrite = (): WriteE => launchWrite({ "ledger.json": "{}\n", "ledger.md": "| q |\n" });
const cp = (name: string): Effect => ({ kind: "checkpoint", name, prompt: "Approve?", context: [], view: null });
const ev = (label: string): Effect => ({ kind: "evidence", label, content: "x" });
const phaseE = (name: string): Effect => ({ kind: "phase", name });
const sh = (label: string, worktree: string | null): Effect => ({ kind: "shell", label, cmd: "true", bare: "true", worktree, timeoutMs: 1000 });
const ag = (step: AgentE["step"], label: string, worktree: string | null): Effect => ({ ...guardian(), step, label, worktree, session: null, schema: null });
const openAdj: Effect = { kind: "openWorktree", worktree: "slice-adj1" };
/** Inserts `add` right after the first effect with key `k` (before it: `where: "before"`). */
const insertAt = (t: Trace, k: string, add: Effect[], where: "before" | "after" = "after"): Trace =>
  withEffects(t, (es) => { const i = find(es, key(k), k); es.splice(where === "before" ? i : i + 1, 0, ...add); return es; });
/** An adjustment slice after the last commit of `rich`: the phase, the owner's checkpoint, the evidence, the open, the head, the work, the commit. */
const ADJUST_OPEN: Effect[] = [guardian(1), ledgerWrite(), ev("guardian:queue:1"), phaseE("adjust"), launchWrite({ "proposals/adjust.md": "# Adjust\n" }), cp("sdlc-adjust"), ag("plan", "plan:-:adj", null), ag("plan_review", "plan_review:-:adj", null), ev("plan:adjust"), openAdj, sh("slice-head:adj1:0", "slice-adj1"), ag("implement", "implement:adj1:0", "slice-adj1"), sh("commit-id:adj1:0", "slice-adj1")];
const withAdjust = (t: Trace, es: Effect[] = ADJUST_OPEN): Trace => insertAt(t, "commit-id:beta:0", es);
const all = (t: Trace): string[] => Object.entries(SYNC_PROPERTIES).flatMap(([n, c]) => c(t).map((v) => `${n}: ${v}`));
const caught = (prop: string, t: Trace, why: RegExp): void => {
  const found = SYNC_PROPERTIES[prop](t);
  assert.ok(found.some((v) => why.test(v)), report(t, `${prop} did not fail for ${why}: ${JSON.stringify(found)}`));
};

describe("M6.20a: the AC4 checkers amended for the v0.2.0 trace shapes (spec §16 rev 6.1, H1)", () => {

  describe("(1) orderOfPhases: design, plan, slices, [adjust], finalize", () => {
    test("control: an adjust phase between slices and finalize passes every property; so does the run without one", () => {
      assert.deepEqual(all(withAdjust(rich())), []);
      assert.deepEqual(SYNC_PROPERTIES[PHASES_IN_ORDER](rich()), []);
    });
    test("mutant: adjust after finalize, before slices, before plan, twice: each fails", () => {
      caught(PHASES_IN_ORDER, insertAt(rich(), "phase finalize", [phaseE("adjust")]), /phase adjust.*out of order/);
      caught(PHASES_IN_ORDER, insertAt(rich(), "phase slices", [phaseE("adjust")], "before"), /phase slices.*out of order/);
      caught(PHASES_IN_ORDER, insertAt(rich(), "phase plan", [phaseE("adjust")], "before"), /phase plan.*out of order/);
      caught(PHASES_IN_ORDER, withAdjust(rich(), [phaseE("adjust"), phaseE("adjust")]), /phase adjust.*repeated/);
    });
    test("mutant: an unknown phase name is no phase of the order", () => {
      caught(PHASES_IN_ORDER, withAdjust(rich(), [phaseE("review")]), /phase review/);
    });
  });

  describe("(2) sliceContiguity: a consult's interleave inside slice k's window", () => {
    const window = (t: Trace, add: Effect[]): Trace => insertAt(t, "implement:beta:0", add);
    const interleave = (): Effect[] => [guardian(0), proposalWrite("q1"), cp("sdlc-shift-q1"), guardian(1), ledgerWrite(), ev("guardian:1")];
    test("control: guardian agents, launch writes of proposals/q1.md, ledger.json and ledger.md, a checkpoint and evidence inside beta's window pass every property", () => {
      const t = window(rich(), interleave());
      assert.deepEqual(all(t), []);
      assert.ok(t.effects.some((e) => e.kind === "writeFiles" && "proposals/q1.md" in e.files));
    });
    test("control: a window that stops after the partial branch may carry the final ledger write before the usage", () => {
      assert.deepEqual(all(insertAt(exhausted(), "partial:beta:4", [ledgerWrite()])), []);
      assert.deepEqual(all(insertAt(window(exhausted(), interleave()), "partial:beta:4", [ledgerWrite()])), []);
    });
    const mutants: [string, Effect[], RegExp][] = [
      ["a non-guardian agent (design) with worktree null", [ag("design", "design:-:9", null)], /agent design:-:9 @-/],
      ["a non-guardian agent (recon) with worktree null", [ag("recon", "recon:-:9", null)], /recon:-:9/],
      ["a shell with worktree null", [sh("late:-:0", null)], /shell late:-:0 @-/],
      ["a guardian agent in another slice's scope", [{ ...guardian(), worktree: "slice-alpha" }], /names slice-alpha/],
      ["a guardian agent in a scope that is no slice's", [{ ...guardian(), worktree: "scratch" }], /names scratch/],
      ["a launch write of another file", [launchWrite({ "design.md": "x" })], /writeFiles launch @-/],
      ["a launch write of a proposal and a stray file", [launchWrite({ "proposals/q1.md": "x", "notes.md": "y" })], /writeFiles launch @-/],
      ["a launch write of proposals/adjust.md (not q<n>)", [launchWrite({ "proposals/adjust.md": "x" })], /writeFiles launch @-/],
      ["a launch write of proposals/qx.md", [launchWrite({ "proposals/qx.md": "x" })], /writeFiles launch @-/],
      ["an archive write of proposals/q1.md", [{ kind: "writeFiles", target: "archive", worktree: null, files: { "proposals/q1.md": "x" } }], /writeFiles archive @-/],
      ["an archive write of the ledger pair", [{ kind: "writeFiles", target: "archive", worktree: null, files: { "ledger.json": "{}", "ledger.md": "x" } }], /writeFiles archive @-/],
      ["a worktree write of proposals/q1.md", [{ kind: "writeFiles", target: "worktree", worktree: null, files: { "proposals/q1.md": "x" } }], /writeFiles worktree @-/],
      ["a launch write of proposals/q1.md that names another slice", [{ ...proposalWrite(), worktree: "slice-alpha" }], /names slice-alpha/],
      ["a launch write of x/proposals/q1.md (prefix)", [launchWrite({ "x/proposals/q1.md": "x" })], /writeFiles launch @-/],
      ["a launch write of proposals/q1.md.bak (suffix)", [launchWrite({ "proposals/q1.md.bak": "x" })], /writeFiles launch @-/],
      ["a launch write of ledger.json alone", [launchWrite({ "ledger.json": "{}" })], /writeFiles launch @-/],
      ["a launch write of ledger.md alone", [launchWrite({ "ledger.md": "x" })], /writeFiles launch @-/],
      ["a launch write of a proposal and ledger.json", [launchWrite({ "proposals/q1.md": "x", "ledger.json": "{}" })], /writeFiles launch @-/],
      ["a launch write of two proposals", [launchWrite({ "proposals/q1.md": "x", "proposals/q2.md": "y" })], /writeFiles launch @-/],
      ["the ledger pair and a proposal", [launchWrite({ "ledger.json": "{}", "ledger.md": "x", "proposals/q1.md": "y" })], /writeFiles launch @-/],
      ["an empty launch write", [launchWrite({})], /writeFiles launch @-/],
      ["the archive write", [{ kind: "writeFiles", target: "archive", worktree: null, files: { "ledger.json": "{}" } }], /writeFiles archive @-/],
      ["a worktree write of ledger.json", [{ kind: "writeFiles", target: "worktree", worktree: null, files: { "ledger.json": "{}" } }], /writeFiles worktree @-/],
      ["a launch write of ledger.json that names another slice", [{ ...ledgerWrite(), worktree: "slice-alpha" }], /names slice-alpha/],
    ];
    for (const [name, add, why] of mutants) test(`mutant: ${name}`, () => caught(CONTIGUOUS, window(rich(), add), why));
    test("a foreign effect is a violation only inside a window: after alpha's commit it is outside any", () => {
      assert.deepEqual(SYNC_PROPERTIES[CONTIGUOUS](insertAt(rich(), "commit-id:alpha:1", [sh("late:-:0", null)])), []);
      caught(CONTIGUOUS, insertAt(rich(), "commit-id:alpha:1", [sh("late:-:0", null)], "before"), /late:-:0/);
    });
    test("mutant: an effect other than the final ledger write between the partial branch and the usage", () => {
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [sh("late:-:0", null)]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [guardian(0)]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [ledgerWrite(), ledgerWrite()]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [ledgerWrite(), sh("late:-:0", null)]), /partial branch is not directly before the usage/);
    });
    test("mutant: a ledger write that is not the final one (one file, or a proposal) after the partial branch", () => {
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [launchWrite({ "ledger.json": "{}" })]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [proposalWrite()]), /partial branch is not directly before the usage/);
      const pair = { "ledger.json": "{}\n", "ledger.md": "| q |\n" };
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [{ kind: "writeFiles", target: "archive", worktree: null, files: pair }]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [{ kind: "writeFiles", target: "worktree", worktree: null, files: pair }]), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [{ ...ledgerWrite(), worktree: "slice-beta" }]), /partial branch is not directly before the usage/);
    });
    test("mutant: the partial branch and the ledger write without the usage, or slice work after the ledger write", () => {
      caught(CONTIGUOUS, withEffects(insertAt(exhausted(), "partial:beta:4", [ledgerWrite()]), (es) => es.filter((e) => e.kind !== "usage")), /partial branch is not directly before the usage/);
      caught(CONTIGUOUS, insertAt(exhausted(), "partial:beta:4", [ledgerWrite(), sh("slice-work:beta:5", "slice-beta")]), /partial branch is not directly before the usage/);
    });
  });

  describe("(3) checkpointsBeforeOpen: sdlc-shift-q<n> and sdlc-adjust are exempt, sdlc-adjust only after phase adjust", () => {
    test("control: sdlc-shift-q1 and sdlc-shift-q12 after the first open, sdlc-adjust after phase adjust", () => {
      assert.deepEqual(SYNC_PROPERTIES[CP_BEFORE_OPEN](insertAt(rich(), "implement:alpha:0", [cp("sdlc-shift-q1"), cp("sdlc-shift-q12")])), []);
      assert.deepEqual(SYNC_PROPERTIES[CP_BEFORE_OPEN](withAdjust(rich())), []);
    });
    for (const name of ["sdlc-adjust-x", "sdlc-adjust-assess-x", "sdlc-shift", "sdlc-shift-q", "sdlc-shift-q1x", "sdlc-shift-1", "xsdlc-shift-q1", "sdlc-approve-design", "sdlc-raise-critical", "sdlc-whatever"]) {
      test(`mutant: a checkpoint ${name} after the first openWorktree`, () => caught(CP_BEFORE_OPEN, insertAt(rich(), "implement:alpha:0", [cp(name)]), new RegExp(`checkpoint ${name}`)));
    }
    test("mutant: sdlc-adjust after the first openWorktree and before any phase adjust", () => {
      caught(CP_BEFORE_OPEN, insertAt(rich(), "implement:alpha:0", [cp("sdlc-adjust")]), /checkpoint sdlc-adjust/);
      caught(CP_BEFORE_OPEN, withAdjust(rich(), [cp("sdlc-adjust"), phaseE("adjust")]), /checkpoint sdlc-adjust/);
    });
    test("mutant: sdlc-adjust before the first open without phase adjust (in the plan phase, or in a run with no open)", () => {
      caught(CP_BEFORE_OPEN, insertAt(rich(), "evidence plan", [cp("sdlc-adjust")], "before"), /checkpoint sdlc-adjust/);
      caught(CP_BEFORE_OPEN, { ...rich(), effects: [sh("launch-head", null), cp("sdlc-adjust"), { kind: "usage" }] }, /checkpoint sdlc-adjust/);
    });
  });

  describe("(4) openBeforeSliceWork: an open after the first slice work only after phase adjust and evidence plan:adjust", () => {
    test("control: the adjustment slice's open after phase adjust and evidence plan:adjust", () => {
      assert.deepEqual(SYNC_PROPERTIES[OPEN_FIRST](withAdjust(rich())), []);
    });
    test("mutant: an open after slice work with neither", () => {
      caught(OPEN_FIRST, withAdjust(rich(), [openAdj]), /openWorktree slice-adj1.*not after phase adjust and evidence plan:adjust/);
    });
    test("mutant: phase adjust without the evidence plan:adjust", () => caught(OPEN_FIRST, withAdjust(rich(), [phaseE("adjust"), openAdj]), /openWorktree slice-adj1/));
    test("mutant: the evidence plan:adjust after the open (phase adjust, open, plan:adjust)", () => caught(OPEN_FIRST, withAdjust(rich(), [phaseE("adjust"), openAdj, ev("plan:adjust")]), /openWorktree slice-adj1/));
    test("mutant: the evidence plan:adjust without phase adjust", () => caught(OPEN_FIRST, withAdjust(rich(), [ev("plan:adjust"), openAdj]), /openWorktree slice-adj1/));
    test("mutant: the evidence plan:adjust before phase adjust", () => caught(OPEN_FIRST, withAdjust(rich(), [ev("plan:adjust"), phaseE("adjust"), openAdj]), /openWorktree slice-adj1/));
    test("mutant: another evidence label (plan) after phase adjust", () => caught(OPEN_FIRST, withAdjust(rich(), [phaseE("adjust"), ev("plan"), openAdj]), /openWorktree slice-adj1/));
    test("mutant: a phase other than adjust before the evidence", () => caught(OPEN_FIRST, withAdjust(rich(), [phaseE("finalize"), ev("plan:adjust"), openAdj]), /openWorktree slice-adj1/));
    test("mutant: the ordinary late open (slice beta after alpha's turn) stays caught on a trace that has adjust elsewhere", () => {
      const t = withEffects(withAdjust(rich()), (es) => move(es, find(es, key("open slice-beta")), find(es, key("implement:alpha:0")), "after"));
      caught(OPEN_FIRST, t, /openWorktree slice-beta/);
    });
  });

  describe("(5) languages:-:0 directly after the launch HEAD read, before the recon agent", () => {
    test("control: the base runs, and a run whose launch HEAD read failed (launch-head, usage)", () => {
      assert.deepEqual(SYNC_PROPERTIES[LANGUAGES_FIRST](rich()), []);
      assert.deepEqual(SYNC_PROPERTIES[LANGUAGES_FIRST]({ ...rich(), effects: [sh("launch-head", null), { kind: "usage" }] }), []);
    });
    test("mutant: the listing is missing", () => caught(LANGUAGES_FIRST, withEffects(rich(), (es) => es.filter((e) => !key("languages:-:0")(e))), /not the language listing directly after/));
    test("mutant: the listing after the design phase announcement", () => caught(LANGUAGES_FIRST, withEffects(rich(), (es) => move(es, 1, 2, "after")), /not the language listing directly after/));
    test("mutant: the listing after recon", () => caught(LANGUAGES_FIRST, withEffects(rich(), (es) => move(es, 1, find(es, key("recon:-:0")), "after")), /recon agent runs before the language listing/));
    test("mutant: a second listing under another index label (languages:-:1)", () => caught(LANGUAGES_FIRST, insertAt(rich(), "recon:-:0", [sh("languages:-:1", null)]), /language listing is not directly after/));
    test("mutant: the listing twice", () => caught(LANGUAGES_FIRST, insertAt(rich(), "recon:-:0", [sh("languages:-:0", null)]), /language listing is not directly after/));
    test("mutant: the listing in a slice scope", () => caught(LANGUAGES_FIRST, withEffects(rich(), (es) => at(es, 1, (e) => inScope(e, "slice-alpha"))), /not the language listing directly after/));
    test("mutant: an agent between the launch HEAD read and the listing", () => caught(LANGUAGES_FIRST, insertAt(rich(), "launch-head", [ag("recon", "recon:-:0", null)]), /not the language listing directly after/));
  });
});

// ---------------------------------------------------------------- the consult properties (M6.21a) catch planted mutations

describe("the consult properties of the slices phase catch planted mutations (spec R7, §5.6, AC15; M6.21a)", () => {
  /** Alpha's red turn asks one blocking question; the guardian answers it (S1). */
  const asked = (): Trace => sim.runScripted(infoOf({ name: "asked", status: "completed" }), { "implement:alpha:0": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED) });
  const caughtC = (t: Trace, why: RegExp): void => {
    const found = consultViolations(t);
    assert.ok(found.some((v) => why.test(v)), report(t, `not caught (${why}): ${JSON.stringify(found)}`));
  };
  const isLedger = (e: Effect): boolean => isLedgerPair(e);
  const mapFirst = (t: Trace, p: (e: Effect) => boolean, f: (e: Effect) => Effect): Trace => {
    const i = t.effects.findIndex(p);
    assert.ok(i >= 0, "the base trace has the effect to plant on");
    return withEffects(t, (es) => es.map((e, k) => (k === i ? f(e) : e)));
  };
  const drop = (t: Trace, p: (e: Effect) => boolean): Trace => {
    assert.ok(t.effects.some(p), "the base trace has the effect to drop");
    return withEffects(t, (es) => es.filter((e) => !p(e)));
  };

  test("control: the base trace has a consult and an answer, and passes", () => {
    const t = asked();
    assert.ok(t.effects.some(isGuardianAgent) && t.effects.some(isAnswerSend), report(t, "no consult"));
    assert.deepEqual(consultViolations(t), []);
  });
  test("mutant: a guardian agent in the slice's scope", () => caughtC(mapFirst(asked(), isGuardianAgent, (e) => ({ ...e, worktree: "slice-alpha" }) as Effect), /runs in slice-alpha/));
  test("mutant: a guardian agent on another handle", () => caughtC(mapFirst(asked(), isGuardianAgent, (e) => ({ ...e, session: "guardian-g2" }) as Effect), /on the handle guardian-g2/));
  test("mutant: no ledger write after the guardian's result", () => caughtC(drop(asked(), isLedger), /no ledger write before/));
  test("mutant: the answer on another handle, or outside the slice", () => {
    caughtC(mapFirst(asked(), isAnswerSend, (e) => ({ ...e, session: "alpha-a1" }) as Effect), /the answer on alpha-a1/);
    caughtC(mapFirst(asked(), isAnswerSend, (e) => ({ ...e, worktree: null }) as Effect), /the answer on alpha-a0 in null/);
  });
  test("mutant: the answer without the consult's evidence before it", () => caughtC(drop(asked(), (e) => e.kind === "evidence" && e.label === "guardian:1"), /does not follow a consult's evidence/));
  test("mutant: the answer naming no turn", () => caughtC(mapFirst(asked(), isAnswerSend, (e) => ({ ...e, prompt: `${ANSWER_HEAD}\nunit: x` }) as Effect), /the answer names no turn/));
  test("mutant: a send not counted, or past the limit", () => {
    const t = asked();
    caughtC({ ...t, run: { ...t.run, guardian: { ...t.run.guardian, consults: 0 } } }, /1 guardian sends, 0 counted/);
    caughtC(withCfg(withEffects(t, (es) => { const g = es.find(isGuardianAgent) as Effect; es.splice(es.indexOf(g), 0, g, g); return es; }), (c) => { c.workflows.hybrid.guardian.maxConsults = 1; }), /3 guardian sends with maxConsults 1/);
  });
  test("mutant: an issued id without its ledger entry, a queued id that is no queued entry", () => {
    const t = asked();
    caughtC({ ...t, run: { ...t.run, ledger: [] } }, /ledger ids  for 1 issued/);
    caughtC({ ...t, run: { ...t.run, queue: ["q1"] } }, /queued q1 is no queued ledger entry/);
  });
  test("mutant: the guardian off, yet a consult", () => caughtC(withCfg(asked(), (c) => { c.workflows.hybrid.guardian.enable = false; }), /the guardian is off/));
  test("mutant: two guardian-off warnings, or one with the guardian on", () => {
    const t = asked();
    const w = "guardian off: the workers' questions are dropped (first: unit (alpha, attempt 0))";
    caughtC({ ...t, result: { ...t.result, warnings: [w] } }, /1 guardian-off warnings with the guardian on/);
    caughtC(withCfg({ ...t, result: { ...t.result, warnings: [w, w] } }, (c) => { c.workflows.hybrid.guardian.enable = false; }), /2 guardian-off warnings with the guardian off/);
  });
  test("mutant: a fatal guardian code that stops the run", () => {
    const t = asked();
    caughtC({ ...t, result: { ...t.result, status: "human_stop", message: "guardian: RESUME_STATE: no record" } }, /a fatal guardian code ended human_stop/);
  });
  test("mutant: a red check right after a blocking question", () => {
    const t = rich();
    const i = t.steps.findIndex((s) => s.effect.kind === "agent" && s.effect.step === "implement");
    caughtC({ ...t, steps: t.steps.map((s, k) => (k === i ? { ...s, result: asksQ(true) } : s)) }, /red-check:alpha:0 after a blocking question/);
  });
  /** Questions of every way (M6.21a review M1), queueMax 2: alpha's red turn asks `unit` (blocking, q1) and `aside` (q2, queued);
   * the green turn asks `aside` again (merged: q2 gains the green source); the pre_review's chunk asks `r` (q3, queued); the
   * final_review's chunk asks `late`, which the full queue drops by name. */
  const NB = (id: string, question: string) => ({ id, blocking: false, kind: "gap" as const, question, evidence: "", proposedDefault: "as is" });
  const questioned = (policy?: sim.Policy): Trace =>
    sim.runScripted(infoOf({ name: "questioned", status: "completed", cfg: (c) => { c.workflows.hybrid.guardian.queueMax = 2; } }), {
      "implement:alpha:0": (n) =>
        n === 0 ? ok({ claimedPassed: false, summary: "asking", questions: [{ id: "unit", blocking: true, kind: "gap", question: "Seconds?", evidence: "", proposedDefault: "s" }, NB("aside", "Also a directory?")] })
        : n === 2 ? ok({ claimedPassed: false, summary: "green", questions: [NB("aside", "Also  a directory?")] }) : IMPLEMENTED,
      "pre_review:alpha:0:1": ok({ verdict: "pass", findings: [], questions: [NB("r", "Why?")] }),
      "final_review:alpha:0:1": ok({ verdict: "pass", findings: [], questions: [NB("late", "And later?")] }),
    }, policy);
  /** The queue consult's batch fails twice: its queued entries stay `queue`, `unassessed` (M6.26: the simulated guardian answers queue batches). */
  const queueDown: sim.Policy = (e) => (e.kind === "agent" && e.schema === "queueRuling" ? err("AGENT_FAILED", "down") : undefined);
  const withRun = (t: Trace, f: (r: Trace["run"]) => Partial<Trace["run"]>): Trace => ({ ...t, run: { ...t.run, ...f(t.run) } });

  test("control: the questioned trace holds a blocking entry, a merged one, a review's, a drop by name, and passes", () => {
    const t = questioned();
    // the ledger in entry order: a queued question at once, an asked one when its consult has ruled
    // (the queue consult of the phase adjust rules q2 and q3: route guardian, disposed backlog)
    assert.deepEqual(t.run.ledger.map((e) => [e.qid, e.ref, e.sources.length, e.route, e.decision]), [["q2", "aside", 2, "guardian", "backlog"], ["q1", "unit", 1, "guardian", "answered"], ["q3", "r", 1, "guardian", "backlog"]]);
    assert.ok(t.run.warnings.some((w) => w.startsWith("guardian queue full (queueMax 2): 1 question not queued: late (alpha, attempt 0)")), report(t, "no drop"));
    assert.deepEqual(consultViolations(t), []);
  });
  test("mutant: a queued question lost (its entry and its queue place)", () => {
    caughtC(withRun(questioned(), (r) => ({ ledger: r.ledger.filter((e) => e.qid !== "q3"), queue: r.queue.filter((q) => q !== "q3") })), /non-blocking r \(alpha, attempt 0, pre_review#1\) is neither queued nor dropped by name/);
  });
  test("mutant: a merged question's second source lost, or listed twice, or one no worker asked from", () => {
    const t = questioned();
    const q2 = (f: (s: LedgerSource[]) => LedgerSource[]) => withRun(t, (r) => ({ ledger: r.ledger.map((e): LedgerEntry => (e.qid === "q2" ? { ...e, sources: f([...e.sources]) } : e)) }));
    caughtC(q2((s) => s.slice(0, 1)), /non-blocking aside \(alpha, attempt 0, green\) is neither queued nor dropped by name/);
    caughtC(q2((s) => [...s, s[0]]), /q2 lists a source twice/);
    caughtC(q2((s) => [s[0], { ...s[1], attempt: 1 }]), /q2 has a source no worker asked it from/);
  });
  test("mutant: a drop without its name, or a name no worker asked", () => {
    caughtC(withRun(questioned(), (r) => ({ warnings: r.warnings.filter((w) => !w.startsWith("guardian queue full ")) })), /non-blocking late \(alpha, attempt 0, final_review#1\) is neither queued nor dropped by name/);
    caughtC(withRun(questioned(), (r) => ({ warnings: [...r.warnings, "guardian queue full (queueMax 2): 1 question not queued: ghost (beta, attempt 0)"] })), /dropped by name, never asked: ghost \(beta, attempt 0\)/);
  });
  test("mutant: a blocking question entered with another source, or not at all; an entry no worker asked", () => {
    const t = questioned();
    caughtC(withRun(t, (r) => ({ ledger: r.ledger.map((e): LedgerEntry => (e.qid === "q1" ? { ...e, sources: [{ ...e.sources[0], turn: "green" }] } : e)) })), /blocking unit \(alpha, attempt 0, red\) has no ledger entry of its own/);
    caughtC(withRun(t, (r) => ({ ledger: r.ledger.filter((e) => e.qid !== "q1") })), /blocking unit \(alpha, attempt 0, red\) has no ledger entry of its own/);
    caughtC(withRun(t, (r) => ({ ledger: [...r.ledger, { ...(r.ledger.find((e) => e.qid === "q1") as LedgerEntry), qid: "q4" }], questions: 4 })), /q4 is a blocking entry no worker asked/);
  });
  test("mutant: a question of a review chunk the machine never heard (a result's question not in the ledger)", () => {
    const t = questioned();
    const i = t.steps.findIndex((s) => s.effect.kind === "agent" && s.effect.label === "final_review:beta:0:1");
    assert.ok(i > 0);
    caughtC({ ...t, steps: t.steps.map((s, k) => (k === i ? { ...s, result: ok({ verdict: "pass", findings: [], questions: [NB("unheard", "Heard?")] }) } : s)) }, /non-blocking unheard \(beta, attempt 0, final_review#1\) is neither queued nor dropped by name/);
  });
  test("mutant: a queued entry missing from the queue (before the queue consult), or left in it (after; M6.22)", () => {
    const t = questioned(queueDown);
    // the run as it stood before the phase adjust: its effects up to it, every queued entry still in the queue
    const k = t.effects.findIndex((e) => e.kind === "phase" && e.name === "adjust");
    assert.ok(k > 0);
    const before: Trace = { ...t, effects: t.effects.slice(0, k), steps: t.steps.slice(0, k), run: { ...t.run, queue: ["q2", "q3"] } };
    assert.deepEqual(questionViolations(before), []);
    caughtC(withRun(before, (r) => ({ queue: r.queue.filter((q) => q !== "q2") })), /queued q2 is not in the queue once/);
    caughtC(withRun(t, () => ({ queue: ["q2"] })), /queued q2 is still in the queue after the queue consult/);
  });
  test("mutant: more answer sends in one turn than maxRoundsPerTurn", () => {
    const t = withCfg(asked(), (c) => { c.workflows.hybrid.guardian.maxRoundsPerTurn = 1; });
    assert.deepEqual(consultViolations(t), []);
    caughtC(withEffects(t, (es) => { const a = es.find(isAnswerSend) as Effect; es.splice(es.indexOf(a), 0, a); return es; }), /2 answer sends at implement:alpha:0 red with maxRoundsPerTurn 1/);
  });
  test("mutant: a limit message with another count; a consult stop that is not human_stop, or without the partial branch of an accepted slice", () => {
    const t = asked();
    caughtC({ ...t, result: { ...t.result, message: "guardian consult limit 20 reached (7 guardian consults this run); question q1 still blocking" } }, /the limit message names 20 and 7/);
    caughtC({ ...t, result: { ...t.result, status: "failed", message: "guardian: AGENT_FAILED: x; question q1 still blocking" } }, /a consult stop ended failed/);
    caughtC({ ...t, result: { ...t.result, status: "human_stop", message: "guardian: AGENT_FAILED: x; question q1 still blocking" } }, /a consult stop with 2 accepted slices made no partial branch/);
  });
});

// ---------------------------------------------------------------- runs with an adjustment slice (M6.23)

describe("the consult and AC4 properties on runs with an adjustment slice (spec §5.6 (4)–(8), Consult count and limit; M6.23)", () => {
  const gamma = slice("gamma", { covers: ["AC-1"] });
  const aside = ok({ claimedPassed: false, summary: "wrote the tests", questions: [{ id: "aside", blocking: false, kind: "gap", question: "Log the copy?", evidence: "", proposedDefault: "no" }] });
  /** The guardian: the queue consult disposes every id `adjustment` and proposes the adjustment, the assess-only consult
   * disposes every id backlog; a blocking consult is the simulated world's (S1 on each asked id). */
  const guardianOf = (): sim.Policy => {
    let k = 0;
    return (e) => {
      if (e.kind !== "agent" || e.schema !== "queueRuling") return undefined;
      const ids = /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(e.prompt)?.[1].split(", ") ?? [];
      assert.ok(ids.length > 0, e.prompt);
      const first = k++ === 0;
      return {
        ok: true,
        value: {
          rulings: ids.map((id) => sim.s1Ruling(id)),
          dispositions: ids.map((id) => ({ id, disposition: first ? "adjustment" : "backlog", why: `why ${id}` })),
          adjustment: first ? { goal: "Log the copy", rationale: "alpha asked", ids } : null,
        },
        contextTokens: 1000,
      };
    };
  };
  /** alpha's red turn queues q1, the queue consult adjusts, the planner answers gamma; gamma's implement handle answers `turns`. */
  const adjusted = (turns: (n: number) => EffectResult, cfg: (c: SdlcConfig) => void = () => {}, over: Script = {}): Trace =>
    sim.runScripted(infoOf({ name: "adjusted", status: "completed", cfg }), {
      "implement:alpha:0": (n) => (n === 0 ? aside : IMPLEMENTED),
      "plan:-:adj": ok({ slices: [gamma], suiteCheck: "npm test" }),
      "implement:gamma:0": turns,
      ...over,
    }, guardianOf());
  const all = (t: Trace): string[] => [...consultViolations(t), ...Object.entries(SYNC_PROPERTIES).flatMap(([name, c]) => c(t).map((v) => `${name}: ${v}`))];
  const caughtA = (t: Trace, why: RegExp): void => {
    const found = consultViolations(t);
    assert.ok(found.some((v) => why.test(v)), report(t, `not caught (${why}): ${JSON.stringify(found)}`));
  };
  const withRun = (t: Trace, f: (r: Trace["run"]) => Partial<Trace["run"]>): Trace => ({ ...t, run: { ...t.run, ...f(t.run) } });
  /** Two blocking rounds in gamma's red turn (queueMax 1: the queue consult's bound is 2 sends). */
  const twoRounds = (): Trace => adjusted((n) => (n <= 1 ? asksQ(true) : n === 2 ? ok({ claimedPassed: false, summary: "wrote the tests" }) : IMPLEMENTED),
    (c) => { c.workflows.hybrid.guardian.queueMax = 1; });
  /** gamma's red turn queues q2; the assess-only consult takes it. */
  const assessed = (): Trace => adjusted((n) => (n === 0 ? aside : IMPLEMENTED));
  /** gamma's red turn queues q2, then its check fails on the one rung: the run stops inside gamma. */
  const stopped = (): Trace => adjusted((n) => (n === 0 ? aside : IMPLEMENTED), (c) => {
    for (const t of TIERS) c.workflows.hybrid.ladder[t] = ["sdlc-hybrid-fix1"];
    c.workflows.hybrid.localRetryCap = 1;
  }, { "check:gamma:0": shell(1, "FAIL\n") });

  test("control: the adjustment slice's two blocking consults count as slice sends, not as queue consult sends; every property holds", () => {
    const t = twoRounds();
    assert.equal(t.result.status, "completed", report(t, "not completed"));
    assert.deepEqual(t.effects.filter(isGuardianAgent).map((e) => e.schema), ["queueRuling", "ruling", "ruling"]);
    assert.deepEqual(t.result.slices.map((s) => s.id), ["alpha", "beta", "gamma"]);
    assert.deepEqual(all(t), [], report(t, "properties"));
  });
  test("control: the adjustment slice's queued question leaves the queue at the assess-only consult; every property holds", () => {
    const t = assessed();
    assert.equal(t.result.status, "completed", report(t, "not completed"));
    assert.deepEqual(t.effects.filter(isGuardianAgent).map((e) => e.schema), ["queueRuling", "queueRuling"]);
    assert.deepEqual(t.run.queue, []);
    assert.deepEqual(t.run.ledger.map((e) => [e.qid, e.sources[0].sliceId, e.decision]), [["q1", "alpha", "adjustment"], ["q2", "gamma", "backlog"]]);
    assert.deepEqual(all(t), [], report(t, "properties"));
  });
  test("control: a run that stops inside the adjustment slice keeps its queued question in the queue; every property holds", () => {
    const t = stopped();
    assert.equal(t.result.status, "human_stop", report(t, "not stopped"));
    assert.deepEqual(t.run.queue, ["q2"]);
    assert.deepEqual(all(t), [], report(t, "properties"));
  });
  test("mutant: the adjustment slice's blocking sends past the limit", () => caughtA(withCfg(twoRounds(), (c) => { c.workflows.hybrid.guardian.maxConsults = 0; }), /2 guardian sends with maxConsults 0/));
  test("mutant: a queue-schema send before phase adjust", () => {
    caughtA(withEffects(twoRounds(), (es) => move(es, es.findIndex((e) => isGuardianAgent(e) && e.schema === "queueRuling"), es.findIndex((e) => e.kind === "phase" && e.name === "adjust"), "before")),
      /a queue-schema guardian send before phase adjust/);
  });
  test("mutant: more assess-only sends than its batches allow", () => {
    const t = withCfg(assessed(), (c) => { c.workflows.hybrid.guardian.queueMax = 1; });
    assert.deepEqual(consultViolations(t), []);
    caughtA(withEffects(t, (es) => { const g = es.findLast((e) => isGuardianAgent(e)) as Effect; es.push(g, g); return es; }), /3 assess-only consult sends with queueMax 1/);
  });
  test("mutant: a queue-schema send inside the adjustment slice's attempts (before its commit), or a slice that never committed", () => {
    const sendAt = (es: Effect[]): number => es.findLastIndex((e) => isGuardianAgent(e) && e.schema === "queueRuling");
    const commitAt = (es: Effect[]): number => es.findIndex((e) => e.kind === "shell" && e.label === "commit-id:gamma:0");
    const inside = withEffects(assessed(), (es) => move(es, sendAt(es), commitAt(es), "before"));
    caughtA(inside, /a queue-schema guardian send inside the adjustment slice's attempts/);
    const never = withEffects(assessed(), (es) => es.filter((e) => !(e.kind === "shell" && e.label === "commit-id:gamma:0")));
    caughtA(never, /a queue-schema guardian send inside the adjustment slice's attempts/);
  });
  test("mutant: the adjustment slice's queued question left in the queue after the assess-only consult, or missing before it", () => {
    // q2's entry as the slices phase queued it (route queue, unassessed), still in the queue: the assess-only consult never took it
    const unassessed = (r: Trace["run"]): Partial<Trace["run"]> => ({
      queue: ["q2"],
      ledger: r.ledger.map((e) => (e.qid === "q2" ? { ...e, ruling: null, shift: null, route: "queue" as const, decision: "unassessed" as const, decidedBy: "machine" as const, consult: null, generation: null } : e)),
    });
    caughtA(withRun(assessed(), unassessed), /queued q2 is still in the queue after the queue consult/);
    caughtA(withRun(assessed(), () => ({ queue: ["q2"] })), /queued q2 is no queued ledger entry/);
    caughtA(withRun(stopped(), () => ({ queue: [] })), /queued q2 is not in the queue once/);
  });
});

// ---------------------------------------------------------------- the fix turn and the scope (M6.21b) catch planted mutations

describe("the fix turn's and the scope properties catch planted mutations (spec R7, §5.6 Applying, H3; M6.21b)", () => {
  const caughtC = (t: Trace, why: RegExp): void => {
    const found = consultViolations(t);
    assert.ok(found.some((v) => why.test(v)), report(t, `not caught (${why}): ${JSON.stringify(found)}`));
  };
  const withRun = (t: Trace, f: (r: Trace["run"]) => Partial<Trace["run"]>): Trace => ({ ...t, run: { ...t.run, ...f(t.run) } });
  const mapAt = (t: Trace, p: (e: Effect) => boolean, f: (e: Effect) => Effect): Trace => {
    const i = t.effects.findIndex(p);
    assert.ok(i >= 0, report(t, "the base trace has the effect to plant on"));
    return withEffects(t, (es) => es.map((e, k) => (k === i ? f(e) : e)));
  };
  /** Attempt 0's check fails; the fix turn (attempt 1) asks one blocking question; the guardian answers it on the fix handle. */
  const fixAsked = (): Trace => sim.runScripted(infoOf({ name: "fix asks", status: "completed" }), {
    "check:alpha:0": shell(1, "FAIL: assertion\n"), "fix:alpha:1": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED),
  });
  const isFixAnswer = (e: Effect): boolean => isAnswerSend(e) && e.step === "fix";

  test("control: the fix trace has a consult and an answer on the fix handle, and passes", () => {
    const t = fixAsked();
    assert.ok(t.effects.some(isFixAnswer), report(t, "no fix answer"));
    assert.deepEqual(consultViolations(t), []);
    assert.deepEqual(violations(t), []);
  });
  test("mutant: the fix answer on the implement handle", () => caughtC(mapAt(fixAsked(), isFixAnswer, (e) => ({ ...e, session: "alpha-a1" }) as Effect), /the answer on alpha-a1/));
  test("mutant: the fix answer naming the green turn", () => {
    const t = mapAt(fixAsked(), isFixAnswer, (e) => ({ ...e, prompt: (e as AgentEffect).prompt.replace("Continue the fix turn", "Continue the green turn") }) as Effect);
    caughtC(t, /names no turn of its fix handle/);
  });
  test("mutant: the checkout read right after a blocking fix result", () => {
    const t = fixAsked();
    const i = t.steps.findIndex((s, k) => isFixAnswer(s.effect) && t.effects[k + 1]?.kind === "shell");
    assert.ok(i > 0);
    caughtC({ ...t, steps: t.steps.map((s, k) => (k === i ? { ...s, result: asksQ(true) } : s)) }, /head:alpha:1 after a blocking question/);
  });
  test("mutant: the fix turn's question entered with the implement source", () => {
    const t = withRun(fixAsked(), (r) => ({ ledger: r.ledger.map((e): LedgerEntry => ({ ...e, sources: [{ ...e.sources[0], step: "implement", turn: "green" }] })) }));
    caughtC(t, /blocking unit \(alpha, attempt 1, fix\) has no ledger entry of its own/);
  });

  /** Alpha's red turn asks for `src/extra.ts`; the guardian rules S2 (or the owner S3 past the bound), the worker edits it. */
  const scoped = (cfg?: (c: SdlcConfig) => void): Trace => sim.runScripted(infoOf({ name: "scoped", status: "completed", cfg }), {
    "implement:alpha:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED), "guardian:-:1": scopeSays(2), "status:alpha:0": withExtra("alpha"), "diff:alpha:0": extraDiff("alpha"),
  });
  const beyond = (): Trace => scoped((c) => { c.slices.maxFiles = 1; });
  const isCheck = (e: Effect): boolean => e.kind === "shell" && e.label === "check:alpha:0";

  test("control: the S2 trace extends alpha and passes; so does the trace past the bound, where nothing is added", () => {
    const t = scoped();
    assert.deepEqual(t.run.plan?.slices[0].files, ["src/alpha.ts", sim.EXTRA_PATH]);
    assert.ok(t.effects.some(isCheck));
    assert.deepEqual(consultViolations(t), []);
    assert.deepEqual(violations(t), []);
    const b = beyond();
    assert.deepEqual(b.run.plan?.slices[0].files, ["src/alpha.ts"]);
    assert.ok(!b.effects.some(isCheck) && b.effects.some((e) => e.kind === "checkpoint" && e.name === "sdlc-shift-q1"), report(b, "no refused path"));
    assert.deepEqual(consultViolations(b), []);
  });
  test("mutant: the plan without the extension", () => caughtC(withRun(scoped(), () => ({ plan: PLAN })), /the plan's slice alpha is \[\["src\/alpha.ts"\]/));
  test("mutant: the extension in beta, not in the asking slice", () => {
    const t = withRun(scoped(), () => ({ plan: { ...PLAN, slices: [{ ...PLAN.slices[0], files: [...PLAN.slices[0].files, sim.EXTRA_PATH] }, { ...PLAN.slices[1], files: [...PLAN.slices[1].files, sim.EXTRA_PATH] }] } }));
    caughtC(t, /the plan's slice beta is/);
  });
  test("mutant: the extension applied past the file bound", () => {
    const b = beyond();
    caughtC(withRun(b, (r) => ({ plan: r.plan === null ? null : { ...r.plan, slices: r.plan.slices.map((s, k) => (k === 0 ? { ...s, files: [...s.files, sim.EXTRA_PATH] } : s)) } })), /the plan's slice alpha is/);
  });
  test("mutant: an entry whose scopeDelta is not the applied one", () => {
    caughtC(withRun(scoped(), (r) => ({ ledger: r.ledger.map((e): LedgerEntry => ({ ...e, scopeDelta: [] })) })), /q1's scopeDelta \[\] is not the applied/);
  });
  test("mutant: the scope gate takes a path the slice does not hold (the ruling added nothing)", () => {
    const t = withRun(scoped(), (r) => ({ plan: PLAN, ledger: r.ledger.map((e): LedgerEntry => (e.ruling === null ? e : { ...e, ruling: { ...e.ruling, addPaths: [] }, scopeDelta: [] })) }));
    caughtC(t, /status:alpha:0 lists src\/extra.ts outside the scope, yet the check follows/);
  });
  test("mutant: the scope gate refuses a listing within the extended scope", () => {
    caughtC(mapAt(scoped(), isCheck, (e) => ({ ...e, label: "verify:alpha:1" }) as Effect), /status:alpha:0 lists only paths of the scope, yet no check follows/);
  });

  // the guides of a handle the consult extended with a path of another language (M6.21b review M2)
  const nixScoped = (): Trace => sim.runScripted(infoOf({ name: "nix scoped", status: "completed" }), {
    "implement:alpha:0": (n) => (n === 0 ? EXTRA_Q : IMPLEMENTED),
    "guardian:-:1": guardianSays({ shiftTier: 2, flags: { ...S3_FLAGS, changesAcceptance: false, needsScope: true }, addPaths: [{ path: sim.EXTRA_PATH_NIX, role: "file" }] }),
    "status:alpha:0": shell(0, ["src/alpha.ts", sim.EXTRA_PATH_NIX, "test/alpha.test.ts"].map((p) => `?? ${p}\u0000`).join("")),
    "diff:alpha:0": shell(0, sim.staged(fileDiff("src/alpha.ts", 3) + fileDiff(sim.EXTRA_PATH_NIX, 3) + fileDiff("test/alpha.test.ts", 3))),
  });
  const guides = (t: Trace, label: string): string[][] => t.effects.flatMap((e) => (e.kind === "agent" && e.label === label ? [e.guides] : []));
  const guided = (t: Trace, p: (e: AgentEffect, i: number) => boolean, guide: string[]): Trace =>
    withEffects(t, (es) => es.map((e, i) => (e.kind === "agent" && p(e, i) ? { ...e, guides: guide } : e)));

  test("control: the .nix run's handle keeps its create's guides, its gates read the extended slice's, and both properties pass", () => {
    const t = nixScoped();
    assert.deepEqual(guides(t, "implement:alpha:0"), [["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(guides(t, "pre_review:alpha:0:1"), [["nix", "typescript"]]);
    assert.deepEqual(guideViolations(t), []);
    assert.deepEqual(sessionViolations(t), []);
  });
  test("mutants: a failed send in the middle of a session; a checkpoint asked again", () => {
    const t = nixScoped();
    assert.deepEqual(resumeViolations(t), []);
    const red = t.steps.findIndex((s) => s.effect.kind === "agent" && s.effect.session !== null);
    const failed = { ...t, steps: t.steps.map((s, i) => (i === red ? { ...s, result: err("AGENT_TIMEOUT", "late") } : s)) };
    assert.ok(resumeViolations(failed).some((v) => /implement:alpha:0 goes on in alpha-a0/.test(v)), JSON.stringify(resumeViolations(failed)));
    const twice = { ...t, steps: t.steps.flatMap((s) => (s.effect.kind === "checkpoint" ? [s, s] : [s])) };
    assert.ok(resumeViolations(twice).some((v) => /sdlc-approve-design is asked twice/.test(v)), JSON.stringify(resumeViolations(twice)));
  });
  test("mutant: the green turn on the handle carries the extended slice's guides: a send on its session with other guides", () => {
    const t = nixScoped();
    const green = t.effects.map((e, i) => (e.kind === "agent" && e.label === "implement:alpha:0" ? i : -1)).filter((i) => i >= 0).pop() as number;
    const bad = guided(t, (_, i) => i === green, ["nix", "typescript"]);
    assert.ok(sessionViolations(bad).some((v) => /implement:alpha:0 on alpha-a0/.test(v)), JSON.stringify(sessionViolations(bad)));
    assert.ok(guideViolations(bad).some((v) => /implement:alpha:0/.test(v)), JSON.stringify(guideViolations(bad)));
  });
  test("mutant: a gate that reads the slice as it was at the create, not as the consult extended it", () => {
    const bad = guided(nixScoped(), (e) => e.label === "pre_review:alpha:0:1", ["typescript"]);
    assert.ok(guideViolations(bad).some((v) => /pre_review:alpha:0:1.*not \["nix","typescript"\]/.test(v)), JSON.stringify(guideViolations(bad)));
  });
  test("mutant: a handle that carries the extended slice's guides on every send (consistent, but not its create's slice)", () => {
    const bad = guided(nixScoped(), (e) => e.label === "implement:alpha:0", ["nix", "typescript"]);
    assert.ok(guideViolations(bad).length > 0);
    assert.deepEqual(sessionViolations(bad), []);
  });
});

// ---------------------------------------------------------------- the consult properties of every run (M6.26) catch planted mutations

describe("M6.26: each consult property of every run (spec AC15, §5.6 Consult count and limit, Queue resolution) fails on a planted trace mutant", () => {
  const C = (name: string): string => {
    assert.ok(Object.hasOwn(CONSULT_PROPERTIES, name), `no consult property ${name}`);
    return name;
  };
  const IN_SCOPE = C("no guardian effect inside a scope");
  const ONE_ENTRY = C("one ledger entry per question at the run's end, SdlcResult.ledger iff one was kept");
  const LEDGER_AFTER = C("a ledger write after every guardian result");
  const OWNER_OUTSIDE = C("every sdlc-shift-* and sdlc-adjust checkpoint outside every scope");
  const COUNT = C("the consult count: maxConsults, the retry's +1, queue batches counted, never refused, ≤ QUEUE_BATCH_MAX ids");
  const CONSERVED = C("queue conservation: batches of the queued ids in ledger order, a batch failing twice leaves the rest unassessed");
  const ON_OFF = C("question-free runs: guardian on ≡ off on the AC15 fields");
  const held = (prop: string, t: Trace): void => assert.deepEqual(CONSULT_PROPERTIES[prop](t), [], report(t, `${prop} fails on its base`));
  const caughtP = (prop: string, t: Trace, why: RegExp): void => {
    const found = CONSULT_PROPERTIES[prop](t);
    assert.ok(found.some((v) => why.test(v)), report(t, `${prop} did not fail for ${why}: ${JSON.stringify(found)}`));
  };
  const mapAt = (t: Trace, p: (e: Effect) => boolean, f: (e: Effect) => Effect, nth = 0): Trace => {
    const is = t.effects.flatMap((e, i) => (p(e) ? [i] : []));
    assert.ok(is.length > nth, report(t, "the base trace has the effect to plant on"));
    return withEffects(t, (es) => es.map((e, k) => (k === is[nth] ? f(e) : e)));
  };
  const withRun = (t: Trace, f: (r: Trace["run"]) => Partial<Trace["run"]>): Trace => ({ ...t, run: { ...t.run, ...f(t.run) } });
  const isQueueSend = (e: Effect): boolean => isGuardianAgent(e) && e.schema === "queueRuling";
  const entryIdsOf = (t: Trace): string[] => (JSON.parse((t.effects[t.effects.findLastIndex(isLedgerPair)] as Extract<Effect, { kind: "writeFiles" }>).files["ledger.json"]) as { entries: LedgerEntry[] }).entries.map((x) => x.qid);

  /** Alpha's red turn asks one blocking question; the guardian answers it (S1). */
  const asked = (cfg?: (c: SdlcConfig) => void, script: Script = {}): Trace =>
    sim.runScripted(infoOf({ name: "asked", status: "completed", cfg }), { "implement:alpha:0": (n) => (n === 0 ? asksQ(true) : IMPLEMENTED), ...script });
  /** The guardian fails the first send; its rotation retry (consult 2) answers, with maxConsults 1: the retry is one past the limit. */
  const retried = (): Trace => asked((c) => { c.workflows.hybrid.guardian.maxConsults = 1; }, { "guardian:-:1": err("AGENT_FAILED", "crashed") });
  /** An S3 ruling: the owner's checkpoint sdlc-shift-q1, Yes. */
  const shifted = (): Trace => asked(undefined, { "guardian:-:1": guardianSays({ shiftTier: 3, flags: S3_FLAGS }) });
  /** Alpha's red turn asks five non-blocking questions of their own, its green turn two more: the queue consult sends two batches
   * (q1..q5, q6 q7); `failing` batches (by their first id) fail twice (M6.22 review L1). */
  const nb = (from: number, n: number): EffectResult =>
    ok({ claimedPassed: false, summary: "asking", questions: Array.from({ length: n }, (_, k) => ({ id: `n${from + k}`, blocking: false, kind: "gap", question: `Question ${from + k}?`, evidence: "", proposedDefault: "as is" })) });
  const sevenQueued = (failing: readonly string[] = []): Trace =>
    sim.runScripted(infoOf({ name: "seven queued", status: "completed" }), { "implement:alpha:0": (n) => (n === 0 ? nb(1, 5) : n === 1 ? nb(6, 2) : IMPLEMENTED) },
      (e) => (isQueueSend(e) && failing.includes(sim.queueBatch((e as AgentEffect).prompt).ids[0]) ? err("AGENT_TIMEOUT", "slow") : undefined));
  /** The adjust phase's owner channel: the queue consult routes q1 to the owner (S3), who says Yes at sdlc-adjust. */
  const adjustAsked = (): Trace =>
    sim.runScripted(infoOf({ name: "adjust asked", status: "completed" }), { "implement:alpha:0": (n) => (n === 0 ? asksQ(false) : IMPLEMENTED), "checkpoint sdlc-adjust": ok({ approved: true, viewWarning: null }) },
      (e) => (isQueueSend(e) ? sim.queueRulingAnswer((e as AgentEffect).prompt, () => "backlog", () => ({ shiftTier: 3, flags: S3_FLAGS })) : undefined));

  test("controls: every base passes every property (AC4's and the consult's) and has the path its mutants plant on", () => {
    for (const [name, t] of [["asked", asked()], ["retried", retried()], ["shifted", shifted()], ["sevenQueued", sevenQueued()], ["sevenQueued, batch 2 failing", sevenQueued(["q6"])], ["adjustAsked", adjustAsked()], ["rich", rich()]] as const) {
      assert.deepEqual(violations(t), [], report(t, name));
      assert.deepEqual(consultViolations(t), [], report(t, name));
    }
    assert.deepEqual(retried().effects.filter(isGuardianAgent).map((e) => e.label), ["guardian:-:1", "guardian:-:2"]);
    assert.equal(retried().run.guardian.consults, 2);
    assert.ok(shifted().effects.some((e) => e.kind === "checkpoint" && e.name === "sdlc-shift-q1"));
    assert.ok(adjustAsked().effects.some((e) => e.kind === "checkpoint" && e.name === "sdlc-adjust"), report(adjustAsked(), "no sdlc-adjust"));
    assert.deepEqual(sevenQueued().effects.filter(isQueueSend).map((e) => sim.queueBatch((e as AgentEffect).prompt).ids.join()), ["q1,q2,q3,q4,q5", "q6,q7"]);
    const failed = sevenQueued(["q6"]);
    assert.deepEqual(failed.effects.filter(isQueueSend).map((e) => sim.queueBatch((e as AgentEffect).prompt).ids.join()), ["q1,q2,q3,q4,q5", "q6,q7", "q6,q7"]);
    assert.deepEqual(failed.result.warnings, ["guardian queue consult: batch 2 of 2 failed twice (AGENT_TIMEOUT: slow); q6, q7 stay unassessed"]);
    assert.equal(rich().run.questions, 0);
  });

  test(`${IN_SCOPE} — a guardian send inside slice alpha's scope; a consult's ledger write inside it`, () => {
    held(IN_SCOPE, asked());
    caughtP(IN_SCOPE, mapAt(asked(), isGuardianAgent, (e) => ({ ...e, worktree: "slice-alpha" }) as Effect), /a guardian send inside slice-alpha/);
    caughtP(IN_SCOPE, mapAt(asked(), isLedgerPair, (e) => ({ ...e, worktree: "slice-alpha" }) as Effect), /a consult's write inside slice-alpha/);
  });

  test(`${ONE_ENTRY} — a question without a ledger entry; the last write without it; SdlcResult.ledger null with a question kept, or set without one`, () => {
    held(ONE_ENTRY, asked());
    held(ONE_ENTRY, sevenQueued(["q6"]));
    held(ONE_ENTRY, rich());
    caughtP(ONE_ENTRY, withRun(sevenQueued(), (r) => ({ ledger: r.ledger.filter((e) => e.qid !== "q7") })), /ledger entries q1,q2,q3,q4,q5,q6 for 7 questions issued/);
    caughtP(ONE_ENTRY, withRun(sevenQueued(), (r) => ({ ledger: [...r.ledger, r.ledger[0]] })), /ledger entries .* for 7 questions issued/);
    const lastWrite = (t: Trace): Trace => {
      const i = t.effects.findLastIndex(isLedgerPair);
      const e = t.effects[i] as Extract<Effect, { kind: "writeFiles" }>;
      const json = JSON.parse(e.files["ledger.json"]) as { entries: LedgerEntry[] };
      return withEffects(t, (es) => es.map((x, k) => (k === i ? { ...e, files: { ...e.files, "ledger.json": JSON.stringify({ ...json, entries: json.entries.slice(1) }) } } : x)));
    };
    caughtP(ONE_ENTRY, lastWrite(sevenQueued()), /the last ledger write holds q2,.*the run ends with q1,/);
    caughtP(ONE_ENTRY, { ...asked(), result: { ...asked().result, ledger: null } }, /SdlcResult.ledger is null, the last ledger write answered \/agent/);
    caughtP(ONE_ENTRY, { ...rich(), result: { ...rich().result, ledger: `${sim.LAUNCH_DIR}ledger.md` } }, /SdlcResult.ledger .* in a run that kept no question/);
    caughtP(ONE_ENTRY, insertAt(rich(), "usage", [launchWrite({ "ledger.json": "{}\n", "ledger.md": "x" })], "before"), /1 ledger writes in a run that kept no question/);
    caughtP(ONE_ENTRY, withEffects(asked(), (es) => es.filter((e) => !isLedgerPair(e))), /never wrote the ledger/);
    // the last write's ids are right, its content is not the run's final ledger: a stale decision, dropped events (spec §5.6 Ledger)
    const staleWrite = (t: Trace, f: (j: { entries: LedgerEntry[]; events: unknown[] }) => unknown): Trace => {
      const i = t.effects.findLastIndex(isLedgerPair);
      const e = t.effects[i] as Extract<Effect, { kind: "writeFiles" }>;
      return withEffects(t, (es) => es.map((x, k) => (k === i ? { ...e, files: { ...e.files, "ledger.json": JSON.stringify(f(JSON.parse(e.files["ledger.json"]) as { entries: LedgerEntry[]; events: unknown[] })) } } : x)));
    };
    const stale = staleWrite(sevenQueued(), (j) => ({ ...j, entries: j.entries.map((x, k): LedgerEntry => (k === 0 ? { ...x, decision: x.decision === "backlog" ? "adjustment" : "backlog" } : x)) }));
    assert.deepEqual(entryIdsOf(stale), entryIdsOf(sevenQueued()));
    caughtP(ONE_ENTRY, stale, /the last ledger write's entries or events are not the run's final ledger/);
    assert.ok(retried().run.ledgerEvents.length > 0, "the retried base has a rotation event");
    caughtP(ONE_ENTRY, staleWrite(retried(), (j) => ({ ...j, events: [] })), /the last ledger write's entries or events are not the run's final ledger/);
    // inserted effects shift the effect index, not the step index: the answer is the last ledger write's own
    held(ONE_ENTRY, withEffects(asked(), (es) => [launchWrite({ "other.md": "x" }), ...es]));
  });

  test(`${LEDGER_AFTER} — a consult without its ledger write (a blocking one, a queue batch, a retried send)`, () => {
    held(LEDGER_AFTER, retried());
    held(LEDGER_AFTER, sevenQueued(["q6"]));
    const dropAfter = (t: Trace, p: (e: Effect) => boolean, nth = 0): Trace => {
      const i = t.effects.flatMap((e, k) => (p(e) ? [k] : []))[nth];
      const j = t.effects.findIndex((e, k) => k > i && isLedgerPair(e));
      assert.ok(i !== undefined && j > i);
      return withEffects(t, (es) => es.filter((_, k) => k !== j));
    };
    caughtP(LEDGER_AFTER, dropAfter(asked(), isGuardianAgent), /guardian:-:1 @-: no ledger write after its result/);
    caughtP(LEDGER_AFTER, dropAfter(sevenQueued(), isQueueSend, 1), /no ledger write after its result/);
    caughtP(LEDGER_AFTER, dropAfter(retried(), isGuardianAgent), /guardian:-:1 @-: no ledger write after its result/);
    // the ledger written, but after an effect that is no part of the consult (the answer send)
    const t = asked();
    const w = t.effects.findIndex(isLedgerPair);
    caughtP(LEDGER_AFTER, withEffects(t, (es) => move(es, w, es.findIndex((e, k) => k > w && isAnswerSend(e)), "after")), /no ledger write after its result/);
  });

  test(`${OWNER_OUTSIDE} — an sdlc-shift-* or sdlc-adjust checkpoint inside a scope, or showing a file inside a slice's worktree`, () => {
    held(OWNER_OUTSIDE, shifted());
    held(OWNER_OUTSIDE, adjustAsked());
    const named = (name: string) => (e: Effect): boolean => e.kind === "checkpoint" && e.name === name;
    caughtP(OWNER_OUTSIDE, mapAt(shifted(), named("sdlc-shift-q1"), (e) => ({ ...e, worktree: "slice-alpha" }) as Effect), /checkpoint sdlc-shift-q1: names the worktree slice-alpha/);
    caughtP(OWNER_OUTSIDE, mapAt(adjustAsked(), named("sdlc-adjust"), (e) => ({ ...e, worktree: "slice-beta" }) as Effect), /checkpoint sdlc-adjust: names the worktree slice-beta/);
    caughtP(OWNER_OUTSIDE, mapAt(shifted(), named("sdlc-shift-q1"), (e) => ({ ...e, view: "/runs/r1/slice-alpha/proposals/q1.md" }) as Effect), /shows .* inside the worktree \/runs\/r1\/slice-alpha/);
    // placement: the checkpoint directly after its own proposal's launch write, inside its consult's interleave
    const moved = (t: Trace, name: string, anchor: (es: Effect[]) => number, where: "before" | "after"): Trace =>
      withEffects(t, (es) => move(es, find(es, named(name)), anchor(es), where));
    caughtP(OWNER_OUTSIDE, moved(shifted(), "sdlc-shift-q1", (es) => find(es, isAnswerSend), "after"), /checkpoint sdlc-shift-q1: not directly after the launch write of its proposal/);
    caughtP(OWNER_OUTSIDE, moved(shifted(), "sdlc-shift-q1", (es) => find(es, key("check:alpha:0")), "after"), /checkpoint sdlc-shift-q1: not directly after the launch write of its proposal/);
    caughtP(OWNER_OUTSIDE, moved(shifted(), "sdlc-shift-q1", (es) => find(es, named("sdlc-shift-q1")) - 1, "before"), /checkpoint sdlc-shift-q1: not directly after the launch write of its proposal/);
    caughtP(OWNER_OUTSIDE, moved(adjustAsked(), "sdlc-adjust", (es) => find(es, key("phase finalize")), "after"), /checkpoint sdlc-adjust: not directly after the launch write of its proposal/);
    // right proposal write, but no guardian send of its schema before it (a ruling's checkpoint after a queue consult's write)
    caughtP(OWNER_OUTSIDE, withEffects(shifted(), (es) => es.map((e) => (isGuardianAgent(e) ? ({ ...e, schema: "queueRuling" } as Effect) : e))), /checkpoint sdlc-shift-q1: not inside a consult/);
  });

  test(`${COUNT} — a blocking consult's first send past maxConsults, a retry past it by 2, an uncounted send, a queue send of > QUEUE_BATCH_MAX ids, a refused queue consult`, () => {
    held(COUNT, retried()); // the retry is consult 2 with maxConsults 1: allowed (+1)
    held(COUNT, withCfg(sevenQueued(), (c) => { c.workflows.hybrid.guardian.maxConsults = 1; })); // queue batches are never refused
    caughtP(COUNT, withCfg(asked(), (c) => { c.workflows.hybrid.guardian.maxConsults = 0; }), /a blocking consult's first send is consult 1, maxConsults 0/);
    caughtP(COUNT, withCfg(retried(), (c) => { c.workflows.hybrid.guardian.maxConsults = 0; }), /a rotation retry is consult 2, maxConsults 0 \(\+1\)/);
    caughtP(COUNT, withRun(asked(), (r) => ({ guardian: { ...r.guardian, consults: 2 } })), /1 guardian sends, 2 counted/);
    const six = (e: Effect): Effect => ({ ...(e as AgentEffect), prompt: (e as AgentEffect).prompt.replace("one ruling for each of q1, q2, q3, q4, q5, exactly", "one ruling for each of q1, q2, q3, q4, q5, q6, exactly") });
    caughtP(COUNT, mapAt(sevenQueued(), isQueueSend, six), /a batch of 6 ids \(1\.\.5\)/);
    // a retry that keeps the failed send's handle (no rotation); a retry of a retry; a refusal at the limit before the limit
    caughtP(COUNT, mapAt(retried(), isGuardianAgent, (e) => ({ ...e, label: "guardian:-:1", session: "guardian-g1" }) as Effect, 1), /the retry keeps the failed send's handle generation/);
    const third = withEffects(retried(), (es) => {
      const r = es.findLastIndex(isGuardianAgent);
      es.splice(r + 2, 0, es[r], es[r + 1]);
      return es;
    });
    caughtP(COUNT, third, /a second retry of one consult/);
    const refused = (n: number): Trace => ({ ...asked(), result: { ...asked().result, message: `guardian consult limit ${n} reached (${n} guardian consults this run)` } });
    caughtP(COUNT, refused(asked().info.cfg.workflows.hybrid.guardian.maxConsults), /a consult refused at 1 guardian sends, maxConsults/);
    caughtP(COUNT, withEffects(sevenQueued(), (es) => { es.splice(find(es, key("phase adjust")) + 1, 0, launchWrite({ "proposals/adjust.md": "x" })); return es; }), /phase adjust is not followed by the queue consult's first batch/);
  });

  test(`${CONSERVED} — a batch never sent, ids out of ledger order, a failed batch whose warning leaves the wrong ids, a later batch's id ruled`, () => {
    held(CONSERVED, sevenQueued());
    held(CONSERVED, sevenQueued(["q6"]));
    held(CONSERVED, sevenQueued(["q1"]));
    held(CONSERVED, adjustAsked());
    const second = (t: Trace): number => t.effects.flatMap((e, i) => (isQueueSend(e) ? [i] : []))[1];
    caughtP(CONSERVED, withEffects(sevenQueued(), (es) => es.filter((_, i) => i < second(sevenQueued()) || i > second(sevenQueued()) + 2)), /the batches sent q1, q2, q3, q4, q5, the queue held q1, q2, q3, q4, q5, q6, q7/);
    const swapped = (e: Effect): Effect => ({ ...(e as AgentEffect), prompt: (e as AgentEffect).prompt.replace("each of q6, q7, exactly", "each of q7, q6, exactly") });
    caughtP(CONSERVED, mapAt(sevenQueued(), isQueueSend, swapped, 1), /queue batch 2 sends q7, q6, not q6, q7/);
    const failed = sevenQueued(["q6"]);
    caughtP(CONSERVED, withRun(failed, (r) => ({ warnings: r.warnings.map((w) => w.replace("q6, q7 stay", "q7 stay")) })), /the warning leaves q7 unassessed, not q6, q7/);
    caughtP(CONSERVED, withRun(failed, (r) => ({ ledger: r.ledger.map((e): LedgerEntry => (e.qid === "q7" ? { ...e, decision: "backlog" } : e)) })), /q7 left unassessed by the warning is backlog/);
    caughtP(CONSERVED, withRun(failed, (r) => ({ warnings: r.warnings.map((w) => w.replace("batch 2 of 2", "batch 1 of 2")) })), /batch 1 of 2 failed twice, with 2 batches sent of 2/);
    caughtP(CONSERVED, withEffects(sevenQueued(), (es) => es.filter((e) => !key("phase adjust")(e) && !isQueueSend(e))), /queued q1, .* and no phase adjust before finalize/);
    const entry = (t: Trace, qid: string, f: (e: LedgerEntry) => LedgerEntry): Trace => withRun(t, (r) => ({ ledger: r.ledger.map((e) => (e.qid === qid ? f(e) : e)) }));
    // S4: the ids a batch ruled have their ruling; the ids no batch ruled stay unassessed on the queue
    caughtP(CONSERVED, entry(sevenQueued(), "q2", (e) => ({ ...e, ruling: null, route: "queue", decision: "unassessed" })), /queue: q2 was ruled by its batch, its entry is queue unassessed/);
    caughtP(CONSERVED, entry(sevenQueued(["q6"]), "q6", (e) => ({ ...e, route: "guardian", decision: "backlog" })), /queue: q6 no batch ruled is guardian backlog/);
    // S5: a consult that failed twice leaves no adjustment; S5b: no adjustment ends with no adjustment slice run
    caughtP(CONSERVED, entry(sevenQueued(["q6"]), "q1", (e) => ({ ...e, decision: "adjustment" })), /queue: q1 stays adjustment after batch 2 failed twice/);
    caughtP(CONSERVED, entry(adjustAsked(), "q1", (e) => ({ ...e, decision: "adjustment" })), /q1 ends adjustment and no adjustment slice ran/);
    const noted = sim.runScripted(infoOf({ name: "adjust no", status: "completed" }), { "implement:alpha:0": (n) => (n === 0 ? asksQ(false) : IMPLEMENTED), "checkpoint sdlc-adjust": ok({ approved: false, viewWarning: null }) },
      (e) => (isQueueSend(e) ? sim.queueRulingAnswer((e as AgentEffect).prompt, () => "backlog", () => ({ shiftTier: 3, flags: S3_FLAGS })) : undefined));
    held(CONSERVED, noted);
    caughtP(CONSERVED, entry(noted, "q1", (e) => ({ ...e, decision: "adjustment" })), /q1 ends adjustment and no adjustment slice ran/);
    // S6: the failing batch was sent twice: a batch that fails at its first send is not retried (its retry send and ledger write gone)
    const once = withEffects(sevenQueued(["q6"]), (es) => {
      const r = es.findLastIndex(isQueueSend);
      es.splice(r, 2);
      return es;
    });
    caughtP(CONSERVED, once, /queue: batch 2 failed twice after 1 sends/);
  });

  test(`${ON_OFF} — a question-free run with the guardian on whose compared fields differ from the run with it off`, () => {
    held(ON_OFF, rich());
    held(ON_OFF, withCfg(rich(), (c) => { c.workflows.hybrid.guardian.enable = false; }));
    // not compared: prompts, evidence content, checkpoint texts; and a run that asked
    held(ON_OFF, mapAt(rich(), key("implement:alpha:0"), (e) => ({ ...(e as AgentEffect), prompt: "another prompt" })));
    held(ON_OFF, mapAt(rich(), key("evidence plan"), (e) => ({ ...(e as Extract<Effect, { kind: "evidence" }>), content: "other" })));
    held(ON_OFF, mapAt(asked(), isGuardianAgent, (e) => ({ ...e, model: "another" }) as Effect));
    const planted: [string, (e: Effect) => Effect, string][] = [
      ["model", (e) => ({ ...(e as AgentEffect), model: "sdlc-hybrid-guardian" }), "implement:alpha:0"],
      ["session", (e) => ({ ...(e as AgentEffect), session: "alpha-a9" }), "implement:alpha:0"],
      ["guides", (e) => ({ ...(e as AgentEffect), guides: ["nix"] }), "implement:alpha:0"],
      ["schema", (e) => ({ ...(e as AgentEffect), schema: "ruling" }), "implement:alpha:0"],
      ["shell cmd", (e) => ({ ...(e as Extract<Effect, { kind: "shell" }>), cmd: "true" }), "check:alpha:0"],
      ["checkpoint name", (e) => ({ ...(e as Extract<Effect, { kind: "checkpoint" }>), name: "sdlc-raise" }), "checkpoint sdlc-raise-critical"],
      ["writeFiles file names", (e) => ({ ...(e as Extract<Effect, { kind: "writeFiles" }>), files: { "overview.md": "x", "ledger.md": "y" } }), "write launch"],
    ];
    for (const [what, f, k] of planted) {
      const found = CONSULT_PROPERTIES[ON_OFF](mapAt(rich(), key(k), f));
      assert.ok(found.some((v) => /#[0-9]+: .* with the guardian on, .* with it off/.test(v)), `${what} of ${k}: ${JSON.stringify(found)}`);
    }
    caughtP(ON_OFF, withEffects(rich(), (es) => es.filter((e) => !key("evidence plan")(e))), /with the guardian on/);
  });

  test("every consult property has at least one mutant here", () => {
    assert.deepEqual(new Set([IN_SCOPE, ONE_ENTRY, LEDGER_AFTER, OWNER_OUTSIDE, COUNT, CONSERVED, ON_OFF]), new Set(Object.keys(CONSULT_PROPERTIES)));
  });
});

describe("AC-10: the plan-time tier question, end to end on the simulator", () => {
  const confirm = (approved: boolean): sim.Script => ({
    "score-tree:-:0": shell(0, ""),
    "checkpoint sdlc-confirm-tier": ok({ approved, viewWarning: null }),
  });
  const info = (): RunInfo => {
    const cfg = defaultConfig();
    cfg.artifacts.archiveDir = "/archive"; // report.md is written to the archive only
    return { input: sim.baseInput(), cfg, design: sim.designOf("critical"), plan: PLAN };
  };
  const filesOf = (t: Trace): Record<string, string> =>
    Object.assign({}, ...t.effects.flatMap((e) => (e.kind === "writeFiles" ? [e.files] : [])));

  test("critical design, an empty tree: one question with the scored prompt; approval finishes at low, report and ledger show it", () => {
    const t = sim.runScripted(info(), confirm(true));
    assert.equal(t.result.status, "completed");
    const asked = t.effects.filter((e) => e.kind === "checkpoint" && e.name === "sdlc-confirm-tier");
    assert.equal(asked.length, 1);
    const q = asked[0];
    assert.equal(q.kind === "checkpoint" && q.prompt,
      "Recommended tier low (lower from critical) because the score 0 is below the critical threshold 5 with no veto (no signal); " +
        "not measured, as there is no surfaces manifest and no witness command: public_or_wire_contract, auth_security_trust, " +
        "schema_serialization_migration, concurrency_unsafe_ffi, destructive_irreversible: accept?");
    const first = t.effects.findIndex((e) => e.kind === "openWorktree");
    assert.ok(t.effects.findIndex((e) => e === q) < first, "the question comes before the first worktree");
    assert.equal(t.result.tier, "low");
    const files = filesOf(t);
    assert.ok((files["report.md"] ?? "").includes("- question: recommended low (lower from critical): approved"));
    assert.ok((files["ledger.md"] ?? "").includes("tier question: recommended low (lower from critical)"));
    const scoreReads = t.effects.filter((e) => e.kind === "shell" && e.label.startsWith("score-"));
    assert.ok(scoreReads.every((e) => t.effects.indexOf(e) < first), "no score read after the first worktree");
  });

  test("NEG-3: two runs that differ only in the scoring weights, same decision and tier, send byte-identical agent prompts", () => {
    const base = info();
    const other = info();
    for (const w of Object.values(other.cfg.workflows.hybrid.scoring.weights)) {
      w.level1 += 1;
      w.level2 += 1;
    }
    const a = sim.runScripted(base, confirm(true));
    const b = sim.runScripted(other, confirm(true));
    assert.equal(a.result.tier, b.result.tier);
    const prompts = (t: Trace): string[] => t.effects.flatMap((e) => (e.kind === "agent" ? [e.prompt] : []));
    assert.ok(prompts(a).length > 0);
    assert.deepEqual(prompts(b), prompts(a));
  });

  test("a rejection keeps critical", () => {
    const t = sim.runScripted(info(), confirm(false));
    assert.equal(t.result.tier, "critical");
    assert.ok((filesOf(t)["report.md"] ?? "").includes("- question: recommended low (lower from critical): rejected"));
  });
});

describe("F3: configured witness commands, end to end on the simulator", () => {
  const COMMANDS: WitnessCommand[] = [{ name: "tokens", cmd: "scan --tokens" }, { name: "schema", cmd: "scan --schema" }];
  const isCommand = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("score-command:");
  const found = (...witnesses: unknown[]): EffectResult => shell(0, JSON.stringify({ version: 1, witnesses }));
  /** Generated run `n` under `commands` (undefined: no such key), each of which finds nothing. */
  const generated = (graph: Graph, n: number, commands: WitnessCommand[] | undefined): Trace => {
    const { info, policy } = genRun(runRng(n), n, graph);
    if (commands !== undefined) info.cfg.workflows.hybrid.scoring.commands = commands;
    return sim.runScripted(info, { "score-command:-:0": found(), "score-command:-:1": found() }, policy, n);
  };
  /** What a run did, but for the commands themselves: every effect in its order, those of the branches too, and what it ended with. */
  const rest = (t: Trace): unknown => ({ effects: normalised(sim.allEffects(t).filter((e) => !isCommand(e))), run: t.run, result: t.result });
  /** `x` without what says which kinds nothing measured: a configured command counts as measured (F4b AC-7), so this is all
   * that may differ between a run with commands that find nothing and one without. */
  const asMeasured = (x: unknown): unknown => {
    if (typeof x === "string") {
      // the effects are compared as one JSON text, and tier.json is a text inside it
      if (/^(\{|\[\{)/.test(x) && x.includes("unmeasured")) return asMeasured(JSON.parse(x));
      return x.replace(/^- not measured: .*$/gm, "- not measured: none").replace(/; not measured, as [^:]+: [a-z_, ]+(?=: accept\?)/g, "");
    }
    if (Array.isArray(x)) return x.filter((v) => !(typeof v === "string" && /^- not measured: .*no witness command\)$/.test(v))).map(asMeasured);
    if (typeof x !== "object" || x === null) return x;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "unmeasured" ? [] : asMeasured(v)]));
  };

  for (const graph of ["chain", "any"] as const) {
    test(`AC-11: an empty list gives the run of no list, and commands that find nothing add their own reads only (generated runs, ${graph === "chain" ? "serial" : "with waves"})`, () => {
      const ran = { commands: 0, waves: 0 };
      for (let n = 0; n < 60; n++) {
        const none = generated(graph, n, undefined);
        assert.ok(!sim.allEffects(none).some(isCommand), `run #${n}`);
        assert.deepEqual(rest(generated(graph, n, [])), rest(none), `run #${n}`);
        const both = generated(graph, n, COMMANDS);
        assert.deepEqual(asMeasured(rest(both)), asMeasured(rest(none)), `run #${n}`);
        const kinds = (t: Trace): number | null => t.run.score?.unmeasured?.length ?? null;
        assert.equal(kinds(both), kinds(none) === null ? null : 0, `run #${n}`);
        assert.ok([null, 5].includes(kinds(none)), `run #${n}`);
        const at = both.effects.flatMap((e, i) => (isCommand(e) ? [i] : []));
        const decided = both.effects.some((e) => e.kind === "evidence" && e.label === "score") && both.run.score?.undecided === null;
        assert.deepEqual(at.map((i) => both.effects[i].kind === "shell" && both.effects[i].worktree), decided ? [null, null] : [], `run #${n}`);
        assert.deepEqual(sim.allEffects(both).filter(isCommand).length, at.length, `run #${n}: no branch runs a command`);
        ran.commands += at.length;
        ran.waves += both.run.waves;
      }
      assert.ok(ran.commands >= 40, `${ran.commands} commands run`);
      assert.equal(ran.waves > 0, graph === "any");
    });
  }

  test("AC-15, AC-16: a level-2 finding of a command raises a standard run to critical once the owner agrees; the report shows it", () => {
    const cfg = defaultConfig();
    cfg.artifacts.archiveDir = "/archive"; // report.md is written to the archive only
    cfg.workflows.hybrid.scoring.commands = COMMANDS;
    const witness = { kind: "auth_security_trust", level: 2, path: "src/alpha.ts", rule: "command", detail: "reads a token" };
    const t = sim.runScripted({ input: sim.baseInput(), cfg, design: sim.designOf("standard"), plan: PLAN }, {
      "score-command:-:0": found(witness), "score-command:-:1": found(), "checkpoint sdlc-confirm-tier": ok({ approved: true, viewWarning: null }),
    });
    assert.deepEqual([t.result.status, t.result.tier], ["completed", "critical"]);
    const report = t.effects.flatMap((e) => (e.kind === "writeFiles" && e.files["report.md"] !== undefined ? [e.files["report.md"]] : [])).at(-1) ?? "";
    assert.ok(unescaped(report).includes("- `auth_security_trust` 2 at `src/alpha.ts`: command tokens: reads a token"), report);
    assert.ok(report.includes("- question: recommended critical (raise from standard): approved"));
  });

  test("a document or a manifest with a key of nearly 1 MiB: the reason is short in the score, its evidence, the tier question and the report", () => {
    const huge = "k".repeat(1_000_000);
    const tree = shell(0, "src/alpha.ts\0.pi-sdlc/surfaces.json\0");
    const cases: [string, Script][] = [
      ["command tokens: ", { "score-command:-:0": shell(0, JSON.stringify({ version: 1, witnesses: [], [huge]: 1 })) }],
      [".pi-sdlc/surfaces.json: .pi-sdlc/surfaces.json: ", { "score-tree:-:0": tree, "score-surfaces:-:0": shell(0, JSON.stringify({ version: 1, surfaces: [], [huge]: 1 })) }],
    ];
    for (const [prefix, script] of cases) {
      const cfg = defaultConfig();
      cfg.artifacts.archiveDir = "/archive";
      cfg.workflows.hybrid.scoring.commands = COMMANDS;
      const t = sim.runScripted({ input: sim.baseInput(), cfg, design: sim.designOf("standard"), plan: PLAN }, script);
      const reason = `${prefix}${"k".repeat(1024 - 3 - prefix.length)}…`;
      assert.deepEqual([t.result.status, t.run.score?.undecided], ["completed", reason]);
      const evidence = t.effects.flatMap((e) => (e.kind === "evidence" && e.label === "score" ? [e.content] : []));
      assert.deepEqual(evidence.map((c) => JSON.parse(c).undecided), [reason]);
      const asked = t.effects.flatMap((e) => (e.kind === "checkpoint" && e.name === "sdlc-confirm-tier" ? [e] : []));
      assert.equal(asked.length, 1);
      assert.ok(asked[0].prompt.includes(`could not decide: ${prefix}kkk`) && Buffer.byteLength(JSON.stringify(asked[0])) < 4096, prefix);
      const report = t.effects.flatMap((e) => (e.kind === "writeFiles" && e.files["report.md"] !== undefined ? [e.files["report.md"]] : [])).at(-1) ?? "";
      assert.ok(unescaped(report).split("\n").includes(`- undecided: ${reason}`), prefix);
    }
  });
});

// ---------------------------------------------------------------- the branches of a runWave (M3.T2, spec §3.3)
// A branch is a pair of functions, which JSON drops: the replay checks compare a wave by its traced branches instead.

const WAVE_SLICE = "slice-alpha";
const shellIn = (label: string, cmd = "true"): Effect => ({ kind: "shell", label, cmd, bare: cmd, worktree: WAVE_SLICE, timeoutMs: 1000 });
const agentIn = (label: string, prompt: string): Effect => ({
  kind: "agent", label, step: "implement", model: "sdlc-hybrid-implement", prompt, schema: null, worktree: WAVE_SLICE, session: null, retries: 0, guides: [],
});
const DONE: WaveBranchFinish = { status: "completed", payload: {} };
const wave = (...branches: WaveBranchSpec[]): RunWaveEffect => ({ kind: "runWave", waveIndex: 0, branches });
/** A branch that asks for `first`, then for `then` when one is given, and ends with `finish`. */
const oneShot = (first: Effect, then: Effect | null, finish: WaveBranchFinish): WaveBranchSpec<number> => ({
  id: "alpha",
  worktree: WAVE_SLICE,
  priority: 1,
  start: () => ({ done: false, state: 0, effect: first }),
  advance: (n) => (n === 0 && then !== null ? { done: false, state: 1, effect: then } : { done: true, outcome: finish }),
});
/** A branch that asks for `first`, and for `onFailure` when its answer is a failure (an err, a shell's exit other than 0); else it completes. */
const askOnFailure = (first: Effect, onFailure: Effect): WaveBranchSpec<number> => ({
  id: "alpha",
  worktree: WAVE_SLICE,
  priority: 1,
  start: () => ({ done: false, state: 0, effect: first }),
  advance: (n, r) => (n === 0 && answerFailed(r) ? { done: false, state: 1, effect: onFailure } : { done: true, outcome: DONE }),
});
function answerField(r: EffectResult, key: string): unknown {
  return r.ok && typeof r.value === "object" && r.value !== null ? Reflect.get(r.value, key) : undefined;
}
const answerFailed = (r: EffectResult): boolean => !r.ok || (answerField(r, "exitCode") !== undefined && answerField(r, "exitCode") !== 0);
/** A branch that asks for each effect in turn, and goes on only while each answer is the one its predicate expects; else it fails. */
const expecting = (id: string, steps: readonly [Effect, (r: EffectResult) => boolean][]): WaveBranchSpec<number> => {
  const at = (i: number, previous?: EffectResult): WaveBranchStep<number> => {
    if (previous !== undefined && !steps[i - 1][1](previous)) {
      return { done: true, outcome: { status: "failed", code: "WRONG_ANSWER", message: `the answer to step ${i - 1} is not the one expected`, payload: {} } };
    }
    return i < steps.length ? { done: false, state: i, effect: steps[i][0] } : { done: true, outcome: { status: "completed", payload: { asked: steps.length } } };
  };
  return { id, worktree: WAVE_SLICE, start: () => at(0), advance: (i, r) => at(i + 1, r) };
};

const BASE_RUN: { trace?: Trace } = {};
/** The run of the wave machine: its facts and result are those of the scripted run `rich`, computed once. */
const baseRun = (): Trace => (BASE_RUN.trace ??= rich());
/** A machine that asks for `w` as its only effect and then ends with the base run's result. */
function waveMachine(w: RunWaveEffect): Machine {
  return {
    start: () => ({ state: { phase: "design", run: baseRun().run, sub: null } as RunState, effect: w, result: null }),
    advance: (state) => ({ state, effect: null, result: baseRun().result }),
  };
}
const waveTrace = (w: RunWaveEffect): Trace => sim.runMachine(baseRun().info, () => ok({ waveIndex: 0, outcomes: [] }), false, waveMachine(w));

describe("M3.T2: a runWave's branches are compared by what they ask for and how they end", () => {
  test("two waves with the same id, worktree and priority: a branch that starts, advances or finishes differently is caught by nondeterminism", () => {
    const first = shellIn("check:alpha:0");
    const t = waveTrace(wave(oneShot(first, null, DONE)));
    assert.deepEqual(nondeterminism(t, () => waveMachine(wave(oneShot(first, null, DONE)))), []);
    const others: [string, WaveBranchSpec][] = [
      ["start", oneShot(shellIn("check:alpha:1"), null, DONE)],
      ["advance", oneShot(first, shellIn("late:alpha:0"), DONE)],
      ["finish", oneShot(first, null, { status: "failed", code: "NOPE", message: "no", payload: {} })],
    ];
    for (const [what, other] of others) {
      const otherWave = wave(other);
      assert.equal(JSON.stringify(t.effects), JSON.stringify(waveTrace(otherWave).effects), `${what}: the JSON of the effects sees no difference`);
      assert.ok(nondeterminism(t, () => waveMachine(otherWave)).length > 0, `${what}: the replay on the other wave is not caught`);
    }
  });

  test("branches that differ only in an agent's prompt: equal for fieldsOf, different for nondeterminism", () => {
    const a = wave(oneShot(agentIn("implement:alpha:0", "write the tests"), null, DONE));
    const b = wave(oneShot(agentIn("implement:alpha:0", "write other tests"), null, DONE));
    assert.deepEqual(fieldsOf(a), fieldsOf(b));
    assert.ok(nondeterminism(waveTrace(a), () => waveMachine(b)).length > 0);
  });

  test("a branch shaped like a slice (open, red agent, failing check, green agent, check, commit) is traced to its finish", () => {
    // goes on only when each answer is the right one: the worktree's path, the red check failing, the green check passing
    const slice = expecting("alpha", [
      [{ kind: "openWorktree", worktree: WAVE_SLICE }, (r) => answerField(r, "id") === "alpha" && answerField(r, "name") === WAVE_SLICE && answerField(r, "path") === `/runs/r1/${WAVE_SLICE}`],
      [agentIn("implement:alpha:0", "write the failing tests"), (r) => r.ok],
      [shellIn("red-check:alpha:0", "npm test"), (r) => answerFailed(r)],
      [agentIn("implement:alpha:0", "make them pass"), (r) => r.ok],
      [shellIn("check:alpha:0", "npm test"), (r) => r.ok && answerField(r, "exitCode") === 0],
      [shellIn("commit:alpha:0", "git commit"), (r) => r.ok && answerField(r, "exitCode") === 0],
    ]);
    const w = wave(slice);
    assert.equal(traceWaveEffect(w), traceWaveEffect(w), "the default trace is cached per effect object");
    const [br] = traceWaveEffect(w).branches;
    assert.deepEqual(br.steps.map((s) => ("threw" in s ? s.threw : tag(s.effect as Effect))), [
      "openWorktree slice-alpha",
      "agent implement:alpha:0 @slice-alpha",
      "shell red-check:alpha:0 @slice-alpha",
      "agent implement:alpha:0 @slice-alpha",
      "shell check:alpha:0 @slice-alpha",
      "shell commit:alpha:0 @slice-alpha",
    ]);
    assert.deepEqual(br.steps[2], { effect: shellIn("red-check:alpha:0", "npm test"), answer: shell(1, "FAIL: nothing implemented\n") });
    assert.deepEqual(br.finish, { status: "completed", code: null, detail: { payload: { asked: 6 } } });
  });

  test("a branch that never ends stops at the cap of 64 answers, its finish is capped", () => {
    const endless: WaveBranchSpec<number> = {
      id: "alpha",
      worktree: WAVE_SLICE,
      start: () => ({ done: false, state: 0, effect: shellIn("check:alpha:0") }),
      advance: (n) => ({ done: false, state: n + 1, effect: shellIn("check:alpha:0") }),
    };
    const [br] = traceWaveEffect(wave(endless)).branches;
    assert.equal(br.steps.length, 64);
    assert.deepEqual(br.finish, { status: "capped", code: null, detail: {} });
  });

  test("a throwing advance is a step of the trace, threw with its message, and the branch ends", () => {
    const boom: WaveBranchSpec<number> = {
      id: "alpha",
      worktree: WAVE_SLICE,
      start: () => ({ done: false, state: 0, effect: shellIn("check:alpha:0") }),
      advance: () => {
        throw new Error("boom");
      },
    };
    const [br] = traceWaveEffect(wave(boom)).branches;
    assert.deepEqual(br.steps.slice(1), [{ threw: "boom" }]);
    assert.equal(br.finish.status, "threw");
  });

  test("a branch that asks for a wave again and again is traced to a bounded depth, marked truncated", () => {
    const again: WaveBranchSpec<null> = {
      id: "alpha",
      worktree: WAVE_SLICE,
      start: () => ({ done: false, state: null, effect: wave(again) }),
      advance: () => ({ done: true, outcome: DONE }),
    };
    assert.ok(JSON.stringify(traceWaveEffect(wave(again))).includes('"truncated":true'));
  });

  test("fieldsOf sees a branch's shell command: two waves that differ only in it are told apart", () => {
    const a = wave(oneShot(shellIn("check:alpha:0", "npm test"), null, DONE));
    const b = wave(oneShot(shellIn("check:alpha:0", "npm run lint"), null, DONE));
    assert.notDeepEqual(fieldsOf(a), fieldsOf(b));
  });

  test("two branches that differ only after a failing check: caught under the shellFails answers, equal on the default trace", () => {
    const a = wave(askOnFailure(shellIn("check:alpha:0", "npm test"), shellIn("fix:alpha:0")));
    const b = wave(askOnFailure(shellIn("check:alpha:0", "npm test"), shellIn("repair:alpha:0")));
    assert.deepEqual(fieldsOf(a), fieldsOf(b));
    const found = nondeterminism(waveTrace(a), () => waveMachine(b));
    assert.ok(found.length > 0 && found.every((v) => v.includes("under the shellFails answers")), JSON.stringify(found));
  });

  test("two branches that differ only after a failed agent: caught under the agentFails answers, equal on the default trace", () => {
    const a = wave(askOnFailure(agentIn("implement:alpha:0", "write the tests"), shellIn("fix:alpha:0")));
    const b = wave(askOnFailure(agentIn("implement:alpha:0", "write the tests"), shellIn("repair:alpha:0")));
    assert.deepEqual(fieldsOf(a), fieldsOf(b));
    const found = nondeterminism(waveTrace(a), () => waveMachine(b));
    assert.ok(found.length > 0 && found.every((v) => v.includes("under the agentFails answers")), JSON.stringify(found));
  });

  test("a finish that is no JSON is traced as failed with RESULT_INVALID, whatever its payload holds", () => {
    const payloads: [string, unknown][] = [
      ["an undefined field", { x: undefined }],
      ["NaN", NaN],
      ["a Map", new Map()],
      ["a function", () => 1],
    ];
    for (const [what, payload] of payloads) {
      const [br] = traceWaveEffect(wave(oneShot(shellIn("check:alpha:0"), null, { status: "completed", payload } as WaveBranchFinish))).branches;
      assert.deepEqual(br.finish, { status: "failed", code: "RESULT_INVALID", detail: { message: "the branch ended as completed, but its outcome is no JSON" } }, what);
    }
  });
});

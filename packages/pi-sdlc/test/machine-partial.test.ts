// The partial branch (follow-ups 0.5, A9): every end of a run that does not complete, once a slice was accepted, leaves the accepted slices on
// `<prefix><slug>-partial`, unless the feature branch holds them. One table over the ends of the real phases, on the simulated world; the
// oracle (`acceptedSlicesInSight`) also holds on every run of `machine-properties.test.ts`. The command on a real repository is in
// `machine-wave-git.test.ts`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, createMachine, endFailed } from "../src/core/machine.ts";
import type { Machine, PhaseTable } from "../src/core/machine.ts";
import { WARNINGS_MAX_BYTES, finish } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Effect, EffectResult, Status, TddPlan } from "../src/core/types.ts";
import { acceptedSlicesInSight } from "./support/ac4-properties.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import * as sim from "./support/sim.ts";
import type { RunInfo, Script, Trace } from "./support/sim.ts";
import { asking, makeWorld } from "./support/slice-world.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { err, ok, shell, slice } = sim;
const NAME = "sdlc/context-flag-partial";
const FEATURE = "sdlc/context-flag";
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";

const PLAN: TddPlan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
/** A foundation, then two slices that do not need each other: a wave, with an integration worktree from the start. */
const WIDE: TddPlan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] }), slice("gamma", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };

interface End {
  name: string;
  status: Status;
  /** The slices accepted when the run ends. */
  holds: string[];
  plan?: TddPlan;
  script?: Script;
  policy?: sim.Policy;
  cfg?: (c: SdlcConfig) => void;
}

const infoOf = (e: Pick<End, "plan" | "cfg">): RunInfo => {
  const cfg = defaultConfig();
  cfg.artifacts.archiveDir = "/archive";
  cfg.artifacts.commit = true;
  e.cfg?.(cfg);
  return { input: sim.baseInput(), cfg, design: sim.designOf("standard"), plan: e.plan ?? PLAN };
};

const isPartial = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("partial:");
const failed = shell(1, "", "fatal: it broke\n");
const failing = (label: string): sim.Policy => (e) => (e.kind === "shell" && e.label.startsWith(label) ? shell(1, "FAIL: assertion\n") : undefined);
const crashing = (slice_: string): sim.Policy => (e) =>
  e.kind === "agent" && (e.step === "implement" || e.step === "fix") && e.label.split(":")[1] === slice_ ? err("EFFECT_FAILED", "the session is gone") : undefined;

const asks = (blocking: boolean): EffectResult =>
  ok({ claimedPassed: false, summary: "asking", questions: [{ id: "unit", blocking, kind: "gap", question: "Seconds or milliseconds?", evidence: "", proposedDefault: "seconds" }] });
const IMPLEMENTED = ok({ claimedPassed: false, summary: "implemented" });
const firstAsks = (id: string, blocking: boolean): Script => ({ [`implement:${id}:0`]: (n) => (n === 0 ? asks(blocking) : IMPLEMENTED) });
const S3 = { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
/** The guardian's ruling on the first question, routed to the owner. */
const toOwner: Script = { "guardian:-:1": { ok: true, value: { rulings: [sim.s1Ruling("q1", { shiftTier: 3, flags: S3 })] }, contextTokens: 1000 } };
const NO = ok({ approved: false, viewWarning: null });
/** A queue consult whose items are disposed `disposition`, routed to the owner with `shiftTier` 3. */
const queued = (disposition: "backlog" | "adjustment", owner: boolean): sim.Policy => (e) =>
  e.kind === "agent" && e.schema === "queueRuling" ? sim.queueRulingAnswer(e.prompt, () => disposition, () => (owner ? { shiftTier: 3, flags: S3 } : {})) : undefined;
const writes = (file: string, r: EffectResult): sim.Policy => (e) => (e.kind === "writeFiles" && file in e.files ? r : undefined);
const both = (...ps: sim.Policy[]): sim.Policy => (e, k, nth) => ps.reduce<EffectResult | undefined>((r, p) => r ?? p(e, k, nth), undefined);

/** A question that waits in the queue for the phase adjust. */
const QUEUED = firstAsks("alpha", false);
const adjusting = (script: Script, more?: sim.Policy): Pick<End, "script" | "policy"> => ({
  script: { ...QUEUED, ...script },
  policy: more === undefined ? queued("adjustment", false) : both(more, queued("adjustment", false)),
});
const owned = (script: Script, more?: sim.Policy): Pick<End, "script" | "policy"> => ({
  script: { ...QUEUED, ...script },
  policy: more === undefined ? queued("backlog", true) : both(more, queued("backlog", true)),
});

const TWO = ["alpha", "beta"];
const THREE = ["alpha", "beta", "gamma"];

/** Every end that leaves accepted slices and no feature branch, by the phase it comes from. */
const ENDS: End[] = [
  // slices, inline
  { name: "slices: the ladder is exhausted", status: "human_stop", holds: ["alpha"], policy: failing("check:beta:") },
  { name: "slices: the implementer's effect fails outright", status: "failed", holds: ["alpha"], policy: crashing("beta") },
  { name: "slices: the merge an inline slice starts with fails", status: "failed", holds: ["alpha"], script: { "merge:beta:0": failed } },
  {
    name: "slices: the guardian fails twice at beta's question", status: "human_stop", holds: ["alpha"],
    script: { ...firstAsks("beta", true), "guardian:-:1": err("AGENT_FAILED", "crashed"), "guardian:-:2": err("AGENT_TIMEOUT", "slow") },
  },
  { name: "slices: the owner says No to beta's shift", status: "human_stop", holds: ["alpha"], script: { ...firstAsks("beta", true), ...toOwner, "checkpoint sdlc-shift-q1": NO } },
  // the integration worktree has not been brought to alpha yet: its recorded commit does not hold alpha
  { name: "slices: the sync of the integration worktree fails after an inline slice", status: "failed", holds: ["alpha"], plan: WIDE, script: { "sync:alpha:0": failed } },
  // slices, waves
  { name: "a wave: one slice exhausts the ladder, its sibling lands", status: "human_stop", holds: ["alpha", "gamma"], plan: WIDE, policy: failing("check:beta:") },
  { name: "a wave: its answer cannot be read", status: "failed", holds: ["alpha"], plan: WIDE, policy: (e) => (e.kind === "runWave" ? err("INTERNAL_ERROR", "lost") : undefined) },
  { name: "a wave: the landing fails after a slice has landed", status: "failed", holds: ["alpha", "beta"], plan: WIDE, script: { "merge-tree:gamma:0": shell(128, "", "fatal: bad object\n") } },
  { name: "a wave: a branch fails, its sibling lands", status: "failed", holds: ["alpha", "beta"], plan: WIDE, policy: crashing("gamma") },
  {
    name: "a wave: the owner's No in the middle of it", status: "human_stop", holds: ["alpha", "gamma"], plan: WIDE,
    script: { "implement:beta:0": asks(true), ...toOwner, "checkpoint sdlc-shift-q1": NO },
  },
  // adjust
  { name: "adjust: its phase effect fails", status: "failed", holds: TWO, script: { ...QUEUED, "phase adjust": err("INTERNAL_ERROR", "no phase") } },
  { name: "adjust: the queue consult fails for good", status: "failed", holds: TWO, script: { ...QUEUED, "guardian:-:1": err("INVALID_METADATA", "not as created") } },
  { name: "adjust: the proposal cannot be written", status: "failed", holds: TWO, ...owned({}, writes("proposals/adjust.md", err("INTERNAL_ERROR", "disk full"))) },
  { name: "adjust: the checkpoint fails", status: "failed", holds: TWO, ...owned({ "checkpoint sdlc-adjust": err("INTERNAL_ERROR", "no UI") }) },
  { name: "adjust: the owner says No", status: "human_stop", holds: TWO, ...owned({ "checkpoint sdlc-adjust": NO }) },
  {
    name: "adjust: the ledger write after the owner's Yes fails", status: "failed", holds: TWO,
    ...owned({ "checkpoint sdlc-adjust": ok({ approved: true, viewWarning: null }) }, (e) => (ownerLedger(e) ? err("INTERNAL_ERROR", "disk full") : undefined)),
  },
  { name: "adjust: the planner of the adjustment slice fails", status: "failed", holds: TWO, ...adjusting({ "plan:-:adj": err("AGENT_FAILED", "no plan") }) },
  { name: "adjust: the review of its plan fails", status: "failed", holds: TWO, ...adjusting({ "plan_review:-:adj": err("AGENT_FAILED", "no review") }, plansAdj()) },
  { name: "adjust: the evidence of its plan fails", status: "failed", holds: TWO, ...adjusting({ "evidence plan:adjust": err("INTERNAL_ERROR", "no store") }, plansAdj()) },
  { name: "adjust: its worktree fails", status: "failed", holds: TWO, ...adjusting({ "open slice-adj": err("INTERNAL_ERROR", "no worktree") }, plansAdj()) },
  { name: "adjust: the HEAD of its worktree cannot be read", status: "failed", holds: TWO, ...adjusting({ "slice-head:adj:0": failed }, plansAdj()) },
  { name: "adjust: the adjustment slice exhausts the ladder", status: "human_stop", holds: TWO, ...adjusting({}, both(plansAdj(), failing("check:adj:"))) },
  // finalize, up to the feature branch
  { name: "finalize: the cleanup agent fails for good", status: "failed", holds: TWO, script: { "cleanup:-:0": err("EFFECT_FAILED", "the session is gone") } },
  { name: "finalize: the checkout cannot be read after the cleanup", status: "failed", holds: TWO, script: { "cleanup-head:-:0": failed } },
  { name: "finalize: the cleanup left its branch", status: "failed", holds: TWO, script: { "cleanup-head:-:0": shell(0, `refs/heads/elsewhere\n${MOVED}\n1\n`) } },
  { name: "finalize: an ancestry check fails", status: "failed", holds: TWO, script: { "ancestry:alpha:0": failed } },
  { name: "finalize: the feature branch is not made", status: "failed", holds: TWO, script: { "branch:-:0": shell(128, "", "fatal: a branch named it already exists\n") } },
  { name: "finalize: the command of the feature branch cannot be run", status: "failed", holds: TWO, script: { "branch:-:0": err("SHELL_FAILED", "spawn") } },
  { name: "finalize: after waves, the feature branch is not made", status: "failed", holds: THREE, plan: WIDE, script: { "branch:-:0": failed } },
];

/** The write of a ledger that holds a decision of the owner's. */
function ownerLedger(e: Effect): boolean {
  return e.kind === "writeFiles" && (e.files["ledger.json"] ?? "").includes('"decidedBy": "owner"');
}
/** The planner of the adjustment slice answers a valid one-slice plan. */
function plansAdj(): sim.Policy {
  return (e) => (e.kind === "agent" && e.label === "plan:-:adj" ? ok({ slices: [slice(sim.ADJ_SLICE_ID)], suiteCheck: "npm test" }) : undefined);
}

const run = (e: Pick<End, "plan" | "cfg" | "script" | "policy">, policy: sim.Policy | undefined = e.policy): Trace => sim.runScripted(infoOf(e), e.script ?? {}, policy);
const report = (t: Trace): string => `${t.effects.map((e, i) => `  ${i} ${sim.keyOf(e)}`).join("\n")}\nstatus ${t.result.status}: ${t.result.message}\n${t.result.warnings.join("\n")}`;
const accepted = (t: Trace): string[] => t.run.slices.map((s) => s.id).sort();

describe("every end that leaves accepted slices and no feature branch makes the partial branch (A9)", () => {
  for (const e of ENDS) {
    test(e.name, () => {
      const t = run(e);
      assert.deepEqual([t.result.status, accepted(t)], [e.status, e.holds], report(t));
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
      assert.equal(t.result.partialBranch, NAME, report(t));
      assert.equal(t.result.featureBranch, null);
      // the branch, then (the ledger and) the usage, and nothing else: the end flush and the usage stay last
      const after = t.effects.slice(t.effects.findIndex(isPartial) + 1).map(sim.keyOf);
      assert.ok(after.length > 0 && after.at(-1) === "usage" && after.slice(0, -1).every((k) => k === "write launch"), report(t));
      assert.notEqual(t.result.usage, null);
      assert.deepEqual(sim.replay(t, true).result, t.result, "a replay, the state copied through JSON");
    });

    test(`${e.name}: git refuses the branch: the same status and message, one warning with git's reason`, () => {
      const made = run(e);
      const t = run(e, both((x) => (isPartial(x) ? shell(128, "", "fatal: cannot lock ref\n") : undefined), e.policy ?? (() => undefined)));
      assert.deepEqual([t.result.status, t.result.message], [made.result.status, made.result.message], report(t));
      assert.equal(t.result.partialBranch, null);
      assert.deepEqual(t.result.warnings, [`partial branch ${NAME} was not created: git branch exited 128: fatal: cannot lock ref`, ...made.result.warnings]);
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
      assert.equal(t.effects.filter(isPartial).length, 1, "asked once");
    });
  }

  test("the label names the slice the run stopped in and its attempt, else the last accepted slice and its last attempt", () => {
    const labelOf = (name: string): string[] => run(ENDS.find((e) => e.name === name) as End).effects.filter(isPartial).map(sim.keyOf);
    assert.deepEqual(labelOf("slices: the ladder is exhausted"), ["partial:beta:4"]);
    assert.deepEqual(labelOf("slices: the owner says No to beta's shift"), ["partial:beta:0"]);
    assert.deepEqual(labelOf("finalize: the feature branch is not made"), ["partial:beta:0"]);
    assert.deepEqual(labelOf("a wave: its answer cannot be read"), ["partial:alpha:0"]);
  });
});

describe("after finalize's branch step the feature branch holds the work: no partial branch (A9)", () => {
  const after: [string, Script, Partial<End>?][] = [
    ["a worktree cannot be removed", { "remove:alpha:0": failed }],
    ["a worktree's branch cannot be deleted", { "delete-branch:alpha:0": failed }],
    ["the integration worktree cannot be removed", { "remove:@integration:0": failed }, { plan: WIDE }],
    ["the caller's checkout changed", { "caller:-:0": shell(0, `${MOVED}\n`) }],
    ["the archive cannot be written", { "write archive": err("INTERNAL_ERROR", "disk full") }],
    ["a removal's answer has no shape", { "remove:alpha:0": ok("x") }],
  ];
  for (const [name, script, over] of after) {
    test(name, () => {
      const t = run({ ...over, script });
      assert.equal(t.result.status, "failed", report(t));
      assert.deepEqual([t.result.featureBranch, t.result.partialBranch, t.effects.filter(isPartial)], [FEATURE, null, []], report(t));
      assert.ok(t.result.message.split("\n").includes(`feature branch ${FEATURE} created`), report(t));
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
    });
  }
});

describe("no partial branch without an accepted slice, and none for a completed run", () => {
  const none: [string, Status, Script, sim.Policy?][] = [
    ["a completed run", "completed", {}],
    ["the first slice exhausts the ladder", "human_stop", {}, failing("check:alpha:")],
    ["C1 rejected", "rejected", { "checkpoint sdlc-approve-design": NO }],
    ["the first slice's agent fails", "failed", {}, crashing("alpha")],
  ];
  for (const [name, status, script, policy] of none) {
    test(name, () => {
      const t = run({ script, policy });
      assert.deepEqual([t.result.status, t.result.partialBranch, t.effects.filter(isPartial)], [status, null, []], report(t));
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
    });
  }
});

describe("the machine's own failed ends, and a partial branch that cannot be made", () => {
  const stopped = () => run({ policy: failing("check:beta:") });

  test("a phase table that lacks the successor of the slices phase: failed, with the partial branch", () => {
    const table: PhaseTable = { ...PHASES, adjust: undefined };
    const info = infoOf({});
    const happy = sim.happyWorld(info, new Map());
    const t = sim.runMachine(info, (e) => (e.kind === "runWave" ? undefined : happy(e)), false, createMachine(table));
    assert.equal(t.result.message, "phase adjust (after slices) is not part of this machine");
    assert.equal(t.result.partialBranch, NAME, report(t));
    assert.deepEqual(acceptedSlicesInSight(t), []);
  });

  test("a state whose phase the table lacks: failed, with the partial branch", () => {
    const real = createMachine(PHASES);
    const lacking = createMachine({ ...PHASES, slices: undefined });
    const machine: Machine = {
      start: real.start,
      advance: (s, r, c) => (s.phase === "slices" && s.run.slices.length === 1 ? lacking : real).advance(s, r, c),
    };
    const info = infoOf({});
    const happy = sim.happyWorld(info, new Map());
    const t = sim.runMachine(info, (e) => (e.kind === "runWave" ? undefined : happy(e)), false, machine);
    assert.equal(t.result.message, "phase slices is not part of this machine");
    assert.equal(t.result.partialBranch, NAME, report(t));
    assert.deepEqual(acceptedSlicesInSight(t), []);
  });

  for (const [what, answer, why] of [
    ["the effect fails", err("SHELL_FAILED", "spawn"), "SHELL_FAILED: spawn"],
    ["the answer has no shape", ok("x"), "unexpected result (a shell result)"],
    ["a signal ends git", shell(null), "git branch was ended by a signal"],
  ] as const) {
    test(`${what}: the end stays, one warning says why`, () => {
      const t = run({ policy: both((e) => (isPartial(e) ? answer : undefined), failing("check:beta:")) });
      const made = stopped();
      assert.deepEqual([t.result.status, t.result.message, t.result.partialBranch], [made.result.status, made.result.message, null]);
      assert.deepEqual(t.result.warnings, [`partial branch ${NAME} was not created: ${why}`]);
      assert.equal(t.effects.filter(isPartial).length, 1);
      assert.equal(t.effects.at(-1)?.kind, "usage");
    });
  }

  test("a name that cannot be quoted: no effect, the end stays, one warning", () => {
    const t = run({ cfg: (c) => void (c.featureBranchPrefix = "a\u0000/"), policy: failing("check:beta:") });
    assert.deepEqual([t.result.status, t.result.message, t.result.partialBranch], [stopped().result.status, stopped().result.message, null]);
    assert.equal(t.effects.filter(isPartial).length, 0);
    assert.match(t.result.warnings.join(), /^partial branch a\u0000\/context-flag-partial was not created: q: a shell word cannot contain NUL$/);
    assert.equal(t.effects.at(-1)?.kind, "usage");
  });

  test("warnings that fill the result's share do not push the partial branch's warning out", () => {
    const info = infoOf({});
    const slices = [{ id: "alpha", commit: "ab".repeat(20), implLines: 1, audited: false, attempts: 1, finalModel: "m", checks: [] }];
    const warnings = Array.from({ length: 100 }, (_, i) => `warning ${i} ${"x".repeat(500)}`);
    const m = createMachine({
      design: {
        next: null,
        start: (facts: RunFacts) => finish({ phase: "design", run: { ...facts, slices, warnings }, sub: null }, "failed", "why"),
        advance: (state) => finish(state, "failed", "never"),
      },
    });
    const t = sim.runMachine(info, (e) => (isPartial(e) ? shell(128, "", "fatal: no\n") : ok({ usage: null, usageError: "off" })), false, m);
    assert.deepEqual([t.result.status, t.result.message], ["failed", "why"]);
    assert.equal(t.result.warnings[0], `partial branch ${NAME} was not created: git branch exited 128: fatal: no`);
    assert.ok(utf8Bytes(JSON.stringify(t.result.warnings)) <= WARNINGS_MAX_BYTES);
    assert.match(t.result.warnings.at(-1) ?? "", /more warnings not shown$/);
  });
});

describe("a run that the adapter cannot carry on (R5)", () => {
  const ways: [string, End][] = [
    ["a run that completes, with a question in its ledger", { name: "", status: "completed", holds: [], ...adjusting({}) }],
    ["a run that fails, with a question in its ledger", { name: "", status: "human_stop", holds: [], script: QUEUED, policy: failing("check:beta:") }],
  ];
  for (const [name, way] of ways) {
    test(`${name}, ended at each step in turn: failed with the reason, its accepted slices kept, its ledger written, its usage read last`, () => {
      const whole = run(way);
      let [kept, flushed] = [0, 0];
      whole.effects.forEach((at, n) => {
        const real = createMachine(PHASES);
        let i = 0;
        const ends: Machine = { start: real.start, advance: (s, r, c) => (i++ === n ? endFailed(s, "why", c) : real.advance(s, r, c)) };
        const t = sim.runScripted(infoOf(way), way.script, way.policy, 1, undefined, ends);
        const what = `ended at ${sim.keyOf(at)}\n${report(t)}`;
        // the step it ended at did not run; a partial branch made before it is found there by the command, which is asked again
        const own = (i: number): boolean => i > n || (i < n && !isPartial(t.effects[i]));
        const others = { ...t, steps: t.steps.filter((_, j) => own(j)), effects: t.effects.filter((_, j) => own(j)) };
        const after = t.effects.slice(n + 1);
        assert.deepEqual([t.result.status, t.result.message], ["failed", "why"], what);
        assert.equal(t.result.partialBranch, t.run.slices.length === 0 ? null : NAME, what);
        assert.deepEqual(acceptedSlicesInSight(others), [], what);
        assert.ok(after.length <= 3 && after.at(-1)?.kind === "usage" && t.result.usage !== undefined, what);
        assert.deepEqual(t.result.warnings.filter((w) => /partial|ledger|usage/.test(w)), [], what);
        if (t.run.slices.length > 0) kept++;
        if (after.some((e) => e.kind === "writeFiles")) flushed++;
      });
      assert.ok(kept > 5 && flushed > 0);
    });
  }
});

describe("a stopped run is not an end: no partial branch, it can be resumed (A9)", () => {
  test("stopped during beta's turn, alpha accepted: `run` rejects with CANCELLED and asks no partial branch", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pi-sdlc-partial-stop-"));
    try {
      const w = makeWorld({ tmp, policy: asking({}), interruptAt: (at) => at.startsWith("agent implement:beta:0") });
      await assert.rejects(w.run(), (e: unknown) => (e as { code?: unknown }).code === "CANCELLED");
      const effects = w.effects();
      assert.ok(effects.some((x) => x.startsWith("shell commit:alpha:0")), effects.join("\n"));
      assert.ok(effects.some((x) => x.startsWith("agent implement:beta:0")), effects.join("\n"));
      assert.deepEqual(effects.filter((x) => x.includes("partial:")), []);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

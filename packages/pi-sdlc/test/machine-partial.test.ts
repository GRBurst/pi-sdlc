// The partial branch (follow-ups 0.5, A9, A14): from the first acceptance on the accepted slices are on `<prefix><slug>-partial`, until the
// feature branch holds them; every end of a run that does not complete leaves them there. When it is asked for and what is said when git
// refuses it, on the simulated world; the oracle (`acceptedSlicesInSight`) also holds on every run of `machine-properties.test.ts`. The
// commands on a real repository are in `partial-branch-git.test.ts`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, createMachine, endFailed } from "../src/core/machine.ts";
import type { Machine, PhaseTable } from "../src/core/machine.ts";
import { WARNINGS_MAX_BYTES, finish, ledgerUnwritten } from "../src/core/state.ts";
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
const isKeep = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("keep:");
const isDelete = (e: Effect): boolean => e.kind === "shell" && e.label.startsWith("delete-partial:");
/** Git takes neither the branch while the run works nor at its end. */
const LOCKED = shell(128, "", "fatal: cannot lock ref\n");
const NOT_CREATED = `partial branch ${NAME} was not created: git branch exited 128: fatal: cannot lock ref; commit `;
const refusing = (r: EffectResult = LOCKED): sim.Policy => (e) => (isKeep(e) || isPartial(e) ? r : undefined);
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
      const t = run(e, both(refusing(), e.policy ?? (() => undefined)));
      assert.deepEqual([t.result.status, t.result.message], [made.result.status, made.result.message], report(t));
      assert.equal(t.result.partialBranch, null);
      const [first, ...rest] = t.result.warnings;
      assert.ok(first.startsWith(NOT_CREATED) && first.endsWith(" holds every accepted slice"), first);
      assert.deepEqual(rest, made.result.warnings);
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

describe("no partial branch without an accepted slice", () => {
  const none: [string, Status, Script, sim.Policy?][] = [
    ["the first slice exhausts the ladder", "human_stop", {}, failing("check:alpha:")],
    ["C1 rejected", "rejected", { "checkpoint sdlc-approve-design": NO }],
    ["the first slice's agent fails", "failed", {}, crashing("alpha")],
  ];
  for (const [name, status, script, policy] of none) {
    test(name, () => {
      const t = run({ script, policy });
      assert.deepEqual([t.result.status, t.result.partialBranch, t.effects.filter((x) => isPartial(x) || isKeep(x))], [status, null, []], report(t));
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
    });
  }
});

describe("while the run works the branch follows the accepted slices (A14)", () => {
  const command = (t: Trace, label: string): string => t.effects.flatMap((e) => (e.kind === "shell" && e.label === label ? [e.cmd] : []))[0] ?? `no ${label}`;
  const nextOf = (t: Trace, label: string): string => sim.keyOf(t.effects[t.effects.findIndex((e) => sim.keyOf(e) === label) + 1] ?? { kind: "usage" });
  const commit = (t: Trace, id: string): string => t.run.slices.find((s) => s.id === id)?.commit ?? "?";

  test("one slice after the other: made with the first, moved with the second, deleted once the feature branch is there", () => {
    const t = run({});
    assert.equal(t.result.status, "completed", report(t));
    assert.deepEqual([nextOf(t, "commit-id:alpha:0"), nextOf(t, "keep:alpha:0")], ["keep:alpha:0", "merge:beta:0"], report(t));
    assert.equal(command(t, "keep:alpha:0"), sim.partialCmd(commit(t, "alpha")));
    assert.equal(command(t, "keep:beta:0"), sim.partialCmd(commit(t, "beta"), [commit(t, "alpha")]));
    assert.deepEqual([nextOf(t, "branch:-:0"), nextOf(t, "delete-partial:-:0")], ["delete-partial:-:0", "remove:alpha:0"], report(t));
    assert.deepEqual([t.result.partialBranch, t.result.warnings, acceptedSlicesInSight(t)], [null, [], []], report(t));
    assert.deepEqual(sim.replay(t, true).result, t.result, "a replay, the state copied through JSON");
  });

  test("the label has the attempt that was accepted", () => {
    const t = run({ script: { "check:alpha:0": shell(1, "FAIL: assertion\n") } });
    assert.deepEqual(t.effects.filter(isKeep).map(sim.keyOf), ["keep:alpha:1", "keep:beta:0"], report(t));
  });

  test("a wave: once for all it landed, at the merge; the inline slice before it before the integration worktree is brought to it", () => {
    const t = run({ plan: WIDE });
    assert.equal(t.result.status, "completed", report(t));
    assert.deepEqual(t.effects.filter(isKeep).map(sim.keyOf), ["keep:alpha:0", "keep:gamma:0"], report(t));
    assert.deepEqual([nextOf(t, "keep:alpha:0"), nextOf(t, "merge-attach:gamma:0")], ["sync:alpha:0", "keep:gamma:0"], report(t));
    assert.equal(command(t, "keep:gamma:0"), sim.partialCmd(t.run.integration?.commit ?? "?", [commit(t, "alpha")]));
    assert.deepEqual([t.result.warnings, acceptedSlicesInSight(t)], [[], []]);
  });

  test("a wave that lands nothing asks for nothing; the slices that begin again are kept with the wave that lands them", () => {
    const t = run({ plan: WIDE, policy: (_e, key, nth) => (key === "merge-tree:gamma:0" && nth === 0 ? shell(1, `${"3e9e".repeat(10)}\u0000src/shared.ts\u0000\u0000`) : undefined) });
    assert.deepEqual([t.result.status, acceptedSlicesInSight(t)], ["completed", []], report(t));
    assert.deepEqual(t.effects.filter(isKeep).map(sim.keyOf), ["keep:alpha:0", "keep:beta:0", "keep:gamma:1"], report(t));
  });

  test("a wave that ends the run asks once, for the end", () => {
    const t = run(ENDS.find((e) => e.name === "a wave: one slice exhausts the ladder, its sibling lands") as End);
    assert.deepEqual(t.effects.filter((e) => isKeep(e) || isPartial(e)).map(sim.keyOf), ["keep:alpha:0", "partial:beta:4"], report(t));
  });

  test("the adjustment slice counts", () => {
    for (const plan of [PLAN, WIDE]) {
      const t = run({ plan, ...adjusting({}, plansAdj()) });
      assert.deepEqual([t.result.status, acceptedSlicesInSight(t)], ["completed", []], report(t));
      assert.equal(t.effects.filter(isKeep).map(sim.keyOf).at(-1), "keep:adj:0", report(t));
    }
  });

  test("git refuses it while the run works: nothing stops; a later success leaves no warning", () => {
    const happy = run({});
    for (const r of [LOCKED, err("SHELL_FAILED", "spawn"), ok("x"), shell(null)]) {
      const t = run({ script: { "keep:alpha:0": r } });
      assert.deepEqual([t.result, acceptedSlicesInSight(t)], [happy.result, []], report(t));
      assert.deepEqual(t.effects.map(sim.keyOf), happy.effects.map(sim.keyOf));
    }
  });

  test("git never takes it and the feature branch is made: there is no partial branch of this run, and nothing is said of one", () => {
    const happy = run({});
    // the last answer is a refusal, or somebody's branch has the name, or the name's branch is gone again by finalize
    for (const r of [LOCKED, shell(128, `${MOVED}\n`, "fatal: a branch of that name already exists\n")]) {
      const t = run({ policy: refusing(r) });
      assert.deepEqual([t.result, t.run.kept], [happy.result, undefined], report(t));
      assert.deepEqual([t.effects.filter(isDelete), acceptedSlicesInSight(t)], [[], []], "it made none, so it deletes none");
    }
  });

  test("the same when the run then fails: with the feature branch made, nothing is said of a partial branch it never made", () => {
    const t = run({ policy: refusing(), script: { "remove:alpha:0": failed } });
    assert.deepEqual([t.result.status, t.result.featureBranch, t.result.partialBranch, t.result.warnings], ["failed", FEATURE, null, []], report(t));
  });

  test("the last slice is not on it, the branch is deleted all the same: no warning about a branch that is gone", () => {
    const t = run({ script: { "keep:beta:0": LOCKED } });
    assert.deepEqual([t.result.status, t.result.warnings, acceptedSlicesInSight(t)], ["completed", [], []], report(t));
    assert.equal(command(t, "delete-partial:-:0").includes(commit(t, "alpha")), true);
  });

  test("the branch cannot be deleted: one warning, and the run completes as it would have, its worktrees removed", () => {
    const happy = run({});
    const at = commit(happy, "beta");
    const left = "; feature branch sdlc/context-flag holds every accepted slice";
    for (const [r, said] of [
      [shell(1, `${at}\n`, "error: cannot delete branch\n"), `partial branch ${NAME} was left at commit ${at}: git branch exited 1: error: cannot delete branch${left}`],
      [shell(1, `${MOVED}\n`), `partial branch ${NAME} was left at commit ${MOVED}, where this run did not put it last${left}`],
      [shell(1, `symref\n`), `partial branch ${NAME} was left: it is a symbolic ref, which this run neither moves nor deletes${left}`],
      [shell(128, `${at}\nunheld\n`), `partial branch ${NAME} was left at commit ${at}: feature branch ${FEATURE} is not there or does not hold commit ${at}, which holds every accepted slice`],
      [shell(1, `symref\nunheld\n`), `partial branch ${NAME} was left: it is a symbolic ref, which this run neither moves nor deletes; feature branch ${FEATURE} is not there or does not hold commit ${at}, which holds every accepted slice`],
      // gone is exit 0: only a shell that broke answers otherwise without saying where the branch is
      [shell(1, ""), `it is not known whether partial branch ${NAME} was deleted: git branch exited 1${left}`],
      [err("SHELL_FAILED", "spawn"), `it is not known whether partial branch ${NAME} was deleted: SHELL_FAILED: spawn${left}`],
    ] as const) {
      const t = run({ script: { "delete-partial:-:0": r } });
      assert.deepEqual(t.result, { ...happy.result, warnings: [said] }, report(t));
      assert.deepEqual(t.effects.map(sim.keyOf), happy.effects.map(sim.keyOf));
      assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
    }
  });

  test("an end that is no failure of the branch: it is asked again, and moved on from where the last answer left it", () => {
    const t = run({ plan: WIDE, script: { "keep:gamma:0": LOCKED, "cleanup:-:0": err("EFFECT_FAILED", "the session is gone") } });
    assert.deepEqual([t.result.status, t.result.partialBranch, t.result.warnings, acceptedSlicesInSight(t)], ["failed", NAME, [], []], report(t));
    assert.equal(t.effects.filter(isPartial).map((e) => (e.kind === "shell" ? e.cmd : ""))[0], sim.partialCmd(t.run.integration?.commit ?? "?", [commit(t, "alpha")]));
  });

  test("the owner deleted or moved the branch, and git refuses it at the end: the warning says so", () => {
    const at = (r: EffectResult): string => run({ script: { "partial:beta:4": r }, policy: failing("check:beta:") }).result.warnings[0];
    assert.match(at(LOCKED), /^partial branch sdlc\/context-flag-partial is gone and was not created again: git branch exited 128: fatal: cannot lock ref; commit /);
    assert.match(at(shell(128, `${MOVED}\n`, "fatal: exists\n")), new RegExp(`^partial branch ${NAME} is at commit ${MOVED}, where this run did not put it last, and stays there: git branch exited 128: fatal: exists; it lacks no accepted slice; commit `));
    assert.match(at(shell(128, `${MOVED}\n?\n`, "fatal: exists\n")), /; what it lacks is not known; /);
  });

  test("the deletion asks in its own shell whether the feature branch is there and holds the accepted tip", () => {
    for (const plan of [PLAN, WIDE]) {
      const t = run({ plan });
      const tip = t.run.integration?.commit ?? commit(t, "beta");
      assert.ok(command(t, "delete-partial:-:0").includes(`git merge-base --is-ancestor '${tip}' 'refs/heads/${FEATURE}'`), command(t, "delete-partial:-:0"));
    }
  });

  test("a warning names five slices at most, and its end is not cut by what git says", () => {
    const ids = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta"];
    const plan: TddPlan = { slices: ids.map((id, i) => slice(id, i === 0 ? {} : { dependsOn: [ids[i - 1]] })), suiteCheck: null };
    const [first, ...others] = run({ plan }).run.slices.map((s) => s.commit);
    const held = shell(128, `${[first, ...others].join("\n")}\n`, `fatal: ${"x".repeat(5000)}\n`);
    const t = run({ plan, policy: (e) => ((isKeep(e) && sim.keyOf(e) !== "keep:alpha:0") || isPartial(e) ? held : undefined), script: { "branch:-:0": failed } });
    assert.match(t.result.warnings[0], new RegExp(`^partial branch ${NAME} is still at commit ${first}: git branch exited 128: fatal: x+…; it lacks slices beta, gamma, delta, epsilon, zeta and 1 more; commit ${others.at(-1)} holds every accepted slice$`));
    assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
  });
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
    test(`${what}: the end stays, one warning says that nobody knows, and why`, () => {
      const t = run({ policy: both(refusing(answer), failing("check:beta:")) });
      const made = stopped();
      assert.deepEqual([t.result.status, t.result.message, t.result.partialBranch], [made.result.status, made.result.message, null]);
      const tip = t.run.slices[0].commit;
      assert.deepEqual(t.result.warnings, [`it is not known whether partial branch ${NAME} was moved to commit ${tip}: ${why}; commit ${tip} holds every accepted slice`]);
      assert.equal(t.effects.filter(isPartial).length, 1);
      assert.equal(t.effects.at(-1)?.kind, "usage");
    });
  }

  test("a name that cannot be quoted: no effect, the end stays, one warning", () => {
    const t = run({ cfg: (c) => void (c.featureBranchPrefix = "a\u0000/"), policy: failing("check:beta:") });
    assert.deepEqual([t.result.status, t.result.message, t.result.partialBranch], [stopped().result.status, stopped().result.message, null]);
    assert.equal(t.effects.filter((e) => isPartial(e) || isKeep(e)).length, 0);
    assert.deepEqual(acceptedSlicesInSight(t), [], report(t));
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
    assert.equal(t.result.warnings[0], `partial branch ${NAME} was not created: git branch exited 128: fatal: no; commit ${"ab".repeat(20)} holds every accepted slice`);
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
    test(`${name}, ended at each step in turn: failed with the reason, its accepted slices on a branch, its usage read last, and no ledger written, for the file may be newer`, () => {
      const whole = run(way);
      let [kept, onFeature, unwritten] = [0, 0, 0];
      whole.effects.forEach((at, n) => {
        const real = createMachine(PHASES);
        let i = 0;
        const ends: Machine = { start: real.start, advance: (s, r, c) => (i++ === n ? endFailed(s, "why", c) : real.advance(s, r, c)) };
        const isFeatureMade = whole.effects.slice(0, n).some((e) => sim.keyOf(e) === "branch:-:0");
        const holds: sim.Policy = (e) => (isPartial(e) && isFeatureMade ? shell(0, "held\n") : undefined); // as git answers: partial-branch-git.test.ts
        const t = sim.runScripted(infoOf(way), way.script, way.policy === undefined ? holds : both(holds, way.policy), 1, undefined, ends);
        const what = `ended at ${sim.keyOf(at)}\n${report(t)}`;
        // the step it ended at did not run; a partial branch of the end before it is asked for again
        const own = (i: number): boolean => i > n || (i < n && !isPartial(t.effects[i]));
        const others = { ...t, steps: t.steps.filter((_, j) => own(j)), effects: t.effects.filter((_, j) => own(j)) };
        const after = t.effects.slice(n + 1);
        assert.deepEqual([t.result.status, t.result.message], ["failed", "why"], what);
        assert.deepEqual([t.result.featureBranch, t.result.partialBranch], isFeatureMade ? [FEATURE, null] : [null, t.run.slices.length === 0 ? null : NAME], what);
        if (!isFeatureMade) assert.deepEqual(acceptedSlicesInSight(others), [], what);
        assert.deepEqual(after.map(sim.keyOf), t.run.slices.length === 0 ? ["usage"] : [sim.keyOf(after[0]), "usage"], what);
        assert.ok(t.run.slices.length === 0 || isPartial(after[0]), what);
        assert.notEqual(t.result.usage, undefined, what);
        assert.deepEqual(t.result.warnings.filter((w) => /partial|ledger|usage/.test(w)), [], what);
        if (t.run.slices.length > 0) kept++;
        if (isFeatureMade) onFeature++;
        if (ledgerUnwritten(t.run)) unwritten++;
      });
      assert.ok(kept > 5 && unwritten > 0 && (way.status !== "completed" || onFeature > 5), [kept, unwritten, onFeature].join());
    });
  }

  test("its record may go on: a warning of the partial branch speaks of the slices before the step alone", () => {
    const real = createMachine(PHASES);
    const ends: Machine = { start: real.start, advance: (s, r, c) => (s.run.slices.length === 1 && s.end === undefined && s.partial === undefined && s.accepted === undefined ? endFailed(s, "why", c) : real.advance(s, r, c)) };
    const t = sim.runScripted(infoOf({}), {}, (e) => (isPartial(e) ? LOCKED : undefined), 1, undefined, ends);
    const [alpha] = t.run.slices;
    assert.deepEqual([t.result.status, t.result.partialBranch, t.result.slices.map((s) => s.id)], ["failed", null, ["alpha"]]);
    assert.match(t.result.warnings[0], new RegExp(`^partial branch ${NAME} .*; commit ${alpha.commit} holds every slice accepted before this step$`));
  });
});

describe("a run that is stopped under the machine is no end: its branch stays where the last acceptance put it (A9, A14)", () => {
  test("stopped during beta's turn, alpha accepted: `run` rejects with CANCELLED, alpha was kept, no end is made", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pi-sdlc-partial-stop-"));
    try {
      const w = makeWorld({ tmp, policy: asking({}), interruptAt: (at) => at.startsWith("agent implement:beta:0") });
      await assert.rejects(w.run(), (e: unknown) => (e as { code?: unknown }).code === "CANCELLED");
      const effects = w.effects();
      assert.ok(effects.some((x) => x.startsWith("shell commit:alpha:0")), effects.join("\n"));
      assert.ok(effects.some((x) => x.startsWith("agent implement:beta:0")), effects.join("\n"));
      assert.deepEqual(effects.filter((x) => /(keep|partial):/.test(x)).map((x) => x.split(" ")[1]), ["keep:alpha:0"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

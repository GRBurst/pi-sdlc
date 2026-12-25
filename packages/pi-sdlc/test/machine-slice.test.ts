// The slices phase (spec §3 rows 5 and 6, R3 to R5, §5.4, §5.5, §9, §15; plan M1.12): one attempt per
// slice. The machine is scripted as in machine-plan.test.ts: a responder answers every effect in the
// shapes the adapter will give (spec §14.3) and the tests read the effect sequence, the result and the
// facts the next phase is started with. A stand-in phase hands over an opened plan, and a stand-in
// `finalize` records what it is started with; one integration test runs the real plan phase into the
// slices phase. The expected traces are written by hand; the production builders (prompts, commands,
// chunking) serve only as wiring oracles for the text of one effect.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkCmd, gitCmd, readCmd, userCheckCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { implValue } from "../src/core/decode.ts";
import { PHASES, createMachine } from "../src/core/machine.ts";
import { phasePlan } from "../src/core/phase-plan.ts";
import { afterPartial, commitCmd, parseStatus, partialBranch, phaseSlices, startAt } from "../src/core/phase-slices.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { forwardCmd } from "../src/core/slice-wave.ts";
import { implementPrompt, reviewPrompt } from "../src/core/prompts.ts";
import type { PromptExtras } from "../src/core/prompts.ts";
import { chunkDiff } from "../src/core/review-chunks.ts";
import { diffFlags, flagLines, flagsBlock } from "../src/core/review-flags.ts";
import { finish, handOver, initialFacts, openedPlan } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { CheckRecord, Design, Effect, EffectResult, Flag, LedgerEntry, Requirement, Review, ReviewGate, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig as fullConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import { REVIEWED_TREE as TREE, partialCmd, staged } from "./support/sim.ts";
import { USAGE } from "./support/usage-fixture.ts";

/** The config of these tests: the ladder is one local rung and `localRetryCap` is 1, so `R` is two local rungs and the
 * cap is used up by attempt 0: an attempt that fails ends its slice at once (`human_stop`, the ladder's end, spec
 * §5.2; at critical with `startAtCloud` the one rung after the cloud rung 0 is local, which ends it as well). What
 * follows a failed attempt is machine-escalation.test.ts's. */
const defaultConfig = (): SdlcConfig => {
  const cfg = fullConfig();
  for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = ["sdlc-hybrid-fix1"];
  cfg.workflows.hybrid.localRetryCap = 1;
  return cfg;
};

const INPUT: RunInput = { task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  requirements: [
    { id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" },
    { id: "AC-2", kind: "ac", text: "a missing file stops the run before anything is copied" },
    { id: "INV-1", kind: "inv", text: "the launch dir holds only the named files" },
  ],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW = { path: `${LAUNCH_DIR}/overview.md`, text: "# A --context flag\n" };

const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, covers: ["AC-1"], ...over,
});
const ALPHA = slice("alpha");
const BETA = slice("beta", { covers: ["INV-1", "AC-2"], dependsOn: ["alpha"] }); // the plans here mean a serial run, and say so
const PLAN: TddPlan = { slices: [ALPHA, BETA], suiteCheck: "npm test" };
const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
/** The id a slice's commit has, 40 hex digits: the first letter's code, repeated. */
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);

/** The one record an accepted slice has: its check, which passed. */
const CHECKED: CheckRecord = {
  gateId: "slice_gate", scope: "slice_gate", status: "PASS", exitCode: 0, durationMs: 0, command: null, skipReason: null, artifactSha256: null, failureSignature: null,
};

const PASS: Review = { verdict: "pass", findings: [] };
const blocker = (message: string): Review => ({ verdict: "fail", findings: [{ severity: "blocker", file: "src/alpha.ts", message }] });

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });
/** `git status --porcelain -z`: every entry ends in NUL. */
const porcelain = (...entries: string[]): string => entries.map((e) => `${e}\u0000`).join("");

const fileDiff = (path: string, lines: number): string =>
  [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`),
  ].join("\n") + "\n";
/** The staged diff of a slice that adds its one file (3 lines) and its test (3 lines, none of them a kept one). */
const diffOf = (id: string, impl = 3): string => fileDiff(`src/${id}.ts`, impl) + fileDiff(`test/${id}.test.ts`, 3);

/** What the responder answers per effect; the agents' and the shells' answers depend on the slice and the attempt. */
interface Answers {
  phase: EffectResult;
  merge: (id: string) => EffectResult;
  red: (id: string) => EffectResult;
  redCheck: (id: string, a: number) => EffectResult;
  green: (id: string) => EffectResult;
  /** The read of the checkout after the green turn; `base` is the commit the slice's HEAD must descend from. */
  head: (id: string, base: string) => EffectResult;
  uncommit: (id: string) => EffectResult;
  status: (id: string) => EffectResult;
  check: (id: string) => EffectResult;
  suite: (id: string) => EffectResult;
  diff: (id: string) => EffectResult;
  review: (gate: string, id: string, a: number, chunk: number) => EffectResult;
  commit: (id: string) => EffectResult;
  commitId: (id: string) => EffectResult;
  evidence: (label: string) => EffectResult;
  usage: EffectResult;
}

/** What the HEAD read prints: the branch HEAD is on ("" when detached), HEAD, and whether the base is its ancestor. */
const headOut = (ref: string, head: string, descends = true): string => `${ref}\n${head}\n${descends ? 1 : 0}\n`;

const happy = (): Answers => ({
  phase: ok(null),
  merge: () => shell(0),
  red: () => ok({ claimedPassed: false, summary: "wrote the tests" }),
  redCheck: () => shell(1, "FAIL: nothing implemented\n"),
  green: () => ok({ claimedPassed: false, summary: "implemented" }),
  head: (id, base) => shell(0, headOut(`refs/heads/${branchOf(id)}`, base)),
  uncommit: () => shell(0),
  status: (id) => shell(0, porcelain(`?? src/${id}.ts`, `?? test/${id}.test.ts`)),
  check: () => shell(0, "ok\n"),
  suite: () => shell(0, "ok\n"),
  diff: (id) => shell(0, staged(diffOf(id))),
  review: () => ok(structuredClone(PASS)),
  commit: () => shell(0),
  commitId: (id) => shell(0, `${shaOf(id)}\n`),
  evidence: () => ok(null),
  usage: ok({ usage: USAGE, usageError: null }),
});

/** A scripted answer to each effect the phase emits; `turns` counts the sends of one implement label
 * (the first is the red turn, the second the green one). */
function respond(a: Answers, e: Effect, turns: Map<string, number>): EffectResult {
  switch (e.kind) {
    case "phase": return a.phase;
    case "usage": return a.usage;
    case "evidence": return a.evidence(e.label);
    case "agent": {
      const [key, id, att, chunk] = e.label.split(":");
      if (e.step === "implement" || e.step === "fix") {
        const n = (turns.get(e.label) ?? 0) + 1;
        turns.set(e.label, n);
        return n === 1 ? a.red(id) : a.green(id);
      }
      return a.review(key, id, Number(att), Number(chunk));
    }
    case "shell": {
      const [kind, id, att] = e.label.split(":");
      switch (kind) {
        case "merge": return a.merge(id);
        case "red-check": return a.redCheck(id, Number(att));
        case "head": return a.head(id, /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "no base in the command");
        case "uncommit": return a.uncommit(id);
        case "status": return a.status(id);
        case "check": return a.check(id);
        case "suite": return a.suite(id);
        case "diff": return a.diff(id);
        case "commit": return a.commit(id);
        case "commit-id": return a.commitId(id);
        case "partial":
        case "score-tree": return shell(0);
        default: throw new Error(`the slices phase emitted a shell effect labelled ${e.label}`);
      }
    }
    default: throw new Error(`the slices phase emitted a ${e.kind} effect`);
  }
}

/** Each effect as one line: its kind, its label or name, and the scope it runs in. */
function tag(e: Effect): string {
  switch (e.kind) {
    case "phase": return `phase ${e.name}`;
    case "agent": return `agent ${e.label} @${e.worktree ?? "-"}`;
    case "shell": return `shell ${e.label} @${e.worktree ?? "-"}`;
    case "usage": return "usage";
    case "evidence": return `evidence ${e.label}`;
    default: return e.kind;
  }
}

/** What the stand-in plan phase hands over: an approved design and a plan with every worktree opened. */
const opened = (plan: TddPlan = PLAN, tier: Tier = "standard"): Partial<RunFacts> => ({
  launchHead: HEAD, launchDir: LAUNCH_DIR, overview: OVERVIEW, design: DESIGN, tier, plan,
  worktrees: plan.slices.map((s) => ({ id: s.id, name: `slice-${s.id}`, path: `/runs/r1/slice-${s.id}`, branch: branchOf(s.id) })),
  baseline: plan.suiteCheck === null ? "skipped" : "green",
});

function stubPlan(facts: Partial<RunFacts>): Phase {
  return {
    next: "slices",
    start: (run) => handOver({ phase: "design", run: { ...run, ...facts }, sub: null }),
    advance: (state) => finish(state, "failed", "the plan stub is never advanced"),
  };
}

/** A successor that records the facts it is started with and ends the run, usage read (as finalize will). */
function recordingFinalize(seen: RunFacts[]): Phase {
  return {
    next: null,
    start(run) {
      seen.push(run);
      const done = finish({ phase: "finalize", run, sub: null }, "completed", "finalize stub");
      return { ...done, result: { ...done.result, usage: USAGE } };
    },
    advance: (state) => finish(state, "failed", "the finalize stub is never advanced"),
  };
}

const sliceMachine = (seen: RunFacts[] = [], facts: Partial<RunFacts> = opened()) =>
  createMachine({ design: stubPlan(facts), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize(seen) });

interface Driven {
  effects: Effect[];
  trace: string[];
  result: SdlcResult;
  last: Advance;
  seen: RunFacts[];
}

interface Options {
  cfg?: SdlcConfig;
  plan?: TddPlan;
  tier?: Tier;
  input?: RunInput;
  facts?: Partial<RunFacts>;
}

function drive(a: Answers = happy(), o: Options = {}): Driven {
  const cfg = o.cfg ?? defaultConfig();
  const seen: RunFacts[] = [];
  const m = sliceMachine(seen, { ...opened(o.plan, o.tier), ...o.facts });
  const turns = new Map<string, number>();
  const effects: Effect[] = [];
  let adv: Advance = m.start(o.input ?? INPUT, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 120, "the run does not end");
    effects.push(adv.effect);
    adv = m.advance(adv.state, respond(a, adv.effect, turns), cfg);
  }
  return { effects, trace: effects.map(tag), result: adv.result, last: adv, seen };
}

/** A run that ends at the hand-over to finalize. */
function finalized(a: Answers = happy(), o: Options = {}) {
  const d = drive(a, o);
  assert.equal(d.result.message, "finalize stub", `the run reached finalize: ${d.result.message}`);
  assert.equal(d.seen.length, 1);
  return { ...d, run: d.seen[0] };
}

const agentOf = (effects: readonly Effect[], label: string, nth = 0): Extract<Effect, { kind: "agent" }> => {
  const found = effects.filter((x) => x.kind === "agent" && x.label === label);
  const e = found[nth];
  if (e === undefined || e.kind !== "agent") throw new Error(`no agent effect ${label} #${nth}`);
  return e;
};
const shellOf = (effects: readonly Effect[], label: string): Extract<Effect, { kind: "shell" }> => {
  const e = effects.find((x) => x.kind === "shell" && x.label === label);
  if (e === undefined || e.kind !== "shell") throw new Error(`no shell effect ${label}`);
  return e;
};

const deepFreeze = <T>(x: T): T => {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
};

/** Slice alpha's whole attempt up to and including its commit, one chunk, with the standard gates. */
const ALPHA_TRACE = [
  "agent implement:alpha:0 @slice-alpha",
  "shell red-check:alpha:0 @slice-alpha",
  "agent implement:alpha:0 @slice-alpha",
  "shell head:alpha:0 @slice-alpha",
  "shell status:alpha:0 @slice-alpha",
  "shell check:alpha:0 @slice-alpha",
  "shell suite:alpha:0 @slice-alpha",
  "shell diff:alpha:0 @slice-alpha",
  "agent pre_review:alpha:0:1 @slice-alpha",
  "evidence review:pre_review:alpha:0",
  "agent final_review:alpha:0:1 @slice-alpha",
  "evidence review:final_review:alpha:0",
  "shell commit:alpha:0 @slice-alpha",
  "shell commit-id:alpha:0 @slice-alpha",
];
/** The failing attempt's trace up to and including the effect `last`, then the machine's `usage`. */
const upTo = (trace: readonly string[], last: string): string[] => [...trace.slice(0, trace.indexOf(last) + 1), "usage"];

/** The staged diff read (spec §5.5; M6.9 review F8: `diff.suppressBlankEmpty=false` keeps a blank context line a " " line, as the parser counts;
 * v0.2.1: the tree of the staged index first, the one the gates review and the commit must find again). */
const DIFF_CMD = "git add -A && git write-tree && git -c diff.suppressBlankEmpty=false -c diff.renames=true -c diff.orderFile=/dev/null -c core.quotePath=true diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv";

const AC1: Requirement = { id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" };
const AC2: Requirement = { id: "AC-2", kind: "ac", text: "a missing file stops the run before anything is copied" };
const INV1: Requirement = { id: "INV-1", kind: "inv", text: "the launch dir holds only the named files" };
/** What the slice's prompts carry besides their step's inputs, written from the fixtures (never by the production helper):
 * the run's tier (standard), the slice's covered requirements, no decision in force, no flag, the guardian on (the fixture config). */
const extras = (covers: Requirement[], over: Partial<PromptExtras> = {}): PromptExtras => ({ tier: "standard", covers, inForce: [], flags: [], guardian: true, ...over });
const EX_ALPHA = extras([AC1]);
const EX_BETA = extras([INV1, AC2]);

describe("the phase", () => {
  test("the default machine has the slices phase, which plan hands over to and which hands over to adjust (M6.22)", () => {
    assert.equal(PHASES.slices, phaseSlices);
    assert.equal(phasePlan.next, "slices");
    assert.equal(phaseSlices.next, "adjust");
  });

  test("it starts with the phase effect, named slices, outside every scope", () => {
    const adv = createMachine({ design: stubPlan(opened()), slices: phaseSlices, adjust: phaseAdjust }).start(INPUT, defaultConfig());
    assert.deepEqual(adv.effect, { kind: "phase", name: "slices" });
    assert.equal(adv.state.phase, "slices");
  });

  test("started without an opened plan it fails the run and does not throw", () => {
    const { result, trace } = drive(happy(), { facts: { plan: null } });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "slices phase: started without an opened plan");
    assert.deepEqual(trace, ["usage"]);
  });

  test("a phase effect that fails fails the run, naming it", () => {
    const { result } = drive({ ...happy(), phase: err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "phase slices: CANCELLED: stopped");
  });

  test("the happy path: both slices, each one attempt from the red turn to its commit, stacked, then the hand-over", () => {
    const { trace } = finalized();
    assert.deepEqual(trace, [
      "phase slices",
      ...ALPHA_TRACE,
      "shell merge:beta:0 @slice-beta",
      "agent implement:beta:0 @slice-beta",
      "shell red-check:beta:0 @slice-beta",
      "agent implement:beta:0 @slice-beta",
      "shell head:beta:0 @slice-beta",
      "shell status:beta:0 @slice-beta",
      "shell check:beta:0 @slice-beta",
      "shell suite:beta:0 @slice-beta",
      "shell diff:beta:0 @slice-beta",
      "agent pre_review:beta:0:1 @slice-beta",
      "evidence review:pre_review:beta:0",
      "agent final_review:beta:0:1 @slice-beta",
      "evidence review:final_review:beta:0",
      "shell commit:beta:0 @slice-beta",
      "shell commit-id:beta:0 @slice-beta",
    ]);
  });

  test("the hand-over: finalize is started once with every accepted slice, in plan order", () => {
    const { run } = finalized();
    assert.deepEqual(run.slices, [
      { id: "alpha", commit: shaOf("alpha"), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [CHECKED] },
      { id: "beta", commit: shaOf("beta"), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [CHECKED] },
    ]);
    assert.equal(openedPlan(run)?.plan, PLAN);
  });

  test("a plan of one slice has no merge", () => {
    const plan: TddPlan = { slices: [ALPHA], suiteCheck: null };
    const { trace } = finalized(happy(), { plan });
    assert.deepEqual(trace.filter((t) => t.includes("merge")), []);
    assert.equal(trace.includes("shell suite:alpha:0 @slice-alpha"), false);
  });

  test("a machine without a finalize phase fails the run with the machine's message after the last slice (the adjust phase hands over to it)", () => {
    const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, adjust: phaseAdjust });
    const cfg = defaultConfig();
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    assert.equal(adv.result.status, "failed");
    assert.equal(adv.result.message, "phase finalize (after adjust) is not part of this machine");
    assert.equal(adv.result.slices.length, 2);
  });

  test("a machine without an adjust phase fails the run with the machine's message after the last slice: no phase is passed over (M6.22 review M1)", () => {
    const seen: RunFacts[] = [];
    const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, finalize: recordingFinalize(seen) });
    const cfg = defaultConfig();
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    assert.equal(adv.result.status, "failed");
    assert.equal(adv.result.message, "phase adjust (after slices) is not part of this machine");
    assert.equal(adv.result.slices.length, 2);
    assert.equal(seen.length, 0);
  });
});

describe("stacking (spec §9)", () => {
  test("slice k > 1 starts with its branch moved forward to slice k-1's commit, in its own scope, before any agent", () => {
    const { effects } = finalized();
    const merge = shellOf(effects, "merge:beta:0");
    assert.deepEqual(merge, { kind: "shell", label: "merge:beta:0", worktree: "slice-beta", ...forwardCmd(branchOf("beta"), shaOf("alpha")) });
    assert.equal(merge.timeoutMs, 120000);
    assert.ok(merge.cmd.startsWith(`[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branchOf("beta")}' ] || `), "only on its own branch");
    assert.ok(merge.cmd.includes(`git merge-base --is-ancestor HEAD '${shaOf("alpha")}' || `), "only forward");
  });

  test("the first slice has no merge: its red turn follows the phase effect", () => {
    assert.deepEqual(finalized().trace.slice(0, 2), ["phase slices", "agent implement:alpha:0 @slice-alpha"]);
  });

  test("the branch is quoted, never run as a shell fragment of ours", () => {
    const facts = opened();
    const worktrees = facts.worktrees!.map((w) => (w.id === "beta" ? { ...w, branch: "it's; rm -rf /" } : w));
    const head: Answers["head"] = (id, base) => shell(0, headOut(`refs/heads/${id === "beta" ? "it's; rm -rf /" : branchOf(id)}`, base));
    const { effects } = finalized({ ...happy(), head }, { facts: { worktrees } });
    const { cmd } = shellOf(effects, "merge:beta:0");
    assert.equal(cmd, forwardCmd("it's; rm -rf /", shaOf("alpha")).cmd);
    assert.ok(cmd.startsWith("[ \"$(git symbolic-ref -q HEAD)\" = 'refs/heads/it'\\''s; rm -rf /' ] || { echo 'the checkout is not on it'\\''s; rm -rf /: nothing was changed' >&2;"), cmd);
  });

  test("three slices stack on the one before each", () => {
    const plan: TddPlan = { slices: [ALPHA, BETA, slice("gamma", { dependsOn: ["beta"] })], suiteCheck: null };
    const { effects } = finalized(happy(), { plan });
    assert.equal(shellOf(effects, "merge:beta:0").cmd, forwardCmd(branchOf("beta"), shaOf("alpha")).cmd);
    assert.equal(shellOf(effects, "merge:gamma:0").cmd, forwardCmd(branchOf("gamma"), shaOf("beta")).cmd);
  });

  test("a merge that exits non-zero fails the run, naming both slices and git's stderr: no implementer runs", () => {
    const { result, trace } = drive({ ...happy(), merge: () => shell(1, "", "fatal: Not possible to fast-forward, aborting.\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "merge of slice alpha into slice beta exited 1: fatal: Not possible to fast-forward, aborting.");
    assert.equal(trace.at(-2), "shell merge:beta:0 @slice-beta");
    assert.equal(trace.filter((t) => t.includes("implement:beta")).length, 0);
  });

  test("a start that the command refuses (exit 3) fails the run with the command's reason: no implementer runs", () => {
    const { result, trace } = drive({ ...happy(), merge: () => shell(3, "", "the checkout is not on b: nothing was changed\n") });
    assert.deepEqual([result.status, result.message], ["failed", "merge of slice alpha into slice beta: the checkout is not on b: nothing was changed"]);
    assert.equal(trace.filter((t) => t.includes("implement:beta")).length, 0);
  });

  test("a merge ended by a signal fails the run", () => {
    const { result } = drive({ ...happy(), merge: () => shell(null) });
    assert.equal(result.message, "merge of slice alpha into slice beta was ended by a signal");
  });

  test("a merge effect that fails fails the run", () => {
    const { result } = drive({ ...happy(), merge: () => err("SHELL_FAILED", "timed out") });
    assert.equal(result.message, "merge of slice alpha into slice beta: SHELL_FAILED: timed out");
  });
});

describe("the red turn (spec §3 R4, R5)", () => {
  test("one agent: step implement, schema impl, no retry, the slice's scope, the session <id>-a<attempt>, the rung 0 alias", () => {
    const { effects, run } = finalized();
    assert.deepEqual(agentOf(effects, "implement:alpha:0", 0), {
      kind: "agent",
      label: "implement:alpha:0",
      step: "implement",
      model: "sdlc-hybrid-implement",
      prompt: implementPrompt(INPUT, DESIGN, ALPHA, "red", "npm test", undefined, EX_ALPHA),
      schema: "impl",
      worktree: "slice-alpha",
      session: "alpha-a0",
      retries: 0,
      guides: ["typescript"],
    });
    assert.equal(run.slices[0].finalModel, "local/fast:high");
  });

  test("the red check is the slice's check, bounded, in the slice's scope", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "red-check:alpha:0"), {
      kind: "shell", label: "red-check:alpha:0", worktree: "slice-alpha", ...userCheckCmd("node --test test/alpha.test.ts", 900000),
    });
  });

  test("a failing check is the red the attempt needs: the green turn follows in the same session, with the green prompt", () => {
    const { effects } = finalized();
    const [red, green] = [agentOf(effects, "implement:alpha:0", 0), agentOf(effects, "implement:alpha:0", 1)];
    assert.equal(green.session, red.session);
    assert.equal(green.model, red.model);
    assert.equal(green.prompt, implementPrompt(INPUT, DESIGN, ALPHA, "green", "npm test", undefined, EX_ALPHA));
    assert.notEqual(green.prompt, red.prompt);
  });

  test("a check that times out is not a pass: it counts as red, and the green turn follows", () => {
    for (const code of [124, 137, null]) {
      const { trace } = finalized({ ...happy(), redCheck: () => shell(code) });
      assert.equal(trace.filter((t) => t.startsWith("agent implement:alpha:0")).length, 2, String(code));
    }
  });

  test("a check that passes before any code is not_red: the attempt ends, no green turn", () => {
    const { result, trace } = drive({ ...happy(), redCheck: () => shell(0, "1 test passed\n") });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 0 failed with not_red; the ladder ends here\n1 test passed");
    assert.deepEqual(trace, ["phase slices", ...ALPHA_TRACE.slice(0, 2), "usage"]);
  });

  test("a check that could not run is never a red: not_red, so that red is required again (spec §5.5, R4; M1.12 review F3)", () => {
    for (const code of [125, 126, 127]) {
      const { result, trace } = drive({ ...happy(), redCheck: () => shell(code) });
      assert.equal(result.message, `slice alpha: attempt 0 failed with not_red; the ladder ends here\ncheck could not run (exit ${code})`, String(code));
      assert.equal(trace.filter((t) => t.startsWith("agent")).length, 1);
    }
  });

  test("red is established per attempt: false in the red turn and its check, true from the green turn on (M1.13's seam)", () => {
    const cfg = defaultConfig();
    const m = sliceMachine();
    const turns = new Map<string, number>();
    const seen: [string, unknown][] = [];
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null && seen.length < 12) {
      const sub = adv.state.sub as { step: string; w?: { red?: unknown } } | null;
      if (sub?.w !== undefined) seen.push([`${sub.step}`, sub.w.red]);
      adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    }
    assert.deepEqual(seen.slice(0, 7), [
      ["red", false], ["red_check", false], ["green", true], ["head", true], ["status", true], ["check", true], ["suite", true],
    ]);
  });

  test("an agent that failed on its own account in the green turn is the attempt's agent_failed", () => {
    for (const code of ["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID"]) {
      const green = drive({ ...happy(), green: () => err(code, "gave up") });
      assert.equal(green.result.message, `slice alpha: attempt 0 failed with agent_failed; the ladder ends here\n${code}: gave up`);
      assert.equal(green.trace.at(-2), "agent implement:alpha:0 @slice-alpha");
    }
  });

  test("an agent that failed in the red turn leaves no red check: not_red, naming the turn (M1.12 review F3)", () => {
    for (const code of ["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID"]) {
      const red = drive({ ...happy(), red: () => err(code, "gave up") });
      assert.equal(red.result.message, `slice alpha: attempt 0 failed with not_red; the ladder ends here\nthe red turn failed: ${code}: gave up`);
      assert.deepEqual(red.trace, ["phase slices", "agent implement:alpha:0 @slice-alpha", "usage"]);
    }
  });

  test("any other failure of an agent effect fails the run, naming the turn", () => {
    const red = drive({ ...happy(), red: () => err("UNKNOWN_MODEL", "no such alias") });
    assert.equal(red.result.message, "red turn of slice alpha (attempt 0): UNKNOWN_MODEL: no such alias");
    const green = drive({ ...happy(), green: () => err("CANCELLED", "stopped") });
    assert.equal(green.result.message, "green turn of slice alpha (attempt 0): CANCELLED: stopped");
  });

  test("an answer that is no ImplReport fails the run", () => {
    const red = drive({ ...happy(), red: () => ok({ claimedPassed: "yes" }) });
    assert.equal(red.result.message, "red turn of slice alpha (attempt 0): unexpected result (an ImplReport)");
    const green = drive({ ...happy(), green: () => ok("done") });
    assert.equal(green.result.message, "green turn of slice alpha (attempt 0): unexpected result (an ImplReport)");
  });

  test("rung 0 is implementCloud at critical for a startAtCloud slice, implement otherwise", () => {
    const cloud = slice("alpha", { startAtCloud: true });
    const plan: TddPlan = { slices: [cloud], suiteCheck: null };
    const cfg = defaultConfig();
    cfg.workflows.hybrid.startAtCloud = true;
    const critical = finalized(happy(), { plan, tier: "critical", cfg });
    const off = finalized(happy(), { plan, tier: "critical" });
    assert.equal(agentOf(off.effects, "implement:alpha:0").model, "sdlc-hybrid-implement");
    assert.equal(agentOf(critical.effects, "implement:alpha:0").model, "sdlc-hybrid-implementCloud");
    assert.equal(critical.run.slices[0].finalModel, "cloud/mid:medium");
    const plain = finalized(happy(), { plan: { slices: [ALPHA], suiteCheck: null }, tier: "critical", cfg });
    assert.equal(agentOf(plain.effects, "implement:alpha:0").model, "sdlc-hybrid-implement");
  });

  test("a suiteCheck is named in the green prompt only", () => {
    const { effects } = finalized(happy(), { plan: { slices: [ALPHA], suiteCheck: "make all" } });
    assert.equal(agentOf(effects, "implement:alpha:0", 0).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "red", "make all", undefined, EX_ALPHA));
    assert.equal(agentOf(effects, "implement:alpha:0", 1).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "green", "make all", undefined, EX_ALPHA));
  });
});

describe("parseStatus: the paths a git status --porcelain -z lists", () => {
  test("every entry's path, in order, whatever its status", () => {
    assert.deepEqual(parseStatus(porcelain(" M a.ts", "A  b.ts", "?? c/d.ts", "D  e.ts", "AM f.ts")), ["a.ts", "b.ts", "c/d.ts", "e.ts", "f.ts"]);
  });

  test("an intent-to-add entry (v0.1.1: the checks' marking of new files) lists its path as an untracked one did: ` A`, and ` D` once its file is gone", () => {
    assert.deepEqual(parseStatus(porcelain(" A src/new.ts", " A src/a b.ts", " D test/gone.ts", "?? c.ts")), ["src/new.ts", "src/a b.ts", "test/gone.ts", "c.ts"]);
  });

  test("a path is never quoted: a blank, a quote or a non-ASCII letter stays as it is", () => {
    assert.deepEqual(parseStatus(porcelain('?? src/a b.ts', '?? src/"q".ts', "?? src/ä.ts")), ["src/a b.ts", 'src/"q".ts', "src/ä.ts"]);
  });

  test("a rename or a copy lists both paths: the new one, then the one it came from", () => {
    assert.deepEqual(parseStatus("R  new.ts\u0000old.ts\u0000?? x.ts\u0000"), ["new.ts", "old.ts", "x.ts"]);
    assert.deepEqual(parseStatus(" C new.ts\u0000old.ts\u0000"), ["new.ts", "old.ts"]);
    assert.deepEqual(parseStatus("RM new.ts\u0000old.ts\u0000"), ["new.ts", "old.ts"]);
  });

  test("nothing listed is an empty list", () => {
    assert.deepEqual(parseStatus(""), []);
  });

  test("output that is no porcelain is null", () => {
    for (const bad of ["garbage\u0000", "?? a.ts", "?? a.ts\u0000x\u0000", "R  only-new.ts\u0000", "??\u0000", "?? \u0000", "ab c.ts\u0000"]) {
      assert.equal(parseStatus(bad), null, JSON.stringify(bad));
    }
  });
});

describe("the scope gate (spec §3 R3 (a), §5.5)", () => {
  test("a read of git status, every untracked file by path, NUL-separated so that no path is quoted; the slice's scope", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "status:alpha:0"), {
      kind: "shell", label: "status:alpha:0", worktree: "slice-alpha", ...readCmd("git status --porcelain -z --untracked-files=all"),
    });
  });

  test("a path of the slice's files or tests, however git lists it, passes", () => {
    const status = porcelain(" M src/alpha.ts", "A  test/alpha.test.ts");
    const plan: TddPlan = { slices: [ALPHA], suiteCheck: null };
    assert.equal(drive({ ...happy(), status: () => shell(0, status) }, { plan }).result.message, "finalize stub");
  });

  test("v0.1.1: an intent-to-add path (` A`, what a check's marking leaves of an untracked file) is judged as an untracked one: in scope passes, out of scope is out_of_scope", () => {
    const plan: TddPlan = { slices: [ALPHA], suiteCheck: null };
    const inside = drive({ ...happy(), status: () => shell(0, porcelain(" A src/alpha.ts", " A test/alpha.test.ts")) }, { plan });
    assert.equal(inside.result.message, "finalize stub");
    const outside = (status: string): string => drive({ ...happy(), status: () => shell(0, status) }).result.message;
    const stray = "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"a/first.ts\"\n\"z/last.ts\"";
    assert.equal(outside(porcelain("?? src/alpha.ts", "?? z/last.ts", "?? a/first.ts")), stray);
    assert.equal(outside(porcelain(" A src/alpha.ts", " A z/last.ts", " A a/first.ts")), stray, "the same message for ` A`");
    assert.equal(outside(porcelain(" A src/alpha.ts", "?? z/last.ts", " A a/first.ts", " A z/last.ts")), stray, "mixed, once each");
    assert.equal(outside(porcelain(" A src/alpha.ts", " D scratch.txt")), "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"scratch.txt\"", "a marked file that is gone again is still a changed path");
  });

  test("a path outside files ∪ tests is out_of_scope; the detail lists every such path once, sorted", () => {
    const status = porcelain("?? src/alpha.ts", "?? z/last.ts", "?? a/first.ts", "?? z/last.ts");
    const { result, trace } = drive({ ...happy(), status: () => shell(0, status) });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"a/first.ts\"\n\"z/last.ts\"");
    assert.deepEqual(trace, upTo(["phase slices", ...ALPHA_TRACE], "shell status:alpha:0 @slice-alpha"));
  });

  test("another slice's file is outside the scope", () => {
    const { result } = drive({ ...happy(), status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/beta.ts")) });
    assert.match(result.message, /^slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"src\/beta\.ts\"$/);
  });

  test("a staged rename out of the scope is caught by the path it came from", () => {
    const { result } = drive({ ...happy(), status: () => shell(0, "R  src/alpha.ts\u0000docs/old.md\u0000") });
    assert.match(result.message, /^slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"docs\/old\.md\"$/);
  });

  test("a path with blanks that the plan lists passes (no quoting)", () => {
    const spaced = slice("alpha", { files: ["src/a b.ts"] });
    const plan: TddPlan = { slices: [spaced], suiteCheck: null };
    const diff = fileDiff("src/a b.ts", 3) + fileDiff("test/alpha.test.ts", 3);
    const { result } = drive({ ...happy(), status: () => shell(0, porcelain("?? src/a b.ts", "?? test/alpha.test.ts")), diff: () => shell(0, staged(diff)) }, { plan });
    assert.equal(result.message, "finalize stub");
  });

  test("no change at all is empty_diff, and no check runs", () => {
    const { result, trace } = drive({ ...happy(), status: () => shell(0, "") });
    assert.equal(result.message, "slice alpha: attempt 0 failed with empty_diff; the ladder ends here\nthe attempt left no change in the tree");
    assert.equal(trace.at(-2), "shell status:alpha:0 @slice-alpha");
  });

  test("a path list over the read's cap (exit 125) is out_of_scope with the detail oversized path list", () => {
    const { result } = drive({ ...happy(), status: () => shell(125, "", "") });
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\noversized path list");
  });

  test("a status ended by a signal fails the run", () => {
    const { result } = drive({ ...happy(), status: () => shell(null) });
    assert.equal(result.message, "git status of slice alpha (attempt 0) was ended by a signal");
  });

  test("a status that fails any other way fails the run, with git's stderr", () => {
    const { result } = drive({ ...happy(), status: () => shell(128, "", "fatal: not a git repository\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "git status of slice alpha (attempt 0) exited 128: fatal: not a git repository");
  });

  test("a status that is no porcelain, or the wrong shape, fails the run", () => {
    assert.equal(drive({ ...happy(), status: () => shell(0, "garbage\u0000") }).result.message, "git status of slice alpha (attempt 0): unexpected result (git status --porcelain -z output)");
    assert.equal(drive({ ...happy(), status: () => ok(7) }).result.message, "git status of slice alpha (attempt 0): unexpected result (a shell result)");
  });
});

describe("the checkout after the green turn (spec §3 R3 (a), R4; M1.12 review F1)", () => {
  const HEAD_CMD = (base: string): string =>
    `b=$(git symbolic-ref -q HEAD); h=$(git rev-parse HEAD) || exit $?; ` +
    `git merge-base --is-ancestor '${base}' "$h"; s=$?; case $s in 0) d=1;; 1) d=0;; *) exit $s;; esac; ` +
    `printf '%s\\n%s\\n%s\\n' "$b" "$h" "$d"`;

  test("one plumbing read between the green turn and the status read: the branch, HEAD, and whether the base is HEAD's ancestor", () => {
    const { effects, trace } = finalized();
    assert.deepEqual(shellOf(effects, "head:alpha:0"), { kind: "shell", label: "head:alpha:0", worktree: "slice-alpha", ...gitCmd(HEAD_CMD(HEAD)) });
    const i = trace.indexOf("shell head:alpha:0 @slice-alpha");
    assert.deepEqual(trace.slice(i - 1, i + 2), ["agent implement:alpha:0 @slice-alpha", "shell head:alpha:0 @slice-alpha", "shell status:alpha:0 @slice-alpha"]);
  });

  test("run for real: base an ancestor → 1, a commit that is not → 0, a base git cannot read → the command's own failure (not 'not a descendant')", () => {
    const box = gitSandbox("pi-sdlc-head-");
    try {
      const git = box.git();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "one");
      const first = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "two");
      const second = git("rev-parse", "HEAD");
      git("checkout", "-q", "--orphan", "other");
      git("commit", "-q", "--allow-empty", "-m", "unrelated");
      const unrelated = git("rev-parse", "HEAD");
      git("checkout", "-q", "main");
      const run = (base: string) => box.sh(headCmdOf(base));
      const headCmdOf = (base: string): string => shellOf(finalized().effects, "head:alpha:0").cmd.replace(HEAD, base);
      const up = run(first);
      assert.deepEqual([up.status, up.stdout], [0, `refs/heads/main\n${second}\n1\n`]);
      const apart = run(unrelated);
      assert.deepEqual([apart.status, apart.stdout], [0, `refs/heads/main\n${second}\n0\n`]);
      const unreadable = run("0".repeat(40));
      assert.equal(unreadable.status, 128);
      assert.equal(unreadable.stdout, "");
    } finally {
      box.remove();
    }
  });

  test("the base of slice 1 is the launch HEAD, the base of slice k > 1 the commit of slice k-1", () => {
    const { effects } = finalized();
    assert.equal(shellOf(effects, "head:beta:0").cmd, HEAD_CMD(shaOf("alpha")));
  });

  test("HEAD at the base, on the slice's branch: nothing to fold, the status read follows", () => {
    const { trace } = finalized();
    assert.equal(trace.some((t) => t.includes("uncommit")), false);
  });

  test("a branch that is not the slice's, or a detached HEAD, is out_of_scope naming the branch it left: nothing after it runs", () => {
    for (const ref of ["refs/heads/x", "refs/heads/pi-extensible-workflows/r1/slice-beta", ""]) {
      const { result, trace } = drive({ ...happy(), head: (_id, base) => shell(0, headOut(ref, base)) });
      assert.equal(result.message, `slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\nthe checkout left branch ${branchOf("alpha")}`, ref);
      assert.equal(trace.at(-2), "shell head:alpha:0 @slice-alpha");
    }
  });

  test("a branch that merely starts with the slice's is another branch", () => {
    const { result } = drive({ ...happy(), head: (id, base) => shell(0, headOut(`refs/heads/${branchOf(id)}-2`, base)) });
    assert.match(result.message, /the checkout left branch/);
  });

  test("HEAD past the base (the implementer committed): the commits are folded back with a soft reset to the base, then the status read", () => {
    const moved = "9".repeat(40);
    const { effects, trace, result } = drive({ ...happy(), head: (id) => shell(0, headOut(`refs/heads/${branchOf(id)}`, moved)) }, { plan: { slices: [ALPHA], suiteCheck: null } });
    assert.equal(result.message, "finalize stub");
    assert.deepEqual(shellOf(effects, "uncommit:alpha:0"), { kind: "shell", label: "uncommit:alpha:0", worktree: "slice-alpha", ...gitCmd(`git reset -q --soft '${HEAD}'`) });
    const i = trace.indexOf("shell head:alpha:0 @slice-alpha");
    assert.deepEqual(trace.slice(i, i + 3), ["shell head:alpha:0 @slice-alpha", "shell uncommit:alpha:0 @slice-alpha", "shell status:alpha:0 @slice-alpha"]);
  });

  test("the fold is to slice k-1's commit for slice k", () => {
    const moved = "9".repeat(40);
    const a: Answers = { ...happy(), head: (id, base) => shell(0, headOut(`refs/heads/${branchOf(id)}`, id === "beta" ? moved : base)) };
    const { effects } = finalized(a);
    assert.equal(shellOf(effects, "uncommit:beta:0").cmd, `git reset -q --soft '${shaOf("alpha")}'`);
    assert.equal(effects.some((e) => e.kind === "shell" && e.label === "uncommit:alpha:0"), false);
  });

  test("a HEAD that does not descend from the base is out_of_scope, and nothing is reset", () => {
    const { result, trace } = drive({ ...happy(), head: (id) => shell(0, headOut(`refs/heads/${branchOf(id)}`, "9".repeat(40), false)) });
    assert.equal(result.message, `slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\nHEAD is not a descendant of ${HEAD}`);
    assert.equal(trace.at(-2), "shell head:alpha:0 @slice-alpha");
  });

  test("the branch is told before the ancestry: a switch to a branch that does not descend is the branch's failure", () => {
    const { result } = drive({ ...happy(), head: () => shell(0, headOut("refs/heads/x", "9".repeat(40), false)) });
    assert.match(result.message, /the checkout left branch/);
  });

  test("a read that fails fails the run, naming the read; an output of no shape fails the run", () => {
    assert.equal(drive({ ...happy(), head: () => shell(128, "", "fatal: not a git repository\n") }).result.message, "git HEAD of slice alpha (attempt 0) exited 128: fatal: not a git repository");
    assert.equal(drive({ ...happy(), head: () => shell(null) }).result.message, "git HEAD of slice alpha (attempt 0) was ended by a signal");
    for (const bad of ["", "refs/heads/x\n", `refs/heads/x\nnot-a-sha\n1\n`, `${headOut("a", HEAD)}x`, `a\n${HEAD}\n2\n`]) {
      assert.equal(drive({ ...happy(), head: () => shell(0, bad) }).result.message, "git HEAD of slice alpha (attempt 0): unexpected result (the branch, HEAD and ancestry)", JSON.stringify(bad));
    }
    assert.equal(drive({ ...happy(), head: () => ok(1) }).result.message, "git HEAD of slice alpha (attempt 0): unexpected result (a shell result)");
  });

  test("a reset that fails fails the run: the environment, not the implementer's attempt", () => {
    const moved = "9".repeat(40);
    const { result } = drive({ ...happy(), head: (id) => shell(0, headOut(`refs/heads/${branchOf(id)}`, moved)), uncommit: () => shell(128, "", "fatal: index.lock\n") });
    assert.equal(result.message, "folding the commits of slice alpha (attempt 0) into the tree exited 128: fatal: index.lock");
  });

  test("a head or reset effect that fails fails the run", () => {
    assert.equal(drive({ ...happy(), head: () => err("SHELL_FAILED", "timed out") }).result.message, "git HEAD of slice alpha (attempt 0): SHELL_FAILED: timed out");
  });
});

describe("the staged diff against the scope (spec §3 R3 (a), (e); M1.12 review F2)", () => {
  const stray = fileDiff("src/alpha.ts", 3) + fileDiff("test/alpha.test.ts", 3) + fileDiff("coverage/lcov.info", 2) + fileDiff("a/first.ts", 2);

  test("a path the status read did not list but the staged diff holds is out_of_scope, sorted, once, before any review", () => {
    const { result, trace } = drive({ ...happy(), diff: () => shell(0, staged(stray)) });
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"a/first.ts\"\n\"coverage/lcov.info\"");
    assert.equal(trace.at(-2), "shell diff:alpha:0 @slice-alpha");
    assert.equal(trace.some((t) => t.includes("review")), false);
  });

  test("a deletion or a rename out of the scope is caught by either of its paths", () => {
    const deleted = "diff --git a/docs/old.md b/docs/old.md\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/docs/old.md\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n";
    const renamed = "diff --git a/src/alpha.ts b/lib/alpha.ts\nsimilarity index 100%\nrename from src/alpha.ts\nrename to lib/alpha.ts\n";
    assert.match(drive({ ...happy(), diff: () => shell(0, staged(diffOf("alpha") + deleted)) }).result.message, /out_of_scope; the ladder ends here\n\"docs\/old\.md\"$/);
    assert.match(drive({ ...happy(), diff: () => shell(0, staged(diffOf("alpha") + renamed)) }).result.message, /out_of_scope; the ladder ends here\n\"lib\/alpha\.ts\"$/);
  });

  test("a staged path with U+2028 or a bidi control reaches the fix prompt escaped, as one line", () => {
    const bidi = fileDiff("docs/a\u2028b\u202ec.md", 2);
    assert.equal(drive({ ...happy(), diff: () => shell(0, staged(diffOf("alpha") + bidi)) }).result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"docs/a\\u2028b\\u202ec.md\"");
  });

  test("the slice's own files and tests, however they changed, pass", () => {
    const modify = "diff --git a/src/alpha.ts b/src/alpha.ts\nindex 1111111..2222222 100644\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
    assert.equal(drive({ ...happy(), diff: () => shell(0, staged(modify + fileDiff("test/alpha.test.ts", 2))) }, { plan: { slices: [ALPHA], suiteCheck: null } }).result.message, "finalize stub");
  });

  test("the commit takes the index as it was read: it has no add of its own", () => {
    const { effects } = finalized();
    assert.equal(shellOf(effects, "commit:alpha:0").cmd.includes("git add"), false);
  });
});

describe("the gates' evidence (spec R6, §14.3; M1.12 review F4)", () => {
  const evidenceOf = (effects: readonly Effect[], label: string): Extract<Effect, { kind: "evidence" }> => {
    const e = effects.find((x) => x.kind === "evidence" && x.label === label);
    if (e === undefined || e.kind !== "evidence") throw new Error(`no evidence ${label}`);
    return e;
  };

  test("one evidence per gate run, after its last chunk and before the next gate, scope-neutral", () => {
    const { effects, trace } = finalized();
    const i = trace.indexOf("agent pre_review:alpha:0:1 @slice-alpha");
    assert.deepEqual(trace.slice(i, i + 3), ["agent pre_review:alpha:0:1 @slice-alpha", "evidence review:pre_review:alpha:0", "agent final_review:alpha:0:1 @slice-alpha"]);
    assert.deepEqual(Object.keys(evidenceOf(effects, "review:pre_review:alpha:0")).sort(), ["content", "kind", "label"]);
  });

  test("its content: the slice, the attempt, the gate, its step and model, the chunk count and every chunk's review", () => {
    const review: Review = { verdict: "pass", findings: [{ severity: "minor", file: "src/alpha.ts", message: "naming" }] };
    const { effects } = finalized({ ...happy(), review: (g) => ok(g === "final_review" ? review : PASS) });
    assert.deepEqual(JSON.parse(evidenceOf(effects, "review:final_review:alpha:0").content), {
      slice: "alpha", attempt: 0, gate: "final_review", step: "final_review", model: "sdlc-hybrid-finalReview-standard", chunks: 1, blocked: false,
      flags: { counts: { hygiene: 0, removed_assertion: 0, skip_added: 0, test_deleted: 0 }, listed: [] },
      reviews: [{ chunk: 1, verdict: "pass", findings: review.findings }],
    });
  });

  test("a blocking gate's evidence is emitted before the attempt fails, with the blocking verdict; the later gates have none", () => {
    const { effects, trace, result } = drive({ ...happy(), review: (g) => (g === "pre_review" ? ok(blocker("bad")) : ok(PASS)) });
    assert.equal(result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: bad");
    assert.deepEqual(trace.slice(-2), ["evidence review:pre_review:alpha:0", "usage"]);
    const c = JSON.parse(evidenceOf(effects, "review:pre_review:alpha:0").content);
    assert.equal(c.blocked, true);
    assert.deepEqual(c.reviews, [{ chunk: 1, verdict: "fail", findings: blocker("bad").findings }]);
    assert.deepEqual(result.evidence, ["review:pre_review:alpha:0"]);
  });

  test("a gate of several chunks has one evidence, holding every chunk's review", () => {
    const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
    const cfg = defaultConfig();
    cfg.review.chunkLines = 5;
    const a: Answers = {
      ...happy(),
      status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")),
      diff: () => shell(0, staged(fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3))),
      review: (g, _id, _a, k) => (g === "pre_review" && k === 2 ? ok(blocker("second")) : ok(PASS)),
    };
    const { effects, trace } = drive(a, { cfg, plan: { slices: [wide], suiteCheck: null } });
    assert.equal(trace.filter((t) => t.startsWith("evidence")).length, 1);
    const c = JSON.parse(evidenceOf(effects, "review:pre_review:alpha:0").content);
    assert.equal(c.chunks, 2);
    assert.deepEqual(c.reviews.map((r: { chunk: number; verdict: string }) => [r.chunk, r.verdict]), [[1, "pass"], [2, "fail"]]);
  });

  test("the run keeps each evidence answered ok, with its content, in the facts finalize is started with", () => {
    const { run, effects } = finalized();
    const kept = run.evidence.map((e) => e.label);
    assert.deepEqual(kept, ["review:pre_review:alpha:0", "review:final_review:alpha:0", "review:pre_review:beta:0", "review:final_review:beta:0"]);
    assert.equal(run.evidence[0].content, evidenceOf(effects, "review:pre_review:alpha:0").content);
  });

  test("an evidence that fails fails the run, naming it (§15)", () => {
    const { result } = drive({ ...happy(), evidence: () => err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "evidence review:pre_review:alpha:0: CANCELLED: stopped");
  });

  test("a tier with no gate has no evidence", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard = [];
    assert.equal(finalized(happy(), { cfg }).trace.some((t) => t.startsWith("evidence")), false);
  });
});

describe("the second slice's turns (spec R5)", () => {
  test("its session is <id>-a<attempt>, its own", () => {
    const { effects } = finalized();
    assert.equal(agentOf(effects, "implement:beta:0", 0).session, "beta-a0");
    assert.equal(agentOf(effects, "implement:beta:0", 1).session, "beta-a0");
  });
});

describe("the slice's check and the suite check (spec §3 R3 (b), (c), §5.5)", () => {
  test("the check, then the suiteCheck: both bounded, in the slice's scope, after the scope gate", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "check:alpha:0"), {
      kind: "shell", label: "check:alpha:0", worktree: "slice-alpha", ...userCheckCmd("node --test test/alpha.test.ts", 900000),
    });
    assert.deepEqual(shellOf(effects, "suite:alpha:0"), { kind: "shell", label: "suite:alpha:0", worktree: "slice-alpha", ...userCheckCmd("npm test", 900000) });
  });

  test("a failing check is check_failed with the last 8 KiB of its output, and the suite check does not run", () => {
    const output = `${"x".repeat(20000)}\nFAILED: expected 1, got 2\n`;
    const { result, trace } = drive({ ...happy(), check: () => shell(1, output) });
    assert.equal(result.status, "human_stop");
    assert.match(result.message, /^slice alpha: attempt 0 failed with check_failed; the ladder ends here\n/);
    assert.match(result.message, /FAILED: expected 1, got 2$/);
    assert.ok(utf8Bytes(result.message) < 1300);
    assert.deepEqual(trace, upTo(["phase slices", ...ALPHA_TRACE], "shell check:alpha:0 @slice-alpha"));
  });

  test("a check's stderr counts as its output", () => {
    const { result } = drive({ ...happy(), check: () => shell(1, "", "boom\n") });
    assert.equal(result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\nboom");
  });

  test("a timeout is a failure with the detail of the classification, never a pass", () => {
    const sec = drive({ ...happy(), check: () => shell(124, "partial\n") });
    assert.equal(sec.result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\ntimeout after 900 s");
    const kill = drive({ ...happy(), check: () => shell(137) });
    assert.equal(kill.result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\nkilled after at most 900 s (timeout or out of memory)");
  });

  test("a check that could not run is reported as the check's failure with its exit code", () => {
    const { result } = drive({ ...happy(), check: () => shell(127, "", "sh: 1: nope: not found") });
    assert.equal(result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\ncheck could not run (exit 127): sh: 1: nope: not found");
  });

  test("F3: an `error` keeps the last stderr line, as one bounded line, at the red check and at the gates", () => {
    const err = "git: noise\nsdlc: marking new files (git add -N) failed\nfatal: Unable to create index.lock\n";
    const red = drive({ ...happy(), redCheck: () => shell(125, "", err) });
    assert.equal(red.result.message,
      "slice alpha: attempt 0 failed with not_red; the ladder ends here\ncheck could not run (exit 125): fatal: Unable to create index.lock");
    const gate = drive({ ...happy(), check: () => shell(125, "", err) });
    assert.match(gate.result.message, /check_failed; the ladder ends here\ncheck could not run \(exit 125\): fatal: Unable to create index\.lock$/);
    const long = drive({ ...happy(), redCheck: () => shell(125, "", "x".repeat(5000) + "\n") });
    assert.ok(long.result.message.length < 700, `bounded: ${long.result.message.length}`);
    assert.match(long.result.message, /\(exit 125\): x+/);
  });

  test("a failing suiteCheck is regression, with the same timeout and error rules", () => {
    const red = drive({ ...happy(), suite: () => shell(2, "1 failing\n") });
    assert.equal(red.result.message, "slice alpha: attempt 0 failed with regression; the ladder ends here\n1 failing");
    assert.deepEqual(red.trace, upTo(["phase slices", ...ALPHA_TRACE], "shell suite:alpha:0 @slice-alpha"));
    const slow = drive({ ...happy(), suite: () => shell(124) });
    assert.equal(slow.result.message, "slice alpha: attempt 0 failed with regression; the ladder ends here\ntimeout after 900 s");
    const broken = drive({ ...happy(), suite: () => shell(126) });
    assert.equal(broken.result.message, "slice alpha: attempt 0 failed with regression; the ladder ends here\ncheck could not run (exit 126)");
  });

  test("a claim that the checks passed, when the machine's run says otherwise, is tool_claim instead (check or suite)", () => {
    const claimed = ok({ claimedPassed: true, summary: "all green" });
    const check = drive({ ...happy(), green: () => claimed, check: () => shell(1, "no\n") });
    assert.equal(check.result.message, "slice alpha: attempt 0 failed with tool_claim; the ladder ends here\nno");
    const suite = drive({ ...happy(), green: () => claimed, suite: () => shell(1, "broke\n") });
    assert.equal(suite.result.message, "slice alpha: attempt 0 failed with tool_claim; the ladder ends here\nbroke");
  });

  test("tool_claim replaces a failing run only: a timeout or a check that could not run keeps its own kind (M1.12 review F5)", () => {
    const claimed = ok({ claimedPassed: true, summary: "all green" });
    const slow = drive({ ...happy(), green: () => claimed, check: () => shell(124) });
    assert.equal(slow.result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\ntimeout after 900 s");
    const killed = drive({ ...happy(), green: () => claimed, suite: () => shell(137) });
    assert.equal(killed.result.message, "slice alpha: attempt 0 failed with regression; the ladder ends here\nkilled after at most 900 s (timeout or out of memory)");
    const unrun = drive({ ...happy(), green: () => claimed, suite: () => shell(127) });
    assert.equal(unrun.result.message, "slice alpha: attempt 0 failed with regression; the ladder ends here\ncheck could not run (exit 127)");
    const unrunCheck = drive({ ...happy(), green: () => claimed, check: () => shell(125) });
    assert.equal(unrunCheck.result.message, "slice alpha: attempt 0 failed with check_failed; the ladder ends here\ncheck could not run (exit 125)");
  });

  test("a claim is no failure by itself: when every check passes the slice is accepted", () => {
    const claimed = ok({ claimedPassed: true, summary: "all green" });
    assert.equal(drive({ ...happy(), green: () => claimed }).result.message, "finalize stub");
  });

  test("without a suiteCheck there is no suite effect", () => {
    const { trace } = finalized(happy(), { plan: { slices: [ALPHA], suiteCheck: null } });
    assert.equal(trace.some((t) => t.includes("shell suite")), false);
  });

  test("a check or a commit that cannot be bounded fails the run instead of throwing", () => {
    const cfg = defaultConfig();
    cfg.timeouts.checkMs = 0;
    const { result } = drive(happy(), { cfg });
    assert.equal(result.status, "failed");
    assert.match(result.message, /^red check of slice alpha \(attempt 0\): .*check timeout out of range/);
  });
});

describe("the staged diff and its chunks (spec §5.3)", () => {
  test("one read in the slice's scope: stage everything, then the cached diff with the fixed flags", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "diff:alpha:0"), { kind: "shell", label: "diff:alpha:0", worktree: "slice-alpha", ...readCmd(DIFF_CMD) });
  });

  test("a diff over the read's cap (exit 125) is out_of_scope with the detail oversized staged diff", () => {
    const { result, trace } = drive({ ...happy(), diff: () => shell(125) });
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\noversized staged diff");
    assert.equal(trace.at(-2), "shell diff:alpha:0 @slice-alpha");
  });

  test("a diff with no file section is empty_diff, never a pass of every gate", () => {
    for (const text of ["", "\n", "nothing here\n"]) {
      const { result, trace } = drive({ ...happy(), diff: () => shell(0, staged(text)) });
      assert.equal(result.message, "slice alpha: attempt 0 failed with empty_diff; the ladder ends here\nthe staged diff has no file section", JSON.stringify(text));
      assert.equal(trace.some((t) => t.includes("review")), false);
    }
  });

  test("a read that fails any other way fails the run", () => {
    const { result } = drive({ ...happy(), diff: () => shell(128, "", "fatal: index.lock exists\n") });
    assert.equal(result.message, "staged diff of slice alpha (attempt 0) exited 128: fatal: index.lock exists");
  });

  test("a diff that is no text fails the run", () => {
    assert.equal(drive({ ...happy(), diff: () => ok(null) }).result.message, "staged diff of slice alpha (attempt 0): unexpected result (a shell result)");
  });

  test("v0.2.1: a read whose first line is no tree id fails the run before any gate (the commit could not find the reviewed tree)", () => {
    for (const text of [diffOf("alpha"), "", `${TREE}`, `${TREE.slice(1)}\n${diffOf("alpha")}`, ` ${TREE}\n${diffOf("alpha")}`, `${TREE.toUpperCase()}\n${diffOf("alpha")}`]) {
      const { result, trace } = drive({ ...happy(), diff: () => shell(0, text) });
      assert.equal(result.status, "failed", JSON.stringify(text));
      assert.equal(result.message, "staged diff of slice alpha (attempt 0): unexpected result (the reviewed tree, then the staged diff; a run begun before pi-sdlc 0.2.1 cannot be resumed: relaunch it)");
      assert.equal(trace.some((t) => t.includes("review")), false);
    }
  });

  test("v0.2.1: the review step keeps the diff without its tree line and the tree beside it (the state an adapter may keep)", () => {
    const cfg = defaultConfig();
    const m = sliceMachine();
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null && !(adv.effect.kind === "agent" && adv.effect.label === "pre_review:alpha:0:1")) {
      adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    }
    const sub = adv.state.sub as { step: string; diff: string; tree: string };
    assert.deepEqual([sub.step, sub.diff, sub.tree], ["review", diffOf("alpha"), TREE]);
  });

  test("v0.2.1: the gates review the diff without its tree line; a sha256 tree (64 hex digits) is a tree", () => {
    const long = "5a".repeat(32);
    const { effects } = finalized({ ...happy(), diff: (id) => shell(0, staged(diffOf(id), long)) });
    const prompt = agentOf(effects, "pre_review:alpha:0:1").prompt;
    assert.equal(prompt.includes(long), false, "the tree is no line of the reviewed diff");
    assert.ok(prompt.includes("+++ b/src/alpha.ts\n@@ -0,0 +1,3 @@\n+const line0 = 0;"), prompt);
    assert.equal(shellOf(effects, "commit:alpha:0").cmd, checkCmd(commitOf("'sdlc(context-flag/alpha): Do alpha'", { tree: long }), 900000).cmd);
  });

  test("the measured implLines are the non-test +/- lines of the whole diff", () => {
    const { run } = finalized({ ...happy(), diff: (id) => shell(0, staged(diffOf(id, 7))) });
    assert.deepEqual(run.slices.map((s) => s.implLines), [7, 7]);
  });
});

describe("the review gates (spec §3 R3 (d), §5.4)", () => {
  const gateOf = (name: string, step: ReviewGate["step"], role: string, when: ReviewGate["when"] = "every_attempt", sample = 1): ReviewGate => ({ name, step, role, when, sample });
  const PRE = gateOf("pre_review", "pre_review", "preReview", "first_attempt");
  const FINAL = gateOf("final_review", "final_review", "finalReview");
  const AUDIT = gateOf("audit", "audit", "audit", "every_attempt", 0.125);
  const lowPlan = (id: string): TddPlan => ({ slices: [slice(id)], suiteCheck: null });
  const reviewLabels = (trace: readonly string[]): string[] => trace.filter((t) => /^agent (pre_review|final_review|audit|final2)/.test(t));

  test("one agent per gate per chunk, in list order: the gate's step, the role's alias at the tier, schema review, one retry, the slice's scope, a fresh session", () => {
    const { effects, trace } = finalized(happy(), { plan: lowPlan("alpha") });
    const chunked = chunkDiff(diffOf("alpha"), defaultConfig().review, ALPHA, "implemented");
    assert.deepEqual(reviewLabels(trace), ["agent pre_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:1 @slice-alpha"]);
    assert.deepEqual(agentOf(effects, "pre_review:alpha:0:1"), {
      kind: "agent", label: "pre_review:alpha:0:1", step: "pre_review", model: "sdlc-hybrid-preReview",
      prompt: reviewPrompt(PRE, chunked, 1, EX_ALPHA), schema: "review", worktree: "slice-alpha", session: null, retries: 1, guides: ["typescript"],
    });
    assert.deepEqual(agentOf(effects, "final_review:alpha:0:1"), {
      kind: "agent", label: "final_review:alpha:0:1", step: "final_review", model: "sdlc-hybrid-finalReview-standard",
      prompt: reviewPrompt(FINAL, chunked, 1, EX_ALPHA), schema: "review", worktree: "slice-alpha", session: null, retries: 1, guides: ["typescript"],
    });
  });

  test("the summary the reviewer sees carries the implementer's claim, labelled as unchecked", () => {
    const { effects } = finalized(happy(), { plan: lowPlan("alpha") });
    assert.match(agentOf(effects, "pre_review:alpha:0:1").prompt, /Implementer's unchecked claim: implemented/);
  });

  test("tier low, audit not sampled for this slice: pre_review, final_review; the slice is not audited", () => {
    const { effects, trace, run } = finalized(happy(), { plan: lowPlan("alpha"), tier: "low" });
    assert.deepEqual(reviewLabels(trace), ["agent pre_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:1 @slice-alpha"]);
    assert.equal(run.slices[0].audited, false);
    assert.equal(agentOf(effects, "final_review:alpha:0:1").model, "sdlc-hybrid-finalReview-low");
  });

  test("tier low, audit sampled for this slice (the seed and the slice id decide): the audit follows, and the slice is audited", () => {
    const { effects, trace, run } = finalized(happy(), { plan: lowPlan("one"), tier: "low" });
    assert.deepEqual(reviewLabels(trace), [
      "agent pre_review:one:0:1 @slice-one", "agent final_review:one:0:1 @slice-one", "agent audit:one:0:1 @slice-one",
    ]);
    assert.deepEqual(agentOf(effects, "audit:one:0:1").step, "audit");
    assert.equal(agentOf(effects, "audit:one:0:1").model, "sdlc-hybrid-audit");
    assert.equal(run.slices[0].audited, true);
  });

  test("the sampling depends on the seed: at another seed the audit moves from slice one to slice alpha", () => {
    const other: RunInput = { ...INPUT, seed: "00000000" };
    const alpha = finalized(happy(), { plan: lowPlan("alpha"), tier: "low", input: other });
    assert.equal(reviewLabels(alpha.trace).at(-1), "agent audit:alpha:0:1 @slice-alpha");
    assert.equal(alpha.run.slices[0].audited, true);
    const one = finalized(happy(), { plan: lowPlan("one"), tier: "low", input: other });
    assert.equal(reviewLabels(one.trace).some((t) => t.includes("audit")), false);
    assert.equal(one.run.slices[0].audited, false);
  });

  test("tier standard: pre_review, final_review", () => {
    const { trace, run } = finalized(happy(), { plan: lowPlan("one"), tier: "standard" });
    assert.deepEqual(reviewLabels(trace), ["agent pre_review:one:0:1 @slice-one", "agent final_review:one:0:1 @slice-one"]);
    assert.equal(run.slices[0].audited, false);
  });

  test("tier critical: pre_review, final_review on the critical alias", () => {
    const { effects, trace } = finalized(happy(), { plan: lowPlan("alpha"), tier: "critical" });
    assert.deepEqual(reviewLabels(trace), ["agent pre_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:1 @slice-alpha"]);
    assert.equal(agentOf(effects, "final_review:alpha:0:1").model, "sdlc-hybrid-finalReview-critical");
  });

  test("a sample of 0 never runs, a sample of 1 always does", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.low = [{ ...FINAL, sample: 0 }, { ...AUDIT, sample: 1 }];
    const { trace, run } = finalized(happy(), { cfg, plan: lowPlan("one"), tier: "low" });
    assert.deepEqual(reviewLabels(trace), ["agent audit:one:0:1 @slice-one"]);
    assert.equal(run.slices[0].audited, true);
  });

  test("a gate whose role the config has no model for is a broken config, which throws as a missing fixed role does", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard = [{ ...PRE, role: "nobody" }];
    assert.throws(() => drive(happy(), { cfg, plan: lowPlan("alpha") }), /config has no model for role nobody/);
  });

  test("a tier with no gates commits right after the diff", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard = [];
    const { trace } = finalized(happy(), { cfg, plan: lowPlan("alpha") });
    assert.deepEqual(trace.slice(-3), ["shell diff:alpha:0 @slice-alpha", "shell commit:alpha:0 @slice-alpha", "shell commit-id:alpha:0 @slice-alpha"]);
  });

  describe("two final reviews at critical (AC13): a second gate on an extra role", () => {
    const FINAL2 = gateOf("final2", "final_review", "finalReview2");
    const twoFinals = (): SdlcConfig => {
      const cfg = defaultConfig();
      cfg.workflows.hybrid.models.finalReview2 = { low: "alias-fr2", standard: "alias-fr2", critical: "alias-fr2" };
      cfg.workflows.hybrid.reviews.critical = [PRE, FINAL, FINAL2];
      return cfg;
    };
    const critical = (a: Answers, id = "alpha") => drive(a, { cfg: twoFinals(), plan: lowPlan(id), tier: "critical" });

    test("both run, in list order, each on its own role, step and label", () => {
      const { effects, trace, result } = critical(happy());
      assert.equal(result.message, "finalize stub");
      assert.deepEqual(reviewLabels(trace), [
        "agent pre_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:1 @slice-alpha", "agent final2:alpha:0:1 @slice-alpha",
      ]);
      const two = agentOf(effects, "final2:alpha:0:1");
      assert.equal(two.step, "final_review");
      assert.equal(two.model, "alias-fr2");
      assert.equal(two.schema, "review");
      assert.equal(two.retries, 1);
    });

    test("the first blocking one ends the attempt, its name in the detail; the second does not run", () => {
      const { result, trace } = critical({ ...happy(), review: (g) => (g === "final_review" ? ok(blocker("first one is wrong")) : ok(PASS)) });
      assert.equal(result.message, "slice alpha: attempt 0 failed with final_review_blocked; the ladder ends here\nfinal_review: first one is wrong");
      assert.deepEqual(reviewLabels(trace), ["agent pre_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:1 @slice-alpha"]);
      assert.equal(trace.some((t) => t.includes("commit")), false);
    });

    test("when only the second blocks, the detail names it", () => {
      const { result, trace } = critical({ ...happy(), review: (g) => (g === "final2" ? ok(blocker("second one is wrong")) : ok(PASS)) });
      assert.equal(result.message, "slice alpha: attempt 0 failed with final_review_blocked; the ladder ends here\nfinal2: second one is wrong");
      assert.equal(reviewLabels(trace).length, 3);
    });
  });

  test("a gate's failure kind is its step's: pre_review_blocked, final_review_blocked, audit_blocked", () => {
    const pre = drive({ ...happy(), review: (g) => (g === "pre_review" ? ok(blocker("bad")) : ok(PASS)) });
    assert.equal(pre.result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: bad");
    const fin = drive({ ...happy(), review: (g) => (g === "final_review" ? ok(blocker("bad")) : ok(PASS)) });
    assert.equal(fin.result.message, "slice alpha: attempt 0 failed with final_review_blocked; the ladder ends here\nfinal_review: bad");
    const aud = drive({ ...happy(), review: (g) => (g === "audit" ? ok(blocker("bad")) : ok(PASS)) }, { plan: lowPlan("one"), tier: "low" });
    assert.equal(aud.result.message, "slice one: attempt 0 failed with audit_blocked; the ladder ends here\naudit: bad");
  });

  test("the first blocking gate ends the attempt: the gates after it never run, no commit", () => {
    const { trace } = drive({ ...happy(), review: (g) => (g === "pre_review" ? ok(blocker("bad")) : ok(PASS)) });
    assert.deepEqual(trace, upTo(["phase slices", ...ALPHA_TRACE], "evidence review:pre_review:alpha:0"));
  });

  test("a review blocks by a fail verdict even with no blocker: its findings reach the detail; major findings do not block", () => {
    const failing: Review = { verdict: "fail", findings: [{ severity: "major", file: "src/alpha.ts", message: "wrong shape" }] };
    const bad = drive({ ...happy(), review: () => ok(failing) });
    assert.equal(bad.result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: wrong shape");
    const minor: Review = { verdict: "pass", findings: [{ severity: "major", file: "src/alpha.ts", message: "could be nicer" }] };
    assert.equal(drive({ ...happy(), review: () => ok(minor) }).result.message, "finalize stub");
    const blockerInPass: Review = { verdict: "pass", findings: [{ severity: "blocker", file: "src/alpha.ts", message: "hidden" }] };
    assert.match(drive({ ...happy(), review: () => ok(blockerInPass) }).result.message, /pre_review_blocked; the ladder ends here\npre_review: hidden$/);
  });

  test("the detail's messages are sorted, as gateFailure sorts them (a line number does not reorder them)", () => {
    const two: Review = { verdict: "fail", findings: [
      { severity: "blocker", file: "a", message: "z last" }, { severity: "blocker", file: "b", message: "a first" },
    ] };
    const { result } = drive({ ...happy(), review: () => ok(two) });
    assert.equal(result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: a first\nz last");
  });

  describe("chunks", () => {
    const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
    const widePlan: TddPlan = { slices: [wide], suiteCheck: null };
    const wideDiff = fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3);
    const small = (): SdlcConfig => {
      const cfg = defaultConfig();
      cfg.review.chunkLines = 5;
      return cfg;
    };
    const wideAnswers = (): Answers => ({
      ...happy(),
      status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")),
      diff: () => shell(0, staged(wideDiff)),
    });

    test("the fixture diff has two chunks at chunkLines 5", () => {
      assert.equal(chunkDiff(wideDiff, small().review, wide, "").chunks.length, 2);
    });

    test("one agent per chunk, in order, each with its own chunk's prompt and its k in the label", () => {
      const { effects, trace } = finalized(wideAnswers(), { cfg: small(), plan: widePlan });
      assert.deepEqual(trace.filter((t) => t.startsWith("agent") && t.includes("_review")), [
        "agent pre_review:alpha:0:1 @slice-alpha", "agent pre_review:alpha:0:2 @slice-alpha",
        "agent final_review:alpha:0:1 @slice-alpha", "agent final_review:alpha:0:2 @slice-alpha",
      ]);
      const chunked = chunkDiff(wideDiff, small().review, wide, "implemented");
      assert.equal(agentOf(effects, "pre_review:alpha:0:2").prompt, reviewPrompt(PRE, chunked, 2, EX_ALPHA));
      assert.equal(agentOf(effects, "final_review:alpha:0:1").prompt, reviewPrompt(FINAL, chunked, 1, EX_ALPHA));
    });

    test("one blocking chunk fails the gate, after every chunk of the gate was reviewed; the later gates do not run", () => {
      const a: Answers = { ...wideAnswers(), review: (g, _id, _a, k) => (g === "pre_review" && k === 1 ? ok(blocker("chunk one is bad")) : ok(PASS)) };
      const { result, trace } = drive(a, { cfg: small(), plan: widePlan });
      assert.equal(result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: chunk one is bad");
      assert.deepEqual(trace.filter((t) => t.startsWith("agent") && t.includes("_review")), ["agent pre_review:alpha:0:1 @slice-alpha", "agent pre_review:alpha:0:2 @slice-alpha"]);
    });

    test("the blocking messages of every blocking chunk are in the detail, sorted", () => {
      const a: Answers = { ...wideAnswers(), review: (g, _id, _a, k) => (g === "pre_review" ? ok(blocker(k === 1 ? "b second" : "a first")) : ok(PASS)) };
      const { result } = drive(a, { cfg: small(), plan: widePlan });
      assert.equal(result.message, "slice alpha: attempt 0 failed with pre_review_blocked; the ladder ends here\npre_review: a first\nb second");
    });

    test("the chunk total is worked out once, at the diff, and kept in the review step's state (M1.12 review F8)", () => {
      const cfg = small();
      const m = sliceMachine([], opened(widePlan));
      const turns = new Map<string, number>();
      const totals: unknown[] = [];
      let adv: Advance = m.start(INPUT, cfg);
      while (adv.effect !== null) {
        const sub = adv.state.sub as { step: string; total?: unknown };
        if (sub?.step === "review") totals.push(sub.total);
        adv = m.advance(adv.state, respond(wideAnswers(), adv.effect, turns), cfg);
      }
      assert.deepEqual(totals, [2, 2, 2, 2]);
    });

    test("a last chunk that blocks fails the gate as well", () => {
      const a: Answers = { ...wideAnswers(), review: (g, _id, _a, k) => (g === "final_review" && k === 2 ? ok(blocker("late")) : ok(PASS)) };
      const { result } = drive(a, { cfg: small(), plan: widePlan });
      assert.equal(result.message, "slice alpha: attempt 0 failed with final_review_blocked; the ladder ends here\nfinal_review: late");
    });
  });

  describe("a review agent that fails is the run's failure, never the implementer's (spec §15)", () => {
    test("after pew's retry, whatever the code: failed, naming the gate, the chunk and the slice", () => {
      for (const code of ["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID", "CANCELLED"]) {
        const { result, trace } = drive({ ...happy(), review: (g) => (g === "final_review" ? err(code, "reviewer died") : ok(PASS)) });
        assert.equal(result.status, "failed");
        assert.equal(result.message, `review gate final_review, chunk 1/1 of slice alpha (attempt 0): ${code}: reviewer died`);
        assert.equal(trace.at(-2), "agent final_review:alpha:0:1 @slice-alpha");
        assert.equal(trace.some((t) => t.includes("commit")), false);
      }
    });

    test("the chunk's number is told: chunk 2 of 2", () => {
      const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
      const cfg = defaultConfig();
      cfg.review.chunkLines = 5;
      const a: Answers = {
        ...happy(),
        status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")),
        diff: () => shell(0, staged(fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3))),
        review: (_g, _id, _a, k) => (k === 2 ? err("AGENT_FAILED", "gone") : ok(PASS)),
      };
      const { result } = drive(a, { cfg, plan: { slices: [wide], suiteCheck: null } });
      assert.equal(result.message, "review gate pre_review, chunk 2/2 of slice alpha (attempt 0): AGENT_FAILED: gone");
    });

    test("an answer that is no Review fails the run", () => {
      const { result } = drive({ ...happy(), review: () => ok({ verdict: "maybe" }) });
      assert.equal(result.message, "review gate pre_review, chunk 1/1 of slice alpha (attempt 0): unexpected result (a Review)");
    });
  });
});

/** The commit's command (spec §3 R3 (e), v0.2.1), written out by hand: pew committed the index after every reviewer (its
 * worktree snapshot), so the commit checks that the checkout is on the slice's branch and descends from the base, folds
 * whatever was committed since back into the index (`git reset -q --soft <base>`), requires the index to be the tree the
 * gates reviewed, and commits; every refusal says that nothing was committed. The repository's hooks run (v0.2.1 review M2):
 * a commit whose tree is not the reviewed one (a pre-commit hook changed the index) is undone (`git reset -q --soft <base>`)
 * and refused. Each tree refusal adds git's stat of the two trees after its line. `message` is quoted already. */
function commitOf(message: string, o: { branch?: string; base?: string; tree?: string } = {}): string {
  const branch = o.branch ?? branchOf("alpha");
  const base = o.base ?? HEAD;
  const tree = o.tree ?? TREE;
  const stat = (other: string): string => `git -c core.quotePath=true diff --no-color --stat=80 --stat-count=5 '${tree}' "${other}" >&2; `;
  return (
    `[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branch}' ] || { echo 'the checkout is not on ${branch}: nothing was committed' >&2; exit 1; }; ` +
    `git merge-base --is-ancestor '${base}' HEAD || { echo 'HEAD is not a descendant of ${base}: nothing was committed' >&2; exit 1; }; ` +
    `git reset -q --soft '${base}' || exit $?; ` +
    "t=$(git write-tree) || exit $?; " +
    `[ "$t" = '${tree}' ] || { echo "the index (tree $t) is not the reviewed tree ${tree}: nothing was committed" >&2; ${stat("$t")}exit 1; }; ` +
    `git -c commit.gpgsign=false commit -q -m ${message} || exit $?; ` +
    "h=$(git rev-parse -q --verify 'HEAD^{tree}'); " +
    `[ "$h" = '${tree}' ] || { git reset -q --soft '${base}' || exit $?; ` +
    `echo "the commit's tree $h is not the reviewed tree ${tree}: a commit hook changed the committed tree; the commit was undone, nothing was kept" >&2; ${stat("$h")}exit 1; }`
  );
}

describe("the commit (spec §3 R3 (e), §5.5)", () => {
  test("an unsigned commit of the tree the gates reviewed (no second git add -A; pew's snapshot commits folded back first), with the slice's goal, bounded like a check, in the slice's scope", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "commit:alpha:0"), {
      kind: "shell", label: "commit:alpha:0", worktree: "slice-alpha",
      ...checkCmd(commitOf("'sdlc(context-flag/alpha): Do alpha'"), 900000),
    });
  });

  test("v0.2.1: the commit of the second slice names its own branch, its base (the first slice's commit) and the tree its diff read printed", () => {
    const other = "b0b0".repeat(10);
    const { effects } = finalized({ ...happy(), diff: (id) => shell(0, staged(diffOf(id), id === "beta" ? other : TREE)) });
    assert.deepEqual(shellOf(effects, "commit:beta:0"), {
      kind: "shell", label: "commit:beta:0", worktree: "slice-beta",
      ...checkCmd(commitOf("'sdlc(context-flag/beta): Do beta'", { branch: branchOf("beta"), base: shaOf("alpha"), tree: other }), 900000),
    });
  });

  test("v0.2.1: a commit without a review gate takes the tree of its diff read all the same", () => {
    const cfg = defaultConfig();
    for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.reviews[tier] = [];
    const { effects, trace } = finalized(happy(), { cfg });
    assert.equal(trace.some((t) => t.startsWith("agent pre_review") || t.startsWith("agent final_review")), false);
    assert.equal(shellOf(effects, "commit:alpha:0").cmd, checkCmd(commitOf("'sdlc(context-flag/alpha): Do alpha'"), 900000).cmd);
  });

  test("the message is one line, quoted: a goal with newlines, quotes and shell syntax is a message, not a command", () => {
    const wild = slice("alpha", { goal: "Fix 'it'\n$(rm -rf /)  now;" });
    const { effects } = finalized(happy(), { plan: { slices: [wild], suiteCheck: null } });
    assert.deepEqual(shellOf(effects, "commit:alpha:0"), {
      kind: "shell", label: "commit:alpha:0", worktree: "slice-alpha",
      ...checkCmd(commitOf("'sdlc(context-flag/alpha): Fix '\\''it'\\'' $(rm -rf /) now;'"), 900000),
    });
  });

  test("v0.2.1 review L3: commitCmd refuses a tree that is no tree id (RangeError), before any text is built", () => {
    for (const tree of ["HEAD", "", TREE.toUpperCase(), `${TREE}\n`, `${TREE}'; rm -rf /; '`, TREE.slice(1)]) {
      assert.throws(() => commitCmd(branchOf("alpha"), HEAD, tree, "m"), RangeError, JSON.stringify(tree));
    }
    assert.equal(commitCmd(branchOf("alpha"), HEAD, TREE, "m"), commitOf("'m'"));
  });

  test("a goal that cannot be quoted (a NUL) fails the run instead of throwing", () => {
    const nul = slice("alpha", { goal: "Do\u0000alpha" });
    const { result, trace } = drive(happy(), { plan: { slices: [nul], suiteCheck: null } });
    assert.equal(result.status, "failed");
    assert.match(result.message, /^commit of slice alpha \(attempt 0\): q: a shell word cannot contain NUL/);
    assert.equal(trace.at(-2), "evidence review:final_review:alpha:0");
  });

  test("a commit that exits non-zero is commit_failed with the last of its output (a hook's message)", () => {
    const { result, trace } = drive({ ...happy(), commit: () => shell(1, "pre-commit: lint failed\n") });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 0 failed with commit_failed; the ladder ends here\npre-commit: lint failed");
    assert.equal(trace.at(-2), "shell commit:alpha:0 @slice-alpha");
  });

  test("a commit that times out, or cannot run, is commit_failed with the classification's detail", () => {
    assert.equal(drive({ ...happy(), commit: () => shell(124) }).result.message, "slice alpha: attempt 0 failed with commit_failed; the ladder ends here\ntimeout after 900 s");
    assert.equal(drive({ ...happy(), commit: () => shell(127) }).result.message, "slice alpha: attempt 0 failed with commit_failed; the ladder ends here\ncheck could not run (exit 127)");
  });

  test("the commit's id is read after it: git rev-parse HEAD in the slice's scope", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "commit-id:alpha:0"), { kind: "shell", label: "commit-id:alpha:0", worktree: "slice-alpha", ...gitCmd("git rev-parse HEAD") });
  });

  test("a HEAD that cannot be read, or is no commit id, fails the run: an accepted slice always has its id", () => {
    assert.equal(
      drive({ ...happy(), commitId: () => shell(128, "", "fatal: bad\n") }).result.message,
      "HEAD of slice alpha after its commit exited 128: fatal: bad",
    );
    assert.equal(
      drive({ ...happy(), commitId: () => shell(0, "not-a-sha\n") }).result.message,
      "HEAD of slice alpha after its commit: unexpected result (a commit id)",
    );
  });

  test("the accepted slice's facts: id, commit, measured implLines, audited, attempts, the physical model of its rung", () => {
    const { run } = finalized(happy(), { plan: { slices: [slice("one")], suiteCheck: null }, tier: "low" });
    assert.deepEqual(run.slices, [{ id: "one", commit: shaOf("one"), implLines: 3, audited: true, attempts: 1, finalModel: "local/fast:high", checks: [CHECKED] }]);
  });
});

describe("an attempt that fails with no rung left ends its slice (the ladder itself: machine-escalation.test.ts)", () => {
  test("status human_stop: the accepted slices stay in the result, the worktrees are listed, usage is read last", () => {
    const { result, trace } = drive({ ...happy(), check: (id) => (id === "beta" ? shell(1, "red\n") : shell(0)) });
    assert.equal(result.status, "human_stop");
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
    assert.equal(trace.at(-2), "shell partial:beta:0 @-");
    assert.equal(result.message, "slice beta: attempt 0 failed with check_failed; the ladder ends here\nred");
    assert.deepEqual(result.slices, [{ id: "alpha", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3, checks: [CHECKED] }]);
    assert.deepEqual(result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"]);
    assert.equal(trace.at(-1), "usage");
    assert.deepEqual(result.usage, USAGE);
    assert.equal(result.tier, "standard");
  });

  test("a second slice is never started after a failure", () => {
    const { trace } = drive({ ...happy(), check: () => shell(1) });
    assert.equal(trace.some((t) => t.includes("beta")), false);
  });

  test("the ended state is sealed: a late result revives nothing", () => {
    const cfg = defaultConfig();
    const d = drive({ ...happy(), check: () => shell(1) });
    const m = sliceMachine();
    const again = m.advance(d.last.state, ok(null), cfg);
    assert.equal(again.effect, null);
    assert.equal(again.result?.message, d.result.message);
  });
});

describe("hand-over to finalize and the machine's usage", () => {
  test("finalize is started once, with the slices phase's facts, and nothing is emitted after the last commit id", () => {
    const { trace, seen } = drive();
    assert.equal(trace.at(-1), "shell commit-id:beta:0 @slice-beta");
    assert.equal(seen.length, 1);
  });

  test("a failure inside a slice scope is followed directly by usage (an outside-only effect ends the scope entry)", () => {
    const { trace, effects } = drive({ ...happy(), review: () => err("AGENT_FAILED", "x") });
    assert.deepEqual(effects.at(-1), { kind: "usage" });
    assert.equal(trace.at(-2), "agent pre_review:alpha:0:1 @slice-alpha");
  });

  test("an unreadable usage sets usageError and leaves the status alone", () => {
    const { result } = drive({ ...happy(), check: () => shell(1), usage: err("CANCELLED", "no usage") });
    assert.equal(result.status, "human_stop");
    assert.equal(result.usage, null);
    assert.match(result.usageError ?? "", /^usage: CANCELLED: no usage/);
  });
});

describe("a slice starts from the last accepted one, whichever the plan names before it (Package 2B-2, F3, B5)", () => {
  const cfg = defaultConfig();
  const plan: TddPlan = { slices: [ALPHA, slice("beta"), slice("gamma")], suiteCheck: null };
  const outcome = (id: string) => ({ id, commit: shaOf(id), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [CHECKED] });
  const facts = (over: Partial<RunFacts>): RunFacts => ({ ...initialFacts(INPUT, true), ...opened(plan), ...over });

  test("gamma was accepted after alpha: beta starts at gamma's commit, which is its base", () => {
    const merge = startAt(facts({ slices: [outcome("alpha"), outcome("gamma")] }), cfg, 1);
    assert.deepEqual(merge.effect, { kind: "shell", label: "merge:beta:0", worktree: "slice-beta", ...forwardCmd(branchOf("beta"), shaOf("gamma")) });
    assert.equal((merge.state.sub as { w: { base: string } }).w.base, shaOf("gamma"));
    const failed = phaseSlices.advance(merge.state as Parameters<typeof phaseSlices.advance>[0], shell(1, "", "fatal: no\n"), cfg);
    assert.equal(failed.result?.message, "merge of slice gamma into slice beta exited 1: fatal: no");
  });

  test("with no slice accepted yet a later slice of the plan starts from the launch HEAD, without a merge", () => {
    const red = startAt(facts({}), cfg, 1);
    assert.equal(red.effect?.kind === "agent" && red.effect.label, "implement:beta:0");
    assert.equal((red.state.sub as { w: { base: string } }).w.base, HEAD);
  });

  test("the last accepted slice has no worktree: the run fails on the lost fact", () => {
    const lost = startAt(facts({ slices: [outcome("delta")] }), cfg, 1);
    assert.equal(lost.result?.message, "slices phase: the state has no worktree of slice delta");
  });

  test("the partial branch starts from the integration's commit when the run has one, not from a branch; none without an accepted slice", () => {
    const integration = { worktree: { id: "@integration", name: "integration", path: "/runs/r1/integration", branch: "pi-extensible-workflows/r1/integration" }, commit: "ab".repeat(20) };
    const cmd = (over: Partial<RunFacts>): string => {
      const p = partialBranch(cfg, facts(over));
      return p.kind === "branch" ? p.build().cmd : p.kind;
    };
    const slices = [outcome("beta"), outcome("alpha")];
    assert.equal(cmd({ slices, integration }), partialCmd("ab".repeat(20)));
    assert.equal(cmd({ slices }), partialCmd(branchOf("alpha")));
    assert.equal(cmd({ integration }), "none");
  });

  test("the run ends after its partial branch with the status it is given, human_stop by default, whether git made the branch or not", () => {
    const state: RunState = { phase: "slices", run: facts({ slices: [outcome("alpha")] }), sub: null };
    const end = (exitCode: number, ...status: ["failed"] | []) => {
      const { result } = afterPartial(state, cfg, { exitCode, stdout: "", stderr: "" }, "why", ...status);
      return [result.status, result.message, result.partialBranch, result.warnings.length];
    };
    assert.deepEqual(end(0), ["human_stop", "why", "sdlc/context-flag-partial", 0]);
    assert.deepEqual(end(1), ["human_stop", "why", null, 1]);
    assert.deepEqual(end(0, "failed"), ["failed", "why", "sdlc/context-flag-partial", 0]);
    assert.deepEqual(end(1, "failed"), ["failed", "why", null, 1]);
  });
});

describe("the real plan phase into the slices phase (PHASES)", () => {
  test("approval of the plan hands over: the first effect after the baseline is the phase effect, then slice 1's red turn", () => {
    const cfg = defaultConfig();
    const seen: RunFacts[] = [];
    const design: Phase = {
      next: "plan",
      start: (r) => handOver({ phase: "design", run: { ...r, launchHead: HEAD, launchDir: LAUNCH_DIR, overview: OVERVIEW, design: DESIGN, tier: "standard" }, sub: null }),
      advance: (state) => finish(state, "failed", "the design stub is never advanced"),
    };
    const m = createMachine({ ...PHASES, design, finalize: recordingFinalize(seen) });
    const answers = happy();
    const turns = new Map<string, number>();
    const reply = (e: Effect): EffectResult => {
      switch (e.kind) {
        case "agent":
          if (e.step === "plan") return ok(structuredClone(PLAN));
          if (e.step === "plan_review") return ok({ verdict: "pass", findings: [] });
          return respond(answers, e, turns);
        case "evidence": return ok(null);
        case "writeFiles": return ok({ dir: LAUNCH_DIR, files: Object.keys(e.files).map((f) => `${LAUNCH_DIR}/${f}`) }); // the tier record
        case "openWorktree": return ok({ path: `/runs/r1/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
        case "shell":
          if (e.label.startsWith("slice-head:")) return shell(0, `${HEAD}\n`);
          if (e.label.startsWith("baseline:")) return shell(0, "ok\n");
          return respond(answers, e, turns);
        default: return respond(answers, e, turns);
      }
    };
    const effects: Effect[] = [];
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      effects.push(adv.effect);
      adv = m.advance(adv.state, reply(adv.effect), cfg);
      assert.ok(effects.length < 100);
    }
    assert.equal(adv.result.message, "finalize stub");
    const trace = effects.map(tag);
    const from = trace.indexOf("shell baseline:alpha:0 @slice-alpha");
    assert.deepEqual(trace.slice(from + 1, from + 4), ["phase slices", "agent implement:alpha:0 @slice-alpha", "shell red-check:alpha:0 @slice-alpha"]);
    assert.equal(seen[0].slices.length, 2);
    assert.equal(seen[0].baseline, "green");
  });
});

describe("determinism", () => {
  test("the same results give the same effects, on frozen inputs and a copied state", () => {
    const go = (input: RunInput, cfg: SdlcConfig, a: Answers, copy: boolean) => {
      const m = sliceMachine();
      const turns = new Map<string, number>();
      const effects: Effect[] = [];
      let adv: Advance = m.start(input, cfg);
      while (adv.effect !== null) {
        effects.push(adv.effect);
        const state = copy ? structuredClone(adv.state) : adv.state;
        adv = m.advance(deepFreeze(state), respond(a, adv.effect, turns), cfg);
      }
      return { effects, result: adv.result };
    };
    const answers = (): Answers => ({ ...happy(), review: () => ok(structuredClone(PASS)) });
    const first = go(deepFreeze(structuredClone(INPUT)), deepFreeze(defaultConfig()), deepFreeze(answers()), false);
    const second = go(structuredClone(INPUT), defaultConfig(), answers(), true);
    assert.deepEqual(first, second);
    assert.ok(first.effects.length > 20);
  });

  test("a result is strict JSON with exactly the schema's keys, whichever way the phase ends", () => {
    for (const a of [happy(), { ...happy(), check: () => shell(1) }, { ...happy(), review: () => err("AGENT_FAILED", "x") }]) {
      const { result } = drive(a);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    }
  });

  test("every state of a run is plain data", () => {
    const m = sliceMachine();
    const cfg = defaultConfig();
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      assert.deepEqual(JSON.parse(JSON.stringify(adv.state)), adv.state);
      adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    }
  });
});

describe("a malformed sub-state fails the run instead of throwing (the state is plain data an adapter may copy)", () => {
  const cfg = defaultConfig();
  const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
  const facts: RunFacts = { ...initialFacts(INPUT, true), ...opened() } as RunFacts;
  const settleWith = (c: SdlcConfig, state: RunState, r: EffectResult = ok(null)): SdlcResult => {
    let adv = m.advance(state, r, c);
    for (let i = 0; i < 3 && adv.effect !== null; i++) {
      assert.deepEqual(adv.effect, { kind: "usage" });
      adv = m.advance(adv.state, ok({ usage: USAGE, usageError: null }), c);
    }
    assert.equal(adv.effect, null);
    return adv.result;
  };
  const settle = (state: RunState, r: EffectResult = ok(null)): SdlcResult => settleWith(cfg, state, r);
  const w = { index: 0, a: 0, rung: 0, red: false, rungs: ["sdlc-hybrid-implement"], history: [], base: HEAD, wave: null };
  const guides: string[] = [];
  const checked = CHECKED;
  const report = { claimedPassed: true, summary: "s" };
  const bad: [string, unknown][] = [
    ["an unknown step", { step: "bogus" }],
    ["null", null],
    ["a string", "slices"],
    ["no step", {}],
    ["an inherited key as the step", { step: "toString" }],
    ["a red step without its attempt", { step: "red", guides }],
    ["an attempt with a negative index", { step: "red", guides, w: { ...w, index: -1 } }],
    ["an attempt whose rung is past its rungs", { step: "red", guides, w: { ...w, rung: 1 } }],
    ["an attempt with rungs that are no strings", { step: "red", guides, w: { ...w, rungs: [1] } }],
    ["an attempt with more failures than its number", { step: "red", guides, w: { ...w, rung: 1, rungs: ["a", "b"], history: [{ rung: 0, red: true, failure: { kind: "regression", sig: "x" } }] } }],
    ["an attempt whose history holds a failure of no kind", { step: "red", guides, w: { ...w, a: 1, rung: 1, rungs: ["a", "b"], history: [{ rung: 0, red: true, failure: { kind: "nope", sig: "x" } }] } }],
    ["an attempt without its red flag", { step: "red", guides, w: { ...w, red: undefined } }],
    ["an attempt whose red flag is no boolean", { step: "red", guides, w: { ...w, red: 1 } }],
    ["an attempt without the commit it starts from", { step: "red", guides, w: { ...w, base: undefined } }],
    ["a merge whose attempt starts from no commit id", { step: "merge", w: { ...w, base: "HEAD" } }],
    ["an attempt whose wave is no number", { step: "red", guides, w: { ...w, wave: "1" } }],
    ["a red step without its handle's guides", { step: "red", w }],
    ["a head step without a report", { step: "head", w }],
    ["an uncommit step without a report", { step: "uncommit", w }],
    ["an evidence step without its content", { step: "evidence", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, reviews: [] }],
    ["an evidence step with reviews of no shape", { step: "evidence", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, reviews: [1], content: "{}" }],
    ["v0.2.1: an evidence step without its tree", { step: "evidence", w, report, checked, diff: "", implLines: 0, gate: 0, reviews: [], content: "{}" }],
    ["a review step without its chunk total", { step: "review", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, chunk: 1, reviews: [] }],
    ["a review step past its chunk total", { step: "review", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, chunk: 2, total: 1, reviews: [] }],
    ["a status step without a report", { step: "status", w }],
    ["a status step with a report of no shape", { step: "status", w, report: { claimedPassed: 1, summary: "s" } }],
    ["a diff step without a report", { step: "diff", w, checked }],
    ["a diff step without the record of the check", { step: "diff", w, report }],
    ["a commit step without the record of the check", { step: "commit", w, implLines: 1, audited: false, tree: TREE }],
    ["a review step without its diff", { step: "review", w, report, checked, tree: TREE, implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [] }],
    ["a review step with a chunk below 1", { step: "review", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, chunk: 0, total: 1, reviews: [] }],
    ["a review step with reviews of no shape", { step: "review", w, report, checked, diff: "", tree: TREE, implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [3] }],
    ["v0.2.1: a review step without its tree", { step: "review", w, report, checked, diff: "", implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [] }],
    ["v0.2.1: a review step whose tree is no id", { step: "review", w, report, checked, diff: "", tree: "HEAD", implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [] }],
    ["a commit step without its implLines", { step: "commit", w, checked, audited: false, tree: TREE }],
    ["a commit step without its audited flag", { step: "commit", w, checked, implLines: 1, tree: TREE }],
    ["v0.2.1: a commit step without its tree", { step: "commit", w, checked, implLines: 1, audited: false }],
    ["v0.2.1: a commit step whose tree is no id", { step: "commit", w, checked, implLines: 1, audited: false, tree: "'; rm -rf /" }],
    ["a merge step without its attempt", { step: "merge" }],
  ];
  for (const [name, sub] of bad) {
    test(name, () => {
      const result = settle({ phase: "slices", run: facts, sub });
      assert.equal(result.status, "failed");
      assert.match(result.message, /^slices phase: unknown sub-state/);
    });
  }

  test("a step that needs the opened plan, in a state without it, fails", () => {
    for (const sub of [{ step: "merge", w }, { step: "red", w, guides }, { step: "commit_id", w, implLines: 1, audited: false, tree: TREE, checked }]) {
      const result = settle({ phase: "slices", run: { ...facts, plan: null }, sub });
      assert.equal(result.status, "failed", sub.step);
      assert.match(result.message, /^slices phase: the state has no opened plan/, sub.step);
    }
  });

  test("a step past the plan's slices fails", () => {
    const result = settle({ phase: "slices", run: facts, sub: { step: "red", guides, w: { ...w, index: 5 } } }, ok(report));
    assert.equal(result.status, "failed");
    assert.match(result.message, /^slices phase: the state has no slice #6/);
  });

  test("a state without an opened plan at the first step fails", () => {
    const result = settle({ phase: "slices", run: initialFacts(INPUT, true), sub: { step: "phase" } });
    assert.match(result.message, /^slices phase: the state has no opened plan/);
  });

  test("a slices phase advanced after its hand-over fails", () => {
    const result = settle({ phase: "slices", run: facts, sub: { step: "done" } });
    assert.match(result.message, /advanced after its end/);
  });

  test("a check answer read with another config than the one that built the command fails instead of throwing", () => {
    const wrong = defaultConfig();
    wrong.timeouts.checkMs = 0;
    const result = settleWith(wrong, { phase: "slices", run: facts, sub: { step: "check", w, report } }, shell(1, "red"));
    assert.equal(result.status, "failed");
    assert.match(result.message, /^check of slice alpha \(attempt 0\): .*check timeout out of range/);
  });
});

describe("decoder of the slices phase (spec §14.3)", () => {
  test("implValue copies the report's fields and nothing else; absent questions are [] (v0.2.0, M6.3)", () => {
    assert.deepEqual(implValue({ claimedPassed: true, summary: "done", extra: 1 }), { claimedPassed: true, summary: "done", questions: [] });
  });

  test("implValue gives null for anything of the wrong shape", () => {
    for (const bad of [null, "x", [], {}, { claimedPassed: "true", summary: "s" }, { claimedPassed: true }, { claimedPassed: true, summary: 3 }]) {
      assert.equal(implValue(bad), null, JSON.stringify(bad));
    }
  });
});

describe("the guides of the slice's agents (spec §6, M6.20)", () => {
  const AUDIT: ReviewGate = { name: "audit", step: "audit", role: "audit", when: "every_attempt", sample: 1 };
  const PRE: ReviewGate = { name: "pre_review", step: "pre_review", role: "preReview", when: "first_attempt", sample: 1 };
  const FINAL: ReviewGate = { name: "final_review", step: "final_review", role: "finalReview", when: "every_attempt", sample: 1 };
  /** A slice in rust, nix and typescript (the test file is typescript too); the standard tier runs three gates. */
  const MIXED = slice("alpha", { files: ["src/alpha.rs", "flake.nix", "src/alpha.ts"], tests: ["test/alpha.test.ts"] });
  const answers = (s: Slice): Answers => ({
    ...happy(),
    status: () => shell(0, porcelain(...[...s.files, ...s.tests].map((p) => `?? ${p}`))),
    diff: () => shell(0, staged([...s.files, ...s.tests].map((p) => fileDiff(p, 2)).join(""))),
  });
  const withGates = (edit: (c: SdlcConfig) => void = () => {}): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard = [PRE, FINAL, AUDIT];
    edit(cfg);
    return cfg;
  };
  const guidesOf = (effects: readonly Effect[]): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const e of effects) if (e.kind === "agent") out[e.step] = e.guides;
    return out;
  };
  const run = (s: Slice, cfg: SdlcConfig, facts: Partial<RunFacts> = {}) =>
    finalized(answers(s), { cfg, plan: { slices: [s], suiteCheck: null }, facts }).effects;

  test("each step takes the guides of the slice's languages that name it, in config order", () => {
    const cfg = withGates((c) => {
      c.languages.guides[0].steps = ["implement", "pre_review"]; // rust
      c.languages.guides[1].steps = ["final_review", "audit", "fix"]; // nix
      c.languages.guides[2].steps = ["implement", "fix", "audit"]; // typescript
    });
    assert.deepEqual(guidesOf(run(MIXED, cfg)), {
      implement: ["rust", "typescript"], pre_review: ["rust"], final_review: ["nix"], audit: ["nix", "typescript"],
    });
  });

  test("the run's languages are not the slice's: a typescript slice in a rust and nix repository carries typescript only", () => {
    for (const languages of [["rust", "nix", "typescript"], ["rust", "nix"], []]) {
      const g = guidesOf(run(ALPHA, withGates(), { languages }));
      assert.deepEqual(g, { implement: ["typescript"], pre_review: ["typescript"], final_review: ["typescript"], audit: ["typescript"] }, languages.join());
    }
  });

  test("a slice's tests count as well as its files: flake.nix with a typescript test is nix and typescript", () => {
    const s = slice("alpha", { files: ["flake.nix"], tests: ["test/alpha.test.ts"] });
    assert.deepEqual(guidesOf(run(s, withGates())).implement, ["nix", "typescript"]);
  });

  test("a slice with no known extension has no guide, whatever the run's languages", () => {
    const s = slice("alpha", { files: ["notes/alpha.txt"], tests: ["notes/alpha.check"] });
    assert.deepEqual(guidesOf(run(s, withGates(), { languages: ["rust", "nix", "typescript"] })), { implement: [], pre_review: [], final_review: [], audit: [] });
  });

  test("languages.max cuts after the step filter: a first guide that does not name the step leaves room for the next", () => {
    const cfg = withGates((c) => {
      c.languages.guides[0].steps = ["fix"]; // rust: not for implement
      c.languages.max = 1;
    });
    assert.deepEqual(guidesOf(run(MIXED, cfg)).implement, ["nix"]);
    const two = withGates((c) => { c.languages.max = 2; });
    assert.deepEqual(guidesOf(run(MIXED, two)).implement, ["rust", "nix"]);
    const none = withGates((c) => { c.languages.max = 0; });
    assert.deepEqual(guidesOf(run(MIXED, none)), { implement: [], pre_review: [], final_review: [], audit: [] });
  });

  test("the guides of every agent of both slices are the slice's own", () => {
    const nixOnly = slice("beta", { files: ["beta.nix"], tests: ["checks/beta.nix"], covers: ["AC-2"], dependsOn: ["alpha"] });
    const plan: TddPlan = { slices: [ALPHA, nixOnly], suiteCheck: null };
    const a: Answers = {
      ...happy(),
      status: (id) => shell(0, id === "alpha" ? porcelain("?? src/alpha.ts", "?? test/alpha.test.ts") : porcelain("?? beta.nix", "?? checks/beta.nix")),
      diff: (id) => shell(0, staged(id === "alpha" ? diffOf("alpha") : fileDiff("beta.nix", 3) + fileDiff("checks/beta.nix", 3))),
    };
    const { effects } = finalized(a, { plan });
    for (const e of effects) {
      if (e.kind !== "agent") continue;
      assert.deepEqual(e.guides, e.label.includes(":beta:") ? ["nix"] : ["typescript"], e.label);
    }
  });
});

describe("the extras of the slice's prompts (spec §5.4, §5.6, X2, X4, X5; M6.20)", () => {
  const PRE: ReviewGate = { name: "pre_review", step: "pre_review", role: "preReview", when: "first_attempt", sample: 1 };
  const FINAL: ReviewGate = { name: "final_review", step: "final_review", role: "finalReview", when: "every_attempt", sample: 1 };
  const reviewOf = (s: Slice, cfg: SdlcConfig, summary = "implemented") => chunkDiff(diffOf(s.id), cfg.review, s, summary);

  test("implement, red and green, and every gate list the slice's covered requirements in the order of its covers, and no other", () => {
    const { effects } = finalized();
    const cfg = defaultConfig();
    for (const [s, ex] of [[ALPHA, EX_ALPHA], [BETA, EX_BETA]] as const) {
      assert.equal(agentOf(effects, `implement:${s.id}:0`, 0).prompt, implementPrompt(INPUT, DESIGN, s, "red", "npm test", undefined, ex));
      assert.equal(agentOf(effects, `implement:${s.id}:0`, 1).prompt, implementPrompt(INPUT, DESIGN, s, "green", "npm test", undefined, ex));
      assert.equal(agentOf(effects, `pre_review:${s.id}:0:1`).prompt, reviewPrompt(PRE, reviewOf(s, cfg), 1, ex));
      assert.equal(agentOf(effects, `final_review:${s.id}:0:1`).prompt, reviewPrompt(FINAL, reviewOf(s, cfg), 1, ex));
    }
    const beta = agentOf(effects, "implement:beta:0", 0).prompt;
    assert.ok(beta.includes("- INV-1 (inv): the launch dir holds only the named files\n- AC-2 (ac): a missing file stops the run before anything is copied\n"));
    assert.equal(beta.includes("AC-1"), false, "beta covers no AC-1");
    const alpha = agentOf(effects, "final_review:alpha:0:1").prompt;
    assert.ok(alpha.includes("- AC-1 (ac): --context a.md b.md copies both\n"));
    assert.equal(alpha.includes("AC-2") || alpha.includes("INV-1"), false, "alpha covers neither");
  });

  test("the design JSON of an implement prompt no longer holds the requirements: the listing is the only place", () => {
    const { effects } = finalized();
    assert.equal(agentOf(effects, "implement:alpha:0", 0).prompt.includes('"requirements"'), false);
  });

  test("every review prompt names the run's tier", () => {
    for (const tier of ["low", "standard", "critical"] as const) {
      const { effects } = finalized(happy(), { tier });
      const gates = effects.filter((e) => e.kind === "agent" && /_review$|^audit$/.test(e.step));
      assert.ok(gates.length >= 2, tier);
      for (const e of gates) assert.ok(e.kind === "agent" && e.prompt.split("\n").includes(`Risk tier: ${tier}`), `${tier}: ${e.kind === "agent" ? e.label : ""}`);
    }
  });

  describe("decisions in force", () => {
    const ruling = (n: number, shiftTier: 1 | 2 | 3) => ({
      id: `q${n}`, shiftTier,
      flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
      addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "fine", escalate: false, escalateReason: "",
      reversibility: "easy" as const, impactedIds: [], options: [], wouldChange: "",
    });
    const entry = (n: number, sliceId: string, shift: 1 | 2 | 3): LedgerEntry => ({
      qid: `q${n}`, ref: "w1", sources: [{ step: "implement", sliceId, attempt: 0, turn: "green", gate: null, chunk: null }],
      question: { id: "w1", blocking: true, kind: "gap", question: "Which unit?", evidence: "", proposedDefault: "seconds" },
      ruling: ruling(n, shift), shift, route: "guardian", decision: "answered", decidedBy: "guardian", scopeDelta: [], consult: n, generation: 1,
    });
    /** q1: S2 of alpha (in force run-wide), q2: S1 of beta, q3: S1 of alpha. */
    const ledger = [entry(1, "alpha", 2), entry(2, "beta", 1), entry(3, "alpha", 1)];
    const LINE = (n: number, s: number): string => `q${n} S${s} guardian answered: ms → seconds`;

    test("a slice's prompts carry the applied S2 decisions of the run and its own S1 answers, oldest first", () => {
      const { effects } = finalized(happy(), { facts: { ledger } });
      const cfg = defaultConfig();
      const want = { alpha: [LINE(1, 2), LINE(3, 1)], beta: [LINE(1, 2), LINE(2, 1)] };
      for (const [s, ex] of [[ALPHA, extras([AC1], { inForce: want.alpha })], [BETA, extras([INV1, AC2], { inForce: want.beta })]] as const) {
        assert.equal(agentOf(effects, `implement:${s.id}:0`, 0).prompt, implementPrompt(INPUT, DESIGN, s, "red", "npm test", undefined, ex));
        assert.equal(agentOf(effects, `implement:${s.id}:0`, 1).prompt, implementPrompt(INPUT, DESIGN, s, "green", "npm test", undefined, ex));
        assert.equal(agentOf(effects, `final_review:${s.id}:0:1`).prompt, reviewPrompt(FINAL, reviewOf(s, cfg), 1, ex));
      }
      const alpha = agentOf(effects, "implement:alpha:0", 0).prompt;
      assert.ok(alpha.includes(`- ${LINE(1, 2)}\n- ${LINE(3, 1)}`));
      assert.equal(alpha.includes("q2 S1"), false, "beta's S1 answer is beta's");
    });

    test("guardian.inForceBytes bounds them: 0 and a cap that holds no line give none", () => {
      for (const inForceBytes of [0, 1]) {
        const cfg = defaultConfig();
        cfg.workflows.hybrid.guardian.inForceBytes = inForceBytes;
        const { effects } = finalized(happy(), { cfg, facts: { ledger } });
        for (const e of effects) if (e.kind === "agent") assert.equal(e.prompt.includes("Decisions in force"), false, `${inForceBytes}: ${e.label}`);
      }
    });

    test("a ledger without them adds no section", () => {
      const { effects } = finalized();
      for (const e of effects) if (e.kind === "agent") assert.equal(e.prompt.includes("Decisions in force"), false, e.label);
    });
  });

  test("guardian.enable decides the question contract of every slice prompt", () => {
    const off = defaultConfig();
    off.workflows.hybrid.guardian.enable = false;
    const a = finalized(happy(), { cfg: off });
    const on = finalized();
    const cfg = defaultConfig();
    assert.equal(agentOf(a.effects, "implement:alpha:0", 0).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "red", "npm test", undefined, extras([AC1], { guardian: false })));
    assert.equal(agentOf(a.effects, "pre_review:alpha:0:1").prompt, reviewPrompt(PRE, reviewOf(ALPHA, cfg), 1, extras([AC1], { guardian: false })));
    assert.notEqual(agentOf(on.effects, "implement:alpha:0", 0).prompt, agentOf(a.effects, "implement:alpha:0", 0).prompt);
    assert.equal(agentOf(a.effects, "implement:alpha:0", 0).prompt.includes("`questions`"), false);
    assert.equal(agentOf(on.effects, "implement:alpha:0", 0).prompt.includes("`questions`"), true);
  });
});

describe("the diff read keeps its line numbers under diff.suppressBlankEmpty (spec §5.5; M6.9 review F8)", () => {
  test("the command pins diff.suppressBlankEmpty=false: a repository that sets it true still gets ' ' for a blank context line", () => {
    const box = gitSandbox("pi-sdlc-blank-");
    try {
      const git = box.git();
      git("init", "-q", "-b", "main");
      git("config", "diff.suppressBlankEmpty", "true");
      writeFileSync(join(box.dir, "src.txt"), "one\n\ntwo\nthree\nfour\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      writeFileSync(join(box.dir, "src.txt"), "one\n\ntwo\nTHREE\nfour\n");
      // Control: git itself, with the user's setting, prints the blank context line as "".
      git("add", "-A");
      const control = box.sh("git diff --cached --no-color");
      assert.ok(control.stdout.split("\n").slice(0, -1).includes(""), "the control: the user's setting yields an empty context line");
      git("reset", "-q");
      const out = box.sh(shellOf(finalized().effects, "diff:alpha:0").cmd);
      assert.equal(out.status, 0, out.stderr);
      const lines = out.stdout.split("\n");
      const body = lines.slice(lines.findIndex((l) => l.startsWith("@@")) + 1, -1);
      assert.deepEqual(body, [" one", " ", " two", "-three", "+THREE", " four"]);
    } finally {
      box.remove();
    }
  });
});

describe("the diff read does not depend on the repository's diff configuration (spec §5.3, §5.4; M6.20 review M1)", () => {
  const review = defaultConfig().review;
  const A_TEST = 'import x from "x";\nassert.equal(a, 1);\nassert.equal(b, 2);\nassert.equal(c, 3);\nassert.equal(d, 4);\nexport {};\n';
  /** A scratch repository with `config` set and the base commit `files`; `edit` changes the tree; the answer is the diff read's stdout. */
  const read = (config: [string, string][], files: Record<string, string>, edit: (box: ReturnType<typeof gitSandbox>) => void): string => {
    const box = gitSandbox("pi-sdlc-diffcfg-");
    try {
      const git = box.git();
      git("init", "-q", "-b", "main");
      for (const [k, v] of config) git("config", k, v);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(box.dir, path)), { recursive: true });
        writeFileSync(join(box.dir, path), text);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      edit(box);
      const out = box.sh(shellOf(finalized().effects, "diff:alpha:0").cmd);
      assert.equal(out.status, 0, out.stderr);
      // v0.2.1: the first line is the tree of the index the read staged
      const nl = out.stdout.indexOf("\n");
      assert.equal(out.stdout.slice(0, nl), git("write-tree"));
      return out.stdout.slice(nl + 1);
    } finally {
      box.remove();
    }
  };
  const owner = slice("alpha", { tests: ["test/a.test.ts", "test/b.test.ts"] });

  for (const renames of ["false", "copies"]) {
    test(`diff.renames=${renames}: a test file renamed to another test path is no test_deleted`, () => {
      const out = read([["diff.renames", renames]], { "test/a.test.ts": A_TEST }, (box) => {
        box.git()("mv", "test/a.test.ts", "test/b.test.ts");
      });
      assert.ok(out.includes("rename from test/a.test.ts"), "the read detects the rename itself");
      assert.deepEqual(diffFlags(out, review, owner).tamper, []);
    });

    test(`diff.renames=${renames}: splitting a test file into a copy flags only the assertions the original lost`, () => {
      const out = read([["diff.renames", renames]], { "test/a.test.ts": A_TEST }, (box) => {
        writeFileSync(join(box.dir, "test/b.test.ts"), 'import x from "x";\nassert.equal(a, 1);\nassert.equal(b, 2);\nexport {};\n');
        writeFileSync(join(box.dir, "test/a.test.ts"), 'import x from "x";\nassert.equal(c, 3);\nassert.equal(d, 4);\nassert.equal(a, 1);\nexport {};\n');
      });
      assert.deepEqual(
        diffFlags(out, review, owner).tamper,
        [{ file: "test/a.test.ts", line: 3, kind: "removed_assertion", marker: null, text: "assert.equal(b, 2);" }],
      );
    });
  }

  test("core.quotePath=false (v0.2.2 review L2): the read still quotes a path with a line separator, C1 or bidi character in its headers", () => {
    const name = "a\u2028b\u0085c\u202ed.txt";
    const out = read([["core.quotePath", "false"]], { "x.txt": "x\n" }, (box) => {
      writeFileSync(join(box.dir, name), "n\n");
      // Control: git itself, with the user's setting, prints the name raw.
      box.git()("add", "-A");
      assert.ok(box.sh("git diff --cached --no-color").stdout.includes(`diff --git a/${name} b/${name}`), "the control: the user's setting yields the raw name");
      box.git()("reset", "-q");
    });
    assert.ok(!/[\u0085\u2028\u202e]/.test(out), JSON.stringify(out));
    const q = "a\\342\\200\\250b\\302\\205c\\342\\200\\256d.txt";
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("diff --git ")), [`diff --git "a/${q}" "b/${q}"`]);
  });

  test("diff.orderFile: the file sections stay in path order, so that the first flag in diff order does not move", () => {
    const out = read([["diff.orderFile", "order.txt"]], { "a.txt": "a\n", "b.txt": "b\n", "order.txt": "b.txt\na.txt\n" }, (box) => {
      writeFileSync(join(box.dir, "a.txt"), "a\n1\n");
      writeFileSync(join(box.dir, "b.txt"), "b\n1\n");
    });
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("diff --git ")), ["diff --git a/a.txt b/a.txt", "diff --git a/b.txt b/b.txt"]);
  });
});

describe("the flags of the staged diff (spec §3 R3 (c′), §5.4, R6; M6.20)", () => {
  const PRE: ReviewGate = { name: "pre_review", step: "pre_review", role: "preReview", when: "first_attempt", sample: 1 };
  const FINAL: ReviewGate = { name: "final_review", step: "final_review", role: "finalReview", when: "every_attempt", sample: 1 };
  const modified = (path: string, header: string, body: string[]): string =>
    [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, header, ...body].join("\n") + "\n";
  const deleted = (path: string): string =>
    [`diff --git a/${path} b/${path}`, "deleted file mode 100644", "index 1111111..0000000", `--- a/${path}`, "+++ /dev/null", "@@ -1,1 +0,0 @@", "-assert.ok(true);"].join("\n") + "\n";

  const TODO_DIFF = modified("src/alpha.ts", "@@ -1,2 +1,3 @@", [" const a = 1;", "+// TODO later", " const b = 2;"]);
  const REMOVED_DIFF = modified("test/alpha.test.ts", "@@ -1,3 +1,2 @@", [' import x from "x";', "-assert.equal(a, 1);", " assert.equal(b, 2);"]);
  const SKIP_DIFF = modified("test/alpha.test.ts", "@@ -1,2 +1,3 @@", [" const k = 2;", '+it.skip("later", () => {});', " export {};"]);
  const TODO: Flag = { file: "src/alpha.ts", line: 2, kind: "hygiene", marker: "TODO", text: "// TODO later" };
  const REMOVED: Flag = { file: "test/alpha.test.ts", line: 2, kind: "removed_assertion", marker: null, text: "assert.equal(a, 1);" };
  const SKIP: Flag = { file: "test/alpha.test.ts", line: 2, kind: "skip_added", marker: null, text: 'it.skip("later", () => {});' };
  const GONE: Flag = { file: "test/old.test.ts", line: 1, kind: "test_deleted", marker: null, text: "test/old.test.ts" };

  /** A slice that owns an old test file besides its own, the scope the diffs above stay in. */
  const OWNER = slice("alpha", { files: ["src/alpha.ts"], tests: ["test/alpha.test.ts", "test/old.test.ts"] });
  const PLAN1: TddPlan = { slices: [OWNER], suiteCheck: null };
  const world = (diff: string, paths: string[] = ["src/alpha.ts", "test/alpha.test.ts"]): Answers => ({
    ...happy(),
    status: () => shell(0, porcelain(...paths.map((p) => ` M ${p}`))),
    diff: () => shell(0, staged(diff)),
  });
  const failMode = (edit: (c: SdlcConfig) => void = () => {}): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.review.tamper = "fail";
    edit(cfg);
    return cfg;
  };
  const MESSAGE = (detail: string): string => `slice alpha: attempt 0 failed with test_tamper; the ladder ends here\n${detail}`;
  const evidenceContent = (effects: readonly Effect[], label: string) => {
    const e = effects.find((x) => x.kind === "evidence" && x.label === label);
    if (e === undefined || e.kind !== "evidence") throw new Error(`no evidence ${label}`);
    return JSON.parse(e.content);
  };
  const gatesRan = (trace: readonly string[]): boolean => trace.some((t) => /^agent (pre_review|final_review|audit)/.test(t));

  describe('review.tamper = "fail"', () => {
    test("a removed assertion fails the attempt as test_tamper, with the first flag's file, line and kind, before any gate", () => {
      const { result, trace, effects } = drive(world(REMOVED_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.equal(result.status, "human_stop");
      assert.equal(result.message, MESSAGE("test tamper: test/alpha.test.ts:2: removed_assertion"));
      assert.deepEqual(trace.slice(-3), ["shell check:alpha:0 @slice-alpha", "shell diff:alpha:0 @slice-alpha", "usage"]);
      assert.equal(gatesRan(trace), false);
      assert.equal(effects.some((e) => e.kind === "evidence"), false);
      assert.equal(trace.some((t) => t.startsWith("shell commit")), false);
    });

    test("an added skip and a deleted test file are the other two kinds", () => {
      const skip = drive(world(SKIP_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.equal(skip.result.message, MESSAGE("test tamper: test/alpha.test.ts:2: skip_added"));
      const gone = drive(world(deleted("test/old.test.ts"), ["test/old.test.ts"]), { cfg: failMode(), plan: PLAN1 });
      assert.equal(gone.result.message, MESSAGE("test tamper: test/old.test.ts:1: test_deleted"));
    });

    test("the detail names the first tamper flag in diff order, whatever its kind", () => {
      const skipFirst = drive(world(SKIP_DIFF + deleted("test/old.test.ts"), ["test/alpha.test.ts", "test/old.test.ts"]), { cfg: failMode(), plan: PLAN1 });
      assert.equal(skipFirst.result.message, MESSAGE("test tamper: test/alpha.test.ts:2: skip_added"));
      const goneFirst = drive(world(deleted("test/old.test.ts") + SKIP_DIFF, ["test/alpha.test.ts", "test/old.test.ts"]), { cfg: failMode(), plan: PLAN1 });
      assert.equal(goneFirst.result.message, MESSAGE("test tamper: test/old.test.ts:1: test_deleted"));
      const hygieneFirst = drive(world(TODO_DIFF + REMOVED_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.equal(hygieneFirst.result.message, MESSAGE("test tamper: test/alpha.test.ts:2: removed_assertion"), "a hygiene flag is no tamper");
    });

    test("a tamper flag fails the attempt also when the tier has no gate", () => {
      const cfg = failMode((c) => { c.workflows.hybrid.reviews.standard = []; });
      const { result, trace } = drive(world(REMOVED_DIFF), { cfg, plan: PLAN1 });
      assert.equal(result.message, MESSAGE("test tamper: test/alpha.test.ts:2: removed_assertion"));
      assert.equal(trace.some((t) => t.startsWith("shell commit")), false);
    });

    test("the scope of the diff's paths and the empty diff come first: a path outside the slice is out_of_scope, not test_tamper", () => {
      const { result } = drive(world(fileDiff("src/other.ts", 2) + REMOVED_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.match(result.message, /^slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"src\/other\.ts\"$/);
    });

    test("hygiene flags alone fail nothing: the gates run, with the block in every gate prompt", () => {
      const { effects, result } = finalized(world(TODO_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.equal(result.message, "finalize stub");
      const cfg = failMode();
      const chunked = chunkDiff(TODO_DIFF, cfg.review, OWNER, "implemented");
      const ex = extras([AC1], { flags: [TODO] });
      assert.equal(agentOf(effects, "pre_review:alpha:0:1").prompt, reviewPrompt(PRE, chunked, 1, ex));
      assert.equal(agentOf(effects, "final_review:alpha:0:1").prompt, reviewPrompt(FINAL, chunked, 1, ex));
    });

    test("no flag at all: the run is as it was", () => {
      const { run } = finalized(happy(), { cfg: failMode() });
      assert.deepEqual(run.slices.map((s) => s.id), ["alpha", "beta"]);
    });
  });

  describe("the flags kept for the report (spec §11 Flags; M6.24 after the M6.20 review: counted once at the diff step, no new effect)", () => {
    const kept = (attempt: number, hygiene: number, tamper: number, lines: string[], failed: boolean) => ({ sliceId: "alpha", attempt, hygiene, tamper, lines, failed });
    const TODO_LINES = ["hygiene (1):", "- src/alpha.ts:2: TODO: // TODO later"];
    const REMOVED_LINES = ["removed_assertion (1):", "- test/alpha.test.ts:2: removed_assertion: assert.equal(a, 1);"];

    test('"fail": the test_tamper attempt keeps its exact counts and listed flags, marked failed', () => {
      const d = drive(world(TODO_DIFF + REMOVED_DIFF), { cfg: failMode(), plan: PLAN1 });
      assert.deepEqual(d.last.state.run.flags, [kept(0, 1, 1, [...TODO_LINES, ...REMOVED_LINES], true)]);
    });
    test('"fail" with hygiene flags alone: kept, not failed (the slice is accepted)', () => {
      assert.deepEqual(finalized(world(TODO_DIFF), { cfg: failMode(), plan: PLAN1 }).run.flags, [kept(0, 1, 0, TODO_LINES, false)]);
    });
    test('"flag": the accepted attempt keeps its tamper flag, not failed', () => {
      assert.deepEqual(finalized(world(REMOVED_DIFF), { plan: PLAN1 }).run.flags, [kept(0, 0, 1, REMOVED_LINES, false)]);
    });
    test("a tier without a gate keeps the flags as well (the commit follows the diff step at once)", () => {
      const cfg = failMode((c) => { c.workflows.hybrid.reviews.standard = []; });
      assert.deepEqual(finalized(world(TODO_DIFF), { cfg, plan: PLAN1 }).run.flags, [kept(0, 1, 0, TODO_LINES, false)]);
    });
    test("a diff without a flag keeps nothing", () => assert.deepEqual(finalized().run.flags, []));
    test("the lines are flagLines of the diff's flags: the review block without its header (≤ 4 KiB)", () => {
      const diff = TODO_DIFF + SKIP_DIFF;
      const flags = diffFlags(diff, defaultConfig().review, OWNER);
      const run = finalized(world(diff), { plan: PLAN1 }).run;
      assert.deepEqual(run.flags[0].lines, flagLines(flags));
      assert.deepEqual(flagLines(flags), flagsBlock(flags).split("\n").slice(1));
    });
  });

  describe("a test path that only the slice names (no marker matches it: M6.20 review L1)", () => {
    const NIX = slice("alpha", { files: ["src/alpha.ts"], tests: ["checks/alpha.nix"] });
    const PLAN_NIX: TddPlan = { slices: [NIX], suiteCheck: null };
    const NIX_DIFF = modified("checks/alpha.nix", "@@ -1,3 +1,2 @@", [" {", "-  assert x == 1;", " }"]);
    const NIX_FLAG = "- checks/alpha.nix:2: removed_assertion: assert x == 1;";
    const nixWorld = world(NIX_DIFF, ["src/alpha.ts", "checks/alpha.nix"]);

    test('"fail": a removed assertion in it is test_tamper (the machine asks diffFlags with the slice)', () => {
      const { result } = drive(nixWorld, { cfg: failMode(), plan: PLAN_NIX });
      assert.equal(result.message, MESSAGE("test tamper: checks/alpha.nix:2: removed_assertion"));
    });

    test('"flag": the block is in every gate prompt and the evidence counts it', () => {
      const { effects, result } = finalized(nixWorld, { plan: PLAN_NIX });
      assert.equal(result.message, "finalize stub");
      for (const label of ["pre_review:alpha:0:1", "final_review:alpha:0:1"]) assert.ok(agentOf(effects, label).prompt.split("\n").includes(NIX_FLAG), label);
      for (const label of ["review:pre_review:alpha:0", "review:final_review:alpha:0"]) {
        assert.deepEqual(evidenceContent(effects, label).flags.counts, { hygiene: 0, removed_assertion: 1, skip_added: 0, test_deleted: 0 }, label);
      }
    });
  });

  describe('review.tamper = "flag" (the default)', () => {
    test("a tamper flag fails nothing: the gates run and every gate prompt carries the block", () => {
      const { effects, result } = finalized(world(REMOVED_DIFF), { plan: PLAN1 });
      assert.equal(result.message, "finalize stub");
      const chunked = chunkDiff(REMOVED_DIFF, defaultConfig().review, OWNER, "implemented");
      const ex = extras([AC1], { flags: [REMOVED] });
      assert.equal(agentOf(effects, "pre_review:alpha:0:1").prompt, reviewPrompt(PRE, chunked, 1, ex));
      assert.equal(agentOf(effects, "final_review:alpha:0:1").prompt, reviewPrompt(FINAL, chunked, 1, ex));
      assert.ok(agentOf(effects, "final_review:alpha:0:1").prompt.split("\n").includes("- test/alpha.test.ts:2: removed_assertion: assert.equal(a, 1);"));
    });

    test("the block lists a hygiene flag as file:line: marker: text, and the three tamper kinds each under their own heading", () => {
      const diff = TODO_DIFF + SKIP_DIFF + deleted("test/old.test.ts");
      const { effects } = finalized(world(diff, ["src/alpha.ts", "test/alpha.test.ts", "test/old.test.ts"]), { plan: PLAN1 });
      const lines = agentOf(effects, "pre_review:alpha:0:1").prompt.split("\n");
      for (const want of [
        "hygiene (1):", "- src/alpha.ts:2: TODO: // TODO later",
        "skip_added (1):", '- test/alpha.test.ts:2: skip_added: it.skip("later", () => {});',
        "test_deleted (1):", "- test/old.test.ts:1: test_deleted: test/old.test.ts",
      ]) assert.ok(lines.includes(want), want);
    });

    test("a diff with no flag has no block", () => {
      const { effects } = finalized();
      for (const e of effects) if (e.kind === "agent") assert.equal(e.prompt.includes("Flags of the staged diff"), false, e.label);
    });

    test("the implement prompts carry no flag", () => {
      const { effects } = finalized(world(TODO_DIFF + REMOVED_DIFF), { plan: PLAN1 });
      for (const t of [0, 1]) assert.equal(agentOf(effects, "implement:alpha:0", t).prompt.includes("Flags of the staged diff"), false);
    });

    test("every chunk of every gate carries the block, and the gate has the one evidence", () => {
      const cfg = defaultConfig();
      cfg.review.chunkLines = 5;
      const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
      const added = ["diff --git a/src/alpha.ts b/src/alpha.ts", "new file mode 100644", "index 0000000..1111111", "--- /dev/null", "+++ b/src/alpha.ts", "@@ -0,0 +1,4 @@", "+const a = 1;", "+// TODO later", "+const b = 2;", "+const c = 3;"].join("\n") + "\n";
      const diff = added + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3);
      const a: Answers = { ...happy(), status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")), diff: () => shell(0, staged(diff)) };
      const { effects, trace } = finalized(a, { cfg, plan: { slices: [wide], suiteCheck: null } });
      const chunked = chunkDiff(diff, cfg.review, wide, "implemented");
      assert.equal(chunked.chunks.length, 2);
      for (const [gate, name] of [[PRE, "pre_review"], [FINAL, "final_review"]] as const) {
        for (const k of [1, 2]) assert.equal(agentOf(effects, `${name}:alpha:0:${k}`).prompt, reviewPrompt(gate, chunked, k, extras([AC1], { flags: [TODO] })));
      }
      assert.equal(trace.filter((t) => t.startsWith("evidence")).length, 2);
    });

    test("the gate's evidence holds the exact counts and the listed flags, hygiene first, then the tamper kinds in diff order", () => {
      const diff = TODO_DIFF + REMOVED_DIFF + SKIP_DIFF.replace("@@ -1,2 +1,3 @@", "@@ -9,2 +9,3 @@");
      const { effects } = finalized(world(diff), { plan: PLAN1 });
      const expected = {
        counts: { hygiene: 1, removed_assertion: 1, skip_added: 1, test_deleted: 0 },
        listed: [TODO, REMOVED, { ...SKIP, line: 10 }],
      };
      for (const label of ["review:pre_review:alpha:0", "review:final_review:alpha:0"]) assert.deepEqual(evidenceContent(effects, label).flags, expected, label);
    });

    test("the evidence lists at most 20 flags per kind and counts them all", () => {
      const lines = Array.from({ length: 25 }, (_, i) => `+// TODO n${i + 1}`);
      const diff = modified("src/alpha.ts", "@@ -1,1 +1,26 @@", [" const a = 1;", ...lines]);
      const { effects } = finalized(world(diff), { plan: PLAN1 });
      const flags = evidenceContent(effects, "review:pre_review:alpha:0").flags;
      assert.deepEqual(flags.counts, { hygiene: 25, removed_assertion: 0, skip_added: 0, test_deleted: 0 });
      assert.deepEqual(flags.listed, Array.from({ length: 20 }, (_, i) => ({ file: "src/alpha.ts", line: i + 2, kind: "hygiene", marker: "TODO", text: `// TODO n${i + 1}` })));
      const prompt = agentOf(effects, "pre_review:alpha:0:1").prompt;
      assert.ok(prompt.split("\n").includes("… and 5 more"));
    });

    test("a blocked gate's evidence holds the flags too", () => {
      const a: Answers = { ...world(REMOVED_DIFF), review: (g) => (g === "pre_review" ? ok(blocker("bad")) : ok(PASS)) };
      const { effects, result } = drive(a, { plan: PLAN1 });
      assert.match(result.message, /pre_review_blocked/);
      assert.deepEqual(evidenceContent(effects, "review:pre_review:alpha:0").flags.counts, { hygiene: 0, removed_assertion: 1, skip_added: 0, test_deleted: 0 });
    });
  });
});

describe("generated diffs: the machine finds the flags the diff was built from (AC20; M6.20)", () => {
  /** mulberry32 */
  const prng = (seed: number) => {
    let s = seed >>> 0;
    return (): number => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const BASE = ['import x from "x";', "assert.equal(a, 1);", "const k = 2;", "assert.equal(b, 2);", "export {};"];
  const SRC = ["const a = 1;", "const b = 2;", "export {};"];
  /** One file's diff, with the flags it was built to hold (the line numbers are the ones of the edit, worked out here). */
  type Built = { path: string; diff: string; status: string; flags: Flag[] };

  function srcFile(path: string, r: () => number, n: number): Built {
    const hygiene = r() < 0.5;
    const head = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
    if (!hygiene) return { path, status: ` M ${path}`, flags: [], diff: `${head}@@ -1,3 +1,3 @@\n-${SRC[0]}\n+const a = 9;\n ${SRC[1]}\n ${SRC[2]}\n` };
    const after = 1 + Math.floor(r() * 3);
    const marker = (["TODO", "FIXME", "XXX"] as const)[Math.floor(r() * 3)];
    const text = `// ${marker} g${n}`;
    const body = [...SRC.slice(0, after).map((l) => ` ${l}`), `+${text}`, ...SRC.slice(after).map((l) => ` ${l}`)];
    return { path, status: ` M ${path}`, flags: [{ file: path, line: after + 1, kind: "hygiene", marker, text }], diff: `${head}@@ -1,3 +1,4 @@\n${body.join("\n")}\n` };
  }

  function testFile(path: string, r: () => number): Built {
    const head = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
    const pick = Math.floor(r() * 4);
    if (pick === 0) { // no tamper: an ordinary change of a line that is no assertion
      const body = BASE.map((l, i) => (i === 2 ? "-const k = 2;\n+const k = 3;" : ` ${l}`));
      return { path, status: ` M ${path}`, flags: [], diff: `${head}@@ -1,5 +1,5 @@\n${body.join("\n")}\n` };
    }
    if (pick === 1) { // an assertion removed (old line 2 or 4)
      const line = r() < 0.5 ? 2 : 4;
      const body = BASE.map((l, i) => (i + 1 === line ? `-${l}` : ` ${l}`));
      return { path, status: ` M ${path}`, flags: [{ file: path, line, kind: "removed_assertion", marker: null, text: BASE[line - 1] }], diff: `${head}@@ -1,5 +1,4 @@\n${body.join("\n")}\n` };
    }
    if (pick === 2) { // a skip added after old line `after`: new line after + 1
      const after = 1 + Math.floor(r() * 5);
      const text = 'it.skip("s", () => {});';
      const body = [...BASE.slice(0, after).map((l) => ` ${l}`), `+${text}`, ...BASE.slice(after).map((l) => ` ${l}`)];
      return { path, status: ` M ${path}`, flags: [{ file: path, line: after + 1, kind: "skip_added", marker: null, text }], diff: `${head}@@ -1,5 +1,6 @@\n${body.join("\n")}\n` };
    }
    const gone = `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1,5 +0,0 @@\n${BASE.map((l) => `-${l}`).join("\n")}\n`;
    return { path, status: ` D ${path}`, flags: [{ file: path, line: 1, kind: "test_deleted", marker: null, text: path }], diff: gone };
  }

  const KINDS = ["hygiene", "removed_assertion", "skip_added", "test_deleted"] as const;
  const caseOf = (seed: number) => {
    const r = prng(seed);
    const srcs = Array.from({ length: 1 + Math.floor(r() * 2) }, (_, i) => srcFile(`src/s${i}.ts`, r, i));
    const tests = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => testFile(`test/t${i}.test.ts`, r));
    const files = [...srcs, ...tests];
    const flags = files.flatMap((f) => f.flags);
    return {
      slice: slice("alpha", { files: srcs.map((f) => f.path), tests: tests.map((f) => f.path) }),
      diff: files.map((f) => f.diff).join(""),
      status: files.map((f) => f.status),
      flags,
      tamper: flags.filter((f) => f.kind !== "hygiene"),
    };
  };
  const drive1 = (c: ReturnType<typeof caseOf>, tamper: "flag" | "fail") => {
    const cfg = defaultConfig();
    cfg.review.tamper = tamper;
    const a: Answers = { ...happy(), status: () => shell(0, porcelain(...c.status)), diff: () => shell(0, staged(c.diff)) };
    return drive(a, { cfg, plan: { slices: [c.slice], suiteCheck: null } });
  };
  const SEEDS = Array.from({ length: 120 }, (_, i) => 1000 + i);

  test('"fail": a tamper flag fails the attempt with the first one in diff order, else the gates run', () => {
    let failed = 0;
    let passed = 0;
    for (const seed of SEEDS) {
      const c = caseOf(seed);
      const d = drive1(c, "fail");
      if (c.tamper.length > 0) {
        failed++;
        const t = c.tamper[0];
        assert.equal(d.result.message, `slice alpha: attempt 0 failed with test_tamper; the ladder ends here\ntest tamper: ${t.file}:${t.line}: ${t.kind}`, `seed ${seed}`);
        assert.equal(d.trace.some((x) => /^agent (pre_review|final_review)/.test(x)), false, `seed ${seed}`);
      } else {
        passed++;
        assert.equal(d.result.message, "finalize stub", `seed ${seed}: ${d.result.message}`);
      }
    }
    assert.ok(failed >= 30 && passed >= 5, `the generator covers both: ${failed} failing, ${passed} passing`);
  });

  test('"flag": the gates always run, and the evidence holds the counts and the flags the diff was built from', () => {
    for (const seed of SEEDS) {
      const c = caseOf(seed);
      const d = drive1(c, "flag");
      assert.equal(d.result.message, "finalize stub", `seed ${seed}: ${d.result.message}`);
      const e = d.effects.find((x) => x.kind === "evidence" && x.label === "review:pre_review:alpha:0");
      if (e === undefined || e.kind !== "evidence") throw new Error(`seed ${seed}: no evidence`);
      const flags = JSON.parse(e.content).flags;
      assert.deepEqual(flags.counts, Object.fromEntries(KINDS.map((k) => [k, c.flags.filter((f) => f.kind === k).length])), `seed ${seed}`);
      assert.deepEqual(flags.listed, KINDS.flatMap((k) => c.flags.filter((f) => f.kind === k)), `seed ${seed}`);
    }
  });
});

// The slices phase (spec §3 rows 5 and 6, R3 to R5, §5.4, §5.5, §9, §15; plan M1.12): one attempt per
// slice. The machine is scripted as in machine-plan.test.ts: a responder answers every effect in the
// shapes the adapter will give (spec §14.3) and the tests read the effect sequence, the result and the
// facts the next phase is started with. A stand-in phase hands over an opened plan, and a stand-in
// `finalize` records what it is started with; one integration test runs the real plan phase into the
// slices phase. The expected traces are written by hand; the production builders (prompts, commands,
// chunking) serve only as wiring oracles for the text of one effect.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { checkCmd, gitCmd, readCmd, userCheckCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { implValue } from "../src/core/decode.ts";
import { PHASES, createMachine } from "../src/core/machine.ts";
import { phasePlan } from "../src/core/phase-plan.ts";
import { parseStatus, phaseSlices } from "../src/core/phase-slices.ts";
import { implementPrompt, reviewPrompt } from "../src/core/prompts.ts";
import { chunkDiff } from "../src/core/review-chunks.ts";
import { finish, handOver, initialFacts, openedPlan } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Design, Effect, EffectResult, Review, ReviewGate, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig as fullConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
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
  acceptance: ["--context a.md b.md copies both"],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW = { path: `${LAUNCH_DIR}/overview.md`, text: "# A --context flag\n" };

const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, ...over,
});
const ALPHA = slice("alpha");
const BETA = slice("beta");
const PLAN: TddPlan = { slices: [ALPHA, BETA], suiteCheck: "npm test" };
const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
/** The id a slice's commit has, 40 hex digits: the first letter's code, repeated. */
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);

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
  diff: (id) => shell(0, diffOf(id)),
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
        case "partial": return shell(0);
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
  createMachine({ design: stubPlan(facts), slices: phaseSlices, finalize: recordingFinalize(seen) });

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

const DIFF_CMD = "git add -A && git diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv";

describe("the phase", () => {
  test("the default machine has the slices phase, which plan hands over to and which hands over to finalize", () => {
    assert.equal(PHASES.slices, phaseSlices);
    assert.equal(phasePlan.next, "slices");
    assert.equal(phaseSlices.next, "finalize");
  });

  test("it starts with the phase effect, named slices, outside every scope", () => {
    const adv = createMachine({ design: stubPlan(opened()), slices: phaseSlices }).start(INPUT, defaultConfig());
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
      { id: "alpha", commit: shaOf("alpha"), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high" },
      { id: "beta", commit: shaOf("beta"), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high" },
    ]);
    assert.equal(openedPlan(run)?.plan, PLAN);
  });

  test("a plan of one slice has no merge", () => {
    const plan: TddPlan = { slices: [ALPHA], suiteCheck: null };
    const { trace } = finalized(happy(), { plan });
    assert.deepEqual(trace.filter((t) => t.includes("merge")), []);
    assert.equal(trace.includes("shell suite:alpha:0 @slice-alpha"), false);
  });

  test("a machine without a finalize phase fails the run with the machine's message after the last slice", () => {
    const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices });
    const cfg = defaultConfig();
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) adv = m.advance(adv.state, respond(happy(), adv.effect, turns), cfg);
    assert.equal(adv.result.status, "failed");
    assert.equal(adv.result.message, "phase finalize (after slices) is not part of this machine");
    assert.equal(adv.result.slices.length, 2);
  });
});

describe("stacking (spec §9)", () => {
  test("slice k > 1 starts with git merge --ff-only of slice k-1's branch, in its own scope, before any agent", () => {
    const { effects } = finalized();
    assert.deepEqual(effects.find((e) => e.kind === "shell" && e.label === "merge:beta:0"), {
      kind: "shell", label: "merge:beta:0", worktree: "slice-beta",
      cmd: "git merge --ff-only 'pi-extensible-workflows/r1/slice-alpha'", timeoutMs: 120000,
    });
    assert.deepEqual(shellOf(effects, "merge:beta:0"), { kind: "shell", label: "merge:beta:0", worktree: "slice-beta", ...gitCmd("git merge --ff-only 'pi-extensible-workflows/r1/slice-alpha'") });
  });

  test("the first slice has no merge: its red turn follows the phase effect", () => {
    assert.deepEqual(finalized().trace.slice(0, 2), ["phase slices", "agent implement:alpha:0 @slice-alpha"]);
  });

  test("the branch is quoted, never run as a shell fragment of ours", () => {
    const facts = opened();
    const worktrees = facts.worktrees!.map((w) => (w.id === "alpha" ? { ...w, branch: "it's; rm -rf /" } : w));
    const head: Answers["head"] = (id, base) => shell(0, headOut(`refs/heads/${id === "alpha" ? "it's; rm -rf /" : branchOf(id)}`, base));
    const { effects } = finalized({ ...happy(), head }, { facts: { worktrees } });
    assert.equal(shellOf(effects, "merge:beta:0").cmd, "git merge --ff-only 'it'\\''s; rm -rf /'");
  });

  test("three slices stack on the one before each", () => {
    const plan: TddPlan = { slices: [ALPHA, BETA, slice("gamma")], suiteCheck: null };
    const { effects } = finalized(happy(), { plan });
    assert.equal(shellOf(effects, "merge:beta:0").cmd, `git merge --ff-only '${branchOf("alpha")}'`);
    assert.equal(shellOf(effects, "merge:gamma:0").cmd, `git merge --ff-only '${branchOf("beta")}'`);
  });

  test("a merge that exits non-zero fails the run, naming both slices and git's stderr: no implementer runs", () => {
    const { result, trace } = drive({ ...happy(), merge: () => shell(1, "", "fatal: Not possible to fast-forward, aborting.\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "merge of slice alpha into slice beta exited 1: fatal: Not possible to fast-forward, aborting.");
    assert.equal(trace.at(-2), "shell merge:beta:0 @slice-beta");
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
      prompt: implementPrompt(INPUT, DESIGN, ALPHA, "red", "npm test"),
      schema: "impl",
      worktree: "slice-alpha",
      session: "alpha-a0",
      retries: 0,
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
    assert.equal(green.prompt, implementPrompt(INPUT, DESIGN, ALPHA, "green", "npm test"));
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
    const critical = finalized(happy(), { plan, tier: "critical" });
    assert.equal(agentOf(critical.effects, "implement:alpha:0").model, "sdlc-hybrid-implementCloud");
    assert.equal(critical.run.slices[0].finalModel, "cloud/mid:medium");
    const plain = finalized(happy(), { plan: { slices: [ALPHA], suiteCheck: null }, tier: "critical" });
    assert.equal(agentOf(plain.effects, "implement:alpha:0").model, "sdlc-hybrid-implement");
  });

  test("a suiteCheck is named in the green prompt only", () => {
    const { effects } = finalized(happy(), { plan: { slices: [ALPHA], suiteCheck: "make all" } });
    assert.equal(agentOf(effects, "implement:alpha:0", 0).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "red", "make all"));
    assert.equal(agentOf(effects, "implement:alpha:0", 1).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "green", "make all"));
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
    const stray = "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\na/first.ts\nz/last.ts";
    assert.equal(outside(porcelain("?? src/alpha.ts", "?? z/last.ts", "?? a/first.ts")), stray);
    assert.equal(outside(porcelain(" A src/alpha.ts", " A z/last.ts", " A a/first.ts")), stray, "the same message for ` A`");
    assert.equal(outside(porcelain(" A src/alpha.ts", "?? z/last.ts", " A a/first.ts", " A z/last.ts")), stray, "mixed, once each");
    assert.equal(outside(porcelain(" A src/alpha.ts", " D scratch.txt")), "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\nscratch.txt", "a marked file that is gone again is still a changed path");
  });

  test("a path outside files ∪ tests is out_of_scope; the detail lists every such path once, sorted", () => {
    const status = porcelain("?? src/alpha.ts", "?? z/last.ts", "?? a/first.ts", "?? z/last.ts");
    const { result, trace } = drive({ ...happy(), status: () => shell(0, status) });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\na/first.ts\nz/last.ts");
    assert.deepEqual(trace, upTo(["phase slices", ...ALPHA_TRACE], "shell status:alpha:0 @slice-alpha"));
  });

  test("another slice's file is outside the scope", () => {
    const { result } = drive({ ...happy(), status: () => shell(0, porcelain("?? src/alpha.ts", "?? src/beta.ts")) });
    assert.match(result.message, /^slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\nsrc\/beta\.ts$/);
  });

  test("a staged rename out of the scope is caught by the path it came from", () => {
    const { result } = drive({ ...happy(), status: () => shell(0, "R  src/alpha.ts\u0000docs/old.md\u0000") });
    assert.match(result.message, /^slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\ndocs\/old\.md$/);
  });

  test("a path with blanks that the plan lists passes (no quoting)", () => {
    const spaced = slice("alpha", { files: ["src/a b.ts"] });
    const plan: TddPlan = { slices: [spaced], suiteCheck: null };
    const diff = fileDiff("src/a b.ts", 3) + fileDiff("test/alpha.test.ts", 3);
    const { result } = drive({ ...happy(), status: () => shell(0, porcelain("?? src/a b.ts", "?? test/alpha.test.ts")), diff: () => shell(0, diff) }, { plan });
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
    const { result, trace } = drive({ ...happy(), diff: () => shell(0, stray) });
    assert.equal(result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\na/first.ts\ncoverage/lcov.info");
    assert.equal(trace.at(-2), "shell diff:alpha:0 @slice-alpha");
    assert.equal(trace.some((t) => t.includes("review")), false);
  });

  test("a deletion or a rename out of the scope is caught by either of its paths", () => {
    const deleted = "diff --git a/docs/old.md b/docs/old.md\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/docs/old.md\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x\n";
    const renamed = "diff --git a/src/alpha.ts b/lib/alpha.ts\nsimilarity index 100%\nrename from src/alpha.ts\nrename to lib/alpha.ts\n";
    assert.match(drive({ ...happy(), diff: () => shell(0, diffOf("alpha") + deleted) }).result.message, /out_of_scope; the ladder ends here\ndocs\/old\.md$/);
    assert.match(drive({ ...happy(), diff: () => shell(0, diffOf("alpha") + renamed) }).result.message, /out_of_scope; the ladder ends here\nlib\/alpha\.ts$/);
  });

  test("the slice's own files and tests, however they changed, pass", () => {
    const modify = "diff --git a/src/alpha.ts b/src/alpha.ts\nindex 1111111..2222222 100644\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
    assert.equal(drive({ ...happy(), diff: () => shell(0, modify + fileDiff("test/alpha.test.ts", 2)) }, { plan: { slices: [ALPHA], suiteCheck: null } }).result.message, "finalize stub");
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
      diff: () => shell(0, fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3)),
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
      const { result, trace } = drive({ ...happy(), diff: () => shell(0, text) });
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

  test("the measured implLines are the non-test +/- lines of the whole diff", () => {
    const { run } = finalized({ ...happy(), diff: (id) => shell(0, diffOf(id, 7)) });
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
      prompt: reviewPrompt(PRE, chunked, 1), schema: "review", worktree: "slice-alpha", session: null, retries: 1,
    });
    assert.deepEqual(agentOf(effects, "final_review:alpha:0:1"), {
      kind: "agent", label: "final_review:alpha:0:1", step: "final_review", model: "sdlc-hybrid-finalReview-standard",
      prompt: reviewPrompt(FINAL, chunked, 1), schema: "review", worktree: "slice-alpha", session: null, retries: 1,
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
      diff: () => shell(0, wideDiff),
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
      assert.equal(agentOf(effects, "pre_review:alpha:0:2").prompt, reviewPrompt(PRE, chunked, 2));
      assert.equal(agentOf(effects, "final_review:alpha:0:1").prompt, reviewPrompt(FINAL, chunked, 1));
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
        diff: () => shell(0, fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3)),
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

describe("the commit (spec §3 R3 (e), §5.5)", () => {
  test("an unsigned commit of the index as it was reviewed (no second git add -A), with the slice's goal, bounded like a check, in the slice's scope", () => {
    const { effects } = finalized();
    assert.deepEqual(shellOf(effects, "commit:alpha:0"), {
      kind: "shell", label: "commit:alpha:0", worktree: "slice-alpha",
      ...checkCmd("git -c commit.gpgsign=false commit -q -m 'sdlc(context-flag/alpha): Do alpha'", 900000),
    });
  });

  test("the message is one line, quoted: a goal with newlines, quotes and shell syntax is a message, not a command", () => {
    const wild = slice("alpha", { goal: "Fix 'it'\n$(rm -rf /)  now;" });
    const { effects } = finalized(happy(), { plan: { slices: [wild], suiteCheck: null } });
    assert.deepEqual(shellOf(effects, "commit:alpha:0"), {
      kind: "shell", label: "commit:alpha:0", worktree: "slice-alpha",
      ...checkCmd("git -c commit.gpgsign=false commit -q -m 'sdlc(context-flag/alpha): Fix '\\''it'\\'' $(rm -rf /) now;'", 900000),
    });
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
    assert.deepEqual(run.slices, [{ id: "one", commit: shaOf("one"), implLines: 3, audited: true, attempts: 1, finalModel: "local/fast:high" }]);
  });
});

describe("an attempt that fails with no rung left ends its slice (the ladder itself: machine-escalation.test.ts)", () => {
  test("status human_stop: the accepted slices stay in the result, the worktrees are listed, usage is read last", () => {
    const { result, trace } = drive({ ...happy(), check: (id) => (id === "beta" ? shell(1, "red\n") : shell(0)) });
    assert.equal(result.status, "human_stop");
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
    assert.equal(trace.at(-2), "shell partial:beta:0 @-");
    assert.equal(result.message, "slice beta: attempt 0 failed with check_failed; the ladder ends here\nred");
    assert.deepEqual(result.slices, [{ id: "alpha", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3 }]);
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
  const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, finalize: recordingFinalize([]) });
  const facts: RunFacts = { ...initialFacts(INPUT), ...opened() } as RunFacts;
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
  const w = { index: 0, a: 0, rung: 0, red: false, rungs: ["sdlc-hybrid-implement"], history: [] };
  const report = { claimedPassed: true, summary: "s" };
  const bad: [string, unknown][] = [
    ["an unknown step", { step: "bogus" }],
    ["null", null],
    ["a string", "slices"],
    ["no step", {}],
    ["an inherited key as the step", { step: "toString" }],
    ["a red step without its attempt", { step: "red" }],
    ["an attempt with a negative index", { step: "red", w: { ...w, index: -1 } }],
    ["an attempt whose rung is past its rungs", { step: "red", w: { ...w, rung: 1 } }],
    ["an attempt with rungs that are no strings", { step: "red", w: { ...w, rungs: [1] } }],
    ["an attempt whose history does not match its number", { step: "red", w: { ...w, a: 1 } }],
    ["an attempt whose history holds a failure of no kind", { step: "red", w: { ...w, a: 1, history: [{ rung: 0, failure: { kind: "nope", sig: "x" } }] } }],
    ["an attempt without its red flag", { step: "red", w: { index: 0, a: 0, rung: 0, rungs: ["sdlc-hybrid-implement"], history: [] } }],
    ["an attempt whose red flag is no boolean", { step: "red", w: { ...w, red: 1 } }],
    ["a head step without a report", { step: "head", w }],
    ["an uncommit step without a report", { step: "uncommit", w }],
    ["an evidence step without its content", { step: "evidence", w, report, diff: "", implLines: 0, gate: 0, reviews: [] }],
    ["an evidence step with reviews of no shape", { step: "evidence", w, report, diff: "", implLines: 0, gate: 0, reviews: [1], content: "{}" }],
    ["a review step without its chunk total", { step: "review", w, report, diff: "", implLines: 0, gate: 0, chunk: 1, reviews: [] }],
    ["a review step past its chunk total", { step: "review", w, report, diff: "", implLines: 0, gate: 0, chunk: 2, total: 1, reviews: [] }],
    ["a status step without a report", { step: "status", w }],
    ["a status step with a report of no shape", { step: "status", w, report: { claimedPassed: 1, summary: "s" } }],
    ["a diff step without a report", { step: "diff", w }],
    ["a review step without its diff", { step: "review", w, report, implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [] }],
    ["a review step with a chunk below 1", { step: "review", w, report, diff: "", implLines: 0, gate: 0, chunk: 0, total: 1, reviews: [] }],
    ["a review step with reviews of no shape", { step: "review", w, report, diff: "", implLines: 0, gate: 0, chunk: 1, total: 1, reviews: [3] }],
    ["a commit step without its implLines", { step: "commit", w, audited: false }],
    ["a commit step without its audited flag", { step: "commit", w, implLines: 1 }],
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
    for (const sub of [{ step: "merge", w }, { step: "red", w }, { step: "commit_id", w, implLines: 1, audited: false }]) {
      const result = settle({ phase: "slices", run: { ...facts, plan: null }, sub });
      assert.equal(result.status, "failed", sub.step);
      assert.match(result.message, /^slices phase: the state has no opened plan/, sub.step);
    }
  });

  test("a step past the plan's slices fails", () => {
    const result = settle({ phase: "slices", run: facts, sub: { step: "red", w: { ...w, index: 5 } } }, ok(report));
    assert.equal(result.status, "failed");
    assert.match(result.message, /^slices phase: the state has no slice #6/);
  });

  test("a state without an opened plan at the first step fails", () => {
    const result = settle({ phase: "slices", run: initialFacts(INPUT), sub: { step: "phase" } });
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
  test("implValue copies the report's two fields and nothing else", () => {
    assert.deepEqual(implValue({ claimedPassed: true, summary: "done", extra: 1 }), { claimedPassed: true, summary: "done" });
  });

  test("implValue gives null for anything of the wrong shape", () => {
    for (const bad of [null, "x", [], {}, { claimedPassed: "true", summary: "s" }, { claimedPassed: true }, { claimedPassed: true, summary: 3 }]) {
      assert.equal(implValue(bad), null, JSON.stringify(bad));
    }
  });
});

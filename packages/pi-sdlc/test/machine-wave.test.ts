// T machine-wave (Package 2B-2, amendments C1 to C11): the slices phase builds independent slices in the branches of a wave and
// lands them through the merge queue. The real slices and adjust phase run between a stand-in for what precedes them (an opened
// plan) and one for finalize (it records what it is started with); the branches of a `runWave` run as the wave runner runs them
// (`support/wave-sim.ts`), interleaved by a seed, and the simulated repository knows what the integration branch holds. The
// expected orders, labels, facts and messages are written by hand from the amendments.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SdlcConfig } from "../src/core/config.ts";
import { createMachine } from "../src/core/machine.ts";
import type { Machine } from "../src/core/machine.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { phaseSlices } from "../src/core/phase-slices.ts";
import { resetCmd } from "../src/core/slice-wave.ts";
import { finish, handOver } from "../src/core/state.ts";
import type { Phase, RunFacts } from "../src/core/state.ts";
import type { Effect, EffectResult, Question, Ruling, SdlcResult, Slice, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import * as sim from "./support/sim.ts";
import type { Policy, Script, Trace } from "./support/sim.ts";
import { USAGE } from "./support/usage-fixture.ts";
import { IntegrationRepo } from "./support/wave-sim.ts";

const { HEAD, LAUNCH_DIR, branchOf, err, ok, shell, slice } = sim;
const INTEGRATION_BRANCH = "pi-extensible-workflows/r1/integration";
const PARTIAL = "sdlc/context-flag-partial";
/** The commit the simulated world gives the slice. */
const commitOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);

// ---- the harness ----

const planOf = (slices: Slice[], suiteCheck: string | null = "npm test"): TddPlan => ({ slices, suiteCheck });
const after = (id: string, ...dependsOn: string[]): Slice => slice(id, { dependsOn });
const TWO = planOf([slice("alpha"), slice("beta")]);
const THREE = planOf([slice("alpha"), slice("beta"), slice("gamma")]);

/** One rung after the first and none to retry on: a failed attempt ends its slice. */
const oneRung = (): SdlcConfig => {
  const cfg = defaultConfig();
  for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = ["sdlc-hybrid-fix1"];
  cfg.workflows.hybrid.localRetryCap = 1;
  return cfg;
};
const withGuardian = (g: Partial<SdlcConfig["workflows"]["hybrid"]["guardian"]>, cfg: SdlcConfig = defaultConfig()): SdlcConfig => {
  Object.assign(cfg.workflows.hybrid.guardian, g);
  return cfg;
};

const DESIGN = sim.designOf("standard");
const opened = (plan: TddPlan): Partial<RunFacts> => ({
  launchHead: HEAD, launchDir: LAUNCH_DIR, overview: { path: `${LAUNCH_DIR}overview.md`, text: "# A --context flag\n" }, design: DESIGN,
  tier: "standard", plan, baseline: "green",
  worktrees: plan.slices.map((s) => ({ id: s.id, name: `slice-${s.id}`, path: `/runs/r1/slice-${s.id}`, branch: branchOf(s.id) })),
});

/** The slices phase between two stand-ins; the worktrees of the plan are opened by the first, so that the branches find them. */
function machineOf(facts: Partial<RunFacts>, seen: RunFacts[]): Machine {
  const worktrees = [...(facts.worktrees ?? [])];
  const at = (run: RunFacts, sub: number) => ({ phase: "design" as const, run, sub });
  const next = (run: RunFacts, i: number): ReturnType<Phase["start"]> =>
    i < worktrees.length ? { state: at(run, i), effect: { kind: "openWorktree", worktree: worktrees[i].name }, result: null } : handOver(at({ ...run, ...facts }, i));
  const before: Phase<number> = { next: "slices", start: (run) => next(run, 0), advance: (state) => next(state.run, state.sub + 1) };
  const finalize: Phase = {
    next: null,
    start(run) {
      seen.push(run);
      const done = finish({ phase: "finalize", run, sub: null }, "completed", "finalize stub");
      return { ...done, result: { ...done.result, usage: USAGE } };
    },
    advance: (state) => finish(state, "failed", "the finalize stub is never advanced"),
  };
  return createMachine({ design: before as Phase, slices: phaseSlices, adjust: phaseAdjust, finalize });
}

interface Options {
  cfg?: SdlcConfig;
  facts?: Partial<RunFacts>;
  policy?: Policy;
  /** Which interleaving of the branches. */
  seed?: number;
  /** Sends every state through JSON (a cold resume at every step). */
  copy?: boolean;
}
interface Driven {
  t: Trace;
  /** The machine's own effects from `phase slices` on. */
  trace: string[];
  result: SdlcResult;
  run: RunFacts;
  repo: IntegrationRepo;
  finalized: boolean;
}

function drive(plan: TddPlan, script: Script = {}, o: Options = {}): Driven {
  const facts = { ...opened(plan), ...o.facts };
  const seen: RunFacts[] = [];
  const repo = new IntegrationRepo(HEAD);
  const happy = sim.happyWorld({ plan, design: DESIGN }, new Map(), repo);
  const rng = new sim.Rng(o.seed ?? 1);
  const t = sim.runMachine({ input: sim.baseInput({ startContext: [] }), cfg: o.cfg ?? defaultConfig(), design: DESIGN, plan }, (e, key, nth) => {
    if (Object.hasOwn(script, key)) {
      const a = script[key];
      return typeof a === "function" ? a(nth) : a;
    }
    return o.policy?.(e, key, nth) ?? (e.kind === "runWave" ? undefined : happy(e));
  }, o.copy, machineOf(facts, seen), (n) => rng.int(0, n - 1));
  const from = t.effects.findIndex((e) => e.kind === "phase" && e.name === "slices");
  return { t, trace: t.effects.slice(from).map(tag), result: t.result, run: t.run, repo, finalized: seen.length === 1 };
}

/** An effect as one line: its label or name, and the scope it runs in when that is not the one its label names. */
function tag(e: Effect): string {
  switch (e.kind) {
    case "agent":
    case "shell": return `${e.label}${e.worktree === null ? "" : ` @${e.worktree}`}`;
    case "runWave": return `wave ${e.waveIndex}: ${e.branches.map((b) => b.id).join(" ")}`;
    default: return sim.keyOf(e);
  }
}
/** The ids of each wave that was dispatched, in order. */
const wavesOf = (d: Driven): string[] => d.trace.filter((x) => x.startsWith("wave ")).map((x) => x.replace(/^wave (\d+): /, "$1 "));
/** The effects of the branch of `id` in the `nth` wave, in the order it asked for them. */
const innerOf = (d: Driven, nth: number, id: string): Effect[] => (d.t.steps.filter((s) => s.effect.kind === "runWave")[nth]?.inner ?? []).filter((s) => s.branch === id).map((s) => s.effect);
const labels = (d: Driven, nth: number, id: string): string[] => innerOf(d, nth, id).map((e) => tag(e).replace(` @slice-${id}`, ""));
const merging = (id: string, a = 0, suite = true): string[] =>
  ["tree", "commit", "check", ...(suite ? ["suite"] : []), "clean", "ref", "attach"].map((x) => `merge-${x}:${id}:${a} @integration`);
const OPEN = ["phase slices", "open integration", "slice-head:@integration:0 @integration"];
const idsOf = (xs: readonly { id: string }[]): string[] => xs.map((x) => x.id);

const NEWEST = (a: number): string[] => [`head:X:${a}`, `status:X:${a}`, `check:X:${a}`, `suite:X:${a}`, `diff:X:${a}`, `pre_review:X:${a}:1`, `evidence review:pre_review:X:${a}`, `final_review:X:${a}:1`, `evidence review:final_review:X:${a}`, `commit:X:${a}`, `commit-id:X:${a}`];
const named = (id: string, xs: string[]): string[] => xs.map((x) => x.replaceAll(":X:", `:${id}:`));
/** A branch whose every turn goes well: from `start:`, red first. */
const freshBranch = (id: string, a = 0): string[] => named(id, [`start:X:${a}`, `implement:X:${a}`, `red-check:X:${a}`, `implement:X:${a}`, ...NEWEST(a)]);

const Q = (id: string, over: Partial<Question> = {}): Question => ({ id, blocking: true, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "the default", ...over });
const asks = (...questions: Question[]): EffectResult => ok({ claimedPassed: false, summary: "asking before going on", questions });
const WORKED = ok({ claimedPassed: false, summary: "did the work" });
/** A worker that asks the first time and works from then on. */
const askingFirst = (...questions: Question[]) => (nth: number): EffectResult => (nth === 0 ? asks(...questions) : WORKED);
const ruled = (over: (qid: string) => Partial<Ruling>): Policy => (e) =>
  e.kind === "agent" && e.step === "guardian" && e.schema !== "queueRuling" ? { ok: true, value: { rulings: sim.askedIds(e.prompt).map((id) => sim.s1Ruling(id, over(id))) }, contextTokens: 1000 } : undefined;
const FAIL = shell(1, "FAIL: assertion\n");

/** What must not depend on how the branches interleave: every effect with its answer, a branch's in its own order, the facts and the result. */
function settled({ t }: Driven): unknown {
  const steps = t.steps.map(({ effect, result, inner }) => [
    effect.kind === "runWave" ? [effect.waveIndex, effect.branches.map((b) => [b.id, b.worktree, b.priority])] : effect,
    result,
    [...(inner ?? [])].sort((a, b) => (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0)),
  ]);
  return JSON.parse(JSON.stringify({ steps, result: t.result, run: t.run }));
}

// ---- the schedule ----

describe("the schedule: what is built inline, what in a wave", () => {
  test("two independent slices: the integration worktree opened first, one wave, landed one after the other", () => {
    const d = drive(TWO);
    assert.deepEqual(d.trace, [...OPEN, "wave 0: alpha beta", ...merging("alpha"), ...merging("beta"), "phase adjust"].slice(0, d.trace.length));
    assert.equal(d.finalized, true);
    for (const id of ["alpha", "beta"]) assert.deepEqual(labels(d, 0, id), freshBranch(id));
    assert.deepEqual(idsOf(d.run.slices), ["alpha", "beta"]);
    assert.deepEqual(d.run.slices.map((s) => [s.commit, s.attempts, s.checks.map((c) => c.scope)]), [
      [commitOf("alpha"), 1, ["slice_gate", "post_merge"]], [commitOf("beta"), 1, ["slice_gate", "post_merge"]],
    ]);
    assert.deepEqual(d.run.integration, { worktree: { id: "@integration", name: "integration", path: "/runs/r1/integration", branch: INTEGRATION_BRANCH }, commit: d.repo.tip });
    assert.equal(d.run.waves, 1);
    assert.deepEqual(d.repo.ancestry().filter((c) => [commitOf("alpha"), commitOf("beta")].includes(c)), [commitOf("beta"), commitOf("alpha")]);
  });

  test("each branch starts from the integration's commit with the guarded reset, its sessions name the wave, its priority is the slice's size", () => {
    const plan = planOf([slice("alpha", { estImplLines: 80 }), slice("beta", { estImplLines: 7 })]);
    const d = drive(plan);
    const wave = d.t.effects.find((e) => e.kind === "runWave");
    assert.deepEqual(wave?.kind === "runWave" && wave.branches.map((b) => [b.id, b.worktree, b.priority]), [["alpha", "slice-alpha", 80], ["beta", "slice-beta", 7]]);
    assert.deepEqual(innerOf(d, 0, "beta")[0], { kind: "shell", label: "start:beta:0", worktree: "slice-beta", ...resetCmd(branchOf("beta"), HEAD) });
    assert.deepEqual(innerOf(d, 0, "beta").flatMap((e) => (e.kind === "agent" && e.session !== null ? [e.session] : [])), ["beta-a0w0", "beta-a0w0"]);
  });

  test("a slice before the wave runs inline and is synced into the integration; the waves after the first wide one are waves, also of one slice", () => {
    const plan = planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "alpha"), after("delta", "beta", "gamma")]);
    const d = drive(plan);
    const at = d.trace.indexOf("sync:alpha:0 @integration");
    assert.equal(d.trace[at - 1], "commit-id:alpha:0 @slice-alpha");
    assert.deepEqual(d.trace.slice(at, d.trace.indexOf("phase adjust") === -1 ? undefined : d.trace.indexOf("phase adjust")), [
      "sync:alpha:0 @integration", "wave 0: beta gamma", ...merging("beta"), ...merging("gamma"), "wave 1: delta", ...merging("delta"),
    ]);
    const sync = d.t.effects.find((e) => e.kind === "shell" && e.label === "sync:alpha:0");
    assert.deepEqual(sync, { kind: "shell", label: "sync:alpha:0", worktree: "integration", ...resetCmd(INTEGRATION_BRANCH, commitOf("alpha")) });
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.checks.length]), [["alpha", 1], ["beta", 2], ["gamma", 2], ["delta", 2]]);
    const start = innerOf(d, 0, "beta")[0];
    assert.ok(start.kind === "shell" && start.cmd === resetCmd(branchOf("beta"), commitOf("alpha")).cmd);
    assert.ok(d.run.slices.every((s) => d.repo.holds(s.commit)));
  });

  test("two slices inline before a wave: each merges the one before it, both are synced", () => {
    const d = drive(planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "beta"), after("delta", "beta")]));
    const outside = d.trace.filter((x) => /^(sync|merge):|^wave/.test(x));
    assert.deepEqual(outside, ["sync:alpha:0 @integration", "merge:beta:0 @slice-beta", "sync:beta:0 @integration", "wave 0: delta gamma"]);
  });

  test("the plan's order is not the order of the ids: the waves go by the dependencies, the result by the plan", () => {
    const d = drive(planOf([after("alpha", "gamma"), slice("delta"), slice("gamma")]));
    assert.deepEqual(wavesOf(d), ["0 delta gamma", "1 alpha"]);
    assert.deepEqual(idsOf(d.run.slices), ["delta", "gamma", "alpha"]);
    assert.deepEqual(idsOf(d.result.slices), ["alpha", "delta", "gamma"]);
  });

  test("slices that all depend on one another: no integration worktree, no wave, no sync", () => {
    const d = drive(planOf([slice("alpha"), after("beta", "alpha")]));
    assert.equal(d.finalized, true);
    assert.equal(d.run.integration, null);
    assert.equal(d.run.waves, 0);
    assert.equal(d.trace.some((x) => /integration|^wave|^sync|^start/.test(x)), false);
  });

  test("a width-1 schedule runs in the waves' order, which need not be the plan's", () => {
    const d = drive(planOf([after("alpha", "beta"), slice("beta")]));
    assert.deepEqual(d.trace.filter((x) => /^(merge|commit):/.test(x)), ["commit:beta:0 @slice-beta", "merge:alpha:0 @slice-alpha", "commit:alpha:0 @slice-alpha"]);
    assert.deepEqual(idsOf(d.result.slices), ["alpha", "beta"]);
  });

  test("a plan that does not pack fails the run before any slice work", () => {
    const d = drive(planOf([after("alpha", "beta"), after("beta", "alpha")]));
    assert.deepEqual(d.trace, ["phase slices", "usage"]);
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /^slices phase: the plan has no schedule: .*(alpha|beta)/s);
  });

  test("the suite check is the second gate after a merge, only when the plan has one", () => {
    const d = drive(planOf(TWO.slices, null));
    assert.deepEqual(d.trace.slice(4, 4 + 12), [...merging("alpha", 0, false), ...merging("beta", 0, false)]);
  });
});

describe("the integration worktree is opened early (C1)", () => {
  const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
  const cases: [string, Script, RegExp, boolean][] = [
    ["pew refuses to open it", { "open integration": err("WORKTREE_FAILED", "the tree is dirty") }, /^openWorktree integration: WORKTREE_FAILED: the tree is dirty$/, false],
    ["an open that answers no worktree", { "open integration": ok({ path: 1 }) }, /^openWorktree integration: unexpected result \(a worktree \{path, branch\}\)$/, false],
    ["its HEAD is not the launch HEAD", { "slice-head:@integration:0": shell(0, `${MOVED}\n`) }, new RegExp(`^the checkout changed during the run: integration opened at ${MOVED}, the run started at ${HEAD}$`), true],
    ["its HEAD cannot be read", { "slice-head:@integration:0": shell(128, "", "fatal: no\n") }, /^HEAD of integration: git rev-parse HEAD exited 128: fatal: no$/, true],
    ["the effect that reads its HEAD fails", { "slice-head:@integration:0": err("SHELL_FAILED", "spawn") }, /^HEAD of integration: SHELL_FAILED: spawn$/, true],
  ];
  for (const [name, script, message, listed] of cases) {
    test(`${name}: the run fails before any slice work, and names the worktree once it is open`, () => {
      const d = drive(TWO, script);
      assert.equal(d.result.status, "failed");
      assert.match(d.result.message, message);
      assert.equal(d.trace.some((x) => /implement|^wave/.test(x)), false);
      assert.equal(d.result.worktrees.some((w) => w.name === "integration"), listed);
      assert.equal(d.result.partialBranch, null);
    });
  }
});

describe("an inline slice is brought to the integration worktree (C2)", () => {
  const plan = planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "alpha")]);
  const cases: [string, EffectResult, RegExp][] = [
    ["it is not on its branch", shell(3, "", "the checkout is not on x: nothing was changed\n"), /^the integration worktree at slice alpha: the checkout is not on x: nothing was changed$/],
    ["git fails", shell(128, "", "fatal: no\n"), /^the integration worktree at slice alpha exited 128: fatal: no$/],
    ["the effect fails", err("SHELL_FAILED", "spawn"), /^the integration worktree at slice alpha: SHELL_FAILED: spawn$/],
    ["an answer of another shape", ok(1), /^the integration worktree at slice alpha: unexpected result \(a shell result\)$/],
  ];
  for (const [name, answer, message] of cases) {
    test(`${name}: the run fails, no wave starts, the slice stays accepted`, () => {
      const d = drive(plan, { "sync:alpha:0": answer });
      assert.equal(d.result.status, "failed");
      assert.match(d.result.message, message);
      assert.deepEqual(wavesOf(d), []);
      assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
      assert.equal(d.run.integration?.commit, HEAD);
    });
  }

  test("a slice that stops inline, after a synced one: the partial branch starts from the integration's commit", () => {
    const d = drive(planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "beta"), after("delta", "beta")]), { "check:beta:0": FAIL }, { cfg: oneRung() });
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.partialBranch, PARTIAL);
    const partial = d.t.effects.find((e) => e.kind === "shell" && e.label === "partial:beta:0");
    assert.ok(partial?.kind === "shell" && partial.cmd.includes(`git branch '${PARTIAL}' '${commitOf("alpha")}'`), JSON.stringify(partial));
  });
});

// ---- the ends of the branches ----

type End = "accepted" | "asked" | "stopped" | "failed";
const ENDS: readonly End[] = ["accepted", "asked", "stopped", "failed"];
/** What makes the branch of `id` end so, with one rung. */
const ending = (id: string, end: End): Script => {
  switch (end) {
    case "accepted": return {};
    case "asked": return { [`implement:${id}:0`]: askingFirst(Q("unit")) };
    case "stopped": return { [`check:${id}:0`]: FAIL };
    case "failed": return { [`status:${id}:0`]: err("SHELL_FAILED", `no status of ${id}`) };
  }
};
const partialOf = (d: Driven): string | null => {
  const e = d.t.effects.find((x) => x.kind === "shell" && x.label.startsWith("partial:"));
  return e?.kind === "shell" ? `${e.label} ${e.cmd.split("; ").at(-1) ?? ""}` : null;
};

describe("every end of a branch beside every other (C9, C10)", () => {
  for (const [i, a] of ENDS.entries()) {
    for (const b of ENDS.slice(i)) {
      test(`alpha ${a}, beta ${b}`, () => {
        const d = drive(TWO, { ...ending("alpha", a), ...ending("beta", b) }, { cfg: oneRung() });
        const both = [a, b];
        const status = both.includes("failed") ? "failed" : both.includes("stopped") ? "human_stop" : "completed";
        assert.equal(d.result.status, status, d.result.message);
        const ids = ["alpha", "beta"].filter((_, k) => both[k] === "accepted" || (status === "completed" && both[k] === "asked"));
        assert.deepEqual(idsOf(d.result.slices), ids);
        assert.ok(ids.every((id) => d.repo.holds(commitOf(id))));
        assert.equal(d.run.integration?.commit, d.repo.tip);
        assert.equal(d.finalized, status === "completed");
        // a question is asked only of a run that goes on, and is in the ledger either way
        const asked = both.filter((x) => x === "asked").length;
        assert.equal(d.run.ledger.length, asked);
        assert.ok(d.run.ledger.every((e) => (e.ruling !== null) === (status === "completed")));
        assert.equal(d.trace.filter((x) => x.startsWith("guardian:")).length, status === "completed" ? asked : 0);
        assert.deepEqual(wavesOf(d), ["0 alpha beta", ...(status === "completed" && asked > 0 ? [`1 ${["alpha", "beta"].filter((_, k) => both[k] === "asked").join(" ")}`] : [])]);
        if (status === "completed") return;
        assert.equal(d.result.partialBranch, ids.length > 0 ? PARTIAL : null);
        assert.equal(partialOf(d) === null, ids.length === 0);
        if (ids.length > 0) assert.ok(partialOf(d)?.endsWith(`git branch '${PARTIAL}' '${d.repo.tip}'`), String(partialOf(d)));
        if (both.includes("failed")) assert.match(d.result.message, new RegExp(`no status of ${a === "failed" ? "alpha" : "beta"}`));
        if (both.includes("stopped")) assert.match(d.result.message, new RegExp(`slice ${a === "stopped" ? "alpha" : "beta"}: attempt 0 failed with check_failed`));
        assert.deepEqual(d.result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "integration"]);
      });
    }
  }

  test("the failure of the run comes first in the message, the slices' stops after it, each on its line", () => {
    const d = drive(THREE, { ...ending("alpha", "stopped"), ...ending("beta", "failed"), ...ending("gamma", "stopped") }, { cfg: oneRung() });
    const lines = d.result.message.split("\n");
    assert.match(lines[0], /slice beta.*no status of beta|no status of beta/);
    assert.deepEqual(lines.slice(1).map((l) => /^also: slice (\w+): attempt 0/.exec(l)?.[1]), ["alpha", "gamma"]);
  });

  test("many stops: the message names the first ones and counts the rest, within the result's share", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `s${String.fromCharCode(97 + i)}`);
    const cfg = oneRung();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 10, cloud: 10 });
    const loud = shell(1, `FAIL ${"é".repeat(3000)}\n`);
    const d = drive(planOf(ids.map((id) => slice(id))), Object.fromEntries(ids.map((id) => [`check:${id}:0`, loud])), { cfg });
    assert.equal(d.result.status, "human_stop");
    assert.match(d.result.message, /\nand 11 more$/);
    assert.ok(Buffer.byteLength(d.result.message) <= 6144, String(Buffer.byteLength(d.result.message)));
  });

  test("a slice's stop is labelled with it and the attempt that failed; the partial branch holds the sibling that landed", () => {
    const d = drive(TWO, ending("beta", "stopped"), { cfg: oneRung() });
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
    assert.deepEqual(d.trace.slice(d.trace.indexOf("wave 0: alpha beta") + 1), [...merging("alpha"), "partial:beta:0", "usage"]);
  });

  test("git refuses the partial branch: the same status, a warning", () => {
    for (const [end, status] of [["stopped", "human_stop"], ["failed", "failed"]] as const) {
      const d = drive(TWO, { ...ending("beta", end), "partial:beta:0": shell(128, "", "fatal: exists\n") }, { cfg: oneRung() });
      assert.equal(d.result.status, status);
      assert.equal(d.result.partialBranch, null);
      assert.match(d.result.warnings.join(), /partial branch sdlc\/context-flag-partial was not created: git branch exited 128: fatal: exists/);
    }
  });

  test("the effect that makes the partial branch fails: failed, and the reason of the run's end is still told", () => {
    const d = drive(TWO, { ...ending("beta", "failed"), "partial:beta:0": err("SHELL_FAILED", "spawn") }, { cfg: oneRung() });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /^.*no status of beta.*\npartial branch of slice beta: SHELL_FAILED: spawn$/s);
  });

  const wholes: [string, EffectResult, RegExp][] = [
    ["the wave does not run", err("INVALID_WAVE", "no branches"), /^wave 0: INVALID_WAVE: no branches$/],
    ["an answer of another wave", ok({ waveIndex: 7, outcomes: [] }), /^wave 0: unexpected result \(the ends of its branches\)$/],
    ["an answer without a branch", ok({ waveIndex: 0, outcomes: [] }), /^wave 0: unexpected result \(the ends of its branches\)$/],
  ];
  for (const [name, answer, message] of wholes) {
    test(`${name}: the run fails; without an accepted slice it leaves no partial branch`, () => {
      const d = drive(TWO, { "runWave 0": answer });
      assert.equal(d.result.status, "failed");
      assert.match(d.result.message, message);
      assert.equal(partialOf(d), null);
    });
  }
  test("a later wave does not run: failed, the partial branch holds what has landed, labelled with the last slice that did", () => {
    const d = drive(planOf([...TWO.slices, after("gamma", "alpha", "beta")]), { "runWave 1": err("INVALID_WAVE", "no") });
    assert.equal(d.result.status, "failed");
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
    assert.deepEqual(idsOf(d.result.slices), ["alpha", "beta"]);
  });

  test("a branch that the wave runner itself fails is a failure of the run, with the runner's words", () => {
    const d = drive(TWO, {
      "runWave 0": ok({ waveIndex: 0, outcomes: ["alpha", "beta"].map((id) => ({ id, status: "failed", code: "WORKTREE_FAILED", message: `no ${id}`, payload: null, worktree: null })) }),
    });
    assert.deepEqual(d.result.message.split("\n"), ["slice alpha: WORKTREE_FAILED: no alpha", "also: slice beta: WORKTREE_FAILED: no beta"]);
  });
});

// ---- questions ----

describe("questions of a wave (C9, F4, F5)", () => {
  test("two branches ask: the ids go by the slices, the consults run one after the other outside every scope, both slices resume in the next wave", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(Q("unit")), "implement:beta:0": askingFirst(Q("name"), Q("aside", { blocking: false })) });
    const asked = d.run.ledger.map((e) => [e.qid, e.ref, e.sources[0].sliceId].join(" "));
    assert.deepEqual(asked.sort(), ["q1 unit alpha", "q2 name beta", "q3 aside beta"]);
    const from = d.trace.indexOf("wave 0: alpha beta") + 1;
    assert.deepEqual(d.trace.slice(from, d.trace.indexOf("merge-tree:alpha:0 @integration")), [
      "guardian:-:1", "write launch", "evidence guardian:1", "guardian:-:1", "write launch", "evidence guardian:2", "wave 1: alpha beta",
    ]);
    assert.deepEqual(labels(d, 0, "alpha"), ["start:alpha:0", "implement:alpha:0"]);
    assert.deepEqual(labels(d, 1, "alpha"), named("alpha", ["carry:X:0", "apply:X:0", "implement:X:0", "red-check:X:0", "implement:X:0", ...NEWEST(0)]));
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 1]]);
  });

  test("the resumed turn: a fresh session of the new wave, the turn's own prompt, then each question's text with its answer", () => {
    const d = drive(TWO, { "implement:beta:0": askingFirst(Q("name", { question: "Which name\ndoes the flag get?" }), Q("unit")) }, {
      policy: ruled((qid) => ({ answer: `Answer to ${qid}.` })),
    });
    const [first] = innerOf(d, 0, "beta").filter((e) => e.kind === "agent");
    const [again] = innerOf(d, 1, "beta").filter((e) => e.kind === "agent");
    assert.ok(first.kind === "agent" && again.kind === "agent");
    assert.equal(again.session, "beta-a0w1");
    const [head, tail] = first.prompt.split("Slice (JSON, from the approved plan): ");
    assert.ok(again.prompt.startsWith(`${head}Decisions in force`));
    assert.equal(again.prompt.slice(again.prompt.indexOf("Slice (JSON, from the approved plan): ")), `Slice (JSON, from the approved plan): ${tail}${[
      "", "An earlier session of this turn asked, and was answered:",
      "- Which name does the flag get?", "  Answer: Answer to q1.", "- What about unit?", "  Answer: Answer to q2.",
      "The tree holds that session's unfinished work, on the current base: go on from it and answer in the same format.", "",
    ].join("\n")}`);
  });

  test("a slice that lands beside one that asks: the asking one resumes on the merge", () => {
    const d = drive(TWO, { "implement:beta:0": askingFirst(Q("name")) });
    const landed = d.trace.indexOf("merge-attach:alpha:0 @integration");
    assert.ok(landed > d.trace.indexOf("guardian:-:1") && d.trace.indexOf("wave 1: beta") > landed);
    const [, apply] = innerOf(d, 1, "beta");
    const merge = [...d.repo.parents].find(([, p]) => p[1] === commitOf("alpha"))?.[0];
    assert.ok(apply.kind === "shell" && merge !== undefined && apply.cmd.includes(`'${merge}'`));
  });

  test("two rounds of one turn over three waves: the second resume tells both answers", () => {
    const script: Script = { "implement:beta:0": (nth) => (nth === 0 ? asks(Q("name")) : nth === 1 ? asks(Q("unit")) : WORKED) };
    const d = drive(TWO, script);
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 beta", "2 beta"]);
    const last = innerOf(d, 2, "beta").find((e) => e.kind === "agent");
    assert.ok(last?.kind === "agent");
    assert.ok(last.prompt.includes("What about name?") && last.prompt.includes("Keep your default for q1.") && last.prompt.includes("What about unit?") && last.prompt.includes("Keep your default for q2."));
    assert.equal(last.session, "beta-a0w2");
    assert.equal(d.result.status, "completed");
    assert.equal(d.run.slices.find((s) => s.id === "beta")?.attempts, 1);
  });

  test("a green turn that asked is resumed with the red check's output; its red is not made again", () => {
    const d = drive(TWO, { "implement:beta:0": (nth) => (nth === 1 ? asks(Q("name")) : WORKED), "red-check:beta:0": shell(1, "FAIL: the red output\n") });
    const inner = labels(d, 1, "beta");
    assert.deepEqual(inner, named("beta", ["carry:X:0", "apply:X:0", "implement:X:0", ...NEWEST(0)]));
    const turn = innerOf(d, 1, "beta")[2];
    assert.ok(turn.kind === "agent" && turn.prompt.includes("FAIL: the red output") && turn.prompt.includes("What about name?"));
  });

  test("the round cap: the branch ends the turn itself and names the worker's own ids; its open questions enter the ledger, no consult is asked for them", () => {
    const always = (): EffectResult => asks(Q("name"));
    const d = drive(TWO, { "implement:beta:0": always }, { cfg: withGuardian({ maxRoundsPerTurn: 1 }) });
    assert.deepEqual(wavesOf(d).slice(0, 2), ["0 alpha beta", "1 beta"]);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.ref, e.decision]), [["q1", "name", "answered"], ["q2", "name", "unassessed"]]);
    assert.equal(d.trace.filter((x) => x.startsWith("guardian:")).length, 1);
    // the second asking ended attempt 0: the next one is red first on a reset tree, in the same wave
    assert.ok(labels(d, 1, "beta").includes("implement:beta:1"));
    assert.equal(d.result.status, "completed");
  });

  test("guardian off: no question is asked or kept, one warning", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.guardian.enable = false;
    const d = drive(TWO, { "implement:alpha:0": askingFirst(Q("a")), "implement:beta:0": askingFirst(Q("b")) }, { cfg });
    assert.deepEqual(wavesOf(d), ["0 alpha beta"]);
    assert.deepEqual([d.run.ledger.length, d.run.questions], [0, 0]);
    assert.equal(d.run.warnings.filter((w) => w.startsWith("guardian off: ")).length, 1);
    assert.match(d.run.warnings.join(), /a \(alpha, attempt 0\)/);
  });

  test("what a gate asks and what its evidence says reach the run, in the slices' order", () => {
    const review = ok({ verdict: "pass", findings: [], questions: [Q("later", { blocking: false, question: "Rename it later?" })] });
    const d = drive(TWO, { "pre_review:beta:0:1": review, "final_review:alpha:0:1": ok({ verdict: "pass", findings: [], questions: [Q("doc", { blocking: false, question: "Document it?" })] }) });
    const seen = d.run.ledger.map((e) => [e.qid, e.ref, e.sources[0].sliceId, e.sources[0].gate]);
    assert.deepEqual(seen, [["q1", "doc", "alpha", "final_review"], ["q2", "later", "beta", "pre_review"]]);
    assert.deepEqual(d.run.evidence.map((e) => e.label).filter((l) => l.startsWith("review:")), [
      "review:pre_review:alpha:0", "review:final_review:alpha:0", "review:pre_review:beta:0", "review:final_review:beta:0",
    ]);
  });

  test("questions raised in the step that stops or fails a slice reach the ledger, inline and in a wave", () => {
    const passing = { ...Q("aside", { blocking: false }) };
    const blocks = ok({ verdict: "fail", findings: [{ severity: "blocker", file: "src/beta.ts", message: "a missing await" }], questions: [passing] });
    const oneGate = oneRung();
    for (const tier of ["low", "standard", "critical"] as const) oneGate.workflows.hybrid.reviews[tier] = oneGate.workflows.hybrid.reviews[tier].slice(0, 1);
    const worded = ok({ claimedPassed: false, summary: "did the work", questions: [passing] });
    const cases: [string, Script, string][] = [
      ["a red turn's, before its check fails the run", { "implement:beta:0": worded, "red-check:beta:0": err("SHELL_FAILED", "spawn") }, "failed"],
      ["a gate's that blocks", { "pre_review:beta:0:1": blocks }, "human_stop"],
      ["a gate's, whose evidence fails", { "pre_review:beta:0:1": blocks, "evidence review:pre_review:beta:0": err("EVIDENCE_FAILED", "disk") }, "failed"],
    ];
    for (const [name, script, status] of cases) {
      for (const plan of [planOf([slice("alpha"), after("beta", "alpha")]), TWO]) {
        const d = drive(plan, script, { cfg: oneGate });
        assert.equal(d.result.status, status, name);
        assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.ref, e.sources[0].sliceId]), [["q1", "aside", "beta"]], name);
      }
    }
  });

  test("a consult that reaches the limit stops the run: its sibling lands, the later question is entered unassessed", () => {
    const d = drive(THREE, { "implement:alpha:0": askingFirst(Q("a")), "implement:gamma:0": askingFirst(Q("c")) }, { cfg: withGuardian({ maxConsults: 0 }) });
    assert.equal(d.result.status, "human_stop");
    assert.match(d.result.message, /^guardian consult limit 0 reached/);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision]), [["q1", "unassessed"], ["q2", "unassessed"]]);
    assert.deepEqual(idsOf(d.result.slices), ["beta"]);
    assert.equal(partialOf(d), `partial:alpha:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
    assert.equal(d.trace.some((x) => x.startsWith("guardian:")), false);
  });

  test("the owner's No to the first question: no later consult, the sibling lands, human_stop with the partial branch", () => {
    const d = drive(THREE, { "implement:alpha:0": askingFirst(Q("a")), "implement:beta:0": askingFirst(Q("b")), "checkpoint sdlc-shift-q1": ok({ approved: false, viewWarning: null }) }, {
      policy: ruled(() => ({ shiftTier: 3, flags: { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false } })),
    });
    assert.equal(d.result.status, "human_stop");
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision]), [["q1", "rejected"], ["q2", "unassessed"]]);
    assert.equal(d.trace.filter((x) => x.startsWith("guardian:")).length, 1);
    assert.deepEqual(idsOf(d.result.slices), ["gamma"]);
    assert.equal(d.result.partialBranch, PARTIAL);
  });

  test("the ledger cannot be written after the first consult: the run fails, what is finished lands", () => {
    const d = drive(THREE, { "implement:alpha:0": askingFirst(Q("a")), "implement:beta:0": askingFirst(Q("b")), "write launch": (nth) => (nth === 0 ? err("WRITE_FAILED", "disk full") : ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`, `${LAUNCH_DIR}ledger.md`] })) });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /disk full/);
    assert.deepEqual(d.run.ledger.map((e) => e.qid), ["q1", "q2"]);
    assert.deepEqual(idsOf(d.result.slices), ["gamma"]);
    assert.equal(d.result.partialBranch, PARTIAL);
  });
});

// ---- the scope a ruling extends ----

const adding = (qids: Record<string, string[]>): Policy => ruled((qid) =>
  qids[qid] === undefined ? {} : { shiftTier: 2, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: true }, addPaths: qids[qid].map((path) => ({ path, role: "file" as const })) });

describe("a ruling extends the scope of a slice (C4, C9)", () => {
  const scope = (id: string): Question => Q(id, { kind: "scope" });

  test("the added path is a finished sibling's: that one does not land, begins again as its next attempt, and waits until the other has landed", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/beta.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha", "2 beta"]);
    assert.deepEqual(d.run.plan?.slices[0].files, ["src/alpha.ts", "src/beta.ts"]);
    assert.deepEqual(labels(d, 2, "beta"), freshBranch("beta", 1));
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 2]]);
    assert.equal(d.trace.filter((x) => x.startsWith("merge-tree:")).join(), "merge-tree:alpha:0 @integration,merge-tree:beta:1 @integration");
  });

  test("the added path is nobody's: the sibling lands", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/new.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha"]);
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["beta", 1], ["alpha", 1]]);
    const resumed = innerOf(d, 1, "alpha").find((e) => e.kind === "agent");
    assert.ok(resumed?.kind === "agent" && resumed.prompt.includes("src/new.ts"));
  });

  test("two resumed slices whose rulings gave them one path never share a batch: the first by id goes first", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")), "implement:beta:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/new.ts"], q2: ["src/new.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha", "2 beta"]);
    assert.equal(d.result.status, "completed");
  });

  test("the second consult reads the plan as the first ruling extended it", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")), "implement:beta:0": askingFirst(Q("b")) }, { policy: adding({ q1: ["src/new.ts"] }) });
    const sends = d.t.effects.filter((e) => e.kind === "agent" && e.step === "guardian");
    assert.equal(sends.length, 2);
    assert.deepEqual(d.run.plan?.slices.map((s) => s.files.length), [2, 1]);
  });

  test("paths that the file bound keeps out are told to the resumed turn", () => {
    const cfg = defaultConfig();
    cfg.slices.maxFiles = 1;
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")) }, { cfg, policy: adding({ q1: ["src/new.ts"] }) });
    const resumed = innerOf(d, 1, "alpha").find((e) => e.kind === "agent");
    assert.ok(resumed?.kind === "agent" && resumed.prompt.includes("Not added to the slice's scope (slices.maxFiles): src/new.ts. Do not edit them; proceed without them."), resumed?.kind === "agent" ? resumed.prompt.slice(-600) : "none");
  });
});

// ---- what the merge queue sends back ----

const CONFLICT = shell(1, `${"3e9e".repeat(10)}\u0000src/shared.ts\u0000\u0000`);

describe("a slice that does not land (C5, C6)", () => {
  test("a merge conflict: it begins again on the tip, the next attempt, the same rung, no failure in its history", () => {
    const d = drive(TWO, { "merge-tree:beta:0": CONFLICT });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 beta"]);
    assert.deepEqual(labels(d, 1, "beta"), freshBranch("beta", 1));
    const again = innerOf(d, 1, "beta").find((e) => e.kind === "agent");
    const first = innerOf(d, 0, "beta").find((e) => e.kind === "agent");
    assert.ok(again?.kind === "agent" && first?.kind === "agent" && again.model === first.model && again.session === "beta-a1w1");
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 2]]);
    const start = innerOf(d, 1, "beta")[0];
    assert.ok(start.kind === "shell" && start.cmd.includes(`'${[...d.repo.parents.keys()][0]}'`));
  });

  test("the merged tree fails its check: the work is carried to the tip and fixed on the next rung, with what the gate said", () => {
    const d = drive(TWO, { "merge-check:beta:0": shell(1, "FAIL: only with alpha\n") });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 beta"]);
    assert.deepEqual(labels(d, 1, "beta"), named("beta", ["carry:X:1", "apply:X:1", "fix-diff:X:1", "fix:X:1", ...NEWEST(1).filter((x) => !x.includes("pre_review"))]));
    const fix = innerOf(d, 1, "beta").find((e) => e.kind === "agent" && e.step === "fix");
    assert.ok(fix?.kind === "agent");
    assert.deepEqual([fix.model, fix.session], ["sdlc-hybrid-fix2", "beta-f1w1"], "a regression asks for the first rung in the cloud");
    assert.ok(fix.prompt.includes("the slice's check failed after the merge with the accepted slices:") && fix.prompt.includes("FAIL: only with alpha"));
    const carry = innerOf(d, 1, "beta")[0];
    assert.equal(carry.kind === "shell" && /-p '([0-9a-f]{40})'/.exec(carry.cmd)?.[1], HEAD, "the work stands on the commit its attempt started from");
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts, s.checks.map((c) => c.status)]), [["alpha", 1, ["PASS", "PASS"]], ["beta", 2, ["PASS", "PASS"]]]);
  });

  test("the suite fails on the merged tree: the slice is reworked too, and the integration branch never held that merge", () => {
    const d = drive(TWO, { "merge-suite:beta:0": FAIL });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 beta"]);
    assert.equal(d.repo.tips.length, 2);
    assert.equal(d.result.status, "completed");
  });

  test("a rework that the ladder does not allow ends the run: human_stop, the sibling in the partial branch", () => {
    const d = drive(TWO, { "merge-check:beta:0": FAIL }, { cfg: oneRung() });
    assert.equal(d.result.status, "human_stop");
    assert.match(d.result.message, /^slice beta: attempt 0 failed with regression; the ladder ends here\nthe slice's check failed after the merge/);
    assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
  });

  test("a carry that conflicts with the tip: the slice begins again in the same branch", () => {
    const d = drive(TWO, { "implement:beta:0": askingFirst(Q("name")), "apply:beta:0": shell(4) });
    assert.deepEqual(labels(d, 1, "beta"), named("beta", ["carry:X:0", "apply:X:0", ...freshBranch("X", 1).slice(1)]));
    assert.equal(d.run.slices.find((s) => s.id === "beta")?.attempts, 2);
  });

  test("evicted again and again: every wave has new sessions and every merge its own labels", () => {
    const d = drive(THREE, {
      "merge-tree:beta:0": CONFLICT, "merge-check:beta:1": FAIL, "merge-suite:gamma:0": FAIL, "merge-tree:gamma:1": CONFLICT, "implement:gamma:2": askingFirst(Q("late")),
    });
    assert.equal(d.result.status, "completed", d.result.message);
    const once = (xs: string[]): void => assert.deepEqual(xs.filter((x, i) => xs.indexOf(x) !== i), []);
    once(d.trace.filter((x) => x.startsWith("merge-")));
    const perWave = d.t.steps.flatMap((s) => [...new Set((s.inner ?? []).flatMap((x) => (x.effect.kind === "agent" && x.effect.session !== null ? [x.effect.session] : [])))]);
    once(perWave);
    assert.deepEqual([...idsOf(d.run.slices)].sort(), ["alpha", "beta", "gamma"]);
    for (const id of ["alpha", "beta", "gamma"]) assert.equal(d.repo.ancestry().filter((c) => c === commitOf(id)).length, 1);
  });
});

describe("the infrastructure of the queue fails (C10)", () => {
  test("before the first landing: failed, no slice, no partial branch, no next wave; what was finished is named", () => {
    const d = drive(TWO, { "merge-commit:alpha:0": shell(128, "", "fatal: no space\n") });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /^merge commit of slice alpha: exited 128: fatal: no space\nfinished, not landed: alpha, beta \(see their worktrees\)$/);
    assert.deepEqual([d.result.slices.length, d.result.partialBranch], [0, null]);
    assert.deepEqual(wavesOf(d), ["0 alpha beta"]);
  });

  test("after a landing: failed, the partial branch holds the slice that landed", () => {
    const d = drive(TWO, { "merge-ref:beta:0": shell(128, "", "fatal: cannot lock ref\n") });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /cannot lock ref/);
    assert.match(d.result.message, /\nfinished, not landed: beta \(see its worktree\)$/);
    assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
    assert.equal(partialOf(d), `partial:alpha:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
    assert.equal(d.run.integration?.commit, d.repo.tip);
  });

  test("the re-attach fails after the branch has moved: the slice has landed", () => {
    const d = drive(TWO, { "merge-attach:alpha:0": shell(1, "", "fatal: no\n") });
    assert.equal(d.result.status, "failed");
    assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
    assert.equal(d.run.integration?.commit, d.repo.tip);
    assert.equal(d.result.partialBranch, PARTIAL);
  });

  test("beside a slice that stopped: the infrastructure comes first, the status is failed", () => {
    const d = drive(TWO, { "check:alpha:0": FAIL, "merge-commit:beta:0": shell(128, "", "fatal: no space\n") }, { cfg: oneRung() });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /^merge commit of slice beta: .*\nalso: slice alpha: attempt 0 failed with check_failed/s);
  });
});

describe("the batches of a wave (C4)", () => {
  test("a wave wider than both lanes is dispatched in batches; each starts from the tip the one before it left", () => {
    const cfg = defaultConfig();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 1, cloud: 1 });
    const d = drive(planOf(["delta", "beta", "alpha", "gamma", "eps"].map((id) => slice(id))), {}, { cfg });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 delta eps", "2 gamma"]);
    const starts = [0, 1, 2].map((n) => d.t.steps.filter((s) => s.effect.kind === "runWave")[n].inner?.find((s) => s.effect.kind === "shell" && s.effect.label.startsWith("start:"))?.effect);
    assert.equal(new Set(starts.map((e) => (e?.kind === "shell" ? /--hard '([0-9a-f]{40})'/.exec(e.cmd)?.[1] : null))).size, 3);
    assert.equal(d.run.waves, 3);
  });

  test("the resumed go before the reworked, those before the slices not begun", () => {
    const cfg = defaultConfig();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 1, cloud: 1 });
    const d = drive(planOf(["alpha", "beta", "gamma"].map((id) => slice(id))), { "merge-check:alpha:0": FAIL, "implement:beta:0": askingFirst(Q("b")) }, { cfg });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha beta", "2 gamma"]);
  });

  test("the next wave of the plan waits until every slice of this one has landed", () => {
    const d = drive(planOf([slice("alpha"), slice("beta"), after("gamma", "alpha")]), { "implement:beta:0": askingFirst(Q("b")) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 beta", "2 gamma"]);
  });
});

// ---- the adjustment slice ----

/** The queue consult asks for an adjustment slice of these files. */
const adjusting = (files: string[] = ["src/omega.ts"]): Policy => (e) => {
  if (e.kind === "agent" && e.schema === "queueRuling") return sim.queueRulingAnswer(e.prompt, () => "adjustment");
  if (e.kind === "agent" && e.label === "plan:-:adj") return ok({ slices: [slice("omega", { files, covers: ["AC-1"] })], suiteCheck: "npm test" });
  return undefined;
};
const ASIDE = ok({ claimedPassed: false, summary: "did the work", questions: [Q("aside", { blocking: false })] });
const sidelong = (id: string): Script => ({ [`implement:${id}:0`]: (nth) => (nth === 0 ? ASIDE : WORKED) });

describe("the adjustment slice (B6, C3)", () => {
  test("after waves it is a wave of its own on the integration's commit, and lands; the wave numbers go on", () => {
    const d = drive(TWO, sidelong("beta"), { policy: adjusting() });
    assert.equal(d.finalized, true, d.result.message);
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 omega"]);
    assert.deepEqual(idsOf(d.run.slices), ["alpha", "beta", "omega"]);
    assert.deepEqual(labels(d, 1, "omega"), freshBranch("omega"));
    assert.deepEqual(d.trace.slice(d.trace.indexOf("wave 1: omega") + 1, d.trace.indexOf("wave 1: omega") + 8), merging("omega"));
    const start = innerOf(d, 1, "omega")[0];
    const tip = [...d.repo.tips].at(-2);
    assert.ok(start.kind === "shell" && start.cmd === resetCmd("pi-extensible-workflows/r1/slice-omega", String(tip)).cmd);
    assert.equal(d.result.shifts?.adjustment, "omega");
    assert.deepEqual(d.run.schedule, [["alpha", "beta"], ["omega"]]);
  });

  test("in a serial run it is inline, on the branch of the slice accepted last", () => {
    const d = drive(planOf([slice("alpha"), after("beta", "alpha")]), sidelong("beta"), { policy: adjusting() });
    assert.equal(d.finalized, true, d.result.message);
    assert.deepEqual(wavesOf(d), []);
    assert.ok(d.trace.includes("merge:omega:0 @slice-omega"));
    assert.equal(d.trace.some((x) => x.includes("integration")), false);
  });

  test("it may own a path that a ruling gave to two slices of the plan", () => {
    const scope: Script = { "implement:alpha:0": askingFirst(Q("s", { kind: "scope" })), "implement:beta:0": (nth) => (nth === 0 ? asks(Q("s", { kind: "scope" })) : nth === 1 ? ASIDE : WORKED) };
    const both = adding({ q1: ["src/new.ts"], q2: ["src/new.ts"] });
    const d = drive(TWO, scope, { policy: (e, k, n) => adjusting(["src/omega.ts", "src/new.ts"])(e, k, n) ?? both(e, k, n) });
    assert.equal(d.finalized, true, d.result.message);
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha", "2 beta", "3 omega"]);
  });

  test("its own stop leaves the partial branch at the integration's commit", () => {
    const d = drive(TWO, { ...sidelong("beta"), "check:omega:0": FAIL }, { cfg: oneRung(), policy: adjusting() });
    assert.equal(d.result.status, "human_stop");
    assert.equal(partialOf(d), `partial:omega:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
  });
});

// ---- states a replay hands back ----

describe("a state the phase did not build ends the run (guards)", () => {
  const plan = THREE;
  const script: Script = { "implement:alpha:0": askingFirst(Q("a")), "implement:beta:0": askingFirst(Q("b")) };

  /** The states of the phase that wait for an effect of a wave, one per step, by driving the real machine. */
  function states(): Map<string, { state: unknown; run: RunFacts }> {
    const out = new Map<string, { state: unknown; run: RunFacts }>();
    const m = machineOf(opened(plan), []);
    const note = <T extends ReturnType<Machine["start"]>>(adv: T): T => {
      const sub = adv.state.sub as { step?: string; wave?: { step: string } } | null;
      const key = adv.state.phase === "slices" ? (sub?.wave?.step ?? sub?.step) : undefined;
      if (key !== undefined && !out.has(key)) out.set(key, { state: adv.state.sub, run: adv.state.run });
      return adv;
    };
    const happy = sim.happyWorld({ plan, design: DESIGN }, new Map());
    sim.runMachine({ input: sim.baseInput({ startContext: [] }), cfg: defaultConfig(), design: DESIGN, plan }, (e, key, nth) => {
      const a = script[key];
      if (a !== undefined) return typeof a === "function" ? a(nth) : a;
      return e.kind === "runWave" ? undefined : happy(e);
    }, true, { start: (i, c) => note(m.start(i, c)), advance: (s, r, c) => note(m.advance(s, r, c)) });
    return out;
  }
  const all = states();
  const settle = (run: RunFacts, sub: unknown): SdlcResult | null => phaseSlices.advance({ phase: "slices", run, sub: sub as never }, shell(0), defaultConfig()).result;

  test("every kind of state survives JSON and is known", () => {
    assert.deepEqual([...all.keys()].sort(), ["consult", "land", "open", "opened", "phase", "run"]);
    for (const [key, { state, run }] of all) assert.doesNotMatch(settle(run, JSON.parse(JSON.stringify(state)))?.message ?? "", /unknown sub-state/, key);
  });

  const broken: [string, string, (s: Record<string, any>) => void][] = [
    ["a batch that is no list", "run", (s) => { s.wave.batch = null; }],
    ["a start without its attempt", "run", (s) => { delete s.wave.batch[0].w; }],
    ["a start of no kind", "run", (s) => { s.wave.batch[0].kind = "odd"; }],
    ["the waiting starts missing", "run", (s) => { delete s.wave.rest; }],
    ["a consult without its state", "consult", (s) => { s.wave.cs = {}; }],
    ["a consult of nobody", "consult", (s) => { delete s.wave.now; }],
    ["a later consult without its source", "consult", (s) => { s.wave.later[0].source = null; }],
    ["a later consult whose question is none", "consult", (s) => { s.wave.later[0].asked[0].question = "?"; }],
    ["a finished slice without its outcome", "consult", (s) => { s.wave.tally.finished[0].outcome = {}; }],
    ["an end of no status", "land", (s) => { s.wave.tally.ends = [{ status: "completed", message: "x", at: null }]; }],
    ["an end whose slice has no attempt", "land", (s) => { s.wave.tally.ends = [{ status: "failed", message: "x", at: { id: "alpha" } }]; }],
    ["an added path that is no text", "land", (s) => { s.wave.tally.added = [1]; }],
    ["a queue of no shape", "land", (s) => { s.wave.queue = { step: "tree" }; }],
    ["a step of no name", "land", (s) => { s.wave.step = "odd"; }],
  ];
  for (const [name, key, breakIt] of broken) {
    test(name, () => {
      const { state, run } = all.get(key) as { state: unknown; run: RunFacts };
      const copy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
      breakIt(copy);
      const result = settle(run, copy);
      assert.deepEqual([result?.status, result?.message], ["failed", "slices phase: unknown sub-state"]);
    });
  }

  const without: [string, string, Partial<RunFacts>, string][] = [
    ["the integration worktree", "land", { plan: null }, "opened plan"],
    ["the slice of a branch", "run", { plan: planOf([slice("alpha")]), worktrees: opened(planOf([slice("alpha")])).worktrees }, "slice #2"],
    ["the plan", "run", { plan: null }, "opened plan"],
    ["the schedule", "opened", { schedule: null }, "schedule"],
  ];
  for (const [name, key, over, fact] of without) {
    test(`facts without ${name}: the run fails on the lost fact`, () => {
      const { state, run } = all.get(key) as { state: unknown; run: RunFacts };
      const answer = key === "opened" ? shell(0, `${HEAD}\n`) : shell(0);
      const result = phaseSlices.advance({ phase: "slices", run: { ...run, ...over }, sub: state as never }, answer, defaultConfig()).result;
      assert.deepEqual([result?.status, result?.message], ["failed", `slices phase: the state has no ${fact}`]);
    });
  }

  test("an end inline or in a wave that names no status, no slice or no message is refused", () => {
    const { run } = all.get("run") as { run: RunFacts };
    for (const sub of [{ step: "partial", id: "alpha", status: "completed", message: "m" }, { step: "partial", status: "failed", message: "m" }, { step: "partial", id: "alpha", status: "failed" }]) {
      assert.equal(settle(run, sub)?.message, "slices phase: unknown sub-state");
    }
  });
});

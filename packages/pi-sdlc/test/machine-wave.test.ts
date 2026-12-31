// T machine-wave (Package 2B-2, amendments C1 to C11): the slices phase builds independent slices in the branches of a wave and
// lands them through the merge queue. The real slices and adjust phase run between a stand-in for what precedes them (an opened
// plan) and one for finalize (it records what it is started with); the branches of a `runWave` run as the wave runner runs them
// (`support/wave-sim.ts`), interleaved by a seed, and the simulated repository knows what the integration branch holds. The
// expected orders, labels, facts and messages are written by hand from the amendments.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SdlcConfig } from "../src/core/config.ts";
import { createMachine } from "../src/core/machine.ts";
import type { Machine } from "../src/core/machine.ts";
import { executeWave } from "../src/adapter/wave-runner.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { phaseSlices } from "../src/core/phase-slices.ts";
import { forwardCmd, resetCmd } from "../src/core/slice-wave.ts";
import { RESULT_MAX_BYTES, WARNINGS_MAX_BYTES, finish, handOver } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Phase, RunFacts } from "../src/core/state.ts";
import type { Effect, EffectResult, Question, Ruling, SdlcResult, Slice, TddPlan } from "../src/core/types.ts";
import { CONSULT_PROPERTIES, SYNC_PROPERTIES, WAVE_PROPERTIES, describe as told } from "./support/ac4-properties.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx } from "./support/fake-ctx.ts";
import { pewDisk } from "./support/fake-pew.ts";
import * as sim from "./support/sim.ts";
import type { Policy, Script, Trace } from "./support/sim.ts";
import { ALPHA, BETA, GAMMA, INTEGRATION, Killed, makeWorld } from "./support/slice-world.ts";
import type { World, WorldOptions } from "./support/slice-world.ts";
import { USAGE } from "./support/usage-fixture.ts";
import { IntegrationRepo, runBranches } from "./support/wave-sim.ts";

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
    assert.deepEqual(d.trace, [...OPEN, "wave 0: alpha beta", ...merging("alpha"), ...merging("beta"), "keep:beta:0", "phase adjust"].slice(0, d.trace.length));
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
    assert.deepEqual(d.trace.slice(at - 2, at), ["commit-id:alpha:0 @slice-alpha", "keep:alpha:0"]);
    assert.deepEqual(d.trace.slice(at, d.trace.indexOf("phase adjust") === -1 ? undefined : d.trace.indexOf("phase adjust")), [
      "sync:alpha:0 @integration", "wave 0: beta gamma", ...merging("beta"), ...merging("gamma"), "keep:gamma:0", "wave 1: delta", ...merging("delta"), "keep:delta:0",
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
  return e?.kind === "shell" ? `${e.label} ${/git branch '[^']*' '[^']*'/.exec(e.cmd)?.[0] ?? e.cmd}` : null;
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

  test("fifty slices with the longest ids: the message tells the first ends, names every other slice that has begun, and stays within its share of the result", () => {
    const ids = Array.from({ length: 50 }, (_, i) => `${"s".repeat(22)}${String(10 + i)}`);
    const cfg = oneRung();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 25, cloud: 25 });
    const loud = shell(1, `FAIL ${"é".repeat(3000)}\n`);
    const script = Object.fromEntries(ids.map((id, i): [string, sim.Answer] => (i % 3 === 0 ? [`check:${id}:0`, loud] : i % 3 === 1 ? [`implement:${id}:0`, askingFirst(Q("unit"))] : [`merge-tree:${id}:0`, CONFLICT])));
    const d = drive(planOf(ids.map((id) => slice(id))), script, { cfg });
    assert.equal(d.result.status, "human_stop");
    for (const id of ids) assert.equal(d.result.message.split(id).length - 1, 1, `${id} in\n${d.result.message}`);
    assert.ok(Buffer.byteLength(d.result.message) <= 6144 - 1200, `${Buffer.byteLength(d.result.message)}: the partial branch may add its failure`);
  });

  test("a slice's stop is labelled with it and the attempt that failed; the partial branch holds the sibling that landed", () => {
    const d = drive(TWO, ending("beta", "stopped"), { cfg: oneRung() });
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
    assert.deepEqual(d.trace.slice(d.trace.indexOf("wave 0: alpha beta") + 1), [...merging("alpha"), "partial:beta:0", "usage"]);
  });

  test("the label of the partial branch names the last attempt that failed, when the ladder had more than one", () => {
    const d = drive(TWO, {}, { policy: (e) => (e.kind === "shell" && e.label.startsWith("check:beta:") ? FAIL : undefined) });
    assert.equal(d.result.status, "human_stop");
    const failed = Number(/^slice beta: attempt (\d) failed with check_failed/.exec(d.result.message)?.[1]);
    assert.ok(failed > 1, d.result.message);
    assert.ok(partialOf(d)?.startsWith(`partial:beta:${failed} `), String(partialOf(d)));
  });

  test("the evidence of a branch that stopped is the run's, too", () => {
    const d = drive(TWO, { "final_review:beta:0:1": ok({ verdict: "fail", findings: [{ severity: "blocker", file: "src/beta.ts", message: "no" }] }) }, { cfg: oneRung() });
    assert.equal(d.result.status, "human_stop");
    assert.deepEqual(d.run.evidence.map((e) => e.label).filter((l) => l.includes(":beta:")), ["review:pre_review:beta:0", "review:final_review:beta:0"]);
  });

  test("the flags of every attempt's diff reach the run, by slice", () => {
    const todo = (id: string): EffectResult => shell(0, sim.staged(sim.fileDiff(`src/${id}.ts`, 2).replace("const line1 = 1;", "// TODO later")));
    const d = drive(TWO, { "diff:beta:0": todo("beta"), "pre_review:beta:0:1": ok({ verdict: "fail", findings: [{ severity: "blocker", file: "src/beta.ts", message: "no" }] }), "diff:beta:1": todo("beta"), "diff:alpha:0": todo("alpha") });
    assert.equal(d.result.status, "completed", d.result.message);
    assert.deepEqual(d.run.flags.map((f) => [f.sliceId, f.attempt, f.hygiene]), [["alpha", 0, 1], ["beta", 0, 1], ["beta", 1, 1]]);
  });

  test("git refuses the partial branch: the same status, a warning", () => {
    for (const [end, status] of [["stopped", "human_stop"], ["failed", "failed"]] as const) {
      const d = drive(TWO, { ...ending("beta", end), "partial:beta:0": shell(128, "", "fatal: exists\n") }, { cfg: oneRung() });
      assert.equal(d.result.status, status);
      assert.equal(d.result.partialBranch, null);
      assert.match(d.result.warnings.join(), /partial branch sdlc\/context-flag-partial was not created: git branch exited 128: fatal: exists/);
    }
  });

  test("the effect that makes the partial branch fails: the run's status and reason stay as they are, and a warning tells it (A9)", () => {
    const d = drive(TWO, { ...ending("beta", "failed"), "partial:beta:0": err("SHELL_FAILED", "spawn") }, { cfg: oneRung() });
    assert.equal(d.result.status, "failed");
    assert.match(d.result.message, /no status of beta/);
    assert.doesNotMatch(d.result.message, /partial branch/);
    assert.equal(d.result.partialBranch, null);
    assert.deepEqual(d.result.warnings, [sim.partialUnknown("SHELL_FAILED: spawn", d.repo.tip, true)]);
  });

  const wholes: [string, EffectResult, RegExp][] = [
    ["the wave does not run", err("INVALID_WAVE", "no branches"), /^wave 0: INVALID_WAVE: no branches$/],
    ["an answer of another wave", ok({ waveIndex: 7, outcomes: [] }), /^wave 0: unexpected result \(the ends of its branches: alpha, beta\)$/],
    ["an answer without a branch", ok({ waveIndex: 0, outcomes: [] }), /^wave 0: unexpected result \(the ends of its branches: alpha, beta\)$/],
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

// ---- what the end of the run names ----

describe("a run that ends in a wave names every slice that has begun and has not landed (C5)", () => {
  const scope = (id: string): Question => Q(id, { kind: "scope" });
  const last = (d: Driven, n = 1): string[] => d.result.message.split("\n").slice(-n);

  test("finished in an earlier batch and overtaken by a ruling, it waits while the other one stops", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")), "check:alpha:0": FAIL }, { cfg: oneRung(), policy: adding({ q1: ["src/beta.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha"]);
    assert.match(d.result.message, /^slice alpha: attempt 0 failed with check_failed/);
    assert.deepEqual(last(d), ["finished, not landed: beta (see its worktree)"]);
  });

  test("it waits for an answer nobody will give: a sibling stopped", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(Q("a")), "check:beta:0": FAIL }, { cfg: oneRung() });
    assert.deepEqual(last(d), ["unfinished: alpha (see its worktree)"]);
  });

  test("a consult stops the run: the slice that asked, one that was answered before it and one that is asked no more", () => {
    const four = planOf(["alpha", "beta", "delta", "gamma"].map((id) => slice(id)));
    const d = drive(four, { "implement:alpha:0": askingFirst(Q("a")), "implement:beta:0": askingFirst(Q("b")), "implement:delta:0": askingFirst(Q("c")) }, { cfg: withGuardian({ maxConsults: 1 }) });
    assert.match(d.result.message, /^guardian consult limit 1 reached/);
    assert.deepEqual(last(d), ["unfinished: alpha, beta, delta (see their worktrees)"]);
    assert.deepEqual(idsOf(d.result.slices), ["gamma"]);
  });

  test("finished once, but its tree was reset since and it asks now: unfinished", () => {
    const twice = (nth: number): EffectResult => (nth < 2 ? asks(Q("c")) : WORKED);
    const d = drive(THREE, {
      "implement:alpha:0": askingFirst(scope("s")), "implement:gamma:0": twice, "check:gamma:0": FAIL, "implement:beta:1": askingFirst(Q("b")),
    }, { cfg: oneRung(), policy: adding({ q1: ["src/beta.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta gamma", "1 alpha gamma", "2 beta gamma"]);
    assert.deepEqual(last(d), ["unfinished: beta (see its worktree)"]);
    assert.equal(d.result.message.includes("not landed"), false);
  });

  test("a slice that no branch has begun is not named", () => {
    const cfg = oneRung();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 1, cloud: 1 });
    const d = drive(THREE, { "check:alpha:0": FAIL }, { cfg });
    assert.deepEqual(wavesOf(d), ["0 alpha beta"]);
    assert.equal(/gamma/.test(d.result.message), false);
  });

  test("a wave that does not run leaves its slices as they were; an answer that cannot be read says whose it was", () => {
    const script: Script = { "implement:alpha:0": askingFirst(scope("s")) };
    const o = { policy: adding({ q1: ["src/beta.ts"] }) };
    const refused = drive(TWO, { ...script, "runWave 1": err("INVALID_WAVE", "no") }, o);
    assert.deepEqual(refused.result.message.split("\n"), ["wave 1: INVALID_WAVE: no", "finished, not landed: beta (see its worktree)", "unfinished: alpha (see its worktree)"]);
    const unread = drive(TWO, { ...script, "runWave 1": ok({}) }, o);
    assert.deepEqual(unread.result.message.split("\n"), ["wave 1: unexpected result (the ends of its branches: alpha)", "finished, not landed: beta (see its worktree)"]);
  });

  test("the queue fails beside more failed slices than the message tells: its failure is told, the others are named", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const cfg = defaultConfig();
    Object.assign(cfg.workflows.hybrid.concurrency, { local: 4, cloud: 4 });
    const d = drive(planOf(ids.map((id) => slice(id))), { ...Object.assign({}, ...ids.slice(0, 7).map((id) => ending(id, "failed"))), "merge-commit:h:0": shell(128, "", "fatal: no space\n") }, { cfg });
    const lines = d.result.message.split("\n");
    assert.match(lines[1], /^also: merge commit of slice h: exited 128: fatal: no space$/);
    assert.deepEqual(lines.slice(-2), ["stopped or failed as well: f, g (see their worktrees)", "finished, not landed: h (see its worktree)"]);
  });

  test("the effect that makes the partial branch fails: the names are told all the same", () => {
    const d = drive(THREE, { "implement:alpha:0": askingFirst(Q("a")), "check:beta:0": FAIL, "partial:beta:0": err("SHELL_FAILED", "spawn") }, { cfg: oneRung() });
    assert.equal(d.result.status, "human_stop");
    assert.deepEqual(last(d), ["unfinished: alpha (see its worktree)"]);
    assert.ok(d.result.warnings.includes(sim.partialUnknown("SHELL_FAILED: spawn", d.repo.tip, true)), d.result.warnings.join("\n"));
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
    const d = drive(TWO, {
      "implement:beta:0": askingFirst(Q("name", { question: "Which name\ndoes the flag get?", evidence: "src/flags.ts:3", proposedDefault: "Rename it to --context." }), Q("aside", { blocking: false }), Q("unit")),
    }, { policy: ruled((qid) => ({ answer: `Keep your default for ${qid}.` })) });
    const [first] = innerOf(d, 0, "beta").filter((e) => e.kind === "agent");
    const [again] = innerOf(d, 1, "beta").filter((e) => e.kind === "agent");
    assert.ok(first.kind === "agent" && again.kind === "agent");
    assert.equal(again.session, "beta-a0w1");
    const [head, tail] = first.prompt.split("Slice (JSON, from the approved plan): ");
    assert.ok(again.prompt.startsWith(`${head}Decisions in force`));
    assert.equal(again.prompt.slice(again.prompt.indexOf("Slice (JSON, from the approved plan): ")), `Slice (JSON, from the approved plan): ${tail}${[
      "", "An earlier session of this attempt asked these questions (\"your default\" in an answer is the proposed default):",
      "- name (q1): Which name does the flag get?", "  Evidence: src/flags.ts:3", "  Proposed default: Rename it to --context.", "  Answer: Keep your default for q1.",
      "- aside: What about aside?", "  Proposed default: the default", "  Not answered: go on with the proposed default.",
      "- unit (q3): What about unit?", "  Proposed default: the default", "  Answer: Keep your default for q3.",
      "The tree holds that session's unfinished work, on the current base: go on from it and answer in the same format.", "",
    ].join("\n")}`);
  });

  test("three branches that ask, in thirty interleavings: the same ids, ledger, queue, warnings, effects and result; a cold resume at every step is no other run", () => {
    const side = (id: string): Question => Q(`${id}-aside`, { blocking: false });
    const script: Script = {
      "implement:alpha:0": askingFirst(Q("a"), side("a")), "implement:beta:0": (nth) => (nth === 1 ? asks(side("b"), Q("b", { kind: "scope" })) : WORKED),
      "implement:gamma:0": askingFirst(side("c"), Q("c1"), Q("c2")), "final_review:beta:0:1": ok({ verdict: "pass", findings: [], questions: [side("r")] }),
    };
    const o = { cfg: withGuardian({ queueMax: 3 }), policy: adding({ q4: ["src/new.ts"] }) };
    const first = drive(THREE, script, { ...o, seed: 0 });
    assert.deepEqual(first.run.ledger.map((e) => `${e.qid} ${e.ref}`).sort(), ["q1 a", "q2 a-aside", "q3 b-aside", "q4 b", "q5 c-aside", "q6 c1", "q7 c2"]);
    assert.deepEqual(first.run.plan?.slices.map((s) => s.files.length), [1, 2, 1]);
    assert.match(first.run.warnings.join("\n"), /queue full .*r-aside \(beta, attempt 0\)/);
    const orders = new Set<string>();
    for (let seed = 0; seed < 30; seed++) {
      const d = drive(THREE, script, { ...o, seed, copy: seed % 2 === 1 });
      assert.deepEqual(settled(d), settled(first), `interleaving ${seed}`);
      orders.add((d.t.steps.find((s) => s.inner !== undefined)?.inner ?? []).map((s) => s.branch[0]).join(""));
    }
    assert.ok(orders.size > 20, `${orders.size} different interleavings`);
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

  /** What the first session of beta's branch in wave `n` is told that the attempt has asked before it. */
  const toldIn = (d: Driven, n: number): string => {
    const first = innerOf(d, n, "beta").find((e) => e.kind === "agent");
    return first?.kind === "agent" ? (first.prompt.split("An earlier session of this attempt asked")[1] ?? "") : "";
  };

  test("a resumed turn is told what it asked in passing too: in an earlier round, twice with another default, or when the queue took no more", () => {
    const side = (id: string, over: Partial<Question> = {}): Question => Q(id, { blocking: false, ...over });
    const script: Script = { "implement:beta:0": (nth) => (nth === 0 ? asks(Q("name"), side("early")) : nth === 1 ? asks(side("again", { question: "What about early?", proposedDefault: "another" }), side("late"), Q("unit")) : WORKED) };
    for (const queueMax of [0, 20]) {
      const d = drive(TWO, script, { cfg: withGuardian({ queueMax }) });
      assert.equal(d.result.status, "completed");
      assert.deepEqual([...toldIn(d, 2).matchAll(/^- (\w+)(?: \(q\d+\))?: .*\n {2}Proposed default: (.*)\n {2}(\w+)/gm)].map((m) => m.slice(1).join(", ")), [
        "name, the default, Answer", "early, the default, Not", "again, another, Not", "late, the default, Not", "unit, the default, Answer",
      ]);
    }
  });

  test("a green turn that is resumed is told what the red turn of its session asked, as it would know in one session", () => {
    const d = drive(TWO, { "implement:beta:0": (nth) => (nth === 0 ? ok({ claimedPassed: false, summary: "red", questions: [Q("red", { blocking: false })] }) : nth === 1 ? asks(Q("green")) : WORKED) });
    assert.deepEqual([...toldIn(d, 1).matchAll(/^- (\w+)/gm)].map((m) => m[1]), ["red", "green"]);
  });

  test("the resumed turn is told what its own attempt asked, not what a sibling or its failed attempt asked", () => {
    const d = drive(TWO, {
      "implement:alpha:0": askingFirst(Q("sibling")),
      "implement:beta:0": (nth) => (nth === 0 ? asks(Q("red")) : nth === 2 ? asks(Q("green")) : nth === 3 ? asks(Q("passing", { blocking: false })) : WORKED),
      "check:beta:0": FAIL,
      "fix:beta:1": askingFirst(Q("fix")),
      "check:beta:1": FAIL,
      "fix:beta:2": askingFirst(Q("fix2")),
    });
    assert.equal(d.result.status, "completed", d.result.message);
    const told = [1, 2, 3, 4].map((n) => [...toldIn(d, n).matchAll(/What about (\w+)\?/g)].map((m) => m[1]));
    assert.deepEqual(told, [["red"], ["red", "green"], ["fix"], ["fix2"]]);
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
    assert.deepEqual(d.run.restarts, [{ sliceId: "beta", attempt: 1, why: "ruling", files: ["src/beta.ts"], more: 0 }]);
    assert.deepEqual(d.result.warnings, ["slice beta: began again as attempt 1: a ruling gave another slice a path that an earlier attempt had built on (`src/beta.ts`)"]);
    const again = innerOf(d, 2, "beta").find((e) => e.kind === "agent");
    assert.ok(again?.kind === "agent" && again.prompt.includes('a ruling gave another slice a path that an earlier attempt had built on ("src/beta.ts")'), again?.kind === "agent" ? again.prompt : "none");
  });

  test("two consults in one batch: the paths that the first one added still overtake a finished sibling", () => {
    const d = drive(THREE, { "implement:alpha:0": askingFirst(scope("s")), "implement:beta:0": askingFirst(Q("b")) }, { policy: adding({ q1: ["src/gamma.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta gamma", "1 alpha beta", "2 gamma"]);
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["beta", 1], ["alpha", 1], ["gamma", 2]]);
    assert.deepEqual(d.run.restarts?.map((r) => [r.sliceId, r.files]), [["gamma", ["src/gamma.ts"]]]);
  });

  test("a slice that begins again is told its own paths only, of all that the ruling added", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/new.ts", "src/beta.ts"] }) });
    assert.deepEqual(d.run.restarts?.map((r) => [r.sliceId, r.files]), [["beta", ["src/beta.ts"]]]);
  });

  test("the added path is nobody's: the sibling lands", () => {
    const d = drive(TWO, { "implement:alpha:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/new.ts"] }) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 alpha"]);
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["beta", 1], ["alpha", 1]]);
    assert.equal(d.run.restarts, undefined, "no slice began again");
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

const BEGAN_AGAIN = "slice beta: began again as attempt 1: the work of an earlier attempt did not merge with the accepted slices (conflicts in `src/shared.ts`)";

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
    assert.deepEqual(d.run.restarts, [{ sliceId: "beta", attempt: 1, why: "conflict", files: ["src/shared.ts"], more: 0 }]);
    assert.ok(again.prompt.includes('This slice began again: the work of an earlier attempt did not merge with the accepted slices (conflicts in "src/shared.ts"). '), again.prompt);
    assert.equal(first.prompt.includes("began again"), false);
    assert.deepEqual(d.result.warnings, [BEGAN_AGAIN]);
  });

  test("a run that does not complete carries the warning too", () => {
    for (const [status, script, cfg] of [
      ["human_stop", { "check:beta:1": FAIL }, oneRung()],
      ["failed", { "merge-commit:beta:1": shell(128, "", "fatal: no space\n") }, defaultConfig()],
    ] as const) {
      const d = drive(TWO, { "merge-tree:beta:0": CONFLICT, ...script }, { cfg });
      assert.equal(d.result.status, status, d.result.message);
      assert.ok(d.result.warnings.includes(BEGAN_AGAIN), d.result.warnings.join("\n"));
    }
  });

  test("the reason is kept when the run ends before the slice's next branch has started, or that start fails: once", () => {
    const scope = askingFirst(Q("s", { kind: "scope" }));
    const overtaken = adding({ q1: ["src/gamma.ts"] });
    const conflict = { "merge-tree:beta:0": CONFLICT };
    const cases: [string, TddPlan, Script, Options, string, SdlcResult["status"]][] = [
      ["a sibling stops in the same batch", THREE, { ...conflict, "check:gamma:0": FAIL }, { cfg: oneRung() }, "beta", "human_stop"],
      ["the queue fails after it", THREE, { ...conflict, "merge-commit:gamma:0": shell(128, "", "fatal: no space\n") }, {}, "beta", "failed"],
      ["a later consult fails", THREE, { "implement:alpha:0": scope, "implement:beta:0": askingFirst(Q("b")) }, {
        policy: (e, k, n) => (e.kind === "agent" && e.step === "guardian" && sim.askedIds(e.prompt).includes("q2") ? err("AGENT_FAILED", "gone") : overtaken(e, k, n)),
      }, "gamma", "human_stop"],
      ["its start is refused", TWO, { ...conflict, "start:beta:1": shell(3, "", "the checkout is not on x: nothing was changed\n") }, {}, "beta", "human_stop"],
      ["its start fails", TWO, { ...conflict, "start:beta:1": err("SHELL_FAILED", "boom") }, {}, "beta", "failed"],
    ];
    for (const [name, plan, script, options, id, status] of cases) {
      const d = drive(plan, script, options);
      assert.equal(d.result.status, status, `${name}: ${d.result.message}`);
      assert.deepEqual(d.run.restarts?.map((r) => [r.sliceId, r.attempt]), [[id, 1]], name);
      assert.deepEqual(d.result.warnings.filter((w) => w.includes("began again")).map((w) => w.split(":")[0]), [`slice ${id}`], name);
    }
  });

  test("a slice that begins again twice is told twice", () => {
    const d = drive(TWO, { "merge-tree:beta:0": CONFLICT, "merge-tree:beta:1": CONFLICT });
    assert.equal(d.result.status, "completed", d.result.message);
    assert.deepEqual(d.run.restarts?.map((r) => [r.sliceId, r.attempt]), [["beta", 1], ["beta", 2]]);
    assert.deepEqual(d.result.warnings, [BEGAN_AGAIN, BEGAN_AGAIN.replace("attempt 1", "attempt 2")]);
  });

  test("a queue state of 0.4.0, its eviction without the files, gives the reason without them", () => {
    const seen: RunFacts[] = [];
    const m = machineOf(opened(THREE), seen);
    const aged = (state: ReturnType<Machine["start"]>["state"]): typeof state => {
      const copy = JSON.parse(JSON.stringify(state));
      for (const e of copy.sub?.wave?.queue?.evicted ?? []) delete e.files;
      return copy;
    };
    const happy = sim.happyWorld({ plan: THREE, design: DESIGN }, new Map());
    const t = sim.runMachine({ input: sim.baseInput({ startContext: [] }), cfg: defaultConfig(), design: DESIGN, plan: THREE }, (e, key) =>
      key === "merge-tree:beta:0" ? CONFLICT : e.kind === "runWave" ? undefined : happy(e), false, { start: m.start, advance: (s, r, c) => m.advance(aged(s), r, c) });
    assert.equal(t.result.status, "completed", t.result.message);
    assert.deepEqual(t.run.restarts, [{ sliceId: "beta", attempt: 1, why: "conflict", files: [], more: 0 }]);
  });

  test("a warning names three files and counts the rest; fewer when their code spans would not fit it", () => {
    const warning = (files: string[]): string => {
      const d = drive(TWO, { "merge-tree:beta:0": shell(1, `${"3e9e".repeat(10)}\u0000${files.join("\u0000")}\u0000\u0000`) });
      assert.equal(d.result.warnings.length, 1, d.result.warnings.join("\n"));
      return d.result.warnings[0];
    };
    const many = Array.from({ length: 12 }, (_, i) => `f${i}`);
    assert.ok(warning(many).endsWith("(conflicts in `f0`, `f1`, `f10`, 9 more)"), warning(many));
    const ticks = warning([1, 2, 3].map((i) => `${i}${"`".repeat(100)}.ts`));
    assert.ok(utf8Bytes(ticks) <= 1024 && ticks.endsWith(", 1 more)"), ticks);
  });

  test("restarts leave room for the warnings that follow them", () => {
    const files = Array.from({ length: 10 }, (_, i) => `src/${"n".repeat(38)}${i}.ts`);
    const conflict = shell(1, `${"3e9e".repeat(10)}\u0000${files.join("\u0000")}\u0000\u0000`);
    const plan = planOf(Array.from({ length: 12 }, (_, i) => slice(`s${i}`)));
    const d = drive(plan, {}, { policy: (_e, key) => (/^merge-tree:s\d+:[01]$/.test(key) ? conflict : undefined) });
    assert.equal(d.result.status, "completed", d.result.message);
    assert.equal(d.result.warnings.length, 24, d.result.warnings.at(-1));
  });

  test("many restarts: the result stays within its budget, and no file name's code span is cut", () => {
    const files = Array.from({ length: 12 }, (_, i) => `src/${"n".repeat(180)}${i}.ts`);
    const conflict = shell(1, `${"3e9e".repeat(10)}\u0000${files.join("\u0000")}\u0000\u0000`);
    const plan = planOf(Array.from({ length: 12 }, (_, i) => slice(`s${i}`)));
    const d = drive(plan, {}, { policy: (_e, key) => (/^merge-tree:s\d+:[01]$/.test(key) ? conflict : undefined) });
    assert.equal(d.result.status, "completed", d.result.message);
    assert.equal(d.run.restarts?.length, 24);
    assert.ok(utf8Bytes(JSON.stringify(d.result.warnings)) <= WARNINGS_MAX_BYTES);
    assert.ok(utf8Bytes(JSON.stringify(d.result)) <= RESULT_MAX_BYTES);
    assert.match(d.result.warnings.at(-1) ?? "", /^… \d+ more warnings not shown$/);
    const shown = d.result.warnings.slice(0, -1);
    assert.ok(shown.length > 0 && shown.every((w) => / \d+ more\)$/.test(w) && (w.match(/`/g)?.length ?? 0) % 2 === 0), shown[0]);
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

  test("the merged tree fails: the fix gets the majors that the attempt's reviews left; a slice that begins again does not", () => {
    const leaves: Script = { "pre_review:beta:0:1": ok({ verdict: "pass", findings: [{ severity: "major", file: "src/beta.ts", message: "the token is logged" }] }) };
    const promptsOf = (d: Driven): string[] => innerOf(d, 1, "beta").flatMap((e) => (e.kind === "agent" && (e.step === "fix" || e.step === "implement") ? [e.prompt] : []));
    const [fix] = promptsOf(drive(TWO, { ...leaves, "merge-suite:beta:0": FAIL }));
    assert.ok(fix.includes('Also found: fix what is right\n- [major] "src/beta.ts": the token is logged\n'), fix);
    const again = drive(TWO, { ...leaves, "merge-tree:beta:0": shell(1, `${"3e9e".repeat(10)}\u0000src/shared.ts\u0000\u0000`), "final_review:beta:1:1": ok({ verdict: "fail", findings: [{ severity: "blocker", file: "src/beta.ts", message: "no" }] }) });
    assert.equal(promptsOf(again).length, 3);
    assert.ok(promptsOf(again).every((p) => !p.includes("the token is logged")), "its work is thrown away");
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
    assert.equal(/not landed|unfinished/.test(d.result.message), false, "a slice whose own stop ends the run is told once");
    assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${d.repo.tip}'`);
  });

  test("a carry that conflicts with the tip: the slice begins again in the same branch", () => {
    const d = drive(TWO, { "implement:beta:0": askingFirst(Q("name")), "apply:beta:0": shell(4) });
    assert.deepEqual(labels(d, 1, "beta"), named("beta", ["carry:X:0", "apply:X:0", ...freshBranch("X", 1).slice(1)]));
    assert.equal(d.run.slices.find((s) => s.id === "beta")?.attempts, 2);
    assert.deepEqual(d.run.restarts, [{ sliceId: "beta", attempt: 1, why: "conflict", files: [], more: 0 }]);
    assert.deepEqual(d.result.warnings, ["slice beta: began again as attempt 1: the work of an earlier attempt did not merge with the accepted slices"]);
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

// ---- the limit of the user ----

/** `slices.maxParallel` at `n` (undefined: a config without the key), with these lanes. */
const limited = (n: number | null | undefined, cfg: SdlcConfig = defaultConfig(), lanes: { local: number; cloud: number } = { local: 1, cloud: 3 }): SdlcConfig => {
  if (n !== undefined) cfg.slices.maxParallel = n;
  Object.assign(cfg.workflows.hybrid.concurrency, lanes);
  return cfg;
};
const FOUR = planOf(["alpha", "beta", "gamma", "delta"].map((id) => slice(id)));

describe("slices.maxParallel = 1: independent slices are built one after the other, inline (C16)", () => {
  /** The run at 1; no part of it is a wave's or the merge queue's, whatever happens in it. */
  const one = (plan: TddPlan, script: Script = {}, o: Options = {}): Driven => {
    const d = drive(plan, script, { ...o, cfg: limited(1, o.cfg) });
    assert.deepEqual(d.trace.filter((x) => /integration|^wave|^merge-|^(sync|start|carry|apply):/.test(x)), []);
    assert.equal(d.run.integration, null);
    assert.equal(d.run.waves, 0);
    assert.ok(d.run.slices.every((s) => s.checks.length === 1 && s.checks[0].scope === "slice_gate"), JSON.stringify(d.run.slices));
    return d;
  };
  const shellOf = (d: Driven, label: string): string => {
    const e = d.t.effects.find((x) => x.kind === "shell" && x.label === label);
    assert.ok(e?.kind === "shell", label);
    return e.cmd;
  };

  test("each slice starts at the commit of the one before it, and has one check record", () => {
    const d = one(THREE);
    assert.equal(d.finalized, true, d.result.message);
    assert.deepEqual(d.run.schedule, [["alpha"], ["beta"], ["gamma"]]);
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.commit, s.attempts]), ["alpha", "beta", "gamma"].map((id) => [id, commitOf(id), 1]));
    for (const [before, id] of [["alpha", "beta"], ["beta", "gamma"]]) {
      assert.equal(shellOf(d, `merge:${id}:0`), forwardCmd(branchOf(id), commitOf(before)).cmd);
      assert.ok(shellOf(d, `head:${id}:0`).includes(`--is-ancestor '${commitOf(before)}'`));
    }
    // it is the run of the same slices as a chain, effect by effect
    const chain = drive(planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "beta")]));
    assert.deepEqual(d.trace, chain.trace);
  });

  test("the order is that of the dependencies, then of the ids, not the plan's; the result is in the plan's", () => {
    const d = one(planOf([slice("gamma"), after("alpha", "gamma"), slice("beta"), slice("delta")]));
    assert.deepEqual(idsOf(d.run.slices), ["beta", "delta", "gamma", "alpha"]);
    assert.deepEqual(idsOf(d.result.slices), ["gamma", "alpha", "beta", "delta"]);
  });

  test("a slice that asks gets its ruling in the session that asked, and the next slice waits for it", () => {
    const d = one(THREE, { "implement:beta:0": askingFirst(Q("b")) });
    assert.equal(d.finalized, true, d.result.message);
    const turns = d.t.effects.flatMap((e) => (e.kind === "agent" && e.label === "implement:beta:0" ? [e] : []));
    assert.deepEqual(turns.map((e) => e.session), ["beta-a0", "beta-a0", "beta-a0"]);
    assert.match(turns[1].prompt, /^Answers to your questions:\nb: Keep your default for q1\./);
    const at = (x: string): number => d.trace.indexOf(x);
    assert.ok(at("implement:beta:0 @slice-beta") < at("guardian:-:1") && at("guardian:-:1") < at("merge:gamma:0 @slice-gamma"));
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 1], ["gamma", 1]]);
  });

  test("a ruling extends a scope into the path of a slice that comes later, and of one accepted before: none begins again", () => {
    const scope = (id: string): Question => Q(id, { kind: "scope" });
    const d = one(THREE, { "implement:alpha:0": askingFirst(scope("s")), "implement:gamma:0": askingFirst(scope("s")) }, { policy: adding({ q1: ["src/beta.ts"], q2: ["src/alpha.ts"] }) });
    assert.equal(d.finalized, true, d.result.message);
    assert.deepEqual(d.run.plan?.slices.map((s) => s.files), [["src/alpha.ts", "src/beta.ts"], ["src/beta.ts"], ["src/gamma.ts", "src/alpha.ts"]]);
    assert.deepEqual(d.run.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 1], ["gamma", 1]]);
    assert.equal(d.trace.filter((x) => /^merge:/.test(x)).join(), "merge:beta:0 @slice-beta,merge:gamma:0 @slice-gamma");
  });

  test("an adjustment slice is inline on the last slice's branch, also when it and two slices of the plan own one path", () => {
    const scope: Script = { "implement:alpha:0": askingFirst(Q("s", { kind: "scope" })), "implement:beta:0": (nth) => (nth === 0 ? asks(Q("s", { kind: "scope" })) : nth === 1 ? ASIDE : WORKED) };
    const both = adding({ q1: ["src/new.ts"], q2: ["src/new.ts"] });
    const d = one(TWO, scope, { policy: (e, k, n) => adjusting(["src/omega.ts", "src/new.ts"])(e, k, n) ?? both(e, k, n) });
    assert.equal(d.finalized, true, d.result.message);
    assert.equal(d.result.shifts?.adjustment, "omega");
    assert.deepEqual(idsOf(d.run.slices), ["alpha", "beta", "omega"]);
    assert.equal(shellOf(d, "merge:omega:0"), forwardCmd(branchOf("omega"), commitOf("beta")).cmd);
  });

  test("a slice at the end of its ladder: the partial branch is the last accepted slice's, the slices after it have not begun", () => {
    const d = one(THREE, { "check:beta:0": FAIL }, { cfg: oneRung() });
    assert.equal(d.result.status, "human_stop");
    assert.deepEqual(idsOf(d.result.slices), ["alpha"]);
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.equal(partialOf(d), `partial:beta:0 git branch '${PARTIAL}' '${commitOf("alpha")}'`);
    assert.equal(d.trace.some((x) => x.includes("gamma")), false);
    assert.deepEqual(d.result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "slice-gamma"]);
  });
});

describe("slices.maxParallel above 1 is the width of a batch at most, and changes nothing else (C16)", () => {
  const pair = { local: 1, cloud: 1 };

  test("2 with four independent slices and lanes 1 + 3: the run that lanes 1 + 1 give without a limit, two batches of two", () => {
    const d = drive(FOUR, {}, { cfg: limited(2) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 delta gamma"]);
    assert.deepEqual(d.run.schedule, [["alpha", "beta", "delta", "gamma"]]);
    assert.deepEqual(settled(d), settled(drive(FOUR, {}, { cfg: limited(undefined, defaultConfig(), pair) })));
  });

  test("16 with lanes 1 + 1: batches of two, as without it", () => {
    const d = drive(FOUR, {}, { cfg: limited(16, defaultConfig(), pair) });
    assert.deepEqual(wavesOf(d), ["0 alpha beta", "1 delta gamma"]);
    assert.deepEqual(settled(d), settled(drive(FOUR, {}, { cfg: limited(undefined, defaultConfig(), pair) })));
  });

  test("null is as absent, in a wave and in a chain; a chain runs the same at any limit", () => {
    const chain = planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "beta")]);
    const script: Script = { "implement:beta:0": askingFirst(Q("b")) };
    const run = (plan: TddPlan, n: number | null | undefined): unknown => settled(drive(plan, script, { cfg: limited(n) }));
    assert.deepEqual(run(FOUR, null), run(FOUR, undefined));
    for (const n of [null, 1, 2, 16]) assert.deepEqual(run(chain, n), run(chain, undefined), String(n));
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
      // while a slice is brought to the partial branch the phase does not wait
      const key = adv.state.phase === "slices" && adv.state.accepted === undefined ? (sub?.wave?.step ?? sub?.step) : undefined;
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

// ---- the simulated wave is the wave runner's ----

describe("the simulated branches run as the wave runner runs them", () => {
  type Outcomes = { waveIndex: number; outcomes: Record<string, unknown>[] };
  type Wave = Extract<Effect, { kind: "runWave" }>;
  /** What of an outcome does not name the worktree, which the two worlds place elsewhere. */
  const essence = (r: EffectResult): unknown => {
    if (!r.ok) return r.code;
    const { waveIndex, outcomes } = r.value as Outcomes;
    return [waveIndex, outcomes.map(({ worktree, message, ...rest }) => [rest, worktree === null, rest.code === "INVALID_WAVE_EFFECT" ? null : message ?? null])];
  };
  async function real(wave: Wave, names: readonly string[], answer: (e: Effect) => EffectResult): Promise<{ result: EffectResult; asked: Effect[] }> {
    const ctx = makeFakeCtx();
    const opened = new Map(names.map((name) => [name, { path: `/runs/${name}`, branch: name }]));
    const asked: Effect[] = [];
    const result = await executeWave(wave, { ctx, opened, perform: async (e) => { asked.push(e); return answer(e); } });
    return { result, asked };
  }

  test("every wave of runs with questions, evictions and stops: the same effects with their answers give the same outcomes", async () => {
    const runs = [
      drive(THREE, { "implement:alpha:0": askingFirst(Q("a")), "merge-check:beta:0": FAIL, "merge-tree:gamma:0": CONFLICT }, { seed: 5 }),
      drive(THREE, { "check:alpha:0": FAIL, "status:beta:0": err("SHELL_FAILED", "spawn") }, { cfg: oneRung(), seed: 9 }),
    ];
    let waves = 0;
    for (const { t } of runs) {
      for (const s of t.steps) {
        if (s.effect.kind !== "runWave" || s.inner === undefined) continue;
        waves++;
        const recorded = [...s.inner];
        const { result, asked } = await real(s.effect, s.effect.branches.map((b) => b.worktree), (e) => {
          const i = recorded.findIndex((x) => JSON.stringify(x.effect) === JSON.stringify(e));
          assert.notEqual(i, -1, `the simulated wave never asked for ${sim.keyOf(e)}`);
          return recorded.splice(i, 1)[0].result;
        });
        assert.equal(recorded.length, 0);
        assert.equal(asked.length, s.inner.length);
        assert.deepEqual(essence(result), essence(s.result));
      }
    }
    assert.ok(waves >= 3, String(waves));
  });

  test("the firewall refuses the same effects", async () => {
    const agent = (over: object): Effect => ({ kind: "agent", label: "implement:a:0", step: "implement", model: "m", prompt: "p", schema: null, worktree: "slice-a", session: null, retries: 0, guides: [], ...over }) as Effect;
    const run = (label: string, worktree: string | null): Effect => ({ kind: "shell", label, cmd: "true", bare: "true", worktree, timeoutMs: 1000 });
    const branch = (id: string, ...effects: Effect[]) => {
      const step = (n: number): ReturnType<Wave["branches"][number]["start"]> =>
        n < effects.length ? { done: false, state: n, effect: effects[n] as never } : { done: true, outcome: { status: "completed", payload: n } };
      return { id, worktree: `slice-${id}`, start: () => step(0), advance: (n: unknown) => step((n as number) + 1) };
    };
    const cases: [string, ReturnType<typeof branch>[], string[]?][] = [
      ["its own worktree", [branch("a", run("x:a:0", "slice-a"))]],
      ["another worktree", [branch("a", run("x:a:0", "slice-b")), branch("b")]],
      ["no worktree", [branch("a", run("x:a:0", null))]],
      ["a worktree never opened", [branch("a", run("x:a:0", "slice-a"))], []],
      ["evidence", [branch("a", { kind: "evidence", label: "l", content: "{}" })]],
      ["a checkpoint", [branch("a", { kind: "phase", name: "x" })]],
      ["a wave in a wave", [branch("a", { kind: "runWave", waveIndex: 1, branches: [] })]],
      ["a write into the launch directory", [branch("a", { kind: "writeFiles", target: "launch", files: { x: "y" }, worktree: null } as unknown as Effect)]],
      ["its own session", [branch("a", agent({ session: "a-a0w0" }))]],
      ["a session of nobody", [branch("a", agent({ session: "z-a0w0" }))]],
      ["a session of the longer id", [branch("a", agent({ session: "a-b-a0w0" })), branch("a-b")]],
      ["the guardian's session", [branch("a", agent({ session: "guardian-g1" }))]],
      ["a guardian on a session of its own", [branch("a", agent({ session: "a-g", step: "guardian" }))]],
      ["one label in two branches", [branch("a", agent({ label: "one" })), branch("b", agent({ label: "one", worktree: "slice-b" }))]],
      ["no branches", []],
      ["one id twice", [branch("a"), branch("a")]],
    ];
    for (const [name, branches, names] of cases) {
      const wave: Wave = { kind: "runWave", waveIndex: 0, branches };
      const known = names ?? [...new Set(branches.map((b) => b.worktree))];
      const simulated = runBranches(wave, new Map(known.map((n) => [n, { path: `/runs/${n}`, branch: n }])), () => shell(0), () => 0);
      assert.deepEqual(essence((await real(wave, known, () => shell(0))).result), essence(simulated.result), name);
    }
  });
});

// ---- whole runs ----

/** Every property of a whole run (AC4, the consults, the waves), and that the machine is a function of its answers. */
function violations(t: Trace): string[] {
  const out = Object.entries({ ...SYNC_PROPERTIES, ...CONSULT_PROPERTIES, ...WAVE_PROPERTIES }).flatMap(([name, check]) => check(t).map((v) => `${name}: ${v}`));
  const plain = (x: Trace): string => JSON.stringify([x.effects.map((e) => (e.kind === "runWave" ? [e.waveIndex, e.branches.map((b) => [b.id, b.worktree, b.priority])] : e)), x.result, x.run]);
  for (const copy of [false, true]) if (plain(sim.replay(t, copy)) !== plain(t)) out.push(`the replay (copy=${String(copy)}) is another run`);
  return out;
}
const shown = (t: Trace): string => `${t.effects.map((e, i) => `  ${i} ${told(e)}`).join("\n")}\n${t.result.status}: ${t.result.message}`;

describe("a wave in a whole run, from the design to finalize", () => {
  const infoOf = (plan: TddPlan, cfg = defaultConfig()): sim.RunInfo => ({ input: sim.baseInput(), cfg, design: DESIGN, plan });
  const rich = (): Trace => sim.runScripted(infoOf(planOf([slice("alpha"), after("beta", "alpha"), after("gamma", "alpha")])), {
    "implement:beta:0": askingFirst(Q("b")), "merge-tree:gamma:0": CONFLICT,
  });

  test("a serial slice, a wave with a question and a conflict: completed, every property holds, no worktree is left", () => {
    const t = rich();
    assert.equal(t.result.status, "completed", shown(t));
    assert.deepEqual(violations(t), [], shown(t));
    assert.deepEqual(idsOf(t.result.slices), ["alpha", "beta", "gamma"]);
    assert.deepEqual(t.result.worktrees, []);
  });

  const at = (t: Trace, key: string): number => {
    const i = t.effects.findIndex((e) => sim.keyOf(e) === key);
    assert.notEqual(i, -1, `${key} is not in the run\n${shown(t)}`);
    return i;
  };
  const swapped = (t: Trace, a: number, b: number): Trace => {
    const [effects, steps] = [[...t.effects], [...t.steps]];
    [effects[a], effects[b]] = [effects[b], effects[a]];
    [steps[a], steps[b]] = [steps[b], steps[a]];
    return { ...t, effects, steps };
  };
  const replaced = (t: Trace, i: number, over: object): Trace => {
    const effect = { ...t.effects[i], ...over } as Effect;
    return { ...t, effects: t.effects.map((e, k) => (k === i ? effect : e)), steps: t.steps.map((s, k) => (k === i ? { ...s, effect } : s)) };
  };
  const inWave = (t: Trace, change: (s: NonNullable<Trace["steps"][number]["inner"]>) => NonNullable<Trace["steps"][number]["inner"]>): Trace =>
    ({ ...t, steps: t.steps.map((s) => (s.inner === undefined ? s : { ...s, inner: change(s.inner) })) });
  const edited = (over: object, when: (e: Effect) => boolean) => (t: Trace): Trace => inWave(t, (inner) => inner.map((s) => (when(s.effect) ? { ...s, effect: { ...s.effect, ...over } as Effect } : s)));
  const labelled = (label: string) => (e: Effect): boolean => sim.keyOf(e) === label;
  const checks = { ...SYNC_PROPERTIES, ...WAVE_PROPERTIES };

  const mutants: [string, string, (t: Trace) => Trace][] = [
    ["the integration worktree opened after the first slice", "every openWorktree before the first slice work", (t) => swapped(t, at(t, "open integration"), at(t, "red-check:alpha:0"))],
    ["the integration worktree opened before the slices phase", "every openWorktree before the first slice work", (t) => swapped(t, at(t, "open integration"), at(t, "phase slices"))],
    ["a landing without an open", "every effect naming a slice after its openWorktree", (t) => replaced(t, at(t, "open integration"), { worktree: "slice-zeta" })],
    ["a branch in a worktree never opened", "every effect naming a slice after its openWorktree", edited({ worktree: "slice-zeta" }, labelled("check:beta:0"))],
    ["a wave before an inline slice has its commit", "slice contiguity from the first implementer effect to the commit", (t) => swapped(t, at(t, "runWave 0"), at(t, "check:alpha:0"))],
    ["a branch whose reviewer is shown the context listing", "the context listing only in recon, design, brief and plan", (t) => edited({ prompt: (t.effects.find((e) => e.kind === "agent" && e.step === "design") as { prompt: string }).prompt }, labelled("final_review:beta:0:1"))(t)],
    ["the first attempt's gate missing in a slice that began again", "gate agents: active gates, list order, gate names", (t) => inWave(t, (inner) => inner.filter((s) => !labelled("pre_review:gamma:1:1")(s.effect)))],
    ["an agent in the integration worktree", "nothing but landings in the integration worktree", (t) => replaced(t, at(t, "implement:alpha:0"), { worktree: "integration" })],
    ["a landing in a slice's worktree", "nothing but landings in the integration worktree", (t) => replaced(t, at(t, "merge-tree:beta:0"), { worktree: "slice-beta" })],
    ["a branch that names its sibling's worktree", "a wave's branches: own worktree, own sessions, no slice twice, none that landed", edited({ worktree: "slice-gamma" }, labelled("check:beta:0"))],
    ["a session of the wave before", "a wave's branches: own worktree, own sessions, no slice twice, none that landed", edited({ session: "beta-a0w7" }, labelled("implement:beta:0"))],
    ["a branch that does not begin on the tip", "a wave's branches: own worktree, own sessions, no slice twice, none that landed", (t) => inWave(t, (inner) => inner.filter((s) => !labelled("start:beta:0")(s.effect)))],
    ["a wave number used twice", "a wave's branches: own worktree, own sessions, no slice twice, none that landed", (t) => replaced(t, at(t, "runWave 1"), { waveIndex: 0 })],
    ["a consult among the landings", "after a wave the consults, then the landings", (t) => swapped(t, at(t, "guardian:-:1"), at(t, "merge-ref:beta:0") - 4)],
    ["an accepted slice that never landed", "every accepted slice moved the integration branch once", (t) => ({ ...t, steps: t.steps.map((s) => (sim.keyOf(s.effect) === "merge-ref:beta:0" ? { ...s, result: shell(1) } : s)) })],
    ["a landed slice that is not accepted", "every accepted slice moved the integration branch once", (t) => ({ ...t, run: { ...t.run, slices: t.run.slices.slice(0, 2) } })],
  ];
  for (const [name, property, mutate] of mutants) {
    test(`the properties see it: ${name}`, () => {
      const t = rich();
      assert.deepEqual(checks[property](t), []);
      assert.notDeepEqual(checks[property](mutate(t)), [], property);
    });
  }
  test("each wave property has a mutant", () => {
    for (const p of Object.keys(WAVE_PROPERTIES)) assert.ok(mutants.some(([, q]) => q === p), p);
  });
});

// ---- any plan, any answers, any interleaving ----

/** A number for `text`, so that an answer depends on what is asked and not on when. */
const seedOf = (seed: number, text: string): number => {
  let h = seed ^ 0x811c9dc5;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return h >>> 0;
};
const POOL = ["bravo", "charlie", "delta", "echo", "foxtrot", "golf"];

interface Generated {
  info: sim.RunInfo;
  policy: () => Policy;
}
/** Run `n`: 2 to 6 slices with any dependencies, listed in any order that names them, and a world in which anything may fail, ask or conflict. */
function generated(n: number): Generated {
  const rng = new sim.Rng(seedOf(0x2b2d, `run ${n}`));
  const cfg = defaultConfig();
  const h = cfg.workflows.hybrid;
  Object.assign(h.concurrency, { local: rng.int(1, 2), cloud: rng.int(1, 3) });
  for (const tier of ["low", "standard", "critical"] as const) h.ladder[tier] = h.ladder[tier].slice(0, rng.int(1, 4));
  h.localRetryCap = rng.int(1, 3);
  Object.assign(h.guardian, { maxRoundsPerTurn: rng.int(1, 2), maxConsults: rng.pick([1, 3, 20, 20, 20]), queueMax: rng.pick([1, 20]), rotateAfterSends: rng.pick([1, 8]), enable: rng.chance(0.93) });
  cfg.slices.maxFiles = rng.pick([1, 8, 8]);
  h.finalizeCleanup = rng.chance(0.3);
  const order = [...POOL].sort(() => (rng.chance(0.5) ? 1 : -1)).slice(0, rng.int(2, 6));
  const density = rng.pick([0, 0.2, 0.5]);
  const built = order.map((id, i) => slice(id, { estImplLines: rng.int(5, 100), dependsOn: order.slice(0, i).filter(() => rng.chance(density)), ...(rng.chance(0.3) ? { files: [`src/${id}.ts`, `lib/${id}.ts`].slice(0, cfg.slices.maxFiles) } : {}) }));
  const plan = planOf(rng.chance(0.5) ? built : [...built].reverse(), rng.chance(0.6) ? "npm test" : null);
  const seed = rng.int(0, 0xffffff);
  const rate = [0, 0.3, 0.7, 1.2][n % 4];
  const policy = (): Policy => {
    /** The paths a ruling gave a slice: its worker edits them from then on. Changed between waves only. */
    const given = new Map<string, string>();
    return (e, key, nth) => {
      const own = new sim.Rng(seedOf(seed, `${key} ${nth}`));
      const [kind, id] = (e.kind === "agent" || e.kind === "shell" ? e.label : key).split(":");
      if (/^(launch-head|languages|slice-head|baseline|score)/.test(kind) || /^(phase|write|open|evidence|checkpoint sdlc-(approve|raise))/.test(key)) return undefined;
      if (e.kind === "agent" && ["recon", "design", "brief", "plan", "plan_review"].includes(e.step)) {
        return e.label === "plan:-:adj" ? ok({ slices: [slice("adj", { covers: ["AC-1"] })], suiteCheck: "npm test" }) : undefined;
      }
      const p = (x: number): boolean => own.chance(x * rate);
      if (e.kind === "agent" && e.step === "guardian") {
        if (e.schema === "queueRuling") return sim.queueRulingAnswer(e.prompt, () => own.pick(["adjustment", "backlog", "moot"]));
        if (p(0.06)) return err("AGENT_FAILED", "the guardian crashed");
        const asker = sim.askingSlice(e.prompt);
        const shift = own.pick([1, 1, 2, 3] as const);
        const path = asker !== null && own.chance(0.5) ? own.pick(["src/shared.ts", ...order.filter((x) => x !== asker).map((x) => `src/${x}.ts`)]) : null;
        if (path !== null && asker !== null) given.set(asker, path);
        const flags = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: shift === 2, needsScope: path !== null };
        return { ok: true, value: { rulings: sim.askedIds(e.prompt).map((q) => sim.s1Ruling(q, { shiftTier: shift, flags, addPaths: path === null ? [] : [{ path, role: "file" }] })) }, contextTokens: 1000 };
      }
      if (key.startsWith("checkpoint sdlc-shift")) return ok({ approved: own.chance(0.8), viewWarning: null });
      if (e.kind === "agent" && (e.step === "implement" || e.step === "fix")) {
        if (own.chance(0.12 + 0.08 * rate)) {
          return asks(...Array.from({ length: own.int(1, 2) }, (_, i) => Q(own.pick(["unit", "name"]), { blocking: own.chance(0.6), kind: own.pick(["gap", "scope"] as const), question: `Question ${i} of ${key} ${nth}?` })));
        }
        return p(0.02) ? err("AGENT_FAILED", "crashed") : undefined;
      }
      if (kind === "status" && given.has(id)) return shell(0, [`src/${id}.ts`, given.get(id), `test/${id}.test.ts`].sort().map((x) => `?? ${x}\u0000`).join(""));
      if (kind === "merge-tree" && p(0.12)) return CONFLICT;
      if ((kind === "merge-check" || kind === "merge-suite") && p(0.12)) return FAIL;
      if (kind === "apply" && p(0.15)) return shell(4);
      if (/^(merge-|sync|start|carry|apply)/.test(kind) && p(0.012)) return own.chance(0.5) ? shell(own.pick([1, 128, null]), "", "fatal: git\n") : err("SHELL_FAILED", "spawn");
      return sim.chaosPolicy(own, rate / 2)(e, key, nth);
    };
  };
  return { info: { input: sim.baseInput({ seed: seed.toString(16).padStart(8, "0") }), cfg, design: DESIGN, plan }, policy };
}

describe("for any plan and any answers, how the branches interleave changes nothing (seeded)", () => {
  const RUNS = 400;
  const SEEDS = [1, 2, 3];
  const count: Record<string, number> = {};
  const saw = (what: string, when: boolean): void => void (count[what] = (count[what] ?? 0) + (when ? 1 : 0));

  test(`${RUNS} runs, ${SEEDS.length} interleavings each: the same effects, answers, facts and result; every accepted slice is in the integration branch once`, () => {
    for (let n = 0; n < RUNS; n++) {
      const { info, policy } = generated(n);
      const repos = SEEDS.map(() => new IntegrationRepo(HEAD));
      const [first, ...others] = SEEDS.map((seed, i) => sim.runScripted(info, {}, policy(), seed, repos[i]));
      const where = `run ${n}\n${shown(first)}`;
      const want = settled({ t: first } as Driven);
      for (const t of others) assert.deepEqual(settled({ t } as Driven), want, where);
      assert.deepEqual(violations(first), [], where);

      const { run, result, steps } = first;
      const [repo] = repos;
      if (run.integration !== null && result.status !== "failed") {
        const held = repo.ancestry();
        for (const s of run.slices) assert.equal(held.filter((c) => c === s.commit).length, 1, `${where}\nslice ${s.id}`);
        assert.equal(held.filter((c) => c !== HEAD && !repo.parents.has(c)).length, run.slices.length, where);
        assert.equal(run.integration.commit, repo.tip, where);
      }
      if (result.status === "completed") assert.deepEqual(idsOf(result.slices), idsOf(run.plan?.slices ?? []), where);

      const asked = steps.map((s) => sim.keyOf(s.effect));
      const waves = steps.flatMap((s) => (s.effect.kind === "runWave" ? [s] : []));
      const partial = steps.find((s) => s.effect.kind === "shell" && s.effect.label.startsWith("partial:"));
      if (waves.length > 0 && result.status !== "completed" && !asked.includes("phase finalize") && !asked.includes("phase adjust")) {
        assert.equal(partial !== undefined, run.slices.length > 0, where);
        if (partial?.effect.kind === "shell") assert.ok(partial.effect.cmd.includes(`'${String(run.integration?.commit)}'`), where);
      }
      const ends = waves.flatMap((s) => (s.result.ok ? [(s.result.value as { outcomes: { id: string; status: string; code?: string }[] }).outcomes] : []));
      if (waves.length > 0 && result.status !== "completed" && !asked.includes("phase finalize") && !asked.includes("phase adjust")) {
        const how = new Map(ends.flat().map((o) => [o.id, o.status])); // how the last branch of each slice ended
        run.slices.forEach((s) => how.delete(s.id));
        const listed = (what: string): string[] => new RegExp(`^${what}: (.*) \\(see`, "m").exec(result.message)?.[1].split(", ") ?? [];
        const [done, open] = [listed("finished, not landed"), listed("unfinished")];
        for (const [id, status] of how) {
          assert.match(result.message, new RegExp(`\\b${id}\\b`), where);
          assert.equal(open.includes(id), status === "paused", `${where}\n${id} ${status}`);
          assert.ok(status === "completed" ? done.includes(id) !== result.message.includes(`slice ${id}: attempt`) : !done.includes(id), `${where}\n${id} ${status}`);
        }
        assert.ok([...done, ...open].every((id) => how.has(id)), where);
        saw("a finished slice of an earlier batch is named", done.some((id) => !ends.at(-1)?.some((o) => o.id === id)));
        saw("an unfinished slice is named", open.length > 0);
      }
      saw(result.status, true);
      saw("a wave", waves.length > 0);
      saw("three branches at once", ends.some((x) => x.length >= 3));
      saw("a branch that asks beside one that is done", ends.some((x) => x.some((o) => o.status === "paused") && x.some((o) => o.status === "completed")));
      saw("two branches that ask", ends.some((x) => x.filter((o) => o.status === "paused").length >= 2));
      saw("a stop beside a landing", ends.some((x) => x.some((o) => o.code === "HUMAN_STOP") && x.some((o) => o.status === "completed")));
      saw("a failure beside a landing", ends.some((x) => x.some((o) => o.code === "SLICE_FAILED") && x.some((o) => o.status === "completed")));
      const inner = waves.flatMap((s) => (s.inner ?? []).map((x) => sim.keyOf(x.effect)));
      saw("a slice begun again", inner.some((k) => /^start:\w+:[1-9]/.test(k)));
      saw("a slice resumed or reworked", inner.some((k) => k.startsWith("carry:")));
      saw("a gate that failed after a merge", steps.some((s) => /^merge-(check|suite):/.test(sim.keyOf(s.effect)) && s.result.ok && (s.result.value as { exitCode: number }).exitCode === 1));
      saw("a scope extended", run.ledger.some((e) => e.scopeDelta.length > 0));
      saw("a consult that stops the run", /^guardian|^the owner|sdlc-shift/.test(result.message));
      saw("an adjustment slice in a wave", inner.some((k) => k.startsWith("start:adj:")));
      saw("a slice inline before a wave", asked.some((k) => k.startsWith("sync:")) && waves.length > 0);
      saw("a serial run", waves.length === 0 && run.slices.length > 1);
    }
  });

  test("the runs reach what they are to cover", () => {
    const least: Record<string, number> = {
      completed: 100, failed: 60, human_stop: 80, "a wave": 250, "three branches at once": 100, "a branch that asks beside one that is done": 100, "two branches that ask": 35,
      "a stop beside a landing": 20, "a failure beside a landing": 15, "a slice begun again": 20, "a slice resumed or reworked": 100, "a gate that failed after a merge": 40,
      "a scope extended": 50, "a consult that stops the run": 12, "an adjustment slice in a wave": 7, "a slice inline before a wave": 12, "a serial run": 18,
      "a finished slice of an earlier batch is named": 2, "an unfinished slice is named": 20,
    };
    for (const [what, min] of Object.entries(least)) assert.ok((count[what] ?? 0) >= min, `${what}: ${count[what] ?? 0} of at least ${min}\n${JSON.stringify(count, null, 1)}`);
  });
});

// ---- through the registered function ----

describe("a wave through the registered function: the real run loop, wave runner and interpreter over a fake pew", () => {
  const scratch = async (f: (tmp: string) => Promise<void>): Promise<void> => {
    const tmp = await mkdtemp(join(tmpdir(), "pi-sdlc-wave-"));
    try {
      await f(tmp);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  };
  /** Beta asks in its red turn; gamma does not merge the first time. */
  const policy: Policy = (e, key, nth) => {
    if (key === "implement:beta:0" && nth === 0) return asks(Q("unit"));
    return key === "merge-tree:gamma:0" && nth === 0 ? CONFLICT : undefined;
  };
  const world = (tmp: string, o: Partial<WorldOptions> = {}): World => makeWorld({ tmp, plan: THREE, policy, ...o });

  test("three slices over two waves: every effect of a branch in its worktree, the landings in the integration's, the consult outside", async () => {
    await scratch(async (tmp) => {
      const w = world(tmp);
      const r = await w.run();
      assert.equal(r.status, "completed", r.message);
      assert.deepEqual(w.interpreted.filter((x) => !x.result.ok), []);
      assert.deepEqual(w.ctx.trace.filter((x) => x.startsWith("parallel")), ["parallel wave-0 @-", "parallel wave-1 @-"]);
      const effects = w.effects();
      const scopes: Record<string, string> = { alpha: ALPHA, beta: BETA, gamma: GAMMA };
      for (const x of effects) {
        const [, kind, id, scope] = /^(?:shell|agent) ([a-z_-]+):([a-z@-]+):\S+ @(\S+)$/.exec(x) ?? [];
        if (kind === undefined || !(id in scopes)) continue;
        const want = kind.startsWith("merge-") ? INTEGRATION : ["ancestry", "keep", "remove", "delete-branch"].includes(kind) ? "-" : /^cleanup/.test(kind) ? INTEGRATION : scopes[id];
        assert.equal(scope, want, x);
      }
      assert.ok(effects.includes("agent guardian:-:1 @-") && effects.includes(`shell merge-ref:gamma:1 @${INTEGRATION}`));
      assert.deepEqual(w.ctx.handleTrace.filter((x) => x.startsWith("create") && !x.includes("guardian")).sort(), [
        `create alpha-a0w0 @${ALPHA}`, `create beta-a0w0 @${BETA}`, `create beta-a0w1 @${BETA}`, `create gamma-a0w0 @${GAMMA}`, `create gamma-a1w1 @${GAMMA}`,
      ]);
    });
  });

  const stops: [string, Partial<WorldOptions>][] = [
    ["killed in the first wave, after a turn of alpha", { killAfter: (e) => sim.keyOf(e) === "red-check:alpha:0" }],
    ["killed after a branch's commit", { killAfter: (e) => sim.keyOf(e) === "commit-id:gamma:0" }],
    ["killed after the consult's guardian send", { killAfter: (e) => sim.keyOf(e) === "guardian:-:1" }],
    ["killed after a merge commit was made", { killAfter: (e) => sim.keyOf(e) === "merge-commit:alpha:0" }],
    ["killed after the integration branch has moved", { killAfter: (e) => sim.keyOf(e) === "merge-ref:alpha:0" }],
    ["killed after the partial branch has moved", { killAfter: (e) => sim.keyOf(e) === "keep:alpha:0" }],
    ["killed in the second wave, after the carry", { killAfter: (e) => sim.keyOf(e) === "carry:beta:0" }],
    ["shut down during a check of a branch", { interruptAt: (x) => x === "shell check:beta:0" }],
    ["shut down during a branch's red turn", { interruptAt: (x) => x === "agent implement:gamma:0" }],
    ["shut down during a gate after a merge", { interruptAt: (x) => x === "shell merge-check:alpha:0" }],
    ["shut down while the integration branch moves", { interruptAt: (x) => x === "shell merge-ref:alpha:0" }],
  ];
  for (const [name, stop] of stops) {
    test(`${name}, then resumed: the result and the ledger of a run that was not`, async () => {
      await scratch(async (tmp0) => {
        const whole = world(tmp0, { pew: { disk: pewDisk(), name: "p0" } });
        const done = await whole.run();
        assert.equal(done.status, "completed", done.message);
        await scratch(async (tmp) => {
          const disk = pewDisk();
          const cut: unknown = await world(tmp, { pew: { disk, name: "p1" }, ...stop }).run().catch((e: unknown) => e);
          assert.ok(cut instanceof Killed || (cut as { code?: unknown }).code === "CANCELLED", JSON.stringify(cut));
          const again = world(tmp, { pew: { disk, name: "p2" } });
          const r = await again.run();
          const plain = (x: unknown, dir: string): string => JSON.stringify(x).replaceAll(dir, "<tmp>");
          assert.equal(plain(r, tmp), plain(done, tmp0));
          const ledger = (x: World): Promise<string> => readFile(join(x.launchDir, "ledger.json"), "utf8");
          assert.equal(await ledger(again), await ledger(whole));
        });
      });
    });
  }
});

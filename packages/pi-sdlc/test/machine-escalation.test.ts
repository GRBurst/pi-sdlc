// The slices phase, escalation (spec §3 R3, R4, row 7, §5.2, §9, §15; plan M1.13): what follows a failed attempt.
// The machine is scripted as in machine-slice.test.ts, but by label: every effect gets its default answer (the
// happy path) unless the script names its label, and a list answers the label's n-th occurrence in order (`null`
// keeps the default). Every state is round-tripped through JSON and frozen before it is advanced, so that the
// plain-data and no-mutation properties hold for every trace here. The expected traces are written by hand; the
// production builders (prompts, commands) serve only as wiring oracles for the text of one effect.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { gitCmd, readCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { createMachine } from "../src/core/machine.ts";
import { phaseSlices } from "../src/core/phase-slices.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { fixPrompt, implementPrompt } from "../src/core/prompts.ts";
import type { PromptExtras } from "../src/core/prompts.ts";
import { finish, handOver, initialFacts } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import type { CheckRecord, Design, Effect, EffectResult, Finding, Flag, Review, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { partialCmd, partialGone, partialUnknown, staged } from "./support/sim.ts";
import { USAGE } from "./support/usage-fixture.ts";

const INPUT: RunInput = { task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  requirements: [{ id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" }],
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
const BETA = slice("beta", { dependsOn: ["alpha"] }); // the plans here mean a serial run, and say so
const ONE: TddPlan = { slices: [ALPHA], suiteCheck: "npm test" };
const TWO: TddPlan = { slices: [ALPHA, BETA], suiteCheck: "npm test" };
const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
/** The id a slice's commit has, 40 hex digits. */
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);
const MOVED = "feedfacefeedfacefeedfacefeedfacefeedface";

/** The one record an accepted slice has: its check, which passed (at the accepted attempt). */
const CHECKED: CheckRecord = {
  gateId: "slice_gate", scope: "slice_gate", status: "PASS", exitCode: 0, durationMs: 0, command: null, skipReason: null, artifactSha256: null, failureSignature: null,
};

const PASS: Review = { verdict: "pass", findings: [] };
const finding = (message: string, file = "src/alpha.ts"): Finding => ({ severity: "blocker", file, message });
const blocker = (message: string, file = "src/alpha.ts"): Review => ({ verdict: "fail", findings: [finding(message, file)] });

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });
const porcelain = (...entries: string[]): string => entries.map((e) => `${e}\u0000`).join("");
const report = (claimedPassed = false, summary = "did it") => ok({ claimedPassed, summary });
const headOut = (ref: string, head: string, descends = true): string => `${ref}\n${head}\n${descends ? 1 : 0}\n`;

const fileDiff = (path: string, lines: number): string =>
  [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`),
  ].join("\n") + "\n";
const diffOf = (id: string): string => fileDiff(`src/${id}.ts`, 3) + fileDiff(`test/${id}.test.ts`, 3);

/** What the script says per label: one answer for every occurrence, or a list for the 1st, 2nd, … (`null`: the default). */
type Script = Record<string, EffectResult | (EffectResult | null)[]>;

/** The answer of the happy path to `e`. */
function fallback(e: Effect): EffectResult {
  switch (e.kind) {
    case "phase":
    case "evidence": return ok(null);
    case "usage": return ok({ usage: USAGE, usageError: null });
    case "agent": return e.step === "implement" || e.step === "fix" ? report() : ok(structuredClone(PASS));
    case "shell": {
      const [kind, id] = e.label.split(":");
      const base = /(?:is-ancestor|reset -q --hard|reset -q --soft) '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "no base in the command";
      switch (kind) {
        case "head":
        case "verify": return shell(0, headOut(`refs/heads/${branchOf(id)}`, base));
        case "status": return shell(0, porcelain(`?? src/${id}.ts`, `?? test/${id}.test.ts`));
        case "diff": return shell(0, staged(diffOf(id)));
        case "fix-diff": return shell(0, diffOf(id));
        case "commit-id": return shell(0, `${shaOf(id)}\n`);
        case "red-check": return shell(1, "FAIL: nothing implemented\n");
        case "merge":
        case "uncommit":
        case "fold":
        case "reset":
        case "check":
        case "suite":
        case "commit":
        case "keep":
        case "partial": return shell(0);
        default: throw new Error(`the slices phase emitted a shell effect labelled ${e.label}`);
      }
    }
    default: throw new Error(`the slices phase emitted a ${e.kind} effect`);
  }
}

const labelOf = (e: Effect): string => (e.kind === "phase" ? `phase:${e.name}` : "label" in e ? e.label : e.kind);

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

const opened = (plan: TddPlan, tier: Tier = "standard"): Partial<RunFacts> => ({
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

const deepFreeze = <T>(x: T): T => {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
};

interface Options {
  cfg?: SdlcConfig;
  plan?: TddPlan;
  tier?: Tier;
  /** Facts the stand-in plan phase hands over besides the opened plan. */
  facts?: Partial<RunFacts>;
}

interface Driven {
  effects: Effect[];
  trace: string[];
  result: SdlcResult;
  seen: RunFacts[];
  /** The state each effect was asked in (before its answer). */
  states: RunState[];
}

function drive(script: Script = {}, o: Options = {}): Driven {
  const cfg = o.cfg ?? defaultConfig();
  const seen: RunFacts[] = [];
  const m = createMachine({ design: stubPlan({ ...opened(o.plan ?? ONE, o.tier), ...o.facts }), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize(seen) });
  const used = new Map<string, number>();
  const answer = (e: Effect): EffectResult => {
    const label = labelOf(e);
    const n = used.get(label) ?? 0;
    used.set(label, n + 1);
    const scripted = script[label];
    const picked = Array.isArray(scripted) ? (scripted[n] ?? null) : (scripted ?? null);
    return picked ?? fallback(e);
  };
  const effects: Effect[] = [];
  const states: RunState[] = [];
  let adv: Advance = m.start(INPUT, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 200, "the run does not end");
    effects.push(adv.effect);
    // Plain data: a copy through JSON is the same state, and advancing the copy needs no more than it holds.
    const copy: RunState = deepFreeze(JSON.parse(JSON.stringify(adv.state)));
    assert.deepEqual(copy, adv.state);
    states.push(copy);
    adv = m.advance(copy, answer(adv.effect), cfg);
  }
  return { effects, trace: effects.map(tag), result: adv.result, seen, states };
}

/** A run that ends at the hand-over to finalize. */
function finalized(script: Script = {}, o: Options = {}) {
  const d = drive(script, o);
  assert.equal(d.result.message.split("\n", 1)[0], "finalize stub", `the run reached finalize: ${d.result.message}`);
  assert.equal(d.seen.length, 1);
  return { ...d, run: d.seen[0] };
}

const agentOf = (effects: readonly Effect[], label: string, nth = 0): Extract<Effect, { kind: "agent" }> => {
  const e = effects.filter((x) => x.kind === "agent" && x.label === label)[nth];
  if (e === undefined || e.kind !== "agent") throw new Error(`no agent effect ${label} #${nth}`);
  return e;
};
const shellOf = (effects: readonly Effect[], label: string): Extract<Effect, { kind: "shell" }> => {
  const e = effects.find((x) => x.kind === "shell" && x.label === label);
  if (e === undefined || e.kind !== "shell") throw new Error(`no shell effect ${label}`);
  return e;
};

const sh = (label: string, id = "alpha"): string => `shell ${label} @slice-${id}`;
const ag = (label: string, id = "alpha"): string => `agent ${label} @slice-${id}`;
const ev = (label: string): string => `evidence ${label}`;

/** Attempt 0 up to the effect that answers the first failure: the red turn, its check, the green turn. */
const redGreen = (id: string, a: number): string[] => [ag(`implement:${id}:${a}`, id), sh(`red-check:${id}:${a}`, id), ag(`implement:${id}:${a}`, id)];
/** The gates from the checkout read to the commit of an attempt that passes (standard tier: `pre_review` only at a = 0). */
const accepted = (id: string, a: number): string[] => [
  sh(`head:${id}:${a}`, id), sh(`status:${id}:${a}`, id), sh(`check:${id}:${a}`, id), sh(`suite:${id}:${a}`, id), sh(`diff:${id}:${a}`, id),
  ...(a === 0 ? [ag(`pre_review:${id}:${a}:1`, id), ev(`review:pre_review:${id}:${a}`)] : []),
  ag(`final_review:${id}:${a}:1`, id), ev(`review:final_review:${id}:${a}`),
  sh(`commit:${id}:${a}`, id), sh(`commit-id:${id}:${a}`, id), `shell keep:${id}:${a} @-`,
];
/** A fix attempt up to the gate `last` (the effects from the staged diff read to the failing one). */
const fixTo = (id: string, a: number, last: "check" | "status" | "head"): string[] => {
  const gates = [`head:${id}:${a}`, `status:${id}:${a}`, `check:${id}:${a}`];
  return [sh(`fix-diff:${id}:${a}`, id), ag(`fix:${id}:${a}`, id), ...gates.slice(0, gates.findIndex((g) => g.startsWith(last)) + 1).map((l) => sh(l, id))];
};

const DIFF_CMD = "git add -A && git -c diff.suppressBlankEmpty=false -c diff.renames=true -c diff.orderFile=/dev/null -c core.quotePath=true diff --cached --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv";
const FIX = (n: number): string => `sdlc-hybrid-fix${n}`;
/** The extras of alpha's prompts here, from the fixtures: the standard tier, AC-1, nothing in force, no flag, the guardian on. */
const extras = (over: Partial<PromptExtras> = {}): PromptExtras => ({ tier: "standard", covers: DESIGN.requirements, inForce: [], flags: [], guardian: true, ...over });
const EX = extras();
/** A failing check's output per attempt, so that no two attempts have one signature. */
const WORDS = ["zero", "one", "two", "three", "four", "five"];
const failing = (upTo: number, id = "alpha", step = "check"): Script =>
  Object.fromEntries(WORDS.slice(0, upTo + 1).map((w, a) => [`${step}:${id}:${a}`, shell(1, `failure ${w}\n`)]));

describe("a failed attempt is followed by a fix on the next rung (spec §3 row 7, §5.2)", () => {
  test("check_failed at attempt 0: the staged diff is read, the fix turn runs on rung 1, the slice is accepted at attempt 1", () => {
    const { trace, run } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.deepEqual(trace, [
      "phase slices", ...redGreen("alpha", 0), sh("head:alpha:0"), sh("status:alpha:0"), sh("check:alpha:0"),
      ...fixTo("alpha", 1, "check").slice(0, 2), ...accepted("alpha", 1),
    ]);
    assert.deepEqual(run.slices, [{ id: "alpha", commit: shaOf("alpha"), implLines: 3, audited: false, attempts: 2, finalModel: "local/deep:xhigh", checks: [CHECKED] }]);
  });

  test("the fix agent: the §5.2 prompt (kind, check tail, diff as read), the rung's model, the handle <id>-f<attempt>, the slice's scope", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.deepEqual(agentOf(effects, "fix:alpha:1"), {
      kind: "agent", label: "fix:alpha:1", step: "fix", model: FIX(1),
      prompt: fixPrompt(INPUT, ALPHA, { kind: "check_failed", detail: "boom\n" }, [], diffOf("alpha"), "npm test", EX),
      schema: "impl", worktree: "slice-alpha", session: "alpha-f1", retries: 0, guides: ["typescript"],
    });
  });

  test("the fix agent carries the guides of the slice's languages for the step fix, whatever languages the run has (spec §6, M6.20)", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n") }, { facts: { languages: ["rust", "nix"] } });
    assert.deepEqual(agentOf(effects, "fix:alpha:1").guides, ["typescript"]);
    const cfg = defaultConfig();
    cfg.languages.guides[2].steps = ["implement"]; // typescript: not for fix
    cfg.languages.guides[1].steps = ["fix"]; // nix: for fix, but not the slice's language
    const other = finalized({ "check:alpha:0": shell(1, "boom\n") }, { cfg });
    assert.deepEqual(agentOf(other.effects, "fix:alpha:1").guides, []);
    assert.deepEqual(agentOf(other.effects, "implement:alpha:0", 0).guides, ["typescript"]);
  });

  test("the fix handle is <sliceId>-f<attempt>, one per fix, none shared with an implement handle", () => {
    const { effects } = finalized({ ...failing(1) });
    const fixes = effects.filter((e) => e.kind === "agent" && e.step === "fix");
    assert.deepEqual(fixes.map((e) => e.kind === "agent" && [e.label, e.session]), [["fix:alpha:1", "alpha-f1"], ["fix:alpha:2", "alpha-f2"]]);
    const handles = effects.flatMap((e) => (e.kind === "agent" && e.session !== null ? [e.session] : []));
    assert.deepEqual([...new Set(handles)].sort(), ["alpha-a0", "alpha-f1", "alpha-f2"]);
  });

  test("the fix prompt lists the slice's covered requirements and the decisions in force, as the implement prompts do", () => {
    const entry = {
      qid: "q1", ref: "w1", sources: [{ step: "implement" as const, sliceId: "alpha", attempt: 0, turn: "green" as const, gate: null, chunk: null }],
      question: { id: "w1", blocking: true, kind: "gap" as const, question: "Which unit?", evidence: "", proposedDefault: "seconds" },
      ruling: {
        id: "q1", shiftTier: 2 as const,
        flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
        addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "fine", escalate: false, escalateReason: "",
        reversibility: "easy" as const, impactedIds: [], options: [], wouldChange: "",
      },
      shift: 2 as const, route: "guardian" as const, decision: "answered" as const, decidedBy: "guardian" as const, scopeDelta: [], consult: 1, generation: 1,
    };
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n") }, { facts: { ledger: [entry] } });
    const ex = extras({ inForce: ["q1 S2 guardian answered: ms → seconds"] });
    const fix = agentOf(effects, "fix:alpha:1");
    assert.equal(fix.prompt, fixPrompt(INPUT, ALPHA, { kind: "check_failed", detail: "boom\n" }, [], diffOf("alpha"), "npm test", ex));
    assert.ok(fix.prompt.includes("- AC-1 (ac): --context a.md b.md copies both\n"));
    assert.ok(fix.prompt.includes("- q1 S2 guardian answered: ms → seconds"));
    const off = defaultConfig();
    off.workflows.hybrid.guardian.enable = false;
    const quiet = finalized({ "check:alpha:0": shell(1, "boom\n") }, { cfg: off });
    assert.equal(agentOf(quiet.effects, "fix:alpha:1").prompt, fixPrompt(INPUT, ALPHA, { kind: "check_failed", detail: "boom\n" }, [], diffOf("alpha"), "npm test", extras({ guardian: false })));
  });

  test("the staged diff is read in the slice's scope, as the gate reads it", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.deepEqual(shellOf(effects, "fix-diff:alpha:1"), { kind: "shell", label: "fix-diff:alpha:1", worktree: "slice-alpha", ...readCmd(DIFF_CMD) });
  });

  test("a fix keeps the tree: no reset, no clean, no red turn", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.equal(effects.some((e) => e.kind === "shell" && !e.label.startsWith("commit:") && /reset|clean/.test(e.cmd)), false, "no reset or clean but the commit's fold (v0.2.1)");
    assert.equal(effects.filter((e) => e.kind === "agent" && e.step === "implement").length, 2);
  });

  test("the fix prompt carries the findings of every blocking chunk of the gate, sorted into the detail", () => {
    const cfg = defaultConfig();
    cfg.review.chunkLines = 5;
    const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
    const plan: TddPlan = { slices: [wide], suiteCheck: "npm test" };
    const wideDiff = fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3);
    const script: Script = {
      "status:alpha:0": shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")),
      "diff:alpha:0": shell(0, staged(wideDiff)),
      "fix-diff:alpha:1": shell(0, wideDiff),
      "status:alpha:1": shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts")),
      "diff:alpha:1": shell(0, staged(wideDiff)),
      "pre_review:alpha:0:1": ok(blocker("b second")),
      "pre_review:alpha:0:2": ok(blocker("a first", "src/alpha2.ts")),
    };
    const { effects } = finalized(script, { cfg, plan });
    const found = [finding("b second"), finding("a first", "src/alpha2.ts")];
    assert.equal(
      agentOf(effects, "fix:alpha:1").prompt,
      fixPrompt(INPUT, wide, { kind: "pre_review_blocked", detail: "pre_review: a first\nb second" }, found, wideDiff, "npm test", EX),
    );
  });

  test("AC-1: the majors of every chunk of the failed gate reach the fix beside its blockers; the failure is the blocker's alone", () => {
    const cfg = defaultConfig();
    cfg.review.chunkLines = 5;
    const wide = slice("alpha", { files: ["src/alpha.ts", "src/alpha2.ts"] });
    const plan: TddPlan = { slices: [wide], suiteCheck: "npm test" };
    const wideDiff = fileDiff("src/alpha.ts", 4) + fileDiff("src/alpha2.ts", 4) + fileDiff("test/alpha.test.ts", 3);
    const passing: Review = { verdict: "pass", findings: [{ severity: "major", file: "src/alpha2.ts", message: "the error is swallowed" }, { severity: "minor", file: "src/alpha2.ts", message: "a name" }] };
    const world = (second: Review): Script => ({
      ...Object.fromEntries([0, 1].flatMap((a) => [
        [`status:alpha:${a}`, shell(0, porcelain("?? src/alpha.ts", "?? src/alpha2.ts", "?? test/alpha.test.ts"))], [`diff:alpha:${a}`, shell(0, staged(wideDiff))],
      ])),
      "fix-diff:alpha:1": shell(0, wideDiff),
      "final_review:alpha:0:1": ok(blocker("one assertion too few")),
      "final_review:alpha:0:2": ok(second),
    });
    const { effects } = finalized(world(passing), { cfg, plan });
    const { prompt } = agentOf(effects, "fix:alpha:1");
    const detail = "final_review: one assertion too few";
    assert.equal(prompt, fixPrompt(INPUT, wide, { kind: "final_review_blocked", detail, also: passing.findings.slice(0, 1) }, [finding("one assertion too few")], wideDiff, "npm test", EX));
    assert.ok(prompt.includes('Why the attempt failed:\n- [blocker] "src/alpha.ts": one assertion too few\n\nAlso found: fix what is right\n- [major] "src/alpha2.ts": the error is swallowed\n'), prompt);
    const failures = [passing, PASS].map((second) =>
      drive(world(second), { cfg, plan }).states.flatMap((x) => (x.sub as { w?: { history: { failure: unknown }[] } } | null)?.w?.history.map((h) => h.failure) ?? [])[0]);
    assert.notEqual(failures[0], undefined);
    assert.deepEqual(failures[0], failures[1], "the signature of the blocker alone");
  });

  describe("the majors of a gate that passed before the attempt failed reach the fix", () => {
    const leaves: Script = { "pre_review:alpha:0:1": ok({ verdict: "pass", findings: [{ severity: "major", file: "src/alpha.ts", message: "the token is logged" }] }) };
    const LINE = '- [major] "src/alpha.ts": the token is logged\n';
    test("a later gate blocks: before its own majors", () => {
      const own: Review = { verdict: "fail", findings: [finding("wrong exit code"), { severity: "major", file: "src/alpha.ts", message: "no test of it" }] };
      const { prompt } = agentOf(finalized({ ...leaves, "final_review:alpha:0:1": ok(own) }).effects, "fix:alpha:1");
      assert.ok(prompt.includes(`Why the attempt failed:\n- [blocker] "src/alpha.ts": wrong exit code\n\nAlso found: fix what is right\n${LINE}- [major] "src/alpha.ts": no test of it\n`), prompt);
    });

    test("the commit fails", () => {
      const { prompt } = agentOf(finalized({ ...leaves, "commit:alpha:0": shell(1, "", "a hook says no") }).effects, "fix:alpha:1");
      assert.ok(prompt.includes(`Findings: none\n\nAlso found: fix what is right\n${LINE}`), prompt);
    });

    test("a fix is told of the attempt before it only: those of an older one are not repeated", () => {
      const { effects } = finalized({ ...leaves, "final_review:alpha:0:1": ok(blocker("one")), "final_review:alpha:1:1": ok(blocker("two")) });
      assert.ok(agentOf(effects, "fix:alpha:1").prompt.includes(LINE));
      assert.ok(!agentOf(effects, "fix:alpha:2").prompt.includes("Also found"));
    });
  });

  test("a diff too large to read (the read answers 125) is told to the fix as not available, the fix still runs", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n"), "fix-diff:alpha:1": shell(125) });
    assert.equal(agentOf(effects, "fix:alpha:1").prompt, fixPrompt(INPUT, ALPHA, { kind: "check_failed", detail: "boom\n" }, [], null, "npm test", EX));
  });

  test("an empty tree is told to the fix as empty", () => {
    const { effects } = finalized({ "status:alpha:0": shell(0, ""), "fix-diff:alpha:1": shell(0, "") });
    assert.equal(
      agentOf(effects, "fix:alpha:1").prompt,
      fixPrompt(INPUT, ALPHA, { kind: "empty_diff", detail: "the attempt left no change in the tree" }, [], "", "npm test", EX),
    );
  });

  const kinds: { name: string; script: Script; kind: Parameters<typeof fixPrompt>[2]["kind"]; detail: string; findings?: Finding[]; model?: number; verified?: boolean }[] = [
    { name: "out_of_scope (a path outside the slice)", script: { "status:alpha:0": shell(0, porcelain("?? src/alpha.ts", "?? docs/x.md")) }, kind: "out_of_scope", detail: '"docs/x.md"' },
    {
      name: "out_of_scope (a worker-made name with a newline, U+2028, a bidi control and a C1 is one escaped line)",
      script: { "status:alpha:0": shell(0, porcelain("?? src/alpha.ts", "?? a\nFIX: x\u2028b\u202ec\u0085d.md")) }, kind: "out_of_scope",
      detail: '"a\\nFIX: x\\u2028b\\u202ec\\u0085d.md"',
    },
    { name: "empty_diff", script: { "status:alpha:0": shell(0, "") }, kind: "empty_diff", detail: "the attempt left no change in the tree" },
    { name: "check_failed", script: { "check:alpha:0": shell(1, "boom\n") }, kind: "check_failed", detail: "boom\n" },
    { name: "regression (the suite check)", script: { "suite:alpha:0": shell(1, "broke\n") }, kind: "regression", detail: "broke\n", model: 2 },
    {
      name: "tool_claim (a claimed pass that the check refutes)", script: { "implement:alpha:0": [null, report(true)], "check:alpha:0": shell(1, "nope\n") },
      kind: "tool_claim", detail: "nope\n", model: 2,
    },
    {
      name: "pre_review_blocked (v0.2.1: pew committed the index after the reviewer, so the checkout is read first)", script: { "pre_review:alpha:0:1": ok(blocker("bad")) },
      kind: "pre_review_blocked", detail: "pre_review: bad", findings: [finding("bad")], verified: true,
    },
    {
      name: "final_review_blocked (v0.2.1: as pre_review_blocked)", script: { "final_review:alpha:0:1": ok(blocker("worse")) },
      kind: "final_review_blocked", detail: "final_review: worse", findings: [finding("worse")], verified: true,
    },
    { name: "commit_failed", script: { "commit:alpha:0": shell(1, "hook says no\n") }, kind: "commit_failed", detail: "hook says no\n", verified: true },
  ];
  for (const k of kinds) {
    test(`${k.name}: a fix on rung ${k.model ?? 1} with the kind, the detail and the findings`, () => {
      const { effects, trace } = finalized(k.script);
      const fix = agentOf(effects, "fix:alpha:1");
      assert.equal(fix.prompt, fixPrompt(INPUT, ALPHA, { kind: k.kind, detail: k.detail }, k.findings ?? [], diffOf("alpha"), "npm test", EX));
      assert.equal(fix.model, FIX(k.model ?? 1));
      assert.equal(trace.at(trace.indexOf(ag("fix:alpha:1")) - 1), sh("fix-diff:alpha:1"));
      assert.equal(trace.includes(sh("verify:alpha:1")), k.verified === true, "the checkout is read first only after the failures that come before its read");
      if (k.verified === true) assert.equal(trace.at(trace.indexOf(sh("fix-diff:alpha:1")) - 1), sh("verify:alpha:1"));
    });
  }

  test("a commit that failed after the ref moved (a hook ended by the timeout): verified and folded before the diff is read, so the fix sees the work", () => {
    const moved = shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED));
    const { trace, effects } = finalized({ "commit:alpha:0": shell(124, "", ""), "verify:alpha:1": moved });
    const i = trace.indexOf(sh("commit:alpha:0"));
    assert.deepEqual(trace.slice(i, i + 5), [sh("commit:alpha:0"), sh("verify:alpha:1"), sh("fold:alpha:1"), sh("fix-diff:alpha:1"), ag("fix:alpha:1")]);
    assert.deepEqual(shellOf(effects, "fold:alpha:1"), { kind: "shell", label: "fold:alpha:1", worktree: "slice-alpha", ...gitCmd(`git reset -q --soft '${HEAD}'`) });
  });

  test("a gate that blocks stores its evidence before the fix: the label carries the attempt; the checkout is read next (v0.2.1)", () => {
    const { trace } = finalized({ "pre_review:alpha:0:1": ok(blocker("bad")) });
    const i = trace.indexOf(ag("pre_review:alpha:0:1"));
    assert.deepEqual(trace.slice(i, i + 4), [ag("pre_review:alpha:0:1"), ev("review:pre_review:alpha:0"), sh("verify:alpha:1"), sh("fix-diff:alpha:1")]);
  });

  test("v0.2.1: a gate that blocks after pew committed the index (HEAD ahead of the base): folded before the diff is read, so the fix sees the work", () => {
    const moved = shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED));
    for (const gate of ["pre_review", "final_review"]) {
      const { trace, effects } = finalized({ [`${gate}:alpha:0:1`]: ok(blocker("bad")), "verify:alpha:1": moved });
      const i = trace.indexOf(ev(`review:${gate}:alpha:0`));
      assert.deepEqual(trace.slice(i, i + 5), [ev(`review:${gate}:alpha:0`), sh("verify:alpha:1"), sh("fold:alpha:1"), sh("fix-diff:alpha:1"), ag("fix:alpha:1")], gate);
      assert.deepEqual(shellOf(effects, "fold:alpha:1"), { kind: "shell", label: "fold:alpha:1", worktree: "slice-alpha", ...gitCmd(`git reset -q --soft '${HEAD}'`) });
    }
  });

  test("v0.2.1: a gate that blocks and a checkout off the slice's branch at its read: human_stop, nothing reset or folded", () => {
    const { result, trace } = drive({ "final_review:alpha:0:1": ok(blocker("bad")), "verify:alpha:1": shell(0, headOut("refs/heads/other", MOVED)) });
    assert.equal(result.status, "human_stop");
    assert.ok(result.message.startsWith(`checkout of slice alpha before attempt 1: the checkout left branch ${branchOf("alpha")} (attempt 0 failed with final_review_blocked: final_review: bad)`), result.message);
    assert.equal(trace.some((t) => /shell (reset|fold|fix-diff)/.test(t)), false);
  });

  test("the first-attempt gate does not run at attempt 1; the other gates and their evidence carry the attempt", () => {
    const { trace } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.equal(trace.some((t) => t.includes("pre_review:alpha:1")), false);
    assert.ok(trace.includes(ev("review:final_review:alpha:1")));
  });

  test("an audit gate that blocks is audit_blocked, and the fix sees it", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard.push({ name: "audit", step: "audit", role: "audit", when: "every_attempt", sample: 1 });
    const { effects, run } = finalized({ "audit:alpha:0:1": ok(blocker("audit says no")) }, { cfg });
    assert.equal(
      agentOf(effects, "fix:alpha:1").prompt,
      fixPrompt(INPUT, ALPHA, { kind: "audit_blocked", detail: "audit: audit says no" }, [finding("audit says no")], diffOf("alpha"), "npm test", EX),
    );
    assert.equal(run.slices[0].audited, true);
  });

  test("a fix turn that is answered with something that is no ImplReport fails the run, naming the turn", () => {
    const { result } = drive({ "check:alpha:0": shell(1, "boom\n"), "fix:alpha:1": ok({ nope: 1 }) });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "fix turn of slice alpha (attempt 1): unexpected result (an ImplReport)");
  });

  test("any other failure of the fix turn's effect fails the run, naming the turn", () => {
    const { result } = drive({ "check:alpha:0": shell(1, "boom\n"), "fix:alpha:1": err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "fix turn of slice alpha (attempt 1): CANCELLED: stopped");
  });

  test("the staged diff read that fails fails the run (an environment fault), one that answers 125 does not", () => {
    const { result, trace } = drive({ "check:alpha:0": shell(1, "boom\n"), "fix-diff:alpha:1": shell(128, "", "fatal: broken index\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "staged diff of slice alpha before attempt 1 exited 128: fatal: broken index");
    assert.equal(trace.at(-2), sh("fix-diff:alpha:1"));
  });

  test("a fix is a turn of its own: its report goes through the checkout read and every gate of R3", () => {
    const { trace } = finalized({ "check:alpha:0": shell(1, "boom\n"), "fix:alpha:1": report(false, "fixed it") });
    assert.deepEqual(trace.slice(trace.indexOf(ag("fix:alpha:1")), trace.indexOf(ag("fix:alpha:1")) + 6), [
      ag("fix:alpha:1"), sh("head:alpha:1"), sh("status:alpha:1"), sh("check:alpha:1"), sh("suite:alpha:1"), sh("diff:alpha:1"),
    ]);
  });

  test("a fix turn that committed is folded back into the index before the gates (R3), as after the green turn", () => {
    const { trace, effects } = finalized({ "check:alpha:0": shell(1, "boom\n"), "head:alpha:1": shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED)) });
    const i = trace.indexOf(ag("fix:alpha:1"));
    assert.deepEqual(trace.slice(i, i + 4), [ag("fix:alpha:1"), sh("head:alpha:1"), sh("uncommit:alpha:1"), sh("status:alpha:1")]);
    assert.deepEqual(shellOf(effects, "uncommit:alpha:1"), { kind: "shell", label: "uncommit:alpha:1", worktree: "slice-alpha", ...gitCmd(`git reset -q --soft '${HEAD}'`) });
  });

  test("v0.2.1 review M1: a green turn that left the branch is out_of_scope, and the checkout is read again before the next attempt: still out of bounds, human_stop, no fix in a checkout the run does not own", () => {
    const left = shell(0, headOut("refs/heads/other", MOVED));
    const { result, trace } = drive({ "head:alpha:0": left, "verify:alpha:1": left });
    const detail = `the checkout left branch ${branchOf("alpha")}`;
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, `checkout of slice alpha before attempt 1: ${detail} (attempt 0 failed with out_of_scope: ${detail})`);
    const i = trace.indexOf(sh("head:alpha:0"));
    assert.deepEqual(trace.slice(i, i + 2), [sh("head:alpha:0"), sh("verify:alpha:1")]);
    assert.equal(trace.some((t) => /fix|reset|fold|uncommit/.test(t)), false, trace.join("\n"));
  });

  test("v0.2.1 review M1: a fix turn that left the branch, or whose HEAD is no descendant of the base, is out_of_scope; the checkout read before the next attempt stops the slice (human_stop), no further fix", () => {
    const left = shell(0, headOut("refs/heads/other", HEAD));
    const unrelated = shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED, false));
    for (const [head, detail] of [[left, `the checkout left branch ${branchOf("alpha")}`], [unrelated, `HEAD is not a descendant of ${HEAD}`]] as const) {
      const { result, trace } = drive({ "check:alpha:0": shell(1, "boom\n"), "head:alpha:1": head, "verify:alpha:2": head });
      assert.equal(result.status, "human_stop", detail);
      assert.equal(result.message, `checkout of slice alpha before attempt 2: ${detail} (attempt 1 failed with out_of_scope: ${detail})`);
      assert.equal(trace.indexOf(sh("verify:alpha:2")), trace.indexOf(sh("head:alpha:1")) + 1, detail);
      assert.equal(trace.some((t) => t.includes("fix-diff:alpha:2") || t.includes("fix:alpha:2")), false, detail);
    }
  });


  test("a turn of the second slice fixes in its own scope, and its base for the checkout is the first slice's commit", () => {
    const { trace, effects } = finalized({ "check:beta:0": shell(1, "boom\n"), "fix:beta:1": report(), "head:beta:1": shell(0, headOut(`refs/heads/${branchOf("beta")}`, MOVED)) }, { plan: TWO });
    assert.ok(trace.includes(sh("fix-diff:beta:1", "beta")));
    assert.deepEqual(shellOf(effects, "uncommit:beta:1").cmd, `git reset -q --soft '${shaOf("alpha")}'`);
  });
});

describe("not_red: the next attempt is red-first, on a tree reset to the slice's base (R4)", () => {
  const RED_FIRST = (a: number): string[] => [sh(`verify:alpha:${a}`), sh(`reset:alpha:${a}`)];

  test("a check that passes before any code: verify the checkout, reset to the base, then the red turn of attempt 1 on rung 1", () => {
    const { trace, effects, run } = finalized({ "red-check:alpha:0": shell(0, "1 test passed\n") });
    assert.deepEqual(trace, [
      "phase slices", ag("implement:alpha:0"), sh("red-check:alpha:0"), ...RED_FIRST(1),
      ag("implement:alpha:1"), sh("red-check:alpha:1"), ag("implement:alpha:1"), ...accepted("alpha", 1),
    ]);
    assert.equal(agentOf(effects, "implement:alpha:1", 0).model, FIX(1));
    assert.equal(agentOf(effects, "implement:alpha:1", 0).session, "alpha-a1");
    assert.equal(agentOf(effects, "implement:alpha:1", 0).prompt, implementPrompt(INPUT, DESIGN, ALPHA, "red", "npm test", undefined, EX));
    assert.equal(run.slices[0].attempts, 2);
  });

  test("the reset is the one command of R4, to the launch HEAD for slice 1; the verify is R3's checkout read", () => {
    const { effects } = finalized({ "red-check:alpha:0": shell(0, "1 test passed\n") });
    assert.deepEqual(shellOf(effects, "reset:alpha:1"), {
      kind: "shell", label: "reset:alpha:1", worktree: "slice-alpha", ...gitCmd(`git reset -q --hard '${HEAD}' && git clean -fdq`),
    });
    assert.equal(shellOf(effects, "verify:alpha:1").cmd, shellOf(effects, "head:alpha:1").cmd);
  });

  test("for a later slice the base is the commit of the slice before it", () => {
    const { effects } = finalized({ "red-check:beta:0": shell(0, "passes\n") }, { plan: TWO });
    assert.equal(shellOf(effects, "reset:beta:1").cmd, `git reset -q --hard '${shaOf("alpha")}' && git clean -fdq`);
    assert.ok(shellOf(effects, "verify:beta:1").cmd.includes(`'${shaOf("alpha")}'`));
  });

  const reds: [string, Script][] = [
    ["a red check that could not run (exit 127)", { "red-check:alpha:0": shell(127) }],
    ["a red turn whose agent failed", { "implement:alpha:0": err("AGENT_FAILED", "gave up") }],
    ["a red turn that timed out", { "implement:alpha:0": err("AGENT_TIMEOUT", "slow") }],
  ];
  for (const [name, script] of reds) {
    test(`${name} is not_red too: verify, reset, red-first attempt`, () => {
      const { trace } = finalized(script);
      const i = trace.indexOf(sh("verify:alpha:1"));
      assert.deepEqual(trace.slice(i, i + 3), [sh("verify:alpha:1"), sh("reset:alpha:1"), ag("implement:alpha:1")]);
      assert.equal(trace.some((t) => t.includes("fix")), false);
    });
  }

  test("a red check that times out still counts as red: no not_red", () => {
    const { trace } = finalized({ "red-check:alpha:0": shell(124) });
    assert.equal(trace.some((t) => t.includes("reset")), false);
  });

  test("when the red turn committed, HEAD is ahead of the base: no fold, the reset takes it all away", () => {
    const { trace } = finalized({ "red-check:alpha:0": shell(0, "passes\n"), "verify:alpha:1": shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED)) });
    assert.equal(trace.some((t) => t.includes("fold") || t.includes("uncommit")), false);
    assert.ok(trace.indexOf(sh("reset:alpha:1")) === trace.indexOf(sh("verify:alpha:1")) + 1);
  });

  test("a red-first attempt that is not_red again is red-first again: reset again, on the next rung", () => {
    const { trace, effects } = finalized({ "red-check:alpha:0": shell(0, "first\n"), "red-check:alpha:1": shell(0, "second\n") });
    assert.deepEqual(trace.slice(0, 11), [
      "phase slices", ag("implement:alpha:0"), sh("red-check:alpha:0"), ...RED_FIRST(1), ag("implement:alpha:1"), sh("red-check:alpha:1"), ...RED_FIRST(2), ag("implement:alpha:2"), sh("red-check:alpha:2"),
    ]);
    assert.equal(agentOf(effects, "implement:alpha:2", 0).model, FIX(2));
  });

  test("an attempt after a not_red one that then fails otherwise is followed by a fix, which keeps the tree", () => {
    const { trace, run } = finalized({ "red-check:alpha:0": shell(0, "passes\n"), "check:alpha:1": shell(1, "boom\n") });
    const i = trace.indexOf(sh("check:alpha:1"));
    assert.deepEqual(trace.slice(i, i + 3), [sh("check:alpha:1"), sh("fix-diff:alpha:2"), ag("fix:alpha:2")]);
    assert.equal(trace.filter((t) => t.startsWith("shell reset")).length, 1);
    assert.equal(run.slices[0].attempts, 3);
  });

  test("a checkout that left the branch ends the run human_stop (no reset on another branch), naming the failure that led here", () => {
    const { result, trace } = drive({ "red-check:alpha:0": shell(0, "passes\n"), "verify:alpha:1": shell(0, headOut("refs/heads/other", HEAD)) });
    assert.equal(result.status, "human_stop");
    assert.equal(
      result.message,
      `checkout of slice alpha before attempt 1: the checkout left branch ${branchOf("alpha")} (attempt 0 failed with not_red: passes)`,
    );
    assert.equal(result.partialBranch, null);
    assert.deepEqual(trace.slice(-2), [sh("verify:alpha:1"), "usage"]);
    assert.deepEqual(result.worktrees.map((w) => w.name), ["slice-alpha"]);
  });

  test("a HEAD that is no descendant of the base ends the run as well", () => {
    const { result } = drive({ "red-check:alpha:0": shell(0, "passes\n"), "verify:alpha:1": shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED, false)) });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, `checkout of slice alpha before attempt 1: HEAD is not a descendant of ${HEAD} (attempt 0 failed with not_red: passes)`);
  });

  test("the failure's first line only goes into the message, clipped, and none when the detail is empty", () => {
    const left = shell(0, headOut("refs/heads/other", HEAD));
    const lines = drive({ "red-check:alpha:0": shell(0, "first line\nsecond line\n"), "verify:alpha:1": left }).result.message;
    assert.ok(lines.endsWith("(attempt 0 failed with not_red: first line)"), lines);
    const long = drive({ "red-check:alpha:0": shell(0, `${"x".repeat(900)}\n`), "verify:alpha:1": left }).result.message;
    assert.ok(long.length < 600 && long.includes("attempt 0 failed with not_red: xxx"), `${long.length}`);
    const none = drive({ "red-check:alpha:0": shell(0, ""), "verify:alpha:1": left }).result.message;
    assert.ok(none.endsWith("(attempt 0 failed with not_red)"), none);
  });

  test("with a slice accepted, the checkout violation leaves the partial branch as a human_stop does (the label carries the failed attempt)", () => {
    const { result, trace, effects } = drive({ "red-check:beta:0": shell(0, "passes\n"), "verify:beta:1": shell(0, headOut("refs/heads/other", shaOf("alpha"))) }, { plan: TWO });
    assert.equal(result.status, "human_stop");
    assert.deepEqual(trace.slice(-3), [sh("verify:beta:1", "beta"), "shell partial:beta:0 @-", "usage"]);
    assert.equal(shellOf(effects, "partial:beta:0").cmd, partialCmd(shaOf("alpha")));
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
    assert.equal(result.message, `checkout of slice beta before attempt 1: the checkout left branch ${branchOf("beta")} (attempt 0 failed with not_red: passes)`);
  });

  test("a verify read that fails, and a reset that fails, end the run (the environment's fault), naming the effect", () => {
    const read = drive({ "red-check:alpha:0": shell(0, "passes\n"), "verify:alpha:1": shell(128, "", "fatal: bad\n") });
    assert.equal(read.result.status, "failed");
    assert.equal(read.result.message, "checkout of slice alpha before attempt 1 exited 128: fatal: bad");
    const reset = drive({ "red-check:alpha:0": shell(0, "passes\n"), "reset:alpha:1": shell(1, "", "error: locked\n") });
    assert.equal(reset.result.status, "failed");
    assert.equal(reset.result.message, "reset of slice alpha before attempt 1 exited 1: error: locked");
    const cancelled = drive({ "red-check:alpha:0": shell(0, "passes\n"), "reset:alpha:1": err("CANCELLED", "stopped") });
    assert.equal(cancelled.result.message, "reset of slice alpha before attempt 1: CANCELLED: stopped");
  });

  test("a verify answer of no known shape fails the run", () => {
    const { result } = drive({ "red-check:alpha:0": shell(0, "passes\n"), "verify:alpha:1": shell(0, "garbage") });
    assert.equal(result.message, "checkout of slice alpha before attempt 1: unexpected result (the branch, HEAD and ancestry)");
  });
});

describe("a failure of the turn itself: the checkout is verified before the fix reads the diff", () => {
  test("agent_failed in the green turn: verify, then the staged diff, then a fix on rung 1 (R3, §5.2)", () => {
    const { trace, effects } = finalized({ "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")] });
    assert.deepEqual(trace.slice(0, 7), ["phase slices", ...redGreen("alpha", 0), sh("verify:alpha:1"), sh("fix-diff:alpha:1"), ag("fix:alpha:1")]);
    assert.equal(
      agentOf(effects, "fix:alpha:1").prompt,
      fixPrompt(INPUT, ALPHA, { kind: "agent_failed", detail: "AGENT_TIMEOUT: slow" }, [], diffOf("alpha"), "npm test", EX),
    );
    assert.equal(agentOf(effects, "fix:alpha:1").model, FIX(1));
  });

  test("each of the three agent failure codes, and the turn budget, is the implementer's: next rung", () => {
    for (const [code, message] of [["AGENT_FAILED", "gave up"], ["AGENT_TIMEOUT", "slow"], ["RESULT_INVALID", "no schema"], ["AGENT_FAILED", "turn_budget:40"]]) {
      const { effects } = finalized({ "implement:alpha:0": [null, err(code, message)] });
      assert.equal(agentOf(effects, "fix:alpha:1").prompt, fixPrompt(INPUT, ALPHA, { kind: "agent_failed", detail: `${code}: ${message}` }, [], diffOf("alpha"), "npm test", EX), message);
    }
  });

  test("a failed turn that committed: the commits are folded into the index before the diff is read", () => {
    const moved = shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED));
    const { trace, effects } = finalized({ "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")], "verify:alpha:1": moved });
    const i = trace.indexOf(sh("verify:alpha:1"));
    assert.deepEqual(trace.slice(i, i + 4), [sh("verify:alpha:1"), sh("fold:alpha:1"), sh("fix-diff:alpha:1"), ag("fix:alpha:1")]);
    assert.deepEqual(shellOf(effects, "fold:alpha:1"), { kind: "shell", label: "fold:alpha:1", worktree: "slice-alpha", ...gitCmd(`git reset -q --soft '${HEAD}'`) });
  });

  test("a failed turn that left the branch ends the run human_stop: no agent was told to repair it, and the message says why the turn failed", () => {
    const { result } = drive({ "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")], "verify:alpha:1": shell(0, headOut("refs/heads/other", HEAD)) });
    assert.equal(result.status, "human_stop");
    assert.equal(
      result.message,
      `checkout of slice alpha before attempt 1: the checkout left branch ${branchOf("alpha")} (attempt 0 failed with agent_failed: AGENT_TIMEOUT: slow)`,
    );
  });

  test("a fold that fails ends the run", () => {
    const moved = shell(0, headOut(`refs/heads/${branchOf("alpha")}`, MOVED));
    const { result } = drive({ "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")], "verify:alpha:1": moved, "fold:alpha:1": shell(1, "", "error: x\n") });
    assert.equal(result.message, "folding the commits of slice alpha into the tree before attempt 1 exited 1: error: x");
  });

  test("a fix turn that fails is the implementer's agent_failed: verify, diff, the next fix on the next rung", () => {
    const { trace, effects } = finalized({ "check:alpha:0": shell(1, "boom\n"), "fix:alpha:1": err("AGENT_FAILED", "turn_budget:40") });
    const i = trace.indexOf(ag("fix:alpha:1"));
    assert.deepEqual(trace.slice(i, i + 4), [ag("fix:alpha:1"), sh("verify:alpha:2"), sh("fix-diff:alpha:2"), ag("fix:alpha:2")]);
    assert.equal(agentOf(effects, "fix:alpha:2").prompt, fixPrompt(INPUT, ALPHA, { kind: "agent_failed", detail: "AGENT_FAILED: turn_budget:40" }, [], diffOf("alpha"), "npm test", EX));
    assert.equal(agentOf(effects, "fix:alpha:2").model, FIX(2));
  });

  test("a failure of a gate after the checkout read does not read the checkout again", () => {
    const { trace } = finalized({ "status:alpha:0": shell(0, "") });
    assert.equal(trace.filter((t) => t.startsWith("shell verify")).length, 0);
  });
});

describe("the ladder's end comes first: no verify, no reset, no fold before a human_stop (the tree stays as the last attempt left it)", () => {
  /** R = [local, local] with the cap at 1: attempt 0's failure is the last one. */
  const shortCfg = (): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.ladder.standard = [FIX(1)];
    cfg.workflows.hybrid.localRetryCap = 1;
    return cfg;
  };
  const cases: [string, Script, string[], string][] = [
    ["not_red (the red check passes)", { "red-check:alpha:0": shell(0, "passes\n") }, ["phase slices", ag("implement:alpha:0"), sh("red-check:alpha:0"), "usage"], "not_red"],
    ["not_red (the red turn fails)", { "implement:alpha:0": err("AGENT_FAILED", "gave up") }, ["phase slices", ag("implement:alpha:0"), "usage"], "not_red"],
    ["agent_failed (the green turn)", { "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")] }, ["phase slices", ...redGreen("alpha", 0), "usage"], "agent_failed"],
    ["out_of_scope (the green turn left the branch; v0.2.1 review M1)", { "head:alpha:0": shell(0, headOut("refs/heads/other", MOVED)) }, ["phase slices", ...redGreen("alpha", 0), sh("head:alpha:0"), "usage"], "out_of_scope"],
    ["commit_failed", { "commit:alpha:0": shell(1, "hook\n") }, ["phase slices", ...redGreen("alpha", 0), sh("head:alpha:0"), sh("status:alpha:0"), sh("check:alpha:0"), sh("suite:alpha:0"), sh("diff:alpha:0"), ag("pre_review:alpha:0:1"), ev("review:pre_review:alpha:0"), ag("final_review:alpha:0:1"), ev("review:final_review:alpha:0"), sh("commit:alpha:0"), "usage"], "commit_failed"],
  ];
  for (const [name, script, expected, kind] of cases) {
    test(`${name} at the last rung: human_stop right after the failing effect`, () => {
      const { trace, result } = drive(script, { cfg: shortCfg() });
      assert.deepEqual(trace, expected);
      assert.equal(result.status, "human_stop");
      assert.match(result.message, new RegExp(`^slice alpha: attempt 0 failed with ${kind}; the ladder ends here`));
      assert.equal(trace.some((t) => /shell (verify|reset|fold|fix-diff)/.test(t)), false);
    });
  }
});

describe("the ladder (spec §5.2): rungs, triggers, the stuck environment, exhaustion", () => {
  test("every rung in order: F, D, M, T:high, T:xhigh, then human_stop with no rung left (five attempts, standard tier)", () => {
    const { trace, effects, result } = drive(failing(4));
    assert.deepEqual(trace, [
      "phase slices", ...redGreen("alpha", 0), sh("head:alpha:0"), sh("status:alpha:0"), sh("check:alpha:0"),
      ...fixTo("alpha", 1, "check"), ...fixTo("alpha", 2, "check"), ...fixTo("alpha", 3, "check"), ...fixTo("alpha", 4, "check"), "usage",
    ]);
    assert.equal(agentOf(effects, "implement:alpha:0").model, "sdlc-hybrid-implement");
    assert.deepEqual(effects.filter((e) => e.kind === "agent" && e.step === "fix").map((e) => e.kind === "agent" && e.model), [FIX(1), FIX(2), FIX(3), FIX(4)]);
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 4 failed with check_failed; the ladder ends here\nfailure four");
    assert.equal(result.partialBranch, null);
    assert.deepEqual(result.slices, []);
    assert.deepEqual(result.worktrees, [{ name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: branchOf("alpha") }]);
  });

  test("a regression skips the local rungs: attempt 1 runs on M, then T:high", () => {
    const { effects } = drive({ "suite:alpha:0": shell(1, "broke\n"), "suite:alpha:1": shell(1, "broke worse\n") });
    assert.deepEqual(effects.filter((e) => e.kind === "agent" && e.step === "fix").map((e) => e.kind === "agent" && e.model), [FIX(2), FIX(3)]);
  });

  test("a tool_claim skips the local rungs too", () => {
    const { effects } = drive({ "implement:alpha:0": [null, report(true)], "check:alpha:0": shell(1, "nope\n") });
    assert.equal(agentOf(effects, "fix:alpha:1").model, FIX(2));
  });

  test("the fix handle is <sliceId>-f<attempt> whatever the rung: a trigger skips a rung, attempt 1 runs on rung 2 and still on alpha-f1 (M6.20 review L2)", () => {
    const { effects } = drive({ "implement:alpha:0": [null, report(true)], "check:alpha:0": shell(1, "nope\n") });
    const fix = agentOf(effects, "fix:alpha:1");
    assert.equal(fix.model, FIX(2));
    assert.equal(fix.session, "alpha-f1");
  });

  test("a failure at attempt 0 that is not a trigger runs the next attempt on D (local), the one after on a cloud rung (localRetryCap 2)", () => {
    const { effects } = drive(failing(1));
    assert.deepEqual(effects.filter((e) => e.kind === "agent" && e.step === "fix").map((e) => e.kind === "agent" && e.model), [FIX(1), FIX(2)]);
  });

  /** R = F, D, D, D, M with the cap at 4: three local retries are allowed unless a trigger skips them. */
  const wide = (): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.ladder.standard = [FIX(1), FIX(1), FIX(1), FIX(2)];
    cfg.workflows.hybrid.localRetryCap = 4;
    return cfg;
  };
  const models = (d: Driven): string[] => d.effects.flatMap((e) => (e.kind === "agent" && e.step === "fix" ? [e.model] : []));

  test("without a trigger the local rungs are used up to the cap", () => {
    const d = drive(failing(4), { cfg: wide() });
    assert.deepEqual(models(d), [FIX(1), FIX(1), FIX(1), FIX(2)]);
  });

  test("a repeated signature (digits and spacing do not tell failures apart) skips the local rungs left", () => {
    const d = drive({ "check:alpha:0": shell(1, "line 12:  boom\n"), "check:alpha:1": shell(1, "line 99: boom\n"), "check:alpha:2": shell(1, "other\n") }, { cfg: wide() });
    assert.deepEqual(models(d).slice(0, 2), [FIX(1), FIX(2)]);
  });

  test("the trigger compares with the attempt just before only: a signature of two attempts ago is no repetition", () => {
    const d = drive({ "check:alpha:0": shell(1, "x\n"), "check:alpha:1": shell(1, "y\n"), "check:alpha:2": shell(1, "x\n"), "check:alpha:3": shell(1, "z\n") }, { cfg: wide() });
    assert.deepEqual(models(d).slice(0, 3), [FIX(1), FIX(1), FIX(1)]);
  });

  test("a regression at attempt 1 is a trigger by its kind, though its text was seen: the local rungs left are skipped", () => {
    const d = drive({ "check:alpha:0": shell(1, "boom\n"), "suite:alpha:1": shell(1, "boom\n") }, { cfg: wide() });
    assert.deepEqual(models(d).slice(0, 2), [FIX(1), FIX(2)]);
  });

  test("a repeated agent_failed (the same code and message) is a repeated signature as well", () => {
    const d = drive({ "implement:alpha:0": [null, err("AGENT_TIMEOUT", "slow")], "fix:alpha:1": err("AGENT_TIMEOUT", "slow") }, { cfg: wide() });
    assert.deepEqual(models(d).slice(0, 2), [FIX(1), FIX(2)]);
  });

  test("a stuck environment: commit_failed twice with one signature is human_stop, though rungs are left", () => {
    const { result, trace } = drive({ "commit:alpha:0": shell(1, "hook: identity unknown 1\n"), "commit:alpha:1": shell(1, "hook: identity unknown 2\n") });
    assert.equal(result.status, "human_stop");
    assert.equal(result.message, "slice alpha: attempt 1 failed with commit_failed; the environment is stuck (the same commit failure twice)\nhook: identity unknown 2");
    assert.deepEqual(trace.slice(-2), [sh("commit:alpha:1"), "usage"]);
    assert.equal(trace.some((t) => t.includes("alpha:2")), false);
  });

  test("commit_failed with another detail is not stuck; nor is a commit failure that follows another kind", () => {
    const other = finalized({ "commit:alpha:0": shell(1, "first\n"), "commit:alpha:1": shell(1, "second\n") });
    assert.equal(other.run.slices[0].attempts, 3);
    const mixed = finalized({ "commit:alpha:0": shell(1, "hook\n"), "check:alpha:1": shell(1, "boom\n"), "commit:alpha:2": shell(1, "hook\n") });
    assert.equal(mixed.run.slices[0].attempts, 4);
  });

  test("the first commit_failed is a fix: the index is kept, the fix sees the hook's output", () => {
    const { effects, trace } = finalized({ "commit:alpha:0": shell(1, "hook: lint failed\n") });
    assert.equal(agentOf(effects, "fix:alpha:1").prompt, fixPrompt(INPUT, ALPHA, { kind: "commit_failed", detail: "hook: lint failed\n" }, [], diffOf("alpha"), "npm test", EX));
    assert.equal(trace.some((t) => t.includes("reset")), false);
  });

  test("at critical with startAtCloud rung 0 is cloud: the next attempt is the first cloud rung after it (M, the fix rung 2)", () => {
    const plan: TddPlan = { slices: [slice("alpha", { startAtCloud: true })], suiteCheck: "npm test" };
    const cfg = defaultConfig();
    cfg.workflows.hybrid.startAtCloud = true;
    const { effects, run } = finalized({ "check:alpha:0": shell(1, "boom\n") }, { plan, tier: "critical", cfg });
    assert.equal(agentOf(effects, "implement:alpha:0").model, "sdlc-hybrid-implementCloud");
    assert.equal(agentOf(effects, "fix:alpha:1").model, FIX(2));
    assert.equal(run.slices[0].finalModel, "cloud/mid:medium");
  });

  test("the rungs are the slice's own: the second slice starts at rung 0 and attempt 0 whatever the first one needed", () => {
    const { effects, run } = finalized({ "check:alpha:0": shell(1, "boom\n") }, { plan: TWO });
    assert.equal(agentOf(effects, "implement:beta:0").model, "sdlc-hybrid-implement");
    assert.deepEqual(run.slices.map((s) => [s.id, s.attempts, s.finalModel]), [["alpha", 2, "local/deep:xhigh"], ["beta", 1, "local/fast:high"]]);
  });

  test("the slice outcome names the accepted attempt: attempts = a + 1 and the physical model of the rung it ran on", () => {
    const { run } = finalized(failing(2));
    assert.deepEqual(run.slices.map((s) => [s.attempts, s.finalModel]), [[4, "cloud/top:high"]]);
  });
});

describe("human_stop and the partial branch (spec §9)", () => {
  const second = (n: number): Script => failing(n, "beta");

  test("exhaustion in the second slice: the partial branch at the first slice's commit, outside every scope, then human_stop", () => {
    const { trace, effects, result } = drive(second(4), { plan: TWO });
    assert.deepEqual(trace.slice(-2), ["shell partial:beta:4 @-", "usage"]);
    assert.deepEqual(shellOf(effects, "partial:beta:4"), {
      kind: "shell", label: "partial:beta:4", worktree: null, ...gitCmd(partialCmd(shaOf("alpha"))),
    });
    assert.equal(result.status, "human_stop");
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
    assert.equal(result.message, "slice beta: attempt 4 failed with check_failed; the ladder ends here\nfailure four");
    assert.deepEqual(result.slices.map((s) => s.id), ["alpha"]);
    assert.deepEqual(result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta"]);
  });

  test("the branch starts at the last accepted slice's commit, whichever slice stops: slice 3 of 3 takes slice 2's", () => {
    const three: TddPlan = { slices: [ALPHA, BETA, slice("gamma", { dependsOn: ["beta"] })], suiteCheck: "npm test" };
    const { effects, result } = drive(failing(4, "gamma"), { plan: three });
    assert.equal(shellOf(effects, "partial:gamma:4").cmd, partialCmd(shaOf("beta")));
    assert.deepEqual(result.slices.map((s) => s.id), ["alpha", "beta"]);
  });

  test("the prefix is the config's feature-branch prefix", () => {
    const cfg = defaultConfig();
    cfg.featureBranchPrefix = "work/sdlc/";
    const { effects } = drive(second(4), { plan: TWO, cfg });
    assert.ok(shellOf(effects, "partial:beta:4").cmd.includes("'work/sdlc/context-flag-partial'"));
  });

  test("a stuck environment in the second slice leaves the partial branch as well", () => {
    const { result, trace } = drive({ "commit:beta:0": shell(1, "hook\n"), "commit:beta:1": shell(1, "hook\n") }, { plan: TWO });
    assert.equal(result.status, "human_stop");
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
    assert.deepEqual(trace.slice(-2), ["shell partial:beta:1 @-", "usage"]);
  });

  test("no accepted slice, no partial branch: the run ends at the failure, no effect but usage follows", () => {
    const { trace, result } = drive(failing(4));
    assert.equal(trace.some((t) => t.includes("partial")), false);
    assert.equal(trace.at(-1), "usage");
    assert.equal(result.partialBranch, null);
  });

  test("a partial branch that git refuses (it exists) keeps the human_stop and says so in a warning", () => {
    const { result } = drive({ ...second(4), "partial:beta:4": shell(128, "", "fatal: a branch named 'sdlc/context-flag-partial' already exists\n") }, { plan: TWO });
    assert.equal(result.status, "human_stop");
    assert.equal(result.partialBranch, null);
    assert.deepEqual(result.warnings, [partialGone("git branch exited 128: fatal: a branch named 'sdlc/context-flag-partial' already exists", shaOf("alpha"))]);
  });

  test("a partial effect that fails, or answers nothing a shell would, is a warning: status and message of the end stay (A9)", () => {
    for (const [answer, why] of [[err("SHELL_FAILED", "spawn"), "SHELL_FAILED: spawn"], [ok("x"), "unexpected result (a shell result)"]] as const) {
      const { result } = drive({ ...second(4), "partial:beta:4": answer }, { plan: TWO });
      assert.equal(result.status, "human_stop");
      assert.equal(result.message, "slice beta: attempt 4 failed with check_failed; the ladder ends here\nfailure four");
      assert.equal(result.partialBranch, null);
      assert.deepEqual(result.warnings, [partialUnknown(why, shaOf("alpha"))]);
    }
  });

  test("the result is strict JSON, with usage read after the partial branch", () => {
    const { result } = drive(second(4), { plan: TWO });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.deepEqual(result.usage, USAGE);
  });
});

describe("later attempts: gates, evidence, audited, the commit (R3, §5.4)", () => {
  const auditCfg = (when: "first_attempt" | "every_attempt"): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.reviews.standard.push({ name: "audit", step: "audit", role: "audit", when, sample: 1 });
    return cfg;
  };

  test("a slice accepted at attempt 1: audited says whether an audit gate ran on that attempt", () => {
    const every = finalized({ "check:alpha:0": shell(1, "boom\n") }, { cfg: auditCfg("every_attempt") });
    assert.equal(every.run.slices[0].audited, true);
    assert.ok(every.trace.includes(ag("audit:alpha:1:1")));
    const first = finalized({ "check:alpha:0": shell(1, "boom\n") }, { cfg: auditCfg("first_attempt") });
    assert.equal(first.run.slices[0].audited, false);
    assert.equal(first.trace.some((t) => t.includes("audit:alpha:1")), false);
  });

  test("an audit gate that ran at attempt 0 and blocked does not make the slice audited when attempt 1 has none", () => {
    const { run } = finalized({ "audit:alpha:0:1": ok(blocker("no")) }, { cfg: auditCfg("first_attempt") });
    assert.equal(run.slices[0].audited, false);
  });

  test("the commit of attempt 1 carries its number and the id of the slice's commit is read after it", () => {
    const { trace } = finalized({ "check:alpha:0": shell(1, "boom\n") });
    assert.deepEqual(trace.slice(-3), [sh("commit:alpha:1"), sh("commit-id:alpha:1"), "shell keep:alpha:1 @-"]);
  });

  test("the next slice merges the commit of the attempt that was accepted", () => {
    const { trace } = finalized({ "check:alpha:0": shell(1, "boom\n") }, { plan: TWO });
    assert.ok(trace.includes(sh("merge:beta:0", "beta")));
    assert.ok(trace.indexOf(sh("commit-id:alpha:1")) < trace.indexOf(sh("merge:beta:0", "beta")));
  });

  test("implLines of the accepted attempt are those of its own diff", () => {
    const bigger = fileDiff("src/alpha.ts", 7) + fileDiff("test/alpha.test.ts", 3);
    const { run } = finalized({ "check:alpha:0": shell(1, "boom\n"), "diff:alpha:1": shell(0, staged(bigger)) });
    assert.equal(run.slices[0].implLines, 7);
  });
});

describe("the state across attempts (R kept, red recorded per attempt)", () => {
  type W = { a: number; rung: number; red: boolean; rungs: string[]; history: { rung: number; red: boolean; failure: { kind: string; sig: string } }[] };
  const wheres = (d: Driven): { step: string; w: W }[] =>
    d.states.flatMap((s) => {
      const sub = s.sub as { step: string; w?: W } | null;
      return sub?.w === undefined ? [] : [{ step: sub.step, w: sub.w }];
    });

  test("R is computed once, at the slice's start, and kept with the history: every step of every attempt holds the same rungs", () => {
    const d = drive(failing(4));
    const all = wheres(d).map((x) => JSON.stringify(x.w.rungs));
    assert.equal(new Set(all).size, 1);
    assert.deepEqual(wheres(d)[0].w.rungs, ["sdlc-hybrid-implement", FIX(1), FIX(2), FIX(3), FIX(4)]);
  });

  test("a change of the config between two steps does not change the rungs the slice runs on", () => {
    const cfg = defaultConfig();
    const m = createMachine({ design: stubPlan(opened(ONE)), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
    let adv: Advance = m.start(INPUT, cfg);
    const effects: Effect[] = [];
    while (adv.effect !== null) {
      effects.push(adv.effect);
      const check = adv.effect.kind === "shell" && adv.effect.label === "check:alpha:0";
      adv = m.advance(adv.state, check ? shell(1, "boom\n") : fallback(adv.effect), cfg);
      if (check) cfg.workflows.hybrid.ladder.standard = [FIX(4)];
    }
    assert.equal(agentOf(effects, "fix:alpha:1").model, FIX(1));
  });

  test("the history grows by one failed attempt per failure, with the rung it ran on and whether its red was established", () => {
    const d = drive({ "red-check:alpha:0": shell(0, "passes\n"), "check:alpha:1": shell(1, "boom\n"), "fix:alpha:2": err("AGENT_FAILED", "x") });
    const last = wheres(d).at(-1)?.w;
    assert.ok(last !== undefined);
    assert.deepEqual(last.history.map((h) => [h.failure.kind, h.rung, h.red]), [["not_red", 0, false], ["check_failed", 1, true], ["agent_failed", 2, true]]);
  });

  test("red is established per attempt: false for the red turn and its check, true from the green turn, and true in a fix", () => {
    const d = drive({ "red-check:alpha:0": shell(0, "passes\n"), "check:alpha:1": shell(1, "boom\n") }, { plan: ONE });
    const reds = wheres(d).map((x) => `${x.w.a}:${x.step}:${x.w.red}`);
    assert.ok(reds.includes("0:red:false") && reds.includes("0:red_check:false"));
    assert.ok(reds.includes("1:red:false") && reds.includes("1:red_check:false") && reds.includes("1:green:true"));
    assert.ok(reds.includes("1:settle_head:false"));
    assert.ok(reds.includes("2:fix_diff:true") && reds.includes("2:fix:true") && reds.includes("2:head:true"));
  });

  test("a failed attempt without an established red is followed by a red-first attempt, whatever its kind (R4)", () => {
    // A state that this phase never builds: a green-stage step whose attempt has no red. The record, not the kind, decides.
    const cfg = defaultConfig();
    const m = createMachine({ design: stubPlan(opened(ONE)), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
    const facts: RunFacts = { ...initialFacts(INPUT, true), ...opened(ONE) } as RunFacts;
    const w = { index: 0, a: 0, rung: 0, red: false, rungs: ["sdlc-hybrid-implement", FIX(1)], history: [], base: HEAD, wave: null };
    const adv = m.advance({ phase: "slices", run: facts, sub: { step: "check", w, report: { claimedPassed: false, summary: "s" } } }, shell(1, "boom\n"), cfg);
    assert.equal(adv.effect !== null && adv.effect.kind === "shell" && adv.effect.label, "verify:alpha:1");
    const next = adv.state.sub as { step: string; w: { red: boolean } };
    assert.equal(next.step, "settle_head");
    assert.equal(next.w.red, false);
  });

  test("the run is deterministic: the same answers give the same effects, state by state", () => {
    const script: Script = { "check:alpha:0": shell(1, "boom\n"), "red-check:alpha:1": shell(0, "late\n") };
    const one = drive(script);
    const two = drive(script);
    assert.deepEqual(one.effects, two.effects);
    assert.deepEqual(one.states, two.states);
    assert.deepEqual(one.result, two.result);
  });
});

describe("a malformed sub-state of the escalation fails the run instead of throwing", () => {
  const cfg = defaultConfig();
  const m = createMachine({ design: stubPlan(opened(ONE)), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
  const facts: RunFacts = { ...initialFacts(INPUT, true), ...opened(ONE) } as RunFacts;
  const rungs = ["sdlc-hybrid-implement", FIX(1), FIX(2)];
  const failed = { rung: 0, red: true, failure: { kind: "check_failed", sig: "check_failed:00000000" } };
  const w1 = { index: 0, a: 1, rung: 1, red: true, rungs, history: [failed], base: HEAD, wave: null };
  const fail = { kind: "check_failed", detail: "boom", findings: [] };
  const settle = (sub: unknown, r: EffectResult = ok(null)): SdlcResult => {
    let adv = m.advance({ phase: "slices", run: facts, sub }, r, cfg);
    for (let i = 0; i < 3 && adv.effect !== null; i++) adv = m.advance(adv.state, ok({ usage: USAGE, usageError: null }), cfg);
    return adv.result as SdlcResult;
  };
  const bad: [string, unknown][] = [
    ["a history entry without its red flag", { step: "red", guides: [], w: { ...w1, history: [{ rung: 0, failure: failed.failure }] } }],
    ["a history entry whose red flag is no boolean", { step: "red", guides: [], w: { ...w1, history: [{ ...failed, red: "yes" }] } }],
    ["a history that does not climb", { step: "red", guides: [], w: { ...w1, a: 2, rung: 2, history: [{ ...failed, rung: 1 }, failed] } }],
    ["an attempt on a rung it already failed on", { step: "red", guides: [], w: { ...w1, rung: 0 } }],
    ["a history rung past the rungs", { step: "red", guides: [], w: { ...w1, history: [{ ...failed, rung: 7 }] } }],
    ["a settle_head step without its failure", { step: "settle_head", w: w1 }],
    ["a settle_head step of the first attempt", { step: "settle_head", w: { ...w1, a: 0, rung: 0, history: [] }, fail }],
    ["a settle_head step whose failure has no kind", { step: "settle_head", w: w1, fail: { ...fail, kind: "nope" } }],
    ["a settle_fold step whose failure has no detail", { step: "settle_fold", w: w1, fail: { kind: "check_failed", findings: [] } }],
    ["a fix_diff step whose findings are no list", { step: "fix_diff", w: w1, fail: { ...fail, findings: "x" } }],
    ["a fix_diff step whose findings are of no shape", { step: "fix_diff", w: w1, fail: { ...fail, findings: [{ severity: "blocker" }] } }],
    ["a fix_diff step whose other majors are of no shape", { step: "fix_diff", w: w1, fail: { ...fail, also: [{ severity: "major" }] } }],
    ["a step whose attempt has left majors of no shape", { step: "settle_head", w: { ...w1, left: [{ severity: "major" }] }, fail }],
    ["a reset step of the first attempt", { step: "reset", w: { ...w1, a: 0, rung: 0, history: [] } }],
    ["a fix step without its attempt", { step: "fix", guides: [], fail }],
    ["a fix step of the first attempt", { step: "fix", guides: [], fail, w: { ...w1, a: 0, rung: 0, history: [] } }],
    ["a fix step without the failure it answers", { step: "fix", guides: [], w: w1 }],
    ["a partial step without its message", { step: "partial", w: w1 }],
  ];
  for (const [name, sub] of bad) {
    test(name, () => {
      const result = settle(sub);
      assert.equal(result.status, "failed");
      assert.match(result.message, /^slices phase: unknown sub-state/);
    });
  }

  test("a well-formed escalation step is read: a settle_head answer of the right shape goes on", () => {
    const adv = m.advance(
      { phase: "slices", run: facts, sub: { step: "settle_head", w: w1, fail } },
      shell(0, headOut(`refs/heads/${branchOf("alpha")}`, HEAD)), cfg,
    );
    assert.equal(adv.effect !== null && adv.effect.kind === "shell" && adv.effect.label, "fix-diff:alpha:1");
  });

  test("a step of the escalation past the plan's slices fails", () => {
    const result = settle({ step: "reset", w: { ...w1, index: 4 } });
    assert.match(result.message, /^slices phase: the state has no slice #5/);
  });
});

describe('test_tamper: review.tamper = "fail" and a tamper flag in the staged diff (spec §3 R3 (c′), §5.2; M6.20)', () => {
  const modified = (path: string, header: string, body: string[]): string =>
    [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, header, ...body].join("\n") + "\n";
  const REMOVED_DIFF = modified("test/alpha.test.ts", "@@ -1,3 +1,2 @@", [' import x from "x";', "-assert.equal(a, 1);", " assert.equal(b, 2);"]);
  const REMOVED: Flag = { file: "test/alpha.test.ts", line: 2, kind: "removed_assertion", marker: null, text: "assert.equal(a, 1);" };
  const DETAIL = "test tamper: test/alpha.test.ts:2: removed_assertion";
  const failMode = (): SdlcConfig => {
    const cfg = defaultConfig();
    cfg.review.tamper = "fail";
    return cfg;
  };
  const tampered = (a: number): Script => ({ [`diff:alpha:${a}`]: shell(0, staged(REMOVED_DIFF)), [`fix-diff:alpha:${a + 1}`]: shell(0, REMOVED_DIFF) });
  const TAMPER_BLOCK = "- test/alpha.test.ts:2: removed_assertion: assert.equal(a, 1);";

  test("it is a failure like any other: no checkout read, no reset, the staged diff is read and a fix runs on the next rung, no red turn", () => {
    const { trace, effects, run } = finalized({ ...tampered(0), "diff:alpha:1": shell(0, staged(diffOf("alpha"))) }, { cfg: failMode() });
    assert.deepEqual(trace, [
      "phase slices", ...redGreen("alpha", 0), sh("head:alpha:0"), sh("status:alpha:0"), sh("check:alpha:0"), sh("suite:alpha:0"), sh("diff:alpha:0"),
      sh("fix-diff:alpha:1"), ag("fix:alpha:1"), ...accepted("alpha", 1),
    ]);
    assert.equal(effects.some((e) => e.kind === "shell" && !e.label.startsWith("commit:") && /reset|clean/.test(e.cmd)), false, "no reset or clean but the commit's fold (v0.2.1)");
    assert.equal(run.slices[0].attempts, 2);
    assert.equal(run.slices[0].finalModel, "local/deep:xhigh");
  });

  test("the fix prompt carries the failure's detail and the tamper flags of the diff, with the covered requirements", () => {
    const { effects } = finalized({ ...tampered(0), "diff:alpha:1": shell(0, staged(diffOf("alpha"))) }, { cfg: failMode() });
    const fix = agentOf(effects, "fix:alpha:1");
    assert.equal(fix.prompt, fixPrompt(INPUT, ALPHA, { kind: "test_tamper", detail: DETAIL }, [], REMOVED_DIFF, "npm test", extras({ flags: [REMOVED] })));
    assert.ok(fix.prompt.split("\n").includes(TAMPER_BLOCK));
    assert.ok(fix.prompt.includes("Failure kind: test_tamper"));
    assert.equal(fix.session, "alpha-f1");
    assert.equal(fix.model, FIX(1));
  });

  test("the flags of a fix prompt are those of the diff it carries, not of any other failure: a check failure's fix has no block", () => {
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n"), "fix-diff:alpha:1": shell(0, REMOVED_DIFF) }, { cfg: failMode() });
    assert.equal(agentOf(effects, "fix:alpha:1").prompt.includes("Flags of the staged diff"), false);
  });

  test("the fix's own diff is read again: a tamper at attempt 1 gives attempt 2 a fix with that attempt's flags", () => {
    const { effects, trace, result } = drive({
      "check:alpha:0": shell(1, "boom\n"), ...tampered(1), "diff:alpha:2": shell(0, staged(diffOf("alpha"))),
    }, { cfg: failMode() });
    assert.equal(result.message, "finalize stub", result.message);
    assert.ok(trace.includes(ag("fix:alpha:2")));
    const fix = agentOf(effects, "fix:alpha:2");
    assert.equal(fix.prompt, fixPrompt(INPUT, ALPHA, { kind: "test_tamper", detail: DETAIL }, [], REMOVED_DIFF, "npm test", extras({ flags: [REMOVED] })));
    assert.equal(fix.session, "alpha-f2");
  });

  test('with "flag" the same diff is no failure, and with the ladder spent "fail" ends the slice with the detail', () => {
    const flag = finalized({ "diff:alpha:0": shell(0, staged(REMOVED_DIFF)) });
    assert.equal(flag.trace.includes(ag("fix:alpha:1")), false);
    const stop = drive({ "diff:alpha:0": shell(0, staged(REMOVED_DIFF)), "diff:alpha:1": shell(0, staged(REMOVED_DIFF)), "fix-diff:alpha:1": shell(0, REMOVED_DIFF) }, {
      cfg: (() => { const c = failMode(); c.workflows.hybrid.ladder.standard = ["sdlc-hybrid-fix1"]; return c; })(),
    });
    assert.equal(stop.result.status, "human_stop");
    assert.equal(stop.result.message, `slice alpha: attempt 1 failed with test_tamper; the ladder ends here\n${DETAIL}`);
  });

  test("a tamper flag is no trigger: it does not skip the local rungs (§5.2)", () => {
    const cfg = failMode();
    const { effects } = finalized({ ...tampered(0), "diff:alpha:1": shell(0, staged(diffOf("alpha"))) }, { cfg });
    assert.equal(agentOf(effects, "fix:alpha:1").model, FIX(1));
  });

  test("the same tamper twice is a repeated signature: the local rungs left are skipped, attempt 2 runs on the first cloud rung (M6.20 review L3)", () => {
    const cfg = failMode();
    cfg.workflows.hybrid.ladder.standard = [FIX(1), FIX(1), FIX(1), FIX(2)];
    cfg.workflows.hybrid.localRetryCap = 4;
    const { effects } = finalized({ ...tampered(0), ...tampered(1), "diff:alpha:2": shell(0, staged(diffOf("alpha"))) }, { cfg });
    const models = effects.flatMap((e) => (e.kind === "agent" && e.step === "fix" ? [e.model] : []));
    assert.deepEqual(models, [FIX(1), FIX(2)]);
  });

  test("the fix's gates carry the flags of the fix's diff (attempt 1), in every gate prompt", () => {
    const cfg = defaultConfig(); // "flag": the fix after a failed check is gated with its own flags
    const { effects } = finalized({ "check:alpha:0": shell(1, "boom\n"), "diff:alpha:1": shell(0, staged(REMOVED_DIFF)) }, { cfg });
    const prompt = agentOf(effects, "final_review:alpha:1:1").prompt;
    assert.ok(prompt.split("\n").includes(TAMPER_BLOCK));
    assert.ok(prompt.includes("Risk tier: standard"));
  });
});

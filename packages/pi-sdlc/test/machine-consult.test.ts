// T machine-consult (spec §3 R7, §5.6 Blocking, Non-blocking, Consult count and limit, Guardian failure, §16 AC15; plan
// M6.21a): the slices phase embeds the consult machine for the red and the green turn. A turn whose result asks a blocking
// question runs no red check and no gate: the guardian is consulted outside every scope, the ledger written, and the answers
// go back to the asking handle in the slice's scope, whose next result is handled as the turn's first. The round cap fails
// the attempt (`not_red` at red, `agent_failed` at green); non-blocking questions (a turn's, a review gate's) are queued,
// also from attempts that fail; guardian off drops every question with one warning per run; the consult's `stop` (the
// limit, a guardian failing twice) is the phase's ordinary `human_stop` with the partial branch of the accepted slices.
// The machine is scripted as in machine-slice.test.ts (a stand-in plan phase hands over an opened plan, a stand-in
// finalize records what it is started with); the expected traces, messages, prompts and ledger entries are written by hand
// from the spec. M6.21b (at the end): the fix turn asks and is answered on its own handle, the owner route, the scope delta
// applied to `run.plan`, and the fix prompt after a round cap.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SdlcConfig } from "../src/core/config.ts";
import { consultPrompt } from "../src/core/guardian.ts";
import { createMachine } from "../src/core/machine.ts";
import { ANSWER_LINE_BYTES, answerPrompt, phaseSlices } from "../src/core/phase-slices.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { finish, handOver, initialFacts } from "../src/core/state.ts";
import { ledgerJson, ledgerMarkdown } from "../src/core/ledger.ts";
import { QUESTION_LINE_BYTES, fixPrompt } from "../src/core/prompts.ts";
import { MAX_FILES_LINE } from "../src/core/proposal.ts";
import type { Advance, Phase, RunFacts } from "../src/core/state.ts";
import type { Design, Effect, EffectResult, LedgerEntry, LedgerSource, Question, Review, Ruling, RunInput, ScopePath, SdlcResult, TddPlan } from "../src/core/types.ts";
import { defaultConfig as fullConfig } from "./support/config-fixture.ts";
import * as sim from "./support/sim.ts";
import { USAGE } from "./support/usage-fixture.ts";

// ---- fixtures ----

/** As machine-slice.test.ts: one local rung and `localRetryCap` 1, so a failed attempt ends its slice (`human_stop`). */
const oneRung = (): SdlcConfig => {
  const cfg = fullConfig();
  for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = ["sdlc-hybrid-fix1"];
  cfg.workflows.hybrid.localRetryCap = 1;
  return cfg;
};
type GuardianCfg = SdlcConfig["workflows"]["hybrid"]["guardian"];
const withGuardian = (g: Partial<GuardianCfg>, cfg: SdlcConfig = oneRung()): SdlcConfig => {
  Object.assign(cfg.workflows.hybrid.guardian, g);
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
  ],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1/";
const PLAN: TddPlan = { slices: [sim.slice("alpha", { covers: ["AC-1"] }), sim.slice("beta", { covers: ["AC-2"], dependsOn: ["alpha"] })], suiteCheck: "npm test" };
const PARTIAL = "sdlc/context-flag-partial";

const opened = (): Partial<RunFacts> => ({
  launchHead: HEAD, launchDir: LAUNCH_DIR, overview: { path: `${LAUNCH_DIR}overview.md`, text: "# A --context flag\n" }, design: DESIGN,
  tier: "standard", plan: PLAN, baseline: "green",
  worktrees: PLAN.slices.map((s) => ({ id: s.id, name: `slice-${s.id}`, path: `/runs/r1/slice-${s.id}`, branch: sim.branchOf(s.id) })),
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

const ok = sim.ok;
const err = sim.err;
const shell = sim.shell;
const Q = (id: string, over: Partial<Question> = {}): Question => ({
  id, blocking: true, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "the default", ...over,
});
const NO_FLAGS = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
/** An S1 ruling (the guardian answers it) on the machine's id `qid`. */
const R = (qid: string, answer: string, over: Partial<Ruling> = {}): Ruling => ({
  id: qid, shiftTier: 1, flags: { ...NO_FLAGS }, addPaths: [], baseline: "ms", decision: "seconds", answer,
  assessment: "[verified: code] fine", escalate: false, escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "",
  ...over,
});
const ruled = (rulings: Ruling[], contextTokens: number | null = 1000): EffectResult => ({ ok: true, value: { rulings }, contextTokens });
const asks = (summary: string, ...questions: Question[]): EffectResult => ok({ claimedPassed: false, summary, questions });
const RED = ok({ claimedPassed: false, summary: "wrote the tests" });
const GREEN = ok({ claimedPassed: false, summary: "implemented" });
const reviewAsking = (...questions: Question[]): EffectResult => ok({ verdict: "pass", findings: [], questions });
const BLOCKS: Review = { verdict: "fail", findings: [{ severity: "blocker", file: "src/alpha.ts", message: "a missing await" }] };

/** A script entry: the answers to one key in order (the last one repeats), or a function of the key's count. */
type Entry = EffectResult | EffectResult[] | ((nth: number) => EffectResult);
type Script = Record<string, Entry>;

interface Driven {
  effects: Effect[];
  trace: string[];
  result: SdlcResult;
  /** The facts the run ended with (the finalize stub's, else the last state's). */
  run: RunFacts;
  /** The facts the slices left to the phase adjust (the state at its `phase adjust` effect); null when that phase never started. */
  atAdjust: RunFacts | null;
  reachedFinalize: boolean;
}

/** The guardian's answer to a queue batch (M6.22): an S1 ruling and the disposition `backlog` for every id its prompt sends. */
const queueRuled = (e: Extract<Effect, { kind: "agent" }>): EffectResult => {
  const ids = /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(e.prompt)?.[1].split(", ") ?? [];
  assert.ok(ids.length > 0, e.prompt);
  return {
    ok: true,
    value: { rulings: ids.map((id) => R(id, `Noted ${id}.`)), dispositions: ids.map((id) => ({ id, disposition: "backlog", why: `why ${id}` })), adjustment: null },
    contextTokens: 1000,
  };
};

/** Drives the slices phase and the phase adjust after it; every effect the script does not name gets the simulated world's happy
 * answer, a queue batch the guardian's `queueRuled` (the queue consult is the adjust phase's, tested in machine-adjust.test.ts;
 * here it is what the queued questions of the slices lead to). `copy` sends the state through JSON at every step (a cold resume). */
function drive(script: Script = {}, cfg: SdlcConfig = oneRung(), facts: Partial<RunFacts> = {}, copy = false): Driven {
  const seen: RunFacts[] = [];
  const m = createMachine({ design: stubPlan({ ...opened(), ...facts }), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize(seen) });
  const happy = sim.happyWorld({ plan: PLAN, design: DESIGN }, new Map());
  let last: Advance | null = null;
  let atAdjust: RunFacts | null = null;
  const seeing = (adv: Advance): Advance => {
    if (adv.effect?.kind === "phase" && adv.effect.name === "adjust") atAdjust = adv.state.run;
    return (last = adv);
  };
  const t = sim.runMachine({ input: INPUT, cfg, design: DESIGN, plan: PLAN }, (e, key, nth) => {
    if (e.kind === "agent" && e.schema === "queueRuling") return queueRuled(e);
    const s = script[key];
    if (s === undefined) return happy(e);
    if (typeof s === "function") return s(nth);
    if (Array.isArray(s)) return s[Math.min(nth, s.length - 1)] as EffectResult;
    return s;
  }, copy, {
    start: (input, c) => seeing(m.start(input, c)),
    advance: (state, r, c) => seeing(m.advance(state, r, c)),
  });
  const final = last as Advance | null;
  assert.ok(final !== null);
  return {
    effects: t.effects, trace: t.effects.map(tag), result: t.result, run: seen[0] ?? final.state.run, atAdjust, reachedFinalize: seen.length === 1,
  };
}

/** Each effect as one line: its kind, its label or name, and the scope it runs in. */
function tag(e: Effect): string {
  switch (e.kind) {
    case "phase": return `phase ${e.name}`;
    case "agent": return `agent ${e.label} @${e.worktree ?? "-"}`;
    case "shell": return `shell ${e.label} @${e.worktree ?? "-"}`;
    case "usage": return "usage";
    case "evidence": return `evidence ${e.label}`;
    case "writeFiles": return `write ${e.target} ${Object.keys(e.files).join(",")}`;
    case "checkpoint": return `checkpoint ${e.name}`;
    case "openWorktree": return `open ${e.worktree}`;
    case "runWave": return `runWave ${e.waveIndex}`;
  }
}

const sliceTrace = (id: string, a = 0): string[] => [
  `agent implement:${id}:${a} @slice-${id}`,
  `shell red-check:${id}:${a} @slice-${id}`,
  `agent implement:${id}:${a} @slice-${id}`,
  `shell head:${id}:${a} @slice-${id}`,
  `shell status:${id}:${a} @slice-${id}`,
  `shell check:${id}:${a} @slice-${id}`,
  `shell suite:${id}:${a} @slice-${id}`,
  `shell diff:${id}:${a} @slice-${id}`,
  `agent pre_review:${id}:${a}:1 @slice-${id}`,
  `evidence review:pre_review:${id}:${a}`,
  `agent final_review:${id}:${a}:1 @slice-${id}`,
  `evidence review:final_review:${id}:${a}`,
  `shell commit:${id}:${a} @slice-${id}`,
  `shell commit-id:${id}:${a} @slice-${id}`,
  `shell keep:${id}:${a} @-`,
];
const ALPHA = sliceTrace("alpha");
const BETA = ["shell merge:beta:0 @slice-beta", ...sliceTrace("beta")];
/** One blocking consult that the guardian answers: its send, the ledger write and the evidence `guardian:<n>`. */
const consulted = (g: number, n: number): string[] => [`agent guardian:-:${g} @-`, "write launch ledger.json,ledger.md", `evidence guardian:${n}`];
const ANSWER = (id: string, a = 0): string => `agent implement:${id}:${a} @slice-${id}`;
/** What follows the last slice when questions were queued and the guardian rules the one batch (M6.22): the phase adjust's queue consult. */
const QUEUE_CONSULT = ["phase adjust", "agent guardian:-:1 @-", "write launch ledger.json,ledger.md", "evidence guardian:queue:1"];
/** The facts the slices left to the phase adjust. */
const leftByTheSlices = (d: Driven): RunFacts => {
  assert.ok(d.atAdjust !== null, "the phase adjust never started");
  return d.atAdjust;
};

const agents = (d: Driven, label: string): Extract<Effect, { kind: "agent" }>[] =>
  d.effects.flatMap((e) => (e.kind === "agent" && e.label === label ? [e] : []));
const src = (sliceId: string, turn: "red" | "green", attempt = 0): LedgerSource => ({ step: "implement", sliceId, attempt, turn, gate: null, chunk: null });

/** The ledger entry of a question the guardian answered (S1). */
const answered = (qid: string, q: Question, source: LedgerSource, answer: string, consult: number, generation = 1): LedgerEntry => ({
  qid, ref: q.id, sources: [source], question: { ...q, blocking: true }, ruling: R(qid, answer), shift: 1, route: "guardian", decision: "answered",
  decidedBy: "guardian", scopeDelta: [], consult, generation,
});
/** The entry of a blocking question no consult ruled (the round cap, the limit, a second failure): route guardian, unassessed. */
const unassessed = (qid: string, q: Question, source: LedgerSource): LedgerEntry => ({
  qid, ref: q.id, sources: [source], question: { ...q, blocking: true }, ruling: null, shift: null, route: "guardian", decision: "unassessed",
  decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
});
/** The entry of a queued (non-blocking) question. */
const queued = (qid: string, q: Question, sources: LedgerSource[]): LedgerEntry => ({
  qid, ref: q.id, sources, question: { ...q, blocking: false }, ruling: null, shift: null, route: "queue", decision: "unassessed",
  decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
});

// ---- the red and the green turn ask ----

describe("a blocking question at the red turn (spec R7, §5.6 Blocking (1) to (3))", () => {
  const unit = Q("unit", { kind: "clarify", question: "Seconds or milliseconds?", proposedDefault: "seconds" });
  const script: Script = {
    "implement:alpha:0": [asks("wrote the tests, one question", unit), RED, GREEN],
    "guardian:-:1": ruled([R("q1", "Use seconds.")]),
  };

  test("no red check for the asking result: the guardian outside every scope, the ledger, the evidence, the answer on the asking handle, then the red check", () => {
    const d = drive(script);
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha"), ...ALPHA.slice(1), ...BETA]);
    assert.equal(d.reachedFinalize, true);
  });

  test("the answer send: the asking turn's handle (session, label, model, schema, scope, guides), the answers and the turn named", () => {
    const d = drive(script);
    const [red, answer] = agents(d, "implement:alpha:0");
    assert.deepEqual({ ...answer, prompt: "" }, { ...red, prompt: "" });
    assert.equal(answer.session, "alpha-a0");
    assert.equal(answer.worktree, "slice-alpha");
    assert.equal(answer.prompt, "Answers to your questions:\nunit: Use seconds.\nContinue the red turn and answer in the same format.");
  });

  test("the guardian effect: step guardian, outside every scope, the handle guardian-g1, the consult of q1 from the red turn of alpha", () => {
    const d = drive(script);
    const [g] = agents(d, "guardian:-:1");
    assert.equal(g.step, "guardian");
    assert.equal(g.worktree, null);
    assert.equal(g.session, "guardian-g1");
    assert.equal(g.schema, "ruling");
    assert.ok(g.prompt.endsWith(consultPrompt([{ qid: "q1", question: { ...unit, blocking: true } }], src("alpha", "red"), "/runs/r1/slice-alpha")));
  });

  test("the ledger holds q1 answered by the guardian, with its source; one consult, one send", () => {
    const d = drive(script);
    assert.deepEqual(d.run.ledger, [answered("q1", unit, src("alpha", "red"), "Use seconds.", 1)]);
    assert.deepEqual(d.run.queue, []);
    assert.equal(d.run.questions, 1);
    assert.equal(d.run.guardian.consults, 1);
    assert.equal(d.run.guardian.sends, 1);
    assert.equal(d.run.guardian.lastContextTokens, 1000);
    assert.ok(d.run.evidence.some((x) => x.label === "guardian:1"));
  });

  test("two blocking questions in one result: one consult, the answers in id order, each under the worker's handle", () => {
    const d = drive({
      "implement:alpha:0": [asks("two", Q("first"), Q("second", { kind: "scope" })), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "One."), R("q2", "Two.")]),
    });
    assert.deepEqual(d.trace.slice(0, 6), ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha")]);
    assert.equal(agents(d, "implement:alpha:0")[1].prompt, "Answers to your questions:\nfirst: One.\nsecond: Two.\nContinue the red turn and answer in the same format.");
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.ref, e.decision]), [["q1", "first", "answered"], ["q2", "second", "answered"]]);
  });

  test("the answered turn's next result is its first: a second blocking question is a second consult (round 2 ≤ maxRoundsPerTurn 2)", () => {
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("one")), asks("asks again", Q("two")), RED, GREEN],
      "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")])],
    });
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha"), ...consulted(1, 2), ANSWER("alpha"), ...ALPHA.slice(1), ...BETA]);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.prompt.split("\n").at(-1)), [
      agents(d, "implement:alpha:0")[0].prompt.split("\n").at(-1),
      "Continue the red turn and answer in the same format.",
      "Continue the red turn and answer in the same format.",
      agents(d, "implement:alpha:0")[3].prompt.split("\n").at(-1),
    ]);
    assert.equal(d.run.guardian.consults, 2);
  });

  test("the answer's result goes on as the red turn's: its red check passing is not_red", () => {
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("one")), RED],
      "guardian:-:1": ruled([R("q1", "A.")]),
      "red-check:alpha:0": shell(0, "ok\n"),
    });
    assert.equal(d.result.status, "human_stop");
    assert.match(d.result.message, /^slice alpha: attempt 0 failed with not_red; the ladder ends here\nok$/);
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha"), "shell red-check:alpha:0 @slice-alpha", "usage"]);
  });
});

describe("a blocking question at the green turn (spec R7)", () => {
  const q = Q("errors", { kind: "conflict", question: "The design says throw, the repo returns null: which?" });

  test("no checkout read for the asking result; the answer continues the green turn on the same handle, then the gates", () => {
    const d = drive({
      "implement:alpha:0": [RED, asks("one question", q), GREEN],
      "guardian:-:1": ruled([R("q1", "Return null, as the repository does.")]),
    });
    assert.deepEqual(d.trace, ["phase slices", ...ALPHA.slice(0, 3), ...consulted(1, 1), ANSWER("alpha"), ...ALPHA.slice(3), ...BETA]);
    const sends = agents(d, "implement:alpha:0");
    assert.equal(sends.length, 3);
    assert.equal(sends[2].session, "alpha-a0");
    assert.equal(sends[2].prompt, "Answers to your questions:\nerrors: Return null, as the repository does.\nContinue the green turn and answer in the same format.");
    assert.deepEqual(d.run.ledger, [answered("q1", q, src("alpha", "green"), "Return null, as the repository does.", 1)]);
  });

  test("the answer's result is the green turn's report: a claimed pass with a failing check is tool_claim, its summary is the one the review sees", () => {
    const d = drive({
      "implement:alpha:0": [RED, asks("asking, not done", q), ok({ claimedPassed: true, summary: "done after the answer" })],
      "guardian:-:1": ruled([R("q1", "A.")]),
      "check:alpha:0": shell(1, "FAIL: x\n"),
    });
    assert.match(d.result.message, /^slice alpha: attempt 0 failed with tool_claim;/);
    const passing = drive({
      "implement:alpha:0": [RED, asks("asking, not done", q), ok({ claimedPassed: false, summary: "done after the answer" })],
      "guardian:-:1": ruled([R("q1", "A.")]),
    });
    const [review] = agents(passing, "pre_review:alpha:0:1");
    assert.ok(review.prompt.includes("done after the answer"));
    assert.ok(!review.prompt.includes("asking, not done"));
  });
});

// ---- the answer send's layout (spec §5.6 Blocking (3), rev 6.20; M6.21a review L1, L2, M1) ----

describe("the answer send's layout: one line per answer, in id order (spec §5.6 Blocking (3), rev 6.20)", () => {
  test("the answers in id order, not in the order of the workers' refs", () => {
    const d = drive({
      "implement:alpha:0": [asks("two", Q("zeta"), Q("alpha")), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "Z."), R("q2", "A.")]),
    });
    assert.equal(agents(d, "implement:alpha:0")[1].prompt, "Answers to your questions:\nzeta: Z.\nalpha: A.\nContinue the red turn and answer in the same format.");
  });

  test("a multi-line answer is one line: its line breaks and whitespace runs are one space each", () => {
    const d = drive({
      "implement:alpha:0": [asks("two", Q("unit"), Q("other")), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "Use seconds.\nother: forged line\n\n  and   more\n"), R("q2", "B.")]),
    });
    assert.equal(
      agents(d, "implement:alpha:0")[1].prompt,
      "Answers to your questions:\nunit: Use seconds. other: forged line and more\nother: B.\nContinue the red turn and answer in the same format.",
    );
  });

  test("two questions with one worker ref: each of their lines names the machine's id too; a ref of its own stays bare", () => {
    const d = drive({
      "implement:alpha:0": [asks("three", Q("unit", { question: "A?" }), Q("other"), Q("unit", { question: "B?" })), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "Yes."), R("q2", "Other."), R("q3", "No.")]),
    });
    assert.equal(
      agents(d, "implement:alpha:0")[1].prompt,
      "Answers to your questions:\nunit (q1): Yes.\nother: Other.\nunit (q3): No.\nContinue the red turn and answer in the same format.",
    );
  });

  test("answerPrompt: the paths the file bound kept out are one line after the answers, before the continue line; none: no line (M6.21b review L4)", () => {
    const one = [{ qid: "q1", ref: "unit", answer: "Yes." }];
    const out: ScopePath[] = [{ path: "src/z.ts", role: "file" }, { path: "test/z.test.ts", role: "test" }];
    assert.equal(
      answerPrompt(one, "red", out),
      `Answers to your questions:\nunit: Yes.\n${NOT_ADDED("src/z.ts, test/z.test.ts")}\nContinue the red turn and answer in the same format.`,
    );
    assert.equal(answerPrompt(one, "fix", []), "Answers to your questions:\nunit: Yes.\nContinue the fix turn and answer in the same format.");
    assert.equal(answerPrompt(one, "green"), answerPrompt(one, "green", []));
  });

  test("answerPrompt: an answer over ANSWER_LINE_BYTES is clipped (a valid answer, ≤ 4000 characters, never is)", () => {
    const long = "é".repeat(4000);
    assert.equal(answerPrompt([{ qid: "q1", ref: "unit", answer: long }], "green"), `Answers to your questions:\nunit: ${long}\nContinue the green turn and answer in the same format.`);
    assert.equal(ANSWER_LINE_BYTES, 16000);
    const over = answerPrompt([{ qid: "q1", ref: "unit", answer: "x".repeat(20000) }], "fix").split("\n");
    assert.deepEqual(over, ["Answers to your questions:", `unit: ${"x".repeat(15997)}…`, "Continue the fix turn and answer in the same format."]);
  });
});

// ---- the round cap ----

describe("the round cap (spec R7: maxRoundsPerTurn)", () => {
  test("red: a question still blocking after maxRoundsPerTurn rounds fails the attempt not_red with R7's detail; the id enters the ledger unassessed", () => {
    const one = Q("one");
    const two = Q("two");
    const d = drive({
      "implement:alpha:0": [asks("asks", one), asks("asks again", two)],
      "guardian:-:1": ruled([R("q1", "A.")]),
    }, withGuardian({ maxRoundsPerTurn: 1 }));
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "slice alpha: attempt 0 failed with not_red; the ladder ends here\nthe red turn failed: questions still blocking after 1 rounds: q2");
    // the round cap's entry is not yet written: the end flush writes the ledger once more before the usage (M6.24, spec §5.6 M7)
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha"), "write launch ledger.json,ledger.md", "usage"]);
    assert.deepEqual(d.run.ledger, [answered("q1", one, src("alpha", "red"), "A.", 1), unassessed("q2", two, src("alpha", "red"))]);
    assert.equal(d.run.questions, 2);
    assert.equal(d.run.guardian.consults, 1);
  });

  test("red at the default cap 2: the third blocking result fails, naming every still-blocking id", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), asks("2", Q("b")), asks("3", Q("c"), Q("d"))],
      "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")])],
    });
    assert.equal(d.result.message, "slice alpha: attempt 0 failed with not_red; the ladder ends here\nthe red turn failed: questions still blocking after 2 rounds: q3, q4");
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision]), [["q1", "answered"], ["q2", "answered"], ["q3", "unassessed"], ["q4", "unassessed"]]);
  });

  test("green: agent_failed with R7's detail", () => {
    const d = drive({
      "implement:alpha:0": [RED, asks("1", Q("a")), asks("2", Q("b")), asks("3", Q("c"))],
      "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")])],
    });
    assert.equal(d.result.message, "slice alpha: attempt 0 failed with agent_failed; the ladder ends here\nthe green turn failed: questions still blocking after 2 rounds: q3");
    assert.deepEqual(d.trace, [
      "phase slices", ...ALPHA.slice(0, 3), ...consulted(1, 1), ANSWER("alpha"), ...consulted(1, 2), ANSWER("alpha"), "write launch ledger.json,ledger.md", "usage",
    ]);
  });

  test("the rounds count per turn: the green turn starts at round 0 after the red turn used its rounds", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), asks("2", Q("b")), RED, asks("3", Q("c")), GREEN],
      "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")]), ruled([R("q3", "C.")])],
    });
    assert.equal(d.reachedFinalize, true);
    assert.equal(d.run.guardian.consults, 3);
  });

  test("with a ladder: red's round cap is not_red, so the next attempt is red-first (verify, reset, implement:alpha:1 on alpha-a1)", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), asks("2", Q("b"))],
      "guardian:-:1": ruled([R("q1", "A.")]),
    }, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()));
    const i = d.trace.indexOf("shell verify:alpha:1 @slice-alpha");
    assert.ok(i > 0, d.trace.join("\n"));
    assert.deepEqual(d.trace.slice(i - 2, i + 3), [...consulted(1, 1).slice(2), ANSWER("alpha"), "shell verify:alpha:1 @slice-alpha", "shell reset:alpha:1 @slice-alpha", "agent implement:alpha:1 @slice-alpha"]);
    assert.equal(agents(d, "implement:alpha:1")[0].session, "alpha-a1");
    assert.equal(d.reachedFinalize, true);
  });

  test("with a ladder: green's round cap is agent_failed; the checkout is read before the fix (the answered turn may have committed)", () => {
    const d = drive({
      "implement:alpha:0": [RED, asks("1", Q("a")), asks("2", Q("b"))],
      "guardian:-:1": ruled([R("q1", "A.")]),
    }, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()));
    const i = d.trace.indexOf("shell verify:alpha:1 @slice-alpha");
    assert.deepEqual(d.trace.slice(i - 1, i + 3), [ANSWER("alpha"), "shell verify:alpha:1 @slice-alpha", "shell fix-diff:alpha:1 @slice-alpha", "agent fix:alpha:1 @slice-alpha"]);
    assert.equal(d.reachedFinalize, true);
  });

  test("an attempt after a failed one asks with its own number: source attempt 1, handle alpha-a1, rounds from 0", () => {
    const d = drive({
      "red-check:alpha:0": shell(0, "ok\n"),
      "implement:alpha:1": [asks("asks", Q("late")), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "Late.")]),
    }, fullConfig());
    assert.deepEqual(d.run.ledger, [answered("q1", Q("late"), src("alpha", "red", 1), "Late.", 1)]);
    assert.equal(agents(d, "implement:alpha:1")[1].prompt, "Answers to your questions:\nlate: Late.\nContinue the red turn and answer in the same format.");
    assert.equal(agents(d, "implement:alpha:1")[1].session, "alpha-a1");
  });
});

// ---- the answer send fails ----

describe("the answer send fails (spec §15: the turn's agent failure)", () => {
  test("at red: not_red, the red turn failed; at green: agent_failed", () => {
    const red = drive({ "implement:alpha:0": [asks("asks", Q("a")), err("AGENT_FAILED", "turn_budget:40")], "guardian:-:1": ruled([R("q1", "A.")]) });
    assert.equal(red.result.message, "slice alpha: attempt 0 failed with not_red; the ladder ends here\nthe red turn failed: AGENT_FAILED: turn_budget:40");
    const green = drive({ "implement:alpha:0": [RED, asks("asks", Q("a")), err("AGENT_TIMEOUT", "slow")], "guardian:-:1": ruled([R("q1", "A.")]) });
    assert.equal(green.result.message, "slice alpha: attempt 0 failed with agent_failed; the ladder ends here\nAGENT_TIMEOUT: slow");
  });

  test("an answer send that fails with another code fails the run, naming the answer", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a")), err("CANCELLED", "stopped")], "guardian:-:1": ruled([R("q1", "A.")]) });
    assert.equal(d.result.status, "failed");
    assert.equal(d.result.message, "answer to the red turn of slice alpha (attempt 0): CANCELLED: stopped");
  });
});

// ---- non-blocking questions ----

describe("non-blocking questions (spec §5.6 Non-blocking: the queue, with the source; failed attempts too)", () => {
  test("from the red turn, the green turn and a review gate: queued in arrival order, no consult in the slices, the queue consult after them", () => {
    const r1 = Q("naming", { blocking: false, kind: "clarify" });
    const g1 = Q("later", { blocking: false });
    const v1 = Q("review-q", { blocking: true, kind: "scope" }); // a review's question is never blocking
    const d = drive({
      "implement:alpha:0": [asks("red", r1), asks("green", g1)],
      "pre_review:alpha:0:1": reviewAsking(v1),
    });
    // the slices' trace is the one of a run without questions; the three queued ids go in one counted send of the phase adjust
    assert.deepEqual(d.trace, ["phase slices", ...ALPHA, ...BETA, ...QUEUE_CONSULT]);
    const left = leftByTheSlices(d);
    assert.deepEqual(left.ledger, [
      queued("q1", r1, [src("alpha", "red")]),
      queued("q2", g1, [src("alpha", "green")]),
      queued("q3", v1, [{ step: "pre_review", sliceId: "alpha", attempt: 0, turn: null, gate: "pre_review", chunk: 1 }]),
    ]);
    assert.deepEqual(left.queue, ["q1", "q2", "q3"]);
    assert.equal(left.guardian.consults, 0);
    assert.deepEqual(d.run.queue, []);
    assert.equal(d.run.guardian.consults, 1);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.route, e.decision, e.consult]), [["q1", "guardian", "backlog", 1], ["q2", "guardian", "backlog", 1], ["q3", "guardian", "backlog", 1]]);
  });

  test("a blocking and a non-blocking question in one result: ids in arrival order, only the blocking one consulted", () => {
    const nb = Q("aside", { blocking: false });
    const b = Q("must", { kind: "gap" });
    const d = drive({ "implement:alpha:0": [asks("both", nb, b), RED, GREEN], "guardian:-:1": ruled([R("q2", "Do it.")]) });
    const left = leftByTheSlices(d);
    assert.deepEqual(left.ledger, [queued("q1", nb, [src("alpha", "red")]), answered("q2", b, src("alpha", "red"), "Do it.", 1)]);
    assert.deepEqual(left.queue, ["q1"]);
    assert.equal(agents(d, "implement:alpha:0")[1].prompt, "Answers to your questions:\nmust: Do it.\nContinue the red turn and answer in the same format.");
    // the queue consult is the second counted send, and it takes q1 alone (the blocking q2 was answered in the slice)
    assert.deepEqual(d.run.queue, []);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision, e.consult]), [["q1", "backlog", 2], ["q2", "answered", 1]]);
  });

  test("questions of failed attempts are queued: a red turn whose check passes, a review gate that blocks", () => {
    const red = Q("r", { blocking: false });
    const rev = Q("v", { blocking: false });
    const notRed = drive({ "implement:alpha:0": asks("red", red), "red-check:alpha:0": shell(0, "ok\n") });
    assert.equal(notRed.result.status, "human_stop");
    assert.deepEqual(notRed.run.queue, ["q1"]);
    assert.deepEqual(notRed.run.ledger, [queued("q1", red, [src("alpha", "red")])]);
    const blocked = drive({ "pre_review:alpha:0:1": ok({ ...BLOCKS, questions: [rev] }) });
    assert.match(blocked.result.message, /^slice alpha: attempt 0 failed with pre_review_blocked;/);
    assert.deepEqual(blocked.run.ledger, [queued("q1", rev, [{ step: "pre_review", sliceId: "alpha", attempt: 0, turn: null, gate: "pre_review", chunk: 1 }])]);
  });

  test("an answer's result carries a non-blocking question: queued with the turn's source (the answer's result is the turn's)", () => {
    const nb = Q("aside", { blocking: false, question: "Should the flag also take a directory?" });
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("must")), asks("answered, one aside", nb), asks("green asks", Q("late")), asks("answered at green, one aside", Q("later", { blocking: false }))],
      "guardian:-:1": [ruled([R("q1", "Do it.")]), ruled([R("q3", "Late.")])],
    });
    assert.equal(d.reachedFinalize, true);
    const left = leftByTheSlices(d);
    assert.deepEqual(left.ledger, [
      answered("q1", Q("must"), src("alpha", "red"), "Do it.", 1),
      queued("q2", nb, [src("alpha", "red")]),
      answered("q3", Q("late"), src("alpha", "green"), "Late.", 2),
      queued("q4", Q("later", { blocking: false }), [src("alpha", "green")]),
    ]);
    assert.deepEqual(left.queue, ["q2", "q4"]);
    // the queue consult after the slices is the third counted send and takes q2 and q4
    assert.deepEqual(d.run.queue, []);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision, e.consult]), [["q1", "answered", 1], ["q2", "backlog", 3], ["q3", "answered", 2], ["q4", "backlog", 3]]);
  });

  test("a review gate of two chunks: the questions of every chunk are queued, each with its chunk (not only the gate's last)", () => {
    const cfg = oneRung();
    cfg.review.chunkLines = 20;
    const first = Q("first-chunk", { blocking: false, question: "Is the first half right?" });
    const second = Q("second-chunk", { blocking: false, question: "Is the second half right?" });
    const d = drive({
      "diff:alpha:0": shell(0, sim.staged(sim.fileDiff("src/alpha.ts", 30) + sim.fileDiff("test/alpha.test.ts", 3))),
      "pre_review:alpha:0:1": reviewAsking(first),
      "pre_review:alpha:0:2": reviewAsking(second),
    }, cfg);
    assert.ok(d.trace.includes("agent pre_review:alpha:0:2 @slice-alpha"), d.trace.join("\n"));
    const gate = (chunk: number): LedgerSource => ({ step: "pre_review", sliceId: "alpha", attempt: 0, turn: null, gate: "pre_review", chunk });
    assert.deepEqual(leftByTheSlices(d).ledger, [queued("q1", first, [gate(1)]), queued("q2", second, [gate(2)])]);
    // chunk 1 alone asks: still queued
    const one = drive({ "diff:alpha:0": shell(0, sim.staged(sim.fileDiff("src/alpha.ts", 30) + sim.fileDiff("test/alpha.test.ts", 3))), "pre_review:alpha:0:1": reviewAsking(first) }, cfg);
    assert.deepEqual(leftByTheSlices(one).ledger, [queued("q1", first, [gate(1)])]);
  });

  test("the asker repeating a non-blocking question in its answer's result: one entry, its source listed once (M6.21a review L3)", () => {
    const nb = Q("aside", { blocking: false });
    const d = drive({ "implement:alpha:0": [asks("a", nb, Q("must")), asks("b", nb), GREEN], "guardian:-:1": ruled([R("q2", "Do it.")]) });
    const left = leftByTheSlices(d);
    assert.deepEqual(left.ledger, [queued("q1", nb, [src("alpha", "red")]), answered("q2", Q("must"), src("alpha", "red"), "Do it.", 1)]);
    assert.deepEqual(left.queue, ["q1"]);
  });

  test("the same question twice in one slice is merged into the first entry's sources", () => {
    const q = Q("same", { blocking: false, question: "Is  the flag  repeatable?" });
    const d = drive({ "implement:alpha:0": [asks("red", q), asks("green", { ...q, id: "again", question: "Is the flag repeatable?" })] });
    const left = leftByTheSlices(d);
    assert.deepEqual(left.ledger, [queued("q1", q, [src("alpha", "red"), src("alpha", "green")])]);
    assert.deepEqual(left.queue, ["q1"]);
  });
});

// ---- guardian off ----

describe("guardian off (spec R7, §5.6: the v0.1.0 behaviour; every question dropped with one warning per run)", () => {
  const off = (): SdlcConfig => withGuardian({ enable: false });

  test("blocking and non-blocking, from turns and a review: no consult, no answer, nothing queued, one warning", () => {
    const d = drive({
      "implement:alpha:0": [asks("red", Q("one")), asks("green", Q("two", { blocking: false }))],
      "pre_review:alpha:0:1": reviewAsking(Q("three", { blocking: false })),
      "implement:beta:0": [asks("red", Q("four"))],
    }, off());
    assert.deepEqual(d.trace, ["phase slices", ...ALPHA, ...BETA]);
    assert.deepEqual(d.run.ledger, []);
    assert.deepEqual(d.run.queue, []);
    assert.equal(d.run.questions, 0);
    assert.deepEqual(d.run.warnings, ["guardian off: the workers' questions are dropped (first: one (alpha, attempt 0))"]);
  });

  test("the warning names the first question of the first asking result", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("first", { blocking: false }), Q("second"), Q("third"))] }, off());
    assert.deepEqual(d.run.warnings, ["guardian off: the workers' questions are dropped (first: first (alpha, attempt 0))"]);
  });

  test("a run whose workers ask nothing gets no warning; a review question alone gets the one warning", () => {
    assert.deepEqual(drive({}, off()).run.warnings, []);
    const d = drive({ "final_review:beta:0:1": reviewAsking(Q("late", { blocking: false })) }, off());
    assert.deepEqual(d.run.warnings, ["guardian off: the workers' questions are dropped (first: late (beta, attempt 0))"]);
  });
});

// ---- the consult's stop: the ordinary human_stop ----

describe("the consult's stop is the slices phase's ordinary human_stop (spec §5.6 Consult count and limit, Guardian failure; M4, L9)", () => {
  test("the limit before beta's first send: the ledger written, the partial branch of alpha, human_stop naming the count", () => {
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("a")), RED, GREEN],
      "guardian:-:1": ruled([R("q1", "A.")]),
      "implement:beta:0": [asks("asks", Q("b"))],
    }, withGuardian({ maxConsults: 1 }));
    assert.deepEqual(d.trace.slice(-7), [
      "shell commit-id:alpha:0 @slice-alpha", "shell keep:alpha:0 @-", "shell merge:beta:0 @slice-beta", "agent implement:beta:0 @slice-beta",
      "write launch ledger.json,ledger.md", "shell partial:beta:0 @-", "usage",
    ]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "guardian consult limit 1 reached (1 guardian consults this run); question q2 still blocking");
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.deepEqual(d.run.ledger.at(-1), unassessed("q2", Q("b"), src("beta", "red")));
    const partial = d.effects.at(-2);
    const accepted = d.run.slices.find((x) => x.id === "alpha")?.commit;
    assert.ok(partial?.kind === "shell" && partial.cmd.includes(`git branch '${PARTIAL}' '${accepted}'`));
  });

  test("the limit in the first slice: no slice accepted, no partial branch", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a"))] }, withGuardian({ maxConsults: 3 }), { guardian: { generation: 1, sends: 3, lastContextTokens: null, consults: 3 } });
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], "write launch ledger.json,ledger.md", "usage"]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "guardian consult limit 3 reached (3 guardian consults this run); question q1 still blocking");
    assert.equal(d.result.partialBranch, null);
  });

  test("the guardian failing twice at beta's green turn: the retry rotated, both failures written, human_stop with the partial branch (L9)", () => {
    const d = drive({
      "implement:beta:0": [RED, asks("asks", Q("b"))],
      "guardian:-:1": err("AGENT_FAILED", "crashed"),
      "guardian:-:2": err("AGENT_TIMEOUT", "no answer in time"),
    });
    assert.deepEqual(d.trace.slice(-8), [
      "shell red-check:beta:0 @slice-beta", "agent implement:beta:0 @slice-beta",
      "agent guardian:-:1 @-", "write launch ledger.json,ledger.md", "agent guardian:-:2 @-", "write launch ledger.json,ledger.md",
      "shell partial:beta:0 @-", "usage",
    ]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "guardian: AGENT_TIMEOUT: no answer in time; question q1 still blocking");
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.deepEqual(d.run.ledger, [unassessed("q1", Q("b"), src("beta", "green"))]);
    assert.equal(d.run.guardian.consults, 2);
  });

  test("a partial branch that git refuses: still human_stop with the consult's message, and a warning", () => {
    const d = drive({
      "implement:beta:0": [asks("asks", Q("b"))],
      "guardian:-:1": err("AGENT_FAILED", "crashed"),
      "guardian:-:2": err("RESULT_INVALID", "no json"),
      "partial:beta:0": shell(128, "", "fatal: exists\n"),
    });
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "guardian: RESULT_INVALID: no json; question q1 still blocking");
    assert.equal(d.result.partialBranch, null);
    assert.ok(d.result.warnings.includes(sim.partialGone("git branch exited 128: fatal: exists", d.run.slices[0].commit)));
  });

  test("an owner's No at beta: the consult's facts reach the stop (the evidence guardian:1, the proposal), human_stop with the partial branch", () => {
    const d = drive({
      "implement:beta:0": [asks("asks", Q("b"))],
      "guardian:-:1": ruled([R("q1", "B.", { shiftTier: 3, flags: { ...NO_FLAGS, changesAcceptance: true } })]),
      "checkpoint sdlc-shift-q1": ok({ approved: false, viewWarning: null }),
    });
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "shift proposal q1 rejected: What about b?");
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.ok(d.run.evidence.some((x) => x.label === "guardian:1"), JSON.stringify(d.run.evidence.map((x) => x.label)));
    assert.equal(d.run.proposal, `${LAUNCH_DIR}proposals/q1.md`);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.route, e.decision]), [["q1", "owner", "rejected"]]);
  });

  test("a fatal guardian code fails the run, and the accepted slice still gets its partial branch", () => {
    const d = drive({ "implement:beta:0": [asks("asks", Q("b"))], "guardian:-:1": err("RESUME_STATE", "no record") });
    assert.equal(d.result.status, "failed");
    assert.equal(d.result.message, "guardian: RESUME_STATE: no record");
    // no slice stopped the run here: the effect carries the last accepted slice's name
    assert.deepEqual(d.trace.slice(-2), ["shell partial:alpha:0 @-", "usage"]);
    assert.equal(d.result.partialBranch, PARTIAL);
  });

  test("a failed ledger write fails the run", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a"))], "guardian:-:1": ruled([R("q1", "A.")]), "write launch": err("WRITE_FAILED", "disk full") });
    assert.equal(d.result.status, "failed");
    assert.equal(d.result.message, "guardian ledger write: WRITE_FAILED: disk full");
  });
});

// ---- count, retry, rotation, variant F ----

describe("count, retry and rotation inside the slices phase (spec §5.6 Handle, rotation, seed; Consult count and limit (a))", () => {
  test("a rotation retry at consults = maxConsults is sent and counted; the next blocking consult is refused", () => {
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("a")), RED, GREEN],
      "guardian:-:1": err("AGENT_FAILED", "crashed"),
      "guardian:-:2": ruled([R("q1", "A.")]),
      "implement:beta:0": [asks("asks", Q("b"))],
    }, withGuardian({ maxConsults: 1 }));
    assert.deepEqual(d.trace.slice(1, 8), [
      ALPHA[0], "agent guardian:-:1 @-", "write launch ledger.json,ledger.md", "agent guardian:-:2 @-", "write launch ledger.json,ledger.md",
      "evidence guardian:2", ANSWER("alpha"),
    ]);
    assert.equal(d.result.message, "guardian consult limit 1 reached (2 guardian consults this run); question q2 still blocking");
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.deepEqual(d.run.ledgerEvents, [
      { event: "guardian_failed", consult: 1, code: "AGENT_FAILED", message: "crashed" },
      { event: "rotation", consult: 2, generation: 2, reason: "failure" },
    ]);
  });

  test("rotation by sends: the third consult goes to guardian-g2 with the seed; later sends of a generation carry no seed", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), RED, asks("2", Q("b")), GREEN],
      "implement:beta:0": [asks("3", Q("c")), RED, GREEN],
      "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")])],
      "guardian:-:2": ruled([R("q3", "C.")]),
    }, withGuardian({ rotateAfterSends: 2 }));
    const sends = d.effects.flatMap((e) => (e.kind === "agent" && e.step === "guardian" ? [e] : []));
    assert.deepEqual(sends.map((e) => [e.label, e.session]), [["guardian:-:1", "guardian-g1"], ["guardian:-:1", "guardian-g1"], ["guardian:-:2", "guardian-g2"]]);
    // the design's title is in the seed only, never in a consult's own text
    assert.deepEqual(sends.map((e) => e.prompt.includes(DESIGN.title)), [true, false, true]);
    assert.deepEqual(d.run.ledgerEvents, [{ event: "rotation", consult: 3, generation: 2, reason: "sends" }]);
    assert.equal(d.reachedFinalize, true);
  });

  test("rotation by tokens: a send that reported contextTokens ≥ rotateAtTokens moves the next consult to guardian-g2", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), RED, asks("2", Q("b")), GREEN],
      "guardian:-:1": ruled([R("q1", "A.")], 100000),
      "guardian:-:2": ruled([R("q2", "B.")], 5),
    });
    assert.deepEqual(d.effects.flatMap((e) => (e.kind === "agent" && e.step === "guardian" ? [e.session] : [])), ["guardian-g1", "guardian-g2"]);
    assert.deepEqual(d.run.ledgerEvents, [{ event: "rotation", consult: 2, generation: 2, reason: "tokens" }]);
    assert.equal(d.run.guardian.lastContextTokens, 5);
  });

  test("variant F (rotateAfterSends 1): every guardian send has no handle and carries the seed", () => {
    const d = drive({
      "implement:alpha:0": [asks("1", Q("a")), RED, asks("2", Q("b")), GREEN],
      "guardian:-:1": ruled([R("q1", "A.")]),
      "guardian:-:2": ruled([R("q2", "B.")]),
    }, withGuardian({ rotateAfterSends: 1 }));
    const sends = d.effects.flatMap((e) => (e.kind === "agent" && e.step === "guardian" ? [e] : []));
    assert.deepEqual(sends.map((e) => [e.label, e.session, e.prompt.includes(DESIGN.title)]), [["guardian:-:1", null, true], ["guardian:-:2", null, true]]);
    assert.equal(d.reachedFinalize, true);
  });
});

// ---- the sub-state ----

describe("the consult inside the phase's sub-state (a cold resume, a state the phase did not build)", () => {
  test("every step through JSON gives the same trace and result", () => {
    const script: Script = {
      "implement:alpha:0": [asks("1", Q("a"), Q("n", { blocking: false })), RED, asks("2", Q("b")), GREEN],
      "guardian:-:1": err("AGENT_FAILED", "x"),
      "guardian:-:2": [ruled([R("q1", "A.")]), ruled([R("q3", "B.")])],
    };
    const plain = drive(script);
    const copied = drive(script, oneRung(), {}, true);
    assert.deepEqual(copied.trace, plain.trace);
    assert.deepEqual(copied.effects, plain.effects);
    assert.deepEqual(copied.result, plain.result);
    assert.equal(plain.reachedFinalize, true);
  });

  test("a consult or answer sub-state without its fields fails the run as an unknown sub-state", () => {
    const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
    const cfg = oneRung();
    let adv = m.start(INPUT, cfg);
    adv = m.advance(adv.state, ok(null), cfg); // phase slices → the red turn
    adv = m.advance(adv.state, asks("asks", Q("a")), cfg); // → the guardian
    assert.equal(adv.effect?.kind, "agent");
    const sub = adv.state.sub as Record<string, unknown>;
    assert.equal(sub.step, "consult");
    const cs = sub.cs as Record<string, unknown>;
    const broken = [
      { ...sub, cs: undefined }, { ...sub, cs: { ...cs, at: null } }, { ...sub, turn: "blue" }, { ...sub, round: 0 },
      { ...sub, w: { ...(sub.w as object), a: -1 } },
      // the consult's own state, checked by consult.ts's guard (M6.21a review L4): never a TypeError
      { ...sub, cs: { ...cs, at: { step: "bogus" } } }, { ...sub, cs: { ...cs, at: { step: "ledger" } } },
      { ...sub, cs: { ...cs, at: { step: "ledger", then: { next: "bogus" } } } }, { ...sub, cs: { ...cs, at: { step: "ledger", then: { next: "stop" } } } },
      { ...sub, cs: { ...cs, at: { step: "proposal", qid: "q1" } } }, { ...sub, cs: { ...cs, at: { step: "evidence", label: "guardian:1" } } },
      { ...sub, cs: { ...cs, kind: "queue" } }, { ...sub, cs: { ...cs, kind: "assess" } }, { ...sub, cs: { ...cs, source: null } },
      { ...sub, cs: { ...cs, source: { step: "implement" } } }, { ...sub, cs: { ...cs, asked: [] } }, { ...sub, cs: { ...cs, asked: [{ qid: "q1" }] } },
      { ...sub, cs: { ...cs, batches: [["q1"]] } }, { ...sub, cs: { ...cs, batches: null } }, { ...sub, cs: { ...cs, retry: "no" } },
      { ...sub, cs: { ...cs, items: null } },
      // a well-formed queue or assess consult is no blocking consult: the slices phase keeps none
      ...(["queue", "assess"] as const).map((kind) => ({ ...sub, cs: { ...cs, kind, asked: [], source: null, batches: [["q1"]], batch: 0 } })),
    ];
    /** The run's end after `a`: the machine reads the usage of a finished phase first. */
    const end = (a: Advance): SdlcResult | null => (a.effect?.kind === "usage" ? m.advance(a.state, ok({ usage: USAGE, usageError: null }), cfg).result : a.result);
    for (const s of broken) {
      const r = end(m.advance({ ...adv.state, sub: s }, ruled([R("q1", "A.")]), cfg));
      assert.equal(r?.status, "failed", JSON.stringify(s));
      assert.equal(r?.message, "slices phase: unknown sub-state");
    }
    const after = m.advance(adv.state, ruled([R("q1", "A.")]), cfg); // → the ledger write
    const write = m.advance(after.state, ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`, `${LAUNCH_DIR}ledger.md`] }), cfg); // → the evidence
    const answer = m.advance(write.state, ok(null), cfg); // → the answer send
    const asub = answer.state.sub as Record<string, unknown>;
    assert.equal(asub.step, "answer");
    for (const s of [{ ...asub, round: 0 }, { ...asub, turn: "blue" }, { ...asub, round: "1" }]) {
      assert.equal(end(m.advance({ ...answer.state, sub: s }, RED, cfg))?.message, "slices phase: unknown sub-state", JSON.stringify(s));
    }
  });
});

// ================================================================ M6.21b: the fix turn, the owner route, the scope delta

/** A config with two rungs (rung 0 and the ladder's first): attempt 0 and one fix (attempt 1), then the ladder ends. */
const twoRungs = (g: Partial<GuardianCfg> = {}): SdlcConfig => {
  const cfg = fullConfig();
  for (const tier of ["low", "standard", "critical"] as const) cfg.workflows.hybrid.ladder[tier] = cfg.workflows.hybrid.ladder[tier].slice(0, 1);
  return withGuardian(g, cfg);
};
const FIXED = ok({ claimedPassed: false, summary: "fixed" });
/** Attempt 0's check fails: attempt 1 is a fix (spec §5.2), on the handle `alpha-f1`. */
const CHECK_FAILS = { "check:alpha:0": shell(1, "FAIL: x\n") };
const fixSrc = (sliceId: string, attempt: number): LedgerSource => ({ step: "fix", sliceId, attempt, turn: "fix", gate: null, chunk: null });
const FIX_ANSWER = (id: string, a: number): string => `agent fix:${id}:${a} @slice-${id}`;
/** `git status --porcelain -z` listing `paths` as untracked, and the staged diff of the same paths. */
const listing = (...paths: string[]): EffectResult => shell(0, paths.map((p) => `?? ${p}\u0000`).join(""));
/** The staged diff read of `paths` (v0.2.1: the reviewed tree first). */
const diffOf = (...paths: string[]): EffectResult => shell(0, sim.staged(paths.map((p) => sim.fileDiff(p, 3)).join("")));
const S3_FLAGS = { ...NO_FLAGS, changesAcceptance: true };
/** A scope ruling (spec §5.6: `needsScope` with `addPaths`), S2 unless `over` says otherwise. */
const scopeR = (qid: string, answer: string, addPaths: ScopePath[], over: Partial<Ruling> = {}): Ruling =>
  R(qid, answer, { shiftTier: 2, flags: { ...NO_FLAGS, needsScope: true }, addPaths, ...over });
const EXTRA: ScopePath = { path: "src/extra.ts", role: "file" };
const EXTRA_TEST: ScopePath = { path: "test/extra.test.ts", role: "test" };
const ALPHA_PATHS = ["src/alpha.ts", "test/alpha.test.ts"];
/** The line the answer carries for the paths a ruling asked for and the file bound kept out (spec §5.6 Applying, rev 6.22). */
const NOT_ADDED = (paths: string): string => `Not added to the slice's scope (slices.maxFiles): ${paths}. Do not edit them; proceed without them.`;
const scopeQ = Q("extra", { kind: "scope", question: "May I add src/extra.ts?" });
const ownerNo = ok({ approved: false, viewWarning: null });

describe("the fix turn asks (spec R7, §5.6 Blocking (3): the fix handle <sliceId>-f<a>)", () => {
  const why = Q("why", { kind: "clarify", question: "Is the failing assertion the spec's or a typo?" });
  const script: Script = { ...CHECK_FAILS, "fix:alpha:1": [asks("fix asks", why), FIXED], "guardian:-:1": ruled([R("q1", "The spec's: keep it.")]) };

  test("no checkout read for the asking result: the consult outside every scope, then the answer on the fix handle, then the checkout read", () => {
    const d = drive(script, fullConfig());
    const i = d.trace.indexOf("agent fix:alpha:1 @slice-alpha");
    assert.ok(i > 0, d.trace.join("\n"));
    assert.deepEqual(d.trace.slice(i - 1, i + 8), [
      "shell fix-diff:alpha:1 @slice-alpha", FIX_ANSWER("alpha", 1), ...consulted(1, 1), FIX_ANSWER("alpha", 1),
      "shell head:alpha:1 @slice-alpha", "shell status:alpha:1 @slice-alpha", "shell check:alpha:1 @slice-alpha",
    ]);
    assert.equal(d.reachedFinalize, true);
  });

  test("the answer send is the fix turn's effect with the answers as its prompt: label, step, model, schema, scope, session alpha-f1, guides", () => {
    const d = drive(script, fullConfig());
    const [fix, answer] = agents(d, "fix:alpha:1");
    assert.equal(agents(d, "fix:alpha:1").length, 2);
    assert.deepEqual({ ...answer, prompt: "" }, { ...fix, prompt: "" });
    assert.equal(answer.step, "fix");
    assert.equal(answer.session, "alpha-f1");
    assert.equal(answer.worktree, "slice-alpha");
    assert.equal(answer.prompt, "Answers to your questions:\nwhy: The spec's: keep it.\nContinue the fix turn and answer in the same format.");
  });

  test("the consult names the fix turn as its source; the ledger holds q1 answered with the fix source", () => {
    const d = drive(script, fullConfig());
    const [g] = agents(d, "guardian:-:1");
    assert.ok(g.prompt.endsWith(consultPrompt([{ qid: "q1", question: { ...why, blocking: true } }], fixSrc("alpha", 1), "/runs/r1/slice-alpha")));
    assert.deepEqual(d.run.ledger, [answered("q1", why, fixSrc("alpha", 1), "The spec's: keep it.", 1)]);
    assert.equal(d.run.guardian.consults, 1);
  });

  test("the answered fix turn's next result is its first: a second blocking question is round 2 (≤ maxRoundsPerTurn 2)", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("1", Q("a")), asks("2", Q("b")), FIXED], "guardian:-:1": [ruled([R("q1", "A.")]), ruled([R("q2", "B.")])] }, fullConfig());
    const i = d.trace.indexOf("agent fix:alpha:1 @slice-alpha");
    assert.deepEqual(d.trace.slice(i, i + 10), [
      FIX_ANSWER("alpha", 1), ...consulted(1, 1), FIX_ANSWER("alpha", 1), ...consulted(1, 2), FIX_ANSWER("alpha", 1), "shell head:alpha:1 @slice-alpha",
    ]);
    assert.equal(d.reachedFinalize, true);
  });

  test("the round cap at the fix turn: agent_failed with R7's detail, the id entered unassessed with the fix source", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("1", Q("a")), asks("2", Q("b"))], "guardian:-:1": ruled([R("q1", "A.")]) }, twoRungs({ maxRoundsPerTurn: 1 }));
    assert.equal(d.result.status, "human_stop", d.trace.join("\n"));
    assert.equal(d.result.message, "slice alpha: attempt 1 failed with agent_failed; the ladder ends here\nthe fix turn failed: questions still blocking after 1 rounds: q2");
    assert.deepEqual(d.run.ledger, [answered("q1", Q("a"), fixSrc("alpha", 1), "A.", 1), unassessed("q2", Q("b"), fixSrc("alpha", 1))]);
    assert.deepEqual(d.trace.slice(-4), ["evidence guardian:1", FIX_ANSWER("alpha", 1), "write launch ledger.json,ledger.md", "usage"]);
  });

  test("with a ladder: the fix turn's round cap reads the checkout before the next fix (the answered turn may have committed)", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("1", Q("a")), asks("2", Q("b"))], "guardian:-:1": ruled([R("q1", "A.")]) }, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()));
    const i = d.trace.indexOf("shell verify:alpha:2 @slice-alpha");
    assert.ok(i > 0, d.trace.join("\n"));
    assert.deepEqual(d.trace.slice(i - 1, i + 3), [FIX_ANSWER("alpha", 1), "shell verify:alpha:2 @slice-alpha", "shell fix-diff:alpha:2 @slice-alpha", FIX_ANSWER("alpha", 2)]);
    assert.equal(d.reachedFinalize, true);
  });

  test("non-blocking questions of the fix turn and of its answer are queued with the fix source, also when the fix attempt fails", () => {
    const aside = Q("aside", { blocking: false, question: "Should the error name the file?" });
    const later = Q("later", { blocking: false, question: "A second aside?" });
    const d = drive({
      ...CHECK_FAILS, "check:alpha:1": shell(1, "FAIL: still\n"),
      "fix:alpha:1": [asks("both", aside, Q("must")), asks("answered, an aside", later)], "guardian:-:1": ruled([R("q2", "Do it.")]),
    }, twoRungs());
    assert.equal(d.result.status, "human_stop");
    assert.deepEqual(d.run.ledger, [
      queued("q1", aside, [fixSrc("alpha", 1)]), answered("q2", Q("must"), fixSrc("alpha", 1), "Do it.", 1), queued("q3", later, [fixSrc("alpha", 1)]),
    ]);
    assert.deepEqual(d.run.queue, ["q1", "q3"]);
  });

  test("the fix answer send fails: an agent failure is the fix turn's agent_failed (the checkout read first), another code fails the run", () => {
    const agent = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", Q("a")), err("AGENT_TIMEOUT", "slow")], "guardian:-:1": ruled([R("q1", "A.")]) }, twoRungs());
    assert.equal(agent.result.message, "slice alpha: attempt 1 failed with agent_failed; the ladder ends here\nAGENT_TIMEOUT: slow");
    const ladder = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", Q("a")), err("AGENT_TIMEOUT", "slow")], "guardian:-:1": ruled([R("q1", "A.")]) }, fullConfig());
    const i = ladder.trace.indexOf("shell verify:alpha:2 @slice-alpha");
    assert.deepEqual(ladder.trace.slice(i - 1, i + 1), [FIX_ANSWER("alpha", 1), "shell verify:alpha:2 @slice-alpha"]);
    const other = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", Q("a")), err("CANCELLED", "stopped")], "guardian:-:1": ruled([R("q1", "A.")]) }, fullConfig());
    assert.equal(other.result.status, "failed");
    assert.equal(other.result.message, "answer to the fix turn of slice alpha (attempt 1): CANCELLED: stopped");
  });

  test("guardian off: the fix turn's questions are dropped with the one warning, the checkout read follows the fix", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", why), FIXED] }, withGuardian({ enable: false }, fullConfig()));
    const i = d.trace.indexOf("agent fix:alpha:1 @slice-alpha");
    assert.equal(d.trace[i + 1], "shell head:alpha:1 @slice-alpha");
    assert.deepEqual(d.run.ledger, []);
    assert.deepEqual(d.run.warnings, ["guardian off: the workers' questions are dropped (first: why (alpha, attempt 1))"]);
  });

  test("an owner-routed ruling at the fix turn: proposal, checkpoint, ledger, evidence, then Yes is the answer on the fix handle", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", why), FIXED], "guardian:-:1": ruled([R("q1", "Keep it.", { shiftTier: 3, flags: S3_FLAGS })]) }, fullConfig());
    const i = d.trace.indexOf("agent guardian:-:1 @-");
    assert.deepEqual(d.trace.slice(i, i + 6), [
      "agent guardian:-:1 @-", "write launch proposals/q1.md", "checkpoint sdlc-shift-q1", "write launch ledger.json,ledger.md", "evidence guardian:1", FIX_ANSWER("alpha", 1),
    ]);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.route, e.decision, e.decidedBy, e.sources[0].turn]), [["q1", "owner", "approved", "owner", "fix"]]);
  });

  test("a fix turn's consult through JSON at every step (a cold resume) gives the same trace and result", () => {
    const plain = drive(script, fullConfig());
    const copied = drive(script, fullConfig(), {}, true);
    assert.deepEqual(copied.trace, plain.trace);
    assert.deepEqual(copied.effects, plain.effects);
    assert.deepEqual(copied.result, plain.result);
  });
});

// ---- the fix prompt after a round cap (M6.21a review M2) ----

describe("the fix prompt after a round cap lists the questions still blocking by their text (M6.21a review M2, spec §5.2)", () => {
  const GLOSS = "What it means: the previous turn still had blocking questions after the round cap (guardian.maxRoundsPerTurn rounds of answers); " +
    "they are listed below. Settle them from the design, the plan and the decisions in force, and ask only what they leave open.";

  test("a green round cap: the fix prompt names the questions one line each, not 'budget or time ran out', not the machine's ids", () => {
    const d = drive({
      "implement:alpha:0": [RED, asks("1", Q("a", { question: "First?" })), asks("2", Q("b", { question: "Is it\n  seconds?" }), Q("c", { question: "Or ms?" }))],
      "guardian:-:1": ruled([R("q1", "A.")]),
    }, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()));
    const [fix] = agents(d, "fix:alpha:1");
    assert.ok(fix !== undefined, d.trace.join("\n"));
    assert.ok(fix.prompt.includes(`Failure kind: agent_failed\n${GLOSS}\n\nQuestions still blocking:\n- Is it seconds?\n- Or ms?\n\n`), fix.prompt);
    assert.ok(!fix.prompt.includes("budget or time ran out"));
    assert.ok(!fix.prompt.includes("Failure detail:"));
    assert.ok(!/\bq[23]\b/.test(fix.prompt), fix.prompt);
    assert.equal(d.reachedFinalize, true);
  });

  test("a fix turn's round cap: the next fix prompt names its questions too", () => {
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("1", Q("a")), asks("2", Q("b", { question: "Which file?" }))], "guardian:-:1": ruled([R("q1", "A.")]) }, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()));
    const [fix2] = agents(d, "fix:alpha:2");
    assert.ok(fix2.prompt.includes(`Failure kind: agent_failed\n${GLOSS}\n\nQuestions still blocking:\n- Which file?\n\n`), fix2.prompt);
  });

  test("the question texts survive a cold resume (the failure's questions are kept in the sub-state)", () => {
    const script: Script = { "implement:alpha:0": [RED, asks("1", Q("a")), asks("2", Q("b", { question: "Kept?" }))], "guardian:-:1": ruled([R("q1", "A.")]) };
    const cfg = withGuardian({ maxRoundsPerTurn: 1 }, fullConfig());
    const plain = drive(script, cfg);
    const copied = drive(script, withGuardian({ maxRoundsPerTurn: 1 }, fullConfig()), {}, true);
    assert.equal(agents(copied, "fix:alpha:1")[0].prompt, agents(plain, "fix:alpha:1")[0].prompt);
    assert.ok(agents(plain, "fix:alpha:1")[0].prompt.includes("- Kept?"));
  });

  test("an agent failure that is no round cap keeps its gloss and its detail", () => {
    const d = drive({ "implement:alpha:0": [RED, err("AGENT_TIMEOUT", "slow")] }, fullConfig());
    const [fix] = agents(d, "fix:alpha:1");
    assert.ok(fix.prompt.includes("Failure kind: agent_failed\nWhat it means: the previous agent turn did not complete (its budget or time ran out).\n\nFailure detail:\nAGENT_TIMEOUT: slow"), fix.prompt);
    assert.ok(!fix.prompt.includes("Questions still blocking"));
  });

  test("fixPrompt: a question over QUESTION_LINE_BYTES is clipped, one line each", () => {
    assert.equal(QUESTION_LINE_BYTES, 4000);
    const p = fixPrompt({ task: "t" }, PLAN.slices[0], { kind: "agent_failed", detail: "the green turn failed: questions still blocking after 2 rounds: q7", blocking: ["x".repeat(5000), "two\nlines"] }, [], "", null);
    assert.ok(p.includes(`Questions still blocking:\n- ${"x".repeat(3997)}…\n- two lines\n\n`), p);
    assert.ok(!p.includes("q7"));
  });

  test("a sub-state whose failure carries questions of no shape fails the run as an unknown sub-state", () => {
    const m = createMachine({ design: stubPlan(opened()), slices: phaseSlices, adjust: phaseAdjust, finalize: recordingFinalize([]) });
    const cfg = fullConfig();
    const facts = { ...initialFacts(INPUT, true), ...opened() } as RunFacts;
    const rungs = cfg.workflows.hybrid.ladder.standard;
    const w1 = { index: 0, a: 1, rung: 1, red: true, rungs, history: [{ rung: 0, red: true, failure: { kind: "agent_failed", sig: "agent_failed:00000000" } }], base: HEAD, wave: null };
    const fail = { kind: "agent_failed", detail: "d", findings: [] };
    const end = (sub: unknown): SdlcResult | null => {
      let a = m.advance({ phase: "slices", run: facts, sub }, ok(null), cfg);
      for (let i = 0; i < 3 && a.effect?.kind === "usage"; i++) a = m.advance(a.state, ok({ usage: USAGE, usageError: null }), cfg);
      return a.result;
    };
    for (const blocking of [[1], "q", [null]]) {
      assert.equal(end({ step: "fix_diff", w: w1, fail: { ...fail, blocking } })?.message, "slices phase: unknown sub-state", JSON.stringify(blocking));
    }
    // a well-formed one is read: the fix turn follows
    const good = m.advance({ phase: "slices", run: facts, sub: { step: "fix_diff", w: w1, fail: { ...fail, blocking: ["Which?"] } } }, shell(0, ""), cfg);
    assert.equal(good.effect?.kind === "agent" && good.effect.label, "fix:alpha:1");
    // and a consult or answer of the fix turn at attempt 0 is no state the phase builds
    const w0 = { index: 0, a: 0, rung: 0, red: true, rungs, history: [], base: HEAD, wave: null };
    assert.equal(end({ step: "answer", w: w0, turn: "fix", round: 1, guides: [], fail })?.message, "slices phase: unknown sub-state");
  });
});

// ---- the owner route (spec §5.6 Owner channel) ----

describe("the owner route inside the slices phase (spec §5.6 Owner channel): per owner-routed id a proposal and sdlc-shift-q<n>", () => {
  const s3 = (qid: string, answer: string): Ruling => R(qid, answer, { shiftTier: 3, flags: S3_FLAGS });

  test("Yes: the proposal written to the launch dir, the checkpoint, the ledger, the evidence, then the answer; the run goes on", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a")), RED, GREEN], "guardian:-:1": ruled([s3("q1", "Change AC-1.")]) });
    assert.deepEqual(d.trace, [
      "phase slices", ALPHA[0], "agent guardian:-:1 @-", "write launch proposals/q1.md", "checkpoint sdlc-shift-q1",
      "write launch ledger.json,ledger.md", "evidence guardian:1", ANSWER("alpha"), ...ALPHA.slice(1), ...BETA,
    ]);
    const cp = d.effects.find((e) => e.kind === "checkpoint" && e.name === "sdlc-shift-q1");
    assert.ok(cp?.kind === "checkpoint" && cp.prompt === `Approve shift proposal q1 (S3, slice alpha)? Proposal: ${LAUNCH_DIR}proposals/q1.md`, JSON.stringify(cp));
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.shift, e.route, e.decision, e.decidedBy]), [["q1", 3, "owner", "approved", "owner"]]);
    assert.deepEqual(d.run.proposals.map((p) => p.name), ["proposals/q1.md"]);
    assert.equal(d.run.proposal, null);
    assert.equal(agents(d, "implement:alpha:0")[1].prompt, "Answers to your questions:\na: Change AC-1.\nContinue the red turn and answer in the same format.");
    assert.equal(d.reachedFinalize, true);
  });

  test("two owner routes: one proposal and checkpoint each, in id order; the second's No stops at beta with the partial branch", () => {
    const d = drive({
      "implement:beta:0": [asks("asks", Q("b1"), Q("b2", { question: "Drop AC-2?" }))],
      "guardian:-:1": ruled([s3("q1", "One."), s3("q2", "Two.")]),
      "checkpoint sdlc-shift-q2": ownerNo,
    });
    assert.deepEqual(d.trace.slice(-10), [
      "agent implement:beta:0 @slice-beta", "agent guardian:-:1 @-", "write launch proposals/q1.md", "checkpoint sdlc-shift-q1",
      "write launch proposals/q2.md", "checkpoint sdlc-shift-q2", "write launch ledger.json,ledger.md", "evidence guardian:1", "shell partial:beta:0 @-", "usage",
    ]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "shift proposal q2 rejected: Drop AC-2?");
    assert.equal(d.result.partialBranch, PARTIAL);
    assert.equal(d.run.proposal, `${LAUNCH_DIR}proposals/q2.md`);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision, e.decidedBy]), [["q1", "approved", "owner"], ["q2", "rejected", "owner"]]);
  });

  test("the first No stops at once: the later owner route is never proposed nor asked, and stays unassessed", () => {
    const d = drive({ "implement:beta:0": [asks("asks", Q("b1"), Q("b2"))], "guardian:-:1": ruled([s3("q1", "One."), s3("q2", "Two.")]), "checkpoint sdlc-shift-q1": ownerNo });
    assert.ok(!d.trace.includes("write launch proposals/q2.md") && !d.trace.includes("checkpoint sdlc-shift-q2"), d.trace.join("\n"));
    assert.equal(d.result.message, "shift proposal q1 rejected: What about b1?");
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.decision]), [["q1", "rejected"], ["q2", "unassessed"]]);
    assert.equal(d.run.proposal, `${LAUNCH_DIR}proposals/q1.md`);
  });

  test("a No in the first slice: no slice accepted, no partial branch; the ledger and the evidence before the end", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a"))], "guardian:-:1": ruled([s3("q1", "One.")]), "checkpoint sdlc-shift-q1": ownerNo });
    assert.deepEqual(d.trace, [
      "phase slices", ALPHA[0], "agent guardian:-:1 @-", "write launch proposals/q1.md", "checkpoint sdlc-shift-q1", "write launch ledger.json,ledger.md", "evidence guardian:1", "usage",
    ]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.partialBranch, null);
    assert.equal(d.run.proposal, `${LAUNCH_DIR}proposals/q1.md`);
  });
});

// ---- the scope delta (spec §5.6 Applying, rev 6.1 H3) ----

describe("an applied ruling's addPaths extend the asking slice in run.plan (spec §5.6 Applying, H3)", () => {
  const extended = (files: string[], tests: string[]): TddPlan => ({ ...PLAN, slices: [{ ...PLAN.slices[0], files, tests }, PLAN.slices[1]] });
  const scoped = (paths: string[]): Script => ({ "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths) });
  const ALL = [...ALPHA_PATHS, "src/extra.ts", "test/extra.test.ts"];

  test("S2 by the guardian: the slice gains the paths, the scope gate takes them, the green prompt and finalize read the extended slice", () => {
    const d = drive({
      ...scoped(ALL), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add both.", [EXTRA, EXTRA_TEST])]),
    });
    assert.deepEqual(d.trace, ["phase slices", ALPHA[0], ...consulted(1, 1), ANSWER("alpha"), ...ALPHA.slice(1), ...BETA]);
    assert.equal(d.reachedFinalize, true);
    assert.deepEqual(d.run.plan, extended(["src/alpha.ts", "src/extra.ts"], ["test/alpha.test.ts", "test/extra.test.ts"]));
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.shift, e.route, e.decision, e.scopeDelta]), [["q1", 2, "guardian", "answered", [EXTRA, EXTRA_TEST]]]);
    assert.deepEqual(d.run.warnings, []);
    const green = agents(d, "implement:alpha:0")[2];
    assert.ok(green.prompt.includes("- src/extra.ts\n- test/alpha.test.ts\n- test/extra.test.ts"), green.prompt);
  });

  test("S3 by the owner (more paths than maxAddedPaths), Yes: the slice gains them, the scope gate takes them", () => {
    const d = drive({
      ...scoped(ALL), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add both.", [EXTRA, EXTRA_TEST])]),
    }, withGuardian({ maxAddedPaths: 1 }));
    assert.ok(d.trace.includes("checkpoint sdlc-shift-q1"), d.trace.join("\n"));
    assert.equal(d.reachedFinalize, true);
    assert.deepEqual(d.run.plan, extended(["src/alpha.ts", "src/extra.ts"], ["test/alpha.test.ts", "test/extra.test.ts"]));
    assert.deepEqual(d.run.ledger.map((e) => [e.shift, e.route, e.decision, e.scopeDelta]), [[3, "owner", "approved", [EXTRA, EXTRA_TEST]]]);
    assert.ok(!d.run.proposals[0].text.includes(MAX_FILES_LINE));
  });

  test("S3 by the owner beyond slices.maxFiles, Yes: nothing added, one warning, the answer still sent, the edit fails out_of_scope", () => {
    const cfg = oneRung();
    cfg.slices.maxFiles = 1;
    const d = drive({
      ...scoped([...ALPHA_PATHS, "src/extra.ts"]), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA])]),
    }, cfg);
    assert.deepEqual(d.trace.slice(0, 9), [
      "phase slices", ALPHA[0], "agent guardian:-:1 @-", "write launch proposals/q1.md", "checkpoint sdlc-shift-q1",
      "write launch ledger.json,ledger.md", "evidence guardian:1", ANSWER("alpha"), ALPHA[1],
    ]);
    assert.ok(d.run.proposals[0].text.includes(MAX_FILES_LINE));
    assert.equal(agents(d, "implement:alpha:0")[1].prompt, `Answers to your questions:\nextra: Add it.\n${NOT_ADDED("src/extra.ts")}\nContinue the red turn and answer in the same format.`);
    assert.deepEqual(d.run.ledger.map((e) => [e.shift, e.route, e.decision, e.scopeDelta]), [[3, "owner", "approved", []]]);
    assert.deepEqual(d.run.plan, PLAN);
    assert.deepEqual(d.result.warnings, ["guardian ruling q1: the added paths src/extra.ts would pass slices.maxFiles; none added"]);
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.message, "slice alpha: attempt 0 failed with out_of_scope; the ladder ends here\n\"src/extra.ts\"");
  });

  test("a consult where one ruling fits and one passes slices.maxFiles: the slice gains the first's path, the answer names the second's alone (M6.21b review L4)", () => {
    const cfg = oneRung();
    cfg.slices.maxFiles = 2;
    const more: ScopePath = { path: "src/more.ts", role: "file" };
    const script: Script = {
      ...scoped([...ALPHA_PATHS, "src/extra.ts"]), "implement:alpha:0": [asks("asks", scopeQ, Q("more", { kind: "scope", question: "And src/more.ts?" })), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA]), scopeR("q2", "And this.", [more])]),
    };
    const d = drive(script, cfg);
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(d.run.plan?.slices[0].files, ["src/alpha.ts", "src/extra.ts"]);
    assert.equal(
      agents(d, "implement:alpha:0")[1].prompt,
      `Answers to your questions:\nextra: Add it.\nmore: And this.\n${NOT_ADDED("src/more.ts")}\nContinue the red turn and answer in the same format.`,
    );
    const copied = drive(script, cfg, {}, true);
    assert.deepEqual(copied.effects, d.effects);
  });

  test("the line names every path left out, test paths too, once each, in the rulings' order; a path the slice holds is none (M6.21b review L4)", () => {
    const cfg = oneRung();
    cfg.slices.maxFiles = 1;
    const d = drive({
      ...scoped(ALPHA_PATHS), "implement:alpha:0": [asks("asks", scopeQ, Q("more", { kind: "scope" })), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA, EXTRA_TEST, { path: "src/alpha.ts", role: "file" }]), scopeR("q2", "Again.", [EXTRA])]),
    }, cfg);
    const prompt = agents(d, "implement:alpha:0")[1].prompt;
    assert.equal(prompt.split("\n").filter((l) => l.startsWith("Not added")).length, 1, prompt);
    assert.ok(prompt.includes(`\n${NOT_ADDED("src/extra.ts, test/extra.test.ts")}\n`), prompt);
  });

  test("a ruling that adds only paths the slice holds, and one within the bound: no such line (M6.21b review L4)", () => {
    const held = drive({ "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Held.", [{ path: "src/alpha.ts", role: "file" }])]) });
    assert.equal(agents(held, "implement:alpha:0")[1].prompt, "Answers to your questions:\nextra: Held.\nContinue the red turn and answer in the same format.");
    const fits = drive({ ...scoped(ALL), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add both.", [EXTRA, EXTRA_TEST])]) });
    assert.equal(agents(fits, "implement:alpha:0")[1].prompt, "Answers to your questions:\nextra: Add both.\nContinue the red turn and answer in the same format.");
  });

  test("at the fix turn: the answer on the fix handle carries the line too, before the fix turn's continue line (M6.21b review L4)", () => {
    const cfg = fullConfig();
    cfg.slices.maxFiles = 1;
    const d = drive({ ...CHECK_FAILS, "fix:alpha:1": [asks("asks", scopeQ), FIXED], "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA])]) }, cfg);
    assert.equal(agents(d, "fix:alpha:1")[1].prompt, `Answers to your questions:\nextra: Add it.\n${NOT_ADDED("src/extra.ts")}\nContinue the fix turn and answer in the same format.`);
    assert.equal(d.reachedFinalize, true, d.result.message);
  });

  test("S2 at the fix turn: the slice gains the path, the fix's scope gate takes it", () => {
    const d = drive({
      ...CHECK_FAILS, "status:alpha:1": listing(...ALPHA_PATHS, "src/extra.ts"), "diff:alpha:1": diffOf(...ALPHA_PATHS, "src/extra.ts"),
      "fix:alpha:1": [asks("asks", scopeQ), FIXED], "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA])]),
    }, fullConfig());
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(d.run.plan, extended(["src/alpha.ts", "src/extra.ts"], ["test/alpha.test.ts"]));
    assert.ok(d.trace.includes("shell check:alpha:1 @slice-alpha"));
  });

  test("two consults of one attempt extend the slice one after the other; the extension holds at the next attempt and its fix prompt shows it", () => {
    const more: ScopePath = { path: "src/more.ts", role: "file" };
    const d = drive({
      "implement:alpha:0": [asks("asks", scopeQ), RED, asks("asks", Q("more", { kind: "scope", question: "And src/more.ts?" })), GREEN],
      "guardian:-:1": [ruled([scopeR("q1", "Add it.", [EXTRA])]), ruled([scopeR("q2", "Add it too.", [more])])],
      ...CHECK_FAILS, "status:alpha:1": listing(...ALPHA_PATHS, "src/extra.ts", "src/more.ts"), "diff:alpha:1": diffOf(...ALPHA_PATHS, "src/extra.ts", "src/more.ts"),
    }, fullConfig());
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(d.run.plan, extended(["src/alpha.ts", "src/extra.ts", "src/more.ts"], ["test/alpha.test.ts"]));
    assert.ok(agents(d, "fix:alpha:1")[0].prompt.includes("- src/alpha.ts\n- src/extra.ts\n- src/more.ts\n- test/alpha.test.ts"));
  });

  test("the extension is the asking slice's: beta's scope gate still refuses alpha's added path", () => {
    const d = drive({
      ...scoped([...ALPHA_PATHS, "src/extra.ts"]), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA])]),
      "status:beta:0": listing("src/beta.ts", "test/beta.test.ts", "src/extra.ts"),
    });
    assert.deepEqual(d.run.plan?.slices[1], PLAN.slices[1]);
    assert.equal(d.result.message, "slice beta: attempt 0 failed with out_of_scope; the ladder ends here\n\"src/extra.ts\"");
  });

  test("an owner's No: nothing of that consult reaches run.plan, not even a guardian-routed delta of the same consult", () => {
    const d = drive({
      "implement:alpha:0": [asks("asks", scopeQ, Q("big"))],
      "guardian:-:1": ruled([scopeR("q1", "Add it.", [EXTRA]), R("q2", "Big.", { shiftTier: 3, flags: S3_FLAGS })]),
      "checkpoint sdlc-shift-q2": ownerNo,
    });
    assert.equal(d.result.message, "shift proposal q2 rejected: What about big?");
    assert.deepEqual(d.run.plan, PLAN);
    assert.deepEqual(d.run.ledger.map((e) => [e.qid, e.route, e.decision, e.scopeDelta]), [["q1", "guardian", "answered", [EXTRA]], ["q2", "owner", "rejected", []]]);
  });

  test("a handle keeps its create's guides: an added .nix path reaches the reviews and the next attempt's handle, not the green turn or the answer", () => {
    const nix: ScopePath = { path: "nix/extra.nix", role: "file" };
    const paths = [...ALPHA_PATHS, "nix/extra.nix"];
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("nix", { kind: "scope" })), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add it.", [nix])]),
      "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths), "final_review:alpha:0:1": ok(BLOCKS),
      "status:alpha:1": listing(...paths), "diff:alpha:1": diffOf(...paths), "fix:alpha:1": [asks("asks", Q("late")), FIXED],
      "guardian:-:2": ruled([R("q2", "Late.")]),
    }, withGuardian({ rotateAfterSends: 1 }, fullConfig()));
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(d, "pre_review:alpha:0:1")[0].guides, ["nix", "typescript"]);
    assert.deepEqual(agents(d, "fix:alpha:1").map((e) => e.guides), [["nix", "typescript"], ["nix", "typescript"]]);
  });

  test("a fix handle keeps its create's guides over two rounds: the .nix path its first consult added is the gates', not the fix answers'", () => {
    const nix: ScopePath = { path: "nix/extra.nix", role: "file" };
    const paths = [...ALPHA_PATHS, "nix/extra.nix"];
    const d = drive({
      ...CHECK_FAILS, "fix:alpha:1": [asks("asks", Q("nix", { kind: "scope" })), asks("more", Q("more")), FIXED],
      "guardian:-:1": [ruled([scopeR("q1", "Add it.", [nix])]), ruled([R("q2", "More.")])],
      "status:alpha:1": listing(...paths), "diff:alpha:1": diffOf(...paths),
    }, fullConfig());
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(agents(d, "fix:alpha:1").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"]]);
    const gates = d.effects.flatMap((e) => (e.kind === "agent" && /^(pre_review|final_review|audit):alpha:1:/.test(e.label) ? [e.guides] : []));
    assert.ok(gates.length > 0, d.trace.join("\n"));
    for (const g of gates) assert.deepEqual(g, ["nix", "typescript"]);
  });

  test("an added test path counts as an added file does: the handle keeps its guides, the gates read the test's language", () => {
    const nixTest: ScopePath = { path: "test/extra.nix", role: "test" };
    const d = drive({ "implement:alpha:0": [asks("asks", Q("nix", { kind: "scope" })), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add it.", [nixTest])]) });
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(d.run.plan?.slices[0].tests, ["test/alpha.test.ts", "test/extra.nix"]);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(d, "pre_review:alpha:0:1")[0].guides, ["nix", "typescript"]);
  });

  test("a handle's guides leave out only its own slice's added paths: beta, which the plan gives the path alpha's consult added, keeps its guide", () => {
    const shared: ScopePath = { path: "nix/shared.nix", role: "file" };
    const plan: TddPlan = { ...PLAN, slices: [PLAN.slices[0], { ...PLAN.slices[1], files: [...PLAN.slices[1].files, shared.path] }] };
    const d = drive({ "implement:alpha:0": [asks("asks", Q("nix", { kind: "scope" })), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add it.", [shared])]) }, oneRung(), { plan });
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(d.run.plan?.slices[0].files, ["src/alpha.ts", "nix/shared.nix"]);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(d, "implement:beta:0").map((e) => e.guides), [["nix", "typescript"], ["nix", "typescript"]]);
  });

  test("the extended slice's tests are the review's and the commit's: an added test path no testPathMarkers hits is trimmed as a test and is no implementation line (M6.21b review L2)", () => {
    const checksTest: ScopePath = { path: "checks/extra.nix", role: "test" };
    const paths = [...ALPHA_PATHS, "checks/extra.nix"];
    const d = drive({
      "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add it.", [checksTest])]),
      "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths),
    });
    assert.equal(d.reachedFinalize, true, d.result.message);
    const note = "# test file: 0 of 3 lines kept (testKeep markers), 3 stripped";
    assert.equal(agents(d, "pre_review:alpha:0:1")[0].prompt.split("\n").filter((l) => l === note).length, 2);
    assert.equal(d.run.slices[0].implLines, 3);
  });

  test("P1 S3 by the owner, Yes, adds nix/extra.nix: the red handle's sends keep ['typescript'] whatever the route, the gates read ['nix','typescript'] (M6.21b review M1)", () => {
    const nix: ScopePath = { path: "nix/extra.nix", role: "file" };
    const paths = [...ALPHA_PATHS, "nix/extra.nix"];
    const d = drive({
      "implement:alpha:0": [asks("asks", Q("nix", { kind: "scope" })), RED, GREEN],
      "guardian:-:1": ruled([scopeR("q1", "Add it.", [nix], { shiftTier: 3 })]),
      "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths),
    });
    assert.ok(d.trace.includes("checkpoint sdlc-shift-q1"), d.trace.join("\n"));
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(d, "pre_review:alpha:0:1")[0].guides, ["nix", "typescript"]);
  });

  test("P2 two consults in the red turn, the second adds nix/extra.nix: every send on alpha-a0, the green turn too, keeps ['typescript'] (M6.21b review M1)", () => {
    const nix: ScopePath = { path: "nix/extra.nix", role: "file" };
    const paths = [...ALPHA_PATHS, "src/extra.ts", "nix/extra.nix"];
    const d = drive({
      "implement:alpha:0": [asks("asks", scopeQ), asks("asks", Q("nix", { kind: "scope" })), RED, GREEN],
      "guardian:-:1": [ruled([scopeR("q1", "Add it.", [EXTRA])]), ruled([scopeR("q2", "Add it too.", [nix])])],
      "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths),
    });
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.deepEqual(agents(d, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(d, "pre_review:alpha:0:1")[0].guides, ["nix", "typescript"]);
  });

  test("a scope run through JSON at every step (a cold resume) gives the same trace, result and plan", () => {
    const script: Script = { ...scoped(ALL), "implement:alpha:0": [asks("asks", scopeQ), RED, GREEN], "guardian:-:1": ruled([scopeR("q1", "Add both.", [EXTRA, EXTRA_TEST])]) };
    const plain = drive(script);
    const copied = drive(script, oneRung(), {}, true);
    assert.deepEqual(copied.trace, plain.trace);
    assert.deepEqual(copied.effects, plain.effects);
    assert.deepEqual(copied.result, plain.result);
    assert.deepEqual(copied.run.plan, plain.run.plan);
  });

  test("the guides of every send are the same through JSON at every step (a cold resume): the handle's, then the gates' (M6.21b review L3)", () => {
    const nix: ScopePath = { path: "nix/extra.nix", role: "file" };
    const paths = [...ALPHA_PATHS, "src/extra.ts", "nix/extra.nix"];
    const script: Script = {
      "implement:alpha:0": [asks("asks", scopeQ), asks("asks", Q("nix", { kind: "scope" })), RED, GREEN],
      "guardian:-:1": [ruled([scopeR("q1", "Add it.", [EXTRA])]), ruled([scopeR("q2", "Add it too.", [nix], { shiftTier: 3 })])],
      "status:alpha:0": listing(...paths), "diff:alpha:0": diffOf(...paths),
    };
    const plain = drive(script);
    const copied = drive(script, oneRung(), {}, true);
    assert.deepEqual(copied.effects, plain.effects);
    assert.deepEqual(agents(copied, "implement:alpha:0").map((e) => e.guides), [["typescript"], ["typescript"], ["typescript"], ["typescript"]]);
    assert.deepEqual(agents(copied, "pre_review:alpha:0:1")[0].guides, ["nix", "typescript"]);
  });
});

// ---- M6.24: the ledger's file, the end flush and the result's v0.2.0 fields (spec §5.6 Ledger, M7; §11; §14.3) ----

describe("the ledger write's answer is checked and kept (spec §5.6, §15; M6.17 review M3)", () => {
  const LEDGER_MD = `${LAUNCH_DIR}ledger.md`;
  const consultScript: Script = { "implement:alpha:0": [asks("asks", Q("a")), RED, GREEN], "guardian:-:1": ruled([R("q1", "A.")]) };

  test("a consulted run: the result's ledger is the path of ledger.md the last write answered; run.ledgerFile holds it", () => {
    const d = drive(consultScript);
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.equal(d.run.ledgerFile, LEDGER_MD);
  });

  for (const [what, value] of [
    ["no value", null],
    ["ledger.md missing", { dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`] }],
    ["ledger.json missing", { dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.md`] }],
    ["the files in another dir", { dir: LAUNCH_DIR, files: ["/elsewhere/ledger.json", "/elsewhere/ledger.md"] }],
    ["a third file", { dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`, `${LAUNCH_DIR}ledger.md`, `${LAUNCH_DIR}x.md`] }],
    ["a relative dir", { dir: "launch/", files: ["launch/ledger.json", "launch/ledger.md"] }],
    ["a file twice", { dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.md`, `${LAUNCH_DIR}ledger.md`] }],
  ] as [string, unknown][]) {
    test(`the consult's write answers ${what}: failed, unexpected result`, () => {
      const d = drive({ ...consultScript, "write launch": ok(value) });
      assert.equal(d.result.status, "failed");
      assert.equal(d.result.message, "guardian ledger write: unexpected result (the absolute paths of ledger.json and ledger.md in the launch dir)");
    });
  }

  test("a dir without its trailing slash and the files in either order are the same answer", () => {
    const d = drive({ ...consultScript, "write launch": ok({ dir: LAUNCH_DIR.replace(/\/$/, ""), files: [`${LAUNCH_DIR}ledger.md`, `${LAUNCH_DIR}ledger.json`] }) });
    assert.equal(d.reachedFinalize, true, d.result.message);
    assert.equal(d.run.ledgerFile, LEDGER_MD);
  });

  test("an unexpected answer on the way to a stop keeps the stop's reason in front", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a"))] }, withGuardian({ maxConsults: 3 }), {
      guardian: { generation: 1, sends: 3, lastContextTokens: null, consults: 3 },
    });
    assert.equal(d.result.status, "human_stop");
    const bad = drive({ "implement:alpha:0": [asks("asks", Q("a"))], "write launch": ok({ dir: LAUNCH_DIR, files: [] }) }, withGuardian({ maxConsults: 3 }), {
      guardian: { generation: 1, sends: 3, lastContextTokens: null, consults: 3 },
    });
    assert.equal(bad.result.status, "failed");
    assert.equal(bad.result.message, `${d.result.message}; ledger write failed: unexpected result (the absolute paths of ledger.json and ledger.md in the launch dir)`);
  });

});

describe("the end flush (spec §5.6 Ledger, rev 6.1 M7): entries not yet written are written right before the usage", () => {
  const LEDGER_MD = `${LAUNCH_DIR}ledger.md`;
  const BETA_FAILS = { "check:beta:0": shell(1, "FAIL: x\n") };

  test("only queued questions, then a stop before phase adjust: partial branch, the ledger written, usage; ledger set (planted: null → FAIL)", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS });
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.atAdjust, null);
    assert.deepEqual(d.trace.slice(-3), ["shell partial:beta:0 @-", "write launch ledger.json,ledger.md", "usage"]);
    assert.equal(d.result.ledger, LEDGER_MD);
    assert.equal(d.run.ledgerFile, LEDGER_MD);
    const w = d.effects.at(-2);
    assert.ok(w?.kind === "writeFiles" && w.target === "launch" && w.worktree === null);
    assert.deepEqual(w.files, { "ledger.json": ledgerJson(d.run.ledger, d.run.ledgerEvents), "ledger.md": ledgerMarkdown(d.run.ledger, d.run.ledgerEvents) });
    assert.deepEqual(d.result.shifts, { questions: 1, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 1 });
  });

  test("a failed run with queued questions: the ledger written before the usage, the status and message unchanged", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], "diff:beta:0": shell(2, "", "fatal: bad\n") });
    assert.equal(d.result.status, "failed");
    assert.deepEqual(d.trace.slice(-2), ["write launch ledger.json,ledger.md", "usage"]);
    assert.equal(d.result.ledger, LEDGER_MD);
  });

  test("a question-free run: no write, ledger null; guardian on: the counts are all 0", () => {
    const d = drive(BETA_FAILS);
    assert.deepEqual(d.trace.slice(-2), ["shell partial:beta:0 @-", "usage"]);
    assert.equal(d.result.ledger, null);
    assert.deepEqual(d.result.shifts, { questions: 0, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 0 });
  });

  test("guardian off: no ledger, shifts null, no write", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS }, withGuardian({ enable: false }));
    assert.equal(d.result.ledger, null);
    assert.equal(d.result.shifts, null);
    assert.equal(d.trace.some((t) => t.startsWith("write launch ledger")), false);
  });

  test("a written ledger is not written again: the stop after a consult reads its usage at once", () => {
    const d = drive({ "implement:beta:0": [asks("asks", Q("b"))], "guardian:-:1": err("AGENT_FAILED", "x"), "guardian:-:2": err("AGENT_FAILED", "y") });
    assert.deepEqual(d.trace.slice(-3), ["write launch ledger.json,ledger.md", "shell partial:beta:0 @-", "usage"]);
    assert.equal(d.result.ledger, LEDGER_MD);
  });

  test("the round cap's entries (unwritten) after a written consult: written once more at the stop", () => {
    const d = drive({ "implement:alpha:0": [asks("asks", Q("one")), asks("asks again", Q("two"))], "guardian:-:1": ruled([R("q1", "A.")]) },
      withGuardian({ maxRoundsPerTurn: 1 }));
    assert.deepEqual(d.trace.slice(-3), [ANSWER("alpha"), "write launch ledger.json,ledger.md", "usage"]);
    const w = d.effects.at(-2);
    assert.ok(w?.kind === "writeFiles");
    assert.deepEqual(JSON.parse(w.files["ledger.json"] as string).entries.map((e: LedgerEntry) => e.qid), ["q1", "q2"]);
    assert.equal(d.result.ledger, LEDGER_MD);
  });

  test("a failing final write: one warning, ledger null, the status and message unchanged", () => {
    const plain = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS });
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS, "write launch": err("WRITE_FAILED", "disk full") });
    assert.equal(d.result.status, plain.result.status);
    assert.equal(d.result.message, plain.result.message);
    assert.equal(d.result.ledger, null);
    assert.deepEqual(d.result.warnings, [...plain.result.warnings, "final ledger write: WRITE_FAILED: disk full"]);
    assert.deepEqual(d.trace.slice(-2), ["write launch ledger.json,ledger.md", "usage"]);
    assert.equal(d.result.usage !== null || d.result.usageError !== null, true);
  });

  test("a final write answered unexpectedly: one warning, ledger null", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS, "write launch": ok({ dir: LAUNCH_DIR, files: [] }) });
    assert.equal(d.result.status, "human_stop");
    assert.equal(d.result.ledger, null);
    assert.equal(d.result.warnings.at(-1), "final ledger write: unexpected result (the absolute paths of ledger.json and ledger.md in the launch dir)");
  });

  test("a failed consult write: the run fails, and the end flush tries once more (entries not yet written)", () => {
    let n = 0;
    const d = drive({ "implement:alpha:0": [asks("asks", Q("a"))], "guardian:-:1": ruled([R("q1", "A.")]), "write launch": () => (++n === 1 ? err("WRITE_FAILED", "disk full") : ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`, `${LAUNCH_DIR}ledger.md`] })) });
    assert.equal(d.result.status, "failed");
    assert.equal(d.result.message, "guardian ledger write: WRITE_FAILED: disk full");
    assert.deepEqual(d.trace.slice(-3), ["write launch ledger.json,ledger.md", "write launch ledger.json,ledger.md", "usage"]);
    assert.equal(d.result.ledger, LEDGER_MD);
  });

  test("a write that fails after an earlier one succeeded: the ledger counts as not yet written, the end flush writes it once more", () => {
    // q1 queued, q2's consult written; the queue consult's rulings change q1, its write fails: the last good file is stale
    let n = 0;
    const good = ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}ledger.json`, `${LAUNCH_DIR}ledger.md`] });
    const d = drive({
      "implement:alpha:0": [asks("red", Q("n", { blocking: false })), GREEN],
      "implement:beta:0": [asks("asks", Q("b")), RED, GREEN],
      "guardian:-:1": ruled([R("q2", "B.")]),
      "write launch": () => (++n === 2 ? err("WRITE_FAILED", "disk full") : good),
    });
    assert.equal(d.result.status, "failed");
    assert.equal(d.trace.filter((t) => t === "write launch ledger.json,ledger.md").length, 3);
    assert.deepEqual(d.trace.slice(-2), ["write launch ledger.json,ledger.md", "usage"]);
    const w = d.effects.at(-2);
    assert.ok(w?.kind === "writeFiles");
    assert.equal(JSON.parse(w.files["ledger.json"] as string).entries[0].decision, "backlog");
    assert.equal(d.result.ledger, LEDGER_MD);
  });

  test("an ended run stays ended: the flush and the usage once, through JSON at every step (a cold resume) the same", () => {
    const script: Script = { "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], ...BETA_FAILS };
    const plain = drive(script);
    const copied = drive(script, oneRung(), {}, true);
    assert.deepEqual(copied.trace, plain.trace);
    assert.deepEqual(copied.result, plain.result);
    assert.equal(plain.trace.filter((t) => t === "usage").length, 1);
  });

  test("the result's proposal: the rejected shift proposal's path", () => {
    const d = drive({
      "implement:beta:0": [asks("asks", Q("b"))],
      "guardian:-:1": ruled([R("q1", "B.", { shiftTier: 3, flags: { ...NO_FLAGS, changesAcceptance: true } })]),
      "checkpoint sdlc-shift-q1": ok({ approved: false, viewWarning: null }),
    });
    assert.equal(d.result.proposal, `${LAUNCH_DIR}proposals/q1.md`);
    assert.equal(d.result.ledger, LEDGER_MD);
    assert.deepEqual(d.result.shifts, { questions: 1, blocking: 1, consults: 1, s1: 0, s2: 0, s3: 1, owner: 1, adjustment: null, backlog: 0 });
  });
});

describe("the end flush before finalize's own usage read (the real phases; spec §5.6 M7, §9 (5))", () => {
  test("a round cap's unassessed entry and no queue: the run completes; the ledger is written right before finalize's usage", () => {
    const cfg = withGuardian({ maxRoundsPerTurn: 1 }, fullConfig());
    const t = sim.runScripted({ input: INPUT, cfg, design: DESIGN, plan: PLAN }, {
      "implement:alpha:0": (n) => [asks("asks", Q("one")), asks("asks again", Q("two"))][Math.min(n, 1)] as EffectResult,
      "guardian:-:1": ruled([R("q1", "A.")]),
    });
    assert.equal(t.result.status, "completed", t.result.message);
    const u = t.effects.findIndex((e) => e.kind === "usage");
    const w = t.effects[u - 1];
    assert.ok(w?.kind === "writeFiles" && w.target === "launch" && Object.keys(w.files).join() === "ledger.json,ledger.md", JSON.stringify(w));
    assert.equal(t.result.ledger, `${sim.LAUNCH_DIR}ledger.md`);
    assert.equal(t.effects.filter((e) => e.kind === "usage").length, 1);
  });
});

// ---- M6.24 review: ready tests for the reviewer's survivors (R10, R12) ----
describe("M6.24 review: the end flush's failure (R10, R12)", () => {
  test("R10: a failing final write before finalize's own usage: the run completes, ledger null, one warning in the result", () => {
    const cfg = withGuardian({ maxRoundsPerTurn: 1 }, fullConfig());
    let ledgerWrites = 0;
    const t = sim.runScripted({ input: INPUT, cfg, design: DESIGN, plan: PLAN }, {
      "implement:alpha:0": (n) => [asks("asks", Q("one")), asks("asks again", Q("two"))][Math.min(n, 1)] as EffectResult,
      "guardian:-:1": ruled([R("q1", "A.")]),
    }, (e) => {
      if (e.kind !== "writeFiles" || e.target !== "launch" || !Object.hasOwn(e.files, "ledger.json")) return undefined;
      return ++ledgerWrites === 2 ? err("WRITE_FAILED", "disk full") : undefined;
    });
    assert.equal(ledgerWrites, 2);
    assert.equal(t.result.status, "completed", t.result.message);
    assert.equal(t.result.ledger, null);
    assert.deepEqual(t.result.warnings.filter((w) => w.startsWith("final ledger write")), ["final ledger write: WRITE_FAILED: disk full"]);
  });
  test("R12: the final write's warning quotes the tool's message clipped to 1024 bytes", () => {
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], "check:beta:0": shell(1, "FAIL: x\n"), "write launch": err("WRITE_FAILED", "x".repeat(5000)) });
    const w = d.result.warnings.at(-1) ?? "";
    assert.ok(w.startsWith("final ledger write: WRITE_FAILED: x"), w.slice(0, 60));
    assert.ok(new TextEncoder().encode(w).length <= 1024, `${new TextEncoder().encode(w).length} bytes`);
  });
});

describe("M6.24 review M1: the end flush's warning joins the capped list", () => {
  test("a run whose warnings fill the cap: the failing final write's warning does not fit, the list is capped again (the last line counts it)", () => {
    // 7 × 1003 and one of 1157 bytes: 8180 of 8192 — the flush warning (48 bytes) makes it over, and the last line's room is kept
    const full = [...Array.from({ length: 7 }, (_, i) => `${i}`.padEnd(1000, "w")), "z".repeat(1154)];
    const d = drive({ "implement:alpha:0": [asks("red", Q("a", { blocking: false })), GREEN], "check:beta:0": shell(1, "FAIL: x\n"), "write launch": err("WRITE_FAILED", "disk full") },
      oneRung(), { warnings: full });
    assert.equal(d.result.ledger, null);
    assert.equal(new TextEncoder().encode(JSON.stringify(d.result.warnings)).length <= 8192, true, JSON.stringify(d.result.warnings).length.toString());
    assert.equal(d.result.warnings.at(-1), "… 2 more warnings not shown");
    assert.deepEqual(d.result.warnings.slice(0, -1), full.slice(0, 7));
  });
});

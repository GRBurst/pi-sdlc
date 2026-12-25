// T consult, part 2 (spec §5.6 Handle/rotation, Consult count and limit, Rulings, Shift tiers and route, Applying, Owner
// channel, Queue resolution (2), Guardian failure, Ledger; rev 6.1 M4, M11, L9, H3; rev 6.2 RESUME_STATE; plan M6.17): the
// consult sub-machine `beginConsult` / `stepConsult`. One scripted test per branch; the expected messages, entries, events
// and effect sequences are literals from the spec. The properties drive random consults (seeded PRNG) and check the
// machine's invariants: every effect outside every scope, every asked id exactly one ledger entry, a ledger write after
// every guardian result, the consult count and the limit's overshoot of at most one.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { beginConsult, enterAsked, extendSlice, isConsultState, normalise, RULING_INVALID, stepConsult } from "../src/core/consult.ts";
import type { AskedQuestion, ConsultState, ConsultStep } from "../src/core/consult.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { CLIP_BYTES } from "../src/core/decode.ts";
import { consultPrompt, QUEUE_BATCH_MAX, queuePrompt } from "../src/core/guardian.ts";
import { ledgerJson, ledgerMarkdown } from "../src/core/ledger.ts";
import { MAX_FILES_LINE, NO_REASON, proposalMarkdown, shiftCheckpoint } from "../src/core/proposal.ts";
import { initialFacts, ledgerUnwritten } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import type {
  Design, Effect, EffectResult, LedgerEntry, LedgerEvent, LedgerSource, Question, Ruling, RunInput, ScopePath, TddPlan,
} from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { Rng } from "./support/sim.ts";

// ---- fixtures ----

const LAUNCH = "/home/u/.pi/agent/pi-sdlc/launch/n-1/";
const INPUT: RunInput = { task: "t", slug: "ctx-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const DESIGN: Design = {
  title: "A --context flag", summary: "Copy each file into the launch dir.", design: "Parse the flags.\nCopy the files.",
  requirements: [{ id: "AC-1", kind: "ac", text: "copies a.md" }, { id: "AC-2", kind: "ac", text: "no context is []" }],
  assumptions: [], alternatives: [], riskSignals: [], tier: "standard", tierRationale: "The task names no tier.",
};
const PLAN: TddPlan = {
  slices: [
    { id: "s1", goal: "parse the flag", files: ["src/a.ts"], tests: ["test/a.test.ts"], check: "true", estImplLines: 10, covers: ["AC-1"] },
    { id: "s2", goal: "copy the files", files: ["src/c.ts"], tests: ["test/c.test.ts"], check: "true", estImplLines: 10, covers: ["AC-2"] },
  ],
  suiteCheck: null,
};
const facts = (over: Partial<RunFacts> = {}): RunFacts => ({
  ...initialFacts(INPUT, true), launchHead: "0123abcd", launchDir: LAUNCH, overview: { path: `${LAUNCH}overview.md`, text: "The overview.\n" },
  design: DESIGN, tier: "standard", plan: PLAN, baseline: "skipped", slices: [{ id: "s1", commit: "c0ffee1", implLines: 9, audited: false, attempts: 1, finalModel: "m", checks: [] }],
  worktrees: [{ id: "s1", name: "slice-s1", path: "/wt/s1", branch: "b/s1" }, { id: "s2", name: "slice-s2", path: "/wt/s2", branch: "b/s2" }],
  ...over,
});
/** The run with its guardian counters set. */
const withGuardian = (run: RunFacts, g: Partial<RunFacts["guardian"]>): RunFacts => ({ ...run, guardian: { ...run.guardian, ...g } });

type GuardianOver = Partial<SdlcConfig["workflows"]["hybrid"]["guardian"]>;
const cfgOf = (g: GuardianOver = {}, maxFiles?: number): SdlcConfig => {
  const cfg = defaultConfig();
  Object.assign(cfg.workflows.hybrid.guardian, g);
  if (maxFiles !== undefined) cfg.slices.maxFiles = maxFiles;
  return cfg;
};

const SRC: LedgerSource = { step: "implement", sliceId: "s1", attempt: 1, turn: "green", gate: null, chunk: null };
const Q = (id: string, over: Partial<Question> = {}): Question => ({
  id, blocking: true, kind: "gap", question: "Which unit?", evidence: "", proposedDefault: "seconds", ...over,
});
const NO_FLAGS = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
const R = (id: string, over: Partial<Ruling> = {}): Ruling => ({
  id, shiftTier: 1, flags: { ...NO_FLAGS }, addPaths: [], baseline: "ms", decision: "seconds", answer: `answer ${id}`,
  assessment: "[verified: code] fine", escalate: false, escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "",
  ...over,
});
/** An S3 ruling: it changes an acceptance criterion, so the owner decides. */
const S3 = (id: string, over: Partial<Ruling> = {}): Ruling => R(id, { shiftTier: 3, flags: { ...NO_FLAGS, changesAcceptance: true }, ...over });

const consultOk = (rulings: Ruling[], contextTokens: number | null = 4321): EffectResult => ({ ok: true, value: { rulings }, contextTokens });
const queueOk = (value: unknown, contextTokens: number | null = 5000): EffectResult => ({ ok: true, value, contextTokens });
const fails = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const OK: EffectResult = { ok: true, value: null };
const decision = (approved: boolean, viewWarning: string | null = null): EffectResult => ({ ok: true, value: { approved, viewWarning } });
/** The launch write as the adapter answers it: every file under the launch dir. */
const wrote = (e: Effect): EffectResult =>
  e.kind === "writeFiles" ? { ok: true, value: { dir: LAUNCH, files: Object.keys(e.files).map((f) => `${LAUNCH}${f}`) } } : OK;

/** Blocking questions asked from SRC, normalised as the slices phase does (ids from the run's counter). */
function ask(run: RunFacts, cfg: SdlcConfig, ...qs: Question[]): { run: RunFacts; asked: AskedQuestion[] } {
  const n = normalise(run, cfg, qs, SRC);
  return { run: n.run, asked: [...n.asked] };
}

interface Trace {
  effects: Effect[];
  /** The step that emitted each effect (its run and consult state). */
  steps: Extract<ConsultStep, { kind: "effect" }>[];
  end: Exclude<ConsultStep, { kind: "effect" }>;
}
type Answerer = (e: Effect, step: Extract<ConsultStep, { kind: "effect" }>) => EffectResult;

function drive(first: ConsultStep, cfg: SdlcConfig, answer: Answerer, max = 400): Trace {
  const effects: Effect[] = [];
  const steps: Extract<ConsultStep, { kind: "effect" }>[] = [];
  let s = first;
  for (let i = 0; s.kind === "effect"; i++) {
    if (i >= max) throw new Error("the consult did not end");
    effects.push(s.effect);
    steps.push(s);
    s = stepConsult(s.run, s.cs, answer(s.effect, s), cfg);
  }
  return { effects, steps, end: s };
}

/** The guardian answers in order; writes and evidence succeed; checkpoints answer `approvals` in order (default Yes). */
function script(guardian: EffectResult[], approvals: boolean[] = []): Answerer {
  let g = 0;
  let c = 0;
  return (e) => {
    switch (e.kind) {
      case "agent": {
        const r = guardian[g++];
        if (r === undefined) throw new Error(`no guardian answer for send ${g}`);
        return r;
      }
      case "writeFiles":
        return wrote(e);
      case "checkpoint":
        return decision(approvals[c++] ?? true);
      case "evidence":
        return OK;
      default:
        throw new Error(`unexpected effect ${e.kind}`);
    }
  };
}

/** One word per effect: `agent <label>`, `write <files>`, `checkpoint <name>`, `evidence <label>`. */
const kinds = (t: Trace): string[] =>
  t.effects.map((e) =>
    e.kind === "agent" ? `agent ${e.label}`
    : e.kind === "writeFiles" ? `write ${Object.keys(e.files).join(",")}`
    : e.kind === "checkpoint" ? `checkpoint ${e.name}`
    : e.kind === "evidence" ? `evidence ${e.label}`
    : e.kind);
const LEDGER_WRITE = "write ledger.json,ledger.md";

const agentAt = (t: Trace, i: number): Extract<Effect, { kind: "agent" }> => {
  const e = t.effects[i];
  assert.equal(e.kind, "agent");
  return e as Extract<Effect, { kind: "agent" }>;
};
const writeAt = (t: Trace, i: number): Extract<Effect, { kind: "writeFiles" }> => {
  const e = t.effects[i];
  assert.equal(e.kind, "writeFiles");
  return e as Extract<Effect, { kind: "writeFiles" }>;
};
const ledgerOf = (e: Extract<Effect, { kind: "writeFiles" }>): { entries: LedgerEntry[]; events: LedgerEvent[] } =>
  JSON.parse(e.files["ledger.json"]) as { entries: LedgerEntry[]; events: LedgerEvent[] };

/** The entry of an asked question the guardian answered (route guardian, S1). */
const answered = (qid: string, ref: string, q: Question, ruling: Ruling, consult: number, generation: number, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  qid, ref, sources: [SRC], question: q, ruling, shift: 1, route: "guardian", decision: "answered", decidedBy: "guardian", scopeDelta: [],
  consult, generation, ...over,
});
/** The entry of an asked question no consult ruled (the limit, a second failure, a fatal code, the round cap). */
const unassessed = (qid: string, ref: string, q: Question): LedgerEntry => ({
  qid, ref, sources: [SRC], question: q, ruling: null, shift: null, route: "guardian", decision: "unassessed", decidedBy: "machine",
  scopeDelta: [], consult: null, generation: null,
});

// ---- a blocking consult ----

describe("blocking consult, guardian route (spec §5.6 Blocking, Rulings, Ledger)", () => {
  const cfg = cfgOf();
  const a = ask(facts(), cfg, Q("w1"));
  const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([R("q1")])]));
  const entry = answered("q1", "w1", Q("w1"), R("q1"), 1, 1);

  test("the effects: the guardian send, the ledger write, the evidence guardian:<n>, then done", () => {
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "evidence guardian:1"]);
  });
  test("the send: step guardian outside every scope, the guardian's alias, schema ruling, handle guardian-g1, retries 0, no guides", () => {
    const e = agentAt(t, 0);
    assert.deepEqual({ ...e, prompt: "-" }, {
      kind: "agent", label: "guardian:-:1", step: "guardian", model: "sdlc-hybrid-guardian", prompt: "-", schema: "ruling",
      worktree: null, session: "guardian-g1", retries: 0, guides: [], subject: JSON.stringify(a.asked),
    });
  });
  test("the first send of the generation carries the seed, then the consult naming the asking slice's worktree", () => {
    const p = agentAt(t, 0).prompt;
    assert.ok(p.startsWith("## 1. Role contract\n"), p);
    for (const h of ["## 2. Approved design", "## 3. Overview", "## 4. Executed plan", "## 5. Decision ledger", "## 6. Run facts"]) assert.ok(p.includes(h), h);
    assert.ok(p.includes("- s1: c0ffee1"), "the accepted slice with its commit");
    assert.ok(p.endsWith(`\n\n${consultPrompt(a.asked, SRC, "/wt/s1")}`), p);
  });
  test("done: the answer for the worker under its own handle, no scope delta", () => {
    assert.equal(t.end.kind, "done");
    if (t.end.kind !== "done") return;
    assert.deepEqual(t.end.outcome, { kind: "answered", answers: [{ qid: "q1", ref: "w1", answer: "answer q1" }], scopeDelta: [], declined: [] });
  });
  test("the ledger entry: route guardian, S1, answered by the guardian, consult 1 of generation 1", () => {
    assert.deepEqual(t.end.run.ledger, [entry]);
    assert.deepEqual(t.end.run.ledgerEvents, []);
  });
  test("the guardian's counters: one send, one consult, the context tokens of the answer", () => {
    assert.deepEqual(t.end.run.guardian, { generation: 1, sends: 1, lastContextTokens: 4321, consults: 1 });
  });
  test("the counters are taken at the send: the state that waits for the answer has counted it", () => {
    assert.deepEqual(t.steps[0].run.guardian, { generation: 1, sends: 1, lastContextTokens: null, consults: 1 });
  });
  test("the ledger write: ledger.json and ledger.md in the launch dir, with the entry", () => {
    assert.deepEqual(writeAt(t, 1), {
      kind: "writeFiles", target: "launch", worktree: null, files: { "ledger.json": ledgerJson([entry], []), "ledger.md": ledgerMarkdown([entry], []) },
      subject: ledgerJson([entry], []),
    });
  });
  test("the evidence guardian:1: the questions, rulings and routes; kept in the facts", () => {
    const e = t.effects[2];
    assert.ok(e.kind === "evidence");
    assert.deepEqual(JSON.parse(e.content), {
      consult: 1, generation: 1, source: SRC, questions: [{ qid: "q1", question: Q("w1") }], rulings: [R("q1")],
      routes: [{ qid: "q1", shift: 1, route: "guardian", decision: "answered" }],
    });
    assert.deepEqual(t.end.run.evidence.at(-1), { label: "guardian:1", content: e.content });
  });
  test("several questions: one consult, the answers in id order", () => {
    const b = ask(facts(), cfg, Q("w1"), Q("w2", { question: "Which format?" }));
    const u = drive(beginConsult(b.run, cfg, "blocking", b.asked, SRC), cfg, script([consultOk([R("q2"), R("q1")])]));
    assert.equal(u.end.kind, "done");
    if (u.end.kind !== "done") return;
    assert.deepEqual(u.end.outcome, {
      kind: "answered", answers: [{ qid: "q1", ref: "w1", answer: "answer q1" }, { qid: "q2", ref: "w2", answer: "answer q2" }], scopeDelta: [], declined: [],
    });
    assert.deepEqual(u.end.run.ledger.map((e) => e.qid), ["q1", "q2"]);
  });
  test("a consult of no question sends nothing: done at once", () => {
    const s = beginConsult(facts(), cfg, "blocking", [], SRC);
    assert.deepEqual(s, { kind: "done", run: facts(), outcome: { kind: "answered", answers: [], scopeDelta: [], declined: [] } });
  });
});

describe("contextTokens → lastContextTokens (spec §5.3, §5.6; rev 6.2)", () => {
  const cfg = cfgOf();
  const tokensAfter = (r: EffectResult): number | null => {
    const a = ask(facts(), cfg, Q("w1"));
    return drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([r])).end.run.guardian.lastContextTokens;
  };
  test("the number the adapter gives is kept; absent or null is null", () => {
    assert.equal(tokensAfter(consultOk([R("q1")], 98765)), 98765);
    assert.equal(tokensAfter(consultOk([R("q1")], 0)), 0);
    assert.equal(tokensAfter(consultOk([R("q1")], null)), null);
    assert.equal(tokensAfter({ ok: true, value: { rulings: [R("q1")] } }), null);
  });
  test("an answer without a count after a seen one is null: the stale count is not kept (M6.17 review R5)", () => {
    const a = ask(withGuardian(facts(), { lastContextTokens: 50000 }), cfg, Q("w1"));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([R("q1")], null)]));
    assert.equal(t.steps[0].run.guardian.lastContextTokens, 50000, "the send keeps the last count until its answer");
    assert.equal(t.end.run.guardian.lastContextTokens, null);
  });
  test("a value that is no token count (negative, not finite, not a number) is null", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "100"]) {
      assert.equal(tokensAfter({ ok: true, value: { rulings: [R("q1")] }, contextTokens: bad as number }), null, String(bad));
    }
  });
});

describe("rotation, decided from state before each send (spec §5.6 Handle, rotation, seed)", () => {
  const cfg = cfgOf();
  const sendOf = (g: Partial<RunFacts["guardian"]>, c: SdlcConfig = cfg) => {
    const a = ask(withGuardian(facts(), g), c, Q("w1"));
    const s = beginConsult(a.run, c, "blocking", a.asked, SRC);
    assert.equal(s.kind, "effect");
    return { s: s as Extract<ConsultStep, { kind: "effect" }>, a };
  };
  test("by sends: at rotateAfterSends the next send goes to guardian-g<g+1> with the seed; the ledger records the rotation", () => {
    const { s } = sendOf({ generation: 1, sends: 8, lastContextTokens: 5000, consults: 8 });
    assert.ok(s.effect.kind === "agent");
    assert.equal(s.effect.label, "guardian:-:2");
    assert.equal(s.effect.session, "guardian-g2");
    assert.ok(s.effect.prompt.startsWith("## 1. Role contract\n"));
    assert.deepEqual(s.run.ledgerEvents, [{ event: "rotation", consult: 9, generation: 2, reason: "sends" }]);
    assert.deepEqual(s.run.guardian, { generation: 2, sends: 1, lastContextTokens: null, consults: 9 });
  });
  test("by tokens: the previous send's context at rotateAtTokens", () => {
    const { s } = sendOf({ generation: 3, sends: 2, lastContextTokens: 100000, consults: 7 });
    assert.ok(s.effect.kind === "agent");
    assert.equal(s.effect.session, "guardian-g4");
    assert.deepEqual(s.run.ledgerEvents, [{ event: "rotation", consult: 8, generation: 4, reason: "tokens" }]);
  });
  test("neither: the same handle, the consult alone (no seed), no event", () => {
    const { s, a } = sendOf({ generation: 2, sends: 3, lastContextTokens: 99999, consults: 5 });
    assert.ok(s.effect.kind === "agent");
    assert.equal(s.effect.session, "guardian-g2");
    assert.equal(s.effect.label, "guardian:-:2");
    assert.equal(s.effect.prompt, consultPrompt(a.asked, SRC, "/wt/s1"));
    assert.deepEqual(s.run.ledgerEvents, []);
    assert.deepEqual(s.run.guardian, { generation: 2, sends: 4, lastContextTokens: 99999, consults: 6 });
  });
  test("a rotation is a ledger event: a written ledger counts as not yet written (M6.24, spec §5.6 M7); no rotation keeps the path", () => {
    const sendWritten = (g: Partial<RunFacts["guardian"]>) => {
      const a = ask({ ...withGuardian(facts(), g), ledgerFile: "/l/ledger.md" }, cfg, Q("w1"));
      assert.equal(a.run.ledgerFile, "/l/ledger.md");
      const s = beginConsult(a.run, cfg, "blocking", a.asked, SRC);
      assert.equal(s.kind, "effect");
      return s.run;
    };
    assert.equal(sendWritten({ generation: 1, sends: 8, lastContextTokens: 5000, consults: 8 }).ledgerFile, null);
    assert.equal(sendWritten({ generation: 2, sends: 3, lastContextTokens: 99999, consults: 5 }).ledgerFile, "/l/ledger.md");
  });
  test("variant F (rotateAfterSends 1): a plain agent (session null), the seed in every prompt, a rotation before every later send", () => {
    const f = cfgOf({ rotateAfterSends: 1 });
    const first = sendOf({}, f).s;
    assert.ok(first.effect.kind === "agent");
    assert.equal(first.effect.session, null);
    assert.ok(first.effect.prompt.startsWith("## 1. Role contract\n"));
    assert.deepEqual(first.run.ledgerEvents, []);
    const second = sendOf({ generation: 1, sends: 1, consults: 1 }, f).s;
    assert.ok(second.effect.kind === "agent");
    assert.equal(second.effect.session, null);
    assert.equal(second.effect.label, "guardian:-:2");
    assert.ok(second.effect.prompt.startsWith("## 1. Role contract\n"));
    assert.deepEqual(second.run.ledgerEvents, [{ event: "rotation", consult: 2, generation: 2, reason: "sends" }]);
  });
});

describe("the consult limit (spec §5.6 Consult count and limit, rev 6.1 M4)", () => {
  test("a blocking consult whose first send would pass maxConsults is not sent: entered unassessed, the ledger written, then stop", () => {
    const cfg = cfgOf({ maxConsults: 3 });
    const a = ask(withGuardian(facts(), { consults: 3 }), cfg, Q("w1"));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([]));
    assert.deepEqual(kinds(t), [LEDGER_WRITE]);
    assert.deepEqual(t.end, {
      kind: "stop", run: t.end.run,
      message: "guardian consult limit 3 reached (3 guardian consults this run); question q1 still blocking",
    });
    assert.deepEqual(t.end.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
    assert.deepEqual(ledgerOf(writeAt(t, 0)).entries, [unassessed("q1", "w1", Q("w1"))]);
    assert.equal(t.end.run.guardian.consults, 3, "not counted");
  });
  test("every asked id is named and entered", () => {
    const cfg = cfgOf({ maxConsults: 1 });
    const a = ask(withGuardian(facts(), { consults: 5 }), cfg, Q("w1"), Q("w2", { kind: "scope", blocking: false }));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([]));
    assert.ok(t.end.kind === "stop");
    assert.equal(t.end.message, "guardian consult limit 1 reached (5 guardian consults this run); question q1, q2 still blocking");
    assert.deepEqual(t.end.run.ledger.map((e) => [e.qid, e.route, e.decision]), [["q1", "guardian", "unassessed"], ["q2", "guardian", "unassessed"]]);
  });
  test("sent iff consults + 1 ≤ maxConsults: at maxConsults − 1 it is sent and the count reaches the limit", () => {
    const cfg = cfgOf({ maxConsults: 3 });
    const a = ask(withGuardian(facts(), { consults: 2 }), cfg, Q("w1"));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([R("q1")])]));
    assert.equal(t.end.kind, "done");
    assert.equal(t.end.run.guardian.consults, 3);
  });
  test("a rotation retry at the limit is sent and counted without a second check: consults = maxConsults + 1 (M4 (a))", () => {
    const cfg = cfgOf({ maxConsults: 3 });
    const a = ask(withGuardian(facts(), { consults: 2 }), cfg, Q("w1"));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([fails("AGENT_FAILED", "boom"), consultOk([R("q1")])]));
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "agent guardian:-:2", LEDGER_WRITE, "evidence guardian:4"]);
    assert.equal(t.end.kind, "done");
    assert.equal(t.end.run.guardian.consults, 4);
  });
});

describe("guardian failure and the rotation retry (spec §5.6 Guardian failure, rev 6.1 L9, rev 6.2)", () => {
  const cfg = cfgOf();
  const run = (answers: EffectResult[]) => {
    const a = ask(facts(), cfg, Q("w1"));
    return drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script(answers));
  };
  for (const [code, message] of [["AGENT_FAILED", "turn_budget:15"], ["AGENT_TIMEOUT", "timed out after 1200 s"], ["RESULT_INVALID", "no workflow_result"]]) {
    test(`${code}: failure recorded, ledger written, one retry on a rotated handle with a fresh seed`, () => {
      const t = run([fails(code, message), consultOk([R("q1")])]);
      assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "agent guardian:-:2", LEDGER_WRITE, "evidence guardian:2"]);
      const retry = agentAt(t, 2);
      assert.equal(retry.session, "guardian-g2");
      assert.ok(retry.prompt.startsWith("## 1. Role contract\n"));
      const events: LedgerEvent[] = [
        { event: "guardian_failed", consult: 1, code, message },
        { event: "rotation", consult: 2, generation: 2, reason: "failure" },
      ];
      assert.deepEqual(ledgerOf(writeAt(t, 1)).events, events.slice(0, 1), "the failure is written before the retry");
      assert.deepEqual(t.end.run.ledgerEvents, events);
      assert.deepEqual(t.end.run.ledger, [answered("q1", "w1", Q("w1"), R("q1"), 2, 2)]);
      assert.deepEqual(t.end.run.guardian, { generation: 2, sends: 1, lastContextTokens: 4321, consults: 2 });
    });
  }
  test("rulings that do not decode are a guardian failure (code RULING_INVALID), retried", () => {
    const t = run([consultOk([]), consultOk([R("q1")])]);
    assert.equal(RULING_INVALID, "RULING_INVALID");
    assert.deepEqual(t.end.run.ledgerEvents[0], { event: "guardian_failed", consult: 1, code: "RULING_INVALID", message: "rulings: no ruling for asked id q1" });
    assert.equal(t.end.kind, "done");
  });
  test("a second failure: the question entered unassessed, the ledger written, then stop naming the code, the message and the question", () => {
    const t = run([fails("AGENT_TIMEOUT", "timed out"), consultOk([R("q9")])]);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "agent guardian:-:2", LEDGER_WRITE]);
    assert.deepEqual(t.end, { kind: "stop", run: t.end.run, message: "guardian: RULING_INVALID: rulings: ruling for id q9, which was not asked; question q1 still blocking" });
    const last = ledgerOf(writeAt(t, 3));
    assert.deepEqual(last.entries, [unassessed("q1", "w1", Q("w1"))]);
    assert.deepEqual(last.events, [
      { event: "guardian_failed", consult: 1, code: "AGENT_TIMEOUT", message: "timed out" },
      { event: "rotation", consult: 2, generation: 2, reason: "failure" },
      { event: "guardian_failed", consult: 2, code: "RULING_INVALID", message: "rulings: ruling for id q9, which was not asked" },
    ]);
  });
  test("two agent failures: stop `guardian: <code>: <message>; question <qid> still blocking`", () => {
    const t = run([fails("AGENT_FAILED", "a"), fails("AGENT_TIMEOUT", "timed out")]);
    assert.ok(t.end.kind === "stop");
    assert.equal(t.end.message, "guardian: AGENT_TIMEOUT: timed out; question q1 still blocking");
  });
  for (const code of ["UNKNOWN_MODEL", "INVALID_METADATA", "RESUME_STATE", "CANCELLED"]) {
    test(`${code}: failed at once, no retry; the question entered and the ledger written first`, () => {
      const t = run([fails(code, "no way")]);
      assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE]);
      assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: `guardian: ${code}: no way` });
      assert.deepEqual(ledgerOf(writeAt(t, 1)), {
        entries: [unassessed("q1", "w1", Q("w1"))], events: [{ event: "guardian_failed", consult: 1, code, message: "no way" }],
      });
    });
  }
  test("a fatal code on the retry fails the run too", () => {
    const t = run([fails("AGENT_FAILED", "a"), fails("RESUME_STATE", "no record")]);
    assert.ok(t.end.kind === "failed");
    assert.equal(t.end.message, "guardian: RESUME_STATE: no record");
  });
});

// ---- the owner channel ----

describe("owner route: proposal, checkpoint, Yes / No (spec §5.6 Owner channel)", () => {
  const cfg = cfgOf();
  const PATH = `${LAUNCH}proposals/q1.md`;
  const q = Q("w1", { question: "Which unit?\nms or s" });
  const go = (rulings: Ruling[], approvals: boolean[], ...qs: Question[]) => {
    const a = ask(facts(), cfg, ...(qs.length > 0 ? qs : [q]));
    return drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk(rulings)], approvals));
  };
  const text = (ruling: Ruling, question: Question = q, shift: 1 | 2 | 3 = 3, qid = "q1") => proposalMarkdown({
    run: "ctx-flag", slice: PLAN.slices[0], attempt: 1, turn: "green", qid, question, ruling, shift, tier: "standard", cfg,
  });

  test("Yes: proposals/q1.md written to the launch dir, sdlc-shift-q1 asked, the entry approved by the owner, then ledger and evidence", () => {
    const t = go([S3("q1")], [true]);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", "write proposals/q1.md", "checkpoint sdlc-shift-q1", LEDGER_WRITE, "evidence guardian:1"]);
    assert.deepEqual(writeAt(t, 1), { kind: "writeFiles", target: "launch", worktree: null, files: { "proposals/q1.md": text(S3("q1")) }, subject: text(S3("q1")) });
    const c = t.effects[2];
    assert.ok(c.kind === "checkpoint");
    assert.equal(c.prompt, `Approve shift proposal q1 (S3, slice s1)? Proposal: ${PATH}`);
    assert.equal(c.view, PATH);
    assert.deepEqual(c, { kind: "checkpoint", ...shiftCheckpoint("q1", 3, "s1", PATH, text(S3("q1"))) });
    assert.ok(t.end.kind === "done");
    assert.deepEqual(t.end.outcome, { kind: "answered", answers: [{ qid: "q1", ref: "w1", answer: "answer q1" }], scopeDelta: [], declined: [] });
    assert.deepEqual(t.end.run.ledger, [answered("q1", "w1", q, S3("q1"), 1, 1, { shift: 3, route: "owner", decision: "approved", decidedBy: "owner" })]);
    assert.deepEqual(t.end.run.proposals, [{ name: "proposals/q1.md", text: text(S3("q1")) }]);
    assert.equal(t.end.run.proposal, null);
  });
  test("No: the entry rejected by the owner, the ledger written, the evidence guardian:<n>, then stop naming the question's first line; proposal = the path", () => {
    const t = go([S3("q1")], [false]);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", "write proposals/q1.md", "checkpoint sdlc-shift-q1", LEDGER_WRITE, "evidence guardian:1"]);
    assert.deepEqual(t.end, { kind: "stop", run: t.end.run, message: "shift proposal q1 rejected: Which unit?" });
    assert.equal(t.end.run.proposal, PATH);
    const rejected = answered("q1", "w1", q, S3("q1"), 1, 1, { shift: 3, route: "owner", decision: "rejected", decidedBy: "owner" });
    assert.deepEqual(t.end.run.ledger, [rejected]);
    assert.deepEqual(ledgerOf(writeAt(t, 3)).entries, [rejected]);
  });
  test("No: the consult ruled, so its evidence guardian:<n> is stored as after any consult (spec §5.6 Ledger; M6.17 review L3)", () => {
    const t = go([S3("q1")], [false]);
    const e = t.effects[4];
    assert.ok(e.kind === "evidence");
    assert.deepEqual(JSON.parse(e.content), {
      consult: 1, generation: 1, source: SRC, questions: [{ qid: "q1", question: q }], rulings: [S3("q1")],
      routes: [{ qid: "q1", shift: 3, route: "owner", decision: "rejected" }],
    });
    assert.deepEqual(t.end.run.evidence.at(-1), { label: "guardian:1", content: e.content });
  });
  test("No: a failing evidence fails the run and keeps the stop's reason", () => {
    const a = ask(facts(), cfg, q);
    const base = script([consultOk([S3("q1")])], [false]);
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, (e, s) => (e.kind === "evidence" ? fails("IO", "full") : base(e, s)));
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "shift proposal q1 rejected: Which unit?; evidence guardian:1 failed: IO: full" });
    assert.equal(t.end.run.proposal, PATH);
  });
  test("after a No the never-asked owner routes lose their scope delta; a guardian-applied delta of the same consult stays as ruled (M6.17 review R2, L4)", () => {
    const qs = [Q("w1"), Q("w2", { kind: "scope", question: "Which format?" }), Q("w3", { kind: "scope", question: "Which name?" })];
    const y: ScopePath = { path: "src/y.ts", role: "file" };
    const z: ScopePath = { path: "src/z.ts", role: "file" };
    const t = go([
      S3("q1"), R("q2", { shiftTier: 2, flags: { ...NO_FLAGS, needsScope: true }, addPaths: [y] }),
      S3("q3", { flags: { ...NO_FLAGS, changesAcceptance: true, needsScope: true }, addPaths: [z] }),
    ], [false], ...qs);
    assert.ok(t.end.kind === "stop");
    assert.deepEqual(t.end.run.ledger.map((e) => [e.qid, e.route, e.decision, e.scopeDelta]), [
      ["q1", "owner", "rejected", []], ["q2", "guardian", "answered", [y]], ["q3", "owner", "unassessed", []],
    ]);
  });
  test("the view's display error is a warning; the checkpoint's answer still counts", () => {
    const a = ask(facts(), cfg, q);
    const answerer: Answerer = (e, s) => (e.kind === "checkpoint" ? decision(true, "no display") : script([consultOk([S3("q1")])])(e, s));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, answerer);
    assert.equal(t.end.kind, "done");
    assert.deepEqual(t.end.run.warnings, ["no display"]);
  });
  test("an escalation routes to the owner whatever the tier; an empty escalateReason renders as NO_REASON", () => {
    const r = R("q1", { escalate: true, escalateReason: "" });
    const t = go([r], [true]);
    const w = writeAt(t, 1).files["proposals/q1.md"];
    assert.equal(w, text(r, q, 1));
    assert.ok(w.includes(`Escalated by the guardian: ${NO_REASON}`), w);
    assert.deepEqual(t.end.run.ledger[0].route, "owner");
  });
  test("several owner routes: one proposal and checkpoint each, in id order; guardian routes need none", () => {
    const qs = [Q("w1"), Q("w2", { question: "Which format?" }), Q("w3", { question: "Which name?" })];
    const t = go([S3("q3"), R("q2"), R("q1", { escalate: true, escalateReason: "taste" })], [true, true], ...qs);
    assert.deepEqual(kinds(t), [
      "agent guardian:-:1", "write proposals/q1.md", "checkpoint sdlc-shift-q1", "write proposals/q3.md", "checkpoint sdlc-shift-q3",
      LEDGER_WRITE, "evidence guardian:1",
    ]);
    assert.deepEqual(t.end.run.ledger.map((e) => [e.qid, e.route, e.decision, e.decidedBy]), [
      ["q1", "owner", "approved", "owner"], ["q2", "guardian", "answered", "guardian"], ["q3", "owner", "approved", "owner"],
    ]);
  });
  test("the first No stops: a later owner route is never asked and stays unassessed (its ruling kept); the guardian's answer stands", () => {
    const qs = [Q("w1"), Q("w2", { question: "Which format?" }), Q("w3", { question: "Which name?" })];
    const t = go([S3("q1"), R("q2"), S3("q3")], [false], ...qs);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", "write proposals/q1.md", "checkpoint sdlc-shift-q1", LEDGER_WRITE, "evidence guardian:1"]);
    assert.ok(t.end.kind === "stop");
    assert.equal(t.end.message, "shift proposal q1 rejected: Which unit?");
    assert.deepEqual(t.end.run.ledger.map((e) => [e.qid, e.route, e.decision, e.decidedBy, e.ruling?.id]), [
      ["q1", "owner", "rejected", "owner", "q1"], ["q2", "guardian", "answered", "guardian", "q2"], ["q3", "owner", "unassessed", "machine", "q3"],
    ]);
  });
  test("a second proposal rejected: the first stays approved, the message names the second", () => {
    const qs = [Q("w1"), Q("w2", { question: "  \nWhich format?\nor not" })];
    const t = go([S3("q1"), S3("q2")], [true, false], ...qs);
    assert.ok(t.end.kind === "stop");
    assert.equal(t.end.message, "shift proposal q2 rejected: Which format?");
    assert.equal(t.end.run.proposal, `${LAUNCH}proposals/q2.md`);
    assert.deepEqual(t.end.run.ledger.map((e) => e.decision), ["approved", "rejected"]);
  });
});

describe("scope: the applied scope delta (spec §5.6 Applying, rev 6.1 H3, L11)", () => {
  const scope = (paths: ScopePath[], over: Partial<Ruling> = {}): Ruling =>
    R("q1", { shiftTier: 2, flags: { ...NO_FLAGS, needsScope: true }, addPaths: paths, ...over });
  test("an S2 scope need within the bound, routed to the guardian: applied; a path the slice holds is dropped", () => {
    const cfg = cfgOf();
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }));
    const r = scope([{ path: "src/z.ts", role: "file" }, { path: "src/a.ts", role: "file" }]);
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([r])]));
    assert.ok(t.end.kind === "done");
    assert.deepEqual(t.end.outcome, { kind: "answered", answers: [{ qid: "q1", ref: "w1", answer: "answer q1" }], scopeDelta: [{ path: "src/z.ts", role: "file" }], declined: [] });
    const e = t.end.run.ledger[0];
    assert.deepEqual([e.shift, e.route, e.decision, e.scopeDelta], [2, "guardian", "answered", [{ path: "src/z.ts", role: "file" }]]);
    assert.deepEqual(e.ruling?.addPaths, [{ path: "src/z.ts", role: "file" }]);
    assert.deepEqual(t.end.run.warnings, []);
  });
  test("beyond slices.maxFiles: S3, the owner's proposal says so; Yes → nothing added, scopeDelta [], one warning, the answer still sent", () => {
    const cfg = cfgOf({}, 1);
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }));
    const r = scope([{ path: "src/z.ts", role: "file" }, { path: "test/z.test.ts", role: "test" }]);
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([r])], [true]));
    assert.ok(writeAt(t, 1).files["proposals/q1.md"].includes(MAX_FILES_LINE));
    assert.ok(t.end.kind === "done");
    assert.deepEqual(t.end.outcome, { kind: "answered", answers: [{ qid: "q1", ref: "w1", answer: "answer q1" }], scopeDelta: [], declined: [{ path: "src/z.ts", role: "file" }, { path: "test/z.test.ts", role: "test" }] });
    const e = t.end.run.ledger[0];
    assert.deepEqual([e.shift, e.route, e.decision, e.scopeDelta], [3, "owner", "approved", []]);
    assert.deepEqual(t.end.run.warnings, ["guardian ruling q1: the added paths src/z.ts, test/z.test.ts would pass slices.maxFiles; none added"]);
  });
  test("an S3 scope need within the bound (maxAddedPaths 0) the owner approves: applied", () => {
    const cfg = cfgOf({ maxAddedPaths: 0 });
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([scope([{ path: "test/b.test.ts", role: "test" }])])], [true]));
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "answered");
    assert.deepEqual(t.end.outcome.scopeDelta, [{ path: "test/b.test.ts", role: "test" }]);
    assert.deepEqual([t.end.run.ledger[0].shift, t.end.run.ledger[0].decision], [3, "approved"]);
  });
  test("the owner's No: no scope delta in the ledger", () => {
    const cfg = cfgOf({ maxAddedPaths: 0 });
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }));
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([scope([{ path: "src/z.ts", role: "file" }])])], [false]));
    assert.ok(t.end.kind === "stop");
    assert.deepEqual(t.end.run.ledger[0].scopeDelta, []);
  });
  test("two rulings of one consult: the second is bounded by the slice as the first extends it; a path added twice is added once", () => {
    const cfg = cfgOf({}, 2);
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }), Q("w2", { kind: "scope", question: "Another?" }), Q("w3", { kind: "scope", question: "Third?" }));
    const r1 = scope([{ path: "src/y.ts", role: "file" }]);
    const r2 = { ...scope([{ path: "src/y.ts", role: "file" }]), id: "q2" };
    const r3 = { ...scope([{ path: "src/z.ts", role: "file" }]), id: "q3" };
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([r1, r2, r3])], [true]));
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "answered");
    assert.deepEqual(t.end.outcome.scopeDelta, [{ path: "src/y.ts", role: "file" }]);
    // q2's path is held by then (nothing to decline); q3's would pass the bound: the one path left out (M6.21b review L4)
    assert.deepEqual(t.end.outcome.declined, [{ path: "src/z.ts", role: "file" }]);
    assert.deepEqual(t.end.run.ledger.map((e) => [e.qid, e.shift, e.route, e.scopeDelta.length]), [
      ["q1", 2, "guardian", 1], ["q2", 2, "guardian", 0], ["q3", 3, "owner", 0],
    ]);
    assert.deepEqual(t.end.run.warnings, ["guardian ruling q3: the added paths src/z.ts would pass slices.maxFiles; none added"]);
  });
  test("an owner route after a guardian-applied scope ruling: its proposal shows the slice as that ruling extends it (D7; M6.17 review R4)", () => {
    const cfg = cfgOf({}, 2);
    const q2 = Q("w2", { kind: "scope", question: "Another?" });
    const a = ask(facts(), cfg, Q("w1", { kind: "scope" }), q2);
    const y: ScopePath = { path: "src/y.ts", role: "file" };
    const r2 = S3("q2", { flags: { ...NO_FLAGS, changesAcceptance: true, needsScope: true }, addPaths: [{ path: "src/z.ts", role: "file" }] });
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, script([consultOk([scope([y]), r2])], [true]));
    const now = extendSlice(PLAN.slices[0], [y]);
    assert.deepEqual(now.files, ["src/a.ts", "src/y.ts"]);
    const w = writeAt(t, 1).files["proposals/q2.md"];
    assert.equal(w, proposalMarkdown({ run: "ctx-flag", slice: now, attempt: 1, turn: "green", qid: "q2", question: q2, ruling: r2, shift: 3, tier: "standard", cfg }));
    assert.ok(w.includes(MAX_FILES_LINE), "src/a.ts, src/y.ts and src/z.ts pass maxFiles 2");
  });
  test("extendSlice: the delta's files and tests appended by role, the rest of the slice kept (M6.21b applies a consult's delta with it; D7)", () => {
    const s = { ...PLAN.slices[0], mechanical: true };
    const delta: ScopePath[] = [{ path: "src/y.ts", role: "file" }, { path: "test/y.test.ts", role: "test" }, { path: "src/z.ts", role: "file" }];
    assert.deepEqual(extendSlice(s, delta), { ...s, files: ["src/a.ts", "src/y.ts", "src/z.ts"], tests: ["test/a.test.ts", "test/y.test.ts"] });
    assert.deepEqual(extendSlice(s, []), s);
    assert.deepEqual(s.files, ["src/a.ts"], "the slice itself unchanged");
  });
});

describe("a failing write, checkpoint or evidence (spec §15: a proposal or ledger writeFiles failure → failed)", () => {
  const cfg = cfgOf();
  const goWith = (override: (e: Effect, i: number) => EffectResult | null, rulings: Ruling[] = [S3("q1")]) => {
    const a = ask(facts(), cfg, Q("w1"));
    const base = script([consultOk(rulings)]);
    let i = 0;
    return drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, (e, s) => override(e, i++) ?? base(e, s));
  };
  test("the ledger write fails: failed", () => {
    const t = goWith((e) => (e.kind === "writeFiles" && "ledger.json" in e.files ? fails("IO", "disk full") : null), [R("q1")]);
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian ledger write: IO: disk full" });
  });
  test("the ledger write fails on the way to the limit's stop: failed, the stop's reason kept (M6.17 review L1)", () => {
    const c = cfgOf({ maxConsults: 1 });
    const a = ask(withGuardian(facts(), { consults: 1 }), c, Q("w1"));
    const t = drive(beginConsult(a.run, c, "blocking", a.asked, SRC), c, () => fails("IO", "disk full"));
    assert.deepEqual(t.end, {
      kind: "failed", run: t.end.run,
      message: "guardian consult limit 1 reached (1 guardian consults this run); question q1 still blocking; ledger write failed: IO: disk full",
    });
    assert.deepEqual(t.end.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
  });
  /** A blocking consult of `w1` whose guardian answers `guardian`, the owner `approvals`, and whose ledger write number `n` fails. */
  const ledgerFails = (guardian: EffectResult[], approvals: boolean[], n: number) => {
    const a = ask(facts(), cfg, Q("w1"));
    const base = script(guardian, approvals);
    let writes = 0;
    return drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, (e, s) =>
      e.kind === "writeFiles" && "ledger.json" in e.files && ++writes === n ? fails("IO", "full") : base(e, s));
  };
  test("the ledger write before the retry fails: failed, the asked id entered unassessed (every asked id one entry; M6.17 review M1)", () => {
    const t = ledgerFails([fails("AGENT_FAILED", "x")], [], 1);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE]);
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian ledger write: IO: full" });
    assert.deepEqual(t.end.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
    assert.deepEqual(t.end.run.ledgerEvents, [{ event: "guardian_failed", consult: 1, code: "AGENT_FAILED", message: "x" }]);
  });
  test("the closing ledger write fails after a second failure, a fatal code or the owner's No: failed, the reason kept (L1)", () => {
    const l9 = ledgerFails([fails("AGENT_FAILED", "a"), fails("AGENT_TIMEOUT", "timed out")], [], 2);
    assert.deepEqual(l9.end, {
      kind: "failed", run: l9.end.run, message: "guardian: AGENT_TIMEOUT: timed out; question q1 still blocking; ledger write failed: IO: full",
    });
    assert.deepEqual(l9.end.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
    const fatal = ledgerFails([fails("UNKNOWN_MODEL", "gone")], [], 1);
    assert.deepEqual(fatal.end, { kind: "failed", run: fatal.end.run, message: "guardian: UNKNOWN_MODEL: gone; ledger write failed: IO: full" });
    assert.deepEqual(fatal.end.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
    const no = ledgerFails([consultOk([S3("q1")])], [false], 1);
    assert.deepEqual(no.end, { kind: "failed", run: no.end.run, message: "shift proposal q1 rejected: Which unit?; ledger write failed: IO: full" });
    assert.equal(no.end.run.proposal, `${LAUNCH}proposals/q1.md`);
    assert.deepEqual(no.end.run.ledger.map((e) => e.decision), ["rejected"]);
  });
  test("a long reason with the write's failure stays within the clip bound", () => {
    const a = ask(facts(), cfg, Q("w1", { question: "x".repeat(3000) }));
    const base = script([consultOk([S3("q1")])], [false]);
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, (e, s) =>
      e.kind === "writeFiles" && "ledger.json" in e.files ? fails("IO", "full") : base(e, s));
    assert.ok(t.end.kind === "failed");
    assert.ok(t.end.message.startsWith("shift proposal q1 rejected: xxx"), t.end.message);
    assert.ok(Buffer.byteLength(t.end.message) <= CLIP_BYTES, String(Buffer.byteLength(t.end.message)));
  });
  test("the proposal write answers proposals/q1.md in another dir: the ledger written, then failed (M6.17 review R8)", () => {
    const t = goWith((e) => (e.kind === "writeFiles" && "proposals/q1.md" in e.files ? { ok: true, value: { dir: LAUNCH, files: ["/elsewhere/proposals/q1.md"] } } : null));
    assert.deepEqual(t.end, {
      kind: "failed", run: t.end.run, message: "guardian proposal q1 write: unexpected result (the absolute path of proposals/q1.md in the launch dir)",
    });
    assert.equal(kinds(t).at(-1), LEDGER_WRITE);
  });
  test("the proposal write fails: the ledger written, then failed", () => {
    const t = goWith((e) => (e.kind === "writeFiles" && "proposals/q1.md" in e.files ? fails("IO", "disk full") : null));
    assert.deepEqual(kinds(t), ["agent guardian:-:1", "write proposals/q1.md", LEDGER_WRITE]);
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian proposal q1 write: IO: disk full" });
  });
  test("the proposal write answers another path: the ledger written, then failed", () => {
    const t = goWith((e) => (e.kind === "writeFiles" && "proposals/q1.md" in e.files ? { ok: true, value: { dir: LAUNCH, files: [`${LAUNCH}q1.md`] } } : null));
    assert.deepEqual(t.end, {
      kind: "failed", run: t.end.run, message: "guardian proposal q1 write: unexpected result (the absolute path of proposals/q1.md in the launch dir)",
    });
    assert.equal(kinds(t).at(-1), LEDGER_WRITE);
  });
  test("the checkpoint fails or answers no decision: the ledger written, then failed; the owner route stays unassessed", () => {
    const t = goWith((e) => (e.kind === "checkpoint" ? fails("CANCELLED", "cancelled") : null));
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian checkpoint sdlc-shift-q1: CANCELLED: cancelled" });
    assert.equal(kinds(t).at(-1), LEDGER_WRITE);
    assert.deepEqual([t.end.run.ledger[0].decision, t.end.run.ledger[0].decidedBy], ["unassessed", "machine"]);
    const u = goWith((e) => (e.kind === "checkpoint" ? { ok: true, value: { approved: "yes" } } : null));
    assert.ok(u.end.kind === "failed");
    assert.equal(u.end.message, "guardian checkpoint sdlc-shift-q1: unexpected result (an approval)");
  });
  test("a proposal path that leaves no room in the checkpoint prompt: the ledger written, then failed", () => {
    const long = `/${"d".repeat(1100)}/`;
    const a = ask(facts({ launchDir: long }), cfg, Q("w1"));
    const answerer: Answerer = (e, s) =>
      e.kind === "writeFiles" && "proposals/q1.md" in e.files ? { ok: true, value: { dir: long, files: [`${long}proposals/q1.md`] } } : script([consultOk([S3("q1")])])(e, s);
    const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, answerer);
    assert.ok(t.end.kind === "failed");
    assert.ok(t.end.message.startsWith("sdlc-shift-q1: the proposal path"), t.end.message);
    assert.equal(kinds(t).at(-1), LEDGER_WRITE);
  });
  test("the evidence fails: failed (the ledger is written already)", () => {
    const t = goWith((e) => (e.kind === "evidence" ? fails("IO", "full") : null), [R("q1")]);
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "evidence guardian:1"]);
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian evidence guardian:1: IO: full" });
  });
});

describe("a consult without the facts it reads: failed (a core fault), the asked ids entered", () => {
  const cfg = cfgOf();
  test("no approved design or plan", () => {
    const a = ask(initialFacts(INPUT, true), cfg, Q("w1"));
    const s = beginConsult(a.run, cfg, "blocking", a.asked, SRC);
    assert.ok(s.kind === "failed");
    assert.equal(s.message, "guardian consult: the run has no approved design or plan");
    assert.deepEqual(s.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
  });
  test("the asking slice is not in the plan, or has no worktree", () => {
    const a = ask(facts({ worktrees: [] }), cfg, Q("w1"));
    const s = beginConsult(a.run, cfg, "blocking", a.asked, SRC);
    assert.ok(s.kind === "failed");
    assert.equal(s.message, "guardian consult: slice s1 has no worktree");
    const b = ask(facts({ plan: { ...PLAN, slices: [PLAN.slices[1]] } }), cfg, Q("w1"));
    const u = beginConsult(b.run, cfg, "blocking", b.asked, SRC);
    assert.ok(u.kind === "failed");
    assert.equal(u.message, "guardian consult: slice s1 is not in the plan");
  });
});

describe("isConsultState: the guard of a consult state an embedding phase keeps (M6.21a review L4)", () => {
  const cfg = cfgOf();
  const a = ask(facts(), cfg, Q("w1"));
  const first = beginConsult(a.run, cfg, "blocking", a.asked, SRC);
  assert.ok(first.kind === "effect");
  const cs = first.cs;
  /** A queue consult's first state (built in the tests: `queued` reads RSRC, declared below). */
  const queueState = (): ConsultState => {
    const s = beginConsult(queued(3), cfg, "queue");
    assert.ok(s.kind === "effect");
    return s.cs;
  };

  test("a state the machine built passes for its own kind only", () => {
    const qs = { cs: queueState() };
    assert.equal(isConsultState(cs, "blocking"), true);
    assert.equal(isConsultState(cs, "queue"), false);
    assert.equal(isConsultState(qs.cs, "queue"), true);
    assert.equal(isConsultState(qs.cs, "blocking"), false);
    assert.equal(isConsultState({ ...qs.cs, kind: "assess" }, "assess"), true);
  });

  test("a malformed state fails the guard: its step, what follows a ledger write, its fields", () => {
    const qs = { cs: queueState() };
    const bad: [string, unknown][] = [
      ["no object", null], ["an array", [cs]], ["another kind", { ...cs, kind: "queue" }], ["no kind", { ...cs, kind: undefined }],
      ["an unknown step", { ...cs, at: { step: "bogus" } }], ["no at", { ...cs, at: null }],
      ["a ledger write without then", { ...cs, at: { step: "ledger" } }], ["an unknown then", { ...cs, at: { step: "ledger", then: { next: "bogus" } } }],
      ["a stop without its message", { ...cs, at: { step: "ledger", then: { next: "stop" } } }],
      ["an evidence then without content", { ...cs, at: { step: "ledger", then: { next: "evidence", label: "guardian:1", stop: null } } }],
      ["an evidence then with a stop of another type", { ...cs, at: { step: "ledger", then: { next: "evidence", label: "guardian:1", content: "{}", stop: 1 } } }],
      ["a proposal without its text", { ...cs, at: { step: "proposal", qid: "q1" } }], ["a checkpoint without its path", { ...cs, at: { step: "checkpoint", qid: "q1" } }],
      ["an evidence without content", { ...cs, at: { step: "evidence", label: "guardian:1", stop: null } }],
      ["no asked question", { ...cs, asked: [] }], ["an asked id without its question", { ...cs, asked: [{ qid: "q1" }] }],
      ["an asked question that does not decode", { ...cs, asked: [{ qid: "q1", question: { id: "w1" } }] }],
      ["no source", { ...cs, source: null }], ["a source without its fields", { ...cs, source: { step: "implement", sliceId: "s1" } }],
      ["batches in a blocking consult", { ...cs, batches: [["q1"]] }], ["batches of another type", { ...cs, batches: null }],
      ["a batch count of another type", { ...cs, batch: -1 }], ["retry of another type", { ...cs, retry: "no" }], ["items of another type", { ...cs, items: null }],
      ["an adjustment of another type", { ...cs, adjustment: "x" }],
    ];
    for (const [what, x] of bad) assert.equal(isConsultState(x, "blocking"), false, what);
    const badQueue: [string, unknown][] = [
      ["a queue consult with a source", { ...qs.cs, source: SRC }], ["a queue consult past its batches", { ...qs.cs, batch: 1 }],
      ["a queue consult with asked questions", { ...qs.cs, asked: cs.asked }], ["a batch of another type", { ...qs.cs, batches: [[1]] }],
      ["no batch", { ...qs.cs, batches: [] }],
    ];
    for (const [what, x] of badQueue) assert.equal(isConsultState(x, "queue"), false, what);
  });

  test("stepConsult on a state no guard passed: failed, the asked ids entered, never a TypeError", () => {
    const s = stepConsult(first.run, { ...cs, at: { step: "bogus" } } as unknown as ConsultState, OK, cfg);
    assert.equal(s.kind, "failed");
    if (s.kind !== "failed") return;
    assert.equal(s.message, "guardian consult: a state this consult did not build");
    assert.deepEqual(s.run.ledger, [unassessed("q1", "w1", Q("w1"))]);
    const wrote: EffectResult = { ok: true, value: { dir: LAUNCH, files: [`${LAUNCH}ledger.json`, `${LAUNCH}ledger.md`] } };
    const t = stepConsult(first.run, { ...cs, at: { step: "ledger", then: { next: "bogus" } } } as unknown as ConsultState, wrote, cfg);
    assert.equal(t.kind, "failed");
    if (t.kind === "failed") assert.equal(t.message, "guardian consult: a state this consult did not build");
  });
});

describe("enterAsked: the round cap's entries (M6.16 review H1)", () => {
  test("every asked id enters the ledger once: route guardian, ruling null, unassessed; an id already entered is not entered again", () => {
    const cfg = cfgOf();
    const a = ask(facts(), cfg, Q("w1"), Q("w2"));
    const once = enterAsked(a.run, a.asked, SRC);
    assert.deepEqual(once.ledger, [unassessed("q1", "w1", Q("w1")), unassessed("q2", "w2", Q("w2"))]);
    assert.deepEqual(enterAsked(once, a.asked, SRC).ledger, once.ledger);
    assert.equal(once.questions, 2, "the counter issued the ids already");
  });
});

// ---- the queue and the assess-only consult ----

const RSRC: LedgerSource = { step: "pre_review", sliceId: "s2", attempt: 1, turn: null, gate: "pre_review", chunk: 0 };
/** n queued questions: from s1's implementer (non-blocking) and s2's reviewer, alternately. */
function queued(n: number, run: RunFacts = facts(), cfg: SdlcConfig = cfgOf()): RunFacts {
  let r = run;
  for (let i = 1; i <= n; i++) {
    const src = i % 2 === 1 ? SRC : RSRC;
    r = normalise(r, cfg, [Q(`w${i}`, { blocking: false, question: `queued ${i}?` })], src).run;
  }
  return r;
}
const disp = (id: string, disposition: string, why = `why ${id}`) => ({ id, disposition, why });
const batchAnswer = (ids: string[], dispositions: ReturnType<typeof disp>[], adjustment: unknown = null, over: (id: string) => Partial<Ruling> = () => ({})) =>
  queueOk({ rulings: ids.map((id) => R(id, over(id))), dispositions, adjustment });
const qids = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `q${from + i}`);

describe("the queue consult in batches of ≤ QUEUE_BATCH_MAX (spec §5.6 Queue resolution (2), rev 6.1 M11)", () => {
  const cfg = cfgOf();
  const run7 = queued(7);
  const b1 = batchAnswer(qids(1, 5), [disp("q1", "adjustment"), disp("q2", "backlog"), disp("q3", "moot"), disp("q4", "as_built"), disp("q5", "backlog")]);
  const adj = { goal: "add the flag's help", rationale: "two items ask for it", ids: ["q1", "q6"] };
  const b2 = batchAnswer(qids(6, 7), [disp("q6", "adjustment"), disp("q7", "moot")], adj);
  const t = drive(beginConsult(run7, cfg, "queue"), cfg, script([b1, b2]));

  test("QUEUE_BATCH_MAX stays 5 (probe P4b row)", () => assert.equal(QUEUE_BATCH_MAX, 5));
  test("7 queued ids: two counted sends (5 + 2), each followed by the ledger write and the evidence guardian:queue:<b>", () => {
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "evidence guardian:queue:1", "agent guardian:-:1", LEDGER_WRITE, "evidence guardian:queue:2"]);
    assert.equal(t.end.run.guardian.consults, 2);
    assert.equal(t.end.run.guardian.sends, 2);
  });
  test("each batch: schema queueRuling, outside every scope, the ids in ledger order, the last accepted slice's worktree, the accepted commits", () => {
    const entries = (ids: string[]) => ids.map((id) => run7.ledger.find((e) => e.qid === id) as LedgerEntry);
    const accepted = [{ id: "s1", commit: "c0ffee1" }];
    const first = agentAt(t, 0);
    assert.equal(first.schema, "queueRuling");
    assert.equal(first.worktree, null);
    assert.ok(first.prompt.startsWith("## 1. Role contract\n"));
    assert.ok(first.prompt.endsWith(`\n\n${queuePrompt(entries(qids(1, 5)), accepted, "/wt/s1", true, false, [])}`), first.prompt);
    assert.equal(agentAt(t, 3).prompt, queuePrompt(entries(qids(6, 7)), accepted, "/wt/s1", true, true, ["q1"]), "the last batch is told the earlier adjustment");
  });
  test("the guardian reads the worktree that holds all accepted slices: the integration's, else the one accepted last, wherever the plan has it (2B-2 B5)", () => {
    const outcome = (id: string) => ({ ...facts().slices[0], id });
    const integration = { worktree: { id: "@integration", name: "integration", path: "/wt/integration", branch: "b/i" }, commit: "beef" };
    for (const kind of ["queue", "assess"] as const) {
      for (const [over, path] of [
        [{ slices: [outcome("s1"), outcome("s2")] }, "/wt/s2"], [{ slices: [outcome("s2"), outcome("s1")] }, "/wt/s1"],
        [{ slices: [outcome("s1"), outcome("s2")], integration }, "/wt/integration"],
      ] as const) {
        const s = beginConsult(queued(1, facts(over)), cfg, kind);
        assert.ok(s.kind === "effect" && s.effect.kind === "agent");
        assert.ok(s.effect.prompt.includes(`The worktree that holds all accepted slices (read it by absolute path, never write): ${path}\n`), s.effect.prompt);
      }
    }
  });
  test("no accepted slice, or none with a worktree: a core fault, nothing sent", () => {
    for (const over of [{ slices: [] }, { worktrees: [] }]) {
      const s = beginConsult(queued(1, facts(over)), cfg, "queue");
      assert.ok(s.kind === "failed");
      assert.equal(s.message, "guardian consult: no worktree holds the accepted slices");
    }
  });
  test("done: every item with its ruling, route and disposition, in ledger order; the adjustment of the last batch", () => {
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "resolved");
    assert.deepEqual(t.end.outcome.adjustment, adj);
    assert.deepEqual(t.end.outcome.items.map((it) => [it.qid, it.disposition, it.why, it.route, it.shift]), [
      ["q1", "adjustment", "why q1", "guardian", 1], ["q2", "backlog", "why q2", "guardian", 1], ["q3", "moot", "why q3", "guardian", 1],
      ["q4", "as_built", "why q4", "guardian", 1], ["q5", "backlog", "why q5", "guardian", 1], ["q6", "adjustment", "why q6", "guardian", 1],
      ["q7", "moot", "why q7", "guardian", 1],
    ]);
    const it = t.end.outcome.items[1];
    assert.deepEqual(it, { qid: "q2", question: Q("w2", { blocking: false, question: "queued 2?" }), ruling: R("q2"), shift: 1, route: "guardian", disposition: "backlog", why: "why q2", slice: { files: ["src/c.ts"] } });
  });
  test("the ledger: the queued entries filled in place (ruling, shift, route, decision = disposition, consult, generation); the queue emptied", () => {
    assert.deepEqual(t.end.run.queue, []);
    assert.equal(t.end.run.ledger.length, 7);
    const e1 = t.end.run.ledger[0];
    assert.deepEqual(e1, {
      ...run7.ledger[0], ruling: R("q1"), shift: 1, route: "guardian", decision: "adjustment", decidedBy: "guardian", consult: 1, generation: 1,
    });
    assert.deepEqual(t.end.run.ledger.map((e) => [e.decision, e.consult]), [
      ["adjustment", 1], ["backlog", 1], ["moot", 1], ["as_built", 1], ["backlog", 1], ["adjustment", 2], ["moot", 2],
    ]);
    assert.deepEqual(ledgerOf(writeAt(t, 1)).entries.map((e) => e.decision), ["adjustment", "backlog", "moot", "as_built", "backlog", "unassessed", "unassessed"]);
  });
  test("the batch evidence: the questions, rulings, dispositions, adjustment and routes", () => {
    const e = t.effects[5];
    assert.ok(e.kind === "evidence");
    const content = JSON.parse(e.content);
    assert.deepEqual(Object.keys(content), ["consult", "generation", "batch", "batches", "questions", "rulings", "dispositions", "adjustment", "routes"]);
    assert.deepEqual([content.consult, content.generation, content.batch, content.batches], [2, 1, 2, 2]);
    assert.deepEqual(content.questions, [
      { qid: "q6", question: Q("w6", { blocking: false, question: "queued 6?" }), sources: [RSRC] },
      { qid: "q7", question: Q("w7", { blocking: false, question: "queued 7?" }), sources: [SRC] },
    ]);
    assert.deepEqual(content.rulings, [R("q6"), R("q7")]);
    assert.deepEqual(content.dispositions, [disp("q6", "adjustment"), disp("q7", "moot")]);
    assert.deepEqual(content.adjustment, adj);
    assert.deepEqual(content.routes, [{ qid: "q6", shift: 1, route: "guardian", decision: "adjustment" }, { qid: "q7", shift: 1, route: "guardian", decision: "moot" }]);
    assert.deepEqual(t.end.run.evidence.slice(-2).map((x) => x.label), ["guardian:queue:1", "guardian:queue:2"]);
  });
  test("20 queued ids: four counted sends of five", () => {
    const run20 = queued(20);
    const answers = [0, 1, 2, 3].map((b) => batchAnswer(qids(5 * b + 1, 5 * b + 5), qids(5 * b + 1, 5 * b + 5).map((id) => disp(id, "backlog"))));
    const u = drive(beginConsult(run20, cfg, "queue"), cfg, script(answers));
    assert.equal(u.effects.filter((e) => e.kind === "agent").length, 4);
    assert.equal(u.end.run.guardian.consults, 4);
    assert.equal(u.end.kind, "done");
  });
  test("an owner-routed item (S3): ruling, shift and route recorded, the decision left to the owner (unassessed, machine)", () => {
    const run2 = queued(2);
    const ans = batchAnswer(qids(1, 2), [disp("q1", "backlog"), disp("q2", "moot")], null, (id) => (id === "q1" ? { shiftTier: 3, flags: { ...NO_FLAGS, raisesRisk: true } } : {}));
    const u = drive(beginConsult(run2, cfg, "queue"), cfg, script([ans]));
    assert.ok(u.end.kind === "done" && u.end.outcome.kind === "resolved");
    assert.deepEqual([u.end.outcome.items[0].route, u.end.outcome.items[0].shift, u.end.outcome.items[0].disposition], ["owner", 3, "backlog"]);
    const e = u.end.run.ledger[0];
    assert.deepEqual([e.route, e.shift, e.decision, e.decidedBy, e.ruling?.id], ["owner", 3, "unassessed", "machine", "q1"]);
  });
  test("an empty queue: done at once, nothing sent", () => {
    assert.deepEqual(beginConsult(facts(), cfg, "queue"), { kind: "done", run: facts(), outcome: { kind: "resolved", items: [], adjustment: null } });
  });
  test("never refused at the limit, but counted (M4 (b))", () => {
    const c = cfgOf({ maxConsults: 2 });
    const run2 = withGuardian(queued(2), { consults: 2 });
    const u = drive(beginConsult(run2, c, "queue"), c, script([batchAnswer(qids(1, 2), [disp("q1", "moot"), disp("q2", "moot")])]));
    assert.equal(u.end.kind, "done");
    assert.equal(u.end.run.guardian.consults, 3);
  });
  test("the plan is full (|slices| = maxSlices): adjustment not allowed, an `adjustment` disposition → backlog with a warning", () => {
    const c = cfgOf();
    c.maxSlices = 2;
    const run2 = queued(2);
    const u = drive(beginConsult(run2, c, "queue"), c, script([batchAnswer(qids(1, 2), [disp("q1", "adjustment"), disp("q2", "moot")])]));
    assert.ok(agentAt(u, 0).prompt.includes("an adjustment slice is not allowed here"));
    assert.ok(u.end.kind === "done" && u.end.outcome.kind === "resolved");
    assert.deepEqual(u.end.outcome.items.map((i) => i.disposition), ["backlog", "moot"]);
    assert.equal(u.end.outcome.adjustment, null);
    assert.deepEqual(u.end.run.warnings, ["an adjustment slice is not allowed: q1 go to the backlog"]);
  });
  test("guardian.adjustment off: not allowed either", () => {
    const c = cfgOf({ adjustment: false });
    const u = drive(beginConsult(queued(1), c, "queue"), c, script([batchAnswer(["q1"], [disp("q1", "moot")])]));
    assert.ok(agentAt(u, 0).prompt.includes("an adjustment slice is not allowed here"));
  });
  test("a last batch whose adjustment misses an earlier batch's adjustment id: a decode error, retried on a rotated handle", () => {
    const bad = batchAnswer(qids(6, 7), [disp("q6", "adjustment"), disp("q7", "moot")], { ...adj, ids: ["q6"] });
    const u = drive(beginConsult(run7, cfg, "queue"), cfg, script([b1, bad, b2]));
    assert.deepEqual(u.end.run.ledgerEvents, [
      { event: "guardian_failed", consult: 2, code: "RULING_INVALID", message: "adjustment: ids must be exactly q1, q6" },
      { event: "rotation", consult: 3, generation: 2, reason: "failure" },
    ]);
    assert.ok(u.end.kind === "done" && u.end.outcome.kind === "resolved");
    assert.deepEqual(u.end.outcome.adjustment, adj);
  });
  test("a batch after a retried batch has a retry of its own: each batch fails once, then rules (M6.17 review R1)", () => {
    const u = drive(beginConsult(run7, cfg, "queue"), cfg, script([fails("AGENT_FAILED", "a"), b1, fails("AGENT_FAILED", "b"), b2]));
    assert.deepEqual(u.end.run.ledgerEvents, [
      { event: "guardian_failed", consult: 1, code: "AGENT_FAILED", message: "a" },
      { event: "rotation", consult: 2, generation: 2, reason: "failure" },
      { event: "guardian_failed", consult: 3, code: "AGENT_FAILED", message: "b" },
      { event: "rotation", consult: 4, generation: 3, reason: "failure" },
    ]);
    assert.ok(u.end.kind === "done" && u.end.outcome.kind === "resolved");
    assert.deepEqual(u.end.outcome.items.map((i) => i.qid), qids(1, 7));
    assert.deepEqual(u.end.outcome.adjustment, adj);
    assert.deepEqual(u.end.run.warnings, []);
  });
  test("each batch's context tokens are kept: lastContextTokens is the last answer's count (spec §5.3; M6.17 review R16)", () => {
    const tokens = (r: EffectResult, n: number): EffectResult => (r.ok ? { ...r, contextTokens: n } : r);
    const u = drive(beginConsult(run7, cfg, "queue"), cfg, script([tokens(b1, 6000), tokens(b2, 7000)]));
    assert.equal(u.steps[3].run.guardian.lastContextTokens, 6000, "the second batch is sent with the first batch's count");
    assert.equal(u.end.run.guardian.lastContextTokens, 7000);
  });
  test("a queue item is judged against its asker's slice; a path that slice holds counts toward nothing (M6.17 review R3, L2)", () => {
    const c = cfgOf({}, 1);
    const run3 = queued(3, facts(), c); // q1, q3 from s1 (src/a.ts), q2 from s2 (src/c.ts)
    const a: ScopePath = { path: "src/a.ts", role: "file" };
    const cPath: ScopePath = { path: "src/c.ts", role: "file" };
    const adds: Record<string, ScopePath> = { q1: a, q2: a, q3: cPath };
    const ans = batchAnswer(qids(1, 3), qids(1, 3).map((id) => disp(id, "backlog")), null, (id) => ({ flags: { ...NO_FLAGS, needsScope: true }, addPaths: [adds[id]] }));
    const u = drive(beginConsult(run3, c, "queue"), c, script([ans]));
    assert.ok(u.end.kind === "done" && u.end.outcome.kind === "resolved");
    assert.deepEqual(u.end.outcome.items.map((i) => [i.qid, i.shift, i.route, i.ruling.addPaths, i.slice]), [
      ["q1", 2, "guardian", [], { files: ["src/a.ts"] }],
      ["q2", 3, "owner", [a], { files: ["src/c.ts"] }],
      ["q3", 3, "owner", [cPath], { files: ["src/a.ts"] }],
    ]);
    assert.deepEqual(u.end.run.ledger.map((e) => [e.qid, e.shift, e.route, e.decision, e.ruling?.addPaths]), [
      ["q1", 2, "guardian", "backlog", []], ["q2", 3, "owner", "unassessed", [a]], ["q3", 3, "owner", "unassessed", [cPath]],
    ]);
    const ev = u.effects.find((e) => e.kind === "evidence");
    assert.ok(ev?.kind === "evidence");
    assert.deepEqual((JSON.parse(ev.content) as { rulings: Ruling[] }).rulings.map((r) => r.addPaths), [[], [a], [cPath]], "the evidence holds the rulings as entered");
  });
});

describe("a queue batch that fails twice (spec §5.6 Guardian failure, Queue resolution)", () => {
  const cfg = cfgOf();
  const run7 = queued(7);
  const b1 = batchAnswer(qids(1, 5), [disp("q1", "adjustment"), disp("q2", "backlog"), disp("q3", "moot"), disp("q4", "as_built"), disp("q5", "backlog")]);
  test("the second batch: its items stay unassessed, the earlier dispositions stand except adjustment → backlog, a warning, no adjustment", () => {
    const t = drive(beginConsult(run7, cfg, "queue"), cfg, script([b1, fails("AGENT_FAILED", "boom"), fails("AGENT_TIMEOUT", "slow")]));
    assert.deepEqual(kinds(t), [
      "agent guardian:-:1", LEDGER_WRITE, "evidence guardian:queue:1", "agent guardian:-:1", LEDGER_WRITE, "agent guardian:-:2", LEDGER_WRITE,
    ]);
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "resolved");
    assert.equal(t.end.outcome.adjustment, null);
    assert.deepEqual(t.end.outcome.items.map((i) => [i.qid, i.disposition]), [["q1", "backlog"], ["q2", "backlog"], ["q3", "moot"], ["q4", "as_built"], ["q5", "backlog"]]);
    assert.deepEqual(t.end.run.ledger.map((e) => e.decision), ["backlog", "backlog", "moot", "as_built", "backlog", "unassessed", "unassessed"]);
    assert.deepEqual(t.end.run.ledger.slice(5), run7.ledger.slice(5), "the failed batch's entries as normalise entered them");
    assert.deepEqual(t.end.run.warnings, ["guardian queue consult: batch 2 of 2 failed twice (AGENT_TIMEOUT: slow); q6, q7 stay unassessed; no adjustment: q1 go to the backlog"]);
    assert.deepEqual(ledgerOf(writeAt(t, 6)).entries.map((e) => e.decision), t.end.run.ledger.map((e) => e.decision));
    assert.deepEqual(t.end.run.queue, []);
  });
  test("the first batch: every item unassessed, no item", () => {
    const t = drive(beginConsult(run7, cfg, "queue"), cfg, script([fails("AGENT_FAILED", "boom"), queueOk({ rulings: [] })]));
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "resolved");
    assert.deepEqual(t.end.outcome.items, []);
    assert.deepEqual(t.end.run.warnings, [
      "guardian queue consult: batch 1 of 2 failed twice (RULING_INVALID: queue ruling: not {rulings, dispositions, adjustment}); q1, q2, q3, q4, q5, q6, q7 stay unassessed",
    ]);
    assert.deepEqual(t.end.run.ledger, run7.ledger);
  });
  test("a fatal code: the ledger written, then failed", () => {
    const t = drive(beginConsult(run7, cfg, "queue"), cfg, script([fails("UNKNOWN_MODEL", "gone")]));
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE]);
    assert.deepEqual(t.end, { kind: "failed", run: t.end.run, message: "guardian: UNKNOWN_MODEL: gone" });
  });
});

describe("the assess-only consult (spec §5.6 Queue resolution (8))", () => {
  test("batched as the queue consult; never an adjustment; evidence guardian:assess:<b>", () => {
    const cfg = cfgOf();
    const run2 = queued(2);
    const t = drive(beginConsult(run2, cfg, "assess"), cfg, script([batchAnswer(qids(1, 2), [disp("q1", "adjustment"), disp("q2", "as_built")])]));
    assert.deepEqual(kinds(t), ["agent guardian:-:1", LEDGER_WRITE, "evidence guardian:assess:1"]);
    assert.ok(agentAt(t, 0).prompt.includes("an adjustment slice is not allowed here"));
    assert.ok(t.end.kind === "done" && t.end.outcome.kind === "resolved");
    assert.deepEqual(t.end.outcome.items.map((i) => i.disposition), ["backlog", "as_built"]);
    assert.equal(t.end.outcome.adjustment, null);
  });
  test("a failing batch's warning names the assess-only consult", () => {
    const cfg = cfgOf();
    const t = drive(beginConsult(queued(1), cfg, "assess"), cfg, script([fails("AGENT_FAILED", "a"), fails("AGENT_FAILED", "b")]));
    assert.deepEqual(t.end.run.warnings, ["guardian assess-only consult: batch 1 of 1 failed twice (AGENT_FAILED: b); q1 stay unassessed"]);
  });
});

// ---- properties ----

/** A random answer for the send `s` asks: mostly valid rulings for the asked ids, sometimes a failure of either kind. */
function randomGuardian(rng: Rng, s: Extract<ConsultStep, { kind: "effect" }>): EffectResult {
  const roll = rng.next();
  if (roll < 0.12) return fails(rng.pick(["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID"]), "x");
  if (roll < 0.15) return fails(rng.pick(["UNKNOWN_MODEL", "RESUME_STATE", "INVALID_METADATA"]), "y");
  if (roll < 0.25) return consultOk([], rng.int(0, 200000));
  const ruling = (id: string): Ruling => {
    const needsScope = rng.chance(0.3);
    return R(id, {
      shiftTier: rng.pick([1, 2, 3] as const),
      flags: { ...NO_FLAGS, needsScope, changesDesign: rng.chance(0.2), raisesRisk: rng.chance(0.1) },
      addPaths: needsScope ? [{ path: rng.pick(["src/y.ts", "src/z.ts", "src/a.ts"]), role: rng.pick(["file", "test"] as const) }] : [],
      escalate: rng.chance(0.1),
    });
  };
  if (s.cs.kind === "blocking") return consultOk(s.cs.asked.map((a) => ruling(a.qid)), rng.chance(0.2) ? null : rng.int(0, 200000));
  const ids = s.cs.batches[s.cs.batch];
  return queueOk({ rulings: ids.map(ruling), dispositions: ids.map((id) => disp(id, rng.pick(["backlog", "moot", "as_built"]))), adjustment: null });
}
function randomAnswerer(rng: Rng, writeFails = 0.03): Answerer {
  return (e, s) => {
    switch (e.kind) {
      case "agent": return randomGuardian(rng, s);
      case "writeFiles": return rng.chance(writeFails) ? fails("IO", "full") : wrote(e);
      case "checkpoint": return rng.chance(0.03) ? fails("CANCELLED", "c") : decision(rng.chance(0.7));
      case "evidence": return rng.chance(0.02) ? fails("IO", "e") : OK;
      default: throw new Error(e.kind);
    }
  };
}

/** The invariants every trace keeps (spec §5.6): every effect outside every scope (a launch write, a checkpoint, an
 * evidence, a guardian agent with `worktree: null`); a ledger write between every guardian result and the next guardian
 * send or the end; each ledger write holds the facts' ledger at that point. */
function checkTrace(t: Trace, label: string): void {
  // every state the consult hands its embedding phase passes the guard of its kind, also through JSON (a resumed state)
  for (const s of t.steps) {
    assert.ok(isConsultState(JSON.parse(JSON.stringify(s.cs)), s.cs.kind), `${label}: the guard refuses ${JSON.stringify(s.cs.at)}`);
    for (const other of ["blocking", "queue", "assess"] as const) if (other !== s.cs.kind) assert.equal(isConsultState(s.cs, other), false, label);
  }
  let owed = false; // a guardian result waits for its ledger write
  for (const [i, e] of t.effects.entries()) {
    switch (e.kind) {
      case "agent":
        assert.equal(e.worktree, null, label);
        assert.equal(e.step, "guardian", label);
        assert.equal(owed, false, `${label}: a guardian send before the ledger write of the previous result`);
        owed = true;
        break;
      case "writeFiles":
        assert.equal(e.target, "launch", label);
        assert.equal(e.worktree, null, label);
        if ("ledger.json" in e.files) {
          owed = false;
          const run = t.steps[i].run;
          assert.equal(e.files["ledger.json"], ledgerJson(run.ledger, run.ledgerEvents), label);
          assert.equal(e.files["ledger.md"], ledgerMarkdown(run.ledger, run.ledgerEvents), label);
        }
        break;
      case "checkpoint":
      case "evidence":
        break;
      default:
        assert.fail(`${label}: effect ${e.kind} in a consult`);
    }
  }
  assert.equal(owed, false, `${label}: the consult ended before the ledger write of the last guardian result`);
}

describe("properties: random blocking consults (spec §5.6; rev 6.1 M4)", () => {
  test("outside every scope, one ledger entry per asked id, a ledger write after every guardian result, the count and the limit", () => {
    const seen = new Map<string, number>();
    const saw = (k: string): void => void seen.set(k, (seen.get(k) ?? 0) + 1);
    for (let seedNo = 1; seedNo <= 400; seedNo++) {
      const rng = new Rng(seedNo);
      const cfg = cfgOf({
        maxConsults: rng.int(1, 6), rotateAfterSends: rng.int(1, 4), rotateAtTokens: rng.pick([null, 10000, 150000]),
        humanAt: { shift1: rng.pick(["never", "low", "critical"] as const), shift2: rng.pick(["never", "low", "standard", "critical"] as const) },
        maxAddedPaths: rng.int(0, 2),
      }, rng.int(1, 3));
      const max = cfg.workflows.hybrid.guardian.maxConsults;
      let run = withGuardian(facts(), { consults: rng.int(0, max) });
      // the last seeds fail many writes, so that a failed write meets every other branch (M6.17 review M1, N3)
      const answer = randomAnswerer(rng, seedNo > 300 ? 0.35 : 0.03);
      for (let k = 0; k < 8; k++) {
        const label = `seed ${seedNo}, consult ${k + 1}`;
        const n = 1 + rng.int(0, 2);
        const qs = Array.from({ length: n }, (_, i) => Q(`w${k}-${i}`, { kind: rng.pick(["gap", "scope", "clarify"] as const), question: `q ${k} ${i} ${rng.int(0, 9)}` }));
        const a = ask(run, cfg, ...qs);
        const before = a.run.guardian.consults;
        const t = drive(beginConsult(a.run, cfg, "blocking", a.asked, SRC), cfg, answer);
        checkTrace(t, label);
        const sends = t.effects.filter((e) => e.kind === "agent").length;
        // the count: one per send; the limit checked once, before the first send
        assert.equal(t.end.run.guardian.consults, before + sends, label);
        assert.ok(sends <= 2, label);
        if (before + 1 > max) {
          assert.equal(sends, 0, label);
          // the limit's stop, or its failed write, which keeps the limit's message (L1)
          assert.ok(t.end.kind !== "done", label);
          const limit = t.end.message.startsWith(`guardian consult limit ${max} reached`);
          const lost = t.end.kind === "failed" && t.end.message.endsWith("; ledger write failed: IO: full");
          assert.ok(limit && (t.end.kind === "stop" || lost), `${label}: ${t.end.kind}`);
        } else assert.ok(sends >= 1, label);
        // overshoot ≤ 1: only a retry passes the limit
        assert.ok(t.end.run.guardian.consults <= max + 1, `${label}: ${t.end.run.guardian.consults} > ${max} + 1`);
        // every asked id exactly one ledger entry, whatever the end; the ledger holds each qid once
        for (const q of a.asked) assert.equal(t.end.run.ledger.filter((e) => e.qid === q.qid).length, 1, `${label}: ${q.qid}`);
        assert.equal(new Set(t.end.run.ledger.map((e) => e.qid)).size, t.end.run.ledger.length, label);
        // an entry without a ruling is unassessed; an owner's decision only on the owner route
        for (const e of t.end.run.ledger) {
          if (e.ruling === null) assert.equal(e.decision, "unassessed", label);
          if (e.decidedBy === "owner") assert.equal(e.route, "owner", label);
        }
        // a stop or failure after a send leaves the run's other state alone; done answers every asked id
        if (t.end.kind === "done" && t.end.outcome.kind === "answered") {
          assert.deepEqual(t.end.outcome.answers.map((x) => x.qid), a.asked.map((x) => x.qid), label);
        }
        saw(t.end.kind === "stop" && t.end.message.startsWith("guardian consult limit") ? "limit" : t.end.kind);
        if (sends === 2) saw("retry");
        if (t.effects.some((e) => e.kind === "checkpoint")) saw("owner");
        if (t.end.run.ledgerEvents.length > a.run.ledgerEvents.length) saw("event");
        if (t.end.kind === "failed" && t.end.message.includes("ledger write")) saw("write failed");
        const failedFirst = t.end.run.ledgerEvents.length > a.run.ledgerEvents.length && t.end.run.ledgerEvents.at(-1)?.event === "guardian_failed";
        if (t.end.kind === "failed" && t.end.message === "guardian ledger write: IO: full" && sends === 1 && failedFirst) saw("write failed before the retry");
        if (t.end.kind !== "done" && sends === 2) saw("ended on the retry");
        if (t.end.kind !== "done") break;
        run = t.end.run;
      }
    }
    // the generator reaches every branch (not a vacuous property)
    for (const k of ["done", "stop", "failed", "limit", "retry", "owner", "event", "write failed", "ended on the retry"]) {
      assert.ok((seen.get(k) ?? 0) >= 5, `${k}: ${seen.get(k) ?? 0}`);
    }
    assert.ok((seen.get("write failed before the retry") ?? 0) >= 3, `write failed before the retry: ${seen.get("write failed before the retry") ?? 0}`);
  });
});

describe("properties: random queue consults", () => {
  test("every queued id keeps exactly one entry, the queue empties, ≤ 2 sends per batch, each batch's evidence at most once", () => {
    const seenQ = new Map<string, number>();
    const sawQ = (k: string): void => void seenQ.set(k, (seenQ.get(k) ?? 0) + 1);
    for (let seedNo = 1; seedNo <= 150; seedNo++) {
      const rng = new Rng(1000 + seedNo);
      const cfg = cfgOf({ rotateAfterSends: rng.int(1, 8), queueMax: 20 });
      const n = rng.int(0, 20);
      const run = queued(n);
      const kind = rng.pick(["queue", "assess"] as const);
      const t = drive(beginConsult(run, cfg, kind), cfg, randomAnswerer(rng));
      const label = `seed ${seedNo} (${n} queued, ${kind})`;
      checkTrace(t, label);
      const batches = Math.ceil(n / QUEUE_BATCH_MAX);
      const sends = t.effects.filter((e) => e.kind === "agent").length;
      assert.ok(sends <= 2 * batches, label);
      assert.equal(t.end.run.guardian.consults, sends, label);
      assert.equal(t.end.run.ledger.length, n, label);
      assert.deepEqual(t.end.run.ledger.map((e) => e.qid), run.ledger.map((e) => e.qid), label);
      if (t.end.kind === "done") assert.deepEqual(t.end.run.queue, [], label);
      if (sends > batches) sawQ("retry");
      if (t.end.kind === "done" && t.end.outcome.kind === "resolved" && t.end.outcome.items.length < n) sawQ("gave up");
      sawQ(t.end.kind);
      const labels = t.effects.flatMap((e) => (e.kind === "evidence" ? [e.label] : []));
      assert.equal(new Set(labels).size, labels.length, label);
      if (t.end.kind === "done" && t.end.outcome.kind === "resolved") {
        if (kind === "assess") assert.ok(t.end.outcome.items.every((i) => i.disposition !== "adjustment"), label);
        for (const it of t.end.outcome.items) {
          const e = t.end.run.ledger.find((x) => x.qid === it.qid) as LedgerEntry;
          assert.equal(e.route, it.route, label);
          assert.equal(e.decision, it.route === "guardian" ? it.disposition : "unassessed", label);
        }
      }
    }
    for (const k of ["done", "failed", "retry", "gave up"]) assert.ok((seenQ.get(k) ?? 0) >= 3, `${k}: ${seenQ.get(k) ?? 0}`);
  });
});

describe("a core fault leaves the ledger not yet written (spec §5.6 Ledger, M7; M6.24 review L2)", () => {
  const cfg = cfgOf();
  const OLD = "/old/ledger.md";
  const wroteProposal: EffectResult = { ok: true, value: { dir: LAUNCH, files: [`${LAUNCH}proposals/q1.md`] } };

  test("the owner route of a ruled entry is missing: failed, the marker set although every asked id was entered before", () => {
    const a = ask(facts({ ledgerFile: OLD }), cfg, Q("w1"));
    const first = beginConsult(a.run, cfg, "blocking", a.asked, SRC);
    assert.ok(first.kind === "effect");
    // the ruling is in the ledger (a shift null: the entry has no owner route) and the last write is an earlier consult's
    const run: RunFacts = { ...first.run, ledger: [unassessed("q1", "w1", Q("w1"))], ledgerFile: OLD };
    const s = stepConsult(run, { ...first.cs, at: { step: "proposal", qid: "q1", text: "t" } }, wroteProposal, cfg);
    assert.ok(s.kind === "failed");
    assert.equal(s.message, "guardian consult: no owner route q1");
    assert.equal(s.run.ledgerFile, null);
    assert.equal(ledgerUnwritten(s.run), true);
  });

  test("a fault before the asked ids are entered: entered, marker set; a queue consult's fault: marker set as well", () => {
    const bare = ask(initialFacts(INPUT, true), cfg, Q("w1"));
    const s = beginConsult({ ...bare.run, ledgerFile: OLD }, cfg, "blocking", bare.asked, SRC);
    assert.ok(s.kind === "failed");
    assert.equal(s.run.ledger.length, 1);
    assert.equal(s.run.ledgerFile, null);
    const q = beginConsult({ ...queued(2), ledgerFile: OLD, plan: null }, cfg, "queue");
    assert.ok(q.kind === "failed");
    assert.equal(q.run.ledgerFile, null);
  });
});

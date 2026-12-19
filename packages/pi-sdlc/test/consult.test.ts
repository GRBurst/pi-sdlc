// T consult, part 1 (spec §5.6 Questions, Non-blocking, Ledger; §14.3; AC14; rev 6.1 L1, M7; plan M6.16): `normalise`, the
// machine's one validation of a worker's questions (it never fails). Pinned rows are literals from the spec; the
// property runs a seeded PRNG against a model written as a map keyed by the question's base text (not by `oneLine`), which
// the whitespace variants of the generated texts must all reach. The consult machine (M6.17) is part 2, consult-machine.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { normalise } from "../src/core/consult.ts";
import type { Normalised } from "../src/core/consult.ts";
import { initialFacts } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { GATE_STEPS, QUESTION_KINDS } from "../src/core/types.ts";
import type { LedgerEntry, LedgerSource, Question, QuestionKind, RunInput } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { Rng } from "./support/sim.ts";

// ---- fixtures ----

const INPUT: RunInput = { task: "t", slug: "s", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const cfgOf = (queueMax = 20): SdlcConfig => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.guardian.queueMax = queueMax;
  return cfg;
};
const Q = (id: string, over: Partial<Question> = {}): Question => ({
  id, blocking: false, kind: "gap", question: `what about ${id}?`, evidence: "", proposedDefault: `do ${id}`, ...over,
});
const SRC = (over: Partial<LedgerSource> = {}): LedgerSource => ({
  step: "implement", sliceId: "s1", attempt: 1, turn: "red", gate: null, chunk: null, ...over,
});
const REVIEW = (over: Partial<LedgerSource> = {}): LedgerSource =>
  SRC({ step: "pre_review", turn: null, gate: "g1", chunk: 0, ...over });
const facts = (): RunFacts => initialFacts(INPUT, true);

/** The entry `normalise` writes for a queued question (spec §5.6 Non-blocking, M7). */
const queued = (qid: string, ref: string, question: Question, ...sources: LedgerSource[]): LedgerEntry => ({
  qid, ref, sources, question: { ...question, blocking: false }, ruling: null, shift: null, route: "queue",
  decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
});
const ids = (n: Normalised): string[] => n.asked.map((a) => a.qid);

// ---- the questions of a worker ----

describe("normalise: a blocking question (spec §5.6 Blocking)", () => {
  test("an implement question with blocking: true is asked, with its run-wide id q1; nothing is queued or entered yet", () => {
    const q = Q("fmt", { blocking: true, kind: "clarify" });
    const n = normalise(facts(), cfgOf(), [q], SRC());
    assert.deepEqual(n.asked, [{ qid: "q1", question: q }]);
    assert.deepEqual(n.run, { ...facts(), questions: 1 });
  });

  test("a fix question is asked as well", () => {
    const n = normalise(facts(), cfgOf(), [Q("a", { blocking: true })], SRC({ step: "fix", turn: "fix", attempt: 2 }));
    assert.deepEqual(ids(n), ["q1"]);
  });

  test("a scope question is blocking whatever the worker said (D23 Q8): asked, and the asked question says blocking: true", () => {
    for (const step of ["implement", "fix"] as const) {
      const q = Q("scope-x", { kind: "scope", blocking: false });
      const n = normalise(facts(), cfgOf(), [q], SRC({ step }));
      assert.deepEqual(n.asked, [{ qid: "q1", question: { ...q, blocking: true } }], step);
      assert.deepEqual(n.run.queue, []);
      assert.deepEqual(n.run.ledger, []);
    }
  });

  test("the other kinds with blocking: false are not asked: they are queued", () => {
    for (const kind of ["clarify", "gap", "conflict"] as const satisfies readonly QuestionKind[]) {
      const n = normalise(facts(), cfgOf(), [Q("a", { kind })], SRC());
      assert.deepEqual(n.asked, [], kind);
      assert.deepEqual(n.run.queue, ["q1"], kind);
    }
  });

  test("the worker's other fields and its id are kept in the asked question", () => {
    const q = Q("keep-me", { blocking: true, kind: "conflict", evidence: "src/a.ts:3", proposedDefault: "go left" });
    assert.deepEqual(normalise(facts(), cfgOf(), [q], SRC()).asked[0].question, q);
  });
});

describe("normalise: a non-blocking question enters the ledger at once (spec §5.6, rev 6.1 M7)", () => {
  test("route queue, ruling null, decision unassessed; the worker's id is the ref; queue holds the qid", () => {
    const q = Q("w-1", { kind: "clarify", evidence: "e", proposedDefault: "d" });
    const s = SRC({ attempt: 2, turn: "green" });
    const n = normalise(facts(), cfgOf(), [q], s);
    assert.deepEqual(n.asked, []);
    assert.deepEqual(n.run.ledger, [{
      qid: "q1", ref: "w-1", sources: [s], question: q, ruling: null, shift: null, route: "queue", decision: "unassessed",
      decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
    }]);
    assert.deepEqual(n.run.queue, ["q1"]);
    assert.deepEqual(n.run.warnings, []);
  });

  test("a review question with blocking: true becomes non-blocking: queued, never asked (all three gate steps)", () => {
    for (const step of GATE_STEPS) {
      const q = Q("r1", { blocking: true });
      const n = normalise(facts(), cfgOf(), [q], REVIEW({ step }));
      assert.deepEqual(n.asked, [], step);
      assert.deepEqual(n.run.ledger, [queued("q1", "r1", q, REVIEW({ step }))], step);
      assert.equal(n.run.ledger[0].question.blocking, false, step);
      assert.deepEqual(n.run.queue, ["q1"], step);
    }
  });

  test("a review question of kind scope is non-blocking too: a reviewer has no turn to answer (spec §5.6, §19 D22, GD §3.4: reviewers non-blocking only)", () => {
    const q = Q("r2", { kind: "scope", blocking: true });
    const n = normalise(facts(), cfgOf(), [q], REVIEW({ step: "final_review" }));
    assert.deepEqual(n.asked, []);
    assert.deepEqual(n.run.queue, ["q1"]);
  });

  test("the entry keeps the source it was asked from, also for a failed attempt's question (the source is data)", () => {
    const s = REVIEW({ step: "audit", sliceId: "s9", attempt: 3, gate: "audit-1", chunk: 2 });
    const n = normalise(facts(), cfgOf(), [Q("x")], s);
    assert.deepEqual(n.run.ledger[0].sources, [{ step: "audit", sliceId: "s9", attempt: 3, turn: null, gate: "audit-1", chunk: 2 }]);
  });

  test("the entry owns its source: a later change of the caller's record does not reach the ledger", () => {
    const s = SRC();
    const n = normalise(facts(), cfgOf(), [Q("x")], s);
    s.attempt = 9;
    assert.equal(n.run.ledger[0].sources[0].attempt, 1);
  });
});

describe("normalise: ids q<k>, run-wide, in arrival order (spec §5.6; AC14)", () => {
  test("the batch's order, blocking and queued questions interleaved: q1..q4, the worker's ids stay as refs", () => {
    const raw = [Q("a"), Q("b", { blocking: true }), Q("c"), Q("d", { kind: "scope" })];
    const n = normalise(facts(), cfgOf(), raw, SRC());
    assert.deepEqual(n.run.ledger.map((e) => [e.qid, e.ref]), [["q1", "a"], ["q3", "c"]]);
    assert.deepEqual(n.asked.map((a) => [a.qid, a.question.id]), [["q2", "b"], ["q4", "d"]]);
    assert.deepEqual(n.run.queue, ["q1", "q3"]);
  });

  test("the numbering goes on from the ledger of an earlier call; a worker's own id q1 is only a ref", () => {
    const first = normalise(facts(), cfgOf(), [Q("q1"), Q("q2")], SRC());
    const second = normalise(first.run, cfgOf(), [Q("q1", { blocking: true }), Q("q2", { question: "another" })], SRC({ attempt: 2 }));
    assert.deepEqual(second.run.ledger.map((e) => [e.qid, e.ref]), [["q1", "q1"], ["q2", "q2"], ["q4", "q2"]]);
    assert.deepEqual(second.asked.map((a) => [a.qid, a.question.id]), [["q3", "q1"]]);
  });

  test("once the consult has entered its asked question (appended: the ledger is in entry order), the next batch numbers after both", () => {
    const first = normalise(facts(), cfgOf(), [Q("a", { blocking: true }), Q("b")], SRC());
    const entered: LedgerEntry = { ...queued("q1", "a", first.asked[0].question), route: "guardian", decision: "answered", decidedBy: "guardian" };
    const run = { ...first.run, ledger: [...first.run.ledger, entered] };
    assert.deepEqual(run.ledger.map((e) => e.qid), ["q2", "q1"]);
    const next = normalise(run, cfgOf(), [Q("c")], SRC());
    assert.deepEqual(next.run.ledger.map((e) => e.qid), ["q2", "q1", "q3"]);
  });

  test("H1: a blocking question asked and never entered (the round cap) keeps its id: the next call's ids are new (q1 asked, q2, q3 queued, no entry for q1)", () => {
    const first = normalise(facts(), cfgOf(), [Q("b", { blocking: true }), Q("c")], SRC());
    assert.deepEqual(ids(first), ["q1"]);
    assert.deepEqual(first.run.ledger.map((e) => e.qid), ["q2"]);
    const second = normalise(first.run, cfgOf(), [Q("d")], SRC({ attempt: 2 }));
    assert.deepEqual(second.run.ledger.map((e) => e.qid), ["q2", "q3"]);
    assert.deepEqual(second.run.queue, ["q2", "q3"]);
  });

  test("the run's counter `questions` issues the ids: it counts asked and queued questions, not merged or dropped ones", () => {
    assert.equal(facts().questions, 0);
    const n = normalise(facts(), cfgOf(1), [Q("a", { blocking: true }), Q("b"), Q("c", { question: "other" }), Q("d", { question: "what about b?" })], SRC());
    assert.deepEqual(ids(n), ["q1"]);
    assert.deepEqual(n.run.queue, ["q2"]);
    assert.equal(n.run.questions, 2);
    const again = normalise({ ...n.run, questions: 7, ledger: [], queue: [] }, cfgOf(), [Q("e"), Q("f", { blocking: true })], SRC());
    assert.deepEqual(again.run.ledger.map((e) => e.qid), ["q8"]);
    assert.deepEqual(ids(again), ["q9"]);
    assert.equal(again.run.questions, 9);
  });

  test("an empty batch changes nothing", () => {
    const n = normalise(facts(), cfgOf(), [], SRC());
    assert.deepEqual(n, { run: facts(), asked: [] });
  });
});

describe("normalise: exact duplicates in the queue are merged (spec §5.6, rev 6.1 L1)", () => {
  test("the same text of the same slice: one entry, sources in arrival order, the first asker's question kept; no id is used up", () => {
    const first = Q("a", { proposedDefault: "first default" });
    const again = Q("b", { proposedDefault: "second default", kind: "clarify", evidence: "later" });
    const s1 = SRC({ attempt: 1 });
    const s2 = SRC({ attempt: 2, turn: "green" });
    const one = normalise(facts(), cfgOf(), [{ ...first, question: "which format?" }], s1);
    const two = normalise(one.run, cfgOf(), [{ ...again, question: "which format?" }, Q("c")], s2);
    assert.deepEqual(two.run.ledger.map((e) => [e.qid, e.ref, e.sources]), [
      ["q1", "a", [s1, s2]],
      ["q2", "c", [s2]],
    ]);
    assert.equal(two.run.ledger[0].question.proposedDefault, "first default");
    assert.deepEqual(two.run.queue, ["q1", "q2"]);
    assert.deepEqual(two.run.warnings, []);
  });

  test("duplicates inside one batch merge as well; a source already listed is not listed again (rev 6.20, M6.21a review L3)", () => {
    const s = SRC();
    const n = normalise(facts(), cfgOf(), [Q("a", { question: "x?" }), Q("b", { question: "x?" }), Q("c", { question: "x?" })], s);
    assert.equal(n.run.ledger.length, 1);
    assert.deepEqual(n.run.ledger[0].sources, [s]);
    assert.equal(n.run.ledger[0].ref, "a");
    // the same asker again in a later result (an answer's): still one source; another source is added
    const again = normalise(n.run, cfgOf(), [Q("a", { question: "x?" })], SRC());
    assert.deepEqual(again.run.ledger[0].sources, [s]);
    const other = normalise(again.run, cfgOf(), [Q("a", { question: "x?" })], SRC({ attempt: 2 }));
    assert.deepEqual(other.run.ledger[0].sources, [s, SRC({ attempt: 2 })]);
  });

  test("the text is compared with its whitespace normalised (runs of blanks, newlines, tabs, the ends), not its case", () => {
    const base = normalise(facts(), cfgOf(), [Q("a", { question: "Which format do we use?" })], SRC());
    const spaced = normalise(base.run, cfgOf(), [Q("b", { question: "  Which\n format\tdo   we use? \n" })], SRC({ attempt: 2 }));
    assert.equal(spaced.run.ledger.length, 1);
    const cased = normalise(spaced.run, cfgOf(), [Q("c", { question: "which format do we use?" })], SRC({ attempt: 3 }));
    assert.equal(cased.run.ledger.length, 2);
    const punctuated = normalise(cased.run, cfgOf(), [Q("d", { question: "Which format do we use" })], SRC({ attempt: 3 }));
    assert.equal(punctuated.run.ledger.length, 3);
  });

  test("the same text of another slice is another question", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC({ sliceId: "s1" }));
    const two = normalise(one.run, cfgOf(), [Q("a", { question: "x?" })], SRC({ sliceId: "s2" }));
    assert.deepEqual(two.run.ledger.map((e) => [e.qid, e.sources.map((s) => s.sliceId)]), [["q1", ["s1"]], ["q2", ["s2"]]]);
    assert.deepEqual(two.run.queue, ["q1", "q2"]);
  });

  test("a review's duplicate of an implementer's queued question in the same slice merges too (the slice is the key)", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC());
    const two = normalise(one.run, cfgOf(), [Q("r", { question: "x?" })], REVIEW());
    assert.equal(two.run.ledger.length, 1);
    assert.deepEqual(two.run.ledger[0].sources.map((s) => s.step), ["implement", "pre_review"]);
  });

  test("a blocking question is never merged: asked twice, each with its own id, and not into a queued twin", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC());
    const two = normalise(one.run, cfgOf(), [Q("b", { question: "x?", blocking: true }), Q("c", { question: "x?", blocking: true })], SRC());
    assert.deepEqual(ids(two), ["q2", "q3"]);
    assert.equal(two.run.ledger.length, 1);
    assert.deepEqual(two.run.ledger[0].sources.length, 1);
  });

  test("only what is in the queue is a twin: an entry the queue consult took out of it is not merged into", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC());
    const drained: RunFacts = { ...one.run, queue: [] };
    const two = normalise(drained, cfgOf(), [Q("b", { question: "x?" })], SRC({ attempt: 2 }));
    assert.deepEqual(two.run.ledger.map((e) => e.qid), ["q1", "q2"]);
    assert.deepEqual(two.run.queue, ["q2"]);
    assert.equal(two.run.ledger[0].sources.length, 1);
  });

  test("a merge leaves the entry's other fields and the other entries as they were", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" }), Q("b", { question: "y?" })], SRC());
    const two = normalise(one.run, cfgOf(), [Q("c", { question: "y?" })], SRC({ attempt: 2 }));
    assert.deepEqual(two.run.ledger[0], one.run.ledger[0]);
    assert.deepEqual({ ...two.run.ledger[1], sources: [] }, { ...one.run.ledger[1], sources: [] });
    assert.equal(two.run.ledger[1].sources.length, 2);
  });
});

describe("normalise: the queue is bounded by guardian.queueMax (spec §5.6; AC14)", () => {
  const many = (count: number, over: Partial<Question> = {}): Question[] =>
    Array.from({ length: count }, (_, i) => Q(`w${i}`, { question: `question number ${i}`, ...over }));

  test("the questions beyond queueMax are not queued: ONE warning counts and names them (the worker's id and its slice)", () => {
    const n = normalise(facts(), cfgOf(2), many(5), SRC({ sliceId: "s7" }));
    assert.deepEqual(n.run.queue, ["q1", "q2"]);
    assert.deepEqual(n.run.ledger.map((e) => e.ref), ["w0", "w1"]);
    assert.deepEqual(n.run.warnings, ["guardian queue full (queueMax 2): 3 questions not queued: w2 (s7, attempt 1), w3 (s7, attempt 1), w4 (s7, attempt 1)"]);
  });

  test("N2: the warning names the attempt too, so a worker ref that repeats across attempts is told apart", () => {
    const n = normalise(facts(), cfgOf(0), [Q("a")], SRC({ sliceId: "s4", attempt: 3 }));
    assert.deepEqual(n.run.warnings, ["guardian queue full (queueMax 0): 1 question not queued: a (s4, attempt 3)"]);
  });

  test("a single dropped question is named in the singular", () => {
    const n = normalise(facts(), cfgOf(1), many(2), SRC());
    assert.deepEqual(n.run.warnings, ["guardian queue full (queueMax 1): 1 question not queued: w1 (s1, attempt 1)"]);
  });

  test("exactly queueMax fit: no warning", () => {
    const n = normalise(facts(), cfgOf(3), many(3), SRC());
    assert.deepEqual(n.run.queue, ["q1", "q2", "q3"]);
    assert.deepEqual(n.run.warnings, []);
  });

  test("what the queue already holds counts; a dropped question uses no id; the warning goes after the earlier ones", () => {
    const one = normalise({ ...facts(), warnings: ["earlier"] }, cfgOf(3), many(2), SRC());
    const two = normalise(one.run, cfgOf(3), [Q("x", { question: "p" }), Q("y", { question: "q" }), Q("z", { question: "r", blocking: true })], SRC({ sliceId: "s2" }));
    assert.deepEqual(two.run.queue, ["q1", "q2", "q3"]);
    assert.deepEqual(two.asked.map((a) => a.qid), ["q4"]);
    assert.deepEqual(two.run.warnings, ["earlier", "guardian queue full (queueMax 3): 1 question not queued: y (s2, attempt 1)"]);
  });

  test("one warning per call: a second call that drops adds a second", () => {
    const one = normalise(facts(), cfgOf(1), many(2), SRC());
    const two = normalise(one.run, cfgOf(1), many(2).map((q) => ({ ...q, question: `other ${q.question}` })), SRC());
    assert.equal(two.run.warnings.length, 2);
  });

  test("queueMax 0 queues nothing", () => {
    const n = normalise(facts(), cfgOf(0), many(2), SRC());
    assert.deepEqual(n.run.queue, []);
    assert.deepEqual(n.run.ledger, []);
    assert.equal(n.run.warnings.length, 1);
  });

  test("a blocking question is never dropped by the bound, nor does it count in it", () => {
    const n = normalise(facts(), cfgOf(0), [Q("a", { blocking: true }), Q("b", { kind: "scope" })], SRC());
    assert.deepEqual(ids(n), ["q1", "q2"]);
    assert.deepEqual(n.run.warnings, []);
    const full = normalise(facts(), cfgOf(1), [Q("a"), Q("b", { blocking: true })], SRC());
    assert.deepEqual(full.run.queue, ["q1"]);
    assert.deepEqual(ids(full), ["q2"]);
    assert.deepEqual(full.run.warnings, []);
  });

  test("a duplicate is a merge, not a question beyond the bound: it fits a full queue", () => {
    const full = normalise(facts(), cfgOf(1), [Q("a", { question: "x?" })], SRC());
    const again = normalise(full.run, cfgOf(1), [Q("b", { question: "x?" })], SRC({ attempt: 2 }));
    assert.deepEqual(again.run.warnings, []);
    assert.equal(again.run.ledger[0].sources.length, 2);
  });

  test("a dropped question is no twin for a later one: it never entered the ledger", () => {
    const n = normalise(facts(), cfgOf(1), [Q("a", { question: "x?" }), Q("b", { question: "y?" }), Q("c", { question: "y?" })], SRC());
    assert.deepEqual(n.run.warnings, ["guardian queue full (queueMax 1): 2 questions not queued: b (s1, attempt 1), c (s1, attempt 1)"]);
    assert.equal(n.run.ledger.length, 1);
  });
});

describe("normalise: the not-yet-written marker (spec §5.6 Ledger, M7; M6.24)", () => {
  const written = (): RunFacts => ({ ...facts(), ledgerFile: "/l/ledger.md" });

  test("a queued question changes the ledger: ledgerFile is null until the next write answers", () => {
    assert.equal(normalise(written(), cfgOf(), [Q("a")], REVIEW()).run.ledgerFile, null);
  });

  test("a source added to a queued twin changes the ledger as well", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC());
    const two = normalise({ ...one.run, ledgerFile: "/l/ledger.md" }, cfgOf(), [Q("b", { question: "x?" })], SRC({ attempt: 2 }));
    assert.equal(two.run.ledger[0].sources.length, 2);
    assert.equal(two.run.ledgerFile, null);
  });

  test("a ledger left as it was keeps the path: a blocking question (entered later, when asked) or a dropped one", () => {
    assert.equal(normalise(written(), cfgOf(), [Q("a", { blocking: true })], SRC()).run.ledgerFile, "/l/ledger.md");
    assert.equal(normalise(written(), cfgOf(0), [Q("a")], REVIEW()).run.ledgerFile, "/l/ledger.md");
  });
});

describe("normalise: it is a function of its arguments", () => {
  const deepFreeze = <T>(v: T): T => {
    if (typeof v === "object" && v !== null) {
      Object.freeze(v);
      for (const x of Object.values(v)) deepFreeze(x);
    }
    return v;
  };

  test("frozen run, batch and source are accepted: nothing of them is written", () => {
    const base = normalise(facts(), cfgOf(2), [Q("a", { question: "x?" })], SRC());
    const run = deepFreeze(base.run);
    const raw = deepFreeze([Q("b", { question: "x?" }), Q("c"), Q("d", { blocking: true }), Q("e", { question: "z" })]);
    const source = deepFreeze(SRC({ attempt: 2 }));
    const n = normalise(run, cfgOf(2), raw, source);
    assert.deepEqual(n.run.queue, ["q1", "q2"]);
    assert.equal(run.ledger[0].sources.length, 1);
    assert.deepEqual(normalise(run, cfgOf(2), raw, source), n);
  });

  test("the facts it does not know come back unchanged", () => {
    const run: RunFacts = { ...facts(), questions: 5, launchHead: "abc", languages: ["nix"], proposal: "/p/q1.md", adjust: "slice", guardian: { generation: 2, sends: 1, consults: 4, lastContextTokens: 10 } };
    const n = normalise(run, cfgOf(), [Q("a")], SRC());
    assert.deepEqual({ ...n.run, ledger: [], queue: [], questions: 0 }, { ...run, ledger: [], queue: [], questions: 0 });
    assert.equal(n.run.questions, 6);
  });
});

// ---- AC14: the normalisation properties (spec §16) ----

/** The questions' base texts: each is written in several whitespace variants, which must all be one question. */
const BASES = ["which format", "Which format", "where does the cache live", "is the id unique"];
const variant = (rng: Rng, base: string): string => rng.pick([base, base.replace(/ /g, "  "), `  ${base}\n`, base.replace(/ /g, "\t"), `\n${base.replace(/ /g, " \n ")}`]);
const IMPL_STEPS = ["implement", "fix"] as const;

interface Model {
  /** qid by `<slice>|<base>` of the queue's entries. */
  byKey: Map<string, string>;
  next: number;
  queue: string[];
  sources: Map<string, LedgerSource[]>;
  /** The qids of every entry, in the order they entered. */
  entered: string[];
}

describe("AC14 normalisation, seeded runs against a model", () => {
  test("300 runs of 1 to 6 batches: ids, blocking rules, merging, bound and warning follow the model", () => {
    const rng = new Rng(0xac14);
    for (let run = 0; run < 300; run++) {
      const queueMax = rng.pick([0, 1, 2, 3, 5, 20]);
      const cfg = cfgOf(queueMax);
      let state = facts();
      const model: Model = { byKey: new Map(), next: 1, queue: [], sources: new Map(), entered: [] };
      const consulted = new Set<string>();
      const issued: string[] = [];
      const calls = rng.int(1, 6);
      for (let call = 0; call < calls; call++) {
        const where = `run ${run} call ${call}`;
        const review = rng.chance(0.4);
        const sliceId = rng.pick(["s1", "s2"]);
        const source: LedgerSource = review
          ? { step: rng.pick(GATE_STEPS), sliceId, attempt: rng.int(1, 3), turn: null, gate: "g1", chunk: rng.int(0, 2) }
          : { step: rng.pick(IMPL_STEPS), sliceId, attempt: rng.int(1, 3), turn: rng.pick(["red", "green", "fix"] as const), gate: null, chunk: null };
        const raw: { q: Question; base: string }[] = Array.from({ length: rng.int(0, 5) }, (_, i) => {
          const base = rng.pick(BASES);
          return { base, q: Q(rng.pick(["a", "b", "c"]) + i, { blocking: rng.chance(0.4), kind: rng.pick(QUESTION_KINDS), question: variant(rng, base) }) };
        });
        // The model: one pass, one decision per question.
        const wantAsked: string[] = [];
        const dropped: string[] = [];
        for (const { q, base } of raw) {
          const blocking = !review && (q.blocking || q.kind === "scope");
          const key = `${sliceId}|${base}`;
          const twin = model.byKey.get(key);
          if (blocking) wantAsked.push(`q${model.next++}`);
          else if (twin !== undefined) {
            const listed = model.sources.get(twin) ?? [];
            if (!listed.some((x) => JSON.stringify(x) === JSON.stringify(source))) listed.push(source);
          }
          else if (model.queue.length >= queueMax) dropped.push(`${q.id} (${sliceId}, attempt ${source.attempt})`);
          else {
            const qid = `q${model.next++}`;
            model.byKey.set(key, qid);
            model.queue.push(qid);
            model.sources.set(qid, [source]);
            model.entered.push(qid);
          }
        }
        const warningsBefore = state.warnings.length;
        const n = normalise(state, cfg, raw.map((r) => r.q), source);
        // ids and the blocking rules
        assert.deepEqual(ids(n), wantAsked, where);
        assert.ok(n.asked.every((a) => a.question.blocking), "asked questions are blocking");
        // queue, ledger, merging
        assert.deepEqual(n.run.queue, model.queue, `queue, ${where}`);
        assert.ok(n.run.queue.length <= queueMax);
        const entries = n.run.ledger.filter((e) => !consulted.has(e.qid));
        assert.deepEqual(entries.map((e) => e.qid), model.entered, where);
        for (const e of entries) {
          assert.deepEqual(e.sources, model.sources.get(e.qid), `sources of ${e.qid}, ${where}`);
          assert.equal(e.question.blocking, false);
          assert.equal(e.route, "queue");
          assert.equal(e.decision, "unassessed");
          assert.equal(e.ruling, null);
        }
        // the one warning
        if (dropped.length === 0) assert.equal(n.run.warnings.length, warningsBefore, where);
        else {
          assert.equal(n.run.warnings.length, warningsBefore + 1, where);
          assert.equal(
            n.run.warnings[warningsBefore],
            `guardian queue full (queueMax ${queueMax}): ${dropped.length} ${dropped.length === 1 ? "question" : "questions"} not queued: ${dropped.join(", ")}`,
          );
        }
        // the consult that follows enters an asked question only at random (the round cap enters none): ids never derive from the ledger
        const known = new Set(state.ledger.map((e) => e.qid));
        const fresh: LedgerEntry[] = n.asked
          .filter(() => rng.chance(0.5))
          .map((a) => ({
            ...queued(a.qid, a.question.id, a.question), question: a.question, route: "guardian", decision: "answered", decidedBy: "guardian",
          }));
        for (const e of fresh) consulted.add(e.qid);
        issued.push(...n.asked.map((a) => a.qid), ...n.run.ledger.filter((e) => !known.has(e.qid)).map((e) => e.qid));
        issued.sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)));
        state = { ...n.run, ledger: [...n.run.ledger, ...fresh] };
        assert.deepEqual(issued, issued.map((_, i) => `q${i + 1}`), `every id ever issued is unique, q1..qn in issue order, ${where}`);
        assert.equal(n.run.questions, issued.length, `the counter, ${where}`);
        assert.equal(new Set(state.ledger.map((e) => e.qid)).size, state.ledger.length, `no id twice in the ledger, ${where}`);
        // the queue consult sometimes takes the queue away
        if (rng.chance(0.2)) {
          state = { ...state, queue: [] };
          model.byKey.clear();
          model.queue = [];
        }
      }
    }
  });
});

// ---- M6.24 review: the marker on a twin whose source is listed already (finding L: the ledger did not change) ----
describe("M6.24 review: a repeated question from the same source leaves the ledger and its path", () => {
  test("the asker repeats its queued question (same source): no new source, ledgerFile kept", () => {
    const one = normalise(facts(), cfgOf(), [Q("a", { question: "x?" })], SRC());
    const two = normalise({ ...one.run, ledgerFile: "/l/ledger.md" }, cfgOf(), [Q("a", { question: "x?" })], SRC());
    assert.deepEqual(two.run.ledger, one.run.ledger);
    assert.equal(two.run.ledgerFile, "/l/ledger.md");
  });
});

// What every phase shares (spec §13, §14.3): the facts' evidence list, the result of a run with
// these facts (kept worktrees, evidence labels) and the agent effect a step builds.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "./support/config-fixture.ts";
import { capWarnings, freshAgent, hasLedger, initialFacts, ledgerUnwritten, resultOf, RESULT_MAX_BYTES, runWorktrees, tipWorktree, WARNINGS_MAX_BYTES, withEvidence } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { RunFacts } from "../src/core/state.ts";
import { firstGeneration, nextGeneration, shouldRotate } from "../src/core/guardian.ts";
import type { GuardianGen } from "../src/core/guardian.ts";
import type { LedgerEntry, RunInput, Status } from "../src/core/types.ts";

const INPUT: RunInput = { task: "t", slug: "s", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const WORKTREES = [
  { id: "alpha", name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "pi-extensible-workflows/r1/slice-alpha" },
  { id: "beta", name: "slice-beta", path: "/runs/r1/slice-beta", branch: "pi-extensible-workflows/r1/slice-beta" },
];
const opened: RunFacts = { ...initialFacts(INPUT, true), worktrees: WORKTREES };

describe("the integration worktree and the order of acceptance (2B-2)", () => {
  const INTEGRATION = { id: "@integration", name: "integration", path: "/runs/r1/integration", branch: "pi-extensible-workflows/r1/integration" };
  const outcome = (id: string) => ({ id, commit: "c".repeat(40), implLines: 1, audited: false, attempts: 1, finalModel: "m", checks: [] });
  const planned = (id: string) => ({ id, goal: id, files: [id], tests: [`t/${id}`], check: "true", estImplLines: 1, covers: ["AC-1"] });
  const plan = { slices: [planned("alpha"), planned("beta")], suiteCheck: null };
  const wave: RunFacts = { ...opened, integration: { worktree: INTEGRATION, commit: "d".repeat(40) } };

  test("a run starts without one, and no wave dispatched", () => {
    assert.equal(initialFacts(INPUT, true).integration, null);
    assert.equal(initialFacts(INPUT, true).waves, 0);
  });

  test("the worktrees of the run end with it, and a run that does not complete lists it", () => {
    assert.deepEqual(runWorktrees(opened), WORKTREES);
    assert.deepEqual(runWorktrees(wave), [...WORKTREES, INTEGRATION]);
    assert.deepEqual(resultOf(wave, "failed", "m").worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "integration"]);
  });

  test("the worktree with all slices is the integration's, else the last accepted slice's, else none", () => {
    assert.equal(tipWorktree(wave), INTEGRATION);
    assert.equal(tipWorktree({ ...opened, slices: [outcome("beta"), outcome("alpha")] })?.id, "alpha");
    assert.equal(tipWorktree(opened), null);
  });

  test("the result lists the slices in plan order, whatever the order of acceptance", () => {
    const run: RunFacts = { ...opened, plan, slices: [outcome("beta"), outcome("alpha")] };
    assert.deepEqual(resultOf(run, "completed", "m").slices.map((s) => s.id), ["alpha", "beta"]);
    assert.deepEqual(resultOf({ ...run, plan: null }, "failed", "m").slices.map((s) => s.id), ["beta", "alpha"]);
  });
});

describe("initialFacts: the v0.2.0 facts of the guardian (spec §5.6, §14.3; M6.16)", () => {
  const facts = initialFacts(INPUT, true);

  test("the ledger, its events and the queue start empty (the ledger never shrinks, the queue holds qids)", () => {
    assert.deepEqual(facts.ledger, []);
    assert.deepEqual(facts.ledgerEvents, []);
    assert.deepEqual(facts.queue, []);
  });

  test("the run's issue counter of question ids starts at 0 (spec §5.6; M6.16 review H1)", () => {
    assert.equal(facts.questions, 0);
  });

  test("the guardian's counters: generation 1, no sends, no consults, no token count (null, not undefined)", () => {
    assert.deepEqual(facts.guardian, { generation: 1, sends: 0, consults: 0, lastContextTokens: null });
    assert.ok(Object.hasOwn(facts.guardian, "lastContextTokens"));
  });

  test("the guardian facts are a GuardianGen: first generation plus consults 0; a rotation keeps `consults`", () => {
    const gen: GuardianGen = facts.guardian;
    assert.deepEqual(gen, { ...firstGeneration(), consults: 0 });
    const busy = { ...facts.guardian, sends: 3, consults: 5, lastContextTokens: 90 };
    assert.deepEqual(nextGeneration(busy), { generation: 2, sends: 0, consults: 5, lastContextTokens: null });
    assert.equal(shouldRotate(facts.guardian, defaultConfig()), null);
  });

  test("no rejected proposal, no proposal files, no languages and no adjust stage yet", () => {
    assert.equal(facts.proposal, null);
    assert.deepEqual(facts.proposals, []);
    assert.deepEqual(facts.languages, []);
    assert.equal(facts.adjust, null);
  });

  test("every field is there with its first value, and the facts are plain JSON data (a copy round-trips)", () => {
    for (const key of ["ledger", "ledgerEvents", "queue", "questions", "guardian", "proposal", "proposals", "languages", "adjust", "ledgerFile", "guardianOn", "flags", "integration", "waves"]) {
      assert.ok(Object.hasOwn(facts, key), key);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(facts)), facts);
  });

  test("two runs share no list or record (a phase's copy never reaches another run's facts)", () => {
    const other = initialFacts(INPUT, true);
    assert.notEqual(other.ledger, facts.ledger);
    assert.notEqual(other.queue, facts.queue);
    assert.notEqual(other.ledgerEvents, facts.ledgerEvents);
    assert.notEqual(other.proposals, facts.proposals);
    assert.notEqual(other.languages, facts.languages);
    assert.notEqual(other.guardian, facts.guardian);
  });

  test("the earlier facts keep their first values", () => {
    assert.equal(facts.launchHead, null);
    assert.equal(facts.design, null);
    assert.deepEqual(facts.warnings, []);
    assert.deepEqual(facts.slices, []);
    assert.equal(facts.baseline, null);
  });
});

describe("withEvidence: the evidence list is the archive's source", () => {
  test("it appends {label, content} in order and leaves the facts it was given alone", () => {
    const a = withEvidence(initialFacts(INPUT, true), "design", "{}");
    const b = withEvidence(a, "overview", "# o\n");
    assert.deepEqual(initialFacts(INPUT, true).evidence, []);
    assert.deepEqual(a.evidence, [{ label: "design", content: "{}" }]);
    assert.deepEqual(b.evidence, [{ label: "design", content: "{}" }, { label: "overview", content: "# o\n" }]);
  });

  test("the result lists the labels, in order", () => {
    const run = withEvidence(withEvidence(initialFacts(INPUT, true), "design", "{}"), "plan", "# Plan");
    assert.deepEqual(resultOf(run, "failed", "x").evidence, ["design", "plan"]);
  });
});

describe("resultOf: the worktrees the run leaves in place (spec §9, §14.3, §15)", () => {
  for (const status of ["failed", "rejected", "plan_rejected", "human_stop"] as const satisfies readonly Status[]) {
    test(`${status}: every opened worktree, as {name, path, branch}`, () => {
      assert.deepEqual(resultOf(opened, status, "m").worktrees, [
        { name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "pi-extensible-workflows/r1/slice-alpha" },
        { name: "slice-beta", path: "/runs/r1/slice-beta", branch: "pi-extensible-workflows/r1/slice-beta" },
      ]);
    });
  }

  test("none opened: an empty list", () => {
    assert.deepEqual(resultOf(initialFacts(INPUT, true), "failed", "m").worktrees, []);
  });

  test("completed: an empty list for now (finalize decides what it keeps)", () => {
    assert.deepEqual(resultOf(opened, "completed", "m").worktrees, []);
  });

  test("the list is a copy: the facts' records are not the result's", () => {
    const result = resultOf(opened, "failed", "m");
    assert.notEqual(result.worktrees[0], WORKTREES[0]);
    assert.deepEqual(Object.keys(result.worktrees[0]).sort(), ["branch", "name", "path"]);
  });
});

describe("resultOf (v0.2.0, spec §5.6, §11, §14.3; M6.24): ledger, proposal, shifts", () => {
  const q = (qid: string, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
    qid, ref: qid, sources: [{ step: "implement", sliceId: "alpha", attempt: 0, turn: "red", gate: null, chunk: null }],
    question: { id: qid, blocking: true, kind: "gap", question: `What about ${qid}?`, evidence: "", proposedDefault: "" },
    ruling: null, shift: null, route: "guardian", decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
    ...over,
  });
  const entries = [
    q("q1", { shift: 1, decision: "answered", decidedBy: "guardian" }),
    q("q2", { shift: 3, route: "owner", decision: "approved", decidedBy: "owner" }),
    q("q3", { route: "queue", question: { id: "q3", blocking: false, kind: "gap", question: "?", evidence: "", proposedDefault: "" } }),
    q("q4", { shift: 2, route: "queue", decision: "backlog", decidedBy: "guardian", question: { id: "q4", blocking: false, kind: "gap", question: "?", evidence: "", proposedDefault: "" } }),
  ];

  test("a fresh run: no ledger file, no proposal, the counts all 0 with the guardian on, null with it off", () => {
    const on = resultOf(initialFacts(INPUT, true), "failed", "m");
    assert.equal(on.ledger, null);
    assert.equal(on.proposal, null);
    assert.deepEqual(on.shifts, { questions: 0, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 0 });
    assert.equal(resultOf(initialFacts(INPUT, false), "failed", "m").shifts, null);
    assert.equal(initialFacts(INPUT, true).ledgerFile, null);
    assert.deepEqual(initialFacts(INPUT, true).flags, []);
  });

  test("ledger: the path the last write answered (ledgerFile), else null; proposal: run.proposal", () => {
    const run: RunFacts = { ...initialFacts(INPUT, true), ledger: entries, ledgerFile: "/l/ledger.md", proposal: "/l/proposals/q2.md" };
    assert.equal(resultOf(run, "human_stop", "m").ledger, "/l/ledger.md");
    assert.equal(resultOf(run, "human_stop", "m").proposal, "/l/proposals/q2.md");
    assert.equal(resultOf({ ...run, ledgerFile: null }, "human_stop", "m").ledger, null);
  });

  test("shifts count the ledger: questions, blocking, S1/S2/S3, owner-decided, backlog (backlog and unassessed); consults the run's", () => {
    const run: RunFacts = { ...initialFacts(INPUT, true), ledger: entries, guardian: { generation: 2, sends: 1, consults: 4, lastContextTokens: null } };
    assert.deepEqual(resultOf(run, "completed", "m").shifts, {
      questions: 4, blocking: 2, consults: 4, s1: 1, s2: 1, s3: 1, owner: 1, adjustment: null, backlog: 2,
    });
    assert.equal(resultOf({ ...run, guardianOn: false }, "completed", "m").shifts, null);
  });

  test("shifts.adjustment: the adjustment slice's id (the plan's last slice) once one was opened (run.adjust set), else null", () => {
    const plan = { slices: ["alpha", "adj"].map((id) => ({ id, goal: "g", files: [`src/${id}.ts`], tests: [], check: "c", estImplLines: 1, covers: ["AC-1"] })), suiteCheck: null };
    const run: RunFacts = { ...initialFacts(INPUT, true), plan };
    assert.equal(resultOf(run, "completed", "m").shifts?.adjustment, null);
    assert.equal(resultOf({ ...run, adjust: "slice" }, "human_stop", "m").shifts?.adjustment, "adj");
    assert.equal(resultOf({ ...run, adjust: "assess" }, "completed", "m").shifts?.adjustment, "adj");
  });

  test("the result is strict JSON with every key (no undefined)", () => {
    const r = resultOf({ ...initialFacts(INPUT, true), ledger: entries }, "failed", "m");
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
    for (const k of ["ledger", "proposal", "shifts"]) assert.ok(Object.hasOwn(r, k), k);
  });
});

describe("ledgerUnwritten (spec §5.6 M7): a kept question whose ledger the last write does not hold", () => {
  const one: LedgerEntry = {
    qid: "q1", ref: "a", sources: [{ step: "implement", sliceId: "alpha", attempt: 0, turn: "red", gate: null, chunk: null }],
    question: { id: "a", blocking: false, kind: "gap", question: "?", evidence: "", proposedDefault: "" },
    ruling: null, shift: null, route: "queue", decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
  };
  test("no entry: never; an entry and no file: yes; an entry and a file: no", () => {
    assert.equal(ledgerUnwritten(initialFacts(INPUT, true)), false);
    assert.equal(ledgerUnwritten({ ...initialFacts(INPUT, true), ledger: [one] }), true);
    assert.equal(ledgerUnwritten({ ...initialFacts(INPUT, true), ledger: [one], ledgerFile: "/l/ledger.md" }), false);
  });
});

describe("CT-12 and AC-15: score, tierQuestion and hasLedger", () => {
  const ask = { event: "tier_question", recommended: "critical", previous: "standard", direction: "raise", approved: true } as const;
  const one: LedgerEntry = {
    qid: "q1", ref: "a", sources: [{ step: "implement", sliceId: "alpha", attempt: 0, turn: "red", gate: null, chunk: null }],
    question: { id: "a", blocking: false, kind: "gap", question: "?", evidence: "", proposedDefault: "" },
    ruling: null, shift: null, route: "queue", decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
  };
  test("initialFacts: score and tierQuestion are null", () => {
    const f = initialFacts(INPUT, true);
    assert.equal(f.score, null);
    assert.equal(f.tierQuestion, null);
  });
  test("hasLedger: entries, or a tier_question event; a rotation alone is not", () => {
    const base = initialFacts(INPUT, true);
    assert.equal(hasLedger(base), false);
    assert.equal(hasLedger({ ...base, ledger: [one] }), true);
    assert.equal(hasLedger({ ...base, ledgerEvents: [ask] }), true);
    assert.equal(hasLedger({ ...base, ledgerEvents: [{ event: "rotation", consult: 1, generation: 2, reason: "sends" }] }), false);
  });
  test("ledgerUnwritten: a tier question alone is unwritten until the file is set", () => {
    const base = { ...initialFacts(INPUT, true), ledgerEvents: [ask] };
    assert.equal(ledgerUnwritten(base), true);
    assert.equal(ledgerUnwritten({ ...base, ledgerFile: "/l/ledger.md" }), false);
  });
});

describe("freshAgent: a step's agent effect in a fresh session outside every scope", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.models.planReview = { low: "pr-low", standard: "pr-std", critical: "pr-crit" };

  test("label <step>:-:<attempt>, the role's alias at the tier, the step's schema and retries", () => {
    assert.deepEqual(freshAgent(cfg, "planReview", "plan_review", "critical", 2, "the prompt", ["rust", "nix"]), {
      kind: "agent", label: "plan_review:-:2", step: "plan_review", model: "pr-crit", prompt: "the prompt",
      schema: "review", worktree: null, session: null, retries: 0, guides: ["rust", "nix"],
    });
    const brief = freshAgent(cfg, "brief", "brief", "standard", 0, "p", []);
    assert.equal(brief.kind === "agent" && brief.label, "brief:-:0");
    assert.equal(brief.kind === "agent" && brief.retries, 1);
  });

  test("the guides are the caller's names, copied: the effect keeps its own array", () => {
    const names = ["rust"];
    const e = freshAgent(cfg, "brief", "brief", "standard", 0, "p", names);
    names.push("nix");
    assert.deepEqual(e.kind === "agent" && e.guides, ["rust"]);
  });

  test("a role the config has no model for is a broken config: a RangeError naming the role", () => {
    const broken = defaultConfig();
    delete broken.workflows.hybrid.models.planReview;
    assert.throws(() => freshAgent(broken, "planReview", "plan_review", "standard", 0, "p", []), (e: unknown) => e instanceof RangeError && /role planReview/.test(e.message));
  });
});

describe("capWarnings (spec §11, §14.3; M6.24 review M1): the warnings within WARNINGS_MAX_BYTES, in order, one last line for the rest", () => {
  const jsonBytes = (ws: readonly string[]): number => utf8Bytes(JSON.stringify(ws));
  const KB = (c: string): string => c.repeat(1000);
  const numbered = (n: number): string[] => Array.from({ length: n }, (_, i) => `${i}`.padEnd(1000, "w"));

  test("the limits: 8 KiB of warnings in a result of 96 KiB", () => {
    assert.equal(WARNINGS_MAX_BYTES, 8192);
    assert.equal(RESULT_MAX_BYTES, 98304);
  });
  test("warnings that fit are kept as they are: none, a few, and a list that fills the budget exactly", () => {
    assert.deepEqual(capWarnings([]), []);
    assert.deepEqual(capWarnings(["a", "b"]), ["a", "b"]);
    const fill = [KB("a"), KB("b"), KB("c"), KB("d"), KB("e"), KB("f"), KB("g"), KB("h")]; // 8 × 1003 + 2 = 8026
    assert.deepEqual(capWarnings(fill), fill);
    // every item costs its JSON bytes and a comma, the brackets 2: the last item fills the budget to the byte
    const exact = [...fill.slice(0, 7), "x".repeat(WARNINGS_MAX_BYTES - 2 - 7 * 1003 - 3)];
    assert.equal(2 + exact.reduce((n, w) => n + utf8Bytes(JSON.stringify(w)) + 1, 0), WARNINGS_MAX_BYTES);
    assert.deepEqual(capWarnings(exact), exact);
  });
  test("a list over the budget keeps the warnings that fit, in order, then `… <n> more warnings not shown` (n counted, the list within the limit)", () => {
    const all = numbered(12);
    const kept = capWarnings(all);
    assert.deepEqual(kept.slice(0, -1), all.slice(0, kept.length - 1));
    assert.equal(kept.at(-1), `… ${all.length - (kept.length - 1)} more warnings not shown`);
    assert.equal(kept.length - 1, 8, "eight of 1003 bytes fit beside the last line's reserve");
    assert.ok(jsonBytes(kept) <= WARNINGS_MAX_BYTES, `${jsonBytes(kept)}`);
  });
  test("one warning too many: `… 1 more warning not shown` (the singular)", () => {
    const nine = numbered(9);
    assert.deepEqual(capWarnings(nine), [...nine.slice(0, 8), "… 1 more warning not shown"]);
    assert.equal(capWarnings([...nine, "z"]).at(-1), "… 2 more warnings not shown");
  });
  test("the bytes are the JSON's: control characters and quotes cost their escapes", () => {
    const ctrl = "\u0001".repeat(1000); // 6 bytes each once serialised
    const kept = capWarnings([ctrl, ctrl, ctrl]);
    assert.deepEqual(kept, [ctrl, "… 2 more warnings not shown"]);
    assert.ok(jsonBytes(kept) <= WARNINGS_MAX_BYTES, `${jsonBytes(kept)}`);
    const quotes = capWarnings(Array.from({ length: 6 }, () => '"'.repeat(1000)));
    assert.ok(jsonBytes(quotes) <= WARNINGS_MAX_BYTES, `${jsonBytes(quotes)}`);
  });
  test("a first warning that alone passes the limit is not shown: the list is the last line alone", () => {
    assert.deepEqual(capWarnings(["x".repeat(20000), "small"]), ["… 2 more warnings not shown"]);
  });
  test("multi-byte text: the last line's count is a number of warnings, not of bytes", () => {
    const four = "\u{1F600}".repeat(256); // 1024 bytes, 4 each
    const kept = capWarnings(Array.from({ length: 20 }, () => four));
    assert.equal(kept.at(-1), `… ${20 - (kept.length - 1)} more warnings not shown`);
    assert.ok(jsonBytes(kept) <= WARNINGS_MAX_BYTES);
  });
  test("resultOf caps the run's warnings (every path builds its result with it); the run keeps them all", () => {
    const run: RunFacts = { ...initialFacts(INPUT, true), warnings: numbered(30) };
    const r = resultOf(run, "failed", "m");
    assert.ok(jsonBytes(r.warnings) <= WARNINGS_MAX_BYTES);
    assert.ok(r.warnings.at(-1)?.startsWith("… ") && r.warnings.at(-1)?.endsWith(" more warnings not shown"), String(r.warnings.at(-1)));
    assert.equal(run.warnings.length, 30);
    assert.deepEqual(resultOf({ ...run, warnings: ["a"] }, "failed", "m").warnings, ["a"]);
  });
});

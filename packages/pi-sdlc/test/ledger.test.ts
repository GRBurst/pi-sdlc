// The decision ledger (plan M6.12; spec §5.6 Ledger and Decisions in force, §11, §14.3; GD §7): digest lines, the seed digest,
// the decisions in force, ledger.json / ledger.md, the shift counts and the drift rate.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { digestLine, driftRate, inForce, ledgerJson, ledgerMarkdown, seedDigest, shiftCounts } from "../src/core/ledger.ts";
import { cell, inline, utf8Bytes } from "../src/core/text.ts";
import type { LedgerDecision, LedgerEntry, LedgerEvent, Question, Ruling } from "../src/core/types.ts";

const question = (over: Partial<Question> = {}): Question => ({
  id: "w1", blocking: true, kind: "gap", question: "Which unit?", evidence: "", proposedDefault: "seconds", ...over,
});
const ruling = (id: string, over: Partial<Ruling> = {}): Ruling => ({
  id, shiftTier: 1,
  flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "fine", escalate: false,
  escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "", ...over,
});
const entry = (n: number, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  qid: `q${n}`, ref: "w1",
  sources: [{ step: "implement", sliceId: "s1", attempt: 1, turn: "green", gate: null, chunk: null }],
  question: question(), ruling: ruling(`q${n}`), shift: 1, route: "guardian", decision: "answered", decidedBy: "guardian",
  scopeDelta: [], consult: n, generation: 1, ...over,
});
const shifted = (n: number, tier: 2 | 3, over: Partial<LedgerEntry> = {}): LedgerEntry =>
  entry(n, { shift: tier, ruling: ruling(`q${n}`, { shiftTier: tier }), ...over });
const unassessed = (n: number): LedgerEntry =>
  entry(n, { ruling: null, shift: null, route: "queue", decision: "unassessed", decidedBy: "machine", consult: null, generation: null });

/** mulberry32. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const DECISIONS: LedgerDecision[] = ["answered", "approved", "rejected", "adjustment", "backlog", "moot", "as_built"];
const WORDS = ["alpha", "é", "€€", "😀", "x", "a longer decision text here", "|", "`"];
function randomLedger(seed: number): LedgerEntry[] {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const n = Math.floor(r() * 14);
  return Array.from({ length: n }, (_, i) => {
    if (r() < 0.15) return unassessed(i + 1);
    const tier = pick([1, 2, 3] as const);
    return entry(i + 1, {
      shift: tier, decision: pick(DECISIONS), route: pick(["guardian", "owner"] as const),
      decidedBy: pick(["guardian", "owner", "machine"] as const),
      sources: [{ step: "implement", sliceId: pick(["s1", "s2", "s3"]), attempt: 1, turn: "green", gate: null, chunk: null }],
      ruling: ruling(`q${i + 1}`, { shiftTier: tier, baseline: pick(WORDS).repeat(1 + Math.floor(r() * 4)), decision: pick(WORDS).repeat(1 + Math.floor(r() * 6)) }),
    });
  });
}
const SEEDS = Array.from({ length: 200 }, (_, i) => i + 1);
const bytesOf = (lines: readonly string[]): number => lines.reduce((s, l) => s + utf8Bytes(l) + 1, 0);

describe("digestLine", () => {
  test("`q<n> S<s> <route> <decision>: <baseline> → <decision text>`", () => {
    assert.equal(digestLine(entry(3)), "q3 S1 guardian answered: ms → seconds");
    assert.equal(digestLine(shifted(4, 2, { route: "owner", decision: "approved", ruling: ruling("q4", { baseline: "REST", decision: "gRPC" }) })), "q4 S2 owner approved: REST → gRPC");
  });
  test("one line whatever the texts hold", () => {
    const l = digestLine(entry(1, { ruling: ruling("q1", { baseline: "a\nb\r\nc\u2028d", decision: "e\tf\u0000g" }) }));
    assert.ok(!/[\n\r\u2028\u2029\u0000]/.test(l));
    assert.equal(l, "q1 S1 guardian answered: a b c d → e f g");
  });
  test("an unassessed entry (no ruling, no shift) is a line too: S-, the question as its baseline, no decision text", () => {
    assert.equal(digestLine(unassessed(5)), "q5 S- queue unassessed: Which unit? → -");
  });
});

describe("seedDigest", () => {
  test("every entry, in order, when the cap allows", () => {
    const l = [entry(1), shifted(2, 2), entry(3)];
    assert.deepEqual(seedDigest(l, 100000), l.map(digestLine));
  });
  test("cuts oldest-first; the newest line stays", () => {
    const l = [entry(1), entry(2), entry(3)];
    const lines = l.map(digestLine);
    const cap = bytesOf(lines.slice(1)); // exactly the two newest
    assert.deepEqual(seedDigest(l, cap), lines.slice(1));
    assert.deepEqual(seedDigest(l, cap - 1), lines.slice(2));
  });
  test("a line is never cut in two: a cap below the newest line gives []; an empty ledger gives []; bytes 0 gives []", () => {
    assert.deepEqual(seedDigest([entry(1)], 3), []);
    assert.deepEqual(seedDigest([], 1024), []);
    assert.deepEqual(seedDigest([entry(1)], 0), []);
  });
  test("property: the cap holds in utf8Bytes (a newline per line), the kept lines are the newest suffix and no older line would still fit", () => {
    for (const seed of SEEDS) {
      const l = randomLedger(seed);
      const all = l.map(digestLine);
      const cap = Math.floor(prng(seed * 7)() * 600);
      const out = seedDigest(l, cap);
      assert.ok(bytesOf(out) <= cap, `seed ${seed}`);
      assert.deepEqual(out, all.slice(all.length - out.length), `seed ${seed}: newest suffix`);
      if (out.length < all.length) assert.ok(bytesOf(out) + utf8Bytes(all[all.length - out.length - 1] as string) + 1 > cap, `seed ${seed}: maximal`);
    }
  });
});

describe("inForce", () => {
  const MARK = (n: number): string => `… ${n} earlier decisions in ledger.md`;
  test("bytes 0 is off: []", () => {
    assert.deepEqual(inForce([shifted(1, 2)], "s1", 0), []);
  });
  test("applied shift ≥ 2 entries of the whole run plus the slice's S1 answers, newest last", () => {
    const l = [
      entry(1, { sources: [{ step: "implement", sliceId: "s2", attempt: 1, turn: "red", gate: null, chunk: null }] }), // other slice's S1: out
      shifted(2, 2, { sources: [{ step: "implement", sliceId: "s2", attempt: 1, turn: "red", gate: null, chunk: null }] }), // run-wide: in
      entry(3), // this slice's S1: in
      shifted(4, 3, { decision: "approved", route: "owner", decidedBy: "owner" }),
    ];
    assert.deepEqual(inForce(l, "s1", 100000), [digestLine(l[1] as LedgerEntry), digestLine(l[2] as LedgerEntry), digestLine(l[3] as LedgerEntry)]);
  });
  test("decisions that did not apply are out: rejected, backlog, moot, as_built, unassessed; a slice's S1 that is not an answer is out too", () => {
    const l = [
      shifted(1, 2, { decision: "rejected", route: "owner", decidedBy: "owner" }), shifted(2, 2, { decision: "backlog", route: "queue" }),
      shifted(3, 3, { decision: "moot", route: "queue" }), shifted(4, 2, { decision: "as_built", route: "queue" }),
      unassessed(5), entry(6, { decision: "backlog", route: "queue" }),
    ];
    assert.deepEqual(inForce(l, "s1", 100000), []);
  });
  test("adjustment counts as applied; a merged duplicate counts for every slice that asked", () => {
    const l = [
      shifted(1, 2, { decision: "adjustment", route: "queue" }),
      entry(2, { sources: [
        { step: "implement", sliceId: "s2", attempt: 1, turn: "red", gate: null, chunk: null },
        { step: "fix", sliceId: "s1", attempt: 2, turn: "fix", gate: null, chunk: null }] }),
    ];
    assert.equal(inForce(l, "s1", 100000).length, 2);
    assert.equal(inForce(l, "s2", 100000).length, 2);
    assert.equal(inForce(l, "s9", 100000).length, 1);
  });
  test("cut oldest-first with `… <n> earlier decisions in ledger.md` first", () => {
    const l = [shifted(1, 2), shifted(2, 2), shifted(3, 2), shifted(4, 2)];
    const lines = l.map(digestLine);
    const cap = bytesOf([MARK(2), lines[2] as string, lines[3] as string]);
    assert.deepEqual(inForce(l, "s1", cap), [MARK(2), lines[2], lines[3]]);
    assert.deepEqual(inForce(l, "s1", cap - 1), [MARK(3), lines[3]]);
  });
  test("only the marker fits: [marker]", () => {
    const l = [shifted(1, 2), shifted(2, 2), shifted(3, 2)];
    assert.deepEqual(inForce(l, "s1", bytesOf([MARK(3)])), [MARK(3)]);
  });
  test("a cap that holds not even the marker gives []; no cut, no marker", () => {
    const l = [shifted(1, 2)];
    assert.deepEqual(inForce(l, "s1", 5), []);
    assert.deepEqual(inForce(l, "s1", 100000), [digestLine(l[0] as LedgerEntry)]);
  });
  test("property: the cap holds, the kept lines are the newest of the applied ones and the marker counts exactly the rest", () => {
    for (const seed of SEEDS) {
      const l = randomLedger(seed);
      const applied = l.filter((e) =>
        ["answered", "approved", "adjustment"].includes(e.decision) &&
        ((e.shift !== null && e.shift >= 2) || (e.shift === 1 && e.decision === "answered" && e.sources.some((s) => s.sliceId === "s1"))));
      const all = applied.map(digestLine);
      const cap = Math.floor(prng(seed * 13)() * 700);
      const out = inForce(l, "s1", cap);
      assert.ok(bytesOf(out) <= cap, `seed ${seed}`);
      const kept = out[0]?.startsWith("… ") ? out.slice(1) : out;
      assert.deepEqual(kept, all.slice(all.length - kept.length), `seed ${seed}: newest suffix`);
      if (kept.length < all.length && out.length > 0) assert.equal(out[0], MARK(all.length - kept.length), `seed ${seed}: marker`);
      if (kept.length === all.length) assert.ok(!out[0]?.startsWith("… "), `seed ${seed}: no marker without a cut`);
    }
  });
});

describe("ledgerJson", () => {
  test("{entries, events}: parses back to the same entries (sources[] included) and events", () => {
    const events: LedgerEvent[] = [
      { event: "rotation", consult: 2, generation: 2, reason: "sends" },
      { event: "guardian_failed", consult: 3, code: "ruling_decode", message: "bad ids" },
    ];
    const merged = entry(1, { sources: [
      { step: "implement", sliceId: "s1", attempt: 1, turn: "green", gate: null, chunk: null },
      { step: "pre_review", sliceId: "s2", attempt: 1, turn: null, gate: "pre_review", chunk: 2 }] });
    const text = ledgerJson([merged, unassessed(2)], events);
    assert.ok(text.endsWith("\n"));
    const parsed = JSON.parse(text);
    assert.deepEqual(Object.keys(parsed), ["entries", "events"]);
    assert.deepEqual(parsed, { entries: [merged, unassessed(2)], events });
  });
  test("two-space indent", () => {
    assert.ok(ledgerJson([], []).startsWith('{\n  "entries": []'));
  });
  test("an empty ledger is {entries: [], events: []}", () => {
    assert.deepEqual(JSON.parse(ledgerJson([], [])), { entries: [], events: [] });
  });
});

describe("ledgerMarkdown", () => {
  test("an empty ledger says so", () => {
    assert.match(ledgerMarkdown([], []), /No worker questions were asked\./);
  });
  test("a queued entry shows route `queue` and decision `unassessed` (M7)", () => {
    const md = ledgerMarkdown([unassessed(7)], []);
    const row = md.split("\n").find((l) => l.startsWith("| q7 "));
    assert.ok(row, md);
    assert.match(row, /\| queue \| unassessed \|/);
  });
  test("one row per entry with the asker slices, the shift, baseline and shipped text; events are listed with their consult", () => {
    const md = ledgerMarkdown([shifted(1, 2, { ruling: ruling("q1", { baseline: "REST", decision: "gRPC" }), scopeDelta: [{ path: "src/a.ts", role: "file" }] })], [
      { event: "rotation", consult: 2, generation: 2, reason: "tokens" },
      { event: "guardian_failed", consult: 3, code: "ruling_decode", message: "bad\nids" },
    ]);
    const row = md.split("\n").find((l) => l.startsWith("| q1 ")) as string;
    for (const part of ["s1", "S2", "guardian", "answered", "REST", "gRPC", "src/a.ts"]) assert.ok(row.includes(part), `${part} in ${row}`);
    assert.ok(md.split("\n").some((l) => l.includes("consult 2") && l.includes("rotation") && l.includes("generation 2") && l.includes("tokens")));
    assert.ok(md.split("\n").some((l) => l.includes("consult 3") && l.includes("ruling_decode") && l.includes("bad ids")));
  });
  test("escaped as report.ts: pipes and backslashes in a cell, newlines and control characters gone; every table row has the header's cells", () => {
    const evil = entry(1, {
      question: question({ question: "a|b\\\nc\u202ed" }),
      ruling: ruling("q1", { baseline: "x|y\\", decision: "`z`\n# not a heading" }),
    });
    const md = ledgerMarkdown([evil], [{ event: "guardian_failed", consult: 1, code: "c`d", message: "m\n## injected" }]);
    assert.ok(!md.includes("\u202e"));
    assert.ok(!md.split("\n").some((l) => l.startsWith("## injected") || l.startsWith("# not a heading")));
    const unescapedPipes = (l: string): number => l.replace(/\\\\/g, "").replace(/\\\|/g, "").split("|").length - 1;
    const table = md.split("\n").filter((l) => l.startsWith("|"));
    const widths = new Set(table.map(unescapedPipes));
    assert.equal(widths.size, 1, table.join("\n"));
  });
  test("model text in a row and in an event is escaped: no link, bold or html shows", () => {
    const text = "see [the docs](http://x) **now** <b>x</b>";
    const md = ledgerMarkdown([entry(1, { question: question({ question: text }) })], [{ event: "guardian_failed", consult: 1, code: "c", message: text }]);
    const row = md.split("\n").find((l) => l.startsWith("| q1 ")) as string;
    assert.ok(row.includes(cell(text)), row);
    const failed = md.split("\n").find((l) => l.includes("guardian failed")) as string;
    assert.ok(failed.endsWith(`: ${inline(text)}`), failed);
    assert.ok(!md.includes("**now**") && !/(?<!\\)<b>/.test(md), md);
  });
  test("a backslash before a pipe is doubled, so the pipe stays escaped", () => {
    const md = ledgerMarkdown([entry(1, { question: question({ question: "a\\|b" }) })], []);
    const row = md.split("\n").find((l) => l.startsWith("| q1 ")) as string;
    assert.ok(row.includes("a\\\\\\|b"), row);
    const header = md.split("\n").find((l) => l.startsWith("| q |")) as string;
    const cnt = (l: string): number => l.replace(/\\\\/g, "").replace(/\\\|/g, "").split("|").length - 1;
    assert.equal(cnt(row), cnt(header));
  });
  test("failure-event codes are fenced longer than any backtick run inside, padded when at an edge", () => {
    const ev = (c: string): string => ledgerMarkdown([], [{ event: "guardian_failed", consult: 1, code: c, message: "m" }]);
    assert.ok(ev("c`d").includes("guardian failed ``c`d``: m"));
    assert.ok(ev("`x").includes("guardian failed `` `x ``: m"));
    assert.ok(ev("x`").includes("guardian failed `` x` ``: m"));
    assert.ok(ev("plain").includes("guardian failed `plain`: m"));
  });
  test("golden: one full row and the events, with the asker, scope, `S-`, `none` and the final newline", () => {
    const a = entry(1, {
      sources: [
        { step: "implement", sliceId: "s1", attempt: 2, turn: "green", gate: null, chunk: null },
        { step: "fix", sliceId: "s2", attempt: 1, turn: "fix", gate: null, chunk: null }],
      scopeDelta: [{ path: "src/a.ts", role: "file" }, { path: "t/b.ts", role: "test" }],
    });
    const head = "# Decision ledger\n\n| q | asked by | kind | question | S | route | decision | decided by | baseline | shipped | scope |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n";
    assert.equal(
      ledgerMarkdown([a, unassessed(2)], []),
      `${head}| q1 | s1:implement#2, s2:fix#1 | gap | Which unit? | S1 | guardian | answered | guardian | ms | seconds | file src/a.ts, test t/b.ts |\n` +
        "| q2 | s1:implement#1 | gap | Which unit? | - | queue | unassessed | machine | - | - |  |\n\n## Events\n\nnone\n",
    );
  });
  test("property: one table row per entry, in ledger order", () => {
    for (const seed of SEEDS) {
      const l = randomLedger(seed);
      const md = ledgerMarkdown(l, []);
      const rows = md.split("\n").filter((x) => /^\| q\d+ /.test(x)).map((x) => x.split(" ")[1]);
      assert.deepEqual(rows, l.map((e) => e.qid), `seed ${seed}`);
    }
  });
});

describe("AC-16: the tier_question event", () => {
  const raise: LedgerEvent = { event: "tier_question", recommended: "critical", previous: "standard", direction: "raise", approved: true };
  const lower: LedgerEvent = { event: "tier_question", recommended: "standard", previous: "critical", direction: "lower", approved: false };
  test("ledger.md lists it under Events, approved and rejected", () => {
    const md = ledgerMarkdown([], [raise, lower]).split("\n");
    assert.ok(md.includes("- tier question: recommended critical (raise from standard): approved, the run continued at critical"), md.join("\n"));
    assert.ok(md.includes("- tier question: recommended standard (lower from critical): rejected, the run continued at critical"), md.join("\n"));
  });
  test("with no entries the table area reads `No worker questions were asked.`", () => {
    assert.ok(ledgerMarkdown([], [raise]).split("\n").includes("No worker questions were asked."));
  });
  test("ledger.json carries the event verbatim in `events`", () => {
    assert.deepEqual(JSON.parse(ledgerJson([], [raise])), { entries: [], events: [raise] });
  });
});

describe("shiftCounts", () => {
  test("questions, blocking, tiers, owner and backlog; consults and the adjustment slice are the caller's", () => {
    const l = [
      entry(1), entry(2, { question: question({ blocking: false }) }), shifted(3, 2), shifted(4, 3, { route: "owner", decidedBy: "owner", decision: "approved" }),
      shifted(5, 2, { decision: "backlog", route: "queue" }), unassessed(6),
    ];
    assert.deepEqual(shiftCounts(l, { consults: 4, adjustment: "adj" }), {
      questions: 6, blocking: 5, consults: 4, s1: 2, s2: 2, s3: 1, owner: 1, adjustment: "adj", backlog: 2,
    });
  });
  test("owner counts who decided (`decidedBy`), not the route", () => {
    const l = [shifted(1, 3, { route: "owner", decidedBy: "machine", decision: "backlog" }), shifted(5, 3, { route: "owner", decidedBy: "machine", decision: "backlog" }), shifted(2, 3, { route: "guardian", decidedBy: "owner", decision: "approved" })];
    assert.equal(shiftCounts(l, { consults: 0, adjustment: null }).owner, 1);
  });
  test("an empty ledger counts zero", () => {
    assert.deepEqual(shiftCounts([], { consults: 0, adjustment: null }), {
      questions: 0, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 0,
    });
  });
  test("property: s1 + s2 + s3 + entries without a shift = questions; every count ≤ questions", () => {
    for (const seed of SEEDS) {
      const l = randomLedger(seed);
      const c = shiftCounts(l, { consults: 0, adjustment: null });
      assert.equal(c.s1 + c.s2 + c.s3 + l.filter((e) => e.shift === null).length, c.questions, `seed ${seed}`);
      assert.equal(c.questions, l.length);
      for (const k of ["blocking", "owner", "backlog"] as const) assert.ok(c[k] <= c.questions, `seed ${seed} ${k}`);
    }
  });
});

describe("driftRate", () => {
  test("shifts = entries with shift ≥ 2 and decision answered, approved or adjustment; shifts / accepted, two decimals", () => {
    const l = [
      shifted(1, 2), shifted(2, 3, { decision: "approved" }), shifted(3, 2, { decision: "adjustment" }), // 3 shifts
      shifted(4, 2, { decision: "rejected" }), shifted(5, 2, { decision: "backlog" }), shifted(6, 3, { decision: "moot" }), shifted(7, 2, { decision: "as_built" }),
      entry(8), unassessed(9),
    ];
    assert.equal(driftRate(l, 3), "1.00");
    assert.equal(driftRate(l, 4), "0.75");
    assert.equal(driftRate(l, 7), "0.43");
    assert.equal(driftRate(l, 9), "0.33");
  });
  test("rounds half-up in decimal, not in binary", () => {
    const n = (k: number): LedgerEntry[] => Array.from({ length: k }, (_, i) => shifted(i + 1, 2));
    assert.equal(driftRate(n(3), 40), "0.08");
    assert.equal(driftRate(n(1), 8), "0.13");
    assert.equal(driftRate(n(1), 3), "0.33");
    assert.equal(driftRate(n(2), 3), "0.67");
    assert.equal(driftRate(n(5), 2), "2.50");
    assert.equal(driftRate(n(3), 0), "0.00");
  });
  test("no shifts or no accepted slice is 0.00 (never NaN or Infinity)", () => {
    assert.equal(driftRate([], 5), "0.00");
    assert.equal(driftRate([shifted(1, 2)], 0), "0.00");
  });
  test("property: matches shifts / accepted rounded to two decimals", () => {
    for (const seed of SEEDS) {
      const l = randomLedger(seed);
      const accepted = 1 + Math.floor(prng(seed)() * 9);
      const shifts = l.filter((e) => e.shift !== null && e.shift >= 2 && ["answered", "approved", "adjustment"].includes(e.decision)).length;
      assert.equal(driftRate(l, accepted), (shifts / accepted).toFixed(2), `seed ${seed}`);
    }
  });
});

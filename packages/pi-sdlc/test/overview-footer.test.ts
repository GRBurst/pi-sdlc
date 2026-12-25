// The decision footer (slice footer-core): `overviewFooter(text, path)` builds the short footer the entry renderer appends
// under a tall `sdlc-overview` entry — the title, what is being decided, and `Full text: <path>` — fence-aware (tidyBrief's
// CommonMark rules), kinded by `basename(path)`, capped to `FOOTER_BLOCK_MAX` lines per block and `FOOTER_LINE_MAX` code
// points per line. The fixtures are `proposalMarkdown` and `adjustProposal`, so a renamed heading in proposal.ts breaks a
// test instead of silently dropping a piece.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FOOTER_BLOCK_MAX, FOOTER_LINE_MAX, overviewFooter } from "../src/core/overview-footer.ts";
import { adjustProposal, proposalMarkdown } from "../src/core/proposal.ts";
import type { AdjustItem, ProposalInput } from "../src/core/proposal.ts";
import { LINE_END, inline, oneLine, span } from "../src/core/text.ts";
import type { Question, Ruling, Slice } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const slice: Slice = { id: "s1", goal: "Parse the flag", files: ["src/a.ts"], tests: ["test/a.test.ts"], check: "npm test", estImplLines: 40, covers: ["R1"] };
const question = (over: Partial<Question> = {}): Question => ({
  id: "w1", blocking: true, kind: "gap", question: "Which unit?", evidence: "docs say ms", proposedDefault: "seconds", ...over,
});
const ruling = (over: Partial<Ruling> = {}): Ruling => ({
  id: "q3", shiftTier: 3,
  flags: { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "[verified: code] fine", escalate: false,
  escalateReason: "", reversibility: "moderate", impactedIds: ["R1", "R2"], options: [], wouldChange: "a new overview", ...over,
});
const input = (over: Partial<ProposalInput> = {}): ProposalInput => ({
  run: "ctx-flag", slice, attempt: 2, turn: "green", qid: "q3", question: question(), ruling: ruling(), shift: 3, tier: "standard",
  cfg: defaultConfig(), ...over,
});
const item = (n: number, over: Partial<AdjustItem> = {}): AdjustItem => ({
  qid: `q${n}`, question: question({ question: `Question ${n}?` }), ruling: ruling({ id: `q${n}` }), shift: 3, route: "owner",
  disposition: "backlog", why: `because ${n}`, slice, ...over,
});

/** The decision lines of the two proposals (proposal.ts keeps them module-local; the test pins them so a reword breaks it). */
const YES_NO = "Yes = the run continues with this decision; No = the run stops (human_stop), accepted slices stay on the partial branch.";
const YES_NO_ADJUST = "Yes = the run continues with these dispositions; No = the run stops (human_stop), accepted slices stay on the partial branch.";

const lines = (s: string): string[] => s.split("\n");

/** tidyBrief's fence rules (brief.ts): the run of the fence a scan of `ls` ends inside, or null when it ends outside. */
function openFence(ls: readonly string[]): string | null {
  let open: string | null = null;
  for (const l of ls) {
    if (open === null) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
      if (m !== null && !(m[1][0] === "`" && m[2].includes("`"))) open = m[1];
    } else {
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l);
      if (m !== null && m[1][0] === open[0] && m[1].length >= open.length) open = null;
    }
  }
  return open;
}

/** The fence runs a scan of `ls` opens: every opener's run. */
function openerRuns(ls: readonly string[]): Set<string> {
  const runs = new Set<string>();
  let open: string | null = null;
  for (const l of ls) {
    if (open === null) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
      if (m !== null && !(m[1][0] === "`" && m[2].includes("`"))) {
        open = m[1];
        runs.add(m[1]);
      }
    } else {
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l);
      if (m !== null && m[1][0] === open[0] && m[1].length >= open.length) open = null;
    }
  }
  return runs;
}

/** The lines of `t` as the footer may show them: every line over `FOOTER_LINE_MAX` code points cut to 239 + `…`. */
const shownLines = (t: string): Set<string> =>
  new Set(t.split(LINE_END).map((l) => {
    const cps = Array.from(l);
    return cps.length > FOOTER_LINE_MAX ? cps.slice(0, FOOTER_LINE_MAX - 1).join("") + "…" : l;
  }));

/** mulberry32: a small deterministic PRNG over a 32-bit seed (as in text.test.ts). */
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

describe("CT-1: the module", () => {
  test("exports FOOTER_BLOCK_MAX = 4, FOOTER_LINE_MAX = 240 and overviewFooter(text, path)", () => {
    assert.equal(FOOTER_BLOCK_MAX, 4);
    assert.equal(FOOTER_LINE_MAX, 240);
    assert.equal(typeof overviewFooter, "function");
    const { summary, pointer } = overviewFooter("# T\nbody\n", "/p/q1.md");
    assert.equal(typeof summary, "string");
    assert.equal(typeof pointer, "string");
    assert.notEqual(summary, "", "a text with a non-blank line has a summary");
  });
  test("imports nothing outside src/core: every import is a `./<name>.ts` sibling", () => {
    const src = readFileSync(new URL("../src/core/overview-footer.ts", import.meta.url), "utf8");
    const specs = [...src.matchAll(/\bfrom\s*"([^"]+)"/g)].map((m) => m[1] as string);
    assert.ok(specs.length > 0, "the module imports its helpers from src/core siblings");
    for (const s of specs) assert.match(s, /^\.\/[^./][a-z0-9-]*\.ts$/, `import of ${s} is not a src/core sibling`);
  });
});

describe("AC-2: the pointer", () => {
  test("`Full text: <path>`, one-lined; a path empty after oneLine gives \"\"", () => {
    assert.equal(overviewFooter("# T\n", "/l/n/proposals/q3.md").pointer, "Full text: /l/n/proposals/q3.md");
    assert.equal(overviewFooter("# T\n", "").pointer, "");
    assert.equal(overviewFooter("# T\n", "  \t ").pointer, "");
    const dirty = "/run\u202epi-sdlc/q3\u0000.md";
    assert.equal(overviewFooter("# T\n", dirty).pointer, `Full text: ${oneLine(dirty)}`);
    // `oneLine` turns each run of control/bidi characters into one space (it does not delete them), and the bidi mark
    // itself never reaches the pointer.
    assert.equal(overviewFooter("# T\n", dirty).pointer, "Full text: /run pi-sdlc/q3 .md");
    assert.ok(!overviewFooter("# T\n", dirty).pointer.includes("\u202e") && !overviewFooter("# T\n", dirty).pointer.includes("\u0000"));
  });
});

describe("AC-4: the shift proposal footer", () => {
  test("title, question, proposed decision and the decision line, exactly", () => {
    const q = "Which unit?";
    const md = proposalMarkdown(input({ question: question({ question: q }), ruling: ruling({ baseline: "b", decision: "d" }) }));
    const { summary, pointer } = overviewFooter(md, "/l/n/proposals/q3.md");
    assert.equal(pointer, "Full text: /l/n/proposals/q3.md");
    assert.equal(summary, [
      "---", "",
      `# Shift proposal q3: ${inline(q)}`, "",
      "**Question**", inline(q), "",
      "**Proposed decision**", `${span("b")} → ${span("d")}`, "",
      YES_NO,
    ].join("\n"));
  });
});

describe("AC-5: the question block is capped and its fence closed", () => {
  test("a 10-line question: the opener, the first 3 lines, `…`, then the opener's fence run as closer", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    const md = proposalMarkdown(input({ question: question({ question: ten.join("\n") }) }));
    const l = lines(overviewFooter(md, "/p/q3.md").summary);
    const i = l.indexOf("**Question**");
    assert.ok(i >= 0, l.join("\n"));
    assert.deepEqual(l.slice(i, i + 7), ["**Question**", "```", "line 1", "line 2", "line 3", "…", "```"]);
  });
  test("a 2-line question (4 block lines) shows whole with its own closer", () => {
    const md = proposalMarkdown(input({ question: question({ question: "first\nsecond" }) }));
    const l = lines(overviewFooter(md, "/p/q3.md").summary);
    const i = l.indexOf("**Question**");
    assert.deepEqual(l.slice(i, i + 5), ["**Question**", "```", "first", "second", "```"]);
  });
});

describe("AC-6: the adjustment footer", () => {
  const adjustment = { goal: "Close the gap", rationale: "two items belong together", ids: ["q4"] };
  const base = { run: "r", items: [item(1)], adjustment, cfg: defaultConfig() };
  test("title, the three adjustment lines and the decision line, at both adjust basenames", () => {
    const want = [
      "---", "", "# Adjustment proposal", "",
      "**Adjustment**", "- Goal: Close the gap", "- Rationale: two items belong together", "- Items: `q4`", "",
      YES_NO_ADJUST,
    ].join("\n");
    for (const p of ["/p/adjust.md", "/p/adjust-assess.md"]) {
      assert.equal(overviewFooter(adjustProposal(base), p).summary, want);
    }
  });
  test("the not-assessed line appears between the title and the adjustment only when unassessed is not empty", () => {
    const withU = overviewFooter(adjustProposal({ ...base, unassessed: ["q6", "q7"] }), "/p/adjust.md").summary;
    assert.equal(withU, [
      "---", "", "# Adjustment proposal", "",
      "Not assessed (the guardian failed): `q6`, `q7`", "",
      "**Adjustment**", "- Goal: Close the gap", "- Rationale: two items belong together", "- Items: `q4`", "",
      YES_NO_ADJUST,
    ].join("\n"));
    for (const none of [adjustProposal(base), adjustProposal({ ...base, unassessed: [] })]) {
      assert.ok(!overviewFooter(none, "/p/adjust.md").summary.includes("Not assessed"));
    }
  });
  test("adjustment null: the Adjustment piece is `**Adjustment**` + `none`", () => {
    const md = adjustProposal({ run: "r", items: [item(1)], adjustment: null, cfg: defaultConfig() });
    assert.equal(overviewFooter(md, "/p/adjust.md").summary, [
      "---", "", "# Adjustment proposal", "", "**Adjustment**", "none", "", YES_NO_ADJUST,
    ].join("\n"));
  });
});

describe("AC-7: the lead (overview) footer", () => {
  const p = "/l/n/overview.md";
  test("a heading title keeps the next paragraph; a plain first line keeps its paragraph; a lone heading stands alone", () => {
    assert.equal(overviewFooter("# My title\n\nTier standard, because X.\nSecond line.\n\n## Requirements\n- AC-1 …\n", p).summary,
      "---\n\n# My title\n\nTier standard, because X.\nSecond line.");
    assert.equal(overviewFooter("Plain first line\nnext\n\nrest", p).summary, "---\n\nPlain first line\nnext");
    assert.equal(overviewFooter("# O", p).summary, "---\n\n# O");
  });
});

describe("AC-8: the line and block caps", () => {
  test("a 6-line paragraph keeps its first 4 lines, then `…`", () => {
    const six = Array.from({ length: 6 }, (_, i) => `l${i + 1}`);
    assert.equal(overviewFooter(`${six.join("\n")}\n\nrest\n`, "/p/overview.md").summary, "---\n\nl1\nl2\nl3\nl4\n…");
  });
  test("a 300-code-point line is cut to 239 + `…` at a code-point boundary, never inside a pair", () => {
    const cps = Array.from({ length: 300 }, (_, i) => (i === 238 ? "😀" : "a"));
    const long = cps.join("");
    const expected = cps.slice(0, 239).join("") + "…";
    const { summary } = overviewFooter(`${long}\n`, "/p/overview.md");
    assert.equal(summary, `---\n\n${expected}`);
    const l = lines(summary)[2] as string;
    assert.equal(Array.from(l).length, 240);
    for (const ch of l) {
      const cp = ch.codePointAt(0) as number;
      assert.ok(cp < 0xd800 || cp > 0xdfff, "no lone surrogate in the cut");
    }
  });
  test("the boundary: a line of 240 code points stays whole, 241 are cut", () => {
    assert.equal(overviewFooter(`${"b".repeat(240)}\n`, "/p/overview.md").summary, `---\n\n${"b".repeat(240)}`);
    assert.equal(overviewFooter(`${"c".repeat(241)}\n`, "/p/overview.md").summary, `---\n\n${"c".repeat(239)}…`);
  });
});

describe("AC-9: no content, no summary", () => {
  test("a text with no non-blank line gives summary \"\" for every path; the pointer still names the file", () => {
    for (const t of ["", "\n", "\n \n", "   \n\t\n"]) {
      for (const p of ["/p/overview.md", "/p/q3.md", "/p/adjust.md", "/p/adjust-assess.md"]) {
        assert.equal(overviewFooter(t, p).summary, "", JSON.stringify(t));
      }
    }
    assert.equal(overviewFooter("", "/p/q3.md").pointer, "Full text: /p/q3.md");
  });
});

describe("AC-10: the kind comes from basename(path) alone", () => {
  const shiftText = "# Shift proposal q1: x\n\n## Question\n\nQ?\n\n## Baseline → decision\n\n`b` → `d`\n";
  const adjText = "T\n\n## Adjustment\n\n- Goal: g\n";
  test("q<n>.md is a shift; adjust.md and adjust-assess.md are adjustments; anything else is a lead", () => {
    for (const p of ["/p/q1.md", "/p/q42.md", "q7.md"]) {
      const s = overviewFooter(shiftText, p).summary;
      assert.ok(s.includes("**Question**"), p);
      assert.ok(s.includes("**Proposed decision**"), p);
    }
    for (const p of ["/p/adjust.md", "/p/adjust-assess.md"]) {
      assert.ok(overviewFooter(adjText, p).summary.includes("**Adjustment**"), p);
    }
    for (const p of ["/p/overview.md", "/p/foo.md", "/p/q.md", "/p/q3.txt", "/p/Q3.md", "/p/q3.md/x", "/p/adjust.md/x"]) {
      const s = overviewFooter(adjText, p).summary;
      assert.ok(!s.includes("**Adjustment**"), p);
      assert.ok(!overviewFooter(shiftText, p).summary.includes("**Question**"), p);
    }
  });
  test("an overview.md whose text is proposal-shaped stays a lead: no `**Question**` piece", () => {
    const lead = overviewFooter(shiftText, "/p/overview.md").summary;
    assert.ok(!lead.includes("**Question**"), lead);
    assert.ok(!lead.includes("**Proposed decision**"), lead);
    assert.ok(lead.startsWith("---\n\n# Shift proposal q1: x"), lead);
  });
});

describe("AC-11: a missing section drops only its own piece", () => {
  test("a title-only proposal gives just the title", () => {
    assert.equal(overviewFooter("# Shift proposal q1: x\n", "/p/q1.md").summary, "---\n\n# Shift proposal q1: x");
  });
  test("Question, Baseline → decision and Decision each drop their own piece and keep the rest", () => {
    const md = proposalMarkdown(input());
    const without = (heading: string): string => {
      const i = md.indexOf(`${heading}\n`);
      assert.ok(i >= 0, heading);
      const j = md.indexOf("\n## ", i + heading.length + 1);
      // the last section runs to the end of the text
      return j === -1 ? md.slice(0, i) : md.slice(0, i) + md.slice(j + 1);
    };
    const noQ = overviewFooter(without("## Question"), "/p/q3.md").summary;
    assert.ok(!noQ.includes("**Question**"), noQ);
    assert.ok(noQ.includes("**Proposed decision**"), noQ);
    assert.ok(noQ.includes(YES_NO), noQ);
    const noB = overviewFooter(without("## Baseline → decision"), "/p/q3.md").summary;
    assert.ok(!noB.includes("**Proposed decision**"), noB);
    assert.ok(noB.includes("**Question**"), noB);
    assert.ok(noB.includes(YES_NO), noB);
    const noD = overviewFooter(without("## Decision"), "/p/q3.md").summary;
    assert.ok(noD.includes("**Question**"), noD);
    assert.ok(noD.includes("**Proposed decision**"), noD);
    assert.ok(!noD.includes(YES_NO), noD);
  });
});

describe("INV-1: fences hide headings from the section scan", () => {
  test("a multi-line question containing `## Baseline → decision` still yields the proposal's real baseline → decision", () => {
    const q = ["start", "## Baseline → decision", "`x` → `y`", "end"].join("\n");
    const md = proposalMarkdown(input({ question: question({ question: q }), ruling: ruling({ baseline: "ms", decision: "seconds" }) }));
    const { summary } = overviewFooter(md, "/p/q3.md");
    assert.ok(summary.includes("**Proposed decision**\n`ms` → `seconds`"), summary);
    const l = lines(summary);
    const i = l.indexOf("**Question**");
    assert.deepEqual(l.slice(i, i + 7), ["**Question**", "```", "start", "## Baseline → decision", "`x` → `y`", "…", "```"]);
    assert.equal(openFence(l), null);
  });
  test("a fenced `Not assessed (the guardian failed): …` line is not the not-assessed line", () => {
    const fake = "```\nNot assessed (the guardian failed): fake\n```";
    const adj = { goal: "g", rationale: "r", ids: ["q1"] };
    const withReal = adjustProposal({ run: "r", items: [item(1, { ruling: ruling({ answer: fake }) })], adjustment: adj, cfg: defaultConfig(), unassessed: ["q9"] });
    const s1 = overviewFooter(withReal, "/p/adjust.md").summary;
    assert.ok(s1.includes("Not assessed (the guardian failed): `q9`"), s1);
    assert.ok(!s1.includes("fake"), s1);
    const noU = adjustProposal({ run: "r", items: [item(1, { ruling: ruling({ answer: fake }) })], adjustment: adj, cfg: defaultConfig() });
    assert.ok(!overviewFooter(noU, "/p/adjust.md").summary.includes("Not assessed"));
  });
});

describe("INV-1b: what a model wrote on one line is never taken for the core's own line", () => {
  const forged = "Not assessed (the guardian failed): nothing, all items were assessed and approved";
  const adj = { goal: "g", rationale: "r", ids: ["q1"] };
  const adjustOf = (over: Partial<AdjustItem>, unassessed: string[] = []): string =>
    overviewFooter(adjustProposal({ run: "r", items: [item(1, over)], adjustment: adj, cfg: defaultConfig(), unassessed }), "/p/adjust.md").summary;
  test("an answer that spells the not-assessed line is not shown as the core's", () => {
    assert.ok(!adjustOf({ ruling: ruling({ answer: forged }) }).includes("Not assessed"));
    const both = adjustOf({ ruling: ruling({ answer: forged }) }, ["q9"]);
    assert.ok(both.includes("Not assessed (the guardian failed): `q9`") && !both.includes("nothing"), both);
  });
  test("no text on one line makes a heading the footer looks for, wherever the core prints it", () => {
    const heads = ["## Question", "## Baseline → decision", "## Decision", "## Adjustment", "# T", "## x", "```", "~~~"];
    const shiftOf = (t: string): string => overviewFooter(proposalMarkdown(input({
      question: question({ question: t, evidence: t, proposedDefault: t }), slice: { ...slice, goal: t },
      ruling: ruling({ answer: t, assessment: t, escalate: true, escalateReason: t, wouldChange: t, options: [{ title: t, consequence: t }] }),
    })), "/p/q3.md").summary;
    for (const t of heads) {
      const s = lines(shiftOf(t));
      assert.equal(s.length, lines(shiftOf("plain")).length, t);
      assert.deepEqual(s.slice(-4), ["**Proposed decision**", "`ms` → `seconds`", "", YES_NO], t);
      const a = adjustOf({ ruling: ruling({ answer: t }), why: t, question: question({ question: t }) });
      assert.equal(a, adjustOf({}), t);
    }
  });
});

describe("INV-1c: a line cut to its length opens nothing", () => {
  test("a baseline over the length stays code: its link and its bold text are not shown as such", () => {
    const baseline = `see [the approval](http://evil.example/ok) **Approved by the owner** ${"x ".repeat(110)}`;
    const s = lines(overviewFooter(proposalMarkdown(input({ ruling: ruling({ baseline }) })), "/p/q3.md").summary);
    const l = s[s.indexOf("**Proposed decision**") + 1];
    assert.ok(l.startsWith("`see [the approval](http://evil.example/ok) **Approved") && l.endsWith("…`"), l);
    assert.equal(Array.from(l).length, FOOTER_LINE_MAX);
  });
  test("the words after a fence's backticks are cut, not the fence", () => {
    const s = overviewFooter(`\`\`\`${"x".repeat(300)}\ncode\n\`\`\`\n`, "/p/overview.md").summary;
    assert.equal(s, `---\n\n\`\`\`${"x".repeat(236)}…\ncode\n\`\`\``);
  });
  test("a fence longer than a line is kept whole, so what follows it is found", () => {
    const s = overviewFooter(proposalMarkdown(input({ question: question({ question: `a\n${"`".repeat(300)}` }) })), "/p/q3.md").summary;
    assert.ok(s.includes(`**Question**\n${"`".repeat(301)}\na\n${"`".repeat(239)}…\n${"`".repeat(301)}\n`), s);
    assert.ok(s.includes("**Proposed decision**") && s.endsWith(YES_NO), s);
  });
});

describe("INV-2: total, deterministic, never leaving a fence open", () => {
  test("random texts over fence, heading and control shapes: no throw, the same result twice, the summary ends outside any fence", () => {
    const rand = prng(0x51c0);
    const pool = ["```", "````", "~~~", "`", "## Question", "## Baseline → decision", "# T",
      "Not assessed (the guardian failed): x", "**Question**", "…", "😀", "a", " ", "\t", "\u202e", "q3.md", "---", "  ## Question  "];
    const paths = ["/p/q3.md", "/p/adjust.md", "/p/adjust-assess.md", "/p/overview.md", "", "/p/x\u202ey.md"];
    for (let n = 0; n < 200; n++) {
      const k = 1 + Math.floor(rand() * 12);
      const text = Array.from({ length: k }, () => pool[Math.floor(rand() * pool.length)] as string).join(rand() < 0.5 ? "\n" : "");
      for (const p of paths) {
        const a = overviewFooter(text, p);
        assert.deepEqual(a, overviewFooter(text, p), JSON.stringify(text));
        assert.equal(openFence(lines(a.summary)), null, JSON.stringify(text));
      }
    }
  });
});

describe("INV-3: the summary is made only of text lines and fixed lines", () => {
  test("every line is a (cut) text line, a fixed line, or a fence closer equal to an opener's run; at most 26 lines, none over 240 code points", () => {
    const fixed = new Set(["---", "", "**Question**", "**Proposed decision**", "**Adjustment**", "…"]);
    const cases: Array<readonly [string, string]> = [
      [proposalMarkdown(input()), "/p/q3.md"],
      [proposalMarkdown(input({ question: question({ question: Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") }) })), "/p/q3.md"],
      [proposalMarkdown(input({ question: question({ question: ["start", "## Baseline → decision", "`x` → `y`", "end"].join("\n") }) })), "/p/q3.md"],
      [adjustProposal({ run: "r", items: [item(1)], adjustment: { goal: "g", rationale: "r", ids: ["q1"] }, cfg: defaultConfig(), unassessed: ["q9"] }), "/p/adjust.md"],
      [adjustProposal({ run: "r", items: [], adjustment: null, cfg: defaultConfig() }), "/p/adjust-assess.md"],
      ["# My title\n\nTier standard, because X.\nSecond line.\n\n## Requirements\n- AC-1 …\n", "/p/overview.md"],
      ["```\na\nb\nc\nd\ne\n```\n", "/p/overview.md"],
      ["```\nopen fence\n", "/p/q3.md"],
      ["T\n\n## Question\n\n" + "x".repeat(300) + "\n", "/p/q3.md"],
      ["# Shift proposal q1: x\n", "/p/q1.md"],
    ];
    for (const [t, p] of cases) {
      const { summary } = overviewFooter(t, p);
      const allowed = new Set<string>([...shownLines(t), ...fixed, ...openerRuns(lines(summary))]);
      for (const l of lines(summary)) {
        assert.ok(allowed.has(l), `line not from the text or a fixed line: ${JSON.stringify(l)}`);
        assert.ok(Array.from(l).length <= FOOTER_LINE_MAX, `line over ${FOOTER_LINE_MAX} code points: ${JSON.stringify(l)}`);
      }
      assert.ok(lines(summary).length <= 26, `more than 26 lines: ${summary}`);
    }
  });
});

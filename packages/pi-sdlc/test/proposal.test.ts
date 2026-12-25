// T proposal (plan M6.15; spec §5.6 Owner channel, H3, §8): `proposalMarkdown`, `adjustProposal`, `shiftCheckpoint`,
// `adjustCheckpoint`. Pure text; the checkpoint caps are pew's, checked with the `validateCheckpoint` mirror.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { adjustCheckpoint, adjustProposal, MAX_FILES_LINE, NO_REASON, proposalMarkdown, shiftCheckpoint } from "../src/core/proposal.ts";
import type { AdjustItem, ProposalInput } from "../src/core/proposal.ts";
import { C1_CONTEXT_MAX, C1_PROMPT_MAX } from "../src/core/brief.ts";
import { inline, utf8Bytes } from "../src/core/text.ts";
import type { Question, Ruling, ScopePath, Slice } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { withoutEscapes } from "./support/hostile-text.ts";
import { pewInput, validateCheckpoint } from "./support/pew-validation.ts";
import { Rng } from "./support/sim.ts";

const slice: Slice = { id: "s1", goal: "Parse the flag", files: ["src/a.ts"], tests: ["test/a.test.ts"], check: "npm test", estImplLines: 40, covers: ["R1"] };
const question = (over: Partial<Question> = {}): Question => ({
  id: "w1", blocking: true, kind: "gap", question: "Which unit?\nSecond line", evidence: "docs say ms", proposedDefault: "seconds", ...over,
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
const lines = (s: string): string[] => s.split("\n");
const P = (path: string, role: "file" | "test" = "file"): ScopePath => ({ path, role });

describe("proposalMarkdown", () => {
  test("title: the first line of the question; every section in order", () => {
    const md = proposalMarkdown(input());
    const heads = lines(md).filter((l) => l.startsWith("#"));
    assert.deepEqual(heads, [
      "# Shift proposal q3: Which unit?", "## Context", "## Why the owner is asked", "## Question", "## Baseline → decision", "## Answer",
      "## Assessment", "## Reversibility", "## Impacted requirements", "## What would change the decision", "## Decision",
    ]);
    assert.ok(md.endsWith("\n"));
  });
  test("context: run, slice goal, attempt, turn", () => {
    const l = lines(proposalMarkdown(input()));
    assert.ok(l.includes("- Run: `ctx-flag`"));
    assert.ok(l.includes("- Slice: `s1`: Parse the flag"));
    assert.ok(l.includes("- Attempt: 2, turn: green"));
    assert.ok(lines(proposalMarkdown(input({ turn: null }))).includes("- Attempt: 2, turn: -"));
  });
  test("why: S3 is always the owner's; S2 and S1 name humanAt and the tier; an escalation its reason", () => {
    const why = (md: string): string[] => {
      const l = lines(md);
      const i = l.indexOf("## Why the owner is asked");
      return l.slice(i + 2, l.indexOf("", i + 2));
    };
    assert.deepEqual(why(proposalMarkdown(input())), ["S3: the owner always decides a shift of tier 3."]);
    const cfg = defaultConfig();
    assert.deepEqual(why(proposalMarkdown(input({ shift: 2, tier: "critical", ruling: ruling({ shiftTier: 2 }), cfg }))),
      [`S2: \`humanAt.shift2\` is \`${cfg.workflows.hybrid.guardian.humanAt.shift2}\` and the run's tier is \`critical\`.`]);
    const g = cfg.workflows.hybrid.guardian;
    const cfg1 = { ...cfg, workflows: { ...cfg.workflows, hybrid: { ...cfg.workflows.hybrid, guardian: { ...g, humanAt: { ...g.humanAt, shift1: "low" as const } } } } };
    assert.deepEqual(why(proposalMarkdown(input({ shift: 1, tier: "low", ruling: ruling({ shiftTier: 1 }), cfg: cfg1 }))),
      ["S1: `humanAt.shift1` is `low` and the run's tier is `low`."]);
    assert.deepEqual(why(proposalMarkdown(input({ shift: 1, tier: "low", ruling: ruling({ shiftTier: 1 }) }))), ["S1: no tier rule asks the owner."]);
    assert.deepEqual(why(proposalMarkdown(input({ ruling: ruling({ escalate: true, escalateReason: "needs a call" }) }))),
      ["S3: the owner always decides a shift of tier 3.", "Escalated by the guardian: needs a call"]);
  });
  test("an empty escalateReason has fallback text", () => {
    const md = proposalMarkdown(input({ ruling: ruling({ escalate: true, escalateReason: "" }) }));
    assert.ok(lines(md).includes(`Escalated by the guardian: ${NO_REASON}`));
    assert.equal(NO_REASON, "(no reason given)");
    assert.ok(lines(proposalMarkdown(input({ ruling: ruling({ escalate: true, escalateReason: " \n " }) }))).includes(`Escalated by the guardian: ${NO_REASON}`));
  });
  test("question, evidence, default, baseline → decision, answer, assessment, reversibility, ids, wouldChange", () => {
    const l = lines(proposalMarkdown(input()));
    for (const want of [
      "Which unit?", "Second line", "Evidence:", "docs say ms", "The worker's default:", "seconds", "`ms` → `seconds`", "use seconds",
      "- [verified: code\\] fine", "moderate", "- `R1`", "- `R2`", "a new overview",
      "Yes = the run continues with this decision; No = the run stops (human_stop), accepted slices stay on the partial branch.",
    ]) assert.ok(l.includes(want), want);
  });
  test("no evidence: the section says none; no impacted ids: none; empty wouldChange: none", () => {
    const md = proposalMarkdown(input({ question: question({ evidence: "" }), ruling: ruling({ impactedIds: [], wouldChange: "" }) }));
    const l = lines(md);
    assert.ok(l.includes("Evidence: none"));
    assert.equal(l[l.indexOf("## Impacted requirements") + 2], "none");
    assert.equal(l[l.indexOf("## What would change the decision") + 2], "none");
  });
  test("options appear iff there are any", () => {
    assert.ok(!proposalMarkdown(input()).includes("## Options"));
    const md = proposalMarkdown(input({ ruling: ruling({ options: [{ title: "A | b", consequence: "slow" }, { title: "B", consequence: "fast\nrisky" }] }) }));
    const l = lines(md);
    const i = l.indexOf("## Options");
    assert.ok(i > l.indexOf("## Impacted requirements") && i < l.indexOf("## What would change the decision"));
    assert.deepEqual(l.slice(i + 2, i + 9), ["1. **A | b**", "   slow", "2. **B**", "   ```", "   fast", "   risky", "   ```"]);
  });
  test("empty model text renders (empty)", () => {
    const l = lines(proposalMarkdown(input({ ruling: ruling({ answer: " \n " }) })));
    assert.equal(l[l.indexOf("## Answer") + 2], "(empty)");
  });
  test("an option with an empty title is (untitled)", () => {
    const md = proposalMarkdown(input({ ruling: ruling({ options: [{ title: " \n ", consequence: "x" }] }) }));
    assert.ok(lines(md).includes("1. **(untitled)**"));
  });
  test("added paths are listed; the maxFiles line iff they exceed the bound", () => {
    const cfg = defaultConfig();
    const within = proposalMarkdown(input({ ruling: ruling({ addPaths: [P("src/b.ts")] }), cfg }));
    assert.ok(lines(within).includes("- file `src/b.ts`"));
    const wl = lines(within);
    assert.equal(wl[wl.indexOf("## Added paths") + 2], "- file `src/b.ts`", "no duplicate label under the heading");
    assert.ok(!within.includes(MAX_FILES_LINE));
    const many = Array.from({ length: cfg.slices.maxFiles }, (_, i) => P(`src/x${i}.ts`));
    const over = proposalMarkdown(input({ ruling: ruling({ addPaths: many }), cfg }));
    assert.equal(MAX_FILES_LINE, "The slice cannot grow past slices.maxFiles: Yes continues without these paths.");
    assert.equal(lines(over).filter((x) => x === MAX_FILES_LINE).length, 1);
    const testsOnly = Array.from({ length: cfg.slices.maxFiles + 3 }, (_, i) => P(`test/x${i}.ts`, "test"));
    assert.ok(!proposalMarkdown(input({ ruling: ruling({ addPaths: testsOnly }), cfg })).includes(MAX_FILES_LINE));
    assert.ok(!proposalMarkdown(input()).includes("## Added paths"));
  });
  test("a mechanical slice's bound is multiplied", () => {
    const cfg = defaultConfig();
    const many = Array.from({ length: cfg.slices.maxFiles }, (_, i) => P(`src/x${i}.ts`));
    const mech = { ...slice, mechanical: true };
    const md = proposalMarkdown(input({ slice: mech, ruling: ruling({ addPaths: many }), cfg: { ...cfg, slices: { ...cfg.slices, mechanicalFactor: 2 } } }));
    assert.ok(!md.includes(MAX_FILES_LINE));
  });
  test("escaping: multi-line model text is a fenced block, nothing in it renders; the fence is longer than any backtick run", () => {
    const evil = "# Heading\n```\n| a | b |\n- item\n<script>\n![i](http://t/x.png)";
    const md = proposalMarkdown(input({
      question: question({ question: evil, evidence: evil, proposedDefault: evil }),
      ruling: ruling({ answer: evil, assessment: evil, wouldChange: evil, baseline: "a`b", decision: "c|d", impactedIds: ["R`1"] }),
    }));
    const l = lines(md);
    let open = 0;
    const outside = l.filter((x) => { const f = /^`{3,}$/.exec(x); if (f !== null && open === 0) { open = x.length; return false; } if (f !== null && x.length >= open) { open = 0; return false; } return open === 0; });
    assert.deepEqual(outside.filter((x) => x.startsWith("#")), lines(proposalMarkdown(input())).filter((x) => x.startsWith("#")).map((h) => (h.startsWith("# ") ? "# Shift proposal q3: \\# Heading" : h)));
    assert.equal(l.filter((x) => x === "```").length, 6, "the model's own fence line stays content of a longer fence");
    assert.equal(l.filter((x) => x === "````").length, 12);
    assert.equal(l.filter((x) => x.startsWith("> ")).length, 0);
    assert.ok(l.includes("``a`b`` → `c|d`"), "baseline and decision are code spans");
    assert.ok(l.includes("- ``R`1``"));
  });
  test("the fence is one longer than the longest backtick run, at least three, with no info string; outer blank lines trimmed", () => {
    const f = (t: string): string[] => { const l = lines(proposalMarkdown(input({ ruling: ruling({ answer: t }) }))); const i = l.indexOf("## Answer"); return l.slice(i + 2, l.indexOf("", i + 2)); };
    assert.deepEqual(f("a\nb"), ["```", "a", "b", "```"]);
    assert.deepEqual(f("a\n``\nb"), ["```", "a", "``", "b", "```"]);
    assert.deepEqual(f("a\n```\nb"), ["````", "a", "```", "b", "````"]);
    assert.deepEqual(f("a\nx`````y"), ["``````", "a", "x`````y", "``````"]);
    assert.deepEqual(f("\n\n a\nb \n\n"), ["```", "a", "b", "```"]);
    assert.deepEqual(f("\n\n only \n\n"), ["only"]);
  });
  test("one-line model text: what could be markup is escaped, the rest is as the model wrote it", () => {
    const answer = (t: string): string => { const l = lines(proposalMarkdown(input({ ruling: ruling({ answer: t }) }))); return l[l.indexOf("## Answer") + 2] ?? ""; };
    assert.equal(answer("[click](http://evil.example) ![i](u) <b>x</b> &amp; ~~s~~ www.evil.example"),
      "- [click\\](http\\://evil.example) ![i\\](u) \\<b>x\\</b> \\&amp; ~\\~s\\~\\~ www\\.evil.example");
    assert.equal(answer("# h"), "\\# h");
    assert.equal(answer("- l"), "\\- l");
    assert.equal(answer("+ l"), "\\+ l");
    assert.equal(answer("1. l"), "1\\. l");
    assert.equal(answer("> q | t"), "\\> q | t");
    assert.equal(answer("a\\b {x} _y_ *z* `c`"), "a\\b {x} \\_y\\_ \\*z\\* \\`c\\`");
    assert.equal(answer("(int 0..20 / int 1..100), a-b, v1.2.3, f(x) in src/core/text.ts:37"), "(int 0..20 / int 1..100), a-b, v1.2.3, f(x) in src/core/text.ts:37");
  });
  test("one line that starts with a bracket is a list item: at the start of a paragraph pi reads math, or a definition up to a later `]:`", () => {
    const l = lines(proposalMarkdown(input({ ruling: ruling({ answer: "\\[x^2\\]", options: [{ title: "\\[t", consequence: "\\[c" }] }) })));
    assert.deepEqual(l.slice(l.indexOf("## Answer") + 2, l.indexOf("## Assessment") - 1), ["- \\\\[x^2\\\\\\]"]);
    assert.deepEqual(l.slice(l.indexOf("## Options") + 2, l.indexOf("## What would change the decision") - 1), ["1. **\\\\[t**", "   - \\\\[c"]);
    const m = lines(proposalMarkdown(input({ ruling: ruling({ answer: "[a stays", addPaths: [P("src/b]:")] }) })));
    assert.equal(m[m.indexOf("## Answer") + 2], "- [a stays");
    assert.equal(l[l.indexOf("## Assessment") + 2], "- [verified: code\\] fine");
  });
  test("a backslash before punctuation is escaped; an empty id or path is -; whitespace-only evidence is none; a title skips leading blank lines", () => {
    assert.equal(lines(proposalMarkdown(input({ question: question({ question: "a\\*b\\c" }) })))[0], "# Shift proposal q3: a\\\\\\*b\\c");
    assert.ok(lines(proposalMarkdown(input({ run: " \n " }))).includes("- Run: -"));
    assert.ok(lines(proposalMarkdown(input({ ruling: ruling({ addPaths: [P("")] }) }))).includes("- file -"));
    assert.ok(lines(proposalMarkdown(input({ question: question({ evidence: " \n\t " }) }))).includes("Evidence: none"));
    assert.equal(lines(proposalMarkdown(input({ question: question({ question: "\n \n\nFirst\nSecond" }) })))[0], "# Shift proposal q3: First");
  });
  test("a title keeps to one line and escapes markdown characters", () => {
    const md = proposalMarkdown(input({ question: question({ question: "Use *x* [y](z) <b> `c`?\nmore" }) }));
    assert.equal(lines(md)[0], "# Shift proposal q3: Use \\*x\\* [y\\](z) \\<b> \\`c\\`?");
  });
  test("line ends of every kind stay inside the blockquote", () => {
    const md = proposalMarkdown(input({ ruling: ruling({ answer: "a\r\nb\rc\u2028d\u0085e" }) }));
    const l = lines(md);
    const i = l.indexOf("## Answer") + 2;
    assert.deepEqual(l.slice(i, i + 7), ["```", "a", "b", "c", "d", "e", "```"]);
    assert.ok(!/[\r\u2028\u2029\u0085]/.test(md));
  });
  test("a blank line in a quoted text stays quoted", () => {
    const l = lines(proposalMarkdown(input({ ruling: ruling({ answer: "a\n\nb" }) })));
    const i = l.indexOf("## Answer") + 2;
    assert.deepEqual(l.slice(i, i + 5), ["```", "a", "", "b", "```"]);
  });
});

const item = (n: number, over: Partial<AdjustItem> = {}): AdjustItem => ({
  qid: `q${n}`, question: question({ question: `Question ${n}?` }), ruling: ruling({ id: `q${n}` }), shift: 3, route: "owner",
  disposition: "backlog", why: `because ${n}`, slice, ...over,
});

describe("adjustProposal", () => {
  test("owner-routed items first (ledger order within each group), then the rest; title and the adjustment goal", () => {
    const md = adjustProposal({
      run: "ctx-flag",
      items: [item(1, { route: "guardian", shift: 1 }), item(2), item(3, { route: "guardian", shift: 2 }), item(4, { disposition: "adjustment" })],
      adjustment: { goal: "Close the gap", rationale: "two items belong together", ids: ["q4"] }, cfg: defaultConfig(),
    });
    const l = lines(md);
    assert.equal(l[0], "# Adjustment proposal");
    const items = l.filter((x) => x.startsWith("### "));
    assert.deepEqual(items, ["### q2: Question 2?", "### q4: Question 4?", "### q1: Question 1?", "### q3: Question 3?"]);
    assert.ok(l.includes("## Owner-routed items"));
    assert.ok(l.includes("## Other items"));
    assert.ok(l.indexOf("## Owner-routed items") < l.indexOf("### q2: Question 2?") && l.indexOf("### q4: Question 4?") < l.indexOf("## Other items"));
    assert.ok(l.indexOf("## Adjustment") < l.indexOf("## Owner-routed items"));
    assert.ok(l.includes("- Goal: Close the gap") && l.includes("- Rationale: two items belong together") && l.includes("- Items: `q4`"));
    assert.ok(l.includes("Yes = the run continues with these dispositions; No = the run stops (human_stop), accepted slices stay on the partial branch."));
  });
  test("ids the guardian did not assess (a batch failed twice): one line naming them, before the adjustment; none: no such line (M6.22 review L4)", () => {
    const base = { run: "r", adjustment: null, cfg: defaultConfig(), items: [item(1)] };
    const l = lines(adjustProposal({ ...base, unassessed: ["q6", "q7"] }));
    const line = "Not assessed (the guardian failed): `q6`, `q7`";
    assert.equal(l.filter((x) => x === line).length, 1, l.join("\n"));
    assert.ok(l.indexOf(line) > l.indexOf("- Run: `r`") && l.indexOf(line) < l.indexOf("## Adjustment"));
    for (const none of [adjustProposal(base), adjustProposal({ ...base, unassessed: [] })]) assert.ok(!none.includes("Not assessed"));
    assert.equal(adjustProposal({ ...base, unassessed: [] }), adjustProposal(base));
  });
  test("each item: S, route, disposition, why, the answer, the escalation reason (with the fallback)", () => {
    const l = lines(adjustProposal({
      run: "r", adjustment: null, cfg: defaultConfig(),
      items: [item(1, { disposition: "as_built", ruling: ruling({ id: "q1", escalate: true, escalateReason: "" }) })],
    }));
    for (const want of ["- S3, route owner, disposition `as_built`", "- Why: because 1", `- Escalated by the guardian: ${NO_REASON}`, "use seconds"]) assert.ok(l.includes(want), want);
    assert.equal(l[l.indexOf("## Adjustment") + 2], "none");
  });
  test("an item without an escalation has no escalation line; no other items: no 'Other items' section", () => {
    const md = adjustProposal({ run: "r", adjustment: null, cfg: defaultConfig(), items: [item(1)] });
    assert.ok(!md.includes("Escalated") && !md.includes("## Other items"));
    assert.ok(md.includes("## Owner-routed items"));
    const g = adjustProposal({ run: "r", adjustment: null, cfg: defaultConfig(), items: [item(1, { route: "guardian", shift: 1 })] });
    assert.ok(!g.includes("## Owner-routed items") && g.includes("## Other items"));
  });
  test("the maxFiles line travels with an item whose paths do not fit", () => {
    const cfg = defaultConfig();
    const many = Array.from({ length: cfg.slices.maxFiles }, (_, i) => P(`src/z${i}.ts`));
    const md = adjustProposal({ run: "r", adjustment: null, cfg, items: [item(1, { ruling: ruling({ id: "q1", addPaths: many }) })] });
    assert.equal(lines(md).filter((x) => x === MAX_FILES_LINE).length, 1);
    assert.ok(lines(md).includes("Added paths:") && lines(md).includes("- file `src/z0.ts`"));
    const fit = adjustProposal({ run: "r", adjustment: null, cfg, items: [item(1, { ruling: ruling({ id: "q1", addPaths: [P("src/z.ts")] }) })] });
    assert.ok(!fit.includes(MAX_FILES_LINE));
    const mech = adjustProposal({ run: "r", adjustment: null, cfg: { ...cfg, slices: { ...cfg.slices, mechanicalFactor: 2 } }, items: [item(1, { slice: { ...slice, mechanical: true }, ruling: ruling({ id: "q1", addPaths: many }) })] });
    assert.ok(!mech.includes(MAX_FILES_LINE));
    assert.ok(!adjustProposal({ run: "r", adjustment: null, cfg: defaultConfig(), items: [item(1)] }).includes(MAX_FILES_LINE));
  });
  test("escaping of the adjustment and the items", () => {
    const l = lines(adjustProposal({
      run: "r", items: [item(1, { why: "# no\n- x", question: question({ question: "# t\n```" }) })],
      adjustment: { goal: "# g\n```", rationale: "| r |", ids: ["q1"] }, cfg: defaultConfig(),
    }));
    assert.equal(l.filter((x) => x.startsWith("```") || x.startsWith("|") || x === "# g").length, 0);
    assert.ok(l.includes("- Goal: \\# g \\`\\`\\`"));
    assert.ok(l.includes("- Rationale: | r |"));
    assert.ok(l.includes("- Why: \\# no - x"));
    assert.deepEqual(l.filter((x) => x.startsWith("### ")), ["### q1: \\# t"]);
  });
});

// Structure: every fence opened is closed; a line with model text (marked ZQ) outside a fence, once our template prefix is
// removed, is as `inline` escapes it (test/text.test.ts), so it cannot open a heading, list, quote, table, link, image or HTML. A
// paragraph does not start with a bracket, which is where `inline` does not hold: such a text is a list item.
const TEMPLATE = /^(# Shift proposal q3: |### q\d+: |- Slice: `s1`: |- Goal: |- Rationale: |- Why: |- Escalated by the guardian: |Escalated by the guardian: |\d+\. \*\*|   )/;
function assertStructure(md: string, where: string): void {
  let fence = 0;
  for (const raw of md.split("\n")) {
    const f = /^ *(`+)$/.exec(raw);
    if (fence > 0) {
      if (f !== null && f[1].length >= fence) fence = 0;
      continue;
    }
    if (f !== null && f[1].length >= 3) { fence = f[1].length; continue; }
    if (!raw.includes("ZQ")) continue;
    const label = TEMPLATE.exec(raw)?.[0] ?? "";
    let rest = raw.slice(label.length);
    if (label.trim() === "") {
      assert.ok(!/^\\*\[/.test(rest), `${where}: a paragraph starts with a bracket: ${JSON.stringify(raw)}`);
      rest = rest.replace(/^- (?=\\*\[)/, "");
    }
    if (/^\d+\. \*\*/.test(raw)) rest = rest.replace(/\*\*$/, "");
    assert.equal(rest, inline(withoutEscapes(rest)), `${where}: ${JSON.stringify(raw)}`);
  }
  assert.equal(fence, 0, `${where}: a fence stays open`);
}

describe("checkpoints", () => {
  const path = "/work/launch/proposals/q3.md";
  test("shiftCheckpoint: name, prompt, context lines, view", () => {
    const md = proposalMarkdown(input());
    const c = shiftCheckpoint("q3", 3, "s1", path, md);
    assert.equal(c.name, "sdlc-shift-q3");
    assert.equal(c.prompt, "Approve shift proposal q3 (S3, slice s1)? Proposal: /work/launch/proposals/q3.md");
    assert.deepEqual(c.context, lines(md.slice(0, -1)));
    assert.equal(c.view, path);
  });
  test("adjustCheckpoint: name, prompt, context, view", () => {
    const md = adjustProposal({ run: "r", adjustment: null, cfg: defaultConfig(), items: [item(1), item(2, { route: "guardian", shift: 1 })] });
    const p = "/work/launch/proposals/adjust.md";
    const c = adjustCheckpoint(1, p, md);
    assert.equal(c.name, "sdlc-adjust");
    assert.equal(adjustCheckpoint(1, "/work/launch/proposals/adjust-assess.md", md).name, "sdlc-adjust-assess", "the second question of a run has a name of its own");
    assert.equal(c.prompt, "Approve adjustment proposal (1 owner-routed item)? Proposal: /work/launch/proposals/adjust.md");
    assert.equal(adjustCheckpoint(2, p, md).prompt, "Approve adjustment proposal (2 owner-routed items)? Proposal: /work/launch/proposals/adjust.md");
    assert.deepEqual(c.context, lines(md.slice(0, -1)));
    assert.equal(c.view, p);
  });
  test("a long proposal is cut at C1's cap with a line naming the proposal file", () => {
    const md = proposalMarkdown(input({ ruling: ruling({ answer: Array.from({ length: 800 }, (_, i) => `line ${i}`).join("\n") }) }));
    const c = shiftCheckpoint("q3", 3, "s1", path, md);
    const ctx = c.context as string[];
    assert.equal(ctx[ctx.length - 1], "… (truncated, see q3.md)");
    assert.ok(utf8Bytes(JSON.stringify(ctx)) <= C1_CONTEXT_MAX);
    assert.deepEqual(ctx.slice(0, 5), lines(md).slice(0, 5));
    const a = adjustCheckpoint(1, "/x/adjust.md", md).context as string[];
    assert.equal(a[a.length - 1], "… (truncated, see adjust.md)");
  });
  test("a path that leaves no room in the prompt is a RangeError, never a cut path", () => {
    assert.throws(() => shiftCheckpoint("q3", 3, "s1", `/${"a".repeat(C1_PROMPT_MAX)}/q3.md`, "x"), RangeError);
    assert.throws(() => adjustCheckpoint(1, `/${"a".repeat(C1_PROMPT_MAX)}/adjust.md`, "x"), RangeError);
    const ok = shiftCheckpoint("q3", 3, "s1", `/${"a".repeat(900)}/q3.md`, "x");
    assert.ok(utf8Bytes(ok.prompt) <= C1_PROMPT_MAX);
  });
  test("the prompt cap is exact: 1024 bytes pass, 1025 is a RangeError (multi-byte paths count bytes)", () => {
    const sh = (p: string) => shiftCheckpoint("q3", 3, "s1", p, "x");
    const n1 = C1_PROMPT_MAX - utf8Bytes("Approve shift proposal q3 (S3, slice s1)? Proposal: ");
    assert.equal(utf8Bytes(sh("a".repeat(n1)).prompt), C1_PROMPT_MAX);
    assert.throws(() => sh("a".repeat(n1 + 1)), RangeError);
    assert.equal(utf8Bytes(sh("é".repeat(n1 / 2)).prompt), C1_PROMPT_MAX);
    assert.throws(() => sh("é".repeat(n1 / 2) + "a"), RangeError);
    const ad = (p: string) => adjustCheckpoint(1, p, "x");
    const n2 = C1_PROMPT_MAX - utf8Bytes("Approve adjustment proposal (1 owner-routed item)? Proposal: ");
    assert.equal(utf8Bytes(ad("a".repeat(n2)).prompt), C1_PROMPT_MAX);
    assert.throws(() => ad("a".repeat(n2 + 1)), RangeError);
  });
  test("1000 seeded random proposals pass pew's validateCheckpoint (both checkpoints)", () => {
    const rng = new Rng(20261218);
    const alphabet = ["a", "Z", " ", "\n", "\r", "|", "`", "#", "*", "\\", "é", "日本", "😀", "\u2028", "\u0000", "\ud800", "-", ">", "<", "]", "["];
    const raw = (max: number): string => Array.from({ length: rng.int(0, max) }, () => rng.pick(alphabet)).join("");
    const text = (max: number): string => raw(max).split(/\r\n|[\r\n\u0085\u2028\u2029]/).map((l) => `${l}ZQ`).join("\n");
    const cfg = defaultConfig();
    for (let n = 0; n < 1000; n++) {
      const addPaths = Array.from({ length: rng.int(0, 8) }, (_, i) => P(`src/${raw(6)}${i}.ts`, rng.chance(0.3) ? "test" : "file"));
      const r = ruling({
        answer: text(4000), assessment: text(4000), baseline: raw(300), decision: raw(300), wouldChange: text(500),
        escalate: rng.chance(0.5), escalateReason: text(200), addPaths, impactedIds: Array.from({ length: rng.int(0, 5) }, () => raw(5)),
        options: rng.chance(0.5) ? [{ title: text(200), consequence: text(500) }, { title: text(200), consequence: text(500) }] : [],
      });
      const md = proposalMarkdown(input({ question: question({ question: text(1000), evidence: text(2000), proposedDefault: text(1000) }), ruling: r, cfg }));
      assertStructure(md, `proposal ${n}`);
      const s = shiftCheckpoint("q3", 3, "s1", path, md);
      assert.doesNotThrow(() => validateCheckpoint(pewInput(s)), `seed round ${n}`);
      assert.ok(utf8Bytes(JSON.stringify(s.context)) <= C1_CONTEXT_MAX);
      const items = Array.from({ length: rng.int(0, 5) }, (_, i) => item(i + 1, {
        ruling: r, question: question({ question: text(1000) }), why: text(500), route: rng.pick(["owner", "guardian"] as const),
        disposition: rng.pick(["adjustment", "backlog", "moot", "as_built"] as const),
      }));
      const am = adjustProposal({ run: raw(30), items, adjustment: rng.chance(0.5) ? { goal: text(300), rationale: text(500), ids: ["q1"] } : null, cfg });
      assertStructure(am, `adjust ${n}`);
      const a = adjustCheckpoint(rng.int(0, 5), "/work/launch/proposals/adjust.md", am);
      assert.doesNotThrow(() => validateCheckpoint(pewInput(a)), `adjust round ${n}`);
    }
  });
});

// What the core prints of a model's text, against the renderers it is read with: pi's own Markdown component (pi-tui at the version of
// checks/npm) and cmark-gfm, GitHub's parser.
//  - A text on one line (`inline`, `code`), in each place where the core prints one and in whole documents: the document must render
//    exactly as it does with a plain word there, the word replaced by `oneLine` of the text: no style, block, link or math appears, and
//    no character goes missing.
//  - Such a line cut to a length (`cutLine`): it must render as the start of the whole line and "…".
//  - An overview.md as the view shows it (`makeOverviewRenderer`, with pi's components): whatever its brief leaves open, the core's section
//    and the footer must be the lines they are alone, and nothing may steer the terminal. In the file, which GitHub shows as one text, only
//    what `tidyBrief` closes is kept from them.
//  - The documents of this repository: `tidyBrief` must leave them as they are.
// TEXTS sets how many random texts are tried, SEED which.
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { makeOverviewRenderer } from "../../packages/pi-sdlc/src/adapter/overview-view.ts";
import { appendOverviewSection, askedDesign, c1Checkpoint, overviewParts, overviewSection, tidyBrief } from "../../packages/pi-sdlc/src/core/brief.ts";
import { overviewFooter } from "../../packages/pi-sdlc/src/core/overview-footer.ts";
import { adjustProposal, proposalMarkdown } from "../../packages/pi-sdlc/src/core/proposal.ts";
import { cell, cutLine, inline, oneLine, span } from "../../packages/pi-sdlc/src/core/text.ts";
import type { Design, Question, Ruling, Slice } from "../../packages/pi-sdlc/src/core/types.ts";
import { defaultConfig } from "../../packages/pi-sdlc/test/support/config-fixture.ts";
import { BRACKET, CORE_LINES, hostileMarkdown, hostileText, POSITIONS, shortTexts } from "../../packages/pi-sdlc/test/support/hostile-text.ts";
import { designOf, Rng } from "../../packages/pi-sdlc/test/support/sim.ts";

const { MODULES, CMARK_GFM } = process.env;
if (!MODULES || !CMARK_GFM) throw new Error("MODULES (a node_modules with pi-tui) and CMARK_GFM (the program) are required");
const TEXTS = Number(process.env.TEXTS ?? 4000);
const SEED = Number(process.env.SEED ?? 1);
const { Box, Markdown, Text } = await import(pathToFileURL(`${MODULES}/@earendil-works/pi-tui/dist/index.js`).href);

/** Two plain words, for the document that shows what the place itself looks like. */
const WORDS = ["Zqaqz", "Zwbwz"] as const;
type Pair = readonly [string, string];

function pairs(): Pair[] {
  const rng = new Rng(SEED);
  const texts = [
    ...shortTexts(" a1*_~`[]()<>\\$#-=|:.!&@+", 2),
    ...CORE_LINES,
    ...Array.from({ length: TEXTS }, () => hostileText(rng)),
  ].filter((t) => oneLine(t) !== "");
  return texts.map((t) => [t, rng.pick(texts)]);
}

/** The pairs in which neither text is one that the place never gets. */
const without = (tried: readonly Pair[], never?: RegExp): readonly Pair[] => (never === undefined ? tried : tried.filter((p) => !p.some((t) => never.test(oneLine(t)))));

/** The plain words for a pair in a whole document, where a text that starts with a bracket stands in a list item. */
const wordsFor = (p: Pair): Pair => [0, 1].map((i) => (BRACKET.test(oneLine(p[i])) ? "[" : "") + WORDS[i]) as unknown as Pair;

const onOneLine = ([a, b]: Pair): Pair => [oneLine(a), oneLine(b)];
/** The pairs with a text that spells what the core writes. */
const spelled = (tried: readonly Pair[]): Pair[] => tried.filter((p) => p.some((t) => CORE_LINES.includes(t))).map(onOneLine);

/** A design with these two texts. */
const designWith = (a: string, b: string): Design =>
  ({ ...designOf("low"), title: a, tierRationale: b, assumptions: [a, b], alternatives: [{ option: b, whyRejected: a }], riskSignals: [{ signal: "auth_security_trust", path: b, why: a }, { signal: "auth_security_trust", path: a, why: b }] });

/** Every document the owner decides on, with the two texts in each field a model writes: on one line, as code and in a fence. */
function documents([a, b]: Pair): string[] {
  const question: Question = { id: "w1", blocking: true, kind: "gap", question: a, evidence: b, proposedDefault: `first\n${a}` };
  const ruling: Ruling = {
    id: "q3", shiftTier: 3, flags: { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
    addPaths: [{ path: a, role: "file" }], baseline: a, decision: b, answer: a, assessment: b, escalate: true, escalateReason: a, reversibility: "moderate",
    impactedIds: [b], options: [{ title: a, consequence: b }, { title: b, consequence: `first\n${a}` }], wouldChange: `first\n${b}`,
  };
  const slice: Slice = { id: "s1", goal: b, files: ["a.ts"], tests: ["a.test.ts"], check: "npm test", estImplLines: 4, covers: ["R1"] };
  const cfg = defaultConfig();
  const shift = proposalMarkdown({ run: "r", slice, attempt: 1, turn: null, qid: "q3", question, ruling, shift: 3, tier: "low", cfg });
  const adjust = (unassessed: string[]): string => adjustProposal({
    run: "r", cfg, adjustment: { goal: a, rationale: b, ids: ["q3"] }, unassessed,
    items: [{ qid: "q3", question, ruling, shift: 3, route: "owner", disposition: "adjustment", why: b, slice }],
  });
  const withFooter = (text: string, path: string): string[] => [text, overviewFooter(text, path).summary];
  return [
    ...withFooter(shift, "/p/q3.md"), ...withFooter(adjust([]), "/p/adjust.md"), ...withFooter(adjust([a, b]), "/p/adjust.md"),
    askedDesign(designWith(a, b), "low"),
  ];
}
const DOCUMENTS = "the whole documents and their footers: proposals, adjustments, design.md";

/** `make` of the plain words for each pair, made once per shape. */
function plainFor<T>(make: (words: Pair) => T): (p: Pair) => { words: Pair; plain: T } {
  const known = new Map<string, T>();
  return (p) => {
    const words = wordsFor(p);
    const key = words.join(" ");
    const plain = known.get(key) ?? make(words);
    known.set(key, plain);
    return { words, plain };
  };
}

/** The lines the core writes that the footer may cut, and the length of what comes before the texts. */
const linesWith = ([a, b]: Pair): [string, number][] => [[`${span(a)} → ${span(b)}`, 0], [`- Goal: ${inline(a)}`, 8], [`# q3: ${inline(a)}`, 6]];
/** Each of these lines, whole and cut at each length. */
const cutsOf = (p: Pair): { whole: string; cuts: string[] }[] => linesWith(p).filter(([l]) => !BRACKET.test(l)).map(([whole, label]) => {
  const n = Array.from(whole).length;
  return { whole, cuts: Array.from({ length: Math.max(0, n - label - 2) }, (_, i) => cutLine(whole, label + 2 + i)) };
});
const CUTS = "a line of the core's, cut at each length";

/** Briefs that may leave anything open, each with a design. */
function briefs(): { brief: string; design: Design }[] {
  const rng = new Rng(SEED + 1);
  // what ends the title or the label of a definition, math, html and fences, or nothing
  const ends = ["]:", "b]:", "]: b", "\"", "a\"", "\"a\"", "'", ")", "(a)", "$$", "\\]", "-->", "?>", "]]>", "</pre>", "```", "~~~", "<b>", "x", "x", ""];
  const text = (): string => (rng.chance(0.7) ? rng.pick(ends) : hostileText(rng));
  return [
    ...FOUND.map((brief) => ({ brief: `# A flag\n\n**Tier** standard.\n\n${brief}`, design: designWith("The database may be dropped", "All users get the role [admin]") })),
    ...Array.from({ length: TEXTS * 2 }, () => ({ brief: hostileMarkdown(rng), design: designWith(text(), text()) })),
  ];
}
/** The briefs that a review found: a scroll region, line-drawing characters, math behind a tab, an element behind an address. */
const FOUND = ["Text.\u001b[1;3r", "Text.\u001b(0", "Text.\u001b)0\u000e", "x\t\\[", "x\t$$", "www.\f<details>", "[a", "<pre>", "[a]: b \"c"];

const ID_LINES = ["", "- ", "2. ", "> ", "- [x] ", "- a\n  - "].map((mark) => `${mark}[AC-2]: Unchanged`);
const ID_LINE = "a definition with a requirement id for its label is shown";
/** Briefs that leave a fence open, at the top level and in a list. */
const OPEN_FENCES = ["```ts\na", "~~~~\na\n~~~", "- ```\n  a", "- a\n\n  ```\n  b\n", "1. ```\n   a\n   ```\n2. ```\n   b", "1. ```sh\n   a\n   ```\n\nb"];

/** Fails with the first few texts that render as something else. */
function noneOf(wrong: readonly string[], tried: number): void {
  assert.equal(wrong.length, 0, `${wrong.length} of ${tried} render as something else:\n${wrong.slice(0, 5).join("\n\n")}`);
}

// ---- pi ----

const STYLES = ["heading", "link", "linkUrl", "code", "codeBlock", "codeBlockBorder", "quote", "quoteBorder", "hr", "listBullet", "bold", "italic", "strikethrough", "underline"];
const OPEN = 0x10f000;
const CLOSE = 0x10f100;
/** A theme that writes each style as a pair of private characters no generated text has. */
const theme = Object.fromEntries(STYLES.map((name, i) => [name, (s: string) => String.fromCodePoint(OPEN + i) + s + String.fromCodePoint(CLOSE + i)]));

const trimmed = (lines: string[]): string[] => lines.map((l) => l.trimEnd());
const linesByPi = (markdown: string): string[] => trimmed(new Markdown(markdown, 0, 0, theme).render(600));

const entry = makeOverviewRenderer({ Box, Text, Markdown, getMarkdownTheme: () => theme });
/** The lines of the entry in the session, without the box's margin. */
const linesOfEntry = (path: string, text: string): string[] =>
  trimmed((entry({ data: { path, text } }, { expanded: false }, {}) as { render(width: number): string[] }).render(602)).slice(1, -1).map((l) => l.slice(1));
/** What pi writes for colours and links. */
const OWN_SEQUENCES = /\u001b\[[\d;]*m|\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const STEERS = /(?![\t\n])\p{Cc}|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/** What pi shows: each character with the styles it has. */
interface Shown { readonly text: string; readonly styles: string[] }
function shownByPi(markdown: string): Shown {
  const depth = STYLES.map(() => 0);
  const styles: string[] = [];
  let text = "";
  let style = "";
  for (const line of linesByPi(markdown)) {
    for (const c of `${line}\n`) {
      const cp = c.codePointAt(0) as number;
      if (cp >= OPEN) {
        depth[cp >= CLOSE ? cp - CLOSE : cp - OPEN] += cp >= CLOSE ? -1 : 1;
        style = STYLES.filter((_, i) => depth[i] > 0).join(" ");
      } else {
        text += c;
        for (let i = 0; i < c.length; i++) styles.push(style);
      }
    }
  }
  return { text, styles };
}

/** `plain` with the words replaced by the texts, each in its word's style. */
function filled(plain: Shown, texts: Pair, words: Pair = WORDS): Shown {
  let text = "";
  const styles: string[] = [];
  for (let i = 0; i < plain.text.length;) {
    const w = words.findIndex((word) => plain.text.startsWith(word, i));
    const piece = w < 0 ? plain.text[i] : oneLine(texts[w]);
    text += piece;
    for (let k = 0; k < piece.length; k++) styles.push(plain.styles[i]);
    i += w < 0 ? 1 : words[w].length;
  }
  return { text, styles };
}

/** The first difference in words, or null. */
function differs(got: Shown, want: Shown): string | null {
  if (got.text !== want.text) return `shows ${JSON.stringify(got.text)}\nnot   ${JSON.stringify(want.text)}`;
  const at = got.styles.findIndex((s, i) => s !== want.styles[i]);
  return at < 0 ? null : `shows ${JSON.stringify(got.text.slice(at, at + 20))} as "${got.styles[at]}", not "${want.styles[at]}"`;
}

describe("pi's Markdown component", () => {
  const tried = pairs();
  for (const { name, doc, never } of POSITIONS) {
    test(name, () => {
      const plain = shownByPi(doc(...WORDS));
      const wrong: string[] = [];
      for (const p of without(tried, never)) {
        const why = differs(shownByPi(doc(inline(p[0]), inline(p[1]))), filled(plain, p));
        if (why !== null) wrong.push(`${JSON.stringify(p)} ${why}`);
      }
      noneOf(wrong, tried.length);
    });
  }

  test(DOCUMENTS, () => {
    const some = [...spelled(tried), ...tried.slice(-Math.ceil(TEXTS / 10)).map(onOneLine)];
    const plainOf = plainFor((words) => documents(words).map(shownByPi));
    const wrong: string[] = [];
    for (const p of some) {
      const { words, plain } = plainOf(p);
      documents(p).forEach((d, i) => {
        const why = differs(shownByPi(d), filled(plain[i], p, words));
        if (why !== null) wrong.push(`${JSON.stringify(p)} document ${i} ${why}`);
      });
    }
    noneOf(wrong, some.length);
  });

  test("a table cell (cell: ledger.md, report.md): its text is plain, no style shows, and the cell holds all of it", () => {
    const wrong: string[] = [];
    for (const p of without(tried, undefined)) {
      const shown = shownByPi(`| x | y |\n| --- | --- |\n| ${cell(p[0])} | ${cell(p[1])} |\n`);
      const rows = shown.text.split("\n").filter((l) => l.startsWith("│"));
      const body = rows[rows.length - 1] ?? "";
      const cells = body.split("│").slice(1, -1).map((c) => c.trim());
      const styled = shown.styles.some((s) => s !== "" && s !== "bold");
      if (styled || body === "" || cells.length !== 2 || cells[0] !== oneLine(p[0]) || cells[1] !== oneLine(p[1])) {
        wrong.push(`${JSON.stringify(p)} shows ${JSON.stringify(body)}${styled ? " with a style" : ""}`);
      }
    }
    noneOf(wrong, tried.length);
  });

  test(CUTS, () => {
    const some = tried.slice(-Math.ceil(TEXTS / 20));
    const wrong: string[] = [];
    for (const { whole, cuts } of some.flatMap(cutsOf)) {
      const all = shownByPi(whole);
      for (const cut of cuts) {
        const got = shownByPi(cut);
        const end = got.text.lastIndexOf("…");
        const why = differs({ text: got.text.slice(0, end), styles: got.styles.slice(0, end) }, { text: all.text.slice(0, end), styles: all.styles });
        if (why !== null || got.text.slice(end) !== "…\n") wrong.push(`${JSON.stringify(cut)} ${why}`);
      }
    }
    noneOf(wrong, some.length);
  });

  test("the core's section of an overview and its footer in the view, after a brief that may leave anything open", () => {
    const path = "/launch/overview.md";
    const wrong: string[] = [];
    const some = briefs();
    for (const { brief, design } of some) {
      const text = appendOverviewSection(brief, design);
      const { summary, pointer } = overviewFooter(text, path);
      const alone = [...linesByPi(overviewSection(design)), ...linesByPi(summary), pointer];
      const got = linesOfEntry(path, text);
      if (alone.some((l, i) => l !== got[got.length - alone.length + i])) wrong.push(`${JSON.stringify([brief, design.assumptions])} shows ${JSON.stringify(got)}`);
      if (STEERS.test(text) || STEERS.test(got.join("\n").replace(OWN_SEQUENCES, ""))) wrong.push(`${JSON.stringify(brief)} steers the terminal`);
    }
    noneOf(wrong, some.length);
  });

  test("the first owner question as a background run posts it: a title that starts a comment hides nothing", () => {
    const { name, prompt, context } = c1Checkpoint({ ...designOf("low"), title: "Strip <!-- comments" }, "critical", "/launch/overview.md", "`-->` is dropped.");
    const shown = linesByPi(`Workflow x checkpoint ${name}: ${prompt}\nContext: ${JSON.stringify(context)}\nRespond with workflow_respond.`).join("\n");
    assert.ok(shown.includes("Strip < !-- comments at tier critical? Overview: /launch/overview.md"), shown);
  });

  test(ID_LINE, () => {
    for (const line of ID_LINES) assert.ok(linesByPi(tidyBrief(line)).join("\n").includes("[AC-2]: Unchanged"), line);
  });
});

describe("the documents of this repository", () => {
  const root = new URL("../../", import.meta.url).pathname;
  const documents = globSync("{README,todo,docs/**/*,packages/**/*}.md", { cwd: root });

  test("tidyBrief leaves them as they are, but for control characters", () => {
    assert.ok(documents.length > 30 && documents.includes("README.md"), documents.join(" "));
    for (const name of documents) {
      const text = readFileSync(root + name, "utf8");
      assert.equal(tidyBrief(text), text.replace(/[^\P{Cc}\t\n]/gu, ""), name);
    }
  });

  test("the overview of an older version is shown in two parts", () => {
    const parts = overviewParts(readFileSync(`${root}docs/pre-designed/pi-sdlc-followups-0.5/f3-witness-commands/02-overview.md`, "utf8"));
    assert.equal(parts.length, 2);
    assert.match(parts[1], /^## Design assumptions\n\n- [^#]*\n\n## Risk signals\n[^#]*$/);
  });
});

// ---- GitHub ----

/** A mail address that links to itself: GitHub looks for them in the text after its escapes are gone, so no escape stops it. What the
 * link does is what it shows. */
const MAIL = /<a href="(?:mailto:)?([^"<>]*@[^"<>]*)">\1<\/a>/g;
const html = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The documents as cmark-gfm's HTML, one process for all of them. */
function shownByGitHub(docs: readonly string[]): string[] {
  const args = ["--unsafe", "-t", "html", ...["footnotes", "table", "strikethrough", "autolink", "tasklist"].flatMap((e) => ["-e", e])];
  const { stdout, status, error } = spawnSync(CMARK_GFM as string, args, { input: docs.join("\n\n<!--next-->\n\n"), encoding: "utf8", maxBuffer: 2 ** 30 });
  if (status !== 0) throw error ?? new Error(`cmark-gfm exited with ${status}`);
  return stdout.split("<!--next-->").map((s) => s.trim().replace(MAIL, "$1"));
}

describe("cmark-gfm, GitHub's parser", () => {
  const tried = pairs();
  for (const { name, doc } of POSITIONS) {
    test(name, () => {
      const [plain] = shownByGitHub([doc(...WORDS)]);
      const got = shownByGitHub(tried.map((p) => doc(inline(p[0]), inline(p[1]))));
      const wrong: string[] = [];
      tried.forEach((p, i) => {
        const want = plain.replace(/Zqaqz|Zwbwz/g, (w) => html(oneLine(p[w === WORDS[0] ? 0 : 1])));
        if (got[i] !== want) wrong.push(`${JSON.stringify(p)} shows ${got[i]}\nnot ${want}`);
      });
      noneOf(wrong, tried.length);
    });
  }

  test(DOCUMENTS, () => {
    const some = [...spelled(tried), ...tried.slice(-Math.ceil(TEXTS / 2)).map(onOneLine)];
    const plainOf = plainFor((words) => shownByGitHub(documents(words)));
    const got = shownByGitHub(some.flatMap(documents));
    const wrong: string[] = [];
    let at = 0;
    for (const p of some) {
      const { words, plain } = plainOf(p);
      plain.forEach((d, i) => {
        const want = d.replace(/\[?Zqaqz|\[?Zwbwz/g, (w) => html(oneLine(p[words.indexOf(w)])));
        if (got[at] !== want) wrong.push(`${JSON.stringify(p)} document ${i} shows ${got[at]}\nnot ${want}`);
        at++;
      });
    }
    noneOf(wrong, some.length);
  });

  test(CUTS, () => {
    const lines = tried.slice(-Math.ceil(TEXTS / 4)).flatMap(cutsOf);
    const got = shownByGitHub(lines.flatMap(({ whole, cuts }) => [whole, ...cuts]));
    const wrong: string[] = [];
    let at = 0;
    for (const { cuts } of lines) {
      const all = got[at++];
      for (const cut of cuts) {
        const shown = got[at++];
        const end = shown.lastIndexOf("…");
        if (!all.startsWith(shown.slice(0, end)) || !/^…(<\/\w+>|\n)+$/.test(shown.slice(end))) wrong.push(`${JSON.stringify(cut)} shows ${shown}\nof ${all}`);
      }
    }
    noneOf(wrong, lines.length);
  });

  test("a table cell (cell: ledger.md, report.md): each cell holds its text, as the escaped text is shown", () => {
    const rows = tried.map((p) => `| ${cell(p[0])} | ${cell(p[1])} |`).join("\n");
    const [got] = shownByGitHub([`| x | y |\n| --- | --- |\n${rows}\n`]);
    const shown = [...got.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    const want = tried.flatMap((p) => [html(oneLine(p[0])), html(oneLine(p[1]))]);
    const wrong: string[] = [];
    want.forEach((w, i) => { if (shown[i] !== w) wrong.push(`${JSON.stringify(tried[i >> 1])} shows ${shown[i]}\nnot ${w}`); });
    assert.equal(shown.length, want.length, "one td per cell");
    noneOf(wrong, tried.length);
  });

  test("the core's section in the file, after a brief that leaves a fence open", () => {
    const design = designWith("[a]: b", "~~~");
    const [alone] = shownByGitHub([overviewSection(design)]);
    for (const brief of OPEN_FENCES) assert.ok(shownByGitHub([appendOverviewSection(brief, design)])[0].endsWith(alone), brief);
  });

  test(ID_LINE, () => {
    for (const line of ID_LINES) assert.ok(shownByGitHub([tidyBrief(line)])[0].includes("[AC-2]: Unchanged"), line);
  });
});

// `inline` against the renderers its text is read with: pi's own Markdown component (pi-tui at the version of checks/npm) and
// cmark-gfm, GitHub's parser. For each hostile text in each place where the core prints one, the document must render exactly
// as it does with a plain word there, the word replaced by `oneLine` of the text: no style, block, link or math appears, and
// no character goes missing. TEXTS sets how many random texts are tried, SEED which.
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { overviewSections } from "../../packages/pi-sdlc/src/core/brief.ts";
import { overviewFooter } from "../../packages/pi-sdlc/src/core/overview-footer.ts";
import { adjustProposal, proposalMarkdown } from "../../packages/pi-sdlc/src/core/proposal.ts";
import { inline, oneLine } from "../../packages/pi-sdlc/src/core/text.ts";
import type { Question, Ruling, Slice } from "../../packages/pi-sdlc/src/core/types.ts";
import { defaultConfig } from "../../packages/pi-sdlc/test/support/config-fixture.ts";
import { DISPLAY_MATH, hostileText, POSITIONS, shortTexts } from "../../packages/pi-sdlc/test/support/hostile-text.ts";
import { designOf, Rng } from "../../packages/pi-sdlc/test/support/sim.ts";

const { MODULES, CMARK_GFM } = process.env;
if (!MODULES || !CMARK_GFM) throw new Error("MODULES (a node_modules with pi-tui) and CMARK_GFM (the program) are required");
const TEXTS = Number(process.env.TEXTS ?? 4000);
const SEED = Number(process.env.SEED ?? 1);
const { Markdown } = await import(pathToFileURL(`${MODULES}/@earendil-works/pi-tui/dist/index.js`).href);

/** Two plain words, for the document that shows what the place itself looks like. */
const WORDS = ["Zqaqz", "Zwbwz"] as const;
type Pair = readonly [string, string];

function pairs(): Pair[] {
  const rng = new Rng(SEED);
  const texts = [
    ...shortTexts(" a1*_~`[]()<>\\$#-=|:.!&@+", 2),
    ...Array.from({ length: TEXTS }, () => hostileText(rng)),
  ].filter((t) => oneLine(t) !== "");
  return texts.map((t) => [t, rng.pick(texts)]);
}

/** The pairs in which neither text is one that the place never gets. */
const without = (tried: readonly Pair[], never?: RegExp): readonly Pair[] => (never === undefined ? tried : tried.filter((p) => !p.some((t) => never.test(oneLine(t)))));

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

/** What pi shows: each character with the styles it has. */
interface Shown { readonly text: string; readonly styles: string[] }
function shownByPi(markdown: string): Shown {
  const depth = STYLES.map(() => 0);
  const styles: string[] = [];
  let text = "";
  let style = "";
  for (const line of new Markdown(markdown, 0, 0, theme).render(600) as string[]) {
    for (const c of `${line.trimEnd()}\n`) {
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
function filled(plain: Shown, texts: Pair): Shown {
  let text = "";
  const styles: string[] = [];
  for (let i = 0; i < plain.text.length;) {
    const w = WORDS.findIndex((word) => plain.text.startsWith(word, i));
    const piece = w < 0 ? plain.text[i] : oneLine(texts[w]);
    text += piece;
    for (let k = 0; k < piece.length; k++) styles.push(plain.styles[i]);
    i += w < 0 ? 1 : WORDS[w].length;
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

  test("the whole documents and their footers: proposals, adjustments, the overview's sections", () => {
    const documents = (a: string, b: string): string[] => {
      const question: Question = { id: "w1", blocking: true, kind: "gap", question: a, evidence: b, proposedDefault: a };
      const ruling: Ruling = {
        id: "q3", shiftTier: 3, flags: { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
        addPaths: [], baseline: "ms", decision: "s", answer: a, assessment: b, escalate: true, escalateReason: a, reversibility: "moderate",
        impactedIds: ["R1"], options: [{ title: a, consequence: b }, { title: b, consequence: a }], wouldChange: a,
      };
      const slice: Slice = { id: "s1", goal: b, files: ["a.ts"], tests: ["a.test.ts"], check: "npm test", estImplLines: 4, covers: ["R1"] };
      const cfg = defaultConfig();
      const shift = proposalMarkdown({ run: "r", slice, attempt: 1, turn: null, qid: "q3", question, ruling, shift: 3, tier: "low", cfg });
      const adjust = adjustProposal({
        run: "r", cfg, adjustment: { goal: a, rationale: b, ids: ["q3"] },
        items: [{ qid: "q3", question, ruling, shift: 3, route: "owner", disposition: "adjustment", why: b, slice }],
      });
      const design = { ...designOf("low"), assumptions: [a, b], riskSignals: [{ signal: "auth_security_trust" as const, path: "a.ts", why: a }] };
      return [shift, overviewFooter(shift, "/p/q3.md").summary, adjust, overviewFooter(adjust, "/p/adjust.md").summary, overviewSections(design)];
    };
    const plain = documents(...WORDS).map(shownByPi);
    const some = without(tried.slice(-Math.ceil(TEXTS / 10)), DISPLAY_MATH);
    const wrong: string[] = [];
    for (const p of some) {
      documents(oneLine(p[0]), oneLine(p[1])).forEach((d, i) => {
        const why = differs(shownByPi(d), filled(plain[i], p));
        if (why !== null) wrong.push(`${JSON.stringify(p)} document ${i} ${why}`);
      });
    }
    noneOf(wrong, some.length);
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
});

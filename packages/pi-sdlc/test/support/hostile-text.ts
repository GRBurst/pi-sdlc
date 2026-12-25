// Text a model could write to be read as markdown, and the places where the core prints such a text (`inline`). Shared by the
// pure tests (test/text.test.ts) and by the check that renders the result (checks/inline-render).
import type { Rng } from "./sim.ts";

/** Every ASCII punctuation character, what emphasis and links look at beside them, and the blanks `oneLine` folds. */
const CHARS = [
  ..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~", ..."*_~`[]()<>\\$#-=|:.!&@", "a", "b", "x", "a", "1", "0", " ", " ", " ", " ", " ", " ",
  "é", "日", "。", "“", "…", "😀", "\n", "\t", "\u00a0", "\u200b",
];

/** Whole openers, closers and near misses of every construct. */
const FRAGMENTS = [
  "# ", "## h", "###### h", " #", " ##", "#", "- ", "+ ", "* ", "-", "1. ", "1) ", "12.", "0)", "> ", ">", "---", "- - -", "***", "* * *", "___", "_ _ _", "===", "=", "--",
  "|", "|-|", "|---|", ":-:", ":-", "-:", "a | b", "| a |", "```", "```js", "~~~", "`", "``", "`a`", "~", "~~", "~a~", "~~a~~", " ~a", "a~ ",
  "*", "**", "***a***", "*a*", "**a**", " *a", "a* ", " * ", "_", "__", "_a_", "__a__", "a_b", "a_b_c", " _a", "a_ ", " _ ", "2*3*4", "*。a*", "。_a_。",
  "[", "]", "[]", "[ ] ", "[x] ", "[a]", "[b]", "[a b]", "[a](http://e.x)", "](http://e.x)", "](", "(b)", "(", ")", "[a][b]", "[a]: http://e.x", "[^1]", "[^1]: n", "![", "![i](http://e.x/i.png)", "!",
  "<", ">", "<b>", "</b>", "<b", "<!--", "-->", "<!-- a -->", "<?x?>", "<![CDATA[x]]>", "<!X>", "<http://e.x>", "<m@e.co>", "<3@e.co>", "<a href=\"http://e.x\">", "<script>", "<br/>", "a < b", "<=",
  "http://e.x", "https://e.co/a_b_c", "HTTPS://E.CO", "http:", "//e.x", "ftp://e.x/", "www.", "www.e.co", "WWW.e.co", "(www.e.co)", "m@e.co", "a.b+c@e.co.", "p@1.2.3", "mailto:m@e.co", "xmpp:m@e.co/r", "@", "m@", "@e.co",
  "&", "&amp;", "&#35;", "&#x23;", "&lt;b&gt;", "&copy", "&am", "p;", "#35;", ";",
  "\\", "\\\\", "\\*", "\\(", "\\)", "\\[", "\\]", "\\(x\\)", "\\[x\\]", "\\$", "\\a", "\\frac{a}{b}", "\\`", "\\<b>",
  "$", "$$", "$x$", "$$x$$", "$x^2", "$5", " $ ", "$HOME", "$`x`$", "{", "}", "{#a}", "^", "^a^", "==a==", ":a:", ":::", "\"", "'", "%", "+",
  "a", "b", "x", "word", "1", "0..20", "é", "日本", "。", "“a”", "…", " ", " ", " ", "\n", "\t",
];

/** A text that is not blank: single characters, or fragments with or without blanks between them. */
export function hostileText(rng: Rng): string {
  for (;;) {
    const chars = rng.chance(0.4);
    const parts = Array.from({ length: rng.int(1, chars ? 20 : 7) }, () => rng.pick(chars ? CHARS : FRAGMENTS));
    const text = parts.join(!chars && rng.chance(0.3) ? " " : "");
    if (/[^\s\u200b]/.test(text)) return text;
  }
}

/** The text a renderer shows for an escaped one: a backslash before ASCII punctuation is an escape. */
export const withoutEscapes = (escaped: string): string => escaped.replace(/\\([!-/:-@[-`{-~])/g, "$1");

/** Every text of 1 to `length` characters of `alphabet` that neither starts nor ends with a blank. */
export function* shortTexts(alphabet: string, length: number): Generator<string> {
  for (const head of alphabet) {
    if (length > 1) for (const tail of shortTexts(alphabet, length - 1)) yield head + tail;
    yield head;
  }
}

/** A place where the core prints two of these texts, `a` and `b` already escaped; `never`: what it does not print there. */
export interface Position { readonly name: string; readonly doc: (a: string, b: string) => string; readonly never?: RegExp }

/** The start of pi's display math: at the start of a paragraph no escape stops it, and proposal.ts prints such a text in a fence. */
export const DISPLAY_MATH = /^\s*\\\[/;

export const POSITIONS: readonly Position[] = [
  { name: "a paragraph of its own, then another (proposal.ts block)", doc: (a, b) => `Evidence:\n\n${a}\n\nThe worker's default:\n\n${b}\n`, never: DISPLAY_MATH },
  { name: "the line after a paragraph's (overview-footer.ts, the question)", doc: (a, b) => `**Question**\n${a}\n\n**Proposed decision**\n\`ms\` → \`s\`\n- ${b}\n` },
  { name: "a heading (proposal.ts)", doc: (a, b) => `# Shift proposal q3: ${a}\n\n### q4: ${b}\n` },
  { name: "a bullet (brief.ts)", doc: (a, b) => `## Design assumptions\n\n- ${a}\n- ${b}\n` },
  { name: "a bullet, after a label and code spans", doc: (a, b) => `- Slice: \`s1\`: ${a}\n- \`auth\` at \`src/a.ts\`: ${b}\n- Items: \`q4\`\n` },
  { name: "a bullet, once bare and once in brackets (phase-finalize.ts, report.ts)", doc: (a, b) => `- ${a} (rejected: ${b})\n- q3: ${b} (assessed: ${a})\n` },
  { name: "an option: bold, and the text under it (proposal.ts)", doc: (a, b) => `1. **${a}**\n   ${b}\n2. **${b}**\n   ${a}\n` },
  { name: "a second line after code spans (proposal.ts why)", doc: (a, b) => `S2: \`humanAt.shift2\` is \`high\`.\nEscalated by the guardian: ${a}\n\n- Escalated by the guardian: ${b}\n` },
  { name: "under link definitions a brief wrote", doc: (a, b) => `[a]: http://e.x "t"\n[b]: http://e.x\n[a b]: http://e.x\n[x]: http://e.x\n[^1]: note\n\n- ${a}\n- ${b}\n` },
];

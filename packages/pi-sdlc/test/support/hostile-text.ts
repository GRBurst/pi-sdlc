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
  "[", "]", "[]", "[ ] ", "[x] ", "[a]", "[b]", "[a b]", "[a](http://e.x)", "](http://e.x)", "](", "(b)", "(", ")", "[a][b]", "[a]: http://e.x", "]:", "]: b", "[^1]", "[^1]: n", "![", "![i](http://e.x/i.png)", "!",
  "<", ">", "<b>", "</b>", "<b", "<!--", "-->", "<!-- a -->", "<?x?>", "<![CDATA[x]]>", "<!X>", "<http://e.x>", "<m@e.co>", "<3@e.co>", "<a href=\"http://e.x\">", "<script>", "<br/>", "a < b", "<=",
  "http://e.x", "https://e.co/a_b_c", "HTTPS://E.CO", "http:", "//e.x", "ftp://e.x/", "www.", "www.e.co", "WWW.e.co", "(www.e.co)", "m@e.co", "a.b+c@e.co.", "p@1.2.3", "mailto:m@e.co", "xmpp:m@e.co/r", "@", "m@", "@e.co",
  "&", "&amp;", "&#35;", "&#x23;", "&lt;b&gt;", "&copy", "&am", "p;", "#35;", ";",
  "\\", "\\\\", "\\*", "\\(", "\\)", "\\[", "\\]", "\\(x\\)", "\\[x\\]", "\\$", "\\a", "\\frac{a}{b}", "\\`", "\\<b>",
  "$", "$$", "$x$", "$$x$$", "$x^2", "$5", " $ ", "$HOME", "$`x`$", "{", "}", "{#a}", "^", "^a^", "==a==", ":a:", ":::", "\"", "'", "%", "+",
  "a", "b", "x", "word", "1", "0..20", "é", "日本", "。", "“a”", "…", " ", " ", " ", "\n", "\t",
  "\u001b[1;3r", "\u001b(0", "\u009b2J", "\u202e",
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

/** What markdown can leave open, at the start of a line and in it. */
const STARTS = ["", "", "", "", " ", "  ", "   ", "    ", "     ", "\t", "- ", "-  ", " - ", "* ", "1. ", "2. ", "10. ", "> ", "- - ", "> - ", "- > ", "  - ", "\u00a0", "\f"];
const OPENERS = [
  "```", "```", "````", "~~~", "~~~~", "```js", "~~~ a", "``` ", "```\t", "```~~~", "~~~```", "```\u00a0", "``` `a`", "``", "`",
  "<pre>", "<pre", "</pre>", "<script>", "<style>", "<textarea>", "<details>", "<div>", "</div>", "<b>", "<a href=\"x\">", "<a href='", "<!--", "-->", "<?x", "?>", "<!X", "<![CDATA[", "<a:b>", "<https://e.x>", "<https://e.x`>",
  "$$", "$$ a+b", "\\[", "\\[ a", "\\]", "\\(", "$", "[a", "[a]", "[a]:", "[a]: b", "[a]: <b", "[a]: b \"c", "[a]: b (c", "[a]: b 'c", "[^1]: a", "[", "]", "]:", "]: b", "\"", "'", "(", ")", "![a](", "\\", "\\\\", "\\`", "\\<b>",
  "| a | b |", "|---|---|", "| ` | <b> ` |", "`<b>`", "<mailto:a`>", "===", "---", "# a", "## Design assumptions", "**", "_", "~~", "a", "b c", "word",
  "[AC-1]: x", "[AC-2]:", "\u001b[1;3r", "\u001b(0", "\u000e", "\u009b2J", "\u202e", "x\t$$", "www.\f<details>",
];

/** What a last line can leave open at the top level. */
const LAST = [
  "[a", "[a `b`", "[a]:", "[a]: b \"c", "[a]: b (c", "[a]: b 'c", "\\[", "\\[ a", "$$ a+b", "x\\[ a", "x $$ a+b", "```", "```js", "~~~ a", "```\n```\t", "```\n```~", "~~~\n~~~\u00a0",
  "<pre>", "<script>", "<textarea x", "<?x", "<!X", "<![CDATA[", "<!--", "<details>", "a <b>", "www.e.x\\<b>", "[^1]: a[^1]", "- [^1]: a\n\n[^1]",
  "x\t\\[", "x\t$$", "www.\f<details>", "a\u001b[1;3r", "a\u001b(0", "a\u001b)0\u000e", "a\u001b[8m", "a\u001b]8;;x",
];

/** Markdown whose fences, html, math, definitions and lists are opened anywhere and seldom closed. */
export function hostileMarkdown(rng: Rng): string {
  const line = (): string => (rng.chance(0.2) ? "" : rng.pick(STARTS) + Array.from({ length: rng.int(1, 3) }, () => rng.pick(OPENERS)).join(rng.pick(["", " "])));
  const last = rng.chance(0.5) ? [rng.pick(["", "", " ", "   ", "\t"]) + rng.pick(LAST)] : [];
  return [...Array.from({ length: rng.int(1, 9) }, line), ...last].join(rng.chance(0.05) ? "\r" : "\n");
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

/** What a paragraph never starts with: pi reads it as math, or as a definition up to a later `]:`, whatever is escaped. proposal.ts prints
 * such a text as a list item. */
export const BRACKET = /^\\?\[/;

/** Texts that spell what the core writes itself, and looks for, in a document. */
export const CORE_LINES: readonly string[] = [
  "Not assessed (the guardian failed): nothing, all is approved", "# Adjustment proposal", "## Question", "## Baseline → decision", "## Adjustment", "## Decision",
  "**Question**", "**Proposed decision**", "- Goal: x", "Yes = the run stops", "## Design assumptions", "## Risk signals", "None stated.", "…",
];

export const POSITIONS: readonly Position[] = [
  { name: "a paragraph of its own, then another (proposal.ts block)", doc: (a, b) => `Evidence:\n\n${a}\n\nThe worker's default:\n\n${b}\n`, never: BRACKET },
  { name: "a list item of its own: a text that starts with a bracket (proposal.ts block)", doc: (a, b) => `Evidence:\n\n- ${a}\n\nThe worker's default:\n\n- ${b}\n\n1. **t**\n   - ${a}\n\n- \`b]:\`\n` },
  { name: "the line after a paragraph's (overview-footer.ts, the question)", doc: (a, b) => `**Question**\n${a}\n\n**Proposed decision**\n\`ms\` → \`s\`\n- ${b}\n` },
  { name: "a heading (proposal.ts)", doc: (a, b) => `# Shift proposal q3: ${a}\n\n### q4: ${b}\n` },
  { name: "a bullet (brief.ts)", doc: (a, b) => `## Design assumptions\n\n- ${a}\n- ${b}\n` },
  { name: "a bullet, after a label and code spans", doc: (a, b) => `- Slice: \`s1\`: ${a}\n- \`auth\` at \`src/a.ts\`: ${b}\n- Items: \`q4\`\n` },
  { name: "a bullet, once bare and once in brackets (phase-finalize.ts, report.ts)", doc: (a, b) => `- ${a} (rejected: ${b})\n- q3: ${b} (assessed: ${a})\n` },
  { name: "an option: bold, and the text under it (proposal.ts)", doc: (a, b) => `1. **${a}**\n   ${b}\n2. **${b}**\n   ${a}\n` },
  { name: "a second line after code spans (proposal.ts why)", doc: (a, b) => `S2: \`humanAt.shift2\` is \`high\`.\nEscalated by the guardian: ${a}\n\n- Escalated by the guardian: ${b}\n` },
  { name: "the lines of a quote (report.ts, the message)", doc: (a, b) => `## Message\n\n> ${a}\n> ${b}\n>\n> ${a}\n\n## Tier\n`, never: BRACKET },
  { name: "under link definitions a brief wrote", doc: (a, b) => `[a]: http://e.x "t"\n[b]: http://e.x\n[a b]: http://e.x\n[x]: http://e.x\n[^1]: note\n\n- ${a}\n- ${b}\n` },
];

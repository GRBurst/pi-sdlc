// The one byte helper of the core (spec §8; review note N3). Pure: the core has no host text encoder
// (`types: []`), so every byte cap of it counts through `utf8Bytes`, and the hashes read the bytes
// `utf8Encode` gives. A lone surrogate is U+FFFD (3 bytes), as a host encoder writes it.

/** UTF-8 encoding of a string, by hand; a lone surrogate encodes as U+FFFD. */
export function utf8Encode(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    let cp = ch.codePointAt(0) as number;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

/** The number of bytes of `text` in UTF-8: `utf8Encode(text).length` without the array. */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    // A lone surrogate (0xd800-0xdfff) is a 3-byte U+FFFD, like any code point below 0x10000.
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Free text (a goal, a claim, hunk context, a tool's stderr) as one line: whitespace runs and every unsafe
 * character (C0/C1 controls, U+2028/U+2029, zero-width U+200B–U+200D, the bidi marks LRM/RLM/ALM, embeddings, overrides and isolates) become one blank; trimmed. */
export const oneLine = (s: string): string => s.replace(/[\s\p{Cc}\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();

/** What in a line of prose could begin or end markup, for pi's Markdown view (marked and pi's own math) and for GitHub. What needs two
 * ends is stopped at one of them, the one that prose has less often. "(" and "[" stay: pi reads "\(" and "\[" as math. */
const INLINE_MARKUP = [
  /\\(?=[!-/:-@[-`{-~]|$)/, // an escape, also of what the caller writes next
  /[`\]$]/, // code; the end of the label of every link, image, definition, footnote and task; math
  // emphasis, both ends: the caller may have opened it (an option's title is bold), and marked pairs some that CommonMark does not
  /(?!(?<= )\* )\*/, // but not one between blanks
  /(?!(?<= )_ |(?<=[A-Za-z0-9])_[A-Za-z0-9])_/, // nor inside a word
  /(?<! )~|~$/, // the end of a strikethrough; a fence; GitHub looks past a "~" for the end of the caller's bold
  /<(?! )/, // html, an address in angle brackets; "<=" too: marked looks for a tag's ">" across other markup
  /(?<=<)!/, // a comment, also in html that is open around the text, where an escape does not count
  /&(?=#?[A-Za-z0-9]+;)/, // an entity
  /:(?=\/\/)|(?<=www)\.|(?<=[\w.+-])@(?=[\w-]*\.)/, // a bare address: a URL, www, a mail address
  /(?<=^\[)\^/, // a footnote's text: GitHub takes "\]" for the end of its label too
  /(?<![^ ])#(?=#*$)/, // the end of a heading, which is not shown
];
/** What only a line of prose starts with: a heading, a quote, a list item, a rule or what makes a heading or a table's head of the line above. */
const LINE_START_MARKUP = [
  /^#(?=#{0,5} )|^>|^[-+](?= |$)|(?<=^\d{1,9})[.)](?= |$)/, // a heading, a quote, a list item
  /^=(?==*$)|^[-:|](?=[-:| ]*$)/, // the whole line: a rule, or what makes the line above a heading or a table's head
];
const escapeWith = (rules: readonly RegExp[]): RegExp => new RegExp(rules.map((r) => r.source).join("|"), "g");
const MARKUP = escapeWith([...INLINE_MARKUP, ...LINE_START_MARKUP]);
/** A table cell is never at the start of a line: only the rules of the text inside it. */
const CELL_MARKUP = escapeWith(INLINE_MARKUP);

/** Free text as one line of prose that no renderer reads as markup, wherever it stands in a line: `oneLine`, then a backslash before
 * each character that could begin or end some (`MARKUP`), and before no other, so that the text stays readable. A text that starts with
 * `[` or `\[` must not start a paragraph (proposal.ts, `block`). The core's one escape for model text it prints into markdown (the
 * guardian's proposals, the report, design.md and the other artifacts). checks/inline-render renders its results with
 * pi and with GitHub's parser. */
export const inline = (s: string): string => oneLine(s).replace(MARKUP, "\\$&");

/** An inline code span: one line, fenced by a backtick run longer than any inside, and by two where pi would read display math: it looks for
 * that from a paragraph's second character on, so behind one backtick. */
export function code(s: string): string {
  const t = oneLine(s);
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(Math.max(longest + 1, /^(?:\$\$|\\\[)/.test(t) ? 2 : 1));
  return t.startsWith("`") || t.endsWith("`") ? `${fence} ${t} ${fence}` : `${fence}${t}${fence}`;
}

/** A markdown table cell: the text escaped as `inline` does, but for the rules of a line's start (a cell is never at one), then each `|`
 * escaped, so that it does not end the cell. The core's one table cell (`ledger.md`, `report.md`). */
export const cell = (s: string): string => oneLine(s).replace(CELL_MARKUP, "\\$&").replaceAll("|", "\\|");

/** A code span; an empty text is `-` (an empty span is no span). The core's one rendering of identifiers and paths. */
export const span = (s: string): string => (oneLine(s) === "" ? "-" : code(s));

/** An escape, a code span (its backticks, its text), backticks that open none, or a character. */
const PIECE = /\\[!-/:-@[-`{-~]|(`+)(?!`)([^]*?[^`])\1(?!`)|`+|[^]/gu;

/** A line of markdown cut to at most `max` characters, `…` the last of them, so that the cut opens nothing: an escape stays whole or
 * goes, and a code span is closed again, or goes when there is no room for any of its text. */
export function cutLine(line: string, max: number): string {
  if (line.length <= max || Array.from(line).length <= max) return line;
  let out = "";
  let room = max - 1;
  for (const [piece, ticks, text] of line.matchAll(PIECE)) {
    const size = Array.from(piece).length;
    if (size > room) {
      if (ticks === undefined) break;
      const pad = text.startsWith(" ") ? " " : ""; // `code` pads a text beside whose end a backtick would stand
      const kept = Array.from(text).slice(0, room - 2 * ticks.length - pad.length).join("");
      if (room - 2 * ticks.length - 2 * pad.length < 1) break;
      return `${out}${ticks}${kept}…${pad}${ticks}`;
    }
    out += piece;
    room -= size;
  }
  return `${out}…`;
}

/** The line ends of model text: CRLF, CR, LF, NEL, LS, PS. */
export const LINE_END = /\r\n|[\r\n\u0085\u2028\u2029]/;

/** The first non-blank line of model text, one-lined (a proposal's title; the stop message of a rejected proposal; the report's backlog). */
export const firstLine = (s: string): string => s.split(LINE_END).map(oneLine).find((l) => l !== "") ?? "";

/** The lines of model text, each `oneLine`d, without the blank lines at its ends. */
export const textLines = (s: string): string[] => withoutBlankEnds(s.split(LINE_END).map(oneLine));

const withoutBlankEnds = (l: readonly string[]): string[] => {
  const full = (x: string): boolean => x.trim() !== "";
  const first = l.findIndex(full);
  return first === -1 ? [] : l.slice(first, l.findLastIndex(full) + 1);
};

/** Lines as a fenced code block: a backtick fence one longer than the longest backtick run in them (at least three, no
 * info string), so the text cannot close it early; `prefix` indents it under a list item (an empty line stays empty). */
export const fenceLines = (l: readonly string[], prefix = ""): string[] => {
  const longest = Math.max(0, ...l.flatMap((x) => x.match(/`+/g) ?? []).map((x) => x.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${prefix}${fence}`, ...l.map((x) => (x === "" ? "" : `${prefix}${x}`)), `${prefix}${fence}`];
};

/** The lines of model text for a code block, whitespace kept (indentation, runs of blanks, tabs): only what cannot be shown
 * safely is removed per line (C0/C1 controls other than a tab, zero-width characters, the bidi marks, embeddings, overrides and
 * isolates; the line ends split the lines first, so no CR is left). Blank lines at both ends are dropped. */
export const rawLines = (s: string): string[] =>
  withoutBlankEnds(s.split(LINE_END).map((x) => x.replace(/[\p{Cc}\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, (c) => (c === "\t" ? c : ""))));

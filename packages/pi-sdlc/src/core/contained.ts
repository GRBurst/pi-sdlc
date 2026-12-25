// Markdown a model wrote that the core shows as markdown and writes its own text after: the brief's overview (its sections follow),
// the design's texts in design.md. Such a text may format itself, but nothing it leaves open may hide or change what follows. A list, a
// quote, a table or a paragraph ends at a blank line and a heading; what does not is a code fence, html (a block, or an element that a
// browser leaves open), pi's display math and, for pi, a link definition, whose label or title may go on for any number of lines.
// So a fence is always closed, and the start of each of the others is shown as text. checks/inline-render measures it with pi and with
// GitHub's parser. Pure.

/** A code fence's first line: at most three blanks, or the marker of a list item with its text no deeper; the run; the info string. */
const FENCE = /^( {0,3}|[-*+] {1,2}| [-*+] |1[.)] )(`{3,}|~{3,})([^\n]*)$/;
/** A line that may start a fence `FENCE` does not know: deeper in a list, or in a quote. It ends with its list or quote. */
const INNER_FENCE = /^[\s>*+.)\d-]+(?:`{3,}|~{3,})/;
/** Display math at the start of a line, or behind its first character: pi looks for it from a paragraph's second character on. */
const MATH = /^( {0,3}|[^ ] {0,3})(\$\$|\\\[)/;
/** A bracket at the start of a line that may start a definition: `]:` follows, or no end on this line. */
const LABEL = /^( {0,3})(\[)(?=(?:[^[\]\\]|\\[^])*(?:\\?$|\]:))/;
const QUOTE = /^ {0,3}>/;
const BLANK = /^[ \t]*$/;

const ESCAPE = /\\[!-/:-@[-`{-~]/;
/** The `<` of a tag, a declaration or an instruction, but not of an address in angle brackets. */
const TAG = /<(?=\/?[A-Za-z]|\?|![A-Za-z[])(?![A-Za-z][\w+.-]*:[^\s<>`]*>)/;
/** A bare address, up to a blank or a `<`: a backslash or a backtick in it is its own. */
const ADDRESS = /(?:www\.|:\/\/)[^ \t\v\f<]*/;
/** A footnote: GitHub prints its text at the end, after the core's. */
const FOOTNOTE = /\[\^/;
const joined = (...parts: RegExp[]): RegExp => new RegExp(parts.map((r) => r.source).join("|"), "g");
const TAGS = joined(ESCAPE, ADDRESS, TAG, FOOTNOTE);
const TAGS_AND_CODE = joined(ESCAPE, /(`+)(?!`)[^]*?[^`]\1(?!`)|`+/, ADDRESS, TAG, FOOTNOTE);
const TAG_NEXT = new RegExp(TAG.source, "y");

/** A piece of a line that is not code: what starts a tag or a footnote escaped, and an address before a tag ended by a blank, as it would
 * take the backslash. */
function shown(piece: string, at: number, line: string): string {
  if (piece === "<") return "\\<";
  if (piece === "[^") return "[\\^";
  if (!/^(?:www|:)/.test(piece)) return piece;
  TAG_NEXT.lastIndex = at + piece.length;
  return TAG_NEXT.test(line) ? `${piece} ` : piece;
}

/** The line with each tag shown as text, whatever stands around it. */
const withoutTags = (line: string): string => line.replace(TAGS, (t, at: number) => shown(t, at, line));

/** Whether what looks like code behind this piece may be none: backticks that open none, for GitHub too, which then misses later code; a
 * code span over a table's cells, which end before it; an address that takes a backtick. */
const unsettles = (piece: string, ticks: string | undefined): boolean =>
  ticks !== undefined ? piece.includes("|") : piece.includes("`") && !piece.startsWith("\\");

/** A line outside a fence with what it could leave open shown as text; code is left alone. `open`: a line above, of the same paragraph,
 * may have opened a code span, so that what looks like code here may be none. */
function prose(line: string, open: boolean): { line: string; open: boolean } {
  // a tab is three blanks for pi and up to four for GitHub: enough to start a fence, or not
  const blanks = line.replace(/^ *\t[ \t]*/, (w) => " ".repeat(w.split("\t").reduce((n, s, i) => n + s.length + (i === 0 ? 0 : 4 - (n % 4)), 0)));
  // two backticks, as math may be behind a first character; a backslash there would escape one of them
  const started = blanks.replace(MATH, (_, before, opener) => `${before === "\\" ? "" : before}\`\`${opener}\`\``).replace(LABEL, "$1``$2``");
  if (open) return { line: withoutTags(started), open };
  let out = "";
  let done = 0;
  for (const m of started.matchAll(TAGS_AND_CODE)) {
    const [piece, ticks] = m;
    out += started.slice(done, m.index);
    if (unsettles(piece, ticks)) return { line: out + withoutTags(started.slice(m.index)), open: true };
    out += ticks === undefined ? shown(piece, m.index, started) : piece;
    done = m.index + piece.length;
  }
  return { line: out + started.slice(done), open };
}

/** The fence that starts at `lines[at]` and the line after it. Its end is the first line that closes it for GitHub, or the text's; it is
 * written so that pi reads the same one: longer than any run that starts a line in it. All of it is indented as its first line, which
 * no one sees and which keeps a list item, if it is in one, open up to its end. */
function fenceAt(lines: readonly string[], at: number, m: RegExpExecArray, inner: boolean): { fence: string[]; next: number } {
  const [, before, run, info] = m;
  const width = before.length;
  const closer = new RegExp(`^ {0,${width + 3}}(${run[0]}{${run.length},})[ \t]*$`);
  let end = at + 1;
  while (end < lines.length && !closer.test(lines[end])) end++;
  const body = lines.slice(at + 1, end);
  if (end === lines.length && body.at(-1) === "") body.pop();
  let longest = 0;
  for (const l of body) longest = Math.max(longest, new RegExp(`^[ \t]*(${run[0]}*)`).exec(l)?.[1].length ?? 0);
  const size = Math.max(run.length, longest + 1);
  const closed = Math.max(size, closer.exec(lines[end] ?? "")?.[1].length ?? 0);
  const indented = body.map((l) => {
    const blanks = /^ */.exec(l)?.[0].length ?? 0;
    const text = inner && width > 0 ? withoutTags(l) : l; // it may be another fence's last line, and this no code
    return BLANK.test(l) || blanks >= width || l[blanks] === "\t" ? text : `${" ".repeat(width - blanks)}${text}`;
  });
  return { fence: [`${before}${run[0].repeat(size)}${info}`, ...indented, `${" ".repeat(width)}${run[0].repeat(closed)}`], next: end + 1 };
}

/** The markdown with nothing left open: what the core writes after it, a blank line between, renders as it does alone. An html comment,
 * which would hide a part of the text itself from its reader, shows as text everywhere, code too. Idempotent. */
export function contained(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").replaceAll("<!--", "&lt;!--").split("\n");
  const out: string[] = [];
  let open = false;
  let inner = false;
  for (let i = 0; i < lines.length;) {
    // a quote ends with its last mark: where a paragraph goes on without one, pi's parser may take a character of the next line twice
    if (QUOTE.test(out.at(-1) ?? "") && !QUOTE.test(lines[i]) && !BLANK.test(lines[i])) {
      out.push("");
      open = false;
    }
    const m = FENCE.exec(lines[i]);
    if (m !== null && !(m[2][0] === "`" && m[3].includes("`"))) {
      const { fence, next } = fenceAt(lines, i, m, inner);
      for (const l of fence) out.push(l);
      open = false;
      i = next;
      continue;
    }
    inner ||= INNER_FENCE.test(lines[i]);
    const p = prose(lines[i], open && !BLANK.test(lines[i]));
    out.push(p.line);
    open = p.open;
    i++;
  }
  return out.join("\n");
}

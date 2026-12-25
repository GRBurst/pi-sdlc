// The decision footer under the overview/proposal entry (docs/runtime-facts.md "Overview display"): the entry's text can be
// taller than the terminal, and pi shows the tail of a tall `sdlc-overview` entry directly above the Approve/Reject select, so
// the footer — the document's title, what is being decided and a pointer to the full file — is the part the owner always sees.
// `overviewFooter` is pure and derives everything at render time from the entry's stored text and path, so nothing persisted
// changes and old entries get the footer when they are rendered again. The kind (shift, adjustment or lead) comes from
// `basename(path)`, which the core sets and the model cannot control; the text's first line never decides it. Scanning is
// fence-aware (CommonMark's rules), so fenced model text cannot forge a piece or turn following content into code:
// every piece ends outside any fence. A block keeps at most FOOTER_BLOCK_MAX lines (then a `…` line), a line at most
// FOOTER_LINE_MAX code points (a fence is as long as it is; `cutLine` closes a code span it cuts), and the summary is at most 26
// lines, each a line of the text or a fixed line. What the footer looks for in a proposal is found by the core's own lines: a heading,
// which no model text on one line can be (`inline`), and a line above the first of them.
import { cutLine, LINE_END, oneLine } from "./text.ts";

/** The most lines a footer block keeps before its `…` line. */
export const FOOTER_BLOCK_MAX = 4;
/** The most code points a footer line keeps: a longer line is cut to FOOTER_LINE_MAX - 1 code points plus `…`. */
export const FOOTER_LINE_MAX = 240;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const NOT_ASSESSED = "Not assessed (the guardian failed): ";
const ELLIPSIS = "…";

/** A document kind: a shift proposal (`q<n>.md`), an adjustment proposal (`adjust.md`, `adjust-assess.md`) or the lead (`overview.md`). */
type Kind = "shift" | "adjust" | "lead";

/** The file name of a path (the core writes `/`-separated paths). */
const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The kind, from the basename alone: the core sets the file names (consult.ts, phase-adjust.ts, phase-design.ts), the model does not. */
function kindOf(path: string): Kind {
  const name = basename(path);
  if (/^q[0-9]+\.md$/.test(name)) return "shift";
  return name === "adjust.md" || name === "adjust-assess.md" ? "adjust" : "lead";
}

/** A line of a code block, or a fence's info string, cut to `max` code points: nothing in it is markup. */
function cutCode(text: string, max: number): string {
  if (text.length <= max) return text;
  const cps = Array.from(text);
  return cps.length <= max ? text : `${cps.slice(0, max - 1).join("")}${ELLIPSIS}`;
}

const isBlank = (line: string): boolean => oneLine(line) === "";

interface Scanned {
  /** The lines of the text, each cut to `FOOTER_LINE_MAX` code points, but no fence: a shorter one is another one. */
  lines: string[];
  /** Per line: true when the line is neither inside a fence nor a fence delimiter. */
  outside: boolean[];
  /** Per line: the fence run open after the line, null when none is. */
  open: (string | null)[];
}

/** The lines with a fence scan over them, by CommonMark's rules: an opener is a run of at least three
 * backticks or tildes with up to three spaces of indent (a backtick opener's info string has no backtick); a closer is the
 * same character, at least as long, followed only by whitespace. */
function scan(text: string): Scanned {
  const lines: string[] = [];
  const outside: boolean[] = [];
  const open: (string | null)[] = [];
  let fence: string | null = null;
  for (const line of text.split(LINE_END)) {
    if (fence === null) {
      const m = FENCE_OPEN.exec(line);
      if (m !== null && !(m[1][0] === "`" && m[2].includes("`"))) {
        outside.push(false); // a fence delimiter is not outside
        fence = m[1];
        const run = line.slice(0, line.length - m[2].length);
        lines.push(`${run}${cutCode(m[2], Math.max(1, FOOTER_LINE_MAX - run.length))}`);
      } else {
        outside.push(true);
        lines.push(cutLine(line, FOOTER_LINE_MAX));
      }
    } else {
      outside.push(false); // inside the fence, delimiter or not
      const m = FENCE_CLOSE.exec(line);
      const closes = m !== null && m[1][0] === fence[0] && m[1].length >= fence.length;
      lines.push(closes ? line.trimEnd() : cutCode(line, FOOTER_LINE_MAX));
      if (closes) fence = null;
    }
    open.push(fence);
  }
  return { lines, outside, open };
}

/** A half-open line range [from, to). */
interface Range {
  from: number;
  to: number;
}

/** The body of the first outside line that is exactly `## title`: the lines after it up to the next outside line starting
 * with `# ` or `## `, without the blank lines at either end. Null when the section is missing or empty: its piece drops. */
function sectionBody(s: Scanned, title: string): Range | null {
  const head = `## ${title}`;
  let i = 0;
  while (i < s.lines.length && !(s.outside[i] && s.lines[i] === head)) i++;
  if (i === s.lines.length) return null;
  let to = i + 1;
  while (to < s.lines.length && !(s.outside[to] && (s.lines[to].startsWith("# ") || s.lines[to].startsWith("## ")))) to++;
  let from = i + 1;
  while (from < to && isBlank(s.lines[from])) from++;
  while (to > from && isBlank(s.lines[to - 1])) to--;
  return from < to ? { from, to } : null;
}

/** The first block of the section body [from, to): its lines up to the first outside blank line. */
function firstBlock(s: Scanned, range: Range): Range {
  let to = range.from;
  while (to < range.to && !(s.outside[to] && isBlank(s.lines[to]))) to++;
  return { from: range.from, to };
}

/** The block starting at `from`: the leading blank lines are skipped, then the lines up to the first outside blank line.
 * Null when nothing but blank lines follows. */
function blockAt(s: Scanned, from: number): Range | null {
  let i = from;
  while (i < s.lines.length && isBlank(s.lines[i])) i++;
  if (i === s.lines.length) return null;
  let to = i;
  while (to < s.lines.length && !(s.outside[to] && isBlank(s.lines[to]))) to++;
  return { from: i, to };
}

/** The lines of the range [from, to), capped: a range of more than `FOOTER_BLOCK_MAX` lines keeps its first
 * `FOOTER_BLOCK_MAX` lines, then the `…` line. A range that ends inside an open fence gets a closing line equal to the
 * opener's fence run, so every piece ends outside any fence. */
function capped(s: Scanned, range: Range): string[] {
  const kept = Math.min(range.to, range.from + FOOTER_BLOCK_MAX);
  const out = s.lines.slice(range.from, kept);
  if (kept < range.to) out.push(ELLIPSIS);
  const fence = s.open[kept - 1];
  if (fence !== null) out.push(fence);
  return out;
}

/** The one line at `i` as a piece (capped keeps it whole; an opener line gets its closer). */
const single = (s: Scanned, i: number): string[] => capped(s, { from: i, to: i + 1 });

/** The index of the first non-blank line, or -1 when the text has none. */
function firstNonBlank(s: Scanned): number {
  let i = 0;
  while (i < s.lines.length && isBlank(s.lines[i])) i++;
  return i === s.lines.length ? -1 : i;
}

/** The footer pieces of the text for its kind: the title first, then what is being decided, then the decision line.
 * Empty when the text has no non-blank line: the summary is "" then. */
function piecesOf(s: Scanned, kind: Kind): string[][] {
  const first = firstNonBlank(s);
  if (first < 0) return [];
  const pieces: string[][] = [];
  if (kind === "lead") {
    if (ATX_HEADING.test(s.lines[first])) {
      const paragraph = blockAt(s, first + 1);
      pieces.push(paragraph === null ? [s.lines[first]] : [s.lines[first], "", ...capped(s, paragraph)]);
    } else {
      const paragraph = blockAt(s, first);
      if (paragraph !== null) pieces.push(capped(s, paragraph));
    }
    return pieces;
  }
  pieces.push(single(s, first));
  if (kind === "shift") {
    const question = sectionBody(s, "Question");
    if (question !== null) pieces.push(["**Question**", ...capped(s, firstBlock(s, question))]);
    const baseline = sectionBody(s, "Baseline → decision");
    if (baseline !== null) pieces.push(["**Proposed decision**", ...capped(s, baseline)]);
  }
  if (kind === "adjust") {
    // only above the first section: below it stands what a model wrote, which may spell this line
    const found = s.lines.findIndex((l, i) => s.outside[i] && (l.startsWith("## ") || l.startsWith(NOT_ASSESSED)));
    if (found >= 0 && s.lines[found].startsWith(NOT_ASSESSED)) pieces.push(single(s, found));
    const adjustment = sectionBody(s, "Adjustment");
    if (adjustment !== null) pieces.push(["**Adjustment**", ...capped(s, adjustment)]);
  }
  const decision = sectionBody(s, "Decision");
  if (decision !== null) pieces.push(capped(s, decision));
  return pieces;
}

/** The decision footer of an entry's stored text at its path: `summary` the pieces under a `---` rule (empty when the text
 * has no non-blank line), `pointer` the `Full text: <path>` line (empty when the path is empty after `oneLine`). */
export function overviewFooter(text: string, path: string): { summary: string; pointer: string } {
  const pieces = piecesOf(scan(text), kindOf(path));
  const summary = pieces.length === 0 ? "" : `---\n\n${pieces.map((piece) => piece.join("\n")).join("\n\n")}`;
  const pointer = oneLine(path);
  return { summary, pointer: pointer === "" ? "" : `Full text: ${pointer}` };
}

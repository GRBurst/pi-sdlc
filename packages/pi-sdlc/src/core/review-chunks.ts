// Review chunking (spec §5.3, sizing.md §3). Pure: no node, pi or pew imports. One diff parser for
// the core: `parseDiff` and `isTestPath` of plan.ts.
import { oneLine, utf8Bytes } from "./text.ts";
import type { SdlcConfig } from "./config.ts";
import { isTestPath, parseDiff } from "./plan.ts";
import type { DiffFile, DiffHunk } from "./plan.ts";
import type { Slice } from "./types.ts";

export type ReviewConfig = SdlcConfig["review"];

/** One review call's share of the slice diff. */
export interface ReviewChunk {
  index: number; // k, 1-based
  total: number; // n
  paths: string[]; // the judged paths of the files in this chunk, in diff order
  implLines: number; // the non-test `+`/`-` lines in this chunk
  strippedLines: number; // test-file lines left out of this chunk (also stated in its body)
  header: string; // `chunk k/n: <paths>`
  body: string; // the chunk's diff text, without `header`
}

export interface ChunkedDiff {
  summary: string; // ≤ SUMMARY_MAX_BYTES of UTF-8
  chunks: ReviewChunk[]; // none iff the diff has no file section
}

export const SUMMARY_MAX_BYTES = 1024;
/** A chunk's body is at most this many UTF-8 bytes, unless it is a single line that is larger. */
export const CHUNK_MAX_BYTES = 24 * 1024;
/** What the file list leaves the goal at most (less when the goal is shorter). */
const GOAL_FLOOR_BYTES = 160;
const GOAL_MAX_BYTES = 240;
const IMPL_MAX_BYTES = 320;
const CONTEXT_MAX_BYTES = 64;
const GOAL_LABEL = "Goal: ";
const IMPL_LABEL = "Implementer's unchecked claim: ";
const NO_NEWLINE = "\\ No newline at end of file";
const CR_MARK = "␍";

const cost = (line: string): number => utf8Bytes(line) + 1; // the line and its terminator

/** `text` within `max` UTF-8 bytes: whole, else a prefix of whole code points plus `…`; "" when not
 * even one character fits. */
function clip(text: string, max: number): string {
  if (utf8Bytes(text) <= max) return text;
  let out = "";
  let used = utf8Bytes("…");
  for (const ch of text) {
    used += utf8Bytes(ch);
    if (used > max) break;
    out += ch;
  }
  return out === "" ? "" : out + "…";
}

/** Characters that must not reach a header or a summary row raw: C0, DEL and C1 controls, the
 * line and paragraph separators, the bidirectional overrides. */
const UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_ALL = new RegExp(UNSAFE, "gu");

/** A path as one line of text: bare, or JSON-quoted (every unsafe character as `\uXXXX`) when it is
 * empty, has an unsafe character or edge space, so a crafted name cannot start a line of its own. */
function show(path: string): string {
  if (path !== "" && !UNSAFE.test(path) && !/^\s|\s$/.test(path)) return path;
  return JSON.stringify(path).replace(UNSAFE_ALL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Numbers of at most 9 digits: a header with larger ones is repeated as it is. */
const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@([\s\S]*)$/;

const fileHeader = (f: DiffFile): [string, string] => [
  `--- ${f.oldPath === null ? "/dev/null" : show(`a/${f.oldPath}`)}`,
  `+++ ${f.newPath === null ? "/dev/null" : show(`b/${f.newPath}`)}`,
];
const testNote = (kept: number, stripped: number): string =>
  `# test file: ${kept} of ${kept + stripped} lines kept (testKeep markers), ${stripped} stripped`;
const partNote = (i: number, m: number, original: string): string => `# part ${i}/${m} of a split hunk (original header: ${original})`;

interface FileView {
  file: DiffFile;
  test: boolean;
  added: number;
  removed: number;
  flags: string[]; // added | deleted | renamed from X, binary, test, no line changes
  contexts: string[]; // the section text after each hunk header's `@@`, distinct, in order
  /** What the file's header and test note cost in a chunk (an upper bound: the note's numbers are
   * taken at their widest); 0 for a file without hunks, whose one marker line is all there is. */
  overhead: number;
}

function viewOf(file: DiffFile, test: boolean): FileView {
  let added = 0;
  let removed = 0;
  let rowCount = 0;
  const contexts = new Set<string>();
  for (const h of file.hunks) {
    rowCount += h.lines.length;
    for (const l of h.lines) {
      if (l.kind === "+") added++;
      else if (l.kind === "-") removed++;
    }
    const ctx = clip(oneLine(HUNK.exec(h.header)?.[5] ?? ""), CONTEXT_MAX_BYTES);
    if (ctx !== "") contexts.add(ctx);
  }
  const flags: string[] = [];
  if (file.oldPath === null) flags.push("added");
  else if (file.newPath === null) flags.push("deleted");
  else if (file.oldPath !== file.newPath) flags.push(`renamed from ${show(file.oldPath)}`);
  if (file.binary) flags.push("binary");
  if (test) flags.push("test");
  if (file.hunks.length === 0 && !file.binary) flags.push("no line changes");
  const [a, b] = fileHeader(file);
  const overhead = file.hunks.length === 0 ? 0 : cost(a) + cost(b) + (test ? cost(testNote(rowCount, rowCount)) : 0);
  return { file, test, added, removed, flags, contexts: [...contexts], overhead };
}

// ---- splitting ----

/** A hunk line as the chunk shows it: `out` is null for a test-file line that is stripped (its
 * `\ No newline` mark goes with it); `counted` lines are what the line budgets count: a non-test
 * `+`/`-` line, a kept test-file line; `size` is what the shown line (and its mark) costs in bytes. */
interface Row {
  out: string | null;
  counted: boolean;
  ctx: boolean; // a context line
  eof: boolean; // a `\ No newline at end of file` line follows, shown
  old: number; // 1 when the line is on the old side
  neu: number; // 1 when it is on the new side
  size: number;
}

function rowsOf(h: DiffHunk, test: boolean, keep: readonly string[]): Row[] {
  return h.lines.map((l) => {
    const kept = !test || keep.some((m) => m !== "" && l.text.includes(m));
    const out = kept ? l.kind + l.text + (l.cr === true ? CR_MARK : "") : null;
    const eof = kept && l.noNewlineAtEof === true;
    return {
      out,
      counted: test ? kept : l.kind !== " ",
      ctx: l.kind === " ",
      eof,
      old: l.kind === "+" ? 0 : 1,
      neu: l.kind === "-" ? 0 : 1,
      size: out === null ? 0 : cost(out) + (eof ? cost(NO_NEWLINE) : 0),
    };
  });
}

/** A run of one file's lines that goes into one chunk whole. `impl` and `kept` are its counted lines
 * of a non-test and of a test file: each has its own budget per chunk. `size` is its lines' bytes. */
interface Unit {
  view: FileView;
  lines: string[];
  impl: number;
  kept: number;
  stripped: number;
  size: number;
}

const span = (start: number, count: number): string => {
  const s = count === 0 ? start - 1 : start; // git: a count of 0 names the line before the change
  return count === 1 ? String(s) : `${s},${count}`;
};

/** The most a part's `@@` line and `# part` note can cost: the numbers at their widest. */
function partHeadBytes(h: DiffHunk, n: number): number {
  const m = HUNK.exec(h.header);
  const head = m === null ? h.header : `@@ -${Number(m[1]) + n + 1},${n} +${Number(m[3]) + n + 1},${n} @@${m[5]}`;
  return cost(head) + cost(partNote(n, n, h.header));
}

/** When a cut falls inside a block of changes (the open part ends in a `+`/`-` line), the rows after
 * the part's last context line move to the next part, if the part keeps at least half the budget:
 * a `-` run stays with its `+` run. Returns the rows moved (taken out of `open`). */
function backOff(open: Row[], budget: number): Row[] {
  if (open.length === 0 || open[open.length - 1].ctx) return [];
  for (let j = open.length - 1; j >= 0; j--) {
    if (!open[j].ctx) continue;
    const keeps = open.slice(0, j + 1).filter((r) => r.counted).length;
    return 2 * keeps >= budget ? open.splice(j + 1) : [];
  }
  return [];
}

/** A hunk as units of ≤ `budget` counted lines and ≤ `CHUNK_MAX_BYTES` of body (with the file's
 * header): whole when it fits, else cut at line boundaries. A line cut goes right before the counted
 * line that would exceed the budget (backing off to the last context line, see `backOff`; trailing
 * context stays with the earlier part); a byte cut goes before the line that would pass the cap,
 * unless the part is empty: a line that alone passes it goes whole, alone in its part. A part
 * carries a recomputed `@@` header with the original's section text and a note that names the
 * original header. */
function hunkUnits(v: FileView, h: DiffHunk, keep: readonly string[], budget: number): Unit[] {
  const all = rowsOf(h, v.test, keep);
  const limit = CHUNK_MAX_BYTES - v.overhead - partHeadBytes(h, all.length);
  const parts: Row[][] = [[]];
  let open = parts[0];
  let n = 0; // counted lines of the open part
  let used = 0; // bytes of its shown lines
  let shown = 0; // shown lines
  for (const row of all) {
    while ((row.counted && n === budget) || (row.size > 0 && shown > 0 && used + row.size > limit)) {
      open = row.counted && n === budget ? backOff(open, budget) : [];
      parts.push(open);
      n = open.filter((r) => r.counted).length;
      used = open.reduce((a, r) => a + r.size, 0);
      shown = open.filter((r) => r.out !== null).length;
    }
    open.push(row);
    if (row.counted) n++;
    used += row.size;
    if (row.out !== null) shown++;
  }
  const m = parts.length > 1 ? HUNK.exec(h.header) : null; // unparsable: the header goes on as it is
  let oldAt = m === null ? 0 : Number(m[1]) + (Number(m[2] ?? 1) === 0 ? 1 : 0);
  let newAt = m === null ? 0 : Number(m[3]) + (Number(m[4] ?? 1) === 0 ? 1 : 0);
  return parts.map((part, i) => {
    const out: string[] = [];
    if (m === null) out.push(h.header);
    else {
      const oc = part.reduce((a, r) => a + r.old, 0);
      const nc = part.reduce((a, r) => a + r.neu, 0);
      out.push(`@@ -${span(oldAt, oc)} +${span(newAt, nc)} @@${m[5]}`);
      oldAt += oc;
      newAt += nc;
    }
    if (parts.length > 1) out.push(partNote(i + 1, parts.length, h.header));
    for (const r of part) {
      if (r.out === null) continue;
      out.push(r.out);
      if (r.eof) out.push(NO_NEWLINE);
    }
    const counted = part.filter((r) => r.counted).length;
    const size = out.slice(0, parts.length > 1 ? 2 : 1).reduce((a, l) => a + cost(l), 0) + part.reduce((a, r) => a + r.size, 0);
    return { view: v, lines: out, impl: v.test ? 0 : counted, kept: v.test ? counted : 0, stripped: part.filter((r) => r.out === null).length, size };
  });
}

/** A file as units: its whole text when it fits all three budgets, else per hunk (each hunk whole or
 * in parts). A file without hunks (binary, pure rename, mode change, empty) is one unit of one
 * marker line. */
function fileUnits(v: FileView, keep: readonly string[], budget: number): Unit[] {
  if (v.file.hunks.length === 0) {
    const line = `# ${show(v.file.path)} [${v.flags.join(", ")}]`;
    return [{ view: v, lines: [line], impl: 0, kept: 0, stripped: 0, size: cost(line) }];
  }
  const units = v.file.hunks.flatMap((h) => hunkUnits(v, h, keep, budget));
  const sum = (pick: (u: Unit) => number): number => units.reduce((a, u) => a + pick(u), 0);
  const impl = sum((u) => u.impl);
  const kept = sum((u) => u.kept);
  const size = sum((u) => u.size);
  if (impl > budget || kept > budget || size + v.overhead > CHUNK_MAX_BYTES) return units;
  return [{ view: v, lines: units.flatMap((u) => u.lines), impl, kept, stripped: sum((u) => u.stripped), size }];
}

/** Next-fit in diff order: a unit goes into the open chunk when both line counts and the bytes stay
 * within their budgets, else the chunk closes and the unit opens the next (a unit that alone is
 * over the bytes goes alone). Adjacent units of one file share a segment, and its header. */
function pack(units: readonly Unit[], budget: number): Unit[][] {
  const chunks: Unit[][] = [];
  let cur: Unit[] = [];
  let impl = 0;
  let kept = 0;
  let used = 0;
  for (const u of units) {
    let merges = cur.length > 0 && cur[cur.length - 1].view === u.view;
    const need = (): number => u.size + (merges ? 0 : u.view.overhead);
    if (cur.length > 0 && (impl + u.impl > budget || kept + u.kept > budget || used + need() > CHUNK_MAX_BYTES)) {
      chunks.push(cur);
      cur = [];
      impl = 0;
      kept = 0;
      used = 0;
      merges = false;
    }
    used += need();
    if (merges) {
      const last = cur[cur.length - 1];
      for (const l of u.lines) last.lines.push(l);
      last.impl += u.impl;
      last.kept += u.kept;
      last.stripped += u.stripped;
      last.size += u.size;
    } else cur.push({ ...u, lines: [...u.lines] });
    impl += u.impl;
    kept += u.kept;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

function renderSegment(s: Unit): string[] {
  if (s.view.file.hunks.length === 0) return s.lines;
  const out = fileHeader(s.view.file);
  if (s.view.test) out.push(testNote(s.kept, s.stripped));
  return out.concat(s.lines);
}

// ---- summary ----

/** The file block: a header with the totals, one row per file, and, when the rows do not fit
 * `max` bytes, the longest prefix that does plus `… and N more files (+A −D)`. */
function fileBlock(views: readonly FileView[], max: number): { rows: string[]; shown: number } {
  const n = views.length;
  const head = `Files (${n}, +${views.reduce((a, v) => a + v.added, 0)} −${views.reduce((a, v) => a + v.removed, 0)}):`;
  const rows = views.map((v) => `- ${show(v.file.path)} (+${v.added} −${v.removed})${v.flags.length > 0 ? ` [${v.flags.join(", ")}]` : ""}`);
  const prefix = [0];
  for (const r of rows) prefix.push(prefix[prefix.length - 1] + 1 + utf8Bytes(r));
  const restAdded = new Array<number>(n + 1).fill(0);
  const restRemoved = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    restAdded[i] = restAdded[i + 1] + views[i].added;
    restRemoved[i] = restRemoved[i + 1] + views[i].removed;
  }
  const tail = (k: number): string => `… and ${n - k} more file${n - k === 1 ? "" : "s"} (+${restAdded[k]} −${restRemoved[k]})`;
  let k = n;
  while (k > 0 && utf8Bytes(head) + prefix[k] + (k < n ? 1 + utf8Bytes(tail(k)) : 0) > max) k--;
  return { rows: [head, ...rows.slice(0, k), ...(k < n ? [tail(k)] : [])], shown: k };
}

/** Priority, highest first: the file block (every file, or a counted tail), the goal (≤ 240 bytes),
 * the implementer's claim (≤ 320), the hunk contexts (each ≤ 64, whole, in file order, up to the
 * first that does not fit). The file block leaves the goal what the goal needs, up to 160 bytes.
 * Goal and claim are one line each, clipped with `…`; an empty claim is left out. */
function summarize(views: readonly FileView[], goal: string, implSummary: string): string {
  const goalText = clip(oneLine(goal), GOAL_MAX_BYTES);
  const reserve = goalText === "" ? 0 : Math.min(GOAL_FLOOR_BYTES, utf8Bytes(GOAL_LABEL + goalText) + 1);
  const { rows, shown } = fileBlock(views, SUMMARY_MAX_BYTES - reserve);
  let room = SUMMARY_MAX_BYTES - utf8Bytes(rows.join("\n"));
  const top: string[] = [];
  const add = (label: string, text: string, cap: number): void => {
    const t = clip(oneLine(text), Math.min(cap, room - utf8Bytes(label) - 1));
    if (t === "") return;
    top.push(label + t);
    room -= utf8Bytes(label + t) + 1;
  };
  add(GOAL_LABEL, goal, GOAL_MAX_BYTES);
  add(IMPL_LABEL, implSummary, IMPL_MAX_BYTES);
  for (let i = 0; i < shown; i++) {
    for (const [j, ctx] of views[i].contexts.entries()) {
      const piece = (j === 0 ? " @ " : "; ") + ctx;
      if (utf8Bytes(piece) > room) return [...top, ...rows].join("\n");
      rows[i + 1] += piece; // rows[0] is the block's header
      room -= utf8Bytes(piece);
    }
  }
  return [...top, ...rows].join("\n");
}

/** Spec §5.3: the staged slice diff → `{summary, chunks}`.
 *
 * Chunks: per file, then per hunk, then at line boundaries, so that each chunk has ≤
 * `review.chunkLines` non-test `+`/`-` lines and ≤ `CHUNK_MAX_BYTES` of body (nothing is
 * truncated: every non-test diff line is in exactly one chunk, in diff order, and so is every
 * context line). Units go in diff order into the open chunk while the counts and the bytes fit
 * (next-fit): small files share a chunk, a file is split only when it alone exceeds a budget, a hunk
 * only when it alone does. A single line larger than the byte cap goes in whole, alone in its
 * chunk (the budgets count lines and bytes, never characters of one line). A file of a chunk has
 * its own `--- a/… +++ b/…` header there; the parts of a split hunk carry the original `@@`
 * section text, recomputed counts and start lines, and a `# part i/m` note naming the original
 * header; a cut inside a block of changes backs off to the last context line when that keeps half
 * the budget (a `-` run stays with its `+` run).
 * Test files (`isTestPath`) keep only the lines that contain a `review.testKeep` marker, the hunk
 * headers and a note with the counts (`# test file: K of T lines kept …, S stripped`); the kept lines
 * have a budget of their own (≤ `chunkLines` per chunk), apart from the non-test one. A file
 * without hunks (binary, pure rename, mode change, empty) is one marker line of no line weight: it
 * is in a chunk and in the summary, a diff of such files alone has a chunk, and chunks = 0 iff the
 * diff has no file section. `\ No newline at end of file` is shown after its line (weight 0), a
 * line whose content ended in CR ends in `␍`: a CR-only or EOF-only change reads as a change.
 *
 * `summary` (≤ SUMMARY_MAX_BYTES of UTF-8): `Goal:`, the implementer's unchecked claim (`implSummary`;
 * "" leaves the line out), the file block (`Files (N, +A −D):` and `- path (+a −d) [flags] @
 * contexts`, or a counted tail): see `summarize` for the priority. `chunkLines` must be an integer
 * ≥ 1 (the config says ≥ 20). */
export function chunkDiff(diff: string, review: ReviewConfig, slice: Pick<Slice, "goal" | "tests">, implSummary: string): ChunkedDiff {
  const budget = review.chunkLines;
  if (!Number.isInteger(budget) || budget < 1) throw new RangeError(`chunkLines must be an integer ≥ 1, got ${String(budget)}`);
  const views = parseDiff(diff).map((f) => viewOf(f, isTestPath(f.path, slice, review.testPathMarkers)));
  const groups = pack(views.flatMap((v) => fileUnits(v, review.testKeep, budget)), budget);
  const chunks = groups.map((segs, i): ReviewChunk => {
    const paths = segs.map((s) => s.view.file.path);
    return {
      index: i + 1,
      total: groups.length,
      paths,
      implLines: segs.reduce((a, s) => a + s.impl, 0),
      strippedLines: segs.reduce((a, s) => a + s.stripped, 0),
      header: `chunk ${i + 1}/${groups.length}: ${paths.map(show).join(", ")}`,
      body: segs.flatMap(renderSegment).join("\n"),
    };
  });
  return { summary: summarize(views, slice.goal, implSummary), chunks };
}

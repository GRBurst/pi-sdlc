// Review flags of a staged diff (spec §5.4, X10, D24 Q5): hygiene markers on added lines and signs of
// test tampering in test files that existed before the slice. Pure: no node, pi or pew imports.
import { isTestPath, parseDiff } from "./plan.ts";
import type { DiffFile } from "./plan.ts";
import type { SdlcConfig } from "./config.ts";
import { oneLine, utf8Bytes } from "./text.ts";
import type { Flag, Slice } from "./types.ts";

export const TAMPER_KINDS = ["removed_assertion", "skip_added", "test_deleted"] as const;
export type TamperKind = (typeof TAMPER_KINDS)[number];

/** `hygiene`: kind "hygiene", `marker` the marker, `line` the new file's. `tamper`: `marker` null; `file`
 * and `line` the old file's for a removal and a deletion (line 1, `text` the old path), the new file's for
 * an added skip. */
export interface Flags {
  hygiene: Flag[];
  tamper: Flag[]; // diff order, then line order
}

export const FLAG_TEXT_BYTES = 160;
export const FLAGS_PER_KIND = 20;
export const FLAGS_BLOCK_BYTES = 4096;

/** The longest prefix of whole code points of `s` within `max` UTF-8 bytes. */
function prefix(s: string, max: number): string {
  const points = Array.from(s);
  let bytes = 0;
  let n = 0;
  while (n < points.length && bytes + utf8Bytes(points[n]) <= max) bytes += utf8Bytes(points[n++]);
  return points.slice(0, n).join("");
}

/** A line's `text`: one line, cut to at most `FLAG_TEXT_BYTES` UTF-8 bytes without splitting a code point. */
const flagText = (text: string): string => prefix(oneLine(text), FLAG_TEXT_BYTES);

/** A path (agent-chosen, decoded from git's quoting: it may hold a newline or a bidi override): one line,
 * whole within `FLAG_TEXT_BYTES`, else a prefix of whole code points plus `…`, in all `FLAG_TEXT_BYTES`. */
function flagPath(path: string): string {
  const p = oneLine(path);
  return utf8Bytes(p) <= FLAG_TEXT_BYTES ? p : `${prefix(p, FLAG_TEXT_BYTES - utf8Bytes("…"))}…`;
}

/** The first line numbers of a hunk header `@@ -a[,b] +c[,d] @@`; null when it is malformed. */
function starts(header: string): { old: number; new: number } | null {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
  return m === null ? null : { old: Number(m[1]), new: Number(m[2]) };
}

const holds = (text: string, markers: readonly string[]): boolean => markers.some((m) => m !== "" && text.includes(m));

function fileFlags(f: DiffFile, review: SdlcConfig["review"], isTest: (p: string) => boolean, out: Flags): void {
  const wasTest = f.oldPath !== null && isTest(f.oldPath); // a test file that existed before the slice
  const gone = wasTest && (f.newPath === null || !isTest(f.newPath)); // deleted, or renamed out of the tests
  const lineWise = wasTest && !gone;
  const oldFile = f.oldPath === null ? "" : flagPath(f.oldPath);
  const newFile = f.newPath === null ? "" : flagPath(f.newPath);
  if (gone) out.tamper.push({ file: oldFile, line: 1, kind: "test_deleted", marker: null, text: oldFile });
  // Multiset: each added copy of a trimmed text excuses one removed copy, the first ones in diff order.
  const excuse = new Map<string, number>();
  for (const h of f.hunks) for (const l of h.lines) if (l.kind === "+") excuse.set(l.text.trim(), (excuse.get(l.text.trim()) ?? 0) + 1);
  for (const h of f.hunks) {
    const s = starts(h.header);
    if (s === null) continue;
    let o = s.old;
    let n = s.new;
    for (const l of h.lines) {
      if (l.kind === "-") {
        if (lineWise) {
          const left = excuse.get(l.text.trim()) ?? 0;
          if (left > 0) excuse.set(l.text.trim(), left - 1);
          else if (holds(l.text, review.testKeep)) {
            out.tamper.push({ file: oldFile, line: o, kind: "removed_assertion", marker: null, text: flagText(l.text) });
          }
        }
        o++;
      } else if (l.kind === "+") {
        const marker = review.hygieneMarkers.find((m) => m !== "" && l.text.includes(m));
        if (marker !== undefined) out.hygiene.push({ file: newFile, line: n, kind: "hygiene", marker, text: flagText(l.text) });
        if (lineWise && holds(l.text, review.skipMarkers)) {
          out.tamper.push({ file: newFile, line: n, kind: "skip_added", marker: null, text: flagText(l.text) });
        }
        n++;
      } else {
        o++;
        n++;
      }
    }
  }
}

/** The flags of a `git diff` text (see `parseDiff` for its format; renames are detected). Hygiene: every
 * added line of any file holding a `hygieneMarkers` entry (the first in configuration order;
 * case-sensitive). Tamper, only in a file whose OLD path is a test path (`isTestPath`; not `/dev/null`):
 * `test_deleted` when it is deleted or renamed to a path that is no test path (its lines are then not
 * flagged one by one); else `removed_assertion` (a removed line holding a `testKeep` marker whose trimmed
 * text is removed more often than added in the file: each added copy excuses one removal, the first in
 * diff order, so a moved or re-indented assertion is no flag and the later surplus removals are) and
 * `skip_added` (an added `skipMarkers` line). `file` and `text` are one line, ≤ 160 B (a path cut with
 * `…`). Binary files hold no lines. */
export function diffFlags(
  diff: string,
  review: SdlcConfig["review"],
  slice: Pick<Slice, "tests">,
): Flags {
  const out: Flags = { hygiene: [], tamper: [] };
  const isTest = (p: string): boolean => isTestPath(p, slice, review.testPathMarkers);
  for (const f of parseDiff(diff)) fileFlags(f, review, isTest, out);
  return out;
}

interface Group {
  head: string;
  lines: string[];
}

const where = (f: { file: string; line: number }): string => `${f.file}:${f.line}`;

/** The block's header per reader: a reviewer is told the flags are informational; the fix prompt of a
 * `test_tamper` failure is told they are why the attempt failed (the one place a flag blocks). */
const FLAGS_HEADER = {
  review: "Flags of the staged diff (informational; they never block by themselves):",
  blocking: "Flags of the staged diff (this attempt failed as test_tamper because of the tamper flags below):",
} as const;

/** The listed flags: per kind (hygiene, then the three tamper kinds) a heading with the exact count and at most 20 flags,
 * then `… and N more` with the exact remainder; joined by newlines at most `bytes` of UTF-8: over the cap, listed flags are
 * dropped from the first group first (hygiene, then removed_assertion, skip_added, test_deleted; within a group the last
 * listed first), so the tamper listings survive longest; the counts stay exact. [] with no flags. The review block's body,
 * and what the report keeps of an attempt's flags (spec §11 Flags). */
export function flagLines(flags: Flags, bytes: number = FLAGS_BLOCK_BYTES): string[] {
  const groups: Group[] = [
    { head: "hygiene", lines: flags.hygiene.map((h) => `- ${where(h)}: ${h.marker}: ${h.text}`) },
    ...TAMPER_KINDS.map((k) => ({
      head: k,
      lines: flags.tamper.filter((t) => t.kind === k).map((t) => `- ${where(t)}: ${k}: ${t.text}`),
    })),
  ].filter((g) => g.lines.length > 0);
  const listed = groups.map((g) => Math.min(FLAGS_PER_KIND, g.lines.length));
  const render = (): string[] =>
    groups.flatMap((g, i) => [
      `${g.head} (${g.lines.length}):`,
      ...g.lines.slice(0, listed[i]),
      ...(g.lines.length > listed[i] ? [`… and ${g.lines.length - listed[i]} more`] : []),
    ]);
  let lines = render();
  while (utf8Bytes(lines.join("\n")) > bytes) {
    const i = listed.findIndex((n) => n > 0);
    if (i < 0) break;
    listed[i]--;
    lines = render();
  }
  return lines;
}

/** The block of the review prompts: its header, then `flagLines` within 4 KiB of UTF-8 for the whole block. "" with no flags. */
export function flagsBlock(flags: Flags, context: "review" | "blocking" = "review"): string {
  const header = FLAGS_HEADER[context];
  const lines = flagLines(flags, FLAGS_BLOCK_BYTES - utf8Bytes(header) - 1);
  return lines.length === 0 ? "" : [header, ...lines].join("\n");
}

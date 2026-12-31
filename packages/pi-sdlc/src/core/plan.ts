// Plan validation and slice sizing (spec §5.3, §14.1 TddPlan, R2). Pure: no node, pi or pew imports.
import { utf8Encode } from "./text.ts";
import { validateSliceGraph } from "./waves.ts";
import type { SdlcConfig } from "./config.ts";
import { MAX_COVERS } from "./types.ts";
import type { Slice, TddPlan, Tier } from "./types.ts";

export interface PlanVerdict {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/** The schema's pattern for `Slice.id` (schemas.ts); the plan prompt states it. */
export const SLICE_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** `path` as a git reports it: no leading `./`, repeated slashes collapsed. Comparison only: the
 * validator rejects a path that is not already in this form. */
export function normPath(path: string): string {
  return path.split("/").filter((seg, i) => seg !== "" && !(seg === "." && i === 0)).join("/");
}

/** Characters a scope path must not hold: C0, DEL and C1 controls, the line and paragraph
 * separators, the bidirectional overrides and isolates (the class of `UNSAFE` in review-chunks.ts):
 * scope paths are listed one per line in prompts, and any of these could start or reorder a line of
 * its own. */
const PATH_UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const PATH_UNSAFE_ALL = new RegExp(PATH_UNSAFE, "gu");

/** A code point as upper-case hex, zero-padded to 4 digits (every character of `PATH_UNSAFE` is in
 * the BMP). */
const hex4 = (cp: number): string => cp.toString(16).toUpperCase().padStart(4, "0");

/** Why `path` cannot be a scope path (toplevel-relative, canonical), or null. Canonical: not
 * absolute, no empty, `.` or `..` segment (so `./x`, `a//b`, `a/`, `a/../b` are errors: the scope
 * gate compares git's spelling, and two spellings of one file would hide an overlap), and no control,
 * line, paragraph or bidirectional character (a scope path is one line of plain text in a prompt).
 * The message of a fixable spelling says how to fix it. */
export function pathProblem(path: string): string | null {
  if (path === "") return "is empty";
  if (path.includes("\u0000")) return NUL_PROBLEM;
  const bad = PATH_UNSAFE.exec(path);
  if (bad !== null) return `contains the control character U+${hex4(bad[0].charCodeAt(0))} (a scope path is one line of plain text)`;
  if (path.startsWith("/")) return "is absolute (paths are relative to the repository top level)";
  const segs = path.split("/");
  if (segs.includes("..")) return 'contains ".." (paths stay inside the repository)';
  if (segs.includes("") || segs.includes(".")) {
    const fix = segs.filter((x) => x !== "" && x !== ".").join("/");
    if (fix === "") return "is not a canonical relative path";
    return path.startsWith("./") && fix === path.slice(2)
      ? `starts with "./": write "${fix}", without "./"`
      : `is not canonical (an empty or "." segment): write "${fix}"`;
  }
  return null;
}

/** `v` as JSON on one line of plain text: `JSON.stringify(v)` with every character it leaves raw
 * that could start or reorder a line in a prompt (DEL, C1, U+2028/U+2029, the bidirectional controls)
 * written as `\u` and 4 lower-case hex digits. `JSON.stringify` escapes C0 itself and writes its
 * structure in ASCII, so each such character stands inside a string literal, where the escape reads
 * back as the character: `JSON.parse` gives the same value. For a value without them the result is
 * byte-identical to `JSON.stringify`. */
export function quoteJson(v: string | object): string {
  return JSON.stringify(v).replace(PATH_UNSAFE_ALL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A path as a message repeats it (`quoteJson`): a rejected scope path, a worker's, a reviewer's or the caller's file
 * name, so that none can forge lines in a later prompt or in the main model's result. */
export function quotePath(path: string): string {
  return quoteJson(path);
}

const blank = (s: string): boolean => s.trim() === "";
const NUL_PROBLEM = "contains a NUL character (a shell word cannot hold one)";
const OPTION_PROBLEM = 'starts with "-" or "+" (sh -c would read it as an option)';

/** Why `cmd` (a `check` or `suiteCheck`, non-blank) cannot run as `sh -c <cmd>` through `q()`, or null. */
export function commandProblem(cmd: string): string | null {
  if (cmd.includes("\u0000")) return NUL_PROBLEM;
  return cmd.startsWith("-") || cmd.startsWith("+") ? OPTION_PROBLEM : null;
}

/** The errors of one slice's `covers` against the design's requirement ids (X2, §14.3). */
function coverProblems(at: string, covers: readonly string[], ids: readonly string[]): string[] {
  const out: string[] = [];
  if (covers.length === 0) out.push(`${at}: covers: is empty (need ≥ 1)`);
  if (covers.length > MAX_COVERS) out.push(`${at}: covers: ${covers.length} ids exceed ${MAX_COVERS}`);
  const known = ids.length === 0 ? "the design has no requirements" : `the design has ${ids.join(", ")}`;
  const seen = new Set<string>();
  for (const id of covers) {
    if (!ids.includes(id)) out.push(`${at}: covers: unknown requirement id ${quoteJson(id)} (${known})`);
    else if (seen.has(id)) out.push(`${at}: covers: id ${quoteJson(id)} is listed twice`);
    seen.add(id);
  }
  return out;
}

/** The files a plan is judged against, and where they are, as a message says it. */
export interface TrackedFiles {
  readonly at: string;
  readonly paths: readonly string[];
}

/** What follows the paths that do not exist, once. */
const ABSENT_HINT =
  "Correct each such path, or list it in `creates` of the slice that makes it. If you expected to find it, it may belong to another " +
  "repository: then leave it as it is. The plan is then rejected and the owner is told.";

/** Whether `path` can be a scope path once its spelling is corrected. */
const correctable = (path: string): boolean => !path.startsWith("/") && pathProblem(normPath(path)) === null;

// an id that is no slice id is model text: named as quoteJson writes it (v0.2.2 review L8); a slice id needs no quoting
const placeOf = (id: string, i: number): string => `slice #${i + 1} (${SLICE_ID.test(id) ? id : quoteJson(id)})`;

/** The planned paths that are neither `tracked` nor in `creates` of a slice of the plan, each with its place. `tracked` null: the listing
 * failed, nothing is known. */
export function absentPaths(plan: TddPlan, tracked: TrackedFiles | null): { at: string; path: string }[] {
  if (tracked === null) return [];
  const known = new Set([...tracked.paths, ...plan.slices.flatMap((s) => (s.creates ?? []).map(normPath))]);
  return plan.slices.flatMap((s, i) => ([["files", s.files], ["tests", s.tests]] as const).flatMap(([field, list]) =>
    list.filter((p) => !known.has(normPath(p)) && correctable(p)).map((path) => ({ at: `${placeOf(s.id, i)}: ${field}`, path }))));
}

/** What the planner is told of them. */
export function absentErrors(plan: TddPlan, tracked: TrackedFiles | null): string[] {
  const errors = absentPaths(plan, tracked).map(({ at, path }) => `${at}: ${quotePath(path)} does not exist in this repository (${tracked?.at}) and no slice lists it in \`creates\``);
  return errors.length === 0 ? [] : [...errors, ABSENT_HINT];
}

/** Spec §5.3 / R2: the structural rules are errors; the size limits (`files.length ≤ maxFiles`, ×
 * `mechanicalFactor` for a `mechanical` slice, `tests` not counted; `estImplLines ≤ maxImplLines`,
 * never relaxed; no lower bound) are warnings under `onExceed = warn` and errors under `reject`.
 * Every message names the slice id and the field. When the slice ids are pairwise distinct, the errors
 * of `validateSliceGraph` (spec §3.2) are appended after them, errors and never warnings; a duplicate
 * slice id suppresses them, so plan.ts's own duplicate-id messages stand alone (NEG-2).
 * Each planned path must be one of `tracked`, or stand in `creates` of a slice of the plan: a plan for another repository is otherwise
 * found out by its first worker. */
export function validatePlan(plan: TddPlan, cfg: SdlcConfig, t: Tier, ids: readonly string[], tracked: TrackedFiles | null = null): PlanVerdict {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { maxFiles, maxImplLines, mechanicalFactor, onExceed } = cfg.slices;
  const size = onExceed === "reject" ? errors : warnings;

  if (plan.slices.length === 0) errors.push("slices: the plan has no slices (need 1.." + cfg.maxSlices + ")");
  else if (plan.slices.length > cfg.maxSlices) {
    errors.push(`slices: ${plan.slices.length} slices exceed maxSlices ${cfg.maxSlices}`);
  }
  if (plan.suiteCheck !== null && blank(plan.suiteCheck)) {
    errors.push("suiteCheck: is an empty string (use null for none)");
  } else if (plan.suiteCheck !== null) {
    const why = commandProblem(plan.suiteCheck);
    if (why !== null) errors.push(`suiteCheck: ${why}`);
  }

  const seen = new Set<string>();
  let sawDuplicateId = false;
  for (const [i, s] of plan.slices.entries()) {
    const at = placeOf(s.id, i);
    if (!SLICE_ID.test(s.id)) errors.push(`${at}: id: ${quoteJson(s.id)} does not match ${SLICE_ID.source}`);
    if (seen.has(s.id)) {
      errors.push(`${at}: id: duplicate slice id`);
      sawDuplicateId = true;
    }
    seen.add(s.id);

    if (s.files.length === 0) errors.push(`${at}: files: is empty (need ≥ 1)`);
    if (s.tests.length === 0) errors.push(`${at}: tests: is empty (need ≥ 1)`);
    for (const [field, list] of [["files", s.files], ["tests", s.tests]] as const) {
      const listed = new Set<string>();
      for (const p of list) {
        const why = pathProblem(p);
        if (why !== null) errors.push(`${at}: ${field}: path ${quotePath(p)} ${why}`);
        const n = normPath(p);
        if (listed.has(n)) errors.push(`${at}: ${field}: path ${quotePath(p)} is listed twice`);
        listed.add(n);
      }
    }
    const testSet = new Set(s.tests.map(normPath));
    for (const p of new Set(s.files.map(normPath))) {
      if (testSet.has(p)) errors.push(`${at}: files and tests: path ${quotePath(p)} is in both`);
    }
    const own = new Set([...s.files, ...s.tests].map(normPath));
    for (const p of s.creates ?? []) {
      if (!own.has(normPath(p))) errors.push(`${at}: creates: ${quotePath(p)} is in neither \`files\` nor \`tests\` of this slice`);
    }

    if (blank(s.check)) errors.push(`${at}: check: is empty`);
    else {
      const why = commandProblem(s.check);
      if (why !== null) errors.push(`${at}: check: ${why}`);
    }
    errors.push(...coverProblems(at, s.covers, ids));
    if (s.startAtCloud === true && !cfg.workflows.hybrid.startAtCloud) {
      errors.push(`${at}: startAtCloud: off (workflows.hybrid.startAtCloud is false)`);
    } else if (s.startAtCloud === true && t !== "critical") {
      errors.push(`${at}: startAtCloud: only allowed at tier critical (tier is ${t})`);
    }

    if (!Number.isInteger(s.estImplLines) || s.estImplLines < 0) {
      errors.push(`${at}: estImplLines: ${String(s.estImplLines)} is not a non-negative integer`);
    } else if (s.estImplLines > maxImplLines) {
      size.push(`${at}: estImplLines: ${s.estImplLines} exceeds maxImplLines ${maxImplLines}`);
    }
    const fileLimit = s.mechanical === true ? maxFiles * mechanicalFactor : maxFiles;
    if (s.files.length > fileLimit) {
      size.push(
        `${at}: files: ${s.files.length} files exceed ${fileLimit}` +
          (s.mechanical === true ? ` (maxFiles ${maxFiles} × mechanical factor ${mechanicalFactor})` : ` (maxFiles ${maxFiles})`),
      );
    }
  }
  errors.push(...absentErrors(plan, tracked));
  const covered = new Set(plan.slices.flatMap((s) => s.covers));
  for (const id of ids) {
    if (!covered.has(id)) errors.push(`slices: requirement ${quoteJson(id)} is covered by no slice`);
  }
  if (!sawDuplicateId) errors.push(...validateSliceGraph(plan.slices));
  return { ok: errors.length === 0, errors, warnings };
}

/** `slugify(task)`: lower-case ASCII words joined by single dashes, ≤ 40 characters, no leading or
 * trailing dash; anything else is a separator; nothing left → `task`. Idempotent. */
export function slugify(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
  return slug === "" ? "task" : slug;
}

/** The feature branch of a run: `<featureBranchPrefix><slug>` (the one source of the rule: P8, finalize). */
export const featureBranch = (prefix: string, slug: string): string => `${prefix}${slug}`;
/** Its full ref, as P8 asks git about it. */
export const featureBranchRef = (prefix: string, slug: string): string => `refs/heads/${featureBranch(prefix, slug)}`;
/** Where a run that does not complete keeps its accepted slices (A9): the one source of the rule, for the machine and P8. */
export const partialBranchName = (prefix: string, slug: string): string => `${featureBranch(prefix, slug)}-partial`;
export const partialBranchRef = (prefix: string, slug: string): string => `refs/heads/${partialBranchName(prefix, slug)}`;

/** Whether `path` is a test file of `slice`: listed in `slice.tests`, or hit by a marker. A marker
 * ending in `/` is a directory (its segments, in a row, among the path's directory segments: the
 * file name is not one; `latest/x.ts` does not hit `test/`); any other marker is a substring of the
 * file name. An empty marker hits nothing. `./` and doubled slashes are ignored. */
export function isTestPath(path: string, slice: Pick<Slice, "tests">, markers: readonly string[]): boolean {
  const p = normPath(path);
  if (slice.tests.some((x) => normPath(x) === p)) return true;
  const segs = p.split("/");
  const name = segs[segs.length - 1];
  const dirs = segs.slice(0, -1);
  return markers.some((m) => {
    if (m.endsWith("/")) {
      const want = m.split("/").filter((x) => x !== "");
      if (want.length === 0) return false;
      for (let i = 0; i + want.length <= dirs.length; i++) {
        if (want.every((w, k) => dirs[i + k] === w)) return true;
      }
      return false;
    }
    return m !== "" && name.includes(m);
  });
}

// ---- git diff parsing ----

/** One line of a hunk: its kind (`+` added, `-` removed, ` ` context) and its text without the kind
 * character, the line terminator and a content CR. The two flags are set only when true (the key is
 * absent otherwise): `cr`, the line's content ended in `\r` (a CRLF file), so `-a` and `+a` with
 * `cr` on one are different lines; `noNewlineAtEof`, a `\ No newline at end of file` mark followed
 * this line. */
export interface DiffLine {
  kind: "+" | "-" | " ";
  text: string;
  cr?: true;
  noNewlineAtEof?: true;
}

export interface DiffHunk {
  header: string; // the whole `@@ -a,b +c,d @@ context` line
  lines: DiffLine[]; // a `\ No newline at end of file` mark is a flag of the line before it; blank lines are not lines
}

/** One file section of a diff. */
export interface DiffFile {
  oldPath: string | null; // null: the file is added (`/dev/null`)
  newPath: string | null; // null: the file is deleted
  /** The judged path: `newPath`, or `oldPath` of a deletion ("" only for a section without a path). */
  path: string;
  binary: boolean;
  hunks: DiffHunk[]; // none for a binary file, a pure rename, a mode change or an empty file
}

/** The decoded quoted token that starts at `s[start]` (a `"`) and the index after its closing
 * quote; null when it is not closed. Git's C-style quoting: `\a \b \f \n \r \t \v \\ \"` and
 * octal bytes `\NNN`, which together form UTF-8 (an invalid sequence decodes to U+FFFD). */
function readQuoted(s: string, start: number): { value: string; end: number } | null {
  const bytes: number[] = [];
  const simple: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
  let i = start + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') return { value: utf8String(bytes), end: i + 1 };
    if (c !== "\\") {
      const cp = s.codePointAt(i) as number;
      bytes.push(...utf8Encode(String.fromCodePoint(cp)));
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4));
    if (oct !== null) {
      bytes.push(parseInt(oct[0], 8) & 0xff);
      i += 1 + oct[0].length;
    } else if (i + 1 < s.length && s[i + 1] in simple) {
      bytes.push(simple[s[i + 1]]);
      i += 2;
    } else {
      bytes.push(92); // an unknown escape: keep the backslash
      i += 1;
    }
  }
  return null;
}

/** UTF-8 decoding by hand (the core has no TextDecoder); invalid, overlong or surrogate sequences
 * become U+FFFD, one per offending lead byte. */
function utf8String(bytes: readonly number[]): string {
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    const n = b < 0x80 ? 0 : b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1;
    let cp = n === 0 ? b : b & (0x3f >> n);
    let ok = n >= 0 && i + n < bytes.length + (n === 0 ? 1 : 0);
    for (let k = 1; ok && k <= n; k++) {
      const cont = bytes[i + k];
      if (cont === undefined || (cont & 0xc0) !== 0x80) ok = false;
      else cp = (cp << 6) | (cont & 0x3f);
    }
    const min = [0, 0x80, 0x800, 0x10000][n] ?? 0;
    if (ok && cp >= min && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      out += String.fromCodePoint(cp);
      i += n + 1;
    } else {
      out += "\ufffd";
      i += 1;
    }
  }
  return out;
}

/** The path of a `---`/`+++` line's text: a quoted token, else the text up to a tab (git writes a
 * tab after a path with a space; `diff -u` writes a timestamp); `/dev/null` is null. Exactly one
 * leading `prefix` (`a/` or `b/`) is removed. */
function sidePath(rest: string, prefix: string): string | null {
  const q = rest.startsWith('"') ? readQuoted(rest, 0) : null;
  const raw = q !== null ? q.value : rest.split("\t")[0];
  if (q === null && raw === "/dev/null") return null;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

const strip = (p: string, prefix: string): string => (p.startsWith(prefix) ? p.slice(prefix.length) : p);

/** The two paths of a `diff --git <a> <b>` line (prefixes stripped), or null when it is malformed.
 * Quoted tokens are decoded. Two bare paths are ambiguous when they contain spaces: the halves of
 * an unrenamed file are equal, which fixes the split; otherwise the first ` b/` splits. */
function gitLinePaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const q = readQuoted(rest, 0);
    if (q === null) return null;
    const tail = rest.slice(q.end + 1);
    const second = tail.startsWith('"') ? readQuoted(tail, 0)?.value : tail;
    return second === undefined ? null : [strip(q.value, "a/"), strip(second, "b/")];
  }
  if (rest.endsWith('"')) {
    const i = rest.indexOf(' "');
    const q = i < 0 ? null : readQuoted(rest, i + 1);
    return q === null ? null : [strip(rest.slice(0, i), "a/"), strip(q.value, "b/")];
  }
  const n = rest.length;
  const h = (n - 5) / 2;
  if (Number.isInteger(h) && h >= 0 && rest.slice(2 + h, 5 + h) === " b/" && rest.slice(2, 2 + h) === rest.slice(5 + h)) {
    return [rest.slice(2, 2 + h), rest.slice(5 + h)];
  }
  const i = rest.indexOf(" b/");
  return i < 0 ? null : [strip(rest.slice(0, i), "a/"), rest.slice(i + 3)];
}

/** A rename line's path (no prefix; quoted when special). */
function renamePath(rest: string): string {
  const q = rest.startsWith('"') ? readQuoted(rest, 0) : null;
  return q !== null ? q.value : rest;
}

const stripCr = (l: string): string => (l.endsWith("\r") ? l.slice(0, -1) : l);

/** `crlf`: the section's `diff --git` line ended in CR, so every line's terminator is CRLF and the
 * CR of a body line is the terminator's; else a body line's CR is content (`cr`). Header lines
 * never keep a CR. */
function parseSection(rawLines: readonly string[], crlf: boolean): DiffFile {
  let end = rawLines.findIndex((l) => l.startsWith("@@"));
  if (end < 0) end = rawLines.length;
  const lines = rawLines.map((l, i) => (i < end ? stripCr(l) : l));
  let oldP: string | null | undefined;
  let newP: string | null | undefined;
  let renFrom: string | undefined;
  let renTo: string | undefined;
  let added = false;
  let deleted = false;
  let binary = false;
  for (const l of lines.slice(1, end)) {
    if (l.startsWith("--- ")) oldP ??= sidePath(l.slice(4), "a/");
    else if (l.startsWith("+++ ")) newP ??= sidePath(l.slice(4), "b/");
    else if (l.startsWith("rename from ")) renFrom = renamePath(l.slice(12));
    else if (l.startsWith("rename to ")) renTo = renamePath(l.slice(10));
    else if (l.startsWith("new file mode")) added = true;
    else if (l.startsWith("deleted file mode")) deleted = true;
    else if (l.startsWith("Binary files ") || l.startsWith("GIT binary patch")) binary = true;
  }
  const git = gitLinePaths(lines[0].slice("diff --git ".length));
  const oldPath = oldP !== undefined ? oldP : added ? null : (renFrom ?? git?.[0] ?? null);
  const newPath = newP !== undefined ? newP : deleted ? null : (renTo ?? git?.[1] ?? null);
  const hunks: DiffHunk[] = [];
  for (const raw of lines.slice(end)) {
    const l = crlf ? stripCr(raw) : raw;
    const open = hunks[hunks.length - 1];
    if (l.startsWith("@@")) hunks.push({ header: stripCr(l), lines: [] });
    else if (l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) {
      const cr = l.endsWith("\r");
      open.lines.push({ kind: l[0] as DiffLine["kind"], text: l.slice(1, cr ? -1 : undefined), ...(cr ? { cr: true as const } : {}) });
    } else if (l.startsWith("\\") && open.lines.length > 0) open.lines[open.lines.length - 1].noNewlineAtEof = true;
  }
  return { oldPath, newPath, path: newPath ?? oldPath ?? "", binary, hunks };
}

/** Parses the text of `git diff --no-color` into its file sections, in order; the one parser of the
 * core (`countImplLines` here, the review chunker). Text before the first `diff --git` is ignored.
 * Line terminators `\n` and `\r\n` both work.
 *
 * Paths: the sides come from the `---`/`+++` lines, else the `rename from`/`rename to` lines, else
 * the `diff --git` line (binary files, mode changes, empty files); quoted paths are decoded; exactly
 * one `a/` (old side) or `b/` (new side) prefix is stripped, and a path without it stays as it is.
 * THE EFFECT THAT PRODUCES THE DIFF MUST THEREFORE PASS
 * `--src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv --no-color`: the user's
 * `diff.noprefix` or `diff.mnemonicPrefix` (`c/`, `i/`), an external diff driver or a textconv
 * filter would otherwise change what is parsed.
 *
 * A hunk's lines are its `+`, `-` and context lines (a body line is never a header, whatever its
 * text); blank lines are dropped. A `\ No newline at end of file` mark flags the line before it
 * (`noNewlineAtEof`). Line terminators: a section whose `diff --git` line ends in CR is CRLF-terminated
 * throughout (the terminator's CR is no content); in any other section a body line that ends in CR
 * has a CR in its content (`cr`: git does not add one to the lines of an LF diff), kept as a flag so a
 * CRLF-only change (`-a\r` / `+a`) stays visible. `countImplLines` counts both lines as it always did. */
export function parseDiff(diff: string): DiffFile[] {
  const sections: { lines: string[]; crlf: boolean }[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) sections.push({ lines: [line], crlf: line.endsWith("\r") });
    else if (sections.length > 0) sections[sections.length - 1].lines.push(line);
  }
  return sections.map((s) => parseSection(s.lines, s.crlf));
}

/** The non-test diff lines of a `git diff` text (see `parseDiff` for the format): the `+` and `-`
 * lines of every hunk of every file whose judged `path` is not a test file of `slice`. Context
 * lines, binary files, pure renames and mode changes count nothing; a file outside the slice counts
 * like any other non-test file. */
export function countImplLines(diff: string, slice: Pick<Slice, "tests">, markers: readonly string[]): number {
  let total = 0;
  for (const f of parseDiff(diff)) {
    if (isTestPath(f.path, slice, markers)) continue;
    for (const h of f.hunks) total += h.lines.filter((l) => l.kind !== " ").length;
  }
  return total;
}

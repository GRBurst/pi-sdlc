// The arguments of `/sdlc-hybrid` (spec §7, P3, D20). Pure: no node, pi or pew imports.
//   /sdlc-hybrid [--tier low|standard|critical] [--context <path>]… [--] <task…>
// Flags come only before the task; the first word that is not a flag starts it, and `--` ends the flags
// explicitly. A `--context` path may be quoted with "…" or '…' (no escapes: a backslash right before the closing quote is an error, any other is literal) when it holds blanks.
// A backslash at a line end, before the task, is a blank (a pasted multi-line command). Without `--`, a task that begins with
// a backslash or names a known flag on its first line (which a backslash at its end joins with the next one) is refused: the flags must
// come before the task.
import { TIERS } from "./types.ts";
import type { Tier } from "./types.ts";

/** What the command line says. `task` is trimmed at both ends and otherwise as typed (P3 judges it:
 * empty, or longer than 4000 characters). `tier` is absent, never `undefined`, without `--tier`. */
export type ParsedArgs =
  | { ok: true; tier?: Tier; context: string[]; task: string }
  | { ok: false; errors: string[] };

/** A file name's longest length on the host (bytes; the name is ASCII). */
const NAME_MAX = 255;
const isBlank = (c: string): boolean => /\s/.test(c);
/** A backslash, blanks, then a line end: a continuation (sticky, so it is read at one position only). */
const CONTINUATION = /\\[^\S\r\n]*\r?\n/y;
/** The length of the continuation starting at `at`, or 0. */
function continuationAt(text: string, at: number): number {
  if (text[at] !== "\\") return 0;
  CONTINUATION.lastIndex = at;
  const m = CONTINUATION.exec(text);
  return m === null ? 0 : m[0].length;
}
/** A known flag as a word of its own, also with its hyphens turned into en or em dashes, as pages and editors do. */
const FLAG_WORD = /^(?:--|-*[–—][-–—]*)(tier|context)$/;

/** Why a task that was not given after `--` is refused: a leading backslash, or a known flag on its first line. */
function taskRefusals(task: string): string[] {
  const out: string[] = [];
  if (task.startsWith("\\")) {
    out.push("the task begins with a backslash: write the flags before the task, and put -- in front of a task that really begins with a backslash");
  }
  const firstLine = task.replace(new RegExp(CONTINUATION, "g"), " ").split("\n", 1)[0];
  for (const word of new Set(firstLine.split(/\s+/))) {
    const name = FLAG_WORD.exec(word)?.[1];
    if (name === undefined) continue;
    const flag = `--${name}`;
    const hyphens = word === flag ? "" : `a flag is written with two hyphens, ${flag}; `;
    out.push(`${word} is in the task: ${hyphens}write the flags before the task (${flag} <value> before the task), and put -- in front of the task when the task really speaks of ${word}`);
  }
  return out;
}

/** Parse the argument text of `/sdlc-hybrid`. Every argument error is listed (P3 reports them
 * together), parsing on after each one except an unterminated quote, which owns the rest of the text.
 * Words that start with `--` are flags, other dashes are task text. */
export function parseCommandArgs(text: string): ParsedArgs {
  const errors: string[] = [];
  const context: string[] = [];
  let tier: Tier | undefined;
  let pos = 0;
  const skipBlanks = (): void => {
    while (pos < text.length) {
      if (isBlank(text[pos])) pos++;
      else if (continuationAt(text, pos) > 0) pos += continuationAt(text, pos);
      else break;
    }
  };
  const wordEnd = (from: number): number => {
    let e = from;
    while (e < text.length && !isBlank(text[e]) && continuationAt(text, e) === 0) e++;
    return e;
  };

  const readTier = (): void => {
    skipBlanks();
    const end = wordEnd(pos);
    const word = text.slice(pos, end);
    if (word === "" || word.startsWith("--")) {
      errors.push(`--tier needs a value: ${TIERS.join("|")}`);
      return;
    }
    pos = end;
    if (!(TIERS as readonly string[]).includes(word)) errors.push(`--tier ${word}: not one of ${TIERS.join("|")}`);
    else if (tier !== undefined) errors.push("--tier given twice");
    else tier = word as Tier;
  };

  const readContext = (): void => {
    skipBlanks();
    const quote = text[pos];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, pos + 1);
      if (close < 0) {
        errors.push(`--context: unterminated ${quote} (no closing quote)`);
        pos = text.length;
        return;
      }
      const path = text.slice(pos + 1, close);
      const escaped = text[close - 1] === "\\" && close - 1 > pos;
      pos = close + 1;
      if (escaped) {
        errors.push("--context: escapes are not supported in quoted arguments (a backslash before the closing quote; use the other quote kind)");
      } else if (pos < text.length && !isBlank(text[pos])) {
        errors.push(`--context: text right after the closing quote of ${quote}${path}${quote}`);
        pos = wordEnd(pos);
      } else if (path === "") errors.push("--context needs a path (the quoted path is empty)");
      else context.push(path);
      return;
    }
    const end = wordEnd(pos);
    const word = text.slice(pos, end);
    if (word === "" || word.startsWith("--")) {
      errors.push("--context needs a path");
      return;
    }
    pos = end;
    context.push(word);
  };

  let explicitDash = false;
  for (;;) {
    skipBlanks();
    if (pos >= text.length) break;
    const end = wordEnd(pos);
    const word = text.slice(pos, end);
    if (word === "--") {
      pos = end;
      explicitDash = true;
      break;
    }
    if (!word.startsWith("--")) break;
    pos = end;
    if (word === "--tier") readTier();
    else if (word === "--context") readContext();
    else errors.push(`unknown flag ${word}`);
  }
  const task = text.slice(pos).trim();
  if (!explicitDash) errors.push(...taskRefusals(task));
  if (errors.length > 0) return { ok: false, errors };
  return tier === undefined ? { ok: true, context, task } : { ok: true, tier, context, task };
}

/** The file name of the `i`-th (1-based) `--context` snapshot in the launch dir's `context/`:
 * `<i>-<basename>`, the basename (POSIX: the last non-empty segment; `file` when none) with every
 * UTF-16 code unit outside `[A-Za-z0-9._-]` replaced by `_`, cut so that the whole name has at most 255 bytes (the prefix stays whole). The prefix keeps names distinct and
 * `.`/`..` plain file names; the name never holds a `/`. */
export function snapshotName(i: number, path: string): string {
  if (!Number.isSafeInteger(i) || i < 1) throw new RangeError(`snapshotName: i must be a safe integer >= 1, got ${i}`);
  const segments = path.split("/").filter((s) => s !== "");
  const base = segments.length === 0 ? "file" : segments[segments.length - 1];
  const prefix = `${i}-`;
  return prefix + base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, NAME_MAX - prefix.length);
}

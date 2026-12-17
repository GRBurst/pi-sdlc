// Decoders for effect result values (spec §14.3). `EffectResult.value` is `unknown`: pew checks an
// agent's answer against its output schema, but the core still builds its state from typed values
// only, so a value of the wrong shape is a failed run, never a cast. Every decoder returns null for
// a value that does not match, and copies only the fields it knows. Pure: no node, pi or pew imports.
import type { ShellOutput } from "./commands.ts";
import { SCHEMAS } from "./schemas.ts";
import { utf8Bytes } from "./text.ts";
import { SEVERITIES, TIERS, VERDICTS } from "./types.ts";
import type { Brief, Design, EffectResult, Finding, ImplReport, Review, Slice, TddPlan, Tier, UsageReport } from "./types.ts";
import { isUsageReport } from "./report.ts";

type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isTier = (v: unknown): v is Tier => TIERS.some((t) => t === v);

/** A full SHA-1 or SHA-256 commit id, as `git rev-parse HEAD` prints it (after `trim`). */
export const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** A shell effect's value `{exitCode, stdout, stderr}`; `exitCode` is null after a signal. */
export function shellValue(v: unknown): ShellOutput | null {
  if (!isObj(v) || !(v.exitCode === null || typeof v.exitCode === "number") || !isStr(v.stdout) || !isStr(v.stderr)) {
    return null;
  }
  return { exitCode: v.exitCode, stdout: v.stdout, stderr: v.stderr };
}

/** The answer of an agent without an output schema: its text. */
export function textValue(v: unknown): string | null {
  return isStr(v) ? v : null;
}

/** The `design` output schema (spec §14.3). */
export function designValue(v: unknown): Design | null {
  if (!isObj(v) || !isStr(v.title) || !isStr(v.summary) || !isStr(v.design) || !isStrs(v.acceptance)) return null;
  if (!isTier(v.tier) || !isStr(v.tierRationale)) return null;
  return {
    title: v.title,
    summary: v.summary,
    design: v.design,
    acceptance: [...v.acceptance],
    tier: v.tier,
    tierRationale: v.tierRationale,
  };
}

const OVERVIEW_MAX = SCHEMAS.brief.properties.overview.maxLength;

/** The `brief` output schema: an overview of 1 to 32768 characters (D19). JSON Schema counts code
 * points, not UTF-16 units; `length` bounds them from above, so only a text that may fit is spread. */
export function briefValue(v: unknown): Brief | null {
  if (!isObj(v) || !isStr(v.overview) || v.overview.length === 0 || v.overview.length > 2 * OVERVIEW_MAX) return null;
  if ([...v.overview].length > OVERVIEW_MAX) return null;
  return { overview: v.overview };
}

/** A `writeFiles` effect's value `{dir, files}`: absolute paths. */
export function writeValue(v: unknown): { dir: string; files: string[] } | null {
  if (!isObj(v) || !isStr(v.dir) || !v.dir.startsWith("/") || !isStrs(v.files)) return null;
  if (!v.files.every((f) => f.startsWith("/"))) return null;
  return { dir: v.dir, files: [...v.files] };
}

/** One slice of the `plan` output schema: its types only (the limits are `validatePlan`'s: an invalid plan
 * is a failed round, a value of the wrong shape a failed run). An absent option stays absent. */
function sliceValue(v: unknown): Slice | null {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.goal) || !isStrs(v.files) || !isStrs(v.tests) || !isStr(v.check)) return null;
  if (typeof v.estImplLines !== "number" || !Number.isFinite(v.estImplLines)) return null;
  const { mechanical, startAtCloud } = v;
  if (mechanical !== undefined && typeof mechanical !== "boolean") return null;
  if (startAtCloud !== undefined && typeof startAtCloud !== "boolean") return null;
  return {
    id: v.id,
    goal: v.goal,
    files: [...v.files],
    tests: [...v.tests],
    check: v.check,
    estImplLines: v.estImplLines,
    ...(mechanical === undefined ? {} : { mechanical }),
    ...(startAtCloud === undefined ? {} : { startAtCloud }),
  };
}

/** The `plan` output schema (spec §14.3 TddPlan). */
export function planValue(v: unknown): TddPlan | null {
  if (!isObj(v) || !Array.isArray(v.slices) || !(v.suiteCheck === null || isStr(v.suiteCheck))) return null;
  const slices: Slice[] = [];
  for (const raw of v.slices as readonly unknown[]) {
    const slice = sliceValue(raw);
    if (slice === null) return null;
    slices.push(slice);
  }
  return { slices, suiteCheck: v.suiteCheck };
}

/** One finding of a `Review`. */
export function findingValue(v: unknown): Finding | null {
  if (!isObj(v) || !isStr(v.file) || !isStr(v.message)) return null;
  const severity = SEVERITIES.find((s) => s === v.severity);
  return severity === undefined ? null : { severity, file: v.file, message: v.message };
}

/** The `review` output schema (spec §14.3 Review). */
export function reviewValue(v: unknown): Review | null {
  if (!isObj(v) || !Array.isArray(v.findings)) return null;
  const verdict = VERDICTS.find((x) => x === v.verdict);
  if (verdict === undefined) return null;
  const findings: Finding[] = [];
  for (const raw of v.findings as readonly unknown[]) {
    const finding = findingValue(raw);
    if (finding === null) return null;
    findings.push(finding);
  }
  return { verdict, findings };
}

/** The `impl` output schema (spec §14.3 ImplReport): the two fields, no more. */
export function implValue(v: unknown): ImplReport | null {
  if (!isObj(v) || typeof v.claimedPassed !== "boolean" || !isStr(v.summary)) return null;
  return { claimedPassed: v.claimedPassed, summary: v.summary };
}

/** An `openWorktree` effect's value `{path, branch}` (spec §9): an absolute path and a branch name. */
export function worktreeValue(v: unknown): { path: string; branch: string } | null {
  if (!isObj(v) || !isStr(v.path) || !v.path.startsWith("/") || !isStr(v.branch) || v.branch === "") return null;
  return { path: v.path, branch: v.branch };
}

/** A checkpoint effect's value `{approved, viewWarning}`: the warning is the display error of the
 * view (spec §8, §15) or null; anything else in its place is no warning. */
export function checkpointValue(v: unknown): { approved: boolean; viewWarning: string | null } | null {
  if (!isObj(v) || typeof v.approved !== "boolean") return null;
  return { approved: v.approved, viewWarning: isStr(v.viewWarning) && v.viewWarning !== "" ? v.viewWarning : null };
}

/** A usage effect's value `{usage, usageError}`: exactly one of them is set (spec §11, §14.3). */
export function usageValue(v: unknown): { usage: UsageReport | null; usageError: string | null } | null {
  if (!isObj(v)) return null;
  if (isUsageReport(v.usage) && v.usageError === null) return { usage: v.usage, usageError: null };
  if (v.usage === null && isStr(v.usageError) && v.usageError !== "") return { usage: null, usageError: clip(v.usageError) };
  return null;
}

/** The answer to a `usage` effect as the result carries it (spec §11, §15): the report or the adapter's error,
 * else a `usageError` naming what went wrong; never a failed run. The machine's read and finalize's (step 5) share it. */
export function usageRead(r: EffectResult): { usage: UsageReport | null; usageError: string | null } {
  if (!r.ok) return { usage: null, usageError: `usage: ${clip(`${r.code}: ${r.message}`)}` };
  return usageValue(r.value) ?? { usage: null, usageError: "usage: unexpected result (a usage report or an error)" };
}

/** The longest text of a tool or adapter that goes into the result, in UTF-8 bytes (the result is
 * capped at 50 KiB, spec §11; a design-phase result holds a handful of such texts). */
export const CLIP_BYTES = 1024;

/** `text` within `max` UTF-8 bytes: whole, else a prefix of whole code points plus `…` (counted). */
export function clip(text: string, max: number = CLIP_BYTES): string {
  if (utf8Bytes(text) <= max) return text;
  let out = "";
  let used = utf8Bytes("…");
  for (const ch of text) {
    used += utf8Bytes(ch);
    if (used > max) break;
    out += ch;
  }
  return `${out}…`;
}

// Decoders for effect result values (spec §14.3). `EffectResult.value` is `unknown`: pew checks an
// agent's answer against its output schema, but the core still builds its state from typed values
// only, so a value of the wrong shape is a failed run, never a cast. Every decoder returns null for
// a value that does not match, and copies only the fields it knows. Pure: no node, pi or pew imports.
import type { ShellOutput } from "./commands.ts";
import { SCHEMAS } from "./schemas.ts";
import { utf8Bytes } from "./text.ts";
import {
  QUESTION_ID, QUESTION_KINDS, REQUIREMENT_ID, REQUIREMENT_KINDS, REQUIREMENT_PREFIX, RISK_SIGNAL_KINDS, SEVERITIES, TIERS,
  VERDICTS,
} from "./types.ts";
import type {
  Alternative, Brief, Design, EffectResult, Finding, ImplReport, Question, Requirement, Review, RiskSignal, Slice, TddPlan,
  Tier, UsageReport,
} from "./types.ts";
import { isUsageReport } from "./report.ts";
import type { SignalFloorBasis } from "./routing.ts";

type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === "string";
export const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isTier = (v: unknown): v is Tier => TIERS.some((t) => t === v);

/** A risk-signal floor `{tier, kinds}` of a state an adapter copied (the design phase carries one); copies only its fields. */
export function signalFloorValue(v: unknown): SignalFloorBasis | null {
  if (!isObj(v) || !isTier(v.tier) || !Array.isArray(v.kinds)) return null;
  const kinds = v.kinds.map((k) => RISK_SIGNAL_KINDS.find((known) => known === k));
  return kinds.every((k) => k !== undefined) ? { tier: v.tier, kinds } : null;
}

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

const DESIGN_PROPS = SCHEMAS.design.properties;

/** A string of at least the schema's `minLength`. No upper bound: pew has validated the output against the
 * schema, and typebox counts `maxLength` in grapheme clusters, so any code-point or UTF-16 bound here could only
 * be stricter than pew and fail a run it accepted. (UTF-16 length ≥ graphemes, so the lower bound is never stricter.) */
export const isText = (v: unknown, bounds: { minLength: number }): v is string => isStr(v) && v.length >= bounds.minLength;

/** The items of an array of at most `maxItems` (and at least `minItems`), each decoded by `item`; null
 * when the value is no such array or an item does not decode. */
export function listOf<T>(v: unknown, bounds: { minItems?: number; maxItems: number }, item: (x: unknown) => T | null): T[] | null {
  if (!Array.isArray(v) || v.length < (bounds.minItems ?? 0) || v.length > bounds.maxItems) return null;
  const out: T[] = [];
  for (const raw of v as readonly unknown[]) {
    const x = item(raw);
    if (x === null) return null;
    out.push(x);
  }
  return out;
}

const REQ = DESIGN_PROPS.requirements.items.properties;
function requirementValue(v: unknown): Requirement | null {
  if (!isObj(v) || !isStr(v.id) || !REQUIREMENT_ID.test(v.id) || !isText(v.text, REQ.text)) return null;
  const kind = REQUIREMENT_KINDS.find((k) => k === v.kind);
  return kind === undefined ? null : { id: v.id, kind, text: v.text };
}

const ALT = DESIGN_PROPS.alternatives.items.properties;
function alternativeValue(v: unknown): Alternative | null {
  if (!isObj(v) || !isText(v.option, ALT.option) || !isText(v.whyRejected, ALT.whyRejected)) return null;
  return { option: v.option, whyRejected: v.whyRejected };
}

const SIG = DESIGN_PROPS.riskSignals.items.properties;
function riskSignalValue(v: unknown): RiskSignal | null {
  if (!isObj(v) || !isText(v.path, SIG.path) || !isText(v.why, SIG.why)) return null;
  const signal = RISK_SIGNAL_KINDS.find((k) => k === v.signal);
  return signal === undefined ? null : { signal, path: v.path, why: v.why };
}

/** The rules of §14.3 beyond the schema: ids unique, each id's prefix its kind's, at least one `ac`. */
const tracedRequirements = (rs: readonly Requirement[]): boolean =>
  new Set(rs.map((r) => r.id)).size === rs.length &&
  rs.every((r) => r.id.startsWith(`${REQUIREMENT_PREFIX[r.kind]}-`)) &&
  rs.some((r) => r.kind === "ac");

/** The `design` output schema (spec §14.3) with its bounds, plus the requirement rules the schema cannot
 * say (AC17): a duplicate id, an id whose prefix contradicts its kind, or no `ac` is no Design. */
export function designValue(v: unknown): Design | null {
  if (!isObj(v) || !isStr(v.title) || !isStr(v.summary) || !isStr(v.design)) return null;
  if (!isTier(v.tier) || !isStr(v.tierRationale)) return null;
  const requirements = listOf(v.requirements, DESIGN_PROPS.requirements, requirementValue);
  const assumptions = listOf(v.assumptions, DESIGN_PROPS.assumptions, (x) => (isText(x, DESIGN_PROPS.assumptions.items) ? x : null));
  const alternatives = listOf(v.alternatives, DESIGN_PROPS.alternatives, alternativeValue);
  const riskSignals = listOf(v.riskSignals, DESIGN_PROPS.riskSignals, riskSignalValue);
  if (requirements === null || assumptions === null || alternatives === null || riskSignals === null) return null;
  if (!tracedRequirements(requirements)) return null;
  return {
    title: v.title,
    summary: v.summary,
    design: v.design,
    requirements,
    assumptions,
    alternatives,
    riskSignals,
    tier: v.tier,
    tierRationale: v.tierRationale,
  };
}

/** The `brief` output schema: an overview of at least one character (D19). The upper bound is pew's: it counts
 * graphemes, and a bound here could only be stricter (see `isText`). */
export function briefValue(v: unknown): Brief | null {
  if (!isObj(v) || !isStr(v.overview) || v.overview.length === 0) return null;
  return { overview: v.overview };
}

/** A `writeFiles` effect's value `{dir, files}`: absolute paths. */
export function writeValue(v: unknown): { dir: string; files: string[] } | null {
  if (!isObj(v) || !isStr(v.dir) || !v.dir.startsWith("/") || !isStrs(v.files)) return null;
  if (!v.files.every((f) => f.startsWith("/"))) return null;
  return { dir: v.dir, files: [...v.files] };
}

/** What a ledger write must answer (spec §5.6, §15 `unexpected result (<expected>)`). */
export const LEDGER_WRITE_EXPECTED = "the absolute paths of ledger.json and ledger.md in the launch dir";

/** A ledger write's value (`writeFiles` of `ledger.json` and `ledger.md`, target `launch`): the absolute path of `ledger.md`
 * iff `writeValue` holds exactly `<dir>/ledger.json` and `<dir>/ledger.md` (either order, `dir` with or without its trailing
 * slash), else null. */
export function ledgerWritten(v: unknown): string | null {
  const w = writeValue(v);
  if (w === null) return null;
  const dir = w.dir.replace(/\/+$/, "");
  const json = `${dir}/ledger.json`;
  const md = `${dir}/ledger.md`;
  if (w.files.length !== 2 || !w.files.includes(json) || !w.files.includes(md)) return null;
  return md;
}

/** One slice of the `plan` output schema: its types only (the limits are `validatePlan`'s: an invalid plan
 * is a failed round, a value of the wrong shape a failed run). An absent option stays absent. */
function sliceValue(v: unknown): Slice | null {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.goal) || !isStrs(v.files) || !isStrs(v.tests) || !isStr(v.check)) return null;
  if (typeof v.estImplLines !== "number" || !Number.isFinite(v.estImplLines) || !isStrs(v.covers)) return null;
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
    covers: [...v.covers],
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

const QUESTION = SCHEMAS.impl.properties.questions.items.properties;
/** One question of an `impl` or `review` answer (spec §5.6, §14.3). `blocking` is any boolean: a review question's
 * `blocking: true` is not a failure but the machine's to normalise (§5.6 (3)). */
export function questionValue(v: unknown): Question | null {
  if (!isObj(v) || !isStr(v.id) || !QUESTION_ID.test(v.id) || typeof v.blocking !== "boolean") return null;
  if (!isText(v.question, QUESTION.question) || !isStr(v.evidence) || !isText(v.proposedDefault, QUESTION.proposedDefault)) {
    return null;
  }
  const kind = QUESTION_KINDS.find((k) => k === v.kind);
  if (kind === undefined) return null;
  return { id: v.id, blocking: v.blocking, kind, question: v.question, evidence: v.evidence, proposedDefault: v.proposedDefault };
}

/** The optional `questions` of an answer: absent → [], else at most the schema's `maxItems` (pew counts items
 * exactly), each a question; null when they do not decode. */
const questionsOf = (v: unknown, bounds: { maxItems: number }): Question[] | null =>
  v === undefined ? [] : listOf(v, bounds, questionValue);

/** The `review` output schema (spec §14.3 Review), its questions always present (absent → []). */
export function reviewValue(v: unknown): Required<Review> | null {
  if (!isObj(v) || !Array.isArray(v.findings)) return null;
  const verdict = VERDICTS.find((x) => x === v.verdict);
  if (verdict === undefined) return null;
  const findings: Finding[] = [];
  for (const raw of v.findings as readonly unknown[]) {
    const finding = findingValue(raw);
    if (finding === null) return null;
    findings.push(finding);
  }
  const questions = questionsOf(v.questions, SCHEMAS.review.properties.questions);
  return questions === null ? null : { verdict, findings, questions };
}

/** The `impl` output schema (spec §14.3 ImplReport), its questions always present (absent → []). */
export function implValue(v: unknown): Required<ImplReport> | null {
  if (!isObj(v) || typeof v.claimedPassed !== "boolean" || !isStr(v.summary)) return null;
  const questions = questionsOf(v.questions, SCHEMAS.impl.properties.questions);
  return questions === null ? null : { claimedPassed: v.claimedPassed, summary: v.summary, questions };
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

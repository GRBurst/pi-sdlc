// The decision ledger (spec §5.6 Ledger and Decisions in force, §11, §14.3; GD §7): one entry per question, never removed.
// Pure and deterministic: the digest lines the guardian's seed and the later prompts carry, `ledger.json`, `ledger.md`,
// the shift counts of `SdlcResult.shifts` and the report's drift rate. No clock, no node, pi or pew imports.
import { cell, code, inline, oneLine, utf8Bytes } from "./text.ts";
import type { Effect, LedgerEntry, LedgerEvent, LedgerSource, ShiftCounts } from "./types.ts";

/** The decisions that changed what the run ships (§11: the shifts; §5.6: the decisions in force). */
const APPLIED = new Set<LedgerEntry["decision"]>(["answered", "approved", "adjustment"]);
/** A shift (spec §11): `shift(e) ≥ 2` and a decision that ships it; the one definition, the report's too. */
export const isShift = (e: LedgerEntry): boolean => e.shift !== null && e.shift >= 2 && APPLIED.has(e.decision);

/** `q<n> S<s> <route> <decision>: <baseline> → <decision text>`, one line (§5.6 seed (5)). An entry without a ruling
 * (`unassessed`) has `S-`, its question for the baseline and `-` for the decision text. */
export function digestLine(e: LedgerEntry): string {
  const baseline = e.ruling === null ? e.question.question : e.ruling.baseline;
  const decided = e.ruling === null ? "-" : e.ruling.decision;
  return oneLine(`${e.qid} S${e.shift ?? "-"} ${e.route} ${e.decision}: ${baseline} → ${decided}`);
}

/** A kept line costs its bytes and a newline. */
const lineBytes = (lines: readonly string[]): number => lines.reduce((s, l) => s + utf8Bytes(l) + 1, 0);

/** The digest lines of every entry, oldest first, cut oldest-first so that they fit `bytes` (`utf8Bytes`, a newline
 * per line); a line is kept whole or not at all. */
export function seedDigest(ledger: readonly LedgerEntry[], bytes: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (let i = ledger.length - 1; i >= 0; i--) {
    const line = digestLine(ledger[i] as LedgerEntry);
    used += utf8Bytes(line) + 1;
    if (used > bytes) break;
    out.unshift(line);
  }
  return out;
}

/** The decisions in force for a slice (§5.6 X5): the applied entries with shift ≥ 2 of the whole run and the slice's
 * S1 answers, newest last, cut oldest-first to `bytes` with the first line `… <n> earlier decisions in ledger.md`.
 * `bytes` 0 is off: `[]`; a cap that holds not even the marker gives `[]`. */
export function inForce(ledger: readonly LedgerEntry[], sliceId: string, bytes: number): string[] {
  if (bytes <= 0) return [];
  const lines = ledger
    .filter((e) => isShift(e) || (e.shift === 1 && e.decision === "answered" && e.sources.some((s) => s.sliceId === sliceId)))
    .map(digestLine);
  for (let kept = lines.length; kept >= 0; kept--) {
    const cut = lines.length - kept;
    const out = cut === 0 ? lines : [`… ${cut} earlier decisions in ledger.md`, ...lines.slice(cut)];
    if (lineBytes(out) <= bytes) return out;
  }
  return [];
}

/** `ledger.json` (§5.6, L1): `{entries, events}`, two-space indented, a final newline. */
export function ledgerJson(ledger: readonly LedgerEntry[], events: readonly LedgerEvent[]): string {
  return `${JSON.stringify({ entries: ledger, events }, null, 2)}\n`;
}

const asker = (s: LedgerSource): string => `${s.sliceId}:${s.step}#${s.attempt}`;

const eventLine = (v: LedgerEvent): string => {
  switch (v.event) {
    case "rotation": return `- consult ${v.consult}: rotation to generation ${v.generation} (${inline(v.reason)})`;
    case "guardian_failed": return `- consult ${v.consult}: guardian failed ${code(v.code)}: ${inline(v.message)}`;
    case "tier_question":
      return `- tier question: recommended ${v.recommended} (${v.direction} from ${v.previous}): ${v.approved
        ? `approved, the run continued at ${v.recommended}` : `rejected, the run continued at ${v.previous}`}`;
    default: { const never: never = v; return never; }
  }
};

/** `ledger.md` (§5.6): one table row per entry, in ledger order, then the rotation and failure events. */
export function ledgerMarkdown(ledger: readonly LedgerEntry[], events: readonly LedgerEvent[]): string {
  const lines: string[] = ["# Decision ledger", ""];
  if (ledger.length === 0) lines.push("No worker questions were asked.");
  else {
    lines.push(
      "| q | asked by | kind | question | S | route | decision | decided by | baseline | shipped | scope |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...ledger.map((e) => `| ${[
        e.qid, e.sources.map(asker).join(", "), e.question.kind, e.question.question, e.shift === null ? "-" : `S${e.shift}`,
        e.route, e.decision, e.decidedBy, e.ruling?.baseline ?? "-", e.ruling?.decision ?? "-",
        e.scopeDelta.map((p) => `${p.role} ${p.path}`).join(", "),
      ].map(cell).join(" | ")} |`),
    );
  }
  lines.push("", "## Events", "");
  if (events.length === 0) lines.push("none");
  for (const v of events) lines.push(eventLine(v));
  return `${lines.join("\n")}\n`;
}

/** The effect that writes the ledger to the launch dir, outside every scope: `ledger.json` and `ledger.md` of the run's entries and
 * events. The one builder of the consult's and the phase adjust's own ledger write (§5.6: after every consult the machine writes the ledger).
 * The guardian's settings route a recorded ruling, so a file that was written under others is not this ledger. */
export function ledgerWrite(run: { readonly ledger: readonly LedgerEntry[]; readonly ledgerEvents: readonly LedgerEvent[] }): Extract<Effect, { kind: "writeFiles" }> {
  const files = { "ledger.json": ledgerJson(run.ledger, run.ledgerEvents), "ledger.md": ledgerMarkdown(run.ledger, run.ledgerEvents) };
  return { kind: "writeFiles", target: "launch", worktree: null, files, subject: files["ledger.json"] };
}

/** `SdlcResult.shifts` (§14.3): `consults` and the adjustment slice's id are the machine's, the rest counts the ledger. */
export function shiftCounts(ledger: readonly LedgerEntry[], facts: { consults: number; adjustment: string | null }): ShiftCounts {
  const tier = (n: 1 | 2 | 3): number => ledger.filter((e) => e.shift === n).length;
  return {
    questions: ledger.length,
    blocking: ledger.filter((e) => e.question.blocking).length,
    consults: facts.consults,
    s1: tier(1), s2: tier(2), s3: tier(3),
    owner: ledger.filter((e) => e.decidedBy === "owner").length,
    adjustment: facts.adjustment,
    backlog: ledger.filter((e) => e.decision === "backlog" || e.decision === "unassessed").length,
  };
}

/** `shifts / accepted slices` to two decimals, rounded half-up in decimal (§11), `shifts` = entries with shift ≥ 2 and decision answered, approved or
 * adjustment; `0.00` without an accepted slice. */
export function driftRate(ledger: readonly LedgerEntry[], accepted: number): string {
  const shifts = ledger.filter(isShift).length;
  if (accepted <= 0) return "0.00";
  const hundredths = Math.floor((shifts * 200 + accepted) / (accepted * 2)); // half-up in decimal, integers only
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, "0")}`;
}

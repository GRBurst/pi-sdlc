// The open findings of a run (majors.md §2.2 F2): the blockers and majors that the reviews of the accepted attempts left behind.
// A pass does not stop for them, so the result, its message and the report tell them. Pure: no node, pi or pew imports.
import { clip, findingValue, isObj } from "./decode.ts";
import type { RunFacts } from "./state.ts";
import { cutLine, inline, oneLine, span, utf8Bytes } from "./text.ts";
import type { Finding, RunFinding } from "./types.ts";

type Reviewed = Pick<RunFacts, "plan" | "slices" | "evidence">;

/** The findings in the content of a gate's evidence, in the order of its chunks; [] for any other text. */
function findingsIn(content: string): Finding[] {
  let v: unknown;
  try {
    v = JSON.parse(content);
  } catch {
    return [];
  }
  const reviews: readonly unknown[] = isObj(v) && Array.isArray(v.reviews) ? v.reviews : [];
  return reviews.flatMap((r) => (isObj(r) && Array.isArray(r.findings) ? (r.findings as readonly unknown[]).flatMap((f) => findingValue(f) ?? []) : []));
}

/** All findings of the accepted attempts, minors too, each with the label of its evidence, in the order of plan, gate and chunk. */
const acceptedFindings = (run: Reviewed): { from: string; finding: Finding }[] =>
  (run.plan?.slices ?? []).flatMap(({ id }) => {
    const accepted = run.slices.find((s) => s.id === id);
    if (accepted === undefined) return [];
    const ofAttempt = `:${id}:${accepted.attempts - 1}`;
    return run.evidence
      .filter((e) => e.label.startsWith("review:") && e.label.endsWith(ofAttempt))
      .flatMap((e) => findingsIn(e.content).map((finding) => ({ from: e.label, finding })));
  });

/** What a run remembers: every blocker and major of the accepted attempts, uncut. */
export const openFindings = (run: Reviewed): RunFinding[] =>
  acceptedFindings(run)
    .flatMap(({ from, finding: { severity, file, message } }) => (severity === "minor" ? [] : [{ severity, from, file, message }]))
    .map((f, i) => ({ id: `F${i + 1}`, severity: f.severity, state: "open", from: f.from, file: f.file, message: f.message, why: null }));

export const minorFindings = (run: Reviewed): number => acceptedFindings(run).filter((f) => f.finding.severity === "minor").length;

/** The bytes the findings may take in the serialised result (the table at `WARNINGS_MAX_BYTES`, state.ts). */
export const FINDINGS_MAX_BYTES = 24 * 1024;
const LISTED = 30;

/** The findings as the result holds them: the first ones, at most 30 and within `FINDINGS_MAX_BYTES`, their texts cut. */
export function listedFindings(findings: readonly RunFinding[]): RunFinding[] {
  const out: RunFinding[] = [];
  let bytes = 2;
  for (const f of findings.slice(0, LISTED)) {
    const short = { ...f, file: clip(oneLine(f.file), 200), message: clip(oneLine(f.message), 600) };
    bytes += utf8Bytes(JSON.stringify(short)) + 1;
    if (bytes > FINDINGS_MAX_BYTES) break;
    out.push(short);
  }
  return out;
}

const NOTED = 10;
const plural = (n: number, one: string, more: string): string => (n === 1 ? one : more);

/** What a run's message says of its findings: how many, at most ten of them in a line each, and how many more there are. */
export function findingsNote(findings: readonly RunFinding[]): string[] {
  if (findings.length === 0) return [];
  const counts = (["blocker", "major"] as const)
    .map((severity) => ({ severity, n: findings.filter((f) => f.severity === severity).length }))
    .flatMap(({ severity, n }) => (n === 0 ? [] : [`${n} ${severity}`]));
  const more = findings.length - NOTED;
  return [
    `OPEN: ${counts.join(" and ")} ${plural(findings.length, "finding. Read it", "findings. Read them")} before you merge.`,
    ...findings.slice(0, NOTED).map((f) => cutLine(`- ${f.id} ${f.severity} ${span(clip(f.file, 80))}: ${inline(clip(f.message, 240))}`, 200)),
    ...(more > 0 ? [`… and ${more} more`] : []),
  ];
}

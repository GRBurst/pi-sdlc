// The open findings of a run (majors.md §2.2 F2): the blockers and majors that the last reviews of the accepted slices left behind.
// A pass does not stop for them, so the result, its message and the report tell them. Pure: no node, pi or pew imports.
import { clip, findingValue, isObj } from "./decode.ts";
import type { RunFacts } from "./state.ts";
import { cutLine, inline, oneLine, span, utf8Bytes } from "./text.ts";
import type { Finding, RunFinding } from "./types.ts";

type Reviewed = Pick<RunFacts, "plan" | "slices" | "evidence" | "restarts">;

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

/** `review:<gate>:<slice>:<attempt>` (`evidenceLabel`). */
const REVIEW_LABEL = /^review:(.+):([^:]+):(\d+)$/;

/** The last run of each gate on slice `id`, in the order they ran: its label, its attempt and its text. A gate may have run for the last time
 * before the accepted attempt. A slice that began again threw its work away: what was said of that does not count. */
function lastRuns(run: Reviewed, id: string): { label: string; attempt: number; content: string }[] {
  const from = Math.max(0, ...(run.restarts ?? []).filter((r) => r.sliceId === id).map((r) => r.attempt));
  const last = new Map<string, { label: string; attempt: number; content: string }>();
  for (const { label, content } of run.evidence) {
    const [, gate, slice, a] = REVIEW_LABEL.exec(label) ?? [];
    if (slice !== id || Number(a) < from) continue;
    last.delete(gate);
    last.set(gate, { label, attempt: Number(a), content });
  }
  return [...last.values()];
}

/** The findings that the accepted slices' last reviews left, minors too, in the order of plan, gate and chunk. Of a gate that has not run
 * again since an `earlier` attempt its blockers are left out: they were the reason of a fix, and every gate after it has passed. */
const leftFindings = (run: Reviewed): { from: string; earlier: boolean; finding: Finding }[] =>
  (run.plan?.slices ?? []).flatMap(({ id }) => {
    const accepted = run.slices.find((s) => s.id === id);
    if (accepted === undefined) return [];
    return lastRuns(run, id).flatMap(({ label, attempt, content }) => {
      const earlier = attempt < accepted.attempts - 1;
      return findingsIn(content).filter((f) => !earlier || f.severity !== "blocker").map((finding) => ({ from: label, earlier, finding }));
    });
  });

/** What a run remembers: every open blocker and major, uncut. */
export const openFindings = (run: Reviewed): RunFinding[] =>
  leftFindings(run)
    .flatMap(({ from, earlier, finding: { severity, file, message } }) => (severity === "minor" ? [] : [{ severity, from, earlier, file, message }]))
    .map(({ severity, ...f }, i) => ({ id: `F${i + 1}`, severity, state: "open", ...f, why: null }));

export const minorFindings = (run: Reviewed): number => leftFindings(run).filter((f) => f.finding.severity === "minor").length;

/** The bytes the findings may take in the serialised result; `sealed` (state.ts) lists fewer when the whole is too large. */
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

/** That `n` of `all` findings are of an earlier attempt, as the rest of a line; nothing for none. */
function earlierNote(n: number, all: number): string {
  if (n === 0) return "";
  const who = n < all ? `${n} of them ${plural(n, "is", "are")}` : plural(n, "It is", "They are");
  return ` ${who} from an earlier attempt and nobody has looked at ${plural(n, "it again since: it", "them again since: they")} may be fixed.`;
}

/** Where the findings are that the note does not name: `listed` of `all` are in the result, and all in the report, if the run wrote its
 * `archive`, else in the evidence. */
function restNote(all: number, listed: number, archive: string | null): string[] {
  const more = all - NOTED;
  if (listed === all) return more > 0 ? [`… and ${more} more in the result's \`findings\`.`] : [];
  const place = archive === null ? "the run's evidence" : "the archive's `report.md`";
  return [`${more > 0 ? `… and ${more} more. ` : ""}The result's \`findings\` hold ${listed === 0 ? "none of them" : `the first ${listed}`}, ${place} all.`];
}

/** What a run's message says of its findings: how many, at most ten of them in a line each, and where the others are. */
export function findingsNote(findings: readonly RunFinding[], listed = findings.length, archive: string | null = null): string[] {
  if (findings.length === 0) return [];
  const counts = (["blocker", "major"] as const)
    .map((severity) => ({ severity, n: findings.filter((f) => f.severity === severity).length }))
    .flatMap(({ severity, n }) => (n === 0 ? [] : [`${n} ${severity}`]));
  return [
    `OPEN: ${counts.join(" and ")} ${plural(findings.length, "finding. Read it", "findings. Read them")} before you merge.${earlierNote(findings.filter((f) => f.earlier).length, findings.length)}`,
    ...findings.slice(0, NOTED).map((f) => cutLine(`- ${f.id} ${f.severity}${f.earlier ? " (earlier attempt)" : ""} ${span(clip(f.file, 80))}: ${inline(clip(f.message, 240))}`, 200)),
    ...restNote(findings.length, listed, archive),
  ];
}

// Review gate selection, failure and labels (spec §5.4, D21, §11). Pure: no node, pi or pew imports.
import { sampled } from "./audit.ts";
import { norm } from "./signature.ts";
import type { FailureDetail } from "./signature.ts";
import { SEVERITIES } from "./types.ts";
import type { Finding, Review, ReviewGate } from "./types.ts";

/** The gates of `reviews[t]` that run at attempt `a`, in list order:
 * `(when = every_attempt ∨ a = 0) ∧ (sample = 1 ∨ sampled(seed, sliceId, name, sample))`. */
export function activeGates(gates: readonly ReviewGate[], a: number, seed: string, sliceId: string): ReviewGate[] {
  return gates.filter(
    (g) => (g.when === "every_attempt" || a === 0) && (g.sample === 1 || sampled(seed, sliceId, g.name, g.sample)),
  );
}

/** §5.2: a review blocks iff its verdict is `fail` or one of its findings is a blocker. */
export function reviewBlocks(r: Review): boolean {
  return r.verdict === "fail" || r.findings.some((f) => f.severity === "blocker");
}

/** The finding of a failing plan review that gave none: the re-plan prompt always says why (the adjust phase's rejection too). */
export const NO_FINDINGS = "the plan review failed the plan without giving findings";

/** The findings blockers first, then major, then minor, each group in the given order (a validatePlan
 * error counts as a blocker): a message that is clipped from its end loses the least important (the adjust phase's too). */
export const worstFirst = (findings: readonly (Finding | string)[]): (Finding | string)[] =>
  [...findings].sort((a, b) => (typeof a === "string" ? 0 : SEVERITIES.indexOf(a.severity)) - (typeof b === "string" ? 0 : SEVERITIES.indexOf(b.severity)));

/** The findings of the blocking reviews: their blockers; a failing review without a blocker
 * contributes all its findings, so that its reasons reach the detail. */
export function blockingFindings(reviews: readonly Review[]): Finding[] {
  return reviews.filter(reviewBlocks).flatMap((r) => {
    const blockers = r.findings.filter((f) => f.severity === "blocker");
    return blockers.length > 0 ? blockers : r.findings;
  });
}

/** The majors of every review of a failed gate, a passing one too, that are not among `blockingFindings`: the fix is told of them, the
 * failure and its signature are not made of them. */
export function otherMajors(reviews: readonly Review[]): Finding[] {
  const blocking = new Set(blockingFindings(reviews));
  return reviews.flatMap((r) => r.findings).filter((f) => f.severity === "major" && !blocking.has(f));
}

const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** The failure of a blocked gate: kind `<step>_blocked`, detail `<name>: <messages>`, one message
 * per line, sorted by code unit of `norm(message)`, the raw text breaking ties: the signature hashes
 * normalized text, so a line number must not reorder the messages. */
export function gateFailure(g: ReviewGate, findings: readonly Finding[]): FailureDetail {
  const messages = findings.map((f) => f.message).sort((x, y) => cmp(norm(x), norm(y)) || cmp(x, y));
  return { kind: `${g.step}_blocked`, detail: `${g.name}: ${messages.join("\n")}` };
}

/** §11: the label of a gate's agent, `<name>:<slice>:<attempt>:<chunk>`. */
export function gateLabel(g: ReviewGate, slice: string, a: number, k: number): string {
  return `${g.name}:${slice}:${a}:${k}`;
}

// Failure signatures and the escalation trigger (spec §5.2). Pure: no node, pi or pew imports.
import { fnv1a32 } from "./audit.ts";
import { utf8Bytes } from "./text.ts";
import type { FailureKind } from "./types.ts";

/** What a failed attempt leaves for the ladder: its kind and its signature. */
export interface FailureSig {
  kind: FailureKind;
  sig: string;
}

/** A failure before it is hashed: the kind and the text that identifies it (check tail, or a
 * gate's name and sorted messages). */
export interface FailureDetail {
  kind: FailureKind;
  detail: string;
}

export const CHECK_TAIL_BYTES = 8192;

/** The check output a failure carries (the signature's detail and the fix prompt): the last
 * `maxBytes` UTF-8 bytes (8 KiB), never splitting a code point. */
export function checkTail(output: string, maxBytes: number = CHECK_TAIL_BYTES): string {
  // Each UTF-16 unit is at least one byte, so the last `maxBytes` units hold the tail.
  const points = Array.from(output.length > maxBytes ? output.slice(output.length - maxBytes) : output);
  let bytes = 0;
  let start = points.length;
  while (start > 0) {
    const n = utf8Bytes(points[start - 1]);
    if (bytes + n > maxBytes) break;
    bytes += n;
    start--;
  }
  return points.slice(start).join("");
}

export const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

/** Strips ANSI escapes, maps digit runs to `#`, collapses whitespace runs to one space, trims. */
export function norm(text: string): string {
  return text.replace(ANSI, "").replace(/[0-9]+/g, "#").replace(/\s+/g, " ").trim();
}

/** `kind:` + 8 lowercase hex digits of `fnv1a32(norm(detail))`. */
export function sig(kind: FailureKind, detail: string): string {
  return `${kind}:${fnv1a32(norm(detail)).toString(16).padStart(8, "0")}`;
}

/** A failed attempt after a previous one, with the same signature (kind included). */
export function repeatedSig(f: FailureSig, prev?: FailureSig): boolean {
  return prev !== undefined && f.sig === prev.sig;
}

/** §5.2: `kind ∈ {regression, tool_claim} ∨ (a ≥ 1 ∧ sig(f_a) = sig(f_{a−1}))`; `prev` is `f_{a−1}`,
 * absent at `a = 0`. */
export function isTrigger(f: FailureSig, prev?: FailureSig): boolean {
  return f.kind === "regression" || f.kind === "tool_claim" || repeatedSig(f, prev);
}

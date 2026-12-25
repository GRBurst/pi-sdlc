// The guardian's `contextTokens` (spec §5.3 "Persistence", rev 6.2; probes P4 and P6b): the context size of a guardian send's
// last model request, the input of the rotation rule (§5.6). They are kept in memory, one store per `activate` (no module-level
// state, P6b): the setup hook opens the entry of a guardian send's `sdlcTurnToken` (null) and every real request's `message_end`
// updates it; the interpreter clears it before the send and takes it after, as a part of the send's outcome, which the run's record
// keeps (`effect-record.ts`). pew runs no setup hook for a send that it answers from its journal: no entry.
// Adapter: no pew import.

/** The entries the setup hook writes and the interpreter takes, by `sdlcTurnToken`. */
export interface ContextTokenEntries {
  /** The setup hook, at a guardian send's setup: the entry is null (no request seen yet), whatever was there. */
  open(token: string): void;
  /** The setup hook, at a real request's `message_end`: the context of the send's latest request. Only an open entry. */
  update(token: string, tokens: number): void;
  /** The interpreter, before each guardian send: an entry of an earlier send is never read. */
  clear(token: string): void;
  /** The interpreter, after an ok send: the entry, or undefined when pew answered from its journal; deleted. */
  take(token: string): { readonly tokens: number | null } | undefined;
}

export function makeContextTokenEntries(): ContextTokenEntries {
  const entries = new Map<string, number | null>();
  return {
    open: (token) => void entries.set(token, null),
    update(token, tokens) {
      if (entries.has(token)) entries.set(token, tokens);
    },
    clear: (token) => void entries.delete(token),
    take(token) {
      if (!entries.has(token)) return undefined;
      const tokens = entries.get(token) ?? null;
      entries.delete(token);
      return { tokens };
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A real request's context (P4): `input + cacheRead + cacheWrite` of an assistant `message_end` whose `stopReason` is not
 * `aborted` and whose sum is > 0 (pew aborts every send after `workflow_result`: its last `message_end` is an aborted one of
 * zero usage). An absent field counts 0; a field that is no finite count ≥ 0 makes it no request. Else undefined. */
export function requestContext(event: unknown): number | undefined {
  if (!isRecord(event) || event.type !== "message_end") return undefined;
  const m = event.message;
  if (!isRecord(m) || m.role !== "assistant" || m.stopReason === "aborted" || !isRecord(m.usage)) return undefined;
  let sum = 0;
  for (const field of ["input", "cacheRead", "cacheWrite"]) {
    const v = m.usage[field];
    if (v === undefined) continue;
    if (!isCount(v)) return undefined;
    sum += v;
  }
  return sum > 0 ? sum : undefined;
}

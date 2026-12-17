// A mirror of pew's checkpoint validation, for the tests only (the core never imports pew). Source:
// pi-extensible-workflows 6.4.0, `src/validation.ts` `validateCheckpoint` (spec §8 cites it as
// `pew:validation.ts:16-17`) with its helpers `object` and `jsonValue` of `src/utils.ts`. The caps are
// on the encoded value: `Buffer.byteLength(prompt) ≤ 1024` and `Buffer.byteLength(JSON.stringify(context))
// ≤ 4096` (the core stays under 4000, spec §8). Keep it equal to pew's text when the pin moves.

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** What pew throws as `fail("INVALID_METADATA", message)`. */
export class PewValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (code: string, message: string): never => {
  throw new PewValidationError(code, message);
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isStringKey = (key: PropertyKey): key is string => typeof key === "string";

export function jsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  const keys = ownKeys.filter(isStringKey);
  if (keys.length !== ownKeys.length) return false;
  seen.add(value);
  const items = Array.isArray(value) ? Array.from(value) : keys.map((key) => (value as Record<string, unknown>)[key]);
  const valid = items.every((item) => jsonValue(item, seen));
  seen.delete(value);
  return valid;
}

export interface CheckpointInput {
  name: string;
  prompt: string;
  context: JsonValue;
}

/** pew's `validateCheckpoint`, line for line. */
export function validateCheckpoint(value: unknown): CheckpointInput {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !["name", "prompt", "context"].includes(key)) ||
    typeof value.name !== "string" ||
    value.name.trim() === "" ||
    typeof value.prompt !== "string" ||
    !jsonValue(value.context)
  ) {
    fail("INVALID_METADATA", "checkpoint requires only name, prompt, and JSON context");
  }
  const v = value as Record<string, unknown>;
  if (Buffer.byteLength(v.prompt as string) > 1024) fail("INVALID_METADATA", "checkpoint prompt exceeds 1024 UTF-8 bytes");
  if (Buffer.byteLength(JSON.stringify(v.context)) > 4096) fail("INVALID_METADATA", "checkpoint context exceeds 4096 UTF-8 bytes");
  return { name: v.name as string, prompt: v.prompt as string, context: v.context as JsonValue };
}

/** The part of an effect that pew's `checkpoint()` receives: the adapter drops `kind` and `view`. */
export const pewInput = (e: { name: string; prompt: string; context: unknown }): unknown => ({
  name: e.name,
  prompt: e.prompt,
  context: e.context,
});

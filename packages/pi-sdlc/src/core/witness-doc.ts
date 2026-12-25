// The document a configured witness command prints on stdout: `{"version": 1, "witnesses": [{kind, level, path, rule, detail}]}`.
// Its strict parser: every error at once, or the witnesses; never some of both. Pure: no node, pi or pew imports.
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { RiskSignalKind } from "./types.ts";

/** A witness of a command's document. Its `rule`, always "command" there, is not kept. */
export interface CommandWitness {
  kind: RiskSignalKind;
  level: 1 | 2;
  path: string; // toplevel-relative, 1..4096 characters
  detail: string; // 1..256 characters
}

export type ParseWitnessDocResult =
  | { ok: true; witnesses: CommandWitness[] }
  | { ok: false; errors: string[] }; // `<dot path>: <message>`, at least one

const DOC_VERSION = 1;
const MAX_WITNESSES = 256;
const MAX_PATH = 4096;
const MAX_DETAIL = 256;
const ROOT = "(root)";
const RULE = "command";
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The rule of one key's value: null when it holds, else the message. */
type Rule = (v: unknown) => string | null;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const holds = (pred: (v: unknown) => boolean, message: string): Rule => (v) => (pred(v) ? null : message);
const isPath = (v: unknown): boolean =>
  typeof v === "string" && v.length <= MAX_PATH && !CONTROL.test(v) && !v.split("/").some((s) => s === "" || s === "." || s === "..");

const DOC_RULES: Readonly<Record<string, Rule>> = {
  version: holds((v) => v === DOC_VERSION, `must be ${DOC_VERSION}`),
  witnesses: holds((v) => Array.isArray(v) && v.length <= MAX_WITNESSES, `must have 0..${MAX_WITNESSES} entries`),
};
const ENTRY_RULES: Readonly<Record<string, Rule>> = {
  kind: holds((v) => RISK_SIGNAL_KINDS.some((k) => k === v), `must be one of ${RISK_SIGNAL_KINDS.join(", ")}`),
  level: holds((v) => v === 1 || v === 2, "must be 1 or 2"),
  path: holds(isPath, "must be a toplevel-relative path"),
  rule: holds((v) => v === RULE, `must be "${RULE}"`),
  detail: holds((v) => typeof v === "string" && v.length >= 1 && v.length <= MAX_DETAIL, `must be a string of 1..${MAX_DETAIL} characters`),
};

/** The errors of an object that has exactly the keys of `rules`: the unknown keys in their order, then the rules in theirs. */
function keyErrors(v: Record<string, unknown>, rules: Readonly<Record<string, Rule>>, prefix: string): string[] {
  const unknown = Object.keys(v).filter((key) => !Object.hasOwn(rules, key)).map((key) => `${prefix}${key}: unknown key`);
  const wrong = Object.entries(rules).flatMap(([key, rule]) => {
    const message = Object.hasOwn(v, key) ? rule(v[key]) : "missing";
    return message === null ? [] : [`${prefix}${key}: ${message}`];
  });
  return [...unknown, ...wrong];
}

const entryErrors = (v: unknown, i: number): string[] =>
  isRecord(v) ? keyErrors(v, ENTRY_RULES, `witnesses.${i}.`) : [`witnesses.${i}: must be an object`];

/** How many keys the objects of a JSON text have, repeated ones included, however they are spelt: outside of its strings, a colon
 * only follows a key. */
const keysIn = (json: string): number => json.replace(/\\./g, "").replace(/"[^"]*"/g, "").split(":").length - 1;
const keysOf = (rules: object): number => Object.keys(rules).length;

/** The document `text` holds, or every error: the document's own first, then each entry's in array order. A document without any
 * other error is refused for a repeated key: JSON.parse drops what the first one held, which may be a finding. */
export function parseWitnessDoc(text: string): ParseWitnessDocResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, errors: [`${ROOT}: not JSON`] };
  }
  if (!isRecord(doc)) return { ok: false, errors: [`${ROOT}: must be an object`] };
  const entries: readonly unknown[] = DOC_RULES.witnesses(doc.witnesses) === null ? (doc.witnesses as unknown[]) : [];
  const errors = [...keyErrors(doc, DOC_RULES, ""), ...entries.flatMap(entryErrors)];
  if (errors.length > 0) return { ok: false, errors };
  // no error: every object has each key of its rules and no other
  if (keysIn(text) !== keysOf(DOC_RULES) + entries.length * keysOf(ENTRY_RULES)) return { ok: false, errors: [`${ROOT}: a key occurs twice in one object`] };
  const witnesses = (entries as CommandWitness[]).map(({ kind, level, path, detail }) => ({ kind, level, path, detail }));
  return { ok: true, witnesses };
}

// A minimal JSON-schema validator for the closed schemas of `SCHEMAS` (draft-07 subset: the keywords of
// `SUPPORTED_KEYWORDS`). Returns the errors; [] = valid. `types-schemas.test.ts` pins that `SCHEMAS` uses no
// other keyword, so the fake ctx checks its answers against every rule of the schemas.
// Lengths are UTF-16 code units: stricter than pew (typebox counts graphemes), so a test must never rely on it
// for a boundary pew would accept; the decoders check no upper length bound for that reason.
type Schema = Record<string, unknown>;

/** The keywords this mirror implements (`additionalProperties` only as `false`). */
export const SUPPORTED_KEYWORDS: readonly string[] = [
  "type", "enum", "required", "properties", "additionalProperties", "items", "minimum", "minLength", "maxLength",
  "pattern", "minItems", "maxItems", "uniqueItems",
];

const typeOk = (t: string, v: unknown): boolean => {
  switch (t) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    case "array": return Array.isArray(v);
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
    default: return false;
  }
};

export function schemaErrors(schema: unknown, value: unknown, at = "$"): string[] {
  const s = schema as Schema;
  const types = s.type === undefined ? null : ([] as string[]).concat(s.type as string | string[]);
  if (types !== null && !types.some((t) => typeOk(t, value))) return [`${at}: not ${types.join("|")}`];
  if (Array.isArray(s.enum) && !s.enum.includes(value)) return [`${at}: not in enum`];
  const errs: string[] = [];
  if (typeof value === "number" && typeof s.minimum === "number" && value < s.minimum) errs.push(`${at}: below minimum`);
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) errs.push(`${at}: too short`);
    if (typeof s.maxLength === "number" && value.length > s.maxLength) errs.push(`${at}: too long`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) errs.push(`${at}: does not match ${s.pattern}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) errs.push(`${at}: fewer than ${s.minItems} items`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) errs.push(`${at}: more than ${s.maxItems} items`);
    if (s.uniqueItems === true) {
      const seen = new Set<string>();
      for (const x of value) {
        const k = JSON.stringify(x);
        if (seen.has(k)) errs.push(`${at}: duplicate item ${k}`);
        seen.add(k);
      }
    }
  }
  if (Array.isArray(value) && s.items !== undefined) value.forEach((x, i) => errs.push(...schemaErrors(s.items, x, `${at}[${i}]`)));
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    const props = (s.properties ?? {}) as Record<string, unknown>;
    for (const k of (s.required ?? []) as string[]) if (!Object.hasOwn(o, k)) errs.push(`${at}.${k}: missing`);
    for (const k of Object.keys(o)) {
      if (Object.hasOwn(props, k)) errs.push(...schemaErrors(props[k], o[k], `${at}.${k}`));
      else if (s.additionalProperties === false) errs.push(`${at}.${k}: unexpected`);
    }
  }
  return errs;
}

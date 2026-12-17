// A minimal JSON-schema validator for the closed schemas of `SCHEMAS` (draft-07 subset: type, enum, required,
// properties, additionalProperties: false, items, minimum, minLength, maxLength). Returns the errors; [] = valid.
type Schema = Record<string, unknown>;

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

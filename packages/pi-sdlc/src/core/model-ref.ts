// Physical model refs (spec §4, §14.1): `provider/model:thinking`, thinking mandatory (RC §Q3).
// The one source of truth for the thinking levels and the ref pattern. Pure: no node, pi or pew imports.

/** pew's thinking levels (runtime-compat §Q3); a physical ref must name one. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** `provider/model:thinking`: a provider without `/`, `:` or spaces, a model without spaces. */
// The model is any non-empty run up to the last `:thinking`, slashes and colons included (pew parses it so).
export const PHYSICAL_REF = new RegExp(`^[^/:\\s]+/\\S+:(${THINKING_LEVELS.join("|")})$`);

export interface PhysicalRef {
  provider: string;
  model: string;
  thinking: string;
}

export function isPhysicalRef(ref: string): boolean {
  return PHYSICAL_REF.test(ref);
}

/** The parts of a physical ref, or null when `ref` is not one. */
export function parsePhysicalRef(ref: string): PhysicalRef | null {
  if (!isPhysicalRef(ref)) return null;
  const slash = ref.indexOf("/");
  const colon = ref.lastIndexOf(":");
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1, colon), thinking: ref.slice(colon + 1) };
}

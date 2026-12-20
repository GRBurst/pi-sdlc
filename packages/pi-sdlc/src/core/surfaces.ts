// The repo-owned `.pi-sdlc/surfaces.json` manifest: a strict parser and the segment-wise glob matcher (pure).
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { RiskSignalKind } from "./types.ts";

/** The manifest's path in the repository, and the prefix every parse error carries. */
export const SURFACES_PATH = ".pi-sdlc/surfaces.json";

/** One manifest entry: a path glob, the kind it grades, and its level. */
export interface SurfaceEntry {
  glob: string; // 1..300 chars, toplevel-relative, no "." or ".." or empty segments, none of [ ] { } \ !
  kind: RiskSignalKind;
  level: 1 | 2;
}

export type ParseSurfacesResult =
  | { ok: true; entries: SurfaceEntry[] }
  | { ok: false; errors: string[] };

const MANIFEST_VERSION = 1;
const MAX_ENTRIES = 256;
const MAX_GLOB = 300;
const ROOT = "(root)";
const ENTRY_KEYS: ReadonlySet<string> = new Set(["glob", "kind", "level"]);
const KINDS_MSG = `must be one of ${RISK_SIGNAL_KINDS.join(", ")}`;
/** Characters a glob may never carry: bracket and brace forms are not part of the vocabulary. */
const GLOB_FORBIDDEN: ReadonlySet<string> = new Set(["[", "]", "{", "}", "\\", "!"]);

const line = (path: string, message: string): string => `${SURFACES_PATH}: ${path}: ${message}`;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isGlob(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1 || v.length > MAX_GLOB || v.startsWith("/")) return false;
  if ([...v].some((c) => GLOB_FORBIDDEN.has(c))) return false;
  return !v.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

/** The errors of one entry at `path`, and the entry itself when it is valid. */
function entryAt(v: unknown, path: string): { entry: SurfaceEntry | null; errors: string[] } {
  if (!isRecord(v)) return { entry: null, errors: [line(path, "must be an object")] };
  const errors: string[] = [];
  for (const key of Object.keys(v)) {
    if (!ENTRY_KEYS.has(key)) errors.push(line(`${path}.${key}`, "unknown key"));
  }
  let glob: string | null = null;
  if (!Object.hasOwn(v, "glob")) errors.push(line(`${path}.glob`, "missing"));
  else if (isGlob(v.glob)) glob = v.glob;
  else errors.push(line(`${path}.glob`, "must be a glob"));
  let kind: RiskSignalKind | null = null;
  if (!Object.hasOwn(v, "kind")) errors.push(line(`${path}.kind`, "missing"));
  else {
    const k = RISK_SIGNAL_KINDS.find((x) => x === v.kind);
    if (k) kind = k;
    else errors.push(line(`${path}.kind`, KINDS_MSG));
  }
  let level: 1 | 2 | null = null;
  if (!Object.hasOwn(v, "level")) errors.push(line(`${path}.level`, "missing"));
  else if (v.level === 1) level = 1;
  else if (v.level === 2) level = 2;
  else errors.push(line(`${path}.level`, "must be 1 or 2"));
  return glob !== null && kind !== null && level !== null
    ? { entry: { glob, kind, level }, errors }
    : { entry: null, errors };
}

/** Parses `.pi-sdlc/surfaces.json` strictly (CT-6). */
export function parseSurfaces(text: string): ParseSurfacesResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, errors: [line(ROOT, "not JSON")] };
  }
  if (!isRecord(doc)) return { ok: false, errors: [line(ROOT, "must be an object")] };
  const errors: string[] = [];
  for (const key of Object.keys(doc)) {
    if (key !== "version" && key !== "surfaces") errors.push(line(key, "unknown key"));
  }
  if (!Object.hasOwn(doc, "version")) errors.push(line("version", "missing"));
  else if (doc.version !== MANIFEST_VERSION) errors.push(line("version", `must be ${MANIFEST_VERSION}`));
  if (!Object.hasOwn(doc, "surfaces")) errors.push(line("surfaces", "missing"));
  else if (!Array.isArray(doc.surfaces) || doc.surfaces.length > MAX_ENTRIES) {
    errors.push(line("surfaces", `must have 0..${MAX_ENTRIES} entries`));
  } else {
    const entries: SurfaceEntry[] = [];
    doc.surfaces.forEach((e, i) => {
      const r = entryAt(e, `surfaces.${i}`);
      errors.push(...r.errors);
      if (r.entry) entries.push(r.entry);
    });
    if (errors.length === 0) return { ok: true, entries };
  }
  return { ok: false, errors };
}

/** One path segment against one glob segment (neither carries `/`): `?`, `*` and literals, greedily. */
function segMatch(g: string, s: string): boolean {
  let gi = 0;
  let si = 0;
  let star = -1; // the glob index of the last `*` seen, or -1
  let resume = 0; // the path index that `*` would resume at
  while (si < s.length) {
    // A glob `*` is always a wildcard, even when the path carries a literal `*` at that spot.
    if (gi < g.length && g[gi] === "*") {
      star = gi++;
      resume = si;
    } else if (gi < g.length && (g[gi] === "?" || g[gi] === s[si])) {
      gi++;
      si++;
    } else if (star >= 0) {
      gi = star + 1;
      si = ++resume;
    } else {
      return false;
    }
  }
  while (gi < g.length && g[gi] === "*") gi++;
  return gi === g.length;
}

/**
 * Matches a whole toplevel-relative path against a segment-wise glob (INV-5), case-sensitively,
 * without any regex and in O(|glob|·|path|): each glob segment expands the set of reachable
 * path-segment indices once, and each pair is matched by the greedy two-pointer `segMatch`.
 */
export function globMatch(glob: string, path: string): boolean {
  const g = glob.split("/");
  const p = path.split("/");
  let reach: number[] = [0]; // path-segment indices a glob prefix can still end at
  for (const seg of g) {
    const next = new Set<number>();
    if (seg === "**") {
      // `**` matches zero or more whole segments: from the smallest reachable index to the end.
      let from = p.length;
      for (const pi of reach) from = Math.min(from, pi);
      for (let k = from; k <= p.length; k++) next.add(k);
    } else {
      for (const pi of reach) {
        if (pi < p.length && segMatch(seg, p[pi])) next.add(pi + 1);
      }
    }
    if (next.size === 0) return false;
    reach = [...next];
  }
  return reach.includes(p.length);
}

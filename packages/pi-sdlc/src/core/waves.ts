// Slice DAG and mechanical wave packing (spec §3.2): graph validation over `Slice.dependsOn` and the
// owned paths (`files ∪ tests`), plus the deterministic wave packer with hub serialization.
// Pure: imports only `globMatch` from ./surfaces.ts (never the manifest-parsing side) and the types
// from ./types.ts. Every id, dep and path in a message goes through `show`, byte-identical to plan.ts
// `quoteJson` for strings (a private copy because importing plan.ts would create a cycle).
import { globMatch } from "./surfaces.ts";
import type { HubSerializationNote, PackWavesOptions, Slice, Wave, WavePackResult } from "./types.ts";

/** The shared manifest/lockfile hub globs (spec §3.2.1), verbatim and in order. */
export const DEFAULT_SHARED_HUB_GLOBS: readonly string[] = [
  "Cargo.toml",
  "**/Cargo.toml",
  "Cargo.lock",
  "**/Cargo.lock",
  "flake.nix",
  "**/flake.nix",
  "flake.lock",
  "**/flake.lock",
  "package.json",
  "**/package.json",
  "*-lock.*",
  "**/*-lock.*",
  "pnpm-lock.yaml",
  "**/pnpm-lock.yaml",
];

/** Characters a message must not hold raw: C0, DEL and C1 controls, the line and paragraph
 * separators, the bidirectional overrides and isolates — the same class plan.ts `quoteJson` escapes. */
const PATH_UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const PATH_UNSAFE_ALL = new RegExp(PATH_UNSAFE, "gu");

/** A slice id, dep or path as a message repeats it: `JSON.stringify` with the unsafe characters
 * escaped as `\u` plus 4 lower-case hex digits. */
function show(s: string): string {
  return JSON.stringify(s).replace(PATH_UNSAFE_ALL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** ASCII order by code unit, never `localeCompare` (INV-3). */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Collapse `/+` to `/`, strip leading `./` repeatedly, then strip one trailing `/` unless the
 * result is exactly "/" (AC-7). */
export function normalizeOwnedPath(path: string): string {
  let out = path.replace(/\/+/g, "/");
  while (out.startsWith("./")) out = out.slice(2);
  if (out.endsWith("/") && out !== "/") out = out.slice(0, -1);
  return out;
}

/** The unique normalized owned paths of a slice: `files` then `tests`, normalized (AC-11). */
export function ownedPaths(s: Slice): Set<string> {
  return new Set([...s.files, ...s.tests].map(normalizeOwnedPath));
}

/** Per-slice in-degrees and dependents over the valid edges, for the two Kahn passes. */
function degrees(slices: readonly Slice[], edges: ReadonlyMap<string, ReadonlySet<string>>): {
  inDeg: Map<string, number>;
  dependents: Map<string, string[]>;
} {
  const inDeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of slices) {
    inDeg.set(s.id, 0);
    dependents.set(s.id, []);
  }
  for (const s of slices) {
    for (const dep of edges.get(s.id) ?? []) {
      inDeg.set(s.id, (inDeg.get(s.id) ?? 0) + 1);
      dependents.get(dep)?.push(s.id);
    }
  }
  return { inDeg, dependents };
}

/** Unique ids, dependency integrity, Kahn acyclicity and transitive-exempt disjoint ownership over
 * `files ∪ tests`. Returns ordered `slices: `-prefixed errors, empty when the graph is valid
 * (spec §3.2.3). Pure: never mutates `slices`. */
export function validateSliceGraph(slices: readonly Slice[]): readonly string[] {
  const errors: string[] = [];
  // Unique ids: one error per duplicated id, in order of first occurrence, and nothing else (AC-8).
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const s of slices) {
    if (seen.has(s.id)) {
      if (!dupes.includes(s.id)) dupes.push(s.id);
    } else {
      seen.add(s.id);
    }
  }
  if (dupes.length > 0) {
    for (const id of dupes) errors.push(`slices: duplicate slice id ${show(id)}`);
    return errors;
  }
  // Dependency integrity: at most one error per entry, in the duplicate, self, unknown order (AC-9).
  const ids = new Set(slices.map((s) => s.id));
  const edges = new Map<string, Set<string>>();
  for (const s of slices) {
    const listed = new Set<string>();
    const deps = new Set<string>();
    for (const dep of s.dependsOn ?? []) {
      if (listed.has(dep)) {
        errors.push(`slices: dependsOn of ${show(s.id)}: ${show(dep)} is listed twice`);
        continue;
      }
      listed.add(dep);
      if (dep === s.id) {
        errors.push(`slices: dependsOn of ${show(s.id)}: ${show(dep)} is the slice itself`);
        continue;
      }
      if (!ids.has(dep)) {
        errors.push(`slices: dependsOn of ${show(s.id)}: unknown slice id ${show(dep)}`);
        continue;
      }
      deps.add(dep);
    }
    edges.set(s.id, deps);
  }
  // Acyclicity: Kahn over the unique, known, non-self edges; a cycle names every slice left with a
  // non-zero in-degree, ASCII-sorted, and returns right away (AC-10).
  const { inDeg, dependents } = degrees(slices, edges);
  const queue = slices.filter((s) => inDeg.get(s.id) === 0).map((s) => s.id);
  let removed = 0;
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    removed++;
    for (const dependent of dependents.get(id) ?? []) {
      const left = (inDeg.get(dependent) ?? 0) - 1;
      inDeg.set(dependent, left);
      if (left === 0) queue.push(dependent);
    }
  }
  if (removed < slices.length) {
    const cyclic = slices
      .filter((s) => (inDeg.get(s.id) ?? 0) > 0)
      .map((s) => s.id)
      .sort(cmp);
    errors.push(`slices: dependsOn has a cycle through ${cyclic.map(show).join(", ")}`);
    return errors;
  }
  // Ownership: overlapping pairs, lexicographic by (a.id, b.id), exempt when either reaches the
  // other through dependsOn, transitively (AC-11).
  const reaches = (from: string, to: string): boolean => {
    const visited = new Set<string>();
    const walk = (id: string): boolean => {
      if (id === to) return true;
      if (visited.has(id)) return false;
      visited.add(id);
      for (const dep of edges.get(id) ?? []) {
        if (walk(dep)) return true;
      }
      return false;
    };
    return walk(from);
  };
  const owned = new Map(slices.map((s) => [s.id, ownedPaths(s)]));
  const sorted = [...slices].sort((a, b) => cmp(a.id, b.id));
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      const shared = [...(owned.get(a.id) ?? new Set<string>())].filter(
        (p) => (owned.get(b.id) ?? new Set<string>()).has(p),
      ).sort(cmp);
      if (shared.length === 0) continue;
      if (reaches(a.id, b.id) || reaches(b.id, a.id)) continue;
      errors.push(
        `slices: ${show(a.id)} and ${show(b.id)} both list ${shared.map(show).join(", ")} (neither depends on the other)`,
      );
    }
  }
  return errors;
}

/** Deterministic modified-Kahn wave packing: ready slices ASCII-sorted per wave, at most one hub
 * slice per wave without blocking non-hub siblings, an optional width cap, and `hubSerialized`
 * notes for every hub slice deferred past its first ready wave (spec §3.2.4). Pure. */
export function packWaves(slices: readonly Slice[], opts?: PackWavesOptions): WavePackResult {
  if (slices.length === 0) return { ok: false, errors: ["slices must be non-empty"] };
  if (opts?.maxWaveWidth !== undefined) {
    const w = opts.maxWaveWidth;
    if (!Number.isSafeInteger(w) || w < 1) {
      return { ok: false, errors: [`maxWaveWidth must be a safe integer >= 1 (got ${String(w)})`] };
    }
  }
  const graphErrors = validateSliceGraph(slices);
  if (graphErrors.length > 0) return { ok: false, errors: graphErrors };
  // An explicit `[]` disables hub serialization; otherwise the default hub globs apply.
  const hubGlobs = opts?.sharedHubGlobs ?? DEFAULT_SHARED_HUB_GLOBS;
  const matchedHubs = new Map<string, string[]>();
  for (const s of slices) {
    matchedHubs.set(
      s.id,
      [...ownedPaths(s)].filter((p) => hubGlobs.some((g) => globMatch(g, p))).sort(cmp),
    );
  }
  // The valid edges again, for the wave Kahn pass.
  const edges = new Map<string, Set<string>>();
  for (const s of slices) edges.set(s.id, new Set(s.dependsOn ?? []));
  const { inDeg, dependents } = degrees(slices, edges);
  const waves: Wave[] = [];
  const hubSerialized: HubSerializationNote[] = [];
  const firstHubDeferredWave = new Map<string, number>();
  let queue = slices.filter((s) => inDeg.get(s.id) === 0).map((s) => s.id);
  let waveIndex = 0;
  while (queue.length > 0) {
    const sortedReady = [...queue].sort(cmp);
    const current: string[] = [];
    let waveHasHub = false;
    const admitted = new Set<string>();
    for (const id of sortedReady) {
      if (opts?.maxWaveWidth !== undefined && current.length >= opts.maxWaveWidth) break;
      const hubs = matchedHubs.get(id) ?? [];
      if (hubs.length > 0 && waveHasHub) {
        // Hub-deferred: keep scanning later non-hub siblings so they still pack into this wave.
        if (!firstHubDeferredWave.has(id)) firstHubDeferredWave.set(id, waveIndex);
        continue;
      }
      current.push(id);
      admitted.add(id);
      if (hubs.length > 0) {
        waveHasHub = true;
        const deferredFromWave = firstHubDeferredWave.get(id);
        if (deferredFromWave !== undefined) {
          hubSerialized.push({ sliceId: id, matchedHubs: hubs, deferredFromWave, assignedWave: waveIndex });
        }
      }
    }
    const nextQueue: string[] = [];
    for (const id of current) {
      for (const dependent of dependents.get(id) ?? []) {
        const left = (inDeg.get(dependent) ?? 0) - 1;
        inDeg.set(dependent, left);
        if (left === 0) nextQueue.push(dependent);
      }
    }
    waves.push({ index: waveIndex, sliceIds: current });
    // Not-admitted ready slices (hub-deferred or width-capped) stay ready for the next wave.
    queue = [...sortedReady.filter((id) => !admitted.has(id)), ...nextQueue];
    waveIndex++;
  }
  return { ok: true, value: { waves, hubSerialized } };
}

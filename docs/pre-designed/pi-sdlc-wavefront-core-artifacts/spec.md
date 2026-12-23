# Specification — `pi-sdlc` Package 1: Pure Core DAG, Disjoint File Ownership, Wave Packer & Rich Verification Schema

## 1. Purpose & Scope

Extend `packages/pi-sdlc` (`v0.3.0`) with the pure-core foundation required for deterministic wavefront parallelism and typed verification outcomes:

1. **Slice DAG & Cross-Slice Ownership Validation:** Add optional `dependsOn` edges to `Slice` and enforce acyclic dependencies plus cross-slice file exclusivity in `validatePlan()`.
2. **Mechanical Wave Packing:** Compile a validated `TddPlan` into deterministic parallel `Wave[]` while serializing slices that touch shared build/manifest hubs.
3. **Rich Verification Status Schema:** Attach a 10-value `CheckStatus` enum, structured `CheckRecord`, fail-closed pass/retry predicates, and strict JSON Schema Draft-07 validation to `SliceOutcome` and `SdlcResult.slices[]`.
4. **Planner Guidance:** Update `packages/pi-sdlc/steps/plan.md` so the planner emits `dependsOn`, keeps independent slices path-disjoint, and minimizes shared-hub contention.

### Non-Goals (Out of Scope for Package 1)

- Lifting the `concurrency: 1` launch guard (`src/core/launch.ts`, `src/adapter/launch-record.ts`), wiring `pew.parallel(...)`, dual-lane `local`/`cloud` semaphores, or replacing `--ff-only` with the merge queue (deferred to Package 2).
- Adding `concurrency: { local, cloud }` to `SdlcConfig` or bumping `CONFIG_VERSION` (remains `3`; deferred to Package 2 so Package 1 ships zero inert config knobs).
- Any `@piewf/herdr` integration (inert and sandbox-blocked under `bwrap` + `nono`).
- Any `task-router` runtime coupling inside `pi-sdlc` workflows (`pi-sdlc` executes strictly on `pi-extensible-workflows`).
- Modifying or removing `SdlcResult.checks: string[]` (preserved unchanged for existing finalizer/report callers).

### Anti-Goals (Must Never Occur)

- Any Node.js built-in or `src/adapter/` import inside `packages/pi-sdlc/src/core/` (must pass Nix `core-purity`, `boundary`, and `tsc -p packages/pi-sdlc/tsconfig.core.json` with `types: []`).
- Any non-erasable TypeScript syntax (`enum`, parameter properties, `namespace`) or omitted `.ts` extensions on relative imports (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`).
- Conflating `.pi-sdlc/surfaces.json` (risk-signal grading) with slice file-ownership / wave exclusivity.
- Allowing `NOT_RUN`, `INFRA_ERROR`, `TIMED_OUT`, `BLOCKED_UPSTREAM`, an empty check list, a `PASS` with non-zero `exitCode`, or a `SKIPPED_BY_RULE` without a non-blank `skipReason` to evaluate as passing.

---

## 2. Public Types & Contracts (`packages/pi-sdlc/src/core/types.ts`)

### 2.1 Slice Extension

Add one optional field to `Slice` (preserving `Slice`'s existing mutable-array style):

```ts
export interface Slice {
  id: string;
  goal: string;
  files: string[];
  tests: string[];
  check: string;
  estImplLines: number;
  covers: string[];
  mechanical?: boolean;
  startAtCloud?: boolean;
  dependsOn?: string[];
}
```

- Omitted/`undefined` `dependsOn` and `dependsOn: []` are semantically identical (zero dependencies).
- Owned paths of a slice `s` are defined exclusively as `s.files ∪ s.tests` (no separate `ownedSurfaces` field).

### 2.2 Wave Packing Types

```ts
export interface Wave {
  readonly index: number;
  readonly sliceIds: readonly string[];
}

export interface HubSerializationNote {
  readonly sliceId: string;
  readonly matchedHubs: readonly string[];
  readonly deferredFromWave: number;
  readonly assignedWave: number;
}

export interface WavePlan {
  readonly waves: readonly Wave[];
  readonly hubSerialized: readonly HubSerializationNote[];
}

export interface PackWavesOptions {
  readonly sharedHubGlobs?: readonly string[];
  readonly maxWaveWidth?: number;
}

export type WavePackResult =
  | { readonly ok: true; readonly value: WavePlan }
  | { readonly ok: false; readonly errors: readonly string[] };
```

### 2.3 Rich Verification Status Types

```ts
export const CHECK_STATUSES = [
  "PASS",
  "SKIPPED_BY_RULE",
  "FAIL_CODE",
  "FAIL_POLICY",
  "FAIL_MERGE_CONFLICT",
  "FAIL_INTEGRATION",
  "BLOCKED_UPSTREAM",
  "NOT_RUN",
  "INFRA_ERROR",
  "TIMED_OUT",
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const CHECK_SCOPES = [
  "slice_gate",
  "post_merge",
  "final_gate",
  "extra_gate",
] as const;
export type CheckScope = (typeof CHECK_SCOPES)[number];

export interface CheckRecord {
  readonly gateId: string;
  readonly scope: CheckScope;
  readonly status: CheckStatus;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly command: string | null;
  readonly skipReason: string | null;
  readonly artifactSha256: string | null;
  readonly failureSignature: string | null;
}

export interface CheckSummary {
  readonly total: number;
  readonly passed: number;
  readonly skippedByRule: number;
  readonly failed: number;
  readonly allPassed: boolean;
  readonly firstBlockingStatus: CheckStatus | null;
  readonly countsByStatus: Readonly<Record<CheckStatus, number>>;
}

export type CheckRecordResult =
  | { readonly ok: true; readonly value: CheckRecord }
  | { readonly ok: false; readonly error: string };
```

### 2.4 State & Result Attachments

- `SliceOutcome` (`packages/pi-sdlc/src/core/state.ts`): add `readonly checks: readonly CheckRecord[];`.
- `SdlcResult` slice entry (`packages/pi-sdlc/src/core/types.ts`): add `readonly checks: readonly CheckRecord[];`.
- Existing serial execution paths (`phase-slices.ts`, `phase-finalize.ts`) initialize `checks: []` and forward `outcome.checks` with zero behavioral change to the serial runner.
- `SdlcResult.checks: string[]` remains unchanged.

---

## 3. Behavioral Contracts

### 3.1 Pure Verification Module (`packages/pi-sdlc/src/core/verification.ts`)

Exports (all pure, zero I/O, exhaustive `switch` with `satisfies never`):

1. `checkCountsAsPass(status: CheckStatus): boolean`
   - Returns `true` ONLY for `"PASS"` and `"SKIPPED_BY_RULE"`; `false` for all other 8 statuses.
2. `recordCountsAsPass(record: CheckRecord): boolean`
   - `"PASS"` -> `record.exitCode === null || record.exitCode === 0`.
   - `"SKIPPED_BY_RULE"` -> `record.skipReason !== null && record.skipReason.trim().length > 0`.
   - All other 8 statuses -> `false`.
3. `isRetryableInfra(status: CheckStatus): boolean`
   - Returns `true` ONLY for `"INFRA_ERROR"` and `"TIMED_OUT"`; `false` for all other 8 statuses.
4. `isBlockingFailure(status: CheckStatus): boolean`
   - Returns `!checkCountsAsPass(status)`.
5. `makeCheckRecord(input: CheckRecord): CheckRecordResult`
   - Fails closed (`{ ok: false, error }`) when:
     - `input.gateId.trim().length === 0`
     - `!Number.isSafeInteger(input.durationMs) || input.durationMs < 0`
     - `input.exitCode !== null && !Number.isSafeInteger(input.exitCode)`
     - `input.status === "PASS"` and `input.exitCode !== null && input.exitCode !== 0`
     - `input.status === "SKIPPED_BY_RULE"` and `(input.skipReason === null || input.skipReason.trim().length === 0)`
     - `input.artifactSha256 !== null && !/^[0-9a-f]{64}$/.test(input.artifactSha256)`
   - On success, returns `{ ok: true, value }` as a shallow copy with trimmed `gateId`.
6. `summarizeChecks(records: readonly CheckRecord[]): CheckSummary`
   - Initializes `countsByStatus` with `0` for every entry in `CHECK_STATUSES` and counts every record by `record.status`.
   - `passed`: count of records where `status === "PASS" && recordCountsAsPass(r)`.
   - `skippedByRule`: count of records where `status === "SKIPPED_BY_RULE" && recordCountsAsPass(r)`.
   - `failed`: `total - passed - skippedByRule`.
   - `allPassed`: `total > 0 && failed === 0` (empty list is ALWAYS `false`).
   - `firstBlockingStatus`: `status` of the first record in order where `!recordCountsAsPass(r)`, else `null`.

### 3.2 Pure DAG & Mechanical Wave Packer (`packages/pi-sdlc/src/core/waves.ts`)

Exports (all pure, reusing `globMatch` from `./surfaces.ts`):

1. `DEFAULT_SHARED_HUB_GLOBS: readonly string[]`
   - Covers both root and nested forms using only `globMatch`-legal syntax (no `[]`, `{}`, `\`, `!`):
     - `"Cargo.toml"`, `"**/Cargo.toml"`, `"Cargo.lock"`, `"**/Cargo.lock"`, `"flake.nix"`, `"**/flake.nix"`, `"flake.lock"`, `"**/flake.lock"`, `"package.json"`, `"**/package.json"`, `"*-lock.*"`, `"**/*-lock.*"`, `"pnpm-lock.yaml"`, `"**/pnpm-lock.yaml"`.
2. `normalizeOwnedPath(path: string): string`
   - Collapses repeated `/` (`/+` -> `/`), strips repeated leading `./`, and strips trailing `/` (unless the entire string is `"/"`).
3. `validateSliceGraph(slices: readonly Slice[]): readonly string[]`
   - Returns an ordered array of human-readable error strings (`[]` when valid).
   - Rules checked in deterministic order:
     - **Unique IDs:** duplicate `slice.id` -> error.
     - **Dependency integrity (per slice in input order):**
       - Duplicate entry inside `slice.dependsOn` -> error naming `slice.id` and duplicate dep.
       - Self-dependency (`dep === slice.id`) -> error naming `slice.id`.
       - Unknown dependency (`dep` not in slice ID set) -> error naming `slice.id` and `dep`.
     - **Acyclicity (Kahn's algorithm):** if any slice remains with non-zero in-degree after topological reduction, emit an error naming the sorted cyclic slice IDs and **return immediately** (no cascading overlap errors against an invalid cyclic graph).
     - **Cross-slice disjoint file ownership:**
       - Compute `owned(s) = unique(normalizeOwnedPath(p) for p in [...s.files, ...s.tests])`.
       - Compute transitive dependency reachability `reaches(u, v)` (`u` depends directly or transitively on `v`).
       - For every unordered pair of distinct slices `(a, b)` sorted by ASCII ID (`a.id < b.id`) sharing one or more normalized paths:
         - If `!reaches(a.id, b.id) && !reaches(b.id, a.id)`, emit an error naming `a.id`, `b.id`, and the sorted colliding path(s).
         - If either `reaches(a.id, b.id)` or `reaches(b.id, a.id)`, the overlap is **valid** (ordered).
4. `packWaves(slices: readonly Slice[], opts?: PackWavesOptions): WavePackResult`
   - Validates:
     - `slices.length > 0` (empty -> `{ ok: false, errors: ["slices must be non-empty"] }`).
     - If `opts?.maxWaveWidth !== undefined`: must satisfy `Number.isSafeInteger(w) && w >= 1`, else `{ ok: false, errors: [...] }`.
     - Calls `validateSliceGraph(slices)`; if non-empty, returns `{ ok: false, errors }`.
   - Resolves `hubGlobs = opts?.sharedHubGlobs ?? DEFAULT_SHARED_HUB_GLOBS` (explicit `[]` disables hub serialization).
   - Computes `matchedHubs(s)` for each slice: sorted unique normalized paths in `owned(s)` matching at least one glob in `hubGlobs` via `globMatch`.
   - Runs deterministic modified Kahn wave packing (`waveIndex = 0, 1, ...`):
     - Track `firstHubDeferredWave: Map<string, number>` (initially empty).
     - At each wave, sort all currently ready slices by ASCII `slice.id` (`a < b ? -1 : a > b ? 1 : 0`; never `localeCompare`).
     - Scan sorted ready candidates:
       - If `opts?.maxWaveWidth !== undefined && currentWave.length >= opts.maxWaveWidth`: **break** immediately (remaining ready slices are width-capped, not hub-deferred).
       - If candidate is a hub slice (`matchedHubs.length > 0`) and `waveHasHub` is `true`: record `firstHubDeferredWave.set(s.id, waveIndex)` if not already set, and `continue` scanning later non-hub candidates so non-hub siblings still pack into the current wave.
       - Admit candidate; if hub slice, set `waveHasHub = true`.
       - If `firstHubDeferredWave.has(s.id)`, append `{ sliceId: s.id, matchedHubs, deferredFromWave: firstHubDeferredWave.get(s.id)!, assignedWave: waveIndex }` to `hubSerialized`.
     - Emit `{ index: waveIndex, sliceIds: currentWave }` (sorted ASCII by construction).
     - Decrement in-degree of dependents of admitted slices and add newly zero-in-degree slices to `ready`.
   - Guaranteed termination: every non-empty `ready` set admits at least its first candidate.

### 3.3 Plan Validator Integration (`packages/pi-sdlc/src/core/plan.ts`)

- Preserve the exact signature `validatePlan(plan, cfg, t, ids): PlanVerdict`.
- Call `validateSliceGraph(plan.slices)` and append its errors to `errors` without duplicating duplicate-slice-ID errors already emitted by `plan.ts`.

### 3.4 JSON Schemas (`packages/pi-sdlc/src/core/schemas.ts`)

- `SCHEMAS.plan` (`slice` object):
  - Add optional property `dependsOn`: `{ type: "array", items: { type: "string", pattern: SLICE_ID_PATTERN }, uniqueItems: true }` (matching existing `SLICE_ID` pattern; remains optional like `mechanical` and `startAtCloud`).
- `SCHEMAS.result`:
  - Define `checkRecord` object schema with `additionalProperties: false`, `properties` in exact `CheckRecord` field order, and `required` equal to `Object.keys(properties)`:
    - `gateId`: `{ type: "string", minLength: 1 }`
    - `scope`: `{ type: "string", enum: [...CHECK_SCOPES] }`
    - `status`: `{ type: "string", enum: [...CHECK_STATUSES] }`
    - `exitCode`: nullable integer (matching `schemas.ts`'s nullable idiom)
    - `durationMs`: `{ type: "integer", minimum: 0 }`
    - `command`: `nullableStr`
    - `skipReason`: `nullableStr`
    - `artifactSha256`: string matching `^[0-9a-f]{64}$` or `null` (using `schemas.ts`'s nullable idiom)
    - `failureSignature`: `nullableStr`
  - Add `checks: { type: "array", items: checkRecord }` to `SCHEMAS.result.properties.slices.items.properties` and append `"checks"` to its `required` array.

### 3.5 Planner Prompt (`packages/pi-sdlc/steps/plan.md`)

Add 2–3 concise lines (preserving existing prose style):
- Emit `dependsOn` with prior slice IDs whenever a slice depends on another slice's contracts/changes or touches the same file path.
- Keep independent slices strictly disjoint across `files` and `tests` so they can execute in parallel waves.
- Avoid spreading edits to shared manifest/lockfile hubs (`Cargo.toml`, `flake.nix`, `package.json`, lockfiles) across unrelated parallel slices.

---

## 4. Edge-Case & Verification Matrix

| Failure Mode / Edge Case | Required Behavior | Verification Test |
| :--- | :--- | :--- |
| `CheckStatus` exhaustiveness | All 10 values handled via `satisfies never`; only `PASS` & `SKIPPED_BY_RULE` pass; only `INFRA_ERROR` & `TIMED_OUT` retry | `test/verification.test.ts` |
| `SKIPPED_BY_RULE` with `null` or whitespace `skipReason` | `makeCheckRecord` returns `ok: false`; `recordCountsAsPass` returns `false`; `summarizeChecks` sets `allPassed: false` | `test/verification.test.ts` |
| `PASS` with `exitCode: 1` | `makeCheckRecord` returns `ok: false`; `recordCountsAsPass` returns `false` | `test/verification.test.ts` |
| Empty `records: []` in `summarizeChecks` | `allPassed: false`, `total: 0`, `firstBlockingStatus: null` | `test/verification.test.ts` |
| Invalid `artifactSha256` (uppercase, short, non-hex) & non-safe-int `durationMs`/`exitCode` | `makeCheckRecord` returns `ok: false` | `test/verification.test.ts` |
| Omitted `dependsOn` vs `dependsOn: []` | Both treated identically as zero dependencies | `test/waves.test.ts`, `test/plan.test.ts` |
| Direct cycle (`a -> b -> a`), 3-cycle, self-loop (`a -> a`) | `validateSliceGraph` & `validatePlan` return error; `packWaves` returns `ok: false` | `test/waves.test.ts`, `test/plan.test.ts` |
| Duplicate or unknown ID in `dependsOn` | `validateSliceGraph` & `validatePlan` return error naming slice & dep | `test/waves.test.ts`, `test/plan.test.ts` |
| Unordered path overlap (`files`/`files` or `files`/`tests`, including `./src/a.ts` vs `src//a.ts`) | Hard error naming sorted slice pair and colliding normalized path | `test/waves.test.ts`, `test/plan.test.ts` |
| Transitive `dependsOn` path overlap (`c -> b -> a`, `a` and `c` share a file) | Valid; `a` precedes `b` precedes `c` in waves | `test/waves.test.ts`, `test/plan.test.ts` |
| Two independent slices touching distinct root & nested hubs (`Cargo.toml` vs `crates/x/Cargo.toml`, `flake.nix`, `package.json`, `pnpm-lock.yaml`, `package-lock.json`) + 1 non-hub slice | First hub + non-hub share Wave 0; second hub serialized to Wave 1 with `hubSerialized` note | `test/waves.test.ts` |
| Explicit `sharedHubGlobs: []` | Disables hub serialization; distinct hub slices pack into Wave 0 | `test/waves.test.ts` |
| `maxWaveWidth` cap (e.g. `2` with 3 ready non-hub slices, or `1` with `[non-hub, hub]`) | Splits across waves; width-capped slices do NOT emit `hubSerialized` | `test/waves.test.ts` |
| `maxWaveWidth` invalid (`0`, `-1`, `1.5`) or `slices: []` | `packWaves` returns `{ ok: false, errors }` | `test/waves.test.ts` |
| Deterministic ordering regardless of input permutation | Shuffled input slice order yields identical `WavePlan` | `test/waves.test.ts` |
| Schema strictness (`additionalProperties: false`, `required` order, `null` & 64-hex `artifactSha256`) | `SCHEMAS.plan` accepts omitted or valid `dependsOn`; `SCHEMAS.result` validates `slices[].checks` and rejects unknown keys | `test/types-schemas.test.ts` |

---

## 5. Acceptance Criteria

- **AC-1:** `packages/pi-sdlc/tsconfig.core.json` compiles with zero errors using TS 6.0.3 (`types: []`, `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`).
- **AC-2:** All existing and new tests pass under `node --test --experimental-strip-types` (and the Nix package check suite).
- **AC-3:** Nix checks `core-purity`, `boundary`, `typecheck`, `surfaces-manifest`, `config-parse`, and `pew-validation` pass (`nix build .#checks.x86_64-linux.<name>`).
- **AC-4:** `validatePlan()` rejects unknown/duplicate/self/cyclic `dependsOn` and unordered cross-slice path overlaps, while accepting omitted/`[]` `dependsOn` and transitively ordered overlaps.
- **AC-5:** `packWaves()` deterministically packs independent disjoint slices into waves, serializes hub-touching slices (`<= 1` per wave) without blocking non-hub siblings, honors `sharedHubGlobs: []` and `maxWaveWidth`, and records accurate `hubSerialized` notes.
- **AC-6:** `verification.ts` enforces all 10 `CheckStatus` semantics fail-closed; `SliceOutcome` and `SdlcResult.slices[]` carry `checks: readonly CheckRecord[]` validated by `SCHEMAS.result`; `SdlcResult.checks: string[]` and `CONFIG_VERSION = 3` remain unchanged.
- **AC-7:** `packages/pi-sdlc/steps/plan.md` documents `dependsOn`, cross-slice path disjointness, and hub minimization concisely.

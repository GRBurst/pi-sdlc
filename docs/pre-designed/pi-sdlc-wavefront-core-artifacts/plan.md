# Implementation Plan — `pi-sdlc` Package 1: Pure Core Foundation

## 0. Pre-Flight Checks (Coordinator — Before Calling `plan_request`)

Run read-only checks (inline if <=2–3 rounds, else 1 local `scout` returning <=300 words + `path:line`) and confirm every fact before opening M1:

1. **Verify toolchain & full-test Nix command:**
   - `node -v` (expect `v24.x`)
   - `test -x /nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc` (if missing, stop and report — strict no-upgrade policy).
   - Inspect `flake.nix` / `packages/pi-sdlc/package.nix` to record the exact `nix build` target that executes the full 58-file `checkPhase` with `pew` symlinked.
2. **Verify `globMatch` signature & argument order:**
   - `sed -n '120,165p' packages/pi-sdlc/src/core/surfaces.ts` — confirm whether signature is `globMatch(glob, path)` or `globMatch(path, glob)`.
3. **Verify `plan.ts` path & duplicate-ID checks:**
   - `sed -n '1,65p;100,176p' packages/pi-sdlc/src/core/plan.ts` — confirm `SLICE_ID` pattern export and how duplicate slice IDs are reported so `validatePlan` does not emit duplicate-ID errors twice.
4. **Verify `SdlcResult` slice type, `schemas.ts` nullable idiom, and `types-schemas.test.ts`:**
   - `grep -n "SdlcResult\|SliceResult\|SliceOutcome" packages/pi-sdlc/src/core/types.ts packages/pi-sdlc/src/core/state.ts`
   - `sed -n '1,30p;70,105p;295,335p' packages/pi-sdlc/src/core/schemas.ts`
   - `sed -n '95,145p' packages/pi-sdlc/test/types-schemas.test.ts`
5. **Locate every `SliceOutcome` & `SdlcResult.slices[]` construction site:**
   - `grep -rn "finalModel" packages/pi-sdlc/src packages/pi-sdlc/test`
   - Populate `M3.T4`'s exact `files[]` from these test hits before submitting `plan_request` (split into `<=2`-file tasks if >2 test files need `checks: []`). If extra `src/core/` files beyond `phase-slices.ts` and `phase-finalize.ts` appear, adjust `M3.T1`/`M3.T2` before `plan_request` (or via `amend_plan` if discovered mid-flight).

---

## 1. File-Responsibility Map

| File | Action | Owner Task(s) | Responsibility |
| :--- | :--- | :--- | :--- |
| `packages/pi-sdlc/src/core/types.ts` | Modify | M1.T1, M3.T2 | `Slice.dependsOn?`, `Wave*`, `CHECK_STATUSES`, `CHECK_SCOPES`, `CheckRecord`, `CheckSummary`, `CheckRecordResult`, `SdlcResult` slice `checks` |
| `packages/pi-sdlc/src/core/verification.ts` | Create | M1.T2 | Pure fail-closed check predicates, `makeCheckRecord`, `summarizeChecks` |
| `packages/pi-sdlc/test/verification.test.ts` | Create | M1.T3 | Unit tests covering all 10 `CheckStatus` values & fail-closed rejection |
| `packages/pi-sdlc/src/core/waves.ts` | Create | M2.T1, M2.T2 | `normalizeOwnedPath`, `validateSliceGraph`, `DEFAULT_SHARED_HUB_GLOBS`, `packWaves` |
| `packages/pi-sdlc/test/waves.test.ts` | Create | M2.T3 | Unit & permutation tests for DAG cycles, overlap, hub serialization, `maxWaveWidth` |
| `packages/pi-sdlc/src/core/plan.ts` | Modify | M2.T4 | Integrate `validateSliceGraph` into `validatePlan` |
| `packages/pi-sdlc/test/plan.test.ts` | Modify | M2.T4 | Add `validatePlan` tests for `dependsOn` & cross-slice overlap |
| `packages/pi-sdlc/src/core/state.ts` | Modify | M3.T1 | Add `readonly checks: readonly CheckRecord[]` to `SliceOutcome` (**elevated**) |
| `packages/pi-sdlc/src/core/phase-slices.ts` | Modify | M3.T1 | Initialize `checks: []` on `SliceOutcome` construction |
| `packages/pi-sdlc/src/core/phase-finalize.ts` | Modify | M3.T2 | Forward `checks: outcome.checks` into `SdlcResult.slices[]` |
| `packages/pi-sdlc/src/core/schemas.ts` | Modify | M3.T3 | Add `dependsOn` to `SCHEMAS.plan` slice; add `checkRecord` & `checks` to `SCHEMAS.result` (**elevated**) |
| `packages/pi-sdlc/test/types-schemas.test.ts` | Modify | M3.T3 | Update schema strictness assertions & add `dependsOn`/`checks` validation tests |
| `packages/pi-sdlc/steps/plan.md` | Modify | M3.T5 | Add 2–3 lines for `dependsOn`, disjoint ownership, and hub minimization |

---

## 2. Elevation Risks & Plan Mutation Rules

- **Elevated Tasks (never batch; cloud reviewer + orthogonal Nix checks):**
  - `M3.T1`, `M3.T2`, `M3.T3` touch `src/core/state.ts` and `src/core/schemas.ts` (declared `schema_serialization_migration` in `.pi-sdlc/surfaces.json`) plus shared contract `src/core/types.ts`.
  - Pair each elevated review with orthogonal deterministic checks (`tsc -p packages/pi-sdlc/tsconfig.core.json`, `core-purity`, `boundary`, and `typecheck` at `M3.T4`).
- **Instruction/Plan Files:** `packages/pi-sdlc/steps/plan.md` is NEVER `inert`; tagged `estimate.kind: "plan"`.
- **Forbidden Across All Tasks:** `packages/pi-sdlc/src/adapter/**`, `packages/pi-sdlc/src/core/launch.ts`, `packages/pi-sdlc/src/core/config.ts`, `packages/pi-sdlc/package.json`, `**/package-lock.json`, `flake.lock`.
- **Mid-Flight Plan Mutations:** Any mid-flight file/scope adjustment MUST use `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, or `remediation-failed`).

---

## 3. Milestones & Harness-Mappable Tasks

### Milestone `M1`: Core Types & Pure Verification Module

- **id:** `M1`
- **goal:** Define Slice DAG, WavePlan, and 10-status CheckRecord types in `src/core/types.ts`, implement pure fail-closed verification helpers in `src/core/verification.ts`, and prove all status invariants with unit tests.
- **branch:** `task`
- **dependsOn:** `[]`
- **acceptance:**
  - `types.ts` exports `dependsOn?` on `Slice`, `Wave`, `HubSerializationNote`, `WavePlan`, `PackWavesOptions`, and `WavePackResult`.
  - `types.ts` exports `CHECK_STATUSES`, `CheckStatus`, `CHECK_SCOPES`, `CheckScope`, `CheckRecord`, `CheckSummary`, and `CheckRecordResult`.
  - `verification.ts` passes `tsconfig.core.json` (`types: []`, `erasableSyntaxOnly`) with exhaustive `satisfies never` switches.
  - `test/verification.test.ts` passes all 10 statuses, fail-closed `SKIPPED_BY_RULE`, `PASS` exitCode guard, SHA-256 validation, and empty-list `allPassed: false`.

#### Task `M1.T1`
- **id:** `M1.T1`
- **goal:** Add `dependsOn?: string[]` to `Slice` and export WavePlan and CheckRecord types/constants in `packages/pi-sdlc/src/core/types.ts`.
- **files:** `["packages/pi-sdlc/src/core/types.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/config.ts", "packages/pi-sdlc/src/core/launch.ts", "packages/pi-sdlc/package.json"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json`
- **steps:**
  1. Add `dependsOn?: string[];` to `Slice` in `packages/pi-sdlc/src/core/types.ts`.
  2. Export `Wave`, `HubSerializationNote`, `WavePlan`, `PackWavesOptions`, `WavePackResult`, `CHECK_STATUSES` (10 values), `CheckStatus`, `CHECK_SCOPES` (4 values), `CheckScope`, `CheckRecord`, `CheckSummary`, `CheckRecordResult` matching `spec.md §2`.
  3. Run `check`; expect exit `0`.

#### Task `M1.T2`
- **id:** `M1.T2`
- **goal:** Implement pure fail-closed verification predicates, `makeCheckRecord`, and `summarizeChecks` in `packages/pi-sdlc/src/core/verification.ts`.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/core/verification.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/package.json"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json`
- **steps:**
  1. Create `packages/pi-sdlc/src/core/verification.ts` using `import type` and `CHECK_STATUSES` from `./types.ts`.
  2. Implement `checkCountsAsPass`, `recordCountsAsPass`, `isRetryableInfra`, `isBlockingFailure` using exhaustive `switch` with `satisfies never`.
  3. Implement `makeCheckRecord` enforcing all 6 rules in `spec.md §3.1` (`Number.isSafeInteger` checks) and `summarizeChecks` with `allPassed = total > 0 && failed === 0`.
  4. Run `check`; expect exit `0`.

#### Task `M1.T3`
- **id:** `M1.T3`
- **goal:** Create `packages/pi-sdlc/test/verification.test.ts` proving all 10 `CheckStatus` behaviors, `makeCheckRecord` rejection rules, and `summarizeChecks` fail-closed semantics.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/verification.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M1.T2"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/verification.test.ts`
- **steps:**
  1. Test every value in `CHECK_STATUSES` against `checkCountsAsPass`, `isRetryableInfra`, and `isBlockingFailure`.
  2. Test `makeCheckRecord` rejects blank `gateId`, negative/float/non-safe-int `durationMs`, non-safe-int `exitCode`, `PASS` with `exitCode: 1`, `SKIPPED_BY_RULE` with `null` or `"   "` `skipReason`, and malformed `artifactSha256`, while accepting valid 64-hex `artifactSha256` and `null`.
  3. Test `recordCountsAsPass` and `summarizeChecks` on: empty array (`allPassed: false`), all-`PASS`, `PASS` + valid `SKIPPED_BY_RULE`, raw malformed `SKIPPED_BY_RULE` (`skipReason: null`), and mixed failures (`firstBlockingStatus`).
  4. Run `check`; expect exit `0`.

---

### Milestone `M2`: DAG Validation, Disjoint Ownership & Mechanical Wave Packer

- **id:** `M2`
- **goal:** Implement pure path normalization, DAG/disjoint-ownership validation, and mechanical hub-serializing wave packing in `src/core/waves.ts`, and wire graph validation into `validatePlan()`.
- **branch:** `task`
- **dependsOn:** `["M1"]`
- **acceptance:**
  - `validateSliceGraph` detects duplicate/unknown/self/cyclic `dependsOn` and unordered cross-slice path overlap across `files ∪ tests`.
  - `packWaves` produces deterministic ASCII-sorted waves, serializes hub slices (`<=1`/wave) without blocking non-hub siblings, honors `sharedHubGlobs: []`, and enforces `maxWaveWidth`.
  - `validatePlan` rejects invalid DAGs and unordered overlaps while preserving existing valid plan fixtures.
  - `test/waves.test.ts` and `test/plan.test.ts` pass under `node --test --experimental-strip-types`.

#### Task `M2.T1`
- **id:** `M2.T1`
- **goal:** Create `packages/pi-sdlc/src/core/waves.ts` with `DEFAULT_SHARED_HUB_GLOBS`, `normalizeOwnedPath`, and `validateSliceGraph` (cycle detection + cross-slice disjointness).
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/core/waves.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/surfaces.ts"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json`
- **steps:**
  1. Export `DEFAULT_SHARED_HUB_GLOBS` (exact 14 root+nested globs from `spec.md §3.2`).
  2. Export `normalizeOwnedPath(path)` (collapse `/+`, strip leading `./` repeatedly, strip trailing `/` unless `"/"`).
  3. Export `validateSliceGraph(slices)`: check duplicate IDs, duplicate/self/unknown `dependsOn`, Kahn acyclicity (early return on cycle with sorted IDs), and BFS transitive reachability + unordered path overlap over `files ∪ tests`.
  4. Run `check`; expect exit `0`.

#### Task `M2.T2`
- **id:** `M2.T2`
- **goal:** Implement `packWaves(slices, opts?)` in `packages/pi-sdlc/src/core/waves.ts` using `globMatch` from `./surfaces.ts` for hub serialization and deterministic Kahn wave packing.
- **files:** `["packages/pi-sdlc/src/core/waves.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/surfaces.ts"]`
- **dependsOn:** `["M2.T1"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json`
- **steps:**
  1. Import `globMatch` from `./surfaces.ts` using the exact argument order confirmed in Pre-Flight Check #2.
  2. Implement `packWaves(slices, opts?)` per `spec.md §3.2`: reject empty `slices`, invalid `maxWaveWidth`, or `validateSliceGraph` errors; use `opts?.sharedHubGlobs ?? DEFAULT_SHARED_HUB_GLOBS`; pack ready slices in ASCII ID order with `<=1` hub slice per wave without blocking non-hub siblings; record `firstHubDeferredWave` only on hub contention (breaking early on `maxWaveWidth`).
  3. Run `check`; expect exit `0`.

#### Task `M2.T3`
- **id:** `M2.T3`
- **goal:** Create `packages/pi-sdlc/test/waves.test.ts` verifying DAG errors, path normalization, ordered vs unordered overlap, root & nested hub serialization, `sharedHubGlobs: []`, `maxWaveWidth`, and permutation invariance.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/waves.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M2.T2"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/waves.test.ts`
- **steps:**
  1. Test `validateSliceGraph`: omitted vs `[]` `dependsOn`, unknown/duplicate/self deps, 2-node & 3-node cycles, unordered overlap (`files`/`files`, `files`/`tests`, `./a/b.ts` vs `a//b.ts`), and valid transitive overlap (`c -> b -> a`).
  2. Test `packWaves`: empty slices, invalid `maxWaveWidth` (`0`, `-1`, `1.5`), root & nested hubs (`Cargo.toml`, `crates/x/Cargo.toml`, `flake.nix`, `package.json`, `a/pnpm-lock.yaml`, `a/package-lock.json`) with non-hub sibling sharing Wave 0 and exact `hubSerialized`, `sharedHubGlobs: []`, `maxWaveWidth` (`2` and `1` without spurious `hubSerialized`), and permutation invariance.
  3. Run `check`; expect exit `0`.

#### Task `M2.T4`
- **id:** `M2.T4`
- **goal:** Wire `validateSliceGraph` into `validatePlan()` in `packages/pi-sdlc/src/core/plan.ts` using Red-Green TDD with `packages/pi-sdlc/test/plan.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/plan.ts", "packages/pi-sdlc/test/plan.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/schemas.ts"]`
- **dependsOn:** `["M2.T3"]`
- **estimate:** `{ lines: 50, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && node --test --experimental-strip-types packages/pi-sdlc/test/plan.test.ts`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/plan.test.ts`
- **steps:**
  1. **Red:** Add tests in `packages/pi-sdlc/test/plan.test.ts` for omitted/`[]`/valid `dependsOn` + ordered overlap, unknown dep, cycle, and unordered cross-slice path overlap; run `checkCounterexample` and confirm new tests fail.
  2. **Green:** Import `validateSliceGraph` in `packages/pi-sdlc/src/core/plan.ts` and invoke it inside `validatePlan` without duplicating existing duplicate-slice-ID errors (per Pre-Flight Check #3).
  3. Run `check`; expect exit `0` with all existing and new tests green.

---

### Milestone `M3`: Outcome/Schema Wiring (`elevated`) & Planner Prompt

- **id:** `M3`
- **goal:** Attach `checks: readonly CheckRecord[]` to `SliceOutcome` and `SdlcResult.slices[]`, update `SCHEMAS.plan` and `SCHEMAS.result` (`additionalProperties: false`), verify tests and Nix checks, and update `steps/plan.md`.
- **branch:** `task`
- **dependsOn:** `["M1", "M2"]`
- **acceptance:**
  - `SliceOutcome` and `SdlcResult.slices[]` include `readonly checks: readonly CheckRecord[]`; existing serial paths pass `[]` without changing behavior.
  - `SCHEMAS.plan` validates optional `dependsOn`; `SCHEMAS.result` validates `slices[].checks` with `additionalProperties: false`.
  - `SdlcResult.checks: string[]` and `CONFIG_VERSION = 3` are unchanged.
  - Core tests, full Nix package check suite, and Nix checks (`typecheck`, `core-purity`, `boundary`, `surfaces-manifest`, `config-parse`, `pew-validation`) pass.
  - `packages/pi-sdlc/steps/plan.md` documents `dependsOn`, disjoint paths, and hub minimization.

#### Task `M3.T1` (**ELEVATED** — `schema_serialization_migration`)
- **id:** `M3.T1`
- **goal:** Add `readonly checks: readonly CheckRecord[]` to `SliceOutcome` in `packages/pi-sdlc/src/core/state.ts` and initialize `checks: []` in `packages/pi-sdlc/src/core/phase-slices.ts`.
- **files:** `["packages/pi-sdlc/src/core/state.ts", "packages/pi-sdlc/src/core/phase-slices.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/config.ts"]`
- **dependsOn:** `["M1.T2"]`
- **estimate:** `{ lines: 20, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. Import `type CheckRecord` in `packages/pi-sdlc/src/core/state.ts` and add `readonly checks: readonly CheckRecord[];` to `SliceOutcome`.
  2. Update `SliceOutcome` construction in `packages/pi-sdlc/src/core/phase-slices.ts` to include `checks: []`.
  3. Run `check`; expect exit `0`.

#### Task `M3.T2` (**ELEVATED** — shared `SdlcResult` contract)
- **id:** `M3.T2`
- **goal:** Add `readonly checks: readonly CheckRecord[]` to `SdlcResult`'s slice entry in `packages/pi-sdlc/src/core/types.ts` and forward `outcome.checks` in `packages/pi-sdlc/src/core/phase-finalize.ts`.
- **files:** `["packages/pi-sdlc/src/core/types.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/config.ts"]`
- **dependsOn:** `["M3.T1"]`
- **estimate:** `{ lines: 20, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. Add `readonly checks: readonly CheckRecord[];` to the slice item type inside `SdlcResult` in `packages/pi-sdlc/src/core/types.ts` (do NOT alter `SdlcResult.checks: string[]`).
  2. Update the `SliceOutcome -> SdlcResult.slices[]` mapping in `packages/pi-sdlc/src/core/phase-finalize.ts` to forward `checks` from each `SliceOutcome`.
  3. Run `check`; expect exit `0`.

#### Task `M3.T3` (**ELEVATED** — `schema_serialization_migration`)
- **id:** `M3.T3`
- **goal:** Add `dependsOn` to `SCHEMAS.plan` and `checkRecord` + `slices[].checks` to `SCHEMAS.result` in `packages/pi-sdlc/src/core/schemas.ts` using Red-Green TDD with `packages/pi-sdlc/test/types-schemas.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/schemas.ts", "packages/pi-sdlc/test/types-schemas.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/config.ts"]`
- **dependsOn:** `["M3.T2"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && node --test --experimental-strip-types packages/pi-sdlc/test/types-schemas.test.ts`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/types-schemas.test.ts`
- **steps:**
  1. **Red:** Update `packages/pi-sdlc/test/types-schemas.test.ts` for the new `dependsOn` and `slices[].checks` / `checkRecord` schema assertions (including `null` and 64-hex `artifactSha256` and unknown-key rejection); run `checkCounterexample` and confirm failure.
  2. **Green:** In `packages/pi-sdlc/src/core/schemas.ts`, add optional `dependsOn` to `SCHEMAS.plan`'s `slice`, define `checkRecord` (`additionalProperties: false`, `required === Object.keys(properties)`, matching `schemas.ts`'s nullable idiom), and add `checks` to `SCHEMAS.result.properties.slices.items` + its `required`.
  3. Run `check`; expect exit `0`.

#### Task `M3.T4`
- **id:** `M3.T4`
- **goal:** Update test fixtures constructing `SliceOutcome` or `SdlcResult.slices[]` (populated from Pre-Flight Check #5) with `checks: []` and verify core tests, Nix checks, and the full Nix package check suite.
- **files:** `[]` *(populate exact test fixture file path(s) from Pre-Flight Check #5 before calling `plan_request`; split into `<=2`-file tasks if >2 test files require edits)*
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M3.T3", "M2.T4"]`
- **estimate:** `{ lines: 30, kind: "code" }`
- **check:** `bash -c 'node --test --experimental-strip-types packages/pi-sdlc/test/{verification,waves,plan,types-schemas}.test.ts' && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary .#checks.x86_64-linux.surfaces-manifest`
- **steps:**
  1. Add `checks: []` to each fixture file identified in Pre-Flight Check #5 (if zero fixtures fail `typecheck`, skip edits).
  2. Run `check`; expect exit `0`.
  3. Run the full 58-test Nix package check target identified in Pre-Flight Check #1; expect exit `0`.

#### Task `M3.T5`
- **id:** `M3.T5`
- **goal:** Add concise DAG (`dependsOn`), cross-slice path disjointness, and shared-hub minimization guidance to `packages/pi-sdlc/steps/plan.md`.
- **files:** `["packages/pi-sdlc/steps/plan.md"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M2.T4"]`
- **estimate:** `{ lines: 8, kind: "plan" }`
- **check:** `nix build .#checks.x86_64-linux.pew-validation .#checks.x86_64-linux.config-parse .#checks.x86_64-linux.surfaces-manifest`
- **steps:**
  1. Add 2–3 concise lines to `packages/pi-sdlc/steps/plan.md` per `spec.md §3.5`.
  2. Run `check`; expect exit `0`.

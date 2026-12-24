# Implementation Plan — `pi-sdlc` Package 2B-2: Wavefront Slice Machine, Merge Queue Wiring, Integration Finalization & `v0.4.0`

## 0. Pre-Flight Checks (Coordinator — Before Calling `plan_request`)

Run read-only checks (inline if <=2–3 rounds, else 1 local `scout` writing notes to a temp repo-local scratch file deleted when done, returning <=300 words + `path:line`):

1. **Verify branch, toolchain & 2B-1 baseline:**
   - Confirm `feat/wavefront-2b1` + both cancel/flake fixes are merged onto `main`, `node -v` (`v24.x`), `git --version` (`>= 2.56.1`), `alejandra --version`, and `test -x /nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc` (stop and report if missing — strict no-upgrade policy).
   - Read `docs/pre-designed/pi-sdlc-wavefront-2b1-artifacts/amendments.md` lines 24–104 to confirm zero extra constraints beyond `spec.md`.
2. **Locate `RunFacts` construction sites (`M1.T3`):**
   - `grep -rn "guardianOn\|ledgerFile" packages/pi-sdlc/src packages/pi-sdlc/test` — identify every file constructing `RunFacts` directly so adding `integration: null` updates all builders cleanly (split fixture edits via `amend_plan` if >2 files).
3. **Inspect `phase-slices.ts` & existing `checks: []` test assertions (`M3`):**
   - `sed -n '520,630p;955,994p' packages/pi-sdlc/src/core/phase-slices.ts` — confirm exact `afterTurn`, `consulting`, `applyScope`, `startSlice`, `startAt`, and `commit_id` shapes.
   - `grep -rn "checks: \[\]" packages/pi-sdlc/test` — identify every serial test asserting `outcome.checks` is `[]` so `M3.T1` updates `machine-slice.test.ts` atomically (and split any extra test files into `<= 2`-file tasks before `plan_request` or via `amend_plan`).
4. **Inspect `phase-finalize.ts` (`M4.T1`) & version sites (`M5`):**
   - `sed -n '120,170p;215,245p;450,520p;545,585p' packages/pi-sdlc/src/core/phase-finalize.ts` — confirm `look()`, `fin.tip`, `askAncestry`, `askRemove`, and `:218` comment.
   - `sed -n '215,230p' packages/pi-sdlc/src/core/config.ts` and `sed -n '435,450p' packages/pi-sdlc/test/activate.test.ts` — confirm exact `OLDER_RENDERINGS` wording and `VERSION` test assertions.

---

## 1. File-Responsibility Map

| File | Action | Owner Task(s) | Responsibility |
| :--- | :--- | :--- | :--- |
| `packages/pi-sdlc/src/core/merge-queue.ts` | Modify | M1.T1 | Add `MAX_GATE_ID_JSON_BYTES`, `MAX_FAILURE_SIGNATURE_JSON_BYTES`, `utf8JsonBytes`, `clipJsonBytes`, `checkoutBranchCmd`, and wire clipping into classifiers |
| `packages/pi-sdlc/test/merge-queue.test.ts` | Modify | M1.T2 | Clipping boundary tests + real-`git 2.56.1` byte-identical landing & rollback tests |
| `packages/pi-sdlc/src/core/state.ts` | Modify | M1.T3 | Add `IntegrationTip` & `RunFacts.integration: IntegrationTip | null`; fix `"50 KiB"` comment (**elevated**) |
| `packages/pi-sdlc/test/state.test.ts` | Modify | M1.T3 | Verify `integration: null` default on initial `RunFacts` |
| `packages/pi-sdlc/src/core/slice-wave.ts` | Create | M2.T1, M2.T4 | `INTEGRATION_WORKTREE_NAME`, `waveSessionName`, `planWavesForRun`, `buildWaveDispatchOrder`, `resolveWaveConsultImpact`, `sliceChecksCapped`, `buildSliceWaveBranch` |
| `packages/pi-sdlc/src/core/slice-merge.ts` | Create | M2.T2 | Pure serial-in-wave merge queue (`sortMergeCandidates`, `startMergeQueue`, `advanceMergeQueue` + byte-identical landing & selective rollback) |
| `packages/pi-sdlc/test/slice-wave.test.ts` | Create | M2.T3, M3.T3 | Pure unit tests for `slice-wave.ts` & `slice-merge.ts` + full machine-level parallel-wave, consult, invalidation, conflict/integration rework & `partialBranch` tests |
| `packages/pi-sdlc/src/core/phase-slices.ts` | Modify | M3.T1, M3.T2 | Adaptive wave dispatch (`runWave` + `"integration"`), drain-to-barrier `guardian` consults, merge-queue execution, `CheckRecord` capture, `startAt` & `partialBranch` on integration (**elevated**) |
| `packages/pi-sdlc/test/machine-slice.test.ts` | Modify | M3.T1 | Update serial `checks: []` expectations to 1 real `slice_gate` `CheckRecord` atomically with `M3.T1` |
| `packages/pi-sdlc/src/core/phase-finalize.ts` | Modify | M4.T1 | Finalize, ancestry-check, cleanup & remove from `run.integration` when present; fix `"50 KiB"` comment (**elevated** — `destructive_irreversible`) |
| `packages/pi-sdlc/test/machine-finalize.test.ts` | Modify | M4.T2 | Verify finalization, ancestry, cleanup & reset from 2-parent `"integration"` tip |
| `packages/pi-sdlc/test/e2e.test.ts` | Modify | M4.T3 | Multi-slice parallel-wave E2E test + `machine-properties.test.ts` determinism verification |
| `packages/pi-sdlc/package.json`, `src/adapter/activate.ts`, `test/activate.test.ts` | Modify | M5.T1 | Bump `0.3.0 -> 0.4.0` (`package.json` `"version"` field ONLY; **elevated**) |
| `packages/pi-sdlc/src/core/config.ts`, `test/config.test.ts` | Modify | M5.T2 | Clarify `OLDER_RENDERINGS` v3 message (`0.3.x` vs `0.4.x`; **elevated**) |
| `checks/default.nix`, `checks/config-parse.nix` | Modify | M5.T3 | Update `0.3.0` comments, format with `alejandra`, run full 10-check Nix suite |

---

## 2. Elevation Risks & Plan Mutation Rules

- **Elevated Tasks (NEVER batch; cloud reviewer + orthogonal Nix checks):**
  - `M1.T3`: modifies `src/core/state.ts` (`schema_serialization_migration`).
  - `M3.T1`, `M3.T2`: modify `src/core/phase-slices.ts` (`high_fan_in`, parallel wave & merge orchestration).
  - `M4.T1`: modifies `src/core/phase-finalize.ts` (`destructive_irreversible`).
  - `M5.T1`, `M5.T2`: modify `src/adapter/activate.ts` (`concurrency_unsafe_ffi`), `package.json` (`"version"` field ONLY — explicitly authorized in `M5.T1`, zero dependency edits), and `src/core/config.ts`.
- **Forbidden Across All Tasks:** `packages/pi-sdlc/src/core/schemas.ts`, `packages/pi-sdlc/src/adapter/wave-runner.ts`, `packages/pi-sdlc/src/adapter/lanes.ts`, `modules/pi-sdlc.nix`, `**/package-lock.json`, `flake.lock`, `.pi-sdlc/surfaces.json` (and `package.json` forbidden outside `M5.T1`).
- **Mid-Flight Mutations:** If Pre-Flight Check #2 or #3 discovers additional fixture files needing `integration: null` or `slice_gate` check updates, add bounded `<= 2`-file tasks before `plan_request` or via `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, or `remediation-failed`).

---

## 3. Milestones & Harness-Mappable Tasks

### Milestone `M1`: Merge-Queue Completion, Real-Git Proof & `IntegrationTip` State

- **id:** `M1`
- **goal:** Add `checkoutBranchCmd` and JSON byte clipping to `merge-queue.ts`, prove real-git byte-identical landing & rollback, and add `RunFacts.integration` in `state.ts`.
- **branch:** `task`
- **dependsOn:** `[]`
- **acceptance:**
  - `merge-queue.ts` exports `MAX_GATE_ID_JSON_BYTES`, `MAX_FAILURE_SIGNATURE_JSON_BYTES`, `utf8JsonBytes`, `clipJsonBytes`, and `checkoutBranchCmd` without DOM/Node APIs.
  - `classifyMergeTreeCheck` and `classifyShellGateCheck` bound `gateId <= 64` B and `failureSignature <= 128` B JSON bytes.
  - `test/merge-queue.test.ts` proves the full landing & rollback sequences on real `git >= 2.56.1` with clean `git status` and empty `git add -A`.
  - `state.ts` adds `IntegrationTip` and `RunFacts.integration: IntegrationTip | null` and updates `"50 KiB"` to `"96 KiB"`.

#### Task `M1.T1`
- **id:** `M1.T1`
- **goal:** Add `utf8JsonBytes`, `clipJsonBytes`, `checkoutBranchCmd`, and `64`/`128` JSON-byte bounds in `packages/pi-sdlc/src/core/merge-queue.ts`.
- **files:** `["packages/pi-sdlc/src/core/merge-queue.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Export `MAX_GATE_ID_JSON_BYTES = 64`, `MAX_FAILURE_SIGNATURE_JSON_BYTES = 128`, `CheckoutBranchOptions`, pure ES2023 `utf8JsonBytes`, `clipJsonBytes` (code-point safe, zero `TextEncoder`/`Buffer`), and `checkoutBranchCmd(branch, opts?)` per `spec.md §2.1`.
  2. Wire `clipJsonBytes` into `classifyMergeTreeCheck` and `classifyShellGateCheck` for `gateId` (`64`) and non-null `failureSignature` (`128`) before calling `makeCheckRecord`.
  3. Run `check`; expect exit `0`.

#### Task `M1.T2`
- **id:** `M1.T2`
- **goal:** Add JSON byte-clipping boundary tests and real-git byte-identical landing + rollback tests to `packages/pi-sdlc/test/merge-queue.test.ts`.
- **files:** `["packages/pi-sdlc/test/merge-queue.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/merge-queue.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Test `utf8JsonBytes` & `clipJsonBytes` on ASCII, escaped quotes/backslashes, 3-byte/4-byte UTF-8, surrogate pairs, `maxJsonBytes < 2` rejection, and long conflict-path clipping inside `classifyMergeTreeCheck` / `classifyShellGateCheck`.
  2. Test `checkoutBranchCmd` guards (`main`, `master`, `refs/heads/...`, `-flag`, `..`, `.lock`) and `{ force: true }` flag.
  3. Add real-git temp-repo test executing `mergeTreeCmd -> commitTreeCmd -> detachCheckoutCmd -> casUpdateRefCmd -> checkoutBranchCmd` on an integration worktree, asserting `HEAD === refs/heads/<branch>`, `rev-parse HEAD === candidate`, both branches' files intact, clean `git status --porcelain`, and empty `git add -A && git diff --cached --stat`; also verify rollback leaves `oldTip` intact.
  4. Run `check`; expect exit `0`.

#### Task `M1.T3` (**ELEVATED** — `schema_serialization_migration`)
- **id:** `M1.T3`
- **goal:** Add `IntegrationTip` and `RunFacts.integration: IntegrationTip | null` (default `null`) and fix the `"50 KiB"` comment in `packages/pi-sdlc/src/core/state.ts`, verifying in `test/state.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/state.ts", "packages/pi-sdlc/test/state.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/schemas.ts"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 30, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/state.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. Export `IntegrationTip` and add `readonly integration: IntegrationTip | null` to `RunFacts` (default `null` in initial builder) in `packages/pi-sdlc/src/core/state.ts`, and update `"50 KiB"` at `:298` to `"96 KiB"`.
  2. Update any `RunFacts` fixture in `packages/pi-sdlc/test/state.test.ts` (if Pre-Flight Check #2 found additional files constructing `RunFacts` directly, split them via `amend_plan`).
  3. Run `check`; expect exit `0`.

---

### Milestone `M2`: Pure Wavefront & Serial-In-Wave Merge-Queue Modules

- **id:** `M2`
- **goal:** Create pure `src/core/slice-wave.ts` and `src/core/slice-merge.ts` implementing wave planning, cross-wave session naming, resource-filtered consult invalidation, merge-queue state machine, and `buildSliceWaveBranch` with unit tests.
- **branch:** `task`
- **dependsOn:** `["M1"]`
- **acceptance:**
  - `slice-wave.ts` exports `INTEGRATION_WORKTREE_NAME`, `waveSessionName`, `planWavesForRun`, `buildWaveDispatchOrder`, `resolveWaveConsultImpact`, `sliceChecksCapped`, and `buildSliceWaveBranch`.
  - `slice-merge.ts` exports `sortMergeCandidates`, `startMergeQueue`, and `advanceMergeQueue` implementing byte-identical landing and selective rollback.
  - Both modules compile cleanly under `tsconfig.core.json` (`types: []`, zero Node/adapter imports) and pass `core-purity` + `boundary`.
  - `test/slice-wave.test.ts` verifies session uniqueness, `<= 1` trailing slice guard, resource-filtered invalidation, `<= 2` check cap, and merge-queue conflict/integration/infra rollback.

#### Task `M2.T1`
- **id:** `M2.T1`
- **goal:** Create `packages/pi-sdlc/src/core/slice-wave.ts` with `INTEGRATION_WORKTREE_NAME`, `waveSessionName`, `planWavesForRun`, `buildWaveDispatchOrder`, `resolveWaveConsultImpact`, and `sliceChecksCapped`.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/core/slice-wave.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts"]`
- **dependsOn:** `["M1.T1", "M1.T3"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Create `packages/pi-sdlc/src/core/slice-wave.ts` exporting `INTEGRATION_WORKTREE_NAME`, `WaveSessionKind`, `WaveSliceCandidate`, `WaveConsultPause`, `WaveConsultResolution`, `waveSessionName`, `planWavesForRun` (`<= 1` trailing slice check), `buildWaveDispatchOrder` (ASCII order), `resolveWaveConsultImpact` (`normalizeOwnedPath`), and `sliceChecksCapped` per `spec.md §2.3`.
  2. Run `check`; expect exit `0`.

#### Task `M2.T2`
- **id:** `M2.T2`
- **goal:** Create `packages/pi-sdlc/src/core/slice-merge.ts` implementing `sortMergeCandidates`, `startMergeQueue`, and `advanceMergeQueue` with byte-identical landing and selective rollback.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/core/slice-merge.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **dependsOn:** `["M2.T1"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. Create `packages/pi-sdlc/src/core/slice-merge.ts` exporting `sortMergeCandidates`, `MergeQueueEviction`, `MergeQueueStep`, `MergeQueueResult`, `MergeQueueState`, `MergeQueueAdvance`, `MergeQueueContext`, `startMergeQueue`, and `advanceMergeQueue` per `spec.md §2.4`.
  2. Pass full `"refs/heads/" + sliceWt.branch` to `mergeTreeCmd`, `durationMs: 0` to `classifyMergeTreeCheck`/`classifyShellGateCheck`, always rollback detached HEAD on `post_merge_gate` non-PASS or CAS failure, and cap landed `SliceOutcome.checks` via `sliceChecksCapped`.
  3. Run `check`; expect exit `0`.

#### Task `M2.T3`
- **id:** `M2.T3`
- **goal:** Create `packages/pi-sdlc/test/slice-wave.test.ts` testing `slice-wave.ts` and `slice-merge.ts` (session names, `<= 1` trailing slice guard, resource-filtered invalidation, `<= 2` checks, conflict/integration/infra rollback).
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/slice-wave.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M2.T2"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/slice-wave.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Test `waveSessionName` cross-wave distinctness & non-guardian pattern, `planWavesForRun` rejecting `>= 2` trailing slices, `buildWaveDispatchOrder` ASCII ordering, `resolveWaveConsultImpact` keeping disjoint verified slices `landable` while invalidating overlapping/dependent slices, and `sliceChecksCapped` returning `<= 2` records.
  2. Test `startMergeQueue`/`advanceMergeQueue`: 3-slice happy path (exact command order, 2-parent commits, CAS `update-ref`, non-forced `checkoutBranchCmd`), Slice 2 `FAIL_MERGE_CONFLICT` leaving Slice 1 & 3 landed, Slice 2 `FAIL_INTEGRATION` triggering rollback + forced re-attach while Slice 1 & 3 land, and `post_merge_gate` `INFRA_ERROR` / CAS failure rolling back before halting.
  3. Run `check`; expect exit `0`.

#### Task `M2.T4`
- **id:** `M2.T4`
- **goal:** Add `WaveBranchConfig` and `buildSliceWaveBranch` to `packages/pi-sdlc/src/core/slice-wave.ts` (handling `openWorktree`, `ffIntegrationCmd`, SLTF priority, wave-scoped sessions, and `paused` consult exit).
- **files:** `["packages/pi-sdlc/src/core/slice-wave.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts"]`
- **dependsOn:** `["M2.T3"]`
- **estimate:** `{ lines: 50, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Export `WaveBranchConfig` and `buildSliceWaveBranch` in `packages/pi-sdlc/src/core/slice-wave.ts` per `spec.md §2.3` (`priority: slice.estImplLines`, `worktree: sliceWorktreeName(slice.id)`, conditional `openWorktree` + `ffIntegrationCmd(integrationCommit)`, delegating to `startAttempt`/`advanceAttempt`).
  2. Run `check`; expect exit `0`.

---

### Milestone `M3`: Wavefront Wiring in `phase-slices.ts` (`elevated`)

- **id:** `M3`
- **goal:** Wire adaptive wavefront dispatch (`runWave`), drain-to-wave-barrier `guardian` consults, serial-in-wave merge queue on `"integration"`, `CheckRecord` capture, `startAt`, and `partialBranch` into `phase-slices.ts` with full machine tests.
- **branch:** `task`
- **dependsOn:** `["M2"]`
- **acceptance:**
  - Pre-fan-out width-1 waves stay inline and record 1 real `slice_gate` `CheckRecord` (`durationMs: 0`), with `test/machine-slice.test.ts` green.
  - Parallel (`>= 2`) and post-fan-out waves (including `startAt` adjustment slices) open/sync `"integration"`, emit `runWave` with SLTF priority, and land via `slice-merge.ts` with `<= 2` `CheckRecord`s.
  - Mid-wave `guardian` consults drain to barrier, run serially at `worktree: null`, keep disjoint slices `landable`, and resume paused/invalidated slices in `waveSeq + 1` with fresh session names.
  - `partialBranch` uses `run.integration.branch` when present, and all machine tests in `test/slice-wave.test.ts` pass.

#### Task `M3.T1` (**ELEVATED** — `high_fan_in`, parallel wave orchestration)
- **id:** `M3.T1`
- **goal:** Wire `planWavesForRun`, real `slice_gate` `CheckRecord` capture on inline serial slices, `"integration"` open/ff, and `runWave` dispatch into `src/core/phase-slices.ts`, atomically updating `test/machine-slice.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/test/machine-slice.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-finalize.ts", "packages/pi-sdlc/src/core/schemas.ts"]`
- **dependsOn:** `["M2.T4"]`
- **estimate:** `{ lines: 70, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/machine-slice.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. In `packages/pi-sdlc/src/core/phase-slices.ts`, record `slice_gate` `CheckRecord` (`durationMs: 0`) via `classifyShellGateCheck` + `sliceChecksCapped` in `commit_id` instead of hardcoded `checks: []`.
  2. Pack waves via `planWavesForRun(run.plan)` at phase entry; keep pre-fan-out width-1 waves on the inline path; on first width `>= 2` wave (or any post-fan-out wave), open `"integration"`, fast-forward it to the last serial commit if any, and emit `RunWaveEffect` using `buildWaveDispatchOrder` + `buildSliceWaveBranch`.
  3. Update any serial `checks: []` fixture expectations in `packages/pi-sdlc/test/machine-slice.test.ts` (from Pre-Flight Check #3; if other test files assert `checks: []`, split via `amend_plan`).
  4. Run `check`; expect exit `0`.

#### Task `M3.T2` (**ELEVATED** — `high_fan_in`, wave barrier & merge queue)
- **id:** `M3.T2`
- **goal:** Wire wave-barrier `guardian` consults, resource-filtered invalidation, `startMergeQueue`/`advanceMergeQueue`, follow-up rework waves (`waveSeq + 1`), `startAt` on integration, and `partialBranch` into `phase-slices.ts`.
- **files:** `["packages/pi-sdlc/src/core/phase-slices.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-finalize.ts", "packages/pi-sdlc/src/core/schemas.ts"]`
- **dependsOn:** `["M3.T1"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/machine-slice.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. On `runWave` completion, follow the 7-step deterministic barrier resolution in `spec.md §3.1`: merge opened worktrees in ASCII order, run pending `guardian` consults serially at `worktree: null` (when zero branches failed), call `resolveWaveConsultImpact`, run `startMergeQueue`/`advanceMergeQueue` on `landable` slices, stop via `partialBranch` on failure/exhaustion, or advance `waveSeq + 1` for paused/invalidated/evicted slices with fresh session names.
  2. Update `startAt` to run trailing adjustment slices via `planWavesForRun(run.plan, index)` against `run.integration` when `run.integration !== null`, and update `partialBranch` to branch from `run.integration.branch` when present.
  3. Run `check`; expect exit `0`.

#### Task `M3.T3`
- **id:** `M3.T3`
- **goal:** Add full machine-level wavefront tests in `packages/pi-sdlc/test/slice-wave.test.ts` proving parallel waves, SLTF priority, consult pause/resume, resource-filtered invalidation, rework, `partialBranch`, and `startAt`.
- **files:** `["packages/pi-sdlc/test/slice-wave.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M3.T2"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/slice-wave.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Add machine-level tests in `packages/pi-sdlc/test/slice-wave.test.ts` covering: 2- and 3-slice parallel waves, SLTF priority (`estImplLines`), mid-wave `guardian` pause/resume with fresh cross-wave session names, resource-filtered invalidation (disjoint sibling lands, impacted sibling re-runs), `FAIL_MERGE_CONFLICT`/`FAIL_INTEGRATION` rework, `partialBranch` on `run.integration.branch` preserving landed siblings, and `startAt` adjustment slice after parallel waves.
  2. Run `check`; expect exit `0`.

---

### Milestone `M4`: Integration Finalization (`elevated`) & Parallel-Wave E2E

- **id:** `M4`
- **goal:** Wire `phase-finalize.ts` to finalize, verify ancestry, clean up, and remove worktrees from `run.integration`, and prove full multi-slice parallel-wave execution and replay determinism end-to-end.
- **branch:** `task`
- **dependsOn:** `["M3"]`
- **acceptance:**
  - `phase-finalize.ts` uses `run.integration.worktree` as `c.last` and `run.integration.commit` as `fin.tip`, checks ancestry of every slice branch into `integration.branch`, and removes all worktrees.
  - `phase-finalize.ts` updates `"50 KiB"` to `"96 KiB"` and keeps serial runs (`run.integration === null`) 100% unchanged.
  - `test/machine-finalize.test.ts`, `test/e2e.test.ts`, and `test/machine-properties.test.ts` pass with multi-slice parallel waves and 2-parent integration commits.

#### Task `M4.T1` (**ELEVATED** — `destructive_irreversible`)
- **id:** `M4.T1`
- **goal:** Update `packages/pi-sdlc/src/core/phase-finalize.ts` to finalize, ancestry-check, clean up, and remove worktrees/branches from `run.integration` when present, and fix the `"50 KiB"` comment at `:218`.
- **files:** `["packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts"]`
- **dependsOn:** `["M3.T3"]`
- **estimate:** `{ lines: 45, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. In `packages/pi-sdlc/src/core/phase-finalize.ts`, when `run.integration !== null`, set `c.last = run.integration.worktree`, set `fin.tip = run.integration.commit`, verify `git merge-base --is-ancestor <w.branch> <c.last.branch>` for every `w` in `run.worktrees` with `w.id !== c.last.id`, create `<feature>` from `c.last.branch`, and ensure `askRemove` removes and deletes every worktree/branch in `run.worktrees`.
  2. Update `"50 KiB"` at `:218` to `"96 KiB"`, leaving `run.integration === null` paths unchanged.
  3. Run `check`; expect exit `0`.

#### Task `M4.T2`
- **id:** `M4.T2`
- **goal:** Update `packages/pi-sdlc/test/machine-finalize.test.ts` to test finalization, ancestry, cleanup, reset, and worktree/branch removal from a 2-parent `"integration"` tip.
- **files:** `["packages/pi-sdlc/test/machine-finalize.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M4.T1"]`
- **estimate:** `{ lines: 50, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/machine-finalize.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Add tests in `packages/pi-sdlc/test/machine-finalize.test.ts` with `run.integration` set to an `"integration"` worktree at a 2-parent merge commit, asserting ancestry checks for all slice branches, cleanup/reset against `run.integration.commit`, feature branch creation from `integration.branch`, and removal of both slice and `"integration"` worktrees/branches.
  2. Run `check`; expect exit `0`.

#### Task `M4.T3`
- **id:** `M4.T3`
- **goal:** Add a multi-slice parallel-wave E2E test in `packages/pi-sdlc/test/e2e.test.ts` and verify `machine-properties.test.ts` replay determinism and the full package build.
- **files:** `["packages/pi-sdlc/test/e2e.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M4.T2"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/e2e.test.ts packages/pi-sdlc/test/machine-properties.test.ts && nix build .#packages.x86_64-linux.pi-sdlc`
- **steps:**
  1. Add an E2E test in `packages/pi-sdlc/test/e2e.test.ts` driving a 3-slice plan (Slice 1 foundation -> Wave 1 parallel Slices 2 & 3 -> `"integration"` merge queue -> finalize) and verifying `SdlcResult.slices[].checks` (1 record on serial Slice 1, 2 on merged Slices 2 & 3) and total result size `<= RESULT_MAX_BYTES`.
  2. Run `check`; expect exit `0`.

---

### Milestone `M5`: `pi-sdlc` `0.4.0` Release Bump & Full 10-Check Verification

- **id:** `M5`
- **goal:** Bump `pi-sdlc` from `0.3.0` to `0.4.0`, clarify v3 config error wording, update Nix check comments, and verify the full package build and all 10 Nix checks.
- **branch:** `task`
- **dependsOn:** `["M4"]`
- **acceptance:**
  - `packages/pi-sdlc/package.json` (`"version"` field ONLY) and `src/adapter/activate.ts` report `"0.4.0"`, and `test/activate.test.ts` passes.
  - `src/core/config.ts` clarifies the v3 re-render message (`0.3.x` vs `0.4.x`) while keeping `CONFIG_VERSION = 4`, and `test/config.test.ts` passes.
  - `checks/default.nix` and `checks/config-parse.nix` comments are updated and `alejandra`-formatted.
  - `nix build .#packages.x86_64-linux.pi-sdlc` and all 10 Nix checks pass cleanly.

#### Task `M5.T1` (**ELEVATED** — `concurrency_unsafe_ffi`, atomic 3-file version bump)
- **id:** `M5.T1`
- **goal:** Bump `"version"` to `"0.4.0"` in `packages/pi-sdlc/package.json` (version field ONLY), update `VERSION = "0.4.0"` in `src/adapter/activate.ts`, and update `test/activate.test.ts`.
- **files:** `["packages/pi-sdlc/package.json", "packages/pi-sdlc/src/adapter/activate.ts", "packages/pi-sdlc/test/activate.test.ts"]`
- **create:** `[]`
- **forbidden:** `["**/package-lock.json", "flake.lock", "packages/pi-sdlc/src/core/**"]`
- **dependsOn:** `["M4.T3"]`
- **estimate:** `{ lines: 15, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/activate.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary`
- **steps:**
  1. Change ONLY `"version": "0.3.0"` -> `"version": "0.4.0"` in `packages/pi-sdlc/package.json` (zero dependency or script changes).
  2. Update `VERSION = "0.4.0"` in `packages/pi-sdlc/src/adapter/activate.ts` and the version assertions in `packages/pi-sdlc/test/activate.test.ts`.
  3. Run `check`; expect exit `0`.

#### Task `M5.T2` (**ELEVATED** — `interface-change`)
- **id:** `M5.T2`
- **goal:** Clarify the v3 `OLDER_RENDERINGS` error text (`0.3.x` vs `0.4.x`) in `packages/pi-sdlc/src/core/config.ts` and update `packages/pi-sdlc/test/config.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/config.ts", "packages/pi-sdlc/test/config.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "modules/pi-sdlc.nix"]`
- **dependsOn:** `["M5.T1"]`
- **estimate:** `{ lines: 15, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/config.test.ts && nix build .#checks.x86_64-linux.config-parse .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Update the v3 entry / message wording in `packages/pi-sdlc/src/core/config.ts` (`:220`) so v3 configs clearly contrast `pi-sdlc 0.3.x` against current `0.4.x` (keeping `CONFIG_VERSION = 4` unchanged), and update assertions in `packages/pi-sdlc/test/config.test.ts`.
  2. Run `check`; expect exit `0`.

#### Task `M5.T3`
- **id:** `M5.T3`
- **goal:** Update `0.3.0` comments in `checks/default.nix` and `checks/config-parse.nix`, format with `alejandra`, and verify the full package build and all 10 Nix checks.
- **files:** `["checks/default.nix", "checks/config-parse.nix"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**", "flake.lock"]`
- **dependsOn:** `["M5.T2"]`
- **estimate:** `{ lines: 15, kind: "code" }`
- **check:** `bash -c 'nix build .#packages.x86_64-linux.pi-sdlc .#checks.x86_64-linux.{pew-layout,npm-deps,typecheck,core-purity,boundary,pew-validation,format,module-eval,config-parse,surfaces-manifest}'`
- **steps:**
  1. Update stale `0.3.0` version comments in `checks/default.nix` and `checks/config-parse.nix` and run `alejandra checks/default.nix checks/config-parse.nix`.
  2. Run `check`; expect exit `0` across the package build and all 10 Nix checks.

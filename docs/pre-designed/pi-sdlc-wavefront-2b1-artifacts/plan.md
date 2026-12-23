# Implementation Plan — `pi-sdlc` Package 2B-1: Pure Merge Queue, Wave-Runner Hardening, Result Budget & Property Harness

## 0. Pre-Flight Checks (Coordinator — Before Calling `plan_request`)

Run read-only checks (inline if <=2–3 rounds, else 1 local `scout` writing notes to a temp repo-local scratch file deleted when done, returning <=300 words + `path:line`):

1. **Verify branch, toolchain & `commands.ts`:**
   - Confirm working tree is on `feat/wavefront-runtime-2a` (or `main` after merging `30ad2d4`), `node -v` (`v24.x`), `git --version` (`>= 2.56.1`), and `test -x /nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc` (stop and report if missing — strict no-upgrade policy).
   - Inspect `packages/pi-sdlc/src/core/commands.ts:35-125` to confirm exact `gitCmd` and `q` signatures and return type.
2. **Inspect `wave-runner.ts` & `wave-runner.test.ts`:**
   - `sed -n '1,195p' packages/pi-sdlc/src/adapter/wave-runner.ts` — confirm exact `breach()`, `answer()`, `runBranch()`, `executeWave()`, and `CANCELLED` comment at `:91-93`.
   - `grep -n "session" packages/pi-sdlc/test/wave-runner.test.ts` — identify any existing test asserting `session !== null` refusal so `M2.T1` updates it cleanly on the same branch.
3. **Inspect `state.ts`, `state.test.ts`, and `report.test.ts` budget assertions:**
   - `sed -n '295,335p' packages/pi-sdlc/src/core/state.ts`
   - `sed -n '240,255p' packages/pi-sdlc/test/state.test.ts`
   - `sed -n '745,820p' packages/pi-sdlc/test/report.test.ts` — confirm exact fields in `atAllowance()` and exact comment-number assertions so `M3.T1` updates all three atomically.
4. **Locate `ac4-properties.ts` and inspect `machine-properties.test.ts`:**
   - `find packages/pi-sdlc/test -name '*properties*'` — confirm exact path of `ac4-properties.ts` (update `M3.T2`'s `files[]` before `plan_request` if under `test/support/`).
   - `sed -n '1,70p' packages/pi-sdlc/test/machine-properties.test.ts` and `sed -n '695,730p' <ac4-properties-path>` — confirm `nondeterminism` and `fieldsOf` shapes.

---

## 1. File-Responsibility Map

| File | Action | Owner Task(s) | Responsibility |
| :--- | :--- | :--- | :--- |
| `packages/pi-sdlc/src/core/merge-queue.ts` | Create | M1.T1, M1.T2 | Pure OID/ref guards, byte-identical git command builders, `-z` `merge-tree` parser, compact `CheckRecord` classifiers, `packPlanWaves` |
| `packages/pi-sdlc/test/merge-queue.test.ts` | Create | M1.T3 | Unit tests for commands, ref guards, `-z` conflict/rename/submodule/fatal parsing, `CheckRecord` classification, `packPlanWaves` |
| `packages/pi-sdlc/src/adapter/wave-runner.ts` | Modify | M2.T1, M2.T2 | Three-part branch-session firewall (`isAllowedBranchSession` + `sessionOwner`) and `CANCELLED` stop-window propagation (**elevated**) |
| `packages/pi-sdlc/test/wave-runner.test.ts` | Modify | M2.T1, M2.T2 | Red-Green TDD tests for branch-local sessions, `guardian-g0`/collision rejections, and `CANCELLED` (result & thrown) rethrow |
| `packages/pi-sdlc/src/core/state.ts` | Modify | M3.T1 | Raise `RESULT_MAX_BYTES = 96 * 1024` (`98,304`) and update 51-slice budget comment table (**elevated**) |
| `packages/pi-sdlc/test/state.test.ts` | Modify | M3.T1 | Update `RESULT_MAX_BYTES` assertion to `98,304` (keeping `WARNINGS_MAX_BYTES = 8,192`) |
| `packages/pi-sdlc/test/report.test.ts` | Modify | M3.T1 | Populate 2 compact `CheckRecord`s/slice in `atAllowance()`, sync budget-comment assertions & seeded bound check |
| `packages/pi-sdlc/test/machine-properties.test.ts` | Modify | M3.T2 | Normalize `RunWaveEffect.branches` via deterministic stepping in `nondeterminism` + divergence proof test |
| `packages/pi-sdlc/test/ac4-properties.ts` *(verify exact path in Pre-Flight #4)* | Modify | M3.T2 | Include deterministic wave-branch trace in `fieldsOf` |

---

## 2. Elevation Risks & Plan Mutation Rules

- **Elevated Tasks (NEVER batch; cloud reviewer + orthogonal Nix checks):**
  - `M2.T1` and `M2.T2` touch `packages/pi-sdlc/src/adapter/wave-runner.ts` (declared `concurrency_unsafe_ffi` level 1 in `.pi-sdlc/surfaces.json`).
  - `M3.T1` touches `packages/pi-sdlc/src/core/state.ts` (declared `schema_serialization_migration` in `.pi-sdlc/surfaces.json`) as an atomic 3-file / ~70-line commit (`state.ts`, `state.test.ts`, `report.test.ts`, within the 3-file / 100-line harness split limit) because `report.test.ts` directly asserts `state.ts`'s prose budget-table numbers.
- **Forbidden Across All Tasks:** `packages/pi-sdlc/src/core/phase-slices.ts`, `packages/pi-sdlc/src/core/phase-finalize.ts`, `packages/pi-sdlc/src/core/config.ts`, `packages/pi-sdlc/src/core/schemas.ts`, `modules/pi-sdlc.nix`, `packages/pi-sdlc/package.json`, `**/package-lock.json`, `flake.lock`, `.pi-sdlc/surfaces.json`.
- **Mid-Flight Mutations:** If Pre-Flight Check #4 shows `ac4-properties.ts` lives under `test/support/`, update `M3.T2`'s `files[]` before `plan_request`. Any mid-flight file/scope discovery MUST use `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, or `remediation-failed`).

---

## 3. Milestones & Harness-Mappable Tasks

### Milestone `M1`: Pure Merge-Queue Core (`src/core/merge-queue.ts`)

- **id:** `M1`
- **goal:** Implement pure byte-identical landing git commands, strict `-z` `merge-tree` parsing, compact `CheckRecord` classifiers, and `packPlanWaves` in `src/core/merge-queue.ts` with comprehensive tests.
- **branch:** `task`
- **dependsOn:** `[]`
- **acceptance:**
  - `merge-queue.ts` exports `isGitOid`, `isSafeBranchRef`, `mergeTreeCmd`, `commitTreeCmd`, `detachCheckoutCmd`, `casUpdateRefCmd`, `ffIntegrationCmd`, and `parseMergeTreeResult`.
  - `merge-queue.ts` exports `classifyMergeTreeCheck`, `classifyShellGateCheck` (always `command: null`), and `packPlanWaves` (`acceptedSliceCount` override without mutating inputs).
  - `merge-queue.ts` compiles cleanly under `tsconfig.core.json` (`types: []`, `erasableSyntaxOnly`) and passes `core-purity` + `boundary`.
  - `test/merge-queue.test.ts` proves all command guards, `-z` exit codes (`0`, `1` including empty file info & submodules, `>= 2`), classifiers, and `packPlanWaves`.

#### Task `M1.T1`
- **id:** `M1.T1`
- **goal:** Create `packages/pi-sdlc/src/core/merge-queue.ts` with OID/ref guards, byte-identical landing command builders, and the strict `-z` `parseMergeTreeResult` parser.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/core/merge-queue.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Create `packages/pi-sdlc/src/core/merge-queue.ts` importing `gitCmd`, `q` from `./commands.ts` and types via `import type`.
  2. Export `MergeTreeMessage`, `MergeTreeOutcome`, `MergeTreeCmdInput`, `CommitTreeCmdInput`, `CasUpdateRefCmdInput`, `isGitOid`, `isSafeBranchRef`, `mergeTreeCmd`, `commitTreeCmd`, `detachCheckoutCmd`, `casUpdateRefCmd`, `ffIntegrationCmd`, and `parseMergeTreeResult` per `spec.md §2.1–§2.3`.
  3. Enforce `--attr-source=<base> -c core.attributesFile=/dev/null --write-tree -z --messages --name-only` (no `--merge-base`), ASCII sorting (no `localeCompare`), and non-throwing fallback on truncated `-z` messages.
  4. Run `check`; expect exit `0`.

#### Task `M1.T2`
- **id:** `M1.T2`
- **goal:** Add `classifyMergeTreeCheck`, `classifyShellGateCheck`, and `packPlanWaves` (`q10` adjustment-slice normalization) to `packages/pi-sdlc/src/core/merge-queue.ts`.
- **files:** `["packages/pi-sdlc/src/core/merge-queue.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/waves.ts", "packages/pi-sdlc/src/core/verification.ts"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. Import `makeCheckRecord` from `./verification.ts` and `packWaves` from `./waves.ts`.
  2. Export `ShellGateInput`, `MergeTreeCheckInput`, `PackPlanWavesOptions`, `classifyMergeTreeCheck`, `classifyShellGateCheck` (always `command: null`), and `packPlanWaves` per `spec.md §2.4`.
  3. Run `check`; expect exit `0`.

#### Task `M1.T3`
- **id:** `M1.T3`
- **goal:** Create `packages/pi-sdlc/test/merge-queue.test.ts` testing command quoting/guards, `-z` `merge-tree` exit codes (`0`, `1`, `>= 2`), `CheckRecord` classifiers, and `packPlanWaves`.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/merge-queue.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M1.T2"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/merge-queue.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Test command builders: exact flags on `mergeTreeCmd` (no `--merge-base`), quoting, invalid OID/branch rejection, `casUpdateRefCmd` rejecting `refs/heads/main`, `refs/heads/master`, `..`, `//`, `/.`, `.lock`, control chars, and accepting `refs/heads/pi-extensible-workflows/run-1`.
  2. Test `parseMergeTreeResult`: exit `0` (40-hex & 64-hex clean, bad OID -> `infra_error`), exit `1` (empty file info dir-rename conflict, `--name-only` and ls-files `<mode> <oid> <stage>	<path>` deduplication & ASCII sort, `-z` `<count> <paths> <type> <msg> ` records, `--no-messages` -> `messages: []`, submodule conflict detection, truncated framing safety), and exit `128` (`infra_error`, `stdout` ignored).
  3. Test `classifyMergeTreeCheck`, `classifyShellGateCheck` (all status branches, `command: null`, invalid `durationMs` fail-closed), and `packPlanWaves` (with & without `acceptedSliceCount`, non-mutation of input slices, invalid count rejection).
  4. Run `check`; expect exit `0`.

---

### Milestone `M2`: Wave-Runner Session & `CANCELLED` Hardening (`elevated`)

- **id:** `M2`
- **goal:** Lift `wave-runner.ts` to permit safe branch-local named sessions while blocking `guardian-g*` and collisions, and propagate `CANCELLED` out of `runBranch`/`executeWave` to close the stop-before-abort window.
- **branch:** `task`
- **dependsOn:** `[]`
- **acceptance:**
  - `wave-runner.ts` exports `isAllowedBranchSession` and allows `${branch.id}-*` sessions while rejecting `guardian-g\d+`, foreign prefixes, and cross-branch collisions via wave-scoped `sessionOwner`.
  - `wave-runner.ts` rethrows `CANCELLED` (from effect result `{ ok: false, code: "CANCELLED" }` or thrown error with `.code === "CANCELLED"`) even when `signal.aborted === false`.
  - `test/wave-runner.test.ts` proves all session-firewall and `CANCELLED`-propagation behaviors with Red-Green TDD while preserving sibling containment.
  - Nix checks `typecheck`, `boundary`, and `core-purity` pass on every branch.

#### Task `M2.T1` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M2.T1`
- **goal:** Implement the three-part branch-session firewall (`isAllowedBranchSession` + wave-scoped `sessionOwner`) in `src/adapter/wave-runner.ts` using Red-Green TDD with `test/wave-runner.test.ts`.
- **files:** `["packages/pi-sdlc/src/adapter/wave-runner.ts", "packages/pi-sdlc/test/wave-runner.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/**", "packages/pi-sdlc/src/adapter/interpreter.ts", "packages/pi-sdlc/src/adapter/workflow.ts"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/wave-runner.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/wave-runner.test.ts`
- **steps:**
  1. **Red:** Update any existing non-null session test in `packages/pi-sdlc/test/wave-runner.test.ts` to assert forbidden sessions (`guardian-g0`, foreign prefix) fail, and add tests for allowed `${branch.id}-a0`/`${branch.id}-f1`, rejected `guardian-g0` on branch `"guardian"`, and rejected cross-branch collision `"a-b-a0"` between `"a"` and `"a-b"`; run `checkCounterexample` and confirm failure.
  2. **Green:** Export `isAllowedBranchSession(branchId, session)` in `packages/pi-sdlc/src/adapter/wave-runner.ts`, update `breach()`, and enforce wave-scoped `sessionOwner` collision checks before `deps.interpret` per `spec.md §3.1`.
  3. Run `check`; expect exit `0`.

#### Task `M2.T2` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M2.T2`
- **goal:** Propagate `CANCELLED` (effect result and thrown error) out of `runBranch`/`executeWave` in `src/adapter/wave-runner.ts` using Red-Green TDD with `test/wave-runner.test.ts`.
- **files:** `["packages/pi-sdlc/src/adapter/wave-runner.ts", "packages/pi-sdlc/test/wave-runner.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/**", "packages/pi-sdlc/src/adapter/interpreter.ts", "packages/pi-sdlc/src/adapter/workflow.ts"]`
- **dependsOn:** `["M2.T1"]`
- **estimate:** `{ lines: 50, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/wave-runner.test.ts && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/wave-runner.test.ts`
- **steps:**
  1. **Red:** Add tests in `packages/pi-sdlc/test/wave-runner.test.ts` proving both `{ ok: false, code: "CANCELLED" }` effect result and thrown `{ code: "CANCELLED" }` error with `signal.aborted === false` reject `executeWave` rather than returning a failed `WaveBranchOutcome`; run `checkCounterexample` and confirm failure.
  2. **Green:** Add `isCancelledError` + `WaveCancelledError` in `packages/pi-sdlc/src/adapter/wave-runner.ts`, throw on `!result.ok && result.code === "CANCELLED"` in `answer()`, and rethrow on `signal?.aborted || isCancelledError(err)` in `runBranch` and `executeWave`.
  3. Run `check`; expect exit `0`.

---

### Milestone `M3`: 96 KiB Result Budget & Property Replay Harness

- **id:** `M3`
- **goal:** Raise `RESULT_MAX_BYTES` to `96 KiB` (`98,304`) with synced budget math/tests for 2 compact `CheckRecord`s per slice, and fix `RunWaveEffect` branch comparison in the property replay harness.
- **branch:** `task`
- **dependsOn:** `["M1", "M2"]`
- **acceptance:**
  - `state.ts` sets `RESULT_MAX_BYTES = 96 * 1024` (`98,304`), keeps `WARNINGS_MAX_BYTES = 8,192`, and updates the 51-slice budget comment table accurately.
  - `test/state.test.ts` and `test/report.test.ts` pass atomically with 51 slices × 2 compact `CheckRecord`s under `90,112` non-warning bytes and seeded runs `<= 98,304`.
  - `machine-properties.test.ts` and `ac4-properties.ts` step `RunWaveEffect.branches` deterministically and catch branch-behavior divergence.
  - Full Nix package build and all 6 Nix checks (`typecheck`, `core-purity`, `boundary`, `surfaces-manifest`, `config-parse`, `pew-validation`) pass.

#### Task `M3.T1` (**ELEVATED** — `schema_serialization_migration`, atomic 3-file budget sync)
- **id:** `M3.T1`
- **goal:** Raise `RESULT_MAX_BYTES` to `96 * 1024` (`98,304`) and update the 51-slice budget table in `src/core/state.ts`, atomically syncing `test/state.test.ts` and `test/report.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/state.ts", "packages/pi-sdlc/test/state.test.ts", "packages/pi-sdlc/test/report.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/schemas.ts", "packages/pi-sdlc/src/core/config.ts"]`
- **dependsOn:** `["M1.T3"]`
- **estimate:** `{ lines: 70, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/state.test.ts packages/pi-sdlc/test/report.test.ts && nix build .#checks.x86_64-linux.core-purity .#checks.x86_64-linux.boundary`
- **steps:**
  1. In `packages/pi-sdlc/src/core/state.ts`, set `RESULT_MAX_BYTES = 96 * 1024` (keeping `WARNINGS_MAX_BYTES = 8192`) and update the 51-slice prose budget table to include 2 compact `CheckRecord`s per slice (`slice_gate` + `post_merge`, `command: null`, 64-hex `artifactSha256`) with exact summed bytes and headroom.
  2. In `packages/pi-sdlc/test/state.test.ts`, assert `RESULT_MAX_BYTES === 98304` and `WARNINGS_MAX_BYTES === 8192`.
  3. In `packages/pi-sdlc/test/report.test.ts`, populate 2 realistic compact `CheckRecord`s per slice in `atAllowance()` and seeded random runs, verify non-warning bytes `<= 90,112`, sync the `state.ts` prose-comment string assertions, and verify seeded runs `<= 98,304`.
  4. Run `check`; expect exit `0`.

#### Task `M3.T2`
- **id:** `M3.T2`
- **goal:** Upgrade `machine-properties.test.ts` and `ac4-properties.ts` to compare `RunWaveEffect.branches` by deterministic stepping, add a divergence proof test, and verify the full Nix package build and checks.
- **files:** `["packages/pi-sdlc/test/machine-properties.test.ts", "packages/pi-sdlc/test/ac4-properties.ts"]` *(update `ac4-properties.ts` path from Pre-Flight Check #4 before `plan_request`)*
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M2.T2", "M3.T1"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/machine-properties.test.ts && nix build .#packages.x86_64-linux.pi-sdlc`
- **steps:**
  1. Implement bounded deterministic `traceWaveEffect(effect, script)` (cap 16 steps) stepping each branch's `start()` and `advance(state, result)` across a fixed synthetic `EffectResult[]` script into plain JSON `{ kind: "runWave", waveIndex, branches: [{ id, worktree, priority, steps, finish }] }`.
  2. Wire `traceWaveEffect` into `nondeterminism` in `machine-properties.test.ts` and `fieldsOf` in `ac4-properties.ts`, and add a test proving two `RunWaveEffect`s with identical `{ id, worktree, priority }` but differing branch behavior produce distinct traces.
  3. Run `check` and `nix build .#checks.x86_64-linux.{typecheck,core-purity,boundary,surfaces-manifest,config-parse,pew-validation}`; expect exit `0`.

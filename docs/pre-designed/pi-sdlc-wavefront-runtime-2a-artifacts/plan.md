# Implementation Plan — `pi-sdlc` Package 2A: Config `v4`, Launch Gate & Dual-Lane Parallel Runtime

## 0. Pre-Flight Checks (Coordinator — Before Calling `plan_request`)

Run read-only checks (inline if <=2–3 rounds, else 1 local `scout` writing notes to a temp repo-local scratch file deleted when done, returning <=300 words + `path:line`):

1. **Verify toolchain & Nix check manifests:**
   - `node -v` (`v24.x`), `alejandra --version`, and `test -x /nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc` (stop and report if missing — strict no-upgrade policy).
   - Inspect `checks/default.nix` (`boundary`, `core-purity`, `pew-validation`) to confirm adding `src/adapter/lanes.ts` and `src/adapter/wave-runner.ts` requires no static file list update.
2. **Inspect `launch.ts`, `command.ts`, and `launch-record.ts`:**
   - `sed -n '1,65p' packages/pi-sdlc/src/core/launch.ts` and `sed -n '1,80p' packages/pi-sdlc/src/adapter/command.ts` — confirm `buildLaunchCall` signature, how `cfg` reaches it, and whether a `command` test file exists.
   - `grep -rn "buildLaunchCall\|concurrency" packages/pi-sdlc/src packages/pi-sdlc/test`.
3. **Inspect `modules/pi-sdlc.nix`, `checks/module-render.nix`, and `checks/config-parse.nix`:**
   - `sed -n '200,225p;385,435p;730,750p' modules/pi-sdlc.nix`, `sed -n '375,410p' checks/module-render.nix`, and `cat checks/config-parse.nix`.
   - Confirm whether `checks/config-parse.nix` renders solely from `modules/pi-sdlc.nix` or has inline v3 fixtures.
4. **Inspect `types.ts`, `interpreter.ts`, `workflow.ts`, `pew`'s `JsonValue`, and v3 test fixtures:**
   - Check `AgentEffect`, `OpenWorktreeEffect`, `ShellEffect`, `WriteFilesEffect`, `EFFECT_KINDS`, and `effectKind()` in `packages/pi-sdlc/src/core/types.ts`, plus `JsonValue` in `/nix/store/w9a1nx8rpg8qzkd674j8s6xag97vm73v-pi-extensible-workflows-6.4.0/dist/src/types.d.ts`.
   - Confirm `interpreter.ts:158-186` model-to-local resolution (`aliasIsLocal` vs `isLocal`), `makeInterpreter` signature, and whether `interpreter.ts` / `workflow.ts` use exhaustive `Effect` switches.
   - `grep -rn "version: 3\|localRetryCap" packages/pi-sdlc/test` — if a shared config fixture helper exists (e.g., under `test/support/`), include it in `M1.T1` (or split via `amend_plan` if >2 files) so `checks.typecheck` stays green after `M1.T1`.

---

## 1. File-Responsibility Map

| File | Action | Owner Task(s) | Responsibility |
| :--- | :--- | :--- | :--- |
| `packages/pi-sdlc/src/core/config.ts` | Modify | M1.T1 | `CONFIG_VERSION = 4`, `MAX_CONCURRENCY = 16`, `ConcurrencyConfig`, `launchConcurrency(cfg)` (**elevated**) |
| `packages/pi-sdlc/test/config.test.ts` | Modify | M1.T1 | v4 parsing, `concurrency` validation (`1..16`, `local + cloud <= 16`), v1–v3 rejection |
| `packages/pi-sdlc/src/core/launch.ts` | Modify | M1.T2 | Relax `LaunchCall.concurrency` to validated `1..16` (**elevated**) |
| `packages/pi-sdlc/test/precheck-launch.test.ts` | Modify | M1.T2 | Update `concurrency` tests (`1..16`, out-of-range rejection, exact 5 keys & digest diff) |
| `packages/pi-sdlc/src/adapter/launch-record.ts` | Modify | M1.T3 | Accept safe integer `concurrency` in `1..16` (**elevated**) |
| `packages/pi-sdlc/test/launch-record.test.ts` | Modify | M1.T3 | Verify `1..16` accepted and `0`/`-1`/`1.5`/`17` rejected |
| `packages/pi-sdlc/src/adapter/command.ts` | Modify | M1.T4 | Pass `launchConcurrency(cfg)` into `buildLaunchCall` (**elevated**) |
| `modules/pi-sdlc.nix` | Modify | M1.T5 | `version = 4`, `concurrency.{local, cloud}` defaults `1`/`3`, `<=16` assertion, pew `concurrency` (**elevated**) |
| `checks/module-render.nix` | Modify | M1.T5 | Update v4 / pew `concurrency = 4` assertions, add override & `>16` failure checks (**elevated**) |
| `packages/pi-sdlc/src/adapter/lanes.ts` | Create | M2.T1 | `createLaneScheduler`: independent `local` (SLTF + ASCII) & `cloud` (FIFO) semaphores (**elevated**) |
| `packages/pi-sdlc/test/lanes.test.ts` | Create | M2.T2 | Unit tests for isolation, SLTF/FIFO ordering, error release, `AbortSignal` cleanup |
| `packages/pi-sdlc/src/core/types.ts` | Modify | M2.T3, M3.T1, M3.T3 | `AgentEffect.priority?`; `WAVE_ALLOWED_EFFECT_KINDS` & `Wave*` exports; `"runWave"` union member (**elevated**) |
| `packages/pi-sdlc/src/adapter/interpreter.ts` | Modify | M2.T3, M3.T3 | Wire `LaneScheduler` into `agent` via `routing.ts`, keep `shell` unthrottled; refuse `runWave` (**elevated**) |
| `packages/pi-sdlc/src/adapter/wave-runner.ts` | Create | M3.T2 | `executeWave`: `ctx.parallel(...)` + `ctx.withWorktree(...)`, firewall, error containment, `opened` merge (**elevated**) |
| `packages/pi-sdlc/src/adapter/workflow.ts` | Modify | M3.T3 | Construct run `LaneScheduler`, dispatch `runWave` to `executeWave` at top-level scope (**elevated**) |
| `packages/pi-sdlc/test/wave-runner.test.ts` | Create | M3.T4 | Fake-`pew` tests for `runWave`, firewall, sibling preservation, abort, dual-lane + unthrottled shell |
| `packages/pi-sdlc/test/workflow.test.ts` | Modify | M3.T5 | End-to-end `runLoop` test dispatching `runWave` + subsequent worktree re-entry; full Nix suite |

---

## 2. Elevation Risks & Plan Mutation Rules

- **Elevated Tasks (NEVER batch; cloud reviewer + orthogonal Nix checks):**
  - `M1.T1`, `M1.T2`, `M3.T1`: change config schema (`CONFIG_VERSION = 4`), `LaunchCall`, and wave contracts (`interface-change`).
  - `M1.T3`, `M1.T4`, `M2.T1`, `M2.T3`, `M3.T2`, `M3.T3`: touch `packages/pi-sdlc/src/adapter/**` (declared `concurrency_unsafe_ffi` level 1 in `.pi-sdlc/surfaces.json`; `M2.T3` and `M3.T3` also touch `src/core/types.ts`).
  - `M1.T5`: modifies `modules/pi-sdlc.nix` and `checks/module-render.nix` (Nix/CI config).
- **Atomic Exhaustive-Union Note (`M3.T3`):** Adding `"runWave"` to `EFFECT_KINDS` / `Effect` touches 3 files (`types.ts`, `interpreter.ts`, `workflow.ts`, ~45 lines total — within the 3-file / 100-line harness split limit) so every merged branch stays 100% green under `checks.typecheck`.
- **Forbidden Across All Tasks:** `packages/pi-sdlc/src/core/phase-slices.ts`, `packages/pi-sdlc/src/core/phase-finalize.ts`, `packages/pi-sdlc/src/core/state.ts`, `packages/pi-sdlc/src/core/schemas.ts`, `packages/pi-sdlc/package.json`, `**/package-lock.json`, `flake.lock`, `.pi-sdlc/surfaces.json`.
- **Mid-Flight Mutations:** Any extra fixture or scope adjustment discovered during execution MUST use `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, or `remediation-failed`).

---

## 3. Milestones & Harness-Mappable Tasks

### Milestone `M1`: Config `v4`, Nix Module & Launch Gate (`1..16`)

- **id:** `M1`
- **goal:** Bump `CONFIG_VERSION` to `4` with `workflows.hybrid.concurrency: { local, cloud }`, lift `concurrency: 1` across launch & adapter command, and wire `modules/pi-sdlc.nix` + Nix checks.
- **branch:** `task`
- **dependsOn:** `[]`
- **acceptance:**
  - `config.ts` enforces `CONFIG_VERSION = 4`, required `concurrency.{local, cloud}` (`1..16`, sum `<= 16`), refuses `v1`–`v3`, and exports `launchConcurrency(cfg)`.
  - `launch.ts` and `launch-record.ts` accept safe integers `1..16`, reject invalid values, and preserve the exact 5 keys and hash differentiation.
  - `command.ts` passes `launchConcurrency(cfg)` into `buildLaunchCall`.
  - `modules/pi-sdlc.nix` renders `version = 4`, defaults `{ local = 1; cloud = 3; }`, wires pew `concurrency = local + cloud`, and enforces `local + cloud <= 16`.
  - Nix checks `module-eval`, `config-parse`, `format`, `core-purity`, `boundary`, and `typecheck` pass.

#### Task `M1.T1` (**ELEVATED** — `interface-change`)
- **id:** `M1.T1`
- **goal:** Bump `CONFIG_VERSION` to `4`, add `ConcurrencyConfig` (`local`, `cloud`, `1..16`, sum `<= 16`) and `launchConcurrency(cfg)` in `src/core/config.ts` using Red-Green TDD with `test/config.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/config.ts", "packages/pi-sdlc/test/config.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **dependsOn:** `[]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && node --test --experimental-strip-types packages/pi-sdlc/test/config.test.ts`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/config.test.ts`
- **steps:**
  1. **Red:** Update `packages/pi-sdlc/test/config.test.ts` fixtures to `version: 4` + `concurrency: { local: 1, cloud: 3 }`, add tests for `v3` rejection, `local`/`cloud` bounds (`0`, `17`, float), `local + cloud > 16` rejection, unknown/missing keys, and `launchConcurrency(cfg) === 4`; run `checkCounterexample` and confirm failure.
  2. **Green:** Update `packages/pi-sdlc/src/core/config.ts` per `spec.md §2.1`. (If Pre-Flight Check #4 found a shared v3 config helper in `test/support/`, amend/split a fixture task right after `M1.T1` so `checks.typecheck` stays green.)
  3. Run `check`; expect exit `0`.

#### Task `M1.T2` (**ELEVATED** — `interface-change`)
- **id:** `M1.T2`
- **goal:** Relax `LaunchCall.concurrency` to validated `1..16` in `packages/pi-sdlc/src/core/launch.ts` using Red-Green TDD with `packages/pi-sdlc/test/precheck-launch.test.ts`.
- **files:** `["packages/pi-sdlc/src/core/launch.ts", "packages/pi-sdlc/test/precheck-launch.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/phase-slices.ts"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 45, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && node --test --experimental-strip-types packages/pi-sdlc/test/precheck-launch.test.ts`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/precheck-launch.test.ts`
- **steps:**
  1. **Red:** Add tests in `packages/pi-sdlc/test/precheck-launch.test.ts` for valid `concurrency` (`1`, `4`, `16`), rejection of `0`/`-1`/`1.5`/`17`, keeping exact 5-key check and `concurrency: 1` vs `2` differentiation; run `checkCounterexample` and confirm failure.
  2. **Green:** Update `LaunchCall` and `buildLaunchCall` in `packages/pi-sdlc/src/core/launch.ts` per `spec.md §2.2` (default `1` if omitted).
  3. Run `check`; expect exit `0`.

#### Task `M1.T3` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M1.T3`
- **goal:** Relax `concurrency` validation in `packages/pi-sdlc/src/adapter/launch-record.ts` to safe integers `1..16` using Red-Green TDD with `packages/pi-sdlc/test/launch-record.test.ts`.
- **files:** `["packages/pi-sdlc/src/adapter/launch-record.ts", "packages/pi-sdlc/test/launch-record.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/**", "packages/pi-sdlc/src/adapter/guards.ts"]`
- **dependsOn:** `["M1.T2"]`
- **estimate:** `{ lines: 35, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/launch-record.test.ts && nix build .#checks.x86_64-linux.boundary`
- **checkCounterexample:** `node --test --experimental-strip-types packages/pi-sdlc/test/launch-record.test.ts`
- **steps:**
  1. **Red:** Update `packages/pi-sdlc/test/launch-record.test.ts` to expect `1`, `4`, `16` accepted and `0`, `-1`, `1.5`, `17`, `"2"` rejected; run `checkCounterexample` and confirm failure.
  2. **Green:** Update `packages/pi-sdlc/src/adapter/launch-record.ts` (`call.concurrency` safe-int `1..16` check, keeping `CALL_KEYS` unchanged).
  3. Run `check`; expect exit `0`.

#### Task `M1.T4` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M1.T4`
- **goal:** Wire `launchConcurrency(cfg)` into `buildLaunchCall` in `packages/pi-sdlc/src/adapter/command.ts` (and its test if Pre-Flight Check #2 identified one).
- **files:** `["packages/pi-sdlc/src/adapter/command.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/**"]`
- **dependsOn:** `["M1.T3"]`
- **estimate:** `{ lines: 20, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Import `launchConcurrency` from `../core/config.ts` in `packages/pi-sdlc/src/adapter/command.ts` and pass `launchConcurrency(cfg)` to `buildLaunchCall`.
  2. If Pre-Flight Check #2 found a `command` test file, include it in `files[]` before `plan_request` and assert the passed concurrency equals `local + cloud`.
  3. Run `check`; expect exit `0`.

#### Task `M1.T5` (**ELEVATED** — Nix module & checks)
- **id:** `M1.T5`
- **goal:** Update `modules/pi-sdlc.nix` (`version = 4`, `concurrency.{local, cloud}`, `<=16` assertion, pew `concurrency`) and `checks/module-render.nix`, format with `alejandra`, and pass Nix module checks.
- **files:** `["modules/pi-sdlc.nix", "checks/module-render.nix"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**", "flake.lock"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 55, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.module-eval .#checks.x86_64-linux.config-parse .#checks.x86_64-linux.format`
- **steps:**
  1. In `modules/pi-sdlc.nix`: set `version = 4`, add `workflows.hybrid.concurrency.{local, cloud}` (`ints.between 1 16`, defaults `1` and `3`), assert `local + cloud <= 16`, include `concurrency` in `configDocument`, and wire pew `concurrency = hybrid.concurrency.local + hybrid.concurrency.cloud`.
  2. In `checks/module-render.nix`: update default assertions (`version = 4`, pew `concurrency = 4`), add override test (`local = 2, cloud = 4` -> `6`), and add `local + cloud > 16` assertion test.
  3. Run `alejandra modules/pi-sdlc.nix checks/module-render.nix` and then `check`; expect exit `0`.

---

### Milestone `M2`: Dual-Lane Semaphore & Interpreter Wiring

- **id:** `M2`
- **goal:** Implement independent `local` (SLTF + ASCII tie-break) and `cloud` (FIFO) semaphores in `src/adapter/lanes.ts` with tests, add `AgentEffect.priority?`, and wire dual-lane routing into `src/adapter/interpreter.ts`.
- **branch:** `task`
- **dependsOn:** `["M1"]`
- **acceptance:**
  - `lanes.ts` isolates `local` (SLTF + ASCII tie-break) and `cloud` (FIFO) lanes, releases slots in `finally`, and cleans up `AbortSignal` listeners.
  - `test/lanes.test.ts` passes all lane-isolation, ordering, error-release, abort, and invalid-limit assertions.
  - `types.ts` adds optional `priority?: number` to `AgentEffect`; `interpreter.ts` routes `agent` through `LaneScheduler` via `routing.ts` while keeping `shell` unthrottled.
  - Nix checks `typecheck`, `boundary`, and `core-purity` pass on every branch.

#### Task `M2.T1` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M2.T1`
- **goal:** Create `packages/pi-sdlc/src/adapter/lanes.ts` implementing `createLaneScheduler` with independent `local` (SLTF + ASCII tie-break) and `cloud` (FIFO) semaphores, `finally` release, and `AbortSignal` cleanup.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/adapter/lanes.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/core/**"]`
- **dependsOn:** `["M1.T1"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Create `packages/pi-sdlc/src/adapter/lanes.ts` implementing `LaneKind`, `LaneAcquireOptions`, `LaneStats`, `LaneScheduler`, and `createLaneScheduler(limits)` per `spec.md §2.4` and `§3.1`.
  2. Validate `1..16` and `local + cloud <= 16` (`RangeError` on invalid limits), ASCII `<` / `>` tie-breaking on `local`, FIFO on `cloud`, `finally` slot release, and clean `AbortSignal` listener teardown.
  3. Run `check`; expect exit `0`.

#### Task `M2.T2`
- **id:** `M2.T2`
- **goal:** Create `packages/pi-sdlc/test/lanes.test.ts` verifying local/cloud non-interference, SLTF + ASCII tie-breaking on `local`, FIFO on `cloud`, error slot release, abort cleanup, and invalid limit rejection.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/lanes.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M2.T1"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/lanes.test.ts && nix build .#checks.x86_64-linux.typecheck`
- **steps:**
  1. Test invalid limits (`0`, `17`, `1.5`, `local + cloud = 17`) throw `RangeError`.
  2. Test saturated `local` (`limit: 1`) never blocks 3 concurrent `cloud` calls; verify `stats()`.
  3. Test `local` SLTF ordering `[300, 50, 50, undefined]` with keys `["d", "b", "a", "c"]` dispatches `a -> b -> d -> c`, while `cloud` dispatches FIFO regardless of `priority`.
  4. Test rejected `fn()` releases slot, pre-aborted signal rejects without touching queue, and mid-queue abort removes waiter cleanly without leaking a slot.
  5. Run `check`; expect exit `0`.

#### Task `M2.T3` (**ELEVATED** — `interface-change`, `concurrency_unsafe_ffi`)
- **id:** `M2.T3`
- **goal:** Add optional `priority?: number` to `AgentEffect` in `src/core/types.ts` and wire `LaneScheduler` into `agent` dispatch via `src/core/routing.ts` in `src/adapter/interpreter.ts`, keeping `shell` unthrottled.
- **files:** `["packages/pi-sdlc/src/core/types.ts", "packages/pi-sdlc/src/adapter/interpreter.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/state.ts", "packages/pi-sdlc/src/core/schemas.ts", "packages/pi-sdlc/src/adapter/workflow.ts"]`
- **dependsOn:** `["M2.T2"]`
- **estimate:** `{ lines: 50, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Add `readonly priority?: number;` to `AgentEffect` in `packages/pi-sdlc/src/core/types.ts`.
  2. In `packages/pi-sdlc/src/adapter/interpreter.ts`, accept optional `lanes?: LaneScheduler` (defaulting to `createLaneScheduler(cfg.workflows.hybrid.concurrency)`), route `agent` via `aliasIsLocal`/`isLocal` (confirmed in Pre-Flight Check #4) through `lanes.run(...)`, and leave `shell` unthrottled.
  3. Run `check`; expect exit `0`.

---

### Milestone `M3`: Parallel Wave Runner, Workflow Integration & Full Verification

- **id:** `M3`
- **goal:** Define `Wave*` contracts in `types.ts`, implement `executeWave` with branch firewall in `wave-runner.ts`, wire `"runWave"` into `Effect`/`interpreter.ts`/`workflow.ts`, and verify with fake-`pew` tests and all Nix checks.
- **branch:** `task`
- **dependsOn:** `["M2"]`
- **acceptance:**
  - `types.ts` exports `WAVE_ALLOWED_EFFECT_KINDS`, `WaveAllowedEffect`, `Wave*`, `RunWaveEffect`, adds `"runWave"` to `EFFECT_KINDS`/`Effect`, and updates `effectKind()`.
  - `wave-runner.ts` validates inputs, dispatches via `ctx.parallel` + `ctx.withWorktree`, enforces the firewall, and catches non-abort throws into `WaveBranchOutcome`.
  - `workflow.ts` creates one run-scoped `LaneScheduler`, dispatches `runWave` outside worktree scope, and merges `opened` worktrees in ASCII `branch.id` order.
  - `test/wave-runner.test.ts` and `test/workflow.test.ts` pass all firewall, sibling-preservation, out-of-order replay, abort, and dual-lane overlap tests.
  - Full Nix package build and all 8 Nix checks (`typecheck`, `core-purity`, `boundary`, `config-parse`, `module-eval`, `format`, `pew-validation`, `surfaces-manifest`) pass.

#### Task `M3.T1` (**ELEVATED** — `interface-change`)
- **id:** `M3.T1`
- **goal:** Export `WAVE_ALLOWED_EFFECT_KINDS`, `WaveAllowedEffect`, `WaveJson*`, `WaveWorktreeInfo`, `WaveBranch*`, `RunWaveEffect`, and `WaveRunResult` in `packages/pi-sdlc/src/core/types.ts` (union wiring in `M3.T3`).
- **files:** `["packages/pi-sdlc/src/core/types.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/adapter/**", "packages/pi-sdlc/src/core/state.ts", "packages/pi-sdlc/src/core/schemas.ts"]`
- **dependsOn:** `["M2.T3"]`
- **estimate:** `{ lines: 45, kind: "code" }`
- **check:** `/nix/store/xm4sv20sldkpa3lxyzxml7kwcs2bmq2h-pi-sdlc-check-deps-0/node_modules/typescript/bin/tsc -p packages/pi-sdlc/tsconfig.core.json && nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Export `WAVE_ALLOWED_EFFECT_KINDS`, `WaveAllowedEffectKind`, `WaveAllowedEffect`, `WaveJsonPrimitive`, `WaveJsonValue`, `WaveWorktreeInfo`, `WaveBranchFinish`, `WaveBranchStep`, `WaveBranchSpec`, `RunWaveEffect`, `WaveBranchOutcome`, and `WaveRunResult` in `packages/pi-sdlc/src/core/types.ts` per `spec.md §2.3` (do not add `RunWaveEffect` to `EFFECT_KINDS`/`Effect` until `M3.T3`).
  2. Run `check`; expect exit `0`.

#### Task `M3.T2` (**ELEVATED** — `concurrency_unsafe_ffi`)
- **id:** `M3.T2`
- **goal:** Create `packages/pi-sdlc/src/adapter/wave-runner.ts` implementing `executeWave` over `ctx.parallel(...)` + `ctx.withWorktree(...)` with fail-closed branch firewall and error containment.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/src/adapter/wave-runner.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/core/**", "packages/pi-sdlc/src/adapter/guards.ts"]`
- **dependsOn:** `["M3.T1"]`
- **estimate:** `{ lines: 60, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **steps:**
  1. Create `packages/pi-sdlc/src/adapter/wave-runner.ts` implementing `executeWave` per `spec.md §3.3`: pre-validate `waveIndex`, non-empty `branches`, non-blank unique `id` and `worktree`.
  2. Sort branches by ASCII `id`, dispatch via `ctx.parallel("wave-" + String(e.waveIndex), tasks)` (zero `Promise.all`/`.map` agent fan-out), enforce the `WAVE_ALLOWED_EFFECT_KINDS` + `session === null` + `worktree === branch.worktree` firewall, forward `branch.priority` when `agent.priority === undefined`, enforce `openWorktree`/path-match/branch-prefix guards inside one `ctx.withWorktree`, catch non-abort throws into `BRANCH_THROWN`, and merge `opened` refs in ASCII `id` order.
  3. Run `check`; expect exit `0`.

#### Task `M3.T3` (**ELEVATED** — `interface-change`, `concurrency_unsafe_ffi`, atomic exhaustive-union 3-file commit)
- **id:** `M3.T3`
- **goal:** Add `"runWave"` to `EFFECT_KINDS`/`Effect`/`effectKind()` in `types.ts`, refuse `runWave` in `interpreter.ts`, and wire run-scoped `LaneScheduler` + `executeWave` into `workflow.ts`.
- **files:** `["packages/pi-sdlc/src/core/types.ts", "packages/pi-sdlc/src/adapter/interpreter.ts", "packages/pi-sdlc/src/adapter/workflow.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/core/phase-slices.ts", "packages/pi-sdlc/src/core/phase-finalize.ts"]`
- **dependsOn:** `["M3.T2"]`
- **estimate:** `{ lines: 45, kind: "code" }`
- **check:** `nix build .#checks.x86_64-linux.typecheck .#checks.x86_64-linux.pew-validation .#checks.x86_64-linux.boundary .#checks.x86_64-linux.core-purity`
- **steps:**
  1. In `packages/pi-sdlc/src/core/types.ts`: append `"runWave"` to `EFFECT_KINDS`, add `RunWaveEffect` to `Effect`, and handle `"runWave"` in `effectKind()`.
  2. In `packages/pi-sdlc/src/adapter/interpreter.ts`: handle `e.kind === "runWave"` by returning `refused("runWave is answered by the run loop, not the interpreter")`.
  3. In `packages/pi-sdlc/src/adapter/workflow.ts`: create `lanes = createLaneScheduler(cfg.workflows.hybrid.concurrency)` once per run, pass into `makeInterpreter`, classify `"runWave"` as `null` in `placement(e)`, and intercept it in `runLoop` via `executeWave(...)`.
  4. Run `check`; expect exit `0`.

#### Task `M3.T4`
- **id:** `M3.T4`
- **goal:** Create `packages/pi-sdlc/test/wave-runner.test.ts` testing fake-`pew` parallel execution, branch firewall rejections, sibling preservation, abort propagation, out-of-order sorting, and dual-lane + shell overlap.
- **files:** `[]`
- **create:** `["packages/pi-sdlc/test/wave-runner.test.ts"]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M3.T3"]`
- **estimate:** `{ lines: 65, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/wave-runner.test.ts`
- **steps:**
  1. Test `INVALID_WAVE` pre-checks (`waveIndex: -1`, empty `branches`, duplicate `id`, duplicate `worktree`, blank `id`).
  2. Test branch firewall blocks `session !== null`, `checkpoint`, `usage`, `phase`, nested `runWave`, foreign `worktree`, and missing `openWorktree` while siblings succeed.
  3. Test non-abort throw becomes `BRANCH_THROWN` preserving siblings, while `ctx.run.signal.aborted` rethrows; test `paused` branch + `completed` sibling; test out-of-order completion yields ASCII-sorted `WaveRunResult.outcomes`, merges `opened`, and enforces `WORKTREE_PATH_MISMATCH`.
  4. Test simultaneous `local` + `cloud` agent overlap and unthrottled `shell` execution through `makeInterpreter` + `executeWave`.
  5. Run `check`; expect exit `0`.

#### Task `M3.T5`
- **id:** `M3.T5`
- **goal:** Add end-to-end `runLoop` + `runWave` + worktree re-entry test in `packages/pi-sdlc/test/workflow.test.ts` and verify the full Nix package build and all 8 Nix checks.
- **files:** `["packages/pi-sdlc/test/workflow.test.ts"]`
- **create:** `[]`
- **forbidden:** `["packages/pi-sdlc/src/**"]`
- **dependsOn:** `["M3.T4", "M1.T4", "M1.T5"]`
- **estimate:** `{ lines: 35, kind: "code" }`
- **check:** `node --test --experimental-strip-types packages/pi-sdlc/test/workflow.test.ts && nix build .#packages.x86_64-linux.pi-sdlc`
- **steps:**
  1. Add an end-to-end `runLoop` test in `packages/pi-sdlc/test/workflow.test.ts` dispatching `runWave` followed by a top-level `withWorktree` re-entry on one of the wave-opened worktrees.
  2. Run `check` and `nix build .#checks.x86_64-linux.{typecheck,core-purity,boundary,config-parse,module-eval,format,pew-validation,surfaces-manifest}`; expect exit `0`.

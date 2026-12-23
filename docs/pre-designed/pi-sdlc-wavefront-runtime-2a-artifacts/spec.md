# Specification — `pi-sdlc` Package 2A: Config `v4`, Launch Gate & Dual-Lane Parallel Runtime

## 1. Purpose & Scope

Extend `packages/pi-sdlc` (`v0.3.0`) and `modules/pi-sdlc.nix` with the configuration, launch-gate, dual-lane scheduling, and `pew.parallel(...)` wave-execution substrate required for Package 2B's wavefront slice runner:

1. **Config `v4` & Nix Module:** Bump `CONFIG_VERSION` from `3` to `4`, add required `workflows.hybrid.concurrency: { local, cloud }` (`1..16` each, `local + cloud <= 16`; Nix HM defaults `{ local: 1, cloud: 3 }`), and wire `pew`'s run-level `concurrency` option to `local + cloud`.
2. **Launch Gate Lifting:** Relax the hardcoded `concurrency: 1` guard in `src/core/launch.ts` and `src/adapter/launch-record.ts` to validate any safe integer in `1..16`, passing `launchConcurrency(cfg)` from `src/adapter/command.ts`.
3. **Dual-Lane Scheduler:** Add an independent two-lane semaphore (`local` vs. `cloud`) in `src/adapter/lanes.ts` wired into `src/adapter/interpreter.ts` via `src/core/routing.ts` (`aliasIsLocal` / `isLocal`). `local` uses Shortest-Local-Time-First (SLTF) ordering with deterministic ASCII tie-breaking; `cloud` uses FIFO; `shell` remains unthrottled.
4. **Parallel Wave Effect & Runner:** Add `"runWave"` to `EFFECT_KINDS` (`src/core/types.ts`) and execute waves via `ctx.parallel("wave-" + waveIndex, ...)` + `ctx.withWorktree(...)` (`src/adapter/wave-runner.ts`, `src/adapter/workflow.ts`) with a fail-closed branch firewall and sibling-preserving JSON outcomes.

### Non-Goals (Deferred to Package 2B or Excluded)

- Refactoring `src/core/phase-slices.ts` or `src/core/phase-finalize.ts` to pack waves, emit `runWave`, run the serial-in-wave deterministic merge queue, populate real `CheckRecord`s, or raise `RESULT_MAX_BYTES` (all Package 2B; serial execution remains untouched and green in 2A).
- Adding `sccache` or language-specific worktree build-cache wrappers (host/worktree-setup concern; `sccache` is not installed on the target host).
- Any `@piewf/herdr` integration (inert and sandbox-blocked under `bwrap` + `nono`).
- Any `task-router` runtime coupling inside `pi-sdlc` workflows (`pi-sdlc` executes strictly on `pi-extensible-workflows` 6.4.0).

### Anti-Goals (Must Never Occur)

- Any Node.js built-in or `src/adapter/` import inside `packages/pi-sdlc/src/core/` (must pass Nix `core-purity`, `boundary`, and `tsc -p packages/pi-sdlc/tsconfig.core.json` with `types: []`).
- Non-erasable TypeScript syntax (`enum`, parameter properties, `namespace`) or omitted `.ts` extensions on relative imports (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`).
- Using `Promise.all` or `.map` for concurrent `agent` calls (statically rejected by `pew` 6.4.0 with `INVALID_METADATA`; must use `ctx.parallel(...)`).
- Allowing an uncaught branch exception inside `ctx.parallel(...)` to abort and drop sibling branches' verified commits or worktree references.
- Allowing persistent handles (`session !== null`, e.g. `guardian`), `checkpoint`, `usage`, `phase`, nested `runWave`, or foreign worktree access inside a `runWave` branch (forbidden by `pew` 6.4.0 replay semantics).
- Slot leaks on rejected/timed-out agent calls, listener leaks on `AbortSignal`, or cross-lane starvation (`local + cloud > 16`).

---

## 2. Public Types & Contracts

### 2.1 Config `v4` (`packages/pi-sdlc/src/core/config.ts`)

- `export const CONFIG_VERSION = 4;` (replaces `3`).
- `export const MAX_CONCURRENCY = 16;` (matches `pew` 6.4.0 upper bound).
- New interface:

```ts
export interface ConcurrencyConfig {
  readonly local: number;
  readonly cloud: number;
}
```

- Extend `HybridConfig` with `readonly concurrency: ConcurrencyConfig;`.
- Update `SdlcConfig.version` literal type from `3` to `4`.
- Validation rules in `parseConfig`:
  - Any `version !== 4` (including `1`, `2`, `3`) fails closed with the existing re-render message updated for `v4`.
  - `workflows.hybrid` requires `"concurrency"` under `strict()` (rejects missing or unknown keys).
  - `workflows.hybrid.concurrency` validated under `strict()` with exact keys `["local", "cloud"]`.
  - `local` and `cloud` must each be safe integers in `[1, 16]`.
  - Cross-field invariant: `local + cloud <= MAX_CONCURRENCY` (`16`); exceeding `16` fails with an error naming `workflows.hybrid.concurrency` and `16`.
- Export pure helper:

```ts
export function launchConcurrency(cfg: SdlcConfig): number {
  return cfg.workflows.hybrid.concurrency.local + cfg.workflows.hybrid.concurrency.cloud;
}
```

### 2.2 Launch Gate (`packages/pi-sdlc/src/core/launch.ts` & `packages/pi-sdlc/src/adapter/launch-record.ts`)

- `LaunchCall.concurrency` type widens from literal `1` to `number`.
- `buildLaunchCall`: accepts `concurrency` (default `1` if optional; validated as safe integer in `[1, 16]`, throwing `RangeError` if out of bounds) while preserving the exact 5 keys `{ name, script, args, foreground, concurrency }`.
- `src/adapter/launch-record.ts`: `CALL_KEYS` remains the exact 5 keys; replace `call.concurrency !== 1` with `!Number.isSafeInteger(call.concurrency) || call.concurrency < 1 || call.concurrency > 16`.
- `src/adapter/command.ts`: passes `launchConcurrency(cfg)` into `buildLaunchCall`.

### 2.3 Pure Wave Effect & Agent Priority (`packages/pi-sdlc/src/core/types.ts`)

- Add `"runWave"` to `EFFECT_KINDS` (8 -> 9 entries) and update `effectKind()`'s exhaustive switch (`satisfies never`).
- Add optional `readonly priority?: number;` to `AgentEffect` (lower finite numbers schedule earlier on the `local` lane; ignored on `cloud`).
- Export pure JSON-safe wave types (zero `pew` or Node imports in `src/core/`; mutable array/object shapes on `WaveJsonValue` ensure direct assignability to `pew`'s `JsonValue` without casts):

```ts
export const WAVE_ALLOWED_EFFECT_KINDS = [
  "openWorktree",
  "agent",
  "shell",
  "evidence",
  "writeFiles",
] as const;
export type WaveAllowedEffectKind = (typeof WAVE_ALLOWED_EFFECT_KINDS)[number];
export type WaveAllowedEffect = Extract<Effect, { readonly kind: WaveAllowedEffectKind }>;

export type WaveJsonPrimitive = string | number | boolean | null;
export type WaveJsonValue =
  | WaveJsonPrimitive
  | WaveJsonValue[]
  | { [key: string]: WaveJsonValue };

export interface WaveWorktreeInfo {
  id: string;
  name: string;
  path: string;
  branch: string;
}

export type WaveBranchFinish =
  | { status: "completed"; payload: WaveJsonValue }
  | { status: "paused"; reason: string; payload: WaveJsonValue }
  | { status: "failed"; code: string; message: string; payload: WaveJsonValue };

export type WaveBranchStep<S = unknown> =
  | { readonly done: false; readonly state: S; readonly effect: Effect }
  | { readonly done: true; readonly outcome: WaveBranchFinish };

export interface WaveBranchSpec<S = unknown> {
  readonly id: string;
  readonly worktree: string;
  readonly priority?: number;
  readonly start: () => WaveBranchStep<S>;
  readonly advance: (state: S, result: EffectResult) => WaveBranchStep<S>;
}

export interface RunWaveEffect {
  readonly kind: "runWave";
  readonly waveIndex: number;
  readonly branches: readonly WaveBranchSpec[];
}

export type WaveBranchOutcome =
  | { id: string; status: "completed"; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null }
  | { id: string; status: "paused"; reason: string; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null }
  | { id: string; status: "failed"; code: string; message: string; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null };

export interface WaveRunResult {
  readonly waveIndex: number;
  readonly outcomes: readonly WaveBranchOutcome[];
}
```

- Add `RunWaveEffect` to the `Effect` union.

### 2.4 Dual-Lane Scheduler (`packages/pi-sdlc/src/adapter/lanes.ts`)

```ts
export type LaneKind = "local" | "cloud";

export interface LaneAcquireOptions {
  readonly lane: LaneKind;
  readonly key: string;
  readonly priority?: number;
  readonly signal?: AbortSignal;
}

export interface LaneStats {
  readonly active: number;
  readonly queued: number;
  readonly limit: number;
}

export interface LaneScheduler {
  run<T>(opts: LaneAcquireOptions, fn: () => Promise<T>): Promise<T>;
  stats(): { readonly local: LaneStats; readonly cloud: LaneStats };
}

export function createLaneScheduler(limits: ConcurrencyConfig): LaneScheduler;
```

---

## 3. Behavioral Contracts

### 3.1 Dual-Lane Scheduling (`packages/pi-sdlc/src/adapter/lanes.ts`)

1. **Construction:** Validates `local` and `cloud` are safe integers in `[1, 16]` and `local + cloud <= 16`; throws `RangeError` otherwise.
2. **Lane Isolation:** `local` and `cloud` maintain separate `active`, `limit`, and `queue` state. Acquiring or saturating one lane never blocks or delays the other.
3. **Dispatch Order:**
   - If `active < limit`, increment `active` immediately and run `fn()`.
   - Otherwise enqueue `{ key, priority, seq, resolve, reject, cleanup }`.
   - On slot release (`finally`):
     - **`local` lane (SLTF):** Pick the queued entry with smallest normalized priority (`typeof p === "number" && Number.isFinite(p) ? p : Number.POSITIVE_INFINITY`), tie-broken by ascending ASCII `key` (`a < b ? -1 : a > b ? 1 : 0`; never `localeCompare`), then ascending monotonic `seq`.
     - **`cloud` lane (FIFO):** Pick the queued entry with smallest `seq`.
4. **Guaranteed Slot Release & Abort Handling:**
   - `run()` always releases its slot in `finally`, whether `fn()` resolves or rejects.
   - If `opts.signal?.aborted` is true before acquisition, reject immediately with `opts.signal.reason ?? new Error("aborted")` without touching `active` or `queue`.
   - While queued, an `"abort"` listener removes the waiter from `queue`, rejects its promise, and never consumes a slot; on slot grant, the listener is removed via `removeEventListener` (in-flight cancellation is delegated to `fn()`).

### 3.2 Interpreter Lane Wiring (`packages/pi-sdlc/src/adapter/interpreter.ts`)

1. `makeInterpreter` accepts an optional `LaneScheduler` (defaulting to `createLaneScheduler(cfg.workflows.hybrid.concurrency)` so existing callers/tests keep working unchanged).
2. On `e.kind === "agent"`:
   - Classify lane via `src/core/routing.ts` (`aliasIsLocal(cfg, alias)` if `AgentEffect` carries an alias, or `isLocal(cfg, ref)` if physical — matching `interpreter.ts`'s existing model resolution verified in Pre-Flight Check #4) -> `"local"` or `"cloud"`.
   - Wrap `ctx.agent(...)` / `handle.send(...)` in `lanes.run({ lane, key: e.worktree ?? e.session ?? e.step, priority: e.priority, signal: ctx.run.signal }, () => ...)`.
3. On `e.kind === "shell"`: **never** acquire either lane (remains unthrottled, matching `pew` 6.4.0).
4. On `e.kind === "runWave"`: return `refused("runWave is answered by the run loop, not the interpreter")` (matching `openWorktree`).

### 3.3 Parallel Wave Runner & Branch Firewall (`packages/pi-sdlc/src/adapter/wave-runner.ts` & `workflow.ts`)

1. **Pre-Dispatch Validation (before calling `ctx.parallel`):**
   - Return `{ ok: false, code: "INVALID_WAVE", message }` without calling `ctx.parallel` if:
     - `!Number.isSafeInteger(e.waveIndex) || e.waveIndex < 0`
     - `e.branches.length === 0`
     - Any branch has a blank `id` or blank `worktree`
     - Duplicate `branch.id` across `e.branches`
     - Duplicate `branch.worktree` across `e.branches`
2. **Deterministic `ctx.parallel` Dispatch:**
   - Sort `branches` by ascending ASCII `branch.id`.
   - Build `tasks: Record<string, () => Promise<WaveBranchOutcome>>` in that sorted order and call `ctx.parallel("wave-" + String(e.waveIndex), tasks)`. Never use `Promise.all` or `.map` over agent calls.
3. **Fail-Closed Branch Firewall (checked against `WAVE_ALLOWED_EFFECT_KINDS` before executing each branch effect):**
   - Allowed kinds ONLY: `"openWorktree"`, `"agent"`, `"shell"`, `"evidence"`, `"writeFiles"`.
   - Rejected immediately with `status: "failed", code: "INVALID_WAVE_EFFECT"` (without calling `interpreter` or `ctx`):
     - Any effect kind outside `WAVE_ALLOWED_EFFECT_KINDS` (`"checkpoint"`, `"usage"`, `"phase"`, `"runWave"`).
     - `"agent"` with `effect.session !== null` (forbids persistent handles such as `guardian` inside parallel/worktree scope).
     - `"agent"`, `"shell"`, or `"writeFiles"` whose `effect.worktree !== branch.worktree`.
     - `"openWorktree"` whose worktree name does not equal `branch.worktree`.
   - Default `priority`: if an `"agent"` effect inside a branch has `priority === undefined` and `branch.priority !== undefined`, pass `{ ...effect, priority: branch.priority }` to `interpreter`.
4. **Worktree Lifecycle Inside a Branch:**
   - Scope-neutral `"evidence"` effects before worktree entry run directly via `interpreter`.
   - If `branch.worktree` is NOT already in the pre-wave `opened` map, the first worktree-scoped effect MUST be `"openWorktree"` for `branch.worktree`; otherwise fail closed with `code: "WORKTREE_NOT_OPENED"`.
   - If `branch.worktree` IS already in pre-wave `opened`, both skipping `"openWorktree"` and re-emitting `"openWorktree"` for `branch.worktree` are allowed, and both enforce `ref.path === existing.path` (`code: "WORKTREE_PATH_MISMATCH"` on mismatch).
   - Enter `ctx.withWorktree(branch.worktree, async (ref) => { ... })` **once** per branch:
     - Enforce the same `PEW_BRANCH_ROOT` branch-prefix guard as `workflow.ts`'s top-level `openAnswer`.
     - Answer `"openWorktree"` (including any redundant `"openWorktree"` for `branch.worktree` while already inside the callback, without nesting `ctx.withWorktree`) with `{ ok: true, value: worktreeInfo }` and drain subsequent branch steps (`advance(state, result)`) inside that single callback until `step.done === true` or a firewall/error halts the branch.
5. **Sibling-Preserving Error Containment & Deterministic Merge:**
   - Wrap each branch callback in `try / catch`:
     - If `ctx.run.signal?.aborted` is true, rethrow so workflow abort propagates cleanly.
     - Otherwise return `{ id: branch.id, status: "failed", code: "BRANCH_THROWN", message, payload: null, worktree: localWorktree }` so `pew`'s `hostParallel` never drops sibling outcomes.
   - After `ctx.parallel(...)` settles, iterate `sortedBranches` in ascending ASCII `branch.id` order:
     - Merge each non-null `outcome.worktree` into `workflow.ts`'s `opened` map (preserving path-consistency checks).
     - Assemble `WaveRunResult = { waveIndex: e.waveIndex, outcomes: sortedOutcomes }` and return `{ ok: true, value: waveRunResult }` to the machine.
6. **`workflow.ts` Wiring:**
   - Construct one run-scoped `LaneScheduler = createLaneScheduler(cfg.workflows.hybrid.concurrency)` and pass it into `makeInterpreter`.
   - Classify `e.kind === "runWave"` as `null` (outside worktree scope) in `placement(e)` and dispatch it to `executeWave(...)` in `runLoop`.

### 3.4 Home Manager Nix Module (`modules/pi-sdlc.nix` & `checks/`)

- Bump rendered config `version = 4`.
- Add options under `programs.piSdlc.workflows.hybrid.concurrency`:
  - `local`: `lib.types.ints.between 1 16`, default `1`.
  - `cloud`: `lib.types.ints.between 1 16`, default `3`.
- Add module `assertions` guard: `hybrid.concurrency.local + hybrid.concurrency.cloud <= 16` with an explicit failure message.
- Include `concurrency` in `configDocument`'s `workflows.hybrid` attribute set.
- Wire `pew`'s rendered `concurrency` setting (`modules/pi-sdlc.nix:740`) to `hybrid.concurrency.local + hybrid.concurrency.cloud` (default `4`).
- Format modified `.nix` files with `alejandra`.

---

## 4. Edge-Case & Verification Matrix

| Failure Mode / Edge Case | Required Behavior | Verification Test |
| :--- | :--- | :--- |
| Config `v1`, `v2`, `v3`, missing `concurrency`, unknown key, `local: 0`, `cloud: 17`, `local + cloud = 17` | `parseConfig` fails closed with clear path/re-render message; `v4` with `{ local: 1, cloud: 3 }` passes and `launchConcurrency(cfg) === 4` | `test/config.test.ts` |
| Launch call `concurrency` bounds (`0`, `-1`, `1.5`, `17`, `"2"`) vs valid (`1`, `4`, `16`) | `buildLaunchCall` & `launch-record.ts` accept `1..16`, reject invalid values, keep exact 5 keys, and `concurrency: 1` vs `2` still differ | `test/precheck-launch.test.ts`, `test/launch-record.test.ts` |
| Nix HM default vs override vs `local + cloud > 16` | Default renders `version = 4`, `{ local = 1; cloud = 3; }`, pew `concurrency = 4`; override `{ local = 2; cloud = 4; }` renders pew `concurrency = 6`; `local = 10, cloud = 7` triggers assertion; `config-parse` parses rendered JSON | `checks/module-render.nix`, `checks/config-parse.nix`, `checks/module-eval` |
| Saturated `local` lane (`limit: 1`) vs concurrent `cloud` calls (`limit: 3`) | All 3 `cloud` calls run concurrently while `local` calls queue; zero cross-lane blocking | `test/lanes.test.ts` |
| `local` lane SLTF ordering + ASCII tie-break + `undefined` priority | Queued priorities `[300, 50, 50, undefined]` with keys `["d", "b", "a", "c"]` dispatch strictly in order `a (50) -> b (50) -> d (300) -> c (Infinity)` | `test/lanes.test.ts` |
| `cloud` lane FIFO ordering | Queued calls with varying `priority` dispatch strictly in arrival order | `test/lanes.test.ts` |
| Slot release on rejection & queued `AbortSignal` cancellation | Rejected `fn()` releases slot for next waiter; aborted queued waiter rejects cleanly without consuming a slot or leaking listeners | `test/lanes.test.ts` |
| `interpreter` routes `local` vs `cloud` agents and leaves `shell` unthrottled | `shell` executes immediately while both `local` and `cloud` lanes are saturated; `runWave` returns `refused` | `test/wave-runner.test.ts` |
| `runWave` pre-validation (`waveIndex < 0`, empty `branches`, duplicate `id`, duplicate `worktree`, blank `id`/`worktree`) | Returns `{ ok: false, code: "INVALID_WAVE" }` without calling `ctx.parallel` | `test/wave-runner.test.ts` |
| `runWave` branch firewall (`session !== null`, `checkpoint`, `usage`, `phase`, nested `runWave`, foreign `worktree`, missing `openWorktree`) | Fails only offending branch with `INVALID_WAVE_EFFECT` (or `WORKTREE_NOT_OPENED`) without invoking `ctx`; siblings complete normally | `test/wave-runner.test.ts` |
| Branch throws uncaught exception vs `ctx.run.signal.aborted` | Non-abort throw becomes `{ status: "failed", code: "BRANCH_THROWN" }` preserving siblings; aborted signal rethrows | `test/wave-runner.test.ts` |
| Out-of-order completion, `paused` branch, & `opened` worktree re-entry | Branch `"b"` finishes before `"a"`; `WaveRunResult.outcomes` is ordered `["a", "b"]`; `paused` branch + `completed` sibling both return; `opened` worktrees support subsequent re-entry and enforce `WORKTREE_PATH_MISMATCH` | `test/wave-runner.test.ts`, `test/workflow.test.ts` |

---

## 5. Acceptance Criteria

- **AC-1:** `packages/pi-sdlc/tsconfig.core.json` compiles with zero errors under TS 6.0.3 (`types: []`, `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`).
- **AC-2:** All existing and new unit tests pass under `node --test --experimental-strip-types` and the full Nix package build (`nix build .#packages.x86_64-linux.pi-sdlc`).
- **AC-3:** All Nix checks (`typecheck`, `core-purity`, `boundary`, `config-parse`, `module-eval`, `format`, `pew-validation`, `surfaces-manifest`) pass.
- **AC-4:** `CONFIG_VERSION = 4` enforces required `workflows.hybrid.concurrency.{local, cloud}` (`1..16`, `local + cloud <= 16`), refuses `v1`–`v3`, and `modules/pi-sdlc.nix` renders valid v4 JSON + `pew` `concurrency = local + cloud`.
- **AC-5:** `launch.ts`, `launch-record.ts`, and `command.ts` accept validated `concurrency` in `1..16` and launch with `launchConcurrency(cfg)`.
- **AC-6:** `createLaneScheduler` isolates `local` (SLTF + ASCII tie-break) and `cloud` (FIFO) lanes with guaranteed release and abort cleanup, wired into `interpreter.ts` via `routing.ts` while `shell` stays unthrottled.
- **AC-7:** `runWave` executes parallel branches exclusively through `ctx.parallel(...)` + `ctx.withWorktree(...)`, enforces the fail-closed branch firewall, preserves sibling outcomes on non-abort branch failures, merges `opened` worktrees deterministically, and keeps existing serial runs (`phase-slices.ts`, `phase-finalize.ts`) completely unchanged.

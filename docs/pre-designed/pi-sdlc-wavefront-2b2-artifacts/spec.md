# Specification — `pi-sdlc` Package 2B-2: Wavefront Slice Machine, Merge Queue Wiring, Integration Finalization & `v0.4.0`

## 1. Purpose & Scope

Activate end-to-end wavefront parallel execution in `packages/pi-sdlc`, connecting Package 1's pure DAG/wave packer, Package 2A's dual-lane `runWave` runtime, and Package 2B-1's pure merge-queue primitives into `phase-slices.ts` and `phase-finalize.ts`, then bump `pi-sdlc` to `0.4.0`:

1. **Merge-Queue Completion (`src/core/merge-queue.ts`):** Add `checkoutBranchCmd(branch, opts?)` for the final re-attach landing step, enforce pure ES2023 UTF-8 JSON byte caps (`<= 64` B `gateId`, `<= 128` B `failureSignature`) inside `classifyMergeTreeCheck` and `classifyShellGateCheck`, and verify the full byte-identical landing & rollback sequences on real `git >= 2.56.1`.
2. **Integration Tip State (`src/core/state.ts`):** Add `IntegrationTip` (`{ worktree, commit }`) and `readonly integration: IntegrationTip | null` on `RunFacts`, fixing stale `"50 KiB"` comments (`state.ts:298`, `phase-finalize.ts:218`).
3. **Pure Wavefront & Merge-Queue State Modules (`src/core/slice-wave.ts`, `src/core/slice-merge.ts`):** Wave-scoped session naming (never reused across waves), `planWavesForRun` (`<= 1` trailing slice guard), SLTF dispatch ordering (`estImplLines`), `buildSliceWaveBranch` (`WaveBranchSpec` factory), drain-to-wave-barrier `guardian` consult + resource-filtered invalidation, serial-in-wave deterministic merge queue on `"integration"`, and `<= 2` compact `CheckRecord`s per slice.
4. **Phase Wiring (`src/core/phase-slices.ts`, `src/core/phase-finalize.ts`):** Activate adaptive wavefront execution (pre-fan-out width-1 waves stay inline with 1 real `slice_gate` `CheckRecord`; width `>= 2` and post-fan-out waves including `phase-adjust` run via `runWave` + `"integration"` merge queue) and finalize/clean up from `run.integration` when present.
5. **Release Bump (`0.3.0 -> 0.4.0`):** Update `packages/pi-sdlc/package.json` (`"version"` field only), `src/adapter/activate.ts`, `src/core/config.ts` (`OLDER_RENDERINGS` v3 message), tests, and Nix check comments.

### Non-Goals (Out of Scope for Package 2B-2)

- Changing `CONFIG_VERSION` (remains `4`), `SCHEMAS`, `RESULT_MAX_BYTES` (remains `96 KiB`), `modules/pi-sdlc.nix` options, or `src/adapter/wave-runner.ts` (already hardened in 2B-1).
- Adding wall-clock `durationMs` instrumentation to `pew` or `ShellOutput` (all `CheckRecord.durationMs` values emitted by pure core are deterministic `0` for replay safety).
- Batch-bisection merge queues (settled as serial-in-wave deterministic merge queue).
- Updating other repositories that use the module or prose docs (`README.md`, roadmap notes).

### Anti-Goals (Must Never Occur)

- Any Node.js built-in, DOM/Web API (`TextEncoder`, `Buffer`), `Date.now()`, `Math.random()`, or `src/adapter/` import inside `packages/pi-sdlc/src/core/` (must pass `tsc -p packages/pi-sdlc/tsconfig.core.json` with `types: []`, `core-purity`, `boundary`, and `machine-properties.test.ts` replay determinism).
- Non-erasable TypeScript syntax (`enum`, parameter properties, `namespace`), omitted `.ts` extensions on relative imports, or `localeCompare` sorting.
- Reusing a session name across waves (forbidden by `pew:host-runtime.ts:388-389`).
- Emitting `> 2` `CheckRecord`s per slice or unclipped `gateId`/`failureSignature` strings (risks breaching the 96 KiB result budget).
- Calling `packPlanWaves` with `> 1` trailing slice, or passing a short branch name to `mergeTreeCmd` (must pass full `refs/heads/<branch>` or a commit OID).
- Running `casUpdateRefCmd` while `"integration"` has the target branch checked out (silently drops slice files); MUST detach first, verify/update, then re-attach via `checkoutBranchCmd`.
- Leaving `"integration"` stranded in detached HEAD after a `post_merge_gate` failure or `INFRA_ERROR`, or letting `phase-finalize.ts` reset `"integration"` to a single slice's commit OID instead of `run.integration.commit`.

---

## 2. Public Types & Contracts

### 2.1 Merge-Queue Additions (`packages/pi-sdlc/src/core/merge-queue.ts`)

```ts
export const MAX_GATE_ID_JSON_BYTES = 64;
export const MAX_FAILURE_SIGNATURE_JSON_BYTES = 128;

export interface CheckoutBranchOptions {
  readonly force?: boolean;
}

export function utf8JsonBytes(value: string): number;
export function clipJsonBytes(value: string, maxJsonBytes: number): string;
export function checkoutBranchCmd(
  branch: string,
  opts?: CheckoutBranchOptions,
): ReturnType<typeof gitCmd>;
```

- `utf8JsonBytes(value)`: Pure ES2023 calculation (zero `TextEncoder`/`Buffer`) returning the exact UTF-8 byte length of `JSON.stringify(value)` (including the 2 surrounding `"` bytes and any `\uXXXX`/escape sequences).
- `clipJsonBytes(value, maxJsonBytes)`:
  - Throws `RangeError` if `!Number.isSafeInteger(maxJsonBytes) || maxJsonBytes < 2`.
  - If `utf8JsonBytes(value) <= maxJsonBytes`, returns `value` unchanged.
  - Otherwise truncates at Unicode code-point boundaries (never splitting a UTF-16 surrogate pair) to the longest prefix `p` where `utf8JsonBytes(p) <= maxJsonBytes`.
- `classifyMergeTreeCheck` & `classifyShellGateCheck`:
  - Clip `gateId` via `clipJsonBytes(gateId.trim(), MAX_GATE_ID_JSON_BYTES)` and non-null `failureSignature` via `clipJsonBytes(sig, MAX_FAILURE_SIGNATURE_JSON_BYTES)` BEFORE calling `makeCheckRecord` (blank `gateId` still fails closed in `makeCheckRecord`).
- `checkoutBranchCmd(branch, opts?)`:
  - Validates `!branch.startsWith("refs/") && !branch.startsWith("-") && isSafeBranchRef("refs/heads/" + branch)` (throws `RangeError` otherwise, blocking `main`, `master`, `..`, whitespace, control chars, `.lock`, etc.).
  - Emits `gitCmd`: `opts?.force ? \`git checkout --force ${q(branch)}\` : \`git checkout ${q(branch)}\``.

### 2.2 Integration State (`packages/pi-sdlc/src/core/state.ts`)

```ts
export interface IntegrationTip {
  readonly worktree: SliceWorktree;
  readonly commit: string;
}
```

- Add `readonly integration: IntegrationTip | null;` to `RunFacts` (initialized to `null` at run start).
- Update stale `"50 KiB"` comment at `state.ts:298` to `"96 KiB"`.

### 2.3 Pure Wavefront Helpers & Branch Factory (`packages/pi-sdlc/src/core/slice-wave.ts`)

```ts
export const INTEGRATION_WORKTREE_NAME = "integration";

export type WaveSessionKind = "a" | "f";

export function waveSessionName(
  sliceId: string,
  waveSeq: number,
  kind: WaveSessionKind,
  attempt: number,
): string;

export function planWavesForRun(
  plan: TddPlan,
  acceptedSliceCount?: number,
): WavePackResult;

export function buildWaveDispatchOrder(
  wave: Wave,
  slicesById: ReadonlyMap<string, Slice>,
): readonly Slice[];

export interface WaveSliceCandidate {
  readonly sliceId: string;
  readonly commit: string;
  readonly implLines: number;
  readonly audited: boolean;
  readonly attempts: number;
  readonly finalModel: string;
  readonly sliceGateCheck: CheckRecord;
}

export interface WaveConsultPause {
  readonly sliceId: string;
  readonly turn: string;
  readonly round: number;
  readonly attempt: number;
  readonly rung: number;
  readonly questions: readonly string[];
}

export interface WaveConsultResolution {
  readonly landable: readonly WaveSliceCandidate[];
  readonly invalidatedIds: readonly string[];
}

export function resolveWaveConsultImpact(
  completed: readonly WaveSliceCandidate[],
  shiftedPaths: readonly string[],
  slicesById: ReadonlyMap<string, Slice>,
): WaveConsultResolution;

export function sliceChecksCapped(
  sliceGate: CheckRecord | null,
  postMerge: CheckRecord | null,
): readonly CheckRecord[];

export interface WaveBranchConfig<S = unknown> {
  readonly slice: Slice;
  readonly waveSeq: number;
  readonly integrationCommit: string;
  readonly alreadyOpened: boolean;
  readonly startAttempt: () => WaveBranchStep<S>;
  readonly advanceAttempt: (state: S, result: EffectResult) => WaveBranchStep<S>;
}

export function buildSliceWaveBranch<S>(
  config: WaveBranchConfig<S>,
): WaveBranchSpec;
```

- `waveSessionName(sliceId, waveSeq, kind, attempt)`:
  - Validates safe non-negative integers `waveSeq`, `attempt` and non-blank `sliceId`.
  - Returns `${sliceId}-w${waveSeq}-${kind}${attempt}` (always satisfies `isAllowedBranchSession(sliceId, session)`, never matches `/^guardian-g\d+$/`, and never repeats across waves when `waveSeq` increments monotonically).
- `planWavesForRun(plan, acceptedSliceCount?)`:
  - Enforces `amendments.md`: if `acceptedSliceCount !== undefined && plan.slices.length - acceptedSliceCount > 1`, returns `{ ok: false, errors: ["packPlanWaves supports at most one trailing slice"] }`.
  - Otherwise delegates to `packPlanWaves(plan.slices, acceptedSliceCount === undefined ? undefined : { acceptedSliceCount })`.
- `buildWaveDispatchOrder(wave, slicesById)`:
  - Resolves `wave.sliceIds` sorted in ascending ASCII order (throws `RangeError` on missing slice ID). Each slice's `estImplLines` is supplied as `WaveBranchSpec.priority` so `lanes.ts` schedules shortest local slices first (SLTF).
- `resolveWaveConsultImpact(completed, shiftedPaths, slicesById)`:
  - Normalizes `shiftedPaths` via `normalizeOwnedPath` (`src/core/waves.ts`).
  - If `shiftedPaths` is empty, all `completed` slices are `landable` and `invalidatedIds` is `[]`.
  - Otherwise marks a completed slice invalidated iff any normalized path in `slice.files ∪ slice.tests` matches a normalized `shiftedPath` (or transitively depends via `dependsOn` on another invalidated slice in `completed`). Disjoint verified slices remain `landable` (never cancelled or rolled back).
- `sliceChecksCapped(sliceGate, postMerge)`:
  - Returns an array of length `0..2`, structurally enforcing the `<= 2` `CheckRecord` budget per slice.
- `buildSliceWaveBranch(config)`:
  - Produces a `WaveBranchSpec` with `id: config.slice.id`, `worktree: sliceWorktreeName(config.slice.id)`, `priority: config.slice.estImplLines`.
  - If `!config.alreadyOpened`, emits `openWorktree` for `sliceWorktreeName(config.slice.id)` first, then emits `ffIntegrationCmd(config.integrationCommit)` inside the slice worktree (always runs `ffIntegrationCmd` before `startAttempt()` so every wave/rework branch starts from the latest landed integration commit).
  - Delegates subsequent steps to `config.startAttempt` / `config.advanceAttempt`, returning JSON-safe `WaveBranchFinish` (`completed` with `WaveSliceCandidate` payload, `paused` with `WaveConsultPause` payload, or `failed`).

### 2.4 Pure Serial-In-Wave Merge Queue (`packages/pi-sdlc/src/core/slice-merge.ts`)

```ts
export function sortMergeCandidates(
  candidates: readonly WaveSliceCandidate[],
  slicesById: ReadonlyMap<string, Slice>,
): readonly WaveSliceCandidate[];

export interface MergeQueueEviction {
  readonly sliceId: string;
  readonly reason: string;
  readonly check: CheckRecord;
}

export type MergeQueueStep =
  | { readonly step: "merge_tree"; readonly idx: number }
  | { readonly step: "commit_tree"; readonly idx: number; readonly treeOid: string }
  | { readonly step: "detach_candidate"; readonly idx: number; readonly candidateOid: string }
  | { readonly step: "post_merge_gate"; readonly idx: number; readonly candidateOid: string }
  | { readonly step: "cas_update_ref"; readonly idx: number; readonly candidateOid: string; readonly postMergeCheck: CheckRecord }
  | { readonly step: "reattach_branch"; readonly idx: number; readonly candidateOid: string; readonly postMergeCheck: CheckRecord }
  | { readonly step: "rollback_reset"; readonly idx: number; readonly reason: string; readonly failureRecord: CheckRecord; readonly fatalInfra: boolean }
  | { readonly step: "rollback_reattach"; readonly idx: number; readonly reason: string; readonly failureRecord: CheckRecord; readonly fatalInfra: boolean };

export interface MergeQueueResult {
  readonly integration: IntegrationTip;
  readonly landed: readonly SliceOutcome[];
  readonly evicted: readonly MergeQueueEviction[];
  readonly infraError: string | null;
}

export interface MergeQueueState {
  readonly ordered: readonly WaveSliceCandidate[];
  readonly integration: IntegrationTip;
  readonly landed: readonly SliceOutcome[];
  readonly evicted: readonly MergeQueueEviction[];
  readonly current: MergeQueueStep;
}

export type MergeQueueAdvance =
  | { readonly done: false; readonly state: MergeQueueState; readonly effect: Effect }
  | { readonly done: true; readonly result: MergeQueueResult };

export interface MergeQueueContext {
  readonly slug: string;
  readonly launchHead: string;
  readonly cfg: SdlcConfig;
  readonly slicesById: ReadonlyMap<string, Slice>;
  readonly worktreesBySliceId: ReadonlyMap<string, SliceWorktree>;
}

export function startMergeQueue(
  candidates: readonly WaveSliceCandidate[],
  integration: IntegrationTip,
  ctx: MergeQueueContext,
): MergeQueueAdvance;

export function advanceMergeQueue(
  state: MergeQueueState,
  effectResult: EffectResult,
  ctx: MergeQueueContext,
): MergeQueueAdvance;
```

- `sortMergeCandidates`: sorts ascending by `(slice.files.length + slice.tests.length)` (smallest blast radius first), tie-broken by ascending ASCII `sliceId`.
- Exact byte-identical landing state machine on `integration.worktree`:
  1. `merge_tree`: runs `mergeTreeCmd({ baseCommit: ctx.launchHead, tipCommit: integration.commit, sliceBranch: "refs/heads/" + sliceWt.branch })` -> `parseMergeTreeResult` -> `classifyMergeTreeCheck({ gateId: "post_merge", outcome, durationMs: 0 })`.
     - `clean`: advance to `commit_tree` with `treeOid`.
     - `conflict`: append `{ sliceId, reason, check }` to `evicted` (integration branch untouched), advance directly to `idx + 1`.
     - `infra_error`: halt queue with `infraError` (fail closed without corrupting `integration.commit`).
  2. `commit_tree`: runs `commitTreeCmd({ treeOid, parents: [integration.commit, candidate.commit], message: \`sdlc(\${ctx.slug}): merge \${candidate.sliceId}\` })` -> verify `isGitOid(stdout.trim())` (`candidateOid`), else halt with `infraError`.
  3. `detach_candidate`: runs `detachCheckoutCmd(candidateOid)` inside `"integration"` worktree.
  4. `post_merge_gate`: runs `bounded(ctx.cfg, slice.check)` inside `"integration"` worktree -> `classifyShellGateCheck({ gateId: "post_merge", scope: "post_merge", exitCode, durationMs: 0, timedOut, infraError })`.
     - `PASS`: advance to `cas_update_ref`.
     - Non-pass (`FAIL_INTEGRATION` / `TIMED_OUT` / `INFRA_ERROR`): `refs/heads/<integration.branch>` is still at `oldTip`; ALWAYS advance to `rollback_reset` (`git reset -q --hard && git clean -fdq`) -> `rollback_reattach` (`checkoutBranchCmd(integration.branch, { force: true })`) so `"integration"` is never stranded in detached HEAD. After `rollback_reattach`: if `fatalInfra` (`status === "INFRA_ERROR"`), halt with `infraError`; otherwise append to `evicted` and continue cleanly to `idx + 1` (previously landed slices stay intact).
  5. `cas_update_ref`: runs `casUpdateRefCmd({ ref: "refs/heads/" + integration.branch, newOid: candidateOid, expectedOldOid: integration.commit })`. On non-zero exit, restore via `rollback_reattach` (`fatalInfra: true`) and halt with `infraError`.
  6. `reattach_branch`: runs `checkoutBranchCmd(integration.branch)` (non-forced: fails closed if worktree was unexpectedly dirtied). On exit `0`, update `integration = { worktree: integration.worktree, commit: candidateOid }`, append `SliceOutcome` with `checks: sliceChecksCapped(candidate.sliceGateCheck, postMergeCheck)`, and advance to `idx + 1`.

---

## 3. Behavioral Contracts — Phase Wiring & Release Bump

### 3.1 Adaptive Wavefront Execution (`packages/pi-sdlc/src/core/phase-slices.ts`)

1. **Wave Planning:** At entry (`start`), pack `run.plan` via `planWavesForRun(run.plan)`. If `planWavesForRun` fails, fail closed with an error.
2. **Pre-Fan-Out Width-1 Fast Path (`wave.sliceIds.length === 1 && run.integration === null`):**
   - Runs on the existing inline slice path (preserving native same-handle consult continuity and zero extra `"integration"` worktree on purely serial plans).
   - Populates `checks: sliceChecksCapped(sliceGateCheck, null)` (1 real `slice_gate` `CheckRecord` with `durationMs: 0`) instead of `checks: []`.
3. **Parallel & Post-Fan-Out Wave Path (`wave.sliceIds.length >= 2 || run.integration !== null`):**
   - If `run.integration === null`: emit `openWorktree` for `INTEGRATION_WORKTREE_NAME` (`"integration"`), append its `SliceWorktree` to `run.worktrees`, and if prior serial slices already landed (`lastCommit !== run.launchHead`), run `ffIntegrationCmd(lastCommit)` inside `"integration"`; set `run.integration = { worktree: integrationWt, commit: lastCommit ?? run.launchHead }`.
   - Emit `RunWaveEffect` (`waveIndex: waveSeq`, `branches` built via `buildWaveDispatchOrder` + `buildSliceWaveBranch` in ASCII `sliceId` order, each with `priority: slice.estImplLines`, `worktree: sliceWorktreeName(slice.id)`).
   - Inside each branch attempt loop: use `waveSessionName(slice.id, waveSeq, "a", a)` and `waveSessionName(slice.id, waveSeq, "f", a)`; on blocking guardian questions return `paused` (`reason: "consult"`) immediately (never invoke `guardian` inside `parallel()`/`withWorktree()`).
   - **Deterministic Wave-Barrier Resolution Order:**
     1. Register newly opened slice worktrees into `run.worktrees` in ASCII `id` order (deduplicated).
     2. If zero branches returned `status: "failed"` and one or more returned `status: "paused"` (`consult`), run pending `guardian` consults serially at top-level scope (`worktree: null`) in ascending ASCII `sliceId` order, collecting any Tier 2/3 shifted paths from `scopeDelta`.
     3. Resolve `landable` vs `invalidatedIds` via `resolveWaveConsultImpact(completed, shiftedPaths, slicesById)`.
     4. Run `startMergeQueue` / `advanceMergeQueue` on `landable` slices against `run.integration`, updating `run.integration` and appending landed `SliceOutcome`s to `run.slices`.
     5. If `mergeResult.infraError !== null`, any branch returned `status: "failed"`, or any evicted/reworked slice exceeds its attempt cap: stop cleanly via `partialBranch` pointing at `run.integration.branch` (preserving all landed slices).
     6. Otherwise, if `paused`, `invalidatedIds`, or `evicted` is non-empty: increment `waveSeq` and dispatch a follow-up `RunWaveEffect` for those remaining slices against updated `run.integration.commit` with fresh `waveSessionName(..., waveSeq + 1, ...)` (seeding resumed `paused` slices with the guardian's ruling/answers).
     7. Otherwise (all slices in the current wave landed): advance to the next wave in `WavePlan` (or hand over to `adjust`).
   - **Partial Branch:** `partialBranch` creates `<prefix><slug>-partial` from `run.integration.branch` when `run.integration !== null` (falling back to the last accepted slice branch when `run.integration === null`).
4. **Adjustment Slice (`startAt` from `phase-adjust.ts`):**
   - When `run.integration === null`: runs the existing inline 1-slice path (recording `slice_gate` `CheckRecord`).
   - When `run.integration !== null`: validates the trailing adjustment slice with `planWavesForRun(run.plan, index)` (`<= 1` trailing slice) and runs it as a 1-slice wave landing onto `run.integration` through the merge queue.

### 3.2 Integration Finalization (`packages/pi-sdlc/src/core/phase-finalize.ts`)

- Update stale `"50 KiB"` comment at `phase-finalize.ts:218` to `"96 KiB"`.
- In `look()` / `Ctx`:
  - When `run.integration !== null`:
    - `c.last = run.integration.worktree`.
    - `fin.tip = run.integration.commit` (never `run.slices.at(-1).commit`).
    - `askAncestry`: verifies `git merge-base --is-ancestor <w.branch> <c.last.branch>` for every worktree `w` in `run.worktrees` with `w.id !== c.last.id`, then creates `<feature>` via `git branch --no-track <feature> <c.last.branch>`.
    - `cleanup` runs inside `c.last` (`"integration"`), and `askRemove` removes and deletes every worktree/branch in `run.worktrees` (all `slice-*` worktrees and `"integration"`).
  - When `run.integration === null`: behavior is 100% unchanged from serial v0.3.0.

### 3.3 Release Bump (`0.3.0 -> 0.4.0`)

- `packages/pi-sdlc/package.json`: `"version": "0.4.0"` ONLY (never modify dependencies or lockfiles).
- `packages/pi-sdlc/src/adapter/activate.ts:40`: `export const VERSION = "0.4.0";`.
- `packages/pi-sdlc/src/core/config.ts:220`: update `OLDER_RENDERINGS` / re-render error text so v3 configs clearly distinguish `0.3.x` from current `0.4.x` (keeping `CONFIG_VERSION = 4` unchanged).
- Update assertions in `test/activate.test.ts`, `test/config.test.ts`, and version comments in `checks/default.nix` and `checks/config-parse.nix` (formatted with `alejandra`).

---

## 4. Edge-Case & Verification Matrix

| Failure Mode / Edge Case | Required Behavior | Verification Test |
| :--- | :--- | :--- |
| `clipJsonBytes` on ASCII, escaped quotes/backslashes, 3-byte/4-byte UTF-8, surrogate pairs | Exact `utf8JsonBytes(out) <= maxJsonBytes`, never splits surrogate pairs, rejects `maxJsonBytes < 2`; `classifyMergeTreeCheck`/`classifyShellGateCheck` cap `gateId <= 64` B & `failureSignature <= 128` B | `test/merge-queue.test.ts` |
| `checkoutBranchCmd` safety & **real-git landing order** | Rejects `main`, `master`, `refs/heads/...`, `-flag`, `..`, `.lock`; real `git 2.56.1` test proves `mergeTree -> commitTree -> detachCheckout -> casUpdateRef -> checkoutBranch` leaves `HEAD` on `refs/heads/<branch>`, clean `git status`, both slices' files intact, and `git add -A` empty; rollback path leaves `oldTip` untouched | `test/merge-queue.test.ts` |
| Cross-wave session naming & `pew` structural-path safety | `waveSessionName("s1", 0, "a", 0) === "s1-w0-a0"` and Wave 1 uses `"s1-w1-a0"` (strictly distinct, passes `isAllowedBranchSession`, never matches `guardian-g\d+`) | `test/slice-wave.test.ts` |
| `planWavesForRun` trailing-slice guard (`amendments.md`) | `acceptedSliceCount` with 1 trailing slice succeeds; `>= 2` trailing slices fails closed | `test/slice-wave.test.ts` |
| Mid-wave `guardian` consult + resource-filtered invalidation | Branch A pauses for consult, Branch B (disjoint) and Branch C (overlaps Tier 2 shift) complete -> drain barrier -> `guardian` runs at `worktree: null` -> B lands onto `"integration"`, A resumes with ruling & `waveSeq + 1`, C re-runs in `waveSeq + 1` | `test/slice-wave.test.ts` |
| `FAIL_MERGE_CONFLICT`, `FAIL_INTEGRATION`, & `INFRA_ERROR` on Slice 2 of 3 | Slice 1 lands on `"integration"`, Slice 2 evicted cleanly (integration restored to Slice 1 tip, never stranded detached), Slice 3 lands onto Slice 1 tip, Slice 2 reworks on updated tip in `waveSeq + 1`; `post_merge_gate` `INFRA_ERROR` restores branch before halting | `test/slice-wave.test.ts` |
| `CheckRecord` budget cap & serial compatibility | Serial slice emits 1 `slice_gate` record (`durationMs: 0`); merged wave slice emits 2 (`slice_gate` + `post_merge`); never `> 2` records | `test/slice-wave.test.ts`, `test/machine-slice.test.ts`, `test/report.test.ts` |
| `partialBranch` & `phase-adjust` after parallel waves | Partial stop points at `run.integration.branch` (after landing verified siblings); trailing adjustment slice runs against and lands on `run.integration` | `test/slice-wave.test.ts` |
| Finalization from 2-parent `"integration"` tip | `phase-finalize.ts` checks ancestry of every slice branch into `integration.branch`, cleans up at `run.integration.commit`, creates feature branch from `integration.branch`, removes all worktrees/branches | `test/machine-finalize.test.ts`, `test/e2e.test.ts` |
| Replay determinism with real `RunWaveEffect`s | `machine-properties.test.ts` passes with parallel-wave runs (zero wall-clock / nondeterminism) | `test/machine-properties.test.ts`, `test/e2e.test.ts` |
| `v0.4.0` version bump & v3 config message | `package.json`, `activate.ts`, `config.ts`, tests, and Nix checks agree on `0.4.0` | `test/activate.test.ts`, `test/config.test.ts` |

---

## 5. Acceptance Criteria

- **AC-1:** `packages/pi-sdlc/tsconfig.core.json` compiles with zero errors under TS 6.0.3 (`types: []`, `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`).
- **AC-2:** All unit, property, finalize, and E2E tests pass under `node --test --experimental-strip-types` and `nix build .#packages.x86_64-linux.pi-sdlc`.
- **AC-3:** All 10 Nix checks (`pew-layout`, `npm-deps`, `typecheck`, `core-purity`, `boundary`, `pew-validation`, `format`, `module-eval`, `config-parse`, `surfaces-manifest`) pass.
- **AC-4:** `merge-queue.ts` exports `checkoutBranchCmd`, `utf8JsonBytes`, and `clipJsonBytes` (`<= 64` B `gateId`, `<= 128` B `failureSignature`), and a real-git test proves byte-identical landing and rollback on `git >= 2.56.1`.
- **AC-5:** `phase-slices.ts` dispatches parallel waves via `runWave` with SLTF priority (`estImplLines`), fresh cross-wave session names, drain-to-wave-barrier `guardian` consults with resource-filtered invalidation, serial-in-wave deterministic merge queue on `"integration"`, `<= 2` `CheckRecord`s per slice (`durationMs: 0`), and `partialBranch`/`startAt` integration support.
- **AC-6:** `phase-finalize.ts` finalizes, verifies ancestry, cleans up, and removes worktrees/branches from `run.integration` when present while keeping serial runs unchanged, and stale `"50 KiB"` comments are updated to `"96 KiB"`.
- **AC-7:** `pi-sdlc` is bumped to `0.4.0` (`package.json` `"version"` only, `activate.ts`, `config.ts` v3 wording, tests, Nix check comments) with `CONFIG_VERSION = 4` unchanged.

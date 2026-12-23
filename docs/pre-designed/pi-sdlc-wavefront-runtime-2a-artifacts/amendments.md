# Package 2A: amendments from the pre-implementation review

These override `spec.md` and `plan.md` where they differ. The design is unchanged.

## Process (all tasks)

- No harness tools (`plan_request`, `start_branch`, ...): one git worktree per task under `<repo>/.worktrees/`,
  branched from `feat/wavefront-runtime-2a`.
- Tests first: see them fail, then implement. Commit only green (`git -c commit.gpgsign=false commit`), never push.
- `git add` new files **before** any `nix build` (the flake sees tracked files only).
- Every task ends with `nix build --no-link .#checks.x86_64-linux.typecheck` and the full test suite
  (`node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts`), besides its own check.
  `config-parse` is red between M1.T1 and M1.T5.

## Spec corrections

- **§2.1:** error text is "re-render it with the current pi-sdlc module (version 4)". No package version bump. The sum
  error is reported at `workflows.hybrid.concurrency`, and only when both field rules passed.
- **§2.2:** `buildLaunchCall(p, concurrency = 1)`. `launch-record.ts` checks `typeof call.concurrency !== "number"` first.
  `command.ts` threads the config out of an internal `gather()` returning `{ facts, cfg }`; exported `gatherFacts` is
  unchanged, the config is read once.
- **§2.3:** `WaveWorktreeInfo` is a `type` alias (not an interface). `advance` uses method syntax. `WorkflowContext.parallel`
  is `parallel(name: string, tasks: Record<string, () => Promise<WaveBranchOutcome>>): Promise<Record<string, WaveBranchOutcome>>`.
  `WaveWorktreeInfo.id` is the branch id, `name` the worktree name.
- **§3.1:** a waiter is resumed only by resolving its promise; `fn` is called only from its own `run()` (pew reads path
  and worktree from the async context). Test: three `run()` calls in three `AsyncLocalStorage` contexts, limit 1.
- **§3.2:** `makeInterpreter` gets no config. `InterpreterDeps` takes an optional
  `lanes?: { scheduler: LaneScheduler; laneOf(alias: string): LaneKind }`; absent means call pew directly. `workflow.ts`
  binds `laneOf` with `aliasIsLocal`, unknown alias = `"cloud"`. `ctx.run.signal` is **optional** in the adapter types.
  Gate only the pew call (`handleFor` and the send count stay inside the gated function); `priority` is not passed to pew.
  A lane rejection with an aborted signal maps to `CANCELLED`.
- **§3.3:**
  - Record the worktree in `opened` as soon as the branch's `openWorktree` is answered (after prefix and path checks),
    so `writeFiles` works inside the branch. Only outcome assembly is sorted.
  - `writeFiles` also needs `target === "worktree"`, else `INVALID_WAVE_EFFECT`.
  - A non-JSON payload becomes a `failed` outcome with `payload: null` (else pew fails the whole wave).
  - The interpreter never throws on abort: check `ctx.run.signal?.aborted` before each effect and after each answer, and throw.
  - A worktree entry failure keeps pew's code (e.g. `WORKTREE_FAILED`); a bad branch prefix is `WORKTREE_FAILED`,
    `worktree: null`. Handle `withWorktree` returning without entering the callback.
  - Worktree names are compared trimmed. Build the task record with `Object.fromEntries`; read results by id.
  - Agent labels are unique within a wave (turn token).
- **2B prerequisite:** the ban on `session !== null` in a branch stays for 2A. pew itself allows sessions inside a branch,
  and every implement/fix agent uses one, so 2B must lift the ban for non-guardian sessions first.

## Task cut

| Task | Files (under `packages/pi-sdlc/` unless rooted) | After |
| :-- | :-- | :-- |
| M1.T1 | `src/core/config.ts`, `test/config.test.ts`, `test/support/config-fixture.ts`, `test/hook.test.ts` | — |
| M1.T5 | `modules/pi-sdlc.nix`, `checks/{module-render,module-options,config-parse,default}.nix`, `README.md` | M1.T1 |
| M1.T2 | `src/core/launch.ts`, `test/precheck-launch.test.ts` | M1.T1 |
| M1.T3 | `src/adapter/launch-record.ts`, `test/launch-record.test.ts` | M1.T2 |
| M1.T4 | `src/adapter/command.ts`, `test/command.test.ts` | M1.T3 |
| M2.A | `src/adapter/lanes.ts`, `test/lanes.test.ts` | M1.T1 |
| M2.B | `src/core/types.ts` (`priority`), `src/adapter/interpreter.ts`, `test/interpreter.test.ts` | M2.A |
| M3.A | wave types **and** `"runWave"` union in one commit: `types.ts`, refusal in `interpreter.ts`, `placement` in `workflow.ts`, switches in `test/machine-{adjust,consult}.test.ts`, `test/support/{ac4-properties,sim,slice-world}.ts`, `test/types-schemas.test.ts` | M2.B |
| M3.B | `test/support/fake-ctx.ts` (async-local scope, `parallel`, `run.signal`), `src/adapter/wave-runner.ts`, `test/wave-runner.test.ts` | M3.A |
| M3.C | `src/adapter/workflow.ts` wiring, `test/workflow.test.ts`, README note on pew's global `concurrency`, then all 9 checks and the package build | M3.B, M1.T4, M1.T5 |

Notes for M1.T5: keep the texts `finalizeCleanup startAtCloud scoring guardian;` and
`++ scoringProblems ++ markerProblems ++ guideProblems` contiguous (plants match them); update the plants in
`checks/default.nix` that match `version = 3;` and `concurrency = 1;`, build them, add one for the sum rule; rewrite the
"one agent at a time" comment on pew's `concurrency`.

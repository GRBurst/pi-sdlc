# Amendments to Package 2B-2 (binding; they win over `spec.md`, `plan.md` and `instructions.md`)

Written after the pre-flight checks, before any code. `path:line` is main at 0a88a3b.

## A. What the pre-flight found (why the spec cannot be built as written)

- **F1 A rework branch cannot be fast-forwarded.** pew commits the worktree after every agent (`pew:store.ts:746-754`), so the
  branch of a paused or evicted slice has commits of its own. `git merge --ff-only <tip>` then exits 128 once a sibling landed
  (reproduced, git 2.56.1). `ffIntegrationCmd` works only for a slice's first dispatch.
- **F2 The slice worktrees are open already.** The plan phase opens one per slice and `openedPlan` (`state.ts:207`) needs them at the
  front of `run.worktrees`, in plan order; the adjust phase appends its own. `"integration"` in that list would make `openedPlan`
  null for every run with an adjustment slice.
- **F3 `run.slices` and `baseOf` are positional** (`phase-slices.ts` `baseOf`, `phase-finalize.ts` `look`). Waves accept slices out of
  plan order, also when every wave has width 1 (`packWaves` sorts by id).
- **F4 Question ids would collide.** `normalise` issues `q<n>` from `run.questions`: two branches would both issue `q1`, and pew cannot
  share a counter between them.
- **F5 A fresh session has no memory.** A slice that resumes in a later wave cannot get only "the answers".
- **F6 The merged tree would never see the suite.** In v0.3 every slice ran `suiteCheck` on top of all slices before it. With
  `slice.check` as the only post-merge gate, slice 2 could break slice 1 and the run would end `completed`.
- **F7 `"integration"` opened at the first fan-out can fail late.** pew refuses to open a worktree when the caller's tree is dirty, and
  bases it on the caller's HEAD at that moment; the serial slices before it may take hours.
- **F8 A check may change tracked files.** The non-forced re-attach would then fail after the ref has moved, for a check that every
  slice worktree tolerates.
- **F9 Shells have no lane** (`interpreter.ts:54`): a wave of 50 branches could run 50 checks at once.
- **F10 The planner does not know that independent slices no longer see each other** (`prompts.ts:266`).
- **F11 Not errors:** `state.ts:298` "50 KiB" is pew's inline-delivery limit and stays. `config.ts:220` already says `0.3.x` for version 3
  and stays. The `v0.3.0` comments in `checks/*.nix` say when a fixture was introduced and stay. M5.T2 and M5.T3's edits are dropped.
- **F12** pew does not look at HEAD when it enters a worktree again (`pew:store.ts:639`), so the detached landing is allowed.

## B. Structure

- **B1 `src/core/slice-attempt.ts` (new, by extraction).** The attempt of one slice (red to commit id, ladder, reviews) moves out of
  `phase-slices.ts`, behaviour unchanged. It knows no partial branch, no consult, no ledger numbering and no other slice. It returns a step:
  `effect`, `asked` (blocking questions, with turn, round and what a fix turn needs to be asked again), `accepted` (the outcome and
  the reviewed tree), `stopped` (ladder end or a checkout out of bounds) or `failed` (the run's failure). Questions a worker or a
  reviewer raised are returned raw with their source; the driver registers them with `normalise`. The driver also owns the round cap.
- **B2 `phase-slices.ts` is the driver**: schedule, inline path, wave path, barrier, partial branch. It keeps every export others use.
- **B3 `Where`** gains `base: string` (the commit the slice starts from; replaces `baseOf`) and `wave: number | null` (null: inline).
  `history.length <= a`: an attempt that ended without a failure (a restart, C5) counts in `a` (labels, evidence, `attempts`) but not in the
  history. Gates `when: first_attempt` run while the history is empty.
- **B4 Facts.** `RunFacts` gains `integration: IntegrationTip | null` and `waves: number` (waves dispatched, the next `waveIndex`; it goes on in
  the adjustment slice). The integration worktree is **not** in `run.worktrees`; `runWorktrees(run)` gives the slices' and then the
  integration's, for `resultOf` and finalize. Its `id` is `@integration` (no `SLICE_ID` can be that), its `name` `integration`.
- **B5 `run.slices` is in order of acceptance**; `resultOf` lists them in plan order. Finalize asks for the same set, not the same order.
  `at(-1)` stays "the last accepted".
- **B6 Dropped:** `planWavesForRun`, `WaveBranchConfig.alreadyOpened`, the transitive part of `resolveWaveConsultImpact` (slices of one wave never
  depend on each other) and the re-packing for the adjustment slice (an extended scope may overlap a sibling's, which the graph check
  refuses). The driver packs once, `packPlanWaves(plan.slices)`; the adjustment slice is a wave of its own.

## C. Behaviour

- **C1 Open early.** If a wave has two or more slices, the slices phase opens `integration` right after `phase slices` and reads its HEAD, which
  must be the launch HEAD (as the plan phase does, `open-slice.ts`). A plan with only width-1 waves opens nothing: its effects are those of
  0.3, except the order of slices (F3) and the merge source, which is the last accepted slice's branch.
- **C2 Invariant:** `run.integration.commit` holds every accepted slice. After an inline slice of a run with an integration worktree, it is
  fast-forwarded to that slice's commit (`ffIntegrationCmd`). So partial branch and finalize ask only whether `run.integration` is null.
- **C3 Inline or wave.** Waves of width 1 before the first wider one are inline; everything after goes through `runWave`.
- **C4 Batches.** A wave is dispatched as batches: the slices still open, first the resumed, then the reworked, then the rest, each in ASCII
  order, each taken iff its owned paths (as extended) are disjoint from those taken already, at most `concurrency.local + concurrency.cloud`.
  One batch is one `runWave`. The wave is over when every slice landed.
- **C5 How a branch starts:**
  | start | when | in the slice's worktree |
  |---|---|---|
  | fresh | first dispatch | `ffIntegrationCmd(tip)`, then the red turn |
  | resume | its questions were answered | carry, then the same turn's prompt with the answers, fresh session, same attempt |
  | rework | the merged tree failed the gate | carry, then the fix path (staged diff, fix turn) on the next rung |
  | restart | merge conflict, invalidated, or a carry that conflicts | reset to the tip, red-first, next attempt number, same rung, no failure recorded |
  **Carry** (reproduced): stage all, write the tree, one commit of it on the old base, `reset --hard <tip>`, `clean -fdq`, `cherry-pick --no-commit`.
  Exit 0 leaves the slice's work staged on the tip; a conflict is reset and becomes a restart. Guards as in `commitCmd`: the checkout is on the
  slice's branch and descends from the old base, else the run fails. A restart is not the model's fault, so it costs no rung. It ends: the first
  candidate of a batch always merges cleanly, so every batch lands a slice, records a failure or uses up a question round.
- **C6 Post-merge failure** is a `regression` in the slice's history (label: failed after the merge with the accepted slices, then the output's tail).
  The ladder decides: a next rung, or the slice stops the run.
- **C7 The post-merge gate is `slice.check`, then `suiteCheck` when the plan has one.** One `post_merge` record: of the gate that failed, else of
  the last. Verdicts come from `classifyCheck`: `fail` and `timeout` evict, `error` (125 to 127) and an effect that failed are infrastructure.
- **C8 After the gate, pass or fail, `git reset -q --hard <candidate>` and `git clean -fdq`** before the re-attach. The re-attach prints HEAD, which must be the candidate.
  `SliceOutcome.commit` is the slice's own commit (it has a diff to show); `integration.commit` is the merge.
- **C9 Barrier.** In this order: (1) each branch's facts in ASCII order: questions registered, then warnings, evidence, flags; (2) iff no branch failed, the
  consults in ASCII order; (3) landable or invalidated; (4) the merge queue; (5) stop or go on. A consult that stops the run skips
  the later consults, not the landing. Questions that no consult took are entered unassessed (`enterAsked`).
- **C10 Ends.** A ladder end or a consult's stop: `human_stop`. An infrastructure failure (a branch `failed`, the queue's `infraError`): `failed`. Both first land
  what can land (not after an `infraError`) and leave the partial branch when a slice was accepted. A branch reports a ladder end as code `HUMAN_STOP`.
- **C11 In a branch** a handle's guides are those of the slice as extended at dispatch; a round cap names the worker's own question ids.
- **C12 Finalize.** Ancestry is checked for the plan's worktrees only (a moved-HEAD adjustment worktree is no ancestor), all of them when there is an
  integration. `ownBranchShape` accepts the integration worktree. `phase-adjust.ts` names the integration worktree as the one with all slices.
- **C13 `DEPENDS_RULE`** says that slices which do not depend on each other are built at the same time, each without the other's changes.
- **C14 Test plans** with several slices that mean a serial run say so with `dependsOn`.

## D. Records and versions

- `slice_gate` and `post_merge` records have `durationMs: 0`. An inline slice has one record, a landed one two.
- 0.4.0: `package.json` `"version"`, `activate.ts` `VERSION`, `activate.test.ts`. `CONFIG_VERSION` stays 4.
- README.md:520 ("parallel slices are a follow-up") becomes false. The spec excludes README.md: reported to the owner, not changed.

## E. Streams

| stream | files | after |
|---|---|---|
| 0 contract | `state.ts` types and fields | - |
| A queue | `merge-queue.ts`, `slice-merge.ts`, `merge-queue.test.ts`, `slice-merge.test.ts` (real git) | 0 |
| B attempt | `slice-attempt.ts`, `phase-slices.ts`, `slice-review.ts`, slice tests, serial fixtures (C14) | 0 |
| C finalize | `phase-finalize.ts`, `phase-adjust.ts`, `state.ts`, `prompts.ts` (C13), their tests | 0 |
| D driver | `slice-wave.ts`, `phase-slices.ts`, `open-slice.ts`, `slice-wave.test.ts`, `sim.ts` | A, B, C |
| E end to end | `e2e.test.ts`, `machine-properties.test.ts`, a whole run on real git | D |

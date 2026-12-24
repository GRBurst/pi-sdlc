# Amendments to Package 2B-2 (binding; they win over `spec.md`, `plan.md` and `instructions.md`)

Written after the pre-flight checks and corrected after the plan review (Opus, all git claims reproduced), before any code. `path:line` is main at 0a88a3b.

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
- **F13 pew may run the shell in flight a second time** after a stop and a resume (journalled ones are replayed). Every command of the queue and
  of C5 must therefore be safe to run twice. The spec's CAS is not: its second run exits 128 although the slice has landed.
- **F14 An extended scope blocks every adjustment slice already today:** `validatePlan` in `phase-adjust.ts:266` refuses two independent slices
  that own one path, and a guardian's scope extension makes such pairs.
- **F12** pew does not look at HEAD when it enters a worktree again (`pew:store.ts:639`), so the detached landing is allowed.
- **F15 Usage is counted twice for handles (0.3 too; found by stream E under the real pew):** the record of a handle's later send holds the
  whole session's tokens (`agent-execution.ts:1205`), and `usage.ts` sums the records. Fixed in 0.4.0 in a commit of its own (stream E): a
  record counts its difference to the last completed turn before it in the same session (a cut send leaves a record of the same turn).

## B. Structure

- **B1 `src/core/slice-attempt.ts` (new, by extraction).** The attempt of one slice (red to commit id, ladder, reviews) moves out of
  `phase-slices.ts`, behaviour unchanged. It knows no partial branch, no consult, no ledger numbering and no other slice. It returns a step:
  `effect`, `asked` (blocking questions, with turn, round and what a fix turn needs to be asked again), `accepted` (the outcome and
  the reviewed tree), `stopped` (ladder end or a checkout out of bounds) or `failed` (the run's failure). **Every** step hands over, raw and with their source, the questions raised since the step before it (a
  failure must not lose them); the driver calls `hear`, which also handles the guardian being off, and owns the round cap. `consult.ts` exports the
  predicate for what blocks (`blocking`, or `kind === "scope"` from a worker). `asked` carries the red check's output for a green turn and the failure
  for a fix turn; `stopped` carries the number of the attempt that failed (the `partial:` label). A handle's guides are fixed when it is created and
  kept in the state (replaces `handleSlice`; inline effects stay identical).
- **B2 `phase-slices.ts` is the driver**: schedule, inline path, wave path, barrier, partial branch. It keeps every export others use.
- **B3 `Where`** gains `base: string` (the commit the slice starts from; replaces `baseOf`) and `wave: number | null` (null: inline).
  `history.length <= a`: an attempt that ended without a failure (a restart, C5) counts in `a` (labels, evidence, `attempts`) but not in the
  history. Gates `when: first_attempt` run while the history is empty.
- **B4 Facts.** `RunFacts` gains `integration: IntegrationTip | null` and `waves: number` (waves dispatched, the next `waveIndex`; it goes on in
  the adjustment slice). The integration worktree is **not** in `run.worktrees`; `runWorktrees(run)` gives the slices' and then the
  integration's, for `resultOf` and finalize. Its `id` is `@integration` (no `SLICE_ID` can be that), its `name` `integration`.
  `schedule` holds the ids of the packed waves: the plan is packed once, an extended scope does not change it.
- **B5 `run.slices` is in order of acceptance**; `resultOf` lists them in plan order. Finalize asks for the same set, not the same order.
  `at(-1)` stays "the last accepted". `tipWorktree(run)` in `state.ts` is the worktree with all slices: the integration's, else the last accepted
  slice's. Every reader of "the last slice's worktree" uses it: finalize (`:135`, `:224`, `:455`), `phase-adjust.ts:229`, `consult.ts:340`.
- **B6 Dropped:** `planWavesForRun`, `WaveBranchConfig.alreadyOpened`, the transitive part of `resolveWaveConsultImpact` (slices of one wave never
  depend on each other) and the re-packing for the adjustment slice (an extended scope may overlap a sibling's, which the graph check
  refuses). The driver packs once, `packWaves(plan.slices)`; the adjustment slice is a wave of its own.

## C. Behaviour

- **C1 Open early.** If a wave has two or more slices, the slices phase opens `integration` right after `phase slices` and reads its HEAD, which
  must be the launch HEAD (as the plan phase does, `open-slice.ts`). A plan with only width-1 waves opens nothing: its effects are those of
  0.3, except the order of slices (F3) and the merge source, which is the last accepted slice's branch.
- **C2 Invariant:** `run.integration.commit` holds every accepted slice. After an inline slice of a run with an integration worktree, it is
  reset to that slice's commit (the guarded reset of C5). So partial branch and finalize ask only whether `run.integration` is null.
- **C3 Inline or wave.** Waves of width 1 before the first wider one are inline; everything after goes through `runWave`.
- **C4 Batches.** A wave is dispatched as batches: the slices still open, first the resumed, then the reworked, then the rest, each in ASCII
  order, each taken iff its owned paths (as extended) are disjoint from those taken already, at most `concurrency.local + concurrency.cloud`.
  One batch is one `runWave`. The wave is over when every slice landed.
- **C5 How a branch starts:**
  | start | when | in the slice's worktree |
  |---|---|---|
  | fresh | first dispatch | guarded reset to the tip, then the red turn |
  | resume | its questions were answered | carry, then the same turn's prompt with each question of the turn, its evidence, its proposed default and its answer (none: go on with the default), (and the red output for a green turn), fresh session, same attempt |
  | rework | the merged tree failed the gate | carry, then the fix path (staged diff, fix turn) on the next rung |
  | restart | merge conflict, invalidated, or a carry that conflicts | guarded reset to the tip, red-first, next attempt number, same rung, no failure recorded |
  **Guarded reset:** the checkout is on the slice's branch, else refused; `git reset -q --hard <tip> && git clean -fdq`.
  **Carry** is two shells, because one, cut after its reset and run again, stages the tip's own tree and loses the work (reproduced, 4 of 5 cuts):
  (a) guards, `git add -A`, `git write-tree`, `git commit-tree -p <old base>`, prints the OID; (b) the guarded reset, then `git cherry-pick --no-commit <OID>`.
  Exit 0 leaves the slice's work staged on the tip; a conflict is reset and becomes a restart. Guards as in `commitCmd`: the checkout is on the
  slice's branch and descends from the old base, else the slice is `stopped`. A restart is not the model's fault, so it costs no rung. It ends: the first
  candidate of a batch always merges cleanly, so every batch lands a slice, records a failure or uses a consult (bounded by `maxConsults`: a
  restart begins a turn's rounds again).
  A run that ends in a wave names every slice that has begun and is in no branch of the run's: stopped, unfinished (it waits for an answer), or
  finished but not landed, in whichever batch it finished, as long as its worktree still holds the work.
- **C6 Post-merge failure** is a `regression` in the slice's history (label: failed after the merge with the accepted slices, then the output's tail).
  The ladder decides: a next rung, or the slice stops the run.
- **C7 The post-merge gate is `slice.check`, then `suiteCheck` when the plan has one.** One `post_merge` record: of the gate that failed, else of
  the last. Verdicts come from `classifyCheck`: `fail` and `timeout` evict, `error` (125 to 127) and an effect that failed are infrastructure.
- **C8 The landing** (each step safe to run twice): `merge-tree` of the tip and the candidate's **commit OID** (not its branch); `commit-tree`; the gates,
  each one shell that first does `git checkout --force --detach <candidate>` and `git clean -ffdq` (exit 125 when that fails) and then runs the check: a gate that was
  cut and runs again must not judge a tree its check has changed; on a pass the CAS, which also succeeds when the ref already is the new OID; then the forced re-attach,
  which cleans too and prints the branch, HEAD and its two parents, and these are checked. `-ff` because `-f` keeps an untracked nested repository.
  `ffIntegrationCmd` has no user left and goes.
  **The slice has landed once the CAS succeeded**: a re-attach that fails afterwards stops the run, but the slice stays in `run.slices` and in `integration.commit`.
  `SliceOutcome.commit` is the slice's own commit (it has a diff to show); `integration.commit` is the merge.
- **C9 Barrier.** In this order: (1) each branch's facts in ASCII order: questions registered, then warnings, evidence, flags; (2) iff no branch failed or stopped, the
  consults in ASCII order; (3) landable or invalidated; (4) the merge queue; (5) stop or go on. A consult that stops the run skips
  the later consults, not the landing. Questions that no consult took are entered unassessed (`enterAsked`).
- **C10 Ends.** A ladder end or a consult's stop: `human_stop`. An infrastructure failure (a branch `failed`, the queue's `infraError`): `failed`. Both first land
  what can land (not after an `infraError`) and leave the partial branch when a slice was accepted, from `integration.commit`, not from the branch name. `failed` with a
  partial branch exists only after waves; an inline failure stays as it is. A branch reports a ladder end as code `HUMAN_STOP`.
- **C11 Sessions** are `<id>-a<n>w<wave>` and `<id>-f<n>w<wave>` (with the spec's `<id>-w<wave>-a<n>` the runner refuses `api` beside a slice `api-w0`). A round cap in a
  branch names the worker's own question ids.
- **C12 Finalize.** Ancestry is checked for the plan's worktrees only (a moved-HEAD adjustment worktree is no ancestor), all of them when there is an
  integration. `ownBranchShape` accepts the integration worktree. `phase-adjust.ts` names the integration worktree as the one with all slices.
- **C13 `DEPENDS_RULE`** says that slices which do not depend on each other are built at the same time, each without the other's changes. `CHECK_RULE` says that the check itself prepares
  what it needs and git ignores (`node_modules`): the merged tree is checked in a worktree where no agent worked.
- **C15 `phase-adjust.ts`** gives each approved slice, in the copy it validates only, the ids accepted before it as `dependsOn` (F14).
- **C14 Test plans** with several slices that mean a serial run say so with `dependsOn`.
- **C16 `slices.maxParallel`** (the owner's decision after the final review): the most slices built at the same time. Null or absent, in the module
  the default: as C4 (`concurrency.local + cloud`). An integer from 1 to 16: the width of a batch is the smaller of the two; the schedule does not
  change. At 1 the plan is packed with `maxWaveWidth: 1`, so every wave holds one slice and runs inline: no integration worktree, no merge queue,
  no second check record; checks run in the worktree the slice was built in, as in 0.3. The plan and plan review prompts then say that
  slices are built one after the other and that their checks never overlap; without the limit they are unchanged. The option is optional in
  `config.json`, whose version stays 4: a file rendered before it is valid.
  With and without the limit, the suite baseline runs in the worktree of the slice that the schedule builds first (`scheduleOf`), not of the first one listed.

## D. Records and versions

- `slice_gate` and `post_merge` records have `durationMs: 0`. An inline slice has one record, a landed one two.
- 0.4.0: `package.json` `"version"`, `activate.ts` `VERSION`, `activate.test.ts`. `CONFIG_VERSION` stays 4.
- README.md:520 ("parallel slices are a follow-up") becomes false. The spec excludes README.md: reported to the owner, not changed.

## E. Streams

| stream | files | after |
|---|---|---|
| 0 contract | `state.ts` (types, fields, `tipWorktree`, `runWorktrees`), serial fixtures (C14) in all machine tests | - |
| A queue | `merge-queue.ts`, `slice-merge.ts`, `merge-queue.test.ts`, `slice-merge.test.ts` (real git) | 0 |
| B attempt | `slice-attempt.ts`, `phase-slices.ts`, `slice-review.ts`, tests of the slices phase | 0 |
| C finalize | `phase-finalize.ts`, `phase-adjust.ts`, `consult.ts`, `guardian.ts` (text), `prompts.ts` (C13), their tests | 0 |
| D driver | `slice-wave.ts`, `phase-slices.ts`, `open-slice.ts`, `prompts.ts` (resume), `slice-wave.test.ts`, `sim.ts`, `slice-world.ts`, `ac4-properties.ts` | A, B, C |
| E end to end | `e2e.test.ts`, `machine-properties.test.ts`, whole runs on real git, version 0.4.0 | D |

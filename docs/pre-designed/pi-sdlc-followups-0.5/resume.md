# Stop and resume: design (stream R)

Status: design, for the owner's approval. No production code is written yet. Everything
marked *measured* was run under the real pi and pew with scripted models
(`checks/real-pew/world.ts`) on 2026-12-25; the spikes are deleted.

## 1. Overview (one page)

**What goes wrong today.** pew resumes a run by running our workflow from its start and
answering every finished step from its record. Three things break that:

1. *pew does not record a step that failed.* An implementer turn that ran out of its
   budget is asked again after a resume. If the model now succeeds, because the work is
   long done, our workflow takes another path than the first time. pew hands out its
   recorded shell answers by position, so from there on every answer belongs to another
   question. This is how you lost the run with the finished slices. 0.4.0 still does it.
2. *Finalize cleans up after itself.* It removes worktrees that the replay must enter
   again from the start. A stop after the first removal ends `failed`, always, although
   the feature branch is complete.
3. *Quitting pi cancels a run in the foreground for good.* This is the most common stop
   of all, and pew offers no resume after it.

**What changes for you.**

- A run that was interrupted at any point goes on where it was. Finished steps are not
  paid for again, failed ones are not repeated, finalize may be stopped anywhere.
- Quitting pi, closing the terminal or shutting the machine down no longer ends a run.
  Open the same pi session again and pew offers `Resume`.
- The log of a resumed run says so: `resumed: 89 finished steps taken from the record,
  1 of 3 slices finished; going on with merge-attach:right:0`. A fresh run has no such line.
- The finished slices are always on a branch you can see, `<prefix><slug>-partial`, from
  the first accepted slice until the feature branch replaces it. Whatever happens to the
  run, `git merge --ff-only <that branch>` keeps the work.
- A run that another pi-sdlc version began is not rebuilt. You are asked whether to end
  it; leave the question open, go back to the old version, and it still resumes.

**How.** Our workflow records each step itself, as one entry in pew's own record: the
question, and the answer, failures included. A replay reads entries and touches nothing.
pew offers this to workflows (`context.invoke`), so nothing in pew changes. In a prototype
77 runs, each stopped once at a chosen step, all completed with the same files as an
undisturbed run. Of 39 such runs on today's code 18 ended `failed` and 2 lost a commit.

**What it does not do.** Two pi-sdlc versions do not share a run. A step in progress when
the run stopped starts again. Runs that are dead already are not revived; section 4.1 has
the command that lists their finished slices.

## 2. Causes, with evidence

pew's files are those of 6.4.0, `src/`. Ours are named by function; line numbers move.

### C1. A failed agent call is not recorded, and shells are answered by position

- `host.ts:1152-1153`: `if (!outcome.ok) throw …` comes before `store.complete(path, …)`.
  A failed call has no entry, so a resume asks it again.
- `execution.ts:453` (`shellIdentityPath`) and `host.ts:639-640`: a shell's identity is the
  worktree, the function and an occurrence number. The command is not compared.

Together: one failed turn before the stop, and a model that answers it after the resume,
shift all later answers.

**The owner's run `e6b001a6-8776-4693-9e90-a0ceba6bd6d7`** (read only, from its
`journal.json` and `state.json`), begun 2026-12-20 21:46 under 0.2.3, resumed 2026-12-21
09:32 after a machine restart, an owner checkpoint open:

- 45 agent records, 8 of them failed, all by the turn budget; none of the 8 has a journal entry.
- The first of the 8 is `implement:design-decouple:0`. The resume asked it again (agent
  45). It succeeded: "I made no changes: this slice is already fully implemented and
  committed at HEAD (ae83662 …)".
- The core therefore went to the red check. It got the third recorded shell answer of that
  worktree, a `git symbolic-ref` read, as the check's result, called it `not_red`, and got
  the empty output of a `git reset --hard` as the checkout read. Hence the end: `checkout of
  slice design-decouple before attempt 1: unexpected result (the branch, HEAD and ancestry)`.
- The commits exist to this day on pew's branches: `ae83662`, `413600c`, `997116f`,
  `3ca4abb` (four accepted slices) and the fifth in progress. The result listed eight
  worktrees and no slice.

**Still possible in 0.4.0** (*measured*): a run whose first implementer turn fails, stopped
at three later points (`commit:base:1`, `start:left:0`, `merge-ref:left:0`), ended `failed` three times
out of three with the same message.

**A changed configuration does the same, silently** (*measured*): stop after the cleanup
commit, set `finalizeCleanup` to false, resume. Today the run ends `completed` without a
warning, but the commit with overview, design and plan is missing: `artifacts-commit` was
given the recorded answer of `cleanup-head`.

### C2. A replay enters every worktree again

`store.ts:516`: `access(validated.cwd)` on each `withWorktree`. The run loop enters the
scope before it knows that all its steps are recorded. After the first `git worktree
remove` no resume can succeed.

### C3. Some commands cannot run twice

A shell that was cut after it did its work has no entry and runs again.

### C4. An orderly quit is a cancel

pi's `runtimeHost.dispose()` first aborts the main agent, which aborts the foreground
`workflow` call; only then it sends `session_shutdown`. pew turns the abort into `stopped`
(`host.ts:1437`), which is final, before its own shutdown could write `interrupted`
(`host.ts:1605-1617`). SIGTERM is measured, in RPC mode. Ctrl-C twice, `/quit` and a closed
terminal go through the same function in the TUI (read, not measured).

### C5. The context-token file

`context-tokens.json` is written after pew has recorded the guardian's send. A kill in
between leaves a replayed send without its number, and the run ends with `RESUME_STATE`
(read, not measured: the window is milliseconds).

### Every step of finalize: stop, and resume today

*Measured*: three slices, two of them in a wave, cleanup, artifacts and archive on. "Cut":
the command did its work and pi died before the answer was recorded. "After": the answer
was recorded. A stop *before* a step is a stop after the one above it. The same outcome is
wanted in every row: `completed`, with the same tree as an undisturbed run. Not run:
`cleanup-status` and `cleanup-suite`, and the slice `left` of the removals; of the checks and
ancestry reads one each was stopped.

| step | cut, today | after, today | command changes |
|---|---|---|---|
| cleanup agent | not run | completes | no |
| `cleanup-head`, `-fold`, `-check` | completes | completes | no |
| `cleanup-staged` | completes | completes | no |
| `cleanup-commit` | **cleanup thrown away**, a warning ("nothing to commit") | completes | yes |
| `cleanup-commit-id` | completes | completes | no |
| write worktree | not run | completes | no |
| `artifacts-commit` | **overview, design, plan not committed**, a warning | completes | yes |
| `caller`, `ancestry` | completes | completes | no |
| `branch` | **failed**: "a branch named … already exists" | completes | yes |
| `remove:base` (first), `right`, `@integration` | **failed**: `WORKTREE_FAILED` | **failed**, the same | yes |
| `delete-branch:base`, `right`, `@integration` | **failed**, the same | **failed**, the same | yes |
| `usage` | not run | **failed**, the same | no |
| write archive | not run | **failed**, the same: all work done, only the run's result was not stored yet | no |

With the prototype all 25 finalize stops ended `completed` with the same tree, one
worktree and no branch left over: 13 cut, 7 after the recorded answer, 5 in the gap
between the finished call and our entry. So did 52 more, nearly all before finalize: 49
over the whole run and the 3 of C1, most of them after a failed implementer turn. The
repository's own `checks/real-pew` on the prototype: the run that is ended six times passes,
both `todo` tests pass, and only the two tests that pin today's failure turn red.

## 3. The design

### D1. One record entry per effect (cures C1, C2, C5)

A second registered function, `sdlcEffect`, is the only way an effect runs. The run loop
and the wave branches call it through `ctx.invoke`. pew stores what it returns under
`…/sdlcEffect/occurrence:N` and on a resume returns that without running it
(`host-runtime.ts:343-357,428-430`, `registry.ts:181-194`; documented in pew's
`SKILL.md:154`).

- An entry is `{key, outcome}`. `key` names the effect: kind, label, and session, worktree
  or file names where it has them. `outcome` is the `EffectResult` the core gets, `ok: false` included.
- `CANCELLED` is never an outcome: the function rejects and nothing is stored, as today.
- Only a live effect enters a worktree. Each live effect enters its own scope; the loop no
  longer stays inside one. A replay needs no worktree, no branch and no file.
- `phase` stays outside the record (pew needs the call each time); `runWave` too, its
  branches record their own effects, counted per branch.
- On a resume the key is compared with the asked one. A difference is never fed to the core: see D3.
- *Sessions.* pew counts a handle's turns per invocation, so before the first live send on
  a session the interpreter repeats the replayed sends of that session. pew answers them
  from its own entries, without a model. Measured on an implementer's second turn, inline
  and in a wave, and on a guardian's second consult: the model saw the whole conversation.
- *Context tokens* are part of the outcome. The file and `RESUME_STATE` go. In the
  millisecond gap of C5 the number is `null`, which the rotation rule already treats as unknown.

Cost: shell and agent answers are stored twice, once by pew and once in our entry. The
three-slice run's journal grew from 39 to 92 KB, its duration did not change measurably.
The owner's eight-slice journal (1.6 MB) would be about 3 MB.

### D2. Finalize's commands are safe to run twice (cures C3)

| step | the command also accepts |
|---|---|
| `cleanup-commit`, `artifacts-commit` | its own commit: `git reset -q --soft <tip>` first, then commit again |
| `branch` | the feature branch at the same commit (`partialBranch`'s form) |
| `remove` | a worktree that is gone; one that is half removed, if git's register (`%(worktreepath)` of the branch) says it is this run's |
| `delete-branch` | a branch that is gone |

The guards stay: a worktree on another branch and a foreign directory are still refused.
The six states of `remove` were checked with real git. The inline slice's
`git merge --ff-only` becomes `resetCmd` of `slice-wave.ts`: cut halfway by a power loss,
the merge would refuse its own dirty tree.

Rule for every later stream: *a shell effect accepts the state it leaves behind.*

### D3. A run this build cannot continue asks, and does not end

`call.json` becomes `{call, runId, version}`. When a bound record has another version, or
none (0.4 and older), or when a key differs (D1), the function asks one pew checkpoint
before it does anything else:

> This run was begun by pi-sdlc 0.5.0; 0.5.1 is installed and cannot continue it. To
> finish it, leave this question open, quit pi, install 0.5.0 and resume. Approve: end the
> run. Its finished slices stay on `sdlc/x-partial`.

For a key that differs the text names both steps and says that the configuration or the
build changed since. *Approve* returns `failed` with the same facts. *Reject* waits until pi quits.
Measured with a stand-in for the version: while the question is open, SIGTERM and SIGKILL
both leave the run resumable, and the first version then completes it. The two answers are
not measured.

Versions must be equal, patch level included. It is the one rule that needs no judgement
about which change moves a step. A build that kept its version number is caught by the key.

### D4. The finished slices are always on `<prefix><slug>-partial`

After each acceptance outside a wave, and once after each wave, one new effect `keep:<id>`
moves that branch to the accepted tip with `casUpdateRefCmd` (an update that git refuses
when someone else moved the branch, and that accepts being repeated). Finalize deletes it
once the feature branch exists. Every result that is not `completed` names it in
`partialBranch` and in its message. A refused update is one warning and never fails the run.

This replaces the branch that is made only at a `human_stop` or when a wave fails. The
precheck P8 refuses a launch while the branch exists and says what it holds: merge it or
delete it. Measured: three stops, each left the branch at the last accepted tip, and it was
gone after the resumed run completed.

### D5. A quit leaves the run resumable (cures C4)

When the run's signal aborts while pew's state is not yet `stopped`, the stop was not asked
for in `/workflow` (there pew writes the state first, `host.ts:878-879`); pi-sdlc notes the run. On `session_shutdown` it waits for pew to write
`stopped` and sets the state back to `interrupted`, through pew's exported
`RunStore.updateState`. Measured with SIGTERM during a shell and during an agent: the next
start offered the run and it completed.

The Stop and Esc cases are read, not measured; R6 tests Stop.

It writes a state that pew considers final. That is the one liberty in this design, hence
question 1 in section 9. `/workflow` → Stop stays final. A run ended with Esc is offered again
after the next start; `Skip` and Delete are there for it.

### D6. A resumed run says so

At the first live effect after a replay the run loop calls `ctx.log` once, with the line of
section 1. pew shows it in the run's log and in the transcript.

## 4. Rejected alternatives

| alternative | why not |
|---|---|
| Removal of worktrees as the last effect | `usage`, the archive and pew's own storing of the result still come after it, and there are several removals. Measured: a stop after the very last effect fails today |
| Removal by the host after the result is stored | needs a second, unrecorded life cycle that a crash can skip; cures nothing of C1 |
| The adapter treats a removed worktree as closed | its later live steps are indistinguishable from replayed ones, since the adapter does not know what pew will replay; cures nothing of C1 |
| Record only failed agent calls, in a file of ours | leaves shells answered by position (a changed configuration) and C2; two records that must agree |
| Number shells ourselves, or add the command to compare | pew gives no hook for it; the answer comes back without its command |
| A build hash instead of the version | refuses after a change of a comment, and cannot be named in a message the owner can act on |
| Same minor version is enough | needs somebody to judge each patch; a wrong judgement is C1 again |
| End a run of another version at once | final in pew: going back to the old version would no longer help |
| Freeze the configuration in the launch record | larger, and forbids the useful case (a longer timeout before a resume). The key catches the harmful one |
| Launch in the background, so that a quit is `interrupted` | the owner loses the overview and the checkpoint dialogs in the foreground (README, U15) |
| Only document `Move to background` before a quit | nobody does that before a power cut or a closed terminal |

### 4.1 A run that is dead already

The README gets this command. It lists the finished slices of any run, 0.4 and older too,
until `/workflow` → Delete removes the branches:

```sh
git branch --list 'pi-extensible-workflows/<runId>/*' --format='%(refname:short) %(contents:subject)'
```

## 5. State and format changes

| what | change | compatibility |
|---|---|---|
| pew's journal | one more entry per effect, by pew's own call | pew reads it as any other; `/workflow` works as before |
| `call.json` | `version`, a string | 0.5 reads a record without it as "0.4 or older" and asks. 0.4 refuses a record with it (`not exactly {call, runId}`) and ends `failed`; to be said in the README |
| `context-tokens.json` | no longer written or read | old files are ignored |
| core `RunFacts` | `kept`: the commit `-partial` was last moved to | not stored; a replay rebuilds it |
| `SdlcResult` | no new field; `partialBranch` is set for every end but `completed` | the schema stays |
| registered functions | `sdlcEffect` beside `sdlcHybrid` | shows in pew's catalog as internal; called by a script it throws |

An open 0.4 run cannot be continued by 0.5. It is asked about, not harmed.

## 6. Invariants

- **I1.** The core gets a recorded outcome only for the effect it was recorded for.
- **I2.** A replay calls no shell, no model, no file write, and enters no worktree. The one
  exception is the repeated sends of a session that goes on, which pew answers.
- **I3.** Every outcome the core got before the stop, failures included, it gets again.
- **I4.** `CANCELLED` is never recorded.
- **I5.** Every shell effect may run again on the state it left.
- **I6.** From the first acceptance until the feature branch exists, a branch without pew's
  prefix holds all work accepted up to the last finished wave.
- **I7.** Only an explicit Approve, or `/workflow`, ends a run that this build cannot continue.

## 7. Acceptance criteria

1. **AC-1.** For each finalize step of section 2, a run stopped before, cut in, or stopped
   after it and resumed ends `completed`, with the tree of an undisturbed run, one
   worktree, and no branch but the feature branch.
2. **AC-2.** A run with a failed implementer turn, stopped after that slice was accepted
   and resumed, completes and asks no model anything for that slice.
3. **AC-3.** A resumed run makes no model request whose answer was recorded.
4. **AC-4.** A session that goes on after a resume shows the model its whole conversation
   (implementer inline, implementer in a wave, guardian).
5. **AC-5.** A stopped run rejects with `CANCELLED` and records nothing for the step in progress.
6. **AC-6.** A configuration change that changes the steps leads to the question of D3 with
   both step names; no recorded answer reaches another step.
7. **AC-7.** A record with another version, or none, leads to the question before any agent,
   shell or write. Left open, over a quit and over a kill, the run is resumable by its own
   version. Approve ends it `failed`, naming the branch that holds the finished slices.
8. **AC-8.** After each acceptance (after each wave) `<prefix><slug>-partial` is at the
   accepted tip; it is gone when the run completes; every other end names it.
9. **AC-9.** If the owner moved that branch, the run goes on with one warning and does not touch it.
10. **AC-10.** A launch is refused (P8) while that branch exists, with a message that says what to do.
11. **AC-11.** SIGTERM to pi with the run in the foreground leaves it `interrupted`; the
    next start of the session offers it and it completes. `/workflow` → Stop stays `stopped`.
12. **AC-12.** A resumed run logs one line with the replayed steps, the finished slices and the next
    step; a fresh run logs none.
13. **AC-13.** `remove` still refuses a worktree on another branch and a directory git does not know.

## 8. Plan, tests first

R1 and R3 can start together. R2 needs R1. R4 needs R3 (the same file) and stream G
(`precheck.ts`). R5 and R6 need R2 and both edit `workflow.ts`: one after the other. R7 is last.

| slice | files | tests, red first |
|---|---|---|
| **R1** the record | new `src/adapter/effect-record.ts` (key, function, compare); `test/support/fake-ctx.ts`, `fake-pew.ts` learn `invoke` and answer nested calls as pew does | new `test/effect-record.test.ts`: replays `ok` and failed outcomes without running, rejects `CANCELLED` unrecorded, reports a key that differs, counts per branch |
| **R2** loop, waves, interpreter on the record | `workflow.ts`, `wave-runner.ts`, `interpreter.ts`, `context-tokens.ts` (the file part goes), `activate.ts` | `workflow.test.ts`: the "known limit" cases turn into AC-1; a failed turn before the stop (AC-2); no `withWorktree` in a replay (I2). `interpreter.test.ts`: repeated sends (AC-4). `wave-runner.test.ts`, `context-tokens.test.ts`, `activate.test.ts` follow |
| **R3** commands safe to run twice | `phase-finalize.ts`, inline start in `phase-slices.ts` | `machine-finalize.test.ts` and real git through `test/support/git-ctx.ts`: each command twice; `remove` in its six states (AC-13) |
| **R4** the kept branch | `phase-slices.ts`, `phase-adjust.ts`, `phase-finalize.ts`, `state.ts`, `report.ts`; `precheck.ts` and `command.ts` for P8 | `machine-slice`, `machine-wave`, `machine-adjust`, `machine-finalize`: `keep` after each acceptance, dropped at the end, refused (AC-8, AC-9); `precheck-launch.test.ts` (AC-10) |
| **R5** version, question, log line | `launch-record.ts`, `launch-store.ts`, `workflow.ts`, `activate.ts` (passes `VERSION`) | `launch-guards.test.ts`: records with, without and with another version; `workflow.test.ts`: AC-6, AC-7, AC-12 |
| **R6** quit | `activate.ts`, `workflow.ts` | `activate.test.ts`: only runs cut by a quit are set back, a Stop is not |
| **R7** under the real pew, and the docs | `checks/real-pew/real-pew.test.ts`: the two `todo` tests become normal, the two that pin today's failure go; new: a failed turn before the stop, quit, version, a stop after the last step. README ("Recovery", "Upgrading", artifacts, "Limits"), `docs/runtime-facts.md`, `todo.md` | the check itself; AC-1 to AC-4, AC-7, AC-11 |

Expect most of the test work in R2 and R4: `sim.ts` and `slice-world.ts` see one more effect
per acceptance, and tests that count scope entries change.

Other streams: new effects of W and S go through the record without extra work; they
follow the rule of D2. Nobody here touches `text.ts` or the package version.

### Order of value

| | slice | why |
|---|---|---|
| must be in 0.5 | R1, R2 | the lost slices, and finalize |
| must be in 0.5 | R3 | without it a cut finalize still fails or drops the cleanup |
| must be in 0.5 | R5 | 0.5 cannot continue a 0.4 run; without the question it would start it over |
| should be in 0.5 | R6 | the most common stop; small |
| should be in 0.5 | R4 | the net under everything else |
| can wait | section 8.1 | |

### 8.1 Cancellation: what stays fragile

After R1 to R6:

- **A killed pi leaves its running shell alive** (pew starts it in its own process group).
  A resume within seconds can run the same check beside it in the same worktree. The
  shells are time-bounded. Can wait; the README should say to wait for a long suite.
- **Power loss** can take back the last moments of pew's record, which is written without
  a sync. Repeating one or several steps of a removal is safe (D2); going back past
  `ancestry` when a slice branch is already deleted ends `failed` with the feature branch
  complete. Can wait; a `sync` before the first removal would close it.
- **The owner's checkout.** Finalize ends `failed`, with the feature branch made, if the
  owner's HEAD moved since the launch. A run resumed days later meets this easily. The rule is
  older than this stream. Can wait; "completed with a warning" is worth its own decision.
- **Another session.** pew offers a run only in the pi session that began it
  (`host.ts:1255`). README: reopen that session. Can wait otherwise.
- **`pi-wf-*` workers** stay after a SIGKILL, as the README says. They are pew's.

## 9. Questions only the owner can answer

1. **May pi-sdlc set a run that a quit stopped back to `interrupted` in pew's state (D5)?**
   Recommendation: yes. It uses an exported function of pew, is checked against the real
   pew, and covers the most common way to lose a run. Without it R6 is a README line: move the run to
   the background before you quit.
2. **Is it right that `<prefix><slug>-partial` exists while a run works, and blocks a new
   launch of the same task until you merge or delete it (D4)?** Recommendation: yes. The refusal
   is what keeps a second run from meeting the finished work of the first unnoticed.
3. **Is it acceptable that no run crosses a pi-sdlc update, patch releases included (D3)?**
   Recommendation: yes for 0.5. The run is kept and can be finished by the version that began it.

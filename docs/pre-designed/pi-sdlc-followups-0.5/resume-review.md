# Review of resume.md (stream R), at 387b24b

Verdict: **build with amendments**. D1 is the right core. D3 as written must change (B1); H1 to H4 belong in the text before R1 starts.

How: an own prototype of D1, D3 and D5 in a copy of the package, run under the real pi 1.10.0 and pew 6.4.0 with
`checks/real-pew/world.ts` (scripted models), plus pew's own `withWorkflowFunctions` and `RunStore` driven directly, plus git 2.56.1.
Spikes deleted. No file of the repository changed. *Measured* = I ran it; *read* = source only. `pew:` = the pinned 6.4.0 `src/`.

## Blocker

**B1. The question of D3 makes the old version hang (measured).** Version A killed before the design approval; version B asks its
pew checkpoint, the question is left open, pi killed; A resumed. A asked its own two questions, both were answered, then nothing for
240 s: state `awaiting_input`, `journal.awaiting` still holds `checkpoint/sdlc-version`. Cause: `pew:host.ts:918,954` leave
`awaiting_input` only when *no* checkpoint waits, and nobody ever answers B's. This is the way the question itself recommends. The
design's measurement most likely had no owner question after the return.
Reject is no better (measured): the answer is journaled, so the next start of B shows no dialog and the run stands at `running`.
*Amendment:* ask with pi's own dialog (`ctx.ui.select`, kept from `session_start`), not with a pew checkpoint: nothing enters the old
run's journal. Measured: question open, killed, A resumed and completed. Without a UI: `ctx.log`, then wait. "Keep it" waits until pi
ends and is asked again at the next start. AC-7 needs a case where the old version has an owner question still to come.

## High

**H1. The key (D1) is too weak (measured).** `featureBranchPrefix` changed after the `branch` step was recorded: the run ends
`completed` and names `other/add-a-context-flag`, which does not exist (the branch is `sdlc/...`). The review of stream W reports the
same for a replaced scoring command, and an old Reject answering a different question. I1 is not held. What the key should hold:

| effect | in the key | not in the key, why |
|---|---|---|
| shell | label, worktree, SHA-256 of the command text *before* its wrapper | timeouts. The wrapped text holds `timeout -k 10 900`: hashing it refused a longer `checkMs` (measured) |
| agent | label, step, session, worktree, schema name | prompt, model, guides, retries, timeouts: another model's answer is still the answer to this step |
| checkpoint | name, SHA-256 of prompt and context | `view` (a path) |
| writeFiles | target, worktree, file names | contents (they follow from recorded answers and the configuration) |
| evidence, openWorktree, usage | label or name | |
| runWave | see H4 | |

`ShellCommand` needs a field with the unwrapped text, set by `checkCmd`, `userCheckCmd`, `readCmd`, `gitCmd`: `core/commands.ts` and
`types.ts` are missing in R1's file list, and stream W edits both. Measured with the timeout number taken out before hashing: a doubled
`checkMs` resumes and completes, and the repository's run that is ended six times gives the same commits, result and usage, so
command texts are stable over a replay. A changed model with the label key also completes.
The command that times out (W's finding a) is cured by D1 itself: a failure is an entry.

**H2. A shell that the shutdown kills is recorded as an answer, and the run ends `failed` (measured, 3 of 4).** systemd ends a
unit by SIGTERM to all its processes. In a run that was resumed once (or moved to the background) pew writes `interrupted` first and
aborts the signal after (`pew:host.ts:1613-1614`); in between the killed shell resolves and pew journals it (`:665`). The resume
replays that: "git HEAD of slice base (attempt 0) was ended by a signal", "git status ... exited 143", "removing the worktree of slice
base failed: git was ended by a signal". Our entry was not written; pew's own inner entry is enough. In a run still in the
foreground 5 of 5 held. Simulated: SIGTERM to pi, then at once to the shell's group; no real systemd.
*Amendment:* when a shell answers `exitCode` null or 143, `sdlcEffect` asks once more in the same invocation (I5 allows it): at a
shutdown pew refuses the second call with `CANCELLED`, on the resume it is live. Measured: the same three cases complete.
AC-11 needs this case; section 1 promises it ("shutting the machine down").

**H3. The text does not say through which context an effect runs, and the wrong one is C1 again (measured on pew's code).**
- Shells, checkpoints, agents without a session: the context `sdlcEffect` is *given*. Through the outer context pew's counter does not
  advance in a replay (`pew:host-runtime.ts:409`): after two recorded shells the third answered with the first one's output, silently.
- Sessions: the *outer* context, because a handle dies with its invocation. Without the repeated sends the third send returned the
  first send's answer, with no model call and no error.
*Amendment:* two sentences in D1, and a small check against pew's real `withWorkflowFunctions` and `RunStore` (10 s, no pi).
`fake-ctx.ts` is written by the same hand as the code and would agree with a wrong reading.

**H4. The composition of a wave is not recorded (measured).** Four slices, wave {left, middle, right}, stopped while left lands,
`slices.maxParallel` set to 2, resumed: `right` was finished, is reset and paid again (6 model requests), no question, `completed`. Neither
key sees it: the new wave has another structural path, where nothing is recorded. Breaks AC-6 and I3.
*Amendment:* one entry before the branches start, key `runWave <index> <ids>`.

## Medium

- **M1. D5 revives a run that the owner cancelled (measured).** Esc, 20 s of further work, quit: `interrupted`, offered (here resumed) at the
  next start. The provider error dialog's stop aborts the same way (`pew:host.ts:1286,1417`; read). In a quit the abort came 0.2 s before
  `session_shutdown`. *Amendment:* set back only when the abort is less than about 10 s old. Also: note a run only while its state is
  running, paused, pausing or awaiting input (else, with pew's handler first, the wait for `stopped` never ends), and bound the wait.
- **M2. D4 moves a branch that may be checked out (measured).** `update-ref` moves it under the owner's `git worktree add ../look
  sdlc/x-partial`: his tree then shows the next slice as deleted, a `commit -a` reverts it; the final delete leaves him on a branch without
  commits. `git branch -f` refuses this, `update-ref` does not. *Amendment:* when `%(worktreepath)` is set, skip with the one warning, for the
  move and the delete.
- **M3. D4 names branches that do not hold the work (read).** "Every result that is not `completed` names it" is wrong after the
  `branch` step (deleted by then; `remove`, `usage` or a moved HEAD can still fail the run) and after a refused update (it may be a second
  run's with the same slug, or the owner's). *Amendment:* `partialBranch` only while the last `keep` or a repeat of it succeeded at the
  current tip; after `branch` the message names the feature branch. AC-8, AC-9 accordingly.
- **M4. A key that differs inside a wave (read).** `wave-runner.ts:213` turns every error of a branch into a `BRANCH_THROWN` outcome: the core
  would get the mismatch as a slice's failure. Treat it as a cancellation is treated: all branches stop, then the run loop asks.
- **M5. Stale lock files (measured).** After a power cut in `git add` or `commit`, `index.lock` stays; `add` and `reset` then exit 128 and the
  run ends `failed`, for good. I5 does not hold for it; 8.1 does not name it. Either remove the lock of the run's own worktree before the
  first live effect of a resume (pew's worktrees are nobody else's), or say so in 8.1.
- **M6. `remove`, half done (measured).** `git worktree remove --force` refuses a tree without its `.git`, and works once the directory
  is gone. So: `rm -rf` of the registered path, then `worktree remove --force`. Never `git worktree prune`: it also dropped the owner's
  worktree whose directory was away for a moment.
- **M7. Two rules the core keeps today and nothing states.** (a) Checkpoint names are unique in a run: pew counts repeats per process
  (`pew:host.ts:932-936`), so a repeated name after a replay gets the first answer. (b) A session has no send after a failed one (true for
  attempts and the guardian's rotation; read): measured on pew, a repeat of a failed send asks the model again. Property tests in
  `machine-properties.test.ts`; the recorder refuses (b) loudly.

## Low

- pew reads and writes the whole journal per entry: at 3.2 MB 60 ms per replay, 164 ms per write (machine under load). Two of each per effect.
- pew's catalog has no hidden functions (`registry.ts` allows `description, input, output, run` only): the model sees `sdlcEffect`. Keep
  the description to one short line.
- `/workflow` groups agents by breadcrumb: those with a session show `sdlcHybrid`, the others `sdlcHybrid > ...`. Pass the effect's
  label to `invoke` or accept it.
- In the gap between pew's entry and ours no key is compared. Needs a cut in milliseconds and a changed configuration.
- "CANCELLED is never recorded": make it "no failure is recorded once the signal has aborted".

## Held

- D1 end to end: the run ended six times (SIGKILL, SIGTERM, wave, landing, consult): same commits, result and usage. A removed worktree no
  longer breaks a resume.
- Identity in `parallel`: counted per branch; branches that finish in another order after the stop get their own answers.
- No deadlock: `invoke` takes neither a scheduler slot nor a lifecycle entry; agents, shells, checkpoints and `withWorktree` run inside.
- An owner question inside an invoke: killed or SIGTERMed, asked once more per start, the answer counts, the run completes.
- D5 by SIGTERM in a shell and at an open question; the write comes after pew's (pi waits for the tool call before `session_shutdown`).
- D5 without a write: I found no documented way. Detaching is only in `/workflow`; `workflow_resume` and `workflow_retry` refuse `stopped`.
- Commit again after `reset --soft`: safe (measured). `branch` accepting the same commit hides nothing harmful (read): the content is the same, and P8 keeps out a foreign branch at launch.

## Plan

- H1 widens R1 to `commands.ts` and `types.ts`: after stream W. R4 also meets stream G in `state.ts`, `report.ts`, `command.ts`, `precheck.ts`.
  `activate.test.ts:155` pins the function list.
- R3 alone changes nothing a user sees, but is independent and can go first.
- Tests that pass without the behaviour: AC-7 without a later owner question (B1); AC-11 without a run resumed before (H2); AC-6 with a
  changed label only (H1, H4); everything about identity on `fake-ctx.ts` only (H3).
- What I would cut: D4's update per acceptance (the largest test churn, M2, M3, and it blocks a relaunch). Make today's `-partial` at *every* end
  that is not `completed` instead; for a run that never ends, 4.1's command lists the slices.

## Not checked

Real systemd, a real power cut, the TUI (Ctrl-C, `/quit`, a closed terminal), `/workflow` Stop, `/reload` and `/new` with D5, several runs at
once, D4 as code in a run, worktrees half removed other than M6's two states, pew's budgets (the launch sets none), macOS.

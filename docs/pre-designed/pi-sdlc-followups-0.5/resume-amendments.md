# Stop and resume: binding amendments to `resume.md`

From the independent review (`resume-review.md`, with the measurements). Where this file
and `resume.md` differ, this file holds.

- **A1 (H1) The key.** As in the review's table: a shell by label, worktree and SHA-256 of
  the command text before its wrapper; an agent by label, step, session, worktree and schema
  name; a checkpoint by name and SHA-256 of prompt and context; `writeFiles` by target,
  worktree and file names; the rest by label or name. Timeouts, models, prompts and
  guides are not in it: changing them before a resume is allowed. `ShellCommand` gets a field with
  the unwrapped text, set by every wrapper in `core/commands.ts` (also `boundedReadCmd`).
  The host hashes, the core stays pure.
- **A2 (H2) A killed shell.** (Changed while building: a repeat in the same invocation covers one
  shutdown. At the second one in the same shell its answer was recorded as the command's own: 3 of
  16 runs under the real pi paid for a fix turn that nobody needed.) If a shell answers `exitCode`
  null or 143, its entry is marked `again` and the same effect is asked as the next entry, with the
  same key, by this process or by the next one. Only when it is killed twice in one process, with no
  stop in between, is that its own answer. On a replay the marks alone decide. At most two live runs
  per process; a command that ends itself with 143 costs one more run. Every shell effect may run
  twice (I5). Known limit: if pi dies in the milliseconds between pew's entry of a killed shell and
  ours, the next process takes pew's answer for a kill of its own; if a shutdown then ends the shell
  again before pew hears of it, that 143 is recorded, and the step counts as failed.
- **A3 (H3) The context.** Shells, checkpoints, worktrees and agents without a session run
  through the context that `sdlcEffect` is given; sessions through the outer one. A test drives
  pew's real `withWorkflowFunctions` and `RunStore` for this, not the fakes alone.
- **A4 (H4) A wave's composition** is one entry before its branches start: the wave's number and
  its slice ids in order. Another composition on a resume is a mismatch.
- **A5 (B1) D3 asks with pi's own dialog** (`ctx.ui.select`), never with a pew checkpoint, so that nothing
  enters the other version's journal. "Keep it" waits until pi ends and asks again at the next
  start. Without a UI: `ctx.log`, then wait. AC-7 has a case with an owner question still to
  come in the old version.
  (Changed while building: a run of 0.4 may not resume in 0.4 either (C1, C2), so its question says when, and gives two lines that
  put a branch of the owner's own on the accepted slices first. From 0.5 on `version` and `call.args.nonce` keep their places in
  `call.json`: a record in another shape is asked about by its version, and nothing else of it is used.)
- **A6 (M4) A mismatch inside a wave** stops all branches like a cancellation, then the run loop
  asks. It never reaches the core as a slice's failure.
- **A7 (H1, H4, "CANCELLED")** No failure of any kind is recorded once the run's signal has aborted.
- **A8 (M7) Two rules get property tests** in `machine-properties.test.ts`: checkpoint names are
  unique in a run; a session gets no send after a failed one. The recorder refuses both loudly.
  (The first did not hold: `sdlc-adjust` was asked twice, and after a resume pew would have answered
  the second question with the first Yes. The second one is `sdlc-adjust-assess` now.)
- **A9 (D4 is cut.)** No `keep` effect, no branch that moves while a run works. Instead today's
  `<slug>-partial` is made at *every* end that is not `completed`, if a slice was accepted and the
  feature branch does not hold it. `partialBranch` names it only if this run made it or it is
  at the run's tip; after the `branch` step the message names the feature branch. A run that
  never ends is resumed; for a dead one the README's command (4.1) lists the slices. AC-8 to
  AC-10 become: every such end names a branch that holds the accepted work, or says that none
  could be made; the launch refuses while that branch exists. (Reason: the branch could be checked out by the
  owner and move under his work, it could be named without holding the work, and it cost the most tests.)
- **A10 (M1) D5** sets a run back only if its abort is less than 10 s old, notes a run only while it
  is running, pausing, paused or awaiting input, and waits for pew's `stopped` for a bounded time.
  It is built only if the owner agrees (question 1).
  (Changed while building: pew's own event tells an aborted call from Stop, not the state read at the abort, which is still
  `running` while a Stop is being written. The 10 s count from that event, which follows the abort at once. `/new`, `/resume` and a
  fork lose the run as a quit does, so they are treated as one, but for a run that Esc stopped before: pi says that it will leave
  before it aborts, so no clock is needed there. `/reload` cannot cut a run.)
- **A11 (M5) A stale `index.lock` or `HEAD.lock`** in a worktree of the run (never the owner's checkout) is removed before the
  first live effect that uses that worktree after a replay.
- **A12 (M6) `remove`** half done: `rm -rf` of the registered path, then `git worktree remove --force`. Never
  `git worktree prune`.
- **A13** The description of `sdlcEffect` is one short line; its breadcrumb is the effect's label if
  `invoke` takes one.

## The owner's answers (2026-12-25)

- **Q1: yes.** R6 is built, with A10's limits.
- **Q3: yes.** A run is resumed only by exactly the version that began it (D3, A5).
- **Q2: yes, the finished slices are on `<prefix><slug>-partial` while the run works.** This takes back A9's cut, not
  its end rule. **A14** is what holds now:
  - After each acceptance outside a wave, and after each wave that landed something, one effect brings the branch
    to the accepted tip. At every end that is not `completed` A9's rule holds as built (`core/partial-branch.ts`).
  - The reasons for the cut become its rules. The run moves the branch only from the commit where it last put it;
    it never moves or deletes a branch that is checked out in any worktree; it never takes over a branch it did not
    make. What it may not move is one warning, not a failure, and the run goes on.
  - The result, the report and the log name the branch only for the commit it is really at.
  - A run that completes deletes the branch once the feature branch holds the work, under the same rules; if it may
    not, a warning says that the branch is left and that the feature branch has all of it.
  - Every command accepts the state it leaves behind (D2's rule).
  - P8 refuses a launch while the branch exists, and its text is also true for a run that still works or was stopped.

## Order

R3 (running) and R1 with R2 as one stream first. Then R5 with A5, R4 (A9's end rule), then A14, R6 with A10. R7 last.
Stream S needs stream G and touches none of R1 and R2's files but `activate.ts`.

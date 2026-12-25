# A14: the partial branch while a run works — what was built

Rules: `resume-amendments.md`, A9 and A14. Code: `core/partial-branch.ts`; the machine asks, finalize deletes.

## How

- **Bringing it up.** One effect `keep:<slice>:<attempt>`, outside every scope, is the first after an inline acceptance (also the adjustment
  slice's) or after a wave that landed something. The machine asks it, no phase does: it compares the accepted slices before and after a phase's
  step, keeps the answer that was about to be taken, and lets the phase take it again (it is pure) once the branch is told. A step that ends
  the run asks `partial:<slice>:<attempt>` alone, as before.
- **What the run knows** is `RunFacts.kept`: where it may have put the branch last (more than one commit only after an answer that did not
  tell), and why the branch is not right (one text, replaced by each answer, gone after a success). It is the first of the result's warnings.
  Without a `problem` and with one commit in `at`, the branch is there: a result made outside the machine may name it on that ground.
- **The command** looks at the branch and compares, then `git branch -f` from a commit of its own, or plain `git branch` from none or from
  anybody else's, which git refuses. `git update-ref` was not used: it compares atomically, but the only look at checkouts it leaves to the script
  (`%(worktreepath)`) is empty while a branch is rebased; `git branch -f` and `-D` refuse that, too, in the process that writes. What
  remains: a ref that somebody moves, without having it checked out, between the look and the write. Its commit is in the branch's reflog (not
  after the deletion).
- **A symbolic ref** of the name is somebody else's, whatever it points to: `git branch` would write through it (into a checked-out branch too,
  and it makes the branch of one that points to none). The look says `symref`, and git is not asked.
- **Deletion**: `delete-partial:-:0`, directly after the feature branch was made and before anything of the run is removed, also when the
  caller's checkout has changed and the run then fails. The same shell asks that the feature branch is there and holds the accepted tip: it
  was made an effect ago, and the owner may have deleted it since (a stop between the two). Its failure is a warning. A run that never made
  the branch asks nothing and drops what it knew of the name: beside the feature branch there is nothing to say of it.
- **Cost**: three git processes an acceptance, about 60 ms on a busy machine.

## What is said

`X` is the partial branch, `T` the accepted tip, `F` the feature branch, `git` git's exit code and words. Bringing it up:

- `partial branch X was not created: git branch exited 128: <git>; commit T holds every accepted slice`
- `partial branch X is gone and was not created again: git branch exited 128: <git>; commit T …`
- `partial branch X is still at commit A: git branch exited 128: fatal: cannot force update the branch 'X' used by worktree at '<path>'; it lacks slices beta, gamma; commit T …`
- `partial branch X is at commit Z, where this run did not put it last, and stays there: git branch exited 128: fatal: a branch named 'X' already exists; it lacks slice beta; commit T …`
  (without "last" when the run never put it anywhere: else the owner may have moved it back to where the run once had it)
- `partial branch X is a symbolic ref, which this run neither moves nor deletes; commit T …`
- `it is not known whether partial branch X was created: <why>; commit T …`, or `… was moved to commit T: <why>; …`

Deleting it:

- `partial branch X was left at commit A: git branch exited 1: error: cannot delete branch 'X' used by worktree at '<path>'; feature branch F holds every accepted slice`
- `partial branch X was left at commit Z, where this run did not put it last; feature branch F …`
- `partial branch X was left: it is a symbolic ref, which this run neither moves nor deletes; feature branch F …`
- `partial branch X was left at commit A: feature branch F is not there or does not hold commit T, which holds every accepted slice`
- `it is not known whether partial branch X was deleted: <why>; feature branch F …` (also for a failure that does not say where the branch
  is: a branch that is gone is a success)

The feature branch: `it is not known whether the feature branch F was created: <why>`.

A run that made the feature branch keeps no warning about a partial branch it never made; one that deleted its own has none, even if the last
slice was not on it.

The refusal of a launch (P8) says which runs go on: what `/workflow` offers to resume, an interrupted one among them; a stopped or ended one
does not, and its branch is the owner's. It offers `git branch -d`, and names `-D` as what loses work. The README's command for a run that
died leaves out what the checkout's HEAD holds (`--not HEAD`: an earlier, merged run of the same slug has the same subjects) and fixes the
pattern type (`-E`, against `grep.patternType`); a test runs it as written. It is `ownBranch` in `core/cannot-continue.ts`, which the question
about a run of 0.4 has too.

## A run that its owner ends at a resume (R5)

It has replayed only a part of its record, so it may have accepted more slices, and have brought the branch further on, than the core
knows by then (`RunFacts.behind`). It may even have made the feature branch and deleted the partial one. So its last command looks at the
feature branch first: if that holds the known slices, no partial branch is made beside it, and the result names the feature branch. Else it
takes a partial branch that holds them for right and leaves it where it is; it makes one that is gone, moves one from where the replay knows
it, and else leaves it with a warning, which speaks of "every slice accepted before this step". The ledger files are not written: they may
hold decisions that the replay has not come to. At another version, or without a usable configuration, the core never ran: no branch is
touched. In every case the message has one command that lists the feature branch, the partial branch and the run's own ones, and says which
to look at first.

## Not covered

- The race above, by a test of its own (a checkout in that instant is tested).
- The adapter's own end of a run that cannot go on (`cannotGoOn`) does not name the branch, though it may be there.
- The refusal of a launch (P8) cannot tell whose the branch is; it names the cases.

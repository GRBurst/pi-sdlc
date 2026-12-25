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
- **Deletion**: `delete-partial:-:0`, directly after the feature branch was made and before anything of the run is removed, also when the
  caller's checkout has changed and the run then fails. Its failure is a warning.
- **Cost**: three git processes an acceptance, about 60 ms on a busy machine.

## What is said

`X` is the partial branch, `T` the accepted tip, `F` the feature branch, `git` git's exit code and words. Bringing it up:

- `partial branch X was not created: git branch exited 128: <git>; commit T holds every accepted slice`
- `partial branch X is gone and was not created again: git branch exited 128: <git>; commit T …`
- `partial branch X is still at commit A: git branch exited 128: fatal: cannot force update the branch 'X' used by worktree at '<path>'; it lacks slices beta, gamma; commit T …`
- `partial branch X is at commit Z, where this run did not put it, and stays there: git branch exited 128: fatal: a branch named 'X' already exists; it lacks slice beta; commit T …`
- `it is not known whether partial branch X was created: <why>; commit T …`, or `… was moved to commit T: <why>; …`

Deleting it:

- `partial branch X was left at commit A: git branch exited 1: error: cannot delete branch 'X' used by worktree at '<path>'; feature branch F holds every accepted slice`
- `partial branch X was left at commit Z, where this run did not put it; feature branch F …`
- `it is not known whether partial branch X was deleted: <why>; feature branch F …`

The feature branch: `it is not known whether the feature branch F was created: <why>`.

A completed run that never could make the branch keeps the warning `was not created`; one that deleted it has none, even if the last slice was
not on it.

## Not covered

- The race above, by a test of its own (a checkout in that instant is tested).
- The adapter's own end of a run that cannot go on (`cannotGoOn`) does not name the branch, though it may be there.
- The refusal of a launch (P8) cannot tell whose the branch is; it names the cases.

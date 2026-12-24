# Package 2B-1: amendments from the pre-implementation review

These override `spec.md`, `plan.md` and `instructions.md` where they differ. The design is unchanged.

## Process (all tasks)

- No harness tools (`plan_request`, `start_branch`, ...): one git worktree per stream under `<repo>/.worktrees/`,
  branched from `feat/wavefront-2b1`.
- Tests first: see them fail, then implement. M1.T3's tests are written with M1.T1 and M1.T2, not after them. Commit only
  green (`git -c commit.gpgsign=false commit`), one commit per task, never push.
- `git add` new files **before** any `nix build` (the flake sees tracked files only).
- Every task ends with `nix build --no-link .#checks.x86_64-linux.{typecheck,core-purity,boundary}` and the full test
  suite (`node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts`, about 4 minutes), besides its own check.
- The four streams touch disjoint files, so they run in parallel; M3's `dependsOn` is not needed.

| Stream | Tasks | Files (under `packages/pi-sdlc/`) |
| :-- | :-- | :-- |
| A | M1.T1–T3 | `src/core/merge-queue.ts`, `test/merge-queue.test.ts` |
| B | M2.T1, M2.T2 | `src/adapter/wave-runner.ts`, `test/wave-runner.test.ts` |
| C | M3.T1 | `src/core/state.ts`, `test/state.test.ts`, `test/report.test.ts`; the stale "50 KiB" in a comment of `src/core/decode.ts` and in a test title of `test/machine-design.test.ts` |
| D | M3.T2 | `test/support/ac4-properties.ts`, `test/machine-properties.test.ts` |

## Spec corrections

- **NUL bytes.** `spec.md` and `plan.md` hold raw control characters: `" "` around a separator in §2.3 is a NUL, and the
  class in §2.2.2 is `[\x00-\x1f\x7f]`. Sources and tests write escapes (`"\u0000"`), never the raw byte: git and grep
  take a file with one for binary.
- **§2.2 `mergeTreeCmd`** takes the slice as a full `refs/heads/...` ref (`isSafeBranchRef`) or an OID and refuses a short
  name: git prefers a tag of the same name, and the merge then comes out clean without the slice's work.
- **§2.2 `casUpdateRefCmd`** is `git update-ref --no-deref <ref> <new> <old>`: a branch that is a symbolic ref to `main`
  would else move `main`. An all-zero `newOid` (git deletes the ref) is a `RangeError`; an all-zero `expectedOldOid` (the
  ref must not exist) is allowed.
- **§2.3 ls-files entries:** the path group also matches line ends (`s` flag); with `-z` a path is raw.
- **§2.3 exit 1 without a tree is no conflict.** An unknown branch or OID also exits 1 (git 2.56.1), with an empty stdout
  and `merge-tree: <ref> - not something we can merge` on stderr. So: exit 1 and no valid OID in `tokens[0]` →
  `{ kind: "infra_error", exitCode: 1, message: <stderr, else a fixed text> }`. A conflict always has its tree:
  `treeOid: string`, not `string | null`. Exit 1 **with** an OID is always a conflict, also with empty file info.
- **§2.4 `failureSignature` without paths:** the type of the first message whose `conflictType` starts with `CONFLICT`
  (`messages[0]` can be `Auto-merging`), else `tree`. git's strings vary: `CONFLICT(directory rename unclear split)` has
  no space.
- **§2.3 test:** besides hand-written strings, the parser and `mergeTreeCmd` are checked against the real `git merge-tree`
  (clean, content conflict, a path with a space or a non-ASCII letter, a directory-rename split with empty file info, a
  bad ref → `infra_error`) in a scratch repository
  (`test/support/git.ts`).
- **§3.1.1 session ownership is decided from the ids, not by who comes first.** A `sessionOwner` map filled while the wave
  runs refuses whichever branch comes second: that depends on the timing, and a replay of the journal may refuse the
  other one (the runner already judges shared agent labels after the wave for this reason). Rule: the owner of a session is
  the branch of the wave with the **longest** id for which `isAllowedBranchSession(id, session)` holds; any other branch
  that asks for it is refused with `INVALID_WAVE_EFFECT` before `interpret`. Two ids that both own a session by prefix
  are never of equal length, so the owner is unique and every collision is covered. With branches `a` and `a-b`,
  `a-b-a0` is always `a-b`'s, in either order. The core's names (`<id>-a<n>`, `<id>-f<n>`) are never refused by it.
- **§3.1.1, AC-5: no guardian with a session in a branch**, not even with a session of the branch's own: the interpreter
  keeps the context tokens of such sends in one file of the run, and two branches would lose an entry. Without a session
  a guardian step is allowed.
- **The shared-label check** counts turn tokens, and an agent's token is `session ?? label` (`interpreter.ts:182`):
  `usesLabel(e.session ?? e.label)`.
- **§3.1.1 `breach`** takes the worktree name today, not the branch; its signature changes as needed.
- **§3.1.2 `CANCELLED` does not survive pew's `parallel`.** `hostParallel` (`pew:host-runtime.ts:226-248`, copied by
  `fake-ctx.ts`) turns every error that is no pew `WorkflowError` into `INTERNAL_ERROR`, and waits for the siblings. A
  `WaveCancelledError` thrown by a branch would come back as a failed wave. So `executeWave` keeps the first
  cancellation a branch threw beside the call and, when `ctx.parallel` rejects, rethrows that. A cancelled wave starts no
  further effect in the other branches either: `answer` and `enter` check it where they check the signal.
  In `answer`, `signal?.throwIfAborted()` stays before the `CANCELLED` check (`test/workflow.test.ts` relies on it). A
  sibling already waiting for a lane may still reach pew; the promise is "no further effect is asked for".
- **§3.1.2 `enter`:** its own `catch` turns a `CANCELLED` from `withWorktree` into a failed outcome; it rethrows too.
- **§3.2 the record of the allowance** is a failing one, the larger case: both records of a slice with a 64-hex
  `artifactSha256`, a 9-digit `durationMs`, `command` and `skipReason` null, the longest status its scope can have and a
  `failureSignature` of 128 bytes and a `gateId` of 64 (JSON bytes, both). It fits: about 85 KB of the 90112 bytes.
- **§3.2 delivery:** nothing cuts the result, but pew sends a result over 50 KiB (pretty-printed) as a descriptor with its
  `resultPath` instead of inline (`pew:host-delivery.ts:194-200`). `state.ts` says so next to the constant.
- **§3.3 `fieldsOf`:** AC15 compares runs with the guardian on and off without prompts, evidence contents or file contents.
  The branch trace there puts each effect through `fieldsOf` itself; only `nondeterminism` compares the whole effects.
  `traceWaveEffect` is exported from `test/support/ac4-properties.ts`. An `advance` that throws on a synthetic answer is a
  step of the trace (`threw: <message>`), not a failure of the harness. Of a finish, `fieldsOf` takes only status and code.
- **§3.3 the synthetic answers** depend on the effect, not on the step number: a real branch ends at once on an answer of
  the wrong shape, and the trace would show nothing. `traceWaveEffect(effect, answer?)` takes a function
  `(e: Effect, branch: string) => EffectResult`, by default a deterministic one with an answer of the right shape per effect kind and
  agent schema (reuse `sim.ts`'s happy world where it can be had without an import cycle). The step cap is 64, not 16: a
  slice of today takes 15 effects when all goes well. Each effect is copied when it is recorded, the answers are frozen,
  and the default trace is kept per effect object (`WeakMap`). `nondeterminism` also steps the branches under the answers of
  `WAVE_SCRIPTS` (every shell fails, every agent fails), which are not kept.
- **§3.3 the harness compares, it does not judge:** it has no firewall. A foreign session, a checkpoint or a worktree that
  was never opened is traced like any effect, where the runner fails the branch.

## Prerequisites for 2B-2

- **Landing order.** In a checkout that has the integration branch checked out, `casUpdateRefCmd` followed by
  `ffIntegrationCmd` loses the slice without an error: the ref moves under the checkout, the merge says "Already up to
  date", the index stays old, and the next `git add -A` and commit (pew makes one after every agent,
  `pew:store.ts:746-754`) removes the slice's files. The other order makes the CAS fail. The order that works (git 2.56.1):
  `detachCheckoutCmd(<old>)`, `casUpdateRefCmd`, `ffIntegrationCmd(<new>)`, then check the branch out again. 2B-2 needs a
  test on real git for it, and a command for the last step.
- **At most two records per slice** fit the allowance. The classifiers offer three (slice gate, merge-tree, integration
  gate): with three at the allowance the result has about 92800 bytes without warnings, 90112 are allowed. Keep two, or
  raise the budget first.
- The rules for what a branch may ask for are tested through `executeWave`, not through the replay harness (above).
- `classifyMergeTreeCheck` puts a path into `failureSignature` unclipped. Whoever writes a `CheckRecord` into the result
  must bound `failureSignature` to 128 and `gateId` to 64 JSON bytes (the allowance in `state.ts`).
- A slice that pauses in one wave and goes on in a later one must not use its session name again: `handleFor` returns the
  handle of the first wave, and pew refuses a send from another structural path (`pew:host-runtime.ts:388-389`).
- `phase-finalize.ts:218` still says "50 KiB" in a comment (the file is out of scope here).
- `packPlanWaves` replaces the `dependsOn` of **every** slice after the accepted ones, as `phase-adjust.ts` does for its one
  adjustment slice: with more than one, the dependencies among them are lost. Use it with at most one trailing slice.
- `hasSubmoduleConflict` also looks at message texts, and those quote file names: it chooses a signature, never a verdict.

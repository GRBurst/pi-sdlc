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
- **§2.3 ls-files entries:** the path group also matches line ends (`s` flag); with `-z` a path is raw.
- **§2.3 test:** besides hand-written strings, the parser and `mergeTreeCmd` are checked against the real `git merge-tree`
  (clean, content conflict, a path with a space or a non-ASCII letter, a bad ref) in a scratch repository
  (`test/support/git.ts`).
- **§3.1.1 session ownership is decided from the ids, not by who comes first.** A `sessionOwner` map filled while the wave
  runs refuses whichever branch comes second: that depends on the timing, and a replay of the journal may refuse the
  other one (the runner already judges shared agent labels after the wave for this reason). Rule: the owner of a session is
  the branch of the wave with the **longest** id for which `isAllowedBranchSession(id, session)` holds; any other branch
  that asks for it is refused with `INVALID_WAVE_EFFECT` before `interpret`. Two ids that both own a session by prefix
  are never of equal length, so the owner is unique and every collision is covered. With branches `a` and `a-b`,
  `a-b-a0` is always `a-b`'s, in either order. The core's names (`<id>-a<n>`, `<id>-f<n>`) are never refused by it.
- **§3.1.1 `breach`** takes the worktree name today, not the branch; its signature changes as needed.
- **§3.1.2 `CANCELLED` does not survive pew's `parallel`.** `hostParallel` (`pew:host-runtime.ts:226-248`, copied by
  `fake-ctx.ts`) turns every error that is no pew `WorkflowError` into `INTERNAL_ERROR`, and waits for the siblings. A
  `WaveCancelledError` thrown by a branch would come back as a failed wave. So `executeWave` keeps the first
  cancellation a branch threw beside the call and, when `ctx.parallel` rejects, rethrows that. A cancelled wave starts no
  further effect in the other branches either: `answer` and `enter` check it where they check the signal.
- **§3.1.2 `enter`:** its own `catch` turns a `CANCELLED` from `withWorktree` into a failed outcome; it rethrows too.
- **§3.2 the record of the allowance** is a failing one, the larger case: both records of a slice with a 64-hex
  `artifactSha256`, a 9-digit `durationMs`, `command` and `skipReason` null, the longest status its scope can have and a
  `failureSignature` of 128 bytes.
- **§3.3 `fieldsOf`:** AC15 compares runs with the guardian on and off without prompts, evidence contents or file contents.
  The branch trace there puts each effect through `fieldsOf` itself; only `nondeterminism` compares the whole effects.
  `traceWaveEffect` is exported from `test/support/ac4-properties.ts`. An `advance` that throws on a synthetic answer is a
  step of the trace (`threw: <message>`), not a failure of the harness.

## Prerequisites for 2B-2

- `classifyMergeTreeCheck` puts a path into `failureSignature` unclipped. Whoever writes a `CheckRecord` into the result
  must bound `failureSignature` to 128 bytes and `gateId` to the allowance in `state.ts`.
- `phase-finalize.ts:218` still says "50 KiB" in a comment (the file is out of scope here).

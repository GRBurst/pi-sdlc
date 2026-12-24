// One slice in a wave (amendments C4, C5, C10, C11): which open slices share a batch, how a branch gets the slice's tree onto the
// integration tip, and the branch itself, a machine that runs the slice's attempts (`slice-attempt.ts`) in its worktree until
// the slice is accepted, waits for answers, stops or fails.
//
// A branch knows nothing of its siblings and changes no fact of the run. What its attempts add to the run (questions, evidence,
// flags) it gathers and returns with its end, as JSON: the barrier (`slice-barrier.ts`) enters it for all branches in one fixed
// order, so that no order in which they ran can show. A new wave is a new session (C11), so whatever a branch needs of the
// one before it is in its start.
//
// The tree. A slice begins on the tip with a guarded reset. Work that goes on (its questions were answered, or the merged tree
// failed) is carried there in two shells: the first makes one commit of it on the old base and prints its id, the second resets the
// branch to the tip and stages that commit's changes. One shell would lose the work when pew runs it again after a cut: its
// `git add -A` would then find the tip's own tree.
// Pure: no node, pi or pew imports; states and payloads are plain data.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand, ShellOutput } from "./commands.ts";
import { clip } from "./decode.ts";
import type { AskedTurn, AttemptFailure, Where } from "./slice-attempt.ts";
import type { Slice } from "./types.ts";
import { normalizeOwnedPath, ownedPaths } from "./waves.ts";

/** How the next branch of a slice starts. `fresh`: red first on the tip, for the first time or begun again. `resume`: the turn that
 * asked, `text` following its own prompt. `rework`: a fix for `fail`. The base in `w` is the commit the slice's tree stands on; the
 * branch moves it to the tip. */
export type BranchStart =
  | { readonly kind: "fresh"; readonly w: Where }
  | { readonly kind: "resume"; readonly turn: AskedTurn; readonly text: string }
  | { readonly kind: "rework"; readonly w: Where; readonly fail: AttemptFailure };

export const whereOf = (s: BranchStart): Where => (s.kind === "resume" ? s.turn.w : s.w);

/** The slice of attempt `w` begins again, through no fault of the model's: the next attempt, on the same rung, no failure recorded. */
export const beginAgain = (w: Where): BranchStart => ({ kind: "fresh", w: { ...w, a: w.a + 1, red: false } });

// ---- the batch ----

const ORDER: Readonly<Record<BranchStart["kind"], number>> = { resume: 0, rework: 1, fresh: 2 };

/** The starts of the next batch, and those that wait (C4): the resumed first, then the reworked, then the rest, each by id; one is
 * taken iff it owns no path that one taken before it owns, at most `width`. A ruling may have given two slices of a wave one path. */
export function chooseBatch(open: readonly BranchStart[], slices: readonly Slice[], width: number): { batch: BranchStart[]; rest: BranchStart[] } {
  const known = open.map((start) => ({ start, slice: slices[whereOf(start).index] }));
  known.sort((x, y) => ORDER[x.start.kind] - ORDER[y.start.kind] || (x.slice.id < y.slice.id ? -1 : 1));
  const taken = new Set<string>();
  const batch: BranchStart[] = [];
  const rest: BranchStart[] = [];
  for (const { start, slice } of known) {
    const paths = [...ownedPaths(slice)];
    if (batch.length >= width || paths.some((p) => taken.has(p))) {
      rest.push(start);
      continue;
    }
    batch.push(start);
    for (const p of paths) taken.add(p);
  }
  return { batch, rest };
}

/** Whether a ruling's added paths touch `slice`: finished beside them, it was built on a scope that no longer holds. */
export function meetsPaths(slice: Slice, added: readonly string[]): boolean {
  const owned = ownedPaths(slice);
  return added.some((p) => owned.has(normalizeOwnedPath(p)));
}

// ---- the tree of the slice on the tip ----

/** Exit codes of the commands below that git itself does not use. */
const REFUSED = 3;
const CONFLICT = 4;

const refuse = (why: string): string => `{ echo ${q(`${why}: nothing was changed`)} >&2; exit ${REFUSED}; }; `;
const onBranch = (branch: string): string => `[ "$(git symbolic-ref -q HEAD)" = ${q(`refs/heads/${branch}`)} ] || ${refuse(`the checkout is not on ${branch}`)}`;
/** The second `-f` takes nested repositories too, which the first one keeps. */
const toTip = (tip: string): string => `git reset -q --hard ${q(tip)} && git clean -ffdq`;

/** The guarded reset: `branch`, which must be checked out, and its tree at `tip`; what git ignores stays. */
export const resetCmd = (branch: string, tip: string): ShellCommand => gitCmd(onBranch(branch) + toTip(tip));

/** The slice's whole work since `base`, committed or not, as one commit on `base`, whose id it prints. The checkout must be on
 * `branch` and descend from `base`; it stays as it is, but for the index. */
export const carryCmd = (branch: string, base: string): ShellCommand =>
  gitCmd(
    `${onBranch(branch)}git merge-base --is-ancestor ${q(base)} HEAD || ${refuse(`HEAD is not a descendant of ${base}`)}` +
      `git add -A && t=$(git write-tree) && git commit-tree "$t" -p ${q(base)} -m 'sdlc: unfinished work'`,
  );

/** `branch` at `tip` with the changes of the commit `work` staged on it; a conflict leaves the tip's tree. */
export const applyCmd = (branch: string, tip: string, work: string): ShellCommand =>
  gitCmd(
    `${onBranch(branch)}{ ${toTip(tip)}; } || exit $?; git cherry-pick --no-commit ${q(work)}; s=$?; ` +
      `[ $s -ne 1 ] || { ${toTip(tip)} && exit ${CONFLICT}; }; exit $s`,
  );

/** How one of the three commands ended: `refused` (the checkout is out of bounds, `why` says how) and `conflict` left nothing half done. */
export type Move = { readonly kind: "ok" } | { readonly kind: "refused"; readonly why: string } | { readonly kind: "conflict" } | { readonly kind: "failed" };

export function readMove(out: ShellOutput): Move {
  switch (out.exitCode) {
    case 0: return { kind: "ok" };
    case REFUSED: return { kind: "refused", why: clip(out.stderr.trim()) };
    case CONFLICT: return { kind: "conflict" };
    default: return { kind: "failed" };
  }
}

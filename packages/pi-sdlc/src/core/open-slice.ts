// Opening a worktree of the run (spec §9, §5.3; §5.6 (6) for the adjustment slice): `openWorktree` in the worktree's own scope, the
// worktree recorded in the run's facts once pew answers it, then `git rev-parse HEAD` in that scope, which must name the
// launch HEAD. The plan phase opens every planned slice so (`slice-<id>`) and fails the run on a moved HEAD; the adjust phase opens
// the adjustment slice so and runs no adjustment slice on a moved HEAD (H2); the slices phase opens the integration worktree so,
// which is no slice's (`run.integration`, 2B-2). What each does with the verdict is the phase's.
// Pure: no node, pi or pew imports.
import { gitCmd } from "./commands.ts";
import { COMMIT_ID, clip, shellValue, worktreeValue } from "./decode.ts";
import { INTEGRATION_WORKTREE_ID, INTEGRATION_WORKTREE_NAME, sliceWorktreeName } from "./state.ts";
import type { RunFacts, SliceWorktree } from "./state.ts";
import type { Effect } from "./types.ts";

/** The worktree `name` of `id` that an open answered with `value`, or null when that is no worktree `{path, branch}`. */
function worktreeOf(id: string, name: string, value: unknown): SliceWorktree | null {
  const opened = worktreeValue(value);
  return opened === null ? null : { id, name, path: opened.path, branch: opened.branch };
}
const headEffect = ({ id, name }: SliceWorktree): Effect => ({ kind: "shell", label: `slice-head:${id}:0`, worktree: name, ...gitCmd("git rev-parse HEAD") });

/** The open of slice `sliceId`'s worktree (spec §9: in the slice's own scope). */
export const openEffect = (sliceId: string): Effect => ({ kind: "openWorktree", worktree: sliceWorktreeName(sliceId) });

/** The open answered ok with `value`: the worktree joins `run.worktrees` and its HEAD is read in its scope; null when `value` is
 * no worktree `{path, branch}`. */
export function openedWorktree(run: RunFacts, sliceId: string, value: unknown): { run: RunFacts; effect: Effect } | null {
  const opened = worktreeOf(sliceId, sliceWorktreeName(sliceId), value);
  return opened === null ? null : { run: { ...run, worktrees: [...run.worktrees, opened] }, effect: headEffect(opened) };
}

/** The open of the worktree on which the slices of a wave land. */
export const openIntegration: Effect = { kind: "openWorktree", worktree: INTEGRATION_WORKTREE_NAME };

/** The same for the integration worktree: it becomes the run's, at the commit its HEAD read must confirm. */
export function openedIntegration(run: RunFacts, launchHead: string, value: unknown): { run: RunFacts; effect: Effect } | null {
  const worktree = worktreeOf(INTEGRATION_WORKTREE_ID, INTEGRATION_WORKTREE_NAME, value);
  return worktree === null ? null : { run: { ...run, integration: { worktree, commit: launchHead } }, effect: headEffect(worktree) };
}

/** What the HEAD read of an opened worktree found: the launch HEAD; another commit (`reason`, spec §9: the checkout changed
 * during the run); or no answer to go on (`message`, the run's failure, §15). */
export type HeadRead =
  | { readonly kind: "launch" }
  | { readonly kind: "moved"; readonly reason: string }
  | { readonly kind: "failed"; readonly message: string };

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** The HEAD read of worktree `name` answered ok with `value`; `launchHead` is the run's. */
export function readHead(name: string, value: unknown, launchHead: string): HeadRead {
  const label = `HEAD of ${name}`;
  const out = shellValue(value);
  if (out === null) return { kind: "failed", message: `${label}: unexpected result (a shell result)` };
  if (out.exitCode !== 0) {
    const why = out.stderr.trim();
    return { kind: "failed", message: `${label}: git rev-parse HEAD ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}` };
  }
  const head = out.stdout.trim();
  if (!COMMIT_ID.test(head)) return { kind: "failed", message: `${label}: unexpected result (a commit id)` };
  if (head !== launchHead) return { kind: "moved", reason: `the checkout changed during the run: ${name} opened at ${head}, the run started at ${launchHead}` };
  return { kind: "launch" };
}

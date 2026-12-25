// The partial branch (follow-ups 0.5, A9): the accepted slices of a run that ends without completing are on `<prefix><slug>-partial`, unless
// the feature branch holds them. The machine makes it, the one place that sees every end; no phase does. A stopped run does not end (the
// adapter rejects it before the machine sees an answer), so it makes none and can be resumed. Pure: no node, pi or pew imports.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { clip, shellValue } from "./decode.ts";
import { partialBranchName } from "./plan.ts";
import { exited } from "./slice-attempt.ts";
import { capWarnings, proceed } from "./state.ts";
import type { Continue, Finished, RunFacts, RunState } from "./state.ts";
import type { EffectResult, SdlcResult } from "./types.ts";

/** After a `git branch <name> <start>`: its failure stands (git's words and code), unless the branch is at that commit already. pew
 * runs a shell again that was cut. */
export const orThere = (name: string, start: string): string =>
  ` || { s=$?; a=$(git rev-parse -q --verify ${q(`refs/heads/${name}^{commit}`)}) && ` +
  `[ "$a" = "$(git rev-parse -q --verify ${q(`${start}^{commit}`)})" ] || exit $s; }`;

const nameOf = (cfg: SdlcConfig, run: RunFacts): string => partialBranchName(cfg.featureBranchPrefix, run.input.slug);

/** `git branch <prefix><slug>-partial <commit>`, which makes the branch or finds it there and never moves one; null without an accepted
 * slice. The commit holds every accepted slice: before the first wave each slice starts on the one before it, so the last one's does (also
 * when the integration worktree has not been brought to it yet); from then on the slices land on the integration branch. A text that cannot
 * be quoted is a RangeError. */
export function partialCommand(cfg: SdlcConfig, run: RunFacts): ShellCommand | null {
  const last = run.slices.at(-1);
  if (last === undefined) return null;
  const start = run.waves > 0 && run.integration !== null ? run.integration.commit : last.commit;
  const name = nameOf(cfg, run);
  return gitCmd(`git branch ${q(name)} ${q(start)}${orThere(name, start)}`);
}

/** The end without the branch: one warning, the first of all, since the cap on the warnings drops from the end. */
function unmade({ state, result }: Finished, name: string, why: string): Finished {
  const run: RunFacts = { ...state.run, warnings: [`partial branch ${name} was not created: ${why}`, ...state.run.warnings] };
  return { state: { ...state, run }, effect: null, result: { ...result, warnings: capWarnings(run.warnings) } };
}

/** Before the run is over with `done.result`: the partial branch's effect, outside every scope, with the end held in the state; `done`
 * itself when nothing is to be kept (the run completed, the feature branch holds the slices, or there is none). The label names the slice
 * the run stopped in and its attempt, else the last accepted slice and its last attempt. */
export function askPartial(cfg: SdlcConfig, done: Finished): Continue | Finished {
  const { state, result, stoppedAt } = done;
  const last = state.run.slices.at(-1);
  if (result.status === "completed" || result.featureBranch !== null || last === undefined) return done;
  let command: ShellCommand | null;
  try {
    command = partialCommand(cfg, state.run);
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return unmade(done, nameOf(cfg, state.run), clip(e.message));
  }
  if (command === null) return done;
  const { id, attempt } = stoppedAt ?? { id: last.id, attempt: last.attempts - 1 };
  return proceed({ ...state, partial: result }, { kind: "shell", label: `partial:${id}:${attempt}`, worktree: null, ...command });
}

/** The held end `result`, once the partial branch's effect answered `r`: its status and message stand whatever `r` says. The result names
 * the branch only if the command made it or found it at its commit. */
export function partialAnswered(cfg: SdlcConfig, state: RunState, result: SdlcResult, r: EffectResult): Finished {
  const { partial: _partial, ...rest } = state;
  const done: Finished = { state: rest, effect: null, result };
  const name = nameOf(cfg, state.run);
  const out = r.ok ? shellValue(r.value) : null;
  if (out === null) return unmade(done, name, r.ok ? "unexpected result (a shell result)" : clip(`${r.code}: ${r.message}`));
  if (out.exitCode === 0) return { ...done, result: { ...result, partialBranch: name } };
  const why = out.stderr.trim();
  return unmade(done, name, `git branch ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`);
}

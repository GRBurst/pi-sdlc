// The partial branch (follow-ups 0.5, A9 and A14): the accepted slices of a run are on `<prefix><slug>-partial` from the first one on, where
// the owner can look at them while the run works, until the feature branch holds them. The machine brings it to them, the one place that
// sees every acceptance and every end; no phase does. finalize deletes it once the feature branch is there. A run that pi stops or ends under
// does not end here (the adapter rejects it before the machine sees an answer): its branch stays where the last acceptance put it. An
// interrupted run can be resumed, a stopped one cannot.
//
// The run moves and deletes the branch only from a commit where it may have put it itself, never while a worktree has it checked out, and
// never when the name is a symbolic ref.
// What it may not do, or could not, is no failure: the run knows why (`KeptBranch.problem`), the next effect tries again, and the result has
// what the last one said, one warning. Pure: no node, pi or pew imports.
import { gitCmd, q } from "./commands.ts";
import type { ShellCommand } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { COMMIT_ID, clip, shellValue } from "./decode.ts";
import { featureBranch, featureBranchRef, partialBranchName } from "./plan.ts";
import { exited } from "./slice-attempt.ts";
import { capWarnings, handOver, proceed, warningsOf } from "./state.ts";
import type { Continue, Finished, KeptBranch, PhaseAdvance, RunFacts, RunState, SliceOutcome } from "./state.ts";
import type { EffectResult, SdlcResult } from "./types.ts";

/** After a `git branch <name> <start>`: its failure stands (git's words and code), unless the branch is at that commit already. pew
 * runs a shell again that was cut. */
export const orThere = (name: string, start: string): string =>
  ` || { s=$?; a=$(git rev-parse -q --verify ${q(`refs/heads/${name}^{commit}`)}) && ` +
  `[ "$a" = "$(git rev-parse -q --verify ${q(`${start}^{commit}`)})" ] || exit $s; }`;

const nameOf = (cfg: SdlcConfig, run: RunFacts): string => partialBranchName(cfg.featureBranchPrefix, run.input.slug);
const placesOf = (run: RunFacts): readonly string[] => run.kept?.at ?? [];

/** The commit that holds every accepted slice: before the first wave each slice starts on the one before it, so the last one's does (also
 * when the integration worktree has not been brought to it yet); from then on the slices land on the integration branch. */
const tipOf = (run: RunFacts, last: SliceOutcome): string => (run.waves > 0 && run.integration !== null ? run.integration.commit : last.commit);

/** What `at` prints for a name that is a symbolic ref: somebody else's, whatever it points to. git writes through one, into a branch that
 * may be checked out, and makes the branch of one that points to none: `git branch` is never run on it. */
const SYMREF = "symref";
/** What the deletion prints when the feature branch is not there or does not hold every accepted slice. */
const UNHELD = "unheld";
/** What the command of a run that is `behind` prints when the feature branch holds the slices. */
const HELD = "held";

/** `at`: the commit the branch is at, nothing when there is none, `?` when git could not look, `SYMREF`. */
const LOOK = `at() { if git symbolic-ref -q "$b" >/dev/null; then echo ${SYMREF}; else git rev-parse -q --verify "$b^{commit}" || [ $? -eq 1 ] || echo '?'; fi; }; `;
const look = (name: string): string => `b=${q(`refs/heads/${name}`)}; ${LOOK}`;
const oneOf = (commits: readonly string[]): string => commits.map(q).join(" | ");
/** Whether the feature branch is there and holds `commit`. */
const isHeld = (cfg: SdlcConfig, run: RunFacts, commit: string): string =>
  `git merge-base --is-ancestor ${q(commit)} ${q(featureBranchRef(cfg.featureBranchPrefix, run.input.slug))} 2>/dev/null`;

/** Brings the branch to the commit that holds every accepted slice: makes it, moves it from where the run may have put it (`run.kept`), or
 * finds it there; null without an accepted slice. Run again it accepts what it did. Where the branch is anywhere else, `git branch` without
 * `-f` refuses it in git's words, as `-f` does for a branch that a worktree has checked out or rebases; a symbolic ref is left without git
 * being asked. A refusal prints where the branch is, then the run's commits it lacks. A text that cannot be quoted is a RangeError.
 * A run that is `behind` its record may have done more than it knows. If the feature branch holds the slices, nothing is made beside it. A
 * partial branch that holds them is as good, and stays where it is.
 *
 * What remains of the race: git looks for a checkout in the very process that writes, but the commit is compared just before it. A ref that
 * somebody moves in between without having it checked out (`git branch -f`, a fetch into it) is moved on; the branch's reflog has that commit. */
export function partialCommand(cfg: SdlcConfig, run: RunFacts): ShellCommand | null {
  const last = run.slices.at(-1);
  if (last === undefined) return null;
  const start = tipOf(run, last);
  const name = nameOf(cfg, run);
  const to = `${q(name)} ${q(start)}`;
  const from = placesOf(run).filter((c) => c !== start);
  const make = `${run.behind === true ? `git merge-base --is-ancestor ${q(start)} "$b" 2>/dev/null || ` : ""}git branch ${to}`;
  const own = [q(start), ...(run.launchHead === null ? [] : [q(`^${run.launchHead}`)]), '"^$a"'].join(" ");
  const bring =
    `${look(name)}case $(at) in ${q(start)}) ;; ${from.length === 0 ? "" : `${oneOf(from)}) git branch -f ${to};; `}${SYMREF}) false;; *) ${make};; esac || ` +
      `{ s=$?; a=$(at); [ "$a" = ${q(start)} ] || { [ -z "$a" ] || { printf '%s\\n' "$a"; git rev-list ${own} 2>/dev/null || echo '?'; }; exit $s; }; }`;
  return gitCmd(run.behind === true ? `if ${isHeld(cfg, run, start)}; then echo ${HELD}; else ${bring}; fi` : bring);
}

/** Deletes the branch from where the run may have put it, as `git branch -D` does it: not while a worktree has it. One that is gone is a
 * success. It goes only if the feature branch is there and holds every accepted slice, asked in the same shell: it was made an effect ago,
 * and the owner may have deleted or moved it since (a stop between the two, then a resume). A refusal prints where the branch is, and
 * `UNHELD` when that is why. The race is that of `partialCommand`; here the branch's reflog goes with it. Null when the run never made the
 * branch: there is nothing of its own to delete. */
export function deletePartial(cfg: SdlcConfig, run: RunFacts): ShellCommand | null {
  const from = placesOf(run);
  const last = run.slices.at(-1);
  if (from.length === 0 || last === undefined) return null;
  const name = nameOf(cfg, run);
  const held = `held() { ${isHeld(cfg, run, tipOf(run, last))}; }; `;
  return gitCmd(
    `${look(name)}${held}case $(at) in '') ;; ${oneOf(from)}) held && git branch -q -D ${q(name)};; *) false;; esac || ` +
      `{ s=$?; a=$(at); [ -z "$a" ] || { printf '%s\\n' "$a"; held || echo ${UNHELD}; exit $s; }; }`,
  );
}

/** What the answer of one of the two commands tells: git did it; or it did not, `git` being its words, `place` where the branch is (a commit,
 * `SYMREF`, or null: there is none) and `rest` what else was printed; or nobody knows. */
type Told = { kind: "done" } | { kind: "refused"; git: string; place: string | null; rest: readonly string[] } | { kind: "unknown"; why: string };

/** The bytes of git's words in a warning: enough for a branch's name and a worktree's path, and they leave room for what follows them. */
const GIT_WORDS_BYTES = 512;

function toldBy(r: EffectResult): Told {
  if (!r.ok) return { kind: "unknown", why: clip(`${r.code}: ${r.message}`, GIT_WORDS_BYTES) };
  const out = shellValue(r.value);
  if (out === null) return { kind: "unknown", why: "unexpected result (a shell result)" };
  if (out.exitCode === 0) return { kind: "done" };
  const words = out.stderr.trim();
  const git = `git branch ${exited(out.exitCode)}${words === "" ? "" : `: ${clip(words, GIT_WORDS_BYTES)}`}`;
  const [place, ...rest] = out.stdout.trim().split("\n");
  if (out.exitCode === null || !(place === "" || place === SYMREF || COMMIT_ID.test(place))) return { kind: "unknown", why: git };
  return { kind: "refused", git, place: place === "" ? null : place, rest };
}

/** Whether the answer of a run that is `behind` says that the feature branch holds the slices: the partial branch was not touched. */
export function isOnFeature(r: EffectResult): boolean {
  const out = r.ok ? shellValue(r.value) : null;
  return out?.exitCode === 0 && out.stdout.trim() === HELD;
}

/** The slices a warning names, at most. */
const NAMED_SLICES = 5;

/** Which accepted slices are not on the branch, `missing` being the run's commits it lacks as the command printed them. */
function lacking(run: RunFacts, missing: readonly string[]): string {
  if (!missing.every((c) => c === "" || COMMIT_ID.test(c))) return "what it lacks is not known";
  const ids = run.slices.filter((s) => missing.includes(s.commit)).map((s) => s.id);
  if (ids.length === 0) return "it lacks no accepted slice";
  const more = ids.length > NAMED_SLICES ? ` and ${ids.length - NAMED_SLICES} more` : "";
  return `it lacks slice${ids.length === 1 ? "" : "s"} ${ids.slice(0, NAMED_SLICES).join(", ")}${more}`;
}

const withKept = (run: RunFacts, kept: KeptBranch): RunFacts => ({ ...run, kept });

const A_SYMREF = "a symbolic ref, which this run neither moves nor deletes";
/** A commit that is none of `at`. A run that put the branch somewhere may have had it at this commit before (the owner moved it back), so
 * only "last" is certain then. */
const notPut = (at: readonly string[]): string => `where this run did not put it${at.length === 0 ? "" : " last"}`;

/** The facts once `partialCommand` was answered: where the branch may be now, and why it does not hold every accepted slice. */
export function broughtTo(cfg: SdlcConfig, run: RunFacts, r: EffectResult): RunFacts {
  const last = run.slices.at(-1);
  if (last === undefined) return run;
  const { kept: _kept, ...rest } = run;
  if (isOnFeature(r)) return rest; // beside the feature branch there is nothing to say of the partial one
  const at = placesOf(run);
  const start = tipOf(run, last);
  const branch = `partial branch ${nameOf(cfg, run)}`;
  const all = run.behind === true ? "every slice accepted before this step" : "every accepted slice";
  const problem = (text: string): string => `${text}; commit ${start} holds ${all}`;
  const told = toldBy(r);
  switch (told.kind) {
    case "done":
      return withKept(run, { at: [start], problem: null });
    case "unknown": {
      const what = at.length === 0 ? "created" : `moved to commit ${start}`;
      return withKept(run, { at: [...at.filter((c) => c !== start), start], problem: problem(`it is not known whether ${branch} was ${what}: ${told.why}`) });
    }
    case "refused": {
      if (told.place === null) return withKept(run, { at, problem: problem(`${branch} ${at.length === 0 ? "was not created" : "is gone and was not created again"}: ${told.git}`) });
      if (told.place === SYMREF) return withKept(run, { at, problem: problem(`${branch} is ${A_SYMREF}`) });
      const where = at.includes(told.place) ? `is still at commit ${told.place}` : `is at commit ${told.place}, ${notPut(at)}, and stays there`;
      return withKept(run, { at, problem: problem(`${branch} ${where}: ${told.git}; ${lacking(run, told.rest)}`) });
    }
  }
}

/** The facts once `deletePartial` was answered: the branch is gone, or why it was left beside the feature branch `feature`. */
export function partialDeleted(cfg: SdlcConfig, run: RunFacts, feature: string, r: EffectResult): RunFacts {
  const last = run.slices.at(-1);
  if (last === undefined) return run;
  const { kept: _kept, ...rest } = run;
  const at = placesOf(run);
  const branch = `partial branch ${nameOf(cfg, run)}`;
  const all = `feature branch ${feature} holds every accepted slice`;
  const unknown = (why: string): RunFacts => withKept(run, { at, problem: `it is not known whether ${branch} was deleted: ${why}; ${all}` });
  const told = toldBy(r);
  switch (told.kind) {
    case "done": return rest;
    case "unknown": return unknown(told.why);
    case "refused": {
      // a branch that is gone is exit 0, so only a shell that broke says no more than that it failed
      if (told.place === null) return unknown(told.git);
      const unheld = told.rest.includes(UNHELD);
      const holds = unheld ? `feature branch ${feature} is not there or does not hold commit ${tipOf(run, last)}, which holds every accepted slice` : all;
      const left =
        told.place === SYMREF ? `was left: it is ${A_SYMREF};`
        : !at.includes(told.place) ? `was left at commit ${told.place}, ${notPut(at)};`
        : unheld ? `was left at commit ${told.place}:`
        : `was left at commit ${told.place}: ${told.git};`;
      return withKept(run, { at, problem: `${branch} ${left} ${holds}` });
    }
  }
}

/** The command that brings the branch up, or the facts of a run whose config names one that no command can. */
function bring(cfg: SdlcConfig, run: RunFacts): ShellCommand | RunFacts {
  try {
    return partialCommand(cfg, run) ?? run;
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    return withKept(run, { at: placesOf(run), problem: `partial branch ${nameOf(cfg, run)} was not created: ${clip(e.message)}` });
  }
}

/** The advance `next`, by which the phase took `answer` in `state`, once the partial branch is brought to a slice it accepted: that effect
 * first, outside every scope, and the machine goes on from the same answer when it is told. `next` itself when it accepted none, or ends
 * the run (the end has its own effect). The label is the slice's, so it is one of its own in the run. */
export function keeping(cfg: SdlcConfig, state: RunState, answer: EffectResult, next: PhaseAdvance): PhaseAdvance {
  const last = next.state.run.slices.at(-1);
  if (next.result !== null || last === undefined || next.state.run.slices.length === state.run.slices.length) return next;
  const command = bring(cfg, next.state.run);
  if (!("cmd" in command)) {
    const known: RunState = { ...next.state, run: command };
    return next.effect === null ? handOver(known) : proceed(known, next.effect);
  }
  return proceed({ ...next.state, accepted: { before: state, answer } }, { kind: "shell", label: `keep:${last.id}:${last.attempts - 1}`, worktree: null, ...command });
}

/** The state before the acceptance, with what the answer `r` of `keeping`'s effect told of the branch. */
export const keptBefore = (cfg: SdlcConfig, state: RunState, before: RunState, r: EffectResult): RunState =>
  ({ ...before, run: { ...before.run, kept: broughtTo(cfg, state.run, r).kept } });

/** The end with these facts: its warnings are the run's. */
const endWith = ({ state, result }: Finished, run: RunFacts): Finished =>
  ({ state: { ...state, run }, effect: null, result: { ...result, warnings: capWarnings(warningsOf(run)) } });

/** Before the run is over with `done.result`: the partial branch's effect, outside every scope, with the end held in the state; `done`
 * itself when nothing is to be kept (the run completed, the feature branch holds the slices, or there is none). It is asked also when the
 * branch was brought there before: the owner may have changed that since. The label names the slice the run stopped in and its attempt, else
 * the last accepted slice and its last attempt. */
export function askPartial(cfg: SdlcConfig, done: Finished): Continue | Finished {
  const { state, result, stoppedAt } = done;
  const last = state.run.slices.at(-1);
  if (result.status === "completed" || result.featureBranch !== null || last === undefined) return done;
  const command = bring(cfg, state.run);
  if (!("cmd" in command)) return endWith(done, command);
  const { id, attempt } = stoppedAt ?? { id: last.id, attempt: last.attempts - 1 };
  return proceed({ ...state, partial: result }, { kind: "shell", label: `partial:${id}:${attempt}`, worktree: null, ...command });
}

/** The held end `result`, once the partial branch's effect answered `r`: its status and message stand whatever `r` says. The result names
 * the branch only if the command brought it to its commit or found it there, and the feature branch if that was found to hold the slices. */
export function partialAnswered(cfg: SdlcConfig, state: RunState, result: SdlcResult, r: EffectResult): Finished {
  const { partial: _partial, ...rest } = state;
  const run = broughtTo(cfg, state.run, r);
  const done = endWith({ state: rest, effect: null, result }, run);
  if (isOnFeature(r)) return { ...done, result: { ...done.result, featureBranch: featureBranch(cfg.featureBranchPrefix, run.input.slug) } };
  return run.kept?.problem === null ? { ...done, result: { ...done.result, partialBranch: nameOf(cfg, run) } } : done;
}

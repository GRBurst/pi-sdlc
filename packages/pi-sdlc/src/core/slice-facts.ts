// What the slices phase reads from and adds to the run's facts for one slice, inline (`phase-slices.ts`) or in a wave
// (`slice-barrier.ts`): the slice as it stands now, the evidence and flags of its attempts, the questions they raised, and the
// scope that a ruling adds.
// Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { extendSlice, normalise } from "./consult.ts";
import type { AskedQuestion } from "./consult.ts";
import { clip } from "./decode.ts";
import type { AttemptCtx, AttemptNews } from "./slice-attempt.ts";
import { openedPlan, sliceWorktreeName, withEvidence } from "./state.ts";
import type { OpenedPlan, RunFacts } from "./state.ts";
import type { LedgerSource, Question, ScopePath } from "./types.ts";

export type Looked = { readonly ok: true; readonly opened: OpenedPlan; readonly ctx: AttemptCtx } | { readonly ok: false; readonly missing: string };

/** The slice at `index` of the plan as the run's facts have it now, for its attempt. */
export function look(run: RunFacts, index: number): Looked {
  const opened = openedPlan(run);
  if (opened === null) return { ok: false, missing: "opened plan" };
  const slice = opened.plan.slices[index];
  const worktree = opened.worktrees[index];
  if (slice === undefined || worktree === undefined) return { ok: false, missing: `slice #${index + 1}` };
  const { design, tier, plan } = opened;
  const ctx = { input: run.input, tier, design, suiteCheck: plan.suiteCheck, slice, name: sliceWorktreeName(slice.id), branch: worktree.branch, ledger: run.ledger };
  return { ok: true, opened, ctx };
}

/** The run with the evidence that an attempt's effects have written and the flags of its diffs. */
export function kept(run: RunFacts, news: Pick<AttemptNews, "evidence" | "flags">): RunFacts {
  const next = news.evidence.reduce((r, e) => withEvidence(r, e.label, e.content), run);
  return news.flags.length === 0 ? next : { ...next, flags: [...next.flags, ...news.flags] };
}

/** The warning of a run whose workers asked with the guardian off (spec R7): one per run, naming the first question dropped. */
const GUARDIAN_OFF = "guardian off: ";
const offWarning = (q: Question, source: LedgerSource): string =>
  `${GUARDIAN_OFF}the workers' questions are dropped (first: ${q.id} (${source.sliceId}, attempt ${source.attempt}))`;

/** The questions a worker's answer carries (spec R7, §5.6): with the guardian on, normalised (non-blocking ones queued at
 * once, blocking ones returned to be asked); off, dropped, with one warning per run. */
export function hear(run: RunFacts, cfg: SdlcConfig, questions: readonly Question[], source: LedgerSource): { run: RunFacts; asked: readonly AskedQuestion[] } {
  if (questions.length === 0) return { run, asked: [] };
  if (cfg.workflows.hybrid.guardian.enable) return normalise(run, cfg, questions, source);
  if (run.warnings.some((x) => x.startsWith(GUARDIAN_OFF))) return { run, asked: [] };
  return { run: { ...run, warnings: [...run.warnings, clip(offWarning(questions[0] as Question, source))] }, asked: [] };
}

/** The slice at `index` of `run.plan` as `delta` extends it (spec §5.6 Applying); the approved plan stays in its evidence. */
export function applyScope(run: RunFacts, index: number, delta: readonly ScopePath[]): RunFacts {
  if (delta.length === 0 || run.plan === null) return run;
  const slices = run.plan.slices.map((s, i) => (i === index ? extendSlice(s, delta) : s));
  return { ...run, plan: { ...run.plan, slices } };
}

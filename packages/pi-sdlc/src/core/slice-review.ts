// The review part of an attempt (spec §5.4, §14.3, R3 (d), R6): the gates that run at an attempt, the staged
// diff in chunks, one agent per chunk, and one evidence per gate (every chunk's review and its verdict). The attempt
// (`slice-attempt.ts`) owns what a failed gate leads to; this module owns what a gate run is, and what
// every agent of a slice carries besides its step's own inputs (the prompt extras and the guides, M6.20).
// Pure: no node, pi or pew imports; it never imports the attempt.
import type { SdlcConfig } from "./config.ts";
import type { FailureDetail } from "./signature.ts";
import type { KeptEvidence } from "./state.ts";
import { activeGates, blockingFindings, gateFailure, gateLabel, otherMajors, reviewBlocks } from "./gates.ts";
import { guidesFor, sliceLanguages } from "./languages.ts";
import { inForce } from "./ledger.ts";
import { reviewPrompt } from "./prompts.ts";
import type { PromptExtras } from "./prompts.ts";
import { chunkDiff } from "./review-chunks.ts";
import { FLAGS_PER_KIND, TAMPER_KINDS, diffFlags } from "./review-flags.ts";
import type { Flags } from "./review-flags.ts";
import { roleAlias } from "./routing.ts";
import { stepRetries, stepSchema } from "./steps.ts";
import type { CheckRecord, Design, Effect, Finding, Flag, ImplReport, LedgerEntry, Review, ReviewGate, RunInput, Slice, Step, Tier } from "./types.ts";

/** What a gate run reads of the slice's context and of the attempt: the run's seed, the tier, the design (its requirements), the
 * slice, its scope and the ledger (the decisions in force); the attempt's number and the attempts that failed before it. */
export interface ReviewCtx {
  readonly input: Pick<RunInput, "seed">;
  readonly tier: Tier;
  readonly design: Design;
  readonly slice: Slice;
  readonly name: string;
  readonly ledger: readonly LedgerEntry[];
}
export interface ReviewWhere {
  readonly a: number;
  readonly history: readonly unknown[];
}

/** What every step of a gate run carries of the attempt: the green turn's report, the record of the check that passed, the staged
 * diff, the tree of the staged index it was read from (v0.2.1: what the commit must find again) and the measured lines. */
export interface ReviewRest {
  readonly report: ImplReport;
  readonly checked: CheckRecord;
  readonly diff: string;
  readonly tree: string;
  readonly implLines: number;
}

/** The two states of a gate run (their meaning is told with the attempt's `AttemptState`). */
export interface ReviewStep<W extends ReviewWhere> extends ReviewRest {
  step: "review";
  w: W;
  gate: number;
  chunk: number;
  total: number;
  reviews: Review[];
}
export interface EvidenceStep<W extends ReviewWhere> extends ReviewRest {
  step: "evidence";
  w: W;
  gate: number;
  reviews: Review[];
  content: string;
}

/** The next effect of a gate run with the state that awaits it, or the fact that the state it came from does not hold. */
export type GateRun<W extends ReviewWhere> = { readonly state: ReviewStep<W> | EvidenceStep<W>; readonly effect: Effect } | Lost;
interface Lost {
  readonly lost: string;
}

const restOf = ({ report, checked, diff, tree, implLines }: ReviewRest): ReviewRest => ({ report, checked, diff, tree, implLines });

/** What a slice's prompts carry besides their step's own inputs (spec §5.2, §5.4, §5.6; X2, X4, X5): the run's tier, the slice's covered
 * requirements (the design's, in the order of the slice's `covers`; `validatePlan` guarantees each id is the design's), the decisions
 * in force for the slice (capped by `guardian.inForceBytes`), the diff's `flags` (hygiene, then tamper) and whether the guardian is on. */
export function extrasOf(cfg: SdlcConfig, c: ReviewCtx, flags: Flags | null): PromptExtras {
  const g = cfg.workflows.hybrid.guardian;
  const requirements = c.design.requirements;
  return {
    tier: c.tier,
    covers: c.slice.covers.flatMap((id) => requirements.filter((r) => r.id === id)),
    inForce: inForce(c.ledger, c.slice.id, g.inForceBytes),
    flags: flags === null ? [] : [...flags.hygiene, ...flags.tamper],
    guardian: g.enable,
  };
}

/** The language guides of an agent of `step` in this slice (spec §6): those of the slice's own languages, the run's are not asked. */
export const guidesOf = (cfg: SdlcConfig, c: ReviewCtx, step: Step): string[] => guidesFor(step, sliceLanguages(c.slice, cfg), cfg);

/** The flags of a staged diff as the gate evidence keeps them (R6): the exact count of each kind and the first `FLAGS_PER_KIND` of each
 * kind, hygiene first, then the tamper kinds, each in diff order. */
export function flagsEvidence(flags: Flags): { counts: Record<string, number>; listed: Flag[] } {
  const byKind: [string, Flag[]][] = [["hygiene", flags.hygiene], ...TAMPER_KINDS.map((k): [string, Flag[]] => [k, flags.tamper.filter((t) => t.kind === k)])];
  return {
    counts: Object.fromEntries(byKind.map(([k, fs]) => [k, fs.length])),
    listed: byKind.flatMap(([, fs]) => fs.slice(0, FLAGS_PER_KIND)),
  };
}

/** The gates that run at this attempt (spec §5.4), in list order; `first_attempt` ones while no attempt has failed: an attempt that
 * was begun again without a failure is still the first that the gates see. */
export const gatesOf = (cfg: SdlcConfig, c: ReviewCtx, w: ReviewWhere): ReviewGate[] =>
  activeGates(cfg.workflows.hybrid.reviews[c.tier], w.history.length, c.input.seed, c.slice.id);

/** The chunks of the staged diff, as the review gates see them (the implementer's report is labelled in the summary). */
export const chunksOf = (cfg: SdlcConfig, c: ReviewCtx, diff: string, report: ImplReport) => chunkDiff(diff, cfg.review, c.slice, report.summary);

/** The alias of the model of `gate`'s role at the tier; a config without one is broken (a throw, as a missing fixed role). */
function modelOf(cfg: SdlcConfig, c: ReviewCtx, gate: ReviewGate): string {
  const model = roleAlias(cfg, gate.role, c.tier);
  if (model === undefined) throw new RangeError(`config has no model for role ${gate.role}`);
  return model;
}

/** The label of a gate's evidence (spec §14.3): one per gate run, `review:<gate>:<slice>:<attempt>`. */
export const evidenceLabel = (gate: string, c: ReviewCtx, w: ReviewWhere): string => `review:${gate}:${c.slice.id}:${w.a}`;

/** What a gate run stores (R6): who reviewed, how many chunks, the flags of the diff and every chunk's review with its verdict. */
function gateEvidence(cfg: SdlcConfig, c: ReviewCtx, w: ReviewWhere, gate: ReviewGate, reviews: readonly Review[], flags: Flags): string {
  return JSON.stringify({
    slice: c.slice.id, attempt: w.a, gate: gate.name, step: gate.step, model: modelOf(cfg, c, gate), chunks: reviews.length,
    blocked: reviews.some(reviewBlocks), flags: flagsEvidence(flags),
    reviews: reviews.map((r, i) => ({ chunk: i + 1, verdict: r.verdict, findings: r.findings })),
  }, null, 2);
}

/** What the review of chunk `k` stands for: all it was shown of the diff. The label has the chunk's number alone, and the settings of
 * `review` cut and flag the diff. */
const judged = ({ summary, chunks }: ReturnType<typeof chunksOf>, k: number, flags: Flags): string => JSON.stringify([summary, chunks[k - 1], flags]);

/** The agent of chunk `k` of `gate`: its step's instructions and schema, the model of its role at the tier. */
function reviewAgent(cfg: SdlcConfig, c: ReviewCtx, w: ReviewWhere, gate: ReviewGate, chunked: ReturnType<typeof chunksOf>, k: number, flags: Flags): Effect {
  return {
    kind: "agent",
    label: gateLabel(gate, c.slice.id, w.a, k),
    step: gate.step,
    model: modelOf(cfg, c, gate),
    prompt: reviewPrompt(gate, chunked, k, extrasOf(cfg, c, flags)),
    schema: stepSchema(gate.step),
    worktree: c.name,
    session: null,
    retries: stepRetries(gate.step),
    guides: guidesOf(cfg, c, gate.step),
    subject: judged(chunked, k, flags),
  };
}

/** Chunk `chunk` of the gate at position `gate`; `reviews` are the answers for the chunks before it. */
export function askReview<W extends ReviewWhere>(
  cfg: SdlcConfig, c: ReviewCtx, w: W, rest: ReviewRest,
  gate: number, chunk: number, reviews: Review[], chunked: ReturnType<typeof chunksOf> = chunksOf(cfg, c, rest.diff, rest.report),
): GateRun<W> {
  const total = chunked.chunks.length;
  const g = gatesOf(cfg, c, w)[gate];
  if (g === undefined || chunk > total) return { lost: `gate #${gate + 1} with chunk ${chunk}` };
  return {
    state: { step: "review", w, ...restOf(rest), gate, chunk, total, reviews },
    effect: reviewAgent(cfg, c, w, g, chunked, chunk, diffFlags(rest.diff, cfg.review, c.slice)),
  };
}

/** The answer for the chunk the `review` step awaited: the next chunk, or, after the last, the gate's evidence. */
export function afterReview<W extends ReviewWhere>(cfg: SdlcConfig, c: ReviewCtx, sub: ReviewStep<W>, review: Review): GateRun<W> {
  const { w } = sub;
  const gate = gatesOf(cfg, c, w)[sub.gate];
  if (gate === undefined) return { lost: `gate #${sub.gate + 1}` };
  const reviews = [...sub.reviews, review];
  if (sub.chunk < sub.total) return askReview(cfg, c, w, sub, sub.gate, sub.chunk + 1, reviews);
  // Every chunk of the gate is reviewed, then the gate is stored and judged (R3 (d), R6).
  const content = gateEvidence(cfg, c, w, gate, reviews, diffFlags(sub.diff, cfg.review, c.slice));
  return {
    state: { step: "evidence", w, ...restOf(sub), gate: sub.gate, reviews, content },
    effect: { kind: "evidence", label: evidenceLabel(gate.name, c, w), content },
  };
}

/** What the stored evidence says: the evidence that is kept now, and either the failure of a blocked gate or the majors it has passed
 * with and whether another gate follows. */
export type Judged =
  | { kept: KeptEvidence; failure: FailureDetail & { findings: readonly Finding[]; also: readonly Finding[] } }
  | { kept: KeptEvidence; failure: null; majors: readonly Finding[]; more: boolean };

export function judgeEvidence<W extends ReviewWhere>(cfg: SdlcConfig, c: ReviewCtx, sub: EvidenceStep<W>): Judged | Lost {
  const gates = gatesOf(cfg, c, sub.w);
  const gate = gates[sub.gate];
  if (gate === undefined) return { lost: `gate #${sub.gate + 1}` };
  const kept = { label: evidenceLabel(gate.name, c, sub.w), content: sub.content };
  if (sub.reviews.some(reviewBlocks)) {
    const findings = blockingFindings(sub.reviews);
    return { kept, failure: { ...gateFailure(gate, findings), findings, also: otherMajors(sub.reviews) } };
  }
  return { kept, failure: null, majors: otherMajors(sub.reviews), more: sub.gate + 1 < gates.length };
}

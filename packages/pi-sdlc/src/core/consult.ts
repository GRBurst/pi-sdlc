// The consult (spec §5.6; plan M6.16, M6.17): the machine's one validation of a worker's questions, `normalise`, and the
// consult sub-machine, `beginConsult` / `stepConsult`, which a phase embeds (the slices phase for blocking questions, M6.21a;
// the adjust phase for the queue and the assess-only consult, M6.22). Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { LEDGER_WRITE_EXPECTED, checkpointValue, clip, isObj, isStr, isStrs, ledgerWritten, questionValue, writeValue } from "./decode.ts";
import {
  consultPrompt, decodeConsult, decodeQueueRuling, effectiveShift, guardianEffect, nextGeneration, QUEUE_BATCH_MAX, queuePrompt, route,
  seed, shouldRotate, withinFileBound,
} from "./guardian.ts";
import { ledgerWrite } from "./ledger.ts";
import { normPath } from "./plan.ts";
import { proposalMarkdown, shiftCheckpoint } from "./proposal.ts";
import type { AdjustItem } from "./proposal.ts";
import { approvedDesign, tipWorktree, withEvidence } from "./state.ts";
import type { Overview, RunFacts } from "./state.ts";
import { firstLine, oneLine } from "./text.ts";
import type {
  Adjustment, Design, Effect, EffectResult, LedgerEntry, LedgerEvent, LedgerSource, Question, Ruling, ScopePath, Slice, TddPlan, Tier,
} from "./types.ts";

/** A blocking question the guardian must answer: its run-wide id and the question as normalised (`blocking: true`). */
export interface AskedQuestion {
  readonly qid: string;
  readonly question: Question;
}

/** What `normalise` makes of a worker's questions. */
export interface Normalised {
  /** The facts with the queued questions entered in the ledger and the queue, merged duplicates, warnings. */
  readonly run: RunFacts;
  /** The blocking questions, in arrival order, for the consult. They enter the ledger when the consult has ruled
   * (or stopped), appended: the ledger's array is in entry order, ids rise in issue order but need not match it (L2); an id is issued by `run.questions`, so one that no consult entered (the round cap) is never issued again. */
  readonly asked: readonly AskedQuestion[];
}

/** A question's identity for the merge: the slice and the text with its whitespace normalised (spec §5.6: same normalised
 * text, same slice). */
const twinKey = (sliceId: string, text: string): string => `${sliceId}\n${oneLine(text)}`;
const sameSource = (a: LedgerSource, b: LedgerSource): boolean =>
  a.step === b.step && a.sliceId === b.sliceId && a.attempt === b.attempt && a.turn === b.turn && a.gate === b.gate && a.chunk === b.chunk;

/** The warning for the questions the queue had no room for: counted and named, one per call (spec §5.6). */
const queueFull = (max: number, names: readonly string[]): string =>
  `guardian queue full (queueMax ${max}): ${names.length} ${names.length === 1 ? "question" : "questions"} not queued: ${names.join(", ")}`;

/** Whether `q`, asked from `source`, blocks its turn (D23 Q8): one from implement or fix does iff the worker said so or its kind is
 * `scope`; one from a review gate never does. */
export const blocksTurn = (q: Question, source: LedgerSource): boolean =>
  (source.step === "implement" || source.step === "fix") && (q.blocking || q.kind === "scope");

/** Normalise the questions `raw` a worker asked from `source` (spec §5.6 Questions; never a failure), in arrival order:
 * - ids `q<k>` run-wide, issued by the run's counter `questions` (the worker's id stays as the entry's `ref`); a question that
 *   is merged or dropped uses none; the result's run has the counter advanced;
 * - a blocking question (`blocksTurn`) is asked, in `asked`, and enters the ledger with its ruling;
 * - a non-blocking one enters the ledger at once (route `queue`, ruling null, decision `unassessed`; M7) and the queue,
 *   unless an entry of the queue has the same text in the same slice, which gains `source` unless it lists it already (L1;
 *   M6.21a review L3: the asker repeating its question in an answer's result), or the queue already
 *   holds `guardian.queueMax` entries: it is dropped, and one warning names every question dropped by this call
 *   (`<ref> (<slice>, attempt <a>)`); a dropped question has no id and no entry.
 * Called only with the guardian on (guardian off: the caller drops the questions with one warning per run, R7). */
export function normalise(run: RunFacts, cfg: SdlcConfig, raw: readonly Question[], source: LedgerSource): Normalised {
  const { queueMax } = cfg.workflows.hybrid.guardian;
  let ledger = run.ledger;
  let queue = run.queue;
  let questions = run.questions;
  const asked: AskedQuestion[] = [];
  const dropped: string[] = [];
  for (const q of raw) {
    if (blocksTurn(q, source)) {
      asked.push({ qid: `q${++questions}`, question: { ...q, blocking: true } });
      continue;
    }
    const key = twinKey(source.sliceId, q.question);
    const twin = queue.flatMap((qid) => ledger.find((x) => x.qid === qid) ?? []).find((e) => twinKey(e.sources[0].sliceId, e.question.question) === key);
    if (twin !== undefined) {
      // a source the twin lists already changes nothing: the ledger stays the one array, so does the not-yet-written marker
      if (!twin.sources.some((s) => sameSource(s, source))) ledger = ledger.map((e) => (e === twin ? { ...e, sources: [...e.sources, { ...source }] } : e));
    } else if (queue.length >= queueMax) {
      dropped.push(`${q.id} (${source.sliceId}, attempt ${source.attempt})`);
    } else {
      const qid = `q${++questions}`;
      const entry: LedgerEntry = {
        qid, ref: q.id, sources: [{ ...source }], question: { ...q, blocking: false }, ruling: null, shift: null,
        route: "queue", decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
      };
      ledger = [...ledger, entry];
      queue = [...queue, qid];
    }
  }
  const warnings = dropped.length === 0 ? run.warnings : [...run.warnings, queueFull(queueMax, dropped)];
  // entries added after the last write: the not-yet-written marker (M7: a run that ends so writes the ledger once more)
  const ledgerFile = ledger === run.ledger ? run.ledgerFile : null;
  return { run: { ...run, ledger, queue, questions, warnings, ledgerFile }, asked };
}

// ---- the consult machine (spec §5.6; plan M6.17) ----

/** Which consult: the blocking questions of one worker turn, the queue consult before the adjustment slice, or the
 * assess-only consult after it (spec §5.6 Queue resolution (2), (8)). */
export type ConsultKind = "blocking" | "queue" | "assess";

/** The code of a guardian answer that does not decode: a guardian failure, retried as an agent failure (§5.6). */
export const RULING_INVALID = "RULING_INVALID";
/** The failures retried once on a rotated handle (§5.6 Guardian failure; the turn budget arrives as `AGENT_FAILED`). Any
 * other code (`UNKNOWN_MODEL`, `INVALID_METADATA`, `CANCELLED`, …) fails the run at once (§15, rev 6.2). */
const RETRIED: ReadonlySet<string> = new Set(["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID", RULING_INVALID]);

/** The answer the worker gets for one asked question, under its own handle (`ref`). */
export interface ConsultAnswer {
  readonly qid: string;
  readonly ref: string;
  readonly answer: string;
}

/** What an ended consult hands back. `answered` (blocking): the answers in id order, the scope delta of the applied
 * rulings, which the embedding phase applies to `run.plan` (M6.21b; the ledger, the bound and its warning are done here), and the
 * paths of the rulings that the file bound kept out (`declined`; rev 6.22), which the phase tells the worker about.
 * `resolved` (queue, assess): the items of the batches that ruled, in ledger order, and the last batch's adjustment; the
 * owner-routed items wait in the ledger as `unassessed` for the owner's `sdlc-adjust` (M6.22). */
export type ConsultOutcome =
  | { readonly kind: "answered"; readonly answers: readonly ConsultAnswer[]; readonly scopeDelta: readonly ScopePath[]; readonly declined: readonly ScopePath[] }
  | { readonly kind: "resolved"; readonly items: readonly AdjustItem[]; readonly adjustment: Adjustment | null };

/** What follows a ledger write. `stop` (evidence): the message of the stop that follows the evidence (an owner's No), else null. */
type Then =
  | { readonly next: "retry" }
  | { readonly next: "evidence"; readonly label: string; readonly content: string; readonly stop: string | null }
  | { readonly next: "resolved" }
  | { readonly next: "stop" | "failed"; readonly message: string };

/** The effect a consult waits for. */
export type ConsultAt =
  | { readonly step: "guardian" }
  | { readonly step: "proposal"; readonly qid: string; readonly text: string }
  | { readonly step: "checkpoint"; readonly qid: string; readonly path: string }
  | { readonly step: "ledger"; readonly then: Then }
  | { readonly step: "evidence"; readonly label: string; readonly content: string; readonly stop: string | null };

/** A consult's own state (plain data); the run's facts travel beside it, in the embedding phase's state. */
export interface ConsultState {
  readonly kind: ConsultKind;
  /** Blocking: the asked questions, in id order, and where they were asked. */
  readonly asked: readonly AskedQuestion[];
  readonly source: LedgerSource | null;
  /** Queue, assess: the queued ids in ledger order, cut into batches of ≤ QUEUE_BATCH_MAX; `batch` is the one in flight. */
  readonly batches: readonly (readonly string[])[];
  readonly batch: number;
  /** The send in flight is the rotation retry of its consult (or batch). */
  readonly retry: boolean;
  /** Queue, assess: the items of the batches that ruled, and the last batch's adjustment. */
  readonly items: readonly AdjustItem[];
  readonly adjustment: Adjustment | null;
  readonly at: ConsultAt;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isStrOrNull = (v: unknown): boolean => v === null || isStr(v);

export function isSource(x: unknown): x is LedgerSource {
  return isObj(x) && isStr(x.step) && isStr(x.sliceId) && isCount(x.attempt) && isStrOrNull(x.turn) && isStrOrNull(x.gate) &&
    (x.chunk === null || isCount(x.chunk));
}

function isThen(x: unknown): x is Then {
  if (!isObj(x)) return false;
  switch (x.next) {
    case "retry":
    case "resolved":
      return true;
    case "evidence":
      return isStr(x.label) && isStr(x.content) && isStrOrNull(x.stop);
    case "stop":
    case "failed":
      return isStr(x.message);
    default:
      return false;
  }
}

function isAt(x: unknown): x is ConsultAt {
  if (!isObj(x)) return false;
  switch (x.step) {
    case "guardian":
      return true;
    case "proposal":
      return isStr(x.qid) && isStr(x.text);
    case "checkpoint":
      return isStr(x.qid) && isStr(x.path);
    case "ledger":
      return isThen(x.then);
    case "evidence":
      return isStr(x.label) && isStr(x.content) && isStrOrNull(x.stop);
    default:
      return false;
  }
}

/** A consult state of `kind` as far as `stepConsult` reads it: an embedding phase keeps it in its own sub-state, which a
 * resume hands back, and fails the run on a state this guard refuses (M6.21a review L4; the adjust phase's queue and assess
 * consults, M6.22, use it too). Blocking: ≥ 1 asked question, its source, no batches; queue, assess: no asked question, no
 * source, the batch in flight one of its batches; the step awaited and what follows a ledger write, field by field. */
export function isConsultState(x: unknown, kind: ConsultKind): x is ConsultState {
  if (!isObj(x) || x.kind !== kind || typeof x.retry !== "boolean" || !isAt(x.at)) return false;
  if (!Array.isArray(x.asked) || !x.asked.every((a) => isObj(a) && isStr(a.qid) && questionValue(a.question) !== null)) return false;
  if (!Array.isArray(x.batches) || !x.batches.every(isStrs) || !isCount(x.batch)) return false;
  if (!Array.isArray(x.items) || !x.items.every(isObj) || !(x.adjustment === null || isObj(x.adjustment))) return false;
  return kind === "blocking"
    ? x.asked.length > 0 && isSource(x.source) && x.batches.length === 0
    : x.asked.length === 0 && x.source === null && x.batch < x.batches.length;
}

/** One step of a consult: the next effect (with the facts and the consult's state to keep), or its end. `stop` is the
 * embedding phase's ordinary stop (`human_stop`, the partial branch; M6.21a), `failed` a failed run; both come after the
 * ledger write, except for a write that failed and a core fault. */
export type ConsultStep =
  | { readonly kind: "effect"; readonly run: RunFacts; readonly cs: ConsultState; readonly effect: Effect }
  | { readonly kind: "done"; readonly run: RunFacts; readonly outcome: ConsultOutcome }
  | { readonly kind: "stop" | "failed"; readonly run: RunFacts; readonly message: string };

/** Enter every asked id the ledger does not hold yet: route guardian, no ruling, `unassessed`, decided by the machine (the
 * limit, a second failure, a fatal code, a failed ledger write; and the round cap, which the slices phase calls it for:
 * M6.16 review H1). */
export function enterAsked(run: RunFacts, asked: readonly AskedQuestion[], source: LedgerSource): RunFacts {
  const fresh = asked.filter((a) => !run.ledger.some((e) => e.qid === a.qid));
  if (fresh.length === 0) return run;
  const entries = fresh.map((a): LedgerEntry => ({
    qid: a.qid, ref: a.question.id, sources: [{ ...source }], question: { ...a.question }, ruling: null, shift: null, route: "guardian",
    decision: "unassessed", decidedBy: "machine", scopeDelta: [], consult: null, generation: null,
  }));
  return { ...run, ledger: [...run.ledger, ...entries], ledgerFile: null };
}

interface Facts {
  readonly design: Design;
  readonly tier: Tier;
  readonly overview: Overview;
  readonly plan: TddPlan;
}
function factsOf(run: RunFacts): Facts | null {
  const d = approvedDesign(run);
  return d === null || run.plan === null ? null : { design: d.design, tier: d.tier, overview: d.overview, plan: run.plan };
}
const accepted = (run: RunFacts): { id: string; commit: string }[] => run.slices.map(({ id, commit }) => ({ id, commit }));
const requirementIds = (d: Design): string[] => d.requirements.map((r) => r.id);
const detail = (code: string, message: string): string => clip(`${code}: ${message}`);
const stillBlocking = (asked: readonly AskedQuestion[]): string => `question ${asked.map((a) => a.qid).join(", ")} still blocking`;
const proposalName = (qid: string): string => `proposals/${qid}.md`;
const filesOf = (ps: readonly ScopePath[], role: ScopePath["role"]): string[] => ps.filter((p) => p.role === role).map((p) => p.path);
/** The slice as a scope delta extends it: the delta's files and tests appended, by role (spec §5.6 Applying). The consult
 * bounds each ruling by the slice so extended and shows it in a proposal; the slices phase applies a consult's
 * `scopeDelta` to `run.plan` with it (M6.21b), so both read the same slice. */
export const extendSlice = (s: Slice, delta: readonly ScopePath[]): Slice => ({
  ...s, files: [...s.files, ...filesOf(delta, "file")], tests: [...s.tests, ...filesOf(delta, "test")],
});
/** The paths of `adds` the slice does not hold yet, in either role. */
function unheld(adds: readonly ScopePath[], s: Pick<Slice, "files" | "tests">): ScopePath[] {
  const held = new Set([...s.files, ...s.tests].map(normPath));
  return adds.filter((p) => !held.has(normPath(p.path)));
}
/** The paths of a blocking consult that the file bound kept out (spec §5.6 Applying, rev 6.22), as `consultRuled` decided it: of each
 * entry in id order that added nothing, the paths its ruling asks for that the slice (as the entries before it extend it) does not
 * hold; once each, in that order. */
export function declinedPaths(entries: readonly LedgerEntry[], slice: Slice): ScopePath[] {
  const out: ScopePath[] = [];
  let s = slice;
  for (const e of entries) {
    if (e.ruling === null) continue;
    if (e.scopeDelta.length > 0) {
      s = extendSlice(s, e.scopeDelta);
      continue;
    }
    for (const p of unheld(e.ruling.addPaths, s)) if (!out.some((x) => normPath(x.path) === normPath(p.path))) out.push(p);
  }
  return out;
}
const entryOf = (run: RunFacts, qid: string): LedgerEntry | undefined => run.ledger.find((e) => e.qid === qid);
const askedEntries = (run: RunFacts, cs: ConsultState): LedgerEntry[] => cs.asked.flatMap((a) => entryOf(run, a.qid) ?? []);

/** A state this consult cannot have reached (a core fault): failed, the asked ids entered. Whatever the consult entered or
 * ruled since the last write is not written: the marker is set whatever this call changed (the end flush writes once more;
 * M6.24 review L2). */
function fault(run: RunFacts, cs: ConsultState, why: string): ConsultStep {
  const entered = cs.source === null ? run : enterAsked(run, cs.asked, cs.source);
  return { kind: "failed", run: { ...entered, ledgerFile: null }, message: `guardian consult: ${why}` };
}

/** The asking slice and its worktree path (blocking), or the fault. */
function sliceAt(run: RunFacts, plan: TddPlan, id: string): { slice: Slice; path: string } | string {
  const slice = plan.slices.find((s) => s.id === id);
  if (slice === undefined) return `slice ${id} is not in the plan`;
  const w = run.worktrees.find((x) => x.id === id);
  return w === undefined ? `slice ${id} has no worktree` : { slice, path: w.path };
}

/** The consult's ledger write; until its answer the ledger counts as not yet written (`ledgerFile` null). */
function writeLedger(run: RunFacts, cs: ConsultState, then: Then): ConsultStep {
  return { kind: "effect", run: { ...run, ledgerFile: null }, cs: { ...cs, at: { step: "ledger", then } }, effect: ledgerWrite(run) };
}

/** Start a consult (spec §5.6). Blocking: the asked questions of one turn, from `source`; nothing asked is done at once; the
 * limit is checked here, once: sent iff `consults + 1 ≤ maxConsults`, else the asked ids are entered unassessed, the ledger
 * written, and the consult stops with the limit message (M4). Queue and assess: every queued id, in ledger order, in batches
 * of ≤ QUEUE_BATCH_MAX; never refused, every send counted; an empty queue is done at once. */
export function beginConsult(run: RunFacts, cfg: SdlcConfig, kind: "blocking", asked: readonly AskedQuestion[], source: LedgerSource): ConsultStep;
export function beginConsult(run: RunFacts, cfg: SdlcConfig, kind: "queue" | "assess"): ConsultStep;
export function beginConsult(
  run: RunFacts, cfg: SdlcConfig, kind: ConsultKind, asked: readonly AskedQuestion[] = [], source: LedgerSource | null = null,
): ConsultStep {
  const cs: ConsultState = {
    kind, asked: kind === "blocking" ? [...asked] : [], source: kind === "blocking" && source !== null ? { ...source } : null,
    batches: [], batch: 0, retry: false, items: [], adjustment: null, at: { step: "guardian" },
  };
  if (kind !== "blocking") {
    const ids = run.ledger.filter((e) => run.queue.includes(e.qid)).map((e) => e.qid);
    if (ids.length === 0) return { kind: "done", run, outcome: { kind: "resolved", items: [], adjustment: null } };
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += QUEUE_BATCH_MAX) batches.push(ids.slice(i, i + QUEUE_BATCH_MAX));
    return send({ ...run, queue: [] }, cfg, { ...cs, batches }, false);
  }
  if (asked.length === 0) return { kind: "done", run, outcome: { kind: "answered", answers: [], scopeDelta: [], declined: [] } };
  if (cs.source === null) return { kind: "failed", run, message: "guardian consult: a blocking consult without its source" };
  const { maxConsults } = cfg.workflows.hybrid.guardian;
  const { consults } = run.guardian;
  if (consults + 1 > maxConsults) {
    const message = `guardian consult limit ${maxConsults} reached (${consults} guardian consults this run); ${stillBlocking(asked)}`;
    return writeLedger(enterAsked(run, asked, cs.source), cs, { next: "stop", message });
  }
  return send(run, cfg, cs, false);
}

/** One guardian send: rotation decided from state (a retry always rotates, reason `failure`), counted at once (`sends`,
 * `consults`), on the current generation's handle; the seed leads the first send of a generation (variant F: every one). */
function send(run: RunFacts, cfg: SdlcConfig, cs: ConsultState, retry: boolean): ConsultStep {
  const f = factsOf(run);
  if (f === null) return fault(run, cs, "the run has no approved design or plan");
  let body: string;
  let subject = cs.asked; // the label has the generation alone
  if (cs.source !== null) {
    const at = sliceAt(run, f.plan, cs.source.sliceId);
    if (typeof at === "string") return fault(run, cs, at);
    body = consultPrompt(cs.asked, cs.source, at.path);
  } else {
    const tip = tipWorktree(run);
    if (tip === null) return fault(run, cs, "no worktree holds the accepted slices");
    const entries = (cs.batches[cs.batch] ?? []).flatMap((id) => entryOf(run, id) ?? []);
    subject = entries.map(({ qid, question }) => ({ qid, question }));
    const allowed = cs.kind === "queue" && cfg.workflows.hybrid.guardian.adjustment && f.plan.slices.length < cfg.maxSlices;
    const earlier = cs.items.filter((i) => i.disposition === "adjustment").map((i) => i.qid);
    body = queuePrompt(entries, accepted(run), tip.path, allowed, cs.batch === cs.batches.length - 1, earlier);
  }
  const g0 = run.guardian;
  const reason = retry ? "failure" : shouldRotate(g0, cfg);
  const g = reason === null ? g0 : nextGeneration(g0);
  const consult = g0.consults + 1;
  const rotation: LedgerEvent[] = reason === null ? [] : [{ event: "rotation", consult, generation: g.generation, reason }];
  const seedText = (): string => seed({ design: f.design, tier: f.tier, overview: f.overview, plan: f.plan, ledger: run.ledger, accepted: accepted(run) }, cfg);
  const effect = guardianEffect(g, cfg, f.tier, body, cs.kind === "blocking" ? "ruling" : "queueRuling", seedText);
  // a rotation is a ledger event: not yet written until the consult's write
  const ledgerFile = rotation.length === 0 ? run.ledgerFile : null;
  const next: RunFacts = { ...run, ledgerEvents: [...run.ledgerEvents, ...rotation], guardian: { ...g, sends: g.sends + 1, consults: consult }, ledgerFile };
  return { kind: "effect", run: next, cs: { ...cs, retry, at: { step: "guardian" } }, effect: { ...effect, subject: JSON.stringify(subject) } };
}

/** A step or a `then` no consult builds: a state its embedding phase did not check (`isConsultState`). */
const UNBUILT = "a state this consult did not build";

/** Advance a consult with the result `r` of its effect. `run` and `cs` are the last step's. */
export function stepConsult(run: RunFacts, cs: ConsultState, r: EffectResult, cfg: SdlcConfig): ConsultStep {
  const at = cs.at;
  switch (at.step) {
    case "guardian":
      return ruled(run, cs, r, cfg);
    case "proposal":
      return proposed(run, cs, at.qid, at.text, r);
    case "checkpoint":
      return decided(run, cs, at.qid, at.path, r, cfg);
    case "ledger": {
      const path = r.ok ? ledgerWritten(r.value) : null;
      if (path !== null) return after({ ...run, ledgerFile: path }, cs, at.then, cfg);
      // A failed write, or one answered with other files, fails the run (§15), every asked id entered; the reason the consult
      // was ending for stays in front.
      const d = r.ok ? `unexpected result (${LEDGER_WRITE_EXPECTED})` : detail(r.code, r.message);
      const reason = at.then.next === "stop" || at.then.next === "failed" ? at.then.message : at.then.next === "evidence" ? at.then.stop : null;
      const message = reason === null ? `guardian ledger write: ${d}` : clip(`${reason}; ledger write failed: ${d}`);
      return { kind: "failed", run: entered(run, cs), message };
    }
    case "evidence": {
      if (!r.ok) {
        const d = detail(r.code, r.message);
        return { kind: "failed", run, message: at.stop === null ? `guardian evidence ${at.label}: ${d}` : clip(`${at.stop}; evidence ${at.label} failed: ${d}`) };
      }
      const next = withEvidence(run, at.label, at.content);
      if (at.stop !== null) return { kind: "stop", run: next, message: at.stop };
      if (cs.kind === "blocking") {
        const entries = askedEntries(next, cs);
        const answers = entries.map((e) => ({ qid: e.qid, ref: e.ref, answer: e.ruling?.answer ?? "" }));
        const f = factsOf(next);
        const at = f === null || cs.source === null ? null : sliceAt(next, f.plan, cs.source.sliceId);
        const declined = at === null || typeof at === "string" ? [] : declinedPaths(entries, at.slice);
        return { kind: "done", run: next, outcome: { kind: "answered", answers, scopeDelta: entries.flatMap((e) => e.scopeDelta), declined } };
      }
      if (cs.batch + 1 < cs.batches.length) return send(next, cfg, { ...cs, batch: cs.batch + 1 }, false);
      return { kind: "done", run: next, outcome: { kind: "resolved", items: cs.items, adjustment: cs.adjustment } };
    }
    default:
      return fault(run, cs, UNBUILT);
  }
}

function after(run: RunFacts, cs: ConsultState, then: Then, cfg: SdlcConfig): ConsultStep {
  switch (then.next) {
    case "retry":
      return send(run, cfg, cs, true);
    case "evidence":
      return {
        kind: "effect", run, cs: { ...cs, at: { step: "evidence", label: then.label, content: then.content, stop: then.stop } },
        effect: { kind: "evidence", label: then.label, content: then.content },
      };
    case "resolved":
      return { kind: "done", run, outcome: { kind: "resolved", items: cs.items, adjustment: cs.adjustment } };
    case "stop":
    case "failed":
      return { kind: then.next, run, message: then.message };
    default:
      return fault(run, cs, UNBUILT);
  }
}

/** A token count the adapter gave, else null (§5.3). */
const tokensOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function ruled(run: RunFacts, cs: ConsultState, r: EffectResult, cfg: SdlcConfig): ConsultStep {
  if (!r.ok) return RETRIED.has(r.code) ? failure(run, cs, r.code, r.message) : fatal(run, cs, r.code, r.message);
  const next: RunFacts = { ...run, guardian: { ...run.guardian, lastContextTokens: tokensOf(r.contextTokens) } };
  const f = factsOf(next);
  if (f === null) return fault(next, cs, "the run has no approved design or plan");
  return cs.source !== null ? consultRuled(next, cs, r.value, cfg, f, cs.source) : batchRuled(next, cs, r.value, cfg, f);
}

const withFailure = (run: RunFacts, code: string, message: string): RunFacts => ({
  ...run, ledgerEvents: [...run.ledgerEvents, { event: "guardian_failed", consult: run.guardian.consults, code, message: clip(message) }],
});
const entered = (run: RunFacts, cs: ConsultState): RunFacts => (cs.source === null ? run : enterAsked(run, cs.asked, cs.source));

/** A code no retry can mend: recorded, the ledger written, then failed. */
function fatal(run: RunFacts, cs: ConsultState, code: string, message: string): ConsultStep {
  return writeLedger(entered(withFailure(run, code, message), cs), cs, { next: "failed", message: `guardian: ${detail(code, message)}` });
}

/** A guardian failure: recorded and written; the first is retried on a rotated handle, the second ends the consult. */
function failure(run: RunFacts, cs: ConsultState, code: string, message: string): ConsultStep {
  const next = withFailure(run, code, message);
  if (!cs.retry) return writeLedger(next, cs, { next: "retry" });
  if (cs.kind === "blocking") {
    return writeLedger(entered(next, cs), cs, { next: "stop", message: `guardian: ${detail(code, message)}; ${stillBlocking(cs.asked)}` });
  }
  // A batch that fails twice ends the consult: its items and every later batch's stay unassessed; the earlier dispositions
  // stand, except `adjustment` → backlog (no adjustment).
  const left = cs.batches.slice(cs.batch).flat();
  const moved = cs.items.filter((i) => i.disposition === "adjustment").map((i) => i.qid);
  const items = cs.items.map((i): AdjustItem => (i.disposition === "adjustment" ? { ...i, disposition: "backlog" } : i));
  const ledger = next.ledger.map((e): LedgerEntry => (moved.includes(e.qid) && e.decision === "adjustment" ? { ...e, decision: "backlog" } : e));
  const warning = `guardian ${cs.kind === "queue" ? "queue" : "assess-only"} consult: batch ${cs.batch + 1} of ${cs.batches.length} failed twice ` +
    `(${detail(code, message)}); ${left.join(", ")} stay unassessed${moved.length > 0 ? `; no adjustment: ${moved.join(", ")} go to the backlog` : ""}`;
  return writeLedger({ ...next, ledger, warnings: [...next.warnings, clip(warning)] }, { ...cs, items, adjustment: null }, { next: "resolved" });
}

/** A blocking consult's rulings, decoded: one entry per asked id, in id order, with its effective shift and route (S3 and
 * escalations to the owner, §5.6); the guardian's are answered at once, the owner's wait (`unassessed`). Scope (H3): in id
 * order, each ruling's paths the slice (as the earlier rulings extend it) does not hold are its delta iff they keep the slice
 * within the file bound; else none is added (all or none), with one warning. */
function consultRuled(run: RunFacts, cs: ConsultState, raw: unknown, cfg: SdlcConfig, f: Facts, source: LedgerSource): ConsultStep {
  const at = sliceAt(run, f.plan, source.sliceId);
  if (typeof at === "string") return fault(run, cs, at);
  const decoded = decodeConsult(raw, cs.asked.map((a) => a.qid), requirementIds(f.design), at.slice);
  if (!decoded.ok) return failure(run, cs, RULING_INVALID, decoded.error);
  const { consults: consult, generation } = run.guardian;
  let slice = at.slice;
  const warnings: string[] = [];
  const entries = decoded.value.map((ruling, i): LedgerEntry => {
    const a = cs.asked[i] as AskedQuestion;
    const adds = unheld(ruling.addPaths, slice);
    const shift = effectiveShift({ ...ruling, addPaths: adds }, slice, cfg);
    const who = route(shift, f.tier, ruling, cfg);
    const fits = adds.length > 0 && withinFileBound(adds, slice, cfg);
    if (adds.length > 0 && !fits) {
      warnings.push(clip(`guardian ruling ${a.qid}: the added paths ${adds.map((p) => p.path).join(", ")} would pass slices.maxFiles; none added`));
    }
    if (fits) slice = extendSlice(slice, adds);
    const byGuardian = who === "guardian";
    return {
      qid: a.qid, ref: a.question.id, sources: [{ ...source }], question: { ...a.question }, ruling, shift, route: who,
      decision: byGuardian ? "answered" : "unassessed", decidedBy: byGuardian ? "guardian" : "machine", scopeDelta: fits ? adds : [],
      consult, generation,
    };
  });
  return nextOwner({ ...run, ledger: [...run.ledger, ...entries], warnings: [...run.warnings, ...warnings] }, cs, cfg, f, at.slice, source);
}

/** The evidence `guardian:<n>` of a blocking consult that ruled (also one the owner stopped): its questions, rulings and
 * routes as the ledger holds them. */
function consultEvidence(run: RunFacts, cs: ConsultState, source: LedgerSource): { label: string; content: string } {
  const entries = askedEntries(run, cs);
  const { consult, generation } = entries[0] ?? { consult: run.guardian.consults, generation: run.guardian.generation };
  const content = JSON.stringify({
    consult, generation, source, questions: cs.asked, rulings: entries.map((x) => x.ruling),
    routes: entries.map((x) => ({ qid: x.qid, shift: x.shift, route: x.route, decision: x.decision })),
  }, null, 2);
  return { label: `guardian:${consult ?? run.guardian.consults}`, content };
}

/** The next owner route of the consult (id order): its proposal written; none left: the ledger written, then the evidence. */
function nextOwner(run: RunFacts, cs: ConsultState, cfg: SdlcConfig, f: Facts, slice: Slice, source: LedgerSource): ConsultStep {
  const entries = askedEntries(run, cs);
  const k = entries.findIndex((e) => e.route === "owner" && e.decision === "unassessed");
  const e = entries[k];
  if (e === undefined || e.ruling === null || e.shift === null) {
    return writeLedger(run, cs, { next: "evidence", ...consultEvidence(run, cs, source), stop: null });
  }
  // The proposal shows the slice as the earlier rulings of this consult extend it, and only the paths it adds to that.
  const now = extendSlice(slice, entries.slice(0, k).flatMap((x) => x.scopeDelta));
  const text = proposalMarkdown({
    run: run.input.slug, slice: now, attempt: source.attempt, turn: source.turn, qid: e.qid, question: e.question,
    ruling: { ...e.ruling, addPaths: unheld(e.ruling.addPaths, now) }, shift: e.shift, tier: f.tier, cfg,
  });
  return {
    kind: "effect", run, cs: { ...cs, at: { step: "proposal", qid: e.qid, text } },
    effect: { kind: "writeFiles", target: "launch", worktree: null, files: { [proposalName(e.qid)]: text }, subject: text }, // the owner's Yes is to this text
  };
}

function proposed(run: RunFacts, cs: ConsultState, qid: string, text: string, r: EffectResult): ConsultStep {
  const name = proposalName(qid);
  const what = `guardian proposal ${qid} write`;
  if (!r.ok) return writeLedger(run, cs, { next: "failed", message: `${what}: ${detail(r.code, r.message)}` });
  const written = writeValue(r.value);
  const named = written === null ? [] : written.files.filter((x) => x.endsWith(`/${name}`));
  const path = written === null ? "" : `${written.dir.replace(/\/+$/, "")}/${name}`;
  const e = entryOf(run, qid);
  if (written === null || named.length !== 1 || named[0] !== path) {
    return writeLedger(run, cs, { next: "failed", message: `${what}: unexpected result (the absolute path of ${name} in the launch dir)` });
  }
  if (e === undefined || e.shift === null || cs.source === null) return fault(run, cs, `no owner route ${qid}`);
  const next: RunFacts = { ...run, proposals: [...run.proposals, { name, text }] };
  try {
    const c = shiftCheckpoint(qid, e.shift, cs.source.sliceId, path, text);
    return { kind: "effect", run: next, cs: { ...cs, at: { step: "checkpoint", qid, path } }, effect: { kind: "checkpoint", ...c } };
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return writeLedger(next, cs, { next: "failed", message: clip(err.message) });
  }
}

/** The owner's answer: Yes → approved, the next owner route; No → rejected (no scope delta, nor for the routes never asked),
 * the ledger written, the evidence `guardian:<n>`, then stop naming the proposal (`run.proposal`, §5.6 Owner channel). */
function decided(run: RunFacts, cs: ConsultState, qid: string, path: string, r: EffectResult, cfg: SdlcConfig): ConsultStep {
  const what = `guardian checkpoint sdlc-shift-${qid}`;
  if (!r.ok) return writeLedger(run, cs, { next: "failed", message: `${what}: ${detail(r.code, r.message)}` });
  const d = checkpointValue(r.value);
  if (d === null) return writeLedger(run, cs, { next: "failed", message: `${what}: unexpected result (an approval)` });
  const warned: RunFacts = d.viewWarning === null ? run : { ...run, warnings: [...run.warnings, clip(d.viewWarning)] };
  const f = factsOf(warned);
  const at = f === null || cs.source === null ? null : sliceAt(warned, f.plan, cs.source.sliceId);
  const e = entryOf(warned, qid);
  if (f === null || cs.source === null || at === null || typeof at === "string" || e === undefined) return fault(warned, cs, `no owner route ${qid}`);
  if (d.approved) {
    const ledger = warned.ledger.map((x): LedgerEntry => (x.qid === qid ? { ...x, decision: "approved", decidedBy: "owner" } : x));
    return nextOwner({ ...warned, ledger }, cs, cfg, f, at.slice, cs.source);
  }
  const mine = new Set(cs.asked.map((a) => a.qid));
  const ledger = warned.ledger.map((x): LedgerEntry =>
    x.qid === qid ? { ...x, decision: "rejected", decidedBy: "owner", scopeDelta: [] }
    : mine.has(x.qid) && x.route === "owner" && x.decision === "unassessed" ? { ...x, scopeDelta: [] }
    : x);
  const message = clip(`shift proposal ${qid} rejected: ${firstLine(e.question.question)}`);
  const stopped: RunFacts = { ...warned, ledger, proposal: path };
  return writeLedger(stopped, cs, { next: "evidence", ...consultEvidence(stopped, cs, cs.source), stop: message });
}

/** One batch of the queue or assess-only consult, decoded (`ids` and the earlier batches' `adjustment` ids passed on; never
 * an adjustment in the assess-only consult): each queued entry filled in place (ruling, shift, route, consult, generation;
 * the decision is the disposition on the guardian route, `unassessed` on the owner's), then the ledger and the evidence
 * `guardian:<kind>:<b>`. A ruling's paths that its asker's slice holds are dropped before the shift is taken, as the
 * blocking consult drops them (L11: such a path counts toward nothing). */
function batchRuled(run: RunFacts, cs: ConsultState, raw: unknown, cfg: SdlcConfig, f: Facts): ConsultStep {
  const ids = cs.batches[cs.batch] ?? [];
  const last = cs.batch === cs.batches.length - 1;
  const allowed = cs.kind === "queue" && cfg.workflows.hybrid.guardian.adjustment && f.plan.slices.length < cfg.maxSlices;
  const earlier = cs.items.filter((i) => i.disposition === "adjustment").map((i) => i.qid);
  const decoded = decodeQueueRuling(raw, ids, allowed, last, requirementIds(f.design), earlier);
  if (!decoded.ok) return failure(run, cs, RULING_INVALID, decoded.error);
  const { consults: consult, generation } = run.guardian;
  const filled = new Map<string, LedgerEntry>();
  const items: AdjustItem[] = [];
  const rulings: Ruling[] = [];
  for (const decodedRuling of decoded.value.rulings) {
    const e = entryOf(run, decodedRuling.id);
    const d = decoded.value.dispositions.find((x) => x.id === decodedRuling.id);
    const slice = e === undefined ? undefined : f.plan.slices.find((s) => s.id === e.sources[0].sliceId);
    if (e === undefined || d === undefined || slice === undefined) return fault(run, cs, `queued question ${decodedRuling.id} has no entry or slice`);
    const ruling: Ruling = { ...decodedRuling, addPaths: unheld(decodedRuling.addPaths, slice) };
    rulings.push(ruling);
    const shift = effectiveShift(ruling, slice, cfg);
    const who = route(shift, f.tier, ruling, cfg);
    const byGuardian = who === "guardian";
    filled.set(e.qid, {
      ...e, ruling, shift, route: who, decision: byGuardian ? d.disposition : "unassessed", decidedBy: byGuardian ? "guardian" : "machine",
      consult, generation,
    });
    const sliceRef = { files: [...slice.files], ...(slice.mechanical === undefined ? {} : { mechanical: slice.mechanical }) };
    items.push({ qid: e.qid, question: e.question, ruling, shift, route: who, disposition: d.disposition, why: d.why, slice: sliceRef });
  }
  const next: RunFacts = {
    ...run, ledger: run.ledger.map((e) => filled.get(e.qid) ?? e), warnings: [...run.warnings, ...decoded.value.warnings.map((w) => clip(w))],
  };
  const content = JSON.stringify({
    consult, generation, batch: cs.batch + 1, batches: cs.batches.length,
    questions: ids.flatMap((id) => {
      const e = entryOf(run, id);
      return e === undefined ? [] : [{ qid: id, question: e.question, sources: e.sources }];
    }),
    rulings, dispositions: decoded.value.dispositions, adjustment: decoded.value.adjustment,
    routes: ids.flatMap((id) => {
      const e = filled.get(id);
      return e === undefined ? [] : [{ qid: id, shift: e.shift, route: e.route, decision: e.decision }];
    }),
  }, null, 2);
  const nextCs: ConsultState = { ...cs, items: [...cs.items, ...items], adjustment: last ? decoded.value.adjustment : null };
  return writeLedger(next, nextCs, { next: "evidence", label: `guardian:${cs.kind}:${cs.batch + 1}`, content, stop: null });
}

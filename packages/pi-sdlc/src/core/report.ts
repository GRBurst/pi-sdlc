// The run report (spec §11, §9): the usage summary over pew's agent records and the markdown rendering of a
// result. Pure and deterministic: no clock, no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { findingsNote, minorFindings, openFindings } from "./findings.ts";
import { sliceLanguages } from "./languages.ts";
import { driftRate, isShift } from "./ledger.ts";
import type { AttemptFlags, RunFacts } from "./state.ts";
import { STEP_REGISTRY } from "./steps.ts";
import { againReason } from "./prompts.ts";
import { cell, code, fenceLines, firstLine, inline, oneLine, span } from "./text.ts";
import { scoreTier } from "./scoring.ts";
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { LedgerEntry, LedgerEvent, Requirement, Restart, RiskSignalKind, RunFinding, SdlcResult, StartContextItem, Tier, TierQuestion, TierScore, UsageReport, UsageRow, UsageTotals } from "./types.ts";

/** One AGENT record as the usage reader hands it over (spec §11): label, physical model, accounting. The reader
 * passes agent records only: shell labels (`check:…`, `cleanup-head:…`) are not aggregated (spec §11). A missing
 * accounting or field, or a number in one that is not finite and ≥ 0, counts 0 (spec §15: a `NaN` would fail the
 * run; the report holds numbers ≥ 0 only, as `isUsageReport` demands). */
export interface UsageRecord {
  label: string;
  model: string;
  accounting?: Readonly<Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite" | "cost", unknown>>> | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;

/** Costs are summed in integer nano-dollars (exact), so a total is exactly the sum of its rows' rounded costs and
 * does not depend on the order of the records; a report's `cost` is nano / 1e9. */
const NANO = 1e9;

type Acc = Record<"agents" | (typeof FIELDS)[number], number>;
const zero = (): Acc => ({ agents: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const toNano = (v: unknown): number => {
  const n = Math.round(nonNeg(v) * NANO);
  return Number.isSafeInteger(n) ? n : 0;
};

/** `cost` of `t` holds nano-dollars until `done`. */
function add(t: Acc, r: UsageRecord): void {
  t.agents += 1;
  const acc = isObj(r.accounting) ? r.accounting : {};
  for (const f of FIELDS) t[f] += f === "cost" ? toNano(acc[f]) : nonNeg(acc[f]);
}

const done = <T extends Acc>(t: T): T => ({ ...t, cost: t.cost / NANO });

/** `key` of a label `<key>:<sliceId|->:<attempt>[:<chunk>]`: the step, or the gate's name (spec §11); chunk labels
 * fold into it. A label without `:` is its own key. */
export function labelKey(label: string): string {
  const i = label.indexOf(":");
  return i < 0 ? label : label.slice(0, i);
}

const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** Local when the model's provider (the part before the first `/`) is one of `localProviders`, whatever follows
 * (a thinking level may be missing); a string without `/` counts as cloud. */
function localModel(cfg: SdlcConfig, model: string): boolean {
  const i = model.indexOf("/");
  return i > 0 && cfg.localProviders.includes(model.slice(0, i));
}

const STEP_ORDER: readonly string[] = Object.keys(STEP_REGISTRY);
const rank = (key: string): number => {
  const i = STEP_ORDER.indexOf(key);
  return i < 0 ? STEP_ORDER.length : i;
};
const byKey = (a: UsageRow, b: UsageRow): number => rank(a.name) - rank(b.name) || cmp(a.name, b.name);

/** The report over `records`, independent of their order: keys in the step order of `STEP_REGISTRY`, then the gate
 * names alphabetically; models by name; local vs cloud; the total. */
export function summarizeUsage(cfg: SdlcConfig, records: readonly UsageRecord[]): UsageReport {
  const keys = new Map<string, Acc & { name: string }>();
  const models = new Map<string, Acc & { name: string }>();
  const local = zero();
  const cloud = zero();
  const total = zero();
  const row = (m: Map<string, Acc & { name: string }>, name: string): Acc & { name: string } => {
    let r = m.get(name);
    if (r === undefined) m.set(name, (r = { name, ...zero() }));
    return r;
  };
  for (const r of records) {
    add(row(keys, labelKey(r.label)), r);
    add(row(models, r.model), r);
    add(localModel(cfg, r.model) ? local : cloud, r);
    add(total, r);
  }
  return {
    keys: [...keys.values()].map(done).sort(byKey),
    models: [...models.values()].map(done).sort((a, b) => cmp(a.name, b.name)),
    local: done(local),
    cloud: done(cloud),
    total: done(total),
  };
}

const TOTAL_KEYS: readonly string[] = ["agents", ...FIELDS];
const hasKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
};
const isTotals = (v: unknown, extra: readonly string[] = []): v is UsageTotals =>
  isObj(v) && hasKeys(v, [...TOTAL_KEYS, ...extra]) &&
  Number.isSafeInteger(v.agents) && (v.agents as number) >= 0 &&
  FIELDS.every((k) => typeof v[k] === "number" && Number.isFinite(v[k]) && v[k] >= 0);
const isRows = (v: unknown): v is UsageRow[] => Array.isArray(v) && v.every((r) => isTotals(r, ["name"]) && typeof (r as UsageRow).name === "string");

/** Whether `v` is exactly a `UsageReport` (what a `usage` effect's value must hold, spec §11): as strict as the
 * closed `sdlcResult.usage` schema (no other key; `agents` a safe integer ≥ 0) and more so on the numbers (finite,
 * ≥ 0), so a value it accepts can never fail the result's validation. */
export function isUsageReport(v: unknown): v is UsageReport {
  return isObj(v) && hasKeys(v, ["keys", "models", "local", "cloud", "total"]) &&
    isRows(v.keys) && isRows(v.models) && isTotals(v.local) && isTotals(v.cloud) && isTotals(v.total);
}

const list = (items: readonly string[]): string[] => (items.length === 0 ? ["none"] : items.map((i) => `- ${oneLine(i)}`));
const money = (n: number): string => `$${n.toFixed(4)}`;

function usageTable(title: string, rows: readonly UsageRow[]): string[] {
  return [
    `| ${title} | agents | input | output | cache read | cache write | cost |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((r) => `| ${cell(r.name)} | ${r.agents} | ${r.input} | ${r.output} | ${r.cacheRead} | ${r.cacheWrite} | ${money(r.cost)} |`),
  ];
}

function usageLines(result: SdlcResult): string[] {
  if (result.usage === null) return [`Usage unavailable: ${inline(result.usageError ?? "no usage was read")}`];
  const u = result.usage;
  return [
    ...usageTable("step", u.keys), "",
    ...usageTable("model", u.models), "",
    ...usageTable("where", [{ name: "local", ...u.local }, { name: "cloud", ...u.cloud }, { name: "total", ...u.total }]),
  ];
}

// ---- v0.2.0 (spec §11): the facts the result does not carry, and their sections ----

/** A slice of the plan as the report shows it: the requirement ids it covers, its languages (by its paths), and whether it is
 * the adjustment slice. */
export interface ReportSlice {
  readonly id: string;
  readonly covers: readonly string[];
  readonly languages: readonly string[];
  readonly adjustment: boolean;
}

/** What the `## Tier` section reads: the design's tier, the owner's floor, the plan-time score with its points and thresholds, the answer. */
export interface TierFacts {
  readonly proposed: Tier | null;
  readonly floor: Tier | null;
  readonly score: TierScore | null;
  readonly points: Readonly<Record<RiskSignalKind, number>> | null;
  readonly thresholds: { readonly standard: number; readonly critical: number };
  readonly question: TierQuestion | null;
}

/** What the v0.2.0 sections read besides the result (spec §11: ledger, requirements, flags and languages taken from the state):
 * `slices` in plan order; `guardian` null with the guardian off. */
export interface ReportFacts {
  readonly requirements: readonly Requirement[];
  readonly slices: readonly ReportSlice[];
  readonly ledger: readonly LedgerEntry[];
  readonly events: readonly LedgerEvent[];
  readonly guardian: { readonly consults: number; readonly generation: number } | null;
  readonly flags: readonly AttemptFlags[];
  readonly languages: readonly string[];
  readonly tier: TierFacts;
  readonly restarts: readonly Restart[];
  readonly findings: readonly RunFinding[]; // all, uncut
  readonly minors: number;
}

/** The report's facts of a run: the design's requirements, the plan's slices (the last one the adjustment slice once one was
 * opened, `run.adjust`), the ledger and its events, the guardian's counters, the kept flags and the run's languages. */
export function reportFacts(run: RunFacts, cfg: SdlcConfig): ReportFacts {
  const slices = run.plan?.slices ?? [];
  return {
    requirements: run.design?.requirements ?? [],
    slices: slices.map((s, i) => ({
      id: s.id, covers: s.covers, languages: sliceLanguages(s, cfg), adjustment: run.adjust !== null && i === slices.length - 1,
    })),
    ledger: run.ledger,
    events: run.ledgerEvents,
    guardian: run.guardianOn ? { consults: run.guardian.consults, generation: run.guardian.generation } : null,
    flags: run.flags,
    languages: run.languages,
    restarts: run.restarts ?? [],
    findings: openFindings(run),
    minors: minorFindings(run),
    tier: {
      proposed: run.design?.tier ?? null, floor: run.input.tierFloor ?? null, score: run.score,
      points: run.score === null ? null : scoreTier(run.score.levels, cfg.workflows.hybrid.scoring).points,
      thresholds: cfg.workflows.hybrid.scoring.thresholds, question: run.tierQuestion,
    },
  };
}

/** `n word` with the plural `s` unless n is 1. */
const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  `| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
];
const askedIn = (e: LedgerEntry): string => e.sources[0]?.sliceId ?? "";

/** (1) Requirements (X2): one row per id; `accepted` iff a slice covers it and every covering slice was accepted. */
function requirementLines(result: SdlcResult, f: ReportFacts): string[] {
  if (f.requirements.length === 0) return ["none"];
  const accepted = new Set(result.slices.map((s) => s.id));
  return table(["id", "kind", "requirement", "slices", "accepted"], f.requirements.map((r) => {
    const covering = f.slices.filter((s) => s.covers.includes(r.id)).map((s) => s.id);
    const ok = covering.length > 0 && covering.every((id) => accepted.has(id));
    return [r.id, r.kind, r.text, covering.length === 0 ? "-" : covering.join(", "), ok ? "yes" : "no"];
  }));
}

/** One item per accepted slice, under it a line for each time it began again. */
function sliceLines(result: SdlcResult, f: ReportFacts): string[] {
  if (result.slices.length === 0) return ["none"];
  return result.slices.flatMap((s) => [
    `- ${code(s.id)}: ${count(s.attempts, "attempt")}, ${code(s.finalModel)}, ${s.audited ? "audited" : "not audited"}, ${s.implLines} impl lines`,
    ...f.restarts.filter((r) => r.sliceId === s.id).map((r) => `  - began again as attempt ${r.attempt}: ${againReason(r, span)}`),
  ]);
}

/** The message; of its findings only how many are open: the rest is in `## Findings`. */
function messageLines(result: SdlcResult, f: ReportFacts): string[] {
  const listed = new Set(findingsNote(f.findings).slice(1));
  return result.message.split(/\r\n|\r|\n/).filter((l) => !listed.has(l)).map((l) => `> ${inline(l)}`.trimEnd());
}

/** The open findings, and how many minors there are. */
function findingLines(f: ReportFacts): string[] {
  const lines = f.findings.flatMap((x) => [
    `- ${x.id} ${x.severity}, ${x.state}, ${span(x.file)}: ${inline(x.message)} (${code(x.from)}${x.earlier ? ", an earlier attempt: nobody has looked at it again since, it may be fixed" : ""})`,
    ...(x.why === null ? [] : [`  - reason: ${inline(x.why)}`]),
  ]);
  const minors = f.minors === 0 ? [] : [`- ${count(f.minors, "minor finding")}, in the evidence only`];
  return lines.length + minors.length === 0 ? ["none"] : [...lines, ...minors];
}

/** (3) The Conceptual Shift Overview (D22, GD §8). */
function shiftLines(result: SdlcResult, f: ReportFacts): string[] {
  if (f.ledger.length === 0) return ["No questions were asked."];
  const shifted = f.ledger.filter(isShift);
  const baseline = shifted.length === 0 ? ["No shift (S ≥ 2) was applied."] : table(
    ["q", "slice", "S", "decided by", "baseline", "shipped"],
    shifted.map((e) => [e.qid, askedIn(e), `S${e.shift}`, e.decidedBy, e.ruling?.baseline ?? "-", e.ruling?.decision ?? "-"]),
  );
  const impact = f.slices.map((s) => {
    const mine = f.ledger.filter((e) => askedIn(e) === s.id);
    const blocking = mine.filter((e) => e.question.blocking);
    const tier = (n: 1 | 2 | 3): number => mine.filter((e) => e.shift === n).length;
    const added = mine.reduce((n, e) => n + e.scopeDelta.length, 0);
    const rounds = new Set(blocking.flatMap((e) => (e.consult === null ? [] : [e.consult]))).size;
    return `- ${code(s.id)}${s.adjustment ? " (adjustment slice)" : ""}: ${count(mine.length, "question")} (${blocking.length} blocking), ` +
      `S1/S2/S3 ${tier(1)}/${tier(2)}/${tier(3)}, ${count(added, "added path")}, ${count(rounds, "round")}`;
  });
  const backlog = f.ledger.filter((e) => e.decision === "backlog" || e.decision === "unassessed").map((e) =>
    `- ${e.qid}: ${inline(firstLine(e.question.question))} (${e.ruling === null ? "not assessed" : `assessed: ${inline(e.ruling.assessment)}`})`);
  const rejected = f.ledger.filter((e) => e.decision === "rejected").map((e) => `- ${e.qid}: ${inline(firstLine(e.question.question))}`);
  const accepted = result.slices.map((s) => s.id);
  const calm = accepted.filter((id) => !shifted.some((e) => e.sources.some((x) => x.sliceId === id))).length;
  const g = f.guardian;
  const rotations = f.events.filter((v) => v.event === "rotation").length;
  return [
    ...baseline, "",
    `S1 entries: ${f.ledger.filter((e) => e.shift === 1).length}`, "",
    "### Slice impact", "", ...(impact.length === 0 ? ["none"] : impact), "",
    "### Deferred backlog", "", ...(backlog.length === 0 ? ["none"] : backlog), "",
    ...(rejected.length === 0 ? [] : ["### Rejected by the owner", "", ...rejected, ""]),
    "### Drift", "",
    `- drift rate: ${driftRate(f.ledger, accepted.length)} (${count(shifted.length, "shift")} over ${count(accepted.length, "accepted slice")})`,
    `- slices without a shift: ${calm} of ${accepted.length}`,
    ...(g === null ? [] : [`- guardian: ${count(g.consults, "consult")}, ${count(g.generation, "generation")}, ${count(rotations, "rotation")}`]),
  ];
}

/** One attempt's flags: its counts, then its listed flags in a code block under the item. */
const flagItem = (head: string, a: Pick<AttemptFlags, "hygiene" | "tamper" | "lines">): string[] =>
  [`- ${head}: ${a.hygiene} hygiene, ${a.tamper} tamper`, ...(a.lines.length === 0 ? [] : fenceLines(a.lines.map(oneLine), "  "))];

/** (2) Flags (X10): per slice of the plan, its attempts that failed as test_tamper, then the accepted attempt's counts. */
function flagSection(result: SdlcResult, f: ReportFacts): string[] {
  const out = f.slices.flatMap((s) => {
    const mine = f.flags.filter((a) => a.sliceId === s.id).sort((x, y) => x.attempt - y.attempt);
    const tampered = mine.filter((a) => a.failed).flatMap((a) => flagItem(`${code(s.id)}, attempt ${a.attempt}, failed as test_tamper`, a));
    const ok = result.slices.find((x) => x.id === s.id);
    const last = ok === undefined ? undefined : mine.find((a) => a.attempt === ok.attempts - 1);
    return [...tampered, ...(ok === undefined ? [] : flagItem(code(s.id), last ?? { hygiene: 0, tamper: 0, lines: [] }))];
  });
  return out.length === 0 ? ["none"] : out;
}

/** (4) Languages (X7): the run's, then each slice's. */
function languageLines(f: ReportFacts): string[] {
  const names = (l: readonly string[]): string => (l.length === 0 ? "none" : l.map(code).join(", "));
  return [`- run: ${names(f.languages)}`, ...f.slices.map((s) => `- ${code(s.id)}: ${names(s.languages)}`)];
}

/** (0) Tier: the design's, the owner's floor, the plan-time score and the question. */
function tierLines(t: TierFacts): string[] {
  const s = t.score;
  if (s === null) return ["not scored"];
  const levels = RISK_SIGNAL_KINDS.filter((k) => s.levels[k] !== 0)
    .map((k) => `${code(k)} ${s.levels[k]} (+${t.points?.[k] ?? 0})`);
  const q = t.question;
  const shown = s.witnesses.slice(0, 50).map((w) => `- ${code(w.kind)} ${w.level} at ${code(w.path)}: ${w.rule} ${inline(w.detail)}`);
  return [
    `- proposed by the design: ${t.proposed ?? "-"}`,
    `- owner floor: ${t.floor ?? "none"}`,
    `- scored: ${s.tier} (score ${s.score}; standard from ${t.thresholds.standard}, critical from ${t.thresholds.critical})`,
    `- vetoes: ${s.vetoes.length === 0 ? "none" : s.vetoes.map(code).join(", ")}`,
    `- undecided: ${s.undecided === null ? "no" : inline(s.undecided)}`,
    q === null ? "- question: none" : `- question: recommended ${q.recommended} (${q.direction} from ${q.previous}): ${q.approved ? "approved" : "rejected"}`,
    `- levels: ${levels.length === 0 ? "none" : levels.join(", ")}`,
    `- not measured: ${s.unmeasured === null ? "unknown" : s.unmeasured.length === 0 ? "none" : s.unmeasured.map(code).join(", ")}`,
    "### Witnesses",
    ...(s.witnesses.length === 0 ? ["none"] : shown),
    ...(s.witnesses.length > 50 ? [`- … ${s.witnesses.length - 50} more in the score evidence`] : []),
  ];
}

/** The run's report as markdown (spec §9, §11): the same result, context and facts give the same text. `archive`, the launch
 * directory, the ledger and the rejected proposal appear only when set. */
export function renderReport(result: SdlcResult, startContext: readonly StartContextItem[], facts: ReportFacts): string {
  const lines: string[] = [
    "# sdlc-hybrid report", "",
    `- status: ${result.status}`,
    `- tier: ${result.tier ?? "-"}`,
    ...(result.archive === null ? [] : [`- archive: ${code(result.archive)}`]),
    ...(result.launchDir === null ? [] : [`- launch dir: ${code(result.launchDir)}`]),
    `- overview: ${result.overview === null ? "none" : code(result.overview)}`,
    ...(result.ledger === null ? [] : [`- ledger: ${code(result.ledger)}`]),
    ...(result.proposal === null ? [] : [`- proposal: ${code(result.proposal)}`]),
    "", "## Message", "", ...messageLines(result, facts),
    "", "## Tier", "", ...tierLines(facts.tier),
    "", "## Branches", "",
    `- feature branch: ${result.featureBranch === null ? "none" : code(result.featureBranch)}`,
    `- partial branch: ${result.partialBranch === null ? "none" : code(result.partialBranch)}`,
    ...result.worktrees.map((w) => `- kept worktree ${code(w.name)}: ${code(w.path)} (branch ${code(w.branch)})`),
    "", "## Findings", "", ...findingLines(facts),
    "", "## Requirements", "", ...requirementLines(result, facts),
    "", "## Slices", "", ...sliceLines(result, facts),
    "", "## Conceptual Shift Overview", "", ...shiftLines(result, facts),
    "", "## Flags", "", ...flagSection(result, facts),
    "", "## Languages", "", ...languageLines(facts),
    "", "## Checks", "", ...list(result.checks.map(code)),
    "", "## Warnings", "", ...list(result.warnings.map(inline)),
    "", "## Cleanup", "", result.cleanup ?? "none",
    "", "## Evidence", "", ...list(result.evidence.map(code)),
    "", "## Context files", "", ...list(startContext.map((c) => `${code(c.path)} (${c.bytes} bytes)`)),
    "", "## Usage", "", ...usageLines(result),
  ];
  return `${lines.join("\n")}\n`;
}

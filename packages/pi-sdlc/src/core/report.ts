// The run report (spec §11, §9): the usage summary over pew's agent records and the markdown rendering of a
// result. Pure and deterministic: no clock, no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { STEP_REGISTRY } from "./steps.ts";
import type { SdlcResult, StartContextItem, UsageReport, UsageRow, UsageTotals } from "./types.ts";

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

/** Text on one line: every line end (`\r`, `\n`, U+0085, U+2028/9) and control becomes one blank, runs collapse. */
const oneLine = (s: string): string => s.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
/** A table cell: one line, `\` and `|` escaped (so a trailing backslash cannot escape the closing pipe). */
const cell = (s: string): string => oneLine(s).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
/** An inline code span: one line, fenced by a backtick run longer than any inside, padded when it starts or ends
 * with a backtick. */
function code(s: string): string {
  const t = oneLine(s);
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  return t.startsWith("`") || t.endsWith("`") ? `${fence} ${t} ${fence}` : `${fence}${t}${fence}`;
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
  if (result.usage === null) return [`Usage unavailable: ${oneLine(result.usageError ?? "no usage was read")}`];
  const u = result.usage;
  return [
    ...usageTable("step", u.keys), "",
    ...usageTable("model", u.models), "",
    ...usageTable("where", [{ name: "local", ...u.local }, { name: "cloud", ...u.cloud }, { name: "total", ...u.total }]),
  ];
}

/** The run's report as markdown (spec §9, §11): the same result and context give the same text. `archive` and
 * the launch directory appear only when set. */
export function renderReport(result: SdlcResult, startContext: readonly StartContextItem[]): string {
  const lines: string[] = [
    "# sdlc-hybrid report", "",
    `- status: ${result.status}`,
    `- tier: ${result.tier ?? "-"}`,
    ...(result.archive === null ? [] : [`- archive: ${code(result.archive)}`]),
    ...(result.launchDir === null ? [] : [`- launch dir: ${code(result.launchDir)}`]),
    `- overview: ${result.overview === null ? "none" : code(result.overview)}`,
    "", "## Message", "", ...result.message.split(/\r\n|\r|\n/).map((l) => `> ${oneLine(l)}`).map((l) => l.trimEnd()),
    "", "## Branches", "",
    `- feature branch: ${result.featureBranch === null ? "none" : code(result.featureBranch)}`,
    `- partial branch: ${result.partialBranch === null ? "none" : code(result.partialBranch)}`,
    ...result.worktrees.map((w) => `- kept worktree ${code(w.name)}: ${code(w.path)} (branch ${code(w.branch)})`),
    "", "## Slices", "",
    ...list(result.slices.map((s) =>
      `${code(s.id)}: ${s.attempts} attempt${s.attempts === 1 ? "" : "s"}, ${code(s.finalModel)}, ${s.audited ? "audited" : "not audited"}, ${s.implLines} impl lines`)),
    "", "## Checks", "", ...list(result.checks.map(code)),
    "", "## Warnings", "", ...list(result.warnings),
    "", "## Cleanup", "", result.cleanup ?? "none",
    "", "## Evidence", "", ...list(result.evidence.map(code)),
    "", "## Context files", "", ...list(startContext.map((c) => `${code(c.path)} (${c.bytes} bytes)`)),
    "", "## Usage", "", ...usageLines(result),
  ];
  return `${lines.join("\n")}\n`;
}

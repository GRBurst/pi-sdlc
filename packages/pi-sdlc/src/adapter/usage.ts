// The usage reader (spec §11, runtime-facts "RunStore"): the run's agent records from pew's RunStore, mapped to
// `UsageRecord`s. The store class is injected (this module imports nothing from pew). pew gives no freshness
// guarantee, so records are read only once no agent is unsettled: a bounded poll, else no usage and a reason.
import type { SdlcConfig } from "../core/config.ts";
import { summarizeUsage, type UsageRecord } from "../core/report.ts";
import type { UsageReport } from "../core/types.ts";

export interface RunStoreLike {
  loadStatus(): Promise<unknown>;
}
/** pew's `RunStore` constructor: `(cwd, sessionId, runId, home?)`. */
export type RunStoreClass = new (cwd: string, sessionId: string, runId: string, home?: string) => RunStoreLike;

export interface ReadUsageDeps {
  RunStore: RunStoreClass;
  cwd: string;
  sessionId: string;
  runId: string;
  /** pew's default (`homedir()`) when absent. */
  home?: string;
  sleep: (ms: number) => Promise<void>;
  /** Reads at most this many times (default 20). */
  maxReads?: number;
  /** Wait between reads (default 250 ms). */
  intervalMs?: number;
}

export type UsageRead = { usage: UsageRecord[]; reason?: undefined } | { usage: null; reason: string };

const SETTLED = new Set(["completed", "failed", "cancelled"]);
const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** pew's `model {provider, model, thinking?}` as the physical ref `provider/model:thinking`; without a thinking
 * level, `provider/model` (the report classifies locality by the provider alone). */
function modelRef(m: unknown): string {
  if (!isObj(m)) return "";
  const base = `${String(m.provider ?? "")}/${String(m.model ?? "")}`;
  return typeof m.thinking === "string" && m.thinking !== "" ? `${base}:${m.thinking}` : base;
}

function toRecord(a: Record<string, unknown>): UsageRecord {
  const acc = isObj(a.accounting) ? a.accounting : {};
  const accounting = Object.fromEntries(FIELDS.map((f) => [f, nonNeg(acc[f])]));
  const label = typeof a.label === "string" && a.label !== "" ? a.label : String(a.name ?? a.id ?? "");
  return { label, model: modelRef(a.model), accounting };
}

export async function readUsage(deps: ReadUsageDeps): Promise<UsageRead> {
  const maxReads = deps.maxReads ?? 20;
  const interval = deps.intervalMs ?? 250;
  if (!Number.isSafeInteger(maxReads) || maxReads < 1) throw new RangeError(`maxReads must be a safe integer >= 1, got ${String(maxReads)}`);
  if (!Number.isFinite(interval) || interval < 0) throw new RangeError(`intervalMs must be finite and >= 0, got ${String(interval)}`);
  try {
    const store = new deps.RunStore(deps.cwd, deps.sessionId, deps.runId, ...(deps.home === undefined ? [] : [deps.home]));
    for (let read = 1; ; read++) {
      const status = await store.loadStatus();
      if (!isObj(status) || !Array.isArray(status.agents)) return { usage: null, reason: "run status has no agents list" };
      const agents = status.agents.filter(isObj);
      if (agents.every((a) => typeof a.state === "string" && SETTLED.has(a.state))) return { usage: agents.map(toRecord) };
      if (read >= maxReads) {
        const open = agents.filter((a) => !SETTLED.has(String(a.state))).map((a) => `${String(a.label ?? a.name ?? a.id)} (${String(a.state)})`);
        return { usage: null, reason: `usage not settled after ${maxReads} reads: ${open.join(", ")}` };
      }
      await deps.sleep(interval);
    }
  } catch (e) {
    return { usage: null, reason: `run store unreadable: ${msg(e)}` };
  }
}

/** A read as the interpreter's `readUsage` effect value (`InterpreterDeps.readUsage`): the summarized report, or
 * no report and the reason as `usageError`. */
export function usageEffectValue(cfg: SdlcConfig, read: UsageRead): { usage: UsageReport | null; usageError: string | null } {
  return read.usage === null ? { usage: null, usageError: read.reason } : { usage: summarizeUsage(cfg, read.usage), usageError: null };
}

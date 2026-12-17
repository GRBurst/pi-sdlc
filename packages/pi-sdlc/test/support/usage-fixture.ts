// A valid, small usage report for the machine tests (spec §11): one step, one cloud model.
import type { UsageReport, UsageTotals } from "../../src/core/types.ts";

const t = (cost: number): UsageTotals => ({ agents: 1, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost });
const z: UsageTotals = { agents: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

export const USAGE: UsageReport = {
  keys: [{ name: "design", ...t(0.42) }],
  models: [{ name: "cloud/big:high", ...t(0.42) }],
  local: z,
  cloud: t(0.42),
  total: t(0.42),
};

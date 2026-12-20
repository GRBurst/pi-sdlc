// Deterministic tier scoring (pure): graded levels in, a tier out.
import type { ScoringConfig } from "./config.ts";
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { Level, RiskSignalKind, Tier } from "./types.ts";

export interface ScoreResult {
  score: number;
  points: Record<RiskSignalKind, number>;
  vetoes: RiskSignalKind[];
  tier: Tier;
}

function pointsOf(kind: RiskSignalKind, level: Level, scoring: ScoringConfig): number {
  if (level === 0) return 0;
  const w = scoring.weights[kind];
  const p = level === 1 ? w.level1 : w.level2;
  return kind === "thin_or_missing_tests" ? Math.min(p, scoring.thinTestsCap) : p;
}

export function scoreTier(levels: Readonly<Record<RiskSignalKind, Level>>, scoring: ScoringConfig): ScoreResult {
  const points = Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, pointsOf(k, levels[k], scoring)])) as Record<RiskSignalKind, number>;
  const score = RISK_SIGNAL_KINDS.reduce((sum, k) => sum + points[k], 0);
  const vetoes = RISK_SIGNAL_KINDS.filter((k) => scoring.veto.includes(k) && levels[k] === 2);
  const tier: Tier = vetoes.length > 0 || score >= scoring.thresholds.critical
    ? "critical"
    : score >= scoring.thresholds.standard ? "standard" : "low";
  return { score, points, vetoes, tier };
}

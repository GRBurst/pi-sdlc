// The tier question's record and audit (F4): what a run writes to `tier.json` in its launch dir and, over
// the records of earlier runs, whether the question is asked more often than the owner's target. Pure:
// imports only core.
import { isObj } from "./decode.ts";
import { decideTier } from "./tier-question.ts";
import { RISK_SIGNAL_KINDS, TIERS } from "./types.ts";
import type { Level, RiskSignalKind, Tier, TierQuestion, TierRecord, TierScore } from "./types.ts";

export const TIER_FILE = "tier.json";
const VERSION = 1;
/** The audit reads the newest runs that could ask, this many at most. */
export const AUDIT_WINDOW = 20;
/** Below this many runs that could ask, a rate says nothing. */
const MIN_RUNS = 10;
const TARGET_PERCENT = 20;

/** The record of one run's tier decision: `previous` is the tier before it, `tier` the one the run goes on with.
 * No path and no text is copied. */
export function tierRecord(i: {
  previous: Tier; floor: Tier | undefined; designTier: Tier; tier: Tier; score: TierScore; question: TierQuestion | null;
}): TierRecord {
  const { previous, floor, designTier, score, question } = i;
  // Under a critical floor every scored tier is critical, so no score could lead to a question.
  const askable = floor !== "critical" && TIERS.some((scored) => decideTier({ previous, scored, floor, designTier }).kind === "ask");
  return {
    version: VERSION,
    tier: i.tier,
    design: designTier,
    floor: floor ?? null,
    score: {
      tier: score.tier,
      points: score.score,
      undecided: score.undecided !== null,
      levels: Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, score.levels[k]])) as Record<RiskSignalKind, Level>,
      unmeasured: score.unmeasured === null ? null : [...score.unmeasured],
    },
    askable,
    question: question === null ? null
      : { recommended: question.recommended, previous: question.previous, direction: question.direction, approved: question.approved },
  };
}

type Check = (v: unknown) => boolean;
/** An object with exactly these keys, each passing its check. */
const exactly = (fields: Readonly<Record<string, Check>>): Check => (v) =>
  isObj(v) && Object.keys(v).length === Object.keys(fields).length &&
  Object.entries(fields).every(([key, check]) => Object.hasOwn(v, key) && check(v[key]));
const oneOf = (values: readonly unknown[]): Check => (v) => values.includes(v);
const isTier = oneOf(TIERS);
const isKind = oneOf(RISK_SIGNAL_KINDS);
const isBool: Check = (v) => typeof v === "boolean";
const isPoints: Check = (v) => Number.isInteger(v) && (v as number) >= 0;

const isQuestion = exactly({ recommended: isTier, previous: isTier, direction: oneOf(["raise", "lower"]), approved: isBool });
const isRecord = exactly({
  version: oneOf([VERSION]),
  tier: isTier,
  design: isTier,
  floor: oneOf([null, ...TIERS]),
  score: exactly({
    tier: isTier,
    points: isPoints,
    undecided: isBool,
    levels: exactly(Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, oneOf([0, 1, 2])]))),
    unmeasured: (v) => v === null || (Array.isArray(v) && v.every(isKind)),
  }),
  askable: isBool,
  question: (v) => v === null || isQuestion(v),
});

/** A `tier.json`'s text as a record, or null for anything but what `tierRecord` writes. */
export function parseTierRecord(text: string): TierRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(value) ? (value as TierRecord) : null;
}

/** The notice about the question rate over `records` (newest first), or null while it is within the target or
 * too few runs could ask. Numbers only: nothing of a record is quoted. */
export function tierAudit(records: readonly TierRecord[]): string | null {
  const counted = records.filter((r) => r.askable).slice(0, AUDIT_WINDOW);
  const asked = counted.flatMap((r) => (r.question === null ? [] : [{ approved: r.question.approved, blind: (r.score.unmeasured?.length ?? 0) > 0 }]));
  if (counted.length < MIN_RUNS || asked.length * 100 <= counted.length * TARGET_PERCENT) return null;
  const percent = Math.round((asked.length * 100) / counted.length);
  const kept = asked.filter((a) => !a.approved).length;
  const blind = asked.filter((a) => a.blind).length;
  return `tier question: asked in ${asked.length} of the last ${counted.length} runs that could ask (${percent} %, target at most ${TARGET_PERCENT} %). ` +
    `You kept the old tier in ${kept} of the ${asked.length}. In ${blind} of the ${asked.length} the repository had neither a surfaces manifest nor a witness command. See README, "Tier audit".`;
}

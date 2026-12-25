// Deterministic tier scoring's owner question (CT-1..CT-3): the keep/ask decision and the
// `sdlc-confirm-tier` checkpoint. Pure: imports only core.
import { C1_PROMPT_MAX, cappedContext } from "./brief.ts";
import type { ScoringConfig } from "./config.ts";
import { quotePath } from "./plan.ts";
import { effectiveTier } from "./routing.ts";
import { scoreTier } from "./scoring.ts";
import { oneLine, utf8Bytes } from "./text.ts";
import { RISK_SIGNAL_KINDS, tierRank } from "./types.ts";
import type { Tier, TierScore } from "./types.ts";

/** What `decideTier` concludes: keep the run's tier, or ask the owner once. */
export type TierDecision =
  | { kind: "keep"; tier: Tier }
  | { kind: "ask"; recommended: Tier; previous: Tier; direction: "raise" | "lower" };

/** The ask variant of a `TierDecision`. */
export type TierAsk = Extract<TierDecision, { kind: "ask" }>;

/** The `sdlc-confirm-tier` checkpoint (CT-2): prompt, witness context, no view. */
export interface TierCheckpoint {
  name: "sdlc-confirm-tier";
  prompt: string;
  context: string[];
  view: null;
}

const ELLIPSIS = "…";

/** CT-1: the keep/ask rule. S is the scored tier under the floor; a run critical only through an
 * approved C2 (its design tier and floor are not critical) stays critical whatever the score. */
export function decideTier(i: { previous: Tier; scored: Tier; floor: Tier | undefined; designTier: Tier }): TierDecision {
  const s = effectiveTier(i.scored, i.floor);
  if (i.previous === "critical" && effectiveTier(i.designTier, i.floor) !== "critical") {
    return { kind: "keep", tier: "critical" };
  }
  if ((i.previous === "critical") !== (s === "critical")) {
    return { kind: "ask", recommended: s, previous: i.previous, direction: s === "critical" ? "raise" : "lower" };
  }
  return { kind: "keep", tier: tierRank(i.previous) >= tierRank(s) ? i.previous : s };
}

/** CT-3: the reason of the tier question, the first case that applies. */
function reasonOf(ask: TierAsk, score: TierScore, scoring: ScoringConfig): string {
  if (score.undecided !== null) return `the scoring could not decide: ${oneLine(score.undecided).replaceAll("<!--", "< !--")}`;
  if (score.vetoes.length > 0) return `a level-2 signal vetoes: ${score.vetoes.join(", ")}`;
  const { points } = scoreTier(score.levels, scoring);
  const contributions = RISK_SIGNAL_KINDS
    .filter((k) => score.levels[k] > 0)
    .map((k) => `${k} ${score.levels[k]} (+${points[k]})`)
    .join(", ");
  const shown = contributions === "" ? "no signal" : contributions;
  return ask.direction === "raise"
    ? `the score ${score.score} reaches the critical threshold ${scoring.thresholds.critical} (${shown})`
    : `the score ${score.score} is below the critical threshold ${scoring.thresholds.critical} with no veto (${shown})`;
}

/** CT-2's prompt: the fixed head and tail around the reason, at most `C1_PROMPT_MAX` bytes; `clause` belongs to the tail. When
 * it would be longer, only the reason is cut, at a code point boundary, ending in `…`: the longest
 * prompt that fits. */
function promptOf(ask: TierAsk, reason: string, clause: string): string {
  const head = `Recommended tier ${ask.recommended} (${ask.direction} from ${ask.previous}) because `;
  const tail = `${clause}: accept?`;
  if (utf8Bytes(head) + utf8Bytes(reason) + utf8Bytes(tail) <= C1_PROMPT_MAX) return `${head}${reason}${tail}`;
  const room = C1_PROMPT_MAX - utf8Bytes(head) - utf8Bytes(tail) - utf8Bytes(ELLIPSIS);
  let shown = "";
  let used = 0;
  for (const cp of reason) {
    const n = utf8Bytes(cp);
    if (used + n > room) break;
    shown += cp;
    used += n;
  }
  return `${head}${shown}${ELLIPSIS}${tail}`;
}

/** CT-2: the `sdlc-confirm-tier` checkpoint. One context line per witness in score order, or the
 * single line `no witnesses`, capped like C1's context with a truncation line naming the evidence.
 * The kinds nothing measured (F4b) come first in the context, so that its cap never cuts them, and end the prompt: pew's
 * foreground dialog shows the prompt alone. */
export function tierCheckpoint(ask: TierAsk, score: TierScore, scoring: ScoringConfig): TierCheckpoint {
  const lines = score.witnesses.length === 0
    ? ["no witnesses"]
    : score.witnesses.map(
        (w) => `- ${w.kind} ${w.level} at ${quotePath(w.path)}: ${w.rule} ${oneLine(w.detail)}`,
      );
  // nothing to say when every kind had a source, or when the tree was not read and nobody knows
  const blind = score.unmeasured?.length ? score.unmeasured.join(", ") : null;
  const clause = blind === null ? "" : `; not measured, as there is no surfaces manifest and no witness command: ${blind}`;
  const first = blind === null ? [] : [`- not measured: ${blind} (no .pi-sdlc/surfaces.json at the launch HEAD, no witness command)`];
  return {
    name: "sdlc-confirm-tier",
    prompt: promptOf(ask, reasonOf(ask, score, scoring), clause),
    context: cappedContext([...first, ...lines].join("\n"), "… (truncated, see the score evidence)"),
    view: null,
  };
}
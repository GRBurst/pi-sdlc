// The escalation ladder (spec §5.2, R4): which rung runs the next attempt of a slice after a
// failure, when to stop (human_stop), and when an attempt starts red. It decides spend (local vs
// cloud). Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { aliasIsLocal, roleAlias, rung0Role } from "./routing.ts";
import { repeatedSig, isTrigger } from "./signature.ts";
import type { FailureSig } from "./signature.ts";
import type { Tier } from "./types.ts";

/** One failed attempt: the rung (an index into `R`) it ran on and the failure it left. */
export interface Attempt {
  rung: number;
  failure: FailureSig;
}

/** The next attempt's rung, or the end of the ladder: `exhausted` (no rung is left for this failure) or `stuck`
 * (the environment: the same commit failure twice, whatever rungs remain). */
export type NextRung = { rung: number } | { stop: "human_stop"; why: "exhausted" | "stuck" };

/**
 * `R = [m0] ++ ladder[t]` as aliases (spec §5.2): `m0` is `implementCloud[t]` iff the switch
 * `workflows.hybrid.startAtCloud` is on, `t = critical` and the slice has `startAtCloud`, else `implement[t]`. A fresh array. Throws a TypeError when
 * `models` has no role for `m0` (a broken config, never a silent fallback).
 */
export function rungs(cfg: SdlcConfig, tier: Tier, startAtCloud: boolean | undefined): string[] {
  const role = rung0Role(tier, startAtCloud, cfg.workflows.hybrid.startAtCloud);
  const m0 = roleAlias(cfg, role, tier);
  if (m0 === undefined) throw new TypeError(`config.workflows.hybrid.models has no role ${JSON.stringify(role)}`);
  return [m0, ...cfg.workflows.hybrid.ladder[tier]];
}

function isLocalRung(cfg: SdlcConfig, alias: string): boolean {
  const local = aliasIsLocal(cfg, alias);
  if (local === undefined) throw new TypeError(`config.aliases has no alias ${JSON.stringify(alias)}`);
  return local;
}

/**
 * The outcome after the failure of the last attempt (spec §5.2). `R` is `rungs(...)`; `history`
 * holds the failed attempts `0..a` in order (the last is `f_a` on rung `r_a`, `prev = f_{a-1}`).
 *
 * - a stuck environment (`commit_failed` with `f_{a-1}`'s signature, `a ≥ 1`) → `human_stop`;
 * - `trigger = isTrigger(f_a, f_{a-1})`; `localUsed` counts the local rungs run so far;
 * - the next rung is the least `i > r_a` that is cloud, or any `i` while `R[r_a]` is local,
 *   no trigger and `localUsed < localRetryCap`; none → `human_stop`. So a rung after a cloud rung
 *   is never local and `r` strictly increases (≤ |R| attempts).
 *
 * Throws a RangeError for an empty history or rungs that are not strictly increasing indices of
 * `R`, a TypeError for a rung alias the config does not define.
 */
export function nextRung(cfg: SdlcConfig, R: readonly string[], history: readonly Attempt[]): NextRung {
  if (history.length === 0) throw new RangeError("nextRung: empty history (no failure to answer)");
  history.forEach(({ rung }, j) => {
    if (!Number.isInteger(rung) || rung < 0 || rung >= R.length || (j > 0 && rung <= history[j - 1].rung)) {
      throw new RangeError(`nextRung: attempt ${j} ran rung ${rung}, not a later index of R (|R| = ${R.length})`);
    }
  });
  const a = history.length - 1;
  const { rung: current, failure } = history[a];
  const prev = a >= 1 ? history[a - 1].failure : undefined;
  if (failure.kind === "commit_failed" && repeatedSig(failure, prev)) return { stop: "human_stop", why: "stuck" };

  const local = R.map((alias) => isLocalRung(cfg, alias));
  const localUsed = history.filter((h) => local[h.rung]).length;
  const retryLocal = local[current] && !isTrigger(failure, prev) && localUsed < cfg.workflows.hybrid.localRetryCap;
  for (let i = current + 1; i < R.length; i++) {
    if (!local[i] || retryLocal) return { rung: i };
  }
  return { stop: "human_stop", why: "exhausted" };
}

/**
 * R4: `redRequired(a) ⇔ a = 0 ∨ kind(f_{a-1}) = not_red ∨ attempt a-1 established no red`. `history` holds
 * the failed attempts `0..a-1` before attempt `a` (empty for the first); an entry's `red` says whether red was
 * established in it (absent: it was, as in an `Attempt`). By the kinds the last clause adds no case (every
 * attempt without a red failed as `not_red`); it guards a state the phase did not build.
 */
export function redRequired(history: readonly { failure: FailureSig; red?: boolean }[]): boolean {
  if (history.length === 0) return true;
  const last = history[history.length - 1];
  return last.failure.kind === "not_red" || last.red === false;
}

// Routing helpers (spec §4, §5.1, §5.2, §8): alias names, physical refs per role and tier, local vs
// cloud, the effective tier, the C2 offer and the rung 0 role. Pure: no node, pi or pew imports.
import { parsePhysicalRef } from "./model-ref.ts";
import type { SdlcConfig } from "./config.ts";
import { tierRank } from "./types.ts";
import type { RiskSignal, RiskSignalKind, Role, Tier } from "./types.ts";

/** Spec §4 alias naming: `sdlc-hybrid-<r>` when the tiers resolve equal, else `sdlc-hybrid-<r>-<tier>`. */
export function hybridAliasName(role: string, tier?: Tier): string {
  return tier === undefined ? `sdlc-hybrid-${role}` : `sdlc-hybrid-${role}-${tier}`;
}

/** The alias a role names at a tier; undefined when `models` has no such role (own keys only). */
export function roleAlias(cfg: SdlcConfig, role: string, tier: Tier): string | undefined {
  return Object.hasOwn(cfg.workflows.hybrid.models, role)
    ? cfg.workflows.hybrid.models[role][tier]
    : undefined;
}

/** The physical ref an alias names; undefined for an alias the config does not define (own keys only). */
export function physical(cfg: SdlcConfig, alias: string): string | undefined {
  return Object.hasOwn(cfg.aliases, alias) ? cfg.aliases[alias] : undefined;
}

/**
 * A physical ref is local when its provider (before the first `/`) is one of `localProviders`
 * (spec §5.2). Throws a TypeError for a string that is no physical ref: refs come from the
 * validated `aliases`, so a bad one is a broken config, never a cloud model.
 */
export function isLocal(cfg: SdlcConfig, ref: string): boolean {
  const parsed = parsePhysicalRef(ref);
  if (parsed === null) throw new TypeError(`not a physical ref: ${JSON.stringify(ref)}`);
  return cfg.localProviders.includes(parsed.provider);
}

/**
 * The locality of an alias (the ladder's rungs are aliases, spec §5.2): alias -> physical ->
 * isLocal. Returns undefined for an alias the config does not define; a defined alias whose
 * ref is unparseable throws, as `isLocal` does.
 */
export function aliasIsLocal(cfg: SdlcConfig, alias: string): boolean | undefined {
  const ref = physical(cfg, alias);
  return ref === undefined ? undefined : isLocal(cfg, ref);
}

/** `t = max(proposed, floor, signalFloor)` (spec §5.1); an absent floor adds nothing. */
export function effectiveTier(proposed: Tier, floor?: Tier, signalFloor?: Tier): Tier {
  return [floor, signalFloor].reduce<Tier>((t, f) => (f !== undefined && tierRank(f) > tierRank(t) ? f : t), proposed);
}

/** The risk-signal floor and what set it (spec §5.1, §8): `tier` is `signalFloor`; `kinds` are the signal kinds of the
 * matched rules whose tier is that floor, each once, in the order of the rules and of their `when`: what the brief
 * tells the owner raised the tier. Empty when no rule matched. */
export interface SignalFloorBasis {
  readonly tier: Tier;
  readonly kinds: readonly RiskSignalKind[];
}

/**
 * The risk-signal floor (spec §5.1, X3) with the kinds that set it: the max tier of the `riskFloor` rules whose
 * `when` kinds are all among the design's signal kinds, and `low` when none is. A rule with two kinds needs both;
 * it only ever raises, so the tier is monotone in the signal set.
 */
export function signalFloorBasis(cfg: SdlcConfig, signals: readonly RiskSignal[]): SignalFloorBasis {
  const reported = new Set(signals.map((s) => s.signal));
  const matched = cfg.workflows.hybrid.riskFloor.filter((r) => r.when.every((k) => reported.has(k)));
  const tier = matched.reduce<Tier>((t, r) => (tierRank(r.tier) > tierRank(t) ? r.tier : t), "low");
  return { tier, kinds: [...new Set(matched.filter((r) => r.tier === tier).flatMap((r) => r.when))] };
}

/** The risk-signal floor (spec §5.1, X3): the tier of `signalFloorBasis`. */
export const signalFloor = (cfg: SdlcConfig, signals: readonly RiskSignal[]): Tier => signalFloorBasis(cfg, signals).tier;

/** C2 (spec §8) is offered iff askRaiseToCritical and the tier is not critical yet. */
export function raiseOffered(cfg: SdlcConfig, tier: Tier): boolean {
  return cfg.workflows.hybrid.askRaiseToCritical && tier !== "critical";
}

/** Rung 0 (spec §5.2): implementCloud iff the switch `workflows.hybrid.startAtCloud` (`on`) ∧ critical ∧
 * the slice's flag, else implement. */
export function rung0Role(tier: Tier, startAtCloud: boolean | undefined, on: boolean): Role {
  return on && tier === "critical" && startAtCloud === true ? "implementCloud" : "implement";
}

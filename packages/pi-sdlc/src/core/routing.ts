// Routing helpers (spec §4, §5.1, §5.2, §8): alias names, physical refs per role and tier, local vs
// cloud, the effective tier, the C2 offer and the rung 0 role. Pure: no node, pi or pew imports.
import { parsePhysicalRef } from "./model-ref.ts";
import type { SdlcConfig } from "./config.ts";
import { tierRank } from "./types.ts";
import type { Role, Tier } from "./types.ts";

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

/** `t = max(proposed, floor)` (spec §5.1); an absent floor adds nothing. */
export function effectiveTier(proposed: Tier, floor?: Tier): Tier {
  return floor !== undefined && tierRank(floor) > tierRank(proposed) ? floor : proposed;
}

/** C2 (spec §8) is offered iff askRaiseToCritical and the tier is not critical yet. */
export function raiseOffered(cfg: SdlcConfig, tier: Tier): boolean {
  return cfg.workflows.hybrid.askRaiseToCritical && tier !== "critical";
}

/** Rung 0 (spec §5.2): implementCloud iff the switch `workflows.hybrid.startAtCloud` (`on`) ∧ critical ∧
 * the slice's flag, else implement. */
export function rung0Role(tier: Tier, startAtCloud: boolean | undefined, on: boolean): Role {
  return on && tier === "critical" && startAtCloud === true ? "implementCloud" : "implement";
}

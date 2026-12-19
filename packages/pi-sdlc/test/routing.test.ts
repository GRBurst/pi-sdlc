// Model references and routing helpers (spec §4, §5.1, §5.2, §8): physical refs, alias names,
// local vs cloud, the effective tier, the C2 offer, the rung 0 choice, and the role × tier
// property: `physical(roleAlias(cfg, r, t))` equals the §4 cell over the fixture slots. The
// expected table below is written out from the spec, not derived from the fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isPhysicalRef, parsePhysicalRef, THINKING_LEVELS } from "../src/core/model-ref.ts";
import { THINKING_LEVELS as CONFIG_THINKING_LEVELS } from "../src/core/config.ts";
import {
  aliasIsLocal, hybridAliasName, isLocal, effectiveTier, physical, raiseOffered, roleAlias, rung0Role, signalFloor, signalFloorBasis,
} from "../src/core/routing.ts";
import { RISK_SIGNAL_KINDS, ROLES, TIERS } from "../src/core/types.ts";
import type { Role, RiskSignal, RiskSignalKind, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import type { SdlcConfig } from "../src/core/config.ts";

test("physical refs: provider/model:thinking with a thinking level", () => {
  for (const ok of ["local/fast:high", "cloud/top:xhigh", "a/b:off"]) {
    assert.equal(isPhysicalRef(ok), true, ok);
  }
  for (const bad of ["", "local/fast", "a/b:turbo", "9x", "local:high", "/fast:high"]) {
    assert.equal(isPhysicalRef(bad), false, JSON.stringify(bad));
  }
});

test("parsePhysicalRef splits provider, model and thinking", () => {
  assert.deepEqual(parsePhysicalRef("local/fast:high"), { provider: "local", model: "fast", thinking: "high" });
  assert.deepEqual(parsePhysicalRef("a/b/c:off"), { provider: "a", model: "b/c", thinking: "off" });
  assert.equal(parsePhysicalRef("local/fast"), null);
});

test("THINKING_LEVELS: config.ts re-exports the model-ref list (same reference), with the seven levels", () => {
  assert.equal(CONFIG_THINKING_LEVELS, THINKING_LEVELS);
  assert.deepEqual([...THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("hybridAliasName: sdlc-hybrid-<r>, or with the tier when the tiers differ", () => {
  assert.equal(hybridAliasName("recon"), "sdlc-hybrid-recon");
  assert.equal(hybridAliasName("finalReview", "critical"), "sdlc-hybrid-finalReview-critical");
});

test("isLocal: the provider before the first slash is a local provider, matched exactly", () => {
  const cfg = defaultConfig();
  assert.equal(isLocal(cfg, "local/fast:high"), true);
  assert.equal(isLocal(cfg, "cloud/top:high"), false);
  assert.equal(isLocal(cfg, "localish/x:high"), false);
});

test("isLocal throws on an unparseable ref: it is never silently cloud", () => {
  const cfg = defaultConfig();
  for (const bad of ["local", "local/fast", ""]) {
    assert.throws(() => isLocal(cfg, bad), TypeError, JSON.stringify(bad));
  }
});

test("aliasIsLocal: alias -> physical -> isLocal; undefined for an unknown alias", () => {
  const cfg = defaultConfig();
  assert.equal(aliasIsLocal(cfg, "sdlc-hybrid-recon"), true);
  assert.equal(aliasIsLocal(cfg, "sdlc-hybrid-design"), false);
  assert.equal(aliasIsLocal(cfg, "sdlc-hybrid-finalReview-low"), true);
  assert.equal(aliasIsLocal(cfg, "sdlc-hybrid-finalReview-critical"), false);
  assert.equal(aliasIsLocal(cfg, "nosuchAlias"), undefined);
  assert.equal(aliasIsLocal(cfg, "constructor"), undefined);
});

test("effectiveTier is the max over the 9 (proposed, floor) pairs, floor optional", () => {
  const expected: Record<string, Tier> = {
    "low low": "low", "low standard": "standard", "low critical": "critical",
    "standard low": "standard", "standard standard": "standard", "standard critical": "critical",
    "critical low": "critical", "critical standard": "critical", "critical critical": "critical",
  };
  for (const p of TIERS) {
    for (const f of TIERS) {
      assert.equal(effectiveTier(p, f), expected[`${p} ${f}`], `${p} floor ${f}`);
    }
    assert.equal(effectiveTier(p, undefined), p, `${p} without a floor`);
  }
});

test("raiseOffered: C2 is offered iff askRaiseToCritical and the tier is not critical", () => {
  const cfg = defaultConfig();
  assert.equal(raiseOffered(cfg, "low"), true);
  assert.equal(raiseOffered(cfg, "standard"), true);
  assert.equal(raiseOffered(cfg, "critical"), false);
  cfg.workflows.hybrid.askRaiseToCritical = false;
  assert.equal(raiseOffered(cfg, "low"), false);
  assert.equal(raiseOffered(cfg, "standard"), false);
});

test("rung0Role: implementCloud iff switch ∧ critical ∧ flag (all 12 combinations)", () => {
  for (const t of TIERS) {
    for (const on of [true, false]) {
      for (const flag of [true, false, undefined]) {
        const want = on && t === "critical" && flag === true ? "implementCloud" : "implement";
        assert.equal(rung0Role(t, flag, on), want, `${t} switch=${on} flag=${String(flag)}`);
      }
    }
  }
});

test("rung0Role: implementCloud iff critical and startAtCloud (switch on)", () => {
  for (const t of TIERS) {
    assert.equal(rung0Role(t, true, true), t === "critical" ? "implementCloud" : "implement", `${t} startAtCloud`);
    assert.equal(rung0Role(t, false, true), "implement", `${t} no startAtCloud`);
    assert.equal(rung0Role(t, undefined, true), "implement", `${t} unset`);
  }
});

// The spec §4 matrix, written out with the fixture slots F=local/fast, D=local/deep,
// M=cloud/mid, T=cloud/top. Order: [low, standard, critical].
const SPEC_MATRIX: Record<string, [string, string, string]> = {
  recon: ["local/fast:high", "local/fast:high", "local/fast:high"],
  design: ["cloud/top:high", "cloud/top:high", "cloud/top:high"],
  brief: ["cloud/mid:medium", "cloud/mid:medium", "cloud/mid:medium"],
  plan: ["cloud/mid:medium", "cloud/mid:medium", "cloud/mid:high"],
  planReview: ["cloud/mid:medium", "cloud/mid:medium", "cloud/mid:high"],
  implement: ["local/fast:high", "local/fast:high", "local/fast:high"],
  implementCloud: ["cloud/mid:medium", "cloud/mid:medium", "cloud/mid:medium"],
  preReview: ["local/fast:high", "local/fast:high", "local/fast:high"],
  finalReview: ["local/deep:xhigh", "cloud/mid:medium", "cloud/top:high"],
  audit: ["cloud/mid:medium", "cloud/mid:medium", "cloud/mid:medium"],
  cleanup: ["local/fast:low", "local/fast:low", "local/fast:low"],
  guardian: ["cloud/top:high", "cloud/top:high", "cloud/top:high"], // v0.2.0 (D22)
};

test("the literal table covers every fixed role", () => {
  assert.deepEqual(Object.keys(SPEC_MATRIX).sort(), [...ROLES].sort());
});

test("property: physical(roleAlias(cfg, r, t)) is the §4 cell for every fixed role and tier", () => {
  const cfg = defaultConfig();
  for (const role of ROLES) {
    TIERS.forEach((tier, i) => {
      assert.equal(physical(cfg, roleAlias(cfg, role, tier) ?? ""), SPEC_MATRIX[role][i], `${role} ${tier}`);
    });
  }
});

test("property: an extra gate role resolves like a fixed one", () => {
  const cfg: SdlcConfig = defaultConfig();
  const hy = cfg.workflows.hybrid;
  // a second final reviewer at critical only (D21): its own aliases, one per tier
  hy.models.finalReview2 = {
    low: "sdlc-hybrid-finalReview2-low",
    standard: "sdlc-hybrid-finalReview2-standard",
    critical: "sdlc-hybrid-finalReview2-critical",
  };
  cfg.aliases["sdlc-hybrid-finalReview2-low"] = "local/deep:xhigh";
  cfg.aliases["sdlc-hybrid-finalReview2-standard"] = "cloud/mid:medium";
  cfg.aliases["sdlc-hybrid-finalReview2-critical"] = "cloud/top:high";
  const expected = ["local/deep:xhigh", "cloud/mid:medium", "cloud/top:high"];
  TIERS.forEach((tier, i) => {
    assert.equal(physical(cfg, roleAlias(cfg, "finalReview2", tier) ?? ""), expected[i], tier);
  });
});

test("guardian (v0.2.0): one alias sdlc-hybrid-guardian at every tier, a cloud model", () => {
  const cfg = defaultConfig();
  for (const t of TIERS) {
    assert.equal(roleAlias(cfg, "guardian", t), "sdlc-hybrid-guardian", t);
  }
  assert.equal(aliasIsLocal(cfg, "sdlc-hybrid-guardian"), false);
});

test("roleAlias is undefined for a role the config does not name", () => {
  assert.equal(roleAlias(defaultConfig(), "nosuchRole" as Role, "low"), undefined);
});

test("Object.hasOwn guards: inherited names are not roles or aliases", () => {
  const cfg = defaultConfig();
  for (const name of ["constructor", "__proto__", "toString"]) {
    for (const t of TIERS) {
      assert.equal(roleAlias(cfg, name, t), undefined, `role ${name} ${t}`);
    }
    assert.equal(physical(cfg, name), undefined, `alias ${name}`);
  }
});

test("physical: an unknown alias is undefined", () => {
  assert.equal(physical(defaultConfig(), "sdlc-hybrid-nosuch"), undefined);
});

// ---- M6.7: the risk-signal floor (spec §5.1, AC18). The oracle is a literal rank table and a literal
// subset test, not the module's own helpers.
const RANK: Record<Tier, number> = { low: 0, standard: 1, critical: 2 };
const sig = (kind: RiskSignalKind): RiskSignal => ({ signal: kind, path: "src/x.ts:1", why: "w" });
const sigs = (...kinds: RiskSignalKind[]): RiskSignal[] => kinds.map(sig);

/** Every subset of the six kinds (64), as a kind list in spec order. */
const SUBSETS: RiskSignalKind[][] = Array.from({ length: 1 << RISK_SIGNAL_KINDS.length }, (_, mask) =>
  RISK_SIGNAL_KINDS.filter((_k, i) => (mask & (1 << i)) !== 0),
);

/** The spec formula, written out: max over the rules whose `when` is within the kinds, and low. */
function oracleSignalFloor(rules: { when: RiskSignalKind[]; tier: Tier }[], kinds: RiskSignalKind[]): Tier {
  let best = 0;
  for (const r of rules) {
    if (r.when.every((k) => kinds.includes(k))) best = Math.max(best, RANK[r.tier]);
  }
  return TIERS[best];
}

test("signalFloor defaults: auth_security_trust → critical; high_fan_in alone → low (nothing); none → low", () => {
  const cfg = defaultConfig();
  assert.equal(signalFloor(cfg, sigs("auth_security_trust")), "critical");
  assert.equal(signalFloor(cfg, sigs("high_fan_in")), "low");
  assert.equal(signalFloor(cfg, []), "low");
  assert.equal(signalFloor(cfg, sigs("high_fan_in", "thin_or_missing_tests")), "critical");
  assert.equal(signalFloor(cfg, sigs("thin_or_missing_tests")), "low");
  assert.equal(signalFloor(cfg, sigs("public_or_wire_contract")), "standard");
  assert.equal(signalFloor(cfg, sigs("schema_serialization_migration")), "critical");
  assert.equal(signalFloor(cfg, sigs("concurrency_unsafe_ffi")), "critical");
});

test("signalFloor equals the spec formula over all 64 kind sets (default rules)", () => {
  const cfg = defaultConfig();
  for (const kinds of SUBSETS) {
    assert.equal(signalFloor(cfg, sigs(...kinds)), oracleSignalFloor(cfg.workflows.hybrid.riskFloor, kinds), kinds.join(","));
  }
});

test("signalFloor reads the kinds as a set: repeats and order change nothing", () => {
  const cfg = defaultConfig();
  assert.equal(signalFloor(cfg, sigs("thin_or_missing_tests", "high_fan_in", "high_fan_in")), "critical");
  assert.equal(signalFloor(cfg, sigs("high_fan_in", "high_fan_in")), "low");
  const a = sigs("public_or_wire_contract", "high_fan_in");
  assert.equal(signalFloor(cfg, a), signalFloor(cfg, [...a].reverse()));
});

test("signalFloor: no rules means low; a rule with two kinds needs both", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.riskFloor = [];
  assert.equal(signalFloor(cfg, sigs(...RISK_SIGNAL_KINDS)), "low");
  cfg.workflows.hybrid.riskFloor = [{ when: ["high_fan_in", "public_or_wire_contract"], tier: "standard" }];
  assert.equal(signalFloor(cfg, sigs("high_fan_in")), "low");
  assert.equal(signalFloor(cfg, sigs("public_or_wire_contract")), "low");
  assert.equal(signalFloor(cfg, sigs("public_or_wire_contract", "high_fan_in", "thin_or_missing_tests")), "standard");
});

test("signalFloor: the max of the matching rules; a lower rule cannot mask a higher; rule order is irrelevant", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.riskFloor = [
    { when: ["high_fan_in"], tier: "critical" },
    { when: ["high_fan_in"], tier: "standard" },
    { when: ["thin_or_missing_tests"], tier: "low" },
  ];
  assert.equal(signalFloor(cfg, sigs("high_fan_in")), "critical");
  assert.equal(signalFloor(cfg, sigs("thin_or_missing_tests")), "low");
  cfg.workflows.hybrid.riskFloor.reverse();
  assert.equal(signalFloor(cfg, sigs("high_fan_in")), "critical");
  cfg.workflows.hybrid.riskFloor = [
    { when: ["high_fan_in"], tier: "standard" },
    { when: ["high_fan_in"], tier: "low" },
  ];
  assert.equal(signalFloor(cfg, sigs("high_fan_in")), "standard");
});

test("property: signalFloor is monotone in the signal set and equals the formula (random rule sets, every subset pair)", () => {
  let seed = 12345;
  const rnd = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const cfg = defaultConfig();
  for (let round = 0; round < 30; round++) {
    cfg.workflows.hybrid.riskFloor = Array.from({ length: rnd(8) }, () => {
      const when = new Set<RiskSignalKind>([RISK_SIGNAL_KINDS[rnd(6)]]);
      for (let i = rnd(3); i > 0; i--) when.add(RISK_SIGNAL_KINDS[rnd(6)]);
      return { when: [...when], tier: TIERS[rnd(3)] };
    });
    for (const small of SUBSETS) {
      for (const big of SUBSETS) {
        if (!small.every((k) => big.includes(k))) continue;
        assert.ok(
          RANK[signalFloor(cfg, sigs(...small))] <= RANK[signalFloor(cfg, sigs(...big))],
          `${small.join(",")} ⊆ ${big.join(",")} with ${JSON.stringify(cfg.workflows.hybrid.riskFloor)}`,
        );
        assert.equal(signalFloor(cfg, sigs(...big)), oracleSignalFloor(cfg.workflows.hybrid.riskFloor, big));
      }
    }
  }
});

// ---- M6.7 review F1/F3: the floor with the signal kinds that set it (what the brief names and the design phase carries).
test("signalFloorBasis defaults: the tier of signalFloor and the kinds of the matched rules at that tier, in rule order", () => {
  const cfg = defaultConfig();
  assert.deepEqual(signalFloorBasis(cfg, []), { tier: "low", kinds: [] });
  assert.deepEqual(signalFloorBasis(cfg, sigs("high_fan_in")), { tier: "low", kinds: [] });
  assert.deepEqual(signalFloorBasis(cfg, sigs("auth_security_trust")), { tier: "critical", kinds: ["auth_security_trust"] });
  assert.deepEqual(signalFloorBasis(cfg, sigs("public_or_wire_contract")), { tier: "standard", kinds: ["public_or_wire_contract"] });
  // a two-kind rule names both of its kinds, in the rule's order, whatever the order the design reported them in
  assert.deepEqual(signalFloorBasis(cfg, sigs("thin_or_missing_tests", "high_fan_in")), { tier: "critical", kinds: ["high_fan_in", "thin_or_missing_tests"] });
  // a matched rule below the floor is not named: it did not set it
  assert.deepEqual(signalFloorBasis(cfg, sigs("public_or_wire_contract", "auth_security_trust")), { tier: "critical", kinds: ["auth_security_trust"] });
  // several rules at the floor: their kinds, the config's order, each kind once
  assert.deepEqual(
    signalFloorBasis(cfg, sigs("concurrency_unsafe_ffi", "auth_security_trust", "concurrency_unsafe_ffi")),
    { tier: "critical", kinds: ["auth_security_trust", "concurrency_unsafe_ffi"] },
  );
});

test("signalFloorBasis: a kind that two matched rules at the floor share is named once, in the order of its first rule", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.riskFloor = [
    { when: ["thin_or_missing_tests", "high_fan_in"], tier: "critical" },
    { when: ["high_fan_in"], tier: "critical" },
    { when: ["concurrency_unsafe_ffi"], tier: "standard" },
  ];
  assert.deepEqual(
    signalFloorBasis(cfg, sigs("high_fan_in", "thin_or_missing_tests", "concurrency_unsafe_ffi")),
    { tier: "critical", kinds: ["thin_or_missing_tests", "high_fan_in"] },
  );
});

test("property: signalFloorBasis.tier is signalFloor and its kinds are the formula's (default and random rules, all 64 kind sets)", () => {
  let seed = 4242;
  const rnd = (n: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const cfg = defaultConfig();
  for (let round = 0; round < 31; round++) {
    if (round > 0) {
      cfg.workflows.hybrid.riskFloor = Array.from({ length: rnd(8) }, () => {
        const when = new Set<RiskSignalKind>([RISK_SIGNAL_KINDS[rnd(6)]]);
        for (let i = rnd(3); i > 0; i--) when.add(RISK_SIGNAL_KINDS[rnd(6)]);
        return { when: [...when], tier: TIERS[rnd(3)] };
      });
    }
    const rules = cfg.workflows.hybrid.riskFloor;
    for (const kinds of SUBSETS) {
      const tier = oracleSignalFloor(rules, kinds);
      const named: RiskSignalKind[] = [];
      for (const r of rules) {
        if (!r.when.every((k) => kinds.includes(k)) || RANK[r.tier] !== RANK[tier]) continue;
        for (const k of r.when) if (!named.includes(k)) named.push(k);
      }
      const got = signalFloorBasis(cfg, sigs(...kinds));
      assert.equal(got.tier, signalFloor(cfg, sigs(...kinds)), kinds.join(","));
      assert.deepEqual(got, { tier, kinds: named }, `${kinds.join(",")} with ${JSON.stringify(rules)}`);
      if (RANK[tier] > 0) assert.ok(got.kinds.length > 0, "a floor above low names a kind");
      assert.ok(got.kinds.every((k) => kinds.includes(k)), "only kinds the design reported");
    }
  }
});

test("property: effectiveTier(proposed, floor, signalFloor) is the max of its inputs, all 27 triples, each input optional", () => {
  for (const p of TIERS) {
    for (const f of TIERS) {
      for (const s of TIERS) {
        assert.equal(RANK[effectiveTier(p, f, s)], Math.max(RANK[p], RANK[f], RANK[s]), `${p} ${f} ${s}`);
      }
      assert.equal(RANK[effectiveTier(p, f, undefined)], Math.max(RANK[p], RANK[f]), `${p} ${f} -`);
      assert.equal(RANK[effectiveTier(p, undefined, f)], Math.max(RANK[p], RANK[f]), `${p} - ${f}`);
    }
  }
});

test("property: the effective tier is at least signalFloor(signals) for every kind set, proposal and floor", () => {
  const cfg = defaultConfig();
  for (const kinds of SUBSETS) {
    const sf = signalFloor(cfg, sigs(...kinds));
    for (const p of TIERS) {
      for (const f of [undefined, ...TIERS]) {
        assert.ok(RANK[effectiveTier(p, f, sf)] >= RANK[sf]);
        assert.ok(RANK[effectiveTier(p, f, sf)] >= RANK[p]);
      }
    }
  }
});

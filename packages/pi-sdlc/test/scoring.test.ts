// scoreTier (CT-2, AC-1, INV-1..INV-4): the pure tier scorer over the default and random valid configs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/core/config.ts";
import type { ScoringConfig } from "../src/core/config.ts";
import { scoreTier } from "../src/core/scoring.ts";
import { RISK_SIGNAL_KINDS, tierRank } from "../src/core/types.ts";
import type { Level, RiskSignalKind, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

type Levels = Record<RiskSignalKind, Level>;
const K = RISK_SIGNAL_KINDS;
const DEFAULT: ScoringConfig = defaultConfig().workflows.hybrid.scoring;
const zero = (): Levels => Object.fromEntries(K.map((k) => [k, 0])) as Levels;
const lv = (o: Partial<Levels>): Levels => ({ ...zero(), ...o });
const all = (): Levels[] => {
  let out: Levels[] = [zero()];
  for (const k of K) out = out.flatMap((l) => ([0, 1, 2] as Level[]).map((v) => ({ ...l, [k]: v })));
  return out;
};

/** Independent oracle written from CT-2. */
function oracle(l: Levels, c: ScoringConfig): { score: number; tier: Tier; vetoes: RiskSignalKind[] } {
  let score = 0;
  for (const k of K) {
    let p = l[k] === 0 ? 0 : l[k] === 1 ? c.weights[k].level1 : c.weights[k].level2;
    if (k === "thin_or_missing_tests") p = Math.min(p, c.thinTestsCap);
    score += p;
  }
  const vetoes = K.filter((k) => c.veto.includes(k) && l[k] === 2);
  const tier: Tier = vetoes.length > 0 || score >= c.thresholds.critical ? "critical" : score >= c.thresholds.standard ? "standard" : "low";
  return { score, tier, vetoes };
}

test("AC-1: the default config gives the listed (score, tier, vetoes)", () => {
  const cases: [Partial<Levels>, number, Tier, RiskSignalKind[]][] = [
    [{}, 0, "low", []],
    [{ public_or_wire_contract: 1 }, 1, "low", []],
    [{ thin_or_missing_tests: 2 }, 2, "standard", []],
    [{ auth_security_trust: 1, thin_or_missing_tests: 2 }, 4, "standard", []],
    [{ concurrency_unsafe_ffi: 2 }, 4, "standard", []],
    [{ destructive_irreversible: 1, schema_serialization_migration: 1 }, 4, "standard", []],
    [{ high_fan_in: 2, thin_or_missing_tests: 2 }, 5, "critical", []],
    [{ auth_security_trust: 1, schema_serialization_migration: 1, destructive_irreversible: 1 }, 6, "critical", []],
    [{ schema_serialization_migration: 2 }, 5, "critical", ["schema_serialization_migration"]],
    [{ public_or_wire_contract: 2, thin_or_missing_tests: 1 }, 5, "critical", []],
  ];
  for (const [l, score, tier, vetoes] of cases) {
    const r = scoreTier(lv(l), DEFAULT);
    assert.deepEqual({ score: r.score, tier: r.tier, vetoes: r.vetoes }, { score, tier, vetoes }, JSON.stringify(l));
  }
});

test("CT-2: points are per level, thin is capped, vetoes follow kind order", () => {
  const r = scoreTier(lv({ high_fan_in: 2, thin_or_missing_tests: 2, destructive_irreversible: 2, auth_security_trust: 2 }), {
    ...DEFAULT, thinTestsCap: 1,
  });
  assert.deepEqual(r.points, {
    high_fan_in: 3, public_or_wire_contract: 0, auth_security_trust: 5, schema_serialization_migration: 0,
    concurrency_unsafe_ffi: 0, thin_or_missing_tests: 1, destructive_irreversible: 5,
  });
  assert.equal(r.score, 14);
  assert.deepEqual(r.vetoes, ["auth_security_trust", "destructive_irreversible"]);
});

test("INV-1: all 3^7 assignments equal the oracle under the default config", () => {
  const ls = all();
  assert.equal(ls.length, 2187);
  for (const l of ls) {
    const r = scoreTier(l, DEFAULT);
    assert.deepEqual({ score: r.score, tier: r.tier, vetoes: r.vetoes }, oracle(l, DEFAULT), JSON.stringify(l));
  }
});

// seeded random valid configs (a small LCG; only configs parseConfig accepts are kept)
function randomConfigs(n: number): ScoringConfig[] {
  let seed = 12345;
  const rnd = (m: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
  const out: ScoringConfig[] = [];
  for (let tries = 0; out.length < n && tries < 20000; tries++) {
    const weights = Object.fromEntries(K.map((k) => {
      const l1 = rnd(4);
      return [k, { level1: l1, level2: l1 + rnd(6) }];
    })) as ScoringConfig["weights"];
    const std = 1 + rnd(5);
    const sc: ScoringConfig = {
      weights,
      veto: K.filter((k) => k !== "thin_or_missing_tests" && rnd(3) === 0),
      thresholds: { standard: std, critical: std + 1 + rnd(8) },
      thinTestsCap: rnd(5),
      fanIn: { level1: 5, level2: 10 },
      docExtensions: [".md"],
    };
    const c = defaultConfig();
    c.workflows.hybrid.scoring = sc;
    if (parseConfig(c).ok) out.push(sc);
  }
  assert.ok(out.length >= 20, "enough valid random configs");
  return out;
}

test("INV-2: monotone in the levels, on the defaults and on random valid configs", () => {
  const ls = all();
  for (const cfg of [DEFAULT, ...randomConfigs(25)]) {
    const rs = ls.map((l) => scoreTier(l, cfg));
    for (let i = 0; i < ls.length; i += 7) {
      for (let j = 0; j < ls.length; j += 11) {
        const a = ls[i]!, b = ls[j]!;
        if (!K.every((k) => a[k] <= b[k])) continue;
        assert.ok(rs[i]!.score <= rs[j]!.score);
        assert.ok(tierRank(rs[i]!.tier) <= tierRank(rs[j]!.tier));
      }
    }
  }
});

test("INV-2: monotone, exhaustive single-step raises on the defaults", () => {
  for (const l of all()) {
    const a = scoreTier(l, DEFAULT);
    for (const k of K) {
      if (l[k] === 2) continue;
      const b = scoreTier({ ...l, [k]: (l[k] + 1) as Level }, DEFAULT);
      assert.ok(a.score <= b.score && tierRank(a.tier) <= tierRank(b.tier));
    }
  }
});

test("INV-3: threshold boundaries, for valid configs without a level-2 veto kind", () => {
  for (const cfg of [DEFAULT, ...randomConfigs(25)]) {
    // a levels vector whose score is exactly s, built from the non-veto-relevant points, when one exists
    const ls = all().filter((l) => K.every((k) => !(cfg.veto.includes(k) && l[k] === 2)));
    const by = (s: number): Levels | undefined => ls.find((l) => scoreTier(l, cfg).score === s);
    const want: [number, Tier][] = [
      [cfg.thresholds.standard - 1, "low"], [cfg.thresholds.standard, "standard"],
      [cfg.thresholds.critical - 1, "standard"], [cfg.thresholds.critical, "critical"],
    ];
    for (const [s, tier] of want) {
      const l = by(s);
      if (l) assert.equal(scoreTier(l, cfg).tier, tier, `score ${s}`);
    }
  }
  assert.ok(all().some((l) => scoreTier(l, DEFAULT).score === 4), "reaches critical−1");
});

test("INV-4: one or two level-1 kinds, and thin at level 2 alone, are never critical", () => {
  for (const cfg of [DEFAULT, ...randomConfigs(25)]) {
    for (const a of K) {
      assert.notEqual(scoreTier(lv({ [a]: 1 }), cfg).tier, "critical");
      for (const b of K) if (a !== b) assert.notEqual(scoreTier(lv({ [a]: 1, [b]: 1 }), cfg).tier, "critical");
    }
    assert.notEqual(scoreTier(lv({ thin_or_missing_tests: 2 }), cfg).tier, "critical");
  }
});

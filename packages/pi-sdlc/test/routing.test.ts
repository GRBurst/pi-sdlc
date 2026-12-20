// Model references and routing helpers (spec §4, §5.1, §5.2, §8): physical refs, alias names,
// local vs cloud, the effective tier, the C2 offer, the rung 0 choice, and the role × tier
// property: `physical(roleAlias(cfg, r, t))` equals the §4 cell over the fixture slots. The
// expected table below is written out from the spec, not derived from the fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as routingModule from "../src/core/routing.ts";
import { isPhysicalRef, parsePhysicalRef, THINKING_LEVELS } from "../src/core/model-ref.ts";
import { THINKING_LEVELS as CONFIG_THINKING_LEVELS } from "../src/core/config.ts";
import {
  aliasIsLocal, hybridAliasName, isLocal, effectiveTier, physical, raiseOffered, roleAlias, rung0Role,
} from "../src/core/routing.ts";
import { ROLES, TIERS } from "../src/core/types.ts";
import type { Role, Tier } from "../src/core/types.ts";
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

test("effectiveTier is max(proposed, floor); the signal floor API is gone (AC-11)", () => {
  assert.equal(effectiveTier.length, 2);
  assert.equal(effectiveTier("low", "critical"), "critical");
  assert.equal(effectiveTier("standard", "low"), "standard");
  for (const name of ["signalFloor", "signalFloorBasis"]) assert.ok(!(name in routingModule), name);
});

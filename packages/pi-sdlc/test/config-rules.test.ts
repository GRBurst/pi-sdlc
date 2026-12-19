// Cross-field rules of parseConfig (spec §14.2): (a) provider requirements (D17), (b) review
// gates (D21), and the role-name pattern of `models`' keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/core/config.ts";
import { defaultConfig } from "./support/config-fixture.ts";

type Json = any;
const hy = (c: Json) => c.workflows.hybrid;
const M = "workflows.hybrid.models";
const R = "workflows.hybrid.reviews";
const OTHER = "/agent/extensions/other-ext/**"; // a selector that is no entry of childExtensions.base

/** The sorted error paths of `c`; [] when it parses. */
function paths(c: unknown): string[] {
  const r = parseConfig(c);
  if (r.ok) return [];
  for (const e of r.errors) assert.ok(e.message.length > 0, `empty message at ${e.path}`);
  return r.errors.map((e) => e.path).sort();
}

const final2 = (role = "finalReview2") => ({
  name: "final2", step: "final_review", role, when: "every_attempt", sample: 1,
});
const allTiers = (c: Json) => ({ ...hy(c).models.finalReview }); // aliases of all three tiers

const CASES: [string, (c: Json) => void, string[]][] = [
  // (a) provider requirements
  ["requirement in base", (c) => { c.providerRequirements = { cloud: c.childExtensions.base[0] }; }, []],
  ["requirement not in base: one error for all of cloud's aliases", (c) => { c.providerRequirements = { cloud: OTHER }; }, ["providerRequirements.cloud"]],
  ["local's requirement not in base", (c) => { c.providerRequirements = { local: OTHER, cloud: c.childExtensions.base[1] }; }, ["providerRequirements.local"]],
  ["a provider no alias routes to", (c) => { c.providerRequirements = { remote: OTHER }; }, []],
  ["the provider is the ref up to the first /", (c) => { c.aliases.extra = "vendor/org/m:high"; c.providerRequirements = { "vendor/org": OTHER }; }, []],
  ["an unused alias routes too", (c) => { c.aliases.extra = "vendor/org/m:high"; c.providerRequirements = { vendor: OTHER }; }, ["providerRequirements.vendor"]],
  // v0.2.0, rule (f): models.guardian is a fixed role, so rule (a) covers its alias
  ["the guardian's provider alone: its requirement not in base", (c) => { c.aliases["sdlc-hybrid-guardian"] = "vendor/m:high"; c.providerRequirements = { vendor: OTHER }; }, ["providerRequirements.vendor"]],
  ["the guardian's provider alone: its requirement in base", (c) => { c.aliases["sdlc-hybrid-guardian"] = "vendor/m:high"; c.providerRequirements = { vendor: c.childExtensions.base[1] }; }, []],
  // (b) review gates
  ["duplicate name in a tier", (c) => { hy(c).reviews.standard.push({ ...hy(c).reviews.standard[1] }); }, [`${R}.standard.2.name`]],
  ["gate role not in models", (c) => { hy(c).reviews.low[1].role = "reviewer"; }, [`${R}.low.1.role`]],
  ["extra role named by a gate, all three tiers", (c) => { hy(c).models.finalReview2 = allTiers(c); hy(c).reviews.critical.push(final2()); }, []],
  ["extra role named by a gate, a tier missing", (c) => { hy(c).models.finalReview2 = allTiers(c); delete hy(c).models.finalReview2.critical; hy(c).reviews.critical.push(final2()); }, [`${M}.finalReview2.critical`]],
  ["extra role named by a gate, absent from models", (c) => { hy(c).reviews.critical.push(final2()); }, [`${R}.critical.2.role`]],
  ["[5.1] an extra role no gate names", (c) => { hy(c).models.spare = allTiers(c); }, []],
  ["gate named plan", (c) => { hy(c).reviews.low[1].name = "plan"; }, [`${R}.low.1.name`]],
  ["gate named design", (c) => { hy(c).reviews.critical[0].name = "design"; }, [`${R}.critical.0.name`]],
  ["gate named guardian (v0.2.0: a step)", (c) => { hy(c).reviews.low[1].name = "guardian"; }, [`${R}.low.1.name`]],
  ["gate named audit with step final_review", (c) => { hy(c).reviews.standard[1].name = "audit"; }, [`${R}.standard.1.name`]],
  ["gate named final_review with step final_review", (c) => { hy(c).reviews.critical = [{ ...final2("finalReview"), name: "final_review" }]; }, []],
  // role names ^[a-z][A-Za-z0-9]*$
  ["role name Final-2", (c) => { hy(c).models["Final-2"] = allTiers(c); }, [`${M}.Final-2`]],
  ["role name final_2", (c) => { hy(c).models.final_2 = allTiers(c); }, [`${M}.final_2`]],
  ["role name 2final", (c) => { hy(c).models["2final"] = allTiers(c); }, [`${M}.2final`]],
  ["role name final-2", (c) => { hy(c).models["final-2"] = allTiers(c); }, [`${M}.final-2`]],
  // no negated selector (spec 5.2): pew's last match wins, so a "!" entry could disable a requirement
  ["base [A, !A]", (c) => { const a = c.childExtensions.base[0]; c.childExtensions.base = [a, `!${a}`]; c.providerRequirements = { cloud: a }; }, ["childExtensions.base.1"]],
  ["research [!*]", (c) => { c.childExtensions.research = ["!*"]; }, ["childExtensions.research.0"]],
  ["requirement !*", (c) => { c.providerRequirements = { cloud: "!*" }; }, ["providerRequirements.cloud"]],
  ["requirement !* of a provider no alias routes to", (c) => { c.providerRequirements = { remote: "!*" }; }, ["providerRequirements.remote"]],
  // broken parts: the field rules' errors only, never a cascade
  ["models no map: no role errors", (c) => { hy(c).models = []; }, [M]],
  ["childExtensions no map: rule (a) skipped", (c) => { c.childExtensions = []; c.providerRequirements = { cloud: OTHER }; }, ["childExtensions"]],
  ["requirement no string: one error", (c) => { c.providerRequirements = { cloud: 3 }; }, ["providerRequirements.cloud"]],
  ["alias ref no string: rule (a) skipped", (c) => { c.aliases.x = 3; c.providerRequirements = { cloud: OTHER }; }, ["aliases.x"]],
  ["base null: rule (a) skipped", (c) => { c.childExtensions.base = null; c.providerRequirements = { cloud: OTHER }; }, ["childExtensions.base"]],
];

for (const [name, mutate, expected] of CASES) {
  test(`cross-field: ${name}`, () => {
    const c = defaultConfig();
    mutate(c);
    assert.deepEqual(paths(c), expected);
  });
}

test("the cross-field errors join the field rules' in one list", () => {
  const c: Json = defaultConfig();
  c.maxSlices = 0;
  c.providerRequirements = { cloud: OTHER };
  hy(c).reviews.low[1].role = "reviewer";
  hy(c).models["Final-2"] = allTiers(c);
  assert.deepEqual(paths(c), ["maxSlices", "providerRequirements.cloud", `${M}.Final-2`, `${R}.low.1.role`]);
});

test("broken reviews and aliases: the field rules' errors only, no exception", () => {
  const c: Json = defaultConfig();
  c.aliases = ["no", "map"];
  c.providerRequirements = { cloud: OTHER }; // rule (a) cannot read the aliases
  hy(c).reviews = {
    low: [null, 7],
    standard: "gates",
    critical: [{ ...final2("nobody"), sample: 2 }, { ...final2(), name: "plan", when: "x" }, { ...final2(), role: 42 }],
  };
  assert.deepEqual(paths(c), [
    "aliases", `${R}.critical.0.sample`, `${R}.critical.1.when`, `${R}.critical.2.role`,
    `${R}.low.0`, `${R}.low.1`, `${R}.standard`,
  ]);
});

test("documents broken above the rules' parts never throw", () => {
  const broken = [
    { workflows: { hybrid: [] } },
    { workflows: { hybrid: { reviews: { low: "x" }, models: 1 } }, aliases: 1 },
    { aliases: { a: "cloud/m:high" }, providerRequirements: { cloud: "s" }, childExtensions: { base: "s" } },
  ];
  for (const raw of broken) assert.ok(paths(raw).length > 0);
});

// v0.2.0 rules (d) and (e): every error pinned in full; an unnamed duplicate must not hide behind a field error.
const RFP = "workflows.hybrid.riskFloor";
const G = (i: number) => `languages.guides.${i}`;
const RULES: [string, (c: Json) => void, { path: string; message: string }[]][] = [
  ["(e) when repeats a kind", (c) => { hy(c).riskFloor[3].when = ["high_fan_in", "high_fan_in"]; },
    [{ path: `${RFP}.3.when`, message: "must not repeat a kind" }]],
  ["(e) when repeats a kind, later position", (c) => { hy(c).riskFloor[0].when = ["auth_security_trust", "high_fan_in", "auth_security_trust"]; },
    [{ path: `${RFP}.0.when`, message: "must not repeat a kind" }]],
  ["(e) when empty", (c) => { hy(c).riskFloor[4].when = []; },
    [{ path: `${RFP}.4.when`, message: "must have 1..6 entries" }]],
  ["(e) the same when in two rules is allowed", (c) => { hy(c).riskFloor.push({ ...hy(c).riskFloor[0], tier: "standard" }); }, []],
  ["(d) duplicate guide name", (c) => { c.languages.guides[2].name = "rust"; },
    [{ path: `${G(2)}.name`, message: "duplicate guide name" }]],
  ["(d) no manifest and no extension", (c) => { c.languages.guides[1].manifests = []; c.languages.guides[1].extensions = []; },
    [{ path: `${G(1)}.manifests`, message: "needs at least one manifest or extension" }]],
  ["(d) a duplicate name shows beside an unrelated field error", (c) => { c.languages.guides[0].guide = "rel"; c.languages.guides[1].name = "rust"; },
    [{ path: `${G(0)}.guide`, message: "must be an absolute path" }, { path: `${G(1)}.name`, message: "duplicate guide name" }]],
  ["(d) a broken guide named like an earlier one is a duplicate too", (c) => { c.languages.guides[1].guide = "rel"; c.languages.guides[1].name = "rust"; },
    [{ path: `${G(1)}.guide`, message: "must be an absolute path" }, { path: `${G(1)}.name`, message: "duplicate guide name" }]],
  ["(d) a bad name does not also read as a duplicate", (c) => { c.languages.guides[0].name = "Nix"; c.languages.guides[1].name = "Nix"; },
    [{ path: `${G(0)}.name`, message: "must be a guide name ^[a-z][a-z0-9-]*$" }, { path: `${G(1)}.name`, message: "must be a guide name ^[a-z][a-z0-9-]*$" }]],
  ["(d) a malformed guide entry skips the rule", (c) => { c.languages.guides[0] = 7; },
    [{ path: G(0), message: "must be an object" }]],
];
for (const [name, mutate, expected] of RULES) {
  test(`languages/riskFloor rules: ${name}`, () => {
    const c = defaultConfig();
    mutate(c);
    const r = parseConfig(c);
    assert.deepEqual(r.ok ? [] : r.errors, expected);
  });
}

test("riskFloor when with 7 entries: the size error, and the unavoidable repeat", () => {
  const c: Json = defaultConfig();
  hy(c).riskFloor[0].when = [
    "high_fan_in", "public_or_wire_contract", "auth_security_trust", "schema_serialization_migration",
    "concurrency_unsafe_ffi", "thin_or_missing_tests", "high_fan_in",
  ];
  assert.deepEqual(paths(c), [`${RFP}.0.when`, `${RFP}.0.when`]);
});

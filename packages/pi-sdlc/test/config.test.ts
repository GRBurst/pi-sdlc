import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/core/config.ts";
import type { ConfigResult } from "../src/core/config.ts";
import { DEFAULT_CELLS, DEFAULT_LADDER, FIXTURE_SLOTS, defaultConfig } from "./support/config-fixture.ts";

type Json = any;

function errorPaths(r: ConfigResult): string[] {
  assert.equal(r.ok, false, "expected errors");
  if (r.ok) return [];
  for (const e of r.errors) assert.ok(e.message.length > 0, `empty message at ${e.path}`);
  return r.errors.map((e) => e.path);
}

test("the default fixture parses and comes back unchanged", () => {
  assert.deepEqual(parseConfig(defaultConfig()), { ok: true, value: defaultConfig() });
});

/** Spec §4 resolved over the fixture slots by hand, independent of DEFAULT_CELLS. */
const ALIASES_21 = {
  "sdlc-hybrid-recon": "local/fast:high",
  "sdlc-hybrid-design": "cloud/top:high",
  "sdlc-hybrid-brief": "cloud/mid:medium",
  "sdlc-hybrid-plan-low": "cloud/mid:medium",
  "sdlc-hybrid-plan-standard": "cloud/mid:medium",
  "sdlc-hybrid-plan-critical": "cloud/mid:high",
  "sdlc-hybrid-planReview-low": "cloud/mid:medium",
  "sdlc-hybrid-planReview-standard": "cloud/mid:medium",
  "sdlc-hybrid-planReview-critical": "cloud/mid:high",
  "sdlc-hybrid-implement": "local/fast:high",
  "sdlc-hybrid-implementCloud": "cloud/mid:medium",
  "sdlc-hybrid-preReview": "local/fast:high",
  "sdlc-hybrid-finalReview-low": "local/deep:xhigh",
  "sdlc-hybrid-finalReview-standard": "cloud/mid:medium",
  "sdlc-hybrid-finalReview-critical": "cloud/top:high",
  "sdlc-hybrid-audit": "cloud/mid:medium",
  "sdlc-hybrid-cleanup": "local/fast:low",
  "sdlc-hybrid-fix1": "local/deep:xhigh",
  "sdlc-hybrid-fix2": "cloud/mid:medium",
  "sdlc-hybrid-fix3": "cloud/top:high",
  "sdlc-hybrid-fix4": "cloud/top:xhigh",
};

test("the fixture has the shape of HM's default rendering over the fixture slots", () => {
  const c = defaultConfig();
  const h = c.workflows.hybrid;
  assert.equal(Object.keys(ALIASES_21).length, 21);
  assert.deepEqual(c.aliases, ALIASES_21);
  assert.deepEqual(c.localProviders, ["local"]);
  assert.deepEqual(c.providerRequirements, {});
  assert.deepEqual(h.models.finalReview, {
    low: "sdlc-hybrid-finalReview-low",
    standard: "sdlc-hybrid-finalReview-standard",
    critical: "sdlc-hybrid-finalReview-critical",
  });
  assert.deepEqual(h.models.recon, {
    low: "sdlc-hybrid-recon", standard: "sdlc-hybrid-recon", critical: "sdlc-hybrid-recon",
  });
  const fix = ["sdlc-hybrid-fix1", "sdlc-hybrid-fix2", "sdlc-hybrid-fix3", "sdlc-hybrid-fix4"];
  for (const t of ["low", "standard", "critical"] as const) assert.deepEqual(h.ladder[t], fix);
  assert.deepEqual(
    h.reviews.low.map((g) => [g.name, g.step, g.role, g.when, g.sample]),
    [
      ["pre_review", "pre_review", "preReview", "first_attempt", 1],
      ["final_review", "final_review", "finalReview", "every_attempt", 1],
      ["audit", "audit", "audit", "every_attempt", 0.125],
    ],
  );
  assert.deepEqual(h.reviews.standard, h.reviews.low.slice(0, 2));
  assert.deepEqual(h.reviews.critical, h.reviews.low.slice(0, 2));
});

test("defaultConfig returns a fresh object on every call", () => {
  const a = defaultConfig();
  a.workflows.hybrid.reviews.low[2].sample = 0.5;
  a.aliases.extra = "x/y:low";
  const b = defaultConfig();
  assert.equal(b.workflows.hybrid.reviews.low[2].sample, 0.125);
  assert.equal(b.aliases.extra, undefined);
});

test("the fixture's shared tables are frozen", () => {
  assert.ok(Object.isFrozen(FIXTURE_SLOTS));
  assert.ok(Object.isFrozen(DEFAULT_LADDER));
  assert.ok(Object.isFrozen(DEFAULT_CELLS));
  for (const cells of Object.values(DEFAULT_CELLS)) assert.ok(Object.isFrozen(cells));
});

test("a document that is no object fails at (root)", () => {
  for (const raw of [null, [], "x", 1]) assert.deepEqual(errorPaths(parseConfig(raw)), ["(root)"]);
});

test("size messages name the bounds", () => {
  const c: Json = defaultConfig();
  c.workflows.hybrid.ladder.critical = [];
  c.localProviders = [];
  const r = parseConfig(c);
  assert.ok(!r.ok);
  assert.deepEqual(r.errors.map((e) => e.message).sort(), ["must have 1..8 entries", "must have at least 1 entry"]);
});

test("artifacts.archiveDir: null and an absolute path parse", () => {
  for (const dir of [null, "/srv/sdlc-archive"]) {
    const c = defaultConfig();
    c.artifacts.archiveDir = dir;
    assert.ok(parseConfig(c).ok, String(dir));
  }
});

test("localHealthUrl: a full http URL and null parse; nothing is appended", () => {
  for (const url of ["http://h:1/health", null]) {
    const c = defaultConfig();
    c.localHealthUrl = url;
    const r = parseConfig(c);
    assert.ok(r.ok, String(url));
    assert.equal(r.value.localHealthUrl, url);
  }
});

const hy = (c: Json) => c.workflows.hybrid;
const gate = (i: number) => ({
  name: `final${i}`, step: "final_review", role: "finalReview", when: "every_attempt", sample: 1,
});

const MAX_TIMER = 2147483647; // setTimeout's limit

/** One mutation each, and the single error path it must produce. */
const CASES: [string, (c: Json) => void, string][] = [
  ["unknown top key", (c) => { c.extra = 1; }, "extra"],
  ["missing role tier", (c) => { delete hy(c).models.audit.low; }, "workflows.hybrid.models.audit.low"],
  ["alias target without thinking", (c) => { c.aliases["sdlc-hybrid-recon"] = "local/fast"; }, "aliases.sdlc-hybrid-recon"],
  ["undefined alias", (c) => { hy(c).models.plan.critical = "sdlc-hybrid-nope"; }, "workflows.hybrid.models.plan.critical"],
  ["empty ladder", (c) => { hy(c).ladder.critical = []; }, "workflows.hybrid.ladder.critical"],
  ["auditRate is an unknown key", (c) => { hy(c).auditRate = 0.125; }, "workflows.hybrid.auditRate"],
  ["sample above 1", (c) => { hy(c).reviews.low[2].sample = 1.5; }, "workflows.hybrid.reviews.low.2.sample"],
  ["unknown when", (c) => { hy(c).reviews.low[0].when = "sometimes"; }, "workflows.hybrid.reviews.low.0.when"],
  ["gate step not a review step", (c) => { hy(c).reviews.low[0].step = "implement"; }, "workflows.hybrid.reviews.low.0.step"],
  ["9 gates in one tier", (c) => { hy(c).reviews.critical = Array.from({ length: 9 }, (_, i) => gate(i)); }, "workflows.hybrid.reviews.critical"],
  ["gate name Final", (c) => { hy(c).reviews.standard[1].name = "Final"; }, "workflows.hybrid.reviews.standard.1.name"],
  ["missing step", (c) => { delete c.steps.brief; }, "steps.brief"],
  ["planReviewRounds 0", (c) => { hy(c).planReviewRounds = 0; }, "workflows.hybrid.planReviewRounds"],
  ["localRetryCap 9", (c) => { hy(c).localRetryCap = 9; }, "workflows.hybrid.localRetryCap"],
  ["no local provider", (c) => { c.localProviders = []; }, "localProviders"],
  ["maxSlices 0", (c) => { c.maxSlices = 0; }, "maxSlices"],
  ["unknown step", (c) => { c.steps.deploy = { ...c.steps.plan }; }, "steps.deploy"],
  ["relative instructions", (c) => { c.steps.plan.instructions = "steps/plan.md"; }, "steps.plan.instructions"],
  ["bad contextFiles", (c) => { c.steps.recon.contextFiles = ["project", "home"]; }, "steps.recon.contextFiles.1"],
  ["empty selector", (c) => { c.childExtensions.research = [""]; }, "childExtensions.research.0"],
  ["relative gitDotDirs", (c) => { c.gitDotDirs = ["/abs/dir", "rel/dir"]; }, "gitDotDirs.1"],
  ["featureBranchPrefix x", (c) => { c.featureBranchPrefix = "x"; }, "featureBranchPrefix"],
  ["localHealthUrl ftp", (c) => { c.localHealthUrl = "ftp://h:1/health"; }, "localHealthUrl"],
  ["artifacts.dir ../x", (c) => { c.artifacts.dir = "../x"; }, "artifacts.dir"],
  ["relative archiveDir", (c) => { c.artifacts.archiveDir = "archive"; }, "artifacts.archiveDir"],
  ["onExceed maybe", (c) => { c.slices.onExceed = "maybe"; }, "slices.onExceed"],
  ["chunkLines 10", (c) => { c.review.chunkLines = 10; }, "review.chunkLines"],
  ["empty testPathMarker", (c) => { c.review.testPathMarkers = [""]; }, "review.testPathMarkers.0"],
  ["implementMs 0", (c) => { c.timeouts.implementMs = 0; }, "timeouts.implementMs"],
  // review F1, F2, F8
  ["agentMs above the timer limit", (c) => { c.timeouts.agentMs = MAX_TIMER + 1; }, "timeouts.agentMs"],
  ["checkMs + 30000 above the timer limit", (c) => { c.timeouts.checkMs = MAX_TIMER - 29999; }, "timeouts.checkMs"],
  ["missing fixed role", (c) => { delete hy(c).models.recon; }, "workflows.hybrid.models.recon"],
  ["ladder entry undefined", (c) => { hy(c).ladder.low[1] = "sdlc-hybrid-nope"; }, "workflows.hybrid.ladder.low.1"],
  ["9 ladder rungs", (c) => { hy(c).ladder.standard = Array(9).fill("sdlc-hybrid-fix1"); }, "workflows.hybrid.ladder.standard"],
  ["unknown thinking level", (c) => { c.aliases["sdlc-hybrid-design"] = "a/b:turbo"; }, "aliases.sdlc-hybrid-design"],
  ["bad alias name", (c) => { c.aliases["1bad"] = "local/fast:high"; }, "aliases.1bad"],
  ["bare localHealthUrl", (c) => { c.localHealthUrl = "http://h:1"; }, "localHealthUrl"],
  ["localHealthUrl without host", (c) => { c.localHealthUrl = "http://:1/health"; }, "localHealthUrl"],
  ["featureBranchPrefix a//", (c) => { c.featureBranchPrefix = "a//"; }, "featureBranchPrefix"],
  ["artifacts.dir .", (c) => { c.artifacts.dir = "."; }, "artifacts.dir"],
  ["artifacts.dir ./", (c) => { c.artifacts.dir = "./"; }, "artifacts.dir"],
  ["askRaiseToCritical not boolean", (c) => { hy(c).askRaiseToCritical = "yes"; }, "workflows.hybrid.askRaiseToCritical"],
  ["finalizeCleanup not boolean", (c) => { hy(c).finalizeCleanup = 1; }, "workflows.hybrid.finalizeCleanup"],
  ["artifacts.commit not boolean", (c) => { c.artifacts.commit = "false"; }, "artifacts.commit"],
  ["localRetryCap -1", (c) => { hy(c).localRetryCap = -1; }, "workflows.hybrid.localRetryCap"],
  ["localRetryCap 0", (c) => { hy(c).localRetryCap = 0; }, "workflows.hybrid.localRetryCap"],
  ["planReviewRounds 6", (c) => { hy(c).planReviewRounds = 6; }, "workflows.hybrid.planReviewRounds"],
  ["maxSlices 51", (c) => { c.maxSlices = 51; }, "maxSlices"],
  ["unknown gate key", (c) => { hy(c).reviews.low[0].extra = 1; }, "workflows.hybrid.reviews.low.0.extra"],
  ["empty gate role", (c) => { hy(c).reviews.low[1].role = ""; }, "workflows.hybrid.reviews.low.1.role"],
  ["negative sample", (c) => { hy(c).reviews.standard[0].sample = -0.1; }, "workflows.hybrid.reviews.standard.0.sample"],
  ["string sample", (c) => { hy(c).reviews.low[1].sample = "1"; }, "workflows.hybrid.reviews.low.1.sample"],
  ["maxFiles 0", (c) => { c.slices.maxFiles = 0; }, "slices.maxFiles"],
  ["maxImplLines 1.5", (c) => { c.slices.maxImplLines = 1.5; }, "slices.maxImplLines"],
  ["mechanicalFactor 0.5", (c) => { c.slices.mechanicalFactor = 0.5; }, "slices.mechanicalFactor"],
  ["empty testKeep", (c) => { c.review.testKeep = ["assert", ""]; }, "review.testKeep.1"],
  ["implementTurns 0", (c) => { c.budget.implementTurns = 0; }, "budget.implementTurns"],
  ["empty base selector", (c) => { c.childExtensions.base = [""]; }, "childExtensions.base.0"],
  ["empty requirement selector", (c) => { c.providerRequirements.other = ""; }, "providerRequirements.other"],
  ["empty requirement provider", (c) => { c.providerRequirements[""] = "/agent/extensions/auth-ext/**"; }, "providerRequirements."],
  ["version 2", (c) => { c.version = 2; }, "version"],
  ["empty skill", (c) => { c.steps.design.skills = [""]; }, "steps.design.skills.0"],
  ["unknown step key", (c) => { c.steps.fix.extra = 1; }, "steps.fix.extra"],
  ["unknown workflow", (c) => { c.workflows.other = {}; }, "workflows.other"],
];

for (const [name, mutate, path] of CASES) {
  test(`one error at ${path}: ${name}`, () => {
    const c = defaultConfig();
    mutate(c);
    assert.deepEqual(errorPaths(parseConfig(c)), [path]);
  });
}

test("all errors at once", () => {
  const c = defaultConfig();
  for (const [, mutate] of CASES) mutate(c);
  const got = errorPaths(parseConfig(c)).sort();
  // a later mutation of the same field replaces an earlier one: one error per path
  assert.deepEqual(got, [...new Set(CASES.map(([, , path]) => path))].sort());
});

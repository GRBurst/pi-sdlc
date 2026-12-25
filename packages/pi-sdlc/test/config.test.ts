import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_VERSION, MAX_CONCURRENCY, batchWidth, launchConcurrency, parseConfig } from "../src/core/config.ts";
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

/** Spec §4 resolved over the fixture slots by hand, independent of DEFAULT_CELLS (22 since v0.2.0). */
const ALIASES_22 = {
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
  "sdlc-hybrid-guardian": "cloud/top:high",
  "sdlc-hybrid-fix1": "local/deep:xhigh",
  "sdlc-hybrid-fix2": "cloud/mid:medium",
  "sdlc-hybrid-fix3": "cloud/top:high",
  "sdlc-hybrid-fix4": "cloud/top:xhigh",
};

test("the fixture has the shape of HM's default rendering over the fixture slots", () => {
  const c = defaultConfig();
  const h = c.workflows.hybrid;
  assert.equal(Object.keys(ALIASES_22).length, 22);
  assert.deepEqual(c.aliases, ALIASES_22);
  assert.equal(c.version, 4);
  assert.deepEqual(h.concurrency, { local: 1, cloud: 3 });
  assert.deepEqual(h.models.guardian, {
    low: "sdlc-hybrid-guardian", standard: "sdlc-hybrid-guardian", critical: "sdlc-hybrid-guardian",
  });
  // spec §14.1 defaults (v0.2.0), written out
  assert.deepEqual(h.guardian, {
    enable: true,
    humanAt: { shift1: "never", shift2: "critical" },
    rotateAfterSends: 8,
    rotateAtTokens: 100000,
    seedLedgerBytes: 16384,
    inForceBytes: 8192,
    maxRoundsPerTurn: 2,
    maxConsults: 20,
    maxAddedPaths: 2,
    queueMax: 20,
    adjustment: true,
  });
  assert.deepEqual(c.budget, { implementTurns: 40, guardianTurns: 15 });
  assert.deepEqual(c.steps.guardian, {
    instructions: "/pkg/pi-sdlc/steps/guardian.md", skills: [], contextFiles: ["project", "cwd"],
  });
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
  ["startAtCloud not boolean", (c) => { hy(c).startAtCloud = "yes"; }, "workflows.hybrid.startAtCloud"],
  ["startAtCloud missing", (c) => { delete hy(c).startAtCloud; }, "workflows.hybrid.startAtCloud"],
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
  ["empty skill", (c) => { c.steps.design.skills = [""]; }, "steps.design.skills.0"],
  ["unknown step key", (c) => { c.steps.fix.extra = 1; }, "steps.fix.extra"],
  ["unknown workflow", (c) => { c.workflows.other = {}; }, "workflows.other"],
  // v0.2.0: the guardian (spec §14.1, §14.2 (f)) and its turn budget
  ...guardianCases(),
  ["missing guardian role", (c) => { delete hy(c).models.guardian; }, "workflows.hybrid.models.guardian"],
  ["relative guardian instructions", (c) => { c.steps.guardian.instructions = "steps/guardian.md"; }, "steps.guardian.instructions"],
];

/** Single-error cases that would clash with a CASES row in the all-at-once test (same parent). */
const ALONE: [string, (c: Json) => void, string][] = [
  ["guardian role tier undefined", (c) => { hy(c).models.guardian.standard = "sdlc-hybrid-nope"; }, "workflows.hybrid.models.guardian.standard"],
  ["missing guardian step", (c) => { delete c.steps.guardian; }, "steps.guardian"],
  ["guardianTurns absent", (c) => { delete c.budget.guardianTurns; }, "budget.guardianTurns"],
];

/** Spec §14.1's guardian bounds: [name, mutation, path, message], the message of the field rule written out. */
function guardianTable(): [string, (c: Json) => void, string, string][] {
  const G = "workflows.hybrid.guardian";
  const g = (c: Json) => hy(c).guardian;
  const TIER_OR_NEVER = "must be one of low, standard, critical, never";
  return [
    ["guardian.enable not boolean", (c) => { g(c).enable = "true"; }, `${G}.enable`, "must be a boolean"],
    ["humanAt.shift1 sometimes", (c) => { g(c).humanAt.shift1 = "sometimes"; }, `${G}.humanAt.shift1`, TIER_OR_NEVER],
    ["humanAt.shift2 sometimes", (c) => { g(c).humanAt.shift2 = "sometimes"; }, `${G}.humanAt.shift2`, TIER_OR_NEVER],
    ["humanAt.shift3 unknown", (c) => { g(c).humanAt.shift3 = "never"; }, `${G}.humanAt.shift3`, "unknown key"],
    ["rotateAfterSends 0", (c) => { g(c).rotateAfterSends = 0; }, `${G}.rotateAfterSends`, "must be an integer in 1..50"],
    ["rotateAtTokens 5000", (c) => { g(c).rotateAtTokens = 5000; }, `${G}.rotateAtTokens`, "must be an integer ≥ 10000 or null"],
    ["seedLedgerBytes 1023", (c) => { g(c).seedLedgerBytes = 1023; }, `${G}.seedLedgerBytes`, "must be an integer in 1024..65536"],
    ["inForceBytes 32769", (c) => { g(c).inForceBytes = 32769; }, `${G}.inForceBytes`, "must be an integer in 0..32768"],
    ["maxRoundsPerTurn 6", (c) => { g(c).maxRoundsPerTurn = 6; }, `${G}.maxRoundsPerTurn`, "must be an integer in 1..5"],
    ["maxConsults 101", (c) => { g(c).maxConsults = 101; }, `${G}.maxConsults`, "must be an integer in 1..100"],
    ["maxAddedPaths 9", (c) => { g(c).maxAddedPaths = 9; }, `${G}.maxAddedPaths`, "must be an integer in 0..8"],
    ["queueMax 51", (c) => { g(c).queueMax = 51; }, `${G}.queueMax`, "must be an integer in 0..50"],
    ["adjustment not boolean", (c) => { g(c).adjustment = 1; }, `${G}.adjustment`, "must be a boolean"],
    // rev 6.1 (L5): no askTool key until M6b
    ["askTool is an unknown key", (c) => { g(c).askTool = null; }, `${G}.askTool`, "unknown key"],
    ["guardianTurns 101", (c) => { c.budget.guardianTurns = 101; }, "budget.guardianTurns", "must be an integer in 1..100"],
  ];
}

function guardianCases(): [string, (c: Json) => void, string][] {
  return guardianTable().map(([name, mutate, path]) => [name, mutate, path]);
}

for (const [name, mutate, path, message] of guardianTable()) {
  test(`guardian bound (spec §14.1): ${name} → ${message}`, () => {
    const c = defaultConfig();
    mutate(c);
    assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path, message }] });
  });
}

/** The other side of every bound: just outside fails, the edge parses. */
const GUARDIAN_OUTSIDE: [string, unknown][] = [
  ["rotateAfterSends", 51], ["rotateAfterSends", 1.5], ["rotateAtTokens", 9999], ["rotateAtTokens", 10000.5], ["inForceBytes", 0.5], ["rotateAtTokens", "100000"],
  ["seedLedgerBytes", 65537], ["inForceBytes", -1], ["maxRoundsPerTurn", 0], ["maxConsults", 0],
  ["maxAddedPaths", -1], ["queueMax", -1], ["enable", null], ["adjustment", "false"],
];
const GUARDIAN_EDGES: [string, unknown][] = [
  ["rotateAfterSends", 1], ["rotateAfterSends", 50], ["rotateAtTokens", 10000], ["rotateAtTokens", null],
  ["rotateAtTokens", 5000000], ["seedLedgerBytes", 1024], ["seedLedgerBytes", 65536], ["inForceBytes", 0],
  ["inForceBytes", 32768], ["maxRoundsPerTurn", 1], ["maxRoundsPerTurn", 5], ["maxConsults", 1],
  ["maxConsults", 100], ["maxAddedPaths", 0], ["maxAddedPaths", 8], ["queueMax", 0], ["queueMax", 50],
  ["enable", false], ["adjustment", false],
];

test("guardian bounds: just outside fails at the key, the edge parses", () => {
  for (const [key, v] of GUARDIAN_OUTSIDE) {
    const c: Json = defaultConfig();
    hy(c).guardian[key] = v;
    assert.deepEqual(errorPaths(parseConfig(c)), [`workflows.hybrid.guardian.${key}`], `${key} = ${JSON.stringify(v)}`);
  }
  for (const [key, v] of GUARDIAN_EDGES) {
    const c: Json = defaultConfig();
    hy(c).guardian[key] = v;
    assert.ok(parseConfig(c).ok, `${key} = ${JSON.stringify(v)}`);
  }
});

test("humanAt: every tier and never parse for both shifts", () => {
  for (const shift of ["shift1", "shift2"]) {
    for (const v of ["low", "standard", "critical", "never"]) {
      const c: Json = defaultConfig();
      hy(c).guardian.humanAt[shift] = v;
      assert.ok(parseConfig(c).ok, `${shift} = ${v}`);
    }
  }
});

test("budget.guardianTurns: 1 and 100 parse; 0, 1.5 and absent fail at the key", () => {
  for (const v of [1, 100]) {
    const c = defaultConfig();
    c.budget.guardianTurns = v;
    assert.ok(parseConfig(c).ok, String(v));
  }
  for (const v of [0, 1.5, undefined]) {
    const c: Json = defaultConfig();
    if (v === undefined) delete c.budget.guardianTurns;
    else c.budget.guardianTurns = v;
    assert.deepEqual(errorPaths(parseConfig(c)), ["budget.guardianTurns"], String(v));
  }
});

test("the guardian section is required, every key of it too", () => {
  const absent: Json = defaultConfig();
  delete hy(absent).guardian;
  assert.deepEqual(parseConfig(absent), { ok: false, errors: [{ path: "workflows.hybrid.guardian", message: "missing" }] });
  const KEYS = [
    "enable", "humanAt", "rotateAfterSends", "rotateAtTokens", "seedLedgerBytes", "inForceBytes",
    "maxRoundsPerTurn", "maxConsults", "maxAddedPaths", "queueMax", "adjustment",
  ];
  for (const key of KEYS) {
    const c: Json = defaultConfig();
    delete hy(c).guardian[key];
    assert.deepEqual(errorPaths(parseConfig(c)), [`workflows.hybrid.guardian.${key}`], key);
  }
  for (const shift of ["shift1", "shift2"]) {
    const c: Json = defaultConfig();
    delete hy(c).guardian.humanAt[shift];
    assert.deepEqual(errorPaths(parseConfig(c)), [`workflows.hybrid.guardian.humanAt.${shift}`], shift);
  }
  const notObject: Json = defaultConfig();
  hy(notObject).guardian = [];
  assert.deepEqual(errorPaths(parseConfig(notObject)), ["workflows.hybrid.guardian"]);
});

// --- version (spec §14.1, §14.2 (c); GD §9: a v0.1.0 rendering fails with one clear version error) ---

const V1_MESSAGE = "config version 1 is from pi-sdlc 0.1.x: re-render it with the current pi-sdlc module (version 4)";
const V2_MESSAGE = "config version 2 is from pi-sdlc 0.2.x: re-render it with the current pi-sdlc module (version 4)";
const V3_MESSAGE = "config version 3 is from pi-sdlc 0.3.x: re-render it with the current pi-sdlc module (version 4)";

/** The shape of pi-sdlc 0.1.x's rendering: version 1, no guardian role, step, section or turn budget. */
function v1Rendering(): Json {
  const c: Json = defaultConfig();
  c.version = 1;
  delete hy(c).guardian;
  delete hy(c).models.guardian;
  delete c.aliases["sdlc-hybrid-guardian"];
  delete c.steps.guardian;
  delete c.budget.guardianTurns;
  return c;
}

test("version 1: exactly one error, the re-render message, also for a whole 0.1.x rendering", () => {
  const want = { ok: false, errors: [{ path: "version", message: V1_MESSAGE }] };
  assert.deepEqual(parseConfig(v1Rendering()), want);
  const v2shape: Json = defaultConfig();
  v2shape.version = 1;
  assert.deepEqual(parseConfig(v2shape), want);
  const broken = v1Rendering();
  broken.maxSlices = 0;
  broken.extra = 1;
  assert.deepEqual(parseConfig(broken), want, "other errors of a 0.1.x document are not listed");
});

test("any unknown version: one error at version, never a re-render message of an older one", () => {
  for (const v of [5, 0, "2", null, 2.5, [2], undefined]) {
    const c: Json = defaultConfig();
    if (v === undefined) delete c.version;
    else c.version = v;
    c.maxSlices = 0; // a second error that the version error hides
    const r = parseConfig(c);
    assert.ok(!r.ok, String(v));
    assert.equal(r.errors.length, 1, String(v));
    assert.equal(r.errors[0]!.path, "version", String(v));
    assert.notEqual(r.errors[0]!.message, V1_MESSAGE, String(v));
    assert.notEqual(r.errors[0]!.message, V2_MESSAGE, String(v));
    assert.notEqual(r.errors[0]!.message, V3_MESSAGE, String(v));
    assert.equal(r.errors[0]!.message, v === undefined ? "missing" : "must be 4", String(v));
  }
});

test("the current version with field errors lists those errors, no version error", () => {
  const c: Json = defaultConfig();
  c.maxSlices = 0;
  assert.deepEqual(errorPaths(parseConfig(c)), ["maxSlices"]);
});

for (const [name, mutate, path] of [...CASES, ...ALONE]) {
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

// --- v0.2.0 (M6.5): riskFloor, review markers and tamper, languages (spec §14.1) ---

const STEP_LIST = "recon, design, brief, plan, plan_review, implement, fix, pre_review, final_review, audit, cleanup, guardian";

const MANIFEST_MSG = "must be a file name (no /)";
const EXT_MSG = 'must be an extension like ".rs"';

/** [name, mutation, path, message]: one exact error each. */
const V2_ROWS: [string, (c: Json) => void, string, string][] = [
  ["review.hygieneMarkers 65 entries", (c) => { c.review.hygieneMarkers = Array.from({ length: 65 }, (_, i) => `m${i}`); }, "review.hygieneMarkers", "must have 0..64 entries"],
  ["review.hygieneMarkers empty marker", (c) => { c.review.hygieneMarkers[2] = ""; }, "review.hygieneMarkers.2", "must be a non-empty string"],
  ["review.hygieneMarkers missing", (c) => { delete c.review.hygieneMarkers; }, "review.hygieneMarkers", "missing"],
  ["review.skipMarkers 65 entries", (c) => { c.review.skipMarkers = Array.from({ length: 65 }, (_, i) => `m${i}`); }, "review.skipMarkers", "must have 0..64 entries"],
  ["review.skipMarkers empty marker", (c) => { c.review.skipMarkers[0] = ""; }, "review.skipMarkers.0", "must be a non-empty string"],
  ["review.skipMarkers number", (c) => { c.review.skipMarkers[1] = 3; }, "review.skipMarkers.1", "must be a non-empty string"],
  ["review.tamper warn", (c) => { c.review.tamper = "warn"; }, "review.tamper", "must be one of flag, fail"],
  ["review.tamper missing", (c) => { delete c.review.tamper; }, "review.tamper", "missing"],
  ["languages missing", (c) => { delete c.languages; }, "languages", "missing"],
  ["languages unknown key", (c) => { c.languages.extra = 1; }, "languages.extra", "unknown key"],
  ["languages.max 9", (c) => { c.languages.max = 9; }, "languages.max", "must be an integer in 0..8"],
  ["languages.max -1", (c) => { c.languages.max = -1; }, "languages.max", "must be an integer in 0..8"],
  ["languages.max 1.5", (c) => { c.languages.max = 1.5; }, "languages.max", "must be an integer in 0..8"],
  ["languages.guides not an array", (c) => { c.languages.guides = null; }, "languages.guides", "must be an array"],
  ["guide name Rust", (c) => { c.languages.guides[0].name = "Rust"; }, "languages.guides.0.name", "must be a guide name ^[a-z][a-z0-9-]*$"],
  ["guide name 1rs", (c) => { c.languages.guides[1].name = "1rs"; }, "languages.guides.1.name", "must be a guide name ^[a-z][a-z0-9-]*$"],
  ["guide relative path", (c) => { c.languages.guides[2].guide = "lang/typescript.md"; }, "languages.guides.2.guide", "must be an absolute path"],
  ["guide unknown key", (c) => { c.languages.guides[0].extra = 1; }, "languages.guides.0.extra", "unknown key"],
  ["guide manifests missing", (c) => { delete c.languages.guides[0].manifests; }, "languages.guides.0.manifests", "missing"],
  ["guide name rust_lang", (c) => { c.languages.guides[0].name = "rust_lang"; }, "languages.guides.0.name", "must be a guide name ^[a-z][a-z0-9-]*$"],
  ["guide name rust.md", (c) => { c.languages.guides[0].name = "rust.md"; }, "languages.guides.0.name", "must be a guide name ^[a-z][a-z0-9-]*$"],
  ["guide name with a space", (c) => { c.languages.guides[0].name = "ru st"; }, "languages.guides.0.name", "must be a guide name ^[a-z][a-z0-9-]*$"],
  ["guide manifest empty string", (c) => { c.languages.guides[0].manifests = [""]; }, "languages.guides.0.manifests.0", MANIFEST_MSG],
  ["guide manifest with a /", (c) => { c.languages.guides[0].manifests = ["sub/x"]; }, "languages.guides.0.manifests.0", MANIFEST_MSG],
  ["guide manifest a number", (c) => { c.languages.guides[0].manifests = [1]; }, "languages.guides.0.manifests.0", MANIFEST_MSG],
  ["guide extension empty string", (c) => { c.languages.guides[0].extensions = [""]; }, "languages.guides.0.extensions.0", EXT_MSG],
  ["guide extension without a dot", (c) => { c.languages.guides[0].extensions = ["rs"]; }, "languages.guides.0.extensions.0", EXT_MSG],
  ["guide extension .tar.gz", (c) => { c.languages.guides[0].extensions = [".tar.gz"]; }, "languages.guides.0.extensions.0", EXT_MSG],
  ["guide extension a lone dot", (c) => { c.languages.guides[0].extensions = ["."]; }, "languages.guides.0.extensions.0", EXT_MSG],
  ["guide extension with a /", (c) => { c.languages.guides[0].extensions = [".a/b"]; }, "languages.guides.0.extensions.0", EXT_MSG],
  ["guide step deploy", (c) => { c.languages.guides[0].steps[1] = "deploy"; }, "languages.guides.0.steps.1", `must be one of ${STEP_LIST}`],
];

for (const [name, mutate, path, message] of V2_ROWS) {
  test(`v0.2.0 key (spec §14.1): ${name} → ${message}`, () => {
    const c = defaultConfig();
    mutate(c);
    assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path, message }] });
  });
}

{
  const edges: [string, (c: Json) => void][] = [
    ["no hygiene markers", (c) => { c.review.hygieneMarkers = []; }],
    ["64 hygiene markers", (c) => { c.review.hygieneMarkers = Array.from({ length: 64 }, (_, i) => `m${i}`); }],
    ["no skip markers", (c) => { c.review.skipMarkers = []; }],
    ["64 skip markers", (c) => { c.review.skipMarkers = Array.from({ length: 64 }, (_, i) => `m${i}`); }],
    ["tamper fail", (c) => { c.review.tamper = "fail"; }],
    ["languages.max 0", (c) => { c.languages.max = 0; }],
    ["languages.max 8", (c) => { c.languages.max = 8; }],
    ["no guides", (c) => { c.languages.guides = []; }],
    ["a guide with extensions only", (c) => { c.languages.guides[0].manifests = []; }],
    ["a guide with manifests only", (c) => { c.languages.guides[0].extensions = []; }],
    ["a guide with no steps", (c) => { c.languages.guides[0].steps = []; }],
    ["9 guides", (c) => { c.languages.guides = Array.from({ length: 9 }, (_, i) => ({ ...c.languages.guides[0], name: `g${i}` })); }],
    ["guide name a-b-1", (c) => { c.languages.guides[0].name = "a-b-1"; }],
    ["steps guardian", (c) => { c.languages.guides[0].steps = ["guardian"]; }],
  ];
  for (const [name, mutate] of edges) {
    test(`v0.2.0 keys: edge ${name} parses`, () => {
      const c = defaultConfig();
      mutate(c);
      assert.ok(parseConfig(c).ok);
    });
  }
}

test("the fixture's v0.2.0 defaults are spec §14.1's, written out", () => {
  const c: Json = defaultConfig();
  assert.deepEqual(hy(c).scoring.thresholds, { standard: 2, critical: 5 });
  assert.deepEqual(c.review.hygieneMarkers, [
    "@ts-ignore", "@ts-expect-error", "eslint-disable", "#[allow(", ".unwrap()", "dbg!(", "console.log(",
    "TODO", "FIXME", "XXX", "noqa", "nolint", "builtins.trace",
  ]);
  assert.deepEqual(c.review.skipMarkers, [
    ".skip(", ".only(", "xit(", "xdescribe(", "#[ignore]", "@Disabled", "mark.skip", "t.Skip(", "skip: true",
  ]);
  assert.equal(c.review.tamper, "flag");
  assert.equal(c.languages.max, 3);
  const steps = ["design", "plan", "plan_review", "implement", "fix", "pre_review", "final_review", "audit", "cleanup"];
  assert.deepEqual(
    c.languages.guides.map((g: Json) => ({ name: g.name, manifests: g.manifests, extensions: g.extensions, steps: g.steps })),
    [
      { name: "rust", manifests: ["Cargo.toml"], extensions: [".rs"], steps },
      { name: "nix", manifests: ["flake.nix", "default.nix", "shell.nix"], extensions: [".nix"], steps },
      { name: "typescript", manifests: ["tsconfig.json"], extensions: [".ts", ".tsx", ".mts", ".cts"], steps },
    ],
  );
});


test("version 2 is one clear error, any other value says must be 4", () => {
  const c: Json = defaultConfig();
  c.version = 2;
  assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path: "version", message: V2_MESSAGE }] });
  c.version = 5;
  assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path: "version", message: "must be 4" }] });
});

test("version 3: exactly one error, the re-render message, also for a whole 0.3.x rendering", () => {
  const c: Json = defaultConfig();
  c.version = 3;
  delete hy(c).concurrency;
  c.maxSlices = 0; // a second error that the version error hides
  assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path: "version", message: V3_MESSAGE }] });
});

// --- version 4: workflows.hybrid.concurrency (Package 2A spec §2.1) ---

const CONCURRENCY = "workflows.hybrid.concurrency";
const LANE_RANGE = "must be an integer in 1..16";

test("the config version is 4 and pew runs at most 16 agents at once", () => {
  assert.equal(CONFIG_VERSION, 4);
  assert.equal(MAX_CONCURRENCY, 16);
});

/** [name, the concurrency value, its exact errors as [path, message]]. */
const CONCURRENCY_ERRORS: [string, unknown, [string, string][]][] = [
  ["not an object", 4, [[CONCURRENCY, "must be an object"]]],
  ["local missing", { cloud: 3 }, [[`${CONCURRENCY}.local`, "missing"]]],
  ["cloud missing", { local: 1 }, [[`${CONCURRENCY}.cloud`, "missing"]]],
  ["unknown key", { local: 1, cloud: 3, gpu: 1 }, [[`${CONCURRENCY}.gpu`, "unknown key"]]],
  ...["local", "cloud"].flatMap((lane) =>
    [0, -1, 1.5, 17, "2", null].map((v): [string, unknown, [string, string][]] => [
      `${lane} ${JSON.stringify(v)}`, { local: 1, cloud: 1, [lane]: v }, [[`${CONCURRENCY}.${lane}`, LANE_RANGE]],
    ])
  ),
  ["10 + 7 above the sum", { local: 10, cloud: 7 }, [[CONCURRENCY, "local + cloud must be at most 16 (is 17)"]]],
  ["1 + 16 above the sum", { local: 1, cloud: 16 }, [[CONCURRENCY, "local + cloud must be at most 16 (is 17)"]]],
  ["both lanes out of range: no sum error", { local: 17, cloud: 17 }, [
    [`${CONCURRENCY}.local`, LANE_RANGE], [`${CONCURRENCY}.cloud`, LANE_RANGE],
  ]],
];

for (const [name, value, errors] of CONCURRENCY_ERRORS) {
  test(`concurrency: ${name} fails`, () => {
    const c: Json = defaultConfig();
    hy(c).concurrency = value;
    assert.deepEqual(parseConfig(c), { ok: false, errors: errors.map(([path, message]) => ({ path, message })) });
  });
}

test("concurrency is required", () => {
  const c: Json = defaultConfig();
  delete hy(c).concurrency;
  assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path: CONCURRENCY, message: "missing" }] });
});

test("concurrency: the edges of both lanes and of the sum parse", () => {
  for (const value of [{ local: 1, cloud: 1 }, { local: 1, cloud: 15 }, { local: 15, cloud: 1 }, { local: 8, cloud: 8 }]) {
    const c: Json = defaultConfig();
    hy(c).concurrency = value;
    assert.ok(parseConfig(c).ok, JSON.stringify(value));
  }
});

test("launchConcurrency is the sum of both lanes", () => {
  const c: Json = defaultConfig();
  assert.equal(launchConcurrency(c), 4);
  hy(c).concurrency = { local: 2, cloud: 5 };
  assert.equal(launchConcurrency(c), 7);
});

/** The default config with `slices.maxParallel` (2B-2 amendments C16). */
const limited = (value: unknown): Json => {
  const c: Json = defaultConfig();
  c.slices.maxParallel = value;
  return c;
};

test("slices.maxParallel: a file without it is valid and stays as it is; null and 1 to 16 parse", () => {
  const old: Json = defaultConfig();
  assert.equal(Object.hasOwn(old.slices, "maxParallel"), false);
  assert.deepEqual(parseConfig(old), { ok: true, value: defaultConfig() });
  for (const value of [null, 1, 2, 16]) assert.deepEqual(parseConfig(limited(value)), { ok: true, value: limited(value) }, String(value));
});

test("slices.maxParallel: anything else is one error at its path", () => {
  for (const value of [0, -1, 17, 1.5, "1", true, [], {}]) {
    const errors = [{ path: "slices.maxParallel", message: "must be an integer in 1..16" }];
    assert.deepEqual(parseConfig(limited(value)), { ok: false, errors }, JSON.stringify(value));
  }
});

test("slices.maxParallel is the only key of slices that may be absent; one spelled wrong is unknown", () => {
  const c: Json = limited(1);
  delete c.slices.maxFiles;
  c.slices.maxParalel = 1;
  const errors = [{ path: "slices.maxParalel", message: "unknown key" }, { path: "slices.maxFiles", message: "missing" }];
  assert.deepEqual(parseConfig(c), { ok: false, errors });
});

test("batchWidth is the smaller of slices.maxParallel and both lanes together; launchConcurrency does not read the limit", () => {
  const cases: [limit: number | null | undefined, local: number, cloud: number, width: number][] = [
    [undefined, 1, 3, 4], [null, 1, 3, 4], [1, 1, 3, 1], [2, 1, 3, 2], [4, 1, 3, 4], [5, 1, 3, 4], [16, 1, 1, 2], [null, 8, 8, 16], [16, 8, 8, 16],
  ];
  for (const [limit, local, cloud, width] of cases) {
    const c: Json = limit === undefined ? defaultConfig() : limited(limit);
    hy(c).concurrency = { local, cloud };
    assert.deepEqual([batchWidth(c), launchConcurrency(c)], [width, local + cloud], `${String(limit)} with ${local} + ${cloud}`);
  }
});

// --- workflows.hybrid.scoring.commands: the configured witness commands (F3) ---

const COMMANDS = "workflows.hybrid.scoring.commands";
const NAME_MSG = "must be a command name ^[a-z][a-z0-9-]{0,31}$";
const CMD_MSG = "must be a non-empty command without NUL";
/** The default config with `scoring.commands`. */
const commanded = (commands: unknown): Json => {
  const c: Json = defaultConfig();
  hy(c).scoring.commands = commands;
  return c;
};
const command = (name: unknown, cmd: unknown = "lint --json"): Json => ({ name, cmd });
const named = (n: number): Json[] => Array.from({ length: n }, (_, i) => command(`c${i}`));

test("scoring.commands (CT-1, AC-4): a file without it is valid and stays as it is; so are 0 to 8 commands", () => {
  const old: Json = defaultConfig();
  assert.equal(Object.hasOwn(hy(old).scoring, "commands"), false);
  assert.deepEqual(parseConfig(old), { ok: true, value: defaultConfig() });
  const lists = [[], [command("lint")], named(8), [command("a".repeat(32)), command("a-1-", "f() { echo '{}'; }\nf \"$HOME\" # ü"), command("b", " ")]];
  for (const list of lists) assert.deepEqual(parseConfig(commanded(list)), { ok: true, value: commanded(list) });
});

/** [name, the commands value, its exact errors as [path under scoring.commands, message]]. */
const COMMAND_ERRORS: [string, unknown, [string, string][]][] = [
  ...[null, {}, "lint", 1].map((v): [string, unknown, [string, string][]] => [`AC-4: ${JSON.stringify(v)}`, v, [["", "must be an array"]]]),
  ["AC-4: nine commands", named(9), [["", "must have 0..8 entries"]]],
  ["CT-1: an entry that is no object", [command("lint"), "lint"], [[".1", "must be an object"]]],
  ["CT-1: an entry with another key", [{ ...command("lint"), timeoutMs: 5 }], [[".0.timeoutMs", "unknown key"]]],
  ["CT-1: an empty entry", [{}], [[".0.name", "missing"], [".0.cmd", "missing"]]],
  ...["", "Lint", "1a", "a_b", "-a", "a b", "a\n", "a".repeat(33), 1, null].map((v): [string, unknown, [string, string][]] =>
    [`AC-2: the name ${JSON.stringify(v)}`, [command(v)], [[".0.name", NAME_MSG]]]),
  ...["", "a\u0000b", 1, null, ["lint"]].map((v): [string, unknown, [string, string][]] =>
    [`AC-3: the cmd ${JSON.stringify(v)}`, [command("lint", v)], [[".0.cmd", CMD_MSG]]]),
  ["AC-5: a name three times", [command("a"), command("b"), command("a"), command("a")], [[".2.name", "duplicate command name"], [".3.name", "duplicate command name"]]],
  ["AC-5: two invalid names that are equal are not counted", [command("A"), command("A")], [[".0.name", NAME_MSG], [".1.name", NAME_MSG]]],
  ["AC-5: a name counts whatever else is wrong with its entry", [command("a", ""), command("a")], [[".0.cmd", CMD_MSG], [".1.name", "duplicate command name"]]],
];

for (const [name, value, errors] of COMMAND_ERRORS) {
  test(`scoring.commands: ${name} fails`, () => {
    assert.deepEqual(parseConfig(commanded(value)), { ok: false, errors: errors.map(([path, message]) => ({ path: `${COMMANDS}${path}`, message })) });
  });
}

test("scoring.commands is the only key of scoring that may be absent; one spelled wrong is unknown", () => {
  const c: Json = defaultConfig();
  delete hy(c).scoring.veto;
  hy(c).scoring.command = [];
  const errors = [{ path: "workflows.hybrid.scoring.command", message: "unknown key" }, { path: "workflows.hybrid.scoring.veto", message: "missing" }];
  assert.deepEqual(parseConfig(c), { ok: false, errors });
});

test("scoring.commands (AC-5): what is around or in the list never makes parseConfig throw", () => {
  const broken = [[null, command("a"), command("a")], [[]], [undefined], [{ name: { toString: null } }], { length: 9 }];
  for (const v of broken) assert.equal(parseConfig(commanded(v)).ok, false, JSON.stringify(v));
  for (const scoring of [null, [], 5, { commands: [command("a"), command("a")] }]) {
    const c: Json = defaultConfig();
    hy(c).scoring = scoring;
    assert.equal(parseConfig(c).ok, false, JSON.stringify(scoring));
  }
});

test("riskFloor is an unknown key", () => {
  const c: Json = defaultConfig();
  c.workflows.hybrid.riskFloor = [];
  assert.deepEqual(parseConfig(c), { ok: false, errors: [{ path: "workflows.hybrid.riskFloor", message: "unknown key" }] });
});

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_SCOPES,
  CHECK_STATUSES,
  CLEANUP_OUTCOMES,
  EFFECT_KINDS,
  FAILURE_KINDS,
  GATE_STEPS,
  GATE_WHEN,
  REQUIREMENT_KINDS,
  RISK_SIGNAL_KINDS,
  ROLES,
  SCHEMA_NAMES,
  SEVERITIES,
  STATUSES,
  STEPS,
  TIERS,
  VERDICTS,
  WAVE_ALLOWED_EFFECT_KINDS,
  WRITE_TARGETS,
  effectKind,
  tierRank,
} from "../src/core/types.ts";
import * as types from "../src/core/types.ts";
import type { Design, Effect, WaveAllowedEffect, WaveBranchOutcome, WaveBranchSpec } from "../src/core/types.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { designValue, implValue, planValue, reviewValue } from "../src/core/decode.ts";
import { SUPPORTED_KEYWORDS, schemaErrors } from "./support/schema-validate.ts";

type Json = Record<string, any>;

test("constants equal spec §14.3, §5.2 and §14.1", () => {
  assert.deepEqual(TIERS, ["low", "standard", "critical"]);
  assert.deepEqual(ROLES, [
    "recon", "design", "brief", "plan", "planReview", "implement",
    "implementCloud", "preReview", "finalReview", "audit", "cleanup", "guardian",
  ]);
  assert.deepEqual(STEPS, [
    "recon", "design", "brief", "plan", "plan_review", "implement",
    "fix", "pre_review", "final_review", "audit", "cleanup", "guardian",
  ]);
  assert.equal(ROLES.length, 12);
  assert.equal(STEPS.length, 12);
  assert.deepEqual(FAILURE_KINDS, [
    "not_red", "out_of_scope", "empty_diff", "check_failed", "regression",
    "tool_claim", "pre_review_blocked", "final_review_blocked",
    "audit_blocked", "commit_failed", "agent_failed", "test_tamper",
  ]);
  assert.deepEqual(GATE_STEPS, ["pre_review", "final_review", "audit"]);
  assert.deepEqual(GATE_WHEN, ["first_attempt", "every_attempt"]);
  assert.deepEqual(SCHEMA_NAMES, ["design", "brief", "plan", "review", "impl", "ruling", "queueRuling"]);
  assert.deepEqual(STATUSES, ["completed", "rejected", "plan_rejected", "human_stop", "failed"]);
  assert.deepEqual(VERDICTS, ["pass", "fail"]);
  assert.deepEqual(SEVERITIES, ["blocker", "major", "minor"]);
  assert.deepEqual(CLEANUP_OUTCOMES, ["committed", "discarded", "skipped"]);
  assert.deepEqual(WRITE_TARGETS, ["worktree", "archive", "launch"]);
  assert.deepEqual(REQUIREMENT_KINDS, ["ac", "inv", "neg", "contract"]);
  assert.deepEqual(RISK_SIGNAL_KINDS, [
    "high_fan_in", "public_or_wire_contract", "auth_security_trust",
    "schema_serialization_migration", "concurrency_unsafe_ffi", "thin_or_missing_tests",
    "destructive_irreversible",
  ]);
});

test("every gate step is a step, and each blocks with its own failure kind", () => {
  for (const s of GATE_STEPS) {
    assert.ok((STEPS as readonly string[]).includes(s));
    assert.ok((FAILURE_KINDS as readonly string[]).includes(`${s}_blocked`));
  }
});

test("tierRank increases low < standard < critical", () => {
  assert.deepEqual(TIERS.map(tierRank), [0, 1, 2]);
  assert.ok(tierRank("low") < tierRank("standard"));
  assert.ok(tierRank("standard") < tierRank("critical"));
});

test("SCHEMAS has exactly the nine schemas (v0.2.0: ruling, queueRuling)", () => {
  assert.deepEqual(Object.keys(SCHEMAS).sort(), [
    "brief", "design", "impl", "plan", "queueRuling", "review", "ruling", "runInput", "sdlcResult",
  ]);
});

test("schemas are plain JSON", () => {
  for (const [name, s] of Object.entries(SCHEMAS)) {
    assert.deepEqual(structuredClone(s), s, name);
    assert.deepEqual(JSON.parse(JSON.stringify(s)), s, name);
  }
});

const isObjectSchema = (s: Json): boolean =>
  s.type === "object" || (Array.isArray(s.type) && s.type.includes("object"));

/** Visits every object schema, nested properties and items included, with its path. */
function eachObjectSchema(s: Json, path: string, visit: (s: Json, path: string) => void): void {
  if (isObjectSchema(s)) {
    visit(s, path);
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      eachObjectSchema(v as Json, `${path}.properties.${k}`, visit);
    }
  }
  if (s.items) eachObjectSchema(s.items, `${path}.items`, visit);
}

function closedEverywhere(s: Json, path: string): void {
  eachObjectSchema(s, path, (o, p) => {
    assert.equal(o.additionalProperties, false, `${p} additionalProperties`);
  });
}

test("every object schema's required fields are among its properties", () => {
  for (const [name, s] of Object.entries(SCHEMAS)) {
    eachObjectSchema(s as Json, name, (o, p) => {
      const keys = Object.keys(o.properties ?? {});
      for (const r of o.required ?? []) assert.ok(keys.includes(r), `${p}: required ${r} not in properties`);
    });
  }
});

test("SCHEMA_NAMES are keys of SCHEMAS", () => {
  for (const n of SCHEMA_NAMES) assert.ok(Object.hasOwn(SCHEMAS, n), n);
});

test("schemas are closed, nested objects too, usage included", () => {
  for (const [name, s] of Object.entries(SCHEMAS)) {
    assert.equal((s as Json).type, "object", name);
    closedEverywhere(s as Json, name);
  }
});

test("design: required fields and tier enum; requirements replace acceptance (§14.3, X2)", () => {
  const s = SCHEMAS.design as Json;
  assert.deepEqual(s.required, [
    "title", "summary", "design", "requirements", "assumptions", "alternatives", "riskSignals", "tier", "tierRationale",
  ]);
  assert.deepEqual(Object.keys(s.properties), s.required, "exactly the required fields, in spec order");
  assert.ok(!Object.hasOwn(s.properties, "acceptance"));
  assert.deepEqual(s.properties.tier.enum, TIERS);
});

test("design.requirements: 1..64 closed {id, kind, text}; id pattern, kind enum, text 1..1000", () => {
  const r = (SCHEMAS.design as Json).properties.requirements;
  assert.equal(r.type, "array");
  assert.equal(r.minItems, 1);
  assert.equal(r.maxItems, 64);
  assert.deepEqual(r.items.required, ["id", "kind", "text"]);
  assert.deepEqual(Object.keys(r.items.properties), ["id", "kind", "text"]);
  assert.deepEqual(r.items.properties.id, { type: "string", pattern: "^(AC|INV|NEG|CT)-[1-9][0-9]{0,2}$" });
  assert.deepEqual(r.items.properties.kind, { type: "string", enum: [...REQUIREMENT_KINDS] });
  assert.deepEqual(r.items.properties.text, { type: "string", minLength: 1, maxLength: 1000 });
});

test("design.assumptions 0..20 of 1..500; alternatives 0..5 of {option, whyRejected} 1..500 each", () => {
  const p = (SCHEMAS.design as Json).properties;
  assert.deepEqual(p.assumptions, { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 500 } });
  assert.equal(p.alternatives.type, "array");
  assert.equal(p.alternatives.minItems ?? 0, 0);
  assert.equal(p.alternatives.maxItems, 5);
  assert.deepEqual(p.alternatives.items.required, ["option", "whyRejected"]);
  assert.deepEqual(Object.keys(p.alternatives.items.properties), ["option", "whyRejected"]);
  for (const k of ["option", "whyRejected"]) {
    assert.deepEqual(p.alternatives.items.properties[k], { type: "string", minLength: 1, maxLength: 500 }, k);
  }
});

test("design.riskSignals 0..24 of {signal ∈ RISK_SIGNAL_KINDS, path 1..300, why 1..500}", () => {
  const r = (SCHEMAS.design as Json).properties.riskSignals;
  assert.equal(r.type, "array");
  assert.equal(r.minItems ?? 0, 0);
  assert.equal(r.maxItems, 24);
  assert.deepEqual(r.items.required, ["signal", "path", "why"]);
  assert.deepEqual(Object.keys(r.items.properties), ["signal", "path", "why"]);
  assert.deepEqual(r.items.properties.signal, { type: "string", enum: [...RISK_SIGNAL_KINDS] });
  assert.deepEqual(r.items.properties.path, { type: "string", minLength: 1, maxLength: 300 });
  assert.deepEqual(r.items.properties.why, { type: "string", minLength: 1, maxLength: 500 });
});

test("brief: overview string of 1..32768 chars", () => {
  const s = SCHEMAS.brief as Json;
  assert.deepEqual(s.required, ["overview"]);
  assert.deepEqual(s.properties.overview, { type: "string", minLength: 1, maxLength: 32768 });
});

test("plan: slices, Slice fields, files and tests ≥ 1, id pattern", () => {
  const s = SCHEMAS.plan as Json;
  assert.deepEqual(s.required, ["slices", "suiteCheck"]);
  assert.equal(s.properties.slices.type, "array");
  assert.equal(s.properties.slices.minItems, 1);
  assert.deepEqual(s.properties.suiteCheck.type, ["string", "null"]);
  const slice = s.properties.slices.items;
  assert.equal(slice.additionalProperties, false);
  assert.deepEqual(slice.required, ["id", "goal", "files", "tests", "check", "estImplLines", "covers"]);
  assert.deepEqual(Object.keys(slice.properties).sort(), [
    "check", "covers", "creates", "dependsOn", "estImplLines", "files", "goal", "id", "mechanical", "startAtCloud", "tests",
  ]);
  assert.deepEqual(slice.properties.creates, { type: "array", items: { type: "string" } });
  // CT-4: optional dependsOn, the slice-id pattern, unique items; `required` and `additionalProperties` stay as above
  assert.deepEqual(slice.properties.dependsOn, {
    type: "array", items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,23}$" }, uniqueItems: true,
  });
  assert.deepEqual(slice.properties.covers, { type: "array", minItems: 1, maxItems: 32, items: { type: "string" } });
  assert.equal(slice.properties.id.pattern, "^[a-z0-9][a-z0-9-]{0,23}$");
  for (const k of ["files", "tests"]) {
    assert.equal(slice.properties[k].type, "array", k);
    assert.equal(slice.properties[k].minItems, 1, k);
    assert.equal(slice.properties[k].items.type, "string", k);
  }
  assert.equal(slice.properties.mechanical.type, "boolean");
  assert.equal(slice.properties.startAtCloud.type, "boolean");
});

test("review: verdict and findings enums from the consts", () => {
  const s = SCHEMAS.review as Json;
  assert.deepEqual(s.required, ["verdict", "findings"]);
  assert.deepEqual(s.properties.verdict.enum, VERDICTS);
  const f = s.properties.findings.items;
  assert.deepEqual(f.required, ["severity", "file", "message"]);
  assert.deepEqual(f.properties.severity.enum, SEVERITIES);
});

test("impl: claimedPassed and summary", () => {
  const s = SCHEMAS.impl as Json;
  assert.deepEqual(s.required, ["claimedPassed", "summary"]);
  assert.equal(s.properties.claimedPassed.type, "boolean");
  assert.equal(s.properties.summary.type, "string");
});

test("runInput: startContext required, items {path, bytes} closed, may be empty", () => {
  const s = SCHEMAS.runInput as Json;
  assert.deepEqual(s.required, ["task", "slug", "seed", "nonce", "startContext"]);
  assert.deepEqual(s.properties.tierFloor.enum, TIERS);
  const sc = s.properties.startContext;
  assert.equal(sc.type, "array");
  assert.equal(sc.minItems ?? 0, 0);
  assert.equal(sc.items.additionalProperties, false);
  assert.deepEqual(sc.items.required, ["path", "bytes"]);
  assert.deepEqual(Object.keys(sc.items.properties).sort(), ["bytes", "path"]);
});

test("runInput: `repo` is a string and optional: a call of an older version has none", () => {
  const input = { task: "t", slug: "t", seed: "00000000", nonce: "n", startContext: [] };
  assert.deepEqual(schemaErrors(SCHEMAS.runInput, input), []);
  assert.deepEqual(schemaErrors(SCHEMAS.runInput, { ...input, repo: "/a b/c" }), []);
  assert.notDeepEqual(schemaErrors(SCHEMAS.runInput, { ...input, repo: null }), []);
});

test("runInput: `suite` is optional; a red one names its output, nothing else is known", () => {
  const input = (suite?: unknown): unknown => ({ task: "t", slug: "t", seed: "00000000", nonce: "n", startContext: [], ...(suite === undefined ? {} : { suite }) });
  const green = { command: "npm test", head: "a".repeat(40), verdict: "green" };
  for (const good of [undefined, green, { ...green, verdict: "red", output: "/l/suite.txt" }]) assert.deepEqual(schemaErrors(SCHEMAS.runInput, input(good)), []);
  for (const bad of [null, "green", { ...green, verdict: "amber" }, { ...green, extra: 1 }, { command: "x", verdict: "green" }]) {
    assert.notDeepEqual(schemaErrors(SCHEMAS.runInput, input(bad)), [], JSON.stringify(bad));
  }
});

test("CT-4: `finalCheck` is an optional string of the call: a call of a version without it has none", () => {
  const s = SCHEMAS.runInput as Json;
  const input = { task: "t", slug: "t", seed: "00000000", nonce: "n", startContext: [] };
  assert.deepEqual(schemaErrors(SCHEMAS.runInput, input), []);
  assert.equal(s.required.includes("finalCheck"), false);
  assert.equal(s.properties.finalCheck?.type, "string");
  assert.deepEqual(schemaErrors(SCHEMAS.runInput, { ...input, finalCheck: "npm test" }), []);
  for (const bad of [null, 1, true, ["npm test"], {}]) {
    assert.notDeepEqual(schemaErrors(SCHEMAS.runInput, { ...input, finalCheck: bad }), [], JSON.stringify(bad));
  }
});

test("NEG-4: `finalCheck` is a key of the call only: no result field and no other schema gains it", () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    assert.equal("finalCheck" in (schema as Json).properties, name === "runInput", name);
  }
  assert.equal("finalCheck" in (SCHEMAS.sdlcResult as Json).properties, false);
});

test("sdlcResult: required fields, overview and launchDir, enums from the consts", () => {
  const s = SCHEMAS.sdlcResult as Json;
  assert.deepEqual(s.required, [
    "status", "tier", "featureBranch", "partialBranch", "checks", "slices", "worktrees", "findings", "warnings",
    "cleanup", "usage", "usageError", "evidence", "archive", "overview", "launchDir", "message", "ledger", "proposal", "shifts",
  ]);
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(Object.keys(s.properties).sort(), [...s.required].sort());
  assert.deepEqual(s.properties.status.enum, STATUSES);
  assert.deepEqual(s.properties.tier.enum, [...TIERS, null]);
  assert.deepEqual(s.properties.cleanup.enum, [...CLEANUP_OUTCOMES, null]);
  for (const k of ["featureBranch", "partialBranch", "usageError", "archive", "overview", "launchDir", "ledger", "proposal"]) {
    assert.deepEqual(s.properties[k].type, ["string", "null"], k);
  }
  assert.deepEqual(s.properties.usage.type, ["object", "null"]);
  const sl = s.properties.slices.items;
  assert.equal(sl.additionalProperties, false);
  assert.deepEqual(sl.required, ["id", "attempts", "finalModel", "audited", "implLines", "checks"]);
  const wt = s.properties.worktrees;
  assert.equal(wt.type, "array");
  assert.equal(wt.items.additionalProperties, false);
  assert.deepEqual(wt.items.required, ["name", "path", "branch"]);
  assert.deepEqual(Object.keys(wt.items.properties).sort(), ["branch", "name", "path"]);
  for (const k of ["name", "path", "branch"]) assert.equal(wt.items.properties[k].type, "string", k);
});

test("sdlcResult (v0.2.0, spec §11, §14.3): ledger and proposal nullable strings, shifts closed counts or null", () => {
  const s = SCHEMAS.sdlcResult as Json;
  const sh = s.properties.shifts;
  assert.deepEqual(sh.type, ["object", "null"]);
  assert.equal(sh.additionalProperties, false);
  const keys = ["questions", "blocking", "consults", "s1", "s2", "s3", "owner", "adjustment", "backlog"];
  assert.deepEqual(sh.required, keys);
  assert.deepEqual(Object.keys(sh.properties), keys);
  for (const k of keys.filter((k) => k !== "adjustment")) assert.deepEqual(sh.properties[k], { type: "integer", minimum: 0 }, k);
  assert.deepEqual(sh.properties.adjustment.type, ["string", "null"]);
  const base = {
    status: "human_stop", tier: "standard", featureBranch: null, partialBranch: null, checks: [], slices: [], worktrees: [], findings: [], warnings: [],
    cleanup: null, usage: null, usageError: "x", evidence: [], archive: null, overview: null, launchDir: null, message: "m",
    ledger: "/l/ledger.md", proposal: null,
    shifts: { questions: 2, blocking: 1, consults: 1, s1: 1, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 1 },
  };
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, base), []);
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, { ...base, ledger: null, proposal: "/l/proposals/q1.md", shifts: null }), []);
  for (const [what, bad] of [
    ["no ledger", (({ ledger: _, ...r }) => r)(base)],
    ["no shifts", (({ shifts: _, ...r }) => r)(base)],
    ["no proposal", (({ proposal: _, ...r }) => r)(base)],
    ["an extra count", { ...base, shifts: { ...base.shifts, s4: 0 } }],
    ["a missing count", { ...base, shifts: (({ backlog: _, ...r }) => r)(base.shifts) }],
    ["a negative count", { ...base, shifts: { ...base.shifts, s1: -1 } }],
    ["a fractional count", { ...base, shifts: { ...base.shifts, owner: 0.5 } }],
    ["an adjustment that is no string", { ...base, shifts: { ...base.shifts, adjustment: 1 } }],
    ["a ledger that is no string", { ...base, ledger: 1 }],
  ] as [string, unknown][]) {
    assert.notDeepEqual(schemaErrors(SCHEMAS.sdlcResult, bad), [], what);
  }
});

test("sdlcResult: findings is a closed array of blockers and majors, open or wrong (majors.md §2.5)", () => {
  const f = { id: "F1", severity: "major", state: "open", from: "review:final_review:alpha:0", earlier: false, file: "README.md", message: "m", why: null };
  const base = {
    status: "completed", tier: "critical", featureBranch: "b", partialBranch: null, checks: [], slices: [], worktrees: [], findings: [f], warnings: [],
    cleanup: null, usage: null, usageError: null, evidence: [], archive: null, overview: null, launchDir: null, message: "m", ledger: null, proposal: null, shifts: null,
  };
  const errors = (findings: unknown): string[] => schemaErrors(SCHEMAS.sdlcResult, { ...base, findings });
  assert.deepEqual(errors([f, { ...f, severity: "blocker", state: "wrong", why: "the file says so" }]), []);
  for (const bad of [{ ...f, severity: "minor" }, { ...f, state: "closed" }, { ...f, extra: 1 }, { ...f, why: 1 }, { ...f, earlier: 0 }, (({ earlier: _, ...r }) => r)(f)]) assert.notDeepEqual(errors([bad]), [], JSON.stringify(bad));
  assert.notDeepEqual(schemaErrors(SCHEMAS.sdlcResult, (({ findings: _, ...r }) => r)(base)), []);
});

test("sdlcResult (Package 1): slices[].checks is a closed checkRecord array (CT-5, AC-22 result side)", () => {
  const s = SCHEMAS.sdlcResult as Json;
  const sl = s.properties.slices.items;
  assert.deepEqual(sl.required, ["id", "attempts", "finalModel", "audited", "implLines", "checks"]);
  const ck = sl.properties.checks;
  assert.equal(ck.type, "array");
  const cr = ck.items;
  assert.equal(cr.type, "object");
  assert.equal(cr.additionalProperties, false);
  assert.deepEqual(Object.keys(cr.properties), [
    "gateId", "scope", "status", "exitCode", "durationMs", "command", "skipReason", "failureSignature", "artifactSha256",
  ]);
  assert.deepEqual(cr.required, Object.keys(cr.properties));
  assert.deepEqual(cr.properties.gateId, { type: "string", minLength: 1 });
  assert.deepEqual(cr.properties.scope, { type: "string", enum: [...CHECK_SCOPES] });
  assert.deepEqual(cr.properties.status, { type: "string", enum: [...CHECK_STATUSES] });
  assert.deepEqual(cr.properties.exitCode, { type: ["integer", "null"] });
  assert.deepEqual(cr.properties.durationMs, { type: "integer", minimum: 0 });
  for (const k of ["command", "skipReason", "failureSignature"]) assert.deepEqual(cr.properties[k], { type: ["string", "null"] }, k);
  assert.deepEqual(cr.properties.artifactSha256, { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" });

  const base = {
    status: "human_stop", tier: "standard", featureBranch: null, partialBranch: null, checks: [],
    worktrees: [], findings: [], warnings: [], cleanup: null, usage: null, usageError: null, evidence: [], archive: null,
    overview: null, launchDir: null, message: "m", ledger: null, proposal: null,
    shifts: { questions: 2, blocking: 1, consults: 1, s1: 1, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 1 },
  };
  const sliceOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "alpha", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3, ...over,
  });
  const recordOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    gateId: "suite", scope: "slice_gate", status: "PASS", exitCode: 0, durationMs: 12,
    command: "npm test", skipReason: null, failureSignature: null, artifactSha256: null, ...over,
  });
  const resultWith = (slices: Record<string, unknown>[]): Record<string, unknown> => ({ ...base, slices });

  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, resultWith([sliceOf({ checks: [] })])), [], "empty checks");
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, resultWith([
    sliceOf({ checks: [recordOf()] }),
    sliceOf({ id: "beta", checks: [recordOf({ artifactSha256: "0123456789abcdef".repeat(4) })] }),
  ])), [], "a null and a 64-hex artifactSha256");

  for (const [what, rec] of [
    ["an extra key", recordOf({ extra: 1 })],
    ["a missing key", (({ gateId: _, ...r }) => r)(recordOf())],
    ["an upper-case artifactSha256", recordOf({ artifactSha256: "A".repeat(64) })],
    ["a 63-char artifactSha256", recordOf({ artifactSha256: "a".repeat(63) })],
    ["durationMs -1", recordOf({ durationMs: -1 })],
    ["exitCode 1.5", recordOf({ exitCode: 1.5 })],
    ["status OK", recordOf({ status: "OK" })],
  ] as [string, Record<string, unknown>][]) {
    assert.notDeepEqual(schemaErrors(SCHEMAS.sdlcResult, resultWith([sliceOf({ checks: [rec] })])), [], what);
  }
  assert.notDeepEqual(schemaErrors(SCHEMAS.sdlcResult, resultWith([sliceOf()])), [], "a slice entry without checks");
});

test("effectKind covers every Effect kind (checkpoint view/context, writeFiles launch)", () => {
  const samples: Effect[] = [
    { kind: "phase", name: "design" },
    { kind: "openWorktree", worktree: "s1" },
    {
      kind: "agent", label: "design:-:0", step: "design", model: "cloud-top", prompt: "p",
      schema: "design", worktree: null, session: null, retries: 0, guides: [],
    },
    { kind: "shell", label: "check", cmd: "true", bare: "true", worktree: null, timeoutMs: 1000 },
    { kind: "checkpoint", name: "C1", prompt: "approve?", context: ["line"], view: "/abs/overview.md" },
    { kind: "evidence", label: "design", content: "{}" },
    { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": "# x" } },
    { kind: "usage" },
    { kind: "runWave", waveIndex: 0, branches: [] },
  ];
  assert.deepEqual(samples.map(effectKind), EFFECT_KINDS);
});

test("a wave branch may ask for five effect kinds, none of them a dialog, the usage, a phase or another wave", () => {
  assert.deepEqual(WAVE_ALLOWED_EFFECT_KINDS, ["openWorktree", "agent", "shell", "evidence", "writeFiles"]);
  for (const kind of WAVE_ALLOWED_EFFECT_KINDS) assert.ok((EFFECT_KINDS as readonly string[]).includes(kind), kind);
  const allowed: WaveAllowedEffect["kind"][] = [...WAVE_ALLOWED_EFFECT_KINDS];
  assert.equal(allowed.length, 5);
});

test("the wave types fit without a cast: a typed branch in a wave, an outcome as mutable JSON (pew's JsonValue)", () => {
  type PewJson = null | boolean | number | string | PewJson[] | { [key: string]: PewJson };
  const counting: WaveBranchSpec<{ n: number }> = {
    id: "s1",
    worktree: "slice-s1",
    start: () => ({ done: false, state: { n: 1 }, effect: { kind: "openWorktree", worktree: "slice-s1" } }),
    advance: (state, result) => ({ done: true, outcome: { status: "completed", payload: { n: state.n, ok: result.ok } } }),
  };
  const wave: Effect = { kind: "runWave", waveIndex: 0, branches: [counting] };
  const first = wave.branches[0].start();
  assert.ok(!first.done);
  const last = wave.branches[0].advance(first.state, { ok: true, value: null });
  assert.ok(last.done);
  const outcome: WaveBranchOutcome = {
    id: "s1", status: "completed", payload: last.outcome.payload,
    worktree: { id: "s1", name: "slice-s1", path: "/runs/r1/slice-s1", branch: "pi-extensible-workflows/r1/0123456789abcdef" },
  };
  const json: PewJson = outcome;
  assert.deepEqual(JSON.parse(JSON.stringify(json)), outcome);
  assert.deepEqual(outcome.payload, { n: 1, ok: true });
});

// --- v0.2.0 (X2, X3): requirements, assumptions, alternatives, risk signals, covers (spec §14.3, AC17) ---

const FULL_DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir.",
  design: "Parse the flags, copy the files.",
  requirements: [
    { id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" },
    { id: "INV-1", kind: "inv", text: "the launch dir holds only copies" },
    { id: "NEG-1", kind: "neg", text: "a missing file never starts a run" },
    { id: "CT-1", kind: "contract", text: "args.startContext lists {path, bytes}" },
  ],
  assumptions: ["The launch dir is writable."],
  alternatives: [{ option: "symlinks", whyRejected: "a moved file would change the run" }],
  riskSignals: [{ signal: "public_or_wire_contract", path: "src/core/types.ts:70", why: "RunInput is the function's input" }],
  tier: "standard",
  tierRationale: "The task names no tier.",
};

const req = (id: string, kind: string, text = `text of ${id}`): Record<string, unknown> => ({ id, kind, text });

/** Every key that a schema node of `s` uses, nested properties and items included (property names excluded). */
function keywordsOf(s: Json, into = new Set<string>()): Set<string> {
  for (const k of Object.keys(s)) into.add(k);
  for (const v of Object.values((s.properties ?? {}) as Json)) keywordsOf(v as Json, into);
  if (s.items !== undefined) keywordsOf(s.items as Json, into);
  return into;
}

describe("the schema mirror of the tests covers every keyword of SCHEMAS", () => {
  test("every keyword in use is one schema-validate implements", () => {
    for (const [name, s] of Object.entries(SCHEMAS)) {
      for (const k of keywordsOf(s as Json)) assert.ok(SUPPORTED_KEYWORDS.includes(k), `${name}: keyword ${k}`);
    }
  });

  test("the mirror enforces uniqueItems (CT-6)", () => {
    assert.ok(SUPPORTED_KEYWORDS.includes("uniqueItems"), "SUPPORTED_KEYWORDS lists uniqueItems");
    const unique = { type: "array", uniqueItems: true, items: { type: "string" } };
    assert.deepEqual(schemaErrors(unique, ["x", "y"]), []);
    assert.deepEqual(schemaErrors(unique, []), []);
    assert.deepEqual(schemaErrors(unique, ["x", "X", "x1"]), [], "different strings are different items");
    assert.notDeepEqual(schemaErrors(unique, ["x", "x"]), [], "a repeated item");
    assert.deepEqual(schemaErrors({ type: "array", items: { type: "string" } }, ["x", "x"]), [], "without the keyword, duplicates pass");
  });

  test("the mirror enforces pattern, minItems and maxItems", () => {
    assert.deepEqual(schemaErrors({ type: "string", pattern: "^a[0-9]$" }, "a1"), []);
    assert.notDeepEqual(schemaErrors({ type: "string", pattern: "^a[0-9]$" }, "a12"), []);
    assert.deepEqual(schemaErrors({ type: "array", minItems: 1, maxItems: 2, items: { type: "string" } }, ["x"]), []);
    assert.notDeepEqual(schemaErrors({ type: "array", minItems: 1, items: { type: "string" } }, []), []);
    assert.notDeepEqual(schemaErrors({ type: "array", maxItems: 2, items: { type: "string" } }, ["a", "b", "c"]), []);
  });

  test("a full design is accepted; each bound of the design schema rejects its mutant", () => {
    assert.deepEqual(schemaErrors(SCHEMAS.design, FULL_DESIGN), []);
    const many = (n: number, f: (i: number) => unknown): unknown[] => Array.from({ length: n }, (_, i) => f(i));
    const mutants: [string, Record<string, unknown>][] = [
      ["acceptance instead of requirements", { ...FULL_DESIGN, requirements: undefined, acceptance: ["x"] }],
      ["no requirement", { ...FULL_DESIGN, requirements: [] }],
      ["65 requirements", { ...FULL_DESIGN, requirements: many(65, (i) => req(`AC-${i + 1}`, "ac")) }],
      ["id AC-0", { ...FULL_DESIGN, requirements: [req("AC-0", "ac")] }],
      ["id AC-01", { ...FULL_DESIGN, requirements: [req("AC-01", "ac")] }],
      ["id AC-1000", { ...FULL_DESIGN, requirements: [req("AC-1000", "ac")] }],
      ["id ac-1", { ...FULL_DESIGN, requirements: [req("ac-1", "ac")] }],
      ["kind test", { ...FULL_DESIGN, requirements: [req("AC-1", "test")] }],
      ["empty text", { ...FULL_DESIGN, requirements: [req("AC-1", "ac", "")] }],
      ["21 assumptions", { ...FULL_DESIGN, assumptions: many(21, (i) => `a${i}`) }],
      ["an empty assumption", { ...FULL_DESIGN, assumptions: [""] }],
      ["6 alternatives", { ...FULL_DESIGN, alternatives: many(6, () => ({ option: "o", whyRejected: "w" })) }],
      ["an empty whyRejected", { ...FULL_DESIGN, alternatives: [{ option: "o", whyRejected: "" }] }],
      ["25 signals", { ...FULL_DESIGN, riskSignals: many(25, () => ({ signal: "high_fan_in", path: "p", why: "w" })) }],
      ["an unknown signal", { ...FULL_DESIGN, riskSignals: [{ signal: "scary", path: "p", why: "w" }] }],
      ["an extra field in a signal", { ...FULL_DESIGN, riskSignals: [{ signal: "high_fan_in", path: "p", why: "w", tier: "low" }] }],
    ];
    for (const [name, m] of mutants) {
      const v = Object.fromEntries(Object.entries(m).filter(([, x]) => x !== undefined));
      assert.notDeepEqual(schemaErrors(SCHEMAS.design, v), [], name);
    }
  });

  test("plan: dependsOn omitted, [] or unique ids pass; a duplicate, a bad pattern or a non-string fails (AC-22, plan side)", () => {
    const s = { id: "a", goal: "g", files: ["f"], tests: ["t"], check: "c", estImplLines: 1, covers: ["AC-1"] };
    const planOf = (slice: Record<string, unknown>) => ({ slices: [slice], suiteCheck: null });
    for (const [name, dependsOn] of [["omitted", null], ["empty", []], ["two ids", ["b", "c"]]] as [string, unknown[] | null][]) {
      const slice: Record<string, unknown> = { ...s };
      if (dependsOn !== null) slice.dependsOn = dependsOn;
      assert.deepEqual(schemaErrors(SCHEMAS.plan, planOf(slice)), [], name);
    }
    for (const [name, dependsOn] of [
      ["a duplicate id", ["a", "a"]],
      ["an upper-case id", ["A"]],
      ["an id of 25 chars", ["a".repeat(25)]],
      ["an id with an underscore", ["a_b"]],
      ["a number", [1]],
      ["dependsOn a string", "b"],
    ] as [string, unknown][]) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.plan, planOf({ ...s, dependsOn })), [], name);
    }
  });

  test("plan: creates omitted, [] or strings pass; another type fails", () => {
    const s = { id: "a", goal: "g", files: ["a.ts"], tests: ["a.test.ts"], check: "npm test", estImplLines: 1, covers: ["AC-1"] };
    const errors = (slice: Record<string, unknown>) => schemaErrors(SCHEMAS.plan, { slices: [slice], suiteCheck: null });
    for (const good of [s, { ...s, creates: [] }, { ...s, creates: ["a.ts", "a.test.ts"] }]) assert.deepEqual(errors(good), []);
    for (const creates of ["a.ts", [1], null]) assert.notDeepEqual(errors({ ...s, creates }), []);
  });

  test("plan: a slice needs covers, 1..32 strings", () => {
    const s = { id: "a", goal: "g", files: ["f"], tests: ["t"], check: "c", estImplLines: 1, covers: ["AC-1"] };
    assert.deepEqual(schemaErrors(SCHEMAS.plan, { slices: [s], suiteCheck: null }), []);
    const { covers: _, ...bare } = s;
    for (const [name, slice] of [
      ["no covers", bare], ["empty covers", { ...s, covers: [] }],
      ["33 covers", { ...s, covers: Array.from({ length: 33 }, (_x, i) => `AC-${i + 1}`) }], ["a number", { ...s, covers: [1] }],
    ] as const) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.plan, { slices: [slice], suiteCheck: null }), [], name);
    }
  });
});

describe("designValue (spec §14.3, AC17)", () => {
  test("copies a valid design, only its known fields, nested ones too", () => {
    const raw = {
      ...FULL_DESIGN,
      acceptance: ["old"],
      extra: 1,
      requirements: FULL_DESIGN.requirements.map((r) => ({ ...r, extra: 2 })),
      alternatives: [{ ...FULL_DESIGN.alternatives[0], extra: 3 }],
      riskSignals: [{ ...FULL_DESIGN.riskSignals[0], extra: 4 }],
    };
    const d = designValue(raw);
    assert.deepEqual(d, FULL_DESIGN);
    assert.ok(d !== null);
    assert.deepEqual(Object.keys(d), [
      "title", "summary", "design", "requirements", "assumptions", "alternatives", "riskSignals", "tier", "tierRationale",
    ]);
    d.requirements[0].text = "changed";
    d.assumptions.push("more");
    assert.equal(raw.requirements[0].text, "--context a.md b.md copies both", "a copy");
    assert.deepEqual(raw.assumptions, ["The launch dir is writable."], "a copy");
  });

  test("empty assumptions, alternatives and signals are fine; one ac is enough", () => {
    const d = { ...FULL_DESIGN, requirements: [req("AC-1", "ac")], assumptions: [], alternatives: [], riskSignals: [] };
    assert.deepEqual(designValue(d), d);
  });

  test("a duplicate id → null (planted: two AC-1)", () => {
    const control = { ...FULL_DESIGN, requirements: [req("AC-1", "ac"), req("AC-2", "ac", "another")] };
    assert.deepEqual(designValue(control), control, "control: two ids");
    const two = { ...FULL_DESIGN, requirements: [req("AC-1", "ac"), req("AC-1", "ac", "another")] };
    assert.equal(designValue(two), null);
    const apart = { ...FULL_DESIGN, requirements: [req("AC-1", "ac"), req("INV-1", "inv"), req("AC-1", "ac")] };
    assert.equal(designValue(apart), null);
  });

  test("an id whose prefix contradicts its kind → null, every pair (planted: INV-2 of kind ac)", () => {
    assert.equal(designValue({ ...FULL_DESIGN, requirements: [req("AC-1", "ac"), req("INV-2", "ac")] }), null);
    const prefix = { ac: "AC", inv: "INV", neg: "NEG", contract: "CT" } as const;
    for (const kind of REQUIREMENT_KINDS) {
      for (const other of REQUIREMENT_KINDS) {
        const r = req(`${prefix[other]}-7`, kind);
        const d = { ...FULL_DESIGN, requirements: [req("AC-1", "ac"), r] };
        if (kind === other) assert.deepEqual(designValue(d), d, `${prefix[other]} ${kind}`);
        else assert.equal(designValue(d), null, `${prefix[other]} of kind ${kind}`);
      }
    }
  });

  test("no requirement of kind ac → null (planted: no ac)", () => {
    const d = { ...FULL_DESIGN, requirements: [req("INV-1", "inv"), req("NEG-1", "neg"), req("CT-1", "contract")] };
    const control = { ...d, requirements: [...d.requirements, req("AC-4", "ac")] };
    assert.deepEqual(designValue(control), control, "control: one ac added");
    assert.equal(designValue(d), null);
  });

  test("the schema's bounds and shapes → null", () => {
    const many = (n: number, f: (i: number) => unknown): unknown[] => Array.from({ length: n }, (_, i) => f(i));
    const bad: [string, unknown][] = [
      ["null", null], ["an array", []],
      ["acceptance instead of requirements", { ...FULL_DESIGN, requirements: undefined, acceptance: ["x"] }],
      ["no assumptions", { ...FULL_DESIGN, assumptions: undefined }],
      ["no alternatives", { ...FULL_DESIGN, alternatives: undefined }],
      ["no riskSignals", { ...FULL_DESIGN, riskSignals: undefined }],
      ["no requirement", { ...FULL_DESIGN, requirements: [] }],
      ["65 requirements", { ...FULL_DESIGN, requirements: many(65, (i) => req(`AC-${i + 1}`, "ac")) }],
      ["id AC-0", { ...FULL_DESIGN, requirements: [req("AC-0", "ac")] }],
      ["id AC-01", { ...FULL_DESIGN, requirements: [req("AC-01", "ac")] }],
      ["id AC-1000", { ...FULL_DESIGN, requirements: [req("AC-1000", "ac")] }],
      ["id ac-1", { ...FULL_DESIGN, requirements: [req("ac-1", "ac")] }],
      ["id AC-1 with a suffix", { ...FULL_DESIGN, requirements: [req("AC-1x", "ac")] }],
      ["kind test", { ...FULL_DESIGN, requirements: [req("AC-1", "test")] }],
      ["empty text", { ...FULL_DESIGN, requirements: [req("AC-1", "ac", "")] }],
      ["a requirement that is a string", { ...FULL_DESIGN, requirements: ["AC-1"] }],
      ["21 assumptions", { ...FULL_DESIGN, assumptions: many(21, (i) => `a${i}`) }],
      ["an empty assumption", { ...FULL_DESIGN, assumptions: [""] }],
      ["an assumption that is a number", { ...FULL_DESIGN, assumptions: [1] }],
      ["6 alternatives", { ...FULL_DESIGN, alternatives: many(6, () => ({ option: "o", whyRejected: "w" })) }],
      ["an empty option", { ...FULL_DESIGN, alternatives: [{ option: "", whyRejected: "w" }] }],
      ["an alternative without whyRejected", { ...FULL_DESIGN, alternatives: [{ option: "o" }] }],
      ["25 signals", { ...FULL_DESIGN, riskSignals: many(25, () => ({ signal: "high_fan_in", path: "p", why: "w" })) }],
      ["an unknown signal", { ...FULL_DESIGN, riskSignals: [{ signal: "scary", path: "p", why: "w" }] }],
      ["an empty path", { ...FULL_DESIGN, riskSignals: [{ signal: "high_fan_in", path: "", why: "w" }] }],
      ["a tier outside the enum", { ...FULL_DESIGN, tier: "urgent" }],
    ];
    for (const [name, v] of bad) {
      const value = v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined))
        : v;
      assert.equal(designValue(value), null, name);
    }
  });

  test("never stricter than pew on string length: pew counts graphemes, the decoder checks no upper bound", () => {
    const nfd = "e\u0301".repeat(600); // 600 graphemes, 1200 code points
    const vs16 = `${"\u26A0\uFE0F".repeat(300)}${"x".repeat(401)}`; // 701 graphemes, 1001 code points
    const astral = "\u{1F600}".repeat(1000);
    for (const text of [nfd, vs16, astral]) {
      const d = { ...FULL_DESIGN, requirements: [req("AC-1", "ac", text)] };
      assert.deepEqual(designValue(d), d);
    }
    // the bounds themselves are pew's: the schema carries them, the decoder does not
    assert.notDeepEqual(schemaErrors(SCHEMAS.design, { ...FULL_DESIGN, assumptions: ["x".repeat(501)] }), []);
    const alt = { ...FULL_DESIGN, alternatives: [{ option: nfd, whyRejected: vs16 }], assumptions: [nfd], riskSignals: [{ signal: "high_fan_in", path: nfd, why: vs16 }] };
    assert.deepEqual(designValue(alt), alt);
    assert.equal(designValue({ ...FULL_DESIGN, requirements: [req("AC-1", "ac", "")] }), null, "the lower bound stays");
  });

  test("the bounds: 64 requirements, ids up to three digits, 20 assumptions, 5 alternatives, 24 signals", () => {
    const d = {
      ...FULL_DESIGN,
      requirements: [
        ...Array.from({ length: 60 }, (_, i) => req(`AC-${i + 940}`, "ac", "x".repeat(1000))),
        req("INV-999", "inv"), req("NEG-10", "neg"), req("CT-99", "contract"), req("AC-1", "ac"),
      ],
      assumptions: Array.from({ length: 20 }, () => "a".repeat(500)),
      alternatives: Array.from({ length: 5 }, () => ({ option: "o".repeat(500), whyRejected: "w".repeat(500) })),
      riskSignals: Array.from({ length: 24 }, (_, i) => ({ signal: RISK_SIGNAL_KINDS[i % RISK_SIGNAL_KINDS.length]!, path: "p".repeat(300), why: "w".repeat(500) })),
    };
    assert.equal(d.requirements.length, 64);
    assert.equal(d.riskSignals.length, 24);
    assert.deepEqual(designValue(d), d);
    assert.deepEqual(schemaErrors(SCHEMAS.design, d), []);
  });
});

describe("planValue: covers (spec §14.3)", () => {
  const s = { id: "a", goal: "g", files: ["f"], tests: ["t"], check: "c", estImplLines: 1, covers: ["AC-1", "INV-2"] };

  test("copies covers", () => {
    const plan = planValue({ slices: [s], suiteCheck: null });
    assert.deepEqual(plan, { slices: [s], suiteCheck: null });
    assert.ok(plan !== null);
    plan.slices[0].covers.push("AC-9");
    assert.deepEqual(s.covers, ["AC-1", "INV-2"], "a copy");
  });

  test("a slice without covers, or with covers of the wrong type → null; the limits are validatePlan's", () => {
    const { covers: _, ...bare } = s;
    for (const slice of [bare, { ...s, covers: "AC-1" }, { ...s, covers: [1] }, { ...s, covers: null }]) {
      assert.equal(planValue({ slices: [slice], suiteCheck: null }), null, JSON.stringify(slice));
    }
    assert.deepEqual(planValue({ slices: [{ ...s, covers: [] }], suiteCheck: null })?.slices[0].covers, []);
    assert.deepEqual(planValue({ slices: [{ ...s, covers: ["nope"] }], suiteCheck: null })?.slices[0].covers, ["nope"]);
  });
});

// --- v0.2.0 (§5.6, GD §3–§6, X6): questions, rulings, the queue ruling (spec §14.3, AC14, AC15, AC16) ---
// The literals below are the spec's text written out, not the source's constants: an independent oracle.

const QUESTION_KEYS = ["id", "blocking", "kind", "question", "evidence", "proposedDefault"];
const questionSchema = (blocking: Json): Json => ({
  type: "object",
  additionalProperties: false,
  required: QUESTION_KEYS,
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,23}$" },
    blocking,
    kind: { type: "string", enum: ["clarify", "gap", "conflict", "scope"] },
    question: { type: "string", minLength: 1, maxLength: 1000 },
    evidence: { type: "string", maxLength: 2000 },
    proposedDefault: { type: "string", minLength: 1, maxLength: 1000 },
  },
});

const RULING_KEYS = [
  "id", "shiftTier", "flags", "addPaths", "baseline", "decision", "answer", "assessment", "escalate", "escalateReason",
  "reversibility", "impactedIds", "options", "wouldChange",
];
const FLAG_KEYS = ["changesAcceptance", "contradictsOverview", "raisesRisk", "changesDesign", "needsScope"];
const rulingSchema = (textMax: number): Json => ({
  type: "object",
  additionalProperties: false,
  required: RULING_KEYS,
  properties: {
    id: { type: "string" },
    shiftTier: { type: "integer", enum: [1, 2, 3] },
    flags: {
      type: "object",
      additionalProperties: false,
      required: FLAG_KEYS,
      properties: Object.fromEntries(FLAG_KEYS.map((k) => [k, { type: "boolean" }])),
    },
    addPaths: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "role"],
        properties: { path: { type: "string" }, role: { type: "string", enum: ["file", "test"] } },
      },
    },
    baseline: { type: "string", maxLength: 300 },
    decision: { type: "string", maxLength: 300 },
    answer: { type: "string", minLength: 1, maxLength: textMax },
    assessment: { type: "string", minLength: 1, maxLength: textMax },
    escalate: { type: "boolean" },
    escalateReason: { type: "string" },
    reversibility: { type: "string", enum: ["easy", "moderate", "hard"] },
    impactedIds: { type: "array", items: { type: "string" } },
    options: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "consequence"],
        properties: { title: { type: "string", maxLength: 200 }, consequence: { type: "string", maxLength: 500 } },
      },
    },
    wouldChange: { type: "string", maxLength: 500 },
  },
});

const Q = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "q-1",
  blocking: false,
  kind: "gap",
  question: "What does an empty --context list mean?",
  evidence: "",
  proposedDefault: "Treat it as no context.",
  ...over,
});
const IMPL = { claimedPassed: false, summary: "red test written" };
const REVIEW = { verdict: "pass", findings: [] };
const many = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const without = (o: Record<string, unknown>, k: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

const RULING: Record<string, unknown> = {
  id: "q1",
  shiftTier: 2,
  flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: true },
  addPaths: [{ path: "src/b.ts", role: "file" }, { path: "test/b.test.ts", role: "test" }],
  baseline: "the slice edits src/a.ts only",
  decision: "src/a.ts and src/b.ts",
  answer: "Edit src/b.ts as well.",
  assessment: "[verified: code] src/b.ts holds the parser.",
  escalate: false,
  escalateReason: "",
  reversibility: "easy",
  impactedIds: ["AC-1"],
  options: [{ title: "edit b.ts", consequence: "one more file" }, { title: "inline it", consequence: "a duplicate parser" }],
  wouldChange: "a second parser elsewhere",
};
const flags = (over: Record<string, unknown>): Record<string, unknown> => ({ ...(RULING.flags as object), ...over });

describe("questions in impl and review (spec §5.6, §14.3)", () => {
  test("constants: QUESTION_KINDS in spec order", () => {
    assert.deepEqual(types.QUESTION_KINDS, ["clarify", "gap", "conflict", "scope"]);
  });

  test("impl: optional questions, at most 5, each the Question of §5.6", () => {
    const s = SCHEMAS.impl as Json;
    assert.deepEqual(s.required, ["claimedPassed", "summary"], "questions stays optional");
    assert.deepEqual(Object.keys(s.properties), ["claimedPassed", "summary", "questions"]);
    assert.deepEqual(s.properties.questions, { type: "array", maxItems: 5, items: questionSchema({ type: "boolean" }) });
    assert.deepEqual(Object.keys(s.properties.questions.items.properties), QUESTION_KEYS, "spec order");
  });

  test("review: optional questions, at most 3, blocking only false (enum [false])", () => {
    const s = SCHEMAS.review as Json;
    assert.deepEqual(s.required, ["verdict", "findings"], "questions stays optional");
    assert.deepEqual(Object.keys(s.properties), ["verdict", "findings", "questions"]);
    assert.deepEqual(s.properties.questions, {
      type: "array", maxItems: 3, items: questionSchema({ type: "boolean", enum: [false] }),
    });
    assert.deepEqual(Object.keys(s.properties.questions.items.properties), QUESTION_KEYS, "spec order");
  });

  test("the mirror: answers at the bounds pass; each bound of a question rejects its mutant", () => {
    const kinds = ["clarify", "gap", "conflict", "scope"];
    const five = many(5, (i) => Q({ id: `q${i}`, kind: kinds[i % 4], blocking: i % 2 === 0 }));
    const atBounds = Q({ id: `a${"-".repeat(23)}`, question: "x".repeat(1000), evidence: "e".repeat(2000), proposedDefault: "d".repeat(1000) });
    for (const [name, v] of [
      ["no questions", IMPL], ["no question", { ...IMPL, questions: [] }], ["five", { ...IMPL, questions: five }],
      ["at the bounds", { ...IMPL, questions: [atBounds] }], ["a 1-char id", { ...IMPL, questions: [Q({ id: "7" })] }],
    ] as const) {
      assert.deepEqual(schemaErrors(SCHEMAS.impl, v), [], name);
    }
    const mutants: [string, unknown][] = [
      ["6 questions", [...five, Q({ id: "q5" })]],
      ["id with a capital", [Q({ id: "Q1" })]],
      ["id with a leading dash", [Q({ id: "-a" })]],
      ["id of 25 chars", [Q({ id: "a".repeat(25) })]],
      ["empty id", [Q({ id: "" })]],
      ["id with an underscore", [Q({ id: "q_1" })]],
      ["kind outside the enum", [Q({ kind: "doubt" })]],
      ["blocking not a boolean", [Q({ blocking: "yes" })]],
      ["empty question", [Q({ question: "" })]],
      ["question of 1001", [Q({ question: "x".repeat(1001) })]],
      ["evidence of 2001", [Q({ evidence: "e".repeat(2001) })]],
      ["empty proposedDefault", [Q({ proposedDefault: "" })]],
      ["proposedDefault of 1001", [Q({ proposedDefault: "d".repeat(1001) })]],
      ...QUESTION_KEYS.map((k): [string, unknown] => [`no ${k}`, [without(Q(), k)]]),
      ["an extra field", [Q({ severity: "major" })]],
      ["questions null", null],
      ["a question that is a string", ["why?"]],
    ];
    for (const [name, questions] of mutants) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.impl, { ...IMPL, questions }), [], name);
    }
  });

  test("the mirror: a review asks at most 3 questions, none blocking", () => {
    const three = many(3, (i) => Q({ id: `r${i}` }));
    assert.deepEqual(schemaErrors(SCHEMAS.review, REVIEW), []);
    assert.deepEqual(schemaErrors(SCHEMAS.review, { ...REVIEW, questions: three }), []);
    assert.notDeepEqual(schemaErrors(SCHEMAS.review, { ...REVIEW, questions: [...three, Q({ id: "r3" })] }), [], "4 questions");
    assert.notDeepEqual(schemaErrors(SCHEMAS.review, { ...REVIEW, questions: [Q({ blocking: true })] }), [], "blocking");
    assert.deepEqual(schemaErrors(SCHEMAS.impl, { ...IMPL, questions: [Q({ blocking: true })] }), [], "impl may block");
  });
});

describe("ruling and queueRuling schemas (spec §5.6, §14.3, X6; rev 6.1 L4, M5, M11)", () => {
  test("constants: shift tiers, flags, path roles, reversibility, dispositions in spec order", () => {
    assert.deepEqual(types.SHIFT_TIERS, [1, 2, 3]);
    assert.deepEqual(types.RULING_FLAGS, FLAG_KEYS);
    assert.deepEqual(types.PATH_ROLES, ["file", "test"]);
    assert.deepEqual(types.REVERSIBILITIES, ["easy", "moderate", "hard"]);
    assert.deepEqual(types.DISPOSITION_KINDS, ["adjustment", "backlog", "moot", "as_built"]);
  });

  test("ruling: Consult {rulings}, every Ruling field of §14.3, answer and assessment 1..4000", () => {
    const s = SCHEMAS.ruling as Json;
    assert.deepEqual(s, {
      type: "object", additionalProperties: false, required: ["rulings"],
      properties: { rulings: { type: "array", items: rulingSchema(4000) } },
    });
    assert.deepEqual(Object.keys(s.properties.rulings.items.properties), RULING_KEYS, "spec order");
    assert.deepEqual(Object.keys(s.properties.rulings.items.properties.flags.properties), FLAG_KEYS, "spec order");
  });

  test("ruling: options are one array of at most 3, no anyOf (the decode rejects one option, M6.13)", () => {
    const options = (SCHEMAS.ruling as Json).properties.rulings.items.properties.options;
    assert.equal(options.maxItems, 3);
    assert.equal(options.minItems, undefined);
    assert.equal(options.anyOf, undefined);
    for (const n of [0, 1, 2, 3]) {
      const opts = many(n, (i) => ({ title: `o${i}`, consequence: "c" }));
      assert.deepEqual(schemaErrors(SCHEMAS.ruling, { rulings: [{ ...RULING, options: opts }] }), [], `${n} options`);
    }
  });

  test("queueRuling: rulings (answer and assessment ≤ 1000), dispositions {id, disposition, why}, adjustment or null", () => {
    const s = SCHEMAS.queueRuling as Json;
    assert.deepEqual(s, {
      type: "object",
      additionalProperties: false,
      required: ["rulings", "dispositions", "adjustment"],
      properties: {
        rulings: { type: "array", items: rulingSchema(1000) },
        dispositions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "disposition", "why"],
            properties: {
              id: { type: "string" },
              disposition: { type: "string", enum: ["adjustment", "backlog", "moot", "as_built"] },
              why: { type: "string", maxLength: 500 },
            },
          },
        },
        adjustment: {
          type: ["object", "null"],
          additionalProperties: false,
          required: ["goal", "rationale", "ids"],
          properties: { goal: { type: "string" }, rationale: { type: "string" }, ids: { type: "array", items: { type: "string" } } },
        },
      },
    });
    assert.deepEqual(Object.keys(s.properties), ["rulings", "dispositions", "adjustment"], "spec order");
    assert.deepEqual(Object.keys(s.properties.dispositions.items.properties), ["id", "disposition", "why"], "spec order");
  });

  test("the mirror: a consult at the bounds passes; each bound of a ruling rejects its mutant", () => {
    const atBounds = {
      ...RULING,
      shiftTier: 3,
      flags: flags({ changesAcceptance: true, contradictsOverview: true, raisesRisk: true, changesDesign: true }),
      addPaths: many(8, (i) => ({ path: `src/p${i}.ts`, role: i % 2 === 0 ? "file" : "test" })),
      baseline: "b".repeat(300),
      decision: "d".repeat(300),
      answer: "a".repeat(4000),
      assessment: "s".repeat(4000),
      escalate: true,
      escalateReason: "the owner must decide",
      reversibility: "hard",
      impactedIds: [],
      options: many(3, () => ({ title: "t".repeat(200), consequence: "c".repeat(500) })),
      wouldChange: "w".repeat(500),
    };
    for (const [name, rulings] of [
      ["one ruling", [RULING]], ["none", []], ["at the bounds", [atBounds]],
      ["S1, moderate, no paths, no options", [{ ...RULING, shiftTier: 1, reversibility: "moderate", addPaths: [], options: [], baseline: "", decision: "", wouldChange: "" }]],
    ] as const) {
      assert.deepEqual(schemaErrors(SCHEMAS.ruling, { rulings }), [], name);
    }
    const mutants: [string, unknown][] = [
      ["shiftTier 0", { ...RULING, shiftTier: 0 }],
      ["shiftTier 4", { ...RULING, shiftTier: 4 }],
      ["shiftTier 1.5", { ...RULING, shiftTier: 1.5 }],
      ["shiftTier \"2\"", { ...RULING, shiftTier: "2" }],
      ...FLAG_KEYS.map((k): [string, unknown] => [`flags without ${k}`, { ...RULING, flags: without(flags({}), k) }]),
      ["a flag not a boolean", { ...RULING, flags: flags({ needsScope: "yes" }) }],
      ["an extra flag", { ...RULING, flags: flags({ changesTier: true }) }],
      ["9 addPaths", { ...RULING, addPaths: many(9, (i) => ({ path: `p${i}`, role: "file" })) }],
      ["role dir", { ...RULING, addPaths: [{ path: "src", role: "dir" }] }],
      ["an addPath without role", { ...RULING, addPaths: [{ path: "src/b.ts" }] }],
      ["an addPath with an extra field", { ...RULING, addPaths: [{ path: "src/b.ts", role: "file", why: "x" }] }],
      ["baseline of 301", { ...RULING, baseline: "b".repeat(301) }],
      ["decision of 301", { ...RULING, decision: "d".repeat(301) }],
      ["empty answer", { ...RULING, answer: "" }],
      ["answer of 4001", { ...RULING, answer: "a".repeat(4001) }],
      ["empty assessment", { ...RULING, assessment: "" }],
      ["assessment of 4001", { ...RULING, assessment: "s".repeat(4001) }],
      ["escalate not a boolean", { ...RULING, escalate: "no" }],
      ["escalateReason not a string", { ...RULING, escalateReason: null }],
      ["reversibility trivial", { ...RULING, reversibility: "trivial" }],
      ["an impacted id not a string", { ...RULING, impactedIds: [1] }],
      ["4 options", { ...RULING, options: many(4, () => ({ title: "t", consequence: "c" })) }],
      ["an option title of 201", { ...RULING, options: [{ title: "t".repeat(201), consequence: "c" }, { title: "t", consequence: "c" }] }],
      ["a consequence of 501", { ...RULING, options: [{ title: "t", consequence: "c".repeat(501) }, { title: "t", consequence: "c" }] }],
      ["an option without consequence", { ...RULING, options: [{ title: "t" }, { title: "u", consequence: "c" }] }],
      ["an option with an extra field", { ...RULING, options: [{ title: "t", consequence: "c", cost: 1 }, { title: "u", consequence: "c" }] }],
      ["wouldChange of 501", { ...RULING, wouldChange: "w".repeat(501) }],
      ...RULING_KEYS.map((k): [string, unknown] => [`no ${k}`, without(RULING, k)]),
      ["an extra field", { ...RULING, route: "owner" }],
    ];
    for (const [name, r] of mutants) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.ruling, { rulings: [r] }), [], name);
    }
    for (const [name, v] of [
      ["no rulings", {}], ["rulings not an array", { rulings: RULING }], ["an extra field", { rulings: [], dispositions: [] }],
    ] as const) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.ruling, v), [], name);
    }
  });

  test("the mirror: a queue batch; answer and assessment ≤ 1000 there, dispositions and adjustment bounded", () => {
    const short = { ...RULING, answer: "a".repeat(1000), assessment: "s".repeat(1000) };
    const disp = (over: Record<string, unknown> = {}) => ({ id: "q1", disposition: "adjustment", why: "w", ...over });
    const adjustment = { goal: "parse --context=a,b", rationale: "two questions ask for it", ids: ["q1"] };
    const batch = { rulings: [short], dispositions: [disp()], adjustment };
    for (const [name, v] of [
      ["a batch with an adjustment", batch],
      ["no adjustment", { ...batch, adjustment: null }],
      ["every disposition", { ...batch, dispositions: ["adjustment", "backlog", "moot", "as_built"].map((d, i) => disp({ id: `q${i + 1}`, disposition: d })) }],
      ["why of 500", { ...batch, dispositions: [disp({ why: "w".repeat(500) })] }],
      ["empty lists", { rulings: [], dispositions: [], adjustment: null }],
      ["twenty rulings in one answer (P4b's one-send row)", { ...batch, rulings: many(20, (i) => ({ ...short, id: `q${i + 1}` })) }],
    ] as const) {
      assert.deepEqual(schemaErrors(SCHEMAS.queueRuling, v), [], name);
    }
    assert.deepEqual(schemaErrors(SCHEMAS.ruling, { rulings: [{ ...short, answer: "a".repeat(1001) }] }), [], "the consult allows more");
    const mutants: [string, unknown][] = [
      ["answer of 1001", { ...batch, rulings: [{ ...short, answer: "a".repeat(1001) }] }],
      ["assessment of 1001", { ...batch, rulings: [{ ...short, assessment: "s".repeat(1001) }] }],
      ["empty answer", { ...batch, rulings: [{ ...short, answer: "" }] }],
      ["a ruling's bound (9 addPaths)", { ...batch, rulings: [{ ...short, addPaths: many(9, (i) => ({ path: `p${i}`, role: "file" })) }] }],
      ["disposition later", { ...batch, dispositions: [disp({ disposition: "later" })] }],
      ["why of 501", { ...batch, dispositions: [disp({ why: "w".repeat(501) })] }],
      ["a disposition without why", { ...batch, dispositions: [without(disp(), "why")] }],
      ["a disposition without id", { ...batch, dispositions: [without(disp(), "id")] }],
      ["a disposition with an extra field", { ...batch, dispositions: [disp({ shift: 2 })] }],
      ["adjustment absent", without(batch, "adjustment")],
      ["dispositions absent", without(batch, "dispositions")],
      ["rulings absent", without(batch, "rulings")],
      ["adjustment a string", { ...batch, adjustment: "slice" }],
      ["adjustment without ids", { ...batch, adjustment: without(adjustment, "ids") }],
      ["adjustment without goal", { ...batch, adjustment: without(adjustment, "goal") }],
      ["adjustment without rationale", { ...batch, adjustment: without(adjustment, "rationale") }],
      ["adjustment ids not strings", { ...batch, adjustment: { ...adjustment, ids: [1] } }],
      ["adjustment with an extra field", { ...batch, adjustment: { ...adjustment, files: ["a"] } }],
      ["an extra field", { ...batch, warnings: [] }],
    ];
    for (const [name, v] of mutants) {
      assert.notDeepEqual(schemaErrors(SCHEMAS.queueRuling, v), [], name);
    }
  });
});

describe("implValue and reviewValue return questions (spec §5.6 (2), §14.3)", () => {
  test("absent → []", () => {
    assert.deepEqual(implValue(IMPL), { ...IMPL, questions: [] });
    assert.deepEqual(implValue({ claimedPassed: true, summary: "" }), { claimedPassed: true, summary: "", questions: [] });
    assert.deepEqual(reviewValue(REVIEW), { verdict: "pass", findings: [], questions: [] });
  });

  test("copies the questions, only their known fields, in spec order", () => {
    const qs = [Q(), Q({ id: "q-2", blocking: true, kind: "scope", evidence: "  plan.md lists a.ts only\n" })];
    const raw: { questions: Record<string, unknown>[]; [k: string]: unknown } = { ...IMPL, extra: 1, questions: qs.map((q) => ({ ...q, extra: 2 })) };
    const r = implValue(raw);
    assert.deepEqual(r, { ...IMPL, questions: qs });
    assert.ok(r !== null);
    assert.deepEqual(Object.keys(r), ["claimedPassed", "summary", "questions"]);
    assert.deepEqual(Object.keys(r.questions[1]), QUESTION_KEYS);
    r.questions[0].question = "changed";
    r.questions.push(r.questions[1]);
    assert.equal(raw.questions[0]!.question, "What does an empty --context list mean?", "a copy");
    assert.equal(raw.questions.length, 2, "a copy");
    const rawReview: { questions: Record<string, unknown>[]; [k: string]: unknown } = { verdict: "fail", findings: [{ severity: "minor", file: "a.ts", message: "m" }], questions: [{ ...Q(), extra: 3 }] };
    const v = reviewValue(rawReview);
    assert.deepEqual(v, { verdict: "fail", findings: [{ severity: "minor", file: "a.ts", message: "m" }], questions: [Q()] });
    assert.ok(v !== null);
    assert.deepEqual(Object.keys(v), ["verdict", "findings", "questions"]);
    v.questions[0].kind = "conflict";
    assert.equal(rawReview.questions[0]!.kind, "gap", "a copy");
  });

  test("every kind decodes; an empty evidence and ids at the pattern's ends are fine", () => {
    for (const kind of ["clarify", "gap", "conflict", "scope"]) {
      assert.deepEqual(implValue({ ...IMPL, questions: [Q({ kind })] })?.questions, [Q({ kind })], kind);
    }
    for (const id of ["0", "a", `z${"-".repeat(23)}`, `9${"a1".repeat(11)}b`]) {
      assert.deepEqual(implValue({ ...IMPL, questions: [Q({ id })] })?.questions, [Q({ id })], id);
    }
  });

  test("at most 5 questions for impl, 3 for review (pew counts items exactly, so the decode checks maxItems)", () => {
    const qs = (n: number) => many(n, (i) => Q({ id: `q${i}` }));
    assert.deepEqual(implValue({ ...IMPL, questions: qs(5) })?.questions, qs(5));
    assert.equal(implValue({ ...IMPL, questions: qs(6) }), null);
    assert.deepEqual(reviewValue({ ...REVIEW, questions: qs(3) })?.questions, qs(3));
    assert.equal(reviewValue({ ...REVIEW, questions: qs(4) }), null);
  });

  test("a question of the wrong shape → null, in either answer", () => {
    const bad: [string, unknown][] = [
      ["questions null", null],
      ["questions a string", "q1"],
      ["questions an object", { q1: Q() }],
      ["a question that is a string", ["why?"]],
      ["id with a capital", [Q({ id: "Q1" })]],
      ["id with a leading dash", [Q({ id: "-a" })]],
      ["id of 25 chars", [Q({ id: "a".repeat(25) })]],
      ["empty id", [Q({ id: "" })]],
      ["id with a trailing newline", [Q({ id: "q1\n" })]],
      ["id a number", [Q({ id: 1 })]],
      ["kind outside the enum", [Q({ kind: "doubt" })]],
      ["blocking not a boolean", [Q({ blocking: "false" })]],
      ["empty question", [Q({ question: "" })]],
      ["question a number", [Q({ question: 7 })]],
      ["evidence null", [Q({ evidence: null })]],
      ["empty proposedDefault", [Q({ proposedDefault: "" })]],
      ...QUESTION_KEYS.map((k): [string, unknown] => [`no ${k}`, [without(Q(), k)]]),
      ["a good one, then a bad one", [Q(), Q({ kind: "doubt" })]],
    ];
    for (const [name, questions] of bad) {
      assert.equal(implValue({ ...IMPL, questions }), null, `impl: ${name}`);
      assert.equal(reviewValue({ ...REVIEW, questions }), null, `review: ${name}`);
    }
  });

  test("a review question with blocking: true decodes as it came (the machine's normalisation makes it non-blocking, §5.6 (3))", () => {
    assert.deepEqual(reviewValue({ ...REVIEW, questions: [Q({ blocking: true })] })?.questions, [Q({ blocking: true })]);
  });

  test("never stricter than pew on string length: no upper bound on question, evidence or proposedDefault", () => {
    const nfd = "e\u0301".repeat(1000); // 1000 graphemes, 2000 code units
    const vs16 = `${"\u26A0\uFE0F".repeat(1000)}${"x".repeat(1000)}`; // 2000 graphemes, 3000 code units
    const astral = "\u{1F600}".repeat(1000); // 1000 graphemes, 2000 code units
    const q = Q({ question: nfd, evidence: vs16, proposedDefault: astral });
    assert.deepEqual(implValue({ ...IMPL, questions: [q] })?.questions, [q]);
    assert.deepEqual(reviewValue({ ...REVIEW, questions: [q] })?.questions, [q]);
  });

  test("the v0.1.0 shapes still decode and fail as before", () => {
    assert.equal(implValue({ claimedPassed: "yes", summary: "s" }), null);
    assert.equal(implValue({ claimedPassed: true }), null);
    assert.equal(reviewValue({ verdict: "maybe", findings: [] }), null);
    assert.equal(reviewValue({ verdict: "pass", findings: [{ severity: "fatal", file: "a", message: "m" }] }), null);
  });
});

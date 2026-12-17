import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLEANUP_OUTCOMES,
  EFFECT_KINDS,
  FAILURE_KINDS,
  GATE_STEPS,
  GATE_WHEN,
  ROLES,
  SCHEMA_NAMES,
  SEVERITIES,
  STATUSES,
  STEPS,
  TIERS,
  VERDICTS,
  WRITE_TARGETS,
  effectKind,
  tierRank,
} from "../src/core/types.ts";
import type { Effect } from "../src/core/types.ts";
import { SCHEMAS } from "../src/core/schemas.ts";

type Json = Record<string, any>;

test("constants equal spec §14.3, §5.2 and §14.1", () => {
  assert.deepEqual(TIERS, ["low", "standard", "critical"]);
  assert.deepEqual(ROLES, [
    "recon", "design", "brief", "plan", "planReview", "implement",
    "implementCloud", "preReview", "finalReview", "audit", "cleanup",
  ]);
  assert.deepEqual(STEPS, [
    "recon", "design", "brief", "plan", "plan_review", "implement",
    "fix", "pre_review", "final_review", "audit", "cleanup",
  ]);
  assert.equal(ROLES.length, 11);
  assert.equal(STEPS.length, 11);
  assert.deepEqual(FAILURE_KINDS, [
    "not_red", "out_of_scope", "empty_diff", "check_failed", "regression",
    "tool_claim", "pre_review_blocked", "final_review_blocked",
    "audit_blocked", "commit_failed", "agent_failed",
  ]);
  assert.deepEqual(GATE_STEPS, ["pre_review", "final_review", "audit"]);
  assert.deepEqual(GATE_WHEN, ["first_attempt", "every_attempt"]);
  assert.deepEqual(SCHEMA_NAMES, ["design", "brief", "plan", "review", "impl"]);
  assert.deepEqual(STATUSES, ["completed", "rejected", "plan_rejected", "human_stop", "failed"]);
  assert.deepEqual(VERDICTS, ["pass", "fail"]);
  assert.deepEqual(SEVERITIES, ["blocker", "major", "minor"]);
  assert.deepEqual(CLEANUP_OUTCOMES, ["committed", "discarded", "skipped"]);
  assert.deepEqual(WRITE_TARGETS, ["worktree", "archive", "launch"]);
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

test("SCHEMAS has exactly the seven schemas", () => {
  assert.deepEqual(Object.keys(SCHEMAS).sort(), [
    "brief", "design", "impl", "plan", "review", "runInput", "sdlcResult",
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

test("design: required fields and tier enum", () => {
  const s = SCHEMAS.design as Json;
  assert.deepEqual(s.required, ["title", "summary", "design", "acceptance", "tier", "tierRationale"]);
  assert.deepEqual(s.properties.tier.enum, TIERS);
  assert.equal(s.properties.acceptance.type, "array");
  assert.equal(s.properties.acceptance.items.type, "string");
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
  assert.deepEqual(slice.required, ["id", "goal", "files", "tests", "check", "estImplLines"]);
  assert.deepEqual(Object.keys(slice.properties).sort(), [
    "check", "estImplLines", "files", "goal", "id", "mechanical", "startAtCloud", "tests",
  ]);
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

test("sdlcResult: required fields, overview and launchDir, enums from the consts", () => {
  const s = SCHEMAS.sdlcResult as Json;
  assert.deepEqual(s.required, [
    "status", "tier", "featureBranch", "partialBranch", "checks", "slices", "worktrees", "warnings",
    "cleanup", "usage", "usageError", "evidence", "archive", "overview", "launchDir", "message",
  ]);
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.properties.status.enum, STATUSES);
  assert.deepEqual(s.properties.tier.enum, [...TIERS, null]);
  assert.deepEqual(s.properties.cleanup.enum, [...CLEANUP_OUTCOMES, null]);
  for (const k of ["featureBranch", "partialBranch", "usageError", "archive", "overview", "launchDir"]) {
    assert.deepEqual(s.properties[k].type, ["string", "null"], k);
  }
  assert.deepEqual(s.properties.usage.type, ["object", "null"]);
  const sl = s.properties.slices.items;
  assert.equal(sl.additionalProperties, false);
  assert.deepEqual(sl.required, ["id", "attempts", "finalModel", "audited", "implLines"]);
  const wt = s.properties.worktrees;
  assert.equal(wt.type, "array");
  assert.equal(wt.items.additionalProperties, false);
  assert.deepEqual(wt.items.required, ["name", "path", "branch"]);
  assert.deepEqual(Object.keys(wt.items.properties).sort(), ["branch", "name", "path"]);
  for (const k of ["name", "path", "branch"]) assert.equal(wt.items.properties[k].type, "string", k);
});

test("effectKind covers every Effect kind (checkpoint view/context, writeFiles launch)", () => {
  const samples: Effect[] = [
    { kind: "phase", name: "design" },
    { kind: "openWorktree", worktree: "s1" },
    {
      kind: "agent", label: "design:-:0", step: "design", model: "cloud-top", prompt: "p",
      schema: "design", worktree: null, session: null, retries: 0,
    },
    { kind: "shell", label: "check", cmd: "true", worktree: null, timeoutMs: 1000 },
    { kind: "checkpoint", name: "C1", prompt: "approve?", context: ["line"], view: "/abs/overview.md" },
    { kind: "evidence", label: "design", content: "{}" },
    { kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": "# x" } },
    { kind: "usage" },
  ];
  assert.deepEqual(samples.map(effectKind), EFFECT_KINDS);
});

// Step registry and policy helpers (spec §6, §15, §14.3): the literal expected table below is
// written out from the spec — §3's Output column, §6's defaults (research/base extension
// classes, all/read tool classes) and §15's retries — and is independent of the registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STEP_REGISTRY,
  stepClass,
  stepContextFiles,
  stepExtensions,
  stepRetries,
  stepSchema,
  stepSkills,
  stepTools,
} from "../src/core/steps.ts";
import { SCHEMA_NAMES, STEPS } from "../src/core/types.ts";
import type { SchemaName, Step } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

interface ExpectedEntry {
  toolClass: "read" | "all";
  extClass: "base" | "research";
  retries: 0 | 1;
  schema: SchemaName | null;
}

/** One row per step: §3 Output column, §6 class defaults, §15 retries. */
const EXPECTED: Record<Step, ExpectedEntry> = {
  recon: { toolClass: "read", extClass: "base", retries: 0, schema: null },
  design: { toolClass: "read", extClass: "research", retries: 0, schema: "design" },
  brief: { toolClass: "read", extClass: "base", retries: 1, schema: "brief" },
  plan: { toolClass: "read", extClass: "research", retries: 0, schema: "plan" },
  plan_review: { toolClass: "read", extClass: "research", retries: 0, schema: "review" },
  implement: { toolClass: "all", extClass: "base", retries: 0, schema: "impl" },
  fix: { toolClass: "all", extClass: "base", retries: 0, schema: "impl" },
  pre_review: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  final_review: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  audit: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  cleanup: { toolClass: "all", extClass: "base", retries: 0, schema: null },
  // v0.2.0 (spec §6): read-only, base extensions, no retry, answers with the ruling schema
  guardian: { toolClass: "read", extClass: "base", retries: 0, schema: "ruling" },
};

/** Spec §6: the class-`all` list (no nested agents) and the class-`read` list. */
const ALL_TOOLS = ["*", "!agent", "!get_subagent_result", "!steer_subagent"];
const READ_TOOLS = ["!*", "read", "grep", "find", "ls", "context_*"];
/** Spec §6 defaults, written out independently of the table above. */
const RESEARCH_STEPS: Step[] = ["design", "plan", "plan_review", "pre_review", "final_review", "audit"];
const ALL_CLASS_STEPS: Step[] = ["implement", "fix", "cleanup"];
const RETRY_STEPS: Step[] = ["brief", "pre_review", "final_review", "audit"];

const expectedTools = (e: ExpectedEntry): string[] =>
  e.toolClass === "all" ? ALL_TOOLS : [...READ_TOOLS, ...(e.extClass === "research" ? ["web_search", "web_fetch"] : [])];

test("STEP_REGISTRY covers exactly the 12 STEPS", () => {
  assert.deepEqual(Object.keys(STEP_REGISTRY).sort(), [...STEPS].sort());
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...STEPS].sort());
  assert.equal(Object.keys(STEP_REGISTRY).length, 12);
});

test("guardian (v0.2.0) is read/base, no retry, the ruling schema; its tools have no web and no write", () => {
  assert.deepEqual(STEP_REGISTRY.guardian, { toolClass: "read", extClass: "base", retries: 0, schema: "ruling" });
  assert.deepEqual(stepTools("guardian"), ["!*", "read", "grep", "find", "ls", "context_*"]);
  const cfg = defaultConfig();
  assert.deepEqual(stepExtensions("guardian", cfg), ["!*", ...cfg.childExtensions.base]);
});

test("every registry entry matches the expected table and the allowed values", () => {
  for (const s of STEPS) {
    const e = STEP_REGISTRY[s];
    assert.deepEqual(e, EXPECTED[s], s);
    assert.ok(e.toolClass === "read" || e.toolClass === "all", `${s} toolClass`);
    assert.ok(e.extClass === "base" || e.extClass === "research", `${s} extClass`);
    assert.ok(e.retries === 0 || e.retries === 1, `${s} retries`);
    assert.ok(e.schema === null || SCHEMA_NAMES.includes(e.schema), `${s} schema`);
  }
});

test("brief is read/base with one retry and the brief schema", () => {
  assert.deepEqual(STEP_REGISTRY.brief, { toolClass: "read", extClass: "base", retries: 1, schema: "brief" });
});

test("the registry and stepClass entries are read-only: a mutation throws", () => {
  assert.equal(Object.isFrozen(STEP_REGISTRY), true);
  assert.equal(Object.isFrozen(STEP_REGISTRY.recon), true);
  assert.throws(() => {
    (STEP_REGISTRY.recon as { retries: number }).retries = 1;
  }, TypeError);
  assert.throws(() => {
    (stepClass("implement") as { toolClass: string }).toolClass = "read";
  }, TypeError);
  assert.equal(STEP_REGISTRY.recon.retries, 0);
  assert.equal(stepTools("implement")[0], "*");
});

test("stepClass returns the registry entry", () => {
  for (const s of STEPS) {
    assert.deepEqual(stepClass(s), STEP_REGISTRY[s], s);
    assert.deepEqual(stepClass(s), EXPECTED[s], s);
  }
});

test("stepTools: all drops the nesting tools; read is read-only, web tools only for research", () => {
  for (const s of STEPS) {
    assert.deepEqual(stepTools(s), expectedTools(EXPECTED[s]), s);
  }
  assert.deepEqual(STEPS.filter((s) => EXPECTED[s].toolClass === "all").sort(), [...ALL_CLASS_STEPS].sort());
  assert.deepEqual(STEPS.filter((s) => EXPECTED[s].extClass === "research").sort(), [...RESEARCH_STEPS].sort());
  for (const s of STEPS) {
    const hasWeb = stepTools(s).includes("web_search");
    assert.equal(hasWeb, EXPECTED[s].extClass === "research", `${s} web tools`);
  }
});

test("stepExtensions: !* first, then base, plus research for research steps", () => {
  const cfg = defaultConfig();
  for (const s of STEPS) {
    const expected = [
      "!*",
      ...cfg.childExtensions.base,
      ...(EXPECTED[s].extClass === "research" ? cfg.childExtensions.research : []),
    ];
    assert.deepEqual(stepExtensions(s, cfg), expected, s);
  }
});

test("stepExtensions tracks the config's childExtensions", () => {
  const cfg = defaultConfig();
  cfg.childExtensions = { base: ["a-ext"], research: ["r-ext", "r2-ext"] };
  assert.deepEqual(stepExtensions("design", cfg), ["!*", "a-ext", "r-ext", "r2-ext"]);
  assert.deepEqual(stepExtensions("recon", cfg), ["!*", "a-ext"]);
});

test("stepContextFiles is the config's scopes, a copy", () => {
  const cfg = defaultConfig();
  for (const s of STEPS) {
    assert.deepEqual(stepContextFiles(s, cfg), cfg.steps[s].contextFiles, s);
  }
  cfg.steps.recon.contextFiles = ["global", "cwd"];
  assert.deepEqual(stepContextFiles("recon", cfg), ["global", "cwd"]);
  assert.deepEqual(stepContextFiles("design", cfg), ["project", "cwd"]);
  const copy = stepContextFiles("design", cfg);
  copy.push("global");
  assert.deepEqual(cfg.steps.design.contextFiles, ["project", "cwd"]);
});

test("stepRetries: 1 exactly for brief and the three review steps", () => {
  for (const s of STEPS) {
    assert.equal(stepRetries(s), EXPECTED[s].retries, s);
  }
  assert.deepEqual(STEPS.filter((s) => stepRetries(s) === 1).sort(), [...RETRY_STEPS].sort());
});

test("stepSchema is the registry's schema name", () => {
  for (const s of STEPS) {
    assert.equal(stepSchema(s), EXPECTED[s].schema, s);
  }
});

test("stepSkills: !* first, then the step's configured skills", () => {
  const cfg = defaultConfig();
  for (const s of STEPS) {
    assert.deepEqual(stepSkills(s, cfg), ["!*"], s);
  }
  cfg.steps.brief.skills = ["overview-skill"];
  assert.deepEqual(stepSkills("brief", cfg), ["!*", "overview-skill"]);
  assert.deepEqual(stepSkills("design", cfg), ["!*"]);
});
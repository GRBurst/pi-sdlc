// JSON Schemas (draft-07 style, plain JSON) for the core's typed inputs and outputs (spec §14.3).
import { CLEANUP_OUTCOMES, SEVERITIES, STATUSES, TIERS, VERDICTS } from "./types.ts";

const str = { type: "string" } as const;
const strs = { type: "array", items: str };
const nullableStr = { type: ["string", "null"] };

const design = {
  type: "object",
  additionalProperties: false,
  required: ["title", "summary", "design", "acceptance", "tier", "tierRationale"],
  properties: {
    title: str,
    summary: str,
    design: str,
    acceptance: strs,
    tier: { type: "string", enum: [...TIERS] },
    tierRationale: str,
  },
};

const brief = {
  type: "object",
  additionalProperties: false,
  required: ["overview"],
  properties: { overview: { type: "string", minLength: 1, maxLength: 32768 } },
};

const slice = {
  type: "object",
  additionalProperties: false,
  required: ["id", "goal", "files", "tests", "check", "estImplLines"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,23}$" },
    goal: str,
    files: { type: "array", minItems: 1, items: str },
    tests: { type: "array", minItems: 1, items: str },
    check: str,
    estImplLines: { type: "integer", minimum: 0 },
    mechanical: { type: "boolean" },
    startAtCloud: { type: "boolean" },
  },
};

const plan = {
  type: "object",
  additionalProperties: false,
  required: ["slices", "suiteCheck"],
  properties: {
    slices: { type: "array", minItems: 1, items: slice },
    suiteCheck: nullableStr,
  },
};

const review = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "findings"],
  properties: {
    verdict: { type: "string", enum: [...VERDICTS] },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "message"],
        properties: {
          severity: { type: "string", enum: [...SEVERITIES] },
          file: str,
          message: str,
        },
      },
    },
  },
};

const impl = {
  type: "object",
  additionalProperties: false,
  required: ["claimedPassed", "summary"],
  properties: { claimedPassed: { type: "boolean" }, summary: str },
};

const runInput = {
  type: "object",
  additionalProperties: false,
  required: ["task", "slug", "seed", "nonce", "startContext"],
  properties: {
    task: str,
    slug: str,
    tierFloor: { type: "string", enum: [...TIERS] },
    seed: { type: "string", pattern: "^[0-9a-f]{8}$" },
    nonce: str,
    startContext: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "bytes"],
        properties: { path: str, bytes: { type: "integer", minimum: 0 } },
      },
    },
  },
};

const totalsProps = {
  agents: { type: "integer", minimum: 0 },
  input: { type: "number" },
  output: { type: "number" },
  cacheRead: { type: "number" },
  cacheWrite: { type: "number" },
  cost: { type: "number" },
};
const totalsRequired = ["agents", "input", "output", "cacheRead", "cacheWrite", "cost"];

const usageTotals = { type: "object", additionalProperties: false, required: totalsRequired, properties: totalsProps };

const usageRows = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["name", ...totalsRequired],
    properties: { name: str, ...totalsProps },
  },
};

const usageReport = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["keys", "models", "local", "cloud", "total"],
  properties: { keys: usageRows, models: usageRows, local: usageTotals, cloud: usageTotals, total: usageTotals },
};

const sdlcResult = {
  type: "object",
  additionalProperties: false,
  required: [
    "status", "tier", "featureBranch", "partialBranch", "checks", "slices", "worktrees", "warnings",
    "cleanup", "usage", "usageError", "evidence", "archive", "overview", "launchDir", "message",
  ],
  properties: {
    status: { type: "string", enum: [...STATUSES] },
    tier: { type: ["string", "null"], enum: [...TIERS, null] },
    featureBranch: nullableStr,
    partialBranch: nullableStr,
    checks: strs,
    slices: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "attempts", "finalModel", "audited", "implLines"],
        properties: {
          id: str,
          attempts: { type: "integer", minimum: 0 },
          finalModel: str,
          audited: { type: "boolean" },
          implLines: { type: "integer", minimum: 0 },
        },
      },
    },
    worktrees: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "path", "branch"],
        properties: { name: str, path: str, branch: str },
      },
    },
    warnings: strs,
    cleanup: { type: ["string", "null"], enum: [...CLEANUP_OUTCOMES, null] },
    usage: usageReport,
    usageError: nullableStr,
    evidence: strs,
    archive: nullableStr,
    overview: nullableStr,
    launchDir: nullableStr,
    message: str,
  },
};

export const SCHEMAS = { design, brief, plan, review, impl, runInput, sdlcResult };
export type SchemaKey = keyof typeof SCHEMAS;

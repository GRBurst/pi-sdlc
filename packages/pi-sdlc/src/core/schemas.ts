// JSON Schemas (draft-07 style, plain JSON) for the core's typed inputs and outputs (spec §14.3).
import {
  CHECK_SCOPES, CHECK_STATUSES, CLEANUP_OUTCOMES, DISPOSITION_KINDS, MAX_COVERS, PATH_ROLES, QUESTION_ID, QUESTION_KINDS,
  REQUIREMENT_ID, REQUIREMENT_KINDS, REVERSIBILITIES, RISK_SIGNAL_KINDS, RULING_FLAGS, SEVERITIES, SHIFT_TIERS, STATUSES, TIERS, VERDICTS,
} from "./types.ts";

const str = { type: "string" } as const;
const strs = { type: "array", items: str };
const nullableStr = { type: ["string", "null"] };
/** A string of 1 to `max` characters. */
const text = (max: number) => ({ type: "string", minLength: 1, maxLength: max }) as const;
/** A string of at most `max` characters, the empty one included. */
const upTo = (max: number) => ({ type: "string", maxLength: max }) as const;
const bool = { type: "boolean" } as const;

const requirement = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "text"],
  properties: {
    id: { type: "string", pattern: REQUIREMENT_ID.source },
    kind: { type: "string", enum: [...REQUIREMENT_KINDS] },
    text: text(1000),
  },
};

const alternative = {
  type: "object",
  additionalProperties: false,
  required: ["option", "whyRejected"],
  properties: { option: text(500), whyRejected: text(500) },
};

const riskSignal = {
  type: "object",
  additionalProperties: false,
  required: ["signal", "path", "why"],
  properties: {
    signal: { type: "string", enum: [...RISK_SIGNAL_KINDS] },
    path: text(300),
    why: text(500),
  },
};

/** Spec §14.3 Design (v0.2.0: `requirements` replaces `acceptance`). Unique ids, the prefix of each id
 * and at least one `ac` are beyond JSON Schema: `designValue` checks them. */
const design = {
  type: "object",
  additionalProperties: false,
  required: [
    "title", "summary", "design", "requirements", "assumptions", "alternatives", "riskSignals", "tier", "tierRationale",
  ],
  properties: {
    title: str,
    summary: str,
    design: str,
    requirements: { type: "array", minItems: 1, maxItems: 64, items: requirement },
    assumptions: { type: "array", maxItems: 20, items: text(500) },
    alternatives: { type: "array", maxItems: 5, items: alternative },
    riskSignals: { type: "array", maxItems: 24, items: riskSignal },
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
  required: ["id", "goal", "files", "tests", "check", "estImplLines", "covers"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,23}$" },
    goal: str,
    files: { type: "array", minItems: 1, items: str },
    tests: { type: "array", minItems: 1, items: str },
    check: str,
    estImplLines: { type: "integer", minimum: 0 },
    // requirement ids of the design; an unknown one is `validatePlan`'s error (it feeds the re-plan, R2)
    covers: { type: "array", minItems: 1, maxItems: MAX_COVERS, items: str },
    // optional: a forgotten one is `validatePlan`'s error, which names the paths
    creates: strs,
    mechanical: { type: "boolean" },
    startAtCloud: { type: "boolean" },
    // optional ordering edge to another slice's id; `validateSliceGraph` checks uniqueness, integrity and acyclicity
    dependsOn: {
      type: "array", items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,23}$" }, uniqueItems: true,
    },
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

/** A worker's question (spec §5.6, §14.3); a reviewer's is never blocking (`blocking` enum `[false]`). */
const question = (blocking: { type: "boolean"; enum?: false[] }) => ({
  type: "object",
  additionalProperties: false,
  required: ["id", "blocking", "kind", "question", "evidence", "proposedDefault"],
  properties: {
    id: { type: "string", pattern: QUESTION_ID.source },
    blocking,
    kind: { type: "string", enum: [...QUESTION_KINDS] },
    question: text(1000),
    evidence: upTo(2000),
    proposedDefault: text(1000),
  },
});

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
    // optional (v0.2.0); ignored for plan_review (R7)
    questions: { type: "array", maxItems: 3, items: question({ type: "boolean", enum: [false] }) },
  },
};

const impl = {
  type: "object",
  additionalProperties: false,
  required: ["claimedPassed", "summary"],
  properties: {
    claimedPassed: { type: "boolean" },
    summary: str,
    questions: { type: "array", maxItems: 5, items: question(bool) }, // optional (v0.2.0)
  },
};

/** The guardian's ruling on one asked id (spec §5.6, §14.3, X6); `answer` and `assessment` 1..`textMax`.
 * The rules across fields and against the run (ids, `addPaths` with `needsScope`, known `impactedIds`, not exactly one
 * option) are the decode's (`core/guardian.ts`): `options` stays one array of at most 3, without `anyOf` (L4). */
const ruling = (textMax: number) => ({
  type: "object",
  additionalProperties: false,
  required: [
    "id", "shiftTier", "flags", "addPaths", "baseline", "decision", "answer", "assessment", "escalate", "escalateReason",
    "reversibility", "impactedIds", "options", "wouldChange",
  ],
  properties: {
    id: str,
    shiftTier: { type: "integer", enum: [...SHIFT_TIERS] },
    flags: {
      type: "object",
      additionalProperties: false,
      required: [...RULING_FLAGS],
      properties: Object.fromEntries(RULING_FLAGS.map((f) => [f, bool])),
    },
    addPaths: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "role"],
        properties: { path: str, role: { type: "string", enum: [...PATH_ROLES] } },
      },
    },
    baseline: upTo(300),
    decision: upTo(300),
    answer: text(textMax),
    assessment: text(textMax),
    escalate: bool,
    escalateReason: str,
    reversibility: { type: "string", enum: [...REVERSIBILITIES] },
    impactedIds: strs,
    options: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "consequence"],
        properties: { title: upTo(200), consequence: upTo(500) },
      },
    },
    wouldChange: upTo(500),
  },
});

/** Spec §14.3 Consult: the answer of a blocking consult (queue and assess-only consults answer `queueRuling`, §5.6 (8)). */
const consult = {
  type: "object",
  additionalProperties: false,
  required: ["rulings"],
  properties: { rulings: { type: "array", items: ruling(4000) } },
};

/** Spec §14.3 QueueRuling: one batch of the queue consult. No worker waits for these answers, so `answer` and
 * `assessment` are ≤ 1000 (rev 6.1, M11). The batch size and "only the last batch sets `adjustment`" are the
 * machine's (QUEUE_BATCH_MAX, the decode). */
const queueRuling = {
  type: "object",
  additionalProperties: false,
  required: ["rulings", "dispositions", "adjustment"],
  properties: {
    rulings: { type: "array", items: ruling(1000) },
    dispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "disposition", "why"],
        properties: { id: str, disposition: { type: "string", enum: [...DISPOSITION_KINDS] }, why: upTo(500) },
      },
    },
    adjustment: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["goal", "rationale", "ids"],
      properties: { goal: str, rationale: str, ids: strs },
    },
  },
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
    repo: str,
    suite: {
      type: "object",
      additionalProperties: false,
      required: ["command", "head", "verdict"],
      properties: { command: str, head: str, verdict: { type: "string", enum: ["green", "red"] }, output: str },
    },
    finalCheck: str,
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

/** `SdlcResult.shifts` (spec §11, §14.3): counts only, closed; null iff the guardian is off. */
const count = { type: "integer", minimum: 0 } as const;
const SHIFT_COUNTS = ["questions", "blocking", "consults", "s1", "s2", "s3", "owner", "adjustment", "backlog"] as const;
const shiftCounts = {
  type: ["object", "null"],
  additionalProperties: false,
  required: [...SHIFT_COUNTS],
  properties: Object.fromEntries(SHIFT_COUNTS.map((k) => [k, k === "adjustment" ? nullableStr : count])),
};

/** One verification record of one gate run (spec §2.3): closed, every property required, in this order. */
const checkRecord = {
  type: "object",
  additionalProperties: false,
  required: ["gateId", "scope", "status", "exitCode", "durationMs", "command", "skipReason", "failureSignature", "artifactSha256"],
  properties: {
    gateId: { type: "string", minLength: 1 },
    scope: { type: "string", enum: [...CHECK_SCOPES] },
    status: { type: "string", enum: [...CHECK_STATUSES] },
    exitCode: { type: ["integer", "null"] },
    durationMs: { type: "integer", minimum: 0 },
    command: nullableStr,
    skipReason: nullableStr,
    failureSignature: nullableStr,
    artifactSha256: { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" },
  },
};

const sdlcResult = {
  type: "object",
  additionalProperties: false,
  required: [
    "status", "tier", "featureBranch", "partialBranch", "checks", "slices", "worktrees", "findings", "warnings",
    "cleanup", "usage", "usageError", "evidence", "archive", "overview", "launchDir", "message", "ledger", "proposal", "shifts",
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
        required: ["id", "attempts", "finalModel", "audited", "implLines", "checks"],
        properties: {
          id: str,
          attempts: { type: "integer", minimum: 0 },
          finalModel: str,
          audited: { type: "boolean" },
          implLines: { type: "integer", minimum: 0 },
          checks: { type: "array", items: checkRecord },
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
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity", "state", "from", "earlier", "file", "message", "why"],
        properties: {
          id: str,
          severity: { type: "string", enum: ["blocker", "major"] },
          state: { type: "string", enum: ["open", "wrong"] },
          from: str,
          earlier: { type: "boolean" },
          file: str,
          message: str,
          why: nullableStr,
        },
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
    ledger: nullableStr,
    proposal: nullableStr,
    shifts: shiftCounts,
  },
};

export const SCHEMAS = { design, brief, plan, review, impl, ruling: consult, queueRuling, runInput, sdlcResult };
export type SchemaKey = keyof typeof SCHEMAS;

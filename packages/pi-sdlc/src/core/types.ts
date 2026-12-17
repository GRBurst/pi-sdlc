// Core run types and constants (spec §14.3, §14.1, §5.2). Pure: no node, pi or pew imports.

export const TIERS = ["low", "standard", "critical"] as const;
export type Tier = (typeof TIERS)[number];

/** Index in TIERS: low < standard < critical. */
export function tierRank(t: Tier): number {
  return TIERS.indexOf(t);
}

export type TierMap<T> = { low: T; standard: T; critical: T };

/** The fixed roles; models may add extra roles that gates name (D21). */
export const ROLES = [
  "recon", "design", "brief", "plan", "planReview", "implement",
  "implementCloud", "preReview", "finalReview", "audit", "cleanup",
] as const;
export type Role = (typeof ROLES)[number];

export const STEPS = [
  "recon", "design", "brief", "plan", "plan_review", "implement",
  "fix", "pre_review", "final_review", "audit", "cleanup",
] as const;
export type Step = (typeof STEPS)[number];

export const FAILURE_KINDS = [
  "not_red", "out_of_scope", "empty_diff", "check_failed", "regression",
  "tool_claim", "pre_review_blocked", "final_review_blocked",
  "audit_blocked", "commit_failed", "agent_failed",
] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

/** The review steps a gate may name (§5.4). */
export const GATE_STEPS = ["pre_review", "final_review", "audit"] as const;
export type GateStep = (typeof GATE_STEPS)[number];

export const GATE_WHEN = ["first_attempt", "every_attempt"] as const;
export type GateWhen = (typeof GATE_WHEN)[number];

export interface ReviewGate {
  name: string; // ^[a-z][a-z0-9_]*$, unique per tier
  step: GateStep;
  role: string; // a key of models
  when: GateWhen;
  sample: number; // [0, 1]
}

export const SCHEMA_NAMES = ["design", "brief", "plan", "review", "impl"] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];

export const STATUSES = ["completed", "rejected", "plan_rejected", "human_stop", "failed"] as const;
export type Status = (typeof STATUSES)[number];

export const VERDICTS = ["pass", "fail"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const SEVERITIES = ["blocker", "major", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CLEANUP_OUTCOMES = ["committed", "discarded", "skipped"] as const;
export type CleanupOutcome = (typeof CLEANUP_OUTCOMES)[number];

export const WRITE_TARGETS = ["worktree", "archive", "launch"] as const;
export type WriteTarget = (typeof WRITE_TARGETS)[number];

export interface StartContextItem {
  path: string; // absolute, in the launch dir
  bytes: number;
}

export interface RunInput {
  task: string;
  slug: string;
  tierFloor?: Tier;
  seed: string;
  nonce: string;
  startContext: StartContextItem[]; // D20 snapshot; [] without context
}

export interface Design {
  title: string;
  summary: string;
  design: string;
  acceptance: string[];
  tier: Tier;
  tierRationale: string;
}

export interface Brief {
  overview: string; // markdown, 1..32768 chars (D19)
}

export interface Slice {
  id: string; // ^[a-z0-9][a-z0-9-]{0,23}$
  goal: string;
  files: string[]; // non-test files, ≥ 1
  tests: string[]; // test files, ≥ 1, disjoint from files
  check: string;
  estImplLines: number;
  mechanical?: boolean;
  startAtCloud?: boolean;
}

export interface TddPlan {
  slices: Slice[];
  suiteCheck: string | null;
}

export interface Finding {
  severity: Severity;
  file: string;
  message: string;
}

export interface Review {
  verdict: Verdict;
  findings: Finding[];
}

export interface ImplReport {
  claimedPassed: boolean;
  summary: string;
}

export const EFFECT_KINDS = [
  "phase", "openWorktree", "agent", "shell", "checkpoint", "evidence", "writeFiles", "usage",
] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export type Effect =
  | { kind: "phase"; name: string }
  | { kind: "openWorktree"; worktree: string }
  | {
    kind: "agent";
    label: string;
    step: Step;
    model: string; // alias
    prompt: string;
    schema: SchemaName | null;
    worktree: string | null;
    session: string | null;
    retries: 0 | 1;
  }
  | { kind: "shell"; label: string; cmd: string; worktree: string | null; timeoutMs: number }
  | {
    kind: "checkpoint";
    name: string;
    prompt: string;
    context: string[]; // lines, §8 caps
    view: string | null; // absolute path shown before the dialog (§8)
  }
  | { kind: "evidence"; label: string; content: string }
  | { kind: "writeFiles"; target: WriteTarget; worktree: string | null; files: Record<string, string> }
  | { kind: "usage" };

/** Exhaustive over Effect["kind"]: a new kind without a case fails the type check. */
export function effectKind(e: Effect): EffectKind {
  switch (e.kind) {
    case "phase":
    case "openWorktree":
    case "agent":
    case "shell":
    case "checkpoint":
    case "evidence":
    case "writeFiles":
    case "usage":
      return e.kind;
    default:
      return e satisfies never;
  }
}

export type EffectResult = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/** The token and cost sums of a set of agents (spec §11); `agents` counts the records summed. */
export interface UsageTotals {
  agents: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/** A named row of the usage report: a step or gate (`keys`) or a physical model (`models`). */
export interface UsageRow extends UsageTotals {
  name: string;
}

/** The usage report (spec §11, §14.3): rows per key, per physical model, local vs cloud, and the total. */
export interface UsageReport {
  keys: UsageRow[];
  models: UsageRow[];
  local: UsageTotals;
  cloud: UsageTotals;
  total: UsageTotals;
}

export interface SliceResult {
  id: string;
  attempts: number;
  finalModel: string; // physical
  audited: boolean;
  implLines: number;
}

/** A worktree the run leaves in place (spec §9): its scope name, directory and branch. */
export interface KeptWorktree {
  name: string;
  path: string;
  branch: string;
}

export interface SdlcResult {
  status: Status;
  tier: Tier | null;
  featureBranch: string | null;
  partialBranch: string | null;
  checks: string[];
  slices: SliceResult[];
  worktrees: KeptWorktree[]; // opened by the run and left in place (spec §9, §15)
  warnings: string[];
  cleanup: CleanupOutcome | null;
  usage: UsageReport | null;
  usageError: string | null;
  evidence: string[];
  archive: string | null;
  overview: string | null; // absolute path of overview.md
  launchDir: string | null;
  message: string;
}

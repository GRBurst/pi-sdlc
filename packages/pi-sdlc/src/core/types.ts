// Core run types and constants (spec §14.3, §14.1, §5.2). Pure: no node, pi or pew imports.

export const TIERS = ["low", "standard", "critical"] as const;
export type Tier = (typeof TIERS)[number];

/** Index in TIERS: low < standard < critical. */
export function tierRank(t: Tier): number {
  return TIERS.indexOf(t);
}

export type TierMap<T> = { low: T; standard: T; critical: T };

/** The fixed roles (guardian: v0.2.0, D22); models may add extra roles that gates name (D21). */
export const ROLES = [
  "recon", "design", "brief", "plan", "planReview", "implement",
  "implementCloud", "preReview", "finalReview", "audit", "cleanup", "guardian",
] as const;
export type Role = (typeof ROLES)[number];

export const STEPS = [
  "recon", "design", "brief", "plan", "plan_review", "implement",
  "fix", "pre_review", "final_review", "audit", "cleanup", "guardian",
] as const;
export type Step = (typeof STEPS)[number];

export const FAILURE_KINDS = [
  "not_red", "out_of_scope", "empty_diff", "check_failed", "regression",
  "tool_claim", "pre_review_blocked", "final_review_blocked",
  "audit_blocked", "commit_failed", "agent_failed", "test_tamper",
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

export const SCHEMA_NAMES = ["design", "brief", "plan", "review", "impl", "ruling", "queueRuling"] as const;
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

/** What the repository's own check (`.pi-sdlc/checks.json`) said of the commit `head` at launch. `output`: the file with the end of what a
 * red one printed; the owner started the run all the same. */
export type LaunchSuite = { command: string; head: string } & ({ verdict: "green" } | { verdict: "red"; output: string });

export interface RunInput {
  task: string;
  slug: string;
  tierFloor?: Tier;
  seed: string;
  nonce: string;
  startContext: StartContextItem[]; // D20 snapshot; [] without context
  repo?: string; // the top level of the checkout; absent in a call of a version before 0.6
  suite?: LaunchSuite; // absent: the repository names no check
  finalCheck?: string; // the full suite the repository names as `finalCheck`; absent: it names none
}

/** The kinds of a requirement (spec §14.3, X2): acceptance criterion, invariant, forbidden behaviour, contract. */
export const REQUIREMENT_KINDS = ["ac", "inv", "neg", "contract"] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

/** The id prefix of each kind: an id's prefix is its kind's (`AC-1` is an `ac`). */
export const REQUIREMENT_PREFIX: Readonly<Record<RequirementKind, string>> = Object.freeze({
  ac: "AC", inv: "INV", neg: "NEG", contract: "CT",
});

/** A requirement id: a kind's prefix, a dash, 1 to 999 without a leading zero. */
export const REQUIREMENT_ID = new RegExp(`^(${Object.values(REQUIREMENT_PREFIX).join("|")})-[1-9][0-9]{0,2}$`);
/** The most requirement ids one slice may cover (spec §14.3). */
export const MAX_COVERS = 32;

/** Why a slice began again: its work did not merge with the accepted slices, or a ruling gave another slice a path it had
 * built on. `files`: the conflicting ones where the merge queue told them, or those paths; a bounded list, `more` counts the rest. */
export interface Again {
  readonly why: "conflict" | "ruling";
  readonly files: readonly string[];
  readonly more: number;
}

/** A slice that began again, with the number of the attempt that began it: what the report says of it. */
export interface Restart extends Again {
  readonly sliceId: string;
  readonly attempt: number;
}

/** One traced requirement of the design (X2): testable, referenced by slices' `covers`. */
export interface Requirement {
  id: string; // REQUIREMENT_ID, its prefix the kind's
  kind: RequirementKind;
  text: string; // 1..1000 chars
}

/** The seven factual kinds of a risk signal, in spec order (§5.1, §14.3, X3). */
export const RISK_SIGNAL_KINDS = [
  "high_fan_in", "public_or_wire_contract", "auth_security_trust",
  "schema_serialization_migration", "concurrency_unsafe_ffi", "thin_or_missing_tests",
  "destructive_irreversible",
] as const;
export type RiskSignalKind = (typeof RISK_SIGNAL_KINDS)[number];

export interface RiskSignal {
  signal: RiskSignalKind;
  path: string; // 1..300 chars: a path, or path:line
  why: string; // 1..500 chars
}

/** A rejected alternative of the design. */
export interface Alternative {
  option: string; // 1..500 chars
  whyRejected: string; // 1..500 chars
}

export interface Design {
  title: string;
  summary: string;
  design: string;
  requirements: Requirement[]; // 1..64, ids unique, ≥ 1 of kind "ac" (replaces v0.1.0's `acceptance`)
  assumptions: string[]; // 0..20, each 1..500 chars
  alternatives: Alternative[]; // 0..5
  riskSignals: RiskSignal[]; // 0..24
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
  covers: string[]; // 1..32 requirement ids of the design (validatePlan: known, every id covered)
  /** Those of its `files` and `tests` that do not exist yet and that it makes. */
  creates?: string[];
  mechanical?: boolean;
  startAtCloud?: boolean;
  /** Slice ids this slice runs after (spec §2.1); omitted or `[]` means no dependencies. */
  dependsOn?: string[];
}

export interface TddPlan {
  slices: Slice[];
  suiteCheck: string | null;
}

/** One wave of the mechanical packer (spec §2.2): slices with no unmet dependency, ASCII-sorted by id. */
export interface Wave {
  readonly index: number;
  readonly sliceIds: readonly string[];
}

/** A hub slice the packer deferred to a later wave because another hub already occupies one (spec §2.2). */
export interface HubSerializationNote {
  readonly sliceId: string;
  readonly matchedHubs: readonly string[];
  readonly deferredFromWave: number;
  readonly assignedWave: number;
}

export interface WavePlan {
  readonly waves: readonly Wave[];
  readonly hubSerialized: readonly HubSerializationNote[];
}

export interface PackWavesOptions {
  /** Hub globs matched with `globMatch` (surfaces.ts); an explicit `[]` disables hub serialization. */
  readonly sharedHubGlobs?: readonly string[];
  readonly maxWaveWidth?: number;
}

export type WavePackResult =
  | { readonly ok: true; readonly value: WavePlan }
  | { readonly ok: false; readonly errors: readonly string[] };

/** The 10 check statuses (spec §2.3); this array's order is the key order of `CheckSummary.countsByStatus`. */
export const CHECK_STATUSES = [
  "PASS",
  "SKIPPED_BY_RULE",
  "FAIL_CODE",
  "FAIL_POLICY",
  "FAIL_MERGE_CONFLICT",
  "FAIL_INTEGRATION",
  "BLOCKED_UPSTREAM",
  "NOT_RUN",
  "INFRA_ERROR",
  "TIMED_OUT",
] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const CHECK_SCOPES = [
  "slice_gate",
  "post_merge",
  "final_gate",
  "extra_gate",
] as const;
export type CheckScope = (typeof CHECK_SCOPES)[number];

/** One verification record of one gate run (spec §2.3); built only through `makeCheckRecord`. */
export interface CheckRecord {
  readonly gateId: string;
  readonly scope: CheckScope;
  readonly status: CheckStatus;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly command: string | null;
  readonly skipReason: string | null;
  readonly artifactSha256: string | null;
  readonly failureSignature: string | null;
}

export interface CheckSummary {
  readonly total: number;
  readonly passed: number;
  readonly skippedByRule: number;
  readonly failed: number;
  readonly allPassed: boolean;
  readonly firstBlockingStatus: CheckStatus | null;
  readonly countsByStatus: Readonly<Record<CheckStatus, number>>;
}

export type CheckRecordResult =
  | { readonly ok: true; readonly value: CheckRecord }
  | { readonly ok: false; readonly error: string };

export interface Finding {
  severity: Severity;
  file: string;
  message: string;
}

export interface Review {
  verdict: Verdict;
  findings: Finding[];
  questions?: Question[]; // v0.2.0: 0..3, blocking false (schema enum); ignored for plan_review (R7)
}

/** A review flag of the staged diff (spec §5.4, §14.3): a hygiene marker on an added line (`marker` set) or a
 * sign of tampering with an existing test file (`marker` null). `file` and `text` are one line, ≤ 160 B. */
export interface Flag {
  file: string;
  line: number;
  kind: "hygiene" | "removed_assertion" | "skip_added" | "test_deleted";
  marker: string | null;
  text: string; // one line, ≤ 160 B
}

export interface ImplReport {
  claimedPassed: boolean;
  summary: string;
  questions?: Question[]; // v0.2.0: 0..5 (R7)
}

// --- v0.2.0: questions and the concept guardian's rulings (spec §5.6, §14.3; GD §3, §4.1, §6; X6) ---

/** What a worker's question is about (§5.6): two readings, a silent design, a contradiction, a path or goal outside the slice. */
export const QUESTION_KINDS = ["clarify", "gap", "conflict", "scope"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/** A worker's handle for its question, as a slice id: 1..24 of `[a-z0-9-]`, no leading dash. */
export const QUESTION_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;

export interface Question {
  id: string; // QUESTION_ID, the worker's handle (the machine numbers questions q<n> run-wide)
  blocking: boolean;
  kind: QuestionKind;
  question: string; // 1..1000 chars
  evidence: string; // 0..2000 chars
  proposedDefault: string; // 1..1000 chars: what the worker does, or would do
}

/** The shift tiers of a ruling (§5.6): S1 within design and slice, S2 design or bounded scope, S3 the owner's. */
export const SHIFT_TIERS = [1, 2, 3] as const;
export type ShiftTier = (typeof SHIFT_TIERS)[number];

/** The flags of a ruling, in spec order; they set the floor of the shift tier (§5.6). */
export const RULING_FLAGS = ["changesAcceptance", "contradictsOverview", "raisesRisk", "changesDesign", "needsScope"] as const;
export type RulingFlag = (typeof RULING_FLAGS)[number];

/** The role of a path in a slice's scope: a counted file or a test (§14.3 Slice). */
export const PATH_ROLES = ["file", "test"] as const;
export type PathRole = (typeof PATH_ROLES)[number];

/** A path added to (or, in the ledger, the delta of) a slice's scope. */
export interface ScopePath {
  path: string; // toplevel-relative, normalised as slice paths (plan.ts)
  role: PathRole;
}

export const REVERSIBILITIES = ["easy", "moderate", "hard"] as const;
export type Reversibility = (typeof REVERSIBILITIES)[number];

export interface RulingOption {
  title: string; // ≤ 200 chars
  consequence: string; // ≤ 500 chars
}

/** The guardian's answer to one asked id (§5.6 Rulings, X6). The rules across fields (ids asked exactly,
 * `addPaths` only with `needsScope`, `impactedIds` known, not exactly one option, ...) are the decode's (guardian.ts). */
export interface Ruling {
  id: string; // the q<n> it answers
  shiftTier: ShiftTier;
  flags: Record<RulingFlag, boolean>;
  addPaths: ScopePath[]; // 0..8; only with needsScope
  baseline: string; // ≤ 300 chars
  decision: string; // ≤ 300 chars
  answer: string; // 1..4000 chars (1..1000 in a queue ruling)
  assessment: string; // 1..4000 chars, always (1..1000 in a queue ruling)
  escalate: boolean;
  escalateReason: string; // "" iff !escalate
  reversibility: Reversibility;
  impactedIds: string[]; // ⊆ the design's requirement ids
  options: RulingOption[]; // 0, 2 or 3 (schema maxItems 3; the decode rejects 1)
  wouldChange: string; // ≤ 500 chars: what would change this decision
}

/** The answer of a blocking consult (schema `ruling`); queue and assess-only consults answer `queueRuling` (§5.6 (8)). */
export interface Consult {
  rulings: Ruling[];
}

/** What the queue consult does with a queued question (§5.6 Queue resolution). */
export const DISPOSITION_KINDS = ["adjustment", "backlog", "moot", "as_built"] as const;
export type DispositionKind = (typeof DISPOSITION_KINDS)[number];

export interface Disposition {
  id: string; // a queued q<n> of the batch
  disposition: DispositionKind;
  why: string; // ≤ 500 chars
}

export interface Adjustment {
  goal: string;
  rationale: string;
  ids: string[]; // exactly the ids disposed `adjustment` in any batch
}

/** One batch of the queue or assess-only consult (schema `queueRuling`, ≤ QUEUE_BATCH_MAX ids, M11): its rulings' `answer` and
 * `assessment` ≤ 1000 chars; only the last batch may set `adjustment`. */
export interface QueueRuling {
  rulings: Ruling[];
  dispositions: Disposition[];
  adjustment: Adjustment | null;
}

// --- v0.2.0: the decision ledger (spec §5.6 Ledger, §14.3; GD §7; rev 6.1 L1) ---

/** Where a question was asked: step, slice, attempt and, per step, turn, gate and review chunk. */
export interface LedgerSource {
  step: "implement" | "fix" | GateStep;
  sliceId: string;
  attempt: number;
  turn: "red" | "green" | "fix" | null;
  gate: string | null;
  chunk: number | null;
}

export const LEDGER_ROUTES = ["guardian", "owner", "queue"] as const;
export type LedgerRoute = (typeof LEDGER_ROUTES)[number];

export const LEDGER_DECISIONS = ["answered", "approved", "rejected", "adjustment", "backlog", "moot", "as_built", "unassessed"] as const;
export type LedgerDecision = (typeof LEDGER_DECISIONS)[number];

/** One question of the run, never removed: `sources` lists every asker of a merged duplicate, the first asker first. */
export interface LedgerEntry {
  qid: string; // the machine's q<n>
  ref: string; // the worker's handle
  sources: LedgerSource[]; // 1..n
  question: Question;
  ruling: Ruling | null; // null only for `unassessed`
  shift: ShiftTier | null;
  route: LedgerRoute;
  decision: LedgerDecision;
  decidedBy: "guardian" | "owner" | "machine";
  scopeDelta: ScopePath[];
  consult: number | null;
  generation: number | null;
}

/** A rotation or a guardian failure, in arrival order, with the consult it happened in. */
export type LedgerEvent =
  | { event: "rotation"; consult: number; generation: number; reason: "sends" | "tokens" | "failure" }
  | { event: "guardian_failed"; consult: number; code: string; message: string }
  | ({ event: "tier_question" } & TierQuestion);

/** `SdlcResult.shifts` (counts only; null iff the guardian is off, which the caller decides). */
export interface ShiftCounts {
  questions: number;
  blocking: number;
  consults: number;
  s1: number;
  s2: number;
  s3: number;
  owner: number;
  adjustment: string | null;
  backlog: number;
}

export const EFFECT_KINDS = [
  "phase", "openWorktree", "agent", "shell", "checkpoint", "evidence", "writeFiles", "usage", "runWave",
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
    guides: string[]; // language names for the hook (spec §6): `guidesFor(step, languages)`, the slice's languages for the slices' agents
    readonly priority?: number; // the local lane runs the smallest first (absent: last); the cloud lane ignores it
    readonly subject?: string; // what it is asked to judge, where the label does not tell: its recorded outcome stands for this alone
  }
  | {
    kind: "shell";
    label: string;
    cmd: string; // what the shell runs
    bare: string; // the command without the wrapper that bounds it: a resumed run knows the step by it, whatever the timeouts
    worktree: string | null;
    timeoutMs: number;
  }
  | {
    kind: "checkpoint";
    name: string;
    prompt: string;
    context: string[]; // lines, §8 caps
    view: string | null; // absolute path shown before the dialog (§8)
  }
  | { kind: "evidence"; label: string; content: string }
  | { kind: "writeFiles"; target: WriteTarget; worktree: string | null; files: Record<string, string>; readonly subject?: string } // what they stand for, where their names do not tell
  | { kind: "usage" }
  | RunWaveEffect;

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
    case "runWave":
      return e.kind;
    default:
      return e satisfies never;
  }
}

/** An effect's answer (spec §14.3). v0.2.0: the `ok` answer of a guardian agent also carries `contextTokens`, the context of
 * the send's last request that was not aborted (input + cacheRead + cacheWrite; the adapter's, M6.28; on a replayed send the
 * persisted value, rev 6.2), or null when unseen; absent for every other effect. The consult reads it into
 * `RunFacts.guardian.lastContextTokens` (a value that is no finite count ≥ 0 is null), from which rotation decides. */
export type EffectResult = { ok: true; value: unknown; contextTokens?: number | null } | { ok: false; code: string; message: string };

/** The effects a wave branch may ask for; the wave runner refuses every other kind. */
export const WAVE_ALLOWED_EFFECT_KINDS = ["openWorktree", "agent", "shell", "evidence", "writeFiles"] as const;
export type WaveAllowedEffectKind = (typeof WAVE_ALLOWED_EFFECT_KINDS)[number];
export type WaveAllowedEffect = Extract<Effect, { readonly kind: WaveAllowedEffectKind }>;

/** JSON as pew's `JsonValue` has it: mutable arrays and objects, so that a branch's outcome is assignable without a cast. */
export type WaveJsonPrimitive = string | number | boolean | null;
export type WaveJsonValue = WaveJsonPrimitive | WaveJsonValue[] | { [key: string]: WaveJsonValue };

/** The worktree of a branch. A type alias, not an interface: only an alias is assignable to a JSON object type. */
export type WaveWorktreeInfo = {
  id: string; // the branch id
  name: string; // the worktree's scope name
  path: string;
  branch: string; // the git branch
};

/** How a branch machine ends. */
export type WaveBranchFinish =
  | { status: "completed"; payload: WaveJsonValue }
  | { status: "paused"; reason: string; payload: WaveJsonValue }
  | { status: "failed"; code: string; message: string; payload: WaveJsonValue };

/** `effect` is any `Effect`: the runner checks its kind, so that a bad branch fails closed at run time. */
export type WaveBranchStep<S = unknown> =
  | { readonly done: false; readonly state: S; readonly effect: Effect }
  | { readonly done: true; readonly outcome: WaveBranchFinish };

/** One branch of a wave: a pure machine of its own, in a worktree of its own. */
export interface WaveBranchSpec<S = unknown> {
  readonly id: string;
  readonly worktree: string;
  readonly priority?: number; // for the branch's agents that name none
  readonly start: () => WaveBranchStep<S>;
  /** Method syntax: with a function property a `WaveBranchSpec<S>` would not be assignable to `WaveBranchSpec`. */
  advance(state: S, result: EffectResult): WaveBranchStep<S>;
}

/** Runs the branches in parallel; its answer's value is a `WaveRunResult`. */
export interface RunWaveEffect {
  readonly kind: "runWave";
  readonly waveIndex: number;
  readonly branches: readonly WaveBranchSpec[];
}

/** A branch's finish with its worktree, null when the branch opened none. */
export type WaveBranchOutcome =
  | { id: string; status: "completed"; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null }
  | { id: string; status: "paused"; reason: string; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null }
  | { id: string; status: "failed"; code: string; message: string; payload: WaveJsonValue; worktree: WaveWorktreeInfo | null };

export interface WaveRunResult {
  readonly waveIndex: number;
  readonly outcomes: readonly WaveBranchOutcome[]; // by ascending branch id
}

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
  readonly checks: readonly CheckRecord[];
}

/** A worktree the run leaves in place (spec §9): its scope name, directory and branch. */
export interface KeptWorktree {
  name: string;
  path: string;
  branch: string;
}

/** A blocker or major that the last review of an accepted slice left behind (majors.md §2.2). `from` is the label of the evidence that
 * holds it; `earlier`: it is of an attempt before the accepted one, its gate has not run again, and it may be fixed; `why` is the reason of whoever judged it again, null when nobody did. */
export interface RunFinding {
  id: string; // F1, F2, …
  severity: Exclude<Finding["severity"], "minor">;
  state: "open" | "wrong";
  from: string;
  earlier: boolean;
  file: string;
  message: string;
  why: string | null;
}

export interface SdlcResult {
  status: Status;
  tier: Tier | null;
  featureBranch: string | null;
  partialBranch: string | null;
  checks: string[];
  slices: SliceResult[];
  worktrees: KeptWorktree[]; // opened by the run and left in place (spec §9, §15)
  /** The first ones, their texts cut (`listedFindings`, `sealed`); all are in `report.md`, when there is one, and in the evidence. */
  findings: RunFinding[];
  warnings: string[];
  cleanup: CleanupOutcome | null;
  usage: UsageReport | null;
  usageError: string | null;
  evidence: string[];
  archive: string | null;
  overview: string | null; // absolute path of overview.md
  launchDir: string | null;
  message: string;
  /** v0.2.0 (spec §5.6, §11): the absolute path of `ledger.md` as its last write answered; null iff the run kept no question,
   * its final write failed, or its owner ended it before its replay came to a write (the files are in `launchDir` all the same). */
  ledger: string | null;
  /** The absolute path of the proposal the owner rejected. */
  proposal: string | null;
  /** Counts only; null iff the guardian is off. */
  shifts: ShiftCounts | null;
}

/** A graded risk level of one kind: none, some, strong. */
export type Level = 0 | 1 | 2;

/** One fact an extractor found: the evidence behind a level (the extension point's format). */
export interface Witness {
  kind: RiskSignalKind;
  level: 1 | 2;
  path: string; // toplevel-relative
  rule: "surface" | "command" | "fan_in" | "tests"; // command: a configured witness command, named in `detail`
  detail: string; // ≤ 300 chars
}

/** The plan-time score: levels per kind, their witnesses and the tier they give. */
export interface TierScore {
  levels: Record<RiskSignalKind, Level>;
  witnesses: Witness[];
  score: number;
  vetoes: RiskSignalKind[];
  tier: Tier;
  undecided: string | null; // why the extraction could not decide (tier is then critical)
  unmeasured: RiskSignalKind[] | null; // the kinds no extractor could see (F4b); null: nobody knows (`scoreOf`)
}

/** The owner's answer to the one tier question. */
export interface TierQuestion {
  recommended: Tier;
  previous: Tier;
  direction: "raise" | "lower";
  approved: boolean;
}

/** `tier.json` in the launch dir (F4): the run's tier decision, in enums, numbers and booleans only. */
export interface TierRecord {
  version: 1;
  tier: Tier; // the one the run goes on with
  design: Tier;
  floor: Tier | null;
  score: { tier: Tier; points: number; undecided: boolean; levels: Record<RiskSignalKind, Level>; unmeasured: RiskSignalKind[] | null };
  askable: boolean; // whether some score could have led to the question
  question: TierQuestion | null;
}

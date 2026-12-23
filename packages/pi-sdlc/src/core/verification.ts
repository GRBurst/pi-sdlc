// Rich verification records (spec §3.1): fail-closed status predicates, strict record construction,
// summaries. Pure: no I/O, no node built-ins; every status of CHECK_STATUSES is handled by name and
// the default arm closes exhaustiveness with `satisfies never`.
import { CHECK_STATUSES } from "./types.ts";
import type { CheckRecord, CheckRecordResult, CheckStatus, CheckSummary } from "./types.ts";

/** True only for "PASS" and "SKIPPED_BY_RULE" (spec §3.1.1). */
export function checkCountsAsPass(status: CheckStatus): boolean {
  switch (status) {
    case "PASS":
    case "SKIPPED_BY_RULE":
      return true;
    case "FAIL_CODE":
    case "FAIL_POLICY":
    case "FAIL_MERGE_CONFLICT":
    case "FAIL_INTEGRATION":
    case "BLOCKED_UPSTREAM":
    case "NOT_RUN":
    case "INFRA_ERROR":
    case "TIMED_OUT":
      return false;
    default:
      return status satisfies never;
  }
}

/** "PASS" counts only with exitCode null or 0; "SKIPPED_BY_RULE" only with a non-blank skipReason;
 * the other 8 statuses never count, whatever the other fields say (spec §3.1.2). */
export function recordCountsAsPass(record: CheckRecord): boolean {
  switch (record.status) {
    case "PASS":
      return record.exitCode === null || record.exitCode === 0;
    case "SKIPPED_BY_RULE":
      return record.skipReason !== null && record.skipReason.trim().length > 0;
    default:
      return false;
  }
}

/** True only for "INFRA_ERROR" and "TIMED_OUT" (spec §3.1.3). */
export function isRetryableInfra(status: CheckStatus): boolean {
  switch (status) {
    case "PASS":
    case "SKIPPED_BY_RULE":
    case "FAIL_CODE":
    case "FAIL_POLICY":
    case "FAIL_MERGE_CONFLICT":
    case "FAIL_INTEGRATION":
    case "BLOCKED_UPSTREAM":
    case "NOT_RUN":
      return false;
    case "INFRA_ERROR":
    case "TIMED_OUT":
      return true;
    default:
      return status satisfies never;
  }
}

/** `!checkCountsAsPass(status)` (spec §3.1.4): everything that is not a pass blocks. */
export function isBlockingFailure(status: CheckStatus): boolean {
  return !checkCountsAsPass(status);
}

/** Validates one record's rules in the spec's order and returns the first failure's exact text
 * (spec §3.1.5); on success, a shallow copy with the trimmed gateId, the input untouched. */
export function makeCheckRecord(input: CheckRecord): CheckRecordResult {
  if (input.gateId.trim().length === 0) return { ok: false, error: "gateId: is blank" };
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0) {
    return { ok: false, error: `durationMs: ${String(input.durationMs)} is not a non-negative safe integer` };
  }
  if (input.exitCode !== null && !Number.isSafeInteger(input.exitCode)) {
    return { ok: false, error: `exitCode: ${String(input.exitCode)} is not a safe integer` };
  }
  if (input.status === "PASS" && input.exitCode !== null && input.exitCode !== 0) {
    return { ok: false, error: `exitCode: ${input.exitCode} is not 0 or null for status PASS` };
  }
  if (input.status === "SKIPPED_BY_RULE" && (input.skipReason === null || input.skipReason.trim().length === 0)) {
    return { ok: false, error: "skipReason: is blank or null for status SKIPPED_BY_RULE" };
  }
  if (input.artifactSha256 !== null && !/^[0-9a-f]{64}$/.test(input.artifactSha256)) {
    return { ok: false, error: "artifactSha256: is not 64 lower-case hex digits" };
  }
  return { ok: true, value: { ...input, gateId: input.gateId.trim() } };
}

/** Counts and pass/skip/failed totals over a record list (spec §3.1.6): `countsByStatus` keys follow
 * CHECK_STATUSES' order, `failed` is what is left of the total, and an empty list never passes. */
export function summarizeChecks(records: readonly CheckRecord[]): CheckSummary {
  const countsByStatus = Object.fromEntries(CHECK_STATUSES.map((s) => [s, 0])) as Record<CheckStatus, number>;
  let passed = 0;
  let skippedByRule = 0;
  let firstBlockingStatus: CheckStatus | null = null;
  for (const r of records) {
    countsByStatus[r.status] += 1;
    if (recordCountsAsPass(r)) {
      if (r.status === "PASS") passed += 1;
      else skippedByRule += 1;
    } else if (firstBlockingStatus === null) {
      firstBlockingStatus = r.status;
    }
  }
  const total = records.length;
  const failed = total - passed - skippedByRule;
  return {
    total,
    passed,
    skippedByRule,
    failed,
    allPassed: total > 0 && failed === 0,
    firstBlockingStatus,
    countsByStatus,
  };
}

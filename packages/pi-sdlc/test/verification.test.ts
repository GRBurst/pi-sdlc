// The rich verification contract (spec §2.3, §3.1, §4): the 10-status predicates, the fail-closed
// record builder and the summary, plus the invariants that must hold for every record and status
// (INV-1), over all statuses and a seeded generator with a bounded run count (INV-1, INV-4).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CHECK_SCOPES, CHECK_STATUSES } from "../src/core/types.ts";
import type { CheckRecord, CheckScope, CheckStatus } from "../src/core/types.ts";
import {
  checkCountsAsPass,
  isBlockingFailure,
  isRetryableInfra,
  makeCheckRecord,
  recordCountsAsPass,
  summarizeChecks,
} from "../src/core/verification.ts";

/** mulberry32: a small deterministic PRNG over a 32-bit seed (the one in test/text.test.ts). */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX64 = "0123456789abcdef".repeat(4); // exactly 64 lower-case hex digits

/** One record per status: the fields that matter for that status, plausible values elsewhere. */
function recordFor(status: CheckStatus, over: Partial<CheckRecord> = {}): CheckRecord {
  const base: CheckRecord = {
    gateId: "g1",
    scope: "slice_gate",
    status,
    exitCode: 0,
    durationMs: 100,
    command: "check",
    skipReason: status === "SKIPPED_BY_RULE" ? "rule says skip" : null,
    artifactSha256: null,
    failureSignature: null,
  };
  return { ...base, ...over };
}

describe("CT-1: the status and scope constants", () => {
  test("CHECK_STATUSES is the spec's 10-value list, in order", () => {
    assert.deepEqual(CHECK_STATUSES, [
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
    ]);
  });

  test("CHECK_SCOPES is the spec's 4-value list, in order", () => {
    assert.deepEqual(CHECK_SCOPES, ["slice_gate", "post_merge", "final_gate", "extra_gate"]);
  });
});

describe("AC-2: the status predicates, for each of the 10 statuses", () => {
  const PASSING = new Set<CheckStatus>(["PASS", "SKIPPED_BY_RULE"]);
  const RETRYABLE = new Set<CheckStatus>(["INFRA_ERROR", "TIMED_OUT"]);

  test("checkCountsAsPass is true for exactly PASS and SKIPPED_BY_RULE", () => {
    for (const s of CHECK_STATUSES) {
      assert.equal(checkCountsAsPass(s), PASSING.has(s), s);
    }
  });

  test("isRetryableInfra is true for exactly INFRA_ERROR and TIMED_OUT", () => {
    for (const s of CHECK_STATUSES) {
      assert.equal(isRetryableInfra(s), RETRYABLE.has(s), s);
    }
  });

  test("isBlockingFailure is !checkCountsAsPass for every status", () => {
    for (const s of CHECK_STATUSES) {
      assert.equal(isBlockingFailure(s), !checkCountsAsPass(s), s);
    }
  });
});

describe("AC-3: recordCountsAsPass reads the record's own fields", () => {
  test("PASS counts only with exitCode null or 0", () => {
    assert.equal(recordCountsAsPass(recordFor("PASS", { exitCode: null })), true);
    assert.equal(recordCountsAsPass(recordFor("PASS", { exitCode: 0 })), true);
    assert.equal(recordCountsAsPass(recordFor("PASS", { exitCode: 1 })), false);
    assert.equal(recordCountsAsPass(recordFor("PASS", { exitCode: -1 })), false);
  });

  test("SKIPPED_BY_RULE counts only with a non-blank skipReason", () => {
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: "rule says no" })), true);
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: " x " })), true);
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: null })), false);
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: "" })), false);
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: "   " })), false);
    assert.equal(recordCountsAsPass(recordFor("SKIPPED_BY_RULE", { skipReason: "\t\n " })), false);
  });

  test("the other 8 statuses never count, whatever the other fields say", () => {
    for (const s of CHECK_STATUSES) {
      if (s === "PASS" || s === "SKIPPED_BY_RULE") continue;
      const generous: CheckRecord = recordFor(s, { exitCode: 0, skipReason: "looks skipped", artifactSha256: HEX64 });
      assert.equal(recordCountsAsPass(generous), false, s);
    }
  });
});

describe("AC-4: makeCheckRecord fails closed, in the spec's rule order", () => {
  test("a blank gateId is `gateId: is blank`", () => {
    assert.deepEqual(makeCheckRecord(recordFor("NOT_RUN", { gateId: "" })), { ok: false, error: "gateId: is blank" });
    assert.deepEqual(makeCheckRecord(recordFor("NOT_RUN", { gateId: "   " })), { ok: false, error: "gateId: is blank" });
    assert.deepEqual(makeCheckRecord(recordFor("NOT_RUN", { gateId: "\t" })), { ok: false, error: "gateId: is blank" });
  });

  test("durationMs must be a non-negative safe integer, else the value is named", () => {
    for (const bad of [-1, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(
        makeCheckRecord(recordFor("NOT_RUN", { durationMs: bad })),
        { ok: false, error: `durationMs: ${String(bad)} is not a non-negative safe integer` },
        String(bad),
      );
    }
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { durationMs: 0 })).ok, true);
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { durationMs: 1 })).ok, true);
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { durationMs: Number.MAX_SAFE_INTEGER })).ok, true);
  });

  test("exitCode must be null or a safe integer, else the value is named", () => {
    for (const bad of [1.5, Number.MAX_VALUE, Number.NaN]) {
      assert.deepEqual(
        makeCheckRecord(recordFor("NOT_RUN", { exitCode: bad })),
        { ok: false, error: `exitCode: ${String(bad)} is not a safe integer` },
        String(bad),
      );
    }
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { exitCode: null })).ok, true);
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { exitCode: -1 })).ok, true, "a failure code is still an integer");
  });

  test("PASS with a non-zero exitCode is `exitCode: <v> is not 0 or null for status PASS`", () => {
    assert.deepEqual(
      makeCheckRecord(recordFor("PASS", { exitCode: 1 })),
      { ok: false, error: "exitCode: 1 is not 0 or null for status PASS" },
    );
    assert.deepEqual(
      makeCheckRecord(recordFor("PASS", { exitCode: -1 })),
      { ok: false, error: "exitCode: -1 is not 0 or null for status PASS" },
    );
    assert.equal(makeCheckRecord(recordFor("PASS", { exitCode: 0 })).ok, true);
    assert.equal(makeCheckRecord(recordFor("PASS", { exitCode: null })).ok, true);
  });

  test("SKIPPED_BY_RULE with a null or blank skipReason is rejected", () => {
    assert.deepEqual(
      makeCheckRecord(recordFor("SKIPPED_BY_RULE", { skipReason: null })),
      { ok: false, error: "skipReason: is blank or null for status SKIPPED_BY_RULE" },
    );
    assert.deepEqual(
      makeCheckRecord(recordFor("SKIPPED_BY_RULE", { skipReason: "  " })),
      { ok: false, error: "skipReason: is blank or null for status SKIPPED_BY_RULE" },
    );
    assert.equal(makeCheckRecord(recordFor("SKIPPED_BY_RULE", { skipReason: "rule" })).ok, true);
  });

  test("artifactSha256 must be null or 64 lower-case hex digits", () => {
    const bad = [HEX64.toUpperCase(), "a".repeat(63), "z".repeat(64), `${HEX64}a`, "0123456789abcdef".repeat(3) + "g" + "0".repeat(13)];
    for (const sha of bad) {
      assert.deepEqual(
        makeCheckRecord(recordFor("NOT_RUN", { artifactSha256: sha })),
        { ok: false, error: "artifactSha256: is not 64 lower-case hex digits" },
        sha,
      );
    }
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { artifactSha256: null })).ok, true);
    assert.equal(makeCheckRecord(recordFor("NOT_RUN", { artifactSha256: HEX64 })).ok, true);
  });

  test("the first failing rule wins", () => {
    // Blank gateId and a bad durationMs: the gateId error comes first.
    assert.deepEqual(
      makeCheckRecord(recordFor("NOT_RUN", { gateId: "", durationMs: -1, exitCode: 1.5, artifactSha256: "nope" })),
      { ok: false, error: "gateId: is blank" },
    );
    // A bad durationMs beats a bad exitCode.
    assert.deepEqual(
      makeCheckRecord(recordFor("NOT_RUN", { durationMs: 1.5, exitCode: 1.5 })),
      { ok: false, error: "durationMs: 1.5 is not a non-negative safe integer" },
    );
    // The exitCode shape beats the status rule.
    assert.deepEqual(
      makeCheckRecord(recordFor("PASS", { exitCode: 1.5 })),
      { ok: false, error: "exitCode: 1.5 is not a safe integer" },
    );
    // The status rules beat the artifact rule.
    assert.deepEqual(
      makeCheckRecord(recordFor("PASS", { exitCode: 1, artifactSha256: "nope" })),
      { ok: false, error: "exitCode: 1 is not 0 or null for status PASS" },
    );
  });
});

describe("AC-5: an accepted record is a trimmed shallow copy", () => {
  test("value is a new object equal to the input with a trimmed gateId; the input is untouched", () => {
    const input: CheckRecord = recordFor("PASS", { gateId: "  gate-1  ", exitCode: 0, artifactSha256: HEX64 });
    const frozen = { ...input };
    const res = makeCheckRecord(input);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.notEqual(res.value, input);
    assert.deepEqual(res.value, { ...frozen, gateId: "gate-1" });
    assert.deepEqual(input, frozen, "the input is not mutated");
  });

  test("a null and a 64-hex artifactSha256 are both accepted", () => {
    for (const sha of [null, HEX64]) {
      const res = makeCheckRecord(recordFor("NOT_RUN", { artifactSha256: sha }));
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.value.artifactSha256, sha);
    }
  });
});

describe("AC-6: summarizeChecks", () => {
  test("an empty list: total 0, allPassed false, firstBlockingStatus null, every count 0", () => {
    const s = summarizeChecks([]);
    assert.equal(s.total, 0);
    assert.equal(s.passed, 0);
    assert.equal(s.skippedByRule, 0);
    assert.equal(s.failed, 0);
    assert.equal(s.allPassed, false);
    assert.equal(s.firstBlockingStatus, null);
    assert.deepEqual(s.countsByStatus, Object.fromEntries(CHECK_STATUSES.map((k) => [k, 0])));
  });

  test("countsByStatus has a key per status, in CHECK_STATUSES order, counting every record", () => {
    const rs = [
      recordFor("PASS"),
      recordFor("FAIL_CODE"),
      recordFor("FAIL_CODE"),
      recordFor("INFRA_ERROR"),
      recordFor("SKIPPED_BY_RULE", { skipReason: "rule" }),
    ];
    const s = summarizeChecks(rs);
    assert.deepEqual(Object.keys(s.countsByStatus), [...CHECK_STATUSES]);
    assert.equal(s.countsByStatus.PASS, 1);
    assert.equal(s.countsByStatus.FAIL_CODE, 2);
    assert.equal(s.countsByStatus.INFRA_ERROR, 1);
    assert.equal(s.countsByStatus.SKIPPED_BY_RULE, 1);
    assert.equal(s.countsByStatus.NOT_RUN, 0);
    assert.equal(s.total, 5);
  });

  test("passed, skippedByRule and failed split the total; a bare PASS with exitCode 1 counts as failed", () => {
    const rs = [
      recordFor("PASS", { exitCode: 0 }),
      recordFor("PASS", { exitCode: null }),
      recordFor("PASS", { exitCode: 1 }), // blocking, not passed
      recordFor("SKIPPED_BY_RULE", { skipReason: "rule" }),
      recordFor("SKIPPED_BY_RULE", { skipReason: null }), // blocking, not skipped
      recordFor("TIMED_OUT"),
    ];
    const s = summarizeChecks(rs);
    assert.equal(s.total, 6);
    assert.equal(s.passed, 2);
    assert.equal(s.skippedByRule, 1);
    assert.equal(s.failed, 3);
    assert.equal(s.allPassed, false);
    assert.equal(s.firstBlockingStatus, "PASS"); // the PASS with exitCode 1 is first in input order
  });

  test("allPassed needs a non-empty list with no failed record", () => {
    const good = [recordFor("PASS"), recordFor("SKIPPED_BY_RULE", { skipReason: "rule" })];
    assert.equal(summarizeChecks(good).allPassed, true);
    assert.equal(summarizeChecks([...good, recordFor("NOT_RUN")]).allPassed, false);
  });

  test("firstBlockingStatus is the first non-passing record's status, else null", () => {
    const rs = [recordFor("PASS"), recordFor("FAIL_MERGE_CONFLICT"), recordFor("BLOCKED_UPSTREAM")];
    assert.equal(summarizeChecks(rs).firstBlockingStatus, "FAIL_MERGE_CONFLICT");
    assert.equal(summarizeChecks([recordFor("SKIPPED_BY_RULE", { skipReason: "rule" })]).firstBlockingStatus, null);
  });

  test("a raw SKIPPED_BY_RULE with skipReason null: allPassed false, failed 1, firstBlockingStatus SKIPPED_BY_RULE", () => {
    const s = summarizeChecks([recordFor("SKIPPED_BY_RULE", { skipReason: null })]);
    assert.equal(s.allPassed, false);
    assert.equal(s.failed, 1);
    assert.equal(s.firstBlockingStatus, "SKIPPED_BY_RULE");
  });
});

describe("NEG-6: nothing but a real PASS or a real skip ever counts as passing", () => {
  test("the eight never-passing statuses never pass, and an empty list is never allPassed", () => {
    const never: CheckStatus[] = ["NOT_RUN", "INFRA_ERROR", "TIMED_OUT", "BLOCKED_UPSTREAM", "FAIL_CODE", "FAIL_POLICY", "FAIL_MERGE_CONFLICT", "FAIL_INTEGRATION"];
    for (const s of never) {
      const r = recordFor(s, { exitCode: 0, skipReason: "looks like a reason", durationMs: 1 });
      assert.equal(recordCountsAsPass(r), false, s);
      assert.equal(summarizeChecks([r]).allPassed, false, s);
      assert.equal(summarizeChecks([r]).failed, 1, s);
      assert.equal(summarizeChecks([r]).firstBlockingStatus, s, s);
    }
    assert.equal(summarizeChecks([]).allPassed, false);
  });
});

describe("INV-1: the laws hold for every status and for generated records", () => {
  test("every status obeys both implication laws", () => {
    for (const s of CHECK_STATUSES) {
      // isRetryableInfra(s) => isBlockingFailure(s)
      if (isRetryableInfra(s)) assert.equal(isBlockingFailure(s), true, s);
      // recordCountsAsPass implies checkCountsAsPass, for a record of every shape of that status
      for (const exitCode of [null, 0, 1, -1, 1.5]) {
        for (const skipReason of [null, "", "rule"]) {
          const r = recordFor(s, { exitCode, skipReason });
          if (recordCountsAsPass(r)) assert.equal(checkCountsAsPass(s), true, s);
        }
      }
    }
  });

  test("over 400 generated records: the summary identity, the allPassed law and the record law hold", () => {
    const rand = prng(0xc0ffee);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
    const statuses = CHECK_STATUSES;
    const scopes = CHECK_SCOPES;
    const gen = (): CheckRecord => ({
      gateId: pick(["", "  ", "g1", " gate "]),
      scope: pick(scopes) as CheckScope,
      status: pick(statuses),
      exitCode: pick([null, 0, 1, -1, 1.5, Number.MAX_VALUE] as const),
      durationMs: pick([0, 1, -1, 1.5, 2 ** 53] as const),
      command: pick([null, "check"]),
      skipReason: pick([null, "", "  ", "rule"]),
      artifactSha256: pick([null, HEX64, HEX64.toUpperCase(), "a".repeat(63)]),
      failureSignature: pick([null, "sig"]),
    });

    for (let i = 0; i < 400; i++) {
      const rs = Array.from({ length: Math.floor(rand() * 5) }, gen);
      const s = summarizeChecks(rs);
      // passed + skippedByRule + failed = total = rs.length, and the counts sum to the total
      assert.equal(s.passed + s.skippedByRule + s.failed, s.total, `run ${i}`);
      assert.equal(s.total, rs.length, `run ${i}`);
      const countSum = CHECK_STATUSES.reduce((n, k) => n + s.countsByStatus[k], 0);
      assert.equal(countSum, rs.length, `run ${i}`);
      // allPassed <=> non-empty and every record counts
      assert.equal(s.allPassed, rs.length > 0 && rs.every(recordCountsAsPass), `run ${i}`);
      // every accepted record agrees with its status predicate
      for (const r of rs) {
        const made = makeCheckRecord(r);
        if (made.ok) assert.equal(recordCountsAsPass(made.value), checkCountsAsPass(made.value.status), `run ${i}`);
      }
    }
  });
});

describe("INV-4: the module is pure", () => {
  test("no function mutates its arguments, and equal inputs give deep-equal outputs", () => {
    const rand = prng(0xbeef);
    const gen = (): CheckRecord => ({
      gateId: "g1",
      scope: "slice_gate",
      status: CHECK_STATUSES[Math.floor(rand() * CHECK_STATUSES.length)] as CheckStatus,
      exitCode: rand() < 0.5 ? null : 0,
      durationMs: 10,
      command: null,
      skipReason: null,
      artifactSha256: null,
      failureSignature: null,
    });
    for (let i = 0; i < 50; i++) {
      const r = gen();
      const before = JSON.stringify(r);
      const list = [r, gen()];
      const listBefore = JSON.stringify(list);
      checkCountsAsPass(r.status);
      recordCountsAsPass(r);
      isRetryableInfra(r.status);
      isBlockingFailure(r.status);
      makeCheckRecord(r);
      summarizeChecks(list);
      assert.equal(JSON.stringify(r), before, `run ${i}: the record is untouched`);
      assert.equal(JSON.stringify(list), listBefore, `run ${i}: the list is untouched`);
      // repeated calls with equal inputs give deep-equal outputs
      assert.deepEqual(summarizeChecks(list), summarizeChecks(list), `run ${i}`);
      assert.deepEqual(makeCheckRecord(r), makeCheckRecord(r), `run ${i}`);
    }
  });
});
// Hashing, sampling, failure signatures and review gates (spec §5.2, §5.4, §11, §14.1).
// Vectors: FNV-1a 32 from the published test vectors; fmix32 values 1 and 0xffffffff are murmur3's
// published vectors for the empty key (murmur3_32("", seed) = fmix32(seed)); the other literals
// were computed with an independent BigInt/Buffer implementation of the spec's formulas.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fmix32, fnv1a32, sampled } from "../src/core/audit.ts";
import { activeGates, blockingFindings, gateFailure, gateLabel, otherMajors, reviewBlocks } from "../src/core/gates.ts";
import { checkTail, isTrigger, norm, sig } from "../src/core/signature.ts";
import { FAILURE_KINDS, GATE_STEPS, TIERS } from "../src/core/types.ts";
import type { FailureKind, Finding, ReviewGate, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const SEEDS = ["00000000", "deadbeef", "0badc0de", "12345678", "ffffffff"];
const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i + 1}`);
const count = (xs: string[], pred: (id: string) => boolean): number => xs.filter(pred).length;

describe("fnv1a32", () => {
  test("published vectors", () => {
    assert.equal(fnv1a32(""), 0x811c9dc5);
    assert.equal(fnv1a32("a"), 0xe40c292c);
    assert.equal(fnv1a32("foobar"), 0xbf9cf968);
  });
  test("hashes UTF-8 bytes, astral code points included", () => {
    assert.equal(fnv1a32("héllo"), 0x4aa48540);
    assert.equal(fnv1a32("日本語😀"), 0xafead2f6);
  });
  test("a lone surrogate hashes as U+FFFD, like a TextEncoder", () => {
    assert.equal(fnv1a32("\ud800"), fnv1a32("\ufffd"));
    assert.equal(fnv1a32("a\udc00b"), fnv1a32("a\ufffdb"));
  });
  test("is unsigned 32-bit", () => {
    for (const s of ["", "a", "foobar", "x".repeat(1000)]) {
      const h = fnv1a32(s);
      assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff);
    }
  });
});

describe("fmix32", () => {
  test("murmur3 reference values", () => {
    assert.equal(fmix32(0), 0);
    assert.equal(fmix32(1), 0x514e28b7);
    assert.equal(fmix32(0xffffffff), 0x81f16f39);
  });
  test("computed values", () => {
    assert.equal(fmix32(2), 0x30f4c306);
    assert.equal(fmix32(0x12345678), 0xe37cd1bc);
    assert.equal(fmix32(0xdeadbeef), 0x0de5c6a9);
  });
});

describe("sampled", () => {
  test("rate boundary is exact: the hash of the key decides", () => {
    // fmix32(fnv1a32("00000000\0s1\0audit")) = 0x92be1492 = 2461930642
    const h = 2461930642;
    assert.equal(sampled("00000000", "s1", "audit", h / 2 ** 32), false);
    assert.equal(sampled("00000000", "s1", "audit", (h + 1) / 2 ** 32), true);
    // fmix32(fnv1a32("deadbeef\0s2\0audit2")) = 0x61d434f0 = 1641297136
    assert.equal(sampled("deadbeef", "s2", "audit2", 1641297136 / 2 ** 32), false);
    assert.equal(sampled("deadbeef", "s2", "audit2", 1641297137 / 2 ** 32), true);
  });
  test("key parts are separated by NUL: shifting a character between them changes the key", () => {
    const rates = [0.1, 0.3, 0.5, 0.7, 0.9];
    const same = (a: [string, string, string], b: [string, string, string]) =>
      rates.every((r) => sampled(...a, r) === sampled(...b, r));
    assert.equal(same(["ab", "c", "audit"], ["a", "bc", "audit"]), false);
  });
  test("deterministic", () => {
    for (const id of ids(200)) assert.equal(sampled("deadbeef", id, "audit", 0.4), sampled("deadbeef", id, "audit", 0.4));
  });
  test("monotone in the rate", () => {
    const rates = [0, 0.01, 0.125, 0.25, 0.5, 0.75, 0.99, 1];
    for (const seed of SEEDS) {
      for (const id of ids(500)) {
        const flags = rates.map((r) => sampled(seed, id, "audit", r));
        for (let i = 1; i < flags.length; i++) assert.ok(!flags[i - 1] || flags[i], `${seed} ${id} rate ${rates[i]}`);
      }
    }
  });
  test("rate 0 never, rate 1 always", () => {
    for (const seed of SEEDS) {
      assert.equal(count(ids(2000), (id) => sampled(seed, id, "audit", 0)), 0);
      assert.equal(count(ids(2000), (id) => sampled(seed, id, "audit", 1)), 2000);
    }
  });
  test("0.125 samples 1150..1350 of 10000 ids, for each fixed seed", () => {
    for (const seed of SEEDS) {
      const n = count(ids(10000), (id) => sampled(seed, id, "audit", 0.125));
      assert.ok(n >= 1150 && n <= 1350, `${seed}: ${n}`);
    }
  });
  test("gates sample independently: audit and audit2 at 0.5 are both sampled for 2300..2700 ids", () => {
    for (const seed of SEEDS) {
      const n = count(ids(10000), (id) => sampled(seed, id, "audit", 0.5) && sampled(seed, id, "audit2", 0.5));
      assert.ok(n >= 2300 && n <= 2700, `${seed}: ${n}`);
    }
  });
});

describe("activeGates", () => {
  const gate = (name: string, when: ReviewGate["when"], sample: number): ReviewGate => ({
    name, step: "audit", role: "audit", when, sample,
  });
  const names = (gs: ReviewGate[]): string[] => gs.map((g) => g.name);

  test("when: first_attempt only at attempt 0, every_attempt always; list order kept", () => {
    const gs = [gate("z", "every_attempt", 1), gate("a", "first_attempt", 1), gate("m", "every_attempt", 1)];
    assert.deepEqual(names(activeGates(gs, 0, "deadbeef", "s1")), ["z", "a", "m"]);
    assert.deepEqual(names(activeGates(gs, 1, "deadbeef", "s1")), ["z", "m"]);
    assert.deepEqual(names(activeGates(gs, 5, "deadbeef", "s1")), ["z", "m"]);
  });
  test("sample 0 never, sample 1 always", () => {
    const gs = [gate("never", "every_attempt", 0), gate("always", "every_attempt", 1)];
    for (const id of ids(300)) assert.deepEqual(names(activeGates(gs, 0, "deadbeef", id)), ["always"]);
  });
  test("a fractional sample follows sampled(seed, slice, name, sample), per gate name", () => {
    const gs = [gate("audit", "every_attempt", 0.5), gate("audit2", "every_attempt", 0.5)];
    for (const id of ids(300)) {
      const want = gs.filter((g) => sampled("12345678", id, g.name, g.sample)).map((g) => g.name);
      assert.deepEqual(names(activeGates(gs, 2, "12345678", id)), want);
    }
  });
  test("a gate that is not due at this attempt is not active however it samples", () => {
    const gs = [gate("late", "first_attempt", 0.999999)];
    assert.equal(count(ids(500), (id) => activeGates(gs, 1, "deadbeef", id).length > 0), 0);
  });
  test("no gates, no active gates; the input list is not changed", () => {
    assert.deepEqual(activeGates([], 0, "deadbeef", "s1"), []);
    const gs = [gate("a", "first_attempt", 1)];
    activeGates(gs, 1, "deadbeef", "s1");
    assert.equal(gs.length, 1);
  });
  test("the default lists are revision 4's: low pre at a = 0, final, sampled audit; standard/critical pre, final", () => {
    const { reviews } = defaultConfig().workflows.hybrid;
    for (const id of ids(200)) {
      const audit = sampled("deadbeef", id, "audit", 0.125);
      assert.deepEqual(names(activeGates(reviews.low, 0, "deadbeef", id)), ["pre_review", "final_review", ...(audit ? ["audit"] : [])]);
      assert.deepEqual(names(activeGates(reviews.low, 3, "deadbeef", id)), ["final_review", ...(audit ? ["audit"] : [])]);
      for (const t of ["standard", "critical"] as Tier[]) {
        assert.deepEqual(names(activeGates(reviews[t], 0, "deadbeef", id)), ["pre_review", "final_review"]);
        assert.deepEqual(names(activeGates(reviews[t], 1, "deadbeef", id)), ["final_review"]);
      }
    }
    // the audit is sampled at about 0.125 over the default list, not always or never
    const n = count(ids(10000), (id) => names(activeGates(reviews.low, 1, "deadbeef", id)).includes("audit"));
    assert.ok(n >= 1150 && n <= 1350, String(n));
    assert.deepEqual(TIERS.map((t) => reviews[t].length), [3, 2, 2]);
  });
});

describe("gate failures and labels", () => {
  const f = (severity: Finding["severity"], message: string): Finding => ({ severity, file: "x.ts", message });

  test("kind is <step>_blocked, a failure kind for every gate step", () => {
    for (const step of GATE_STEPS) {
      const k = gateFailure({ name: "g", step, role: "audit", when: "every_attempt", sample: 1 }, []).kind;
      assert.equal(k, `${step}_blocked`);
      assert.ok((FAILURE_KINDS as readonly string[]).includes(k));
    }
  });
  test("detail is <name>: the messages sorted by code unit, one per line", () => {
    const g: ReviewGate = { name: "final2", step: "final_review", role: "x", when: "every_attempt", sample: 1 };
    const out = gateFailure(g, [f("blocker", "b second"), f("blocker", "Zeta"), f("major", "a first")]);
    assert.deepEqual(out, { kind: "final_review_blocked", detail: "final2: Zeta\na first\nb second" });
  });
  test("the order of the findings does not change the detail, nor its signature", () => {
    const g: ReviewGate = { name: "audit", step: "audit", role: "audit", when: "every_attempt", sample: 1 };
    const a = gateFailure(g, [f("blocker", "one"), f("blocker", "two")]);
    const b = gateFailure(g, [f("blocker", "two"), f("blocker", "one")]);
    assert.deepEqual(a, b);
    assert.equal(sig(a.kind, a.detail), sig(b.kind, b.detail));
  });
  test("line numbers in the messages cannot reorder them: equal signature when only they change", () => {
    const g: ReviewGate = { name: "final_review", step: "final_review", role: "x", when: "every_attempt", sample: 1 };
    const a = gateFailure(g, [f("blocker", "p.ts:9 unchecked null"), f("blocker", "p.ts:10 missing await")]);
    const b = gateFailure(g, [f("blocker", "p.ts:12 unchecked null"), f("blocker", "p.ts:8 missing await")]);
    assert.equal(sig(a.kind, a.detail), sig(b.kind, b.detail));
  });
  test("messages equal after norm keep a total order: raw text breaks the tie", () => {
    const g: ReviewGate = { name: "audit", step: "audit", role: "audit", when: "every_attempt", sample: 1 };
    const out = gateFailure(g, [f("blocker", "x:20"), f("blocker", "x:3"), f("blocker", "x:100")]);
    assert.equal(out.detail, "audit: x:100\nx:20\nx:3");
  });
  test("two gates of one step have different details, so different signatures", () => {
    const mk = (name: string): ReviewGate => ({ name, step: "final_review", role: "x", when: "every_attempt", sample: 1 });
    const fs = [f("blocker", "same message")];
    const a = gateFailure(mk("final_review"), fs);
    const b = gateFailure(mk("final2"), fs);
    assert.notEqual(sig(a.kind, a.detail), sig(b.kind, b.detail));
  });
  test("a review blocks iff its verdict is fail or a finding is a blocker", () => {
    assert.equal(reviewBlocks({ verdict: "pass", findings: [] }), false);
    assert.equal(reviewBlocks({ verdict: "pass", findings: [f("major", "m"), f("minor", "n")] }), false);
    assert.equal(reviewBlocks({ verdict: "pass", findings: [f("blocker", "b")] }), true);
    assert.equal(reviewBlocks({ verdict: "fail", findings: [] }), true);
    assert.equal(reviewBlocks({ verdict: "fail", findings: [f("minor", "n")] }), true);
  });
  test("blocking findings: the blockers of blocking chunks; a failing chunk without a blocker gives all its findings", () => {
    const out = blockingFindings([
      { verdict: "pass", findings: [f("major", "ignored: passing chunk")] },
      { verdict: "pass", findings: [f("blocker", "b1"), f("minor", "dropped")] },
      { verdict: "fail", findings: [f("blocker", "b2"), f("major", "dropped too")] },
      { verdict: "fail", findings: [f("major", "m3")] },
    ]);
    assert.deepEqual(out.map((x) => x.message), ["b1", "b2", "m3"]);
    assert.deepEqual(blockingFindings([{ verdict: "pass", findings: [f("major", "m")] }]), []);
  });
  test("other majors: those of every chunk, passing ones too, in order, without the ones that blocked", () => {
    const out = otherMajors([
      { verdict: "pass", findings: [f("major", "m1: passing chunk"), f("minor", "dropped")] },
      { verdict: "fail", findings: [f("blocker", "b2"), f("major", "m2")] },
      { verdict: "fail", findings: [f("major", "blocked: no blocker beside it")] },
      { verdict: "pass", findings: [f("major", "m2")] },
    ]);
    assert.deepEqual(out.map((x) => x.message), ["m1: passing chunk", "m2", "m2"]);
  });
  test("label is <name>:<slice>:<attempt>:<chunk>", () => {
    const g: ReviewGate = { name: "final2", step: "final_review", role: "x", when: "every_attempt", sample: 1 };
    assert.equal(gateLabel(g, "s-parse", 2, 3), "final2:s-parse:2:3");
    assert.equal(gateLabel({ ...g, name: "pre_review" }, "a1", 0, 1), "pre_review:a1:0:1");
  });
});

describe("norm and sig", () => {
  test("strips ANSI escapes: colours, cursor moves, OSC titles", () => {
    assert.equal(norm("\u001b[31mFAIL\u001b[0m ok"), "FAIL ok");
    assert.equal(norm("a\u001b[2K\u001b[1Gb"), "ab");
    assert.equal(norm("\u001b]0;title\u0007text"), "text");
    assert.equal(norm("\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\"), "link");
  });
  test("an unterminated OSC strips only ESC ] and keeps the text after it", () => {
    assert.equal(norm("\u001b]0;cut title then text"), "#;cut title then text");
    assert.equal(norm("a\u001b]8;;http://x"), "a#;;http://x");
  });
  test("maps digit runs to #, collapses whitespace and trims", () => {
    assert.equal(norm("at x.ts:12:345 took 1.5s"), "at x.ts:#:# took #.#s");
    assert.equal(norm("  a \t\n\n  b\r\n c  "), "a b c");
    assert.equal(norm(""), "");
  });
  test("sig is kind:8 lowercase hex of fnv1a32(norm(detail))", () => {
    const s = sig("check_failed", "boom 12");
    assert.match(s, /^check_failed:[0-9a-f]{8}$/);
    const hex = fnv1a32("boom #").toString(16).padStart(8, "0");
    assert.equal(s, `check_failed:${hex}`);
    // zero-padded: find a detail whose hash has a leading zero nibble
    const small = Array.from({ length: 2000 }, (_, i) => `d${i.toString(2).replace(/0/g, "a").replace(/1/g, "b")}`)
      .find((d) => fnv1a32(norm(d)) < 0x10000000);
    assert.ok(small, "fixture: a detail hashing below 0x10000000");
    assert.match(sig("check_failed", small), /^check_failed:0[0-9a-f]{7}$/);
  });
  test("equal across timings and line numbers, colours and spacing", () => {
    const a = "\u001b[31m✗ parses a list (12ms)\u001b[0m\n  at src/p.ts:41:7\n";
    const b = "✗ parses a list (340ms)\n    at src/p.ts:97:13";
    assert.equal(sig("check_failed", a), sig("check_failed", b));
  });
  test("different for different failing tests, kinds and empty vs non-empty", () => {
    const x = sig("check_failed", "✗ parses a list (12ms)");
    assert.notEqual(x, sig("check_failed", "✗ parses a map (12ms)"));
    assert.notEqual(x, sig("regression", "✗ parses a list (12ms)"));
    assert.notEqual(sig("check_failed", ""), sig("check_failed", "x"));
  });
});

describe("checkTail", () => {
  test("keeps short output whole; keeps the last 8 KiB of long output", () => {
    assert.equal(checkTail("short"), "short");
    const long = "a".repeat(10000) + "END";
    const t = checkTail(long);
    assert.equal(t.length, 8192);
    assert.ok(t.endsWith("aEND"));
  });
  test("counts UTF-8 bytes and never splits a code point", () => {
    const t = checkTail("😀".repeat(3000), 10); // 4 bytes each: two fit
    assert.equal(t, "😀😀");
    assert.equal(checkTail("é".repeat(10), 5), "éé");
    assert.equal(checkTail("abc", 0), "");
  });
});

describe("isTrigger", () => {
  const f = (kind: FailureKind, detail: string) => ({ kind, sig: sig(kind, detail) });

  test("regression and tool_claim trigger at once, also at attempt 0", () => {
    assert.equal(isTrigger(f("regression", "x")), true);
    assert.equal(isTrigger(f("tool_claim", "x"), f("check_failed", "y")), true);
  });
  test("every other kind needs a previous failure with the same signature", () => {
    const others = FAILURE_KINDS.filter((k) => k !== "regression" && k !== "tool_claim");
    for (const k of others) {
      assert.equal(isTrigger(f(k, "x")), false, `${k} at a = 0`);
      assert.equal(isTrigger(f(k, "x 1"), f(k, "x 2")), true, `${k} repeated`);
      assert.equal(isTrigger(f(k, "x"), f(k, "y")), false, `${k} changed detail`);
      assert.equal(isTrigger(f(k, "x"), f("regression", "x")), false, `${k} after another kind`);
    }
  });
  test("test_tamper has a signature of its own kind and is no trigger at a = 0 (§5.2)", () => {
    assert.ok(sig("test_tamper", "test tamper: test/a.ts:3: removed_assertion").startsWith("test_tamper:"));
    assert.notEqual(sig("test_tamper", "x"), sig("check_failed", "x"));
    assert.equal(isTrigger(f("test_tamper", "x")), false);
    assert.equal(isTrigger(f("test_tamper", "x"), f("regression", "x")), false);
    assert.equal(isTrigger(f("test_tamper", "x"), f("test_tamper", "x")), true);
  });
  test("the same detail under another kind is not a repeat", () => {
    assert.equal(isTrigger(f("check_failed", "x"), f("not_red", "x")), false);
  });
});

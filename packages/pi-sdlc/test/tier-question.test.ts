// tier-question (CT-1, CT-2, CT-3, INV-1): the pure keep/ask decision and the sdlc-confirm-tier
// checkpoint. The oracle in INV-1 and the truncation helper in the cap test are written from the
// contract text, independently of the implementation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { C1_CONTEXT_MAX } from "../src/core/brief.ts";
import type { ScoringConfig } from "../src/core/config.ts";
import { scoreTier } from "../src/core/scoring.ts";
import { decideTier, tierCheckpoint } from "../src/core/tier-question.ts";
import type { TierAsk } from "../src/core/tier-question.ts";
import { RISK_SIGNAL_KINDS, TIERS, tierRank } from "../src/core/types.ts";
import type { Level, RiskSignalKind, Tier, TierScore, Witness } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const DEFAULT: ScoringConfig = defaultConfig().workflows.hybrid.scoring;
const bytes = (s: string): number => new TextEncoder().encode(s).length;

type Levels = Record<RiskSignalKind, Level>;
const zero = (): Levels => Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, 0])) as Levels;
const lv = (o: Partial<Levels>): Levels => ({ ...zero(), ...o });

/** A TierScore over `levels` under `scoring`, as scoreOf would produce it. */
function mkScore(levels: Levels, witnesses: Witness[] = [], undecided: string | null = null, scoring: ScoringConfig = DEFAULT): TierScore {
  const r = scoreTier(levels, scoring);
  return { levels, witnesses, score: r.score, vetoes: r.vetoes, tier: undecided !== null ? "critical" : r.tier, undecided, unmeasured: [] };
}

const raise: TierAsk = { kind: "ask", recommended: "critical", previous: "standard", direction: "raise" };
const raiseFromLow: TierAsk = { kind: "ask", recommended: "critical", previous: "low", direction: "raise" };
const lower: TierAsk = { kind: "ask", recommended: "low", previous: "critical", direction: "lower" };

// --- CT-1: decideTier ---

test("CT-1: an approved C2 (previous critical, design not) keeps critical whatever the score", () => {
  // previous is critical while effectiveTier(designTier, floor) is not: only an approved C2 raises it.
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "low", floor: undefined, designTier: "low" }),
    { kind: "keep", tier: "critical" },
  );
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "low", floor: undefined, designTier: "standard" }),
    { kind: "keep", tier: "critical" },
  );
  // The floor keeps the effective design tier non-critical, and the scored tier would ask to lower: C2 wins.
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "low", floor: "standard", designTier: "low" }),
    { kind: "keep", tier: "critical" },
  );
  // Even a critical score is a keep here (same side anyway); the rule must not turn it into an ask.
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "critical", floor: "standard", designTier: "low" }),
    { kind: "keep", tier: "critical" },
  );
});

test("CT-1: ask when previous and the effective scored tier sit on opposite sides of the critical line", () => {
  assert.deepEqual(
    decideTier({ previous: "standard", scored: "critical", floor: undefined, designTier: "standard" }),
    { kind: "ask", recommended: "critical", previous: "standard", direction: "raise" },
  );
  assert.deepEqual(
    decideTier({ previous: "low", scored: "critical", floor: undefined, designTier: "low" }),
    { kind: "ask", recommended: "critical", previous: "low", direction: "raise" },
  );
  // A design that was itself critical may be lowered by the score (the C2 rule does not apply).
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "standard", floor: undefined, designTier: "critical" }),
    { kind: "ask", recommended: "standard", previous: "critical", direction: "lower" },
  );
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "low", floor: "low", designTier: "critical" }),
    { kind: "ask", recommended: "low", previous: "critical", direction: "lower" },
  );
});

test("CT-1: otherwise keep the higher of previous and the effective scored tier", () => {
  // Same side, scored higher than previous: keep the scored tier.
  assert.deepEqual(
    decideTier({ previous: "low", scored: "standard", floor: undefined, designTier: "low" }),
    { kind: "keep", tier: "standard" },
  );
  // Same side, previous higher: keep previous (never lower on a keep).
  assert.deepEqual(
    decideTier({ previous: "standard", scored: "low", floor: undefined, designTier: "standard" }),
    { kind: "keep", tier: "standard" },
  );
  // The floor lifts both: previous = S = standard, so a keep at standard.
  assert.deepEqual(
    decideTier({ previous: "standard", scored: "low", floor: "standard", designTier: "low" }),
    { kind: "keep", tier: "standard" },
  );
  // Equal criticals: keep critical.
  assert.deepEqual(
    decideTier({ previous: "critical", scored: "critical", floor: undefined, designTier: "critical" }),
    { kind: "keep", tier: "critical" },
  );
});

// --- INV-1: exhaustive enumeration against an oracle written from CT-1 ---

test("INV-1: every designTier x floor x scored x previous combination matches the oracle and the invariants", () => {
  const eff = (t: Tier, floor: Tier | undefined): Tier =>
    floor !== undefined && tierRank(floor) > tierRank(t) ? floor : t;
  const orac = (previous: Tier, scored: Tier, floor: Tier | undefined, designTier: Tier): ReturnType<typeof decideTier> => {
    const s = eff(scored, floor);
    if (previous === "critical" && eff(designTier, floor) !== "critical") {
      return { kind: "keep", tier: "critical" };
    }
    if ((previous === "critical") !== (s === "critical")) {
      return { kind: "ask", recommended: s, previous, direction: s === "critical" ? "raise" : "lower" };
    }
    return { kind: "keep", tier: tierRank(previous) >= tierRank(s) ? previous : s };
  };
  const floors: (Tier | undefined)[] = [undefined, ...TIERS];
  let n = 0;
  for (const designTier of TIERS) {
    for (const floor of floors) {
      for (const scored of TIERS) {
        const prevs: Tier[] = [...new Set<Tier>([eff(designTier, floor), "critical"])];
        for (const previous of prevs) {
          n += 1;
          const at = JSON.stringify({ previous, scored, floor, designTier });
          const got = decideTier({ previous, scored, floor, designTier });
          assert.deepEqual(got, orac(previous, scored, floor, designTier), at);
          if (got.kind === "keep") {
            assert.ok(tierRank(got.tier) >= tierRank(previous), at);
            if (floor !== undefined) assert.ok(tierRank(got.tier) >= tierRank(floor), at);
          } else {
            if (floor !== undefined) assert.ok(tierRank(got.recommended) >= tierRank(floor), at);
            assert.equal(got.direction, got.recommended === "critical" ? "raise" : "lower", at);
            // previous and recommended are on opposite sides of the standard/critical line.
            assert.notEqual(previous === "critical", got.recommended === "critical", at);
            // No ask while the C2 condition of CT-1 holds.
            assert.ok(!(previous === "critical" && eff(designTier, floor) !== "critical"), at);
          }
        }
      }
    }
  }
  // 3 designTiers x 4 floors x 3 scored x 1..2 prevs: 3 x (7 + 7 + 4) = 54 combinations.
  assert.equal(n, 54);
});

// --- CT-2 / CT-3: tierCheckpoint ---

test("CT-2: the checkpoint is sdlc-confirm-tier with no view and a prompt that frames the question", () => {
  const cp = tierCheckpoint(raise, mkScore(lv({ high_fan_in: 2, thin_or_missing_tests: 2 })), DEFAULT);
  assert.equal(cp.name, "sdlc-confirm-tier");
  assert.equal(cp.view, null);
  assert.ok(cp.prompt.startsWith("Recommended tier critical (raise from standard) because "));
  assert.ok(cp.prompt.endsWith(": accept?"));
});

test("CT-3: a raise cites the score, the critical threshold and the contributions in kind order", () => {
  // Defaults: high_fan_in level 2 = 3 points, thin_or_missing_tests level 2 = min(2, cap 2) = 2.
  const cp = tierCheckpoint(raise, mkScore(lv({ high_fan_in: 2, thin_or_missing_tests: 2 })), DEFAULT);
  assert.equal(
    cp.prompt,
    "Recommended tier critical (raise from standard) because the score 5 reaches the critical threshold 5 " +
      "(high_fan_in 2 (+3), thin_or_missing_tests 2 (+2)): accept?",
  );
});

test("CT-3: contributions list every kind with a level in RISK_SIGNAL_KINDS order, whatever the insertion order", () => {
  // Built in reverse kind order; the reason must still list high_fan_in, auth_security_trust, concurrency_unsafe_ffi.
  const levels = Object.fromEntries(
    [...RISK_SIGNAL_KINDS].reverse().map((k) => [k, 0]),
  ) as Levels;
  levels.concurrency_unsafe_ffi = 2;
  levels.auth_security_trust = 1;
  levels.high_fan_in = 1;
  const cp = tierCheckpoint(raise, mkScore(levels), DEFAULT);
  assert.ok(
    cp.prompt.includes(
      "the score 7 reaches the critical threshold 5 (high_fan_in 1 (+1), auth_security_trust 1 (+2), concurrency_unsafe_ffi 2 (+4))",
    ),
    cp.prompt,
  );
});

test("CT-3: a veto is named ahead of the score arithmetic", () => {
  // auth_security_trust and destructive_irreversible at level 2 veto; the reason names the vetoes only.
  const cp = tierCheckpoint(raise, mkScore(lv({ destructive_irreversible: 2, auth_security_trust: 2 })), DEFAULT);
  assert.ok(
    cp.prompt.includes("because a level-2 signal vetoes: auth_security_trust, destructive_irreversible: accept?"),
    cp.prompt,
  );
});

test("CT-3: what a command said cannot hide the rest of the prompt where it is shown as markdown", () => {
  const { prompt } = tierCheckpoint(raise, mkScore(zero(), [], "command scan: exited 1: <!-- x"), DEFAULT);
  assert.ok(!prompt.includes("<!--") && prompt.includes("exited 1: < !-- x"), prompt);
});

test("CT-3: an undecided score explains itself first, ahead of any veto", () => {
  const witnesses: Witness[] = [{ kind: "auth_security_trust", level: 2, path: "src/a.ts", rule: "surface", detail: "g" }];
  const score = mkScore(lv({ auth_security_trust: 2 }), witnesses, "git grep a.ts: exited by signal\nmore");
  const cp = tierCheckpoint(raise, score, DEFAULT);
  assert.ok(
    cp.prompt.includes("because the scoring could not decide: git grep a.ts: exited by signal more: accept?"),
    cp.prompt,
  );
});

test("CT-3: a lower says it is below the threshold with no veto, and `no signal` without levels", () => {
  const cp = tierCheckpoint(lower, mkScore(zero()), DEFAULT);
  assert.equal(
    cp.prompt,
    "Recommended tier low (lower from critical) because the score 0 is below the critical threshold 5 " +
      "with no veto (no signal): accept?",
  );
  // With one level-1 kind, the contribution is listed.
  const cp2 = tierCheckpoint(lower, mkScore(lv({ thin_or_missing_tests: 1 })), DEFAULT);
  assert.ok(
    cp2.prompt.includes(
      "the score 1 is below the critical threshold 5 with no veto (thin_or_missing_tests 1 (+1)): accept?",
    ),
    cp2.prompt,
  );
});

test("CT-2: the context lists one line per witness in score order, paths quoted and details one-lined", () => {
  const witnesses: Witness[] = [
    { kind: "high_fan_in", level: 2, path: "src/a.ts", rule: "fan_in", detail: "12 referencing files" },
    { kind: "thin_or_missing_tests", level: 1, path: "src/b c.ts", rule: "tests", detail: "no related test\nand a second line" },
  ];
  const cp = tierCheckpoint(raise, mkScore(lv({ high_fan_in: 2, thin_or_missing_tests: 1 }), witnesses), DEFAULT);
  assert.deepEqual(cp.context, [
    "- high_fan_in 2 at \"src/a.ts\": fan_in 12 referencing files",
    "- thin_or_missing_tests 1 at \"src/b c.ts\": tests no related test and a second line",
  ]);
});

test("F3, AC-16: a command's witness names the rule, the command and its detail, on one line; a failed command is the reason", () => {
  const witnesses: Witness[] = [{ kind: "auth_security_trust", level: 2, path: "src/a.ts", rule: "command", detail: "tokens: reads\na token" }];
  assert.deepEqual(tierCheckpoint(raise, mkScore(lv({ auth_security_trust: 2 }), witnesses), DEFAULT).context, ['- auth_security_trust 2 at "src/a.ts": command tokens: reads a token']);
  const cp = tierCheckpoint(raise, mkScore(zero(), [], "command tokens: exited 2"), DEFAULT);
  assert.ok(cp.prompt.includes("because the scoring could not decide: command tokens: exited 2: accept?"), cp.prompt);
});

test("CT-2: with no witnesses the context is the single line `no witnesses`", () => {
  assert.deepEqual(tierCheckpoint(lower, mkScore(zero()), DEFAULT).context, ["no witnesses"]);
});

test("CT-2: a context over the cap closes with the score-evidence truncation line", () => {
  const witnesses: Witness[] = Array.from({ length: 120 }, (_, i) => ({
    kind: "public_or_wire_contract" as const,
    level: 1 as const,
    path: `src/very/long/path/number-${i}/module.ts`,
    rule: "surface" as const,
    detail: "a glob from the surfaces manifest",
  }));
  const cp = tierCheckpoint(raise, mkScore(lv({ public_or_wire_contract: 1 }), witnesses), DEFAULT);
  assert.equal(cp.context[cp.context.length - 1], "… (truncated, see the score evidence)");
  assert.ok(cp.context.length < witnesses.length);
});

const BLIND: RiskSignalKind[] = [
  "public_or_wire_contract", "auth_security_trust", "schema_serialization_migration", "concurrency_unsafe_ffi", "destructive_irreversible",
];
const NOT_MEASURED = `- not measured: ${BLIND.join(", ")} (no .pi-sdlc/surfaces.json at the launch HEAD, no witness command)`;
/** The same said in the prompt: pew's foreground dialog shows the prompt alone. */
const CLAUSE = `; not measured, as there is no surfaces manifest and no witness command: ${BLIND.join(", ")}`;

test("F4b AC-8: kinds nothing measured end the prompt and are the context's first line; the rest is unchanged", () => {
  const witnesses: Witness[] = [{ kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "fan_in", detail: "5 referencing files" }];
  for (const seen of [mkScore(lv({ high_fan_in: 1 }), witnesses), mkScore(zero())]) {
    const before = tierCheckpoint(raise, seen, DEFAULT);
    const blind = tierCheckpoint(raise, { ...seen, unmeasured: BLIND }, DEFAULT);
    assert.ok(before.prompt.endsWith(": accept?"));
    const prompt = `${before.prompt.slice(0, -": accept?".length)}${CLAUSE}: accept?`;
    assert.deepEqual(blind, { ...before, prompt, context: [NOT_MEASURED, ...before.context] });
  }
});

test("F4b: the prompt's cap cuts the reason, never the not-measured clause", () => {
  const score: TierScore = { ...mkScore(zero(), [], "é€".repeat(2000)), unmeasured: BLIND };
  const { prompt } = tierCheckpoint(raise, score, DEFAULT);
  assert.ok(bytes(prompt) <= 1024 && bytes(prompt) > 1024 - 4, `${bytes(prompt)} bytes`);
  assert.ok(prompt.startsWith("Recommended tier critical (raise from standard) because the scoring could not decide: é€"), prompt);
  assert.ok(prompt.endsWith(`…${CLAUSE}: accept?`), prompt);
});

test("F4b: a tree that was not read claims neither a manifest nor its absence, in prompt and context", () => {
  const undecided = mkScore(zero(), [], "git ls-tree: exited 128");
  const cp = tierCheckpoint(raise, { ...undecided, unmeasured: null }, DEFAULT);
  assert.equal(cp.prompt, "Recommended tier critical (raise from standard) because the scoring could not decide: git ls-tree: exited 128: accept?");
  assert.deepEqual(cp.context, ["no witnesses"]);
});

test("F4b AC-8: the cap on the context never cuts the not-measured line", () => {
  const witnesses: Witness[] = Array.from({ length: 120 }, (_, i) => ({
    kind: "high_fan_in" as const, level: 1 as const, path: `src/very/long/path/number-${i}/module.ts`, rule: "fan_in" as const, detail: "5 referencing files",
  }));
  const cp = tierCheckpoint(raise, { ...mkScore(lv({ high_fan_in: 1 }), witnesses), unmeasured: BLIND }, DEFAULT);
  assert.equal(cp.context[0], NOT_MEASURED);
  assert.equal(cp.context.at(-1), "… (truncated, see the score evidence)");
  assert.ok(bytes(JSON.stringify(cp.context)) <= C1_CONTEXT_MAX);
});

test("CT-2: the prompt is capped at 1024 bytes, cutting only the reason at a code point boundary", () => {
  const head = "Recommended tier critical (raise from low) because ";
  const tail = ": accept?";
  assert.equal(bytes(head), 51);
  // The oracle: the longest prompt that fits, cutting only the reason and ending it in `…`.
  const trunc = (reason: string): string => {
    if (bytes(head + reason + tail) <= 1024) return head + reason + tail;
    const budget = 1024 - bytes(head) - bytes(tail) - bytes("…");
    let out = "";
    let used = 0;
    for (const cp of reason) {
      const n = bytes(cp);
      if (used + n > budget) break;
      out += cp;
      used += n;
    }
    return head + out + "…" + tail;
  };
  // Sweep the undecided length across the cap: the reason alone passes ~934 bytes here.
  for (let n = 900; n <= 1000; n += 7) {
    const reason = `the scoring could not decide: ${"x".repeat(n)}`;
    const cp = tierCheckpoint(raiseFromLow, mkScore(zero(), [], "x".repeat(n)), DEFAULT);
    assert.ok(bytes(cp.prompt) <= 1024, `n=${n}`);
    assert.equal(cp.prompt, trunc(reason), `n=${n}`);
  }
  // A multi-byte character straddling the cut: the cut lands on a code point boundary.
  const mixed = `${"a".repeat(940)}é${"b".repeat(80)}`;
  const cp = tierCheckpoint(raiseFromLow, mkScore(zero(), [], mixed), DEFAULT);
  assert.ok(bytes(cp.prompt) <= 1024);
  assert.equal(cp.prompt, trunc(`the scoring could not decide: ${mixed}`));
  // A prompt that fits keeps the whole reason, uncut and without an ellipsis.
  const fit = "y".repeat(500);
  const fitCp = tierCheckpoint(raiseFromLow, mkScore(zero(), [], fit), DEFAULT);
  assert.equal(fitCp.prompt, head + `the scoring could not decide: ${fit}` + tail);
});
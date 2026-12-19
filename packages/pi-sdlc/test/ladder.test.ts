// The escalation ladder (spec §5.2, R4): the rung list R = [m0] ++ ladder[t], the next rung after a
// failure (or human_stop), and redRequired. The default walk F:high → D:xhigh → M:medium → T:high →
// T:xhigh is written out over the fixture slots (F = local/fast, D = local/deep, M = cloud/mid,
// T = cloud/top), not derived from the fixture. The property tests run over random ladders with a
// seeded PRNG: deterministic, no Math.random.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { nextRung, redRequired, rungs } from "../src/core/ladder.ts";
import type { Attempt, NextRung } from "../src/core/ladder.ts";
import { physical } from "../src/core/routing.ts";
import { FAILURE_KINDS, TIERS } from "../src/core/types.ts";
import type { FailureKind } from "../src/core/types.ts";
import type { FailureSig } from "../src/core/signature.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const F = "local/fast:high";
const D = "local/deep:xhigh";
const M = "cloud/mid:medium";
const T_HIGH = "cloud/top:high";
const T_XHIGH = "cloud/top:xhigh";

const fail = (kind: FailureKind, tag: string): FailureSig => ({ kind, sig: `${kind}:${tag}` });

/** Runs the ladder against a failure source: attempt a fails with `failure(a)`. Returns the rungs
 * attempted and the last outcome; stops after |R| + 1 steps so a broken ladder cannot loop. */
function walk(
  cfg: SdlcConfig,
  R: readonly string[],
  failure: (a: number) => FailureSig,
): { rungs: number[]; last: NextRung } {
  const history: Attempt[] = [];
  const tried: number[] = [];
  let rung = 0;
  for (let step = 0; step <= R.length; step++) {
    tried.push(rung);
    history.push({ rung, failure: failure(history.length) });
    const next = nextRung(cfg, R, history);
    if ("stop" in next) return { rungs: tried, last: next };
    rung = next.rung;
  }
  assert.fail(`no human_stop within ${R.length + 1} attempts: ${tried.join(",")}`);
}

const refs = (cfg: SdlcConfig, R: readonly string[]): (string | undefined)[] => R.map((a) => physical(cfg, a));
const distinct = (a: number): FailureSig => fail("check_failed", `s${a}`);
const EXHAUSTED: NextRung = { stop: "human_stop", why: "exhausted" };
const STUCK: NextRung = { stop: "human_stop", why: "stuck" };

/** A config whose rung 0 is `implement[standard]` and whose ladder[standard] follows `isLocal[1..]`;
 * rung i is the alias `x<i>`, local ("local/m<i>:high") or cloud ("cloud/m<i>:high"). */
function cfgFor(isLocal: readonly boolean[], localRetryCap: number): { cfg: SdlcConfig; R: string[] } {
  const cfg = defaultConfig();
  isLocal.forEach((local, i) => {
    cfg.aliases[`x${i}`] = `${local ? "local" : "cloud"}/m${i}:high`;
  });
  const { models, ladder } = cfg.workflows.hybrid;
  models.implement = { low: "x0", standard: "x0", critical: "x0" };
  const rest = isLocal.slice(1).map((_, i) => `x${i + 1}`);
  ladder.low = ladder.standard = ladder.critical = rest;
  cfg.workflows.hybrid.localRetryCap = localRetryCap;
  return { cfg, R: rungs(cfg, "standard", false) };
}
const LC = (word: string): boolean[] => [...word].map((c) => c === "L"); // "LLCC" → [true, true, false, false]

describe("rungs: R = [m0] ++ ladder[t]", () => {
  test("default tiers: implement first, then the four fix rungs, over the fixture slots", () => {
    const cfg = defaultConfig();
    for (const tier of ["low", "standard", "critical"] as const) {
      assert.deepEqual(refs(cfg, rungs(cfg, tier, false)), [F, D, M, T_HIGH, T_XHIGH], tier);
      assert.deepEqual(refs(cfg, rungs(cfg, tier, undefined)), [F, D, M, T_HIGH, T_XHIGH], tier);
    }
  });

  test("m0 is implementCloud iff switch ∧ critical ∧ startAtCloud", () => {
    const cfg = defaultConfig();
    for (const tier of TIERS) for (const f of [true, false, undefined]) {
      assert.deepEqual(refs(cfg, rungs(cfg, tier, f)), [F, D, M, T_HIGH, T_XHIGH], `switch off ${tier} ${String(f)}`);
    }
    cfg.workflows.hybrid.startAtCloud = true;
    assert.deepEqual(refs(cfg, rungs(cfg, "critical", true)), [M, D, M, T_HIGH, T_XHIGH]);
    assert.deepEqual(refs(cfg, rungs(cfg, "critical", false)), [F, D, M, T_HIGH, T_XHIGH]);
    for (const tier of ["low", "standard"] as const) {
      assert.deepEqual(refs(cfg, rungs(cfg, tier, true)), [F, D, M, T_HIGH, T_XHIGH], tier);
    }
  });

  test("rungs are aliases, in order: m0 then the tier's ladder", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.startAtCloud = true;
    const R = rungs(cfg, "critical", true);
    assert.equal(R[0], cfg.workflows.hybrid.models.implementCloud.critical);
    assert.deepEqual(R.slice(1), cfg.workflows.hybrid.ladder.critical);
    assert.equal(rungs(cfg, "low", false)[0], cfg.workflows.hybrid.models.implement.low);
  });

  test("each tier picks its own ladder and its own implement/implementCloud alias", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.startAtCloud = true;
    const { models, ladder } = cfg.workflows.hybrid;
    const names = ["i-low", "i-std", "i-crit", "ic-low", "ic-std", "ic-crit", "l1", "s1", "s2", "c1", "c2", "c3"];
    for (const n of names) cfg.aliases[n] = `cloud/${n}:high`;
    models.implement = { low: "i-low", standard: "i-std", critical: "i-crit" };
    models.implementCloud = { low: "ic-low", standard: "ic-std", critical: "ic-crit" };
    ladder.low = ["l1"];
    ladder.standard = ["s1", "s2"];
    ladder.critical = ["c1", "c2", "c3"];
    assert.deepEqual(rungs(cfg, "low", false), ["i-low", "l1"]);
    assert.deepEqual(rungs(cfg, "standard", false), ["i-std", "s1", "s2"]);
    assert.deepEqual(rungs(cfg, "critical", false), ["i-crit", "c1", "c2", "c3"]);
    assert.deepEqual(rungs(cfg, "critical", true), ["ic-crit", "c1", "c2", "c3"]);
    // implementCloud is critical-only: at the other tiers startAtCloud keeps implement.
    assert.deepEqual(rungs(cfg, "low", true), ["i-low", "l1"]);
    assert.deepEqual(rungs(cfg, "standard", true), ["i-std", "s1", "s2"]);
  });

  test("a result the caller may keep: fresh array, the config is not touched", () => {
    const cfg = defaultConfig();
    const before = JSON.stringify(cfg);
    const R = rungs(cfg, "standard", false);
    R.push("x");
    assert.equal(JSON.stringify(cfg), before);
    assert.equal(rungs(cfg, "standard", false).length, 5);
  });

  test("a config without the m0 role is a broken config: TypeError, never a silent fallback", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.startAtCloud = true;
    delete cfg.workflows.hybrid.models.implementCloud;
    assert.throws(() => rungs(cfg, "critical", true), TypeError);
    assert.doesNotThrow(() => rungs(cfg, "critical", false));
  });
});

describe("nextRung: the default walk (localRetryCap = 2)", () => {
  const cfg = defaultConfig();
  const R = rungs(cfg, "standard", false);

  test("F → D → M → T:high → T:xhigh → human_stop on distinct failures", () => {
    const w = walk(cfg, R, distinct);
    assert.deepEqual(w.rungs.map((r) => physical(cfg, R[r])), [F, D, M, T_HIGH, T_XHIGH]);
    assert.deepEqual(w.rungs, [0, 1, 2, 3, 4]);
    assert.deepEqual(w.last, EXHAUSTED);
  });

  test("single steps: the outcome after each failure", () => {
    const h: Attempt[] = [{ rung: 0, failure: distinct(0) }];
    assert.deepEqual(nextRung(cfg, R, h), { rung: 1 });
    h.push({ rung: 1, failure: distinct(1) });
    assert.deepEqual(nextRung(cfg, R, h), { rung: 2 }); // localUsed = 2 = cap: leave local
    h.push({ rung: 2, failure: distinct(2) });
    assert.deepEqual(nextRung(cfg, R, h), { rung: 3 });
    h.push({ rung: 3, failure: distinct(3) });
    assert.deepEqual(nextRung(cfg, R, h), { rung: 4 });
    h.push({ rung: 4, failure: distinct(4) });
    assert.deepEqual(nextRung(cfg, R, h), EXHAUSTED);
  });

  test("every failure kind but the triggers keeps the walk (commit_failed once is not stuck)", () => {
    for (const kind of FAILURE_KINDS) {
      if (kind === "regression" || kind === "tool_claim") continue;
      const w = walk(cfg, R, (a) => fail(kind, `s${a}`));
      assert.deepEqual(w.rungs, [0, 1, 2, 3, 4], kind);
    }
  });

  test("a trigger at a = 0 skips D:xhigh: regression and tool_claim go F → M", () => {
    for (const kind of ["regression", "tool_claim"] as const) {
      const w = walk(cfg, R, (a) => (a === 0 ? fail(kind, "x") : distinct(a)));
      assert.deepEqual(w.rungs.map((r) => physical(cfg, R[r])), [F, M, T_HIGH, T_XHIGH], kind);
      assert.deepEqual(w.last, EXHAUSTED, kind);
    }
  });

  test("a trigger on a cloud rung changes nothing: the next rung is the next cloud rung", () => {
    const w = walk(cfg, R, (a) => (a === 2 ? fail("regression", "x") : distinct(a)));
    assert.deepEqual(w.rungs, [0, 1, 2, 3, 4]);
  });

  test("a repeated signature at a = 1 is a trigger: no a = 0 repeat exists", () => {
    // a = 0 has no f_{-1}: the same signature twice in a row needs two attempts.
    assert.deepEqual(nextRung(cfg, R, [{ rung: 0, failure: fail("check_failed", "x") }]), { rung: 1 });
    const h: Attempt[] = [
      { rung: 0, failure: fail("check_failed", "x") },
      { rung: 1, failure: fail("check_failed", "x") },
    ];
    assert.deepEqual(nextRung(cfg, R, h), { rung: 2 });
  });
});

describe("nextRung: the trigger compares f_a with f_{a-1} only", () => {
  // Ladder LLLC, cap 3: the walk is L0 → L1 → L2 → C3 unless a trigger skips local rungs.
  const { cfg, R } = cfgFor(LC("LLLC"), 3);

  test("distinct signatures walk every local rung", () => {
    assert.deepEqual(walk(cfg, R, distinct).rungs, [0, 1, 2, 3]);
  });

  test("f_1 = f_0 skips the remaining local rung", () => {
    const w = walk(cfg, R, (a) => fail("check_failed", a <= 1 ? "x" : `s${a}`));
    assert.deepEqual(w.rungs, [0, 1, 3]);
  });

  test("x, y, x is no repeat: f_2 differs from f_1", () => {
    const tags = ["x", "y", "x"];
    const w = walk(cfg, R, (a) => fail("check_failed", tags[a] ?? `s${a}`));
    assert.deepEqual(w.rungs, [0, 1, 2, 3]);
  });

  test("the same text under another kind is another signature", () => {
    const w = walk(cfg, R, (a) => ({ kind: a === 0 ? "check_failed" : "empty_diff", sig: a === 0 ? "check_failed:x" : "empty_diff:x" }));
    assert.deepEqual(w.rungs, [0, 1, 2, 3]);
  });

  test("regression on the first local rung skips both others", () => {
    const w = walk(cfg, R, (a) => (a === 0 ? fail("regression", "x") : distinct(a)));
    assert.deepEqual(w.rungs, [0, 3]);
  });
});

describe("nextRung: localRetryCap", () => {
  const caps: [number, string, number[]][] = [
    [1, "LLLC", [0, 3]], // only rung 0 runs local
    [2, "LLLC", [0, 1, 3]],
    [3, "LLLC", [0, 1, 2, 3]],
    [8, "LLLC", [0, 1, 2, 3]],
    [1, "CLLC", [0, 3]], // never local after cloud, whatever the cap
    [8, "CLLC", [0, 3]],
    [2, "LCLC", [0, 1, 3]], // the local rung behind a cloud rung is never taken
    [8, "LCLC", [0, 1, 3]],
  ];
  for (const [cap, word, expected] of caps) {
    test(`cap ${cap}, ladder ${word}: rungs ${expected.join(",")}`, () => {
      const { cfg, R } = cfgFor(LC(word), cap);
      assert.deepEqual(walk(cfg, R, distinct).rungs, expected);
    });
  }

  test("default ladder: cap 1 goes F → M → T:high → T:xhigh, cap 2 visits D", () => {
    const one = defaultConfig();
    one.workflows.hybrid.localRetryCap = 1;
    const R1 = rungs(one, "standard", false);
    assert.deepEqual(walk(one, R1, distinct).rungs.map((r) => physical(one, R1[r])), [F, M, T_HIGH, T_XHIGH]);
    const cfg = defaultConfig();
    cfg.workflows.hybrid.localRetryCap = 2;
    const R = rungs(cfg, "standard", false);
    assert.deepEqual(walk(cfg, R, distinct).rungs.map((r) => physical(cfg, R[r])), [F, D, M, T_HIGH, T_XHIGH]);
  });

  test("localUsed counts every local attempt, the first included: cap 2 allows one local retry", () => {
    const { cfg, R } = cfgFor(LC("LLLLC"), 2);
    assert.deepEqual(walk(cfg, R, distinct).rungs, [0, 1, 4]);
  });

  test("an all-local ladder ends in human_stop at the cap's edge or the ladder's end", () => {
    const capped = cfgFor(LC("LLLL"), 2);
    assert.deepEqual(walk(capped.cfg, capped.R, distinct), { rungs: [0, 1], last: EXHAUSTED });
    const open = cfgFor(LC("LLLL"), 8);
    assert.deepEqual(walk(open.cfg, open.R, distinct), { rungs: [0, 1, 2, 3], last: EXHAUSTED });
  });

  test("an all-cloud ladder ignores the cap and walks every rung", () => {
    const { cfg, R } = cfgFor(LC("CCCC"), 1);
    assert.deepEqual(walk(cfg, R, distinct), { rungs: [0, 1, 2, 3], last: EXHAUSTED });
  });

  test("a one-rung ladder (|R| = 2 with m0) and the shortest case: local then cloud", () => {
    const { cfg, R } = cfgFor(LC("LC"), 2);
    assert.deepEqual(walk(cfg, R, distinct), { rungs: [0, 1], last: EXHAUSTED });
  });
});

describe("nextRung: critical ∧ startAtCloud", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.startAtCloud = true;
  const R = rungs(cfg, "critical", true);

  test("M:medium twice, accepted: M → M → T:high → T:xhigh → human_stop (D:xhigh is local after cloud)", () => {
    const w = walk(cfg, R, distinct);
    assert.deepEqual(w.rungs, [0, 2, 3, 4]);
    assert.deepEqual(w.rungs.map((r) => physical(cfg, R[r])), [M, M, T_HIGH, T_XHIGH]);
    assert.deepEqual(w.last, EXHAUSTED);
  });

  test("a trigger at a = 0 changes nothing: the next rung is the first cloud rung already", () => {
    const w = walk(cfg, R, (a) => (a === 0 ? fail("tool_claim", "x") : distinct(a)));
    assert.deepEqual(w.rungs, [0, 2, 3, 4]);
  });

  test("without startAtCloud the same tier starts local: F → D → M → T:high → T:xhigh", () => {
    const local = rungs(cfg, "critical", false);
    assert.deepEqual(walk(cfg, local, distinct).rungs.map((r) => physical(cfg, local[r])), [F, D, M, T_HIGH, T_XHIGH]);
  });

  test("cap 8 does not bring D:xhigh back after the cloud rung", () => {
    const wide = defaultConfig();
    wide.workflows.hybrid.startAtCloud = true;
    wide.workflows.hybrid.localRetryCap = 8;
    assert.deepEqual(walk(wide, rungs(wide, "critical", true), distinct).rungs, [0, 2, 3, 4]);
  });
});

describe("nextRung: stuck environment (commit_failed repeated)", () => {
  const cfg = defaultConfig();
  const R = rungs(cfg, "standard", false);
  const commit = (tag: string): FailureSig => fail("commit_failed", tag);

  test("commit_failed with the previous signature stops at once, though rungs remain", () => {
    const h: Attempt[] = [
      { rung: 0, failure: commit("x") },
      { rung: 1, failure: commit("x") },
    ];
    assert.deepEqual(nextRung(cfg, R, h), STUCK);
  });

  test("at any later attempt too: a = 2 against f_1", () => {
    const h: Attempt[] = [
      { rung: 0, failure: distinct(0) },
      { rung: 1, failure: commit("x") },
      { rung: 2, failure: commit("x") },
    ];
    assert.deepEqual(nextRung(cfg, R, h), STUCK);
  });

  test("commit_failed at a = 0 is not stuck: there is no f_{-1}", () => {
    assert.deepEqual(nextRung(cfg, R, [{ rung: 0, failure: commit("x") }]), { rung: 1 });
  });

  test("a different signature than f_{a-1} is not stuck, nor is a repeat of f_{a-2}", () => {
    const h: Attempt[] = [
      { rung: 0, failure: commit("x") },
      { rung: 1, failure: commit("y") },
    ];
    assert.deepEqual(nextRung(cfg, R, h), { rung: 2 });
    h.push({ rung: 2, failure: commit("x") });
    assert.deepEqual(nextRung(cfg, R, h), { rung: 3 });
  });

  test("test_tamper is no trigger: once it keeps the walk (F → D), repeated it escalates (§5.2)", () => {
    assert.ok((FAILURE_KINDS as readonly string[]).includes("test_tamper"));
    const w = walk(cfg, R, (a) => fail("test_tamper", `s${a}`));
    assert.deepEqual(w.rungs, [0, 1, 2, 3, 4]);
    const one: Attempt[] = [{ rung: 0, failure: fail("test_tamper", "x") }];
    assert.deepEqual(nextRung(cfg, R, one), { rung: 1 });
  });

  test("a commit_failed after another kind's failure is not stuck", () => {
    const h: Attempt[] = [
      { rung: 0, failure: fail("check_failed", "x") },
      { rung: 1, failure: commit("x") },
    ];
    assert.deepEqual(nextRung(cfg, R, h), { rung: 2 });
  });

  test("other kinds with a repeated signature only trigger: they escalate, they do not stop", () => {
    for (const kind of FAILURE_KINDS) {
      if (kind === "commit_failed") continue;
      const h: Attempt[] = [
        { rung: 0, failure: fail(kind, "x") },
        { rung: 1, failure: fail(kind, "x") },
      ];
      assert.deepEqual(nextRung(cfg, R, h), { rung: 2 }, kind);
    }
  });

  test("the walk: the repeat ends it before the ladder does", () => {
    const w = walk(cfg, R, () => commit("x"));
    assert.deepEqual(w, { rungs: [0, 1], last: STUCK });
    const on = defaultConfig();
    on.workflows.hybrid.startAtCloud = true;
    const cloud = rungs(on, "critical", true);
    assert.deepEqual(walk(cfg, cloud, () => commit("x")).rungs, [0, 2]);
  });
});

describe("nextRung: input discipline", () => {
  const cfg = defaultConfig();
  const R = rungs(cfg, "standard", false);

  test("an empty history is no failure: RangeError", () => {
    assert.throws(() => nextRung(cfg, R, []), RangeError);
  });

  test("a rung outside R, a fractional rung and a non-increasing history are RangeErrors", () => {
    const f = distinct(0);
    assert.throws(() => nextRung(cfg, R, [{ rung: R.length, failure: f }]), RangeError);
    assert.throws(() => nextRung(cfg, R, [{ rung: -1, failure: f }]), RangeError);
    assert.throws(() => nextRung(cfg, R, [{ rung: 0.5, failure: f }]), RangeError);
    assert.throws(() => nextRung(cfg, R, [{ rung: 0, failure: f }, { rung: 0, failure: f }]), RangeError);
    assert.throws(() => nextRung(cfg, R, [{ rung: 2, failure: f }, { rung: 1, failure: f }]), RangeError);
  });

  test("a rung alias the config does not define is a broken config: TypeError, not 'cloud'", () => {
    assert.throws(() => nextRung(cfg, ["no-such-alias", ...R.slice(1)], [{ rung: 0, failure: distinct(0) }]), TypeError);
  });

  test("pure: frozen inputs, the same answer twice", () => {
    const history: readonly Attempt[] = Object.freeze([
      Object.freeze({ rung: 0, failure: Object.freeze(fail("check_failed", "x")) }),
      Object.freeze({ rung: 1, failure: Object.freeze(fail("check_failed", "x")) }),
    ]);
    const frozen = Object.freeze([...R]);
    const first = nextRung(cfg, frozen, history);
    assert.deepEqual(first, { rung: 2 });
    assert.deepEqual(nextRung(cfg, frozen, history), first);
  });
});

describe("redRequired(history): a = 0 ∨ kind(f_{a-1}) = not_red", () => {
  const at = (...kinds: FailureKind[]): Attempt[] => kinds.map((k, i) => ({ rung: i, failure: fail(k, `s${i}`) }));

  test("the first attempt starts red", () => {
    assert.equal(redRequired([]), true);
  });

  test("an attempt after a not_red failure starts red again", () => {
    assert.equal(redRequired(at("not_red")), true);
    assert.equal(redRequired(at("check_failed", "not_red")), true);
    assert.equal(redRequired(at("not_red", "not_red")), true);
  });

  test("an attempt that established no red starts red again, whatever its kind (the record, not the kind, decides)", () => {
    const entry = (kind: FailureKind, red: boolean | undefined) => ({ failure: fail(kind, "s"), ...(red === undefined ? {} : { red }) });
    for (const kind of FAILURE_KINDS) {
      assert.equal(redRequired([entry(kind, false)]), true, kind);
      assert.equal(redRequired([entry("not_red", false), entry(kind, false)]), true, `false after not_red, ${kind}`);
      if (kind !== "not_red") {
        assert.equal(redRequired([entry(kind, true)]), false, `true, ${kind}`);
        assert.equal(redRequired([entry(kind, undefined)]), false, `no record, ${kind}`);
      }
    }
    assert.equal(redRequired([entry("not_red", true)]), true);
    assert.equal(redRequired([entry("check_failed", false), entry("check_failed", true)]), false, "only the previous attempt counts");
  });

  test("only the previous failure counts: any other kind goes straight to green", () => {
    for (const kind of FAILURE_KINDS) {
      if (kind === "not_red") continue;
      assert.equal(redRequired(at(kind)), false, kind);
      assert.equal(redRequired(at("not_red", kind)), false, `not_red then ${kind}`);
    }
  });
});

// ---- properties over random ladders (seeded) ----

/** mulberry32: a small deterministic PRNG over a 32-bit seed. */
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

/**
 * §5.2's formula as sets: the candidates `{ i > r_a : ¬local(R[i]) ∨ (local(R[r_a]) ∧ ¬trigger ∧ localUsed <
 * cap) }` built in full, then their minimum (none → human_stop). Over raw booleans, so it also checks the
 * alias → local wiring; the trigger and the stuck test are spelled out, not taken from signature.ts.
 */
function specNext(
  isLocal: readonly boolean[],
  cap: number,
  history: readonly Attempt[],
): NextRung {
  const a = history.length - 1;
  const f = history[a].failure;
  const repeat = a >= 1 && f.sig === history[a - 1].failure.sig;
  if (f.kind === "commit_failed" && repeat) return STUCK;
  const trigger = f.kind === "regression" || f.kind === "tool_claim" || repeat;
  const r = history[a].rung;
  const localUsed = history.slice(0, a + 1).filter((h) => isLocal[h.rung]).length; // #{ j ≤ a : local(R[r_j]) }
  const candidates = isLocal
    .map((_, i) => i)
    .filter((i) => i > r && (!isLocal[i] || (isLocal[r] && !trigger && localUsed < cap)));
  return candidates.length === 0 ? EXHAUSTED : { rung: Math.min(...candidates) };
}

/**
 * The closed form on the histories `nextRung` itself produces: while the walk is on local rungs it
 * retried every time, so `r_a = a` and `localUsed = a + 1`; a local rung retries at `r_a + 1` iff no
 * trigger and `a + 1 < cap`, anything else goes to the first cloud rung after `r_a`.
 */
function closedForm(isLocal: readonly boolean[], cap: number, history: readonly Attempt[]): NextRung {
  const a = history.length - 1;
  const f = history[a].failure;
  const repeat = a >= 1 && f.sig === history[a - 1].failure.sig;
  if (f.kind === "commit_failed" && repeat) return STUCK;
  const r = history[a].rung;
  const trigger = f.kind === "regression" || f.kind === "tool_claim" || repeat;
  const retry = isLocal[r] && !trigger && a + 1 < cap;
  const next = retry ? r + 1 : isLocal.findIndex((local, i) => i > r && !local);
  return next >= 1 && next < isLocal.length ? { rung: next } : EXHAUSTED;
}

describe("properties over random ladders (seeded)", () => {
  const SEEDS = 400;

  // One test for all seeds: 400 reports would drown the output; a failure names its seed.
  test(`${SEEDS} seeded cases: r strictly increasing, ≤ |R| attempts, ends in human_stop, spec formula, never local after cloud`, () => {
    for (let s = 1; s <= SEEDS; s++) {
      const rnd = prng(s);
      const pick = (n: number): number => Math.floor(rnd() * n);
      const ladderLen = 1 + pick(8); // 1..8 fix rungs
      const isLocal = Array.from({ length: ladderLen + 1 }, () => rnd() < 0.5);
      const cap = 1 + pick(8); // 1..8
      const { cfg, R } = cfgFor(isLocal, cap);
      const sigPool = 1 + pick(3); // a small pool, so repeats and triggers occur
      const kinds = Array.from({ length: 12 }, () => FAILURE_KINDS[pick(FAILURE_KINDS.length)]);
      const tags = Array.from({ length: 12 }, () => `p${pick(sigPool)}`);
      const failure = (a: number): FailureSig => ({ kind: kinds[a], sig: `${kinds[a]}:${tags[a]}` });
      const label = `seed ${s}: ${isLocal.map((l) => (l ? "L" : "C")).join("")} cap ${cap}`;

      const history: Attempt[] = [];
      let rung = 0;
      let outcome: NextRung | undefined;
      for (let step = 0; step < R.length && outcome === undefined; step++) {
        history.push({ rung, failure: failure(history.length) });
        const got = nextRung(cfg, R, history);
        assert.deepEqual(got, specNext(isLocal, cap, history), `${label} after attempt ${history.length - 1}`);
        assert.deepEqual(got, closedForm(isLocal, cap, history), `${label} closed form after attempt ${history.length - 1}`);
        if ("stop" in got) outcome = got;
        else {
          assert.ok(got.rung > rung, `${label}: strictly increasing`);
          assert.ok(got.rung < R.length, `${label}: inside R`);
          rung = got.rung;
        }
      }
      assert.equal(outcome !== undefined && "stop" in outcome ? outcome.stop : undefined, "human_stop", `${label}: ends in human_stop within |R| attempts`);
      assert.ok(history.length <= R.length, `${label}: ≤ |R| attempts`);
      assert.equal(history[0].rung, 0, `${label}: r_0 = 0`);

      const used = history.map((h) => isLocal[h.rung]);
      const firstCloud = used.indexOf(false);
      if (firstCloud >= 0) {
        assert.ok(used.slice(firstCloud).every((l) => !l), `${label}: never local after cloud`);
      }
      const localAttempts = used.filter(Boolean).length;
      assert.ok(localAttempts <= (isLocal[0] ? cap : 0), `${label}: local attempts within the cap`);
      for (let a = 0; a + 1 < history.length; a++) {
        const f = history[a].failure;
        const prev = a >= 1 ? history[a - 1].failure : undefined;
        const trig = f.kind === "regression" || f.kind === "tool_claim" || (prev !== undefined && f.sig === prev.sig);
        if (trig) assert.ok(!isLocal[history[a + 1].rung], `${label}: a trigger at a = ${a} goes to a cloud rung`);
        assert.ok(!(f.kind === "commit_failed" && prev !== undefined && f.sig === prev.sig), `${label}: a stuck environment never gets another rung`);
      }
    }
  });

  test("redRequired over random histories equals its definition", () => {
    const rnd = prng(7);
    for (let s = 0; s < 300; s++) {
      const n = Math.floor(rnd() * 6);
      const history: Attempt[] = Array.from({ length: n }, (_, i) => {
        const kind = FAILURE_KINDS[Math.floor(rnd() * FAILURE_KINDS.length)];
        return { rung: i, failure: fail(kind, `s${i}`) };
      });
      const expected = n === 0 || history[n - 1].failure.kind === "not_red";
      assert.equal(redRequired(history), expected, JSON.stringify(history.map((h) => h.failure.kind)));
    }
  });
});

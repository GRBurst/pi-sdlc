// T guardian, part 1 (spec §5.6 Rulings / Shift tiers / Queue resolution, §14.3, AC14, rev 6.1 L4, L11, M11; plan M6.13):
// `decodeConsult`, `shiftFloor`, `effectiveShift`, `route`, `decodeQueueRuling`. Pinned rows are literals from the
// spec; the properties run over a seeded PRNG against models written as tables, not as the code's arithmetic.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeConsult, decodeQueueRuling, effectiveShift, QUEUE_BATCH_MAX, route, shiftFloor, withinFileBound,
} from "../src/core/guardian.ts";
import type { Decoded } from "../src/core/guardian.ts";
import type { HumanAt, SdlcConfig } from "../src/core/config.ts";
import { RULING_FLAGS, TIERS } from "../src/core/types.ts";
import type { Ruling, RulingFlag, ScopePath, ShiftTier, Slice, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { Rng } from "./support/sim.ts";

// ---- fixtures ----

const flagsOf = (on: Partial<Record<RulingFlag, boolean>> = {}): Record<RulingFlag, boolean> => ({
  changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false, ...on,
});
const P = (path: string, role: "file" | "test" = "file"): ScopePath => ({ path, role });

/** A valid raw ruling (plain JSON, as pew hands it over); every call builds fresh objects. */
const rulingRaw = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, shiftTier: 1, flags: flagsOf(), addPaths: [], baseline: "the design says X", decision: "keep X",
  answer: "Do X.", assessment: "[verified: code] X is what the overview says", escalate: false, escalateReason: "",
  reversibility: "easy", impactedIds: [], options: [], wouldChange: "a different overview", ...over,
});
const consultRaw = (...rulings: unknown[]): unknown => ({ rulings });

const sliceOf = (files: string[], tests: string[] = ["test/a.test.ts"], mechanical?: boolean): Slice => ({
  id: "s1", goal: "g", files, tests, check: "true", estImplLines: 10, covers: ["AC-1"],
  ...(mechanical === undefined ? {} : { mechanical }),
});
const n = (count: number, prefix = "src/f"): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i}.ts`);
const IDS = ["AC-1", "AC-2", "INV-1"];
const SLICE = sliceOf(["src/a.ts", "src/b.ts"], ["test/a.test.ts"]);

const cfgOf = (g: Partial<{ shift1: HumanAt; shift2: HumanAt; maxAddedPaths: number }> = {}, maxFiles = 8, factor = 2.5): SdlcConfig => {
  const cfg = defaultConfig();
  const guardian = cfg.workflows.hybrid.guardian;
  guardian.humanAt = { shift1: g.shift1 ?? "never", shift2: g.shift2 ?? "critical" };
  guardian.maxAddedPaths = g.maxAddedPaths ?? 2;
  cfg.slices.maxFiles = maxFiles;
  cfg.slices.mechanicalFactor = factor;
  return cfg;
};

const valueOf = <T>(r: Decoded<T>): T => {
  if (!r.ok) assert.fail(`expected a decode, got the error: ${r.error}`);
  return r.value;
};
const errorOf = <T>(r: Decoded<T>): string => {
  if (r.ok) assert.fail("expected a decode error, got a value");
  return r.error;
};
const deepFreeze = <T>(x: T): T => {
  if (typeof x === "object" && x !== null) {
    for (const v of Object.values(x)) deepFreeze(v);
    Object.freeze(x);
  }
  return x;
};

const decode = (rulings: unknown[], asked = ["q1"], slice: Slice = SLICE, ids: string[] = IDS): Decoded<Ruling[]> =>
  decodeConsult(consultRaw(...rulings), asked, ids, slice);
const one = (over: Record<string, unknown>, slice: Slice = SLICE): Decoded<Ruling[]> => decode([rulingRaw("q1", over)], ["q1"], slice);

// ---- decodeConsult ----

describe("decodeConsult: ids", () => {
  test("a valid consult decodes to the rulings, one per asked id, in asked order", () => {
    const raw = consultRaw(rulingRaw("q2", { answer: "two" }), rulingRaw("q1", { answer: "one" }), rulingRaw("q3", { answer: "three" }));
    const out = valueOf(decodeConsult(raw, ["q1", "q2", "q3"], IDS, SLICE));
    assert.deepEqual(out.map((r) => [r.id, r.answer]), [["q1", "one"], ["q2", "two"], ["q3", "three"]]);
  });
  test("a missing id, an extra id and a repeated id are each an error", () => {
    assert.equal(errorOf(decode([rulingRaw("q1")], ["q1", "q2"])), "rulings: no ruling for asked id q2");
    assert.equal(errorOf(decode([rulingRaw("q1"), rulingRaw("q9")], ["q1"])), "rulings: ruling for id q9, which was not asked");
    assert.equal(errorOf(decode([rulingRaw("q1"), rulingRaw("q1")], ["q1"])), "rulings: ruling for q1 listed twice");
    assert.equal(errorOf(decode([rulingRaw("q1"), rulingRaw("q1")], ["q1", "q2"])), "rulings: ruling for q1 listed twice");
  });
  test("no rulings for no asked ids decodes; no rulings for an asked id does not", () => {
    assert.deepEqual(valueOf(decode([], [])), []);
    assert.match(errorOf(decode([], ["q1"])), /q1/);
  });
  test("a wrong id (a number, an unasked q) is an error, never a match by position", () => {
    assert.match(errorOf(decode([rulingRaw("q2")], ["q1"])), /q1|q2/);
    assert.match(errorOf(decode([rulingRaw("q1", { id: 1 })], ["q1"])), /ruling/);
  });
});

describe("decodeConsult: shape", () => {
  test("not an object, no rulings array, a ruling that is no object", () => {
    for (const raw of [null, undefined, "x", 3, [], { rulings: "x" }, { rulings: {} }, {}, { rulings: [null] }, { rulings: [[]] }]) {
      assert.equal(decodeConsult(raw, ["q1"], IDS, SLICE).ok, false, JSON.stringify(raw));
    }
  });
  test("every field of a ruling is required and typed", () => {
    const fields = [
      "id", "shiftTier", "flags", "addPaths", "baseline", "decision", "answer", "assessment", "escalate", "escalateReason",
      "reversibility", "impactedIds", "options", "wouldChange",
    ];
    for (const f of fields) {
      const r = rulingRaw("q1");
      delete r[f];
      assert.equal(decode([r]).ok, false, `missing ${f}`);
    }
  });
  test("wrong types and out-of-enum values", () => {
    const bad: Record<string, unknown>[] = [
      { shiftTier: 0 }, { shiftTier: 4 }, { shiftTier: 1.5 }, { shiftTier: "1" }, { shiftTier: null },
      { flags: null }, { flags: { ...flagsOf(), raisesRisk: "no" } }, { flags: { changesAcceptance: false } },
      { addPaths: "x" }, { addPaths: [{ path: "a.ts" }] }, { addPaths: [{ path: "a.ts", role: "doc" }] }, { addPaths: [{ path: 3, role: "file" }] },
      { baseline: 3 }, { decision: null }, { answer: 3 }, { assessment: null }, { escalate: "yes" }, { escalateReason: 0 },
      { reversibility: "trivial" }, { impactedIds: "AC-1" }, { impactedIds: [1] }, { options: {} },
      { options: [{ title: "a", consequence: "b" }, { title: "c" }] }, { wouldChange: [] },
    ];
    for (const over of bad) assert.equal(one(over).ok, false, JSON.stringify(over));
  });
  test("each decoded flag, escalate and shiftTier equal the raw value (the safety fields pass through)", () => {
    for (const f of RULING_FLAGS) {
      const on = flagsOf({ [f]: true });
      const paths = f === "needsScope" ? [P("src/new.ts")] : [];
      const r = valueOf(one({ flags: on, addPaths: paths }))[0];
      assert.deepEqual(r.flags, on, f);
      assert.deepEqual(r.addPaths, paths, f);
    }
    assert.deepEqual(valueOf(one({ flags: flagsOf() }))[0].flags, flagsOf());
    for (const escalate of [false, true]) assert.equal(valueOf(one({ escalate }))[0].escalate, escalate);
    for (const shiftTier of [1, 2, 3]) assert.equal(valueOf(one({ shiftTier }))[0].shiftTier, shiftTier);
  });
  test("each of the five flags is required and a boolean", () => {
    for (const f of RULING_FLAGS) {
      const missing = flagsOf();
      delete (missing as Partial<Record<RulingFlag, boolean>>)[f];
      assert.equal(one({ flags: missing }).ok, false, `missing ${f}`);
      assert.equal(one({ flags: { ...flagsOf(), [f]: 1 } }).ok, false, `${f} a number`);
      assert.equal(one({ flags: { ...flagsOf(), [f]: null } }).ok, false, `${f} null`);
      assert.equal(one({ flags: { ...flagsOf(), [f]: true } }).ok, true, `${f} true`);
    }
  });
  test("an empty answer is no answer (the schema's minLength 1)", () => {
    assert.equal(one({ answer: "" }).ok, false);
  });
  test("extra fields are dropped, the input is not touched, the output is a copy", () => {
    const raw = deepFreeze(consultRaw(rulingRaw("q1", { extra: 1, flags: { ...flagsOf(), bonus: true }, options: [{ title: "a", consequence: "b", more: 0 }, { title: "c", consequence: "d" }] })));
    const out = valueOf(decodeConsult(raw, ["q1"], IDS, SLICE));
    assert.deepEqual(out[0], rulingRaw("q1", { options: [{ title: "a", consequence: "b" }, { title: "c", consequence: "d" }] }));
    assert.deepEqual(Object.keys(out[0]).sort(), Object.keys(rulingRaw("q1")).sort());
  });
});

describe("decodeConsult: text lengths are never stricter than the schema", () => {
  test("no upper bound on any text (pew has checked the schema's, in graphemes)", () => {
    const big = "x".repeat(100000);
    const out = valueOf(one({ baseline: big, decision: big, answer: big, assessment: big, escalateReason: big, wouldChange: big,
      options: [{ title: big, consequence: big }, { title: big, consequence: big }] }));
    assert.equal(out[0].answer.length, 100000);
    assert.equal(out[0].options[1].consequence.length, 100000);
  });
  test("an assessment of 4000 graphemes that is 8000 UTF-16 units (astral characters) decodes", () => {
    const astral = "😀".repeat(4000);
    assert.equal(astral.length, 8000);
    assert.equal(valueOf(one({ answer: astral, assessment: astral }))[0].assessment, astral);
  });
  test("a combining sequence is one grapheme, still a non-empty answer", () => {
    assert.equal(one({ answer: "e\u0301", assessment: "\u0301" }).ok, true);
  });
});

describe("decodeConsult: assessment, options, impacted ids", () => {
  test("an empty assessment is an error; a blank one is not empty", () => {
    assert.equal(errorOf(one({ assessment: "" })), "ruling q1: assessment is empty");
    assert.equal(one({ assessment: " " }).ok, true);
  });
  test("options: 0, 2 and 3 decode; exactly 1 is an error (L4); 4 is over the schema's maxItems", () => {
    const opt = (i: number) => ({ title: `T${i}`, consequence: `C${i}` });
    for (const k of [0, 2, 3]) assert.equal(valueOf(one({ options: Array.from({ length: k }, (_, i) => opt(i)) }))[0].options.length, k);
    assert.equal(errorOf(one({ options: [opt(0)] })), "ruling q1: options: exactly one option (need 0, 2 or 3)");
    assert.equal(one({ options: [opt(0), opt(1), opt(2), opt(3)] }).ok, false);
  });
  test("impactedIds must be known requirement ids; none, one, all and a repeat are fine", () => {
    assert.deepEqual(valueOf(one({ impactedIds: ["AC-2", "INV-1"] }))[0].impactedIds, ["AC-2", "INV-1"]);
    assert.deepEqual(valueOf(one({ impactedIds: [] }))[0].impactedIds, []);
    assert.equal(errorOf(one({ impactedIds: ["AC-1", "AC-9"] })), 'ruling q1: unknown impactedIds entry "AC-9"');
    assert.equal(errorOf(decodeConsult(consultRaw(rulingRaw("q1", { impactedIds: ["AC-1"] })), ["q1"], [], SLICE)), 'ruling q1: unknown impactedIds entry "AC-1"');
  });
  test("escalate with an empty reason is not a decode error (the spec's decode rules do not list it)", () => {
    assert.equal(one({ escalate: true, escalateReason: "" }).ok, true);
  });
});

describe("decodeConsult: addPaths (L11)", () => {
  const scope = (paths: ScopePath[], extra: Partial<Record<RulingFlag, boolean>> = {}) => ({
    flags: flagsOf({ needsScope: true, ...extra }), addPaths: paths,
  });
  test("addPaths with needsScope decode, in the given order", () => {
    const paths = [P("src/new.ts"), P("test/new.test.ts", "test")];
    assert.deepEqual(valueOf(one(scope(paths)))[0].addPaths, paths);
  });
  test("addPaths without needsScope is an error, also when every path is already in the slice", () => {
    assert.equal(errorOf(one({ addPaths: [P("src/new.ts")] })), "ruling q1: addPaths without needsScope");
    assert.equal(errorOf(one({ addPaths: [P("src/a.ts")] })), "ruling q1: addPaths without needsScope");
  });
  test("needsScope without paths decodes", () => {
    assert.deepEqual(valueOf(one(scope([])))[0].addPaths, []);
  });
  test("a path listed twice, in one role or in both, is an error", () => {
    assert.equal(errorOf(one(scope([P("src/x.ts"), P("src/x.ts")]))), 'ruling q1: addPaths: path "src/x.ts" is listed twice');
    assert.equal(errorOf(one(scope([P("src/x.ts", "test"), P("src/x.ts", "test")]))), 'ruling q1: addPaths: path "src/x.ts" is listed twice');
    assert.equal(
      errorOf(one(scope([P("src/x.ts", "file"), P("src/x.ts", "test")]))),
      'ruling q1: addPaths: path "src/x.ts" is listed as file and as test',
    );
    assert.equal(
      errorOf(one(scope([P("src/x.ts", "test"), P("src/y.ts"), P("src/x.ts", "file")]))),
      'ruling q1: addPaths: path "src/x.ts" is listed as file and as test',
    );
  });
  test("a path listed twice that the slice already holds is still an error (checked before the drop)", () => {
    assert.equal(errorOf(one(scope([P("src/a.ts"), P("src/a.ts")]))), 'ruling q1: addPaths: path "src/a.ts" is listed twice');
    assert.equal(errorOf(one(scope([P("test/a.test.ts", "test"), P("test/a.test.ts", "test")]))), 'ruling q1: addPaths: path "test/a.test.ts" is listed twice');
    assert.equal(errorOf(one(scope([P("src/a.ts"), P("src/a.ts", "test")]))), 'ruling q1: addPaths: path "src/a.ts" is listed as file and as test');
  });
  test("a path already in the slice's files or tests, in either role, is dropped from the delta", () => {
    const slice = sliceOf(["src/a.ts", "src/b.ts"], ["test/a.test.ts"]);
    const out = valueOf(one(scope([P("src/a.ts"), P("src/new.ts"), P("src/b.ts", "test"), P("test/a.test.ts"), P("test/a.test.ts".replace("a.", "c."), "test")]), slice));
    assert.deepEqual(out[0].addPaths, [P("src/new.ts"), P("test/c.test.ts", "test")]);
    assert.deepEqual(valueOf(one(scope([P("src/a.ts")]), slice))[0].addPaths, []);
  });
  test("a slice path spelled `./x` or `a//b` still holds its file (plan.ts compares git's spelling)", () => {
    const slice = sliceOf(["./src/a.ts", "src//b.ts"], ["test/a.test.ts"]);
    const out = valueOf(one(scope([P("src/a.ts"), P("src/b.ts"), P("test/a.test.ts", "test"), P("src/c.ts")]), slice));
    assert.deepEqual(out[0].addPaths, [P("src/c.ts")]);
  });
  test("the drop leaves everything else of the ruling alone", () => {
    const out = valueOf(one({ ...scope([P("src/a.ts")], { changesDesign: true }), shiftTier: 2, answer: "ok" }))[0];
    assert.equal(out.shiftTier, 2);
    assert.equal(out.answer, "ok");
    assert.deepEqual(out.flags, flagsOf({ needsScope: true, changesDesign: true }));
  });
  test("a path of another ruling is not this ruling's duplicate", () => {
    const out = valueOf(decode([
      rulingRaw("q1", scope([P("src/x.ts")])), rulingRaw("q2", scope([P("src/x.ts")])),
    ], ["q1", "q2"]));
    assert.deepEqual(out.map((r) => r.addPaths), [[P("src/x.ts")], [P("src/x.ts")]]);
  });
  test("paths follow plan.ts's rules: canonical, relative, inside the repository, non-empty", () => {
    const bad = ["", "/etc/passwd", "../x.ts", "a/../b.ts", "./x.ts", "a//b.ts", "a/", "a/./b.ts", "a\u0000b"];
    for (const path of bad) assert.match(errorOf(one(scope([P(path)]))), /^ruling q1: addPaths: path /, JSON.stringify(path));
    assert.match(errorOf(one(scope([P("./x.ts")]))), /starts with "\.\/"/);
    assert.match(errorOf(one(scope([P("/etc/passwd")]))), /absolute/);
    assert.match(errorOf(one(scope([P("../x.ts")]))), /\.\./);
  });
  test("dotted and spaced names are legal paths", () => {
    assert.equal(one(scope([P(".github/workflows/ci.yml"), P("a b/c.ts", "test"), P("..x/y")])).ok, true);
  });
  test("at most 8 addPaths (the schema's maxItems); 8 decode", () => {
    assert.equal(one(scope(n(8).map((p) => P(p)))).ok, true);
    assert.equal(one(scope(n(9).map((p) => P(p)))).ok, false);
  });
});

// ---- shiftFloor ----

describe("shiftFloor (spec §5.6: S1 no flag, S2 changesDesign or a bounded scope need, S3 acceptance/overview/risk or an unbounded one)", () => {
  const cfg = cfgOf();
  const floor = (on: Partial<Record<RulingFlag, boolean>>, paths: ScopePath[] = [], slice: Slice = SLICE, c: SdlcConfig = cfg): ShiftTier =>
    shiftFloor(flagsOf(on), paths, slice, c);

  test("no flag is S1; changesDesign is S2; each of acceptance, overview, risk is S3", () => {
    assert.equal(floor({}), 1);
    assert.equal(floor({ changesDesign: true }), 2);
    assert.equal(floor({ changesAcceptance: true }), 3);
    assert.equal(floor({ contradictsOverview: true }), 3);
    assert.equal(floor({ raisesRisk: true }), 3);
    assert.equal(floor({ changesAcceptance: true, changesDesign: true, needsScope: true }), 3);
  });
  test("a bounded scope need is S2, without or with paths", () => {
    assert.equal(floor({ needsScope: true }), 2);
    assert.equal(floor({ needsScope: true }, [P("src/x.ts")]), 2);
    assert.equal(floor({ needsScope: true, changesDesign: true }, [P("src/x.ts"), P("test/x.test.ts", "test")]), 2);
  });
  test("addPaths are read only with needsScope", () => {
    assert.equal(floor({}, [P("a.ts"), P("b.ts"), P("c.ts"), P("d.ts")]), 1);
    assert.equal(floor({ changesDesign: true }, n(5).map((p) => P(p))), 2);
  });
  test("|addPaths| ≤ maxAddedPaths: at the bound S2, one over S3 (default 2), tests counted here", () => {
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")]), 2);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")]), 3);
    assert.equal(floor({ needsScope: true }, [P("a.ts", "test"), P("b.ts", "test"), P("c.ts", "test")]), 3);
    assert.equal(floor({ needsScope: true, changesDesign: true }, [P("a.ts"), P("b.ts"), P("c.ts")]), 3);
    const c8 = cfgOf({ maxAddedPaths: 8 }, 100);
    assert.equal(floor({ needsScope: true }, n(8).map((p) => P(p)), SLICE, c8), 2);
    const c1 = cfgOf({ maxAddedPaths: 1 });
    assert.equal(floor({ needsScope: true }, [P("a.ts")], SLICE, c1), 2);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts", "test")], SLICE, c1), 3);
  });
  test("maxAddedPaths 0: any scope need is S3 (spec §14.1), a flag-free or design-only ruling is not affected", () => {
    const c0 = cfgOf({ maxAddedPaths: 0 });
    assert.equal(floor({ needsScope: true }, [], SLICE, c0), 3);
    assert.equal(floor({ needsScope: true }, [P("a.ts")], SLICE, c0), 3);
    assert.equal(floor({ changesDesign: true }, [], SLICE, c0), 2);
    assert.equal(floor({}, [], SLICE, c0), 1);
  });
  test("|files| + |added file paths| ≤ maxFiles: at the bound S2, one over S3", () => {
    const six = sliceOf(n(6));
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], six), 2); // 6 + 2 = 8 = maxFiles
    const seven = sliceOf(n(7));
    assert.equal(floor({ needsScope: true }, [P("a.ts")], seven), 2); // 7 + 1 = 8
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], seven), 3); // 7 + 2 = 9
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(8))), 3); // 8 + 1 = 9
    const small = cfgOf({}, 3);
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(2)), small), 2);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], sliceOf(n(2)), small), 3);
  });
  test("a test path adds to |addPaths| but not to the file count", () => {
    const full = sliceOf(n(8));
    assert.equal(floor({ needsScope: true }, [P("t.test.ts", "test")], full), 2); // 8 + 0 files
    assert.equal(floor({ needsScope: true }, [P("t.test.ts", "test"), P("u.test.ts", "test")], full), 2);
    assert.equal(floor({ needsScope: true }, [P("t.test.ts", "test"), P("f.ts")], full), 3); // 8 + 1 files
    assert.equal(floor({ needsScope: true }, [P("t.test.ts", "test"), P("f.ts")], sliceOf(n(7))), 2); // 7 + 1 files
  });
  test("a mechanical slice's file bound is maxFiles × mechanicalFactor (8 × 2.5 = 20), the count of added paths is not widened", () => {
    const m18 = sliceOf(n(18), ["t.test.ts"], true);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], m18), 2); // 18 + 2 = 20
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(19), ["t.test.ts"], true)), 2); // 19 + 1 = 20
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], sliceOf(n(19), ["t.test.ts"], true)), 3); // 21
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(20), ["t.test.ts"], true)), 3); // 21
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")], sliceOf(n(2), ["t.test.ts"], true)), 3); // 3 > maxAddedPaths
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(8), ["t.test.ts"], false)), 3); // not mechanical: 9 > 8
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(8), ["t.test.ts"], undefined)), 3);
    assert.equal(floor({ needsScope: true }, [P("a.ts")], sliceOf(n(8), ["t.test.ts"], true)), 2); // mechanical: 9 ≤ 20
  });
  test("a fractional bound is compared as a number: maxFiles 3 × 2.5 = 7.5", () => {
    const c = cfgOf({ maxAddedPaths: 8 }, 3, 2.5);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], sliceOf(n(5), ["t.test.ts"], true), c), 2); // 7 ≤ 7.5
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")], sliceOf(n(5), ["t.test.ts"], true), c), 3); // 8 > 7.5
    const same = cfgOf({ maxAddedPaths: 8 }, 3, 1);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], sliceOf(n(2), ["t.test.ts"], true), same), 3); // factor 1: 4 > 3
  });
  test("the bound reads the config's maxFiles and mechanicalFactor, not constants", () => {
    const c = cfgOf({ maxAddedPaths: 8 }, 12, 1.5);
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts")], sliceOf(n(10)), c), 2); // 12
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")], sliceOf(n(10)), c), 3); // 13
    assert.equal(floor({ needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")], sliceOf(n(10), ["t.test.ts"], true), c), 2); // 13 ≤ 18
  });
});

// ---- effectiveShift ----

const rulingOf = (shiftTier: ShiftTier, on: Partial<Record<RulingFlag, boolean>> = {}, addPaths: ScopePath[] = [], escalate = false): Ruling => ({
  ...(rulingRaw("q1") as unknown as Ruling), shiftTier, flags: flagsOf(on), addPaths, escalate,
});

describe("effectiveShift: s = max(ruling.shiftTier, floor)", () => {
  const cfg = cfgOf();
  test("the guardian can raise, never lower", () => {
    assert.equal(effectiveShift(rulingOf(1), SLICE, cfg), 1);
    assert.equal(effectiveShift(rulingOf(1, { changesDesign: true }), SLICE, cfg), 2);
    assert.equal(effectiveShift(rulingOf(2, { changesDesign: true }), SLICE, cfg), 2);
    assert.equal(effectiveShift(rulingOf(3, { changesDesign: true }), SLICE, cfg), 3);
    assert.equal(effectiveShift(rulingOf(3), SLICE, cfg), 3);
    assert.equal(effectiveShift(rulingOf(2), SLICE, cfg), 2);
    assert.equal(effectiveShift(rulingOf(1, { raisesRisk: true }), SLICE, cfg), 3);
    assert.equal(effectiveShift(rulingOf(2, { contradictsOverview: true }), SLICE, cfg), 3);
  });
  test("a scope need past the bound is S3 whatever the guardian said", () => {
    assert.equal(effectiveShift(rulingOf(1, { needsScope: true }, [P("a.ts"), P("b.ts"), P("c.ts")]), SLICE, cfg), 3);
    assert.equal(effectiveShift(rulingOf(1, { needsScope: true }, [P("a.ts"), P("b.ts")]), SLICE, cfg), 2);
  });
});

// ---- route ----

/** The spec's table of §5.6 as literals: [s, t, expected] at the defaults (humanAt shift1 never, shift2 critical). */
const DEFAULT_CELLS: [ShiftTier, Tier, "guardian" | "owner"][] = [
  [1, "low", "guardian"], [1, "standard", "guardian"], [1, "critical", "guardian"],
  [2, "low", "guardian"], [2, "standard", "guardian"], [2, "critical", "owner"],
  [3, "low", "owner"], [3, "standard", "owner"], [3, "critical", "owner"],
];

describe("route (spec §5.6; AC14)", () => {
  test("the defaults are shift1 never, shift2 critical", () => {
    assert.deepEqual(defaultConfig().workflows.hybrid.guardian.humanAt, { shift1: "never", shift2: "critical" });
  });
  test("the nine default cells are the spec's table", () => {
    const cfg = defaultConfig();
    for (const [s, t, want] of DEFAULT_CELLS) assert.equal(route(s, t, { escalate: false }, cfg), want, `S${s} at ${t}`);
  });
  test("escalate is the owner in every cell", () => {
    const cfg = defaultConfig();
    for (const [s, t] of DEFAULT_CELLS) assert.equal(route(s, t, { escalate: true }, cfg), "owner", `S${s} at ${t}`);
  });
  test("route takes the ruling's escalate flag", () => {
    assert.equal(route(1, "low", rulingOf(1, {}, [], true), defaultConfig()), "owner");
    assert.equal(route(1, "low", rulingOf(1, {}, [], false), defaultConfig()), "guardian");
  });
  test("humanAt.shift2: low asks at every tier, standard at standard and critical, never at none", () => {
    const at = (shift2: HumanAt) => TIERS.map((t) => route(2, t, { escalate: false }, cfgOf({ shift2 })));
    assert.deepEqual(at("low"), ["owner", "owner", "owner"]);
    assert.deepEqual(at("standard"), ["guardian", "owner", "owner"]);
    assert.deepEqual(at("critical"), ["guardian", "guardian", "owner"]);
    assert.deepEqual(at("never"), ["guardian", "guardian", "guardian"]);
  });
  test("humanAt.shift1 likewise, and shift1 does not touch S2 nor shift2 S1", () => {
    const at = (shift1: HumanAt) => TIERS.map((t) => route(1, t, { escalate: false }, cfgOf({ shift1, shift2: "never" })));
    assert.deepEqual(at("low"), ["owner", "owner", "owner"]);
    assert.deepEqual(at("standard"), ["guardian", "owner", "owner"]);
    assert.deepEqual(at("critical"), ["guardian", "guardian", "owner"]);
    assert.deepEqual(at("never"), ["guardian", "guardian", "guardian"]);
    assert.deepEqual(TIERS.map((t) => route(2, t, { escalate: false }, cfgOf({ shift1: "low", shift2: "never" }))), ["guardian", "guardian", "guardian"]);
    assert.deepEqual(TIERS.map((t) => route(1, t, { escalate: false }, cfgOf({ shift1: "never", shift2: "low" }))), ["guardian", "guardian", "guardian"]);
  });
  test("S3 is the owner under every humanAt, never included", () => {
    for (const t of TIERS) assert.equal(route(3, t, { escalate: false }, cfgOf({ shift1: "never", shift2: "never" })), "owner");
  });
});

// ---- AC14 properties ----

/** The tiers at or above each humanAt threshold, as a table (not as tierRank arithmetic). */
const OWNER_TIERS: Record<HumanAt, readonly Tier[]> = {
  low: ["low", "standard", "critical"], standard: ["standard", "critical"], critical: ["critical"], never: [],
};
const modelRoute = (s: ShiftTier, t: Tier, escalate: boolean, humanAt: { shift1: HumanAt; shift2: HumanAt }): "owner" | "guardian" => {
  if (escalate || s === 3) return "owner";
  const threshold = s === 2 ? humanAt.shift2 : humanAt.shift1;
  return OWNER_TIERS[threshold].includes(t) ? "owner" : "guardian";
};
/** The floor as the spec's prose, case by case (a model of shiftFloor). */
const modelFloor = (flags: Record<RulingFlag, boolean>, paths: ScopePath[], slice: Slice, cfg: SdlcConfig): ShiftTier => {
  const g = cfg.workflows.hybrid.guardian;
  if (flags.changesAcceptance || flags.contradictsOverview || flags.raisesRisk) return 3;
  if (flags.needsScope) {
    const addedFiles = paths.filter((p) => p.role === "file").length;
    const limit = slice.mechanical === true ? cfg.slices.maxFiles * cfg.slices.mechanicalFactor : cfg.slices.maxFiles;
    const inBound = g.maxAddedPaths >= 1 && paths.length <= g.maxAddedPaths && slice.files.length + addedFiles <= limit;
    return inBound ? 2 : 3;
  }
  return flags.changesDesign ? 2 : 1;
};

describe("AC14 properties over generated rulings, slices and configs", () => {
  const rng = new Rng(14);
  const HUMAN: HumanAt[] = ["low", "standard", "critical", "never"];
  const cases = Array.from({ length: 600 }, () => {
    const files = n(rng.int(1, 22));
    const slice = sliceOf(files, ["t0.test.ts"], rng.chance(0.4));
    const cfg = cfgOf({ shift1: rng.pick(HUMAN), shift2: rng.pick(HUMAN), maxAddedPaths: rng.int(0, 8) }, rng.int(1, 12), rng.pick([1, 1.5, 2, 2.5, 3]));
    const flags = flagsOf(Object.fromEntries(RULING_FLAGS.map((f) => [f, rng.chance(f === "needsScope" ? 0.6 : 0.2)])));
    const paths = flags.needsScope ? Array.from({ length: rng.int(0, 8) }, (_, i) => P(`new/p${i}.ts`, rng.chance(0.3) ? "test" : "file")) : [];
    const ruling = rulingOf(rng.pick([1, 2, 3] as const), flags, paths, rng.chance(0.15));
    return { slice, cfg, ruling };
  });

  test("the generator reaches every floor and both routes (the properties are not vacuous)", () => {
    const floors = new Set(cases.map((c) => shiftFloor(c.ruling.flags, c.ruling.addPaths, c.slice, c.cfg)));
    assert.deepEqual([...floors].sort(), [1, 2, 3]);
    const routes = new Set(cases.map((c) => route(effectiveShift(c.ruling, c.slice, c.cfg), "standard", c.ruling, c.cfg)));
    assert.equal(routes.size, 2);
  });
  test("shiftFloor equals the model", () => {
    for (const c of cases) assert.equal(shiftFloor(c.ruling.flags, c.ruling.addPaths, c.slice, c.cfg), modelFloor(c.ruling.flags, c.ruling.addPaths, c.slice, c.cfg));
  });
  test("s ≥ ruling.shiftTier, s ≥ floor, and s is one of them", () => {
    for (const c of cases) {
      const s = effectiveShift(c.ruling, c.slice, c.cfg);
      const floor = shiftFloor(c.ruling.flags, c.ruling.addPaths, c.slice, c.cfg);
      assert.ok(s >= c.ruling.shiftTier && s >= floor);
      assert.ok(s === c.ruling.shiftTier || s === floor);
    }
  });
  test("route is the owner whenever s = 3 or escalate; elsewhere it is the model's", () => {
    for (const c of cases) {
      const s = effectiveShift(c.ruling, c.slice, c.cfg);
      for (const t of TIERS) {
        const got = route(s, t, c.ruling, c.cfg);
        if (s === 3 || c.ruling.escalate) assert.equal(got, "owner");
        assert.equal(got, modelRoute(s, t, c.ruling.escalate, c.cfg.workflows.hybrid.guardian.humanAt));
      }
    }
  });
  test("route is monotone in t: owner at a tier means owner at every higher tier", () => {
    for (const c of cases) {
      for (const s of [1, 2, 3] as const) {
        const routes = TIERS.map((t) => route(s, t, c.ruling, c.cfg));
        for (let i = 0; i + 1 < routes.length; i++) if (routes[i] === "owner") assert.equal(routes[i + 1], "owner");
      }
    }
  });
  test("every humanAt pair at every s, t and escalate equals the threshold table", () => {
    for (const shift1 of HUMAN) {
      for (const shift2 of HUMAN) {
        for (const s of [1, 2, 3] as const) {
          for (const t of TIERS) {
            for (const escalate of [false, true]) {
              assert.equal(route(s, t, { escalate }, cfgOf({ shift1, shift2 })), modelRoute(s, t, escalate, { shift1, shift2 }), `${shift1}/${shift2} S${s} ${t} ${escalate}`);
            }
          }
        }
      }
    }
  });
  test("a decoded consult carries only paths outside the slice, so the floor never counts a path of the slice", () => {
    const slice = sliceOf(n(8), ["t.test.ts"]); // at maxFiles 8
    const raw = rulingRaw("q1", { flags: flagsOf({ needsScope: true }), addPaths: [P("src/f0.ts"), P("t.test.ts", "test"), P("src/f1.ts", "test")] });
    const r = valueOf(decodeConsult(consultRaw(raw), ["q1"], IDS, slice))[0];
    assert.deepEqual(r.addPaths, []);
    assert.equal(shiftFloor(r.flags, r.addPaths, slice, cfgOf()), 2);
    assert.equal(shiftFloor(r.flags, [P("src/f0.ts")], slice, cfgOf()), 3); // what the floor would say without the drop
  });
});

describe("withinFileBound (shared with the apply step)", () => {
  test("files plus added file paths against maxFiles; test paths and the mechanical factor", () => {
    const cfg = cfgOf({}, 4, 2.5);
    const s = sliceOf(n(3));
    assert.equal(withinFileBound([P("x.ts")], s, cfg), true);
    assert.equal(withinFileBound([P("x.ts"), P("y.ts")], s, cfg), false);
    assert.equal(withinFileBound([P("x.ts"), P("y.test.ts", "test"), P("z.test.ts", "test")], s, cfg), true);
    assert.equal(withinFileBound([P("x.ts"), P("y.ts")], sliceOf(n(3), [], true), cfg), true); // limit 10
    assert.equal(withinFileBound(n(8).map((p) => P(p)), sliceOf(n(3), [], true), cfg), false); // 11 > 10
  });
});

// ---- AC14 end to end: raw guardian output -> decode -> effectiveShift -> route ----

describe("AC14 from raw guardian output (decodeConsult and decodeQueueRuling, then effectiveShift and route)", () => {
  const rng = new Rng(1414);
  const HUMAN: HumanAt[] = ["low", "standard", "critical", "never"];
  const cases = Array.from({ length: 500 }, () => {
    const slice = sliceOf(n(rng.int(1, 12)), ["t0.test.ts"], rng.chance(0.3));
    const cfg = cfgOf({ shift1: rng.pick(HUMAN), shift2: rng.pick(HUMAN), maxAddedPaths: rng.int(0, 5) }, rng.int(1, 10), rng.pick([1, 2, 2.5]));
    const flags = flagsOf(Object.fromEntries(RULING_FLAGS.map((f) => [f, rng.chance(f === "needsScope" ? 0.5 : 0.25)])));
    const addPaths = flags.needsScope ? Array.from({ length: rng.int(0, 6) }, (_, i) => P(`new/p${i}.ts`, rng.chance(0.3) ? "test" : "file")) : [];
    const shiftTier = rng.pick([1, 2, 3] as const);
    const escalate = rng.chance(0.2);
    return { slice, cfg, flags, addPaths, shiftTier, escalate, raw: rulingRaw("q1", { shiftTier, flags, addPaths, escalate, escalateReason: escalate ? "why" : "" }) };
  });
  const ownerByTable = (s: ShiftTier, t: Tier, escalate: boolean, cfg: SdlcConfig): boolean => {
    if (escalate || s === 3) return true;
    const h = cfg.workflows.hybrid.guardian.humanAt;
    return OWNER_TIERS[s === 2 ? h.shift2 : h.shift1].includes(t);
  };

  test("the generator reaches every shiftTier, escalations and risk-raising rulings", () => {
    assert.deepEqual([...new Set(cases.map((c) => c.shiftTier))].sort(), [1, 2, 3]);
    assert.ok(cases.some((c) => c.escalate) && cases.some((c) => !c.escalate && c.flags.raisesRisk));
  });
  for (const via of ["decodeConsult", "decodeQueueRuling"] as const) {
    test(`${via}: decoded safety fields equal the raw; owner whenever s = 3 or escalate; s ≥ shiftTier and ≥ floor; monotone in t`, () => {
      for (const c of cases) {
        const decoded = via === "decodeConsult"
          ? valueOf(decodeConsult(consultRaw(c.raw), ["q1"], IDS, c.slice))[0]
          : valueOf(decodeQueueRuling(queueRaw([c.raw], [disp("q1")]), ["q1"], true, true, IDS, [])).rulings[0];
        assert.deepEqual(decoded.flags, c.flags);
        assert.equal(decoded.escalate, c.escalate);
        assert.equal(decoded.shiftTier, c.shiftTier);
        const s = effectiveShift(decoded, c.slice, c.cfg);
        const floor = modelFloor(c.flags, c.addPaths, c.slice, c.cfg);
        assert.ok(s >= c.shiftTier && s >= floor);
        const mustOwner = c.escalate || c.shiftTier === 3 || c.flags.raisesRisk || c.flags.changesAcceptance || c.flags.contradictsOverview;
        let seenOwner = false;
        for (const t of TIERS) {
          const got = route(s, t, decoded, c.cfg);
          if (mustOwner) assert.equal(got, "owner");
          assert.equal(got === "owner", ownerByTable(Math.max(c.shiftTier, floor) as ShiftTier, t, c.escalate, c.cfg));
          if (seenOwner) assert.equal(got, "owner");
          seenOwner ||= got === "owner";
        }
      }
    });
  }
});

// ---- decodeQueueRuling ----

const disp = (id: string, disposition = "backlog", why = "later") => ({ id, disposition, why });
const queueRaw = (rulings: unknown[], dispositions: unknown[], adjustment: unknown = null): unknown => ({ rulings, dispositions, adjustment });
const adj = (...ids: string[]) => ({ goal: "fix the leftovers", rationale: "they are in scope of one slice", ids });
const BATCH = ["q1", "q2", "q3"];
const batchRaw = (over: { rulings?: unknown[]; dispositions?: unknown[]; adjustment?: unknown } = {}): unknown =>
  queueRaw(
    over.rulings ?? BATCH.map((id) => rulingRaw(id)),
    over.dispositions ?? BATCH.map((id) => disp(id)),
    over.adjustment === undefined ? null : over.adjustment,
  );
const qdecode = (raw: unknown, allowed = true, last = false, batch: string[] = BATCH, earlier: string[] = []) =>
  decodeQueueRuling(raw, batch, allowed, last, IDS, earlier);

describe("decodeQueueRuling: ids and shape (M11)", () => {
  test("QUEUE_BATCH_MAX is 5", () => {
    assert.equal(QUEUE_BATCH_MAX, 5);
  });
  test("a valid batch decodes: rulings and dispositions in batch order, no adjustment, no warning", () => {
    const raw = queueRaw(
      [rulingRaw("q3"), rulingRaw("q1"), rulingRaw("q2")],
      [disp("q2", "moot", "obsolete"), disp("q3", "as_built", "built so"), disp("q1", "backlog", "later")],
    );
    const out = valueOf(qdecode(raw));
    assert.deepEqual(out.rulings.map((r) => r.id), BATCH);
    assert.deepEqual(out.dispositions, [disp("q1", "backlog", "later"), disp("q2", "moot", "obsolete"), disp("q3", "as_built", "built so")]);
    assert.equal(out.adjustment, null);
    assert.deepEqual(out.warnings, []);
  });
  test("a batch of one and a batch of five", () => {
    assert.equal(valueOf(qdecode(queueRaw([rulingRaw("q7")], [disp("q7")]), true, true, ["q7"])).rulings.length, 1);
    const five = ["q1", "q2", "q3", "q4", "q5"];
    assert.equal(valueOf(qdecode(queueRaw(five.map((i) => rulingRaw(i)), five.map((i) => disp(i))), true, false, five)).rulings.length, 5);
  });
  test("every id of the batch exactly once, in the rulings and in the dispositions", () => {
    const r = (ids: string[]) => ids.map((id) => rulingRaw(id));
    const d = (ids: string[]) => ids.map((id) => disp(id));
    assert.equal(errorOf(qdecode(batchRaw({ rulings: r(["q1", "q2"]) }))), "rulings: no ruling for asked id q3");
    assert.equal(errorOf(qdecode(batchRaw({ rulings: r(["q1", "q2", "q3", "q4"]) }))), "rulings: ruling for id q4, which was not asked");
    assert.equal(errorOf(qdecode(batchRaw({ rulings: r(["q1", "q2", "q2", "q3"]) }))), "rulings: ruling for q2 listed twice");
    assert.equal(errorOf(qdecode(batchRaw({ dispositions: d(["q1", "q3"]) }))), "dispositions: no disposition for q2");
    assert.equal(errorOf(qdecode(batchRaw({ dispositions: d(["q1", "q2", "q3", "q9"]) }))), "dispositions: disposition for id q9, which is not in the batch");
    assert.equal(errorOf(qdecode(batchRaw({ dispositions: d(["q1", "q2", "q3", "q1"]) }))), "dispositions: disposition for q1 listed twice");
  });
  test("a malformed batch, ruling, disposition or adjustment is an error", () => {
    const bads: unknown[] = [
      null, "x", [], {}, { rulings: [], dispositions: [] }, { rulings: [], adjustment: null },
      batchRaw({ dispositions: [disp("q1", "later"), disp("q2"), disp("q3")] }),
      batchRaw({ dispositions: [{ id: "q1", disposition: "backlog" }, disp("q2"), disp("q3")] }),
      batchRaw({ dispositions: [{ id: 1, disposition: "backlog", why: "w" }, disp("q2"), disp("q3")] }),
      batchRaw({ dispositions: [disp("q1", "backlog", 3 as unknown as string), disp("q2"), disp("q3")] }),
      batchRaw({ rulings: [rulingRaw("q1", { answer: "" }), rulingRaw("q2"), rulingRaw("q3")] }),
      batchRaw({ adjustment: "x" }), batchRaw({ adjustment: { goal: "g", rationale: "r" } }), batchRaw({ adjustment: { goal: 1, rationale: "r", ids: [] } }),
      batchRaw({ adjustment: { goal: "g", rationale: "r", ids: [1] } }),
    ];
    for (const raw of bads) {
      assert.equal(qdecode(raw, true, true).ok, false, JSON.stringify(raw));
    }
  });
  test("an unknown field is dropped from a disposition, an adjustment and the batch", () => {
    const raw = { rulings: BATCH.map((id) => rulingRaw(id)), dispositions: [{ ...disp("q1", "adjustment"), x: 1 }, disp("q2"), disp("q3")], adjustment: { ...adj("q1"), y: 2 }, z: 3 };
    const out = valueOf(qdecode(raw, true, true));
    assert.deepEqual(out.dispositions[0], disp("q1", "adjustment"));
    assert.deepEqual(out.adjustment, adj("q1"));
    assert.deepEqual(Object.keys(out).sort(), ["adjustment", "dispositions", "rulings", "warnings"]);
  });
  test("no upper length check on the texts (the schema bounds answer and assessment at 1000 graphemes)", () => {
    const astral = "😀".repeat(1000); // 2000 UTF-16 units
    const big = "y".repeat(50000);
    const raw = queueRaw(
      BATCH.map((id) => rulingRaw(id, { answer: astral, assessment: big })),
      BATCH.map((id) => disp(id, "backlog", big)),
    );
    const out = valueOf(qdecode(raw));
    assert.equal(out.rulings[0].answer.length, 2000);
    assert.equal(out.dispositions[2].why.length, 50000);
  });
  test("the rulings' semantic rules hold here too: impactedIds, options, assessment, addPaths", () => {
    const bad = (over: Record<string, unknown>) => qdecode(batchRaw({ rulings: [rulingRaw("q1", over), rulingRaw("q2"), rulingRaw("q3")] }));
    assert.equal(errorOf(bad({ impactedIds: ["AC-7"] })), 'ruling q1: unknown impactedIds entry "AC-7"');
    assert.equal(errorOf(bad({ options: [{ title: "a", consequence: "b" }] })), "ruling q1: options: exactly one option (need 0, 2 or 3)");
    assert.equal(errorOf(bad({ assessment: "" })), "ruling q1: assessment is empty");
    assert.equal(errorOf(bad({ addPaths: [P("a.ts")] })), "ruling q1: addPaths without needsScope");
    assert.equal(
      errorOf(bad({ flags: flagsOf({ needsScope: true }), addPaths: [P("a.ts"), P("a.ts", "test")] })),
      'ruling q1: addPaths: path "a.ts" is listed as file and as test',
    );
    assert.equal(bad({ impactedIds: ["INV-1"], options: [{ title: "a", consequence: "b" }, { title: "c", consequence: "d" }] }).ok, true);
  });
});

describe("decodeQueueRuling: the adjustment (only the last batch; iff a disposition `adjustment`; ids exact)", () => {
  const withAdj = (adjusted: string[]) => BATCH.map((id) => disp(id, adjusted.includes(id) ? "adjustment" : "backlog"));
  test("a batch before the last with an adjustment is a decode error, however consistent", () => {
    assert.equal(errorOf(qdecode(batchRaw({ dispositions: withAdj(["q2"]), adjustment: adj("q2") }), true, false)), "adjustment: set in a batch before the last");
    assert.equal(qdecode(batchRaw({ adjustment: adj("q2") }), true, false).ok, false);
    assert.equal(qdecode(batchRaw({ adjustment: adj("q2") }), false, false).ok, false);
  });
  test("a batch before the last may dispose items `adjustment`, with a null adjustment; they stay", () => {
    const out = valueOf(qdecode(batchRaw({ dispositions: withAdj(["q2"]) }), true, false));
    assert.deepEqual(out.dispositions.map((d) => d.disposition), ["backlog", "adjustment", "backlog"]);
    assert.equal(out.adjustment, null);
    assert.deepEqual(out.warnings, []);
  });
  test("the last batch: adjustment ids are exactly the items disposed `adjustment` (any order)", () => {
    const out = valueOf(qdecode(batchRaw({ dispositions: withAdj(["q1", "q3"]), adjustment: adj("q3", "q1") }), true, true));
    assert.deepEqual(out.adjustment, adj("q3", "q1"));
    assert.deepEqual(out.dispositions.map((d) => d.disposition), ["adjustment", "backlog", "adjustment"]);
    assert.deepEqual(out.warnings, []);
  });
  test("the last batch: a missing, an extra, a repeated and a foreign id are each an error", () => {
    const dispositions = withAdj(["q1", "q3"]);
    assert.equal(errorOf(qdecode(batchRaw({ dispositions, adjustment: adj("q1") }), true, true)), "adjustment: ids must be exactly q1, q3");
    assert.equal(errorOf(qdecode(batchRaw({ dispositions, adjustment: adj("q1", "q2", "q3") }), true, true)), "adjustment: ids must be exactly q1, q3");
    assert.equal(qdecode(batchRaw({ dispositions, adjustment: adj("q1", "q3", "q3") }), true, true).ok, false);
    assert.equal(qdecode(batchRaw({ dispositions, adjustment: adj("q1", "q9") }), true, true).ok, false);
    assert.equal(qdecode(batchRaw({ dispositions, adjustment: adj() }), true, true).ok, false);
  });
  test("the last batch: `adjustment` null with an adjustment disposition, or set with none, is an error", () => {
    assert.equal(errorOf(qdecode(batchRaw({ dispositions: withAdj(["q2"]) }), true, true)), "adjustment: missing although q2 is disposed adjustment");
    assert.equal(errorOf(qdecode(batchRaw({ adjustment: adj("q2") }), true, true)), "adjustment: set although no item is disposed adjustment");
    assert.equal(valueOf(qdecode(batchRaw(), true, true)).adjustment, null);
  });
  test("earlier batches' `adjustment` ids join the last batch's: the adjustment covers every one", () => {
    // the last batch disposes nothing `adjustment`, an earlier batch did: the adjustment is set and covers it
    const out = valueOf(qdecode(batchRaw({ adjustment: adj("q10") }), true, true, BATCH, ["q10"]));
    assert.deepEqual(out.adjustment, adj("q10"));
    assert.equal(errorOf(qdecode(batchRaw(), true, true, BATCH, ["q10"])), "adjustment: missing although q10 is disposed adjustment");
    assert.equal(errorOf(qdecode(batchRaw({ adjustment: adj("q10", "q2") }), true, true, BATCH, ["q10"])), "adjustment: ids must be exactly q10");
    const both = valueOf(qdecode(batchRaw({ dispositions: withAdj(["q2"]), adjustment: adj("q2", "q10", "q6") }), true, true, BATCH, ["q10", "q6"]));
    assert.deepEqual(both.adjustment?.ids, ["q2", "q10", "q6"]);
    assert.equal(qdecode(batchRaw({ dispositions: withAdj(["q2"]), adjustment: adj("q2") }), true, true, BATCH, ["q10"]).ok, false);
  });
  test("not allowed: the `adjustment` dispositions go to the backlog with a warning, the adjustment is dropped", () => {
    const out = valueOf(qdecode(batchRaw({ dispositions: withAdj(["q1", "q3"]), adjustment: adj("q1", "q3") }), false, true));
    assert.deepEqual(out.dispositions, [disp("q1", "backlog"), disp("q2", "backlog"), disp("q3", "backlog")]);
    assert.equal(out.adjustment, null);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /q1, q3/);
    assert.match(out.warnings[0], /not allowed/);
  });
  test("not allowed: a non-last batch's `adjustment` dispositions go to the backlog too; the `why` and other kinds stay", () => {
    const raw = batchRaw({ dispositions: [disp("q1", "adjustment", "the reason"), disp("q2", "moot", "m"), disp("q3", "as_built", "a")] });
    const out = valueOf(qdecode(raw, false, false));
    assert.deepEqual(out.dispositions, [disp("q1", "backlog", "the reason"), disp("q2", "moot", "m"), disp("q3", "as_built", "a")]);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /q1/);
  });
  test("not allowed: an adjustment object with no disposition is dropped with a warning; a clean batch has none", () => {
    const out = valueOf(qdecode(batchRaw({ adjustment: adj("q1") }), false, true));
    assert.equal(out.adjustment, null);
    assert.equal(out.warnings.length, 1);
    assert.deepEqual(valueOf(qdecode(batchRaw(), false, true)).warnings, []);
  });
  test("allowed: a clean batch has no warning, and `allowed` does not matter for a batch without an adjustment", () => {
    assert.deepEqual(valueOf(qdecode(batchRaw(), true, true)).warnings, []);
    assert.deepEqual(valueOf(qdecode(batchRaw(), true, false)).warnings, []);
  });
});

// ---- scope paths hold no control characters (path-validate: AC-3, AC-4, AC-7) ----

describe("addPaths with control characters (path-validate)", () => {
  const scope = (paths: ScopePath[]) => ({ flags: flagsOf({ needsScope: true }), addPaths: paths });
  const CTL = "contains the control character U+000A (a scope path is one line of plain text)";
  test("AC-3: a consult ruling whose addPaths holds a newline: the exact guardian decode failure", () => {
    assert.equal(errorOf(one(scope([P("src/a\nb.ts")]))), `ruling q1: addPaths: path "src/a\\nb.ts" ${CTL}`);
  });
  test("AC-3: the queue-ruling decode fails the same way, after its own ruling label", () => {
    const raw = batchRaw({ rulings: [rulingRaw("q1", scope([P("src/a\nb.ts")])), rulingRaw("q2"), rulingRaw("q3")] });
    assert.equal(errorOf(qdecode(raw)), `ruling q1: addPaths: path "src/a\\nb.ts" ${CTL}`);
  });
  test("AC-4: U+2028 and U+007F are escaped in the guardian's message too", () => {
    assert.equal(
      errorOf(one(scope([P("a\u2028b.ts")]))),
      'ruling q1: addPaths: path "a\\u2028b.ts" contains the control character U+2028 (a scope path is one line of plain text)',
    );
    const e = errorOf(one(scope([P("a\u007fb.ts")])));
    assert.ok(e.includes('"a\\u007fb.ts"'), e);
    assert.ok(!e.includes("\u007f"), e);
  });
  test("AC-7: a legal spaced path still decodes", () => {
    assert.deepEqual(valueOf(one(scope([P("a b/c.ts")])))[0].addPaths, [P("a b/c.ts")]);
  });
});

// Plan validation and sizing (spec §5.3, §14.1 TddPlan, R2): validatePlan, slugify, isTestPath,
// countImplLines. The property tests run over seeded random plans: deterministic, no Math.random.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { countImplLines, isTestPath, parseDiff, pathProblem, quoteJson, quotePath, slugify, validatePlan } from "../src/core/plan.ts";
import type { PlanVerdict } from "../src/core/plan.ts";
import type { Slice, TddPlan, Tier } from "../src/core/types.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { defaultConfig } from "./support/config-fixture.ts";

const IDS = ["AC-1"];
const MARKERS = defaultConfig().review.testPathMarkers;

const slice = (over: Partial<Slice> = {}): Slice => ({
  id: "s1",
  goal: "do it",
  files: ["src/a.ts"],
  tests: ["test/a.test.ts"],
  check: "npm test",
  estImplLines: 100,
  covers: ["AC-1"],
  ...over,
});
const planOf = (slices: Slice[], suiteCheck: string | null = null): TddPlan => ({ slices, suiteCheck });
const cfgWith = (onExceed: "warn" | "reject"): SdlcConfig => {
  const c = defaultConfig();
  c.slices.onExceed = onExceed;
  return c;
};
const check = (p: TddPlan, t: Tier = "standard", cfg: SdlcConfig = defaultConfig()): PlanVerdict =>
  validatePlan(p, cfg, t, IDS);
const files = (n: number, dir = "src"): string[] => Array.from({ length: n }, (_, i) => `${dir}/f${i}.ts`);

describe("validatePlan: structure", () => {
  test("a minimal plan is ok with no messages", () => {
    assert.deepEqual(check(planOf([slice()])), { ok: true, errors: [], warnings: [] });
  });

  test("0 slices is an error naming slices", () => {
    const v = check(planOf([]));
    assert.equal(v.ok, false);
    assert.match(v.errors.join("\n"), /slices/);
  });

  test("maxSlices (8) is fine, 9 is an error", () => {
    // per-slice distinct owned paths: independent slices must not share a path (spec §3.2)
    const mk = (n: number) =>
      planOf(Array.from({ length: n }, (_, i) => slice({ id: `s${i}`, files: [`src/s${i}.ts`], tests: [`test/s${i}.test.ts`] })));
    assert.equal(check(mk(8)).ok, true);
    const v = check(mk(9));
    assert.equal(v.ok, false);
    assert.match(v.errors.join("\n"), /slices.*9.*8/);
  });

  test("maxSlices follows the config", () => {
    const cfg = defaultConfig();
    cfg.maxSlices = 2;
    const p = planOf([
      slice({ id: "a", files: ["src/a.ts"], tests: ["test/a.test.ts"] }),
      slice({ id: "b", files: ["src/b.ts"], tests: ["test/b.test.ts"] }),
      slice({ id: "c", files: ["src/c.ts"], tests: ["test/c.test.ts"] }),
    ]);
    assert.equal(validatePlan(p, cfg, "standard", IDS).ok, false);
  });

  test("a duplicate id is an error on the second slice", () => {
    const v = check(planOf([slice({ id: "x" }), slice({ id: "x" })]));
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("x") && /id/.test(e) && /duplicate/.test(e)));
  });

  test("ids: the schema pattern ^[a-z0-9][a-z0-9-]{0,23}$", () => {
    for (const id of ["", "A", "-a", "a_b", "a b", "a".repeat(25), "é"]) {
      const v = check(planOf([slice({ id })]));
      assert.equal(v.ok, false, `id ${JSON.stringify(id)}`);
      assert.ok(v.errors.some((e) => /id/.test(e)), `id ${JSON.stringify(id)}`);
    }
    for (const id of ["a", "0", "a-b-1", "a".repeat(24), "9-"]) {
      assert.equal(check(planOf([slice({ id })])).ok, true, `id ${id}`);
    }
  });

  test("empty files and empty tests are errors naming the slice and the field", () => {
    const v1 = check(planOf([slice({ id: "nf", files: [] })]));
    assert.ok(v1.errors.some((e) => e.includes("nf") && /files/.test(e)));
    const v2 = check(planOf([slice({ id: "nt", tests: [] })]));
    assert.ok(v2.errors.some((e) => e.includes("nt") && /tests/.test(e)));
  });

  test("a path in both files and tests is an error naming the path", () => {
    const v = check(planOf([slice({ id: "ov", files: ["src/a.ts", "x/y.ts"], tests: ["x/y.ts"] })]));
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("ov") && e.includes("x/y.ts") && /files.*tests/.test(e)));
  });

  test("a path repeated within files (or tests) is an error", () => {
    assert.equal(check(planOf([slice({ files: ["a.ts", "a.ts"] })])).ok, false);
    assert.equal(check(planOf([slice({ tests: ["t/a.ts", "t/a.ts"] })])).ok, false);
  });

  test("an unnormalized path that names the same file is an overlap too", () => {
    // ./a.ts is rejected by itself; the overlap must not hide behind it
    assert.equal(check(planOf([slice({ files: ["a.ts"], tests: ["./a.ts"] })])).ok, false);
  });

  test("paths: ../x, a/../b, .., /abs, ./x, a//b, a/, empty are errors in files and in tests", () => {
    for (const bad of ["../x", "a/../b", "..", "/abs/x.ts", "./x.ts", "a//b.ts", "a/", "", "a/./b.ts"]) {
      const f = check(planOf([slice({ id: "pf", files: [bad] })]));
      assert.equal(f.ok, false, `files ${JSON.stringify(bad)}`);
      assert.ok(f.errors.some((e) => e.includes("pf") && /files/.test(e)), `files ${JSON.stringify(bad)}`);
      const t = check(planOf([slice({ id: "pt", tests: [bad] })]));
      assert.equal(t.ok, false, `tests ${JSON.stringify(bad)}`);
      assert.ok(t.errors.some((e) => e.includes("pt") && /tests/.test(e)), `tests ${JSON.stringify(bad)}`);
    }
  });

  test("error labels are `slice #<n> (<id>)`, 1-based, so a duplicate id is told apart; an id that is no slice id is quoted (v0.2.2 review L8)", () => {
    const v = check(planOf([slice({ id: "x" }), slice({ id: "x", files: [] })]));
    assert.ok(v.errors.some((e) => e.startsWith("slice #2 (x): files:")), v.errors.join("\n"));
    assert.ok(v.errors.some((e) => e.startsWith("slice #2 (x): id:") && /duplicate/.test(e)));
    assert.ok(!v.errors.some((e) => e.startsWith("slice #1")));
    const e = check(planOf([slice({ id: "" })])).errors;
    assert.ok(e.some((m) => m.startsWith("slice #1 (\"\"):")), e.join("\n"));
  });

  test("a non-canonical path's error says how to fix it", () => {
    const m = (path: string) => check(planOf([slice({ files: [path] })])).errors.join("\n");
    assert.match(m("./src/x.ts"), /write "src\/x\.ts", without "\.\/"/);
    assert.match(m("a//b.ts"), /write "a\/b\.ts"/);
    assert.match(m("a/./b.ts"), /write "a\/b\.ts"/);
    assert.match(m("a/"), /write "a"/);
  });

  test("an absolute path says so (checked before the empty segment)", () => {
    const m = check(planOf([slice({ files: ["/abs/x.ts"] })])).errors.join("\n");
    assert.match(m, /is absolute/);
    assert.doesNotMatch(m, /empty segment/);
  });

  test("paths: a dotfile or a name starting with two dots is fine", () => {
    assert.equal(check(planOf([slice({ files: [".gitignore", "src/..hidden", "a/b.c/d"] })])).ok, true);
  });

  test("an empty or blank slice check is an error", () => {
    for (const c of ["", "  \n"]) {
      const v = check(planOf([slice({ id: "ck", check: c })]));
      assert.ok(v.errors.some((e) => e.includes("ck") && /check/.test(e)), JSON.stringify(c));
    }
  });

  test("suiteCheck: null is fine, an empty string is an error", () => {
    assert.equal(check(planOf([slice()], null)).ok, true);
    assert.equal(check(planOf([slice()], "make test")).ok, true);
    for (const c of ["", "   "]) {
      const v = check(planOf([slice()], c));
      assert.equal(v.ok, false);
      assert.ok(v.errors.some((e) => /suiteCheck/.test(e)));
    }
  });

  test("M1 cleanup C: a NUL in a slice id, a path, `check` or `suiteCheck` is an error (q() throws on NUL): exact messages", () => {
    const NUL = "a\u0000b";
    assert.deepEqual(check(planOf([slice({ id: NUL })])).errors, ['slice #1 ("a\\u0000b"): id: "a\\u0000b" does not match ^[a-z0-9][a-z0-9-]{0,23}$']);
    assert.deepEqual(check(planOf([slice({ files: ["src/\u0000.ts"] })])).errors, [
      'slice #1 (s1): files: path "src/\\u0000.ts" contains a NUL character (a shell word cannot hold one)',
    ]);
    assert.deepEqual(check(planOf([slice({ tests: ["test/\u0000.ts"] })])).errors, [
      'slice #1 (s1): tests: path "test/\\u0000.ts" contains a NUL character (a shell word cannot hold one)',
    ]);
    assert.deepEqual(check(planOf([slice({ check: NUL })])).errors, [
      "slice #1 (s1): check: contains a NUL character (a shell word cannot hold one)",
    ]);
    assert.deepEqual(check(planOf([slice()], NUL)).errors, ["suiteCheck: contains a NUL character (a shell word cannot hold one)"]);
  });

  test('M1 cleanup C: `check` and `suiteCheck` that start with "-" or "+" are errors (sh -c would read an option): exact messages', () => {
    for (const c of ["-x", "+x", "--version", "-c true"]) {
      assert.deepEqual(check(planOf([slice({ check: c })])).errors, [
        'slice #1 (s1): check: starts with "-" or "+" (sh -c would read it as an option)',
      ], c);
      assert.deepEqual(check(planOf([slice()], c)).errors, ['suiteCheck: starts with "-" or "+" (sh -c would read it as an option)'], c);
    }
    // only the first character counts: a dash inside, or after a space, is a command
    for (const c of ["npm test -- -x", "x -y", " -x", "./-x", "a+b"]) {
      assert.deepEqual(check(planOf([slice({ check: c })], c)), { ok: true, errors: [], warnings: [] }, c);
    }
  });

  test("switch off: startAtCloud: true is rejected at every tier with the switch message; false is fine", () => {
    const p = planOf([slice({ id: "sc", startAtCloud: true })]);
    for (const t of ["low", "standard", "critical"] as const) {
      const v = check(p, t);
      assert.equal(v.ok, false, t);
      assert.deepEqual(v.errors.filter((e) => /startAtCloud/.test(e)),
        ["slice #1 (sc): startAtCloud: off (workflows.hybrid.startAtCloud is false)"], t);
    }
    for (const t of ["low", "standard", "critical"] as const) {
      assert.equal(check(planOf([slice({ startAtCloud: false })]), t).ok, true, t);
      assert.equal(check(planOf([slice()]), t).ok, true, t);
    }
  });

  test("switch on: startAtCloud below critical is an error; at critical, and false anywhere, it is fine", () => {
    const on = defaultConfig();
    on.workflows.hybrid.startAtCloud = true;
    const p = planOf([slice({ id: "sc", startAtCloud: true })]);
    for (const t of ["low", "standard"] as const) {
      const v = check(p, t, on);
      assert.equal(v.ok, false, t);
      assert.ok(v.errors.some((e) => e.includes("sc") && /startAtCloud/.test(e)), t);
    }
    assert.equal(check(p, "critical", on).ok, true);
    assert.equal(check(planOf([slice({ startAtCloud: false })]), "low", on).ok, true);
  });

  test("estImplLines must be a non-negative integer; 0 is fine (no lower bound)", () => {
    assert.equal(check(planOf([slice({ estImplLines: 0 })])).ok, true);
    assert.equal(check(planOf([slice({ estImplLines: 1 })])).ok, true);
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const v = check(planOf([slice({ id: "el", estImplLines: n })]));
      assert.ok(v.errors.some((e) => e.includes("el") && /estImplLines/.test(e)), String(n));
    }
  });

  test("errors are collected over all slices, not just the first", () => {
    const v = check(planOf([slice({ id: "a", files: [] }), slice({ id: "b", tests: [] })]));
    assert.equal(v.errors.length, 2);
  });
});

// ---- the slice graph (spec §3.2, wired into validatePlan): AC-18, AC-19, NEG-2 ----

describe("validatePlan: the slice graph (spec §3.2; AC-18, AC-19, NEG-2)", () => {
  /** A two-slice plan whose slices own distinct paths, so only the injected `dependsOn` or paths decide. */
  const pair = (a: Partial<Slice> = {}, b: Partial<Slice> = {}): TddPlan =>
    planOf([
      slice({ id: "a", files: ["src/a.ts"], tests: ["test/a.test.ts"], ...a }),
      slice({ id: "b", files: ["src/b.ts"], tests: ["test/b.test.ts"], ...b }),
    ]);

  test("AC-18: validatePlan keeps its four-argument signature", () => {
    assert.equal(validatePlan.length, 4);
  });

  test("AC-18: the graph errors are appended after every existing error, the requirement-coverage errors included", () => {
    const v = validatePlan(
      planOf([
        slice({ id: "a", covers: ["AC-1"], files: ["src/shared.ts"], tests: ["test/a.test.ts"] }),
        slice({ id: "b", covers: ["AC-1"], files: ["src/shared.ts"], tests: ["test/b.test.ts"] }),
      ]),
      defaultConfig(), "standard", ["AC-1", "AC-2"],
    );
    assert.equal(v.ok, false);
    assert.deepEqual(v.errors, [
      'slices: requirement "AC-2" is covered by no slice',
      'slices: "a" and "b" both list "src/shared.ts" (neither depends on the other)',
    ]);
  });

  test("AC-18: a graph error is an error, never a warning: ok is false with it under either onExceed", () => {
    for (const mode of ["warn", "reject"] as const) {
      const v = check(
        planOf([
          slice({ id: "a", files: ["src/same.ts"], tests: ["test/a.test.ts"], estImplLines: 999 }),
          slice({ id: "b", files: ["src/same.ts"], tests: ["test/b.test.ts"] }),
        ]),
        "standard", cfgWith(mode),
      );
      assert.equal(v.ok, false, mode);
      assert.ok(v.errors.includes('slices: "a" and "b" both list "src/same.ts" (neither depends on the other)'), mode);
      assert.deepEqual(v.warnings, mode === "warn" ? ["slice #1 (a): estImplLines: 999 exceeds maxImplLines 400"] : [], mode);
    }
  });

  test("AC-19: omitted dependsOn, `[]` and a valid dependency are all accepted", () => {
    assert.deepEqual(check(pair()), { ok: true, errors: [], warnings: [] });
    assert.deepEqual(check(pair({ b: { dependsOn: [] } })), { ok: true, errors: [], warnings: [] });
    assert.deepEqual(check(pair({ b: { dependsOn: ["a"] } })), { ok: true, errors: [], warnings: [] });
  });

  test("AC-19: the transitive c → b → a case, all three sharing one file, is valid", () => {
    const shared = (id: string, over: Partial<Slice> = {}): Slice =>
      slice({ id, files: ["src/shared.ts"], tests: [`test/${id}.test.ts`], ...over });
    const v = check(planOf([shared("a"), shared("b", { dependsOn: ["a"] }), shared("c", { dependsOn: ["b"] })]));
    assert.deepEqual(v, { ok: true, errors: [], warnings: [] });
  });

  test("AC-19: an unknown dependency: the graph's message, verbatim", () => {
    const v = check(pair({}, { dependsOn: ["zz"] }));
    assert.equal(v.ok, false);
    assert.deepEqual(v.errors, ['slices: dependsOn of "b": unknown slice id "zz"']);
  });

  test("AC-19: a duplicated dependency: `is listed twice`", () => {
    assert.deepEqual(check(pair({}, { dependsOn: ["a", "a"] })).errors, ['slices: dependsOn of "b": "a" is listed twice']);
  });

  test("AC-19: a self dependency: `is the slice itself`, and never a cycle error", () => {
    assert.deepEqual(check(pair({}, { dependsOn: ["b"] })).errors, ['slices: dependsOn of "b": "b" is the slice itself']);
  });

  test("AC-19: a 2-cycle names both ids, ASCII-sorted", () => {
    assert.deepEqual(check(pair({ dependsOn: ["b"] }, { dependsOn: ["a"] })).errors, ['slices: dependsOn has a cycle through "a", "b"']);
  });

  test("AC-19: a 3-cycle names all three ids", () => {
    const v = check(planOf([
      slice({ id: "a", files: ["src/a.ts"], tests: ["test/a.test.ts"], dependsOn: ["b"] }),
      slice({ id: "b", files: ["src/b.ts"], tests: ["test/b.test.ts"], dependsOn: ["c"] }),
      slice({ id: "c", files: ["src/c.ts"], tests: ["test/c.test.ts"], dependsOn: ["a"] }),
    ]));
    assert.deepEqual(v.errors, ['slices: dependsOn has a cycle through "a", "b", "c"']);
  });

  test("AC-19: unordered files/files and files/tests overlaps are rejected", () => {
    const both = 'slices: "a" and "b" both list "src/a.ts" (neither depends on the other)';
    assert.deepEqual(check(pair({ files: ["src/a.ts"] }, { files: ["src/a.ts"] })).errors, [both]);
    assert.deepEqual(check(pair({ files: ["src/a.ts"] }, { tests: ["src/a.ts"] })).errors, [both]);
  });

  test("AC-19: `./src/a.ts` and `src//a.ts` collide as `src/a.ts`: the overlap error stands beside the non-canonical path errors", () => {
    const v = check(planOf([
      slice({ id: "a", files: ["./src/a.ts"], tests: ["test/a.test.ts"] }),
      slice({ id: "b", files: ["src//a.ts"], tests: ["test/b.test.ts"] }),
    ]));
    assert.equal(v.ok, false);
    assert.deepEqual(v.errors, [
      'slice #1 (a): files: path "./src/a.ts" starts with "./": write "src/a.ts", without "./"',
      'slice #2 (b): files: path "src//a.ts" is not canonical (an empty or "." segment): write "src/a.ts"',
      'slices: "a" and "b" both list "src/a.ts" (neither depends on the other)',
    ]);
  });

  test("NEG-2: a duplicate slice id stands alone: one `<at>: id: duplicate slice id` per repeated occurrence, no `slices: duplicate slice id`", () => {
    const v = check(planOf([slice({ id: "x" }), slice({ id: "x" }), slice({ id: "x" })]));
    assert.equal(v.ok, false);
    assert.deepEqual(v.errors, ["slice #2 (x): id: duplicate slice id", "slice #3 (x): id: duplicate slice id"]);
    assert.ok(!v.errors.some((e) => e.startsWith("slices: duplicate slice id")), v.errors.join("\n"));
  });

  test("NEG-2: with a duplicate id the graph is not validated at all: no dependency or overlap error appears", () => {
    const v = check(planOf([
      slice({ id: "x", files: ["src/s.ts"], dependsOn: ["zz"] }),
      slice({ id: "x", files: ["src/s.ts"], dependsOn: ["x"] }),
    ]));
    assert.deepEqual(v.errors, ["slice #2 (x): id: duplicate slice id"]);
  });
});

describe("validatePlan: sizing (spec §5.3)", () => {
  test("8 files and 400 lines: nothing", () => {
    assert.deepEqual(check(planOf([slice({ files: files(8), estImplLines: 400 })])), {
      ok: true,
      errors: [],
      warnings: [],
    });
  });

  test("warn: 9 files is a warning naming the slice and files, the plan stays ok", () => {
    const v = check(planOf([slice({ id: "big", files: files(9) })]));
    assert.equal(v.ok, true);
    assert.deepEqual(v.errors, []);
    assert.equal(v.warnings.length, 1);
    assert.ok(v.warnings[0].includes("big") && /files/.test(v.warnings[0]) && /9/.test(v.warnings[0]));
  });

  test("warn: estImplLines 401 is a warning naming the slice and estImplLines", () => {
    const v = check(planOf([slice({ id: "wide", estImplLines: 401 })]));
    assert.equal(v.ok, true);
    assert.equal(v.warnings.length, 1);
    assert.ok(v.warnings[0].includes("wide") && /estImplLines/.test(v.warnings[0]));
  });

  test("warn: both limits exceeded give two warnings", () => {
    const v = check(planOf([slice({ files: files(9), estImplLines: 401 })]));
    assert.equal(v.warnings.length, 2);
  });

  test("reject: the same sizes are errors, with no warnings", () => {
    const cfg = cfgWith("reject");
    const v1 = check(planOf([slice({ id: "big", files: files(9) })]), "standard", cfg);
    assert.equal(v1.ok, false);
    assert.deepEqual(v1.warnings, []);
    assert.ok(v1.errors.some((e) => e.includes("big") && /files/.test(e)));
    const v2 = check(planOf([slice({ id: "wide", estImplLines: 401 })]), "standard", cfg);
    assert.equal(v2.ok, false);
    assert.ok(v2.errors.some((e) => e.includes("wide") && /estImplLines/.test(e)));
    assert.equal(check(planOf([slice({ files: files(8), estImplLines: 400 })]), "standard", cfg).ok, true);
  });

  test("tests never count toward the file limit", () => {
    const v = check(planOf([slice({ files: files(8), tests: files(30, "test") })]), "standard", cfgWith("reject"));
    assert.deepEqual(v, { ok: true, errors: [], warnings: [] });
  });

  test("mechanical allows 20 files (8 × 2.5), 21 exceeds", () => {
    const cfg = cfgWith("reject");
    assert.equal(check(planOf([slice({ mechanical: true, files: files(20) })]), "standard", cfg).ok, true);
    const v = check(planOf([slice({ id: "mech", mechanical: true, files: files(21) })]), "standard", cfg);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("mech") && /files/.test(e)));
  });

  test("mechanical never relaxes the line limit: 400 ok, 401 warning or error", () => {
    const ok = slice({ mechanical: true, files: files(20), estImplLines: 400 });
    assert.deepEqual(check(planOf([ok])), { ok: true, errors: [], warnings: [] });
    const over = slice({ id: "mw", mechanical: true, files: files(20), estImplLines: 401 });
    assert.equal(check(planOf([over])).warnings.length, 1);
    assert.equal(check(planOf([over]), "standard", cfgWith("reject")).ok, false);
  });

  test("a non-mechanical slice with mechanical: false gets no factor", () => {
    assert.equal(check(planOf([slice({ mechanical: false, files: files(9) })])).warnings.length, 1);
  });

  test("limits follow the config (maxFiles, maxImplLines, mechanicalFactor)", () => {
    const cfg = defaultConfig();
    cfg.slices.maxFiles = 3;
    cfg.slices.maxImplLines = 50;
    cfg.slices.mechanicalFactor = 2;
    assert.equal(validatePlan(planOf([slice({ files: files(3), estImplLines: 50 })]), cfg, "low", IDS).warnings.length, 0);
    assert.equal(validatePlan(planOf([slice({ files: files(4), estImplLines: 51 })]), cfg, "low", IDS).warnings.length, 2);
    assert.equal(validatePlan(planOf([slice({ mechanical: true, files: files(6), estImplLines: 10 })]), cfg, "low", IDS).warnings.length, 0);
    assert.equal(validatePlan(planOf([slice({ mechanical: true, files: files(7), estImplLines: 10 })]), cfg, "low", IDS).warnings.length, 1);
  });

  test("a structural error and a size warning are both reported", () => {
    const v = check(planOf([slice({ id: "mix", check: "", estImplLines: 999 })]));
    assert.equal(v.ok, false);
    assert.equal(v.errors.length, 1);
    assert.equal(v.warnings.length, 1);
  });
});

describe("slugify", () => {
  test("lower-cases, joins words with one dash, drops punctuation", () => {
    assert.equal(slugify("Add X!"), "add-x");
    assert.equal(slugify("  Fix   the__bug (again)  "), "fix-the-bug-again");
    assert.equal(slugify("a--b"), "a-b");
    assert.equal(slugify("v1.2 release"), "v1-2-release");
  });

  test("empty or symbol-only input is `task`", () => {
    assert.equal(slugify(""), "task");
    assert.equal(slugify("  !!! "), "task");
    assert.equal(slugify("日本語"), "task");
  });

  test("at most 40 characters, never ending in a dash", () => {
    const s = slugify("a".repeat(100));
    assert.equal(s, "a".repeat(40));
    const t = slugify(`${"a".repeat(39)} bbbb`);
    assert.equal(t, "a".repeat(39));
    assert.equal(slugify("word ".repeat(30)).length <= 40, true);
  });

  test("non-ASCII letters are separators (ASCII only keeps branch names safe)", () => {
    assert.equal(slugify("Café au lait"), "caf-au-lait");
  });

  test("the output is always a legal slug and idempotent", () => {
    for (const s of ["Add X!", "", "--", "x".repeat(60), "A/B\\C", "tab\tnew\nline", "-lead", "trail-"]) {
      const out = slugify(s);
      assert.match(out, /^[a-z0-9]+(-[a-z0-9]+)*$/, s);
      assert.ok(out.length <= 40, s);
      assert.equal(slugify(out), out, s);
    }
  });
});

describe("isTestPath", () => {
  const sl = slice({ files: ["src/a.ts"], tests: ["spec-dir/only-here.ts"] });

  test("a path in slice.tests is a test whatever the markers say", () => {
    assert.equal(isTestPath("spec-dir/only-here.ts", sl, []), true);
    assert.equal(isTestPath("spec-dir/only-here.ts", sl, MARKERS), true);
    assert.equal(isTestPath("spec-dir/other.ts", sl, []), false);
  });

  test("a slice.tests entry is compared in normalized form", () => {
    assert.equal(isTestPath("t/a.ts", slice({ tests: ["./t/a.ts"] }), []), true);
    assert.equal(isTestPath("./t/a.ts", slice({ tests: ["t/a.ts"] }), []), true);
  });

  test("a `d/` marker matches a whole directory segment, anywhere in the directory", () => {
    for (const p of ["test/x.ts", "pkg/test/x.ts", "a/b/tests/c/x.ts", "src/__tests__/x.ts"]) {
      assert.equal(isTestPath(p, sl, MARKERS), true, p);
    }
  });

  test("a `d/` marker does not match part of a segment, nor the file name", () => {
    for (const p of ["latest/x.ts", "contest/x.ts", "src/attests/x.ts", "src/test", "x/test.ts", "test"]) {
      assert.equal(isTestPath(p, sl, MARKERS), false, p);
    }
  });

  test("another marker matches a substring of the file name only", () => {
    for (const p of ["src/a.test.ts", "a.spec.js", "x/y/foo_test.go", "deep/dir/b.test.tsx"]) {
      assert.equal(isTestPath(p, sl, MARKERS), true, p);
    }
    assert.equal(isTestPath("src/.test.dir/x.ts", sl, [".test."]), false);
    assert.equal(isTestPath("src/a.ts", sl, MARKERS), false);
    assert.equal(isTestPath("contest.ts", sl, MARKERS), false);
  });

  test("a multi-segment directory marker needs those segments in a row", () => {
    assert.equal(isTestPath("src/test/unit/x.ts", sl, ["test/unit/"]), true);
    assert.equal(isTestPath("src/test/int/unit/x.ts", sl, ["test/unit/"]), false);
  });

  test("an empty marker matches nothing; no markers, only slice.tests count", () => {
    assert.equal(isTestPath("src/a.ts", sl, [""]), false);
    assert.equal(isTestPath("test/x.ts", sl, []), false);
  });
});

/** A git diff section for one file: `lines` are the hunk's body lines, verbatim. */
const section = (path: string, body: string[], head: string[] = []): string =>
  [
    `diff --git a/${path} b/${path}`,
    ...head,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,3 +1,3 @@`,
    ...body,
  ].join("\n") + "\n";

describe("countImplLines", () => {
  const sl = slice({ files: ["src/a.ts"], tests: ["test/a.test.ts"] });

  test("an empty diff is 0", () => {
    assert.equal(countImplLines("", sl, MARKERS), 0);
  });

  test("added and removed lines of a non-test file count, context lines do not", () => {
    const d = section("src/a.ts", [" keep", "-old1", "-old2", "+new1", "+new2", "+new3", " keep"]);
    assert.equal(countImplLines(d, sl, MARKERS), 5);
  });

  test("test files (slice.tests or a marker) are left out", () => {
    const d =
      section("src/a.ts", ["+x", "+y"]) +
      section("test/a.test.ts", ["+t1", "+t2", "+t3"]) +
      section("other/b.spec.ts", ["+t1"]) +
      section("pkg/test/c.ts", ["-t1"]);
    assert.equal(countImplLines(d, sl, MARKERS), 2);
  });

  test("a test-only diff is 0", () => {
    assert.equal(countImplLines(section("test/a.test.ts", ["+t1", "+t2"]), sl, MARKERS), 0);
  });

  test("file headers are not lines, but a removed or added line that looks like one is", () => {
    const d = section("src/a.ts", ["--- looks like a header", "+++ so does this", "+real"]);
    assert.equal(countImplLines(d, sl, MARKERS), 3);
  });

  test("`\\ No newline at end of file` is not a line", () => {
    const d = section("src/a.ts", ["-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file"]);
    assert.equal(countImplLines(d, sl, MARKERS), 2);
  });

  test("several hunks of one file add up", () => {
    const d =
      section("src/a.ts", ["+one"]) .trimEnd() + "\n@@ -10,2 +11,3 @@\n ctx\n+two\n+three\n";
    assert.equal(countImplLines(d, sl, MARKERS), 3);
  });

  test("a new file counts its lines, a deleted file its removed lines", () => {
    const added =
      "diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n";
    const deleted =
      "diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-a\n-b\n-c\n";
    assert.equal(countImplLines(added, sl, MARKERS), 2);
    assert.equal(countImplLines(deleted, sl, MARKERS), 3);
  });

  test("a deleted test file is a test file (the deleted side's path decides)", () => {
    const d =
      "diff --git a/test/gone.ts b/test/gone.ts\ndeleted file mode 100644\n--- a/test/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
    assert.equal(countImplLines(d, sl, MARKERS), 0);
  });

  test("a pure rename has no lines; a rename with edits counts the edits, judged by the new path", () => {
    const pure = "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/b.ts\n";
    assert.equal(countImplLines(pure, sl, MARKERS), 0);
    const edited =
      "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to src/b.ts\n--- a/src/a.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-x\n+y\n";
    assert.equal(countImplLines(edited, sl, MARKERS), 2);
    const intoTests =
      "diff --git a/src/a.ts b/test/a.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to test/a.ts\n--- a/src/a.ts\n+++ b/test/a.ts\n@@ -1 +1 @@\n-x\n+y\n";
    assert.equal(countImplLines(intoTests, sl, MARKERS), 0);
  });

  test("a binary file and a mode change have no lines", () => {
    const bin = "diff --git a/src/img.png b/src/img.png\nindex 1..2 100644\nBinary files a/src/img.png and b/src/img.png differ\n";
    const mode = "diff --git a/src/run.sh b/src/run.sh\nold mode 100644\nnew mode 100755\n";
    assert.equal(countImplLines(bin + mode, sl, MARKERS), 0);
  });

  test("a file outside the slice still counts when it is not a test (the measure is the diff's)", () => {
    assert.equal(countImplLines(section("elsewhere/z.ts", ["+a"]), sl, MARKERS), 1);
  });

  test("a body line that starts with `diff --git ` text is a content line", () => {
    const d = section("src/a.ts", ["+diff --git a/test/x b/test/x"]);
    assert.equal(countImplLines(d, sl, MARKERS), 1);
  });
});

describe("countImplLines: paths, prefixes and line endings", () => {
  const sl = slice({ files: ["src/a.ts"], tests: ["spec/a.ts"] });

  test("slice.tests matches through the diff's a/ b/ prefixes (markers = [])", () => {
    assert.equal(countImplLines(section("spec/a.ts", ["+x", "-y"]), sl, []), 0);
    assert.equal(countImplLines(section("spec/b.ts", ["+x", "-y"]), sl, []), 2);
  });

  test("exactly one a/ or b/ is stripped: a real `a/` directory keeps its name", () => {
    const real = slice({ tests: ["a/spec.ts"] });
    assert.equal(countImplLines(section("a/spec.ts", ["+x"]), real, []), 0);
    // only one prefix goes: with a/ and b/ both stripped repeatedly, "a/spec.ts" would equal "spec.ts"
    assert.equal(countImplLines(section("a/spec.ts", ["+x"]), slice({ tests: ["spec.ts"] }), []), 1);
  });

  test("a deletion is judged by its old path, with the a/ prefix stripped", () => {
    const d = "diff --git a/spec/a.ts b/spec/a.ts\ndeleted file mode 100644\n--- a/spec/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    assert.equal(countImplLines(d, sl, []), 0);
  });

  test("an added file: /dev/null is the old side; the b/ prefix is stripped from the new", () => {
    const d = "diff --git a/spec/a.ts b/spec/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/spec/a.ts\n@@ -0,0 +1 @@\n+x\n";
    assert.equal(countImplLines(d, sl, []), 0);
  });

  test("a quoted path with spaces and an escape", () => {
    const t = slice({ tests: ["my spec/a\tb.ts"] });
    const d = 'diff --git "a/my spec/a\\tb.ts" "b/my spec/a\\tb.ts"\n--- "a/my spec/a\\tb.ts"\n+++ "b/my spec/a\\tb.ts"\n@@ -1 +1 @@\n-x\n+y\n';
    assert.equal(countImplLines(d, t, []), 0);
    assert.equal(countImplLines(d, slice({ tests: [] }), []), 2);
  });

  test("an unquoted path with a space: git adds a tab after it on ---/+++", () => {
    const t = slice({ tests: ["my spec/a.ts"] });
    const d = "diff --git a/my spec/a.ts b/my spec/a.ts\n--- a/my spec/a.ts\t\n+++ b/my spec/a.ts\t\n@@ -1 +1 @@\n-x\n+y\n";
    assert.equal(countImplLines(d, t, []), 0);
  });

  test("CRLF line endings count like LF", () => {
    const d = section("src/a.ts", [" c", "-x", "+y"]).replace(/\n/g, "\r\n");
    assert.equal(countImplLines(d, sl, []), 2);
    assert.equal(countImplLines(section("spec/a.ts", ["+y"]).replace(/\n/g, "\r\n"), sl, []), 0);
  });
});

describe("parseDiff", () => {
  test("an empty diff, or text before the first `diff --git`, has no files", () => {
    assert.deepEqual(parseDiff(""), []);
    assert.deepEqual(parseDiff("noise\n@@ -1 +1 @@\n+x\n"), []);
  });

  test("one file: paths, hunk headers, lines with their kinds and text", () => {
    const d = section("src/a.ts", [" keep", "-old", "+new"]) + "@@ -20,2 +20,2 @@ fn()\n ctx\n+more\n";
    assert.deepEqual(parseDiff(d), [
      {
        oldPath: "src/a.ts",
        newPath: "src/a.ts",
        path: "src/a.ts",
        binary: false,
        hunks: [
          {
            header: "@@ -1,3 +1,3 @@",
            lines: [{ kind: " ", text: "keep" }, { kind: "-", text: "old" }, { kind: "+", text: "new" }],
          },
          { header: "@@ -20,2 +20,2 @@ fn()", lines: [{ kind: " ", text: "ctx" }, { kind: "+", text: "more" }] },
        ],
      },
    ]);
  });

  test("an added file has no old path, a deleted file no new path; `path` is the new, else the old", () => {
    const added = parseDiff("diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+x\n");
    assert.deepEqual([added[0].oldPath, added[0].newPath, added[0].path], [null, "n.ts", "n.ts"]);
    const gone = parseDiff("diff --git a/o.ts b/o.ts\ndeleted file mode 100644\n--- a/o.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n");
    assert.deepEqual([gone[0].oldPath, gone[0].newPath, gone[0].path], ["o.ts", null, "o.ts"]);
  });

  test("an empty added or deleted file (no ---/+++) still has the right sides", () => {
    const e = parseDiff("diff --git a/e.ts b/e.ts\nnew file mode 100644\nindex 0000000..e69de29\n");
    assert.deepEqual([e[0].oldPath, e[0].newPath, e[0].path, e[0].hunks], [null, "e.ts", "e.ts", []]);
    const g = parseDiff("diff --git a/e.ts b/e.ts\ndeleted file mode 100644\nindex e69de29..0000000\n");
    assert.deepEqual([g[0].oldPath, g[0].newPath, g[0].path], ["e.ts", null, "e.ts"]);
  });

  test("a pure rename: both paths from the rename lines, no hunks", () => {
    const f = parseDiff("diff --git a/src/a.ts b/lib/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to lib/b.ts\n");
    assert.deepEqual(f, [{ oldPath: "src/a.ts", newPath: "lib/b.ts", path: "lib/b.ts", binary: false, hunks: [] }]);
  });

  test("a quoted pure rename: escapes decoded, spaces kept", () => {
    const d = 'diff --git "a/s p/\\303\\251.ts" "b/t q/x.ts"\nsimilarity index 100%\nrename from "s p/\\303\\251.ts"\nrename to "t q/x.ts"\n';
    const f = parseDiff(d)[0];
    assert.deepEqual([f.oldPath, f.newPath, f.path], ["s p/é.ts", "t q/x.ts", "t q/x.ts"]);
  });

  test("a rename with edits: ---/+++ give the sides", () => {
    const d = "diff --git a/src/a.ts b/lib/b.ts\nrename from src/a.ts\nrename to lib/b.ts\n--- a/src/a.ts\n+++ b/lib/b.ts\n@@ -1 +1 @@\n-x\n+y\n";
    const f = parseDiff(d)[0];
    assert.deepEqual([f.oldPath, f.newPath, f.hunks.length], ["src/a.ts", "lib/b.ts", 1]);
  });

  test("binary: flagged, no hunks, paths from the `diff --git` line", () => {
    const f = parseDiff("diff --git a/img/x.png b/img/x.png\nindex 1..2 100644\nBinary files a/img/x.png and b/img/x.png differ\n");
    assert.deepEqual(f, [{ oldPath: "img/x.png", newPath: "img/x.png", path: "img/x.png", binary: true, hunks: [] }]);
    const g = parseDiff("diff --git a/b.bin b/b.bin\nindex 1..2 100644\nGIT binary patch\nliteral 4\nLcmZQz00000\n\n");
    assert.equal(g[0].binary, true);
    assert.deepEqual(g[0].hunks, []);
  });

  test("the `diff --git` line alone: equal halves split correctly, spaces and ` b/` in the name included", () => {
    const f = parseDiff("diff --git a/x b/y z b/x b/y z\nnew mode 100755\nold mode 100644\n")[0];
    assert.equal(f.path, "x b/y z");
    const g = parseDiff("diff --git a/my dir/f.sh b/my dir/f.sh\nold mode 100644\nnew mode 100755\n")[0];
    assert.deepEqual([g.oldPath, g.newPath], ["my dir/f.sh", "my dir/f.sh"]);
    const h = parseDiff('diff --git "a/q\\"x.sh" "b/q\\"x.sh"\nold mode 100644\nnew mode 100755\n')[0];
    assert.equal(h.path, 'q"x.sh');
    const i = parseDiff('diff --git a/x.sh "b/\\303\\251.sh"\nold mode 100644\nnew mode 100755\n')[0];
    assert.deepEqual([i.oldPath, i.newPath], ["x.sh", "é.sh"]);
  });

  test("C-escapes in quoted paths: octal bytes as UTF-8, \\\", \\\\, \\t, \\n", () => {
    const q = (esc: string) => parseDiff(`diff --git "a/${esc}" "b/${esc}"\n--- "a/${esc}"\n+++ "b/${esc}"\n@@ -1 +1 @@\n+x\n`)[0].path;
    assert.equal(q("caf\\303\\251.ts"), "café.ts");
    assert.equal(q("\\346\\227\\245\\346\\234\\254.ts"), "日本.ts");
    assert.equal(q("\\360\\237\\230\\200.ts"), "😀.ts");
    assert.equal(q('a\\"b.ts'), 'a"b.ts');
    assert.equal(q("a\\\\b.ts"), "a\\b.ts");
    assert.equal(q("a\\tb.ts"), "a\tb.ts");
    assert.equal(q("a\\nb.ts"), "a\nb.ts");
    assert.equal(q("a\\377b.ts"), "a\ufffdb.ts"); // an invalid UTF-8 byte
  });

  test("a tab suffix after ---/+++ is not part of the path; so is a quoted path's", () => {
    const f = parseDiff('diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\t\n+++ b/a b.ts\t2020-01-01\n@@ -1 +1 @@\n+x\n')[0];
    assert.deepEqual([f.oldPath, f.newPath], ["a b.ts", "a b.ts"]);
    const g = parseDiff('diff --git "a/x\\ty" "b/x\\ty"\n--- "a/x\\ty"\t\n+++ "b/x\\ty"\t\n@@ -1 +1 @@\n+x\n')[0];
    assert.equal(g.path, "x\ty");
  });

  test("only a/ and b/ are stripped (documented): a mnemonic prefix or none stays in the path", () => {
    const f = parseDiff("diff --git c/x.ts i/x.ts\n--- c/x.ts\n+++ i/x.ts\n@@ -1 +1 @@\n+y\n")[0];
    assert.deepEqual([f.oldPath, f.newPath], ["c/x.ts", "i/x.ts"]);
    const g = parseDiff("diff --git x.ts x.ts\n--- x.ts\n+++ x.ts\n@@ -1 +1 @@\n+y\n")[0];
    assert.equal(g.path, "x.ts");
  });

  test("CRLF line endings: no `\\r` in paths, headers or line text", () => {
    const d = section("src/a.ts", ["-x", "+y"]).replace(/\n/g, "\r\n");
    const f = parseDiff(d)[0];
    assert.equal(f.path, "src/a.ts");
    assert.equal(f.hunks[0].header, "@@ -1,3 +1,3 @@");
    assert.deepEqual(f.hunks[0].lines, [{ kind: "-", text: "x" }, { kind: "+", text: "y" }]);
  });

  test("body lines that look like headers stay body lines; `\\ No newline` is dropped; blank lines too", () => {
    const d = section("src/a.ts", ["--- h", "+++ h", "+diff --git a/z b/z", "+@@ -1 +1 @@", "\\ No newline at end of file", "", " c"]);
    const f = parseDiff(d);
    assert.equal(f.length, 1);
    assert.deepEqual(f[0].hunks[0].lines.map((l) => l.kind + l.text), ["--- h", "+++ h", "+diff --git a/z b/z", "+@@ -1 +1 @@", " c"]);
  });

  test("`\\ No newline at end of file` flags the line before it (noNewlineAtEof), in either diff terminator", () => {
    const body = ["-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file", " c"];
    const want = [{ kind: "-", text: "a", noNewlineAtEof: true }, { kind: "+", text: "b", noNewlineAtEof: true }, { kind: " ", text: "c" }];
    assert.deepEqual(parseDiff(section("src/a.ts", body))[0].hunks[0].lines, want);
    assert.deepEqual(parseDiff(section("src/a.ts", body).replace(/\n/g, "\r\n"))[0].hunks[0].lines, want);
    // no line before it in the hunk: nothing to flag; flags never leak into the next hunk
    const d = section("src/a.ts", ["\\ No newline at end of file", "+x"]) + "@@ -9 +9 @@\n+y\n";
    assert.deepEqual(parseDiff(d)[0].hunks.map((h) => h.lines), [[{ kind: "+", text: "x" }], [{ kind: "+", text: "y" }]]);
  });

  test("a content CR (the line's text ended in \\r before the terminator) is the flag `cr`, the text is without it", () => {
    const d = section("src/a.ts", ["-a\r", "+a", " c\r", "\\ No newline at end of file"]);
    assert.deepEqual(parseDiff(d)[0].hunks[0].lines, [
      { kind: "-", text: "a", cr: true },
      { kind: "+", text: "a" },
      { kind: " ", text: "c", cr: true, noNewlineAtEof: true },
    ]);
    // a CRLF-terminated diff: its terminator CR is not content, a content CR (`\r\r\n`) still is
    const crlf = section("src/a.ts", ["-a\r", "+a"]).replace(/\n/g, "\r\n");
    assert.deepEqual(parseDiff(crlf)[0].hunks[0].lines, [{ kind: "-", text: "a", cr: true }, { kind: "+", text: "a" }]);
    assert.equal(parseDiff(crlf)[0].path, "src/a.ts");
  });

  test("CR-only and EOF-only changes still count as their +/- lines", () => {
    const sl2 = slice({ tests: [] });
    assert.equal(countImplLines(section("src/a.ts", ["-a\r", "+a"]), sl2, MARKERS), 2);
    assert.equal(countImplLines(section("src/a.ts", ["-a", "+a", "\\ No newline at end of file"]), sl2, MARKERS), 2);
  });

  test("several files in order", () => {
    const d = section("a.ts", ["+1"]) + section("b.ts", ["+2"]) + section("c.ts", ["+3"]);
    assert.deepEqual(parseDiff(d).map((f) => f.path), ["a.ts", "b.ts", "c.ts"]);
  });
});

// ---- properties over random plans (seeded) ----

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

const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[int(r, 0, xs.length - 1)];

/** A random plan that is valid except for its sizes: 1..8 slices, 1..30 files, estImplLines 0..800. */
function sizedPlan(r: () => number): TddPlan {
  const n = int(r, 1, 8);
  const slices = Array.from({ length: n }, (_, i) =>
    slice({
      id: `s${i}`,
      files: files(int(r, 1, 30), `src/d${i}`),
      tests: files(int(r, 1, 5), `test/d${i}`),
      estImplLines: int(r, 0, 800),
      ...(r() < 0.4 ? { mechanical: true } : {}),
    })
  );
  return planOf(slices, r() < 0.5 ? null : "make test");
}

/** A random plan that is valid except for its sizes, plus a random mix of defects; `defects` names
 * each one injected: the slice's 1-based number (0 for the plan) and a pattern its error must match. */
function dirtyPlan(r: () => number, tier: Tier): { plan: TddPlan; defects: { n: number; field: RegExp }[] } {
  const plan = sizedPlan(r);
  const defects: { n: number; field: RegExp }[] = [];
  if (r() < 0.1) {
    plan.slices = [];
    return { plan, defects: [{ n: 0, field: /^slices:/ }] };
  }
  plan.slices.forEach((s, i) => {
    const n = i + 1;
    if (r() < 0.15) {
      s.id = pick(r, ["", "A", "x y", "a_b"]);
      defects.push({ n, field: /: id: .*does not match/ });
    } else if (i > 0 && plan.slices[0].id === "s0" && r() < 0.15) {
      s.id = "s0";
      defects.push({ n, field: /: id: duplicate/ });
    }
    if (r() < 0.15) {
      s.files = [...s.files, pick(r, ["../x", "/abs", "a//b", "./c"])];
      defects.push({ n, field: /: files: path/ });
    }
    if (r() < 0.15) {
      s.files = [];
      const at = defects.findIndex((d) => d.n === n && d.field.source === ": files: path");
      if (at >= 0) defects.splice(at, 1); // the bad path went with the list
      defects.push({ n, field: /: files: is empty/ });
    }
    if (r() < 0.15) {
      s.tests = [];
      defects.push({ n, field: /: tests: is empty/ });
    }
    if (r() < 0.15) {
      s.check = "";
      defects.push({ n, field: /: check: is empty/ });
    }
    if (r() < 0.15 && tier !== "critical") {
      s.startAtCloud = true;
      defects.push({ n, field: /: startAtCloud:/ });
    }
  });
  if (r() < 0.15) {
    plan.suiteCheck = "";
    defects.push({ n: 0, field: /^suiteCheck:/ });
  }
  return { plan, defects };
}

describe("properties over random plans (seeded)", () => {
  const SEEDS = 300;

  test(`${SEEDS} seeds: each injected defect yields an error naming its slice and field; no defect, no error`, () => {
    let injected = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = prng(seed);
      const tier = pick(r, ["low", "standard", "critical"] as const);
      const { plan, defects } = dirtyPlan(r, tier);
      injected += defects.length;
      for (const mode of ["warn", "reject"] as const) {
        const v = validatePlan(plan, cfgWith(mode), tier, IDS);
        for (const d of defects) {
          assert.ok(
            v.errors.some((e) => (d.n === 0 ? true : e.startsWith(`slice #${d.n} (`)) && d.field.test(e)),
            `seed ${seed} ${mode}: no error for ${d.field} of slice ${d.n}: ${v.errors.join(" | ")}`,
          );
        }
        assert.equal(v.ok, defects.length === 0 && (mode === "warn" || v.errors.length === 0), `seed ${seed} ${mode}`);
        if (defects.length > 0) assert.equal(v.ok, false, `seed ${seed} ${mode}: a defect makes ok=false`);
        if (mode === "reject") assert.deepEqual(v.warnings, [], `seed ${seed}`);
      }
      // the same plan without its defects: sizes alone never error in warn mode
      const sized = sizedPlan(prng(seed + 10_000));
      const warn = validatePlan(sized, cfgWith("warn"), tier, IDS);
      assert.deepEqual(warn.errors, [], `seed ${seed}: size alone is no error in warn mode`);
      assert.equal(warn.ok, true, `seed ${seed}`);
      const rej = validatePlan(sized, cfgWith("reject"), tier, IDS);
      assert.equal(rej.errors.length, warn.warnings.length, `seed ${seed}: reject turns each warning into one error`);
      assert.equal(rej.ok, warn.warnings.length === 0, `seed ${seed}`);
    }
    assert.ok(injected > 100, "the generator must inject defects");
  });

  test(`${SEEDS} seeds: the size verdict equals an independent count`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const p = sizedPlan(prng(seed));
      const expected = p.slices.reduce(
        (n, s) =>
          n + (s.files.length > (s.mechanical ? 20 : 8) ? 1 : 0) + (s.estImplLines > 400 ? 1 : 0),
        0,
      );
      assert.equal(validatePlan(p, cfgWith("warn"), "standard", IDS).warnings.length, expected, `seed ${seed}`);
    }
  });

  test(`${SEEDS} seeds: every message names a slice (#n (id)), slices or suiteCheck; the validator is pure`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { plan: p } = dirtyPlan(prng(seed), "low");
      const before = JSON.stringify(p);
      const v = validatePlan(p, defaultConfig(), "low", IDS);
      assert.equal(JSON.stringify(p), before, `seed ${seed}: input unchanged`);
      assert.deepEqual(validatePlan(p, defaultConfig(), "low", IDS), v, `seed ${seed}: deterministic`);
      for (const m of [...v.errors, ...v.warnings]) {
        assert.ok(/^(slices:|suiteCheck:|slice #[1-9][0-9]* \(.*\): [A-Za-z]+)/.test(m), `seed ${seed}: ${m}`);
      }
    }
  });

  test(`${SEEDS} seeds: slugify is ≤ 40, a legal slug or "task", idempotent, "task" only without ASCII alphanumerics`, () => {
    const alphabet = ["a", "Z", "0", "9", " ", "-", "_", "!", "é", "日", "😀", "\t", "\n", "/", ".", "İ", "x"];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = prng(seed);
      const text = Array.from({ length: int(r, 0, 120) }, () => pick(r, alphabet)).join("");
      const out = slugify(text);
      assert.ok(out.length >= 1 && out.length <= 40, `seed ${seed}: ${JSON.stringify(out)}`);
      assert.match(out, /^([a-z0-9]+(-[a-z0-9]+)*)$/, `seed ${seed}`);
      assert.equal(slugify(out), out, `seed ${seed}: idempotent`);
      assert.equal(out === "task", !/[a-z0-9]/.test(text.toLowerCase()), `seed ${seed}`);
    }
  });
});

// ---- generated diffs ----

/** git's quoting of a path (core.quotepath on): C-escapes, non-ASCII bytes as octal; null if git
 * would write it bare. */
function gitQuote(path: string): string | null {
  let out = "";
  let quoted = false;
  for (const b of Buffer.from(path, "utf8")) {
    if (b === 0x22) (out += '\\"'), (quoted = true);
    else if (b === 0x5c) (out += "\\\\"), (quoted = true);
    else if (b === 0x09) (out += "\\t"), (quoted = true);
    else if (b === 0x0a) (out += "\\n"), (quoted = true);
    else if (b < 0x20 || b >= 0x7f) (out += "\\" + b.toString(8).padStart(3, "0")), (quoted = true);
    else out += String.fromCharCode(b);
  }
  return quoted ? `"${out}"` : null;
}
const tok = (p: string): string => {
  const q = gitQuote(p);
  return q ?? p;
};
/** The text after `--- ` / `+++ `: git adds a tab after a bare path that has a space. */
const hdrTok = (p: string): string => {
  const q = gitQuote(p);
  return q ?? (p.includes(" ") ? p + "\t" : p);
};

const DIRS = ["src", "test", "lib", "my dir", "café", "x\ty", 'q"r', "latest", "__tests__", "a", "日本"];
const NAMES = ["a.ts", "b.test.ts", "c.spec.js", "x y.ts", "é.ts", "d_test.go", "plain"];
const BODY_TEXT = ["foo", "-- hdr", "++ hdr", "diff --git a/z b/z", "@@ -1 +1 @@", "", "  indented"];

describe("generated diffs", () => {
  const SEEDS = 300;
  const MARKER_SETS = [[], ["test/", ".test."], MARKERS] as const;

  test(`${SEEDS} seeds: countImplLines = the +/- lines of the non-test files the generator wrote; parseDiff agrees`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = prng(seed);
      const eol = r() < 0.3 ? "\r\n" : "\n";
      const n = int(r, 0, 6);
      const mkPath = () => Array.from({ length: int(r, 0, 2) }, () => pick(r, DIRS)).concat(pick(r, NAMES)).join("/");
      const paths = Array.from({ length: n }, mkPath);
      const sl = slice({ tests: paths.filter(() => r() < 0.3) });
      const markers = pick(r, MARKER_SETS);
      const out: string[] = [];
      const expectedPaths: string[] = [];
      let expected = 0;
      let total = 0;
      for (const p of paths) {
        const kind = pick(r, ["modify", "add", "delete", "binary", "rename", "rename-edit"] as const);
        const q = mkPath();
        const oldP = kind === "rename" || kind === "rename-edit" ? q : p;
        const bodies: string[] = [];
        let plus = 0;
        let minus = 0;
        if (kind !== "binary" && kind !== "rename") {
          for (let h = int(r, 1, 3); h > 0; h--) {
            bodies.push(`@@ -${int(r, 1, 99)},3 +${int(r, 1, 99)},3 @@${r() < 0.5 ? " ctx" : ""}`);
            for (let l = int(r, 1, 8); l > 0; l--) {
              const k = pick(r, ["+", "-", " ", "\\"] as const);
              const text = pick(r, BODY_TEXT);
              if (k === "\\") bodies.push("\\ No newline at end of file");
              else {
                bodies.push(k + text);
                if (k === "+") plus++;
                if (k === "-") minus++;
              }
            }
          }
        }
        const head = [`diff --git ${tok("a/" + oldP)} ${tok("b/" + p)}`];
        if (kind === "add") head.push("new file mode 100644", "--- /dev/null", `+++ ${hdrTok("b/" + p)}`);
        else if (kind === "delete") head.push("deleted file mode 100644", `--- ${hdrTok("a/" + p)}`, "+++ /dev/null");
        else if (kind === "binary") head.push("index 1..2 100644", `Binary files ${"a/" + p} and ${"b/" + p} differ`);
        else if (kind === "rename") head.push("similarity index 100%", `rename from ${tok(oldP)}`, `rename to ${tok(p)}`);
        else {
          if (kind === "rename-edit") head.push("similarity index 80%", `rename from ${tok(oldP)}`, `rename to ${tok(p)}`);
          head.push(`--- ${hdrTok("a/" + oldP)}`, `+++ ${hdrTok("b/" + p)}`);
        }
        out.push(...head, ...bodies);
        const judged = p; // new path; for a deletion the old path is p as well
        expectedPaths.push(judged);
        total += plus + minus;
        if (!isTestPath(judged, sl, markers)) expected += plus + minus;
      }
      const diff = out.join(eol) + (out.length > 0 ? eol : "");
      assert.equal(countImplLines(diff, sl, markers), expected, `seed ${seed}`);
      const parsed = parseDiff(diff);
      assert.deepEqual(parsed.map((f) => f.path), expectedPaths, `seed ${seed}: paths`);
      const lines = parsed.reduce((m, f) => m + f.hunks.reduce((k, h) => k + h.lines.filter((l) => l.kind !== " ").length, 0), 0);
      assert.equal(lines, total, `seed ${seed}: every +/- line is parsed once`);
      assert.ok(countImplLines(diff, sl, markers) <= total, `seed ${seed}`);
    }
  });
});

// ---- scope paths hold no control characters (path-validate: AC-1..AC-7, INV-1..INV-3, NEG-2, NEG-3, CT-1..CT-3) ----

/** The unsafe set as a table over the BMP (no surrogates): C0 and DEL/C1 controls, the line and
 * paragraph separators, the bidirectional overrides and isolates. */
const unsafeCodePoints = (): number[] => {
  const out: number[] = [];
  for (let cp = 0; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 ||
        (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) out.push(cp);
  }
  return out;
};
const hex4 = (cp: number): string => cp.toString(16).toUpperCase().padStart(4, "0");
const CTL_TAIL = "(a scope path is one line of plain text)";

const fieldSlice = (field: "files" | "tests", p: string): Slice =>
  field === "files" ? slice({ files: [p] }) : slice({ tests: [p] });

describe("scope paths hold no control characters", () => {
  test("AC-1: a newline in a path: the exact message, in files and in tests", () => {
    assert.deepEqual(check(planOf([slice({ files: ["src/a\nb.ts"] })])).errors, [
      `slice #1 (s1): files: path "src/a\\nb.ts" contains the control character U+000A ${CTL_TAIL}`,
    ]);
    assert.deepEqual(check(planOf([slice({ tests: ["src/a\nb.ts"] })])).errors, [
      `slice #1 (s1): tests: path "src/a\\nb.ts" contains the control character U+000A ${CTL_TAIL}`,
    ]);
  });

  test("AC-2: every control, separator and bidi character: exactly one error naming its code point", () => {
    for (const cp of [0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]) {
      const c = String.fromCharCode(cp);
      for (const field of ["files", "tests"] as const) {
        const v = check(planOf([fieldSlice(field, `src/a${c}b.ts`)]));
        assert.equal(v.errors.length, 1, `U+${hex4(cp)} in ${field}: ${v.errors.join(" | ")}`);
        assert.ok(
          v.errors[0].endsWith(`contains the control character U+${hex4(cp)} ${CTL_TAIL}`),
          `U+${hex4(cp)} in ${field}: ${v.errors[0]}`,
        );
      }
    }
  });

  test("AC-4: the quoted path holds no raw unsafe character: U+2028 and U+007F", () => {
    const e1 = check(planOf([slice({ files: ["a\u2028b.ts"] })])).errors;
    assert.deepEqual(e1, [`slice #1 (s1): files: path "a\\u2028b.ts" contains the control character U+2028 ${CTL_TAIL}`]);
    assert.ok(!e1[0].includes("\u2028"), "no raw U+2028");
    const e2 = check(planOf([slice({ files: ["a\u007fb.ts"] })])).errors;
    assert.deepEqual(e2, [`slice #1 (s1): files: path "a\\u007fb.ts" contains the control character U+007F ${CTL_TAIL}`]);
    assert.ok(!e2[0].includes("\u007f"), "no raw U+007F");
  });

  test("AC-5: several unsafe characters: the first in string order is named", () => {
    assert.deepEqual(check(planOf([slice({ files: ["a\u202eb\nc"] })])).errors, [
      `slice #1 (s1): files: path "a\\u202eb\\nc" contains the control character U+202E ${CTL_TAIL}`,
    ]);
  });

  test("AC-6: check order: the control character before absolute and `..`, NUL before all", () => {
    assert.deepEqual(check(planOf([slice({ files: ["/abs\n.ts"] })])).errors, [
      `slice #1 (s1): files: path "/abs\\n.ts" contains the control character U+000A ${CTL_TAIL}`,
    ]);
    assert.deepEqual(check(planOf([slice({ files: ["a\n/../b"] })])).errors, [
      `slice #1 (s1): files: path "a\\n/../b" contains the control character U+000A ${CTL_TAIL}`,
    ]);
    assert.deepEqual(check(planOf([slice({ files: ["a\u0000\nb"] })])).errors, [
      'slice #1 (s1): files: path "a\\u0000\\nb" contains a NUL character (a shell word cannot hold one)',
    ]);
  });

  test("AC-7 / NEG-3: paths that were legal stay legal: spaces, zero-width, non-ASCII letters and symbols", () => {
    const okPaths = ["a b/c.ts", "src/é.ts", "src/\u200bx.ts", "src/😀.ts", ".gitignore", "src/..hidden", " lead.ts", "trail.ts "];
    assert.deepEqual(check(planOf([slice({ files: okPaths })])), { ok: true, errors: [], warnings: [] });
    for (const p of [...okPaths, "src/\u200fb.ts", "src/\u061cb.ts", "src/\u200b\u200d.ts"]) {
      assert.equal(pathProblem(p), null, JSON.stringify(p));
    }
  });

  test("NEG-2: a check or suiteCheck holding a tab or newline is still accepted (commandProblem unchanged)", () => {
    assert.deepEqual(check(planOf([slice({ check: "printf 'a\tb'" })])), { ok: true, errors: [], warnings: [] });
    assert.deepEqual(check(planOf([slice()], "echo a\necho b")), { ok: true, errors: [], warnings: [] });
  });

  test("CT-1: pathProblem keeps its signature (string => string | null); quotePath is exported", () => {
    assert.equal(typeof pathProblem, "function");
    assert.equal(typeof quotePath, "function");
    assert.equal(pathProblem("src/a.ts"), null);
    assert.equal(pathProblem(""), "is empty");
    assert.equal(typeof pathProblem("a\u2028b.ts"), "string");
  });

  test("CT-3: every path echo in validatePlan quotes with quotePath: no raw unsafe character in any message", () => {
    const v = check(planOf([slice({ files: ["a\u2028b.ts", "a\u2028b.ts"], tests: ["a\u2028b.ts"] })]));
    assert.ok(v.errors.length >= 3, v.errors.join(" | "));
    for (const e of v.errors) {
      assert.ok(!/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(e), JSON.stringify(e));
      assert.ok(e.includes('"a\\u2028b.ts"'), e);
    }
    assert.ok(v.errors.some((e) => e.includes("is listed twice")), v.errors.join(" | "));
    assert.ok(v.errors.some((e) => e.includes("is in both")), v.errors.join(" | "));
  });

  test("INV-1: exhaustive over the BMP: pathProblem rejects exactly the unsafe code points", () => {
    const unsafe = new Set(unsafeCodePoints());
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const got = pathProblem(`a${String.fromCharCode(cp)}b`);
      if (unsafe.has(cp)) {
        assert.ok(got !== null, `U+${hex4(cp)} must be rejected`);
        if (cp !== 0) {
          assert.equal(got, `contains the control character U+${hex4(cp)} ${CTL_TAIL}`, `U+${hex4(cp)}`);
        }
      } else {
        assert.equal(got, null, `U+${hex4(cp)} must be accepted`);
      }
    }
  });

  test("INV-2 (300 seeds): quotePath round-trips and holds no unsafe character, no newline, no CR", () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
    const pool = [...printable, "\t", "\n", "\r", "\u007f", "\u0085", "\u009b", "\u2028", "\u2029", "\u202a", "\u2066", "é", "😀", "\u200b"];
    for (let seed = 1; seed <= 300; seed++) {
      const r = prng(seed);
      const p = Array.from({ length: int(r, 0, 16) }, () => pick(r, pool)).join("");
      const q = quotePath(p);
      assert.equal(JSON.parse(q), p, `seed ${seed}`);
      assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(q), `seed ${seed}: ${JSON.stringify(q)}`);
    }
  });

  test("INV-3: for paths without DEL, C1, separators or bidi controls, quotePath is JSON.stringify", () => {
    const paths = [
      "src/a.ts", "a b/c.ts", 'q"r/x.ts', "a\\b.ts", "src/é.ts", "src/😀.ts", "", " lead.ts", "trail.ts ",
      "a\tb.ts", "a\nb.ts", "a\rb.ts", ".gitignore", "src/\u200bx.ts", "日本", "src/\u061cb.ts",
    ];
    for (const p of paths) assert.equal(quotePath(p), JSON.stringify(p), JSON.stringify(p));
    const safe = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), "é", "😀", "\u200b"];
    for (let seed = 1; seed <= 200; seed++) {
      const r = prng(seed);
      const p = Array.from({ length: int(r, 0, 12) }, () => pick(r, safe)).join("");
      assert.equal(quotePath(p), JSON.stringify(p), `seed ${seed}: ${JSON.stringify(p)}`);
    }
  });
});

// ---- quoteJson: a whole value as one line of plain text (v0.2.2: the rejected plan a re-plan prompt repeats) ----

/** The characters no quoted text may hold raw (an oracle of its own: C0, DEL and C1, U+2028/U+2029, the bidirectional
 * overrides and isolates). */
const RAW_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe("quoteJson (v0.2.2)", () => {
  const unsafePool = ["\t", "\n", "\r", "\u001b", "\u007f", "\u0085", "\u009b", "\u2028", "\u2029", "\u202a", "\u202e", "\u2066", "\u2069"];
  const safePool = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), "é", "😀", "\u200b", "\u061c"];
  const text = (r: () => number, pool: readonly string[]): string => Array.from({ length: int(r, 0, 12) }, () => pick(r, pool)).join("");
  /** A plan-shaped value: nested objects and arrays, strings, numbers, booleans and null. */
  const value = (r: () => number, pool: readonly string[]) => ({
    slices: Array.from({ length: int(r, 1, 3) }, () => ({
      id: text(r, pool),
      files: Array.from({ length: int(r, 0, 3) }, () => text(r, pool)),
      estImplLines: int(r, 0, 500),
      mechanical: r() < 0.5,
    })),
    suiteCheck: r() < 0.5 ? null : text(r, pool),
  });

  test("round-trips and holds no raw unsafe character (300 seeds)", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const v = value(prng(seed), [...safePool, ...unsafePool]);
      const q = quoteJson(v);
      assert.deepEqual(JSON.parse(q), v, `seed ${seed}`);
      assert.ok(!RAW_UNSAFE.test(q), `seed ${seed}: ${JSON.stringify(q)}`);
    }
  });

  test("is JSON.stringify for a value without DEL, C1, separators or bidi controls (200 seeds)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const v = value(prng(seed), [...safePool, "\t", "\n", "\r", "\u001b"]);
      assert.equal(quoteJson(v), JSON.stringify(v), `seed ${seed}`);
    }
  });

  test("escapes every occurrence as \\u and 4 lower-case hex digits, after a backslash too", () => {
    assert.equal(quoteJson({ p: "a\u2028b\u2028c\u202Ed\u0085e\u007f" }), '{"p":"a\\u2028b\\u2028c\\u202ed\\u0085e\\u007f"}');
    assert.equal(quoteJson(["\\\u2029"]), '["\\\\\\u2029"]');
    assert.deepEqual(JSON.parse(quoteJson(["\\\u2029"])), ["\\\u2029"]);
  });

  test("quotePath is quoteJson of the path, for every BMP character", () => {
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const p = `a${String.fromCharCode(cp)}b`;
      assert.equal(quotePath(p), quoteJson(p), `U+${hex4(cp)}`);
    }
  });
});

// ---- requirement coverage (spec §14.3 X2, AC17) ----

describe("validatePlan: ids in messages (v0.2.2 review L8)", () => {
  /** Raw in a message: any C0, DEL and C1, U+2028/U+2029, the bidi overrides and isolates. */
  const RAW_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  const ids = ["AC-1"];
  const run = (p: TddPlan) => validatePlan(p, defaultConfig(), "standard", ids);

  test("an id that is no slice id is named as quoteJson writes it, in `at` and in the id error; a valid id stays bare", () => {
    const id = "a\u2028- forged\u0085\u202e";
    const q = '"a\\u2028- forged\\u0085\\u202e"';
    assert.deepEqual(run(planOf([slice({ id, covers: ["AC-1"], estImplLines: -1 })])).errors, [
      `slice #1 (${q}): id: ${q} does not match ^[a-z0-9][a-z0-9-]{0,23}$`,
      `slice #1 (${q}): estImplLines: -1 is not a non-negative integer`,
    ]);
    assert.deepEqual(run(planOf([slice({ id: "Alpha", covers: ["AC-1"] })])).errors, [
      'slice #1 ("Alpha"): id: "Alpha" does not match ^[a-z0-9][a-z0-9-]{0,23}$',
    ]);
    assert.deepEqual(run(planOf([slice({ id: "s1", covers: ["AC-1"], estImplLines: -1 })])).errors, ["slice #1 (s1): estImplLines: -1 is not a non-negative integer"]);
  });

  test("a covers id is named as quoteJson writes it (unknown, listed twice)", () => {
    const bad = "AC-1\u2029- forged\u009b";
    assert.deepEqual(run(planOf([slice({ covers: ["AC-1", bad, bad] })])).errors, [
      'slice #1 (s1): covers: unknown requirement id "AC-1\\u2029- forged\\u009b" (the design has AC-1)',
      'slice #1 (s1): covers: unknown requirement id "AC-1\\u2029- forged\\u009b" (the design has AC-1)',
    ]);
    assert.deepEqual(run(planOf([slice({ covers: ["AC-1", "AC-1"] })])).errors, ['slice #1 (s1): covers: id "AC-1" is listed twice']);
  });

  test("no message of validatePlan holds a raw unsafe character, whatever the ids hold", () => {
    for (const cp of [0x01, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]) {
      const c = String.fromCharCode(cp);
      const v = run(planOf([slice({ id: `s${c}1`, covers: [`AC-${c}`], estImplLines: 9999 }), slice({ id: `s${c}1`, covers: ["AC-1"] })]));
      for (const m of [...v.errors, ...v.warnings]) assert.ok(!RAW_UNSAFE.test(m), `U+${cp.toString(16)}: ${JSON.stringify(m)}`);
      assert.ok(v.errors.length >= 3, v.errors.join(" | "));
    }
  });
});

describe("validatePlan: requirement coverage (X2)", () => {
  const ids = ["AC-1", "AC-2", "NEG-1"];
  const all = (over: Partial<Slice> = {}) => slice({ covers: ids, ...over });
  const run = (p: TddPlan, design: readonly string[] = ids) => validatePlan(p, defaultConfig(), "standard", design);

  test("every id known and covered: ok", () => {
    const v = run(planOf([
      slice({ id: "a", covers: ["AC-1", "AC-2"], files: ["src/a.ts"], tests: ["test/a.test.ts"] }),
      slice({ id: "b", covers: ["NEG-1"], files: ["src/b.ts"], tests: ["test/b.test.ts"] }),
    ]));
    assert.deepEqual(v, { ok: true, errors: [], warnings: [] });
  });

  test("an unknown id is named with its slice and field; the message is pinned", () => {
    assert.deepEqual(run(planOf([all({ covers: [...ids, "AC-9"] })])).errors, [
      'slice #1 (s1): covers: unknown requirement id "AC-9" (the design has AC-1, AC-2, NEG-1)',
    ]);
  });

  test("a malformed id is unknown too; unknown ids come in the slice's order", () => {
    const errors = run(planOf([all({ covers: ["ac 1", "AC-1", "AC-2", "NEG-1", "zz"] })])).errors;
    assert.deepEqual(errors.map((e) => e.replace(/ \(the design has.*$/, "")), [
      'slice #1 (s1): covers: unknown requirement id "ac 1"',
      'slice #1 (s1): covers: unknown requirement id "zz"',
    ]);
  });

  test("an uncovered id is named, in design order, after the slice errors", () => {
    assert.deepEqual(run(planOf([slice({ covers: ["AC-2"] })])).errors, [
      'slices: requirement "AC-1" is covered by no slice',
      'slices: requirement "NEG-1" is covered by no slice',
    ]);
  });

  test("two slices may cover one id; a repeated id in one list and an empty list are errors", () => {
    assert.deepEqual(
      run(planOf([all({ id: "a", files: ["src/a.ts"], tests: ["test/a.test.ts"] }), all({ id: "b", files: ["src/b.ts"], tests: ["test/b.test.ts"] })])).errors,
      [],
    );
    assert.deepEqual(run(planOf([all({ covers: [...ids, "AC-1"] })])).errors, ['slice #1 (s1): covers: id "AC-1" is listed twice']);
    assert.ok(run(planOf([all({ covers: [] })])).errors.includes("slice #1 (s1): covers: is empty (need ≥ 1)"));
  });

  test("more than 32 ids in one slice is an error", () => {
    const many = Array.from({ length: 33 }, (_, i) => `AC-${i + 1}`);
    assert.deepEqual(run(planOf([slice({ covers: many })]), many).errors, ["slice #1 (s1): covers: 33 ids exceed 32"]);
  });

  test("no design ids: every id is unknown", () => {
    assert.deepEqual(run(planOf([slice()]), []).errors, [
      'slice #1 (s1): covers: unknown requirement id "AC-1" (the design has no requirements)',
    ]);
  });

  test("property (300 seeds): ok ⇔ covers ⊆ ids ∧ ∪ covers = ids; every defect is named", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = prng(seed);
      const pool = Array.from({ length: int(r, 1, 6) }, (_, i) => `AC-${i + 1}`);
      const universe = [...pool, "AC-90", "NEG-9"];
      const slices = Array.from({ length: int(r, 1, 5) }, (_, i) =>
        slice({
          id: `s${i}`,
          files: [`src/${i}.ts`],
          tests: [`test/${i}.test.ts`],
          covers: Array.from(new Set(Array.from({ length: int(r, 1, 4) }, () => pick(r, universe)))),
        })
      );
      const v = run(planOf(slices), pool);
      const union = new Set(slices.flatMap((s) => s.covers));
      const unknown = [...union].filter((c) => !pool.includes(c));
      const uncovered = pool.filter((c) => !union.has(c));
      assert.equal(v.ok, unknown.length === 0 && uncovered.length === 0, `seed ${seed}`);
      if (v.ok) assert.deepEqual([...union].sort(), [...pool].sort(), `seed ${seed}`);
      for (const u of unknown) assert.ok(v.errors.some((e) => e.includes(`unknown requirement id "${u}"`)), `seed ${seed}`);
      for (const c of uncovered) assert.ok(v.errors.includes(`slices: requirement "${c}" is covered by no slice`), `seed ${seed}`);
    }
  });
});

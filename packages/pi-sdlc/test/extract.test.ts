// The plan-time extractors (AC-4..AC-8, CT-7, CT-8, NEG-3): planned paths and their classification,
// the exact tree/manifest/refs read commands, the reducer from read outputs to witnesses, levels,
// the undecided reason and the byte-stable `score` evidence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_CAP, READ_TIMEOUT_MS, boundedReadCmd, q, readCmd } from "../src/core/commands.ts";
import type { ShellOutput } from "../src/core/commands.ts";
import type { ScoringConfig } from "../src/core/config.ts";
import {
  SURFACES_LABEL,
  TREE_LABEL,
  applyCommand,
  applyRefs,
  applySurfaces,
  applyTree,
  commandLabel,
  commandShell,
  isDocPath,
  markUndecided,
  plannedPaths,
  refsLabel,
  refsShell,
  scoreEvidence,
  scoreOf,
  scoreStart,
  stemOf,
  surfacesShell,
  treeShell,
} from "../src/core/extract.ts";
import { clip } from "../src/core/decode.ts";
import type { ScoreState, SubjectFacts } from "../src/core/extract.ts";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";
import type { TddPlan, Witness } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { Rng } from "./support/sim.ts";

const CFG = defaultConfig();
const SCORING: ScoringConfig = CFG.workflows.hybrid.scoring;
const MARKERS = CFG.review.testPathMarkers;
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MANIFEST_PATH = ".pi-sdlc/surfaces.json";

/** A plan from `{files, tests}` pairs; the slices carry neutral model text. */
function plan(slices: readonly { files: readonly string[]; tests: readonly string[] }[]): TddPlan {
  return {
    slices: slices.map((s, i) => ({
      id: `s${i + 1}`,
      goal: "goal",
      files: [...s.files],
      tests: [...s.tests],
      check: "true",
      estImplLines: 10,
      covers: ["AC-1"],
    })),
    suiteCheck: null,
  };
}

const out = (stdout: string, exitCode: number | null = 0): ShellOutput => ({ exitCode, stdout, stderr: "" });
/** `git ls-tree -r -z --name-only` output: every path NUL-terminated. */
const treeOut = (...paths: readonly string[]): ShellOutput => out(paths.length === 0 ? "" : `${paths.join("\0")}\0`);
/** `git grep -l -z` output: every entry `<rev>:<path>` NUL-terminated. */
const grepOut = (...paths: readonly string[]): ShellOutput =>
  out(paths.length === 0 ? "" : `${paths.map((p) => `${HEAD}:${p}`).join("\0")}\0`);
const entry = (glob: string, kind: string, level: number): Record<string, unknown> => ({ glob, kind, level });
const manifest = (entries: readonly Record<string, unknown>[]): string =>
  JSON.stringify({ version: 1, surfaces: entries });

/** The CT-8 witness sort: kind order, then planned-path order, then rule order (surface < command < fan_in < tests). */
const RULE_ORDER: Record<string, number> = { surface: 0, command: 1, fan_in: 2, tests: 3 };
const plannedOrder = (planned: readonly string[]): Map<string, number> =>
  new Map(planned.map((p, i) => [p, i]));
function sortTuple(planned: readonly string[]): (w: Witness) => [number, number, number] {
  const order = plannedOrder(planned);
  return (w) => [RISK_SIGNAL_KINDS.indexOf(w.kind), order.get(w.path) ?? -1, RULE_ORDER[w.rule] ?? -1];
}
const sorted = (planned: readonly string[], ws: readonly Witness[]): Witness[] =>
  [...ws].sort((a, b) => {
    const ta = sortTuple(planned)(a);
    const tb = sortTuple(planned)(b);
    return ta[0] - tb[0] || ta[1] - tb[1] || ta[2] - tb[2];
  });

/** Runs the whole read sequence: tree, then the manifest when tracked, then one refs read per remaining basename. */
function runReads(
  p: TddPlan,
  tracked: readonly string[],
  manifestText: string | null,
  refsByBasename: readonly (readonly string[] | null)[],
): ScoreState {
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut(...tracked), MARKERS);
  if (manifestText !== null) st = applySurfaces(st, out(manifestText));
  for (const refs of refsByBasename) {
    if (st.undecided !== null) break;
    st = applyRefs(st, grepOut(...(refs ?? [])), HEAD, SCORING, MARKERS);
  }
  return st;
}

const subjectsOf = (st: ScoreState): SubjectFacts[] => st.subjects;

// ---------------------------------------------------------------- AC-5: planned paths and classification

test("AC-5: planned paths are every slice's files then tests, in plan order, normalised, first occurrence kept", () => {
  const p = plan([
    { files: ["src/a.ts", "./src/b.ts", "src//b.ts"], tests: ["test/a.test.ts", "src/a.ts"] },
    { files: ["src/b.ts", "src/c.ts"], tests: ["test/c.test.ts"] },
  ]);
  assert.deepEqual(plannedPaths(p), [
    "src/a.ts", "src/b.ts", "test/a.test.ts", "src/c.ts", "test/c.test.ts",
  ]);
});

test("AC-5: a planned path is a test iff some slice lists it or a marker hits it; a doc iff its extension is in docExtensions", () => {
  const p = plan([{
    files: ["src/a.ts", "src/foo.test.ts", "docs/notes.md", "src/noext"],
    tests: ["spec/thing.ts"],
  }]);
  const st = scoreStart(p, SCORING, MARKERS);
  assert.deepEqual(st.planned, ["src/a.ts", "src/foo.test.ts", "docs/notes.md", "src/noext", "spec/thing.ts"]);
  // src/foo.test.ts hits the ".test." marker; spec/thing.ts is listed in a slice's tests
  assert.deepEqual(st.tests, ["src/foo.test.ts", "spec/thing.ts"]);
  assert.deepEqual(st.docs, ["docs/notes.md"]);
});

test("AC-5/AC-7: isDocPath and stemOf handle the dot-at-index-0 and last-dot rules", () => {
  const ext = SCORING.docExtensions;
  assert.ok(isDocPath("docs/notes.md", ext));
  assert.ok(isDocPath("a.test.md", ext)); // the last dot is before "md"
  assert.ok(!isDocPath(".md", ext)); // the only dot is at index 0: no extension
  assert.ok(!isDocPath("src/a.ts", ext));
  assert.ok(!isDocPath("noext", ext));
  assert.ok(!isDocPath("dir.md/file", ext)); // the basename "file" carries no dot
  assert.ok(!isDocPath("x.MD", ext)); // case-sensitive

  assert.equal(stemOf("src/core/plan.ts"), "plan");
  assert.equal(stemOf("test/plan.test.ts"), "plan");
  assert.equal(stemOf("a.b.ts"), "a");
  assert.equal(stemOf(".hidden"), ".hidden");
  assert.equal(stemOf(".hidden.ts"), ".hidden");
  assert.equal(stemOf("noext"), "noext");
});

// ---------------------------------------------------------------- CT-7: the read commands

test("CT-7: the tree, manifest and refs reads are the exact commands with the exact labels, worktree null", () => {
  const tree = treeShell(HEAD);
  assert.equal(tree.label, "score-tree:-:0");
  assert.equal(tree.label, TREE_LABEL);
  assert.equal(tree.worktree, null);
  assert.equal(tree.timeoutMs, READ_TIMEOUT_MS);
  assert.equal(tree.cmd, readCmd(`git ls-tree -r -z --name-only ${HEAD}`).cmd);

  const surfaces = surfacesShell(HEAD);
  assert.equal(surfaces.label, "score-surfaces:-:0");
  assert.equal(surfaces.label, SURFACES_LABEL);
  assert.equal(surfaces.worktree, null);
  assert.equal(surfaces.cmd, readCmd(`git show ${HEAD}:${MANIFEST_PATH}`).cmd);

  assert.equal(refsLabel(0), "score-refs:-:0");
  assert.equal(refsLabel(3), "score-refs:-:3");
  const refs = refsShell(HEAD, "plan.ts");
  assert.equal(refs.label, "score-refs:-:0");
  assert.equal(refs.worktree, null);
  const re = "(^|[^A-Za-z0-9_.-])plan\\.ts([^A-Za-z0-9_]|$)";
  assert.equal(
    refs.cmd,
    readCmd(`git grep -l -z -I -E -e ${q(re)} ${HEAD} --; c=$?; [ $c -le 1 ] || exit $c`).cmd,
  );
});

/** The CT-7 regex, built independently of the implementation. */
function expectedRe(base: string): string {
  const ESCAPED: Record<string, string> = {
    "\\": "\\\\", ".": "\\.", "[": "\\[", "]": "\\]", "{": "\\{", "}": "\\}",
    "(": "\\(", ")": "\\)", "*": "\\*", "+": "\\+", "?": "\\?", "^": "\\^", "$": "\\$", "|": "\\|",
  };
  let body = "";
  for (const ch of base) body += ESCAPED[ch] ?? ch;
  return `(^|[^A-Za-z0-9_.-])${body}([^A-Za-z0-9_]|$)`;
}

test("CT-7: the refs regex escapes \\ . [ ] { } ( ) * + ? ^ $ | and shell-quotes the result with q()", () => {
  for (const base of ["plan.ts", "a+b(c).d", "x\\y", "a.b[c]{d}(e)*f+g?h^i$j|k", "index.ts"]) {
    const shell = refsShell(HEAD, base);
    const inner = `git grep -l -z -I -E -e ${q(expectedRe(base))} ${HEAD} --; c=$?; [ $c -le 1 ] || exit $c`;
    assert.equal(shell.cmd, readCmd(inner).cmd, base);
    assert.equal(shell.label, refsLabel(0), base);
    assert.equal(shell.worktree, null, base);
  }
});

// ---------------------------------------------------------------- AC-4: surface witnesses

test("AC-4: each planned path matching a manifest entry gets one surface witness per matching kind, at the highest level", () => {
  const p = plan([
    { files: ["src/core/plan.ts", "src/a.ts"], tests: ["test/a.test.ts"] },
    { files: ["docs/notes.md"], tests: [] },
  ]);
  const tracked = ["src/core/plan.ts", "src/a.ts", "test/a.test.ts", "docs/notes.md", MANIFEST_PATH];
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut(...tracked), MARKERS);
  assert.equal(st.manifestTracked, true);
  st = applySurfaces(st, out(manifest([
    entry("src/**", "public_or_wire_contract", 1),
    entry("src/core/**", "public_or_wire_contract", 2),
    entry("docs/**", "auth_security_trust", 1),
  ])));
  const surf = st.witnesses.filter((w) => w.rule === "surface");
  // src/core/plan.ts matches both public entries → level 2; docs and tests are matched too; test/a.test.ts matches none
  assert.deepEqual(sorted(plannedPaths(p), surf), [
    { kind: "public_or_wire_contract", level: 2, path: "src/core/plan.ts", rule: "surface", detail: "src/core/**" },
    { kind: "public_or_wire_contract", level: 1, path: "src/a.ts", rule: "surface", detail: "src/**" },
    { kind: "auth_security_trust", level: 1, path: "docs/notes.md", rule: "surface", detail: "docs/**" },
  ]);
});

test("AC-4: the surface detail is the glob of the first manifest entry at the highest matching level", () => {
  const p = plan([{ files: ["src/core/plan.ts"], tests: [] }]);
  const base = (): ScoreState =>
    applyTree(scoreStart(p, SCORING, MARKERS), treeOut("src/core/plan.ts", MANIFEST_PATH), MARKERS);
  // the level-2 entry comes first: detail = the level-2 glob
  let st = applySurfaces(base(), out(manifest([
    entry("src/core/**", "public_or_wire_contract", 2),
    entry("src/**", "public_or_wire_contract", 1),
  ])));
  assert.deepEqual(st.witnesses, [
    { kind: "public_or_wire_contract", level: 2, path: "src/core/plan.ts", rule: "surface", detail: "src/core/**" },
  ]);
  // the level-1 entry comes first: the level is still 2, and the detail is still the level-2 glob
  st = applySurfaces(base(), out(manifest([
    entry("src/**", "public_or_wire_contract", 1),
    entry("src/core/**", "public_or_wire_contract", 2),
  ])));
  assert.deepEqual(st.witnesses, [
    { kind: "public_or_wire_contract", level: 2, path: "src/core/plan.ts", rule: "surface", detail: "src/core/**" },
  ]);
});

test("AC-4: an untracked .pi-sdlc/surfaces.json yields no surface witness and no manifest read", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut("src/a.ts"), MARKERS);
  assert.equal(st.manifestTracked, false);
  assert.deepEqual(subjectsOf(st), [{ path: "src/a.ts", stemTest: false, relatedTest: false }]);
  // the phase skips the manifest read; defensively, applying one adds no witness
  st = applySurfaces(st, out(manifest([entry("src/**", "public_or_wire_contract", 1)])));
  assert.deepEqual(st.witnesses, []);
});

// ---------------------------------------------------------------- AC-6: fan-in

test("AC-6: high_fan_in counts dependents (referencing non-test, non-doc files other than the subject): 4 none, 5 and 9 level 1, 10 level 2", () => {
  const p = plan([{ files: ["src/core/plan.ts"], tests: [] }]);
  const fanIn = (n: number): Witness[] => {
    let st = scoreStart(p, SCORING, MARKERS);
    st = applyTree(st, treeOut("src/core/plan.ts"), MARKERS);
    // the grep output carries the subject itself (subtracted) plus n dependents
    const refs = ["src/core/plan.ts", ...Array.from({ length: n }, (_, i) => `src/dep${i}.ts`)];
    st = applyRefs(st, grepOut(...refs), HEAD, SCORING, MARKERS);
    return st.witnesses.filter((w) => w.rule === "fan_in");
  };
  assert.deepEqual(fanIn(4), []);
  assert.deepEqual(fanIn(5), [
    { kind: "high_fan_in", level: 1, path: "src/core/plan.ts", rule: "fan_in", detail: "5 referencing files" },
  ]);
  assert.deepEqual(fanIn(9), [
    { kind: "high_fan_in", level: 1, path: "src/core/plan.ts", rule: "fan_in", detail: "9 referencing files" },
  ]);
  assert.deepEqual(fanIn(10), [
    { kind: "high_fan_in", level: 2, path: "src/core/plan.ts", rule: "fan_in", detail: "10 referencing files" },
  ]);
});

test("AC-6: dependents exclude the subject, tests and docs", () => {
  const p = plan([{ files: ["src/core/plan.ts"], tests: ["test/plan.test.ts"] }]);
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut("src/core/plan.ts", "test/plan.test.ts", "docs/plan.md"), MARKERS);
  // the subject, a test, a doc and 5 real dependents reference the basename → 5 dependents → level 1
  st = applyRefs(
    st,
    grepOut("src/core/plan.ts", "test/plan.test.ts", "docs/plan.md", "src/d1.ts", "src/d2.ts", "src/d3.ts", "src/d4.ts", "src/d5.ts"),
    HEAD, SCORING, MARKERS,
  );
  assert.deepEqual(st.witnesses.filter((w) => w.rule === "fan_in"), [
    { kind: "high_fan_in", level: 1, path: "src/core/plan.ts", rule: "fan_in", detail: "5 referencing files" },
  ]);
});

test("AC-5: new files, tests and docs never get a fan_in or tests witness", () => {
  // src/new.ts is planned but untracked; docs/d.md is a doc; test/t.ts is a test; src/old.ts is the only subject
  const p = plan([{ files: ["src/new.ts", "docs/d.md", "src/old.ts"], tests: ["test/t.ts"] }]);
  const st = runReads(p, ["src/old.ts", "test/old.test.ts"], null, [[]]);
  // only src/old.ts is a subject (tracked, neither a test nor a doc); its stem test makes it related
  assert.deepEqual(subjectsOf(st).map((s) => s.path), ["src/old.ts"]);
  const score = scoreOf(st, SCORING);
  assert.equal(score.levels["thin_or_missing_tests"], 0);
  // no fan_in or tests witness: new.ts is untracked, d.md is a doc, t.ts is a test
  assert.deepEqual(score.witnesses.filter((w) => w.rule === "fan_in" || w.rule === "tests"), []);
});

// ---------------------------------------------------------------- AC-7: related tests

test("AC-7: a subject has a related test iff a tracked test shares its stem or a referencing file is a test", () => {
  const p = plan([{ files: ["src/plan.ts", "src/other.ts", "src/solo.ts"], tests: [] }]);
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut("src/plan.ts", "src/other.ts", "src/solo.ts", "test/plan.test.ts"), MARKERS);
  // basenames in first-appearance order: plan.ts, other.ts, solo.ts
  st = applyRefs(st, grepOut(), HEAD, SCORING, MARKERS); // plan.ts: no references; the stem test decides
  st = applyRefs(st, grepOut("test/refs.test.ts"), HEAD, SCORING, MARKERS); // other.ts: a referencing test
  st = applyRefs(st, grepOut(), HEAD, SCORING, MARKERS); // solo.ts: no references, no stem test
  const related = Object.fromEntries(st.subjects.map((s) => [s.path, s.relatedTest]));
  assert.equal(related["src/plan.ts"], true); // stem test test/plan.test.ts
  assert.equal(related["src/other.ts"], true); // referencing file test/refs.test.ts
  assert.equal(related["src/solo.ts"], false);
});

test("AC-7: thin_or_missing_tests is 0 when all subjects have a related test, 2 when none, else 1, with a witness per subject lacking one", () => {
  // none related → 2, a witness per subject
  const pNone = plan([{ files: ["src/a.ts", "src/b.ts"], tests: [] }]);
  let st = runReads(pNone, ["src/a.ts", "src/b.ts"], null, [[], []]);
  let score = scoreOf(st, SCORING);
  assert.equal(score.levels["thin_or_missing_tests"], 2);
  assert.deepEqual(sorted(st.planned, score.witnesses.filter((w) => w.rule === "tests")), [
    { kind: "thin_or_missing_tests", level: 2, path: "src/a.ts", rule: "tests", detail: "no related test" },
    { kind: "thin_or_missing_tests", level: 2, path: "src/b.ts", rule: "tests", detail: "no related test" },
  ]);

  // all related (stem tests) → 0, no witness
  const pAll = plan([{ files: ["src/a.ts", "src/b.ts"], tests: [] }]);
  st = runReads(pAll, ["src/a.ts", "src/b.ts", "test/a.test.ts", "test/b.test.ts"], null, [[], []]);
  score = scoreOf(st, SCORING);
  assert.equal(score.levels["thin_or_missing_tests"], 0);
  assert.deepEqual(score.witnesses.filter((w) => w.rule === "tests"), []);

  // mixed → 1, a witness per subject lacking one
  const pMix = plan([{ files: ["src/a.ts", "src/b.ts"], tests: [] }]);
  st = runReads(pMix, ["src/a.ts", "src/b.ts", "test/a.test.ts"], null, [[], []]);
  score = scoreOf(st, SCORING);
  assert.equal(score.levels["thin_or_missing_tests"], 1);
  assert.deepEqual(sorted(st.planned, score.witnesses.filter((w) => w.rule === "tests")), [
    { kind: "thin_or_missing_tests", level: 1, path: "src/b.ts", rule: "tests", detail: "no related test" },
  ]);

  // no subjects → 0, no witness
  const pEmpty = plan([{ files: ["docs/d.md"], tests: [] }]); // a doc is not a subject
  st = runReads(pEmpty, ["docs/d.md"], null, []);
  score = scoreOf(st, SCORING);
  assert.equal(score.levels["thin_or_missing_tests"], 0);
  assert.deepEqual(score.witnesses.filter((w) => w.rule === "tests"), []);
});

// ---------------------------------------------------------------- AC-8: undecided

test("AC-8: a score read that exits non-zero, fails to parse, lacks the grep prefix, or hits a control character makes the score undecided (tier critical)", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  const start = (): ScoreState => scoreStart(p, SCORING, MARKERS);

  // the tree exits non-zero
  let st = applyTree(start(), out("boom", 128), MARKERS);
  assert.ok(st.undecided !== null && st.undecided.startsWith("git ls-tree"), String(st.undecided));
  assert.equal(scoreOf(st, SCORING).tier, "critical");

  // the tree's effect failed with a code other than CANCELLED: the phase marks it undecided
  st = markUndecided(start(), "git ls-tree", "UNKNOWN: could not run");
  assert.ok(st.undecided !== null && st.undecided.startsWith("git ls-tree"), String(st.undecided));

  // the manifest read exits non-zero (oversized included)
  st = applySurfaces(applyTree(start(), treeOut("src/a.ts", MANIFEST_PATH), MARKERS), out("", 125));
  assert.ok(st.undecided !== null && st.undecided.startsWith(MANIFEST_PATH), String(st.undecided));

  // the manifest fails to parse
  st = applySurfaces(applyTree(start(), treeOut("src/a.ts", MANIFEST_PATH), MARKERS), out("not json"));
  assert.ok(st.undecided !== null && st.undecided.startsWith(MANIFEST_PATH), String(st.undecided));

  // a grep entry lacks the `<launchHead>:` prefix
  st = applyRefs(applyTree(start(), treeOut("src/a.ts"), MARKERS), out("src/a.ts"), HEAD, SCORING, MARKERS);
  assert.ok(st.undecided !== null && st.undecided.startsWith("git grep a.ts"), String(st.undecided));

  // a subject basename carries a C0 character
  const pC0 = plan([{ files: ["src/a\u0001.ts"], tests: [] }]);
  st = applyTree(scoreStart(pC0, SCORING, MARKERS), treeOut("src/a\u0001.ts"), MARKERS);
  assert.ok(st.undecided !== null && st.undecided.startsWith("git grep "), String(st.undecided));
  assert.equal(scoreOf(st, SCORING).tier, "critical");
});

test("AC-8: once undecided, the remaining reads are skipped (applying one changes nothing)", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  let st = applyTree(scoreStart(p, SCORING, MARKERS), treeOut("src/a.ts", MANIFEST_PATH), MARKERS);
  st = applySurfaces(st, out("bad json")); // undecided at the manifest
  assert.ok(st.undecided !== null);
  const before = st.witnesses;
  st = applyRefs(st, grepOut("src/x.ts"), HEAD, SCORING, MARKERS); // a later read is a no-op
  assert.deepEqual(st.witnesses, before);
  assert.ok(st.undecided !== null);
});

test("AC-8: the undecided reason has at most 1024 bytes, whichever read gives it; one that fits is kept byte for byte", () => {
  const start = (file = "src/a.ts"): ScoreState => applyTree(scoreStart(plan([{ files: [file], tests: [] }]), SCORING, MARKERS), treeOut(file, MANIFEST_PATH), MARKERS);
  const byManifest = (key: string): string | null => applySurfaces(start(), out(JSON.stringify({ version: 1, surfaces: [], [key]: 1 }))).undecided;
  const byCommand = (key: string): string | null => applyCommand(start(), out(JSON.stringify({ version: 1, witnesses: [], [key]: 1 })), "scan").undecided;
  const long = `${"d".repeat(3000)}.ts`;
  const cases: [string | null, prefix: string, fill: string][] = [
    [byManifest("k".repeat(1_000_000)), `${MANIFEST_PATH}: ${MANIFEST_PATH}: `, "k"],
    [byCommand("k".repeat(1_000_000)), "command scan: ", "k"],
    [markUndecided(start(), "git ls-tree", "m".repeat(5000)).undecided, "git ls-tree: ", "m"],
    [applyRefs(start(`src/${long}`), out("", 2), HEAD, SCORING, MARKERS).undecided, "git grep ", "d"],
  ];
  for (const [reason, prefix, fill] of cases) assert.equal(reason, `${prefix}${fill.repeat(1024 - 3 - prefix.length)}…`, prefix);
  const fits = 1024 - "command scan: : unknown key".length; // in bytes: an é has two
  assert.equal(byCommand("é".repeat(Math.floor(fits / 2))), `command scan: ${"é".repeat(Math.floor(fits / 2))}: unknown key`);
  assert.equal(byCommand("k".repeat(fits)), `command scan: ${"k".repeat(fits)}: unknown key`);
  assert.equal(byCommand("k".repeat(fits + 1)), `${`command scan: ${"k".repeat(fits + 1)}: unknown key`.slice(0, 1024 - 3)}…`);
});

test("AC-8: an undecided score's levels and points come from the witnesses gathered so far", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut("src/a.ts", MANIFEST_PATH), MARKERS);
  st = applySurfaces(st, out(manifest([entry("src/**", "public_or_wire_contract", 1)])));
  st = applyRefs(st, out("boom", 128), HEAD, SCORING, MARKERS); // the refs read fails
  assert.ok(st.undecided !== null && st.undecided.startsWith("git grep a.ts"), String(st.undecided));
  const score = scoreOf(st, SCORING);
  assert.equal(score.tier, "critical"); // undecided fails toward the higher tier
  assert.equal(score.levels["public_or_wire_contract"], 1); // from the surface witness gathered before the failure
  assert.equal(score.score, 1); // the default weight of public_or_wire_contract at level 1
  assert.deepEqual(score.witnesses, [
    { kind: "public_or_wire_contract", level: 1, path: "src/a.ts", rule: "surface", detail: "src/**" },
  ]);
});

// ---------------------------------------------------------------- F3: the configured witness commands

/** A witness as a command prints it. */
const printed = (kind: string, level: number, path: string, detail = "why"): Record<string, unknown> => ({ kind, level, path, rule: "command", detail });
const docOut = (...witnesses: readonly unknown[]): ShellOutput => out(JSON.stringify({ version: 1, witnesses }));
/** A decided score of a plan with `files`, before its reads. */
const scoring = (...files: string[]): ScoreState => scoreStart(plan([{ files, tests: [] }]), SCORING, MARKERS);

test("CT-3, NEG-1: a command is a read that ends itself after 120 s, outside every worktree, its text as it is, labelled by its position", () => {
  assert.equal(commandLabel(0), "score-command:-:0");
  assert.equal(commandLabel(7), "score-command:-:7");
  for (const cmd of ["scan --json", "f() { echo '{}'; }\nf \"$HOME\" # it's"]) {
    assert.deepEqual(commandShell(cmd, 3), { kind: "shell", label: "score-command:-:3", worktree: null, ...boundedReadCmd(cmd, 120000) });
    assert.ok(commandShell(cmd, 3).cmd.includes(`/bin/sh -c ${q(cmd)} >`));
    assert.ok(!commandShell(cmd, 3).cmd.includes("git "), "nothing marks new files");
  }
});

test("AC-12: each witness on a planned path joins the score, named by its command; the others are dropped and leave it decided", () => {
  const st = applyCommand(scoring("src/a.ts", "./src/b.ts"), docOut(
    printed("auth_security_trust", 2, "src/b.ts", "reads a token"),
    printed("auth_security_trust", 2, "src/c.ts"),
    printed("high_fan_in", 1, "src/a.ts", "two\nlines"),
    printed("high_fan_in", 1, "src"),
  ), "tokens");
  assert.deepEqual(st, {
    ...scoring("src/a.ts", "src/b.ts"),
    witnesses: [
      { kind: "auth_security_trust", level: 2, path: "src/b.ts", rule: "command", detail: "tokens: reads a token" },
      { kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "command", detail: "tokens: two\nlines" },
    ],
  });
  for (const none of [docOut(), docOut(printed("auth_security_trust", 2, "src/c.ts"))]) {
    assert.deepEqual(applyCommand(scoring("src/a.ts"), none, "tokens"), scoring("src/a.ts"));
  }
});

test("AC-13, NEG-3: a command that fails, or whose document has any error, undecides the score and adds no witness", () => {
  const surface: Witness = { kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "surface", detail: "src/**" };
  const before: ScoreState = { ...scoring("src/a.ts"), basenames: ["a.ts"], remaining: ["a.ts"], witnesses: [surface] };
  const good = printed("auth_security_trust", 2, "src/a.ts");
  const valid = docOut(good).stdout;
  const cases: [ShellOutput, string][] = [
    [out(valid, 125), `command scan: stdout over ${READ_CAP} bytes`],
    [out(valid, 124), "command scan: timed out after 120 s"],
    [out(valid, 1), "command scan: exited 1"],
    [out(valid, 137), "command scan: exited 137"],
    [out(valid, 126), "command scan: exited 126"],
    [out(valid, 127), "command scan: exited 127"],
    [out(valid, null), "command scan: exited by signal"],
    [out(""), "command scan: (root): not JSON"],
    [out(`scanning ...\n${valid}`), "command scan: (root): not JSON"],
    [docOut(good, { ...good, level: 3 }, 1), "command scan: witnesses.1.level: must be 1 or 2"],
    [out(JSON.stringify({ version: 1, witnesses: [good], "a\nb": 1 })), "command scan: a"],
  ];
  const said = (stderr: string): ShellOutput => ({ exitCode: 127, stdout: "", stderr });
  cases.push(
    [said("reading\nsh: line 1: no-such-scanner: command not found\n \n"), "command scan: exited 127: sh: line 1: no-such-scanner: command not found"],
    [said(" \n"), "command scan: exited 127"],
    [said("10 %\r20 %\rERROR: no database\r\n\u0085"), "command scan: exited 127: ERROR: no database"],
    [said(`\u001b[31m${"x".repeat(900)}`), `command scan: exited 127: ${clip("x".repeat(900), 200)}`],
    [said("Error: boom\n    at f (a.js:1:2)\n\nNode.js v24.1.0\n"), "command scan: exited 127: Error: boom"],
    [said("\u001b[1;31mfail\u001b[0m: 2 \u001b[2K\nNode.js v24.1.0\n"), "command scan: exited 127: fail: 2"],
    [said("Node.js v24.1.0\n\n"), "command scan: exited 127"],
    [said("node:internal/modules/cjs/loader:1568\n  throw err;\n  ^\n\nError: Cannot find module '/nonexistent-n6/x.js'\nRequire stack:\n- /tmp/[eval]\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1564:15)\n    at wrapResolveFilename (node:internal/modules/cjs/loader:1118:27)\n    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1142:10)\n    at resolveForCJSWithHooks (node:internal/modules/cjs/loader:1169:12)\n    at Module._load (node:internal/modules/cjs/loader:1341:5)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:261:19)\n    at Module.require (node:internal/modules/cjs/loader:1674:12)\n    at require (node:internal/modules/helpers:157:16)\n    at [eval]:1:1\n    at runScriptInThisContext (node:internal/vm:219:10) {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: [ '/tmp/[eval]' ]\n}\n\nNode.js v24.22.3\n"), "command scan: exited 127: Error: Cannot find module '/nonexistent-n6/x.js'"],
    [said("node:fs:621\n  return binding.open(\n                 ^\n\nError: ENOENT: no such file or directory, open '/nonexistent-n6/y.txt'\n    at Object.openSync (node:fs:621:18)\n    at Object.readFileSync (node:fs:487:35)\n    at [eval]:1:15\n    at runScriptInThisContext (node:internal/vm:219:10)\n    at node:internal/process/execution:451:12\n    at [eval]-wrapper:6:24\n    at runScriptInContext (node:internal/process/execution:449:60)\n    at evalFunction (node:internal/process/execution:283:30)\n    at evalTypeScript (node:internal/process/execution:295:3)\n    at node:internal/main/eval_string:71:3 {\n  errno: -2,\n  code: 'ENOENT',\n  syscall: 'open',\n  path: '/nonexistent-n6/y.txt'\n}\n\nNode.js v24.22.3\n"), "command scan: exited 127: Error: ENOENT: no such file or directory, open '/nonexistent-n6/y.txt'"],
  );
  assert.equal(READ_CAP, 1048576);
  for (const [output, undecided] of cases) assert.deepEqual(applyCommand(before, output, "scan"), { ...before, remaining: [], undecided }, undecided);
});

test("AC-13: once the score is undecided, a command changes nothing", () => {
  const st = markUndecided(scoring("src/a.ts"), "git ls-tree", "exited 1");
  assert.equal(applyCommand(st, docOut(printed("auth_security_trust", 2, "src/a.ts")), "scan"), st);
  assert.equal(applyCommand(st, out("", 1), "scan"), st);
});

test("INV-2: one witness per kind and path: the highest level, of equal ones the first, where the pair first came", () => {
  const first = applyCommand(scoring("a", "b"), docOut(
    printed("high_fan_in", 1, "a", "1"), printed("high_fan_in", 1, "b", "2"), printed("high_fan_in", 1, "a", "3"), printed("destructive_irreversible", 1, "a", "4"),
  ), "one");
  assert.deepEqual(first.witnesses.map((w) => [w.level, w.path, w.detail]), [[1, "a", "one: 1"], [1, "b", "one: 2"], [1, "a", "one: 4"]]);
  const second = applyCommand(first, docOut(printed("high_fan_in", 2, "a", "5"), printed("high_fan_in", 2, "a", "6"), printed("high_fan_in", 1, "b", "7")), "two");
  assert.deepEqual(second.witnesses.map((w) => [w.level, w.path, w.detail]), [[2, "a", "two: 5"], [1, "b", "one: 2"], [1, "a", "one: 4"]]);
  assert.deepEqual(applyCommand(second, docOut(printed("high_fan_in", 1, "a", "8")), "three"), second);
});

test("INV-2: a command's witness stands beside a surface witness of the same kind and path", () => {
  const surface: Witness = { kind: "high_fan_in", level: 2, path: "a", rule: "surface", detail: "*" };
  const st = applyCommand({ ...scoring("a"), witnesses: [surface] }, docOut(printed("high_fan_in", 1, "a")), "scan");
  assert.deepEqual(st.witnesses, [surface, { kind: "high_fan_in", level: 1, path: "a", rule: "command", detail: "scan: why" }]);
  assert.equal(scoreOf(st, SCORING).levels.high_fan_in, 2);
});

test("INV-2, INV-3: over 300 generated runs of commands: the pairs are those of a plain model, and no level ever falls", () => {
  const rng = new Rng(0xf33);
  const files = ["a", "b", "c"];
  let raised = 0;
  for (let run = 0; run < 300; run++) {
    let st = applyTree(scoring(...files), treeOut(...files.filter(() => rng.chance(0.7))), MARKERS);
    st = { ...st, witnesses: rng.chance(0.5) ? [{ kind: "high_fan_in", level: 1, path: "a", rule: "surface", detail: "*" }] : [] };
    const given = st.witnesses;
    const model = new Map<string, Witness>(); // a Map keeps a key's first position
    for (let i = rng.int(1, 4); i > 0; i--) {
      const name = `c${i}`;
      const ws = Array.from({ length: rng.int(0, 6) }, (_, n) => ({ kind: rng.pick(RISK_SIGNAL_KINDS), level: rng.pick([1, 2] as const), path: rng.pick([...files, "unplanned"]), detail: `${n}` }));
      for (const w of ws.filter((x) => files.includes(x.path))) {
        const key = `${w.kind} ${w.path}`;
        if (w.level > (model.get(key)?.level ?? 0)) model.set(key, { ...w, rule: "command", detail: `${name}: ${w.detail}` });
      }
      const next = applyCommand(st, docOut(...ws.map((w) => ({ ...w, rule: "command" }))), name);
      const [before, after] = [scoreOf(st, SCORING).levels, scoreOf(next, SCORING).levels];
      for (const kind of RISK_SIGNAL_KINDS) {
        assert.ok(after[kind] >= before[kind], `run ${run}: ${kind} fell from ${before[kind]} to ${after[kind]}`);
        if (after[kind] > before[kind]) raised++;
      }
      st = next;
    }
    assert.deepEqual(st.witnesses, [...given, ...model.values()], `run ${run}`);
    assert.equal(st.undecided, null);
  }
  assert.ok(raised > 200, `${raised} levels raised`);
});

// ---------------------------------------------------------------- CT-8: the score evidence

test("CT-8: witnesses are unique by (kind, path, rule) and sorted by kind, then planned path, then rule (surface < command < fan_in < tests)", () => {
  const st: ScoreState = {
    planned: ["src/a.ts", "src/b.ts"],
    tests: [], docs: [], subjects: [], basenames: [], remaining: [],
    undecided: null, manifestTracked: false,
    witnesses: [
      { kind: "thin_or_missing_tests", level: 1, path: "src/b.ts", rule: "tests", detail: "x" },
      { kind: "high_fan_in", level: 2, path: "src/a.ts", rule: "fan_in", detail: "x" },
      { kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "command", detail: "x" },
      { kind: "high_fan_in", level: 1, path: "src/a.ts", rule: "surface", detail: "x" },
      { kind: "thin_or_missing_tests", level: 2, path: "src/b.ts", rule: "command", detail: "x" },
      { kind: "public_or_wire_contract", level: 1, path: "src/b.ts", rule: "surface", detail: "x" },
      { kind: "high_fan_in", level: 2, path: "src/a.ts", rule: "fan_in", detail: "x" }, // a duplicate
    ],
  };
  const score = scoreOf(st, SCORING);
  assert.deepEqual(score.witnesses.map((w) => [w.kind, w.path, w.rule, w.level]), [
    ["high_fan_in", "src/a.ts", "surface", 1],
    ["high_fan_in", "src/a.ts", "command", 1],
    ["high_fan_in", "src/a.ts", "fan_in", 2],
    ["public_or_wire_contract", "src/b.ts", "surface", 1],
    ["thin_or_missing_tests", "src/b.ts", "command", 2],
    ["thin_or_missing_tests", "src/b.ts", "tests", 1],
  ]);
});

test("CT-8: the score evidence is two-space-indented JSON with keys tier, score, thresholds, levels, points, vetoes, undecided, witnesses", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  // test/a.test.ts is a stem test of src/a.ts, so the thin level is 0 and the tier is low
  const st = runReads(p, ["src/a.ts", "test/a.test.ts"], null, [[]]);
  const score = scoreOf(st, SCORING);
  const ev = scoreEvidence(score, SCORING);
  assert.ok(ev.startsWith("{\n  \"tier\": "), ev.slice(0, 30));
  const doc = JSON.parse(ev) as Record<string, unknown>;
  assert.deepEqual(Object.keys(doc), ["tier", "score", "thresholds", "levels", "points", "vetoes", "undecided", "witnesses"]);
  assert.deepEqual(Object.keys(doc.thresholds as object), ["standard", "critical"]);
  assert.deepEqual(Object.keys(doc.levels as object), [...RISK_SIGNAL_KINDS]);
  assert.deepEqual(Object.keys(doc.points as object), [...RISK_SIGNAL_KINDS]);
  assert.equal(doc.tier, "low");
  assert.equal(doc.undecided, null);
  // the same plan and the same read outputs give byte-identical evidence
  assert.equal(ev, scoreEvidence(scoreOf(st, SCORING), SCORING));
});

test("CT-8: each witness in the evidence is {kind, level, path, rule, detail}", () => {
  const p = plan([{ files: ["src/a.ts"], tests: [] }]);
  let st = scoreStart(p, SCORING, MARKERS);
  st = applyTree(st, treeOut("src/a.ts"), MARKERS);
  st = applyRefs(st, grepOut("src/d1.ts", "src/d2.ts", "src/d3.ts", "src/d4.ts", "src/d5.ts"), HEAD, SCORING, MARKERS);
  const ev = scoreEvidence(scoreOf(st, SCORING), SCORING);
  assert.ok(ev.length > 0, "the evidence is non-empty");
  const doc = JSON.parse(ev) as { witnesses: Record<string, unknown>[] };
  assert.ok(doc.witnesses.length > 0);
  for (const w of doc.witnesses) {
    assert.deepEqual(Object.keys(w), ["kind", "level", "path", "rule", "detail"]);
  }
});

// ---------------------------------------------------------------- NEG-3: independence from the design

test("NEG-3: the score never depends on Design.riskSignals, design.tier or the design text — only on the plan's slice paths and the reads", () => {
  const pA = plan([{ files: ["src/a.ts", "src/b.ts"], tests: ["test/a.test.ts"] }]);
  // the same paths under different model text (id, goal, check, covers, suiteCheck): the same evidence
  const pB: TddPlan = {
    slices: [{
      id: "zzz", goal: "a different goal", files: ["src/a.ts", "src/b.ts"], tests: ["test/a.test.ts"],
      check: "false", estImplLines: 999, covers: ["AC-9"],
    }],
    suiteCheck: "other",
  };
  const tracked = ["src/a.ts", "src/b.ts", "test/a.test.ts"];
  const runEvidence = (p: TddPlan): string => {
    let st = scoreStart(p, SCORING, MARKERS);
    st = applyTree(st, treeOut(...tracked), MARKERS);
    st = applyRefs(st, grepOut("src/dep1.ts", "src/dep2.ts", "src/dep3.ts", "src/dep4.ts", "src/dep5.ts"), HEAD, SCORING, MARKERS);
    return scoreEvidence(scoreOf(st, SCORING), SCORING);
  };
  const evA = runEvidence(pA);
  assert.ok(evA.length > 0);
  const doc = JSON.parse(evA) as Record<string, unknown>;
  assert.deepEqual(Object.keys(doc), ["tier", "score", "thresholds", "levels", "points", "vetoes", "undecided", "witnesses"]);
  assert.ok((doc.witnesses as unknown[]).length > 0);
  // a Design with alarming risk signals is never an input: none of it reaches the evidence
  assert.ok(!evA.includes("SECRET") && !evA.includes("UNIQUE_RATIONALE_TEXT"));
  // byte-identical across repeated runs with the same plan and reads
  assert.equal(evA, runEvidence(pA));
  // and the model text other than the slice paths changes nothing
  assert.equal(evA, runEvidence(pB));
});
// ---------------------------------------------------------------- F4b: what the rules could not see

const BLIND = [
  "public_or_wire_contract", "auth_security_trust", "schema_serialization_migration", "concurrency_unsafe_ffi", "destructive_irreversible",
];

test("F4b AC-7: without a tracked manifest and a configured command the five other kinds are unmeasured", () => {
  const start = scoreStart(plan([{ files: ["src/a.ts"], tests: [] }]), SCORING, MARKERS);
  const scoreWith = (tracked: string[], scoring: ScoringConfig) => scoreOf(applyTree(start, treeOut(...tracked), MARKERS), scoring);
  const command = { ...SCORING, commands: [{ name: "scan", cmd: "true" }] };

  assert.deepEqual(scoreWith(["src/a.ts"], SCORING).unmeasured, BLIND);
  assert.deepEqual(scoreWith(["src/a.ts"], { ...SCORING, commands: [] }).unmeasured, BLIND);
  assert.deepEqual(scoreWith(["src/a.ts", MANIFEST_PATH], SCORING).unmeasured, []);
  assert.deepEqual(scoreWith(["src/a.ts"], command).unmeasured, []);
});

test("F4b AC-7: unmeasured changes no score, veto or tier, and is not in the score evidence", () => {
  const state = applyTree(scoreStart(plan([{ files: ["src/a.ts"], tests: [] }]), SCORING, MARKERS), treeOut("src/a.ts"), MARKERS);
  const blind = scoreOf(state, SCORING);
  const seen = scoreOf({ ...state, manifestTracked: true }, SCORING);
  assert.deepEqual({ ...blind, unmeasured: [] }, seen);
  assert.equal(scoreEvidence(blind, SCORING), scoreEvidence(seen, SCORING));
});

test("F4b: while the tree is not read nobody knows what was measured: unmeasured is null, commands configured or not", () => {
  const start = scoreStart(plan([{ files: ["src/a.ts"], tests: [] }]), SCORING, MARKERS);
  const unread: [string, ScoreState][] = [
    ["git ls-tree exited", applyTree(start, out("", 128), MARKERS)],
    ["the effect failed", markUndecided(start, "git ls-tree", "SHELL_FAILED: spawn error")],
  ];
  for (const [name, state] of unread) {
    for (const scoring of [SCORING, { ...SCORING, commands: [{ name: "scan", cmd: "true" }] }]) {
      const score = scoreOf(state, scoring);
      assert.deepEqual([score.tier, score.unmeasured], ["critical", null], name);
    }
  }
});

test("F4b: with a declared source and an undecided score nobody knows what was measured; without one the five kinds stay unmeasured", () => {
  const start = scoreStart(plan([{ files: ["src/a.ts"], tests: [] }]), SCORING, MARKERS);
  const read = (...tracked: string[]) => applyTree(start, treeOut(...tracked), MARKERS);
  const commands = { ...SCORING, commands: [{ name: "scan", cmd: "true" }] };
  const declared: [string, ScoreState, ScoringConfig][] = [
    ["an invalid manifest", applySurfaces(read("src/a.ts", MANIFEST_PATH), out("{")), SCORING],
    ["a manifest git cannot show", applySurfaces(read("src/a.ts", MANIFEST_PATH), out("", 128)), SCORING],
    ["a command that fails", applyCommand(read("src/a.ts"), out("", 3), "scan"), commands],
    ["a command that times out", applyCommand(read("src/a.ts"), out("", null), "scan"), commands],
  ];
  for (const [name, state, scoring] of declared) {
    const score = scoreOf(state, scoring);
    assert.deepEqual([score.undecided !== null, score.unmeasured], [true, null], name);
  }
  assert.deepEqual(scoreOf(markUndecided(read("src/a.ts"), "git grep a", "exited 2"), SCORING).unmeasured, BLIND);
});

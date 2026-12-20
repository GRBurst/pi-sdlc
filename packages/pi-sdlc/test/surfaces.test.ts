// parseSurfaces (CT-6) and globMatch (INV-5): the strict `.pi-sdlc/surfaces.json` parser and the segment-wise glob matcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { globMatch, parseSurfaces } from "../src/core/surfaces.ts";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";

const P = ".pi-sdlc/surfaces.json";
const ROOT = "(root)";
const err = (path: string, message: string): string => `${P}: ${path}: ${message}`;
const KINDS_MSG = `must be one of ${RISK_SIGNAL_KINDS.join(", ")}`;

/** A valid entry, with the given fields overridden; `undefined` values drop the key from the JSON. */
function entry(o: Record<string, unknown> = {}): Record<string, unknown> {
  return { glob: "src/**", kind: "public_or_wire_contract", level: 1, ...o };
}
/** A valid entry without the named keys. */
function missing(...keys: string[]): Record<string, unknown> {
  const e: Record<string, unknown> = { glob: "src/**", kind: "public_or_wire_contract", level: 1 };
  for (const k of keys) delete e[k];
  return e;
}
const doc = (entries: unknown[], root: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, surfaces: entries, ...root });

// ---------------------------------------------------------------- CT-6: parseSurfaces

test("CT-6: a valid manifest parses to its entries", () => {
  assert.deepEqual(parseSurfaces(doc([])), { ok: true, entries: [] });
  const entries = [
    { glob: "packages/pi-sdlc/src/core/config.ts", kind: "public_or_wire_contract", level: 1 },
    { glob: "modules/**", kind: "public_or_wire_contract", level: 2 },
    { glob: "packages/pi-sdlc/src/core/phase-finalize.ts", kind: "destructive_irreversible", level: 2 },
  ];
  assert.deepEqual(parseSurfaces(doc(entries)), { ok: true, entries });
  const bound = Array.from({ length: 256 }, (_, i) => entry({ glob: `f${i}.ts` }));
  assert.ok(parseSurfaces(doc(bound)).ok, "256 entries is allowed");
});

test("CT-6: unparseable text is `not JSON` at the root", () => {
  for (const text of ["", "not json", "{", '{"version": 1,}', "{} {}", "[],"]) {
    assert.deepEqual(parseSurfaces(text), { ok: false, errors: [err(ROOT, "not JSON")] }, JSON.stringify(text));
  }
});

test("CT-6: a parsed non-object is `must be an object` at the root", () => {
  for (const text of ["[]", '"x"', "null", "3", "true"]) {
    assert.deepEqual(parseSurfaces(text), { ok: false, errors: [err(ROOT, "must be an object")] }, text);
  }
});

test("CT-6: the root has exactly the keys version and surfaces", () => {
  assert.deepEqual(parseSurfaces(doc([], { extra: 1 })), { ok: false, errors: [err("extra", "unknown key")] });
  assert.deepEqual(parseSurfaces(doc([], { version: undefined })), { ok: false, errors: [err("version", "missing")] });
  assert.deepEqual(parseSurfaces(doc([], { surfaces: undefined })), { ok: false, errors: [err("surfaces", "missing")] });
});

test("CT-6: version must be 1", () => {
  for (const v of [0, 2, "1", null, true, 1.5]) {
    assert.deepEqual(parseSurfaces(doc([], { version: v })), { ok: false, errors: [err("version", "must be 1")] }, String(v));
  }
});

test("CT-6: surfaces must have 0..256 entries", () => {
  const many = Array.from({ length: 257 }, (_, i) => entry({ glob: `f${i}` }));
  assert.deepEqual(parseSurfaces(doc(many)), { ok: false, errors: [err("surfaces", "must have 0..256 entries")] });
  for (const s of [{}, "a", 5, null]) {
    assert.deepEqual(
      parseSurfaces(JSON.stringify({ version: 1, surfaces: s })),
      { ok: false, errors: [err("surfaces", "must have 0..256 entries")] },
      JSON.stringify(s),
    );
  }
});

test("CT-6: each entry has exactly glob, kind and level", () => {
  for (const e of [null, "x", 5, true, []]) {
    assert.deepEqual(parseSurfaces(doc([e])), { ok: false, errors: [err("surfaces.0", "must be an object")] }, JSON.stringify(e));
  }
  assert.deepEqual(parseSurfaces(doc([entry({ extra: 1 })])), { ok: false, errors: [err("surfaces.0.extra", "unknown key")] });
  assert.deepEqual(parseSurfaces(doc([missing("glob")])), { ok: false, errors: [err("surfaces.0.glob", "missing")] });
  assert.deepEqual(parseSurfaces(doc([missing("kind")])), { ok: false, errors: [err("surfaces.0.kind", "missing")] });
  assert.deepEqual(parseSurfaces(doc([missing("level")])), { ok: false, errors: [err("surfaces.0.level", "missing")] });
});

test("CT-6: glob must be a relative path of 1..300 chars without . .. or empty segments and none of [ ] { } \\ !", () => {
  const bad = [
    "", "a".repeat(301), "/a/b", "a/", "/a", "./a", "a/./b", "a/../b", "../a", "a//b",
    "[a]", "a[b", "a]b", "a{b", "a}b", "a\\b", "a!b", "!", "\\", "[", "]", "{", "}",
    null, 5, true, {}, [],
  ];
  for (const g of bad) {
    assert.deepEqual(
      parseSurfaces(doc([entry({ glob: g })])),
      { ok: false, errors: [err("surfaces.0.glob", "must be a glob")] },
      JSON.stringify(g),
    );
  }
  const good = ["a", "a/b", "**", "*.ts", "a?b", "src/core/surfaces.ts", "a".repeat(300), "a**b", ".config/x", "a.b.ts"];
  for (const g of good) {
    assert.deepEqual(
      parseSurfaces(doc([entry({ glob: g })])),
      { ok: true, entries: [{ glob: g, kind: "public_or_wire_contract", level: 1 }] },
      JSON.stringify(g),
    );
  }
});

test("CT-6: kind must be one of the seven kinds", () => {
  for (const k of ["nope", "", "High_Fan_In", null, 5, true, {}, []]) {
    assert.deepEqual(
      parseSurfaces(doc([entry({ kind: k })])),
      { ok: false, errors: [err("surfaces.0.kind", KINDS_MSG)] },
      JSON.stringify(k),
    );
  }
  for (const k of RISK_SIGNAL_KINDS) {
    assert.ok(parseSurfaces(doc([entry({ kind: k })])).ok, k);
  }
});

test("CT-6: level must be 1 or 2", () => {
  for (const l of [0, 3, -1, 1.5, "1", "2", null, true, {}, []]) {
    assert.deepEqual(
      parseSurfaces(doc([entry({ level: l })])),
      { ok: false, errors: [err("surfaces.0.level", "must be 1 or 2")] },
      JSON.stringify(l),
    );
  }
  for (const l of [1, 2]) {
    assert.ok(parseSurfaces(doc([entry({ level: l })])).ok, String(l));
  }
});

test("CT-6: every error names the dot path of the offending field", () => {
  const r = parseSurfaces(doc([entry({ glob: "ok.ts" }), { glob: "", kind: "nope", level: 3 }]));
  assert.equal(r.ok, false);
  if (r.ok) return;
  for (const e of [
    err("surfaces.1.glob", "must be a glob"),
    err("surfaces.1.kind", KINDS_MSG),
    err("surfaces.1.level", "must be 1 or 2"),
  ]) {
    assert.ok(r.errors.includes(e), e);
  }
});

// ---------------------------------------------------------------- INV-5: globMatch

test("INV-5: other characters match themselves, whole path, case-sensitively", () => {
  assert.ok(globMatch("src/core/surfaces.ts", "src/core/surfaces.ts"));
  assert.ok(!globMatch("Config.ts", "config.ts"));
  assert.ok(!globMatch("config.ts", "Config.ts"));
  assert.ok(!globMatch("*.ts", "a.tsx"));
  assert.ok(!globMatch("*.ts", "dir/a.ts"));
  assert.ok(!globMatch("a.ts", "src/a.ts"));
  assert.ok(!globMatch("src", "srcx"));
  assert.ok(globMatch("a.b", "a.b"));
  assert.ok(!globMatch("a.b", "axb"));
});

test("INV-5: ? matches exactly one character other than /", () => {
  assert.ok(globMatch("a?c", "abc"));
  assert.ok(!globMatch("a?c", "ac"));
  assert.ok(!globMatch("a?c", "a/c"));
  assert.ok(!globMatch("a?c", "abbc"));
  assert.ok(globMatch("??", "ab"));
  assert.ok(!globMatch("??", "a"));
  assert.ok(!globMatch("?", "/"));
});

test("INV-5: * matches any run (possibly empty) of characters other than /", () => {
  assert.ok(globMatch("*.ts", ".ts"));
  assert.ok(globMatch("*.ts", "a.ts"));
  assert.ok(globMatch("*", "a"));
  assert.ok(!globMatch("*", "a/b"));
  assert.ok(globMatch("a*b", "ab"));
  assert.ok(globMatch("a*b", "axxb"));
  assert.ok(!globMatch("a*b", "a/b"));
  // `*` is a legal character in a path: it is a literal there, and the glob `*` still covers it.
  assert.ok(globMatch("*.ts", "*x.ts"));
  assert.ok(globMatch("src/*.ts", "src/*evil.ts"));
  assert.ok(globMatch("*a", "*ba"));
  assert.ok(globMatch("a*", "a**"));
  assert.ok(!globMatch("*.ts", "*x.tsx"));
});

test("INV-5: a segment of exactly ** matches zero or more whole segments", () => {
  assert.ok(globMatch("**", "a"));
  assert.ok(globMatch("**", "a/b/c"));
  assert.ok(globMatch("a/**/b", "a/b"));
  assert.ok(globMatch("a/**/b", "a/x/b"));
  assert.ok(globMatch("a/**/b", "a/x/y/b"));
  assert.ok(!globMatch("a/**/b", "ax/b"));
  assert.ok(!globMatch("a/**/b", "a/b/c"));
  assert.ok(!globMatch("a/**/b", "b"));
  assert.ok(globMatch("**/*.ts", "a.ts"));
  assert.ok(globMatch("**/*.ts", "x/a.ts"));
  assert.ok(globMatch("**/*.ts", "x/y/a.ts"));
  assert.ok(!globMatch("**/*.ts", "x/a.tsx"));
  assert.ok(globMatch("src/**", "src"));
  assert.ok(globMatch("src/**", "src/a"));
  assert.ok(globMatch("src/**", "src/a/b"));
  assert.ok(!globMatch("src/**", "srcx/a"));
  assert.ok(!globMatch("src/**", "lib/a"));
});

test("INV-5: ** inside a longer segment acts as *", () => {
  assert.ok(globMatch("a**b", "ab"));
  assert.ok(globMatch("a**b", "axxb"));
  assert.ok(!globMatch("a**b", "a/b"));
  assert.ok(globMatch("x**", "xy"));
  assert.ok(!globMatch("x**", "x/y"));
  assert.ok(globMatch("a**", "abc"));
});

// A seeded LCG (as in scoring.test.ts) and a naive recursive reference matcher, written from INV-5 alone.
function lcg(seed: number): () => number {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s; };
}

function refSeg(g: string, s: string): boolean {
  if (g.length === 0) return s.length === 0;
  const c = g[0]!;
  if (c === "*") {
    for (let i = 0; i <= s.length; i++) if (refSeg(g.slice(1), s.slice(i))) return true;
    return false;
  }
  if (s.length === 0) return false;
  if (c === "?") return s[0] !== "/" && refSeg(g.slice(1), s.slice(1));
  return s[0] === c && refSeg(g.slice(1), s.slice(1));
}

function refGlob(glob: string, path: string): boolean {
  const g = glob.split("/");
  const p = path.split("/");
  const m = (gi: number, pi: number): boolean => {
    if (gi === g.length) return pi === p.length;
    if (g[gi] === "**") {
      for (let k = pi; k <= p.length; k++) if (m(gi + 1, k)) return true;
      return false;
    }
    return pi < p.length && refSeg(g[gi]!, p[pi]!) && m(gi + 1, pi + 1);
  };
  return m(0, 0);
}

test("INV-5: agrees with the reference matcher on seeded random globs and paths", () => {
  const rnd = lcg(20260214);
  const pick = (xs: readonly string[]): string => xs[rnd() % xs.length]!;
  const segTokens = ["a", "b", "c", "1", ".", "*", "?", "**", "ts", "ab"];
  const pathSegs = ["a", "b", "c", "ab", "1", ".ts", "a.ts", "x", "src", "core", "*"];
  /** A glob that matches `seg`: the literal, a wildcard run, or the literal with one wild char. */
  const wild = (seg: string): string =>
    pick([seg, "*", seg.slice(0, -1) + "?", "?" + seg.slice(1), seg.slice(0, 1) + "*"]);
  let hits = 0;
  for (let i = 0; i < 3000; i++) {
    const pSegs = Array.from({ length: 1 + (rnd() % 4) }, () => pick(pathSegs));
    const path = pSegs.join("/");
    // Half the globs are mutations of the path (they mostly match); half are free-form (mostly not).
    const gSegs = rnd() % 2 === 0
      ? pSegs.map(wild)
      : Array.from({ length: 1 + (rnd() % 3) }, () =>
          Array.from({ length: 1 + (rnd() % 3) }, () => pick(segTokens)).join(""),
        );
    const glob = gSegs.join("/");
    const want = refGlob(glob, path);
    assert.equal(globMatch(glob, path), want, `glob=${glob} path=${path}`);
    if (want) hits++;
  }
  assert.ok(hits > 100, "the pool produces matching pairs too");
});

test("INV-5: the matcher builds no regex and stays bounded on backtracking-shaped input", { timeout: 10000 }, () => {
  const src = readFileSync(new URL("../src/core/surfaces.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("RegExp"), "no regex is built");
  // A naive backtracker over `^(\*a)*b$` against a run of `a` is exponential; the bound rules it out.
  const glob = `${"*a".repeat(80)}b`;
  const path = "a".repeat(80);
  const t0 = Date.now();
  assert.equal(globMatch(glob, path), false);
  assert.ok(Date.now() - t0 < 5000, "the match finishes in bounded time");
});

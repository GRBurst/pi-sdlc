// Slice DAG and wave packing (spec §3.2, §4): DEFAULT_SHARED_HUB_GLOBS, normalizeOwnedPath,
// validateSliceGraph (unique ids, dependency integrity, Kahn acyclicity, transitive-exempt disjoint
// ownership) and packWaves (deterministic hub-serializing packing), with the purity, permutation
// and message-safety invariants (INV-3, INV-4, NEG-1, NEG-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PackWavesOptions, Slice, WavePackResult } from "../src/core/types.ts";
import { globMatch } from "../src/core/surfaces.ts";
import { DEFAULT_SHARED_HUB_GLOBS, normalizeOwnedPath, packWaves, validateSliceGraph } from "../src/core/waves.ts";

/** A slice with distinct default paths per id; `over` replaces fields wholesale. */
const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id,
  goal: `goal ${id}`,
  files: [`src/${id}.ts`],
  tests: [`test/${id}.test.ts`],
  check: "true",
  estImplLines: 10,
  covers: ["AC-1"],
  ...over,
});

/** mulberry32: a small deterministic PRNG over a 32-bit seed (the one in test/verification.test.ts). */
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

/** Every permutation of `xs`, in lexicographic order of the input. */
function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i++) {
    const rest = [...xs.slice(0, i), ...xs.slice(i + 1)];
    for (const p of permutations(rest)) out.push([xs[i], ...p]);
  }
  return out;
}

/** Fisher-Yates shuffle with the given PRNG. */
function shuffle<T>(xs: readonly T[], rnd: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------------------------------------------------------------- CT-3: the module's exports

test("CT-3: DEFAULT_SHARED_HUB_GLOBS is exactly the spec's 14 globs, in order", () => {
  assert.deepEqual(DEFAULT_SHARED_HUB_GLOBS, [
    "Cargo.toml",
    "**/Cargo.toml",
    "Cargo.lock",
    "**/Cargo.lock",
    "flake.nix",
    "**/flake.nix",
    "flake.lock",
    "**/flake.lock",
    "package.json",
    "**/package.json",
    "*-lock.*",
    "**/*-lock.*",
    "pnpm-lock.yaml",
    "**/pnpm-lock.yaml",
  ]);
});

test("CT-3: waves.ts exports normalizeOwnedPath, validateSliceGraph and packWaves as functions", () => {
  assert.equal(typeof normalizeOwnedPath, "function");
  assert.equal(typeof validateSliceGraph, "function");
  assert.equal(typeof packWaves, "function");
  // packWaves takes `opts` optionally: both arities run.
  const s = [slice("a")];
  assert.ok("ok" in packWaves(s));
  assert.ok("ok" in packWaves(s, {}));
});

// ---------------------------------------------------------------- AC-7: normalizeOwnedPath

test("AC-7: normalizeOwnedPath collapses `/+`, strips leading `./` and one trailing `/`", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["./src//a.ts", "src/a.ts"],
    ["src//a.ts", "src/a.ts"],
    ["././a/", "a"],
    ["a///", "a"],
    ["//", "/"],
    ["/", "/"],
    ["./", ""],
    ["a/./b", "a/./b"],
    ["src/a.ts", "src/a.ts"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeOwnedPath(input), expected, JSON.stringify(input));
  }
});

// ---------------------------------------------------------------- AC-8: duplicate ids

test("AC-8: each duplicated id gets one error, in order of first occurrence, and nothing else", () => {
  // `b`'s unknown dependency and the a/b overlap must not surface: duplicate ids return right away.
  const errors = validateSliceGraph([slice("a"), slice("b", { dependsOn: ["zz"] }), slice("a")]);
  assert.deepEqual(errors, ['slices: duplicate slice id "a"']);
});

test("AC-8: two duplicated ids are reported in first-occurrence order", () => {
  const errors = validateSliceGraph([slice("b"), slice("a"), slice("b"), slice("a")]);
  assert.deepEqual(errors, ['slices: duplicate slice id "b"', 'slices: duplicate slice id "a"']);
});

// ---------------------------------------------------------------- AC-9: dependency integrity

test("AC-9: an entry equal to an earlier entry of the same list is `is listed twice`", () => {
  const errors = validateSliceGraph([slice("a", { dependsOn: ["b", "b"] }), slice("b")]);
  assert.deepEqual(errors, ['slices: dependsOn of "a": "b" is listed twice']);
});

test("AC-9: a self-dependency is `is the slice itself` and never a cycle error", () => {
  const errors = validateSliceGraph([slice("a", { dependsOn: ["a"] })]);
  assert.deepEqual(errors, ['slices: dependsOn of "a": "a" is the slice itself']);
});

test("AC-9: an entry that is no slice's id is `unknown slice id`", () => {
  const errors = validateSliceGraph([slice("a", { dependsOn: ["zz"] })]);
  assert.deepEqual(errors, ['slices: dependsOn of "a": unknown slice id "zz"']);
});

test("AC-9: each entry gets at most one error, chosen in the duplicate, self, unknown order", () => {
  // entry 1: self; entry 2: equal to an earlier entry -> listed twice.
  assert.deepEqual(validateSliceGraph([slice("a", { dependsOn: ["a", "a"] })]), [
    'slices: dependsOn of "a": "a" is the slice itself',
    'slices: dependsOn of "a": "a" is listed twice',
  ]);
  // entry 1: unknown; entry 2: equal to an earlier entry -> listed twice.
  assert.deepEqual(validateSliceGraph([slice("a", { dependsOn: ["zz", "zz"] })]), [
    'slices: dependsOn of "a": unknown slice id "zz"',
    'slices: dependsOn of "a": "zz" is listed twice',
  ]);
  // one error per entry, in entry order: self, then unknown.
  assert.deepEqual(validateSliceGraph([slice("a", { dependsOn: ["a", "zz"] })]), [
    'slices: dependsOn of "a": "a" is the slice itself',
    'slices: dependsOn of "a": unknown slice id "zz"',
  ]);
});

// ---------------------------------------------------------------- AC-10: acyclicity (Kahn)

test("AC-10: a 2-cycle names both ids, sorted, and returns right away", () => {
  // The cycle error is appended after the earlier dependency-integrity error, and the cycle return
  // suppresses the overlap errors that would otherwise follow.
  const errors = validateSliceGraph([
    slice("a", { dependsOn: ["b"], files: ["src/shared.ts"] }),
    slice("b", { dependsOn: ["a"] }),
    slice("c", { dependsOn: ["zz"], files: ["src/shared.ts"] }),
  ]);
  assert.deepEqual(errors, [
    'slices: dependsOn of "c": unknown slice id "zz"',
    'slices: dependsOn has a cycle through "a", "b"',
  ]);
});

test("AC-10: a 3-cycle names all three ids", () => {
  const errors = validateSliceGraph([
    slice("c", { dependsOn: ["a"] }),
    slice("a", { dependsOn: ["b"] }),
    slice("b", { dependsOn: ["c"] }),
  ]);
  assert.deepEqual(errors, ['slices: dependsOn has a cycle through "a", "b", "c"']);
});

test("AC-10: only the slices left with non-zero in-degree are named", () => {
  const errors = validateSliceGraph([
    slice("b", { dependsOn: ["a"] }),
    slice("a", { dependsOn: ["b"] }),
    slice("d"),
  ]);
  assert.deepEqual(errors, ['slices: dependsOn has a cycle through "a", "b"']);
});

// ---------------------------------------------------------------- AC-11: cross-slice disjoint ownership

test("AC-11: files/files, files/tests and tests/tests overlaps all error with the sorted paths", () => {
  const pair = 'slices: "a" and "b" both list "src/x.ts" (neither depends on the other)';
  assert.deepEqual(validateSliceGraph([slice("a", { files: ["src/x.ts"] }), slice("b", { files: ["src/x.ts"] })]), [pair]);
  assert.deepEqual(
    validateSliceGraph([slice("a", { files: ["src/x.ts"] }), slice("b", { tests: ["src/x.ts"] })]),
    [pair],
  );
  assert.deepEqual(
    validateSliceGraph([slice("a", { tests: ["src/x.ts"] }), slice("b", { tests: ["src/x.ts"] })]),
    [pair],
  );
});

test("AC-11: `./src/a.ts` and `src//a.ts` collide as `src/a.ts`", () => {
  const errors = validateSliceGraph([slice("a", { files: ["./src/a.ts"] }), slice("b", { files: ["src//a.ts"] })]);
  assert.deepEqual(errors, ['slices: "a" and "b" both list "src/a.ts" (neither depends on the other)']);
});

test("AC-11: several colliding paths are listed ASCII-sorted and joined", () => {
  const errors = validateSliceGraph([
    slice("a", { files: ["src/z.ts", "src/a.ts"] }),
    slice("b", { files: ["src/a.ts", "src/z.ts"] }),
  ]);
  assert.deepEqual(errors, ['slices: "a" and "b" both list "src/a.ts", "src/z.ts" (neither depends on the other)']);
});

test("AC-11: pairs are reported in lexicographic pair order", () => {
  const errors = validateSliceGraph([
    slice("a", { files: ["s1", "s2"] }),
    slice("b", { files: ["s1", "s3"] }),
    slice("c", { files: ["s2", "s3"] }),
  ]);
  assert.deepEqual(errors, [
    'slices: "a" and "b" both list "s1" (neither depends on the other)',
    'slices: "a" and "c" both list "s2" (neither depends on the other)',
    'slices: "b" and "c" both list "s3" (neither depends on the other)',
  ]);
});

test("AC-11: an overlapping pair where either reaches the other emits nothing", () => {
  // Direct: b depends on a, whatever the id order.
  assert.deepEqual(validateSliceGraph([slice("a", { files: ["src/x.ts"] }), slice("b", { dependsOn: ["a"] })]), []);
  assert.deepEqual(validateSliceGraph([slice("m", { dependsOn: ["a"] }), slice("a", { files: ["src/x.ts"] })]), []);
  // Transitive: c depends on b, b depends on a; a and c share a path.
  assert.deepEqual(
    validateSliceGraph([
      slice("a", { files: ["src/shared.ts"] }),
      slice("b", { dependsOn: ["a"] }),
      slice("c", { dependsOn: ["b"], files: ["src/shared.ts", "src/c.ts"] }),
    ]),
    [],
  );
});

// ---------------------------------------------------------------- AC-12: omitted vs [] dependsOn

test("AC-12: omitted dependsOn and dependsOn: [] give identical results everywhere", () => {
  const withOmitted = [slice("a"), slice("b"), slice("c")];
  const withEmpty = withOmitted.map((s) => ({ ...s, dependsOn: [] }));
  assert.deepEqual(validateSliceGraph(withEmpty), validateSliceGraph(withOmitted));
  assert.deepEqual(packWaves(withEmpty), packWaves(withOmitted));
  // Same for a graph with errors: `a` keeps its bad dep, `b` moves from omitted to [].
  const badOmitted = [slice("a", { dependsOn: ["zz"] }), slice("b")];
  const badEmpty = [slice("a", { dependsOn: ["zz"] }), slice("b", { dependsOn: [] })];
  assert.deepEqual(validateSliceGraph(badEmpty), validateSliceGraph(badOmitted));
  assert.deepEqual(packWaves(badEmpty), packWaves(badOmitted));
});

test("AC-12: a transitive overlap is valid and packs a -> b -> c", () => {
  const slices = [
    slice("a", { files: ["src/shared.ts"] }),
    slice("b", { dependsOn: ["a"], files: ["src/b.ts"] }),
    slice("c", { dependsOn: ["b"], files: ["src/shared.ts", "src/c.ts"] }),
  ];
  assert.deepEqual(validateSliceGraph(slices), []);
  const packed = packWaves(slices);
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [
      { index: 0, sliceIds: ["a"] },
      { index: 1, sliceIds: ["b"] },
      { index: 2, sliceIds: ["c"] },
    ]);
    assert.deepEqual(packed.value.hubSerialized, []);
  }
});

// ---------------------------------------------------------------- packWaves: validation and packing

test("packWaves: an empty slice list is `slices must be non-empty`", () => {
  assert.deepEqual(packWaves([]), { ok: false, errors: ["slices must be non-empty"] });
});

test("packWaves: an invalid maxWaveWidth (0, -1, 1.5) fails closed", () => {
  for (const w of [0, -1, 1.5]) {
    const result = packWaves([slice("a")], { maxWaveWidth: w });
    assert.equal(result.ok, false, `maxWaveWidth ${w}`);
    if (!result.ok) assert.ok(result.errors.length > 0, `maxWaveWidth ${w}`);
  }
});

test("AC-13: invalid maxWaveWidth (0, -1, 1.5, NaN, Infinity) fails with the exact `got` message", () => {
  for (const w of [0, -1, 1.5, NaN, Infinity]) {
    const result = packWaves([slice("a")], { maxWaveWidth: w });
    assert.deepEqual(result, {
      ok: false,
      errors: [`maxWaveWidth must be a safe integer >= 1 (got ${String(w)})`],
    }, `maxWaveWidth ${String(w)}`);
  }
});

test("AC-13: validation order — the empty list beats a bad width, a bad width beats graph errors", () => {
  // 1. `slices.length === 0` comes first: the bad width never surfaces.
  assert.deepEqual(packWaves([], { maxWaveWidth: 0 }), packWaves([], {}));
  assert.deepEqual(packWaves([], { maxWaveWidth: 0 }), { ok: false, errors: ["slices must be non-empty"] });
  // 2. The width error does not depend on the slices: it precedes the graph check.
  const cyclic = [slice("a", { dependsOn: ["b"] }), slice("b", { dependsOn: ["a"] })];
  assert.deepEqual(packWaves(cyclic, { maxWaveWidth: 0 }), packWaves([slice("a")], { maxWaveWidth: 0 }));
  // 3. A valid width falls through to the graph check, with exactly validateSliceGraph's errors.
  assert.deepEqual(packWaves(cyclic, { maxWaveWidth: 2 }), { ok: false, errors: validateSliceGraph(cyclic) });
});

test("packWaves: an invalid graph fails with exactly validateSliceGraph's errors", () => {
  const slices = [
    slice("a", { dependsOn: ["b"] }),
    slice("b", { dependsOn: ["a"] }),
  ];
  const packed = packWaves(slices);
  assert.equal(packed.ok, false);
  if (!packed.ok) assert.deepEqual(packed.errors, validateSliceGraph(slices));
});

test("packWaves: the first hub and a non-hub share wave 0; the second hub is serialized with a note", () => {
  const slices = [
    slice("hub1", { files: ["Cargo.toml"] }),
    slice("hub2", { files: ["crates/x/Cargo.toml"] }),
    slice("plain", { files: ["src/main.ts"] }),
  ];
  const packed = packWaves(slices);
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [
      { index: 0, sliceIds: ["hub1", "plain"] },
      { index: 1, sliceIds: ["hub2"] },
    ]);
    assert.deepEqual(packed.value.hubSerialized, [
      { sliceId: "hub2", matchedHubs: ["crates/x/Cargo.toml"], deferredFromWave: 0, assignedWave: 1 },
    ]);
  }
});

test("packWaves: explicit sharedHubGlobs: [] disables hub serialization", () => {
  const slices = [
    slice("hub1", { files: ["Cargo.toml"] }),
    slice("hub2", { files: ["crates/x/Cargo.toml"] }),
    slice("plain", { files: ["src/main.ts"] }),
  ];
  const packed = packWaves(slices, { sharedHubGlobs: [] });
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [{ index: 0, sliceIds: ["hub1", "hub2", "plain"] }]);
    assert.deepEqual(packed.value.hubSerialized, []);
  }
});

test("packWaves: maxWaveWidth splits ready slices across waves without hubSerialized notes", () => {
  // Three ready non-hubs at width 2: the third waits for wave 1; no hub is involved.
  const three = [slice("a1"), slice("a2"), slice("a3")];
  const packed = packWaves(three, { maxWaveWidth: 2 });
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [
      { index: 0, sliceIds: ["a1", "a2"] },
      { index: 1, sliceIds: ["a3"] },
    ]);
    assert.deepEqual(packed.value.hubSerialized, []);
  }
  // Width 1 with [non-hub, hub]: they split across waves, and the hub emits no deferral note.
  const mixed = [slice("a1", { files: ["src/a.ts"] }), slice("z9", { files: ["flake.nix"] })];
  const packed1 = packWaves(mixed, { maxWaveWidth: 1 });
  assert.equal(packed1.ok, true);
  if (packed1.ok) {
    assert.deepEqual(packed1.value.waves, [
      { index: 0, sliceIds: ["a1"] },
      { index: 1, sliceIds: ["z9"] },
    ]);
    assert.deepEqual(packed1.value.hubSerialized, []);
  }
});

test("packWaves: a width-capped hub slice gets no hubSerialized note", () => {
  // Width 2, three non-hubs sorting before the hub: the hub is width-capped in wave 0, not hub-deferred.
  const slices = [slice("a1"), slice("a2"), slice("a3"), slice("z9", { files: ["package.json"] })];
  const packed = packWaves(slices, { maxWaveWidth: 2 });
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [
      { index: 0, sliceIds: ["a1", "a2"] },
      { index: 1, sliceIds: ["a3", "z9"] },
    ]);
    assert.deepEqual(packed.value.hubSerialized, []);
  }
});

test("AC-15: the exact a/b/c hub example, and any two of the four other hub files", () => {
  const own = (id: string, files: readonly string[]): Slice =>
    slice(id, { files, tests: [`test/${id}.test.ts`] });
  const expectPacked = (pa: string, pb: string): void => {
    const packed = packWaves([own("a", [pa]), own("b", [pb]), own("c", ["src/c.ts"])]);
    assert.equal(packed.ok, true, `${pa} / ${pb}`);
    if (packed.ok) {
      assert.deepEqual(packed.value.waves, [
        { index: 0, sliceIds: ["a", "c"] },
        { index: 1, sliceIds: ["b"] },
      ], `${pa} / ${pb}`);
      assert.deepEqual(packed.value.hubSerialized, [
        { sliceId: "b", matchedHubs: [pb], deferredFromWave: 0, assignedWave: 1 },
      ], `${pa} / ${pb}`);
    }
  };
  expectPacked("Cargo.toml", "crates/x/Cargo.toml");
  // The same holds for any two of flake.nix, package.json, a/pnpm-lock.yaml and a/package-lock.json.
  expectPacked("flake.nix", "package.json");
  expectPacked("a/pnpm-lock.yaml", "a/package-lock.json");
  expectPacked("package.json", "a/pnpm-lock.yaml");
});

test("AC-14: matchedHubs are unique and ASCII-sorted; notes follow admission order of first deferral", () => {
  // A deferred hub owns two matching paths (one listed twice under a different spelling): the note
  // lists the unique normalized paths, ASCII-sorted.
  const sorted = packWaves(
    [
      slice("hub1", { files: ["pkg/root.json"] }),
      slice("x", { files: ["pkg/two.json", "pkg/./one.json", "pkg/two.json"] }),
    ],
    { sharedHubGlobs: ["**/*.json"] },
  );
  assert.equal(sorted.ok, true);
  if (sorted.ok) {
    assert.deepEqual(sorted.value.waves, [
      { index: 0, sliceIds: ["hub1"] },
      { index: 1, sliceIds: ["x"] },
    ]);
    assert.deepEqual(sorted.value.hubSerialized, [
      { sliceId: "x", matchedHubs: ["pkg/./one.json", "pkg/two.json"], deferredFromWave: 0, assignedWave: 1 },
    ]);
  }
  // Four hub slices, one hub admitted per wave: each note records the FIRST deferral wave (0) and
  // the admission wave, appended in admission order.
  const four = packWaves(
    [
      slice("hubA", { files: ["hub-a.toml"] }),
      slice("hubB", { files: ["hub-b.toml"] }),
      slice("hubC", { files: ["hub-c.toml"] }),
      slice("hubD", { files: ["hub-d.toml"] }),
    ],
    { sharedHubGlobs: ["*.toml"] },
  );
  assert.equal(four.ok, true);
  if (four.ok) {
    assert.deepEqual(four.value.waves, [
      { index: 0, sliceIds: ["hubA"] },
      { index: 1, sliceIds: ["hubB"] },
      { index: 2, sliceIds: ["hubC"] },
      { index: 3, sliceIds: ["hubD"] },
    ]);
    assert.deepEqual(four.value.hubSerialized, [
      { sliceId: "hubB", matchedHubs: ["hub-b.toml"], deferredFromWave: 0, assignedWave: 1 },
      { sliceId: "hubC", matchedHubs: ["hub-c.toml"], deferredFromWave: 0, assignedWave: 2 },
      { sliceId: "hubD", matchedHubs: ["hub-d.toml"], deferredFromWave: 0, assignedWave: 3 },
    ]);
  }
});

test("AC-17: width 1 with the hub first and a non-hub second splits across waves, no note", () => {
  const packed = packWaves([slice("a", { files: ["flake.nix"] }), slice("b", { files: ["src/b.ts"] })], {
    maxWaveWidth: 1,
  });
  assert.equal(packed.ok, true);
  if (packed.ok) {
    assert.deepEqual(packed.value.waves, [
      { index: 0, sliceIds: ["a"] },
      { index: 1, sliceIds: ["b"] },
    ]);
    assert.deepEqual(packed.value.hubSerialized, []);
  }
});

// ---------------------------------------------------------------- NEG-1: message safety

/** Raw characters no message may hold: C0, DEL, C1, the separators, the bidi controls. */
const RAW_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

test("NEG-1: every message starts with `slices: ` and holds no raw control, separator or bidi character", () => {
  const nasty = "x\u2028y\u2066\u0000\u007f\u0085\u202a\n";
  const slices = [
    slice(`a${nasty}`, { dependsOn: [`b${nasty}`, `q\u2029${nasty}`], files: [`src/${nasty}.ts`] }),
    slice(`b${nasty}`, { dependsOn: [`a${nasty}`], files: [`src/${nasty}.ts`] }),
    slice(`c${nasty}`, { files: [`t/${nasty}.test.ts`] }),
  ];
  const errors = validateSliceGraph(slices);
  assert.ok(errors.length > 0, "the nasty graph must produce errors");
  for (const message of errors) {
    assert.ok(message.startsWith("slices: "), message);
    assert.ok(!RAW_UNSAFE.test(message), JSON.stringify(message));
  }
  // packWaves echoes the same errors: none may hold a raw unsafe character either.
  const packed = packWaves(slices);
  assert.equal(packed.ok, false);
  if (!packed.ok) {
    for (const message of packed.errors) {
      assert.ok(!RAW_UNSAFE.test(message), JSON.stringify(message));
    }
  }
});

test("NEG-1: unsafe characters appear as \\u escapes with 4 lower-case hex digits", () => {
  const errors = validateSliceGraph([
    slice("a", { files: ["x\u2028y"] }),
    slice("b", { files: ["x\u2028y"] }),
  ]);
  assert.deepEqual(errors, [
    'slices: "a" and "b" both list "x\\u2028y" (neither depends on the other)',
  ]);
  const other = validateSliceGraph([
    slice("a", { files: ["x\u202ay"] }),
    slice("b", { files: ["x\u202ay"] }),
  ]);
  assert.deepEqual(other, [
    'slices: "a" and "b" both list "x\\u202ay" (neither depends on the other)',
  ]);
  const c1 = validateSliceGraph([
    slice("a", { files: ["x\u0085y"] }),
    slice("b", { files: ["x\u0085y"] }),
  ]);
  assert.deepEqual(c1, [
    'slices: "a" and "b" both list "x\\u0085y" (neither depends on the other)',
  ]);
});

// ---------------------------------------------------------------- NEG-5: no surfaces.json coupling

test("NEG-5: waves.ts imports only globMatch from ./surfaces.ts and never names surfaces.json logic", () => {
  const src = readFileSync(new URL("../src/core/waves.ts", import.meta.url), "utf8");
  assert.match(src, /import \{ globMatch \} from "\.\/surfaces\.ts";/);
  for (const forbidden of ["surfaces.json", "parseSurfaces", "RiskSignal"]) {
    assert.ok(!src.includes(forbidden), `waves.ts must not mention ${forbidden}`);
  }
  // Core purity: every import specifier is a .ts relative import of types.ts or surfaces.ts only.
  const specifiers = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(specifiers.length > 0, "waves.ts must import something to check");
  for (const spec of specifiers) {
    assert.ok(spec === "./types.ts" || spec === "./surfaces.ts", `unexpected import ${spec}`);
  }
});

// ---------------------------------------------------------------- INV-2: the packing invariants

// A graph-valid random slice list: distinct ids, backward-only dependsOn (so acyclic), and
// per-slice disjoint paths. ~30% of the slices own a `hub-x.ts` file that the `**/hub-*` glob
// matches (the glob is spelled without the closing comment hazard here).
function genGraph(rnd: () => number): Slice[] {
  const n = 3 + Math.floor(rnd() * 6);
  const slices: Slice[] = [];
  for (let i = 0; i < n; i++) {
    const deps: string[] = [];
    for (let j = 0; j < i; j++) if (rnd() < 0.3) deps.push(`s${String(j).padStart(2, "0")}`);
    const hubFile = rnd() < 0.3;
    slices.push(
      slice(`s${String(i).padStart(2, "0")}`, {
        files: [`src/dir${String(i)}/${hubFile ? "hub-x.ts" : "code.ts"}`],
        tests: [`test/dir${String(i)}/code.test.ts`],
        ...(deps.length > 0 ? { dependsOn: deps } : {}),
      }),
    );
  }
  return slices;
}

/** The re-derived matchedHubs of a slice for a glob set, mirroring spec §3.2.4. */
function matchedHubsOf(s: Slice, globs: readonly string[]): string[] {
  const owned = [...new Set([...s.files, ...s.tests].map(normalizeOwnedPath))];
  return owned.filter((p) => globs.some((g) => globMatch(g, p))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

test("INV-2: every packed plan holds the wave invariants, over seeded graphs and option sets", () => {
  const rnd = prng(0x5eed1234);
  const optionSets: readonly (PackWavesOptions | undefined)[] = [
    undefined,
    {},
    { sharedHubGlobs: [] },
    { maxWaveWidth: 1 },
    { maxWaveWidth: 2 },
    { sharedHubGlobs: ["**/hub-*"] },
    { maxWaveWidth: 3, sharedHubGlobs: ["**/hub-*"] },
  ];
  for (let run = 0; run < 40; run++) {
    const slices = genGraph(rnd);
    for (const opts of optionSets) {
      const label = `run ${run}, opts ${JSON.stringify(opts ?? null)}`;
      const result = packWaves(slices, opts);
      assert.equal(result.ok, true, label);
      if (!result.ok) continue;
      const { waves, hubSerialized } = result.value;
      const hubGlobs = opts?.sharedHubGlobs ?? DEFAULT_SHARED_HUB_GLOBS;
      const waveOf = new Map<string, number>();
      for (let i = 0; i < waves.length; i++) {
        const wave = waves[i];
        assert.equal(wave.index, i, label);
        assert.ok(wave.sliceIds.length > 0, label);
        for (let k = 1; k < wave.sliceIds.length; k++) {
          assert.ok(wave.sliceIds[k - 1] < wave.sliceIds[k], `${label}: not ASCII-sorted`);
        }
        if (opts?.maxWaveWidth !== undefined) {
          assert.ok(wave.sliceIds.length <= opts.maxWaveWidth, label);
        }
        let hubsInWave = 0;
        for (const id of wave.sliceIds) {
          assert.ok(!waveOf.has(id), `${label}: ${id} occurs twice`);
          waveOf.set(id, i);
          if (hubGlobs.length > 0) {
            const s = slices.find((x) => x.id === id);
            assert.ok(s !== undefined, label);
            if (s !== undefined && matchedHubsOf(s, hubGlobs).length > 0) hubsInWave++;
          }
        }
        if (hubGlobs.length > 0) {
          assert.ok(hubsInWave <= 1, `${label}: ${hubsInWave} hub slices in wave ${i}`);
        }
      }
      assert.equal(waveOf.size, slices.length, `${label}: not every slice packed`);
      for (const s of slices) {
        for (const dep of s.dependsOn ?? []) {
          assert.ok(
            (waveOf.get(dep) ?? -1) < (waveOf.get(s.id) ?? -1),
            `${label}: ${s.id} (wave ${waveOf.get(s.id)}) must follow ${dep} (wave ${waveOf.get(dep)})`,
          );
        }
      }
      for (const note of hubSerialized) {
        assert.ok(note.deferredFromWave < note.assignedWave, `${label}: bad deferral window`);
        assert.ok(waveOf.get(note.sliceId) === note.assignedWave, `${label}: note's assignedWave is wrong`);
      }
    }
  }
});

// ---------------------------------------------------------------- INV-3: permutation invariance

/** A 4-slice hub-and-dependency set: app depends on lib; hub owns a root manifest; docs is plain. */
const hubSet = (): Slice[] => [
  slice("app", { dependsOn: ["lib"], files: ["src/app.ts"] }),
  slice("lib", { files: ["src/lib.ts"] }),
  slice("hub", { files: ["Cargo.toml"] }),
  slice("docs", { files: ["README.md"] }),
];

test("INV-3: packWaves is invariant under every permutation of a valid graph", () => {
  const base = packWaves(hubSet());
  assert.equal(base.ok, true);
  for (const perm of permutations(hubSet())) {
    assert.deepEqual(packWaves(perm), base, JSON.stringify(perm.map((s) => s.id)));
  }
  // The canonical result: wave 0 holds docs, hub and lib (ASCII-sorted), wave 1 holds app.
  if (base.ok) {
    assert.deepEqual(base.value.waves, [
      { index: 0, sliceIds: ["docs", "hub", "lib"] },
      { index: 1, sliceIds: ["app"] },
    ]);
  }
});

test("INV-3: validateSliceGraph returns [] for a permutation exactly when it does for the original", () => {
  for (const perm of permutations(hubSet())) {
    assert.deepEqual(validateSliceGraph(perm), [], JSON.stringify(perm.map((s) => s.id)));
  }
  const cyclic = [slice("a", { dependsOn: ["b"] }), slice("b", { dependsOn: ["a"] }), slice("c")];
  for (const perm of permutations(cyclic)) {
    assert.notDeepEqual(validateSliceGraph(perm), [], JSON.stringify(perm.map((s) => s.id)));
  }
});

test("INV-3: seeded shuffles of a larger graph pack identically", () => {
  const slices = [
    slice("s1", { files: ["src/s1.ts"] }),
    slice("s2", { dependsOn: ["s1"], files: ["src/s2.ts"] }),
    slice("s3", { dependsOn: ["s1"], files: ["src/s3.ts"] }),
    slice("s4", { dependsOn: ["s2"], files: ["src/s4.ts"] }),
    slice("s5", { dependsOn: ["s4"], files: ["src/s5.ts"] }),
    slice("s6", { files: ["package.json"] }),
    slice("s7", { files: ["crates/y/Cargo.lock"] }),
  ];
  const base: WavePackResult = packWaves(slices);
  assert.equal(base.ok, true);
  const rnd = prng(0xc0ffee);
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(packWaves(shuffle(slices, rnd)), base, `shuffle ${i}`);
  }
});

// ---------------------------------------------------------------- INV-4: purity

test("INV-4: validateSliceGraph and packWaves never mutate their input and are repeatable", () => {
  const slices = [
    slice("a", { dependsOn: ["b"], files: ["src/a.ts"] }),
    slice("b", { files: ["src/b.ts", "Cargo.lock"] }),
    slice("c", { files: ["src/c.ts"] }),
  ];
  const before = JSON.stringify(slices);
  const first = validateSliceGraph(slices);
  const packed1 = packWaves(slices);
  assert.deepEqual(validateSliceGraph(slices), first, "repeated validateSliceGraph calls agree");
  assert.deepEqual(packWaves(slices), packed1, "repeated packWaves calls agree");
  assert.deepEqual(packWaves(slices, { maxWaveWidth: 2 }), packWaves(slices, { maxWaveWidth: 2 }));
  assert.equal(JSON.stringify(slices), before, "the input is untouched");
});
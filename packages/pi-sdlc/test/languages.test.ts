// T languages (spec §6, AC21; plan M6.10): `lsFiles`, `repoLanguages`, `sliceLanguages`, `guidesFor` over the
// default config's rust/nix/typescript guides, plus properties over generated configs and path lists (a seeded PRNG).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { guidesFor, lsFiles, pathLanguages, repoLanguages, sliceLanguages } from "../src/core/languages.ts";
import type { LanguageGuide, SdlcConfig } from "../src/core/config.ts";
import { STEPS } from "../src/core/types.ts";
import type { Slice, Step } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { Rng } from "./support/sim.ts";

const slice = (files: string[], tests: string[]): Slice => ({
  id: "s", goal: "g", files, tests, check: "true", estImplLines: 1, covers: ["R1"],
});
const withMax = (max: number, guides?: LanguageGuide[]): SdlcConfig => {
  const cfg = defaultConfig();
  cfg.languages.max = max;
  if (guides) cfg.languages.guides = guides;
  return cfg;
};
const MIXED = ["Cargo.toml", "src/main.rs", "flake.nix", "nix/pkgs.nix", "web/tsconfig.json", "web/a.ts", "README.md"];

describe("lsFiles", () => {
  test("splits on NUL and drops the trailing empty entry", () => {
    assert.deepEqual(lsFiles("a.ts\0src/b.rs\0"), ["a.ts", "src/b.rs"]);
    assert.deepEqual(lsFiles("a.ts"), ["a.ts"]);
  });
  test("empty output is no paths; newlines and spaces stay inside a path", () => {
    assert.deepEqual(lsFiles(""), []);
    assert.deepEqual(lsFiles("\0"), []);
    assert.deepEqual(lsFiles("a b\nc.ts\0d.ts\0"), ["a b\nc.ts", "d.ts"]);
  });
});

describe("repoLanguages", () => {
  test("a manifest alone, an extension alone, and neither", () => {
    const cfg = defaultConfig();
    assert.deepEqual(repoLanguages(["x/y/Cargo.toml"], cfg), ["rust"]);
    assert.deepEqual(repoLanguages(["lib/util.rs"], cfg), ["rust"]);
    assert.deepEqual(repoLanguages(["README.md", "Makefile"], cfg), []);
    assert.deepEqual(repoLanguages([], cfg), []);
  });
  test("a manifest is the exact last segment: no suffix, prefix or directory match", () => {
    const cfg = defaultConfig();
    assert.deepEqual(repoLanguages(["old-Cargo.toml", "Cargo.toml.bak", "Cargo.toml/readme.md", "myflake.nix.txt"], cfg), []);
    assert.deepEqual(repoLanguages(["a/b/flake.nix"], cfg), ["nix"]);
  });
  test("an extension needs a dot in the last segment and matches exactly", () => {
    const cfg = defaultConfig();
    assert.deepEqual(repoLanguages(["dir.rs/file", "rs", "a.rs.txt", "a.RS"], cfg), []);
    assert.deepEqual(repoLanguages(["dir.rs/file.mts"], cfg), ["typescript"]);
  });
  test("a leading dot alone is no extension (path.extname): `.nix` the file name is not a .nix file", () => {
    assert.deepEqual(repoLanguages([".nix", "d/.ts", "d/.rs"], defaultConfig()), []);
    assert.deepEqual(repoLanguages(["d/.hidden.nix"], defaultConfig()), ["nix"]);
  });
  test("a guide with extensions only is detected; one with manifests only too", () => {
    const guides: LanguageGuide[] = [
      { name: "go", guide: "/g.md", manifests: [], extensions: [".go"], steps: ["design"] },
      { name: "make", guide: "/m.md", manifests: ["Makefile"], extensions: [], steps: ["design"] },
    ];
    const cfg = withMax(3, guides);
    assert.deepEqual(repoLanguages(["a.go"], cfg), ["go"]);
    assert.deepEqual(repoLanguages(["sub/Makefile"], cfg), ["make"]);
  });
  test("a mixed repository lists every language, in config order, whatever the path order", () => {
    const cfg = defaultConfig();
    assert.deepEqual(repoLanguages(MIXED, cfg), ["rust", "nix", "typescript"]);
    assert.deepEqual(repoLanguages([...MIXED].reverse(), cfg), ["rust", "nix", "typescript"]);
  });
});

describe("sliceLanguages", () => {
  test("a .nix-only slice in a mixed repository gets the Nix guide only", () => {
    const cfg = defaultConfig();
    assert.deepEqual(repoLanguages(MIXED, cfg), ["rust", "nix", "typescript"]);
    assert.deepEqual(sliceLanguages(slice(["nix/pkgs.nix"], ["nix/pkgs.test.nix"]), cfg), ["nix"]);
  });
  test("files and tests both count; a manifest name alone does not", () => {
    const cfg = defaultConfig();
    assert.deepEqual(sliceLanguages(slice(["src/a.rs"], ["web/a.test.ts"]), cfg), ["rust", "typescript"]);
    assert.deepEqual(sliceLanguages(slice(["src/a.md"], ["web/a.test.ts"]), cfg), ["typescript"]);
    assert.deepEqual(sliceLanguages(slice(["Cargo.toml"], ["tests/x.txt"]), cfg), []);
  });
});

describe("pathLanguages", () => {
  test("the extensions of the paths only, in config order; a manifest name does not count", () => {
    const cfg = defaultConfig();
    assert.deepEqual(pathLanguages(["web/a.ts", "src/a.rs"], cfg), ["rust", "typescript"]);
    assert.deepEqual(pathLanguages(["Cargo.toml", "tsconfig.json", "README.md", "Makefile"], cfg), []);
    assert.deepEqual(pathLanguages([], cfg), []);
  });
  test("sliceLanguages is pathLanguages over the slice's files and tests", () => {
    const cfg = defaultConfig();
    const s = slice(["src/a.rs", "a.md"], ["web/a.test.ts"]);
    assert.deepEqual(sliceLanguages(s, cfg), pathLanguages([...s.files, ...s.tests], cfg));
    assert.deepEqual(sliceLanguages(s, cfg), ["rust", "typescript"]);
  });
});

describe("guidesFor", () => {
  const all = (cfg: SdlcConfig) => cfg.languages.guides.map((g) => g.name);
  test("filters by the guide's steps and keeps config order", () => {
    const cfg = withMax(8);
    cfg.languages.guides[1].steps = ["implement"];
    assert.deepEqual(guidesFor("implement", ["typescript", "nix", "rust"], cfg), ["rust", "nix", "typescript"]);
    assert.deepEqual(guidesFor("design", ["typescript", "nix", "rust"], cfg), ["rust", "typescript"]);
  });
  test("only the named languages, and only configured ones", () => {
    const cfg = withMax(8);
    assert.deepEqual(guidesFor("design", ["nix"], cfg), ["nix"]);
    assert.deepEqual(guidesFor("design", ["cobol"], cfg), []);
    assert.deepEqual(guidesFor("design", [], cfg), []);
  });
  test("at most languages.max, taken after the step filter; 0 → none", () => {
    const cfg = withMax(2);
    cfg.languages.guides[0].steps = ["plan"];
    assert.deepEqual(guidesFor("design", all(cfg), cfg), ["nix", "typescript"]);
    assert.deepEqual(guidesFor("plan", all(cfg), cfg), ["rust", "nix"]);
    cfg.languages.max = 0;
    assert.deepEqual(guidesFor("plan", all(cfg), cfg), []);
  });
  test("recon, the briefs and the guardian never get a guide, even when a guide lists them", () => {
    const cfg = withMax(8);
    for (const g of cfg.languages.guides) g.steps = [...STEPS];
    assert.deepEqual(guidesFor("recon", all(cfg), cfg), []);
    assert.deepEqual(guidesFor("guardian", all(cfg), cfg), []);
    assert.deepEqual(guidesFor("brief", all(cfg), cfg), []);
  });
});

describe("properties (generated configs, paths and steps)", () => {
  const EXTS = [".rs", ".nix", ".ts", ".go", ".py", ".md"];
  const MANIFESTS = ["Cargo.toml", "flake.nix", "go.mod", "pyproject.toml", "Makefile"];
  const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng.next() * xs.length)];
  const subset = <T>(rng: Rng, xs: readonly T[]): T[] => xs.filter(() => rng.next() < 0.5);

  test("result ⊆ config names, in config order, no duplicates, ≤ max", () => {
    const rng = new Rng(20260612);
    for (let run = 0; run < 300; run++) {
      const guides: LanguageGuide[] = Array.from({ length: Math.floor(rng.next() * 7) }, (_, i) => ({
        name: `lang${i}`, guide: `/g${i}.md`, manifests: subset(rng, MANIFESTS), extensions: subset(rng, EXTS),
        steps: subset(rng, STEPS) as Step[],
      })).filter((g) => g.manifests.length + g.extensions.length > 0);
      const cfg = withMax(Math.floor(rng.next() * 9), guides);
      const names = guides.map((g) => g.name);
      const paths = Array.from({ length: Math.floor(rng.next() * 8) }, () =>
        `d${Math.floor(rng.next() * 3)}/${rng.next() < 0.3 ? pick(rng, MANIFESTS) : `f${Math.floor(rng.next() * 5)}${pick(rng, EXTS)}`}`);
      const repo = repoLanguages(paths, cfg);
      const sl = sliceLanguages(slice(paths.slice(0, 3), paths.slice(3)), cfg);
      assert.deepEqual(sl, pathLanguages(paths, cfg), `run ${run}: the slice rule is the path rule`);
      for (const langs of [repo, sl]) {
        assert.deepEqual(langs, names.filter((n) => langs.includes(n)), `run ${run}: config order`);
        assert.equal(new Set(langs).size, langs.length);
      }
      for (const step of STEPS) {
        for (const langs of [repo, sl, names]) {
          const got = guidesFor(step, langs, cfg);
          assert.ok(got.length <= cfg.languages.max, `run ${run}: ≤ max`);
          assert.deepEqual(got, names.filter((n) => got.includes(n)), `run ${run}: ⊆ names, config order`);
          assert.ok(got.every((n) => langs.includes(n)), `run ${run}: ⊆ input`);
          const byName = new Map(guides.map((g) => [g.name, g]));
          assert.ok(got.every((n) => byName.get(n)!.steps.includes(step)), `run ${run}: step filter`);
          if (cfg.languages.max === 0 || step === "recon" || step === "brief" || step === "guardian") assert.deepEqual(got, []);
        }
      }
    }
  });
});

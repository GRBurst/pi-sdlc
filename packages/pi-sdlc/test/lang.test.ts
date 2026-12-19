// The language guides (spec §6, X7, D24 Q2): neutral prompt text the hook inlines after a step's
// instructions. Prose, so the checks pin what the spec fixes — the three names, the size cap, the
// vendor-term boundary, the Nix guide's full-check wording, and that package.nix ships lang/ — not
// the wording around them.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { utf8Bytes } from "../src/core/text.ts";

const GUIDES = ["rust", "nix", "typescript"] as const;
const MAX_BYTES = 2 * 1024;

const text = (name: string): string => readFileSync(new URL(`../lang/${name}.md`, import.meta.url), "utf8");

/**
 * The boundary terms of steps.test.ts: store and home paths, private names, host names, the owner's
 * identity and model terms. The guides are public text, so none of them may name one.
 */
const BOUNDARY_TERMS = [
  "/nix/store", "grburst",
  "openai", "gemini", "haiku",
  "nixos", "pi-setup", "pi-task-router", "ai-sandbox", "nono", "/home/",
  "gpt", "deepseek", "gemma", "mistral",
];

describe("lang/*.md", () => {
  test("the three guides are the files of lang/", () => {
    const files = readdirSync(new URL("../lang/", import.meta.url)).filter((f) => !f.startsWith(".")).sort();
    assert.deepEqual(files, GUIDES.map((g) => `${g}.md`).sort());
  });

  for (const g of GUIDES) {
    test(`${g}.md: at most 2 KiB (utf8Bytes)`, () => {
      const n = utf8Bytes(text(g));
      assert.ok(n <= MAX_BYTES, `${g}.md is ${n} bytes`);
    });

    test(`${g}.md: no boundary term`, () => {
      const t = text(g).toLowerCase();
      for (const term of BOUNDARY_TERMS) assert.ok(!t.includes(term), `${g}.md names ${term}`);
    });

    test(`${g}.md: names a test command and a formatter or linter of the project`, () => {
      assert.match(text(g), /test/i);
      assert.match(text(g), /format|lint/i);
    });
  }

  test("nix.md never prescribes `nix flake check`; it names the project's own check command", () => {
    const t = text("nix");
    assert.ok(!t.includes("nix flake check"), "nix.md names `nix flake check`");
    assert.match(t, /the project's own check command/);
  });

  test("package.nix installs lang/ next to steps/", () => {
    const nix = readFileSync(new URL("../package.nix", import.meta.url), "utf8");
    assert.ok(nix.includes("cp -r index.ts steps lang package.json"));
  });

  test("package.json lists lang/ in files", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files?: string[] };
    assert.ok(pkg.files?.includes("lang"), "files includes lang");
  });
});

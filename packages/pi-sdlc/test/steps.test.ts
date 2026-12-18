// The default per-step instruction files (spec §6, D18, D19, D20, m17). Prose, so the checks
// pin what the spec fixes — presence, the boundary terms of a public repository, the sizing and
// path rules, the tier-hint line, the brief's rules, the context-file duties — not the wording
// around them.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { SEVERITIES, STEPS } from "../src/core/types.ts";
import type { Step } from "../src/core/types.ts";

const text = (s: string): string => readFileSync(new URL(`../steps/${s}.md`, import.meta.url), "utf8");
const lines = (s: string): string[] => text(s).split("\n");

/**
 * Store and home paths, setup names and model terms: no step file may name them. Private names, host names and the
 * owner's identity are the consumers' leak terms (listed here, they would be hits of those scans); the vendor terms
 * are the `boundary` check's.
 */
const BOUNDARY_TERMS = [
  "/nix/store", "grburst",
  "openai", "gemini", "haiku",
  "nixos", "pi-setup", "pi-task-router", "ai-sandbox", "nono", "/home/",
  "gpt", "deepseek", "gemma", "mistral",
];

const REVIEWS: readonly Step[] = ["plan_review", "pre_review", "final_review", "audit"];
const CHUNKED: readonly Step[] = ["pre_review", "final_review", "audit"];
const WEB: readonly Step[] = ["design", "plan", "plan_review", "pre_review", "final_review", "audit"];
/** Steps whose prompt lists no context files (spec §7). */
const NO_CONTEXT: readonly Step[] = ["implement", "fix", "plan_review", "pre_review", "final_review", "audit", "cleanup"];

const TIER_HINT =
  "A tier stated in the task text, such as 'critical' or 'low-risk', is a floor: propose at least that tier and name it in tierRationale.";

describe("steps/*.md", () => {
  for (const s of STEPS) {
    test(`${s}: a file of 8 to 60 lines`, () => {
      const n = lines(s).filter((l) => l.trim() !== "").length;
      assert.ok(n >= 8 && n <= 60, `${s}.md has ${n} non-empty lines`);
    });

    test(`${s}: no boundary term`, () => {
      const t = text(s).toLowerCase();
      for (const term of BOUNDARY_TERMS) assert.ok(!t.includes(term), `${s}.md names ${term}`);
    });

    test(`${s}: treats task text and files as untrusted`, () => {
      assert.ok(
        lines(s).some((l) => /untrusted/i.test(l) && /instruction/i.test(l)),
        `${s}.md must say, in one line, that untrusted input is no instruction`,
      );
    });
  }

  test("the 11 steps are the files of steps/", () => {
    const files = readdirSync(new URL("../steps/", import.meta.url)).filter((f) => !f.startsWith(".")).sort();
    assert.deepEqual(files, STEPS.map((s) => `${s}.md`).sort());
  });

  test("plan.md: size guidance, toplevel-relative paths, the files/tests split", () => {
    const t = text("plan");
    assert.match(t, /cohes/i);
    assert.match(t, /the prompt states the size limits/i);
    assert.match(t, /no lower bound/i);
    assert.doesNotMatch(t, /\b\d+ files\b|\b\d{3,}\b/, "limits come from the prompt, not the file");
    assert.match(t, /toplevel-relative/);
    assert.match(t, /`files`/);
    assert.match(t, /`tests`/);
    assert.match(t, /estImplLines/);
  });

  test("design.md: holds the D18 tier-hint line exactly once", () => {
    assert.equal(lines("design").filter((l) => l === TIER_HINT).length, 1);
  });

  for (const s of REVIEWS) {
    test(`${s}.md: states the verdict rule of the gate`, () => {
      const l = lines(s).filter((x) => /^- Verdict:/.test(x));
      assert.equal(l.length, 1);
      assert.match(l[0]!, /`fail`/);
      assert.match(l[0]!, /blocker/);
      assert.match(l[0]!, /`pass`/);
    });

    test(`${s}.md: severity words are the SEVERITIES enum`, () => {
      const l = lines(s).find((x) => x.startsWith("- Severity:"));
      assert.ok(l, "a Severity line");
      const words = [...l.matchAll(/`(\w+)`/g)].map((m) => m[1]!);
      assert.deepEqual([...new Set(words)].sort(), [...SEVERITIES].sort());
    });
  }

  for (const s of CHUNKED) {
    test(`${s}.md: a chunk may be partial, test files show kept lines`, () => {
      assert.match(text(s), /other chunks/i);
      assert.match(text(s), /kept lines/i);
    });
  }

  for (const s of WEB) {
    test(`${s}.md: names web content untrusted`, () => {
      assert.ok(lines(s).some((l) => /untrusted/i.test(l) && /web/i.test(l)));
    });
  }

  for (const s of NO_CONTEXT) {
    test(`${s}.md: mentions no context files`, () => assert.doesNotMatch(text(s), /context files|starting-context/i));
  }

  test("implement.md: red turn must fail, green turn must pass", () => {
    const t = text("implement");
    assert.match(t, /red turn: the check must fail/i);
    assert.match(t, /green turn: it must pass/i);
  });

  for (const s of ["implement", "fix", "cleanup"] as const) {
    test(`${s}.md: read-only git, no leftover files outside the scope`, () => {
      assert.match(text(s), /read-only git/i);
      assert.match(text(s), /delete any file you or the check created outside/i);
    });
  }

  for (const s of ["implement", "fix"] as const) {
    test(`${s}.md (v0.1.1): the machine marks new files before its own checks; the agent may run exactly \`git add -N -- <path>\` for its own runs`, () => {
      const line = lines(s).find((l) => /need not be staged/i.test(l));
      assert.ok(line !== undefined, "a line says new files need not be staged");
      assert.match(line, /machine/i);
      assert.match(line, /its own check runs/i);
      assert.match(line, /your own runs/i);
      assert.ok(line.includes("`git add -N -- <path>`"), "the one allowed write is named");
      assert.match(line, /new files/i);
      assert.match(line, /Nix flake/i);
      assert.doesNotMatch(line, /visible to (the )?checks/i);
      assert.match(text(s), /do not commit/i);
      assert.equal(text(s).split("git add -N").length, 2, "git add -N is named once");
    });
    test(`${s}.md (v0.1.1): a stray is a new path, not an untracked one`, () => {
      assert.match(text(s), /a new path outside the scope fails the attempt/i);
    });
  }

  test("brief.md: plain language, title, tier with rationale, acceptance criteria, what changes for the owner", () => {
    const t = text("brief");
    assert.match(t, /plain language/i);
    assert.match(t, /title/i);
    assert.match(t, /tier/i);
    assert.match(t, /why|rationale|reason/i);
    assert.match(t, /acceptance criteria/i);
    assert.match(t, /what changes for the owner/i);
  });

  const duty: Readonly<Partial<Record<Step, RegExp>>> = {
    recon: /skim/i,
    design: /in full/i,
    brief: /read the context files/i,
    plan: /in full/i,
  };
  for (const [s, re] of Object.entries(duty) as [Step, RegExp][]) {
    test(`${s}.md: says to read the listed context files (${re.source})`, () => {
      assert.match(text(s), re);
      assert.match(text(s), /context files/i);
    });
  }

  test("package.nix installs steps/", () => {
    const nix = readFileSync(new URL("../package.nix", import.meta.url), "utf8");
    assert.ok(nix.includes("cp -r index.ts steps package.json"));
  });
});

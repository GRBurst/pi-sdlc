// What every phase shares (spec §13, §14.3): the facts' evidence list, the result of a run with
// these facts (kept worktrees, evidence labels) and the agent effect a step builds.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "./support/config-fixture.ts";
import { freshAgent, initialFacts, resultOf, withEvidence } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import type { RunInput, Status } from "../src/core/types.ts";

const INPUT: RunInput = { task: "t", slug: "s", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const WORKTREES = [
  { id: "alpha", name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "pi-extensible-workflows/r1/slice-alpha" },
  { id: "beta", name: "slice-beta", path: "/runs/r1/slice-beta", branch: "pi-extensible-workflows/r1/slice-beta" },
];
const opened: RunFacts = { ...initialFacts(INPUT), worktrees: WORKTREES };

describe("withEvidence: the evidence list is the archive's source", () => {
  test("it appends {label, content} in order and leaves the facts it was given alone", () => {
    const a = withEvidence(initialFacts(INPUT), "design", "{}");
    const b = withEvidence(a, "overview", "# o\n");
    assert.deepEqual(initialFacts(INPUT).evidence, []);
    assert.deepEqual(a.evidence, [{ label: "design", content: "{}" }]);
    assert.deepEqual(b.evidence, [{ label: "design", content: "{}" }, { label: "overview", content: "# o\n" }]);
  });

  test("the result lists the labels, in order", () => {
    const run = withEvidence(withEvidence(initialFacts(INPUT), "design", "{}"), "plan", "# Plan");
    assert.deepEqual(resultOf(run, "failed", "x").evidence, ["design", "plan"]);
  });
});

describe("resultOf: the worktrees the run leaves in place (spec §9, §14.3, §15)", () => {
  for (const status of ["failed", "rejected", "plan_rejected", "human_stop"] as const satisfies readonly Status[]) {
    test(`${status}: every opened worktree, as {name, path, branch}`, () => {
      assert.deepEqual(resultOf(opened, status, "m").worktrees, [
        { name: "slice-alpha", path: "/runs/r1/slice-alpha", branch: "pi-extensible-workflows/r1/slice-alpha" },
        { name: "slice-beta", path: "/runs/r1/slice-beta", branch: "pi-extensible-workflows/r1/slice-beta" },
      ]);
    });
  }

  test("none opened: an empty list", () => {
    assert.deepEqual(resultOf(initialFacts(INPUT), "failed", "m").worktrees, []);
  });

  test("completed: an empty list for now (finalize decides what it keeps)", () => {
    assert.deepEqual(resultOf(opened, "completed", "m").worktrees, []);
  });

  test("the list is a copy: the facts' records are not the result's", () => {
    const result = resultOf(opened, "failed", "m");
    assert.notEqual(result.worktrees[0], WORKTREES[0]);
    assert.deepEqual(Object.keys(result.worktrees[0]).sort(), ["branch", "name", "path"]);
  });
});

describe("freshAgent: a step's agent effect in a fresh session outside every scope", () => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.models.planReview = { low: "pr-low", standard: "pr-std", critical: "pr-crit" };

  test("label <step>:-:<attempt>, the role's alias at the tier, the step's schema and retries", () => {
    assert.deepEqual(freshAgent(cfg, "planReview", "plan_review", "critical", 2, "the prompt"), {
      kind: "agent", label: "plan_review:-:2", step: "plan_review", model: "pr-crit", prompt: "the prompt",
      schema: "review", worktree: null, session: null, retries: 0,
    });
    const brief = freshAgent(cfg, "brief", "brief", "standard", 0, "p");
    assert.equal(brief.kind === "agent" && brief.label, "brief:-:0");
    assert.equal(brief.kind === "agent" && brief.retries, 1);
  });

  test("a role the config has no model for is a broken config: a RangeError naming the role", () => {
    const broken = defaultConfig();
    delete broken.workflows.hybrid.models.planReview;
    assert.throws(() => freshAgent(broken, "planReview", "plan_review", "standard", 0, "p"), (e: unknown) => e instanceof RangeError && /role planReview/.test(e.message));
  });
});

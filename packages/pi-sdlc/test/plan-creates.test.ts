// A planned file exists or is marked as new (docs/pre-designed/pi-sdlc-next-0.6/start.md, part B, rule 2; AC-B7 to AC-B10):
// `creates` of a slice, the rule in `validatePlan`, the plan phase and the adjust phase that ask for it, the list the reviewers get.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { planValue } from "../src/core/decode.ts";
import { validatePlan } from "../src/core/plan.ts";
import type { TrackedFiles } from "../src/core/plan.ts";
import type { Effect, EffectResult, Slice, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { REAL_PLANS } from "./support/real-plans.ts";
import * as sim from "./support/sim.ts";
import type { Script, Trace } from "./support/sim.ts";

const REPO = "/home/u/projects/web";
const HINT =
  "Correct each such path, or list it in `creates` of the slice that makes it. If you expected to find it, it may belong to another " +
  "repository: then leave it as it is. The plan is then rejected and the owner is told.";
const absent = (at: string, field: string, path: string, where = `${REPO} at 0123456`): string =>
  `${at}: ${field}: "${path}" does not exist in this repository (${where}) and no slice lists it in \`creates\``;

const slice = (id: string, files: string[], tests: string[], over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files, tests, check: "npm test", estImplLines: 10, covers: ["AC-1"], ...over,
});
const planOf = (...slices: Slice[]): TddPlan => ({ slices, suiteCheck: null });
const tracking = (...paths: string[]): TrackedFiles => ({ at: `${REPO} at 0123456`, paths });
const errorsOf = (plan: TddPlan, tracked: TrackedFiles | null): string[] => validatePlan(plan, defaultConfig(), "standard", ["AC-1"], tracked).errors;

describe("validatePlan: a planned path is tracked or stands in `creates`", () => {
  test("a tracked path needs no mark, a new one does; the hint comes once, after the paths", () => {
    const plan = planOf(slice("a", ["src/old.ts", "src/new.ts"], ["test/new.test.ts"]));
    assert.deepEqual(errorsOf(plan, tracking("src/old.ts")), [
      absent("slice #1 (a)", "files", "src/new.ts"), absent("slice #1 (a)", "tests", "test/new.test.ts"), HINT,
    ]);
    plan.slices[0].creates = ["src/new.ts", "test/new.test.ts"];
    assert.deepEqual(errorsOf(plan, tracking("src/old.ts")), []);
  });

  test("without a listing the rule is off", () => {
    assert.deepEqual(errorsOf(planOf(slice("a", ["src/new.ts"], ["test/new.test.ts"])), null), []);
  });

  test("a slice may use a file that another slice makes, without a mark of its own", () => {
    const makes = slice("a", ["src/new.ts"], ["test/a.test.ts"], { creates: ["src/new.ts"] });
    const uses = slice("b", ["src/new.ts"], ["test/a.test.ts"], { dependsOn: ["a"] });
    assert.deepEqual(errorsOf(planOf(makes, uses), tracking("test/a.test.ts")), []);
  });

  test("a file that moves: the old path is tracked, the new one is marked; a file that a slice deletes is tracked", () => {
    const moves = slice("a", ["src/from.ts", "src/to.ts", "src/gone.ts"], ["test/a.test.ts"], { creates: ["src/to.ts"] });
    assert.deepEqual(errorsOf(planOf(moves), tracking("src/from.ts", "src/gone.ts", "test/a.test.ts")), []);
  });

  test("a mark on a path that is not in the slice's files or tests is an error, with or without a listing", () => {
    const plan = planOf(slice("a", ["src/a.ts"], ["test/a.test.ts"], { creates: ["src/b.ts"] }), slice("b", ["src/b.ts"], ["test/b.test.ts"]));
    const stray = 'slice #1 (a): creates: "src/b.ts" is in neither `files` nor `tests` of this slice';
    assert.deepEqual(errorsOf(plan, tracking("src/a.ts", "test/a.test.ts", "src/b.ts", "test/b.test.ts")), [stray]);
    assert.deepEqual(errorsOf(plan, null), [stray]);
  });

  test("a mark on a tracked file, or a mark twice, costs no round", () => {
    const plan = planOf(slice("a", ["src/a.ts"], ["test/a.test.ts"], { creates: ["src/a.ts", "src/a.ts"] }));
    assert.deepEqual(errorsOf(plan, tracking("src/a.ts", "test/a.test.ts")), []);
  });

  test("a path is compared as git spells it: a blank, a quote and a letter outside ASCII; another case is another file", () => {
    const odd = ['docs/a "b" é.md', "docs/tab.md", "Src/A.ts"];
    assert.deepEqual(errorsOf(planOf(slice("a", odd, ["test/a.test.ts"])), tracking(...odd, "test/a.test.ts")), []);
    assert.deepEqual(errorsOf(planOf(slice("a", ["src/A.ts"], ["test/a.test.ts"])), tracking(...odd, "test/a.test.ts")), [absent("slice #1 (a)", "files", "src/A.ts"), HINT]);
  });

  test("a path that is only spelt wrong gets both errors at once when it is new too; one that can be no path gets one", () => {
    const spelt = errorsOf(planOf(slice("a", ["./src/new.ts"], ["test/a.test.ts"])), tracking("test/a.test.ts"));
    assert.deepEqual(spelt.slice(1), [absent("slice #1 (a)", "files", "./src/new.ts"), HINT]);
    assert.match(spelt[0], /write "src\/new\.ts"/);
    for (const bad of [`${REPO}/src/a.ts`, "../new/flake.nix", "", "src/\u0007.ts"]) {
      assert.equal(errorsOf(planOf(slice("a", [bad], ["test/a.test.ts"])), tracking("test/a.test.ts")).length, 1, JSON.stringify(bad));
    }
  });

  test("a hostile path is quoted in the message", () => {
    const [error] = errorsOf(planOf(slice("a", ['x" and `y`'], ["test/a.test.ts"])), tracking("test/a.test.ts"));
    assert.ok(error.includes(JSON.stringify('x" and `y`')), error);
  });
});

test("planValue keeps `creates`, as a copy; without it the key is absent; a wrong type is no plan", () => {
  const given = { ...slice("a", ["src/a.ts"], ["test/a.test.ts"]), creates: ["src/a.ts"] };
  const plan = planValue({ slices: [given], suiteCheck: null });
  assert.deepEqual(plan?.slices[0], given);
  given.creates.push("x");
  assert.deepEqual(plan?.slices[0].creates, ["src/a.ts"]);
  const { creates: _, ...bare } = given;
  assert.equal("creates" in (planValue({ slices: [bare], suiteCheck: null })?.slices[0] ?? {}), false);
  for (const creates of ["src/a.ts", [1], null]) assert.equal(planValue({ slices: [{ ...bare, creates }], suiteCheck: null }), null);
});

test("AC-B10: of the ten plans of the real runs, with the new files marked, only that of run 4 fails, on the files of the other repository", () => {
  const failed = REAL_PLANS.flatMap(({ run, slices, untracked, made }) => {
    // the slices of those versions were built one after the other
    const plan = planOf(...slices.map((s, i) => {
      const paths = [...s.files, ...s.tests];
      return slice(`s${i + 1}`, [...s.files], [...s.tests], { creates: paths.filter((p) => made.includes(p)), ...(i === 0 ? {} : { dependsOn: [`s${i}`] }) });
    }));
    const planned = plan.slices.flatMap((s) => [...s.files, ...s.tests]);
    const errors = errorsOf(plan, tracking(...planned.filter((p) => !untracked.includes(p))));
    return errors.length === 0 ? [] : [[run, ...errors]];
  });
  assert.equal(REAL_PLANS.length, 10);
  assert.deepEqual(failed, [[
    4, absent("slice #1 (s1)", "files", "modules/home-manager/features/apps.nix"), absent("slice #1 (s1)", "tests", "checks/eval-assertions.nix"),
    absent("slice #2 (s2)", "tests", "checks/eval-assertions.nix"), HINT,
  ]]);
});

// ---- whole runs on the simulator ----

const LISTED = "languages:-:0";
const listing = (...paths: string[]): EffectResult => sim.shell(0, paths.map((p) => `${p}\0`).join(""));
/** Alpha changes a file and makes its test; beta builds on both and makes two files. */
const PLAN = planOf(
  sim.slice("alpha", { creates: ["test/alpha.test.ts"] }),
  sim.slice("beta", { files: ["src/alpha.ts", "src/beta.ts"], tests: ["test/alpha.test.ts", "test/beta.test.ts"], dependsOn: ["alpha"], creates: ["src/beta.ts", "test/beta.test.ts"] }),
);
const unmarked = (): TddPlan => ({ ...PLAN, slices: PLAN.slices.map(({ creates: _, ...s }) => s) });
const run = (script: Script, plan: TddPlan = PLAN, repo: string | null = REPO, policy?: sim.Policy): Trace =>
  sim.runScripted({ input: sim.baseInput(repo === null ? {} : { repo }), cfg: defaultConfig(), design: sim.designOf("standard"), plan }, script, policy);
const promptOf = (t: Trace, label: string): string => {
  const e = t.effects.find((x): x is Extract<Effect, { kind: "agent" }> => x.kind === "agent" && x.label === label);
  assert.ok(e !== undefined, `no ${label}`);
  return e.prompt;
};
const MADE = "Files this plan makes (a slice marks each as new):\n";
const UNMARKED = "Paths of this slice that do not exist here and that it does not mark as new:\n";
const MEANT = "Does the slice make each of these? One that it expects to find is misspelled or in another repository: that is a blocker. A new file whose mark was forgotten is no finding.";
const ASKED = "Is one of them a file that the design treats as existing? That is a blocker: it may be in another repository.";

describe("the plan phase", () => {
  test("AC-B7: a plan that forgets `creates` gets the errors in its next round, with the repository's path; the marked plan passes", () => {
    const t = run({ [LISTED]: listing("src/alpha.ts"), "plan:-:0": sim.ok(unmarked()) });
    assert.equal(t.result.status, "completed", t.result.message);
    const told = [
      absent("slice #1 (alpha)", "tests", "test/alpha.test.ts"), absent("slice #2 (beta)", "files", "src/beta.ts"),
      absent("slice #2 (beta)", "tests", "test/alpha.test.ts"), absent("slice #2 (beta)", "tests", "test/beta.test.ts"), HINT,
    ];
    assert.ok(promptOf(t, "plan:-:1").includes(`fix these findings:\n${told.map((e) => `- ${e}`).join("\n")}\n`), promptOf(t, "plan:-:1"));
    assert.ok(!t.effects.some((e) => e.kind === "agent" && e.label === "plan_review:-:0"), "an invalid plan is not reviewed");
    assert.deepEqual(t.run.plan?.slices.map((s) => s.creates), [["test/alpha.test.ts"], ["src/beta.ts", "test/beta.test.ts"]]);
  });

  const REJECTED = "The plan was rejected in 2 rounds (planReviewRounds 2) at tier standard; no worktree was opened. Relaunch with the feedback in the task, or in a handover file passed with --context.";
  const toOwner = (where: string, files: string): string =>
    `The plan names files that do not exist in this repository (${where}): they may belong to another repository, and a run can change only the one it is started in. ` +
    `If so, start it there. If the plan is to make them here, say in the task that they are new.\nThe files: ${files}\n\n${REJECTED}`;

  test("a plan that stays wrong ends the run: the owner reads first that it may be the wrong repository, and nothing meant for the planner", () => {
    const t = run({ [LISTED]: listing("src/alpha.ts") }, unmarked());
    assert.equal(t.result.status, "plan_rejected");
    assert.equal(t.result.message, toOwner(`${REPO} at 0123456`, '"test/alpha.test.ts", "src/beta.ts", "test/beta.test.ts"'));
  });

  test("with many long paths the text for the owner is short, and what matters is not cut; other findings follow", () => {
    const files = (id: string): string[] => Array.from({ length: 3 }, (_, i) => `modules/${id}/${"deep/".repeat(80)}${i}.nix`);
    const plan = planOf(...["a", "b", "c", "d"].map((id, i, ids) => slice(id, files(id), [`checks/${id}.nix`], { covers: ["AC-1", "AC-2"], ...(i === 0 ? {} : { dependsOn: [ids[i - 1]] }), ...(i === 3 ? { check: "-x" } : {}) })));
    const { message } = run({ [LISTED]: listing("src/alpha.ts") }, plan).result;
    assert.ok(message.startsWith(`The plan names files that do not exist in this repository (${REPO} at 0123456): they may belong to another repository,`), message);
    assert.match(message, /\nThe files: "modules\/a\/.*", "checks\/a\.nix", .* and 11 more\n/);
    assert.ok(message.endsWith(`${REJECTED} Last findings:\nslice #4 (d): check: ${message.split("check: ").at(-1)}`), message);
    assert.ok(!message.includes("does not exist in this repository (") && message.length < 2500, String(message.length));
  });

  test("a call without `repo` (of a version that had none) names the commit alone", () => {
    const t = run({ [LISTED]: listing("src/alpha.ts") }, unmarked(), null);
    assert.ok(t.result.message.startsWith("The plan names files that do not exist in this repository (at 0123456): they may"), t.result.message);
  });

  test("AC-B8: the listing failed: the unmarked plan passes, with the warning of the listing and no other", () => {
    const t = run({ [LISTED]: sim.shell(128, "", "fatal: no index\n") }, unmarked());
    assert.equal(t.result.status, "completed", t.result.message);
    assert.deepEqual(t.result.warnings, ["language listing: git ls-files exited 128: fatal: no index; no language guides"]);
    assert.ok(promptOf(t, "plan_review:-:0").includes("\n\nFiles this plan makes: none\n\n"));
  });

  test("AC-B9: the plan review lists every path of `creates`, once, and asks about them; a mark on a file that exists is said to be harmless", () => {
    const marks = planOf(...PLAN.slices.map((s) => ({ ...s, creates: [...s.files, ...s.tests] })));
    const t = run({ [LISTED]: listing("src/alpha.ts") }, marks);
    assert.ok(promptOf(t, "plan_review:-:0").includes(
      `${MADE}- src/alpha.ts (it exists already: a wrong mark, but no finding)\n- test/alpha.test.ts\n- src/beta.ts\n- test/beta.test.ts\n\n${ASKED}`), promptOf(t, "plan_review:-:0"));
  });

  test("the planner is told of the field in its rules and in the form of its answer, in every round", () => {
    const t = run({ [LISTED]: listing("src/alpha.ts"), "plan:-:0": sim.ok(unmarked()) });
    for (const label of ["plan:-:0", "plan:-:1"]) {
      const p = promptOf(t, label);
      assert.match(p, /^- `creates` lists those of the slice's `files` and `tests` that do not exist yet/m);
      assert.match(p, /Never mark a file as new that the design treats as existing/);
      assert.match(p, /"creates" \(optional/);
    }
  });

  test("the implementer sees which files its slice makes", () => {
    assert.ok(promptOf(run({ [LISTED]: listing("src/alpha.ts") }), "implement:alpha:0").includes('"creates":["test/alpha.test.ts"]'));
  });
});

describe("the adjustment slice: it is built on the accepted slices, so their paths exist", () => {
  /** Alpha asks in passing; the queue consult makes an adjustment slice of it. `extra`: a path that a ruling gave alpha. */
  const adjusted = (adj: Slice, listed: EffectResult = listing("src/alpha.ts")): Trace => {
    const question = { id: "unit", blocking: false, kind: "gap", question: "Round up?", evidence: "", proposedDefault: "no" };
    const scope = { id: "extra", blocking: true, kind: "scope", question: "May I add src/extra.ts?", evidence: "", proposedDefault: "no" };
    const ruling = sim.s1Ruling("q2", {
      shiftTier: 2, addPaths: [{ path: sim.EXTRA_PATH, role: "file" }],
      flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: true },
    });
    return run({
      [LISTED]: listed,
      "implement:alpha:0": (n) => sim.ok({ claimedPassed: false, summary: "worked", ...(n === 0 ? { questions: [question, scope] } : {}) }),
      "guardian:-:1": { ok: true, value: { rulings: [ruling] }, contextTokens: 1000 } as EffectResult,
      "plan:-:adj": sim.ok(planOf(adj)),
    }, PLAN, REPO, (e) => (e.kind === "agent" && e.schema === "queueRuling" ? sim.queueRulingAnswer(e.prompt, () => "adjustment") : undefined));
  };
  const ran = (t: Trace): boolean => t.effects.some((e) => e.kind === "openWorktree" && e.worktree === "slice-omega");
  const omega = (files: string[], over: Partial<Slice> = {}): Slice => slice("omega", files, ["test/alpha.test.ts", "test/omega.test.ts"], { creates: ["test/omega.test.ts"], ...over });

  test("files that accepted slices made, or that a ruling added to one, exist: the review does not ask about them", () => {
    const t = adjusted(omega(["src/beta.ts", sim.EXTRA_PATH, "src/omega.ts"], { creates: ["src/omega.ts", "test/omega.test.ts"] }));
    assert.ok(t.run.plan?.slices[0].files.includes(sim.EXTRA_PATH), "the ruling extended alpha");
    assert.deepEqual([t.result.status, ran(t), t.run.adjust], ["completed", true, "assess"], t.result.warnings.join("\n"));
    assert.ok(promptOf(t, "plan_review:-:adj").includes(`${MADE}- src/omega.ts\n- test/omega.test.ts\n\n${ASKED}`), promptOf(t, "plan_review:-:adj"));
    assert.ok(!promptOf(t, "plan_review:-:adj").includes("does not mark"));
  });

  test("a new file without a mark: the slice is built, for its plan has no second round; the review is asked about the file", () => {
    const t = adjusted(omega(["src/alpha.ts", "src/omega.ts"]));
    assert.deepEqual([t.result.status, ran(t), t.result.warnings], ["completed", true, []]);
    assert.ok(promptOf(t, "plan_review:-:adj").includes(`${MADE}- test/omega.test.ts\n\n${ASKED}\n\n${UNMARKED}- src/omega.ts\n\n${MEANT}\n\n`), promptOf(t, "plan_review:-:adj"));
  });

  test("the listing failed: nobody knows which files exist, and the review is not asked", () => {
    const t = adjusted(omega(["src/omega.ts"]), sim.shell(128));
    assert.equal(ran(t), true);
    assert.ok(!promptOf(t, "plan_review:-:adj").includes("does not mark"));
  });

  test("its planner is told of the field, and that there is one round", () => {
    const p = promptOf(adjusted(omega(["src/alpha.ts"])), "plan:-:adj");
    assert.match(p, /^- `creates` lists those of the slice's `files` and `tests` that do not exist yet/m);
    assert.match(p, /The paths of the accepted slices exist/);
    assert.match(p, /the reviewer is asked about any other path/);
    assert.ok(!p.includes("is not valid"), "no path refuses this plan");
    assert.match(p, /"creates" \(optional/);
  });
});

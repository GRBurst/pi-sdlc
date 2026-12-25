// T machine-wave-git (Package 2B-2, amendments C2, C5, C8, F1): whole runs of the real machine whose git commands are executed on
// a real repository. The worktrees are opened as pew opens them, every agent in a worktree writes files and leaves a commit behind
// (pew's snapshot), every shell runs in the worktree its effect names; only what the models say is made up. Each run starts more
// than a hundred git processes, so there are few of them: `machine-wave.test.ts` covers the breadth on the simulated repository.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SdlcConfig } from "../src/core/config.ts";
import { partialCommand } from "../src/core/partial-branch.ts";
import { initialFacts } from "../src/core/state.ts";
import type { Effect, EffectResult, Ruling, Slice, TddPlan } from "../src/core/types.ts";
import { WAVE_PROPERTIES } from "./support/ac4-properties.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import * as sim from "./support/sim.ts";
import type { Trace } from "./support/sim.ts";

const { ok, err } = sim;
const boxes: GitSandbox[] = [];
after(() => boxes.forEach((b) => b.remove()));

/** What a turn does: it finds `sees` in its worktree (null: no such file), writes `files` into it and answers `says`. */
interface Turn { sees?: Record<string, string | null>; files?: Record<string, string>; says?: EffectResult }
const WORKED = ok({ claimedPassed: false, summary: "did the work" });
const asks = (id: string, over: object = {}): EffectResult =>
  ok({ claimedPassed: false, summary: "asking", questions: [{ id, blocking: true, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "the default", ...over }] });

/** A slice that owns `src/<id>.txt` and is done when that file says so. */
const lineOf = (id: string, over: Partial<Slice> = {}): Slice =>
  sim.slice(id, { files: [`src/${id}.txt`], tests: [`test/${id}.txt`], check: `grep -q done src/${id}.txt`, ...over });
/** The turns of a slice without surprises: the tests, then the work. */
const plainTurns = (id: string): Turn[] => [{ files: { [`test/${id}.txt`]: "expects done\n" } }, { files: { [`src/${id}.txt`]: "done\n" } }];

interface RealRun {
  t: Trace;
  box: GitSandbox;
  /** The exit code of every shell, by label. */
  exits: Map<string, number | null>;
  /** The prompts of the workers' turns, by label. */
  prompts: Map<string, string[]>;
  /** The content of `path` in the commit `rev` of the caller's repository, or null. */
  at(rev: string, path: string): string | null;
}

interface Options {
  cfg?: SdlcConfig;
  /** What the guardian's ruling on a question that blocks has beside its plain answer. */
  ruling?: Partial<Ruling>;
  /** The queued questions ask for this slice. */
  adjustment?: Slice;
}

/** Runs `plan` in a fresh repository. `turns`: what the workers of each slice do, one entry a turn, whatever its label. */
function real(plan: TddPlan, turns: Record<string, Turn[]>, { cfg = defaultConfig(), ruling = {}, adjustment }: Options = {}): RealRun {
  const box = gitSandbox("pi-sdlc-wave-git-");
  boxes.push(box);
  const git = box.git();
  git("init", "-q", "-b", "main");
  mkdirSync(join(box.dir, "src"));
  writeFileSync(join(box.dir, "src/base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const paths = new Map<string, string>();
  const exits: RealRun["exits"] = new Map();
  const prompts: RealRun["prompts"] = new Map();
  const taken = new Map<string, number>();
  const info = { input: sim.baseInput(), cfg, design: sim.designOf("standard"), plan };
  const happy = sim.happyWorld(info, new Map());
  const rng = new sim.Rng(7);

  function answer(e: Effect): EffectResult | undefined {
    switch (e.kind) {
      case "runWave": return undefined;
      case "openWorktree": {
        const path = join(box.base, "wt", e.worktree);
        const branch = `pi-extensible-workflows/r1/${e.worktree}`;
        git("worktree", "add", "-q", "-b", branch, path, "HEAD");
        paths.set(e.worktree, path);
        return ok({ path, branch });
      }
      case "shell": {
        const cwd = e.worktree === null ? box.dir : paths.get(e.worktree);
        assert.ok(cwd !== undefined, `${e.label} runs in ${String(e.worktree)}, which was not opened`);
        const r = box.sh(e.cmd, cwd);
        exits.set(e.label, r.status);
        return ok({ exitCode: r.status, stdout: r.stdout, stderr: r.stderr });
      }
      case "agent": {
        const cwd = e.worktree === null ? undefined : paths.get(e.worktree);
        const id = e.label.split(":")[1];
        let result: EffectResult | undefined;
        if (cwd !== undefined && (e.step === "implement" || e.step === "fix")) {
          const n = taken.get(id) ?? 0;
          taken.set(id, n + 1);
          prompts.set(e.label, [...(prompts.get(e.label) ?? []), e.prompt]);
          const turn = turns[id]?.[n];
          if (turn === undefined) return err("NO_TURN", `the slice ${id} has no turn ${n}: ${e.label}`);
          for (const [path, content] of Object.entries(turn.sees ?? {})) assert.equal(existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8") : null, content, `${e.label} finds ${path}`);
          for (const [path, content] of Object.entries(turn.files ?? {})) {
            mkdirSync(dirname(join(cwd, path)), { recursive: true });
            writeFileSync(join(cwd, path), content);
          }
          result = turn.says ?? WORKED;
        }
        if (e.schema === "queueRuling" && adjustment !== undefined) result = sim.queueRulingAnswer(e.prompt, () => "adjustment");
        else if (e.step === "guardian" && e.schema !== "queueRuling") result = { ok: true, value: { rulings: sim.askedIds(e.prompt).map((q) => sim.s1Ruling(q, ruling)) }, contextTokens: 1000 };
        if (e.label === "plan:-:adj") result = ok({ slices: [adjustment], suiteCheck: plan.suiteCheck });
        // pew commits what an agent left in its worktree
        if (cwd !== undefined) box.sh("git add -A && { git diff --cached --quiet || git commit -qm snapshot; }", cwd);
        return result ?? happy(e);
      }
      default: return happy(e);
    }
  }
  const at: RealRun["at"] = (rev, path) => {
    const r = box.sh(`git show '${rev}:${path}'`);
    return r.status === 0 ? r.stdout : null;
  };
  const t = sim.runMachine(info, answer, true, undefined, (n) => rng.int(0, n - 1));
  assert.deepEqual(Object.fromEntries(taken), Object.fromEntries(Object.entries(turns).map(([id, xs]) => [id, xs.length])), `the turns taken: ${t.result.message}`);
  return { t, box, exits, prompts, at };
}

const violations = (t: Trace): string[] => Object.entries(WAVE_PROPERTIES).flatMap(([name, check]) => check(t).map((v) => `${name}: ${v}`));
const waves = (t: Trace): string[] => t.effects.flatMap((e) => (e.kind === "runWave" ? [e.branches.map((b) => b.id).join(" ")] : []));
/** The caller's checkout is as it was: on its branch, at its commit, clean. */
const untouched = ({ box }: RealRun): void => {
  assert.equal(box.git()("rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(box.git()("log", "--format=%s", "main"), "base");
  assert.equal(box.git()("status", "--porcelain"), "");
};

describe("the partial branch's command on a real repository", () => {
  const NAME = "sdlc/context-flag-partial";
  /** A run that ends with one slice accepted, on the branch `done`, the caller on `main`. The command of a run without waves starts at
   * the slice's commit, one with waves at the integration's. */
  function stopped(): { box: GitSandbox; tip: string; commands: string[] } {
    const box = gitSandbox("pi-sdlc-partial-");
    boxes.push(box);
    const git = box.git();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("switch", "-q", "-c", "done");
    git("commit", "-q", "--allow-empty", "-m", "alpha");
    const tip = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    const worktree = { id: "@integration", name: "integration", path: "/x", branch: "done" };
    const outcome = { id: "alpha", commit: tip, attempts: 1, finalModel: "m", audited: false, implLines: 1, checks: [] };
    const commands = [{ waves: 0, integration: null }, { waves: 1, integration: { worktree, commit: tip } }].map((over) => {
      const command = partialCommand(defaultConfig(), { ...initialFacts(sim.baseInput(), true), slices: [outcome], ...over });
      assert.ok(command !== null);
      return command.cmd;
    });
    return { box, tip, commands };
  }
  /** What the command must leave alone: where the caller is, and what every ref and the tree hold. */
  const state = (box: GitSandbox): string[] => [box.git()("symbolic-ref", "HEAD"), box.git()("rev-parse", "HEAD"), box.git()("status", "--porcelain"), box.git()("for-each-ref")];

  test("it makes the branch; run again it succeeds and changes nothing; the caller's checkout is as it was", () => {
    for (const i of [0, 1]) {
      const { box, tip, commands } = stopped();
      const before = state(box);
      assert.equal(box.sh(commands[i]).status, 0);
      const made = state(box);
      assert.equal(box.git()("rev-parse", `refs/heads/${NAME}`), tip);
      assert.deepEqual(made.slice(0, 3), before.slice(0, 3));
      assert.equal(box.sh(commands[i]).status, 0);
      assert.deepEqual(state(box), made);
      assert.equal(box.git()("config", "--default", "none", `branch.${NAME}.merge`), "none", "it tracks nothing");
    }
  });

  test("a branch of that name that is at the commit already, checked out by the owner too, is taken for made and stays", () => {
    const { box, commands } = stopped();
    box.git()("switch", "-q", "-c", NAME, "done");
    const before = state(box);
    assert.equal(box.sh(commands[0]).status, 0);
    assert.deepEqual(state(box), before);
  });

  test("a branch of that name at another commit is refused with git's own words and code, and stays, checked out or not", () => {
    for (const checkedOut of [false, true]) {
      for (const i of [0, 1]) {
        const { box, commands } = stopped();
        box.git()(...(checkedOut ? ["switch", "-q", "-c", NAME, "main"] : ["branch", NAME, "main"]));
        const before = state(box);
        const bare = box.sh(`git branch ${NAME} done`);
        const r = box.sh(commands[i]);
        assert.notEqual(r.status, 0);
        assert.deepEqual([r.status, r.stdout, r.stderr], [bare.status, "", bare.stderr]);
        assert.deepEqual(state(box), before);
      }
    }
  });

  test("a branch below the name (`<slug>-partial/x`) is in the way: git's words and code, nothing made", () => {
    const { box, commands } = stopped();
    box.git()("branch", `${NAME}/x`, "main");
    const before = state(box);
    const r = box.sh(commands[0]);
    assert.equal(r.status, 128);
    assert.match(r.stderr, /^fatal: .*sdlc\/context-flag-partial\/x/);
    assert.deepEqual(state(box), before);
  });

  test("a start that is gone, or a name git does not take, is refused with git's words", () => {
    const { box, tip, commands } = stopped();
    const gone = box.sh(commands[0].replaceAll(tip, "0".repeat(39) + "1"));
    assert.equal(gone.status, 128);
    assert.match(gone.stderr, /^fatal: /);
    box.git()("branch", "sdlc", "main"); // sdlc/… cannot be made beside it
    assert.equal(box.sh(commands[1]).status, 128);
  });
});

describe("a whole run on a real repository", () => {
  test("an inline slice, then a wave: one lands, one asks amid its work and goes on with it, one fails on the merged tree and is reworked", () => {
    const after = { dependsOn: ["base"] };
    // gamma's check wants alpha's work named once it is there: only the merged tree can tell
    const gamma = lineOf("gamma", { ...after, check: "grep -q done src/gamma.txt && { ! test -f src/alpha.txt || grep -q alpha src/gamma.txt; }" });
    const r = real({ slices: [lineOf("base", { files: ["src/zero.txt"], check: "grep -q done src/zero.txt" }), lineOf("alpha", after), lineOf("beta", after), gamma], suiteCheck: "test -f src/base.txt" }, {
      base: [{ files: { "test/base.txt": "expects done\n" } }, { files: { "src/zero.txt": "done\n" } }],
      alpha: [{ sees: { "src/zero.txt": "done\n", "src/beta.txt": null }, files: { "test/alpha.txt": "expects done\n" } }, { files: { "src/alpha.txt": "done\n" } }],
      beta: [
        { files: { "test/beta.txt": "expects done\n" } },
        { files: { "src/beta.txt": "half\n" }, says: asks("which") },
        { sees: { "src/beta.txt": "half\n", "test/beta.txt": "expects done\n", "src/alpha.txt": "done\n" }, files: { "src/beta.txt": "half\ndone\n" } },
      ],
      gamma: [
        { files: { "test/gamma.txt": "expects done\n" } },
        { sees: { "src/alpha.txt": null }, files: { "src/gamma.txt": "done\n" } },
        { sees: { "src/alpha.txt": "done\n", "src/gamma.txt": "done\n" }, files: { "src/gamma.txt": "done beside alpha\n" } },
      ],
    });
    assert.equal(r.t.result.status, "completed", r.t.result.message);
    assert.deepEqual(waves(r.t), ["alpha beta gamma", "beta gamma"]);
    assert.equal(r.exits.get("merge-check:gamma:0"), 1);
    assert.match(r.prompts.get("implement:beta:0")?.at(-1) ?? "", /- which \(q1\): What about which\?\n {2}Proposed default: the default\n {2}Answer: Keep your default for q1\./);
    const tip = r.t.result.featureBranch ?? "";
    assert.deepEqual(["zero", "alpha", "beta", "gamma"].map((id) => r.at(tip, `src/${id}.txt`)), ["done\n", "done\n", "half\ndone\n", "done beside alpha\n"]);
    assert.deepEqual(r.t.result.slices.map((s) => [s.id, s.attempts]), [["base", 1], ["alpha", 1], ["beta", 1], ["gamma", 2]]);
    // the slices' own commits and the merges, none of pew's snapshots
    const subjects = r.box.git()("log", "--format=%s", tip).split("\n").sort();
    assert.deepEqual(subjects, [
      "base", ...["alpha", "base", "beta", "gamma"].map((id) => `sdlc(context-flag/${id}): Do ${id}`), ...["alpha", "beta", "gamma"].map((id) => `sdlc(context-flag): merge ${id}`),
    ].sort());
    assert.deepEqual(r.t.result.worktrees, []);
    assert.equal(r.box.git()("worktree", "list").split("\n").length, 1);
    assert.equal(r.box.git()("branch", "--list", "pi-extensible-workflows/*"), "");
    assert.deepEqual(violations(r.t), []);
    untouched(r);
  });

  test("a ruling gives one slice a path of a finished sibling: that one begins again on the tree that holds the change", () => {
    const alpha = lineOf("alpha", { files: ["src/alpha.txt", "src/shared.txt"] });
    const r = real({ slices: [alpha, lineOf("beta")], suiteCheck: null }, {
      alpha: [
        { files: { "test/alpha.txt": "expects done\n" } },
        { files: { "src/alpha.txt": "done\n", "src/shared.txt": "alpha's\n" } },
        { sees: { "src/alpha.txt": null, "src/shared.txt": "beta's\n", "test/alpha.txt": null }, files: { "test/alpha.txt": "expects done\n" } },
        { files: { "src/alpha.txt": "done\n", "src/shared.txt": "beta's\nalpha's\n" } },
      ],
      beta: [
        { says: asks("scope", { kind: "scope", question: "I need src/shared.txt, which another slice owns." }) },
        { files: { "test/beta.txt": "expects done\n" } },
        { files: { "src/beta.txt": "done\n", "src/shared.txt": "beta's\n" } },
      ],
    }, { ruling: {
      shiftTier: 2, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: true }, addPaths: [{ path: "src/shared.txt", role: "file" }],
    } });
    assert.equal(r.t.result.status, "completed", r.t.result.message);
    assert.deepEqual(waves(r.t), ["alpha beta", "beta", "alpha"]);
    const tip = r.t.result.featureBranch ?? "";
    assert.equal(r.at(tip, "src/shared.txt"), "beta's\nalpha's\n");
    assert.deepEqual(r.t.result.slices.map((s) => [s.id, s.attempts]), [["alpha", 2], ["beta", 1]]);
    assert.deepEqual(violations(r.t), []);
    untouched(r);
  });

  test("an adjustment slice after the wave: its worktree was opened at the launch HEAD, it is built on everything that landed", () => {
    const [first, second] = plainTurns("beta");
    const aside = asks("aside", { blocking: false });
    const r = real({ slices: [lineOf("alpha"), lineOf("beta")], suiteCheck: "test -f src/base.txt" }, {
      alpha: plainTurns("alpha"),
      beta: [first, { ...second, says: aside }],
      omega: [{ sees: { "src/alpha.txt": "done\n", "src/beta.txt": "done\n" }, files: { "test/omega.txt": "expects done\n" } }, { files: { "src/omega.txt": "done\n" } }],
    }, { adjustment: lineOf("omega", { covers: ["AC-1"] }) });
    assert.equal(r.t.result.status, "completed", r.t.result.message);
    assert.deepEqual(waves(r.t), ["alpha beta", "omega"]);
    const tip = r.t.result.featureBranch ?? "";
    assert.deepEqual(["alpha", "beta", "omega"].map((id) => r.at(tip, `src/${id}.txt`)), ["done\n", "done\n", "done\n"]);
    assert.equal(r.t.result.shifts?.adjustment, "omega");
    assert.deepEqual(r.t.result.worktrees, []);
    assert.deepEqual(violations(r.t), []);
    untouched(r);
  });

  test("a slice at the end of its ladder: the run stops, what landed is in the partial branch, the stopped slice's work in its worktree", () => {
    const cfg = defaultConfig();
    cfg.workflows.hybrid.ladder.standard = ["sdlc-hybrid-fix1"];
    cfg.workflows.hybrid.localRetryCap = 0;
    const r = real({ slices: [lineOf("alpha"), lineOf("beta"), lineOf("gamma")], suiteCheck: null }, {
      alpha: plainTurns("alpha"), beta: [plainTurns("beta")[0], { files: { "src/beta.txt": "half\n" } }], gamma: plainTurns("gamma"),
    }, { cfg });
    assert.equal(r.t.result.status, "human_stop", r.t.result.message);
    const partial = r.t.result.partialBranch ?? "";
    assert.deepEqual(["alpha", "beta", "gamma"].map((id) => r.at(partial, `src/${id}.txt`)), ["done\n", null, "done\n"]);
    assert.deepEqual(r.t.result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "slice-gamma", "integration"]);
    assert.equal(readFileSync(join(r.t.result.worktrees[1].path, "src/beta.txt"), "utf8"), "half\n");
    assert.deepEqual(violations(r.t), []);
    untouched(r);
  });
});

describe("a suite check that writes into the worktree it runs in: the baseline's is that of the slice built first (C16)", () => {
  /** alpha's worker writes both of its files; beta comes after it, and is listed before it unless `inOrder`. */
  function run(suiteCheck: string, own: string, { inOrder = false, chained = false }: { inOrder?: boolean; chained?: boolean }, betas: number): RealRun {
    const cfg = defaultConfig();
    if (!chained) cfg.slices.maxParallel = 1;
    const slices = [lineOf("alpha", { files: ["src/alpha.txt", own] }), lineOf("beta", chained ? { dependsOn: ["alpha"] } : {})];
    const alpha: Turn[] = [plainTurns("alpha")[0], { files: { "src/alpha.txt": "done\n", [own]: "alpha's\n" } }];
    // beta's work is done with its second turn; what comes after it cannot help
    const beta = [...plainTurns("beta"), ...Array.from({ length: betas - 2 }, (): Turn => ({}))];
    return real({ slices: inOrder ? slices : slices.reverse(), suiteCheck }, { alpha, beta }, { cfg });
  }
  const baseline = (r: RealRun): string[] => [...r.exits.keys()].filter((label) => label.startsWith("baseline:"));

  for (const [name, chained] of [["independent slices, one at a time", false], ["a chain", true]] as const) {
    test(`${name}, listed [beta, alpha], built alpha first: the suite creates a file that alpha owns; beta starts on alpha's`, () => {
      const r = run("echo made >src/made.txt", "src/made.txt", { chained }, 2);
      assert.equal(r.t.result.status, "completed", r.t.result.message);
      assert.deepEqual(baseline(r), ["baseline:alpha:0"]);
      assert.equal(r.t.run.schedule?.[0][0], "alpha");
      assert.equal(r.at(r.t.result.featureBranch ?? "", "src/made.txt"), "made\n");
      assert.deepEqual(violations(r.t), []);
      untouched(r);
    });

    test(`${name}: the suite changes a file on every run, which beta does not own: beta stops as in a plan listed in order, alpha is in the partial branch`, () => {
      const [listed, inOrder] = [false, true].map((x) => run("echo run >>src/base.txt", "src/base.txt", { chained, inOrder: x }, 6));
      for (const { t } of [listed, inOrder]) {
        assert.equal(t.result.status, "human_stop", t.result.message);
        assert.match(t.result.message, /^slice beta: attempt 4 failed with out_of_scope.*\n.*src\/base\.txt/);
        assert.equal(t.result.partialBranch, "sdlc/context-flag-partial");
        assert.deepEqual(t.result.slices.map((s) => s.id), ["alpha"]);
      }
      assert.equal(listed.t.result.message, inOrder.t.result.message);
    });
  }
});

describe("slices.maxParallel = 1 on a real repository: independent slices are stacked as a chain is (C16)", () => {
  const one = (cfg: SdlcConfig = defaultConfig()): SdlcConfig => {
    cfg.slices.maxParallel = 1;
    return cfg;
  };
  /** Nothing of the run was a wave's or was merged. */
  const inline = ({ t, exits }: RealRun): void => {
    assert.deepEqual(waves(t), []);
    assert.equal(t.run.integration, null);
    assert.deepEqual([...exits.keys()].filter((label) => /@integration|^(merge-|sync:|start:|carry:|apply:)/.test(label)), []);
    assert.deepEqual(violations(t), []);
  };
  const subjects = ({ box }: RealRun, branch: string): string[] => box.git()("log", "--reverse", "--format=%s", `main..${branch}`).split("\n");
  const did = (id: string): string => `sdlc(context-flag/${id}): Do ${id}`;

  test("a ruling gives a slice the path of one that comes after it; that one and an adjustment slice are built on the change", () => {
    const aside = asks("aside", { blocking: false });
    const beta = lineOf("beta", { files: ["src/beta.txt", "src/shared.txt"] });
    // the plan's order is not that of the ids: beta, whose worktree is the first, is built second
    const r = real({ slices: [beta, lineOf("alpha"), lineOf("gamma")], suiteCheck: "test -f src/base.txt" }, {
      alpha: [
        { says: asks("scope", { kind: "scope", question: "I need src/shared.txt, which another slice owns." }) },
        { files: { "test/alpha.txt": "expects done\n" } },
        { files: { "src/alpha.txt": "done\n", "src/shared.txt": "alpha's\n" } },
      ],
      beta: [
        { sees: { "src/alpha.txt": "done\n", "src/shared.txt": "alpha's\n" }, files: { "test/beta.txt": "expects done\n" } },
        { files: { "src/beta.txt": "done\n", "src/shared.txt": "alpha's\nbeta's\n" }, says: aside },
      ],
      gamma: [{ sees: { "src/shared.txt": "alpha's\nbeta's\n" }, files: { "test/gamma.txt": "expects done\n" } }, { files: { "src/gamma.txt": "done\n" } }],
      omega: [{ sees: { "src/gamma.txt": "done\n" }, files: { "test/omega.txt": "expects done\n" } }, { files: { "src/omega.txt": "done\n", "src/shared.txt": "all\n" } }],
    }, {
      cfg: one(), adjustment: lineOf("omega", { files: ["src/omega.txt", "src/shared.txt"], covers: ["AC-1"] }),
      ruling: { shiftTier: 2, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: true }, addPaths: [{ path: "src/shared.txt", role: "file" }] },
    });
    assert.equal(r.t.result.status, "completed", r.t.result.message);
    inline(r);
    const tip = r.t.result.featureBranch ?? "";
    assert.deepEqual(subjects(r, tip), ["alpha", "beta", "gamma", "omega"].map(did));
    assert.equal(r.at(tip, "src/shared.txt"), "all\n");
    assert.deepEqual(r.t.result.slices.map((s) => [s.id, s.attempts, s.checks.map((c) => c.scope)]), ["beta", "alpha", "gamma", "omega"].map((id) => [id, 1, ["slice_gate"]]));
    assert.equal(r.t.result.shifts?.adjustment, "omega");
    assert.deepEqual(r.t.result.worktrees, []);
    assert.equal(r.box.git()("branch", "--list", "pi-extensible-workflows/*"), "");
    untouched(r);
  });

  test("a slice at the end of its ladder: the partial branch holds the slices before it, its work stays in its worktree, the next one has not begun", () => {
    const cfg = one();
    cfg.workflows.hybrid.ladder.standard = ["sdlc-hybrid-fix1"];
    cfg.workflows.hybrid.localRetryCap = 0;
    const r = real({ slices: [lineOf("alpha"), lineOf("beta"), lineOf("gamma")], suiteCheck: null }, {
      alpha: plainTurns("alpha"), beta: [plainTurns("beta")[0], { files: { "src/beta.txt": "half\n" } }],
    }, { cfg });
    assert.equal(r.t.result.status, "human_stop", r.t.result.message);
    inline(r);
    const partial = r.t.result.partialBranch ?? "";
    assert.deepEqual(subjects(r, partial), [did("alpha")]);
    assert.deepEqual(r.t.result.worktrees.map((w) => w.name), ["slice-alpha", "slice-beta", "slice-gamma"]);
    assert.equal(readFileSync(join(r.t.result.worktrees[1].path, "src/beta.txt"), "utf8"), "half\n");
    assert.equal(r.box.git(r.t.result.worktrees[2].path)("rev-parse", "HEAD"), r.box.git()("rev-parse", "main"));
    untouched(r);
  });
});

// The finalize phase (spec §9 cleanup, artifacts and finalize (1)–(6), §11, §14.3, §15; plan M1.14). The machine is
// scripted as in machine-slice.test.ts: a responder answers every effect in the shapes the adapter will give (spec
// §14.3) and the tests read the effect sequence and the result. A stand-in phase hands over a run whose slices are all
// accepted; two integration tests run the real slices phase, and every real phase, into finalize; one runs every git
// effect of the phase against a real repository. The expected traces, commands and texts are written by hand; the
// command wrappers of commands.ts (tested on their own) and cleanupPrompt serve only as wiring oracles.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkCmd, gitCmd, readCmd, userCheckCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, createMachine } from "../src/core/machine.ts";
import { PEW_BRANCH_ROOT, phaseFinalize } from "../src/core/phase-finalize.ts";
import { phaseSlices } from "../src/core/phase-slices.ts";
import { renderReport } from "../src/core/report.ts";
import { cleanupPrompt } from "../src/core/prompts.ts";
import { finish, handOver, initialFacts } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Design, Effect, EffectResult, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import { USAGE } from "./support/usage-fixture.ts";

const INPUT: RunInput = { task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const CLEAN = "c1ea".repeat(10);
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  acceptance: ["--context a.md b.md copies both", "a missing file is an error"],
  tier: "low",
  tierRationale: "The task names no tier.",
};
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW = { path: `${LAUNCH_DIR}/overview.md`, text: "# A --context flag\n\nStart a run from notes: ünïcode ✓\n" };
const ARCHIVE_DIR = "/archive/context-flag-r1/";
const DISPLAY_WARNING = "C1: the overview could not be shown: no display";
const SIZE_WARNING = "slice beta: 9 files > maxFiles 8";

const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, ...over,
});
const ALPHA = slice("alpha");
const BETA = slice("beta");
const GAMMA = slice("gamma");
const PLAN: TddPlan = { slices: [ALPHA, BETA], suiteCheck: "npm test" };
const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
const pathOf = (id: string): string => `/runs/r1/slice-${id}`;
/** The id a slice's commit has, 40 hex digits: the first letter's code, repeated. */
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);

const EVIDENCE = [
  { label: "design", content: "{\"title\":\"A --context flag\"}" },
  { label: "overview", content: OVERVIEW.text },
  { label: "plan", content: "# Plan\n" },
  { label: "review:final_review:alpha:0", content: "{\"blocked\":false}" },
];

/** What the stand-in slices phase hands over: an approved design, an opened plan and every slice accepted. */
const accepted = (plan: TddPlan = PLAN, tier: Tier = "standard"): Partial<RunFacts> => ({
  launchHead: HEAD, launchDir: LAUNCH_DIR, overview: OVERVIEW, design: DESIGN, tier, plan,
  worktrees: plan.slices.map((s) => ({ id: s.id, name: `slice-${s.id}`, path: pathOf(s.id), branch: branchOf(s.id) })),
  baseline: plan.suiteCheck === null ? "skipped" : "green",
  slices: plan.slices.map((s) => ({ id: s.id, commit: shaOf(s.id), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high" })),
  warnings: [DISPLAY_WARNING, SIZE_WARNING],
  evidence: EVIDENCE,
});

function stubSlices(facts: Partial<RunFacts>): Phase {
  return {
    next: "finalize",
    start: (run) => handOver({ phase: "design", run: { ...run, ...facts }, sub: null }),
    advance: (state) => finish(state, "failed", "the slices stub is never advanced"),
  };
}

const ok = (value: unknown): EffectResult => ({ ok: true, value });
const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });
/** `git status --porcelain -z`: every entry ends in NUL. */
const porcelain = (...entries: string[]): string => entries.map((e) => `${e}\u0000`).join("");
/** `git diff --name-only -z`: every path ends in NUL. */
const zPaths = (...paths: string[]): string => paths.map((p) => `${p}\u0000`).join("");
/** What the checkout read prints: the branch HEAD is on ("" when detached), HEAD, and whether the base is its ancestor. */
const headOut = (ref: string, head: string, descends = true): string => `${ref}\n${head}\n${descends ? 1 : 0}\n`;
const LAST_REF = `refs/heads/${branchOf("beta")}`;

/** The answer of the happy run, per effect; a script replaces it by the effect's key. */
function happyAnswer(e: Effect): EffectResult {
  switch (e.kind) {
    case "phase": return ok(null);
    case "usage": return ok({ usage: USAGE, usageError: null });
    case "agent": return ok("Removed two debug lines.");
    case "writeFiles": {
      const dir = e.target === "archive" ? ARCHIVE_DIR : `/runs/r1/${e.worktree ?? "?"}/`;
      return ok({ dir, files: Object.keys(e.files).map((k) => `${dir}${k}`) });
    }
    case "shell": {
      const [kind] = e.label.split(":");
      switch (kind) {
        case "cleanup-head": {
          const base = /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "no base in the command";
          return shell(0, headOut(`refs/heads/pi-extensible-workflows/r1/${e.worktree ?? "?"}`, base));
        }
        case "cleanup-status": return shell(0, porcelain(" M src/alpha.ts", " M test/beta.test.ts"));
        case "cleanup-check":
        case "cleanup-suite": return shell(0, "ok\n");
        case "cleanup-staged": return shell(0, zPaths("src/alpha.ts", "test/beta.test.ts"));
        case "cleanup-commit-id": return shell(0, `${CLEAN}\n`);
        case "caller": return shell(0, `${HEAD}\n`);
        default: return shell(0);
      }
    }
    default: throw new Error(`the finalize phase emitted a ${e.kind} effect`);
  }
}

/** The key a script answers an effect by: the label of an agent or a shell effect, else its kind (and target). */
function keyOf(e: Effect): string {
  switch (e.kind) {
    case "phase": return `phase ${e.name}`;
    case "agent":
    case "shell": return e.label;
    case "writeFiles": return `write ${e.target}`;
    default: return e.kind;
  }
}

type Script = Record<string, EffectResult>;

/** Each effect as one line: its kind, its label or name, and the scope it runs in. */
function tag(e: Effect): string {
  switch (e.kind) {
    case "phase": return `phase ${e.name}`;
    case "agent": return `agent ${e.label} @${e.worktree ?? "-"}`;
    case "shell": return `shell ${e.label} @${e.worktree ?? "-"}`;
    case "writeFiles": return `writeFiles ${e.target} @${e.worktree ?? "-"}`;
    case "evidence": return `evidence ${e.label}`;
    default: return e.kind;
  }
}

interface Options {
  cfg?: SdlcConfig;
  plan?: TddPlan;
  tier?: Tier;
  facts?: Partial<RunFacts>;
  copy?: boolean;
}

interface Driven {
  effects: Effect[];
  trace: string[];
  result: SdlcResult;
  last: Advance;
}

const machineFor = (o: Options = {}) => createMachine({ design: stubSlices({ ...accepted(o.plan, o.tier), ...o.facts }), finalize: phaseFinalize });

function drive(script: Script = {}, o: Options = {}): Driven {
  const cfg = o.cfg ?? defaultConfig();
  const m = machineFor(o);
  const effects: Effect[] = [];
  let adv: Advance = m.start(INPUT, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 200, "the run does not end");
    effects.push(adv.effect);
    const answer = Object.hasOwn(script, keyOf(adv.effect)) ? structuredClone(script[keyOf(adv.effect)]) : happyAnswer(adv.effect);
    const state = o.copy === true ? JSON.parse(JSON.stringify(adv.state)) : adv.state;
    adv = m.advance(state, answer, cfg);
  }
  return { effects, trace: effects.map(tag), result: adv.result, last: adv };
}

const shellOf = (effects: readonly Effect[], label: string): Extract<Effect, { kind: "shell" }> => {
  const e = effects.find((x) => x.kind === "shell" && x.label === label);
  if (e === undefined || e.kind !== "shell") throw new Error(`no shell effect ${label}`);
  return e;
};
const writeOf = (effects: readonly Effect[], target: string): Extract<Effect, { kind: "writeFiles" }> => {
  const e = effects.find((x) => x.kind === "writeFiles" && x.target === target);
  if (e === undefined || e.kind !== "writeFiles") throw new Error(`no writeFiles effect ${target}`);
  return e;
};

const cfgWith = (change: (c: SdlcConfig) => void): SdlcConfig => {
  const c = defaultConfig();
  change(c);
  return c;
};
const NO_CLEANUP = (): SdlcConfig => cfgWith((c) => { c.workflows.hybrid.finalizeCleanup = false; });
const ARTIFACTS = (dir = "docs/sdlc"): SdlcConfig => cfgWith((c) => { c.artifacts.commit = true; c.artifacts.dir = dir; });
const ARCHIVE = (): SdlcConfig => cfgWith((c) => { c.artifacts.archiveDir = "/archive"; });

// The commands, written out (spec §5.5: a check is bounded by checkMs, 900 s here; reads and git plumbing as in the slices).
const CHECK_MS = 900000;
const HEAD_READ = (base: string) => gitCmd(
  `b=$(git symbolic-ref -q HEAD); h=$(git rev-parse HEAD) || exit $?; git merge-base --is-ancestor '${base}' "$h"; s=$?; ` +
    `case $s in 0) d=1;; 1) d=0;; *) exit $s;; esac; printf '%s\\n%s\\n%s\\n' "$b" "$h" "$d"`,
);
const FOLD = (base: string) => gitCmd(`git reset -q --soft '${base}'`);
const STATUS = readCmd("git status --porcelain -z --untracked-files=all");
const STAGED = readCmd("git add -A && git diff --cached --name-only -z --no-renames");
const CLEANUP_COMMIT = checkCmd("git -c commit.gpgsign=false commit -q -m 'sdlc(context-flag): cleanup'", CHECK_MS);
const RESET = (branch: string, base: string) => gitCmd(
  `[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branch}' ] || { echo 'the checkout is not on ${branch}: nothing was reset' >&2; exit 1; }; ` +
    `git reset -q --hard '${base}' && git clean -fdq`,
);
const ART = (dir: string) => [`${dir}/context-flag/overview.md`, `${dir}/context-flag/design.md`, `${dir}/context-flag/plan.md`];
const ARTIFACTS_COMMIT = (dir = "docs/sdlc") => checkCmd(
  `git add -- ${ART(dir).map((p) => `'${p}'`).join(" ")} && git -c commit.gpgsign=false commit -q -m 'sdlc(context-flag): overview, design and plan'`,
  CHECK_MS,
);
const CALLER = readCmd("git rev-parse HEAD && git status --porcelain -z --untracked-files=normal");
const ANCESTRY = (a: string, b: string) => gitCmd(`git merge-base --is-ancestor '${a}' '${b}'`);
const BRANCH = (name: string, last: string) => gitCmd(`git branch --no-track '${name}' '${last}'`);
/** The worktree's removal behind its guard: the path must be the worktree of the branch (M1.14 review F1). The branch
 * is deleted by an effect of its own, only after this one succeeded (M2.11, M1.14 review F11). */
const REMOVE = (path: string, branch: string) => gitCmd(
  `[ "$(git -C '${path}' symbolic-ref -q HEAD 2>/dev/null)" = 'refs/heads/${branch}' ] || ` +
    `{ echo 'the worktree ${path} is not on ${branch}: nothing was removed' >&2; exit 1; }; ` +
    `git worktree remove --force '${path}'`,
);
const DELETE_BRANCH = (branch: string) => gitCmd(`git branch -D '${branch}'`);

const CLEANUP_TRACE = [
  "agent cleanup:-:0 @slice-beta",
  "shell cleanup-head:-:0 @slice-beta",
  "shell cleanup-status:-:0 @slice-beta",
  "shell cleanup-check:alpha:0 @slice-beta",
  "shell cleanup-check:beta:0 @slice-beta",
  "shell cleanup-suite:-:0 @slice-beta",
  "shell cleanup-staged:-:0 @slice-beta",
  "shell cleanup-commit:-:0 @slice-beta",
  "shell cleanup-commit-id:-:0 @slice-beta",
];
const OUTSIDE_TRACE = [
  "shell caller:-:0 @-",
  "shell ancestry:alpha:0 @-",
  "shell branch:-:0 @-",
  "shell remove:alpha:0 @-",
  "shell delete-branch:alpha:0 @-",
  "shell remove:beta:0 @-",
  "shell delete-branch:beta:0 @-",
  "usage",
];
const CHECKS = ["node --test test/alpha.test.ts", "node --test test/beta.test.ts", "npm test"];
const KEPT = [
  { name: "slice-alpha", path: pathOf("alpha"), branch: branchOf("alpha") },
  { name: "slice-beta", path: pathOf("beta"), branch: branchOf("beta") },
];

const HAPPY_RESULT: SdlcResult = {
  status: "completed",
  tier: "standard",
  featureBranch: "sdlc/context-flag",
  partialBranch: null,
  checks: CHECKS,
  slices: [
    { id: "alpha", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3 },
    { id: "beta", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3 },
  ],
  worktrees: [],
  warnings: [DISPLAY_WARNING, SIZE_WARNING],
  cleanup: "committed",
  usage: USAGE,
  usageError: null,
  evidence: ["design", "overview", "plan", "review:final_review:alpha:0"],
  archive: null,
  overview: OVERVIEW.path,
  launchDir: LAUNCH_DIR,
  message: "Feature branch sdlc/context-flag: 2 slices accepted, cleanup committed.",
};

describe("the phase", () => {
  test("the default machine has the finalize phase after the slices phase, and it is the last phase", () => {
    assert.equal(PHASES.finalize, phaseFinalize);
    assert.equal(phaseSlices.next, "finalize");
    assert.equal(phaseFinalize.next, null);
  });

  test("it starts with the phase effect, named finalize (scope-neutral)", () => {
    const adv = machineFor().start(INPUT, defaultConfig());
    assert.deepEqual(adv.effect, { kind: "phase", name: "finalize" });
    assert.equal(adv.state.phase, "finalize");
  });

  test("started without an opened plan it fails the run and does not throw; the machine reads the usage", () => {
    const { result, trace } = drive({}, { facts: { plan: null } });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "finalize phase: started without an opened plan");
    assert.deepEqual(trace, ["usage"]);
  });

  test("started before every slice was accepted it fails the run", () => {
    const one = accepted().slices?.slice(0, 1);
    const { result, trace } = drive({}, { facts: { slices: one } });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "finalize phase: started before every slice of the plan was accepted");
    assert.deepEqual(trace, ["usage"]);
  });

  test("accepted slices out of plan order fail the run as well", () => {
    const swapped = [...(accepted().slices ?? [])].reverse();
    const { result } = drive({}, { facts: { slices: swapped } });
    assert.equal(result.message, "finalize phase: started before every slice of the plan was accepted");
  });

  test("a phase effect that fails fails the run, naming it; every worktree is kept and no branch is created", () => {
    const { result, trace } = drive({ "phase finalize": err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "phase finalize: CANCELLED: stopped");
    assert.deepEqual(trace, ["phase finalize", "usage"]);
    assert.deepEqual(result.worktrees, KEPT);
    assert.equal(result.featureBranch, null);
  });
});

describe("the happy run (cleanup on, artifacts and archive off)", () => {
  test("the trace: phase, the cleanup in the last slice's scope, then finalize outside every scope, usage last", () => {
    const { trace } = drive();
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, ...OUTSIDE_TRACE]);
  });

  test("the result, field by field", () => {
    assert.deepEqual(drive().result, HAPPY_RESULT);
  });

  test("finalize reads the usage itself (step 5): exactly one usage effect, the machine reads none after it", () => {
    const { trace, result } = drive();
    assert.equal(trace.filter((t) => t === "usage").length, 1);
    assert.equal(trace.at(-2), "shell delete-branch:beta:0 @-");
    assert.deepEqual(result.usage, USAGE);
    assert.equal(result.status, "completed");
  });

  test("the result is strict JSON", () => {
    const { result } = drive();
    assert.equal(result.status, "completed");
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });

  test("a plan of one slice: no ancestry check, one removal", () => {
    const plan: TddPlan = { slices: [ALPHA], suiteCheck: null };
    const script = { "cleanup-status:-:0": shell(0, porcelain(" M src/alpha.ts")), "cleanup-staged:-:0": shell(0, zPaths("src/alpha.ts")) };
    const { trace, result } = drive(script, { plan });
    assert.deepEqual(trace, [
      "phase finalize",
      "agent cleanup:-:0 @slice-alpha",
      "shell cleanup-head:-:0 @slice-alpha",
      "shell cleanup-status:-:0 @slice-alpha",
      "shell cleanup-check:alpha:0 @slice-alpha",
      "shell cleanup-staged:-:0 @slice-alpha",
      "shell cleanup-commit:-:0 @slice-alpha",
      "shell cleanup-commit-id:-:0 @slice-alpha",
      "shell caller:-:0 @-",
      "shell branch:-:0 @-",
      "shell remove:alpha:0 @-",
      "shell delete-branch:alpha:0 @-",
      "usage",
    ]);
    assert.equal(result.message, "Feature branch sdlc/context-flag: 1 slice accepted, cleanup committed.");
    assert.deepEqual(result.checks, ["node --test test/alpha.test.ts"]);
  });

  test("three slices: every slice branch but the last is checked as an ancestor of the last, in plan order", () => {
    const plan: TddPlan = { slices: [ALPHA, BETA, GAMMA], suiteCheck: "npm test" };
    const { effects, trace } = drive({}, { plan });
    assert.deepEqual(trace.filter((t) => t.startsWith("shell ancestry") || t.startsWith("shell remove") || t.startsWith("shell delete-branch")), [
      "shell ancestry:alpha:0 @-",
      "shell ancestry:beta:0 @-",
      "shell remove:alpha:0 @-",
      "shell delete-branch:alpha:0 @-",
      "shell remove:beta:0 @-",
      "shell delete-branch:beta:0 @-",
      "shell remove:gamma:0 @-",
      "shell delete-branch:gamma:0 @-",
    ]);
    const { cmd, timeoutMs } = shellOf(effects, "ancestry:beta:0");
    assert.deepEqual({ cmd, timeoutMs }, ANCESTRY(branchOf("beta"), branchOf("gamma")));
    assert.ok(trace.includes("agent cleanup:-:0 @slice-gamma"));
  });

  test("a plan without a suiteCheck runs no suite after the cleanup and lists only the slices' checks", () => {
    const { trace, result } = drive({}, { plan: { slices: [ALPHA, BETA], suiteCheck: null } });
    assert.equal(trace.some((t) => t.includes("cleanup-suite")), false);
    assert.deepEqual(result.checks, CHECKS.slice(0, 2));
  });

  test("a mechanical slice and one that starts at the cloud rung change nothing in finalize", () => {
    const plan: TddPlan = { slices: [slice("alpha", { mechanical: true }), slice("beta", { startAtCloud: true })], suiteCheck: "npm test" };
    const { trace } = drive({}, { plan, tier: "critical" });
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, ...OUTSIDE_TRACE]);
  });
});

describe("the cleanup agent (spec §9, §15)", () => {
  test("one fresh agent in the last slice's scope: step and role cleanup, plain text, no retry", () => {
    const { effects } = drive();
    const agent = effects.find((e) => e.kind === "agent");
    assert.deepEqual(agent, {
      kind: "agent", label: "cleanup:-:0", step: "cleanup", model: "sdlc-hybrid-cleanup", prompt: cleanupPrompt(INPUT, PLAN),
      schema: null, worktree: "slice-beta", session: null, retries: 0,
    });
    assert.equal(effects.filter((e) => e.kind === "agent").length, 1);
  });

  test("its model is the cleanup role's alias at the run's tier", () => {
    const cfg = cfgWith((c) => { c.workflows.hybrid.models.cleanup.critical = "sdlc-hybrid-fix4"; });
    const { effects } = drive({}, { cfg, tier: "critical" });
    const agent = effects.find((e) => e.kind === "agent");
    assert.equal(agent?.kind === "agent" ? agent.model : null, "sdlc-hybrid-fix4");
  });

  test("finalizeCleanup false: no cleanup effect at all, cleanup skipped, no warning", () => {
    const { trace, result } = drive({}, { cfg: NO_CLEANUP() });
    assert.deepEqual(trace, ["phase finalize", ...OUTSIDE_TRACE]);
    assert.equal(result.cleanup, "skipped");
    assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING]);
    assert.equal(result.status, "completed");
    assert.equal(result.message, "Feature branch sdlc/context-flag: 2 slices accepted, cleanup skipped.");
  });

  test("an answer that is no text fails the run", () => {
    const { result, trace } = drive({ "cleanup:-:0": ok({ summary: "x" }) });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "cleanup agent: unexpected result (the agent's text)");
    assert.deepEqual(trace.slice(-2), ["agent cleanup:-:0 @slice-beta", "usage"]);
  });

  for (const code of ["AGENT_FAILED", "AGENT_TIMEOUT", "RESULT_INVALID"]) {
    test(`${code}: the checkout is read, then the cleanup is discarded and the run continues`, () => {
      const { trace, result, effects } = drive({ "cleanup:-:0": err(code, "slow") });
      assert.deepEqual(trace, [
        "phase finalize",
        "agent cleanup:-:0 @slice-beta",
        "shell cleanup-head:-:0 @slice-beta",
        "shell cleanup-reset:-:0 @slice-beta",
        ...OUTSIDE_TRACE,
      ]);
      const { cmd, timeoutMs } = shellOf(effects, "cleanup-reset:-:0");
      assert.deepEqual({ cmd, timeoutMs }, RESET(branchOf("beta"), shaOf("beta")));
      assert.equal(result.status, "completed");
      assert.equal(result.cleanup, "discarded");
      assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING, `cleanup discarded: the cleanup agent failed: ${code}: slow`]);
    });
  }

  test("an agent that failed after it committed: no fold, the reset to the last slice's commit discards the commits too", () => {
    const { trace, effects } = drive({ "cleanup:-:0": err("AGENT_FAILED", "x"), "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED)) });
    assert.equal(trace.some((t) => t.includes("cleanup-fold")), false);
    const { cmd } = shellOf(effects, "cleanup-reset:-:0");
    assert.equal(cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
  });

  for (const code of ["UNKNOWN_MODEL", "UNKNOWN_TOOL", "INVALID_METADATA", "CANCELLED"]) {
    test(`${code}: the run fails, naming the cleanup agent; nothing is reset, created or removed`, () => {
      const { trace, result } = drive({ "cleanup:-:0": err(code, "no such thing") });
      assert.equal(result.status, "failed");
      assert.equal(result.message, `cleanup agent: ${code}: no such thing`);
      assert.deepEqual(trace, ["phase finalize", "agent cleanup:-:0 @slice-beta", "usage"]);
      assert.deepEqual(result.worktrees, KEPT);
      assert.equal(result.featureBranch, null);
      assert.equal(result.cleanup, null);
      assert.deepEqual(result.checks, CHECKS);
    });
  }

  test("a long agent message is clipped in the warning (spec §11: 1024 bytes)", () => {
    const { result } = drive({ "cleanup:-:0": err("AGENT_FAILED", "é".repeat(2000)) });
    const warning = result.warnings.at(-1) ?? "";
    assert.ok(warning.startsWith("cleanup discarded: the cleanup agent failed: AGENT_FAILED: é"));
    assert.ok(utf8Bytes(warning) <= 1024, `${utf8Bytes(warning)} bytes`);
    assert.ok(warning.endsWith("…"));
  });
});

describe("the checkout after the cleanup (spec §3 R3's read, §9)", () => {
  test("the read: branch, HEAD and ancestry against the last slice's commit, in its scope", () => {
    const { effects } = drive();
    const e = shellOf(effects, "cleanup-head:-:0");
    assert.deepEqual(e, { kind: "shell", label: "cleanup-head:-:0", worktree: "slice-beta", ...HEAD_READ(shaOf("beta")) });
  });

  test("HEAD at the last slice's commit: the status read follows at once", () => {
    const { trace } = drive();
    assert.equal(trace[trace.indexOf("shell cleanup-head:-:0 @slice-beta") + 1], "shell cleanup-status:-:0 @slice-beta");
  });

  test("HEAD ahead of it (the agent committed): its commits are folded back into the index, then the gates", () => {
    const { trace, effects, result } = drive({ "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED)) });
    const from = trace.indexOf("shell cleanup-head:-:0 @slice-beta");
    assert.deepEqual(trace.slice(from, from + 3), [
      "shell cleanup-head:-:0 @slice-beta", "shell cleanup-fold:-:0 @slice-beta", "shell cleanup-status:-:0 @slice-beta",
    ]);
    const { cmd, timeoutMs } = shellOf(effects, "cleanup-fold:-:0");
    assert.deepEqual({ cmd, timeoutMs }, FOLD(shaOf("beta")));
    assert.equal(result.cleanup, "committed");
  });

  test("a fold that fails fails the run, naming it and git's stderr", () => {
    const { result } = drive({ "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED)), "cleanup-fold:-:0": shell(128, "", "fatal: lock\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "folding the cleanup's commits of slice beta exited 128: fatal: lock");
    assert.deepEqual(result.worktrees, KEPT);
  });

  test("HEAD on the branch but no descendant of the last commit: discarded, the reset restores the branch", () => {
    const { trace, result, effects } = drive({ "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED, false)) });
    assert.deepEqual(trace.slice(1, 4), ["agent cleanup:-:0 @slice-beta", "shell cleanup-head:-:0 @slice-beta", "shell cleanup-reset:-:0 @slice-beta"]);
    assert.equal(shellOf(effects, "cleanup-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
    assert.equal(result.cleanup, "discarded");
    assert.equal(result.warnings.at(-1), `cleanup discarded: HEAD is not a descendant of ${shaOf("beta")}`);
    assert.equal(result.status, "completed");
  });

  for (const [name, ref] of [["another branch", "refs/heads/main"], ["a detached HEAD", ""], ["another slice's branch", `refs/heads/${branchOf("alpha")}`]]) {
    test(`the checkout left the last slice's branch (${name}): the run fails, nothing is reset, created or removed`, () => {
      const { trace, result } = drive({ "cleanup-head:-:0": shell(0, headOut(ref, MOVED)) });
      assert.equal(result.status, "failed");
      assert.equal(result.message, `cleanup: the checkout of slice beta left branch ${branchOf("beta")}; nothing was reset, every worktree and branch is kept`);
      assert.deepEqual(trace.slice(-2), ["shell cleanup-head:-:0 @slice-beta", "usage"]);
      assert.deepEqual(result.worktrees, KEPT);
      assert.equal(result.featureBranch, null);
    });
  }

  test("an agent that failed and left the branch: the run fails the same way (no reset on a branch the run does not own)", () => {
    const { trace, result } = drive({ "cleanup:-:0": err("AGENT_TIMEOUT", "slow"), "cleanup-head:-:0": shell(0, headOut("refs/heads/main", HEAD)) });
    assert.equal(result.status, "failed");
    assert.equal(trace.some((t) => t.includes("cleanup-reset")), false);
  });

  test("a read that fails fails the run, naming it and git's stderr", () => {
    const { result } = drive({ "cleanup-head:-:0": shell(128, "", "fatal: bad object\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "checkout of slice beta after the cleanup exited 128: fatal: bad object");
  });

  test("a read whose output is not the three lines fails the run", () => {
    const { result } = drive({ "cleanup-head:-:0": shell(0, "garbage\n") });
    assert.equal(result.message, "checkout of slice beta after the cleanup: unexpected result (the branch, HEAD and ancestry)");
  });

  test("a read that is no shell result fails the run", () => {
    const { result } = drive({ "cleanup-head:-:0": ok("x") });
    assert.equal(result.message, "checkout of slice beta after the cleanup: unexpected result (a shell result)");
  });
});

describe("the cleanup's scope gate (spec §9: ∪ (files ∪ tests) of every slice)", () => {
  test("the status read, as the slices' scope gate reads it, in the last slice's scope", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "cleanup-status:-:0"), { kind: "shell", label: "cleanup-status:-:0", worktree: "slice-beta", ...STATUS });
  });

  test("any path of any slice is in scope: an earlier slice's file and the last one's test", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(0, porcelain(" M src/alpha.ts", " D test/beta.test.ts", "?? test/alpha.test.ts")) });
    assert.equal(result.cleanup, "committed");
  });

  test("a path outside every slice's scope discards the cleanup, naming the paths sorted; no check runs", () => {
    const { result, trace } = drive({ "cleanup-status:-:0": shell(0, porcelain("?? zz.log", " M src/alpha.ts", "?? notes/debug.txt")) });
    assert.equal(result.cleanup, "discarded");
    assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: notes/debug.txt, zz.log");
    assert.equal(trace.some((t) => t.includes("cleanup-check")), false);
    assert.equal(trace[trace.indexOf("shell cleanup-status:-:0 @slice-beta") + 1], "shell cleanup-reset:-:0 @slice-beta");
  });

  test("a rename counts both paths: a file renamed from outside the scope discards the cleanup", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(0, porcelain("R  src/alpha.ts", "lib/old.ts")) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: lib/old.ts");
  });

  test("an oversized path list (read exit 125) discards the cleanup", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(125) });
    assert.equal(result.cleanup, "discarded");
    assert.equal(result.warnings.at(-1), "cleanup discarded: oversized path list");
  });

  test("a status read that fails fails the run", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(128, "", "fatal: index locked\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "git status of the cleanup exited 128: fatal: index locked");
  });

  test("a status output that is no -z listing fails the run", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(0, " M src/alpha.ts") });
    assert.equal(result.message, "git status of the cleanup: unexpected result (git status --porcelain -z output)");
  });

  test("a cleanup that changed nothing: no check, no commit, no reset; cleanup skipped with a warning", () => {
    const { result, trace } = drive({ "cleanup-status:-:0": shell(0, "") });
    assert.deepEqual(trace, [
      "phase finalize", "agent cleanup:-:0 @slice-beta", "shell cleanup-head:-:0 @slice-beta", "shell cleanup-status:-:0 @slice-beta", ...OUTSIDE_TRACE,
    ]);
    assert.equal(result.cleanup, "skipped");
    assert.equal(result.warnings.at(-1), "cleanup made no change");
    assert.equal(result.status, "completed");
  });
});

describe("the checks after the cleanup (spec §9: every slice check and suiteCheck)", () => {
  test("every slice's check in plan order, then the suiteCheck, each bounded by checkMs, in the last slice's scope", () => {
    const { effects } = drive();
    const checks = effects.filter((e) => e.kind === "shell" && (e.label.startsWith("cleanup-check") || e.label.startsWith("cleanup-suite")));
    assert.deepEqual(checks, [
      { kind: "shell", label: "cleanup-check:alpha:0", worktree: "slice-beta", ...userCheckCmd("node --test test/alpha.test.ts", CHECK_MS) },
      { kind: "shell", label: "cleanup-check:beta:0", worktree: "slice-beta", ...userCheckCmd("node --test test/beta.test.ts", CHECK_MS) },
      { kind: "shell", label: "cleanup-suite:-:0", worktree: "slice-beta", ...userCheckCmd("npm test", CHECK_MS) },
    ]);
  });

  test("a failing check discards the cleanup at once, with its exit code and the tail of its output", () => {
    const { result, trace } = drive({ "cleanup-check:alpha:0": shell(1, "1 failing\n", "AssertionError\n") });
    assert.equal(result.cleanup, "discarded");
    assert.equal(result.warnings.at(-1), "cleanup discarded: check of slice alpha exited 1\n1 failing\nAssertionError");
    assert.equal(trace.some((t) => t.includes("cleanup-check:beta")), false);
    assert.equal(trace[trace.indexOf("shell cleanup-check:alpha:0 @slice-beta") + 1], "shell cleanup-reset:-:0 @slice-beta");
    assert.equal(result.status, "completed");
  });

  test("a check without output names only its exit", () => {
    const { result } = drive({ "cleanup-check:beta:0": shell(2) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: check of slice beta exited 2");
  });

  test("a check ended by a signal", () => {
    const { result } = drive({ "cleanup-check:alpha:0": shell(null) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: check of slice alpha was ended by a signal");
  });

  test("a check that timed out: the classification's detail", () => {
    const { result } = drive({ "cleanup-check:alpha:0": shell(124) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: check of slice alpha: timeout after 900 s");
  });

  test("a check that could not run (127): the classification's detail", () => {
    const { result } = drive({ "cleanup-check:beta:0": shell(127, "", "sh: node: not found\n") });
    assert.equal(result.warnings.at(-1), "cleanup discarded: check of slice beta: check could not run (exit 127)\nsh: node: not found");
  });

  test("a failing suiteCheck discards the cleanup", () => {
    const { result, trace } = drive({ "cleanup-suite:-:0": shell(3, "suite red\n") });
    assert.equal(result.warnings.at(-1), "cleanup discarded: suiteCheck exited 3\nsuite red");
    assert.equal(trace.some((t) => t.includes("cleanup-staged")), false);
  });

  test("only the last 512 bytes of a check's output reach the warning, and the warning stays within 1024 bytes", () => {
    const long = `${"x".repeat(5000)}\nthe end`;
    const { result } = drive({ "cleanup-check:alpha:0": shell(1, long) });
    const warning = result.warnings.at(-1) ?? "";
    assert.ok(warning.startsWith("cleanup discarded: check of slice alpha exited 1\nxxx"));
    assert.ok(warning.endsWith("\nthe end"));
    assert.ok(utf8Bytes(warning) <= 1024);
  });

  test("a check result that is no shell result fails the run", () => {
    const { result } = drive({ "cleanup-check:alpha:0": ok(1) });
    assert.equal(result.message, "check of slice alpha after the cleanup: unexpected result (a shell result)");
  });

  test("a check effect that fails fails the run (SHELL_FAILED is no verdict)", () => {
    const { result } = drive({ "cleanup-suite:-:0": err("SHELL_FAILED", "spawn") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "suiteCheck after the cleanup: SHELL_FAILED: spawn");
  });

  test("a config whose checkMs cannot bound a check fails the run instead of throwing", () => {
    const cfg = cfgWith((c) => { c.timeouts.checkMs = Number.POSITIVE_INFINITY; });
    const { result } = drive({}, { cfg });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "check of slice alpha after the cleanup: check timeout out of range: Infinity ms");
  });
});

describe("the staged paths and the cleanup commit (spec §9)", () => {
  test("after the checks: the change staged, its paths read, then the commit, then its id", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "cleanup-staged:-:0"), { kind: "shell", label: "cleanup-staged:-:0", worktree: "slice-beta", ...STAGED });
    assert.deepEqual(shellOf(effects, "cleanup-commit:-:0"), { kind: "shell", label: "cleanup-commit:-:0", worktree: "slice-beta", ...CLEANUP_COMMIT });
    assert.deepEqual(shellOf(effects, "cleanup-commit-id:-:0"), {
      kind: "shell", label: "cleanup-commit-id:-:0", worktree: "slice-beta", ...gitCmd("git rev-parse HEAD"),
    });
  });

  test("a staged path outside the scope (a check left a file) discards the cleanup", () => {
    const { result, trace } = drive({ "cleanup-staged:-:0": shell(0, zPaths("src/alpha.ts", "coverage/out.json")) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: staged paths outside the scope: coverage/out.json");
    assert.equal(trace.some((t) => t.includes("cleanup-commit")), false);
  });

  test("an oversized staged path list discards the cleanup", () => {
    const { result } = drive({ "cleanup-staged:-:0": shell(125) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: oversized staged path list");
  });

  test("a staged read that fails fails the run", () => {
    const { result } = drive({ "cleanup-staged:-:0": shell(1, "", "fatal: pathspec\n") });
    assert.equal(result.message, "staged paths of the cleanup exited 1: fatal: pathspec");
  });

  test("a staged listing without its final NUL fails the run", () => {
    const { result } = drive({ "cleanup-staged:-:0": shell(0, "src/alpha.ts") });
    assert.equal(result.message, "staged paths of the cleanup: unexpected result (git diff --name-only -z output)");
  });

  test("an empty staged listing (the checks undid the change): no commit, cleanup skipped with a warning", () => {
    const { result, trace } = drive({ "cleanup-staged:-:0": shell(0, "") });
    assert.equal(trace.some((t) => t.includes("cleanup-commit")), false);
    assert.equal(result.cleanup, "skipped");
    assert.equal(result.warnings.at(-1), "cleanup made no change");
  });

  test("a commit that fails discards the cleanup, with a warning, and the run continues", () => {
    const { result, trace, effects } = drive({ "cleanup-commit:-:0": shell(1, "hook: lint failed\n") });
    assert.equal(trace[trace.indexOf("shell cleanup-commit:-:0 @slice-beta") + 1], "shell cleanup-reset:-:0 @slice-beta");
    assert.equal(shellOf(effects, "cleanup-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
    assert.equal(result.cleanup, "discarded");
    assert.equal(result.warnings.at(-1), "cleanup discarded: the cleanup commit exited 1\nhook: lint failed");
    assert.equal(result.status, "completed");
  });

  test("a commit that timed out discards the cleanup (its ref may have moved: the reset names the commit to return to)", () => {
    const { result } = drive({ "cleanup-commit:-:0": shell(124) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: the cleanup commit: timeout after 900 s");
  });

  test("a commit id read that fails fails the run", () => {
    const { result } = drive({ "cleanup-commit-id:-:0": shell(128, "", "fatal: no HEAD\n") });
    assert.equal(result.message, "HEAD after the cleanup commit exited 128: fatal: no HEAD");
  });

  test("a commit id that is no commit id fails the run", () => {
    const { result } = drive({ "cleanup-commit-id:-:0": shell(0, "HEAD\n") });
    assert.equal(result.message, "HEAD after the cleanup commit: unexpected result (a commit id)");
  });
});

describe("discarding the cleanup: git reset and clean, only on the run's own branch (spec §9)", () => {
  test("the reset runs in the last slice's scope and refuses any checkout that is not on the last slice's branch", () => {
    const { effects } = drive({ "cleanup-check:alpha:0": shell(1) });
    assert.deepEqual(shellOf(effects, "cleanup-reset:-:0"), {
      kind: "shell", label: "cleanup-reset:-:0", worktree: "slice-beta", ...RESET(branchOf("beta"), shaOf("beta")),
    });
  });

  test("after a fold, the reset still returns to the last slice's commit", () => {
    const { effects } = drive({ "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED)), "cleanup-check:beta:0": shell(1) });
    assert.equal(shellOf(effects, "cleanup-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
  });

  test("a reset that fails (the guard refused, or git) fails the run: nothing is created or removed", () => {
    const { result, trace } = drive({
      "cleanup-check:alpha:0": shell(1), "cleanup-reset:-:0": shell(1, "", `the checkout is not on ${branchOf("beta")}: nothing was reset\n`),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.message, `reset of slice beta after the cleanup exited 1: the checkout is not on ${branchOf("beta")}: nothing was reset`);
    assert.deepEqual(trace.slice(-2), ["shell cleanup-reset:-:0 @slice-beta", "usage"]);
    assert.deepEqual(result.worktrees, KEPT);
    assert.equal(result.featureBranch, null);
  });

  test("exactly one cleanup warning per run, after the warnings the earlier phases left", () => {
    const { result } = drive({ "cleanup-check:alpha:0": shell(1) });
    assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING, "cleanup discarded: check of slice alpha exited 1"]);
  });

  test("the guarded reset against a real repository: it resets and cleans on the branch, refuses elsewhere", () => {
    const box = gitSandbox("sdlc-finalize-reset-");
    try {
      const { dir } = box;
      const git = box.git();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "launch");
      git("checkout", "-q", "-b", branchOf("beta"));
      writeFileSync(join(dir, "a.txt"), "accepted\n");
      git("add", "a.txt");
      git("commit", "-q", "-m", "slice beta");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "a.txt"), "cleanup committed this\n");
      git("commit", "-q", "-am", "agent's own commit");
      writeFileSync(join(dir, "a.txt"), "dirty\n");
      writeFileSync(join(dir, "junk.txt"), "untracked\n");
      const cmd = shellOf(drive({ "cleanup-check:alpha:0": shell(1) }).effects, "cleanup-reset:-:0").cmd.replace(shaOf("beta"), base);
      const done = box.sh(cmd);
      assert.equal(done.status, 0, done.stderr);
      assert.equal(git("rev-parse", "HEAD"), base);
      assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "accepted\n");
      assert.equal(existsSync(join(dir, "junk.txt")), false);
      // On another branch (main), the same command moves nothing and deletes nothing.
      git("checkout", "-q", "main");
      const main = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "mine.txt"), "the owner's file\n");
      const refused = box.sh(cmd);
      assert.equal(refused.status, 1);
      assert.equal(refused.stderr, `the checkout is not on ${branchOf("beta")}: nothing was reset\n`);
      assert.equal(git("rev-parse", "HEAD"), main);
      assert.equal(readFileSync(join(dir, "mine.txt"), "utf8"), "the owner's file\n");
      // Detached at the base: refused as well.
      git("checkout", "-q", "--detach", base);
      assert.equal(box.sh(cmd).status, 1);
    } finally {
      box.remove();
    }
  });
});

const DESIGN_MD = [
  "# A --context flag",
  "",
  "Copy each file into the launch dir and name it in the call.",
  "",
  "## Design",
  "",
  "Parse the flags, stat the files, copy them, list them in args.startContext.",
  "",
  "## Acceptance",
  "",
  "- --context a.md b.md copies both",
  "- a missing file is an error",
  "",
  "## Tier",
  "",
  "standard (proposed low): The task names no tier.",
  "",
].join("\n");

const PLAN_MD = [
  "# Plan",
  "",
  "Suite check: npm test",
  "",
  "## Slice alpha",
  "",
  "- goal: Do alpha",
  "- files: src/alpha.ts",
  "- tests: test/alpha.test.ts",
  "- check: node --test test/alpha.test.ts",
  "- estimated implementation lines: 40",
  "",
  "## Slice beta",
  "",
  "- goal: Do beta",
  "- files: src/beta.ts",
  "- tests: test/beta.test.ts",
  "- check: node --test test/beta.test.ts",
  "- estimated implementation lines: 40",
  "",
].join("\n");

describe("artifacts.commit (spec §9, OQ6, §19 A2)", () => {
  test("after the cleanup, in the last slice's scope: the worktree write, then its commit", () => {
    const { trace } = drive({}, { cfg: ARTIFACTS() });
    assert.deepEqual(trace, [
      "phase finalize", ...CLEANUP_TRACE, "writeFiles worktree @slice-beta", "shell artifacts-commit:-:0 @slice-beta", ...OUTSIDE_TRACE,
    ]);
  });

  test("the write holds exactly overview.md, design.md and plan.md under <dir>/<slug>/: no more, no fewer", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS() });
    const w = writeOf(effects, "worktree");
    assert.equal(w.worktree, "slice-beta");
    assert.deepEqual(Object.keys(w.files).sort(), [...ART("docs/sdlc")].sort());
    assert.equal(Object.keys(w.files).length, 3);
  });

  test("overview.md is the approved overview from the state, byte for byte", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/overview.md"], OVERVIEW.text);
  });

  test("design.md: the design, its acceptance and the effective tier with the proposed one", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/design.md"], DESIGN_MD);
  });

  test("plan.md: the suite check and every slice with its files, tests and check", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/plan.md"], PLAN_MD);
  });

  test("plan.md names a mechanical slice, one that starts at the cloud rung, and no suite check", () => {
    const plan: TddPlan = { slices: [slice("alpha", { mechanical: true, startAtCloud: true })], suiteCheck: null };
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), plan, tier: "critical" }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/plan.md"], [
      "# Plan", "", "Suite check: none", "", "## Slice alpha", "", "- goal: Do alpha", "- files: src/alpha.ts", "- tests: test/alpha.test.ts",
      "- check: node --test test/alpha.test.ts", "- estimated implementation lines: 40", "- mechanical: yes", "- starts at the cloud rung: yes", "",
    ].join("\n"));
  });

  test("another dir: the keys follow it; a trailing or doubled slash adds no empty segment", () => {
    for (const [dir, want] of [["notes/runs", "notes/runs"], ["notes/", "notes"], ["a//b/", "a/b"]]) {
      const w = writeOf(drive({}, { cfg: ARTIFACTS(dir) }).effects, "worktree");
      assert.deepEqual(Object.keys(w.files), ART(want), dir);
    }
  });

  test("the commit adds exactly those three paths and commits them with the artifacts message, bounded like a check", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS() });
    assert.deepEqual(shellOf(effects, "artifacts-commit:-:0"), {
      kind: "shell", label: "artifacts-commit:-:0", worktree: "slice-beta", ...ARTIFACTS_COMMIT(),
    });
  });

  test("a failing commit: reset to the cleanup's commit and clean, a warning, the run continues and completes", () => {
    const { trace, effects, result } = drive({ "artifacts-commit:-:0": shell(1, "hook: no docs allowed\n") }, { cfg: ARTIFACTS() });
    assert.deepEqual(trace, [
      "phase finalize", ...CLEANUP_TRACE, "writeFiles worktree @slice-beta", "shell artifacts-commit:-:0 @slice-beta",
      "shell artifacts-reset:-:0 @slice-beta", ...OUTSIDE_TRACE,
    ]);
    assert.deepEqual(shellOf(effects, "artifacts-reset:-:0"), {
      kind: "shell", label: "artifacts-reset:-:0", worktree: "slice-beta", ...RESET(branchOf("beta"), CLEAN),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.cleanup, "committed");
    assert.equal(result.warnings.at(-1), "artifacts were not committed: the commit exited 1\nhook: no docs allowed");
  });

  test("a failing commit after a discarded cleanup resets to the last slice's commit", () => {
    const { effects } = drive({ "cleanup-check:alpha:0": shell(1), "artifacts-commit:-:0": shell(1) }, { cfg: ARTIFACTS() });
    assert.equal(shellOf(effects, "artifacts-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
  });

  test("a failing commit with the cleanup off resets to the last slice's commit", () => {
    const cfg = ARTIFACTS();
    cfg.workflows.hybrid.finalizeCleanup = false;
    const { effects, trace } = drive({ "artifacts-commit:-:0": shell(124) }, { cfg });
    assert.deepEqual(trace.slice(0, 4), [
      "phase finalize", "writeFiles worktree @slice-beta", "shell artifacts-commit:-:0 @slice-beta", "shell artifacts-reset:-:0 @slice-beta",
    ]);
    assert.equal(shellOf(effects, "artifacts-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
  });

  test("a commit that timed out warns with the classification's detail", () => {
    const { result } = drive({ "artifacts-commit:-:0": shell(124) }, { cfg: ARTIFACTS() });
    assert.equal(result.warnings.at(-1), "artifacts were not committed: the commit: timeout after 900 s");
  });

  test("both the cleanup and the artifacts commit fail: two warnings, in that order, and the run completes", () => {
    const { result } = drive({ "cleanup-commit:-:0": shell(1), "artifacts-commit:-:0": shell(1) }, { cfg: ARTIFACTS() });
    assert.deepEqual(result.warnings.slice(-2), ["cleanup discarded: the cleanup commit exited 1", "artifacts were not committed: the commit exited 1"]);
    assert.equal(result.status, "completed");
  });

  test("a reset after the artifacts commit that fails fails the run", () => {
    const { result } = drive({ "artifacts-commit:-:0": shell(1), "artifacts-reset:-:0": shell(1, "", "refused\n") }, { cfg: ARTIFACTS() });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "reset of slice beta after the artifacts exited 1: refused");
    assert.equal(result.featureBranch, null);
  });

  test("a write that fails (M1.14 review F3): the guarded reset to the cleanup's commit, a warning, the run completes with its branch", () => {
    const { result, trace, effects } = drive({ "write worktree": err("WRITE_FAILED", "disk full") }, { cfg: ARTIFACTS() });
    assert.deepEqual(trace, [
      "phase finalize", ...CLEANUP_TRACE, "writeFiles worktree @slice-beta", "shell artifacts-reset:-:0 @slice-beta", ...OUTSIDE_TRACE,
    ]);
    assert.deepEqual(shellOf(effects, "artifacts-reset:-:0"), {
      kind: "shell", label: "artifacts-reset:-:0", worktree: "slice-beta", ...RESET(branchOf("beta"), CLEAN),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.equal(result.warnings.at(-1), "artifacts were not committed: the write failed: WRITE_FAILED: disk full");
  });

  test("a write that fails after a discarded cleanup resets to the last slice's commit", () => {
    const { effects } = drive({ "cleanup-check:alpha:0": shell(1), "write worktree": err("WRITE_FAILED", "x") }, { cfg: ARTIFACTS() });
    assert.equal(shellOf(effects, "artifacts-reset:-:0").cmd, RESET(branchOf("beta"), shaOf("beta")).cmd);
  });

  test("a write answer of the wrong shape is a failed write as well", () => {
    const { result, trace } = drive({ "write worktree": ok({ dir: "relative/", files: [] }) }, { cfg: ARTIFACTS() });
    assert.equal(result.status, "completed");
    assert.ok(trace.includes("shell artifacts-reset:-:0 @slice-beta"));
    assert.equal(result.warnings.at(-1), "artifacts were not committed: the write answered an unexpected result");
  });

  test("a write's message is clipped in the warning", () => {
    const { result } = drive({ "write worktree": err("WRITE_FAILED", "z".repeat(5000)) }, { cfg: ARTIFACTS() });
    assert.ok(utf8Bytes(result.warnings.at(-1) ?? "") <= 1024);
    assert.ok((result.warnings.at(-1) ?? "").startsWith("artifacts were not committed: the write failed: WRITE_FAILED: zzz"));
  });

  test("a write that is CANCELLED fails the run, naming it; no reset, no branch", () => {
    const { result, trace } = drive({ "write worktree": err("CANCELLED", "stopped") }, { cfg: ARTIFACTS() });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "writing the artifacts: CANCELLED: stopped");
    assert.deepEqual(trace.slice(-2), ["writeFiles worktree @slice-beta", "usage"]);
    assert.equal(result.featureBranch, null);
  });

  test("a reset after a failed write that fails fails the run", () => {
    const { result } = drive({ "write worktree": err("WRITE_FAILED", "x"), "artifacts-reset:-:0": shell(1, "", "refused\n") }, { cfg: ARTIFACTS() });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "reset of slice beta after the artifacts exited 1: refused");
    assert.equal(result.featureBranch, null);
  });

  test("artifacts off (the default): no worktree write and no artifacts commit", () => {
    const { effects, trace } = drive();
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, ...OUTSIDE_TRACE]);
    assert.equal(effects.some((e) => e.kind === "writeFiles"), false);
    assert.equal(effects.some((e) => e.kind === "shell" && e.label.startsWith("artifacts")), false);
  });
});

describe("finalize (1): the caller's checkout (spec §9; a mismatch is recorded, not fatal yet)", () => {
  test("the read: the caller's HEAD and its status, outside every scope", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "caller:-:0"), { kind: "shell", label: "caller:-:0", worktree: null, ...CALLER });
  });

  const mismatch = (script: Script, message: string, o: Options = {}) => {
    const { result, trace } = drive(script, o);
    assert.equal(result.status, "failed");
    assert.equal(result.message, message);
    assert.equal(result.featureBranch, "sdlc/context-flag", "the feature branch is still created");
    assert.deepEqual(result.worktrees, KEPT, "every worktree is kept");
    assert.equal(trace.some((t) => t.startsWith("shell remove")), false, "nothing is removed");
    return { result, trace };
  };

  test("HEAD moved: failed, naming the change; the branch is created, no worktree removed, the usage read", () => {
    const { trace, result } = mismatch(
      { "caller:-:0": shell(0, `${MOVED}\n`) },
      `the caller's checkout changed during the run: HEAD moved from ${HEAD} to ${MOVED}; every worktree is kept\nfeature branch sdlc/context-flag created`,
    );
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, "shell caller:-:0 @-", "shell ancestry:alpha:0 @-", "shell branch:-:0 @-", "usage"]);
    assert.deepEqual(result.usage, USAGE);
    assert.equal(result.cleanup, "committed");
  });

  test("uncommitted changes: failed, naming the paths", () => {
    mismatch(
      { "caller:-:0": shell(0, `${HEAD}\n${porcelain(" M README.md", "?? notes.txt")}`) },
      "the caller's checkout changed during the run: uncommitted changes: README.md, notes.txt; every worktree is kept\nfeature branch sdlc/context-flag created",
    );
  });

  test("both: HEAD first, then the changes", () => {
    mismatch(
      { "caller:-:0": shell(0, `${MOVED}\n${porcelain(" M README.md")}`) },
      `the caller's checkout changed during the run: HEAD moved from ${HEAD} to ${MOVED}; uncommitted changes: README.md; every worktree is kept\n` +
        "feature branch sdlc/context-flag created",
    );
  });

  test("many changes: the first ten paths, sorted, then how many more", () => {
    const entries = Array.from({ length: 13 }, (_, i) => `?? f${String(i).padStart(2, "0")}.txt`);
    const { result } = drive({ "caller:-:0": shell(0, `${HEAD}\n${porcelain(...entries.reverse())}`) });
    const names = Array.from({ length: 10 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`).join(", ");
    assert.equal(result.message.split("\n")[0], `the caller's checkout changed during the run: uncommitted changes: ${names} and 3 more; every worktree is kept`);
  });

  test("a read that fails: the checkout cannot be verified, which counts as a mismatch (nothing removed)", () => {
    mismatch(
      { "caller:-:0": shell(128, "", "fatal: not a git repository\n") },
      "the caller's checkout could not be verified: its read exited 128: fatal: not a git repository; every worktree is kept\n" +
        "feature branch sdlc/context-flag created",
    );
  });

  test("an oversized status (read exit 125) counts as a mismatch", () => {
    mismatch(
      { "caller:-:0": shell(125) },
      "the caller's checkout could not be verified: its status lists more than 1048576 bytes; every worktree is kept\nfeature branch sdlc/context-flag created",
    );
  });

  for (const [name, stdout] of [["no HEAD line", ""], ["no commit id", "HEAD\n"], ["a status that is no -z listing", `${HEAD}\n M x`]]) {
    test(`an unreadable answer (${name}) counts as a mismatch`, () => {
      mismatch(
        { "caller:-:0": shell(0, stdout) },
        "the caller's checkout could not be verified: unexpected output; every worktree is kept\nfeature branch sdlc/context-flag created",
      );
    });
  }

  test("a caller read that is no shell result cannot be verified either: a mismatch, the branch is created (M1.14 review F4)", () => {
    mismatch(
      { "caller:-:0": ok(null) },
      "the caller's checkout could not be verified: unexpected result; every worktree is kept\nfeature branch sdlc/context-flag created",
    );
  });

  test("a caller read whose effect fails (SHELL_FAILED, a timeout) cannot be verified: a mismatch, nothing removed", () => {
    const { trace } = mismatch(
      { "caller:-:0": err("SHELL_FAILED", "timed out") },
      "the caller's checkout could not be verified: SHELL_FAILED: timed out; every worktree is kept\nfeature branch sdlc/context-flag created",
    );
    assert.deepEqual(trace.slice(-3), ["shell ancestry:alpha:0 @-", "shell branch:-:0 @-", "usage"]);
  });

  test("the effect's failure message is clipped in the mismatch", () => {
    const { result } = drive({ "caller:-:0": err("SHELL_FAILED", "m".repeat(5000)) });
    const line = result.message.split("\n")[0];
    assert.ok(utf8Bytes(line) <= 1024 + "; every worktree is kept".length);
    assert.ok(line.startsWith("the caller's checkout could not be verified: SHELL_FAILED: mmm"));
  });

  test("a caller read that is CANCELLED fails the run, listing the steps it skips", () => {
    const { result, trace } = drive({ "caller:-:0": err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "the caller's checkout: CANCELLED: stopped\nskipped: the ancestry checks, the feature branch sdlc/context-flag, removing the worktrees");
    assert.deepEqual(trace.slice(-2), ["shell caller:-:0 @-", "usage"]);
    assert.equal(result.featureBranch, null);
  });

  test("with an archive configured, a mismatch still writes the archive", () => {
    const { trace, result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`) }, { cfg: ARCHIVE() });
    assert.deepEqual(trace.slice(-2), ["usage", "writeFiles archive @-"]);
    assert.equal(result.archive, ARCHIVE_DIR);
    assert.equal(result.status, "failed");
  });

  test("a real repository: the read prints HEAD and a -z status the phase understands", () => {
    const box = gitSandbox("sdlc-finalize-caller-");
    try {
      const { dir } = box;
      const git = box.git();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "launch");
      const head = git("rev-parse", "HEAD");
      const run = () => box.sh(CALLER.cmd);
      const clean = run();
      assert.deepEqual([clean.status, clean.stdout], [0, `${head}\n`]);
      writeFileSync(join(dir, "new file.txt"), "x\n");
      const dirty = run();
      assert.equal(dirty.status, 0);
      const { result } = drive({ "caller:-:0": shell(0, dirty.stdout) }, { facts: { launchHead: head } });
      assert.equal(result.message.split("\n")[0], "the caller's checkout changed during the run: uncommitted changes: new file.txt; every worktree is kept");
    } finally {
      box.remove();
    }
  });
});

describe("finalize (2): every slice branch is an ancestor of the last (spec §9)", () => {
  test("one plumbing check per earlier slice, outside every scope", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "ancestry:alpha:0"), {
      kind: "shell", label: "ancestry:alpha:0", worktree: null, ...ANCESTRY(branchOf("alpha"), branchOf("beta")),
    });
  });

  test("not an ancestor (exit 1): failed, naming both branches, the rest skipped and listed; the machine reads the usage", () => {
    const { result, trace } = drive({ "ancestry:alpha:0": shell(1) });
    assert.equal(result.status, "failed");
    assert.equal(result.message, [
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`,
      "skipped: the feature branch sdlc/context-flag, removing the worktrees",
    ].join("\n"));
    assert.deepEqual(trace.slice(-3), ["shell caller:-:0 @-", "shell ancestry:alpha:0 @-", "usage"]);
    assert.equal(result.featureBranch, null);
    assert.deepEqual(result.worktrees, KEPT);
    assert.deepEqual(result.usage, USAGE);
  });

  test("a git error (exit 128): failed, naming it and git's stderr", () => {
    const { result } = drive({ "ancestry:alpha:0": shell(128, "", "fatal: Not a valid object name\n") });
    assert.equal(result.message.split("\n")[0], "ancestry of slice alpha exited 128: fatal: Not a valid object name");
  });

  test("three slices: the second failing check stops at it", () => {
    const plan: TddPlan = { slices: [ALPHA, BETA, GAMMA], suiteCheck: null };
    const { result, trace } = drive({ "ancestry:beta:0": shell(1) }, { plan });
    assert.ok(trace.includes("shell ancestry:alpha:0 @-"));
    assert.equal(trace.at(-2), "shell ancestry:beta:0 @-");
    assert.ok(result.message.startsWith(`the branch ${branchOf("beta")} of slice beta is not an ancestor of ${branchOf("gamma")} (slice gamma)`));
  });

  test("the later ancestry checks are listed as skipped (M1.14 review F9): one, then several", () => {
    const three: TddPlan = { slices: [ALPHA, BETA, GAMMA], suiteCheck: null };
    const a = drive({ "ancestry:alpha:0": shell(1) }, { plan: three });
    assert.equal(
      a.result.message.split("\n").at(-1),
      "skipped: the ancestry check of slice beta, the feature branch sdlc/context-flag, removing the worktrees",
    );
    const four: TddPlan = { slices: [ALPHA, BETA, GAMMA, slice("delta")], suiteCheck: null };
    const b = drive({ "ancestry:alpha:0": shell(1) }, { plan: four });
    assert.equal(
      b.result.message.split("\n").at(-1),
      "skipped: the ancestry checks of slices beta, gamma, the feature branch sdlc/context-flag, removing the worktrees",
    );
    const c = drive({ "ancestry:beta:0": shell(1) }, { plan: four });
    assert.equal(c.result.message.split("\n").at(-1), "skipped: the ancestry check of slice gamma, the feature branch sdlc/context-flag, removing the worktrees");
  });

  test("the archive, when configured, is among the skipped steps and not written", () => {
    const { result, trace } = drive({ "ancestry:alpha:0": shell(1) }, { cfg: ARCHIVE() });
    assert.equal(result.message.split("\n")[1], "skipped: the feature branch sdlc/context-flag, removing the worktrees, the archive");
    assert.equal(trace.some((t) => t.startsWith("writeFiles")), false);
    assert.equal(result.archive, null);
  });

  test("after a (1) mismatch, a failing (2) names both and does not list the removal (it would not have run)", () => {
    const { result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`), "ancestry:alpha:0": shell(1) });
    assert.equal(result.message, [
      `the caller's checkout changed during the run: HEAD moved from ${HEAD} to ${MOVED}; every worktree is kept`,
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`,
      "skipped: the feature branch sdlc/context-flag",
    ].join("\n"));
  });

  test("an ancestry effect that fails fails the run, listing the rest", () => {
    const { result } = drive({ "ancestry:alpha:0": err("RPC_LIMIT_EXCEEDED", "hung") });
    assert.equal(result.message, "ancestry of slice alpha: RPC_LIMIT_EXCEEDED: hung\nskipped: the feature branch sdlc/context-flag, removing the worktrees");
  });
});

describe("finalize (3): the feature branch (spec §9)", () => {
  test("git branch <prefix><slug> <last branch>, outside every scope (it never touches the caller's checkout)", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "branch:-:0"), { kind: "shell", label: "branch:-:0", worktree: null, ...BRANCH("sdlc/context-flag", branchOf("beta")) });
  });

  test("the prefix comes from the config", () => {
    const cfg = cfgWith((c) => { c.featureBranchPrefix = "feat/x/"; });
    const { effects, result } = drive({}, { cfg });
    assert.equal(shellOf(effects, "branch:-:0").cmd, BRANCH("feat/x/context-flag", branchOf("beta")).cmd);
    assert.equal(result.featureBranch, "feat/x/context-flag");
  });

  test("git refuses (the branch exists): failed, naming it, the rest skipped and listed; nothing removed", () => {
    const { result, trace } = drive({ "branch:-:0": shell(128, "", "fatal: a branch named 'sdlc/context-flag' already exists\n") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, [
      "the feature branch sdlc/context-flag was not created: git branch exited 128: fatal: a branch named 'sdlc/context-flag' already exists",
      "skipped: removing the worktrees",
    ].join("\n"));
    assert.deepEqual(trace.slice(-2), ["shell branch:-:0 @-", "usage"]);
    assert.equal(result.featureBranch, null);
    assert.deepEqual(result.worktrees, KEPT);
  });

  test("with an archive configured it is listed as skipped too", () => {
    const { result } = drive({ "branch:-:0": shell(128) }, { cfg: ARCHIVE() });
    assert.equal(result.message, "the feature branch sdlc/context-flag was not created: git branch exited 128\nskipped: removing the worktrees, the archive");
  });

  test("a failing (3) after a (1) mismatch lists only the archive (the removal would not have run)", () => {
    const { result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`), "branch:-:0": shell(128) }, { cfg: ARCHIVE() });
    assert.equal(result.message.split("\n").slice(1).join("\n"), "the feature branch sdlc/context-flag was not created: git branch exited 128\nskipped: the archive");
  });

  test("a branch effect that fails fails the run, listing the rest", () => {
    const { result } = drive({ "branch:-:0": err("SHELL_FAILED", "spawn") });
    assert.equal(result.message, "feature branch sdlc/context-flag: SHELL_FAILED: spawn\nskipped: removing the worktrees");
  });

  test("a stderr longer than 1024 bytes is clipped", () => {
    const { result } = drive({ "branch:-:0": shell(128, "", "x".repeat(4000)) });
    const line = result.message.split("\n")[0];
    assert.ok(utf8Bytes(line) < 1200);
    assert.ok(line.endsWith("…"));
  });
});

describe("finalize (4): removing the slice worktrees and branches (spec §9: iff (1) held)", () => {
  test("per slice in plan order: git worktree remove --force <path> behind its guard, then git branch -D <branch>, outside every scope", () => {
    const { effects } = drive();
    const removals = effects.filter((e) => e.kind === "shell" && (e.label.startsWith("remove") || e.label.startsWith("delete-branch")));
    assert.deepEqual(removals, [
      { kind: "shell", label: "remove:alpha:0", worktree: null, ...REMOVE(pathOf("alpha"), branchOf("alpha")) },
      { kind: "shell", label: "delete-branch:alpha:0", worktree: null, ...DELETE_BRANCH(branchOf("alpha")) },
      { kind: "shell", label: "remove:beta:0", worktree: null, ...REMOVE(pathOf("beta"), branchOf("beta")) },
      { kind: "shell", label: "delete-branch:beta:0", worktree: null, ...DELETE_BRANCH(branchOf("beta")) },
    ]);
  });

  // M2.11 (M1.14 review F11): the two halves of a removal are two effects; the result says which one failed.
  test("the worktree's removal fails: its branch is not deleted (no effect for it), the next slice still goes; failed, worktree and branch kept and listed", () => {
    const { result, trace } = drive({ "remove:alpha:0": shell(128, "", "fatal: worktree is locked\n") });
    assert.deepEqual(trace.slice(-4), ["shell remove:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-", "usage"]);
    assert.equal(trace.includes("shell delete-branch:alpha:0 @-"), false);
    assert.equal(result.status, "failed");
    assert.equal(result.message, "removing the worktree of slice alpha failed: git exited 128: fatal: worktree is locked\nfeature branch sdlc/context-flag created");
    assert.deepEqual(result.worktrees, [KEPT[0]]);
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.deepEqual(result.usage, USAGE);
  });

  test("the worktree is removed but its branch is not deleted: failed, the line says so and names the branch; the worktree is no longer listed; the next slice still goes", () => {
    const { result, trace } = drive({ "delete-branch:alpha:0": shell(1, "", "error: cannot lock ref\n") });
    assert.deepEqual(trace.slice(-5), ["shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-", "usage"]);
    assert.equal(result.status, "failed");
    assert.equal(
      result.message,
      `the worktree of slice alpha was removed; deleting its branch ${branchOf("alpha")} failed: git exited 1: error: cannot lock ref\nfeature branch sdlc/context-flag created`,
    );
    assert.deepEqual(result.worktrees, [], "no directory is left: nothing is listed as a kept worktree");
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.deepEqual(result.usage, USAGE);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  });

  test("a branch deletion that fails after a failed removal of another slice: both lines, only the unremoved worktree listed", () => {
    const { result } = drive({ "remove:alpha:0": shell(1), "delete-branch:beta:0": shell(1, "", "locked") });
    assert.deepEqual(result.message.split("\n"), [
      "removing the worktree of slice alpha failed: git exited 1",
      `the worktree of slice beta was removed; deleting its branch ${branchOf("beta")} failed: git exited 1: locked`,
      "feature branch sdlc/context-flag created",
    ]);
    assert.deepEqual(result.worktrees, [KEPT[0]]);
  });

  test("every worktree removal failing: every worktree listed, one line each, no branch deleted", () => {
    const { result, trace } = drive({ "remove:alpha:0": shell(1), "remove:beta:0": shell(1) });
    assert.deepEqual(result.worktrees, KEPT);
    assert.equal(trace.some((t) => t.startsWith("shell delete-branch")), false);
    assert.deepEqual(result.message.split("\n"), [
      "removing the worktree of slice alpha failed: git exited 1",
      "removing the worktree of slice beta failed: git exited 1",
      "feature branch sdlc/context-flag created",
    ]);
  });

  test("every branch deletion failing: no worktree listed, one line each", () => {
    const { result } = drive({ "delete-branch:alpha:0": shell(1), "delete-branch:beta:0": shell(1) });
    assert.deepEqual(result.worktrees, []);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.message.split("\n"), [
      `the worktree of slice alpha was removed; deleting its branch ${branchOf("alpha")} failed: git exited 1`,
      `the worktree of slice beta was removed; deleting its branch ${branchOf("beta")} failed: git exited 1`,
      "feature branch sdlc/context-flag created",
    ]);
  });

  test("a removal's stderr is clipped to 200 bytes, so that fifty failing removals keep the result small", () => {
    const { result } = drive({ "remove:alpha:0": shell(1, "", "y".repeat(5000)) });
    const line = result.message.split("\n")[0];
    assert.ok(line.startsWith("removing the worktree of slice alpha failed: git exited 1: yyy"));
    assert.ok(utf8Bytes(line.slice("removing the worktree of slice alpha failed: git exited 1: ".length)) <= 200);
  });

  test("a branch deletion's stderr is clipped to 200 bytes too", () => {
    const { result } = drive({ "delete-branch:alpha:0": shell(1, "", "y".repeat(5000)) });
    const prefix = `the worktree of slice alpha was removed; deleting its branch ${branchOf("alpha")} failed: git exited 1: `;
    const line = result.message.split("\n")[0];
    assert.ok(line.startsWith(`${prefix}yyy`));
    assert.ok(utf8Bytes(line.slice(prefix.length)) <= 200);
  });

  test("a worktree whose branch is not one the run created is never removed: no effect for it, kept, failed", () => {
    const facts = accepted();
    const worktrees = (facts.worktrees ?? []).map((w) => (w.id === "alpha" ? { ...w, branch: "main" } : w));
    const { result, trace, effects } = drive({}, { facts: { worktrees } });
    assert.equal(trace.includes("shell remove:alpha:0 @-"), false);
    assert.ok(trace.includes("shell remove:beta:0 @-"));
    assert.equal(effects.some((e) => e.kind === "shell" && e.cmd.includes("worktree remove") && e.cmd.includes("'main'")), false);
    assert.equal(result.status, "failed");
    assert.equal(result.message.split("\n")[0], "the worktree of slice alpha was not removed: its branch main is not one this run created");
    assert.deepEqual(result.worktrees, [{ name: "slice-alpha", path: pathOf("alpha"), branch: "main" }]);
  });

  test("a branch of the run's namespace but another slice's name is not removed either", () => {
    const facts = accepted();
    const worktrees = (facts.worktrees ?? []).map((w) => (w.id === "beta" ? { ...w, branch: branchOf("alpha") } : w));
    const { trace, result } = drive({}, { facts: { worktrees }, plan: PLAN, cfg: NO_CLEANUP() });
    assert.ok(trace.includes("shell remove:alpha:0 @-"));
    assert.equal(trace.includes("shell remove:beta:0 @-"), false);
    assert.equal(result.message.split("\n")[0], `the worktree of slice beta was not removed: its branch ${branchOf("alpha")} is not one this run created`);
  });

  for (const [name, branch] of [
    ["no run segment", "pi-extensible-workflows/slice-alpha"],
    ["an empty run segment", "pi-extensible-workflows//slice-alpha"],
    ["two run segments", "pi-extensible-workflows/a/b/slice-alpha"],
    ["another prefix", "other/r1/slice-alpha"],
    ["a last segment that only ends like the slice's", "pi-extensible-workflows/r1/xslice-alpha"],
    ["the prefix with no slash", "pi-extensible-workflowsX/r1/slice-alpha"],
    ["15 hex digits", "pi-extensible-workflows/r1/0a1b2c3d4e5f607"],
    ["17 hex digits", "pi-extensible-workflows/r1/0a1b2c3d4e5f60718"],
    ["upper-case hex digits", "pi-extensible-workflows/r1/0A1B2C3D4E5F6071"],
    ["a dot-dot last segment", "pi-extensible-workflows/r1/.."],
    ["a nested segment after a 16-hex one", "pi-extensible-workflows/r1/0a1b2c3d4e5f6071/x"],
    ["a nested segment after the run's", "pi-extensible-workflows/r1/a/0a1b2c3d4e5f6071"],
  ]) {
    test(`a branch of the wrong form (${name}) is never removed (M1.14 review F7)`, () => {
      const worktrees = (accepted().worktrees ?? []).map((w) => (w.id === "alpha" ? { ...w, branch } : w));
      const { trace, effects, result } = drive({}, { facts: { worktrees } });
      assert.equal(trace.includes("shell remove:alpha:0 @-"), false);
      assert.equal(effects.some((e) => e.kind === "shell" && (e.cmd.includes("worktree remove") || e.cmd.includes("branch -D")) && e.cmd.includes(branch)), false);
      assert.equal(result.message.split("\n")[0], `the worktree of slice alpha was not removed: its branch ${branch} is not one this run created`);
    });
  }

  // runtime-facts U6: pew names a worktree's branch `pi-extensible-workflows/<runId>/<16 hex>`, not `…/slice-<id>`.
  const HEX = { alpha: "pi-extensible-workflows/r1/0a1b2c3d4e5f6071", beta: "pi-extensible-workflows/r1/8192a3b4c5d6e7f8" };

  test("pew's branch form pi-extensible-workflows/<runId>/<16 hex>, as openWorktree answered it, is removed (U6)", () => {
    const worktrees = (accepted().worktrees ?? []).map((w) => ({ ...w, branch: w.id === "alpha" ? HEX.alpha : HEX.beta }));
    const { trace, effects, result } = drive({}, { facts: { worktrees }, cfg: NO_CLEANUP() });
    assert.ok(trace.includes("shell remove:alpha:0 @-"));
    assert.ok(trace.includes("shell remove:beta:0 @-"));
    const cmd = shellOf(effects, "remove:alpha:0").cmd;
    assert.ok(cmd.includes(`= 'refs/heads/${HEX.alpha}' ]`), "the guard compares the path's HEAD with the recorded branch");
    assert.equal(shellOf(effects, "delete-branch:alpha:0").cmd, `git branch -D '${HEX.alpha}'`);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.worktrees, []);
  });

  test("a 16-hex branch that an earlier slice records already is not removed a second time", () => {
    const worktrees = (accepted().worktrees ?? []).map((w) => ({ ...w, branch: HEX.alpha }));
    const { trace, result } = drive({}, { facts: { worktrees }, cfg: NO_CLEANUP() });
    assert.ok(trace.includes("shell remove:alpha:0 @-"));
    assert.equal(trace.includes("shell remove:beta:0 @-"), false);
    assert.equal(result.status, "failed");
    // A duplicate record of the run's own branch is not a foreign branch (M2.5 review L2): the text says what it is.
    assert.equal(result.message.split("\n")[0], `the worktree of slice beta was not removed: slice alpha records the same branch ${HEX.alpha} (a duplicate record)`);
  });

  test("pew's branch root is `pi-extensible-workflows` (pew:store.ts:416); the core and the run loop spell it once (M2.5 review L6)", () => {
    assert.equal(PEW_BRANCH_ROOT, "pi-extensible-workflows");
  });

  test("a removal effect that fails ends the run at once, listing the rest; the removed ones are not listed as kept", () => {
    const { result, trace } = drive({ "remove:beta:0": err("CANCELLED", "stopped") });
    assert.deepEqual(trace.slice(-2), ["shell remove:beta:0 @-", "usage"]);
    assert.equal(result.message, "removal of the worktree of slice beta: CANCELLED: stopped\nfeature branch sdlc/context-flag created");
    assert.deepEqual(result.worktrees, [KEPT[1]]);
  });

  test("a removal effect that fails before the last lists the removals it skips and the archive", () => {
    const { result } = drive({ "remove:alpha:0": err("CANCELLED", "stopped") }, { cfg: ARCHIVE() });
    assert.equal(
      result.message,
      "removal of the worktree of slice alpha: CANCELLED: stopped\nskipped: removing the worktree of slice beta, the archive\nfeature branch sdlc/context-flag created",
    );
    assert.deepEqual(result.worktrees, KEPT);
  });

  test("a branch-deletion effect that fails ends the run at once; its worktree was removed, so it is not listed as kept (M2.11)", () => {
    const { result, trace } = drive({ "delete-branch:beta:0": err("CANCELLED", "stopped") });
    assert.deepEqual(trace.slice(-3), ["shell remove:beta:0 @-", "shell delete-branch:beta:0 @-", "usage"]);
    assert.equal(result.message, `the worktree of slice beta was removed; deleting its branch ${branchOf("beta")}: CANCELLED: stopped\nfeature branch sdlc/context-flag created`);
    assert.deepEqual(result.worktrees, []);
  });

  test("a branch-deletion effect that fails before the last lists the removals it skips and the archive; only the skipped worktree is kept", () => {
    const { result, trace } = drive({ "delete-branch:alpha:0": err("CANCELLED", "stopped") }, { cfg: ARCHIVE() });
    assert.equal(trace.includes("shell remove:beta:0 @-"), false);
    assert.equal(
      result.message,
      `the worktree of slice alpha was removed; deleting its branch ${branchOf("alpha")}: CANCELLED: stopped\nskipped: removing the worktree of slice beta, the archive\nfeature branch sdlc/context-flag created`,
    );
    assert.deepEqual(result.worktrees, [KEPT[1]]);
  });

  for (const label of ["remove:alpha:0", "delete-branch:alpha:0"]) {
    test(`${label}: an answer that is no shell result ends the run at once, naming the step`, () => {
      const { result } = drive({ [label]: ok("x") });
      assert.equal(result.status, "failed");
      assert.ok(result.message.split("\n")[0].endsWith(": unexpected result (a shell result)"), result.message);
      assert.ok(result.message.split("\n")[0].includes("slice alpha"), result.message);
      // M2.11: the removed slice is not listed as kept after delete-branch, its branch is named, the later removal is skipped
      const del = label.startsWith("delete-branch");
      assert.deepEqual(result.worktrees, del ? [KEPT[1]] : KEPT, result.message);
      assert.equal(result.message.split("\n")[0].includes(branchOf("alpha")), del, result.message);
      assert.ok(result.message.split("\n").includes("skipped: removing the worktree of slice beta"), result.message);
    });
  }
});

describe("finalize (5) and (6): usage, then the archive iff archiveDir (spec §9, §11)", () => {
  test("an unreadable usage sets usageError and leaves the status alone; no second read", () => {
    const { result, trace } = drive({ usage: err("CANCELLED", "no store") });
    assert.equal(result.status, "completed");
    assert.equal(result.usage, null);
    assert.equal(result.usageError, "usage: CANCELLED: no store");
    assert.equal(trace.filter((t) => t === "usage").length, 1);
  });

  test("a malformed usage answer gives the machine's usageError", () => {
    const { result } = drive({ usage: ok({ usage: null, usageError: null }) });
    assert.equal(result.usageError, "usage: unexpected result (a usage report or an error)");
    assert.equal(result.status, "completed");
  });

  test("the adapter's own usageError passes through", () => {
    const { result } = drive({ usage: ok({ usage: null, usageError: "agents still running: cleanup:-:0" }) });
    assert.equal(result.usageError, "agents still running: cleanup:-:0");
    assert.equal(result.status, "completed");
  });

  test("archiveDir set: one archive write after the usage, outside every scope; the result names its dir", () => {
    const { trace, result } = drive({}, { cfg: ARCHIVE() });
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, ...OUTSIDE_TRACE, "writeFiles archive @-"]);
    assert.deepEqual(result, { ...HAPPY_RESULT, archive: ARCHIVE_DIR });
  });

  test("the archive's files: overview.md, design.md, plan.md, report.md and every kept evidence under evidence/", () => {
    const w = writeOf(drive({}, { cfg: ARCHIVE() }).effects, "archive");
    assert.equal(w.worktree, null);
    const { "report.md": report, ...rest } = w.files;
    assert.match(report, /^# sdlc-hybrid report\n/);
    assert.deepEqual(rest, {
      "overview.md": OVERVIEW.text,
      "design.md": DESIGN_MD,
      "plan.md": PLAN_MD,
      "evidence/design.txt": EVIDENCE[0].content,
      "evidence/overview.txt": EVIDENCE[1].content,
      "evidence/plan.txt": EVIDENCE[2].content,
      "evidence/review.final_review.alpha.0.txt": EVIDENCE[3].content,
    });
  });

  test("report.md is the report of the result as it stands before the write: status, usage, no archive line", () => {
    const { effects, result } = drive({}, { cfg: ARCHIVE() });
    const report = writeOf(effects, "archive").files["report.md"];
    assert.equal(report, renderReport({ ...result, archive: null }, INPUT.startContext));
    assert.ok(report.includes("- status: completed\n"));
    assert.equal(report.includes("- archive:"), false);
  });

  test("report.md lists the run's start context (finalize passes input.startContext)", () => {
    const cfg = ARCHIVE();
    const m = machineFor();
    const input = { ...INPUT, startContext: [{ path: "/agent/pi-sdlc/launch/n-1/0-notes.md", bytes: 12 }] };
    let adv: Advance = m.start(input, cfg);
    let files: Record<string, string> = {};
    while (adv.effect !== null) {
      if (adv.effect.kind === "writeFiles" && adv.effect.target === "archive") files = adv.effect.files;
      adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
    }
    assert.ok(files["report.md"].includes("## Context files\n\n- `/agent/pi-sdlc/launch/n-1/0-notes.md` (12 bytes)\n"));
  });

  test("a failed run's archive report says failed", () => {
    const { effects, result } = drive({ "remove:alpha:0": shell(128, "", "locked") }, { cfg: ARCHIVE() });
    assert.equal(result.status, "failed");
    const w = effects.find((e) => e.kind === "writeFiles" && e.target === "archive");
    assert.ok(w !== undefined && w.kind === "writeFiles", `an archive write in ${effects.map(tag).join(", ")}`);
    assert.ok(w.files["report.md"].includes("- status: failed\n"));
  });

  test("archive off (the default): no archive write, archive null", () => {
    const { effects, result } = drive();
    assert.equal(effects.some((e) => e.kind === "writeFiles" && e.target === "archive"), false);
    assert.equal(result.archive, null);
    assert.equal(result.status, "completed");
  });

  test("an archive write that fails: failed, naming it; the branch exists, the worktrees are gone, the usage stays", () => {
    const { result, trace } = drive({ "write archive": err("WRITE_FAILED", "read-only") }, { cfg: ARCHIVE() });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "archive: WRITE_FAILED: read-only\nfeature branch sdlc/context-flag created");
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.deepEqual(result.worktrees, []);
    assert.deepEqual(result.usage, USAGE);
    assert.equal(trace.filter((t) => t === "usage").length, 1);
    assert.equal(result.archive, null);
  });

  test("an archive answer of the wrong shape: failed", () => {
    const { result } = drive({ "write archive": ok({ dir: "/a/", files: "x" }) }, { cfg: ARCHIVE() });
    assert.equal(result.message.split("\n")[0], "archive: unexpected result ({dir, files} with absolute paths)");
  });

  test("with the artifacts on as well, the archive holds the same three texts as the commit", () => {
    const cfg = ARTIFACTS();
    cfg.artifacts.archiveDir = "/archive";
    const { effects } = drive({}, { cfg });
    const commit = writeOf(effects, "worktree").files;
    const archive = writeOf(effects, "archive").files;
    for (const name of ["overview.md", "design.md", "plan.md"]) assert.equal(archive[name], commit[`docs/sdlc/context-flag/${name}`]);
  });
});

describe("the result (spec §14.3, §15)", () => {
  test("warnings: the earlier phases' (the display warning among them) first, then finalize's", () => {
    const { result } = drive({ "cleanup-commit:-:0": shell(1) }, { cfg: ARTIFACTS() });
    assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING, "cleanup discarded: the cleanup commit exited 1"]);
  });

  test("overview is the absolute path of overview.md, launchDir the launch write's dir", () => {
    const { result } = drive();
    assert.equal(result.status, "completed");
    assert.equal(result.overview, "/agent/pi-sdlc/launch/n-1/overview.md");
    assert.equal(result.launchDir, "/agent/pi-sdlc/launch/n-1");
  });

  test("evidence lists the labels the earlier phases kept; finalize adds none", () => {
    const { result, effects } = drive({}, { cfg: ARCHIVE() });
    assert.deepEqual(result.evidence, EVIDENCE.map((e) => e.label));
    assert.equal(effects.some((e) => e.kind === "evidence"), false);
    assert.equal(result.archive, ARCHIVE_DIR);
  });

  test("a failed finalize still reports the checks, the slices and the cleanup outcome", () => {
    const { result } = drive({ "ancestry:alpha:0": shell(1) });
    assert.deepEqual(result.checks, CHECKS);
    assert.equal(result.slices.length, 2);
    assert.equal(result.cleanup, "committed");
    assert.equal(result.partialBranch, null);
  });

  test("every terminal result is strict JSON, whichever way finalize ends", () => {
    const scripts: Script[] = [
      {}, { "cleanup:-:0": err("CANCELLED", "x") }, { "cleanup-check:alpha:0": shell(1) }, { "caller:-:0": shell(0, `${MOVED}\n`) },
      { "ancestry:alpha:0": shell(1) }, { "branch:-:0": shell(128) }, { "remove:alpha:0": shell(1) }, { usage: err("X", "y") },
    ];
    for (const s of scripts) {
      const { result } = drive(s, { cfg: ARCHIVE() });
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    }
  });
});

/** Every scripted run of this file's matrix: each must keep destructive git on the run's own worktrees and branches. */
const MATRIX: [string, Script, SdlcConfig][] = [
  ["happy", {}, defaultConfig()],
  ["agent failed after a commit", { "cleanup:-:0": err("AGENT_FAILED", "x"), "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED)) }, defaultConfig()],
  ["no descendant", { "cleanup-head:-:0": shell(0, headOut(LAST_REF, MOVED, false)) }, defaultConfig()],
  ["out of scope", { "cleanup-status:-:0": shell(0, porcelain("?? x")) }, defaultConfig()],
  ["check red", { "cleanup-check:beta:0": shell(1) }, ARTIFACTS()],
  ["commit failed, artifacts failed", { "cleanup-commit:-:0": shell(1), "artifacts-commit:-:0": shell(1) }, ARTIFACTS()],
  ["caller moved", { "caller:-:0": shell(0, `${MOVED}\n`) }, ARCHIVE()],
  ["caller unreadable", { "caller:-:0": shell(128) }, defaultConfig()],
  ["not an ancestor", { "ancestry:alpha:0": shell(1) }, defaultConfig()],
  ["branch refused", { "branch:-:0": shell(128) }, defaultConfig()],
  ["removal failed", { "remove:alpha:0": shell(1) }, ARCHIVE()],
  ["branch deletion failed", { "delete-branch:alpha:0": shell(1) }, ARCHIVE()],
  ["left the branch", { "cleanup-head:-:0": shell(0, headOut("refs/heads/main", MOVED)) }, defaultConfig()],
  ["artifacts write failed", { "write worktree": err("WRITE_FAILED", "x") }, ARTIFACTS()],
  ["caller unverifiable", { "caller:-:0": err("SHELL_FAILED", "x") }, defaultConfig()],
];

describe("destructive git only ever targets the run's own worktrees and branches", () => {
  const shells = (effects: readonly Effect[]) => effects.flatMap((e) => (e.kind === "shell" ? [e] : []));
  for (const [name, script, cfg] of MATRIX) {
    test(`${name}: every reset --hard and clean runs in the last slice's scope behind the branch guard`, () => {
      const { effects } = drive(script, { cfg });
      for (const e of shells(effects).filter((s) => s.cmd.includes("reset -q --hard") || s.cmd.includes("git clean"))) {
        assert.equal(e.worktree, "slice-beta", e.label);
        assert.ok(e.cmd.startsWith(`[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branchOf("beta")}' ] || `), e.label);
      }
    });

    test(`${name}: worktree remove and branch -D name only a pair the run opened, each once, never another branch`, () => {
      const { effects } = drive(script, { cfg });
      const destructive = shells(effects).filter((s) => s.cmd.includes("worktree remove") || s.cmd.includes("branch -D"));
      // M2.11: two effects per slice, the branch's deletion only ever after its own worktree's removal succeeded
      const allowed = new Set(["alpha", "beta"].flatMap((id) => [REMOVE(pathOf(id), branchOf(id)).cmd, DELETE_BRANCH(branchOf(id)).cmd]));
      for (const e of destructive) {
        assert.ok(allowed.has(e.cmd), e.cmd);
        assert.equal(e.worktree, null);
      }
      assert.equal(new Set(destructive.map((e) => e.cmd)).size, destructive.length);
      const issued = shells(effects).map((s) => s.label);
      for (const id of ["alpha", "beta"]) {
        const del = issued.indexOf(`delete-branch:${id}:0`);
        if (del !== -1) assert.equal(issued.indexOf(`remove:${id}:0`) !== -1 && issued.indexOf(`remove:${id}:0`) < del, true, `${id}: branch -D before its worktree's removal`);
        if (del !== -1) {
          // and only after that removal answered exit 0 (the default answer when unscripted)
          const answer = script[`remove:${id}:0`];
          const exit0 = answer === undefined || (answer.ok === true && (answer.value as { exitCode?: number | null }).exitCode === 0);
          assert.ok(exit0, `${id}: branch -D after a removal that did not exit 0`);
        }
      }
      for (const e of shells(effects)) {
        assert.equal(e.cmd.includes("'sdlc/context-flag'") && !e.label.startsWith("branch"), false, `${e.label} names the feature branch`);
        assert.equal(/\bgit (checkout|switch|push|update-ref|branch -[dDfmM])\b/.test(e.cmd.replace(/git branch -D '[^']*'/, "")), false, e.cmd);
      }
    });
  }

  test("removals happen only after the feature branch was created and only when (1) held", () => {
    for (const [name, script, cfg] of MATRIX) {
      const { trace, result } = drive(script, { cfg });
      const firstRemove = trace.findIndex((t) => t.startsWith("shell remove"));
      if (firstRemove === -1) continue;
      assert.ok(trace.indexOf("shell branch:-:0 @-") < firstRemove, name);
      assert.equal(result.featureBranch, "sdlc/context-flag", name);
      assert.notEqual(script["caller:-:0"]?.ok === true && JSON.stringify(script["caller:-:0"]).includes(MOVED), true, name);
    }
  });

  test("no effect of the phase names the caller's checkout as a worktree to change: every effect outside a scope is a read or plumbing", () => {
    const { effects } = drive({}, { cfg: ARCHIVE() });
    const outside = effects.filter((e) => e.kind === "shell" && e.worktree === null).map((e) => (e.kind === "shell" ? e.label.split(":")[0] : ""));
    assert.deepEqual(outside, ["caller", "ancestry", "branch", "remove", "delete-branch", "remove", "delete-branch"]);
  });
});

/** A repository with the launch commit and two accepted slices, alpha and beta, in linked worktrees under
 * `<box.dir>/<name>/runs`: what the machine hands to finalize, for real. */
interface RealRepo {
  readonly box: GitSandbox;
  readonly top: string;
  readonly repo: string;
  readonly git: (...args: string[]) => string;
  readonly wt: (id: string) => string;
  readonly launch: string;
  readonly beta: string;
  readonly plan: TddPlan;
  readonly facts: Partial<RunFacts>;
}

function realRepo(box: GitSandbox, name: string): RealRepo {
  const top = join(box.dir, name);
  const repo = join(top, "repo");
  mkdirSync(repo, { recursive: true });
  const git = box.git(repo);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  git("add", ".gitignore");
  git("commit", "-q", "-m", "launch");
  const launch = git("rev-parse", "HEAD");
  const wt = (id: string) => join(top, "runs", `slice-${id}`);
  git("worktree", "add", "-q", "-b", branchOf("alpha"), wt("alpha"), launch);
  git("worktree", "add", "-q", "-b", branchOf("beta"), wt("beta"), launch);
  const inA = box.git(wt("alpha"));
  mkdirSync(join(wt("alpha"), "src"));
  writeFileSync(join(wt("alpha"), "src/alpha.ts"), "export const a = 1;\nconsole.log('debug');\n");
  inA("add", "-A");
  inA("commit", "-q", "-m", "alpha");
  const inB = box.git(wt("beta"));
  inB("merge", "-q", "--ff-only", branchOf("alpha"));
  writeFileSync(join(wt("beta"), "src/beta.ts"), "export const b = 2;\n");
  inB("add", "-A");
  inB("commit", "-q", "-m", "beta");
  const beta = inB("rev-parse", "HEAD");
  const plan: TddPlan = {
    slices: [slice("alpha", { check: "test -f src/alpha.ts" }), slice("beta", { check: "grep -q b src/beta.ts" })],
    suiteCheck: "true",
  };
  const facts: Partial<RunFacts> = {
    ...accepted(plan),
    launchHead: launch,
    worktrees: ["alpha", "beta"].map((id) => ({ id, name: `slice-${id}`, path: wt(id), branch: branchOf(id) })),
    slices: [
      { id: "alpha", commit: inA("rev-parse", "HEAD"), implLines: 2, audited: false, attempts: 1, finalModel: "local/fast:high" },
      { id: "beta", commit: beta, implLines: 1, audited: false, attempts: 1, finalModel: "local/fast:high" },
    ],
  };
  return { box, top, repo, git, wt, launch, beta, plan, facts };
}

interface RealOptions {
  /** What the cleanup agent does in its scope's directory (default: removes the debug line). */
  agent?: (cwd: string) => void;
  /** Facts that replace the repository's (a wrong worktree path, say). */
  facts?: Partial<RunFacts>;
  /** Called after each effect ran, before its result reaches the machine. */
  after?: (e: Effect) => void;
}

/** The whole phase against the real repository: each shell effect runs as the adapter would run it, in the directory
 * of its scope; the agent and the file writes are done by hand. */
function driveReal(r: RealRepo, cfg: SdlcConfig, o: RealOptions = {}): { result: SdlcResult; effects: Effect[] } {
  const m = machineFor({ facts: { ...r.facts, ...o.facts }, plan: r.plan });
  const cwdOf = (w: string | null) => (w === null ? r.repo : join(r.top, "runs", w));
  const effects: Effect[] = [];
  let adv: Advance = m.start(INPUT, cfg);
  while (adv.effect !== null) {
    assert.ok(effects.length < 100);
    const e = adv.effect;
    effects.push(e);
    let answer: EffectResult;
    switch (e.kind) {
      case "agent":
        (o.agent ?? ((cwd) => writeFileSync(join(cwd, "src/alpha.ts"), "export const a = 1;\n")))(cwdOf(e.worktree));
        answer = ok("Removed a debug line.");
        break;
      case "shell": {
        const x = r.box.sh(e.cmd, cwdOf(e.worktree));
        answer = shell(x.status, x.stdout, x.stderr);
        break;
      }
      case "writeFiles": {
        const dir = cwdOf(e.worktree);
        for (const [k, v] of Object.entries(e.files)) {
          mkdirSync(dirname(join(dir, k)), { recursive: true });
          writeFileSync(join(dir, k), v);
        }
        answer = ok({ dir: `${dir}/`, files: Object.keys(e.files).map((k) => join(dir, k)) });
        break;
      }
      default:
        answer = happyAnswer(e);
    }
    o.after?.(e);
    adv = m.advance(adv.state, answer, cfg);
  }
  return { result: adv.result, effects };
}

const branches = (r: RealRepo, pattern: string): string[] =>
  r.git("branch", "--list", "--format=%(refname:short)", pattern).split("\n").filter((l) => l !== "");

describe("every git effect of the phase against a real repository (the commands, not stand-ins)", () => {
  // A directory name with a blank, quotes, a dollar sign and a backtick: every path and branch goes through q().
  for (const name of ["plain", "it's a \"dir\" with $HOME and `cmd`"]) {
    test(`cleanup committed, artifacts committed, feature branch created, worktrees and slice branches removed, the caller untouched (${name})`, () => {
      const box = gitSandbox("sdlc-finalize-e2e-");
      try {
        const r = realRepo(box, name);
        const { result } = driveReal(r, ARTIFACTS());
        assert.equal(result.status, "completed", result.message);
        assert.equal(result.cleanup, "committed");
        assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING]);
        assert.equal(r.git("log", "--format=%s", "sdlc/context-flag"), "sdlc(context-flag): overview, design and plan\nsdlc(context-flag): cleanup\nbeta\nalpha\nlaunch");
        assert.equal(r.git("show", "sdlc/context-flag:src/alpha.ts"), "export const a = 1;");
        assert.equal(r.git("show", "sdlc/context-flag:docs/sdlc/context-flag/overview.md"), OVERVIEW.text.trimEnd());
        assert.equal(r.git("branch", "--list", "pi-extensible-workflows/*"), "");
        assert.equal(existsSync(r.wt("alpha")) || existsSync(r.wt("beta")), false);
        assert.equal(r.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
        assert.equal(r.git("rev-parse", "HEAD"), r.launch);
        assert.equal(r.git("symbolic-ref", "HEAD"), "refs/heads/main");
        assert.equal(r.git("status", "--porcelain"), "");
      } finally {
        box.remove();
      }
    });
  }

  test("a discarded cleanup (a path outside the scope): the last slice is reset and cleaned, the branch is the accepted work", () => {
    const box = gitSandbox("sdlc-finalize-discard-");
    try {
      const r = realRepo(box, "discard");
      let gone: boolean | null = null;
      const { result } = driveReal(r, defaultConfig(), {
        agent: (cwd) => {
          writeFileSync(join(cwd, "src/alpha.ts"), "export const a = 1;\n");
          writeFileSync(join(cwd, "notes.txt"), "stray\n");
        },
        after: (e) => {
          if (e.kind === "shell" && e.label === "cleanup-reset:-:0") {
            gone = !existsSync(join(r.wt("beta"), "notes.txt")) && readFileSync(join(r.wt("beta"), "src/alpha.ts"), "utf8").includes("debug");
          }
        },
      });
      assert.equal(result.status, "completed", result.message);
      assert.equal(result.cleanup, "discarded");
      assert.equal(gone, true, "the stray file is gone and the tree is the accepted one after the reset");
      assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: notes.txt");
      assert.equal(r.git("rev-parse", "sdlc/context-flag"), r.beta);
      assert.equal(r.git("log", "--format=%s", "sdlc/context-flag"), "beta\nalpha\nlaunch");
      assert.equal(r.git("ls-tree", "-r", "--name-only", "sdlc/context-flag").includes("notes.txt"), false);
      assert.equal(r.git("show", "sdlc/context-flag:src/alpha.ts"), "export const a = 1;\nconsole.log('debug');");
    } finally {
      box.remove();
    }
  });

  test("a dirty caller: the feature branch exists, both worktrees and both slice branches stay, the owner's file is untouched", () => {
    const box = gitSandbox("sdlc-finalize-dirty-");
    try {
      const r = realRepo(box, "dirty");
      writeFileSync(join(r.repo, "mine.txt"), "the owner's note\n");
      const { result, trace } = (() => {
        const d = driveReal(r, defaultConfig());
        return { result: d.result, trace: d.effects.map(tag) };
      })();
      assert.equal(result.status, "failed");
      assert.equal(result.message.split("\n")[0], "the caller's checkout changed during the run: uncommitted changes: mine.txt; every worktree is kept");
      assert.equal(trace.some((t) => t.startsWith("shell remove")), false);
      assert.equal(r.git("rev-parse", "sdlc/context-flag"), r.git("rev-parse", branchOf("beta")));
      assert.deepEqual(branches(r, "pi-extensible-workflows/*").sort(), [branchOf("alpha"), branchOf("beta")]);
      assert.equal(existsSync(r.wt("alpha")) && existsSync(r.wt("beta")), true);
      assert.equal(readFileSync(join(r.repo, "mine.txt"), "utf8"), "the owner's note\n");
      assert.equal(r.git("symbolic-ref", "HEAD"), "refs/heads/main");
      assert.deepEqual(result.worktrees, [
        { name: "slice-alpha", path: r.wt("alpha"), branch: branchOf("alpha") },
        { name: "slice-beta", path: r.wt("beta"), branch: branchOf("beta") },
      ]);
    } finally {
      box.remove();
    }
  });

  test("a feature branch of a git with branch.autoSetupMerge=always does not track the slice branch that is deleted (F6)", () => {
    const box = gitSandbox("sdlc-finalize-track-");
    try {
      const r = realRepo(box, "track");
      r.git("config", "branch.autoSetupMerge", "always");
      const { result } = driveReal(r, defaultConfig());
      assert.equal(result.status, "completed", result.message);
      const set = box.sh("git config --get-regexp '^branch\\.sdlc/context-flag\\.'", r.repo);
      assert.equal(set.stdout, "", "no upstream settings on the delivered branch");
    } finally {
      box.remove();
    }
  });

  // The stored path of slice beta is not beta's worktree: whatever lives there must stay (M1.14 review F1).
  const WRONG: [string, (r: RealRepo) => string][] = [
    ["a foreign linked worktree with uncommitted work", (r) => {
      const mine = join(r.top, "mine");
      r.git("worktree", "add", "-q", "-b", "mine", mine, r.launch);
      writeFileSync(join(mine, "work.txt"), "uncommitted work\n");
      return mine;
    }],
    ["a path that does not exist", (r) => join(r.top, "nowhere")],
    ["a directory inside the caller's checkout (ignored by git)", (r) => {
      const plain = join(r.repo, "node_modules", "plain");
      mkdirSync(plain, { recursive: true });
      writeFileSync(join(plain, "work.txt"), "uncommitted work\n");
      return plain;
    }],
  ];
  for (const [name, make] of WRONG) {
    test(`a wrong path in the state (${name}): that removal is refused and nothing there is removed; the others still run`, () => {
      const box = gitSandbox("sdlc-finalize-wrong-");
      try {
        const r = realRepo(box, "wrong");
        const wrong = make(r);
        const worktrees = (r.facts.worktrees ?? []).map((w) => (w.id === "beta" ? { ...w, path: wrong } : w));
        const { result } = driveReal(r, defaultConfig(), { facts: { worktrees } });
        assert.equal(result.status, "failed");
        const line = result.message.split("\n")[0];
        assert.equal(line, `removing the worktree of slice beta failed: git exited 1: the worktree ${wrong} is not on ${branchOf("beta")}: nothing was removed`);
        if (existsSync(wrong)) assert.equal(readFileSync(join(wrong, "work.txt"), "utf8") !== "", true);
        assert.equal(r.git("worktree", "list", "--porcelain").includes(`worktree ${r.wt("beta")}\n`), true, "beta's own worktree stays");
        assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [branchOf("beta")], "alpha's branch went, beta's stays");
        assert.equal(existsSync(r.wt("alpha")), false);
        assert.equal(existsSync(r.wt("beta")), true);
        assert.deepEqual(result.worktrees, [{ name: "slice-beta", path: wrong, branch: branchOf("beta") }]);
        if (name.startsWith("a foreign")) {
          assert.equal(readFileSync(join(wrong, "work.txt"), "utf8"), "uncommitted work\n");
          assert.equal(branches(r, "mine").length, 1);
        }
      } finally {
        box.remove();
      }
    });
  }

  test("the removal command refuses a worktree that is detached or on another branch, and removes the right one", () => {
    const box = gitSandbox("sdlc-finalize-guard-");
    try {
      const r = realRepo(box, "guard");
      const cmd = REMOVE(r.wt("beta"), branchOf("beta")).cmd;
      const inB = box.git(r.wt("beta"));
      inB("switch", "-q", "-c", "other");
      const switched = box.sh(cmd, r.repo);
      assert.equal(switched.status, 1);
      assert.equal(existsSync(r.wt("beta")), true);
      inB("switch", "-q", "--detach");
      assert.equal(box.sh(cmd, r.repo).status, 1);
      assert.equal(existsSync(r.wt("beta")), true);
      inB("switch", "-q", branchOf("beta"));
      const done = box.sh(cmd, r.repo);
      assert.equal(done.status, 0, done.stderr);
      assert.equal(existsSync(r.wt("beta")), false);
      assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [branchOf("alpha"), branchOf("beta")], "the worktree's removal leaves the branch to its own effect");
      const dropped = box.sh(DELETE_BRANCH(branchOf("beta")).cmd, r.repo);
      assert.equal(dropped.status, 0, dropped.stderr);
      assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [branchOf("alpha")]);
      assert.deepEqual(branches(r, "other"), ["other"]);
    } finally {
      box.remove();
    }
  });
});

describe("the real slices phase into finalize", () => {
  test("the slices' last commit hands over: phase finalize follows the commit id, and the run completes", () => {
    const facts: Partial<RunFacts> = { ...accepted(), slices: [], warnings: [], evidence: [] };
    const m = createMachine({ design: { ...stubSlices(facts), next: "slices" }, slices: phaseSlices, finalize: phaseFinalize });
    const cfg = defaultConfig();
    const effects: Effect[] = [];
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      assert.ok(effects.length < 200);
      const e = adv.effect;
      effects.push(e);
      adv = m.advance(adv.state, sliceAnswer(e, turns), cfg);
    }
    const trace = effects.map(tag);
    const from = trace.indexOf("shell commit-id:beta:0 @slice-beta");
    assert.deepEqual(trace.slice(from + 1, from + 3), ["phase finalize", "agent cleanup:-:0 @slice-beta"]);
    assert.equal(adv.result.status, "completed", adv.result.message);
    assert.equal(adv.result.featureBranch, "sdlc/context-flag");
    assert.equal(shellOf(effects, "cleanup-head:-:0").cmd, HEAD_READ(shaOf("beta")).cmd);
    assert.deepEqual(adv.result.slices.map((s) => s.id), ["alpha", "beta"]);
  });
});

describe("every real phase, from the launch HEAD to the result (PHASES)", () => {
  const fullRun = (script: Script = {}) => {
    const cfg = cfgWith((c) => { c.artifacts.archiveDir = "/archive"; });
    const m = createMachine(PHASES);
    const effects: Effect[] = [];
    const turns = new Map<string, number>();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      assert.ok(effects.length < 300);
      const e = adv.effect;
      effects.push(e);
      const key = e.kind === "checkpoint" ? `checkpoint ${e.name}` : keyOf(e);
      adv = m.advance(adv.state, Object.hasOwn(script, key) ? script[key] : fullAnswer(e, turns), cfg);
    }
    return { effects, trace: effects.map(tag), result: adv.result };
  };

  test("design, plan, slices and finalize: completed, the launch dir and the overview from the launch write, the display warning kept", () => {
    const { result, trace } = fullRun();
    assert.equal(result.status, "completed", result.message);
    assert.equal(result.launchDir, "/agent/pi-sdlc/launch/n-1/");
    assert.equal(result.overview, "/agent/pi-sdlc/launch/n-1/overview.md");
    assert.ok(result.warnings.includes("no display"), JSON.stringify(result.warnings));
    assert.equal(result.archive, ARCHIVE_DIR);
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.deepEqual(trace.slice(-2), ["usage", "writeFiles archive @-"]);
    assert.equal(trace.filter((t) => t === "usage").length, 1);
  });

  test("a run that fails before the launch write reports launchDir null (and no overview)", () => {
    const { result } = fullRun({ "brief:-:0": err("AGENT_FAILED", "x") });
    assert.equal(result.status, "failed");
    assert.equal(result.launchDir, null);
    assert.equal(result.overview, null);
  });
});

describe("determinism and plain data", () => {
  test("the same results give the same effects and result, on a state copied through JSON at every step", () => {
    for (const [, script, cfg] of MATRIX) {
      const plain = drive(script, { cfg });
      const copied = drive(script, { cfg, copy: true });
      assert.deepEqual(copied.effects, plain.effects);
      assert.deepEqual(copied.result, plain.result);
    }
  });

  test("on frozen inputs: the phase changes nothing it is given", () => {
    const cfg = deepFreeze(ARTIFACTS());
    const first = drive({}, { cfg, facts: deepFreeze(structuredClone(accepted())) });
    const second = drive({}, { cfg: ARTIFACTS() });
    assert.deepEqual(first.effects, second.effects);
    assert.deepEqual(first.result, second.result);
  });

  test("every state of a run is plain data", () => {
    const cfg = ARCHIVE();
    const m = machineFor();
    let adv: Advance = m.start(INPUT, cfg);
    while (adv.effect !== null) {
      assert.deepEqual(JSON.parse(JSON.stringify(adv.state)), adv.state);
      adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(adv.state)), adv.state);
  });

  test("an ended run is sealed: advancing it again gives the same result and no effect", () => {
    const { last, result } = drive({}, { cfg: ARCHIVE() });
    const again = machineFor().advance(last.state, ok(null), ARCHIVE());
    assert.equal(again.effect, null);
    assert.deepEqual(again.result, result);
  });
});

describe("a malformed sub-state fails the run instead of throwing (the state is plain data an adapter may copy)", () => {
  const cfg = defaultConfig();
  const m = machineFor();
  const facts: RunFacts = { ...initialFacts(INPUT), ...accepted() } as RunFacts;
  const FIN = { cleanup: null, tip: shaOf("beta"), mismatch: null, featureBranch: null, removed: [], problems: [], usage: null };
  const end = (sub: unknown, r: EffectResult = shell(0)): SdlcResult => {
    let adv: Advance = m.advance({ phase: "finalize", run: facts, sub } as RunState, r, cfg);
    let n = 0;
    while (adv.effect !== null) {
      assert.ok(n++ < 50);
      adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
    }
    return adv.result;
  };
  const bad: [string, unknown][] = [
    ["an unknown step", { step: "bogus", fin: FIN }],
    ["null", null],
    ["a string", "caller"],
    ["no step", { fin: FIN }],
    ["no facts", { step: "caller" }],
    ["a tip that is no string", { step: "caller", fin: { ...FIN, tip: 3 } }],
    ["a tip that is no commit id (a revision expression)", { step: "caller", fin: { ...FIN, tip: "HEAD~5" } }],
    ["a tip that is a branch name", { step: "caller", fin: { ...FIN, tip: "main" } }],
    ["an unknown cleanup outcome", { step: "caller", fin: { ...FIN, cleanup: "maybe" } }],
    ["removed that is no list of strings", { step: "caller", fin: { ...FIN, removed: [1] } }],
    ["problems that is no list", { step: "caller", fin: { ...FIN, problems: "x" } }],
    ["a mismatch that is no string", { step: "caller", fin: { ...FIN, mismatch: 1 } }],
    ["a usage read of the wrong shape", { step: "caller", fin: { ...FIN, usage: { usage: 1 } } }],
    ["a stored usage report with a negative agent count", { step: "caller", fin: { ...FIN, usage: { usage: { ...USAGE, total: { ...USAGE.total, agents: -1 } }, usageError: null } } }],
    ["a stored usage report with an extra key", { step: "caller", fin: { ...FIN, usage: { usage: { ...USAGE, extra: 1 }, usageError: null } } }],
    ["a stored usage report that is an empty object", { step: "caller", fin: { ...FIN, usage: { usage: {}, usageError: null } } }],
    ["a negative index", { step: "cleanup_check", fin: FIN, index: -1 }],
    ["a fractional index", { step: "remove", fin: FIN, index: 0.5 }],
    ["an index that is no number", { step: "ancestry", fin: FIN, index: "0" }],
    ["a reset without its reason", { step: "cleanup_reset", fin: FIN }],
    ["a checkout read without its failure field", { step: "cleanup_head", fin: FIN }],
    ["an inherited key as the step", { step: "toString", fin: FIN }],
  ];
  for (const [name, sub] of bad) {
    test(name, () => {
      const result = end(sub);
      assert.equal(result.status, "failed");
      assert.equal(result.message, "finalize phase: unknown sub-state");
    });
  }

  test("an index past the plan fails with the missing fact", () => {
    const result = end({ step: "cleanup_check", fin: FIN, index: 5 });
    assert.equal(result.message, "finalize phase: the state has no slice #6");
  });

  test("a state whose facts lost the opened plan fails with the missing fact", () => {
    let adv: Advance = m.advance({ phase: "finalize", run: { ...facts, plan: null }, sub: { step: "caller", fin: FIN } } as RunState, shell(0, `${HEAD}\n`), cfg);
    while (adv.effect !== null) adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
    assert.equal(adv.result.message, "finalize phase: the state has no opened plan");
  });

  test("a state whose accepted slices are gone fails with the missing fact", () => {
    let adv: Advance = m.advance({ phase: "finalize", run: { ...facts, slices: [] }, sub: { step: "caller", fin: FIN } } as RunState, shell(0, `${HEAD}\n`), cfg);
    while (adv.effect !== null) adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
    assert.equal(adv.result.message, "finalize phase: the state has no accepted slices");
  });
});

// --- helpers for the real-repository and the integration tests ---

function deepFreeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

const fileDiff = (path: string, lines: number): string =>
  [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`),
  ].join("\n") + "\n";

/** The slices phase's answers (one passing attempt per slice), then finalize's happy ones. */
function sliceAnswer(e: Effect, turns: Map<string, number>): EffectResult {
  if (e.kind === "agent" && e.step === "implement") {
    const n = (turns.get(e.label) ?? 0) + 1;
    turns.set(e.label, n);
    return ok({ claimedPassed: false, summary: n === 1 ? "wrote the tests" : "implemented" });
  }
  if (e.kind === "agent" && e.step !== "cleanup") return ok({ verdict: "pass", findings: [] });
  if (e.kind === "evidence") return ok(null);
  if (e.kind === "shell") {
    const [kind, id] = e.label.split(":");
    switch (kind) {
      case "red-check": return shell(1, "FAIL\n");
      case "head": {
        const base = /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "?";
        return shell(0, headOut(`refs/heads/${branchOf(id)}`, base));
      }
      case "status": return shell(0, porcelain(`?? src/${id}.ts`, `?? test/${id}.test.ts`));
      case "check":
      case "suite": return shell(0, "ok\n");
      case "diff": return shell(0, fileDiff(`src/${id}.ts`, 3) + fileDiff(`test/${id}.test.ts`, 3));
      case "commit-id": return shell(0, `${shaOf(id)}\n`);
      case "merge":
      case "commit": return shell(0);
      default: return happyAnswer(e);
    }
  }
  return happyAnswer(e);
}

/** Every phase's answers for the full run: the design phase, the plan phase, then the slices and finalize. */
function fullAnswer(e: Effect, turns: Map<string, number>): EffectResult {
  switch (e.kind) {
    case "checkpoint": return ok({ approved: true, viewWarning: "no display" });
    case "openWorktree": return ok({ path: `/runs/r1/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
    case "writeFiles":
      if (e.target === "launch") return ok({ dir: "/agent/pi-sdlc/launch/n-1/", files: ["/agent/pi-sdlc/launch/n-1/overview.md"] });
      return happyAnswer(e);
    case "agent":
      switch (e.step) {
        case "recon": return ok("The repo has a command parser.");
        case "design": return ok(structuredClone(DESIGN));
        case "brief": return ok({ overview: OVERVIEW.text });
        case "plan": return ok(structuredClone(PLAN));
        case "plan_review": return ok({ verdict: "pass", findings: [] });
        default: return sliceAnswer(e, turns);
      }
    case "shell":
      if (e.label === "launch-head" || e.label.startsWith("slice-head:")) return shell(0, `${HEAD}\n`);
      if (e.label.startsWith("baseline:")) return shell(0, "ok\n");
      return sliceAnswer(e, turns);
    default: return sliceAnswer(e, turns);
  }
}

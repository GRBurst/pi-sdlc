// The finalize phase (spec §9 cleanup, artifacts and finalize (1)–(6), §11, §14.3, §15; plan M1.14). The machine is
// scripted as in machine-slice.test.ts: a responder answers every effect in the shapes the adapter will give (spec
// §14.3) and the tests read the effect sequence and the result. A stand-in phase hands over a run whose slices are all
// accepted; two integration tests run the real slices phase, and every real phase, into finalize; one runs every git
// effect of the phase against a real repository. The expected traces, commands and texts are written by hand; the
// command wrappers of commands.ts (tested on their own) and cleanupPrompt serve only as wiring oracles.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkCmd, gitCmd, q, readCmd, userCheckCmd, GIT_TIMEOUT_MS } from "../src/core/commands.ts";
import type { ShellOutput } from "../src/core/commands.ts";
import { CLEAN as GATE_CLEAN } from "../src/core/merge-queue.ts";
import { MAX_TIMER_MS } from "../src/core/config.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { PHASES, createMachine } from "../src/core/machine.ts";
import { PEW_BRANCH_ROOT, phaseFinalize } from "../src/core/phase-finalize.ts";
import { phaseSlices } from "../src/core/phase-slices.ts";
import { phaseAdjust } from "../src/core/phase-adjust.ts";
import { ledgerJson, ledgerMarkdown } from "../src/core/ledger.ts";
import { renderReport, reportFacts } from "../src/core/report.ts";
import { cleanupPrompt } from "../src/core/prompts.ts";
import { finish, handOver, initialFacts } from "../src/core/state.ts";
import type { Advance, Phase, RunFacts, RunState, SliceWorktree } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Design, Effect, EffectResult, LedgerEntry, LedgerEvent, LedgerSource, Question, RunInput, Ruling, SdlcResult, Slice, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import { overviewOf } from "./support/overview-fixture.ts";
import { staged } from "./support/sim.ts";
import { USAGE } from "./support/usage-fixture.ts";

const INPUT: RunInput = { task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED = "fedcba9876543210fedcba9876543210fedcba98";
const CLEAN = "c1ea".repeat(10);
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  requirements: [{ id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" }, { id: "AC-2", kind: "ac", text: "a missing file is an error" }],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
  tier: "low",
  tierRationale: "The task names no tier.",
};
const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1";
const OVERVIEW = { path: `${LAUNCH_DIR}/overview.md`, text: overviewOf({ title: "# A --context flag", opening: "Start a run from notes: ünïcode ✓." }) };
const ARCHIVE_DIR = "/archive/context-flag-r1/";
const DISPLAY_WARNING = "C1: the overview could not be shown: no display";
const SIZE_WARNING = "slice beta: 9 files > maxFiles 8";

const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, covers: ["AC-1", "AC-2"], ...over,
});
const ALPHA = slice("alpha");
const BETA = slice("beta", { dependsOn: ["alpha"] }); // the plans here mean a serial run, and say so
const GAMMA = slice("gamma", { dependsOn: ["beta"] });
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
  slices: plan.slices.map((s) => ({ id: s.id, commit: shaOf(s.id), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [] })),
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
  /** The call's input (the default `INPUT`, plus `finalCheck` in the final check's tests). */
  input?: RunInput;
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
  let adv: Advance = m.start(o.input ?? INPUT, cfg);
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
/** A commit on `tip`, of `branch`: not made again when it is there, before git's own commit and after one that failed. */
const COMMIT = (message: string, branch: string, tip: string): string =>
  `made() { [ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branch}' ] && ` +
    `[ "$(git for-each-ref --format='%(parent) %(tree)' 'refs/heads/${branch}')" = '${tip} '"$(git write-tree 2>/dev/null)" ]; }; ` +
    `made || git -c commit.gpgsign=false commit -q -m '${message}' || { s=$?; made || exit $s; }`;
const CLEANUP_COMMIT = checkCmd(COMMIT("sdlc(context-flag): cleanup", branchOf("beta"), shaOf("beta")), CHECK_MS);
const RESET = (branch: string, base: string) => gitCmd(
  `[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${branch}' ] || { echo 'the checkout is not on ${branch}: nothing was reset' >&2; exit 1; }; ` +
    `git reset -q --hard '${base}' && git clean -fdq`,
);
const ART = (dir: string) => [`${dir}/context-flag/overview.md`, `${dir}/context-flag/design.md`, `${dir}/context-flag/plan.md`];
const ARTIFACTS_COMMIT = (dir = "docs/sdlc", paths = ART(dir), what = "overview, design and plan") => checkCmd(
  `git add -- ${paths.map((p) => `'${p}'`).join(" ")} && { ${COMMIT(`sdlc(context-flag): ${what}`, branchOf("beta"), CLEAN)}; }`,
  CHECK_MS,
);
const CALLER = readCmd("git rev-parse HEAD && git status --porcelain -z --untracked-files=normal");
/** Slice `id`'s accepted commit and its branch, each an ancestor of `into`; the first that is not is printed, with git's code. */
const ANCESTRY = (id: string, into: string) => gitCmd(
  `for r in '${shaOf(id)}' '${branchOf(id)}'; do git merge-base --is-ancestor "$r" '${into}'; s=$?; ` +
    `[ $s -ne 1 ] || printf '%s\\n' "$r"; [ $s -eq 0 ] || exit $s; done`,
);
/** That shell's answer when `ref` is no ancestor. */
const lacks = (ref: string): EffectResult => shell(1, `${ref}\n`);
/** The feature branch from `last`, once `tip`, the commit with the accepted work, is an ancestor of it; else `tip` is printed. One
 * that is there already must be at the commit of `last`. */
const BRANCH = (name: string, last: string, tip = CLEAN) => gitCmd(
  `git merge-base --is-ancestor '${tip}' '${last}' || { s=$?; [ $s -ne 1 ] || printf '%s\\n' '${tip}'; exit $s; }; git branch --no-track '${name}' '${last}'` +
    ` || { s=$?; a=$(git rev-parse -q --verify 'refs/heads/${name}^{commit}') && [ "$a" = "$(git rev-parse -q --verify '${last}^{commit}')" ] || exit $s; }`,
);
/** The worktree's removal behind its guard: the path must be the worktree of the branch (M1.14 review F1), or what a cut removal
 * leaves of it. The branch is deleted by an effect of its own, only after this one succeeded (M2.11, M1.14 review F11). */
const REMOVE = (path: string, branch: string) => gitCmd([
  `p='${path}'`, `b='refs/heads/${branch}'`, `no() { echo 'the worktree ${path} is not on ${branch}: nothing was removed' >&2; exit 1; }`,
  '[ "$(git -C "$p" symbolic-ref -q HEAD 2>/dev/null)" = "$b" ] || { r="$(cd "${p%/*}" 2>/dev/null && pwd -P)/${p##*/}"', "l=$(git worktree list --porcelain) || exit $?",
  "e=$(printf '%s\\n\\n' \"$l\" | while IFS= read -r x; do [ \"$x\" != \"worktree $r\" ] || while IFS= read -r x && [ -n \"$x\" ]; do printf '%s;' \"$x\"; done; done)",
  'case $e in *";branch $b;locked"*) ;; *";branch $b;"*) { [ -d "$p" ] || [ ! -e "$p" ]', '} && [ ! -L "$p" ] && [ ! -e "$p/.git" ] && ! git rev-parse --resolve-git-dir "$p" >/dev/null 2>&1 || no', 'rm -rf "$p";;' +
    ` '' | 'HEAD 000000000000'*';detached;'*) [ ! -e "$p" ] && [ ! -L "$p" ] && [ -z "$(git for-each-ref --format='%(worktreepath)' "$b")" ] || no`,
  '[ -n "$e" ] || exit 0;; *) no;; esac', "}", `git worktree remove --force '${path}'`,
].join("; "));
const DELETE_BRANCH = (branch: string) => gitCmd(`git branch -D '${branch}' || { s=$?; [ -z "$(git for-each-ref 'refs/heads/${branch}' 2>&1)" ] || exit $s; }`);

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
/** A run that fails before the feature branch is made keeps its accepted slices on the partial branch, before the usage (A9). */
const PARTIAL = "shell partial:beta:0 @-";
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
    { id: "alpha", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3, checks: [] },
    { id: "beta", attempts: 1, finalModel: "local/fast:high", audited: false, implLines: 3, checks: [] },
  ],
  worktrees: [],
  findings: [],
  warnings: [DISPLAY_WARNING, SIZE_WARNING],
  cleanup: "committed",
  usage: USAGE,
  usageError: null,
  evidence: ["design", "overview", "plan", "review:final_review:alpha:0"],
  archive: null,
  overview: OVERVIEW.path,
  launchDir: LAUNCH_DIR,
  message: "Feature branch sdlc/context-flag: 2 slices accepted, cleanup committed.",
  ledger: null,
  proposal: null,
  shifts: { questions: 0, blocking: 0, consults: 0, s1: 0, s2: 0, s3: 0, owner: 0, adjustment: null, backlog: 0 },
};

describe("the phase", () => {
  test("the default machine has the finalize phase after the slices phase (and the adjust phase between them, M6.22), and it is the last phase", () => {
    assert.equal(PHASES.finalize, phaseFinalize);
    assert.deepEqual([phaseSlices.next, PHASES.adjust?.next], ["adjust", "finalize"]);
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
    assert.deepEqual(trace, [PARTIAL, "usage"]);
  });

  test("started before every slice was accepted it fails the run", () => {
    const one = accepted().slices?.slice(0, 1);
    const { result, trace } = drive({}, { facts: { slices: one } });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "finalize phase: started before every slice of the plan was accepted");
    assert.deepEqual(trace, ["shell partial:alpha:0 @-", "usage"]);
  });

  test("a slice accepted twice, or one the plan does not name: not the plan's slices, whether or not one is missing", () => {
    const [alpha, beta] = accepted().slices ?? [];
    const ghost = { ...alpha, id: "ghost" };
    for (const slices of [[alpha, alpha], [ghost, beta], [alpha, beta, alpha], [ghost, alpha, beta]]) {
      const { result, trace } = drive({}, { facts: { slices } });
      assert.equal(result.message, "finalize phase: started before every slice of the plan was accepted", slices.map((s) => s.id).join());
      assert.deepEqual(trace, [`shell partial:${slices.at(-1)?.id}:0 @-`, "usage"]);
    }
  });

  test("a phase effect that fails fails the run, naming it; every worktree is kept and no branch is created", () => {
    const { result, trace } = drive({ "phase finalize": err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "phase finalize: CANCELLED: stopped");
    assert.deepEqual(trace, ["phase finalize", PARTIAL, "usage"]);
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
    const { cmd, bare, timeoutMs } = shellOf(effects, "ancestry:beta:0");
    assert.deepEqual({ cmd, bare, timeoutMs }, ANCESTRY("beta", branchOf("gamma")));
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
      schema: null, worktree: "slice-beta", session: null, retries: 0, guides: ["typescript"],
    });
    assert.equal(effects.filter((e) => e.kind === "agent").length, 1);
  });

  describe("its guides: the languages of the plan's files and tests, by the slice rule (spec §6, L3)", () => {
    const planOf = (...paths: [string[], string[]][]): TddPlan => ({
      slices: paths.map(([files, tests], i) => slice(`s${i + 1}`, { files, tests })), suiteCheck: null,
    });
    const guidesOf = (o: Options): string[] => {
      const agent = drive({}, o).effects.find((e) => e.kind === "agent");
      return agent?.kind === "agent" ? agent.guides : ["no agent"];
    };
    const MIXED = planOf([["src/a.rs"], ["tests/a.rs"]], [["nix/pkgs.nix"], ["nix/check.nix"]]);

    test("the union over every slice, in config order: not the last slice's, not the run's", () => {
      assert.deepEqual(guidesOf({ plan: MIXED, facts: { languages: ["typescript"] } }), ["rust", "nix"]);
      assert.deepEqual(guidesOf({ plan: MIXED, facts: { languages: [] } }), ["rust", "nix"]);
      assert.deepEqual(guidesOf({ plan: planOf([["a.nix"], ["t.nix"]], [["b.rs"], ["t.rs"]]) }), ["rust", "nix"], "config order");
    });

    test("a test file counts as well as a source file", () => {
      assert.deepEqual(guidesOf({ plan: planOf([["README.md"], ["tests/a.rs"]]), facts: { languages: [] } }), ["rust"]);
    });

    test("a source file counts as well as a test file: the files of a slice are not the tests' shadow", () => {
      assert.deepEqual(guidesOf({ plan: planOf([["src/a.rs"], ["tests/a.ts"]]), facts: { languages: [] } }), ["rust", "typescript"]);
      assert.deepEqual(guidesOf({ plan: planOf([["src/a.rs"], ["README.md"]]), facts: { languages: [] } }), ["rust"]);
    });

    test("a plan whose files give no language gives none: the run's languages are not a fallback", () => {
      assert.deepEqual(guidesOf({ plan: planOf([["Cargo.toml"], ["tsconfig.json"]]), facts: { languages: ["rust"] } }), []);
      assert.deepEqual(guidesOf({ plan: planOf([["README.md"], ["tests/x.txt"]]), facts: { languages: ["rust", "nix"] } }), []);
    });

    test("a manifest name is no language of a slice (the extension rule only)", () => {
      assert.deepEqual(guidesOf({ plan: planOf([["Cargo.toml", "src/b.ts"], ["t/b.ts"]]) }), ["typescript"]);
      assert.deepEqual(guidesOf({ plan: planOf([["flake.nix"], ["tests.nix"]]) }), ["nix"]);
      assert.deepEqual(guidesOf({ plan: planOf([["Cargo.toml"], ["tsconfig.json"]]) }), []);
    });

    test("the cleanup step's guides only, at most languages.max", () => {
      const noNix = cfgWith((c) => { c.languages.guides[1].steps = ["design", "implement"]; });
      assert.deepEqual(guidesOf({ plan: MIXED, cfg: noNix }), ["rust"]);
      const one = cfgWith((c) => { c.languages.max = 1; });
      assert.deepEqual(guidesOf({ plan: MIXED, cfg: one }), ["rust"]);
      const none = cfgWith((c) => { c.languages.max = 0; });
      assert.deepEqual(guidesOf({ plan: MIXED, cfg: none }), []);
    });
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
    assert.deepEqual(trace.slice(-3), ["agent cleanup:-:0 @slice-beta", PARTIAL, "usage"]);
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
      const { cmd, bare, timeoutMs } = shellOf(effects, "cleanup-reset:-:0");
      assert.deepEqual({ cmd, bare, timeoutMs }, RESET(branchOf("beta"), shaOf("beta")));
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
      assert.deepEqual(trace, ["phase finalize", "agent cleanup:-:0 @slice-beta", PARTIAL, "usage"]);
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
    const { cmd, bare, timeoutMs } = shellOf(effects, "cleanup-fold:-:0");
    assert.deepEqual({ cmd, bare, timeoutMs }, FOLD(shaOf("beta")));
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
      assert.deepEqual(trace.slice(-3), ["shell cleanup-head:-:0 @slice-beta", PARTIAL, "usage"]);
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
    assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: \"notes/debug.txt\", \"zz.log\"");
    assert.equal(trace.some((t) => t.includes("cleanup-check")), false);
    assert.equal(trace[trace.indexOf("shell cleanup-status:-:0 @slice-beta") + 1], "shell cleanup-reset:-:0 @slice-beta");
  });

  test("a rename counts both paths: a file renamed from outside the scope discards the cleanup", () => {
    const { result } = drive({ "cleanup-status:-:0": shell(0, porcelain("R  src/alpha.ts", "lib/old.ts")) });
    assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: \"lib/old.ts\"");
  });

  test("v0.2.2 review L2: a stray path with a newline, line separator, C1 or bidi character is named as quotePath writes it", () => {
    const evil = "notes/a\u2028- forged\u0085\u202e\nb.txt";
    const { result } = drive({ "cleanup-status:-:0": shell(0, porcelain(`?? ${evil}`, "?? zz.log")) });
    assert.equal(result.warnings.at(-1), 'cleanup discarded: paths outside the scope: "notes/a\\u2028- forged\\u0085\\u202e\\nb.txt", "zz.log"');
    const staged = drive({ "cleanup-staged:-:0": shell(0, zPaths("src/alpha.ts", evil)) }).result;
    assert.equal(staged.warnings.at(-1), 'cleanup discarded: staged paths outside the scope: "notes/a\\u2028- forged\\u0085\\u202e\\nb.txt"');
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
    assert.equal(result.warnings.at(-1), "cleanup discarded: staged paths outside the scope: \"coverage/out.json\"");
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
    assert.deepEqual(trace.slice(-3), ["shell cleanup-reset:-:0 @slice-beta", PARTIAL, "usage"]);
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
  "## Requirements",
  "",
  "- AC-1 (ac): --context a.md b.md copies both",
  "- AC-2 (ac): a missing file is an error",
  "",
  "## Assumptions",
  "",
  "None stated.",
  "",
  "## Alternatives",
  "",
  "None.",
  "",
  "## Risk signals",
  "",
  "None.",
  "",
  "## Tier",
  "",
  "standard (proposed low): The task names no tier.",
  "",
].join("\n");

const PLAN_MD = [
  "# Plan",
  "",
  "Suite check: `npm test`",
  "",
  "## Slice alpha",
  "",
  "- goal: Do alpha",
  "- files: `src/alpha.ts`",
  "- tests: `test/alpha.test.ts`",
  "- check: `node --test test/alpha.test.ts`",
  "- estimated implementation lines: 40",
  "- covers: AC-1, AC-2",
  "",
  "## Slice beta",
  "",
  "- goal: Do beta",
  "- depends on: alpha",
  "- files: `src/beta.ts`",
  "- tests: `test/beta.test.ts`",
  "- check: `node --test test/beta.test.ts`",
  "- estimated implementation lines: 40",
  "- covers: AC-1, AC-2",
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

  test("design.md: the design, its requirements as `<id> (<kind>): <text>` and the effective tier with the proposed one", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/design.md"], DESIGN_MD);
  });

  test("design.md: a multi-line requirement is a fenced block indented under its bullet, whitespace kept (M6.20b)", () => {
    const design = { ...DESIGN, requirements: [{ id: "AC-1", kind: "ac" as const, text: "one\n  - indented  two\n\n```\nx" }] };
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), facts: { design } }).effects, "worktree");
    const lines = (w.files["docs/sdlc/context-flag/design.md"] as string).split("\n");
    const at = lines.indexOf("- AC-1 (ac):");
    assert.ok(at > 0);
    assert.deepEqual(lines.slice(at + 1, at + 8), ["  ````", "  one", "    - indented  two", "", "  ```", "  x", "  ````"]);
  });

  test("plan.md: the suite check and every slice with its files, tests and check", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/plan.md"], PLAN_MD);
  });

  test("plan.md names a mechanical slice, one that starts at the cloud rung, and no suite check", () => {
    const plan: TddPlan = { slices: [slice("alpha", { mechanical: true, startAtCloud: true })], suiteCheck: null };
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), plan, tier: "critical" }).effects, "worktree");
    assert.equal(w.files["docs/sdlc/context-flag/plan.md"], [
      "# Plan", "", "Suite check: none", "", "## Slice alpha", "", "- goal: Do alpha", "- files: `src/alpha.ts`", "- tests: `test/alpha.test.ts`",
      "- check: `node --test test/alpha.test.ts`", "- estimated implementation lines: 40", "- covers: AC-1, AC-2", "- mechanical: yes", "- starts at the cloud rung: yes", "",
    ].join("\n"));
  });

  test("plan.md names the slices a slice depends on, as the plan lists them; no line without any", () => {
    const plan: TddPlan = {
      slices: [slice("alpha", { dependsOn: [] }), slice("beta", { dependsOn: ["alpha"] }), slice("gamma", { dependsOn: ["beta", "alpha"] })],
      suiteCheck: null,
    };
    const text = writeOf(drive({}, { cfg: ARTIFACTS(), plan }).effects, "worktree").files["docs/sdlc/context-flag/plan.md"] as string;
    assert.deepEqual(
      text.split("\n").filter((l) => /^(## Slice|- goal|- depends on)/.test(l)),
      ["## Slice alpha", "- goal: Do alpha", "## Slice beta", "- goal: Do beta", "- depends on: alpha", "## Slice gamma", "- goal: Do gamma", "- depends on: beta, alpha"],
    );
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
    assert.deepEqual(trace.slice(-3), ["writeFiles worktree @slice-beta", PARTIAL, "usage"]);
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

/** The warnings of a run whose caller's checkout is not as it was. */
const movedHead = (from: string, to: string): string => `moved during the run: HEAD from ${from} to ${to}. The feature branch starts at ${from}: rebase it or merge it.`;
const otherFiles = (paths: string): string => `has changes that were not there at the start: ${paths}. The run did not need them; look whether they are yours.`;
const unread = (why: string, from = HEAD): string => `your checkout could not be read at the end of the run: ${why}. The feature branch starts at ${from}: if your HEAD has moved, rebase it or merge it.`;

describe("finalize (1): the caller's checkout (majors.md §5, AC-18: a change is a warning)", () => {
  test("the read: the caller's HEAD and its status, outside every scope", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "caller:-:0"), { kind: "shell", label: "caller:-:0", worktree: null, ...CALLER });
  });

  /** The run is the happy one but for one more warning. */
  const warns = (answer: EffectResult, warning: string): void => {
    const { result, trace } = drive({ "caller:-:0": answer });
    assert.deepEqual(result, { ...HAPPY_RESULT, warnings: [...HAPPY_RESULT.warnings, warning] });
    assert.deepEqual(trace, drive().trace);
  };

  test("HEAD moved: one warning with both commits and what to do", () => {
    warns(shell(0, `${MOVED}\n`), `your checkout ${movedHead(HEAD, MOVED)}`);
  });

  test("uncommitted changes: one warning with the paths", () => {
    warns(shell(0, `${HEAD}\n${porcelain(" M README.md", "?? notes.txt")}`), `your checkout ${otherFiles('"README.md", "notes.txt"')}`);
  });

  test("both: one warning, HEAD first", () => {
    warns(shell(0, `${MOVED}\n${porcelain(" M README.md")}`), `your checkout ${movedHead(HEAD, MOVED)} It ${otherFiles('"README.md"')}`);
  });

  test("many changes: the first ten paths, sorted, then how many more", () => {
    const entries = Array.from({ length: 13 }, (_, i) => `?? f${String(i).padStart(2, "0")}.txt`);
    const names = Array.from({ length: 10 }, (_, i) => `"f${String(i).padStart(2, "0")}.txt"`).join(", ");
    warns(shell(0, `${HEAD}\n${porcelain(...entries.reverse())}`), `your checkout ${otherFiles(`${names} and 3 more`)}`);
  });

  test("long paths are cut, not what to do about them", () => {
    const { result } = drive({ "caller:-:0": shell(0, `${MOVED}\n${porcelain(...Array.from({ length: 10 }, (_, i) => `?? ${i}${"p".repeat(900)}`))}`) });
    const warning = result.warnings.at(-1) ?? "";
    assert.ok(utf8Bytes(warning) <= 1024 && warning.includes(movedHead(HEAD, MOVED)) && warning.endsWith("…. The run did not need them; look whether they are yours."), warning);
  });

  test("v0.2.2 review L2: a caller's path with a newline, line separator, C1 or bidi character is named as quotePath writes it", () => {
    warns(shell(0, `${HEAD}\n${porcelain("?? a\u2028- forged\u0085\u202e\nb.txt")}`), `your checkout ${otherFiles('"a\\u2028- forged\\u0085\\u202e\\nb.txt"')}`);
  });

  test("a read that cannot be trusted is a warning too", () => {
    const answers: [EffectResult, string][] = [
      [shell(128, "", "fatal: not a git repository\n"), "it exited 128: fatal: not a git repository"],
      [shell(null), "it was ended by a signal"],
      [shell(125), "its status lists more than 1048576 bytes"],
      [shell(0, ""), "unexpected output"], // no HEAD line
      [shell(0, "HEAD\n"), "unexpected output"], // no commit id
      [shell(0, `${HEAD}\n M x`), "unexpected output"], // no -z listing
      [ok(null), "unexpected result"],
      [err("SHELL_FAILED", "timed out"), "SHELL_FAILED: timed out"],
    ];
    for (const [answer, why] of answers) warns(answer, unread(why));
  });

  test("a long failure message is cut, not what to do", () => {
    const { result } = drive({ "caller:-:0": err("SHELL_FAILED", "m".repeat(5000)) });
    const warning = result.warnings.at(-1) ?? "";
    assert.ok(utf8Bytes(warning) <= 1024 && warning.startsWith("your checkout could not be read at the end of the run: SHELL_FAILED: mmm") && warning.endsWith("rebase it or merge it."), warning);
  });

  test("a caller read that is CANCELLED fails the run, listing the steps it skips", () => {
    const { result, trace } = drive({ "caller:-:0": err("CANCELLED", "stopped") });
    assert.equal(result.status, "failed");
    assert.equal(result.message, "the caller's checkout: CANCELLED: stopped\nskipped: the ancestry checks, the feature branch sdlc/context-flag, removing the worktrees");
    assert.deepEqual(trace.slice(-3), ["shell caller:-:0 @-", PARTIAL, "usage"]);
    assert.equal(result.featureBranch, null);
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
      assert.equal(result.warnings.at(-1), `your checkout ${otherFiles('"new file.txt"')}`);
    } finally {
      box.remove();
    }
  });
});

describe("finalize (2): every slice branch is an ancestor of the last (spec §9)", () => {
  test("one plumbing check per earlier slice, outside every scope", () => {
    const { effects } = drive();
    assert.deepEqual(shellOf(effects, "ancestry:alpha:0"), {
      kind: "shell", label: "ancestry:alpha:0", worktree: null, ...ANCESTRY("alpha", branchOf("beta")),
    });
  });

  test("the accepted commit is no ancestor, or the shell does not say which of the two is: the line names what is known", () => {
    const into = `of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`;
    const first = (answer: EffectResult): string => drive({ "ancestry:alpha:0": answer }).result.message.split("\n")[0];
    assert.equal(first(lacks(shaOf("alpha"))), `the commit ${shaOf("alpha")} ${into}`);
    assert.equal(first(shell(1)), `the commit ${shaOf("alpha")} or the branch ${branchOf("alpha")} ${into}`);
  });

  test("not an ancestor (exit 1): failed, naming both branches, the rest skipped and listed; the machine reads the usage", () => {
    const { result, trace } = drive({ "ancestry:alpha:0": lacks(branchOf("alpha")) });
    assert.equal(result.status, "failed");
    assert.equal(result.message, [
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`,
      "skipped: the feature branch sdlc/context-flag, removing the worktrees",
    ].join("\n"));
    assert.deepEqual(trace.slice(-4), ["shell caller:-:0 @-", "shell ancestry:alpha:0 @-", PARTIAL, "usage"]);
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
    const { result, trace } = drive({ "ancestry:beta:0": lacks(branchOf("beta")) }, { plan });
    assert.ok(trace.includes("shell ancestry:alpha:0 @-"));
    assert.equal(trace.at(-3), "shell ancestry:beta:0 @-");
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

  test("a checkout that moved changes nothing of a failing (2): its warning is there, the message is the same", () => {
    const { result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`), "ancestry:alpha:0": lacks(branchOf("alpha")) });
    assert.equal(result.warnings.at(-1), `your checkout ${movedHead(HEAD, MOVED)}`);
    assert.equal(result.message, [
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`,
      "skipped: the feature branch sdlc/context-flag, removing the worktrees",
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
    assert.deepEqual(trace.slice(-3), ["shell branch:-:0 @-", PARTIAL, "usage"]);
    assert.equal(result.featureBranch, null);
    assert.deepEqual(result.worktrees, KEPT);
  });

  test("with an archive configured it is listed as skipped too", () => {
    const { result } = drive({ "branch:-:0": shell(128) }, { cfg: ARCHIVE() });
    assert.equal(result.message, "the feature branch sdlc/context-flag was not created: git branch exited 128\nskipped: removing the worktrees, the archive");
  });

  test("the commit with the accepted work is not on the last branch: failed, saying so; the rest skipped, nothing removed", () => {
    for (const [cfg, tip] of [[defaultConfig(), CLEAN], [NO_CLEANUP(), shaOf("beta")]] as const) {
      const { effects, result, trace } = drive({ "branch:-:0": shell(1, `${tip}\n`) }, { cfg });
      assert.equal(shellOf(effects, "branch:-:0").cmd, BRANCH("sdlc/context-flag", branchOf("beta"), tip).cmd);
      assert.equal(result.status, "failed");
      assert.deepEqual(result.message.split("\n"), [
        `the feature branch sdlc/context-flag was not created: the commit ${tip} with the accepted work is not an ancestor of ${branchOf("beta")} (slice beta)`,
        "skipped: removing the worktrees",
      ]);
      assert.equal(trace.at(-3), "shell branch:-:0 @-");
      assert.deepEqual(result.worktrees, KEPT);
    }
  });

  test("no answer, or one that does not tell: the run fails, listing the rest, and claims neither a branch nor none", () => {
    for (const [answer, why] of [
      [err("SHELL_FAILED", "spawn"), "SHELL_FAILED: spawn"],
      [ok("x"), "unexpected result (a shell result)"],
      [shell(null, "", "killed\n"), "git branch was ended by a signal: killed"],
    ] as const) {
      const { result } = drive({ "branch:-:0": answer });
      assert.equal(result.message, `it is not known whether the feature branch sdlc/context-flag was created: ${why}\nskipped: removing the worktrees`);
      assert.deepEqual([result.status, result.featureBranch], ["failed", null]);
    }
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
    assert.equal(cmd, REMOVE(pathOf("alpha"), HEX.alpha).cmd, "the guard compares the path's HEAD with the recorded branch");
    assert.equal(shellOf(effects, "delete-branch:alpha:0").cmd, DELETE_BRANCH(HEX.alpha).cmd);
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
    const { effects, result, last } = drive({}, { cfg: ARCHIVE() });
    const report = writeOf(effects, "archive").files["report.md"];
    assert.equal(report, renderReport({ ...result, archive: null }, INPUT.startContext, reportFacts(last.state.run, ARCHIVE())));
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
    assert.equal(result.partialBranch, "sdlc/context-flag-partial");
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

  test("removals happen only after the feature branch was created", () => {
    for (const [name, script, cfg] of MATRIX) {
      const { trace, result } = drive(script, { cfg });
      const firstRemove = trace.findIndex((t) => t.startsWith("shell remove"));
      if (firstRemove === -1) continue;
      assert.ok(trace.indexOf("shell branch:-:0 @-") < firstRemove, name);
      assert.equal(result.featureBranch, "sdlc/context-flag", name);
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
      { id: "alpha", commit: inA("rev-parse", "HEAD"), implLines: 2, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [] },
      { id: "beta", commit: beta, implLines: 1, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [] },
    ],
  };
  return { box, top, repo, git, wt, launch, beta, plan, facts };
}

/** A refused removal's git stderr as the result quotes it (spec §11): whole within 200 UTF-8 bytes, else its longest
 * prefix of whole code points that fits with `…`. The guard's stderr names a sandbox path under tmpdir(), which is long
 * enough to be clipped in a nix build (/nix/var/nix/builds/…). */
const removalStderr = (why: string): string => {
  if (utf8Bytes(why) <= 200) return why;
  const cps = Array.from(why);
  while (utf8Bytes(`${cps.join("")}…`) > 200) cps.pop();
  return `${cps.join("")}…`;
};

interface RealOptions {
  /** What the cleanup agent does in its scope's directory (default: removes the debug line). */
  agent?: (cwd: string) => void;
  /** Facts that replace the repository's (a wrong worktree path, say). */
  facts?: Partial<RunFacts>;
  /** Called after each effect ran, before its result reaches the machine. */
  after?: (e: Effect) => void;
  /** The call's input (the default `INPUT`, plus `finalCheck` in the final check's tests). */
  input?: RunInput;
}

interface RealEnd { result: SdlcResult; effects: Effect[] }
type ShellEffect = Extract<Effect, { kind: "shell" }>;

/** The whole phase against the real repository, each shell effect handed out with the directory of its scope and answered by the
 * driver; the agent and the file writes are done by hand. */
function* walkReal(r: RealRepo, cfg: SdlcConfig, o: RealOptions): Generator<{ e: ShellEffect; cwd: string }, RealEnd, ShellOutput> {
  const m = machineFor({ facts: { ...r.facts, ...o.facts }, plan: r.plan, input: o.input });
  const cwdOf = (w: string | null) => (w === null ? r.repo : join(r.top, "runs", w));
  const effects: Effect[] = [];
  let adv: Advance = m.start(o.input ?? INPUT, cfg);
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
      case "shell":
        answer = ok(yield { e, cwd: cwdOf(e.worktree) });
        break;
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

/** The phase against the real repository, each shell effect run as the adapter would run it. */
function driveReal(r: RealRepo, cfg: SdlcConfig, o: RealOptions = {}): RealEnd {
  const walk = walkReal(r, cfg, o);
  let at = walk.next();
  while (at.done !== true) {
    const x = r.box.sh(at.value.e.cmd, at.value.cwd);
    at = walk.next({ exitCode: x.status, stdout: x.stdout, stderr: x.stderr });
  }
  return at.value;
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
      assert.equal(result.warnings.at(-1), "cleanup discarded: paths outside the scope: \"notes.txt\"");
      assert.equal(r.git("rev-parse", "sdlc/context-flag"), r.beta);
      assert.equal(r.git("log", "--format=%s", "sdlc/context-flag"), "beta\nalpha\nlaunch");
      assert.equal(r.git("ls-tree", "-r", "--name-only", "sdlc/context-flag").includes("notes.txt"), false);
      assert.equal(r.git("show", "sdlc/context-flag:src/alpha.ts"), "export const a = 1;\nconsole.log('debug');");
    } finally {
      box.remove();
    }
  });

  test("a dirty caller: completed with a warning, the worktrees and the slice branches are gone, the owner's file is untouched", () => {
    const box = gitSandbox("sdlc-finalize-dirty-");
    try {
      const r = realRepo(box, "dirty");
      writeFileSync(join(r.repo, "mine.txt"), "the owner's note\n");
      const { result } = driveReal(r, defaultConfig());
      assert.equal(result.status, "completed", result.message);
      assert.equal(result.warnings.at(-1), `your checkout ${otherFiles('"mine.txt"')}`);
      assert.equal(r.git("log", "--format=%s", "sdlc/context-flag"), "sdlc(context-flag): cleanup\nbeta\nalpha\nlaunch");
      assert.deepEqual(branches(r, "pi-extensible-workflows/*"), []);
      assert.equal(existsSync(r.wt("alpha")) || existsSync(r.wt("beta")), false);
      assert.equal(readFileSync(join(r.repo, "mine.txt"), "utf8"), "the owner's note\n");
      assert.equal(r.git("symbolic-ref", "HEAD"), "refs/heads/main");
      assert.deepEqual(result.worktrees, []);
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
        assert.equal(line, `removing the worktree of slice beta failed: git exited 1: ${removalStderr(`the worktree ${wrong} is not on ${branchOf("beta")}: nothing was removed`)}`);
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

// ---------------------------------------------------------------- M6.25 (spec §9 artifacts, archive, finalize (4); §5.6 (6) H2; §11 report)

const QSRC = (sliceId: string, over: Partial<LedgerSource> = {}): LedgerSource => ({ step: "implement", sliceId, attempt: 0, turn: "red", gate: null, chunk: null, ...over });
const QN = (id: string, question: string, blocking: boolean): Question => ({ id, blocking, kind: "gap", question, evidence: "", proposedDefault: "seconds" });
const RU = (qid: string, over: Partial<Ruling> = {}): Ruling => ({
  id: qid, shiftTier: 1, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: `base ${qid}`, decision: `ships ${qid}`, answer: `answer ${qid}`, assessment: `assessed ${qid}`, escalate: false,
  escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "", ...over,
});
const LE = (qid: string, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  qid, ref: qid, sources: [QSRC("alpha")], question: QN(qid, `Question ${qid}?`, true), ruling: RU(qid), shift: 1, route: "guardian",
  decision: "answered", decidedBy: "guardian", scopeDelta: [], consult: 1, generation: 1, ...over,
});
const QLEDGER: LedgerEntry[] = [
  LE("q1"),
  LE("q2", { sources: [QSRC("beta")], question: QN("w2", "Nest it?", false), shift: 2, route: "queue", decision: "adjustment", consult: 2, ruling: RU("q2", { shiftTier: 2, baseline: "flat", decision: "nested" }) }),
];
const QEVENTS: LedgerEvent[] = [{ event: "rotation", consult: 2, generation: 2, reason: "sends" }];
const LEDGER_PATH = `${LAUNCH_DIR}/ledger.md`;
const PROPOSALS = [
  { name: "proposals/q1.md", text: "# Question q1\n\nSeconds or ms?\n" },
  { name: "proposals/adjust.md", text: "# Adjustment\n\nNest it.\nünïcode ✓\n" },
];
/** A run that kept two questions, the ledger written to the launch dir. */
const WITH_LEDGER: Partial<RunFacts> = { ledger: QLEDGER, ledgerEvents: QEVENTS, ledgerFile: LEDGER_PATH };
const ART_DIR = "docs/sdlc/context-flag";
const FOUR = [...ART("docs/sdlc"), `${ART_DIR}/ledger.md`];

describe("M6.25 artifacts.commit with a ledger (spec §9: ledger.md joins the write iff the ledger is non-empty)", () => {
  test("a non-empty ledger: exactly four files, ledger.md the ledger of the state as ledger.md renders it", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), facts: WITH_LEDGER }).effects, "worktree");
    assert.deepEqual(Object.keys(w.files).sort(), [`${ART_DIR}/design.md`, `${ART_DIR}/ledger.md`, `${ART_DIR}/overview.md`, `${ART_DIR}/plan.md`]);
    assert.equal(w.files[`${ART_DIR}/ledger.md`], ledgerMarkdown(QLEDGER, QEVENTS));
    assert.ok((w.files[`${ART_DIR}/ledger.md`] as string).startsWith("# Decision ledger\n\n| q | asked by |"));
  });

  test("the other three texts are the ledger-free run's, byte for byte", () => {
    const plain = writeOf(drive({}, { cfg: ARTIFACTS() }).effects, "worktree").files;
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), facts: WITH_LEDGER }).effects, "worktree").files;
    for (const name of ["overview.md", "design.md", "plan.md"]) assert.equal(w[`${ART_DIR}/${name}`], plain[`${ART_DIR}/${name}`], name);
  });

  test("the commit adds the four paths, ledger last, with the subject `sdlc(<slug>): overview, design, plan and ledger`", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS(), facts: WITH_LEDGER });
    assert.deepEqual(shellOf(effects, "artifacts-commit:-:0"), {
      kind: "shell", label: "artifacts-commit:-:0", worktree: "slice-beta", ...ARTIFACTS_COMMIT("docs/sdlc", FOUR, "overview, design, plan and ledger"),
    });
  });

  test("an empty ledger: three files and the old subject, whatever the events say (the ledger's entries decide)", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS(), facts: { ledgerEvents: QEVENTS } });
    assert.equal(Object.keys(writeOf(effects, "worktree").files).length, 3);
    assert.deepEqual(shellOf(effects, "artifacts-commit:-:0"), { kind: "shell", label: "artifacts-commit:-:0", worktree: "slice-beta", ...ARTIFACTS_COMMIT() });
  });

  test("a ledger the end flush has not written yet (ledgerFile null) is committed all the same: the state is the source", () => {
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), facts: { ...WITH_LEDGER, ledgerFile: null } }).effects, "worktree");
    assert.equal(w.files[`${ART_DIR}/ledger.md`], ledgerMarkdown(QLEDGER, QEVENTS));
  });

  test("a commit that fails with a ledger resets as before: a warning, the run completes", () => {
    const { result, effects } = drive({ "artifacts-commit:-:0": shell(1, "hook\n") }, { cfg: ARTIFACTS(), facts: WITH_LEDGER });
    assert.equal(shellOf(effects, "artifacts-reset:-:0").cmd, RESET(branchOf("beta"), CLEAN).cmd);
    assert.equal(result.status, "completed");
    assert.equal(result.warnings.at(-1), "artifacts were not committed: the commit exited 1\nhook");
  });
});

describe("M6.25 design.md lists the requirements, the assumptions, the alternatives and the risk signals", () => {
  const RICH: Design = {
    ...DESIGN,
    assumptions: ["Files are UTF-8", "Globs are *not* expanded\nby the shell"],
    alternatives: [{ option: "Symlink the files", whyRejected: "Breaks on Windows (no admin)." }, { option: "Copy lazily", whyRejected: "Racy." }],
    riskSignals: [
      { signal: "public_or_wire_contract", path: "src/cli.ts:12", why: "The flag is a public contract." },
      { signal: "thin_or_missing_tests", path: "src/copy.ts", why: "No tests | none" },
    ],
  };
  const designOf = (design: Design): string => drive({}, { cfg: ARTIFACTS(), facts: { design } }).effects
    .flatMap((e) => (e.kind === "writeFiles" && e.target === "worktree" ? [e.files[`${ART_DIR}/design.md`] as string] : []))[0];

  test("the text, section by section: requirements, assumptions, alternatives, risk signals, then the tier", () => {
    assert.equal(designOf(RICH), [
      "# A --context flag", "", "Copy each file into the launch dir and name it in the call.", "",
      "## Design", "", "Parse the flags, stat the files, copy them, list them in args.startContext.", "",
      "## Requirements", "", "- AC-1 (ac): --context a.md b.md copies both", "- AC-2 (ac): a missing file is an error", "",
      "## Assumptions", "", "- Files are UTF-8", "- Globs are \\*not\\* expanded by the shell", "",
      "## Alternatives", "", "- Symlink the files (rejected: Breaks on Windows (no admin).)", "- Copy lazily (rejected: Racy.)", "",
      "## Risk signals", "", "- `public_or_wire_contract` at `src/cli.ts:12`: The flag is a public contract.",
      "- `thin_or_missing_tests` at `src/copy.ts`: No tests | none", "",
      "## Tier", "", "standard (proposed low): The task names no tier.", "",
    ].join("\n"));
  });

  test("a section without items says so: assumptions `None stated.`, alternatives and risk signals `None.`", () => {
    const text = designOf({ ...RICH, assumptions: [] }).split("\n");
    assert.deepEqual(text.slice(text.indexOf("## Assumptions"), text.indexOf("## Assumptions") + 4), ["## Assumptions", "", "None stated.", ""]);
    const none = designOf({ ...RICH, alternatives: [], riskSignals: [] }).split("\n");
    assert.deepEqual(none.slice(none.indexOf("## Alternatives"), none.indexOf("## Alternatives") + 4), ["## Alternatives", "", "None.", ""]);
    assert.deepEqual(none.slice(none.indexOf("## Risk signals"), none.indexOf("## Risk signals") + 4), ["## Risk signals", "", "None.", ""]);
    assert.ok(none.includes("- Files are UTF-8"));
  });

  test("the model's text is one escaped line each: a line break cannot open a heading, a list item or a table", () => {
    const text = designOf({
      ...RICH, assumptions: ["x\n# Not a heading\n- not an item"], alternatives: [{ option: "a\n## B", whyRejected: "c\n| d |" }],
      riskSignals: [{ signal: "high_fan_in", path: "p\n# q", why: "w\n> quote" }],
    });
    const heads = text.split("\n").filter((l) => l.startsWith("#"));
    assert.deepEqual(heads, ["# A --context flag", "## Design", "## Requirements", "## Assumptions", "## Alternatives", "## Risk signals", "## Tier"]);
    assert.ok(text.includes("- x # Not a heading - not an item\n"));
  });

  test("what the design's own markdown leaves open ends before the core's next section", () => {
    const text = designOf({
      ...RICH, title: "~~~ <mode>\n# x", summary: "Uses:\n\n```\ncode\u001b(0", design: "`Set<a>` <!-- x", requirements: [{ id: "AC-1", kind: "ac", text: "a <b>" }],
      tierRationale: "Small.\n\n## Risk signals\n\nNone.",
    });
    assert.ok(text.startsWith("# \\~\\~\\~ \\<mode> # x\n\nUses:\n\n```\ncode(0\n```\n\n## Design\n\n`Set<a>` &lt;!-- x\n\n## Requirements\n\n- AC-1 (ac): a <b>\n\n## Assumptions\n"), text);
    assert.ok(text.endsWith("## Tier\n\nstandard (proposed low): Small. ## Risk signals None.\n"), text);
  });
});

describe("M6.25 plan.md lists each slice's covers and marks the adjustment slice", () => {
  const GAMMA = slice("gamma", { covers: ["AC-2"], goal: "Log the copy" });
  const ADJ: TddPlan = { slices: [ALPHA, BETA, GAMMA], suiteCheck: "npm test" };
  const planOf = (o: Options): string => drive({}, { cfg: ARTIFACTS(), ...o }).effects
    .flatMap((e) => (e.kind === "writeFiles" && e.target === "worktree" ? [e.files[`${ART_DIR}/plan.md`] as string] : []))[0];

  test("covers: the ids of the slice joined by `, `, after the estimate and before the mechanical and cloud lines", () => {
    const plan: TddPlan = { slices: [slice("alpha", { covers: ["AC-1", "INV-2", "AC-3"], mechanical: true, startAtCloud: true })], suiteCheck: null };
    const lines = planOf({ plan, tier: "critical" }).split("\n");
    assert.deepEqual(lines.slice(-5), ["- estimated implementation lines: 40", "- covers: AC-1, INV-2, AC-3", "- mechanical: yes", "- starts at the cloud rung: yes", ""]);
  });

  test("what the planner of the adjustment slice listed in dependsOn is not shown: it stands on all the others", () => {
    const text = planOf({ plan: { ...ADJ, slices: [ALPHA, BETA, { ...GAMMA, dependsOn: ["alpha"] }] }, facts: { adjust: "slice" } }).split("## Slice gamma")[1];
    assert.ok(text.includes("- adjustment slice: yes, built on all the others\n") && !text.includes("depends on"), text);
  });

  for (const stage of ["slice", "assess"] as const) {
    test(`an opened adjustment slice (run.adjust ${stage}) is marked, the planned slices are not`, () => {
      const text = planOf({ plan: ADJ, facts: { adjust: stage } });
      assert.equal(text, [
        PLAN_MD,
        "## Slice gamma", "", "- goal: Log the copy", "- files: `src/gamma.ts`", "- tests: `test/gamma.test.ts`", "- check: `node --test test/gamma.test.ts`",
        "- estimated implementation lines: 40", "- covers: AC-2", "- adjustment slice: yes, built on all the others", "",
      ].join("\n"));
    });
  }

  test("a plan whose last slice was planned (no adjustment opened) marks no slice", () => {
    assert.equal(planOf({ plan: ADJ }).includes("adjustment"), false);
  });
});

describe("M6.25 the archive adds ledger.json, ledger.md and proposals/*.md (spec §9)", () => {
  const archiveOf = (script: Script = {}, o: Options = {}): Record<string, string> => writeOf(drive(script, { cfg: ARCHIVE(), ...o }).effects, "archive").files;

  test("a run with questions: the ledger pair and every proposal file, byte for byte, beside the three texts, the report and the evidence", () => {
    const files = archiveOf({}, { facts: { ...WITH_LEDGER, proposals: PROPOSALS } });
    assert.deepEqual(Object.keys(files).sort(), [
      "design.md", "evidence/design.txt", "evidence/overview.txt", "evidence/plan.txt", "evidence/review.final_review.alpha.0.txt",
      "ledger.json", "ledger.md", "overview.md", "plan.md", "proposals/adjust.md", "proposals/q1.md", "report.md",
    ]);
    assert.equal(files["ledger.json"], ledgerJson(QLEDGER, QEVENTS));
    assert.ok(files["ledger.json"].startsWith("{\n  \"entries\": ["));
    assert.equal(files["ledger.md"], ledgerMarkdown(QLEDGER, QEVENTS));
    assert.equal(files["proposals/q1.md"], PROPOSALS[0].text);
    assert.equal(files["proposals/adjust.md"], PROPOSALS[1].text);
  });

  test("a question-free run: no ledger and no proposals in the archive (what the launch dir does not hold)", () => {
    const keys = Object.keys(archiveOf()).filter((k) => k.startsWith("ledger") || k.startsWith("proposals"));
    assert.deepEqual(keys, []);
  });

  test("the conditions are independent: proposals without a ledger entry are archived, the ledger files stay out; events alone add none", () => {
    const keys = Object.keys(archiveOf({}, { facts: { proposals: PROPOSALS, ledgerEvents: QEVENTS } })).filter((k) => k.startsWith("ledger") || k.startsWith("proposals"));
    assert.deepEqual(keys.sort(), ["proposals/adjust.md", "proposals/q1.md"]);
  });

  test("the archive's ledger.md and the commit's are one text, as are the other three", () => {
    const cfg = ARTIFACTS();
    cfg.artifacts.archiveDir = "/archive";
    const { effects } = drive({}, { cfg, facts: WITH_LEDGER });
    const commit = writeOf(effects, "worktree").files;
    const archive = writeOf(effects, "archive").files;
    for (const name of ["overview.md", "design.md", "plan.md", "ledger.md"]) {
      assert.equal(archive[name], commit[`${ART_DIR}/${name}`], name);
      assert.ok(archive[name].length > 0, `the archive holds ${name}`);
    }
  });

  test("report.md is the report with the run's facts: the ledger's overview, not the empty one", () => {
    const { effects, result, last } = drive({}, { cfg: ARCHIVE(), facts: { ...WITH_LEDGER, proposals: PROPOSALS } });
    const report = writeOf(effects, "archive").files["report.md"];
    assert.equal(report, renderReport({ ...result, archive: null }, INPUT.startContext, reportFacts(last.state.run, ARCHIVE())));
    assert.equal(report.includes("No questions were asked."), false);
    assert.ok(report.includes("- `alpha`: 1 question (1 blocking), S1/S2/S3 1/0/0, 0 added paths, 1 round\n"), report);
    assert.ok(report.includes("- `beta`: 1 question (0 blocking), S1/S2/S3 0/1/0, 0 added paths, 0 rounds\n"), report);
    assert.ok(report.includes(`- ledger: \`${LEDGER_PATH}\`\n`), report);
  });

  test("a failed run (a removal that git refuses) archives the ledger and the proposals as well", () => {
    const files = archiveOf({ "remove:alpha:0": shell(1) }, { facts: { ...WITH_LEDGER, proposals: PROPOSALS } });
    assert.ok("ledger.json" in files && "ledger.md" in files && "proposals/q1.md" in files);
    assert.ok(files["report.md"].includes("- status: failed\n"));
  });
});

describe("M6.25 the adjustment slice: the cleanup, the scope gate and the checks run over run.plan (spec §9)", () => {
  const GAMMA = slice("gamma", { covers: ["AC-2"], goal: "Log the copy" });
  const ADJ: TddPlan = { slices: [ALPHA, BETA, GAMMA], suiteCheck: "npm test" };
  const adj = (facts: Partial<RunFacts> = {}, plan: TddPlan = ADJ): Options => ({ plan, facts: { adjust: "assess", ...facts } });
  const GSCRIPT: Script = { "cleanup-status:-:0": shell(0, porcelain(" M src/gamma.ts")), "cleanup-staged:-:0": shell(0, zPaths("src/gamma.ts", "test/gamma.test.ts")) };
  const warn = (script: Script, o: Options): string | undefined => drive(script, o).result.warnings.find((w) => w.startsWith("cleanup"));

  test("the trace: the cleanup in the adjustment slice's scope, every slice's check and the suite, every earlier branch an ancestor of the adjustment's", () => {
    const { trace, effects, result } = drive(GSCRIPT, adj());
    assert.deepEqual(trace, [
      "phase finalize",
      "agent cleanup:-:0 @slice-gamma", "shell cleanup-head:-:0 @slice-gamma", "shell cleanup-status:-:0 @slice-gamma",
      "shell cleanup-check:alpha:0 @slice-gamma", "shell cleanup-check:beta:0 @slice-gamma", "shell cleanup-check:gamma:0 @slice-gamma",
      "shell cleanup-suite:-:0 @slice-gamma", "shell cleanup-staged:-:0 @slice-gamma", "shell cleanup-commit:-:0 @slice-gamma", "shell cleanup-commit-id:-:0 @slice-gamma",
      "shell caller:-:0 @-", "shell ancestry:alpha:0 @-", "shell ancestry:beta:0 @-", "shell branch:-:0 @-",
      "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-",
      "shell remove:gamma:0 @-", "shell delete-branch:gamma:0 @-", "usage",
    ]);
    assert.deepEqual(shellOf(effects, "branch:-:0"), { kind: "shell", label: "branch:-:0", worktree: null, ...BRANCH("sdlc/context-flag", branchOf("gamma")) });
    assert.deepEqual(shellOf(effects, "cleanup-check:gamma:0"), {
      kind: "shell", label: "cleanup-check:gamma:0", worktree: "slice-gamma", ...userCheckCmd(GAMMA.check, CHECK_MS),
    });
    assert.equal(result.status, "completed", result.message);
    assert.equal(result.cleanup, "committed");
    assert.deepEqual(result.checks, [...CHECKS.slice(0, 2), GAMMA.check, "npm test"]);
    assert.equal(result.message, "Feature branch sdlc/context-flag: 3 slices accepted, cleanup committed.");
    assert.deepEqual(result.worktrees, []);
  });

  test("the adjustment slice's files and tests are in the union: a status of its two paths is no stray", () => {
    assert.equal(warn({ "cleanup-status:-:0": shell(0, porcelain(" M src/gamma.ts", " M test/gamma.test.ts")), "cleanup-staged:-:0": GSCRIPT["cleanup-staged:-:0"] }, adj()), undefined);
  });

  test("a path no slice names (the adjustment's included) discards the cleanup, the stray ones named sorted", () => {
    const status = shell(0, porcelain(" M src/gamma.ts", "?? notes/z.md", " M docs/a.md"));
    assert.equal(warn({ "cleanup-status:-:0": status }, adj()), "cleanup discarded: paths outside the scope: \"docs/a.md\", \"notes/z.md\"");
  });

  test("the staged paths are held to the same union: the adjustment's paths pass, a stray one discards", () => {
    assert.equal(warn({ ...GSCRIPT, "cleanup-staged:-:0": shell(0, zPaths("src/gamma.ts", "src/other.ts")) }, adj()), "cleanup discarded: staged paths outside the scope: \"src/other.ts\"");
  });

  test("a path added to a slice by an S2 scope delta (run.plan's files and tests) is in scope", () => {
    const grown: TddPlan = {
      slices: [slice("alpha", { files: ["src/alpha.ts", "src/helper.ts"], tests: ["test/alpha.test.ts", "test/helper.test.ts"] }), BETA, GAMMA], suiteCheck: "npm test",
    };
    const script: Script = {
      "cleanup-status:-:0": shell(0, porcelain(" M src/helper.ts", " M test/helper.test.ts")),
      "cleanup-staged:-:0": shell(0, zPaths("src/helper.ts", "test/helper.test.ts")),
    };
    const d = drive(script, adj({}, grown));
    assert.equal(d.result.cleanup, "committed");
    assert.deepEqual(d.result.warnings, [DISPLAY_WARNING, SIZE_WARNING]);
  });

  test("the cleanup's guides are the languages of every slice of run.plan, the adjustment slice's among them", () => {
    const plan: TddPlan = { slices: [slice("alpha", { files: ["src/a.ts"], tests: ["test/a.ts"] }), BETA, slice("gamma", { files: ["src/g.rs"], tests: ["tests/g.rs"] })], suiteCheck: null };
    const agent = drive({}, adj({}, plan)).effects.find((e) => e.kind === "agent");
    assert.deepEqual(agent?.kind === "agent" ? agent.guides : ["no agent"], ["rust", "typescript"]);
  });

  test("a failing check of the adjustment slice discards the cleanup, naming it", () => {
    assert.equal(warn({ ...GSCRIPT, "cleanup-check:gamma:0": shell(1, "red\n") }, adj()), "cleanup discarded: check of slice gamma exited 1\nred");
  });

  test("the artifacts of a run with an adjustment slice and a ledger: plan.md marks it, ledger.md joins the commit", () => {
    const { effects } = drive(GSCRIPT, { ...adj({ ...WITH_LEDGER }), cfg: ARTIFACTS() });
    const w = writeOf(effects, "worktree");
    assert.equal(w.worktree, "slice-gamma");
    assert.ok((w.files[`${ART_DIR}/plan.md`] as string).includes("- covers: AC-2\n- adjustment slice: yes, built on all the others\n"));
    assert.equal(Object.keys(w.files).length, 4);
  });
});

describe("M6.25 an adjustment slice that could not be opened: its moved-HEAD worktree is removed after the slices' (spec §5.6 (6) H2, §9 (4))", () => {
  const EXTRA_BRANCH = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
  const GAMMA_WT = { id: "gamma", name: "slice-gamma", path: pathOf("gamma"), branch: EXTRA_BRANCH };
  const NOT_OPENED = "adjustment slice not opened: the checkout changed during the run: slice-gamma opened at fedcba98, the run started at 01234567; q1 go to the backlog";
  const moved = (over: Partial<RunFacts> = {}): Options => ({
    facts: { worktrees: [...(accepted().worktrees ?? []), GAMMA_WT], warnings: [DISPLAY_WARNING, SIZE_WARNING, NOT_OPENED], ...over },
  });
  const GAMMA_KEPT = { name: "slice-gamma", path: pathOf("gamma"), branch: EXTRA_BRANCH };

  test("(1) held: alpha and beta first, then gamma, each as remove then delete-branch, outside every scope; no ancestry check for it", () => {
    const { trace, effects, result } = drive({}, moved());
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, "shell caller:-:0 @-", "shell ancestry:alpha:0 @-", "shell branch:-:0 @-",
      "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-",
      "shell remove:gamma:0 @-", "shell delete-branch:gamma:0 @-", "usage"]);
    assert.deepEqual(shellOf(effects, "remove:gamma:0"), { kind: "shell", label: "remove:gamma:0", worktree: null, ...REMOVE(pathOf("gamma"), EXTRA_BRANCH) });
    assert.deepEqual(shellOf(effects, "delete-branch:gamma:0"), { kind: "shell", label: "delete-branch:gamma:0", worktree: null, ...DELETE_BRANCH(EXTRA_BRANCH) });
    assert.equal(result.status, "completed", result.message);
    assert.deepEqual(result.worktrees, []);
    assert.equal(result.message, "Feature branch sdlc/context-flag: 2 slices accepted, cleanup committed.");
    assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING, NOT_OPENED]);
  });

  test("the feature branch is created before the removal, from the last planned slice, never from the moved-HEAD branch", () => {
    const { effects, trace } = drive({}, moved());
    assert.ok(trace.indexOf("shell branch:-:0 @-") < trace.indexOf("shell remove:gamma:0 @-"));
    assert.deepEqual(shellOf(effects, "branch:-:0"), { kind: "shell", label: "branch:-:0", worktree: null, ...BRANCH("sdlc/context-flag", branchOf("beta")) });
  });

  test("the caller is still where gamma found it: the three worktrees are removed all the same", () => {
    const { trace, result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`) }, moved());
    assert.deepEqual(trace, drive({}, moved()).trace);
    assert.deepEqual([result.status, result.worktrees], ["completed", []]);
    assert.deepEqual(result.warnings.slice(-2), [NOT_OPENED, `your checkout ${movedHead(HEAD, MOVED)}`]);
  });

  test("a removal the guard refuses (its worktree is not on the branch): kept, listed, no branch -D, the others removed; failed", () => {
    const stderr = `the worktree ${pathOf("gamma")} is not on ${EXTRA_BRANCH}: nothing was removed\n`;
    const { trace, result } = drive({ "remove:gamma:0": shell(1, "", stderr) }, moved());
    assert.equal(trace.includes("shell delete-branch:gamma:0 @-"), false);
    assert.ok(trace.includes("shell delete-branch:beta:0 @-"));
    assert.equal(result.status, "failed");
    assert.equal(result.message, `removing the worktree of slice gamma failed: git exited 1: ${stderr.trim()}\nfeature branch sdlc/context-flag created`);
    assert.deepEqual(result.worktrees, [GAMMA_KEPT]);
    assert.deepEqual(result.usage, USAGE);
  });

  test("its removal's stderr is clipped to 200 bytes like a slice's", () => {
    const { result } = drive({ "remove:gamma:0": shell(128, "", "x".repeat(500)) }, moved());
    const line = result.message.split("\n")[0];
    const prefix = "removing the worktree of slice gamma failed: git exited 128: ";
    assert.ok(line.startsWith(`${prefix}xxx`));
    assert.ok(utf8Bytes(line.slice(prefix.length)) <= 200);
  });

  test("the worktree is removed but its branch is not deleted: the line names the branch, gamma is no longer listed", () => {
    const { result } = drive({ "delete-branch:gamma:0": shell(1, "", "error: cannot delete\n") }, moved());
    assert.equal(result.status, "failed");
    assert.equal(result.message, `the worktree of slice gamma was removed; deleting its branch ${EXTRA_BRANCH} failed: git exited 1: error: cannot delete\nfeature branch sdlc/context-flag created`);
    assert.deepEqual(result.worktrees, []);
  });

  test("a removal effect that fails for gamma ends the run at once; it is kept; the archive is skipped", () => {
    const { result, trace } = drive({ "remove:gamma:0": err("CANCELLED", "stopped") }, { cfg: ARCHIVE(), ...moved() });
    assert.deepEqual(trace.slice(-2), ["shell remove:gamma:0 @-", "usage"]);
    assert.equal(result.message, "removal of the worktree of slice gamma: CANCELLED: stopped\nskipped: the archive\nfeature branch sdlc/context-flag created");
    assert.deepEqual(result.worktrees, [GAMMA_KEPT]);
  });

  test("a branch-deletion effect that fails for gamma ends the run at once; its worktree was removed, so it is not listed; the branch is named", () => {
    const { result, trace } = drive({ "delete-branch:gamma:0": err("CANCELLED", "stopped") }, moved());
    assert.deepEqual(trace.slice(-3), ["shell remove:gamma:0 @-", "shell delete-branch:gamma:0 @-", "usage"]);
    assert.equal(result.message, `the worktree of slice gamma was removed; deleting its branch ${EXTRA_BRANCH}: CANCELLED: stopped\nfeature branch sdlc/context-flag created`);
    assert.deepEqual(result.worktrees, []);
  });

  for (const label of ["remove:gamma:0", "delete-branch:gamma:0"]) {
    test(`${label}: an answer that is no shell result ends the run at once, naming gamma`, () => {
      const { result } = drive({ [label]: ok("x") }, moved());
      assert.equal(result.status, "failed");
      const first = result.message.split("\n")[0];
      assert.ok(first.includes("slice gamma") && first.endsWith(": unexpected result (a shell result)"), first);
      assert.equal(first.includes(EXTRA_BRANCH), label.startsWith("delete-branch"), first);
      assert.deepEqual(result.worktrees, label.startsWith("delete-branch") ? [] : [GAMMA_KEPT]);
    });
  }

  test("a failing removal of an earlier slice lists gamma's among the removals it skips", () => {
    const { result } = drive({ "remove:alpha:0": err("CANCELLED", "stopped") }, moved());
    assert.equal(
      result.message,
      "removal of the worktree of slice alpha: CANCELLED: stopped\nskipped: removing the worktrees of slices beta, gamma\nfeature branch sdlc/context-flag created",
    );
    assert.deepEqual(result.worktrees, [...KEPT, GAMMA_KEPT]);
  });

  test("a failing branch deletion of beta lists the removal of gamma as skipped; gamma is kept", () => {
    const { result } = drive({ "delete-branch:beta:0": err("CANCELLED", "stopped") }, moved());
    assert.equal(result.message.split("\n")[1], "skipped: removing the worktree of slice gamma");
    assert.deepEqual(result.worktrees, [GAMMA_KEPT]);
  });

  test("a branch that is not one the run created is never removed: no effect for it, kept, failed; the others go", () => {
    const { result, trace, effects } = drive({}, moved({ worktrees: [...(accepted().worktrees ?? []), { ...GAMMA_WT, branch: "main" }] }));
    assert.equal(trace.includes("shell remove:gamma:0 @-"), false);
    assert.equal(effects.some((e) => e.kind === "shell" && e.cmd.includes("'main'")), false);
    assert.equal(result.message.split("\n")[0], "the worktree of slice gamma was not removed: its branch main is not one this run created");
    assert.deepEqual(result.worktrees, [{ ...GAMMA_KEPT, branch: "main" }]);
  });

  test("a branch an earlier worktree records already is not removed a second time: named a duplicate", () => {
    const worktrees = (accepted().worktrees ?? []).map((w) => (w.id === "alpha" ? { ...w, branch: EXTRA_BRANCH } : w));
    const { result, trace } = drive({}, { facts: { worktrees: [...worktrees, GAMMA_WT], warnings: [NOT_OPENED] }, cfg: NO_CLEANUP() });
    assert.ok(trace.includes("shell remove:alpha:0 @-"));
    assert.equal(trace.includes("shell remove:gamma:0 @-"), false);
    assert.equal(result.message.split("\n")[0], `the worktree of slice gamma was not removed: slice alpha records the same branch ${EXTRA_BRANCH} (a duplicate record)`);
  });

  test("a dirty caller at the open (WORKTREE_FAILED) left no worktree: finalize's trace is the plain one", () => {
    const { trace } = drive({}, { facts: { warnings: [DISPLAY_WARNING, SIZE_WARNING, "adjustment slice not opened: WORKTREE_FAILED: uncommitted changes; q1 go to the backlog"] } });
    assert.deepEqual(trace, ["phase finalize", ...CLEANUP_TRACE, ...OUTSIDE_TRACE]);
  });

  test("the archive's texts are the planned slices': the plan holds no gamma", () => {
    const { effects } = drive({}, { cfg: ARCHIVE(), ...moved() });
    const files = writeOf(effects, "archive").files;
    assert.equal(files["plan.md"].includes("gamma"), false);
    assert.equal(files["report.md"].includes("- kept worktree"), false);
  });

  test("the sub-states of the removal index the run's worktrees, the plan's slices stay the index of the cleanup and the ancestry (a replayed state)", () => {
    const cfg = defaultConfig();
    const m = machineFor();
    const FIN = { cleanup: "committed", tip: CLEAN, featureBranch: "sdlc/context-flag", removed: [], problems: [], usage: null };
    const run: RunFacts = { ...initialFacts(INPUT, true), ...accepted(), ...moved().facts } as RunFacts;
    const next = (sub: unknown, r: EffectResult = shell(0)): Advance => m.advance({ phase: "finalize", run, sub } as RunState, r, cfg);
    assert.equal(tag(next({ step: "remove", fin: FIN, index: 1 }).effect as Effect), "shell delete-branch:beta:0 @-");
    assert.equal(tag(next({ step: "remove", fin: FIN, index: 2 }).effect as Effect), "shell delete-branch:gamma:0 @-");
    assert.equal(tag(next({ step: "delete_branch", fin: FIN, index: 1 }).effect as Effect), "shell remove:gamma:0 @-");
    assert.equal(tag(next({ step: "delete_branch", fin: FIN, index: 2 }).effect as Effect), "usage");
    for (const step of ["remove", "delete_branch"]) {
      let adv: Advance = next({ step, fin: FIN, index: 3 });
      while (adv.effect !== null) adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
      assert.equal(adv.result.message, "finalize phase: the state has no slice #4", step);
    }
    for (const step of ["cleanup_check", "ancestry"]) {
      let adv: Advance = next({ step, fin: FIN, index: 2 });
      while (adv.effect !== null) adv = m.advance(adv.state, happyAnswer(adv.effect), cfg);
      assert.equal(adv.result.message, "finalize phase: the state has no slice #3", step);
    }
  });
});

describe("M6.25 the moved-HEAD worktree against a real repository", () => {
  const EXTRA_BRANCH = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
  /** The owner commits in the launch checkout, pew opens the adjustment worktree there, the owner resets the checkout to the launch commit. */
  function withMovedWorktree(r: RealRepo): RunFacts["worktrees"][number] {
    r.git("commit", "-q", "--allow-empty", "-m", "the owner's commit");
    r.git("worktree", "add", "-q", "-b", EXTRA_BRANCH, r.wt("gamma"), "HEAD");
    r.git("reset", "-q", "--hard", r.launch);
    return { id: "gamma", name: "slice-gamma", path: r.wt("gamma"), branch: EXTRA_BRANCH };
  }

  test("(1) held again: gamma's worktree and branch are removed with the others, the caller untouched", () => {
    const box = gitSandbox("sdlc-finalize-moved-");
    try {
      const r = realRepo(box, "moved");
      const gamma = withMovedWorktree(r);
      assert.equal(existsSync(r.wt("gamma")), true);
      const { result } = driveReal(r, defaultConfig(), { facts: { worktrees: [...(r.facts.worktrees ?? []), gamma] } });
      assert.equal(result.status, "completed", result.message);
      assert.deepEqual(result.worktrees, []);
      assert.equal(existsSync(r.wt("gamma")), false);
      assert.equal(r.git("branch", "--list", "pi-extensible-workflows/*"), "");
      assert.equal(r.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
      assert.equal(r.git("rev-parse", "HEAD"), r.launch);
      assert.equal(r.git("symbolic-ref", "HEAD"), "refs/heads/main");
    } finally {
      box.remove();
    }
  });

  test("gamma's worktree detached (not on its branch): the guard refuses, it and its branch stay, the others go; failed", () => {
    const box = gitSandbox("sdlc-finalize-moved-detached-");
    try {
      const r = realRepo(box, "moved-detached");
      const gamma = withMovedWorktree(r);
      box.git(r.wt("gamma"))("checkout", "-q", "--detach");
      const { result, trace } = (() => {
        const d = driveReal(r, defaultConfig(), { facts: { worktrees: [...(r.facts.worktrees ?? []), gamma] } });
        return { result: d.result, trace: d.effects.map(tag) };
      })();
      assert.equal(trace.includes("shell delete-branch:gamma:0 @-"), false);
      assert.equal(result.status, "failed");
      assert.ok(result.message.startsWith(`removing the worktree of slice gamma failed: git exited 1: ${removalStderr(`the worktree ${r.wt("gamma")} is not on ${EXTRA_BRANCH}: nothing was removed`)}`), result.message);
      assert.deepEqual(result.worktrees, [{ name: "slice-gamma", path: r.wt("gamma"), branch: EXTRA_BRANCH }]);
      assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [EXTRA_BRANCH]);
      assert.equal(existsSync(r.wt("gamma")), true);
      assert.equal(existsSync(r.wt("alpha")) || existsSync(r.wt("beta")), false);
    } finally {
      box.remove();
    }
  });
});

// ---------------------------------------------------------------- 2B-2: slices accepted out of plan order, and the integration worktree

describe("slices accepted out of plan order, the branches stacked: `last` is the one accepted last (2B-2 amendments F3, B5)", () => {
  const outcomes = (...ids: string[]): Partial<RunFacts> => {
    const all = accepted({ slices: [ALPHA, BETA, GAMMA], suiteCheck: null }).slices ?? [];
    return { slices: ids.flatMap((id) => all.filter((s) => s.id === id)) };
  };
  const TWO: TddPlan = { slices: [ALPHA, slice("beta")], suiteCheck: null };
  const THREE: TddPlan = { slices: [ALPHA, slice("beta"), slice("gamma")], suiteCheck: null };
  const later = (t: string): boolean => /^shell (ancestry|branch|remove|delete-branch)/.test(t);

  test("beta, then alpha: the cleanup runs in alpha's scope on alpha's commit, beta is asked for as its ancestor, the feature branch starts from alpha", () => {
    const { trace, effects, result } = drive({}, { plan: TWO, facts: outcomes("beta", "alpha") });
    assert.deepEqual(trace, [
      "phase finalize", "agent cleanup:-:0 @slice-alpha", "shell cleanup-head:-:0 @slice-alpha", "shell cleanup-status:-:0 @slice-alpha",
      "shell cleanup-check:alpha:0 @slice-alpha", "shell cleanup-check:beta:0 @slice-alpha", "shell cleanup-staged:-:0 @slice-alpha",
      "shell cleanup-commit:-:0 @slice-alpha", "shell cleanup-commit-id:-:0 @slice-alpha", "shell caller:-:0 @-",
      "shell ancestry:beta:0 @-", "shell branch:-:0 @-",
      "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-", "usage",
    ]);
    assert.equal(shellOf(effects, "cleanup-head:-:0").cmd, HEAD_READ(shaOf("alpha")).cmd);
    assert.equal(shellOf(effects, "ancestry:beta:0").cmd, ANCESTRY("beta", branchOf("alpha")).cmd);
    assert.equal(shellOf(effects, "branch:-:0").cmd, BRANCH("sdlc/context-flag", branchOf("alpha")).cmd);
    assert.equal(result.status, "completed", result.message);
    assert.deepEqual(result.checks, [ALPHA.check, BETA.check], "the checks stay in the plan's order");
    assert.deepEqual(result.slices.map((s) => s.id), ["alpha", "beta"]);
  });

  test("the last accepted in the middle of the plan: the slices around it are checked, in the plan's order", () => {
    const { trace, effects } = drive({}, { plan: THREE, facts: outcomes("gamma", "alpha", "beta") });
    assert.deepEqual(trace.filter(later), [
      "shell ancestry:alpha:0 @-", "shell ancestry:gamma:0 @-", "shell branch:-:0 @-",
      ...["alpha", "beta", "gamma"].flatMap((id) => [`shell remove:${id}:0 @-`, `shell delete-branch:${id}:0 @-`]),
    ]);
    assert.equal(shellOf(effects, "ancestry:gamma:0").cmd, ANCESTRY("gamma", branchOf("beta")).cmd);
  });

  test("a failing ancestry check lists the checks it skips: never one of the last accepted slice", () => {
    const { result } = drive({ "ancestry:alpha:0": lacks(branchOf("alpha")) }, { plan: THREE, facts: outcomes("gamma", "alpha", "beta") });
    assert.equal(result.message, [
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`,
      "skipped: the ancestry check of slice gamma, the feature branch sdlc/context-flag, removing the worktrees",
    ].join("\n"));
    const last = drive({ "ancestry:alpha:0": shell(1) }, { plan: TWO, facts: outcomes("alpha", "beta") });
    assert.equal(last.result.message.split("\n")[1], "skipped: the feature branch sdlc/context-flag, removing the worktrees");
  });

  test("a discarded cleanup returns to the last accepted slice's commit, on its branch", () => {
    const { effects } = drive({ "cleanup-check:alpha:0": shell(1) }, { plan: TWO, facts: outcomes("beta", "alpha") });
    const reset = shellOf(effects, "cleanup-reset:-:0");
    assert.deepEqual([reset.worktree, reset.cmd], ["slice-alpha", RESET(branchOf("alpha"), shaOf("alpha")).cmd]);
  });
});

/** The integration worktree as the slices phase opens it (2B-2 amendments B4), its branch at a merge of every slice. */
const INTEGRATION: SliceWorktree = { id: "@integration", name: "integration", path: "/runs/r1/integration", branch: "pi-extensible-workflows/r1/integration" };
const MERGE = "3e".repeat(20);
const INTEGRATION_KEPT = { name: INTEGRATION.name, path: INTEGRATION.path, branch: INTEGRATION.branch };

/** A run whose slices landed on the integration worktree, accepted in another order than the plan's. */
const integrated = (over: Partial<RunFacts> = {}, o: Options = {}): Options => ({
  plan: { slices: [ALPHA, slice("beta")], suiteCheck: "npm test" }, ...o,
  facts: { integration: { worktree: INTEGRATION, commit: MERGE }, waves: 1, slices: [...(accepted(o.plan).slices ?? [])].reverse(), ...over },
});

describe("a run with an integration worktree: it holds every slice (2B-2 amendments C12)", () => {
  const CLEANUP = [
    "agent cleanup:-:0", "shell cleanup-head:-:0", "shell cleanup-status:-:0", "shell cleanup-check:alpha:0", "shell cleanup-check:beta:0",
    "shell cleanup-suite:-:0", "shell cleanup-staged:-:0", "shell cleanup-commit:-:0", "shell cleanup-commit-id:-:0",
  ].map((t) => `${t} @integration`);
  const REMOVALS = [
    "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-",
    "shell remove:@integration:0 @-", "shell delete-branch:@integration:0 @-",
  ];

  test("the trace: the cleanup in its scope, every slice an ancestor of it, the feature branch, then the slices' worktrees and its own removed", () => {
    const { trace, result } = drive({}, integrated());
    assert.deepEqual(trace, [
      "phase finalize", ...CLEANUP, "shell caller:-:0 @-", "shell ancestry:alpha:0 @-", "shell ancestry:beta:0 @-", "shell branch:-:0 @-", ...REMOVALS, "usage",
    ]);
    assert.deepEqual(result, HAPPY_RESULT);
  });

  test("the commands name its branch, its path and the merged commit", () => {
    const { effects } = drive({}, integrated());
    const cmd = (label: string): string => shellOf(effects, label).cmd;
    assert.equal(cmd("cleanup-head:-:0"), HEAD_READ(MERGE).cmd);
    assert.equal(cmd("ancestry:alpha:0"), ANCESTRY("alpha", INTEGRATION.branch).cmd);
    assert.equal(cmd("ancestry:beta:0"), ANCESTRY("beta", INTEGRATION.branch).cmd);
    assert.equal(cmd("branch:-:0"), BRANCH("sdlc/context-flag", INTEGRATION.branch).cmd);
    assert.equal(cmd("remove:@integration:0"), REMOVE(INTEGRATION.path, INTEGRATION.branch).cmd);
    assert.equal(cmd("delete-branch:@integration:0"), DELETE_BRANCH(INTEGRATION.branch).cmd);
  });

  test("the artifacts are written and committed in it", () => {
    const { effects } = drive({}, integrated({}, { cfg: ARTIFACTS() }));
    assert.equal(writeOf(effects, "worktree").worktree, "integration");
    assert.equal(shellOf(effects, "artifacts-commit:-:0").worktree, "integration");
  });

  test("a discarded cleanup and a refused artifacts commit go back to the merged commit, only on its branch", () => {
    const { effects, result } = drive({ "cleanup-check:beta:0": shell(1), "artifacts-commit:-:0": shell(1) }, integrated({}, { cfg: ARTIFACTS() }));
    for (const label of ["cleanup-reset:-:0", "artifacts-reset:-:0"]) {
      const reset = shellOf(effects, label);
      assert.deepEqual([reset.worktree, reset.cmd], ["integration", RESET(INTEGRATION.branch, MERGE).cmd], label);
    }
    assert.equal(result.status, "completed", result.message);
  });

  test("the caller moved: the same run, one more warning", () => {
    const { trace, result } = drive({ "caller:-:0": shell(0, `${MOVED}\n`) }, integrated());
    assert.deepEqual(trace, drive({}, integrated()).trace);
    assert.deepEqual([result.status, result.worktrees, result.warnings.at(-1)], ["completed", [], `your checkout ${movedHead(HEAD, MOVED)}`]);
  });

  const NOT_REMOVED = "feature branch sdlc/context-flag created";
  const FAILURES: [string, EffectResult, string[]][] = [
    ["cleanup-head:-:0", shell(1, "", "boom"), ["checkout of the integration worktree after the cleanup exited 1: boom"]],
    ["cleanup-head:-:0", shell(0, headOut("refs/heads/other", MERGE)), [
      `cleanup: the checkout of the integration worktree left branch ${INTEGRATION.branch}; nothing was reset, every worktree and branch is kept`,
    ]],
    ["caller:-:0", err("CANCELLED", "stopped"), [
      "the caller's checkout: CANCELLED: stopped", "skipped: the ancestry checks, the feature branch sdlc/context-flag, removing the worktrees",
    ]],
    ["ancestry:alpha:0", lacks(branchOf("alpha")), [
      `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${INTEGRATION.branch} (the integration worktree)`,
      "skipped: the ancestry check of slice beta, the feature branch sdlc/context-flag, removing the worktrees",
    ]],
    ["ancestry:beta:0", lacks(branchOf("beta")), [
      `the branch ${branchOf("beta")} of slice beta is not an ancestor of ${INTEGRATION.branch} (the integration worktree)`,
      "skipped: the feature branch sdlc/context-flag, removing the worktrees",
    ]],
    ["branch:-:0", shell(128), ["the feature branch sdlc/context-flag was not created: git branch exited 128", "skipped: removing the worktrees"]],
  ];
  for (const [label, answer, lines] of FAILURES) {
    test(`${label} fails: ${lines[0].slice(0, 60)}…; nothing is removed`, () => {
      const { trace, result } = drive({ [label]: answer }, integrated());
      assert.equal(result.status, "failed");
      assert.deepEqual(result.message.split("\n"), lines);
      assert.equal(trace.some((t) => t.startsWith("shell remove")), false);
      assert.deepEqual(result.worktrees, [...KEPT, INTEGRATION_KEPT]);
    });
  }

  test("the fold and the resets that fail name the integration worktree", () => {
    const ahead = { "cleanup-head:-:0": shell(0, headOut(`refs/heads/${INTEGRATION.branch}`, MOVED)) };
    assert.equal(drive({ ...ahead, "cleanup-fold:-:0": shell(1) }, integrated()).result.message, "folding the cleanup's commits of the integration worktree exited 1");
    assert.equal(drive({ "cleanup-check:beta:0": shell(1), "cleanup-reset:-:0": shell(1) }, integrated()).result.message, "reset of the integration worktree after the cleanup exited 1");
    const late = drive({ "artifacts-commit:-:0": shell(1), "artifacts-reset:-:0": shell(1) }, integrated({}, { cfg: ARTIFACTS() }));
    assert.equal(late.result.message, "reset of the integration worktree after the artifacts exited 1");
  });

  test("its removal refused by git: kept and listed, its branch not deleted, the slices' gone; failed", () => {
    const { trace, result } = drive({ "remove:@integration:0": shell(1, "", "locked") }, integrated());
    assert.equal(trace.includes("shell delete-branch:@integration:0 @-"), false);
    assert.deepEqual(result.message.split("\n"), ["removing the integration worktree failed: git exited 1: locked", NOT_REMOVED]);
    assert.deepEqual([result.status, result.worktrees], ["failed", [INTEGRATION_KEPT]]);
  });

  test("its branch not deleted: the line names the branch, no worktree is listed", () => {
    const { result } = drive({ "delete-branch:@integration:0": shell(1, "", "locked") }, integrated());
    assert.deepEqual(result.message.split("\n"), [`the integration worktree was removed; deleting its branch ${INTEGRATION.branch} failed: git exited 1: locked`, NOT_REMOVED]);
    assert.deepEqual([result.status, result.worktrees], ["failed", []]);
  });

  test("a removal effect that fails names what it skips: the slices' worktrees left, the integration worktree, the archive", () => {
    const at = (label: string, o: Options = {}): string[] => drive({ [label]: err("CANCELLED", "stopped") }, integrated({}, o)).result.message.split("\n");
    assert.deepEqual(at("remove:alpha:0", { cfg: ARCHIVE() }), [
      "removal of the worktree of slice alpha: CANCELLED: stopped",
      "skipped: removing the worktree of slice beta, removing the integration worktree, the archive", NOT_REMOVED,
    ]);
    assert.deepEqual(at("delete-branch:beta:0"), [
      `the worktree of slice beta was removed; deleting its branch ${branchOf("beta")}: CANCELLED: stopped`, "skipped: removing the integration worktree", NOT_REMOVED,
    ]);
    assert.deepEqual(at("remove:@integration:0"), ["removal of the integration worktree: CANCELLED: stopped", NOT_REMOVED]);
    assert.deepEqual(at("delete-branch:@integration:0"), [
      `the integration worktree was removed; deleting its branch ${INTEGRATION.branch}: CANCELLED: stopped`, NOT_REMOVED,
    ]);
  });

  // An adjustment slice whose worktree opened at a moved HEAD is in no plan and holds none of the run's work.
  test("a moved-HEAD adjustment worktree: no ancestor is asked of it; it is removed after the slices', before the integration's", () => {
    const branch = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
    const worktrees = [...(accepted().worktrees ?? []), { id: "gamma", name: "slice-gamma", path: pathOf("gamma"), branch }];
    const { trace, result } = drive({}, integrated({ worktrees }));
    assert.equal(trace.some((t) => t.startsWith("shell ancestry:gamma")), false);
    assert.deepEqual(trace.filter((t) => /^shell (remove|delete-branch)/.test(t)), [
      ...REMOVALS.slice(0, 4), "shell remove:gamma:0 @-", "shell delete-branch:gamma:0 @-", ...REMOVALS.slice(4),
    ]);
    assert.equal(result.status, "completed", result.message);
    const cut = drive({ "remove:alpha:0": err("CANCELLED", "stopped") }, integrated({ worktrees }));
    assert.equal(cut.result.message.split("\n")[1], "skipped: removing the worktrees of slices beta, gamma, removing the integration worktree");
  });

  test("a sub-state's removal index past the integration worktree fails with the missing fact (a replayed state)", () => {
    const m = machineFor();
    const FIN = { cleanup: "committed", tip: CLEAN, featureBranch: "sdlc/context-flag", removed: [], problems: [], usage: null };
    const run: RunFacts = { ...initialFacts(INPUT, true), ...accepted(), ...integrated().facts } as RunFacts;
    const next = (index: number): Advance => m.advance({ phase: "finalize", run, sub: { step: "remove", fin: FIN, index } } as RunState, shell(0), defaultConfig());
    assert.equal(tag(next(2).effect as Effect), "shell delete-branch:@integration:0 @-");
    let adv = next(3);
    while (adv.effect !== null) adv = m.advance(adv.state, happyAnswer(adv.effect), defaultConfig());
    assert.equal(adv.result.message, "finalize phase: the state has no slice #4");
  });
});

describe("the integration worktree is removed only by its exact name, id and branch form (2B-2 amendments C12)", () => {
  /** The run ends failed, with no removal of `w`, which stays listed. */
  const refused = (w: SliceWorktree, line: string): void => {
    const { effects, result } = drive({}, integrated({ integration: { worktree: w, commit: MERGE } }, { cfg: NO_CLEANUP() }));
    assert.equal(effects.some((e) => e.kind === "shell" && /worktree remove|branch -D/.test(e.cmd) && (e.cmd.includes(q1(w.path)) || e.cmd.includes(q1(w.branch)))), false);
    assert.equal(result.status, "failed");
    assert.equal(result.message.split("\n")[0], line);
    assert.deepEqual(result.worktrees, [{ name: w.name, path: w.path, branch: w.branch }]);
  };
  const q1 = (s: string): string => `'${s}'`;

  for (const branch of [
    "main", "integration", "pi-extensible-workflows/integration", "pi-extensible-workflows//integration", "pi-extensible-workflows/a/b/integration",
    "other/r1/integration", "pi-extensible-workflows/r1/@integration", "pi-extensible-workflows/r1/slice-integration", "pi-extensible-workflows/r1/integration/x",
    "pi-extensible-workflows/r1/xintegration", "pi-extensible-workflows/r1/0a1b2c3d4e5f607",
  ]) {
    test(`a branch of another form (${branch}) is never removed`, () => {
      refused({ ...INTEGRATION, branch }, `the integration worktree was not removed: its branch ${branch} is not one this run created`);
    });
  }

  test("pew's 16-hex branch is removed", () => {
    const hex = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
    const { effects, result } = drive({}, integrated({ integration: { worktree: { ...INTEGRATION, branch: hex }, commit: MERGE } }, { cfg: NO_CLEANUP() }));
    assert.equal(shellOf(effects, "delete-branch:@integration:0").cmd, DELETE_BRANCH(hex).cmd);
    assert.equal(result.status, "completed", result.message);
  });

  test("another scope name under its id is refused: also the one a slice of that id would have", () => {
    for (const name of ["slice-@integration", "slice-integration", "@integration"]) {
      const w = { ...INTEGRATION, name, branch: `${PEW_BRANCH_ROOT}/r1/${name}` };
      refused(w, `the integration worktree was not removed: its branch ${w.branch} is not one this run created`);
    }
  });

  test("a branch that a slice records already goes once, with the slice's worktree", () => {
    const hex = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
    const worktrees = (accepted().worktrees ?? []).map((w) => (w.id === "beta" ? { ...w, branch: hex } : w));
    const { trace, result } = drive({}, integrated({ worktrees, integration: { worktree: { ...INTEGRATION, branch: hex }, commit: MERGE } }, { cfg: NO_CLEANUP() }));
    assert.equal(trace.includes("shell remove:@integration:0 @-"), false);
    assert.equal(result.message.split("\n")[0], `the integration worktree was not removed: slice beta records the same branch ${hex} (a duplicate record)`);
  });

  // `integration` is a valid slice id: its scope is `slice-integration`, so neither stands for the other.
  test("a slice called `integration` beside it: two worktrees, two branches, each removed once, each named for what it is", () => {
    const plan: TddPlan = { slices: [ALPHA, slice("integration")], suiteCheck: null };
    const o = integrated({}, { plan, cfg: NO_CLEANUP() });
    const happy = drive({}, o);
    assert.deepEqual(happy.trace.filter((t) => /^shell (ancestry|remove|delete-branch)/.test(t)), [
      "shell ancestry:alpha:0 @-", "shell ancestry:integration:0 @-", "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-",
      "shell remove:integration:0 @-", "shell delete-branch:integration:0 @-", "shell remove:@integration:0 @-", "shell delete-branch:@integration:0 @-",
    ]);
    assert.equal(shellOf(happy.effects, "remove:integration:0").cmd, REMOVE(pathOf("integration"), branchOf("integration")).cmd);
    assert.equal(happy.result.status, "completed", happy.result.message);
    const kept = drive({ "remove:integration:0": shell(1) }, o);
    assert.equal(kept.result.message.split("\n")[0], "removing the worktree of slice integration failed: git exited 1");
    assert.deepEqual(kept.result.worktrees, [{ name: "slice-integration", path: pathOf("integration"), branch: branchOf("integration") }]);
  });

  test("a slice's record with the integration's scope name is not one the run created", () => {
    const plan: TddPlan = { slices: [ALPHA, slice("integration")], suiteCheck: null };
    const worktrees = (accepted(plan).worktrees ?? []).map((w) => (w.id === "integration" ? { ...INTEGRATION, id: "integration" } : w));
    const { trace, result } = drive({}, { plan, facts: { worktrees }, cfg: NO_CLEANUP() });
    assert.equal(trace.includes("shell remove:integration:0 @-"), false);
    assert.equal(result.message.split("\n")[0], `the worktree of slice integration was not removed: its branch ${INTEGRATION.branch} is not one this run created`);
  });
});

describe("destructive git in a run with an integration worktree, over every way finalize ends", () => {
  const PAIRS: [string, string, string][] = [
    ["alpha", pathOf("alpha"), branchOf("alpha")], ["beta", pathOf("beta"), branchOf("beta")], ["@integration", INTEGRATION.path, INTEGRATION.branch],
  ];
  const EXTRA: typeof MATRIX = [
    ["the integration's removal fails", { "remove:@integration:0": shell(1) }, defaultConfig()],
    ["the integration's branch deletion fails", { "delete-branch:@integration:0": shell(1) }, defaultConfig()],
  ];
  for (const [name, script, cfg] of [...MATRIX, ...EXTRA]) {
    test(`${name}: resets only in its scope behind its branch guard, removals only of the run's own pairs after the feature branch, no "slice @integration"`, () => {
      const { effects, trace, result } = drive(script, integrated({}, { cfg }));
      assert.equal(trace[0], "phase finalize", "the run started");
      const shells = effects.flatMap((e) => (e.kind === "shell" ? [e] : []));
      for (const e of shells.filter((s) => s.cmd.includes("reset -q --hard") || s.cmd.includes("git clean"))) {
        assert.equal(e.worktree, "integration", e.label);
        assert.ok(e.cmd.startsWith(`[ "$(git symbolic-ref -q HEAD)" = 'refs/heads/${INTEGRATION.branch}' ] || `), e.label);
      }
      const allowed = new Map(PAIRS.flatMap(([id, path, branch]) => [[`remove:${id}:0`, REMOVE(path, branch).cmd], [`delete-branch:${id}:0`, DELETE_BRANCH(branch).cmd]]));
      const destructive = shells.filter((s) => /worktree remove|branch -D/.test(s.cmd));
      for (const e of destructive) assert.deepEqual([e.worktree, e.cmd], [null, allowed.get(e.label)], e.label);
      assert.equal(new Set(destructive.map((e) => e.label)).size, destructive.length);
      if (destructive.length > 0) assert.ok(trace.indexOf("shell branch:-:0 @-") < trace.indexOf(`shell ${destructive[0].label} @-`));
      for (const [id] of PAIRS) {
        if (trace.includes(`shell delete-branch:${id}:0 @-`)) assert.ok(trace.indexOf(`shell remove:${id}:0 @-`) < trace.indexOf(`shell delete-branch:${id}:0 @-`), id);
      }
      assert.equal(JSON.stringify([result.message, result.warnings]).includes("slice @integration"), false, result.message);
      const copied = drive(script, integrated({}, { cfg, copy: true }));
      assert.deepEqual([copied.effects, copied.result], [effects, result], "on a state copied through JSON");
    });
  }
});

/** `realRepo`, but beta starts at the launch commit like alpha, and both are merged, each with two parents, on the branch of
 * a third linked worktree `runs/integration`. */
function integratedRepo(box: GitSandbox, name: string): RealRepo & { readonly path: string; readonly merged: string } {
  const r = realRepo(box, name);
  const inB = box.git(r.wt("beta"));
  inB("reset", "-q", "--hard", r.launch);
  mkdirSync(join(r.wt("beta"), "src"), { recursive: true });
  writeFileSync(join(r.wt("beta"), "src/beta.ts"), "export const b = 2;\n");
  inB("add", "-A");
  inB("commit", "-q", "-m", "beta");
  const path = join(r.top, "runs", "integration");
  r.git("worktree", "add", "-q", "-b", INTEGRATION.branch, path, r.launch);
  const inI = box.git(path);
  for (const id of ["beta", "alpha"]) inI("merge", "-q", "--no-ff", "-m", `land ${id}`, branchOf(id));
  const merged = inI("rev-parse", "HEAD");
  const commitOf = (id: string): string => box.git(r.wt(id))("rev-parse", "HEAD");
  const slices = ["beta", "alpha"].map((id) => ({ id, commit: commitOf(id), implLines: 1, audited: false, attempts: 1, finalModel: "local/fast:high", checks: [] }));
  const facts: Partial<RunFacts> = { ...r.facts, slices, waves: 1, integration: { worktree: { ...INTEGRATION, path }, commit: merged } };
  return { ...r, beta: commitOf("beta"), facts, path, merged };
}

/** The commit `run.slices` has for a slice. */
const commitIn = (r: RealRepo, id: string): string => r.facts.slices?.find((s) => s.id === id)?.commit ?? "no such slice";

describe("a slice's accepted commit against a real repository: its branch alone does not prove that the feature branch has it", () => {
  /** The run ends failed on `line`; no feature branch, the partial branch at the accepted commit (A9), and every worktree and branch of the
   * run is still there. */
  const refused = (r: RealRepo, facts: Partial<RunFacts>, line: string, kept: string[]): void => {
    const { result, effects } = driveReal(r, NO_CLEANUP(), { facts });
    assert.equal(result.status, "failed");
    assert.equal(result.message.split("\n")[0], line);
    assert.equal(result.featureBranch, null);
    assert.deepEqual([result.partialBranch, branches(r, "sdlc/*")], ["sdlc/context-flag-partial", ["sdlc/context-flag-partial"]]);
    const accepted = { ...r.facts, ...facts };
    assert.equal(r.git("rev-parse", "sdlc/context-flag-partial"), accepted.waves === 1 ? accepted.integration?.commit : accepted.slices?.at(-1)?.commit);
    assert.equal(effects.some((e) => e.kind === "shell" && /worktree remove|branch -D/.test(e.cmd)), false);
    assert.deepEqual(branches(r, "pi-extensible-workflows/*"), kept);
    assert.equal(r.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, kept.length + 1);
  };
  const withRepo = (name: string, make: (box: GitSandbox, name: string) => RealRepo, body: (r: RealRepo, inSlice: (id: string) => ReturnType<GitSandbox["git"]>) => void): void => {
    const box = gitSandbox(`sdlc-finalize-${name}-`);
    try {
      body(make(box, name), (id) => box.git(id === "integration" ? join(box.dir, name, "runs", id) : join(box.dir, name, "runs", `slice-${id}`)));
    } finally {
      box.remove();
    }
  };

  test("integration: alpha's landing is gone and alpha's branch is back at the launch commit", () => {
    withRepo("lost-landing", integratedRepo, (r, inSlice) => {
      const commit = r.git("rev-parse", `${INTEGRATION.branch}^`);
      inSlice("integration")("reset", "-q", "--hard", commit);
      inSlice("alpha")("reset", "-q", "--hard", r.launch);
      const integration = { worktree: r.facts.integration?.worktree ?? INTEGRATION, commit };
      refused(r, { integration }, `the commit ${commitIn(r, "alpha")} of slice alpha is not an ancestor of ${INTEGRATION.branch} (the integration worktree)`,
        [INTEGRATION.branch, branchOf("alpha"), branchOf("beta")]);
    });
  });

  test("serial: beta is not stacked on alpha and alpha's branch is back at the launch commit", () => {
    withRepo("lost-stack", realRepo, (r, inSlice) => {
      inSlice("beta")("reset", "-q", "--hard", r.launch);
      inSlice("beta")("commit", "-q", "--allow-empty", "-m", "beta alone");
      inSlice("alpha")("reset", "-q", "--hard", r.launch);
      const beta = inSlice("beta")("rev-parse", "HEAD");
      const slices = (r.facts.slices ?? []).map((s) => (s.id === "beta" ? { ...s, commit: beta } : s));
      refused(r, { slices }, `the commit ${commitIn(r, "alpha")} of slice alpha is not an ancestor of ${branchOf("beta")} (slice beta)`, [branchOf("alpha"), branchOf("beta")]);
    });
  });

  test("the accepted commit landed, but the slice's branch went on: the branch is named", () => {
    withRepo("late-commit", integratedRepo, (r, inSlice) => {
      inSlice("alpha")("commit", "-q", "--allow-empty", "-m", "late");
      refused(r, {}, `the branch ${branchOf("alpha")} of slice alpha is not an ancestor of ${INTEGRATION.branch} (the integration worktree)`,
        [INTEGRATION.branch, branchOf("alpha"), branchOf("beta")]);
    });
  });

  const noBranch = (tip: string, last: string): string =>
    `the feature branch sdlc/context-flag was not created: the commit ${tip} with the accepted work is not an ancestor of ${last}`;

  test("serial: the last slice's branch is back at the commit of the one before it", () => {
    withRepo("lost-last", realRepo, (r, inSlice) => {
      inSlice("beta")("reset", "-q", "--hard", branchOf("alpha"));
      refused(r, {}, noBranch(r.beta, `${branchOf("beta")} (slice beta)`), [branchOf("alpha"), branchOf("beta")]);
    });
  });

  test("integration: its branch holds every slice, but not the accepted merge", () => {
    withRepo("lost-merge", integratedRepo, (r, inSlice) => {
      inSlice("integration")("commit", "-q", "--amend", "-m", "another merge of the same slices");
      refused(r, {}, noBranch(r.facts.integration?.commit ?? "none", `${INTEGRATION.branch} (the integration worktree)`), [INTEGRATION.branch, branchOf("alpha"), branchOf("beta")]);
    });
  });

  test("the cleanup's commit is accepted work too: the branch moved back behind it is refused, serial and integration", () => {
    for (const [name, make, scope] of [["lost-cleanup", realRepo, "beta"], ["lost-cleanup-i", integratedRepo, "integration"]] as const) {
      withRepo(name, make, (r, inSlice) => {
        const last = scope === "beta" ? `${branchOf("beta")} (slice beta)` : `${INTEGRATION.branch} (the integration worktree)`;
        const kept = [...(scope === "beta" ? [] : [INTEGRATION.branch]), branchOf("alpha"), branchOf("beta")];
        // the id is read off the reflog: it is the commit the branch is moved away from
        const back = (e: Effect): void => {
          if (e.kind === "shell" && e.label === "caller:-:0") inSlice(scope)("reset", "-q", "--hard", "HEAD^");
        };
        const { result } = driveReal(r, defaultConfig(), { after: back });
        const tip = inSlice(scope)("rev-parse", "HEAD@{1}");
        assert.equal(r.git("log", "-1", "--format=%s", tip), "sdlc(context-flag): cleanup");
        assert.equal(result.message.split("\n")[0], noBranch(tip, last));
        assert.deepEqual([result.status, branches(r, "sdlc/*"), branches(r, "pi-extensible-workflows/*")], ["failed", ["sdlc/context-flag-partial"], kept]);
      });
    }
  });

  test("a commit git does not know: git's own error, nothing created or removed", () => {
    withRepo("unknown-commit", integratedRepo, (r) => {
      const slices = (r.facts.slices ?? []).map((s) => (s.id === "alpha" ? { ...s, commit: MOVED } : s));
      refused(r, { slices }, `ancestry of slice alpha exited 128: fatal: Not a valid commit name ${MOVED}`, [INTEGRATION.branch, branchOf("alpha"), branchOf("beta")]);
    });
  });
});

describe("the integration worktree against a real repository: siblings merged, no slice's branch holds the other", () => {
  const linked = (r: RealRepo): number => r.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

  test("the feature branch is the merge of both with the cleanup and the artifacts on top; every worktree and branch of the run is gone, the caller untouched", () => {
    const box = gitSandbox("sdlc-finalize-integration-");
    try {
      const r = integratedRepo(box, "it's a \"dir\" with $HOME");
      assert.equal(r.git("rev-list", "--parents", "-n", "1", r.merged).split(" ").length, 3, "the tip has two parents");
      const { result, effects } = driveReal(r, ARTIFACTS());
      assert.equal(result.status, "completed", result.message);
      assert.equal(result.cleanup, "committed");
      assert.deepEqual(result.worktrees, []);
      assert.deepEqual(effects.map(tag).filter((t) => t.startsWith("shell ancestry")), ["shell ancestry:alpha:0 @-", "shell ancestry:beta:0 @-"]);
      assert.equal(r.git("log", "--first-parent", "--format=%s", "sdlc/context-flag"),
        "sdlc(context-flag): overview, design and plan\nsdlc(context-flag): cleanup\nland alpha\nland beta\nlaunch");
      assert.equal(r.git("rev-parse", "sdlc/context-flag~2"), r.merged);
      assert.equal(r.git("show", "sdlc/context-flag:src/alpha.ts"), "export const a = 1;");
      assert.equal(r.git("show", "sdlc/context-flag:src/beta.ts"), "export const b = 2;");
      assert.equal(r.git("branch", "--list", "pi-extensible-workflows/*"), "");
      assert.equal(existsSync(r.path) || existsSync(r.wt("alpha")) || existsSync(r.wt("beta")), false);
      assert.equal(linked(r), 1);
      assert.deepEqual([r.git("rev-parse", "HEAD"), r.git("symbolic-ref", "HEAD"), r.git("status", "--porcelain")], [r.launch, "refs/heads/main", ""]);
    } finally {
      box.remove();
    }
  });

  test("a discarded cleanup leaves the merge as it was: both slices' work is on the feature branch", () => {
    const box = gitSandbox("sdlc-finalize-integration-discard-");
    try {
      const r = integratedRepo(box, "discard");
      const { result } = driveReal(r, defaultConfig(), { agent: (cwd) => writeFileSync(join(cwd, "stray.txt"), "stray\n") });
      assert.equal(result.status, "completed", result.message);
      assert.equal(result.cleanup, "discarded");
      assert.equal(r.git("rev-parse", "sdlc/context-flag"), r.merged);
      assert.equal(r.git("ls-tree", "-r", "--name-only", "sdlc/context-flag"), ".gitignore\nsrc/alpha.ts\nsrc/beta.ts");
    } finally {
      box.remove();
    }
  });

  test("a slice that never landed: no feature branch, nothing removed", () => {
    const box = gitSandbox("sdlc-finalize-integration-missing-");
    try {
      const r = integratedRepo(box, "missing");
      box.git(r.path)("reset", "-q", "--hard", "HEAD^"); // before `land alpha`
      const { result } = driveReal(r, NO_CLEANUP());
      assert.equal(result.status, "failed");
      assert.equal(result.message.split("\n")[0], `the commit ${commitIn(r, "alpha")} of slice alpha is not an ancestor of ${INTEGRATION.branch} (the integration worktree)`);
      // the integration branch has lost alpha's landing; the partial branch is at the accepted merge, which holds it (A9)
      assert.deepEqual(branches(r, "sdlc/*"), ["sdlc/context-flag-partial"]);
      assert.equal(r.git("rev-parse", "sdlc/context-flag-partial"), r.facts.integration?.commit);
      assert.equal(r.git("merge-base", commitIn(r, "alpha"), "sdlc/context-flag-partial"), commitIn(r, "alpha"));
      assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [INTEGRATION.branch, branchOf("alpha"), branchOf("beta")]);
      assert.equal(linked(r), 4);
    } finally {
      box.remove();
    }
  });

  // Whatever the state says of its path, only a worktree on the integration branch is removed.
  test("its worktree detached, or another one at its path in the state: refused, the branch and both directories stay", () => {
    for (const name of ["detached", "foreign"]) {
      const box = gitSandbox(`sdlc-finalize-integration-${name}-`);
      try {
        const r = integratedRepo(box, name);
        const mine = join(r.top, "mine");
        r.git("worktree", "add", "-q", "-b", "mine", mine, r.launch);
        writeFileSync(join(mine, "work.txt"), "uncommitted work\n");
        if (name === "detached") box.git(r.path)("checkout", "-q", "--detach");
        const path = name === "detached" ? r.path : mine;
        const { result } = driveReal(r, NO_CLEANUP(), { facts: { integration: { worktree: { ...INTEGRATION, path }, commit: r.merged } } });
        assert.equal(result.status, "failed", name);
        assert.equal(result.message.split("\n")[0], `removing the integration worktree failed: git exited 1: ${removalStderr(`the worktree ${path} is not on ${INTEGRATION.branch}: nothing was removed`)}`);
        assert.deepEqual(result.worktrees, [{ ...INTEGRATION_KEPT, path }]);
        assert.deepEqual(branches(r, "pi-extensible-workflows/*"), [INTEGRATION.branch], "the slices' branches went, its own stays");
        assert.equal(existsSync(r.path), true);
        assert.equal(readFileSync(join(mine, "work.txt"), "utf8"), "uncommitted work\n");
        assert.equal(r.git("rev-parse", "sdlc/context-flag"), r.merged);
      } finally {
        box.remove();
      }
    }
  });
});

// ---- a finalize that was stopped: pew runs the command again that it has no answer of (0.5 resume.md, D2 and I5) ----

/** What finalize leaves: the result, the feature branch's commits by subject and tree (their ids hold the time), every ref, the
 * worktrees, and the caller's status. */
const leftBy = (r: RealRepo, result: SdlcResult): object => ({
  result, log: r.git("log", "--first-parent", "--format=%s %T", "sdlc/context-flag").split("\n"), refs: r.git("for-each-ref", "--format=%(refname)").split("\n"),
  worktrees: listed(r), status: r.git("status", "--porcelain", "--branch"),
});
/** The paths of the worktrees git knows of. */
const listed = (r: RealRepo): string[] => r.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));

/** The command of the effect `label` of a run on `r`'s facts. */
const commandOf = (r: RealRepo, label: string, facts: Partial<RunFacts> = r.facts): string =>
  shellOf(drive({ "caller:-:0": shell(0, `${r.launch}\n`) }, { facts, plan: r.plan, cfg: NO_CLEANUP() }).effects, label).cmd;

async function inRepo(name: string, body: (r: RealRepo) => Promise<void> | void, make: (box: GitSandbox, name: string) => RealRepo = realRepo): Promise<void> {
  const box = gitSandbox("sdlc-finalize-again-");
  try {
    await body(make(box, name));
  } finally {
    box.remove();
  }
}

/** A directory name that a command must quote. */
const ODD = "it's a \"dir\" with $HOME and `cmd`";

describe("a finalize that was stopped: every command may run again on the state it left", () => {
  for (const [name, make] of [["stacked slices", realRepo], ["an integration worktree", integratedRepo]] as const) {
    test(`${name}: every command run twice, the second answer taken: the end is that of a run nobody stopped`, async () => {
      const end = async (times: number): Promise<object> => {
        let left: object = {};
        await inRepo("again", (r) => {
          const walk = walkReal(r, ARTIFACTS(), {});
          let at = walk.next();
          while (at.done !== true) {
            const { e, cwd } = at.value;
            for (let i = 1; i < times; i++) r.box.sh(e.cmd, cwd);
            const x = r.box.sh(e.cmd, cwd);
            at = walk.next({ exitCode: x.status, stdout: x.stdout, stderr: x.stderr });
          }
          assert.equal(at.value.result.status, "completed", at.value.result.message);
          left = leftBy(r, at.value.result);
          left = JSON.parse(JSON.stringify(left).replaceAll(r.box.base, ""));
        }, make);
        return left;
      };
      assert.deepEqual(await end(2), await end(1));
    });
  }

  test("every command killed after each git process it starts, then run again: the same end", { timeout: 600_000 }, async () => {
    let whole: object | null = null;
    let at = 1;
    for (let cuts = 1; cuts > 0; at++) {
      cuts = 0;
      await inRepo("cut", async (r) => {
        const { box } = r;
        // a git that counts, and after its run number `at` KILLs its process group, as a machine that loses its power does
        const real = box.sh("command -v git").stdout.trim();
        const [bin, count] = [join(box.base, "bin"), join(box.base, "count")];
        mkdirSync(bin);
        writeFileSync(join(bin, "git"),
          `#!/bin/sh\nn=$(( $(cat ${q(count)}) + 1 )); echo $n >${q(count)}\n${q(real)} "$@"\ns=$?\n[ $n -ne ${at} ] || kill -KILL 0\nexit $s\n`, { mode: 0o755 });
        const walk = walkReal(r, ARTIFACTS(), {});
        let next = walk.next();
        while (next.done !== true) {
          const { e, cwd } = next.value;
          writeFileSync(count, "0\n");
          await box.exec(e.cmd, { cwd, timeoutMs: e.timeoutMs, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, TMPDIR: box.base } });
          if (Number(readFileSync(count, "utf8")) >= at) cuts++;
          next = walk.next(await box.exec(e.cmd, { cwd, timeoutMs: e.timeoutMs }));
        }
        const { result } = next.value;
        assert.equal(result.status, "completed", `after git process ${at}: ${result.message}`);
        const left: object = JSON.parse(JSON.stringify(leftBy(r, result)).replaceAll(box.base, ""));
        whole ??= left;
        assert.deepEqual(left, whole, `after git process ${at}`);
      }, integratedRepo);
    }
    assert.equal(at - 2, 5, "the artifacts' commit is the longest: add, symbolic-ref, for-each-ref, write-tree, commit");
  });
});

describe("the two commits, run again after a cut", () => {
  const MESSAGE = { cleanup: "sdlc(context-flag): cleanup", artifacts: "sdlc(context-flag): overview, design and plan" };
  type Kind = keyof typeof MESSAGE;
  interface Ready {
    readonly r: RealRepo;
    readonly git: ReturnType<GitSandbox["git"]>;
    readonly cwd: string;
    /** The effect's command, and git's own part of it: what ran before 0.5. */
    readonly cmd: string;
    readonly bare: string;
    /** Runs a text in the last worktree; `hooks`: with the repository's own. */
    run(cmd: string, hooks?: boolean): Promise<ShellOutput>;
    head(): string;
  }
  /** The last worktree as each commit finds it: the cleanup staged, or the artifacts written. */
  async function ready(kind: Kind, body: (x: Ready) => Promise<void>): Promise<void> {
    await inRepo("commit", async (r) => {
      const cfg = kind === "cleanup" ? defaultConfig() : cfgWith((c) => { c.artifacts.commit = true; c.workflows.hybrid.finalizeCleanup = false; });
      const { effects } = drive({}, { facts: r.facts, plan: r.plan, cfg });
      const cwd = r.wt("beta");
      const git = r.box.git(cwd);
      if (kind === "cleanup") {
        writeFileSync(join(cwd, "src/alpha.ts"), "export const a = 1;\n");
        git("add", "-A");
      } else {
        for (const [path, text] of Object.entries(writeOf(effects, "worktree").files)) {
          mkdirSync(dirname(join(cwd, path)), { recursive: true });
          writeFileSync(join(cwd, path), text);
        }
      }
      const { cmd } = shellOf(effects, kind === "cleanup" ? "cleanup-commit:-:0" : "artifacts-commit:-:0");
      const bare = `git add -A && git -c commit.gpgsign=false commit -q -m ${q(MESSAGE[kind])}`;
      await body({ r, git, cwd, cmd, bare, run: (c, hooks = false) => r.box.exec(c, { cwd, ...(hooks ? { env: { GIT_CONFIG_COUNT: "0" } } : {}) }), head: () => git("rev-parse", "HEAD") });
    });
  }
  /** A hook of the repository's, pre-commit unless named, which first notes that it ran in `<base>/hooks`. */
  const hook = ({ r }: Ready, body: string, name = "pre-commit"): (() => number) => {
    const ran = join(r.box.base, "hooks");
    writeFileSync(ran, "");
    mkdirSync(join(r.repo, ".git/hooks"), { recursive: true });
    writeFileSync(join(r.repo, ".git/hooks", name), `#!/bin/sh\necho ran >>${q(ran)}\n${body}\n`, { mode: 0o755 });
    return () => readFileSync(ran, "utf8").split("\n").length - 1;
  };
  const passed = (out: ShellOutput): void => assert.equal(out.exitCode, 0, JSON.stringify(out));

  for (const kind of ["cleanup", "artifacts"] as const) {
    test(`${kind}: its own commit is taken as it is: one commit on the tip, and the hooks do not run again`, async () => {
      await ready(kind, async (x) => {
        const runs = hook(x, "exit 0");
        passed(await x.run(x.cmd, true));
        const made = x.head();
        assert.deepEqual([x.git("log", "-1", "--format=%P %s"), runs()], [`${x.r.beta} ${MESSAGE[kind]}`, 1]);
        passed(await x.run(x.cmd, true));
        assert.deepEqual([x.head(), runs(), x.git("status", "--porcelain")], [made, 1, ""]);
      });
    });

    test(`${kind}: its own commit with what a hook added to it is taken too`, async () => {
      await ready(kind, async (x) => {
        const runs = hook(x, "echo hooked >hooked.txt && git add hooked.txt");
        passed(await x.run(x.cmd, true));
        const made = x.head();
        assert.equal(x.git("show", "HEAD:hooked.txt"), "hooked");
        passed(await x.run(x.cmd, true));
        assert.deepEqual([x.head(), runs()], [made, 1]);
      });
    });

    test(`${kind}: its own commit is taken whatever a hook made of its message`, async () => {
      for (const name of ["prepare-commit-msg", "commit-msg"]) {
        await ready(kind, async (x) => {
          const runs = hook(x, `{ echo "[T-1] $(cat "$1")"; echo; echo 'Change-Id: I1'; } >"$1.new" && mv "$1.new" "$1"`, name);
          passed(await x.run(x.cmd, true));
          const made = x.head();
          assert.equal(x.git("log", "-1", "--format=%P %s"), `${x.r.beta} [T-1] ${MESSAGE[kind]}`, name);
          passed(await x.run(x.cmd, true));
          assert.deepEqual([x.head(), runs()], [made, 1], name);
        });
      }
    });

    test(`${kind}: a hook that refuses, refuses again, with its words; nothing is committed`, async () => {
      await ready(kind, async (x) => {
        const runs = hook(x, "echo 'lint failed' >&2; exit 1");
        for (const _ of [1, 2]) {
          const out = await x.run(x.cmd, true);
          assert.deepEqual([out.exitCode, out.stdout, x.head()], [1, "lint failed\n", x.r.beta]);
        }
        assert.equal(runs(), 2);
      });
    });

    // pew's shells are process groups of their own: one of a pi that was killed goes on, and a resume within seconds meets it.
    test(`${kind}: the first run is still in a hook when the second one starts, and commits before it: one commit, both succeed`, { timeout: 120_000 }, async () => {
      await ready(kind, async (x) => {
        const second = q(join(x.r.box.base, "second"));
        const wait = (until: string): string => `i=0; until ${until}; do i=$((i + 1)); [ $i -lt 1000 ] || exit 9; sleep 0.05; done`;
        hook(x, `if mkdir ${q(join(x.r.box.base, "first"))} 2>/dev/null; then ${wait(`[ -e ${second} ]`)}; else : >${second}; ${wait(`[ "$(git rev-parse HEAD)" != ${x.r.beta} ]`)}; fi`);
        const first = x.run(x.cmd, true);
        while (!existsSync(join(x.r.box.base, "first"))) await new Promise((done) => setTimeout(done, 20));
        const again = await x.run(x.cmd, true);
        passed(await first);
        passed(again);
        assert.deepEqual([x.git("log", "-1", "--format=%P %s"), x.git("status", "--porcelain")], [`${x.r.beta} ${MESSAGE[kind]}`, ""]);
      });
    });

    test(`${kind}: nothing to commit, and a commit that is not the run's own, stay what git says of them`, async () => {
      const commit = (x: Ready, message: string): void => void x.git("commit", "-q", "-m", message);
      const states: [string, (x: Ready) => void][] = [
        ...(kind === "cleanup" ? [["nothing staged", (x: Ready) => void x.git("reset", "-q", "--hard")] as [string, (x: Ready) => void]] : []),
        ["the run's message, but not on the tip", (x) => { x.git("commit", "-q", "--allow-empty", "-m", "between"); x.git("commit", "-q", "--allow-empty", "-m", MESSAGE[kind]); }],
        ["the run's message, on a root", (x) => { x.git("commit", "-q", "-m", "x"); x.git("reset", "-q", "--soft", x.git("commit-tree", "HEAD^{tree}", "-m", MESSAGE[kind])); }],
        ["the run's message, on a merge", (x) => { commit(x, "x"); x.git("reset", "-q", "--soft", x.git("commit-tree", "HEAD^{tree}", "-p", x.r.beta, "-p", x.r.launch, "-m", MESSAGE[kind])); }],
        ["its own commit, the checkout detached", (x) => { commit(x, MESSAGE[kind]); x.git("checkout", "-q", "--detach"); }],
        ["its own commit, another branch checked out", (x) => { commit(x, MESSAGE[kind]); x.git("checkout", "-q", "-b", "mine"); }],
      ];
      for (const [name, make] of states) {
        await ready(kind, async (x) => {
          x.git("add", "-A");
          make(x);
          const before = [x.head(), x.git("for-each-ref"), x.git("status", "--porcelain", "--branch")];
          const wanted = await x.run(x.bare);
          assert.equal(wanted.exitCode, 1, name);
          const out = await x.run(x.cmd);
          assert.deepEqual([out.exitCode, out.stdout], [1, wanted.stdout], name);
          assert.deepEqual([x.head(), x.git("for-each-ref"), x.git("status", "--porcelain", "--branch")], before, name);
        });
      }
    });

    test(`${kind}: what is staged beside its own commit is committed, as before 0.5, and not passed over`, async () => {
      await ready(kind, async (x) => {
        passed(await x.run(x.cmd));
        const made = x.head();
        writeFileSync(join(x.cwd, "src/beta.ts"), "export const b = 3;\n");
        x.git("add", "-A");
        passed(await x.run(x.cmd));
        assert.deepEqual([x.git("rev-parse", "HEAD^"), x.git("show", "HEAD:src/beta.ts")], [made, "export const b = 3;"]);
      });
    });

    test(`${kind}: the lock of a git that was killed is git's to refuse, by name; without it the command goes on`, async () => {
      for (const lock of ["index.lock", "HEAD.lock"]) {
        await ready(kind, async (x) => {
          const path = x.git("rev-parse", "--path-format=absolute", "--git-path", lock);
          writeFileSync(path, "");
          const out = await x.run(x.cmd);
          assert.equal(out.exitCode, 128);
          assert.equal(out.stdout.match(new RegExp(`Unable to create '[^\n]*${lock}': File exists`, "g"))?.length, 1, out.stdout);
          assert.deepEqual([x.head(), existsSync(path)], [x.r.beta, true]);
          rmSync(path);
          passed(await x.run(x.cmd));
          assert.equal(x.git("rev-parse", "HEAD^"), x.r.beta);
        });
      }
    });
  }
});

describe("the feature branch, made again after a cut", () => {
  const NAME = "sdlc/context-flag";
  const command = (r: RealRepo): string => commandOf(r, "branch:-:0");

  test("the branch at the commit of the last worktree's branch is taken", async () => {
    await inRepo(ODD, (r) => {
      for (const _ of [1, 2]) assert.equal(r.box.sh(command(r), r.repo).status, 0);
      assert.equal(r.git("rev-parse", `refs/heads/${NAME}`), r.beta);
    });
  });

  test("at any other commit it is refused with git's words and code, and stays: an old branch, one that somebody moved, a last branch that went on", async () => {
    const elsewhere: [string, (r: RealRepo) => void][] = [
      ["an old one", (r) => r.git("branch", NAME, r.launch)],
      ["moved since", (r) => { r.box.sh(command(r), r.repo); r.git("branch", "-f", NAME, `${r.beta}^`); }],
      ["the last branch went on", (r) => { r.box.sh(command(r), r.repo); r.box.git(r.wt("beta"))("commit", "-q", "--allow-empty", "-m", "late"); }],
    ];
    for (const [name, make] of elsewhere) {
      await inRepo("other", (r) => {
        make(r);
        const at = r.git("rev-parse", NAME);
        const out = r.box.sh(command(r), r.repo);
        assert.deepEqual([out.status, out.stdout, out.stderr], [128, "", `fatal: a branch named '${NAME}' already exists\n`], name);
        assert.equal(r.git("rev-parse", NAME), at, name);
      });
    }
  });

  test("a branch that is there does not hide that the accepted work is not on the last branch", async () => {
    await inRepo("lost", (r) => {
      r.box.git(r.wt("beta"))("reset", "-q", "--hard", "HEAD^");
      r.git("branch", NAME, branchOf("beta"));
      const out = r.box.sh(command(r), r.repo);
      assert.deepEqual([out.status, out.stdout], [1, `${r.beta}\n`]);
    });
  });

  test("a name git cannot make, and the lock of a git that was killed, are refused with git's words", async () => {
    await inRepo("refused", (r) => {
      r.git("branch", "sdlc", r.launch);
      const beside = r.box.sh(command(r), r.repo);
      assert.equal(beside.status, 128);
      assert.match(beside.stderr, /^fatal: cannot lock ref 'refs\/heads\/sdlc\/context-flag': 'refs\/heads\/sdlc' exists/);
      r.git("branch", "-D", "sdlc");
      const lock = join(r.repo, ".git/refs/heads/sdlc/context-flag.lock");
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, "");
      const locked = r.box.sh(command(r), r.repo);
      assert.equal(locked.status, 128);
      assert.match(locked.stderr, /context-flag\.lock': File exists/);
    });
  });
});

describe("the removal of a worktree, run again after a cut (AC-13)", () => {
  const B = branchOf("beta");
  const LABEL = "remove:beta:0";
  /** What git keeps of beta's worktree beside the worktree itself. */
  const record = (r: RealRepo): string => join(r.repo, ".git/worktrees/slice-beta");
  const gone = (path: string): void => rmSync(path, { recursive: true, force: true });

  const cuts: [string, (r: RealRepo) => void][] = [
    ["nothing removed yet", () => undefined],
    ["some files gone", (r) => gone(join(r.wt("beta"), "src"))],
    ["the link to the repository gone, files left", (r) => gone(join(r.wt("beta"), ".git"))],
    ["an empty directory left", (r) => { gone(r.wt("beta")); mkdirSync(r.wt("beta")); }],
    ["the directory gone, git's record whole", (r) => gone(r.wt("beta"))],
    ["git's record without its HEAD", (r) => { gone(r.wt("beta")); gone(join(record(r), "HEAD")); }],
    ["git's record without its path", (r) => { gone(r.wt("beta")); gone(join(record(r), "gitdir")); }],
    ["all of it gone", (r) => r.git("worktree", "remove", "--force", r.wt("beta"))],
    ["its branch gone too", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); r.git("branch", "-D", B); }],
  ];
  for (const [name, cut] of cuts) {
    test(`${name}: it succeeds; the worktree is gone, git lists it no more, its branch and the others are as they were`, async () => {
      await inRepo(ODD, (r) => {
        const cmd = commandOf(r, LABEL);
        cut(r);
        const kept = branches(r, "*");
        const out = r.box.sh(cmd, r.repo);
        assert.deepEqual([out.status, out.stdout, out.stderr], [0, "", ""]);
        assert.deepEqual([existsSync(r.wt("beta")), listed(r)], [false, [r.repo, r.wt("alpha")]]);
        assert.deepEqual([branches(r, "*"), existsSync(join(r.wt("alpha"), "src/alpha.ts"))], [kept, true]);
      });
    });
  }

  test("half removed, its path in the state leading through a link: git's own spelling of the path decides", async () => {
    await inRepo("linked", (r) => {
      const link = join(r.top, "link");
      symlinkSync(join(r.top, "runs"), link);
      const path = join(link, "slice-beta");
      const worktrees = (r.facts.worktrees ?? []).map((w) => (w.id === "beta" ? { ...w, path } : w));
      const cmd = commandOf(r, LABEL, { ...r.facts, worktrees });
      gone(join(r.wt("beta"), ".git"));
      const out = r.box.sh(cmd, r.repo);
      assert.deepEqual([out.status, out.stderr, listed(r)], [0, "", [r.repo, r.wt("alpha")]]);
      assert.deepEqual([existsSync(r.wt("beta")), existsSync(link)], [false, true]);
    });
  });

  /** Every file of the repository and of the run's worktrees, and git's records of them. */
  const world = (r: RealRepo): string[] => [
    ...readdirSync(r.top, { recursive: true, encoding: "utf8" }).filter((p) => !p.startsWith("repo/.git/objects")).sort(),
    r.git("worktree", "list", "--porcelain"), r.git("for-each-ref"),
  ];
  const inB = (r: RealRepo) => r.box.git(r.wt("beta"));
  const NOT_OURS: [string, (r: RealRepo) => void][] = [
    ["on another branch", (r) => inB(r)("switch", "-q", "-c", "other")],
    ["detached", (r) => inB(r)("switch", "-q", "--detach")],
    ["on another branch, the link gone", (r) => { inB(r)("switch", "-q", "-c", "other"); gone(join(r.wt("beta"), ".git")); }],
    ["on another branch, the directory gone", (r) => { inB(r)("switch", "-q", "-c", "other"); gone(r.wt("beta")); }],
    ["detached, the directory gone", (r) => { inB(r)("switch", "-q", "--detach"); gone(r.wt("beta")); }],
    ["on a branch whose name starts with ours, the directory gone", (r) => { inB(r)("switch", "-q", "-c", `${B}x`); gone(r.wt("beta")); }],
    ["on another branch without a commit, the directory gone", (r) => { inB(r)("switch", "-q", "--orphan", "other"); gone(r.wt("beta")); }],
    ["a directory git does not know", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); mkdirSync(r.wt("beta")); writeFileSync(join(r.wt("beta"), "work.txt"), "mine\n"); }],
    ["a file git does not know", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); writeFileSync(r.wt("beta"), "mine\n"); }],
    ["a link that leads nowhere", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); symlinkSync(join(r.top, "nowhere"), r.wt("beta")); }],
    ["somebody's own repository in its place", (r) => {
      gone(r.wt("beta"));
      mkdirSync(r.wt("beta"));
      inB(r)("init", "-q", "-b", "mine");
      writeFileSync(join(r.wt("beta"), "work.txt"), "mine\n");
    }],
    ["moved: its branch is checked out in another directory", (r) => { r.git("worktree", "move", r.wt("beta"), join(r.top, "moved")); }],
    ["moved to a path that starts with its own, a directory in its place", (r) => {
      r.git("worktree", "move", r.wt("beta"), `${r.wt("beta")}2`);
      mkdirSync(r.wt("beta"));
      writeFileSync(join(r.wt("beta"), "work.txt"), "mine\n");
    }],
    ["a file in its place, git's record whole", (r) => { gone(r.wt("beta")); writeFileSync(r.wt("beta"), "mine\n"); }],
    ["a link to a directory in its place, git's record whole", (r) => { gone(r.wt("beta")); mkdirSync(join(r.top, "mine")); symlinkSync(join(r.top, "mine"), r.wt("beta")); }],
    ["a link that leads nowhere in its place, git's record whole", (r) => { gone(r.wt("beta")); symlinkSync(join(r.top, "nowhere"), r.wt("beta")); }],
    ["a bare repository in its place, git's record whole", (r) => { gone(r.wt("beta")); r.git("init", "-q", "--bare", r.wt("beta")); }],
    ["moved by hand, git's record at the old path taken by a directory", (r) => {
      r.git("worktree", "move", r.wt("beta"), join(r.top, "moved"));
      mkdirSync(r.wt("beta"));
      writeFileSync(join(r.wt("beta"), "work.txt"), "mine\n");
    }],
  ];
  for (const [name, make] of NOT_OURS) {
    test(`${name}: refused with today's words, and nothing is touched`, async () => {
      await inRepo("not-ours", (r) => {
        const cmd = commandOf(r, LABEL);
        make(r);
        const before = world(r);
        const out = r.box.sh(cmd, r.repo);
        assert.deepEqual([out.status, out.stdout, out.stderr], [1, "", `the worktree ${r.wt("beta")} is not on ${B}: nothing was removed\n`]);
        assert.deepEqual(world(r), before);
      });
    });
  }

  test("no repository to ask: git's own error, and not a worktree that is gone", async () => {
    await inRepo("nowhere", (r) => {
      const cmd = commandOf(r, LABEL);
      r.git("worktree", "remove", "--force", r.wt("beta"));
      const out = r.box.sh(cmd, r.box.home);
      assert.deepEqual([out.status, out.stderr.startsWith("fatal: not a git repository")], [128, true], out.stderr);
    });
  });

  test("a locked worktree is git's to refuse, whole or without its link: its files stay", async () => {
    for (const half of [false, true]) {
      await inRepo("locked", (r) => {
        r.git("worktree", "lock", r.wt("beta"));
        if (half) gone(join(r.wt("beta"), ".git"));
        const before = world(r);
        const out = r.box.sh(commandOf(r, LABEL), r.repo);
        assert.equal(out.status, 128);
        assert.match(out.stderr, /^fatal: cannot remove a locked working tree/);
        assert.deepEqual(world(r), before);
      });
    }
  });
});

describe("the deletion of a slice's branch, run again after a cut", () => {
  const B = branchOf("beta");
  const command = (r: RealRepo): string => commandOf(r, "delete-branch:beta:0");
  const ref = (r: RealRepo): string => join(r.repo, ".git/refs/heads", B);

  test("a branch that is gone is what the command wants; its neighbours stay", async () => {
    await inRepo("gone", (r) => {
      r.git("worktree", "remove", "--force", r.wt("beta"));
      r.git("branch", `${B}x`, r.launch);
      for (const _ of [1, 2]) assert.equal(r.box.sh(command(r), r.repo).status, 0);
      assert.deepEqual(branches(r, "*"), ["main", branchOf("alpha"), `${B}x`]);
    });
  });

  test("a branch that is still there after git refused: git's code and words", async () => {
    const refused: [string, (r: RealRepo) => void][] = [
      ["checked out somewhere", () => undefined],
      ["locked", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); writeFileSync(`${ref(r)}.lock`, ""); }],
      ["packed and locked", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); r.git("pack-refs", "--all"); writeFileSync(join(r.repo, ".git/packed-refs.lock"), ""); }],
      ["unreadable", (r) => { r.git("worktree", "remove", "--force", r.wt("beta")); writeFileSync(ref(r), ""); }],
    ];
    for (const [name, make] of refused) {
      await inRepo("refused", (r) => {
        make(r);
        const git = r.box.sh(`git branch -D ${q(B)}`, r.repo);
        const out = r.box.sh(command(r), r.repo);
        assert.deepEqual([out.status, out.stdout, out.stderr], [1, "", git.stderr], name);
        assert.notEqual(git.stderr, "", name);
        assert.equal(existsSync(ref(r)) || readFileSync(join(r.repo, ".git/packed-refs"), "utf8").includes(B), true, name);
      });
    }
  });
});


describe("the real slices phase into finalize", () => {
  test("the slices' last commit hands over: phase finalize follows its acceptance, and the run completes", () => {
    const facts: Partial<RunFacts> = { ...accepted(), slices: [], warnings: [], evidence: [] };
    const m = createMachine({ design: { ...stubSlices(facts), next: "slices" }, slices: phaseSlices, adjust: phaseAdjust, finalize: phaseFinalize });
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
    assert.deepEqual(trace.slice(from + 1, from + 4), ["shell keep:beta:0 @-", "phase finalize", "agent cleanup:-:0 @slice-beta"]);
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
  const facts: RunFacts = { ...initialFacts(INPUT, true), ...accepted() } as RunFacts;
  const FIN = { cleanup: null, tip: shaOf("beta"), featureBranch: null, removed: [], problems: [], usage: null };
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
      case "diff": return shell(0, staged(fileDiff(`src/${id}.ts`, 3) + fileDiff(`test/${id}.test.ts`, 3)));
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
      if (e.label === "languages:-:0") return shell(0, PLAN.slices.flatMap((s) => [...s.files, ...s.tests]).map((p) => `${p}\0`).join(""));
      return sliceAnswer(e, turns);
    default: return sliceAnswer(e, turns);
  }
}

// ---------------------------------------------------------------- M6.25 review: ready tests for the reviewer's surviving mutants (R01–R03, R06, R07)
describe("M6.25 review ready tests", () => {
  const EXTRA = `${PEW_BRANCH_ROOT}/r1/0123456789abcdef`;
  const GAMMA_WT = { id: "gamma", name: "slice-gamma", path: pathOf("gamma"), branch: EXTRA };
  const movedFacts = (): Partial<RunFacts> => ({ worktrees: [...(accepted().worktrees ?? []), GAMMA_WT] });

  test("R01: a ledger with entries but no answered write (ledgerFile null) commits four paths under the ledger subject", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS(), facts: { ...WITH_LEDGER, ledgerFile: null } });
    assert.equal(shellOf(effects, "artifacts-commit:-:0").cmd, ARTIFACTS_COMMIT("docs/sdlc", FOUR, "overview, design, plan and ledger").cmd);
  });

  test("R02: the end flush failed (ledgerFile stays null): the archive still holds ledger.json and ledger.md (the entries decide)", () => {
    const { effects, result } = drive({ "write launch": err("WRITE_FAILED", "disk full") }, { cfg: ARCHIVE(), facts: { ...WITH_LEDGER, ledgerFile: null } });
    assert.ok(result.warnings.some((w) => w.startsWith("final ledger write:")), result.warnings.join("\n"));
    const files = writeOf(effects, "archive").files;
    assert.equal(files["ledger.json"], ledgerJson(QLEDGER, QEVENTS));
    assert.equal(files["ledger.md"], ledgerMarkdown(QLEDGER, QEVENTS));
  });

  test("R03: a planned slice's removal that git refuses does not stop the moved-HEAD worktree's removal", () => {
    const { trace, result } = drive({ "remove:beta:0": shell(1, "", "locked\n") }, { facts: movedFacts() });
    assert.ok(trace.includes("shell remove:gamma:0 @-") && trace.includes("shell delete-branch:gamma:0 @-"), trace.join("\n"));
    assert.deepEqual(result.worktrees, [{ name: "slice-beta", path: pathOf("beta"), branch: branchOf("beta") }]);
  });

  test("R03b: a planned slice's branch deletion that git refuses does not stop the moved-HEAD worktree's removal", () => {
    const { trace } = drive({ "delete-branch:beta:0": shell(1, "", "locked\n") }, { facts: movedFacts() });
    assert.ok(trace.includes("shell remove:gamma:0 @-"), trace.join("\n"));
  });

  test("R06: the adjustment mark is the slice's last bullet, after the mechanical line", () => {
    const plan: TddPlan = { slices: [ALPHA, BETA, slice("gamma", { covers: ["AC-2"], mechanical: true })], suiteCheck: null };
    const w = writeOf(drive({}, { cfg: ARTIFACTS(), plan, facts: { adjust: "assess" } }).effects, "worktree");
    const lines = (w.files[`${ART_DIR}/plan.md`] as string).split("\n");
    assert.deepEqual(lines.slice(-4), ["- covers: AC-2", "- mechanical: yes", "- adjustment slice: yes, built on all the others", ""]);
  });

  test("R07: a proposal name written twice keeps the last text in the archive", () => {
    const proposals = [{ name: "proposals/q1.md", text: "first\n" }, { name: "proposals/q1.md", text: "second\n" }];
    const files = writeOf(drive({}, { cfg: ARCHIVE(), facts: { ...WITH_LEDGER, proposals } }).effects, "archive").files;
    assert.equal(files["proposals/q1.md"], "second\n");
  });
});

describe("M6.25 review N1/N2: blank list items and the plan's model text", () => {
  const designOf = (design: Design): string => drive({}, { cfg: ARTIFACTS(), facts: { design } }).effects
    .flatMap((e) => (e.kind === "writeFiles" && e.target === "worktree" ? [e.files[`${ART_DIR}/design.md`] as string] : []))[0];
  const planOf = (plan: TddPlan): string => drive({}, { cfg: ARTIFACTS(), plan }).effects
    .flatMap((e) => (e.kind === "writeFiles" && e.target === "worktree" ? [e.files[`${ART_DIR}/plan.md`] as string] : []))[0];

  test("N1: a whitespace-only assumption is skipped; all blank reads as `None stated.`", () => {
    const some = designOf({ ...DESIGN, assumptions: [" ", "Real one", "\n\t"] }).split("\n");
    assert.deepEqual(some.slice(some.indexOf("## Assumptions") + 1, some.indexOf("## Alternatives")), ["", "- Real one", ""]);
    const none = designOf({ ...DESIGN, assumptions: [" ", "\n"] }).split("\n");
    assert.deepEqual(none.slice(none.indexOf("## Assumptions") + 1, none.indexOf("## Alternatives")), ["", "None stated.", ""]);
  });

  test("N1: a whitespace-only alternative option is skipped", () => {
    const l = designOf({ ...DESIGN, alternatives: [{ option: "  ", whyRejected: "x" }] }).split("\n");
    assert.deepEqual(l.slice(l.indexOf("## Alternatives") + 1, l.indexOf("## Risk signals")), ["", "None.", ""]);
  });

  test("N2: plan.md's goal is one escaped line, the checks and paths are code spans", () => {
    const plan: TddPlan = {
      slices: [slice("alpha", { goal: "Do it\n# Heading *x*", check: "sh -c 'a `b`'\n# x", files: ["src/__init__.py", "a*.ts"], tests: ["t/*_a_*.ts"] })],
      suiteCheck: "node --test test/*.ts && node test/*.mjs",
    };
    const lines = planOf(plan).split("\n");
    assert.ok(lines.includes("- goal: Do it # Heading \\*x\\*"), lines.join("\n"));
    assert.ok(lines.includes("- check: ``sh -c 'a `b`' # x``"), lines.join("\n"));
    assert.ok(lines.includes("- files: `src/__init__.py`, `a*.ts`") && lines.includes("- tests: `t/*_a_*.ts`"), lines.join("\n"));
    assert.ok(lines.includes("Suite check: `node --test test/*.ts && node test/*.mjs`"), lines.join("\n"));
    assert.equal(lines.filter((l) => l.startsWith("#")).length, 2);
  });
});

describe("AC-15: a run whose only ledger content is a tier question (hasLedger)", () => {
  const ASKED: Partial<RunFacts> = {
    ledgerEvents: [{ event: "tier_question", recommended: "critical", previous: "standard", direction: "raise", approved: true }],
  };

  test("artifacts.commit: four files, ledger.md listing the event, the `… and ledger` subject", () => {
    const { effects } = drive({}, { cfg: ARTIFACTS(), facts: ASKED });
    const w = writeOf(effects, "worktree");
    assert.ok(`${ART_DIR}/ledger.md` in w.files, Object.keys(w.files).join(", "));
    assert.ok(w.files[`${ART_DIR}/ledger.md`]?.includes("- tier question: recommended critical (raise from standard): approved, the run continued at critical"));
    assert.match(shellOf(effects, "artifacts-commit:-:0").cmd, /overview, design, plan and ledger/);
  });

  test("the archive holds ledger.json with the event and ledger.md", () => {
    const files = writeOf(drive({}, { cfg: ARCHIVE(), facts: ASKED }).effects, "archive").files;
    assert.deepEqual(JSON.parse(files["ledger.json"] ?? "null"), { entries: [], events: ASKED.ledgerEvents });
    assert.ok("ledger.md" in files);
  });

  test("the end flush writes the ledger to the launch dir and the result names its ledger.md", () => {
    const { result, effects } = drive({}, { cfg: ARCHIVE(), facts: ASKED });
    assert.ok(Object.keys(writeOf(effects, "launch").files).includes("ledger.md"));
    assert.notEqual(result.ledger, null);
    assert.ok(result.ledger?.endsWith("ledger.md"));
  });
});

// ---------------------------------------------------------------- the final check: the full suite named in the call, run once at the end
describe("the final check (finalCheck in the call)", () => {
  const FINAL = "npm run all";
  const FINAL_INPUT: RunInput = { ...INPUT, finalCheck: FINAL };
  const SHELL = "shell final-check:-:0 @slice-beta";
  /** The check's own tree: on its branch, clean, at the feature branch's commit. */
  const SEES = "git symbolic-ref -q HEAD && test -z \"$(git status --porcelain)\" && test \"$(git rev-parse HEAD)\" = \"$(git rev-parse refs/heads/sdlc/context-flag)\"";

  test("AC-5: with finalCheck, one shell effect final-check:-:0 in the last slice's scope, after branch:-:0 and before the first remove:", () => {
    const { trace } = drive({}, { input: FINAL_INPUT });
    const at = trace.indexOf(SHELL);
    assert.ok(at !== -1, trace.join("\n"));
    assert.equal(trace[at - 1], "shell branch:-:0 @-");
    assert.ok(at < trace.findIndex((t) => t.startsWith("shell remove")), trace.join("\n"));
  });

  test("AC-5: with a partial branch to delete, final-check:-:0 comes directly after delete-partial:-:0", () => {
    const { trace } = drive({}, { input: FINAL_INPUT, facts: { kept: { at: [shaOf("beta")], problem: null } } });
    const at = trace.indexOf(SHELL);
    assert.ok(at !== -1, trace.join("\n"));
    assert.equal(trace[at - 1], "shell delete-partial:-:0 @-");
    assert.ok(at < trace.findIndex((t) => t.startsWith("shell remove")), trace.join("\n"));
  });

  test("AC-6: the step runs the same way whether the cleanup was committed, discarded or skipped, whether artifacts were committed or not, and whether the suite check was green or red at launch", () => {
    const cases: [string, Script, Options][] = [
      ["cleanup committed", {}, {}],
      ["cleanup discarded", { "cleanup-status:-:0": shell(0, porcelain("?? notes.txt")) }, {}],
      ["cleanup skipped", {}, { cfg: NO_CLEANUP() }],
      ["artifacts committed", {}, { cfg: ARTIFACTS() }],
      ["the suite check was red at launch (the plan has none)", {}, { plan: { slices: [ALPHA, BETA], suiteCheck: null } }],
    ];
    for (const [name, script, o] of cases) {
      const { trace, result } = drive(script, { ...o, input: FINAL_INPUT });
      assert.ok(trace.includes(SHELL), name);
      assert.equal(result.status, "completed", `${name}: ${result.message}`);
      assert.ok(result.message.endsWith("final check green."), name);
      assert.equal(result.checks.at(-1), FINAL, name);
    }
  });

  test("AC-7: the command is the check behind a forced checkout, the feature branch's commit test and CLEAN, bounded by the sum of the two bounds", () => {
    const { effects } = drive({}, { input: FINAL_INPUT });
    const e = shellOf(effects, "final-check:-:0");
    const check = userCheckCmd(FINAL, CHECK_MS);
    assert.equal(e.worktree, "slice-beta");
    assert.ok(e.cmd.includes("checkout -q --force") && e.cmd.includes(q(branchOf("beta"))), e.cmd);
    assert.ok(e.cmd.includes("refs/heads/sdlc/context-flag"), e.cmd);
    assert.ok(e.cmd.includes(GATE_CLEAN), e.cmd);
    assert.ok(e.cmd.includes("exit 125") && e.cmd.endsWith(check.cmd), e.cmd);
    assert.equal(e.timeoutMs, Math.min(GIT_TIMEOUT_MS + check.timeoutMs, MAX_TIMER_MS));
  });

  test("AC-8: in a real repository the command sees exactly the feature branch's tree although an earlier, cut run of it left a changed tracked file, a new untracked file and a detached HEAD; after a green check the worktree is on its own branch and removeCmd removes it", () => {
    const box = gitSandbox("sdlc-finalize-final-");
    try {
      const r = realRepo(box, "final");
      const walk = walkReal(r, defaultConfig(), { input: { ...INPUT, finalCheck: SEES } });
      let at = walk.next();
      let feature = "";
      let own = "";
      let asked = false;
      while (at.done !== true) {
        const { e, cwd } = at.value;
        if (e.kind === "shell" && e.label === "final-check:-:0") {
          asked = true;
          appendFileSync(join(cwd, "src/beta.ts"), "const cut = true;\n");
          writeFileSync(join(cwd, "leftover.txt"), "left over\n");
          r.box.git(cwd)("checkout", "-q", "--detach");
          feature = r.git("rev-parse", "sdlc/context-flag");
          own = r.git("rev-parse", branchOf("beta"));
        }
        const x = r.box.sh(e.cmd, cwd);
        if (e.kind === "shell" && e.label === "final-check:-:0") {
          assert.deepEqual([r.git("rev-parse", "sdlc/context-flag"), r.git("rev-parse", branchOf("beta"))], [feature, own], "the command moves no branch");
        }
        at = walk.next({ exitCode: x.status, stdout: x.stdout, stderr: x.stderr });
      }
      const { result } = at.value;
      assert.ok(asked, "the final check ran");
      assert.equal(result.status, "completed", result.message);
      assert.ok(result.message.endsWith("final check green."));
      assert.equal(existsSync(r.wt("beta")), false);
      assert.deepEqual(result.worktrees, []);
    } finally {
      box.remove();
    }
  });

  for (const [name, make] of [
    ["the feature branch was deleted", (r: RealRepo) => r.git("branch", "-D", "sdlc/context-flag")],
    ["the feature branch is at another commit", (r: RealRepo) => r.git("branch", "-f", "sdlc/context-flag", `${r.beta}^`)],
  ] as const) {
    test(`AC-9: when ${name}, the preparation fails with 125 without starting finalCheck, stderr has the reason, and the run ends as for a check that could not run`, () => {
      const box = gitSandbox("sdlc-finalize-final-");
      try {
        const r = realRepo(box, "final");
        const walk = walkReal(r, defaultConfig(), { input: { ...INPUT, finalCheck: "touch ran-final.txt" } });
        let at = walk.next();
        let feature = "";
        let out: { status: number | null; stderr: string } | null = null;
        while (at.done !== true) {
          const { e, cwd } = at.value;
          const x = r.box.sh(e.cmd, cwd);
          if (e.label === "branch:-:0") {
            make(r);
            feature = r.box.sh("git rev-parse -q --verify refs/heads/sdlc/context-flag 2>/dev/null || true", r.repo).stdout.trim();
          }
          if (e.label === "final-check:-:0") out = { status: x.status, stderr: x.stderr };
          at = walk.next({ exitCode: x.status, stdout: x.stdout, stderr: x.stderr });
        }
        const { result } = at.value;
        assert.ok(out !== null, "the final check ran");
        assert.equal(out.status, 125, out.stderr);
        assert.notEqual(out.stderr.trim(), "", "stderr has the reason");
        assert.equal(existsSync(join(r.wt("beta"), "ran-final.txt")), false, "finalCheck did not start");
        assert.equal(r.box.sh("git rev-parse -q --verify refs/heads/sdlc/context-flag 2>/dev/null || true", r.repo).stdout.trim(), feature, "the branch stayed");
        assert.equal(result.status, "failed");
        assert.equal(result.featureBranch, "sdlc/context-flag");
        assert.match(result.message, /check could not run \(exit 125\)/);
        assert.deepEqual(result.worktrees, (r.facts.worktrees ?? []).map(({ name, path, branch }) => ({ name, path, branch })));
      } finally {
        box.remove();
      }
    });
  }

  test("AC-10: a green final check is followed by the removals, the usage and the archive; the run ends completed, checks has finalCheck last, and the message says so", () => {
    const { trace, result } = drive({}, { input: FINAL_INPUT, cfg: ARCHIVE() });
    assert.equal(result.status, "completed", result.message);
    assert.equal(result.message, "Feature branch sdlc/context-flag: 2 slices accepted, cleanup committed, final check green.");
    assert.deepEqual(result.checks, [...CHECKS, FINAL]);
    const at = trace.indexOf(SHELL);
    assert.ok(at !== -1, trace.join("\n"));
    assert.deepEqual(trace.slice(at + 1), [
      "shell remove:alpha:0 @-", "shell delete-branch:alpha:0 @-", "shell remove:beta:0 @-", "shell delete-branch:beta:0 @-", "usage", "writeFiles archive @-",
    ]);
  });

  test("AC-11: a final check that exits 1 ends the run failed with the feature branch set, no partial branch and every worktree kept; after the check only the usage is read", () => {
    const { trace, result } = drive({ "final-check:-:0": shell(1, "FAIL x\n") }, { input: FINAL_INPUT });
    assert.equal(result.status, "failed");
    assert.equal(result.featureBranch, "sdlc/context-flag");
    assert.equal(result.partialBranch, null);
    assert.deepEqual(result.worktrees, KEPT);
    assert.equal(result.archive, null);
    assert.deepEqual(trace.slice(trace.indexOf(SHELL)), [SHELL, "usage"]);
  });

  test("AC-12: the message of a red final check shows why, that the launch does not run it, and the end of its output", () => {
    const { result } = drive({ "final-check:-:0": shell(1, "FAIL x\n") }, { input: FINAL_INPUT });
    assert.deepEqual(result.message.split("\n"), [
      "the final check did not pass (exited 1): npm run all",
      "It is not run at launch, so it may have been red before this run.",
      "The end of its output:",
      "FAIL x",
      "skipped: removing the worktrees",
      "feature branch sdlc/context-flag created",
    ]);
  });

  test("AC-13: every other outcome that is not green ends the run like exit 1, with this reason in the parentheses", () => {
    const cases: [string, EffectResult, string][] = [
      ["exit 124", shell(124), "timeout after 900 s"],
      ["exit 137", shell(137), "killed after at most 900 s (timeout or out of memory)"],
      ["exit 125", shell(125), "check could not run (exit 125)"],
      ["exit 126", shell(126), "check could not run (exit 126)"],
      ["exit 127", shell(127), "check could not run (exit 127)"],
      ["a null exit code", shell(null), "was ended by a signal"],
    ];
    for (const [name, answer, why] of cases) {
      const { result } = drive({ "final-check:-:0": answer }, { input: FINAL_INPUT });
      assert.equal(result.status, "failed", name);
      assert.equal(result.message.split("\n")[0], `the final check did not pass (${why}): ${FINAL}`, name);
      assert.equal(result.featureBranch, "sdlc/context-flag", name);
      assert.deepEqual(result.worktrees, KEPT, name);
    }
  });

  test("AC-14: if the shell effect itself fails or answers no shell result, the reason is its own and the message has no output part", () => {
    const cases: [string, EffectResult, string][] = [
      ["a failed effect", err("SHELL_FAILED", "spawn ENOENT"), "SHELL_FAILED: spawn ENOENT"],
      ["a value that is no shell result", ok({ no: "shell result" }), "unexpected result (a shell result)"],
    ];
    for (const [name, answer, why] of cases) {
      const { result } = drive({ "final-check:-:0": answer }, { input: FINAL_INPUT });
      assert.equal(result.status, "failed", name);
      const lines = result.message.split("\n");
      assert.equal(lines[0], `the final check did not pass (${why}): ${FINAL}`, name);
      assert.equal(lines.includes("The end of its output:"), false, name);
      assert.equal(lines.includes("It printed nothing."), false, name);
      assert.deepEqual(lines.slice(-2), ["skipped: removing the worktrees", "feature branch sdlc/context-flag created"], name);
    }
  });

  test("NEG-2: no agent is asked and no fix, retry or cleanup reset is made because of a final check that is not green, and it is never turned into a mere warning", () => {
    const { effects, result } = drive({ "final-check:-:0": shell(1) }, { input: FINAL_INPUT, cfg: ARTIFACTS() });
    assert.equal(result.status, "failed");
    assert.deepEqual(effects.filter((e) => e.kind === "agent").map((e) => e.label), ["cleanup:-:0"]);
    assert.equal(effects.some((e) => e.kind === "shell" && (e.label === "cleanup-reset:-:0" || e.label.startsWith("fix:"))), false);
    assert.deepEqual(result.warnings, [DISPLAY_WARNING, SIZE_WARNING]);
  });
});

// A simulated world for the machine's property tests (plan M1.14a): answers every effect of every phase in the shapes the
// adapter will give (spec §14.3), drives the real machine (`createMachine(PHASES)`) to its result and records the trace.
// What each effect gets is the happy answer unless a script entry or a random policy says otherwise; the replay of a trace
// feeds the recorded results, so no verdict depends on the order in which a random policy drew its numbers.
// Test support only: nothing here is a model of git, it answers by label.
import type { SdlcConfig } from "../../src/core/config.ts";
import { PHASES, createMachine } from "../../src/core/machine.ts";
import type { Machine } from "../../src/core/machine.ts";
import type { Advance, RunFacts } from "../../src/core/state.ts";
import { DISPOSITION_KINDS, QUESTION_KINDS, RISK_SIGNAL_KINDS } from "../../src/core/types.ts";
import type { Design, Effect, EffectResult, Finding, Question, Review, RiskSignal, Ruling, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../../src/core/types.ts";
import { USAGE } from "./usage-fixture.ts";
import { IntegrationRepo, runBranches } from "./wave-sim.ts";
import { overviewOf } from "./overview-fixture.ts";
import type { InnerStep } from "./wave-sim.ts";

export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1/";
export const ARCHIVE_DIR = "/archive/context-flag-r1/";
/** The sentinel of AC4's listing property: a path no prompt may repeat except the four that list the context. */
export const SENTINEL = { path: "/agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md", bytes: 4096 };
export const OVERVIEW_TEXT = overviewOf({ title: "# A --context flag", opening: "Start a run from notes: ünïcode ✓ \"quoted\" \\ back." });

export const ok = (value: unknown): EffectResult => ({ ok: true, value });
export const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
export const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });

/** A slice of the simulated world, whose files are all new unless `over` says otherwise: its listing holds none and its status calls them `??`. */
export function slice(id: string, over: Partial<Slice> = {}): Slice {
  const { files = [`src/${id}.ts`], tests = [`test/${id}.test.ts`] } = over;
  return {
    id, goal: `Do ${id}`, files, tests, check: `node --test test/${id}.test.ts`, estImplLines: 40, covers: ["AC-1", "AC-2"], creates: [...files, ...tests], ...over,
  };
}

export const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);
const CLEAN = "c1ea".repeat(10);

export function designOf(tier: Tier, riskSignals: RiskSignal[] = []): Design {
  return {
    title: "A --context flag",
    summary: "Copy each file into the launch dir and name it in the call (see /agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md).",
    design: "Parse the flags, stat the files, copy them, list them in args.startContext; the files are at /agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md.",
    requirements: [{ id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" }, { id: "AC-2", kind: "ac", text: "a missing file is an error" }],
    assumptions: [],
    alternatives: [],
    riskSignals,
    tier,
    tierRationale: "The task names no tier.",
  };
}

export interface RunInfo {
  input: RunInput;
  cfg: SdlcConfig;
  design: Design;
  plan: TddPlan;
}

export const baseInput = (over: Partial<RunInput> = {}): RunInput => ({
  task: "Add a --context flag to /sdlc-hybrid", slug: "context-flag", seed: "ab12cd34", nonce: "n-1", startContext: [SENTINEL], ...over,
});

// --- scripts ---

export type Answer = EffectResult | ((nth: number) => EffectResult);
/** Overrides by key: an agent or shell effect's label, else `phase <name>`, `evidence <label>`, `checkpoint <name>`,
 * `write <target>`, `open <worktree>`, `usage`, `runWave <index>`. `nth` counts the effect's earlier appearances (0-based). */
export type Script = Record<string, Answer>;
/** A policy asked before the happy answer: a result, or undefined to leave the effect to the happy world. */
export type Policy = (e: Effect, key: string, nth: number) => EffectResult | undefined;

/** The write of the tier record (F4): a `write launch` like the overview's. */
export const isTierRecord = (e: Effect): boolean => e.kind === "writeFiles" && "tier.json" in e.files;

export function keyOf(e: Effect): string {
  switch (e.kind) {
    case "agent":
    case "shell": return e.label;
    case "phase": return `phase ${e.name}`;
    case "evidence": return `evidence ${e.label}`;
    case "checkpoint": return `checkpoint ${e.name}`;
    case "writeFiles": return `write ${e.target}`;
    case "openWorktree": return `open ${e.worktree}`;
    case "usage": return "usage";
    case "runWave": return `runWave ${e.waveIndex}`;
  }
}

const porcelain = (...entries: string[]): string => entries.map((e) => `${e}\u0000`).join("");
const zPaths = (...paths: string[]): string => paths.map((p) => `${p}\u0000`).join("");
const headOut = (ref: string, head: string): string => `${ref}\n${head}\n1\n`;
/** The tree the staged diff read prints on its first line (v0.2.1, spec §3 R3 (e): `git write-tree` of the index the gates
 * review, which the commit must find again), 40 hex digits. */
export const REVIEWED_TREE = "7e57".repeat(10);
/** The command that brings the partial branch to `start` (launch HEAD `HEAD`), from the commits `put` where the run put it, if any. */
export const partialCmd = (start: string, put: readonly string[] = []): string =>
  `b='refs/heads/sdlc/context-flag-partial'; at() { if git symbolic-ref -q "$b" >/dev/null; then echo symref; else git rev-parse -q --verify "$b^{commit}" || [ $? -eq 1 ] || echo '?'; fi; }; ` +
  `case $(at) in '${start}') ;; ${put.length === 0 ? "" : `${put.map((c) => `'${c}'`).join(" | ")}) git branch -f 'sdlc/context-flag-partial' '${start}';; `}` +
  `symref) false;; *) git branch 'sdlc/context-flag-partial' '${start}';; esac || { s=$?; a=$(at); [ "$a" = '${start}' ] || { ` +
  `[ -z "$a" ] || { printf '%s\\n' "$a"; git rev-list '${start}' '^${HEAD}' "^$a" 2>/dev/null || echo '?'; }; exit $s; }; }`;
/** The warning of a run that has the partial branch and does not know whether git brought it to `tip`; `first`: whether git made it. */
export const partialUnknown = (why: string, tip: string, first = false): string =>
  `it is not known whether partial branch sdlc/context-flag-partial was ${first ? "created" : `moved to commit ${tip}`}: ${why}; commit ${tip} holds every accepted slice`;
/** The warning when git, in the end, has no branch where the run had put it, and makes none. */
export const partialGone = (why: string, tip: string): string =>
  `partial branch sdlc/context-flag-partial is gone and was not created again: ${why}; commit ${tip} holds every accepted slice`;
/** The stdout of the staged diff read (label `diff:`): the tree, then the diff. A fix's read (`fix-diff:`) prints the diff alone. */
export const staged = (diff: string, tree: string = REVIEWED_TREE): string => `${tree}\n${diff}`;
export const fileDiff = (path: string, lines: number): string =>
  [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`),
  ].join("\n") + "\n";

/** The machine's ids a consult prompt asks for (`… for each asked id (q1, q2), …`, `core/guardian.ts`), in its order. */
export function askedIds(prompt: string): string[] {
  const m = /each asked id \(([^)]*)\)/.exec(prompt);
  return m === null ? [] : m[1].split(", ");
}

/** A queue or assess-only batch prompt (`queuePrompt`, `core/guardian.ts`): the ids it sends, whether it may set `adjustment` (the
 * last batch, an adjustment allowed), and the ids earlier batches disposed `adjustment` (which that `adjustment` must cover). */
export function queueBatch(prompt: string): { ids: string[]; settable: boolean; earlier: string[] } {
  const ids = /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(prompt)?.[1].split(", ") ?? [];
  const settable = prompt.includes("This is the last batch: set `adjustment`");
  const earlier = /so yours must cover them: (q[0-9]+(?:, q[0-9]+)*)\./.exec(prompt)?.[1].split(", ") ?? [];
  return { ids, settable, earlier };
}

const NO_FLAGS = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
/** An S1 ruling the guardian answers itself (spec §5.6), on the machine's id `qid`. */
export const s1Ruling = (qid: string, over: Partial<Ruling> = {}): Ruling => ({
  id: qid, shiftTier: 1, flags: { ...NO_FLAGS }, addPaths: [], baseline: "the design's reading", decision: "the worker's default",
  answer: `Keep your default for ${qid}.`, assessment: "[verified: code] within the design", escalate: false, escalateReason: "",
  reversibility: "easy", impactedIds: [], options: [], wouldChange: "", ...over,
});

/** A queue or assess-only batch answered (M6.26, M6.22 review L2): an S1 ruling (or `over`'s) and the disposition `disposition(id)`
 * for each id the prompt sends; `adjustment` set iff the batch may set it and some id of this or an earlier batch is disposed
 * `adjustment`, then with exactly those ids. */
export function queueRulingAnswer(
  prompt: string, disposition: (id: string) => (typeof DISPOSITION_KINDS)[number] = () => "backlog", over: (id: string) => Partial<Ruling> = () => ({}), tokens: number | null = 1000,
): EffectResult {
  const b = queueBatch(prompt);
  const dispositions = b.ids.map((id) => ({ id, disposition: disposition(id), why: `why ${id}` }));
  const adjusting = [...b.earlier, ...dispositions.filter((d) => d.disposition === "adjustment").map((d) => d.id)];
  const adjustment = b.settable && adjusting.length > 0 ? { goal: "Do what the workers asked in passing", rationale: "queued questions", ids: adjusting } : null;
  return { ok: true, value: { rulings: b.ids.map((id) => s1Ruling(id, over(id))), dispositions, adjustment }, contextTokens: tokens };
}

/** What the happy world answers; `plan` is what the plan agent returns, `tier` what the design agent proposes. A guardian
 * answers every asked id with an S1 ruling, and every id of a queue or assess-only batch with an S1 ruling disposed `backlog`
 * (M6.26); the owner says Yes to every shift proposal. A wave is not answered here: whoever drives the machine runs its branches
 * (`runBranches`). `repo`: what the integration branch holds, for a world that outlives a process. */
export function happyWorld(info: { plan: TddPlan; design: Design }, turns: Map<string, number>, repo: IntegrationRepo = new IntegrationRepo(HEAD)) {
  return (e: Effect): EffectResult => {
    const landing = repo.answer(e);
    if (landing !== undefined) return landing;
    switch (e.kind) {
      case "phase":
      case "evidence": return ok(null);
      case "usage": return ok({ usage: USAGE, usageError: null });
      case "runWave": throw new Error("the happy world has no answer for runWave: its branches are to be run");
      case "checkpoint": return ok({ approved: e.name === "sdlc-approve-design" || e.name.startsWith("sdlc-shift-"), viewWarning: null });
      case "openWorktree": return ok({ path: `/runs/r1/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
      case "writeFiles": {
        const dir = e.target === "launch" ? LAUNCH_DIR : e.target === "archive" ? ARCHIVE_DIR : `/runs/r1/${e.worktree ?? "?"}/`;
        return ok({ dir, files: Object.keys(e.files).map((k) => `${dir}${k}`) });
      }
      case "agent":
        switch (e.step) {
          case "recon": return ok("The repo has a command parser.");
          case "design": return ok(structuredClone(info.design));
          case "brief": return ok({ overview: OVERVIEW_TEXT });
          case "plan": return ok(structuredClone(info.plan));
          case "plan_review":
          case "pre_review":
          case "final_review":
          case "audit": return ok({ verdict: "pass", findings: [] });
          case "implement":
          case "fix": {
            const n = (turns.get(e.label) ?? 0) + 1;
            turns.set(e.label, n);
            return ok({ claimedPassed: false, summary: n === 1 ? "wrote the tests" : "implemented" });
          }
          case "guardian":
            if (e.schema === "queueRuling") return queueRulingAnswer(e.prompt);
            return { ok: true, value: { rulings: askedIds(e.prompt).map((id) => s1Ruling(id)) }, contextTokens: 1000 };
          default: return ok("Removed two debug lines.");
        }
      case "shell": {
        const [kind, id] = e.label.split(":");
        switch (kind) {
          case "launch-head":
          case "slice-head": return shell(0, `${HEAD}\n`);
          // The plan-time score agrees with the design's tier (an empty tree scores low; a failed read is undecided, so critical),
          // so that the happy world asks no tier question; a test that wants one overrides the read.
          case "score-tree": return info.design.tier === "critical" ? shell(1, "", "fatal: no tree\n") : shell(0);
          case "baseline":
          case "check":
          case "suite":
          case "cleanup-check":
          case "cleanup-suite": return shell(0, "ok\n");
          case "red-check": return shell(1, "FAIL: nothing implemented\n");
          case "verify":
          case "head": return shell(0, headOut(`refs/heads/${branchOf(id)}`, /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "?"));
          case "status": return shell(0, porcelain(`?? src/${id}.ts`, `?? test/${id}.test.ts`));
          case "diff": return shell(0, staged(fileDiff(`src/${id}.ts`, 3) + fileDiff(`test/${id}.test.ts`, 3)));
          case "fix-diff": return shell(0, fileDiff(`src/${id}.ts`, 3) + fileDiff(`test/${id}.test.ts`, 3));
          case "commit-id": return shell(0, `${shaOf(id)}\n`);
          case "cleanup-head": {
            const base = /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "?";
            return shell(0, headOut(`refs/heads/pi-extensible-workflows/r1/${e.worktree ?? "?"}`, base));
          }
          case "cleanup-status": return shell(0, porcelain(" M src/alpha.ts"));
          case "cleanup-staged": return shell(0, zPaths("src/alpha.ts"));
          case "cleanup-commit-id": return shell(0, `${CLEAN}\n`);
          case "caller": return shell(0, `${HEAD}\n`);
          default: return shell(0);
        }
      }
    }
  };
}

// --- the driver ---

/** An effect of the machine with its answer; `inner`: the effects of a wave's branches with theirs, in the order they ran. */
export interface Step {
  effect: Effect;
  result: EffectResult;
  /** The facts of the state that waited for the answer. */
  run: RunFacts;
  inner?: InnerStep[];
}

export interface Trace {
  info: RunInfo;
  steps: Step[];
  effects: Effect[];
  result: SdlcResult;
  /** The facts the run ended with (its last state's). */
  run: RunFacts;
}

/** The branches' steps of the wave that asked for `e`, by branch, each branch's in its order. */
export const branchSteps = (t: Trace, e: Effect): InnerStep[] =>
  [...(t.steps.find((s) => s.effect === e)?.inner ?? [])].sort((a, b) => (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0));

/** The run's effects with those of its branches, which follow their wave. */
export const allEffects = (t: Trace): Effect[] => t.effects.flatMap((e) => (e.kind === "runWave" ? [e, ...branchSteps(t, e).map((s) => s.effect)] : [e]));

const MAX_EFFECTS = 600;

/** Freezes a value and all it holds: a machine that writes into its input, its config or a result fails with a TypeError. */
export function deepFreeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

/** Runs the real machine; each effect is answered by `answer`. A `runWave` it leaves undefined is run: `answer` then answers the
 * effects of the branches, in the order `pick` chooses (`pick(n)`: which of the n branches still running takes the next one;
 * the first, when none is given). Returns the trace and the result. */
export function runMachine(
  info: RunInfo, answer: (e: Effect, key: string, nth: number) => EffectResult | undefined, copyState = false, m: Machine = createMachine(PHASES), pick: (n: number) => number = () => 0,
): Trace {
  deepFreeze(info.input);
  deepFreeze(info.cfg);
  deepFreeze(info.design);
  deepFreeze(info.plan);
  const seen = new Map<string, number>();
  const steps: Step[] = [];
  const opened = new Map<string, { path: string; branch: string }>();
  const given = (e: Effect): EffectResult | undefined => {
    const key = keyOf(e);
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    return deepFreeze(answer(e, key, nth));
  };
  const sure = (e: Effect, r: EffectResult | undefined): EffectResult => {
    if (r === undefined) throw new Error(`no answer for ${keyOf(e)}`);
    return r;
  };
  let adv: Advance = m.start(info.input, info.cfg);
  while (adv.effect !== null) {
    if (steps.length >= MAX_EFFECTS) throw new Error(`the run does not end after ${MAX_EFFECTS} effects`);
    const e = adv.effect;
    const known = given(e);
    const wave = e.kind === "runWave" && known === undefined ? runBranches(e, opened, (x) => sure(x, given(x)), pick) : undefined;
    const result = wave === undefined ? sure(e, known) : deepFreeze(wave.result);
    steps.push({ effect: e, result, run: adv.state.run, ...(wave === undefined ? {} : { inner: wave.inner }) });
    if (e.kind === "openWorktree" && result.ok) opened.set(e.worktree, result.value as { path: string; branch: string });
    const state = copyState ? JSON.parse(JSON.stringify(adv.state)) : adv.state;
    adv = m.advance(state, result, info.cfg);
  }
  return { info, steps, effects: steps.map((s) => s.effect), result: adv.result, run: adv.state.run };
}

/** A scripted run: the script's entries first, then the policy, then the happy world. The branches of a wave interleave by `seed`. */
export function runScripted(info: RunInfo, script: Script = {}, policy?: Policy, seed = 1, repo?: IntegrationRepo, m?: Machine): Trace {
  const happy = happyWorld(info, new Map(), repo);
  const rng = new Rng(seed);
  return runMachine(info, (e, key, nth) => {
    if (Object.hasOwn(script, key)) {
      const a = script[key];
      return typeof a === "function" ? a(nth) : a;
    }
    return policy?.(e, key, nth) ?? (e.kind === "runWave" ? undefined : happy(e));
  }, false, m, (n) => rng.int(0, n - 1));
}

/** The recorded results of a trace, fed to a fresh machine in order (a replay). */
export function replay(trace: Trace, copyState = false, m?: Machine): Trace {
  let i = 0;
  return runMachine(trace.info, () => trace.steps[i++]?.result ?? err("REPLAY", "the replay asked for more effects than the run had"), copyState, m);
}

// --- randomness: mulberry32, seeded, no dependency ---

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
}

/** 0 to 4 random risk signals of random kinds (a kind may repeat), the half of the draws none: the design agent's
 * `riskSignals` of a generated run (spec §5.1; M6.7 review F4). */
export function randomRiskSignals(rng: Rng): RiskSignal[] {
  if (rng.chance(0.5)) return [];
  return Array.from({ length: rng.int(1, 4) }, (_, i) => ({
    signal: rng.pick(RISK_SIGNAL_KINDS), path: `src/signal${i}.ts:${rng.int(1, 99)}`, why: "a generated reason",
  }));
}

const MESSAGES = ["a path with a blank is not quoted", "one assertion too few", "the error is swallowed", "a missing await"];
const blockerReview = (rng: Rng, file: string): Review => {
  const findings: Finding[] = [{ severity: rng.pick(["blocker", "major"] as const), file, message: rng.pick(MESSAGES) }];
  if (findings[0].severity === "major") findings.push({ severity: "blocker", file, message: rng.pick(MESSAGES) });
  return { verdict: rng.chance(0.5) ? "fail" : "pass", findings };
};

/** A review that passes and leaves one to three findings behind, at least one of them a major. */
export function leavingReview(rng: Rng, file: string): Review {
  const more = Array.from({ length: rng.int(0, 2) }, () => rng.pick(["major", "minor"] as const));
  return { verdict: "pass", findings: [...more, "major" as const].map((severity) => ({ severity, file, message: rng.pick(MESSAGES) })) };
}

/** A random policy: reviews, checks and commits fail now and then, an owner may reject, any effect may fail outright.
 * `rate` scales every probability. */
export function chaosPolicy(rng: Rng, rate = 1): Policy {
  const p = (x: number): number => Math.min(1, x * rate);
  return (e, _key, _nth) => {
    if (e.kind === "usage") return rng.chance(p(0.05)) ? err("USAGE", "the meter is unreadable") : undefined;
    // The plan-time score reads, evidence and tier record are exempt and draw nothing, so the generated runs' random stream stays what it was.
    if ((e.kind === "shell" && e.label.startsWith("score-")) || (e.kind === "evidence" && e.label === "score") || isTierRecord(e)) return undefined;
    if (rng.chance(p(0.012))) return err("EFFECT_FAILED", `random failure of ${keyOf(e)}`);
    switch (e.kind) {
      case "checkpoint":
        return e.name === "sdlc-approve-design"
          ? ok({ approved: rng.chance(0.92), viewWarning: rng.chance(0.3) ? "no display" : null })
          : ok({ approved: rng.chance(0.5), viewWarning: null });
      case "agent": {
        const id = e.label.split(":")[1] ?? "alpha";
        if ((e.step === "implement" || e.step === "fix") && rng.chance(p(0.01))) return err("AGENT_TIMEOUT", "the agent timed out");
        if (e.step === "plan_review") return rng.chance(p(0.2)) ? ok(blockerReview(rng, "docs/plan.md")) : undefined;
        if (e.step === "pre_review" || e.step === "final_review" || e.step === "audit") {
          return rng.chance(p(0.3)) ? ok(blockerReview(rng, `src/${id}.ts`)) : undefined;
        }
        return undefined;
      }
      case "shell": {
        const [kind] = e.label.split(":");
        if ((kind === "head" || kind === "cleanup-head") && rng.chance(p(0.04))) {
          const ref = kind === "head" ? `refs/heads/${branchOf(e.label.split(":")[1])}` : `refs/heads/pi-extensible-workflows/r1/${e.worktree ?? "?"}`;
          return shell(0, `${ref}\n${"cd".repeat(20)}\n1\n`); // HEAD one commit past the base
        }
        if (kind === "check" && rng.chance(p(0.01))) return shell(null, "", "timed out\n");
        if (kind === "red-check") return rng.chance(p(0.1)) ? shell(0, "ok\n") : undefined;
        if (kind === "check" || kind === "cleanup-check") return rng.chance(p(0.1)) ? shell(1, "FAIL: assertion\n") : undefined;
        if (kind === "suite" || kind === "cleanup-suite") return rng.chance(p(0.06)) ? shell(1, "FAIL: regression\n") : undefined;
        if (kind === "commit" || kind === "cleanup-commit") return rng.chance(p(0.08)) ? shell(1, "", "fatal: cannot commit\n") : undefined;
        if (kind === "baseline") return rng.chance(p(0.05)) ? shell(1, "FAIL\n") : undefined;
        return undefined;
      }
      default: return undefined;
    }
  };
}

// --- the language listing (spec §6, M6.19) ---

/** The kinds of answer `randomLanguageListing` gives, for a coverage count. */
export const LISTING_KINDS = ["empty", "unknown", "languages", "over_cap", "git_failed", "signal", "effect_failed"] as const;
export type ListingKind = (typeof LISTING_KINDS)[number];

const LISTED: Record<string, string[]> = {
  rust: ["Cargo.toml", "src/lib.rs"],
  nix: ["flake.nix", "nix/pkgs.nix"],
  typescript: ["tsconfig.json", "web/a.ts"],
};
const NOISE = ["README.md", "docs/design.md", "Makefile", "weird name\n.txt"];

/** The answer to `languages:-:0` (`git ls-files -z` under the 1 MiB read wrapper) of a generated run: mostly a listing of
 * tracked files of none to three languages (a manifest alone, a source file alone or both), now and then a failure of each
 * kind the machine tolerates (over the cap, git's exit, a signal, the effect). The kind is returned for a coverage count. */
export function randomLanguageListing(rng: Rng): { kind: ListingKind; result: EffectResult } {
  const nul = (paths: string[]): string => paths.map((p) => `${p}\0`).join("");
  if (rng.chance(0.2)) {
    const kind = rng.pick(["over_cap", "git_failed", "signal", "effect_failed"] as const);
    switch (kind) {
      case "over_cap": return { kind, result: shell(125, "", "") };
      case "git_failed": return { kind, result: shell(rng.pick([1, 2, 128]), rng.chance(0.5) ? nul(["Cargo.toml"]) : "", rng.chance(0.7) ? "fatal: not a git repository\n" : "") };
      case "signal": return { kind, result: shell(null, "", "") };
      case "effect_failed": return { kind, result: err("SHELL_FAILED", "spawn error") };
    }
  }
  if (rng.chance(0.15)) return { kind: "empty", result: shell(0, "", "") };
  const noise = NOISE.filter(() => rng.chance(0.5));
  const langs = Object.keys(LISTED).filter(() => rng.chance(0.5));
  if (langs.length === 0) return { kind: "unknown", result: shell(0, nul(noise.length > 0 ? noise : ["README.md"]), "") };
  const paths = langs.flatMap((l) => LISTED[l].filter(() => rng.chance(0.7)));
  if (paths.length === 0) paths.push(LISTED[langs[0]][0]);
  return { kind: "languages", result: shell(0, nul([...noise, ...paths]), "") };
}

// --- worker questions and the guardian (spec §3 R7, §5.6; M6.21a) ---

/** What `questionPolicy` gave, counted per run for the coverage of the generated runs. */
export interface AskLog {
  /** Implement results with a blocking question, with a non-blocking one only, and review answers with a question. */
  blocking: number;
  nonBlocking: number;
  review: number;
  /** The guardian's answers by kind. */
  guardian: Record<GuardianAnswer, number>;
  /** The slices whose worker edits `extra` from now on: a scope ruling (`s2_scope`, `s3_scope`) answered one of their
   * questions (M6.21b). The world edits it whether or not the ruling extended the slice: the scope gate decides. */
  touched: string[];
  /** The path its scope rulings add and their askers' workers edit: of the slices' own language (`EXTRA_PATH`) or of another (`EXTRA_PATH_NIX`: other guides). */
  extra: string;
  /** The guardian's answers to queue and assess-only batches by kind (M6.26). */
  queue: Record<QueueAnswer, number>;
  /** The adjustment slice's planner and open (M6.26): a valid one-slice plan, an invalid plan, an open refused
   * (`WORKTREE_FAILED`), a HEAD read that moved. */
  adjust: Record<AdjustAnswer, number>;
}
export const QUEUE_ANSWERS = ["ruled", "owner", "invalid", "agent_failed", "agent_timeout", "fatal"] as const;
export type QueueAnswer = (typeof QUEUE_ANSWERS)[number];
export const ADJUST_ANSWERS = ["planned", "invalid_plan", "worktree_failed", "moved_head"] as const;
export type AdjustAnswer = (typeof ADJUST_ANSWERS)[number];
/** The adjustment slice the generated runs' planner answers (`plan:-:adj`, spec §5.6 (4)): one slice, its own paths. */
export const ADJ_SLICE_ID = "adj";
const MOVED_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
/** How a generated run's guardian and world answer the phase adjust (M6.26): the share of queue and assess-only batches that
 * fail (an agent failure, a timeout, an answer that does not decode; a fatal code now and then), the share of adjustment
 * slices that cannot be opened (half refused, half a moved HEAD), the share of invalid adjustment plans. */
export interface AdjustRates {
  queueFailure: number;
  unopenable: number;
  invalidPlan: number;
}
export const ADJUST_RATES: AdjustRates = { queueFailure: 0.15, unopenable: 0.2, invalidPlan: 0.1 };
export const GUARDIAN_ANSWERS = ["s1", "s2", "s2_scope", "s3", "s3_scope", "escalate", "invalid", "agent_failed", "agent_timeout", "fatal"] as const;
export type GuardianAnswer = (typeof GUARDIAN_ANSWERS)[number];
const zeros = <K extends string>(ks: readonly K[]): Record<K, number> => Object.fromEntries(ks.map((k) => [k, 0])) as Record<K, number>;
export const emptyAskLog = (extra: string = EXTRA_PATH): AskLog => ({
  blocking: 0, nonBlocking: 0, review: 0, guardian: zeros(GUARDIAN_ANSWERS), touched: [], extra, queue: zeros(QUEUE_ANSWERS), adjust: zeros(ADJUST_ANSWERS),
});
/** The path a scope ruling of the generated runs adds (spec §5.6 Applying), and that its asker's worker then edits: a source file of
 * the plan's own language, or (`EXTRA_PATH_NIX`, drawn per run, M6.21b review M2) one of another, which brings its guides to the gates. */
export const EXTRA_PATH = "src/extra.ts";
export const EXTRA_PATH_NIX = "nix/extra.nix";
export const EXTRA_PATHS: readonly string[] = [EXTRA_PATH, EXTRA_PATH_NIX];
/** The asking slice of a consult prompt: its worktree `/runs/r1/slice-<id>` (`consultPrompt`, `core/guardian.ts`). */
export function askingSlice(prompt: string): string | null {
  return /^The asking slice's worktree [^\n]*: \S*\/slice-([^\s/]+)$/m.exec(prompt)?.[1] ?? null;
}

const QUESTION_HANDLES = ["unit", "naming", "error-path", "scope-x", "order"];
const QUESTION_TEXTS = ["Seconds or milliseconds?", "Which name does the flag get?", "Throw or return null on a missing file?", "May I touch src/extra.ts?"];
/** A random question; `nth` ≠ null makes its text one of its own (no twin to merge with: a chatty run's many entries). */
function randomQuestion(rng: Rng, blocking: boolean, nth: number | null = null): Question {
  return {
    id: rng.pick(QUESTION_HANDLES), blocking, kind: rng.pick(QUESTION_KINDS), question: `${rng.pick(QUESTION_TEXTS)}${nth === null ? "" : ` (${nth})`}`,
    evidence: rng.chance(0.5) ? "src/alpha.ts:3" : "", proposedDefault: "keep the design's reading",
  };
}
const ANSWER_WEIGHTS: readonly [GuardianAnswer, number][] = [
  ["s1", 55], ["s2", 8], ["s2_scope", 8], ["s3", 8], ["s3_scope", 6], ["escalate", 4], ["invalid", 6], ["agent_failed", 7], ["agent_timeout", 4], ["fatal", 2],
];
function pickAnswer(rng: Rng): GuardianAnswer {
  let x = rng.next() * ANSWER_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  for (const [k, w] of ANSWER_WEIGHTS) if ((x -= w) < 0) return k;
  return "s1";
}

/** A random policy for the questions of a generated run, from its own stream: an implement turn now and then asks (one or two
 * questions, blocking or not; an answer send asks again more often, so that the round cap is reached), a review gate now and
 * then passes with a non-blocking question, and the guardian answers a consult with rulings of every route, an answer that
 * does not decode, an agent failure or a fatal code, with a context size that sometimes calls for a rotation. Undefined:
 * the happy world answers. The fix turn asks as the implement turns do (M6.21b); a scope ruling adds `log.extra` (S2 by its
 * flags, or S3 by the guardian's tier: the owner's), and its asker's slice is noted in `log.touched`. The phase adjust's effects
 * are `adjustPolicy`'s, from `opts.adjust`'s stream (M6.26); a `chatty` run's workers and reviewers ask more, and more
 * non-blocking questions, so that the queue consult sends several batches. */
export function questionPolicy(rng: Rng, log: AskLog, opts: { adjust?: Rng; rates?: AdjustRates; chatty?: boolean } = {}): Policy {
  const answerAdjust = adjustPolicy(opts.adjust ?? rng, log, opts.rates ?? ADJUST_RATES);
  const chatty = opts.chatty === true;
  let asked = 0; // a chatty run's questions so far: most get a text of their own
  return (e, key, nth) => {
    const adjusted = answerAdjust(e, key, nth);
    if (adjusted !== undefined) return adjusted;
    if (e.kind !== "agent") return undefined;
    if (e.step === "implement" || e.step === "fix") {
      const answered = e.prompt.startsWith("Answers to your questions:");
      if (!rng.chance(answered ? 0.35 : chatty ? 0.6 : 0.12)) return undefined;
      const questions = Array.from({ length: rng.int(1, chatty ? 4 : 2) }, () => randomQuestion(rng, rng.chance(chatty ? 0.1 : 0.6), chatty && rng.chance(0.7) ? ++asked : null));
      if (questions.some((q) => q.blocking)) log.blocking++;
      else log.nonBlocking++;
      return ok({ claimedPassed: false, summary: "asking before going on", questions });
    }
    if (e.step === "pre_review" || e.step === "final_review" || e.step === "audit") {
      if (!rng.chance(chatty ? 0.3 : 0.1)) return undefined;
      log.review++;
      return ok({ verdict: "pass", findings: [], questions: [randomQuestion(rng, rng.chance(0.3))] });
    }
    if (e.step !== "guardian" || e.schema === "queueRuling") return undefined;
    const kind = pickAnswer(rng);
    log.guardian[kind]++;
    const tokens = rng.pick([null, 1000, 120000]);
    const all = (over: Partial<Ruling>): EffectResult => ({ ok: true, value: { rulings: askedIds(e.prompt).map((id) => s1Ruling(id, over)) }, contextTokens: tokens });
    const touch = (): void => {
      const id = askingSlice(e.prompt);
      if (id !== null && !log.touched.includes(id)) log.touched.push(id);
    };
    switch (kind) {
      case "s1": return all({});
      case "s2": return all({ shiftTier: 2, flags: { ...NO_FLAGS, changesDesign: true } });
      case "s2_scope":
        touch();
        return all({ shiftTier: 2, flags: { ...NO_FLAGS, needsScope: true }, addPaths: [{ path: log.extra, role: "file" }] });
      case "s3_scope":
        touch();
        return all({ shiftTier: 3, flags: { ...NO_FLAGS, needsScope: true }, addPaths: [{ path: log.extra, role: "file" }] });
      case "s3": return all({ shiftTier: 3, flags: { ...NO_FLAGS, changesAcceptance: true } });
      case "escalate": return all({ escalate: true, escalateReason: "the owner named this file" });
      case "invalid": return { ok: true, value: { rulings: [] }, contextTokens: tokens };
      case "agent_failed": return err("AGENT_FAILED", "turn_budget:15");
      case "agent_timeout": return err("AGENT_TIMEOUT", "the guardian timed out");
      case "fatal": return err("RESUME_STATE", "no context-tokens record");
    }
  };
}

const DISPOSITION_WEIGHTS: readonly [(typeof DISPOSITION_KINDS)[number], number][] = [["adjustment", 35], ["backlog", 35], ["moot", 15], ["as_built", 15]];
function pickDisposition(rng: Rng): (typeof DISPOSITION_KINDS)[number] {
  let x = rng.next() * 100;
  for (const [k, w] of DISPOSITION_WEIGHTS) if ((x -= w) < 0) return k;
  return "backlog";
}

/** The phase adjust of a generated run (spec §5.6 Queue resolution (2)–(8); M6.26, M6.22 review L2), from its own stream: the
 * guardian answers a queue or assess-only batch (schema `queueRuling`) with a ruling and a disposition of every kind for each id
 * it sends, and the adjustment its prompt allows; a ruling now and then routes to the owner (S3, an escalation: the checkpoint
 * `sdlc-adjust`); a share `rates.queueFailure` of the batches fails (retried once, a second failure leaves the batch and every
 * later one unassessed). The planner `plan:-:adj` answers the one slice `ADJ_SLICE_ID` (or, a share `rates.invalidPlan`, two:
 * invalid); a share `rates.unopenable` of its opens is refused (`WORKTREE_FAILED`) or opens at a moved HEAD. Undefined: not
 * an effect of the phase adjust. */
export function adjustPolicy(rng: Rng, log: AskLog, rates: AdjustRates): Policy {
  let moved = false; // the adjustment slice's open was answered: the HEAD read that follows it reads a moved HEAD
  return (e) => {
    if (e.kind === "agent" && e.step === "guardian" && e.schema === "queueRuling") {
      const tokens = rng.pick([null, 1000, 120000]);
      if (rng.chance(rates.queueFailure)) {
        const kind = rng.pick(["invalid", "agent_failed", "agent_failed", "agent_timeout", "agent_timeout", "invalid", "fatal"] as const);
        log.queue[kind]++;
        switch (kind) {
          case "invalid": return { ok: true, value: { rulings: [], dispositions: [], adjustment: null }, contextTokens: tokens };
          case "agent_failed": return err("AGENT_FAILED", "turn_budget:15");
          case "agent_timeout": return err("AGENT_TIMEOUT", "the guardian timed out");
          case "fatal": return err("RESUME_STATE", "no context-tokens record");
        }
      }
      const owner = new Set(queueBatch(e.prompt).ids.filter(() => rng.chance(0.06)));
      log.queue[owner.size > 0 ? "owner" : "ruled"]++;
      const over = (id: string): Partial<Ruling> =>
        !owner.has(id) ? (rng.chance(0.2) ? { shiftTier: 2, flags: { ...NO_FLAGS, changesDesign: true } } : {})
        : rng.chance(0.5) ? { shiftTier: 3, flags: { ...NO_FLAGS, changesAcceptance: true } } : { escalate: true, escalateReason: "the owner named this file" };
      return queueRulingAnswer(e.prompt, () => pickDisposition(rng), over, tokens);
    }
    if (e.kind === "agent" && e.label === "plan:-:adj") {
      const invalid = rng.chance(rates.invalidPlan);
      log.adjust[invalid ? "invalid_plan" : "planned"]++;
      const adj = slice(ADJ_SLICE_ID, { covers: ["AC-1"] });
      return ok({ slices: invalid ? [adj, slice("adj-two")] : [adj], suiteCheck: "npm test" });
    }
    if (e.kind === "openWorktree" && e.worktree === `slice-${ADJ_SLICE_ID}` && rng.chance(rates.unopenable)) {
      if (rng.chance(0.5)) {
        log.adjust.worktree_failed++;
        return err("WORKTREE_FAILED", "the caller's checkout has uncommitted changes");
      }
      log.adjust.moved_head++;
      moved = true;
    }
    if (e.kind === "shell" && e.label === `slice-head:${ADJ_SLICE_ID}:0` && moved) {
      moved = false;
      return shell(0, `${MOVED_HEAD}\n`);
    }
    return undefined;
  };
}

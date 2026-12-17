// A simulated world for the machine's property tests (plan M1.14a): answers every effect of every phase in the shapes the
// adapter will give (spec §14.3), drives the real machine (`createMachine(PHASES)`) to its result and records the trace.
// What each effect gets is the happy answer unless a script entry or a random policy says otherwise; the replay of a trace
// feeds the recorded results, so no verdict depends on the order in which a random policy drew its numbers.
// Test support only: nothing here is a model of git, it answers by label.
import type { SdlcConfig } from "../../src/core/config.ts";
import { PHASES, createMachine } from "../../src/core/machine.ts";
import type { Machine } from "../../src/core/machine.ts";
import type { Advance } from "../../src/core/state.ts";
import type { Design, Effect, EffectResult, Finding, Review, RunInput, SdlcResult, Slice, TddPlan, Tier } from "../../src/core/types.ts";
import { USAGE } from "./usage-fixture.ts";

export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const LAUNCH_DIR = "/agent/pi-sdlc/launch/n-1/";
export const ARCHIVE_DIR = "/archive/context-flag-r1/";
/** The sentinel of AC4's listing property: a path no prompt may repeat except the four that list the context. */
export const SENTINEL = { path: "/agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md", bytes: 4096 };
export const OVERVIEW_TEXT = "# A --context flag\n\nStart a run from notes: ünïcode ✓ \"quoted\" \\ back\n";

export const ok = (value: unknown): EffectResult => ({ ok: true, value });
export const err = (code: string, message: string): EffectResult => ({ ok: false, code, message });
export const shell = (exitCode: number | null, stdout = "", stderr = ""): EffectResult => ok({ exitCode, stdout, stderr });

export const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
  id, goal: `Do ${id}`, files: [`src/${id}.ts`], tests: [`test/${id}.test.ts`], check: `node --test test/${id}.test.ts`, estImplLines: 40, ...over,
});

export const branchOf = (id: string): string => `pi-extensible-workflows/r1/slice-${id}`;
const shaOf = (id: string): string => id.charCodeAt(0).toString(16).repeat(20);
const CLEAN = "c1ea".repeat(10);

export function designOf(tier: Tier): Design {
  return {
    title: "A --context flag",
    summary: "Copy each file into the launch dir and name it in the call (see /agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md).",
    design: "Parse the flags, stat the files, copy them, list them in args.startContext; the files are at /agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md.",
    acceptance: ["--context a.md b.md copies both", "a missing file is an error"],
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
 * `write <target>`, `open <worktree>`, `usage`. `nth` counts the effect's earlier appearances (0-based). */
export type Script = Record<string, Answer>;
/** A policy asked before the happy answer: a result, or undefined to leave the effect to the happy world. */
export type Policy = (e: Effect, key: string, nth: number) => EffectResult | undefined;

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
  }
}

const porcelain = (...entries: string[]): string => entries.map((e) => `${e}\u0000`).join("");
const zPaths = (...paths: string[]): string => paths.map((p) => `${p}\u0000`).join("");
const headOut = (ref: string, head: string): string => `${ref}\n${head}\n1\n`;
export const fileDiff = (path: string, lines: number): string =>
  [
    `diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`),
  ].join("\n") + "\n";

/** What the happy world answers; `plan` is what the plan agent returns, `tier` what the design agent proposes. */
export function happyWorld(info: { plan: TddPlan; design: Design }, turns: Map<string, number>) {
  return (e: Effect): EffectResult => {
    switch (e.kind) {
      case "phase":
      case "evidence": return ok(null);
      case "usage": return ok({ usage: USAGE, usageError: null });
      case "checkpoint": return ok({ approved: e.name === "sdlc-approve-design", viewWarning: null });
      case "openWorktree": return ok({ path: `/runs/r1/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
      case "writeFiles": {
        if (e.target === "launch") return ok({ dir: LAUNCH_DIR, files: [`${LAUNCH_DIR}overview.md`] });
        const dir = e.target === "archive" ? ARCHIVE_DIR : `/runs/r1/${e.worktree ?? "?"}/`;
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
          default: return ok("Removed two debug lines.");
        }
      case "shell": {
        const [kind, id] = e.label.split(":");
        switch (kind) {
          case "launch-head":
          case "slice-head": return shell(0, `${HEAD}\n`);
          case "baseline":
          case "check":
          case "suite":
          case "cleanup-check":
          case "cleanup-suite": return shell(0, "ok\n");
          case "red-check": return shell(1, "FAIL: nothing implemented\n");
          case "verify":
          case "head": return shell(0, headOut(`refs/heads/${branchOf(id)}`, /is-ancestor '([0-9a-f]{40})'/.exec(e.cmd)?.[1] ?? "?"));
          case "status": return shell(0, porcelain(`?? src/${id}.ts`, `?? test/${id}.test.ts`));
          case "diff":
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

export interface Step {
  effect: Effect;
  result: EffectResult;
}

export interface Trace {
  info: RunInfo;
  steps: Step[];
  effects: Effect[];
  result: SdlcResult;
}

const MAX_EFFECTS = 600;

/** Freezes a value and all it holds: a machine that writes into its input, its config or a result fails with a TypeError. */
export function deepFreeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

/** Runs the real machine; each effect is answered by `answer`. Returns the trace and the result. */
export function runMachine(
  info: RunInfo, answer: (e: Effect, key: string, nth: number) => EffectResult, copyState = false, m: Machine = createMachine(PHASES),
): Trace {
  deepFreeze(info.input);
  deepFreeze(info.cfg);
  deepFreeze(info.design);
  deepFreeze(info.plan);
  const seen = new Map<string, number>();
  const steps: Step[] = [];
  let adv: Advance = m.start(info.input, info.cfg);
  while (adv.effect !== null) {
    if (steps.length >= MAX_EFFECTS) throw new Error(`the run does not end after ${MAX_EFFECTS} effects`);
    const e = adv.effect;
    const key = keyOf(e);
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const result = deepFreeze(answer(e, key, nth));
    steps.push({ effect: e, result });
    const state = copyState ? JSON.parse(JSON.stringify(adv.state)) : adv.state;
    adv = m.advance(state, result, info.cfg);
  }
  return { info, steps, effects: steps.map((s) => s.effect), result: adv.result };
}

/** A scripted run: the script's entries first, then the policy, then the happy world. */
export function runScripted(info: RunInfo, script: Script = {}, policy?: Policy): Trace {
  const happy = happyWorld(info, new Map());
  return runMachine(info, (e, key, nth) => {
    if (Object.hasOwn(script, key)) {
      const a = script[key];
      return typeof a === "function" ? a(nth) : a;
    }
    return policy?.(e, key, nth) ?? happy(e);
  });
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

const MESSAGES = ["a path with a blank is not quoted", "one assertion too few", "the error is swallowed", "a missing await"];
const blockerReview = (rng: Rng, file: string): Review => {
  const findings: Finding[] = [{ severity: rng.pick(["blocker", "major"] as const), file, message: rng.pick(MESSAGES) }];
  if (findings[0].severity === "major") findings.push({ severity: "blocker", file, message: rng.pick(MESSAGES) });
  return { verdict: rng.chance(0.5) ? "fail" : "pass", findings };
};

/** A random policy: reviews, checks and commits fail now and then, an owner may reject, any effect may fail outright.
 * `rate` scales every probability. */
export function chaosPolicy(rng: Rng, rate = 1): Policy {
  const p = (x: number): number => Math.min(1, x * rate);
  return (e, _key, _nth) => {
    if (e.kind === "usage") return rng.chance(p(0.05)) ? err("USAGE", "the meter is unreadable") : undefined;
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

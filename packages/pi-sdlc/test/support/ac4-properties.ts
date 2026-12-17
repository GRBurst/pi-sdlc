// The AC4 properties of the phase machine (spec §16 AC4, §9; plan M1.14a), as checkers over a run's trace: each takes the
// trace and returns the list of violations (empty: the property holds), so that the same checker serves a run of the
// real machine and a trace mutated to break the property (the RED evidence of test/machine-properties.test.ts).
// The oracles are written from the spec's words, not from the phase modules; the only production functions used are the
// ones the spec names as definitions (`activeGates` for every gate's activity and list order, `contextListing` for the
// listing, `validateCheckpoint`'s mirror).
import { activeGates } from "../../src/core/gates.ts";
import { roleAlias } from "../../src/core/routing.ts";
import { contextListing } from "../../src/core/prompts.ts";
import { GATE_STEPS } from "../../src/core/types.ts";
import type { Effect, ReviewGate } from "../../src/core/types.ts";
import { PewValidationError, pewInput, validateCheckpoint } from "./pew-validation.ts";
import type { Trace } from "./sim.ts";
import { SENTINEL } from "./sim.ts";

export type Check = (t: Trace) => string[];

const C1 = "sdlc-approve-design";

const at = (i: number, e: Effect): string => `#${i} ${describe(e)}`;
export function describe(e: Effect): string {
  switch (e.kind) {
    case "agent":
    case "shell": return `${e.kind} ${e.label} @${e.worktree ?? "-"}`;
    case "phase": return `phase ${e.name}`;
    case "evidence": return `evidence ${e.label}`;
    case "checkpoint": return `checkpoint ${e.name}`;
    case "writeFiles": return `writeFiles ${e.target} @${e.worktree ?? "-"}`;
    case "openWorktree": return `openWorktree ${e.worktree}`;
    case "usage": return "usage";
  }
}

const labelOf = (e: Effect): string => (e.kind === "agent" || e.kind === "shell" ? e.label : "");
/** The `worktree` an effect names, or undefined when it has none (`phase`, `evidence`, `checkpoint`, `usage`). */
function named(e: Effect): string | null | undefined {
  return e.kind === "openWorktree" || e.kind === "agent" || e.kind === "shell" || e.kind === "writeFiles" ? e.worktree : undefined;
}
const outsideOnly = (e: Effect): boolean => e.kind === "checkpoint" || e.kind === "usage";
const isSlice = (w: string | null | undefined): w is string => typeof w === "string";

/** Spec §9: the scope after `e`, given the scope before it. */
function scopeAfter(e: Effect, before: string | null): string | null {
  if (outsideOnly(e)) return null;
  const w = named(e);
  return w === undefined ? before : w;
}

/** Slice work: an effect in a slice's scope that is neither its opening nor the opening's `git rev-parse HEAD` (`slice-head`,
 * spec §9). The baseline runs after a slice's opening and is slice work. */
const isSliceWork = (e: Effect): boolean => {
  const w = named(e);
  if (!isSlice(w) || e.kind === "openWorktree") return false;
  return !labelOf(e).startsWith("slice-head:");
};

const indexWhere = (es: readonly Effect[], f: (e: Effect) => boolean): number => es.findIndex(f);
const isC1 = (e: Effect): boolean => e.kind === "checkpoint" && e.name === C1;

// --- order invariants ---

/** The run starts with the launch HEAD read; the phases announce themselves in run order. */
export const orderOfPhases: Check = ({ effects }) => {
  const out: string[] = [];
  if (effects.length === 0 || effects[0].kind !== "shell" || effects[0].label !== "launch-head") out.push("the first effect is not the launch HEAD read");
  const order = ["design", "plan", "slices", "finalize"];
  let last = -1;
  effects.forEach((e, i) => {
    if (e.kind !== "phase") return;
    const k = order.indexOf(e.name);
    if (k <= last) out.push(`${at(i, e)}: out of order or repeated`);
    last = Math.max(last, k);
  });
  return out;
};

/** No `plan`…`cleanup` agent, and no `openWorktree`, before C1 (the owner approved nothing yet). */
export const nothingBeforeC1: Check = ({ effects }) => {
  const c1 = indexWhere(effects, isC1);
  const out: string[] = [];
  effects.forEach((e, i) => {
    const later = (e.kind === "agent" && !["recon", "design", "brief"].includes(e.step)) || e.kind === "openWorktree" || (e.kind === "shell" && e.label.startsWith("baseline:"));
    if (later && (c1 === -1 || i < c1)) out.push(`${at(i, e)}: before C1`);
  });
  return out;
};

/** No `openWorktree` before plan approval: the evidence `plan` is the approved plan's. */
export const openAfterPlanApproval: Check = ({ effects }) => {
  const approved = indexWhere(effects, (e) => e.kind === "evidence" && e.label === "plan");
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind === "openWorktree" && (approved === -1 || i < approved)) out.push(`${at(i, e)}: before the plan's approval`);
  });
  return out;
};

/** Every `openWorktree` is before the first slice work. */
export const openBeforeSliceWork: Check = ({ effects }) => {
  const first = indexWhere(effects, isSliceWork);
  if (first === -1) return [];
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind === "openWorktree" && i > first) out.push(`${at(i, e)}: after slice work began at ${at(first, effects[first])}`);
  });
  return out;
};

/** Every effect naming `slice-<k>` after the `openWorktree` of `slice-<k>`; every non-null scope is a slice's. */
export const sliceAfterOpen: Check = ({ effects }) => {
  const opened = new Set<string>();
  const out: string[] = [];
  effects.forEach((e, i) => {
    const w = named(e);
    if (e.kind === "openWorktree") {
      if (opened.has(e.worktree)) out.push(`${at(i, e)}: opened twice`);
      opened.add(e.worktree);
    }
    if (isSlice(w)) {
      if (!/^slice-[a-z0-9][a-z0-9-]{0,23}$/.test(w)) out.push(`${at(i, e)}: not a slice scope name`);
      if (!opened.has(w)) out.push(`${at(i, e)}: names ${w} before its openWorktree`);
    }
  });
  return out;
};

/** Between slice k's first implementer effect and its commit, no effect names a `worktree` other than `slice-k`. A slice
 * that never commits (the run stops inside it) ends with its `partial:<k>:<a>` branch effect, outside every scope, directly
 * before the `usage` (spec §9): the window stays open to the end of the run. Only a commit closes it. */
export const sliceContiguity: Check = ({ effects }) => {
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind === "shell" && labelOf(e).startsWith("partial:") && effects[i + 1]?.kind !== "usage") {
      out.push(`${at(i, e)}: the partial branch is not directly before the usage`);
    }
  });
  const done = new Set<string>();
  let open: { id: string; from: number } | null = null;
  for (const [i, e] of effects.entries()) {
    const [kind, id] = labelOf(e).split(":");
    if (open === null) {
      if (e.kind === "agent" && e.step === "implement" && !done.has(id)) open = { id, from: i };
      continue;
    }
    if (e.kind === "shell" && kind === "partial") continue; // outside every scope; its place is checked above
    const closes = e.kind === "shell" && kind === "commit-id" && id === open.id;
    const w = named(e);
    if (!closes && w !== undefined && w !== `slice-${open.id}`) {
      out.push(`${at(i, e)}: inside slice ${open.id}'s work (from #${open.from}), names ${w ?? "null"}`);
    }
    if (closes) {
      done.add(open.id);
      open = null;
    }
  }
  return out;
};

/** No effect whose `worktree` names a slice (≠ null) after a `usage`. */
export const noSliceEffectAfterUsage: Check = ({ effects }) => {
  const u = indexWhere(effects, (e) => e.kind === "usage");
  if (u === -1) return [];
  return effects.flatMap((e, i) => (i > u && isSlice(named(e)) ? [`${at(i, e)}: names a slice after the usage at #${u}`] : []));
};

/** The run reads its usage once; nothing but finalize's archive `writeFiles` (`worktree: null`) follows it; a run that
 * ends inside a slice scope has `usage` as its last effect, and every run ends outside every scope. */
export const usageEndsTheRun: Check = ({ effects }) => {
  const out: string[] = [];
  const us = effects.flatMap((e, i) => (e.kind === "usage" ? [i] : []));
  if (us.length !== 1) return [`${us.length} usage effects`];
  const u = us[0];
  effects.forEach((e, i) => {
    if (i > u && !(e.kind === "writeFiles" && e.target === "archive" && e.worktree === null)) out.push(`${at(i, e)}: follows the usage`);
  });
  let scope: string | null = null;
  effects.forEach((e, i) => {
    if (i === u && scope !== null && u !== effects.length - 1) out.push(`the run ends inside ${scope} and usage is not its last effect`);
    scope = scopeAfter(e, scope);
  });
  return out;
};

/** Every `checkpoint` is before the first `openWorktree`. */
export const checkpointsBeforeOpen: Check = ({ effects }) => {
  const first = indexWhere(effects, (e) => e.kind === "openWorktree");
  if (first === -1) return [];
  return effects.flatMap((e, i) => (e.kind === "checkpoint" && i > first ? [`${at(i, e)}: after the first openWorktree (#${first})`] : []));
};

/** Every C1 is preceded by the `brief` agent and the `launch` `writeFiles`, in that order. */
export const c1AfterBriefAndLaunch: Check = ({ effects }) => {
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (!isC1(e)) return;
    const before = effects.slice(0, i);
    const brief = indexWhere(before, (x) => x.kind === "agent" && x.step === "brief");
    const launch = indexWhere(before, (x) => x.kind === "writeFiles" && x.target === "launch");
    if (brief === -1) out.push(`${at(i, e)}: no brief agent before it`);
    if (launch === -1) out.push(`${at(i, e)}: no launch writeFiles before it`);
    if (brief !== -1 && launch !== -1 && launch < brief) out.push(`${at(i, e)}: the launch write (#${launch}) precedes the brief (#${brief})`);
  });
  return out;
};

// --- the context listing ---

const LISTING = contextListing([SENTINEL]);
const HEADER = LISTING.split("\n")[0];
const ENTRY = LISTING.split("\n")[1];
const LISTING_STEPS = new Set(["recon", "design", "brief", "plan"]);

/** No prompt other than recon, design, brief and plan carries the sentinel listing (its header line or its entry line);
 * a design's or a plan's text may quote the sentinel's path, so the path alone is no evidence. */
export const listingOnlyInFourPrompts: Check = ({ effects }) => {
  const out: string[] = [];
  effects.forEach((e, i) => {
    const texts: string[] = e.kind === "agent" && !LISTING_STEPS.has(e.step) ? [e.prompt] : e.kind === "checkpoint" ? [e.prompt, ...e.context] : [];
    for (const text of texts) {
      if (text.includes(HEADER) || text.includes(ENTRY)) out.push(`${at(i, e)}: carries the context listing`);
    }
  });
  return out;
};

// --- checkpoints ---

/** Every checkpoint effect passes the `validateCheckpoint` mirror as the adapter will give it to pew, the core keeps
 * C1's context under 4000 encoded bytes (spec §8), and `view` is null or an absolute path. */
export const checkpointsValid: Check = ({ effects }) => {
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind !== "checkpoint") return;
    try {
      validateCheckpoint(pewInput(e));
    } catch (x) {
      if (!(x instanceof PewValidationError)) throw x;
      out.push(`${at(i, e)}: pew would reject it: ${x.message}`);
      return;
    }
    if (!Array.isArray(e.context) || !e.context.every((l) => typeof l === "string")) out.push(`${at(i, e)}: context is not a list of lines`);
    if (Buffer.byteLength(JSON.stringify(e.context)) > 4000) out.push(`${at(i, e)}: context over 4000 encoded bytes`);
    if (e.view !== null && !e.view.startsWith("/")) out.push(`${at(i, e)}: view is not an absolute path`);
  });
  return out;
};

// --- gates ---

type AgentEffect = Extract<Effect, { kind: "agent" }>;
interface GateRun {
  name: string;
  slice: string;
  a: number;
  chunks: number[];
  agents: AgentEffect[];
}

/** The gate agents of the trace grouped per (slice, attempt, gate), in order of first appearance. */
function gateRuns(effects: readonly Effect[]): GateRun[] {
  const runs: GateRun[] = [];
  for (const e of effects) {
    if (e.kind !== "agent" || !(GATE_STEPS as readonly string[]).includes(e.step)) continue;
    const [name, slice, a, k] = e.label.split(":");
    const last = runs.at(-1);
    if (last !== undefined && last.name === name && last.slice === slice && last.a === Number(a)) {
      last.chunks.push(Number(k));
      last.agents.push(e);
    } else runs.push({ name, slice, a: Number(a), chunks: [Number(k)], agents: [e] });
  }
  return runs;
}

/** Gate agents only for active gates, in list order, labelled by gate name (`<name>:<slice>:<attempt>:<chunk>`), on the gate's
 * step and role's model; the gates of an attempt that reached its commit are all of its active gates. The activity is
 * `when ∧ sample` of the tier's list: `sample = 0` never, `first_attempt` only at attempt 0, `sample = 1` always. */
export const gateAgents: Check = ({ effects, info, result }) => {
  const out: string[] = [];
  const runs = gateRuns(effects);
  const tier = result.tier;
  if (tier === null) return runs.length === 0 ? out : ["a gate agent ran in a run that has no tier"];
  const list: readonly ReviewGate[] = info.cfg.workflows.hybrid.reviews[tier];
  const byAttempt = new Map<string, GateRun[]>();
  for (const r of runs) byAttempt.set(`${r.slice}:${r.a}`, [...(byAttempt.get(`${r.slice}:${r.a}`) ?? []), r]);
  const committed = new Set(effects.flatMap((e) => (e.kind === "shell" && e.label.startsWith("commit:") ? [e.label.slice("commit:".length)] : [])));
  for (const [key, rs] of byAttempt) {
    const [slice, a] = [key.split(":")[0], Number(key.split(":")[1])];
    const active = activeGates(list, a, info.input.seed, slice);
    const names = rs.map((r) => r.name);
    for (const r of rs) {
      const g = list.find((x) => x.name === r.name);
      if (g === undefined) {
        out.push(`${key}: gate ${r.name} is not in the ${tier} list`);
        continue;
      }
      if (g.sample === 0) out.push(`${key}: gate ${r.name} has sample 0 and ran`);
      if (g.when === "first_attempt" && a !== 0) out.push(`${key}: gate ${r.name} is first_attempt and ran at attempt ${a}`);
      if (!active.some((x) => x.name === r.name)) out.push(`${key}: gate ${r.name} is not active here`);
      if (r.chunks.some((k, i) => k !== i + 1)) out.push(`${key}: gate ${r.name} chunks ${r.chunks.join(",")} are not 1..n`);
      const model = roleAlias(info.cfg, g.role, tier);
      for (const agent of r.agents) {
        if (agent.step !== g.step || agent.model !== model) {
          out.push(`${key}: gate ${r.name} (${agent.label}) ran as ${agent.step} on ${agent.model}, not ${g.step} on ${String(model)}`);
        }
      }
    }
    const expected = active.map((g) => g.name);
    if (names.join() !== expected.slice(0, names.length).join()) {
      out.push(`${key}: gates ${names.join(",")} are not the first ones of the active gates in list order (${expected.join(",")})`);
    }
    if (committed.has(key) && names.join() !== expected.join()) out.push(`${key}: committed after gates ${names.join(",")} of the active ${expected.join(",")}`);
  }
  // an attempt that committed with active gates but no gate agent at all
  for (const key of committed) {
    const [slice, a] = [key.split(":")[0], Number(key.split(":")[1])];
    if (!byAttempt.has(key) && activeGates(info.cfg.workflows.hybrid.reviews[tier], a, info.input.seed, slice).length > 0) {
      out.push(`${key}: committed with no gate agent though ${tier} lists active gates`);
    }
  }
  return out;
};

export const SYNC_PROPERTIES: Record<string, Check> = {
  "phases in order, launch HEAD first": orderOfPhases,
  "nothing but recon/design/brief before C1": nothingBeforeC1,
  "no openWorktree before plan approval": openAfterPlanApproval,
  "every openWorktree before the first slice work": openBeforeSliceWork,
  "every effect naming a slice after its openWorktree": sliceAfterOpen,
  "slice contiguity from the first implementer effect to the commit": sliceContiguity,
  "no effect naming a slice after the usage": noSliceEffectAfterUsage,
  "one usage, only the archive write after it, the run ends outside every scope": usageEndsTheRun,
  "every checkpoint before the first openWorktree": checkpointsBeforeOpen,
  "every C1 after the brief agent and the launch write": c1AfterBriefAndLaunch,
  "the context listing only in recon, design, brief and plan": listingOnlyInFourPrompts,
  "every checkpoint passes the validateCheckpoint mirror": checkpointsValid,
  "gate agents: active gates, list order, gate names": gateAgents,
};

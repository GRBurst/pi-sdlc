// The AC4 properties of the phase machine (spec §16 AC4, §9; plan M1.14a), as checkers over a run's trace: each takes the
// trace and returns the list of violations (empty: the property holds), so that the same checker serves a run of the
// real machine and a trace mutated to break the property (the RED evidence of test/machine-properties.test.ts).
// The oracles are written from the spec's words, not from the phase modules; the only production functions used are the
// ones the spec names as definitions (`activeGates` for every gate's activity and list order, `contextListing` for the
// listing, `validateCheckpoint`'s mirror, `QUEUE_BATCH_MAX` for the batch size). The consult properties of every run (M6.26,
// `CONSULT_PROPERTIES`) replay a question-free run with the guardian flipped (`sim.replay`).
import { activeGates } from "../../src/core/gates.ts";
import { QUEUE_BATCH_MAX } from "../../src/core/guardian.ts";
import { roleAlias } from "../../src/core/routing.ts";
import { contextListing } from "../../src/core/prompts.ts";
import { GATE_STEPS } from "../../src/core/types.ts";
import type { Effect, EffectResult, Finding, Review, ReviewGate, RunWaveEffect, Slice, TddPlan, WaveBranchFinish, WaveBranchSpec, WaveBranchStep } from "../../src/core/types.ts";
import { PARTS } from "./overview-fixture.ts";
import { PewValidationError, jsonValue, pewInput, validateCheckpoint } from "./pew-validation.ts";
import type { Trace } from "./sim.ts";
import { SENTINEL, allEffects, branchSteps, deepFreeze, designOf, err, happyWorld, ok, replay, shell } from "./sim.ts";
import { isDeepStrictEqual } from "node:util";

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
    case "runWave": return `runWave ${e.waveIndex}`;
  }
}

const labelOf = (e: Effect): string => (e.kind === "agent" || e.kind === "shell" ? e.label : "");
/** The `worktree` an effect names, or undefined when it has none (`phase`, `evidence`, `checkpoint`, `usage`, `runWave`). */
function named(e: Effect): string | null | undefined {
  return e.kind === "openWorktree" || e.kind === "agent" || e.kind === "shell" || e.kind === "writeFiles" ? e.worktree : undefined;
}
const outsideOnly = (e: Effect): boolean => e.kind === "checkpoint" || e.kind === "usage" || e.kind === "runWave";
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

/** The run starts with the launch HEAD read; the phases announce themselves in run order: design, plan, slices, the optional
 * adjust (spec §16 AC4, rev 6.1), finalize. */
export const orderOfPhases: Check = ({ effects }) => {
  const out: string[] = [];
  if (effects.length === 0 || effects[0].kind !== "shell" || effects[0].label !== "launch-head") out.push("the first effect is not the launch HEAD read");
  const order = ["design", "plan", "slices", "adjust", "finalize"];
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

/** The scope the slices of a wave land in (2B-2 amendments B4). */
const INTEGRATION = "integration";

/** Every `openWorktree` is before the first slice work, except the adjustment slice's (spec §16 AC4, rev 6.1): an open after
 * the first slice work must follow `phase adjust`, and then the evidence `plan:adjust`, in that order; and except the
 * integration worktree's, which is opened directly after `phase slices` and nowhere else (2B-2 C1): the baseline, in the
 * worktree of the slice built first, is the only slice work before it. */
export const openBeforeSliceWork: Check = ({ effects }) => {
  const first = indexWhere(effects, isSliceWork);
  if (first === -1) return [];
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind !== "openWorktree") return;
    if (e.worktree === INTEGRATION) {
      const before = effects[i - 1];
      if (before?.kind !== "phase" || before.name !== "slices") out.push(`${at(i, e)}: not directly after phase slices`);
      return;
    }
    if (i < first) return;
    const adjust = indexWhere(effects.slice(0, i), (x) => x.kind === "phase" && x.name === "adjust");
    const plan = adjust === -1 ? -1 : effects.findIndex((x, j) => j > adjust && j < i && x.kind === "evidence" && x.label === "plan:adjust");
    if (plan === -1) out.push(`${at(i, e)}: after slice work began at ${at(first, effects[first])}, and not after phase adjust and evidence plan:adjust`);
  });
  return out;
};

/** Every effect naming `slice-<k>` after the `openWorktree` of `slice-<k>`; every non-null scope is a slice's, or the integration
 * worktree, opened like them. */
export const sliceAfterOpen: Check = (t) => {
  const effects = allEffects(t);
  const opened = new Set<string>();
  const out: string[] = [];
  effects.forEach((e, i) => {
    const w = named(e);
    if (e.kind === "openWorktree") {
      if (opened.has(e.worktree)) out.push(`${at(i, e)}: opened twice`);
      opened.add(e.worktree);
    }
    if (isSlice(w)) {
      if (w !== INTEGRATION && !/^slice-[a-z0-9][a-z0-9-]{0,23}$/.test(w)) out.push(`${at(i, e)}: not a slice scope name`);
      if (!opened.has(w)) out.push(`${at(i, e)}: names ${w} before its openWorktree`);
    }
  });
  return out;
};

const PROPOSAL_FILE = /^proposals\/q[0-9]+\.md$/;
/** A consult's guardian agent (`step: "guardian"`, outside every scope). */
const isGuardian = (e: Effect): boolean => e.kind === "agent" && e.step === "guardian" && e.worktree === null;
/** The final ledger write: exactly `ledger.json` and `ledger.md`. */
function isLedgerWrite(e: Effect | undefined): boolean {
  return e !== undefined && e.kind === "writeFiles" && e.target === "launch" && e.worktree === null && Object.keys(e.files).sort().join() === "ledger.json,ledger.md";
}
/** A launch `writeFiles` (outside every scope) of one `proposals/q<n>.md` alone, or exactly the ledger pair. */
const isConsultWrite = (e: Effect): boolean => {
  if (e.kind !== "writeFiles" || e.target !== "launch" || e.worktree !== null) return false;
  const keys = Object.keys(e.files);
  return (keys.length === 1 && PROPOSAL_FILE.test(keys[0])) || isLedgerWrite(e);
};

/** Between slice k's first implementer effect and its commit, no effect names a `worktree` other than `slice-k`, except a
 * consult's interleave (spec §16 AC4, rev 6.1): guardian agents and launch writes of `proposals/q<n>.md`, `ledger.json`,
 * `ledger.md`; checkpoints and evidence name no worktree. Any other foreign effect, a non-guardian `worktree: null` agent or
 * shell included, is a violation. A slice that never commits (the run stops inside it) ends with its `partial:<k>:<a>` branch
 * effect, outside every scope, directly before the `usage` or before the final ledger write and then the `usage` (spec
 * §9): the window stays open to the end of the run. Only a commit closes it. A wave has windows of its own (its branches, each in
 * its own worktree: `waveBranches`), so none starts inside a slice's. */
export const sliceContiguity: Check = ({ effects }) => {
  const out: string[] = [];
  effects.forEach((e, i) => {
    if (e.kind === "shell" && labelOf(e).startsWith("partial:")) {
      const direct = effects[i + 1]?.kind === "usage";
      const viaLedger = isLedgerWrite(effects[i + 1]) && effects[i + 2]?.kind === "usage";
      if (!direct && !viaLedger) out.push(`${at(i, e)}: the partial branch is not directly before the usage (or the final ledger write, then the usage)`);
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
    if (e.kind === "runWave") out.push(`${at(i, e)}: a wave inside slice ${open.id}'s work (from #${open.from})`);
    const closes = e.kind === "shell" && kind === "commit-id" && id === open.id;
    const w = named(e);
    if (!closes && w !== undefined && w !== `slice-${open.id}` && !isGuardian(e) && !isConsultWrite(e)) {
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

/** Every `checkpoint` is before the first `openWorktree`, except `sdlc-shift-q<n>` and `sdlc-adjust` (spec §16 AC4, rev 6.1);
 * `sdlc-adjust` (of the assess-only stage `sdlc-adjust-assess`) only after `phase adjust`. */
export const checkpointsBeforeOpen: Check = ({ effects }) => {
  const first = indexWhere(effects, (e) => e.kind === "openWorktree");
  return effects.flatMap((e, i) => {
    if (e.kind !== "checkpoint") return [];
    const adjusted = effects.slice(0, i).some((x) => x.kind === "phase" && x.name === "adjust");
    if (isAdjustCheckpoint(e.name) && !adjusted) return [`${at(i, e)}: ${e.name} before phase adjust`];
    if (first === -1 || i < first) return [];
    if (isOwnerCheckpoint(e.name)) return [];
    return [`${at(i, e)}: after the first openWorktree (#${first})`];
  });
};

/** The language listing `languages:-:0` stands directly after the launch HEAD read, before the recon agent, and nowhere else
 * (spec §6, §14.3; M6.19). A run whose launch HEAD read failed ends there: nothing follows but the usage. */
export const languagesAfterLaunchHead: Check = ({ effects }) => {
  const out: string[] = [];
  const next = effects[1];
  if (effects[0]?.kind === "shell" && effects[0].label === "launch-head" && next !== undefined && next.kind !== "usage") {
    if (next.kind !== "shell" || next.label !== "languages:-:0" || next.worktree !== null) out.push(`${at(1, next)}: not the language listing directly after the launch HEAD read`);
  }
  effects.forEach((e, i) => {
    if (i !== 1 && e.kind === "shell" && e.label.startsWith("languages:")) out.push(`${at(i, e)}: the language listing is not directly after the launch HEAD read`);
  });
  const recon = indexWhere(effects, (e) => e.kind === "agent" && e.step === "recon");
  const lang = indexWhere(effects, (e) => e.kind === "shell" && e.label === "languages:-:0");
  if (recon !== -1 && (lang === -1 || lang > recon)) out.push(`${at(recon, effects[recon])}: the recon agent runs before the language listing`);
  return out;
};

/** Every path of an accepted plan was in the listing of the launch commit, or a slice of the plan marks it as new. An adjustment slice may
 * have forgotten a mark: its review is asked about each such path, but for those of the slices accepted before it. A listing that failed
 * says nothing. */
export const plannedPathsExist: Check = ({ steps, run }) => {
  const answerOf = (label: string, before = steps.length): unknown => {
    const r = steps.slice(0, before).findLast((s) => s.result.ok && labelOf(s.effect).startsWith(label))?.result;
    return r?.ok === true ? r.value : undefined;
  };
  const listed = answerOf("languages:-:0") as { exitCode: number | null; stdout: string } | undefined;
  if (listed?.exitCode !== 0) return [];
  const pathsOf = (slices: readonly Slice[]): string[] => slices.flatMap((s) => [...s.files, ...s.tests]);
  const unknown = (plan: TddPlan, more: readonly string[] = []): string[] => {
    const known = new Set([...listed.stdout.split("\0"), ...plan.slices.flatMap((s) => s.creates ?? []), ...more]);
    return pathsOf(plan.slices).filter((p) => !known.has(p));
  };
  const accepted = indexWhere(steps.map((s) => s.effect), (e) => e.kind === "evidence" && e.label === "plan");
  if (accepted === -1) return [];
  const out = unknown(answerOf("plan:-:", accepted) as TddPlan).map((p) => `the accepted plan names ${p}, which is neither tracked nor in creates`);
  const adjustment = answerOf("plan:-:adj") as TddPlan | undefined;
  const review = steps.map((s) => s.effect).find((e) => e.kind === "agent" && e.label === "plan_review:-:adj");
  if (adjustment === undefined || review?.kind !== "agent") return out;
  const others = run.plan?.slices.filter((s) => s.id !== adjustment.slices[0].id) ?? [];
  const asked = /does not mark as new:\n((?:- .*\n)+)/.exec(review.prompt)?.[1].split("\n") ?? [];
  return [...out, ...unknown(adjustment, pathsOf(others)).filter((p) => !asked.includes(`- ${p}`))
    .map((p) => `the adjustment slice names ${p}, which is neither there nor in creates, and its review is not asked about it`)];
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

// --- the overview gate (spec §8, X11) ---

const TOKEN_CHAR = "[A-Za-z0-9-]";
/** The spec's whole token, by look-arounds (the sim's ids are `AC-n`: nothing in them needs escaping). */
const naming = (text: string, id: string): boolean => new RegExp(`(?<!${TOKEN_CHAR})${id}(?!${TOKEN_CHAR})`).test(text);
const gateOf = (e: Effect | undefined, attempt: number): string[] | null => {
  if (e === undefined || e.kind !== "evidence" || e.label !== `overview-gate:${attempt}`) return null;
  const v: unknown = JSON.parse(e.content);
  const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return Array.isArray(o.problems) && o.attempt === attempt ? o.problems.map(String) : null;
};
const GATE_WARNING = "overview: not in the form asked for, ";

/** Over the effects: a brief that was answered is followed by its check, evidence `overview-gate:<n>` (n its attempt) that lists what is wrong with
 * the overview's form; a miss at n = 0 is followed by `brief:-:1` that names each problem, and `brief:-:1` comes after nothing else. Then comes
 * the launch write with overview.md and design.md, also when `brief:-:1` failed and has no check; only a stop ends the run there. The run warns
 * iff the last check was a miss, and names a problem of one of the checks; the core's section says so too, and C1 shows that section whole. An overview that passed has every part and no
 * requirement id, and overview.md ends with the core's section, design.md has every requirement. */
export const overviewGate: Check = ({ info, effects, result }) => {
  const out: string[] = [];
  const { requirements, assumptions, riskSignals } = info.design;
  let last: string[] = [];
  const found: string[] = [];
  let written = false;
  effects.forEach((e, i) => {
    if (e.kind !== "agent" || e.step !== "brief") return;
    const attempt = e.label === "brief:-:1" ? 1 : 0;
    if (attempt === 1) {
      const before = gateOf(effects[i - 1], 0) ?? [];
      if (before.length === 0) out.push(`${at(i, e)}: a second brief that does not follow a miss of check 0`);
      for (const p of before) if (!e.prompt.includes(`\n- ${p}\n`)) out.push(`${at(i, e)}: its prompt does not name the problem ${p}`);
    }
    const next = effects[i + 1];
    if (next === undefined || next.kind === "usage") { // the brief agent failed: the run ends
      if (attempt === 1 && !result.message.startsWith("brief: CANCELLED")) out.push(`${at(i, e)}: a correction that failed ends the run`);
      return;
    }
    const failed = attempt === 1 && next.kind === "writeFiles";
    const problems = failed ? gateOf(effects[i - 1], 0) : gateOf(next, attempt);
    found.push(...(problems ?? []));
    if (problems === null) return void out.push(`${at(i, e)}: not followed by evidence overview-gate:${attempt} (${at(i + 1, next)})`);
    const after = effects[i + (failed ? 1 : 2)];
    if (after === undefined || after.kind === "usage") return; // the evidence failed
    if (problems.length > 0 && attempt === 0) {
      if (after.kind !== "agent" || after.label !== "brief:-:1") out.push(`${at(i + 2, after)}: after a miss of check 0, no brief:-:1`);
      return;
    }
    if (after.kind !== "writeFiles" || after.target !== "launch") return void out.push(`${at(i + 2, after)}: the last check is not followed by the launch write`);
    [last, written] = [problems, true];
    const [text, design] = [after.files["overview.md"], after.files["design.md"]];
    if (typeof text !== "string" || typeof design !== "string") return void out.push(`${at(i + 2, after)}: not overview.md and design.md`);
    for (const { id, kind } of requirements) if (!design.includes(`\n- ${id} (${kind}): `)) out.push(`${at(i + 2, after)}: design.md does not have ${id}`);
    const head = text.lastIndexOf("\n\n## The full design\n\n");
    if (head === -1) return void out.push(`${at(i + 2, after)}: overview.md lacks the core's section`);
    const section = text.slice(head);
    const counts = [requirements.length, assumptions.length, riskSignals.length];
    if (!/^\n\n## The full design\n\n[^\n]+\n\n[^\n]+\n$/.test(section) || (section.match(/\d+/g) ?? []).join() !== counts.join()) {
      out.push(`${at(i + 2, after)}: overview.md does not end with two lines, the second with the counts ${counts.join(", ")}`);
    }
    if (section.includes("not in the form asked for, ") !== problems.length > 0) out.push(`${at(i + 2, after)}: overview.md is not true about the ${problems.length} problems left`);
    const c1 = effects.find((x) => x.kind === "checkpoint" && x.name === "sdlc-approve-design");
    if (c1?.kind === "checkpoint" && !c1.context.join("\n").endsWith(section)) out.push(`${at(i + 2, after)}: C1 does not show the core's section whole`);
    if (problems.length > 0) return;
    for (const { id } of requirements) if (naming(text, id)) out.push(`${at(i + 2, after)}: overview.md names ${id}, and the check has no problem`);
    for (const p of PARTS) if (!text.includes(`\n## ${p}\n`)) out.push(`${at(i + 2, after)}: overview.md has no part ${p}, and the check has no problem`);
  });
  const warned = result.warnings.filter((w) => w.startsWith(GATE_WARNING));
  if (warned.length !== (written && last.length > 0 ? 1 : 0)) out.push(`${warned.length} warnings of the overview gate, whose last check has ${last.length} problems`);
  if (warned.length === 1 && last.length > 0 && !found.some((p) => warned[0].includes(`: ${p.slice(0, 100)}`))) out.push(`the warning names no problem of ${found.join("; ")}`);
  return out;
};

// --- the context listing ---

const LISTING = contextListing([SENTINEL]);
const HEADER = LISTING.split("\n")[0];
const ENTRY = LISTING.split("\n")[1];
const LISTING_STEPS = new Set(["recon", "design", "brief", "plan"]);

/** No prompt other than recon, design, brief and plan carries the sentinel listing (its header line or its entry line);
 * a design's or a plan's text may quote the sentinel's path, so the path alone is no evidence. */
export const listingOnlyInFourPrompts: Check = (t) => {
  const out: string[] = [];
  allEffects(t).forEach((e, i) => {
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

/** The attempts of a slice that a wave began again through no failure (2B-2 C5): begun on a reset tree (`start:<id>:<a>`, a > 0), or in
 * the branch whose unfinished turn could not be carried to the tip (`apply:<id>:<a-1>` in conflict, then the red turn of a). */
function begunAgain(t: Trace): Set<string> {
  const out = new Set<string>();
  for (const e of t.effects) {
    const steps = branchSteps(t, e);
    steps.forEach((s, i) => {
      const [kind, id, a] = labelOf(s.effect).split(":");
      if (kind === "start" && a !== "0") out.add(`${id}:${a}`);
      if (kind !== "apply" || !s.result.ok || (s.result.value as { exitCode: number | null }).exitCode !== 4) return;
      if (labelOf(steps[i + 1]?.effect ?? s.effect) === `implement:${id}:${Number(a) + 1}`) out.add(`${id}:${Number(a) + 1}`);
    });
  }
  return out;
}

/** Gate agents only for active gates, in list order, labelled by gate name (`<name>:<slice>:<attempt>:<chunk>`), on the gate's
 * step and role's model; the gates of an attempt that reached its commit are all of its active gates. The activity is
 * `when ∧ sample` of the tier's list: `sample = 0` never, `first_attempt` only while no attempt has failed (attempt 0, and the ones that a
 * wave began again before any failure), `sample = 1` always. */
export const gateAgents: Check = (t) => {
  const { info, result } = t;
  const effects = allEffects(t);
  const again = begunAgain(t);
  /** How many attempts of the slice failed before its attempt `a`. */
  const failedBefore = (slice: string, a: number): number => a - Array.from({ length: a }, (_, i) => i + 1).filter((k) => again.has(`${slice}:${k}`)).length;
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
    const failures = failedBefore(slice, a);
    const active = activeGates(list, failures, info.input.seed, slice);
    const names = rs.map((r) => r.name);
    for (const r of rs) {
      const g = list.find((x) => x.name === r.name);
      if (g === undefined) {
        out.push(`${key}: gate ${r.name} is not in the ${tier} list`);
        continue;
      }
      if (g.sample === 0) out.push(`${key}: gate ${r.name} has sample 0 and ran`);
      if (g.when === "first_attempt" && failures !== 0) out.push(`${key}: gate ${r.name} is first_attempt and ran at attempt ${a}`);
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
    if (!byAttempt.has(key) && activeGates(info.cfg.workflows.hybrid.reviews[tier], failedBefore(slice, a), info.input.seed, slice).length > 0) {
      out.push(`${key}: committed with no gate agent though ${tier} lists active gates`);
    }
  }
  return out;
};

// --- the waves (2B-2 amendments C1 to C11) ---

const LANDING = /^(slice-head:@integration|sync|merge-(tree|commit|check|suite|clean|ref|look|attach)):/;

/** Between `phase slices` and the phase after it, nothing but the steps of a landing (and the read of its HEAD, and the sync after
 * an inline slice) runs in the integration worktree, and those run nowhere else: no agent, no work of a slice. */
export const integrationScope: Check = (t) => {
  let phase = "";
  return allEffects(t).flatMap((e, i) => {
    if (e.kind === "phase") phase = e.name;
    const landing = e.kind === "shell" && LANDING.test(e.label);
    if (landing && e.worktree !== INTEGRATION) return [`${at(i, e)}: a step of a landing outside the integration worktree`];
    if (named(e) !== INTEGRATION || landing || e.kind === "openWorktree" || phase === "finalize") return [];
    return [`${at(i, e)}: works in the integration worktree`];
  });
};

/** The branches of a wave: each names its own slice's worktree alone and hands its sessions `<id>-a<n>w<wave>` or `<id>-f<n>w<wave>`,
 * no slice is in two of them, none has landed before, and each starts by bringing the tree to the integration's commit. The
 * waves are numbered from 0 without a gap, so no session of one is another's. */
export const waveBranches: Check = (t) => {
  const out: string[] = [];
  const landed = new Set<string>();
  let wave = 0;
  t.steps.forEach((s, i) => {
    const e = s.effect;
    if (e.kind === "shell" && e.label.startsWith("merge-ref:") && s.result.ok && (s.result.value as { exitCode: number | null }).exitCode === 0) landed.add(e.label.split(":")[1]);
    if (e.kind !== "runWave") return;
    if (e.waveIndex !== wave) out.push(`${at(i, e)}: the wave before it was ${wave - 1}`);
    wave = e.waveIndex + 1;
    const ids = e.branches.map((b) => b.id);
    if (new Set(ids).size !== ids.length) out.push(`${at(i, e)}: a slice twice (${ids.join(", ")})`);
    for (const b of e.branches) {
      if (landed.has(b.id)) out.push(`${at(i, e)}: slice ${b.id} has landed already`);
      const steps = branchSteps(t, e).filter((x) => x.branch === b.id);
      if (steps.length > 0 && !/^(start|carry):/.test(labelOf(steps[0].effect))) out.push(`${at(i, e)}: the branch of ${b.id} begins with ${describe(steps[0].effect)}`);
      for (const { effect } of steps) {
        const w = named(effect);
        if (w !== undefined && w !== `slice-${b.id}`) out.push(`${at(i, e)}: the branch of ${b.id} names ${String(w)} (${describe(effect)})`);
        if (effect.kind === "agent" && effect.session !== null && !new RegExp(`^${b.id}-[af][0-9]+w${e.waveIndex}$`).test(effect.session)) out.push(`${at(i, e)}: the session ${effect.session} of ${b.id}`);
      }
    }
  });
  if (t.run.waves !== wave) out.push(`${wave} waves, ${t.run.waves} counted`);
  return out;
};

/** After a wave (C9): the consults of its slices first, then the landings; none is asked once a landing has begun, until the next
 * wave or phase (the assess-only consult after an adjustment slice is the adjust phase's). */
export const consultsBeforeLandings: Check = ({ effects }) => {
  let landing = false;
  return effects.flatMap((e, i) => {
    if (e.kind === "runWave" || e.kind === "phase") landing = false;
    if (labelOf(e).startsWith("merge-tree:")) landing = true;
    return landing && isGuardian(e) && !isQueueSend(e) ? [`${at(i, e)}: a consult among the landings`] : [];
  });
};

/** Every accepted slice was committed, and is held by what the run hands on: with an integration worktree its branch has moved
 * once for it (a landing) or was synced to it; none else is accepted, and none twice. */
export const acceptedIsHeld: Check = (t) => {
  const { run, steps } = t;
  const accepted = run.slices.map((s) => s.id);
  const out = new Set(accepted).size === accepted.length ? [] : [`accepted twice: ${accepted.join(", ")}`];
  if (run.integration === null) return out;
  const moved = steps.flatMap((s) => {
    const [kind, id] = labelOf(s.effect).split(":");
    return (kind === "sync" || kind === "merge-ref") && s.result.ok && (s.result.value as { exitCode?: unknown } | null)?.exitCode === 0 ? [id] : [];
  });
  // an inline slice counts from its commit: the sync that failed after it ends the run
  const last = steps.findLast((s) => labelOf(s.effect).startsWith("sync:"));
  const unsynced = last === undefined ? "" : labelOf(last.effect).split(":")[1];
  for (const id of accepted) if (moved.filter((x) => x === id).length !== 1 && id !== unsynced) out.push(`slice ${id} is accepted, the integration branch has moved ${moved.filter((x) => x === id).length} times for it`);
  for (const id of moved) if (!accepted.includes(id)) out.push(`the integration branch holds slice ${id}, which is not accepted`);
  return out;
};

// --- where the accepted slices of a run are (follow-ups 0.5, A9, A14) ---

/** The exit code an answered shell tells; null: nobody knows how it ended (no answer, one of no shape, a signal). */
const told = (r: EffectResult): number | null => {
  const code = r.ok && typeof r.value === "object" && r.value !== null && "exitCode" in r.value ? r.value.exitCode : null;
  return typeof code === "number" ? code : null;
};
const stdoutOf = (r: EffectResult): string => String((r as { value: { stdout: unknown } }).value.stdout).trim();

/** The commits that `start` holds, read from the trace alone: a merge made by the landing queue, else the stack of inline slices up to it
 * (each starts at the commit of the one before it). */
function heldBy(steps: Trace["steps"], start: string): string[] {
  const merges = new Map<string, readonly [string, string]>();
  const stack: string[] = [];
  let waved = false;
  for (const { effect, result } of steps) {
    waved ||= effect.kind === "runWave";
    if (effect.kind !== "shell" || told(result) !== 0) continue;
    const kind = effect.label.split(":")[0];
    if (kind === "commit-id" && !waved) stack.push(stdoutOf(result));
    if (kind !== "merge-commit") continue;
    const [, tip, slice] = [...effect.cmd.matchAll(/'([0-9a-f]{40})'/g)].map((m) => m[1]);
    merges.set(stdoutOf(result), [tip, slice]);
  }
  const reach = (c: string): string[] => {
    const parents = merges.get(c);
    if (parents !== undefined) return [c, ...reach(parents[0]), parents[1]];
    const i = stack.lastIndexOf(c);
    return i === -1 ? [c] : stack.slice(0, i + 1);
  };
  return reach(start);
}

/** What a warning about the partial branch looks like, whatever became of it. */
export const isPartialWarning = (w: string): boolean => /^(it is not known whether )?partial branch /.test(w);

/** The accepted slices of a run are in sight from the first one on. The branch is followed through the trace, by the answers alone: where it
 * may be after each of the effects that ask for it (null: there is none).
 * - The first effect after an acceptance, and one at an end that is neither `completed` nor has the feature branch, brings it to a commit that
 *   holds every slice accepted by then; else the run's facts say why not. No other effect asks for it.
 * - It is moved only from where the run may have put it, and deleted only once the feature branch is there.
 * - The result names it only where it is, and has one warning, the first, when it is not right in the end; once the feature branch is
 *   there, a run that never made it says nothing of it. */
export const acceptedSlicesInSight: Check = ({ info, steps, result, run }) => {
  const name = `${info.cfg.featureBranchPrefix}${info.input.slug}-partial`;
  /** A name with a NUL is in no command: then the warning is all there is. */
  const quotable = !name.includes("\u0000");
  const out: string[] = [];
  const labels = new Set<string>();
  let places: (string | null)[] = [null];
  let feature = false;
  let deleted = 0;
  const problem = (i: number): string | null => (steps[i + 1]?.run ?? run).kept?.problem ?? null;
  steps.forEach(({ effect, result: answer, run: facts }, i) => {
    const say = (what: string): void => void out.push(`#${i} ${labelOf(effect) || effect.kind}: ${what}`);
    const kind = effect.kind === "shell" ? effect.label.split(":")[0] : "";
    const brings = kind === "keep" || kind === "partial";
    const added = facts.slices.length - (steps[i - 1]?.run.slices.length ?? 0);
    if (added > 0 && !brings && quotable) say(`${added} slices were accepted, and the partial branch is not brought to them first`);
    if (added === 0 && kind === "keep") say("no slice was accepted");
    const code = told(answer);
    if (kind === "branch" && code === 0) feature = true;
    if (effect.kind !== "shell" || !(brings || kind === "delete-partial")) {
      const next = steps[i + 1]?.run ?? run;
      const forgets = kind === "branch" && code === 0 && places.every((p) => p === null) && next.kept === undefined;
      if (!forgets && !isDeepStrictEqual(facts.kept, next.kept) && next.slices.length === facts.slices.length) say("changes what is known of the partial branch");
      return;
    }
    if (labels.has(effect.label)) say("the label is not unique");
    labels.add(effect.label);
    if (effect.worktree !== null) say(`in ${effect.worktree}`);
    for (const [, old] of effect.cmd.matchAll(/'([0-9a-f]{40})'(?=(?: \| '[0-9a-f]{40}')*\) (?:held && )?git branch (?:-f|-q -D) )/g)) {
      if (!places.includes(old)) say(`touches the branch at ${old}, where the run did not put it`);
    }
    if (/ git branch -/.test(effect.cmd) && places.every((p) => p === null)) say("moves or deletes a branch the run did not make");
    if (kind === "delete-partial") {
      deleted++;
      if (!feature) say("deletes the partial branch before the feature branch is there");
      places = code === 0 ? [null] : code === null ? [...places, null] : places;
      if ((code === 0) !== (problem(i) === null)) say(`it answered ${code}, and the warning is: ${problem(i)}`);
      return;
    }
    const target = new RegExp(`git branch '${name}' '([0-9a-f]{40})'`).exec(effect.cmd)?.[1];
    if (target === undefined) return say(`not the partial branch's command: ${effect.cmd}`);
    const held = heldBy(steps.slice(0, i), target);
    for (const x of facts.slices) if (!held.includes(x.commit)) say(`the commit ${target} does not hold slice ${x.id} (${x.commit})`);
    places = code === 0 ? [target] : code === null ? [...places, target] : places;
    if ((code === 0) !== (problem(i) === null)) say(`it answered ${code}, and the warning is: ${problem(i)}`);
  });

  const asked = steps.filter((s) => labelOf(s.effect).startsWith("partial:"));
  const needed = result.status !== "completed" && run.slices.length > 0 && result.featureBranch === null;
  if (asked.length !== (needed && quotable ? 1 : 0)) out.push(`${asked.length} partial branch effects at the end of a ${result.status} run, ${run.slices.length} slices, feature branch ${String(result.featureBranch)}`);
  if (result.partialBranch !== (needed && places.length === 1 && places[0] !== null && told(asked[0]?.result ?? err("NONE", "")) === 0 ? name : null)) out.push(`partialBranch is ${String(result.partialBranch)}, the branch at ${places.map(String).join(" or ")}`);
  if (feature !== (result.featureBranch !== null)) out.push(`featureBranch is ${String(result.featureBranch)}`);
  if (result.status !== "completed" && feature && !result.message.includes(`feature branch ${String(result.featureBranch)}`)) out.push("the message does not name the feature branch");
  if (deleted > 1 || (feature && deleted === 0 && places.some((p) => p !== null))) out.push(`the partial branch was deleted ${deleted} times, it may be at ${places.map(String).join(" or ")}`);
  const warned = result.warnings.filter(isPartialWarning);
  const why = run.kept?.problem ?? null;
  if (!isDeepStrictEqual(warned, why === null ? [] : [why]) || (why !== null && result.warnings[0] !== why)) out.push(`the warnings about the partial branch are ${JSON.stringify(warned)}, the run knows ${why}`);
  if (feature && places.every((p) => p === null) && why !== null) out.push(`there is no partial branch of this run beside the feature branch, and it warns: ${why}`);
  if (why === null && !feature && run.slices.length > 0 && places.some((p) => p === null)) out.push("the accepted slices are nowhere, and nothing says so");
  return out;
};

/** What the last run of each gate found on the accepted slices, read from the reviewers' own answers, in the plan's order: the majors, and of
 * the accepted attempt the blockers. The work that was accepted begins with the last red turn: whatever was reviewed before that is gone. */
function leftByGates({ steps, result }: Trace): (Pick<Finding, "severity" | "file" | "message"> & { earlier: boolean })[] {
  const agents = steps.flatMap((s) => [{ effect: s.effect, result: s.result }, ...(s.inner ?? [])]).flatMap(({ effect: e, result: r }) => {
    if (e.kind !== "agent") return [];
    const [gate, id, attempt] = e.label.split(":");
    return [{ gate, id, a: Number(attempt), step: e.step as string, r }];
  });
  return result.slices.flatMap((s) => {
    const own = agents.filter((x) => x.id === s.id);
    const begun = Math.max(...own.filter((x) => x.step === "implement").map((x) => x.a));
    const reviews = own.filter((x) => (GATE_STEPS as readonly string[]).includes(x.step) && x.a >= begun);
    return reviews.filter((x) => reviews.every((y) => y.gate !== x.gate || y.a <= x.a)).flatMap(({ a, r }) => {
      const earlier = a < s.attempts - 1;
      const found = r.ok ? (r.value as Review).findings : [];
      return found.filter((f) => f.severity === "major" || (f.severity === "blocker" && !earlier)).map(({ severity, file, message }) => ({ severity, file, message, earlier }));
    });
  });
}

/** The run tells what the last reviews of its accepted slices left (majors.md §6, P3): all of it and nothing else, in the result (30 at most)
 * and in the message (ten lines at most), each with whether it is of an earlier attempt. */
export const findingsTold: Check = (t) => {
  const { result } = t;
  const want = leftByGates(t);
  const out: string[] = [];
  const told = result.findings.map(({ severity, file, message, earlier }) => ({ severity, file, message, earlier }));
  if (!isDeepStrictEqual(told, want.slice(0, 30))) out.push(`the result lists ${JSON.stringify(told)}, the last reviews of the accepted slices found ${JSON.stringify(want)}`);
  const lines = result.message.split("\n");
  if (lines.filter((l) => l.startsWith("OPEN: ")).length !== (want.length === 0 ? 0 : 1) || lines.filter((l) => /^- F\d+ /.test(l)).length !== Math.min(10, want.length)) {
    out.push(`${want.length} open findings, and the message says: ${result.message}`);
  }
  if (result.message.includes("from an earlier attempt") !== want.some((f) => f.earlier)) out.push(`${want.filter((f) => f.earlier).length} findings of an earlier attempt, and the message says: ${result.message}`);
  return out;
};

/** What the owner did to his checkout while the run worked is his affair (majors.md §6, P5): the run on the same answers, but for another
 * one to the read of the checkout, asks for the same effects and ends in the same way; only that one warning differs, which is there iff
 * the checkout is not as it was. */
export const checkoutOnlyWarns: Check = (t) => {
  const i = t.steps.findIndex((s) => labelOf(s.effect) === "caller:-:0");
  if (i === -1 || (!t.steps[i].result.ok && t.steps[i].result.code === "CANCELLED")) return []; // a run that is stopped there ends there
  const head = t.run.launchHead ?? "";
  const mine = (w: string): boolean => w.startsWith("your checkout ");
  const same = (v: unknown): boolean => isDeepStrictEqual(v, { exitCode: 0, stdout: `${head}\n`, stderr: "" });
  const states: EffectResult[] = [
    shell(0, `${"d".repeat(40)}\n`), shell(0, `${head}\n?? notes.md\0`), shell(0, `${"d".repeat(40)}\n M a\0`), shell(128, "", "fatal\n"), err("SHELL_FAILED", "timed out"), ok(null),
  ];
  const before = t.steps[i].result;
  const answer = before.ok && same(before.value) ? states[t.effects.length % states.length] : shell(0, `${head}\n`);
  const other = replay({ ...t, steps: t.steps.map((s, k) => (k === i ? { ...s, result: answer } : s)) });
  const out: string[] = [];
  const effectsOf = (x: Trace): string[] => x.effects.map((e) => JSON.stringify(e.kind === "runWave" ? describe(e) : fieldsOf(e)));
  if (!isDeepStrictEqual(effectsOf(other), effectsOf(t))) out.push(`after ${JSON.stringify(answer)} the run asks for other effects than after ${JSON.stringify(before)}`);
  const without = (x: Trace): unknown => ({ ...x.result, warnings: x.result.warnings.filter((w) => !mine(w)) });
  if (!isDeepStrictEqual(without(other), without(t))) out.push(`after ${JSON.stringify(answer)} the run ends ${other.result.status}: ${other.result.message}, after ${JSON.stringify(before)} ${t.result.status}: ${t.result.message}`);
  for (const [x, r] of [[t, before], [other, answer]] as const) {
    if (x.result.warnings.filter(mine).length !== (r.ok && same(r.value) ? 0 : 1)) out.push(`after ${JSON.stringify(r)} the warnings are ${JSON.stringify(x.result.warnings)}`);
  }
  return out;
};

// --- the final check (the call's `finalCheck`, 0.6.1) ---

/** The rules of the final check over a whole run (the final-check task's INV-1, INV-2, INV-3): a run that names `finalCheck`
 * in its call asks for it once, `final-check:-:0`, after the feature branch was made and before any worktree is removed, and
 * its result is `completed` only if that one effect was answered with exit code 0, after a successful `branch:-:0`, with no
 * removal before it. A check that was asked and not green ends the run `failed` with the feature branch and no `remove:` or
 * `delete-branch:` effect (nothing is removed after it), and a run that made no feature branch has no final check at all. A
 * run whose call names none has no `final-check:` effect, as before the change. */
export const finalCheckLaws: Check = ({ info, steps, result }) => {
  const out: string[] = [];
  const fins = steps.flatMap((s, i) => (s.effect.kind === "shell" && s.effect.label === "final-check:-:0" ? [{ i, s }] : []));
  const removals = steps.flatMap((s, i) => (s.effect.kind === "shell" && /^(remove|delete-branch):/.test(s.effect.label) ? [i] : []));
  if (info.input.finalCheck === undefined) {
    for (const { i, s } of fins) out.push(`${at(i, s.effect)}: a run whose call names no final check asks for one`);
    return out;
  }
  for (const { i, s } of fins) {
    if (told(s.result) === 0) continue;
    if (result.status !== "failed") out.push(`the final check at #${i} was not green, and the run ended ${result.status}`);
    if (result.featureBranch === null) out.push(`the final check at #${i} was not green, and the run has no feature branch`);
    for (const r of removals) out.push(`${at(r, steps[r].effect)}: a removal after the final check at #${i}, which was not green`);
  }
  if (result.status === "completed") {
    if (fins.length !== 1) out.push(`${fins.length} final-check effects in a completed run, not exactly one`);
    else {
      const { i, s } = fins[0];
      if (told(s.result) !== 0) out.push(`#${i}: the completed run's final check was not answered with exit code 0`);
      const branch = steps.findIndex((x) => x.effect.kind === "shell" && x.effect.label === "branch:-:0" && told(x.result) === 0);
      if (branch === -1 || branch > i) out.push(`#${i}: the final check comes after no successful branch:-:0`);
      for (const r of removals) if (r < i) out.push(`${at(r, steps[r].effect)}: a removal before the final check at #${i}`);
    }
  }
  if (result.featureBranch === null && fins.length > 0) out.push(`${fins.length} final-check effects in a run that made no feature branch`);
  return out;
};

export const END_PROPERTIES: Record<string, Check> = {
  "the accepted slices of a run that does not complete are on a branch": acceptedSlicesInSight,
  "another state of the owner's checkout changes the warnings only": checkoutOnlyWarns,
  "the final check: one green check before any removal, a red one keeps everything, none without `finalCheck`": finalCheckLaws,
};

export const WAVE_PROPERTIES: Record<string, Check> = {
  "nothing but landings in the integration worktree": integrationScope,
  "a wave's branches: own worktree, own sessions, no slice twice, none that landed": waveBranches,
  "after a wave the consults, then the landings": consultsBeforeLandings,
  "every accepted slice moved the integration branch once": acceptedIsHeld,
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
  "the language listing directly after the launch HEAD read, before recon": languagesAfterLaunchHead,
  "every path of an accepted plan is tracked or marked as new, or its review is asked": plannedPathsExist,
  "every C1 after the brief agent and the launch write": c1AfterBriefAndLaunch,
  "the overview gate: checks, one correction, a warning, the core's section": overviewGate,
  "the context listing only in recon, design, brief and plan": listingOnlyInFourPrompts,
  "every checkpoint passes the validateCheckpoint mirror": checkpointsValid,
  "gate agents: active gates, list order, gate names": gateAgents,
  "what the last reviews of the accepted slices left, and nothing else, is told": findingsTold,
};

// --- the consult properties of every run (spec §16 AC15 "∀ runs", §5.6 Consult count and limit, Queue resolution; plan M6.26) ---

type Agent = Extract<Effect, { kind: "agent" }>;
const isGuardianSend = (e: Effect): e is Agent => e.kind === "agent" && e.step === "guardian";
const isQueueSend = (e: Effect): e is Agent => isGuardianSend(e) && e.schema === "queueRuling";
/** A launch write of the consult's (a proposal, the ledger pair), whatever its worktree: what a consult writes. */
const isConsultFile = (k: string): boolean => k.startsWith("proposals/") || k === "ledger.json" || k === "ledger.md";
/** The ids a queue or assess-only batch sends (`queuePrompt`: `… one ruling for each of q1, q2, exactly once each …`). */
export const batchIds = (prompt: string): string[] => /one ruling for each of (q[0-9]+(?:, q[0-9]+)*), exactly once each/.exec(prompt)?.[1].split(", ") ?? [];
const qNum = (qid: string): number => Number(qid.slice(1));
const isAdjustCheckpoint = (name: string): boolean => name === "sdlc-adjust" || name === "sdlc-adjust-assess";
const isOwnerCheckpoint = (name: string): boolean => /^sdlc-shift-q[0-9]+$/.test(name) || isAdjustCheckpoint(name);

/** No guardian effect inside a scope (AC15): every guardian send, and every launch write of a consult's files (a proposal, the
 * ledger), names no worktree (`worktree: null`, outside every scope, spec §9). */
export const noGuardianEffectInScope: Check = ({ effects }) =>
  effects.flatMap((e, i) => {
    if (isGuardianSend(e) && e.worktree !== null) return [`${at(i, e)}: a guardian send inside ${e.worktree}`];
    if (e.kind === "writeFiles" && Object.keys(e.files).some(isConsultFile) && e.worktree !== null) return [`${at(i, e)}: a consult's write inside ${e.worktree}`];
    return [];
  });

/** The `ledger.md` path a ledger write answered (its launch dir's file), else null (a failed or odd answer). */
function writtenLedger(r: EffectResult): string | null {
  if (!r.ok || typeof r.value !== "object" || r.value === null || !("files" in r.value) || !Array.isArray(r.value.files)) return null;
  const md = r.value.files.filter((f: unknown) => typeof f === "string" && f.endsWith("/ledger.md"));
  return md.length === 1 ? md[0] : null;
}
const entryIds = (json: string | undefined): string[] | null => {
  try {
    const v: unknown = JSON.parse(json ?? "");
    const entries = typeof v === "object" && v !== null && "entries" in v && Array.isArray(v.entries) ? v.entries : null;
    return entries === null ? null : entries.map((x: unknown) => (typeof x === "object" && x !== null && "qid" in x ? String(x.qid) : "?"));
  } catch {
    return null;
  }
};

/** One ledger entry per normalised question when the run ends, queued ones included (AC15, M7): the entries' ids are exactly
 * `q1..q<questions>`, each once; the run's last ledger write holds exactly them, in ledger order; `SdlcResult.ledger` is the
 * `ledger.md` that write answered (null iff it failed), and null with no ledger write at all iff the run kept no question. */
export const oneEntryPerQuestion: Check = ({ run, result, effects, steps }) => {
  const out: string[] = [];
  const qids = run.ledger.map((e) => e.qid);
  const want = Array.from({ length: run.questions }, (_, i) => `q${i + 1}`);
  if ([...qids].sort((a, b) => qNum(a) - qNum(b)).join() !== want.join()) out.push(`ledger entries ${qids.join(",") || "none"} for ${run.questions} questions issued`);
  const writes = effects.flatMap((e, i) => (isLedgerWrite(e) ? [i] : []));
  const i = writes.at(-1);
  if (qids.length === 0) {
    if (writes.length > 0) out.push(`${writes.length} ledger writes in a run that kept no question`);
    if (result.ledger !== null) out.push(`SdlcResult.ledger ${result.ledger} in a run that kept no question`);
    return out;
  }
  const last = i === undefined ? undefined : effects[i];
  if (i === undefined || last?.kind !== "writeFiles") return [...out, "the run kept a question and never wrote the ledger"];
  const held = entryIds(last.files["ledger.json"]);
  if (held?.join() !== qids.join()) out.push(`the last ledger write holds ${held?.join(",") ?? "no entries"}, the run ends with ${qids.join(",")}`);
  else {
    // the last write holds the run's final ledger, entry by entry, and its events (spec §5.6 Ledger, M7)
    const want = JSON.parse(JSON.stringify({ entries: run.ledger, events: run.ledgerEvents })) as unknown;
    let got: unknown = null;
    try { got = JSON.parse(last.files["ledger.json"] ?? ""); } catch { got = null; }
    if (!isDeepStrictEqual(got, want)) out.push("the last ledger write's entries or events are not the run's final ledger");
  }
  const answer = steps.findLast((s) => isLedgerWrite(s.effect))?.result;
  const path = answer === undefined ? null : writtenLedger(answer);
  if (result.ledger !== path) out.push(`SdlcResult.ledger is ${String(result.ledger)}, the last ledger write answered ${String(path)}`);
  return out;
};

/** The effects a consult interleaves between its guardian send and its end (spec §16 AC4 rev 6.1): its launch writes, the owner's
 * checkpoints, its evidence. */
const inConsult = (e: Effect): boolean =>
  (e.kind === "writeFiles" && e.target === "launch") || (e.kind === "checkpoint" && isOwnerCheckpoint(e.name)) || (e.kind === "evidence" && e.label.startsWith("guardian:"));

/** A ledger write after every guardian result (AC15, M7): between a guardian send and the first effect that is no part of its
 * consult (the next send included), the ledger pair is written. `consultViolations` (machine-properties.test.ts) states the same rule
 * for the scripted tests; this is the plan's own key, kept with its planted mutants. */
export const ledgerAfterGuardian: Check = ({ effects }) =>
  effects.flatMap((e, i) => {
    if (!isGuardianSend(e)) return [];
    for (let j = i + 1; j < effects.length && inConsult(effects[j]); j++) if (isLedgerWrite(effects[j])) return [];
    return [`${at(i, e)}: no ledger write after its result`];
  });

/** Every `sdlc-shift-q<n>` and `sdlc-adjust` checkpoint outside every scope (AC15): it names no worktree, and the file it shows
 * (`view`) is in no slice's worktree. */
export const ownerCheckpointsOutside: Check = (t) => [...ownerCheckpointsNoScope(t), ...ownerCheckpointsInConsult(t)];
/** An owner checkpoint stands in a consult's interleave (outside every scope): directly after the launch write of its own
 * proposal alone (`proposals/q<n>.md` for `sdlc-shift-q<n>`, `proposals/adjust.md` for `sdlc-adjust`, `proposals/adjust-assess.md` for `sdlc-adjust-assess`),
 * and between it and the guardian send before it (a blocking one's, schema ruling; a queue or assess-only batch's, schema
 * queueRuling) only the consult's own effects. */
export const ownerCheckpointsInConsult: Check = ({ effects }) =>
  effects.flatMap((e, i) => {
    if (e.kind !== "checkpoint" || !isOwnerCheckpoint(e.name)) return [];
    const shift = /^sdlc-shift-(q[0-9]+)$/.exec(e.name);
    const proposal = `proposals/${shift?.[1] ?? e.name.slice("sdlc-".length)}.md`;
    const prev = effects[i - 1];
    const keys = prev?.kind === "writeFiles" && prev.target === "launch" && prev.worktree === null ? Object.keys(prev.files) : [];
    if (keys.length !== 1 || keys[0] !== proposal) return [`${at(i, e)}: not directly after the launch write of its proposal`];
    let j = i - 1;
    while (j >= 0 && !isGuardianSend(effects[j]) && inConsult(effects[j])) j--;
    const send = effects[j];
    const schema = shift !== null ? "ruling" : "queueRuling";
    return send !== undefined && isGuardianSend(send) && send.schema === schema ? [] : [`${at(i, e)}: not inside a consult (${send === undefined ? "nothing" : describe(send)} before it)`];
  });
const ownerCheckpointsNoScope: Check = ({ effects, steps }) => {
  const trees = steps.flatMap((s) =>
    s.effect.kind === "openWorktree" && s.result.ok && typeof s.result.value === "object" && s.result.value !== null && "path" in s.result.value
      ? [String(s.result.value.path).replace(/\/+$/, "")] : []);
  return effects.flatMap((e, i) => {
    if (e.kind !== "checkpoint" || !isOwnerCheckpoint(e.name)) return [];
    const w: unknown = (e as { worktree?: unknown }).worktree;
    if (w !== undefined && w !== null) return [`${at(i, e)}: names the worktree ${String(w)}`];
    const inside = trees.find((p) => e.view !== null && (e.view === p || e.view.startsWith(`${p}/`)));
    return inside === undefined ? [] : [`${at(i, e)}: shows ${e.view} inside the worktree ${inside}`];
  });
};

/** A send that retries the one before it (a guardian failure, spec §5.6 Guardian failure): only that send's ledger write stands
 * between them. */
const isRetry = (effects: readonly Effect[], prev: number, i: number): boolean => prev !== -1 && i === prev + 2 && isLedgerWrite(effects[prev + 1]);

/** The consult count (spec §5.6 Consult count and limit, M4, M11): every guardian send counted (`run.guardian.consults`); a
 * blocking consult's first send never makes the count exceed `maxConsults`, its rotation retry by 1 at most; the queue and
 * assess-only batches (schema `queueRuling`) are counted and never refused (`phase adjust` is followed by the first batch at
 * once) and each sends 1..QUEUE_BATCH_MAX ids. */
export const consultCount: Check = (t) => {
  const { effects, steps, run, info } = t;
  const out: string[] = [];
  const max = info.cfg.workflows.hybrid.guardian.maxConsults;
  let count = 0;
  let prev = -1;
  let prevRetry = false;
  effects.forEach((e, i) => {
    if (!isGuardianSend(e)) return;
    count++;
    const retry = isRetry(effects, prev, i);
    if (retry && prevRetry) out.push(`${at(i, e)}: a second retry of one consult (a second failure ends it)`);
    const before = effects[prev];
    if (retry && before !== undefined && isGuardianSend(before) && before.label === e.label) out.push(`${at(i, e)}: the retry keeps the failed send's handle generation (a retry rotates)`);
    prevRetry = retry;
    prev = i;
    if (isQueueSend(e)) {
      const n = batchIds(e.prompt).length;
      if (n < 1 || n > QUEUE_BATCH_MAX) out.push(`${at(i, e)}: a batch of ${n} ids (1..${QUEUE_BATCH_MAX})`);
      return;
    }
    if (!retry && count > max) out.push(`${at(i, e)}: a blocking consult's first send is consult ${count}, maxConsults ${max}`);
    if (retry && count > max + 1) out.push(`${at(i, e)}: a rotation retry is consult ${count}, maxConsults ${max} (+1)`);
  });
  if (run.guardian.consults !== count) out.push(`${count} guardian sends, ${run.guardian.consults} counted`);
  // the limit refuses a consult only when its first send would pass maxConsults
  if (/^guardian consult limit [0-9]+ reached /.test(t.result.message) && count + 1 <= max) out.push(`a consult refused at ${count} guardian sends, maxConsults ${max}`);
  const adjust = effects.findIndex((e) => e.kind === "phase" && e.name === "adjust");
  if (adjust !== -1 && steps[adjust]?.result.ok === true && effects[adjust + 1] !== undefined && !isQueueSend(effects[adjust + 1])) out.push(`${at(adjust + 1, effects[adjust + 1])}: phase adjust is not followed by the queue consult's first batch`);
  return out;
};

const FAILED_TWICE = /^guardian (queue|assess-only) consult: batch ([0-9]+) of ([0-9]+) failed twice \(.*\); (q[0-9]+(?:, q[0-9]+)*) stay unassessed/s;

/** Queue conservation (spec §5.6 Queue resolution (2), (8), M11; M6.22 review L1). Per consult (the queue consult after `phase
 * adjust`; the assess-only consult after the adjustment slice's open): Q = the ids of its non-blocking entries in ledger order (the
 * planned slices' for the queue consult, the adjustment slice's for the assess-only one), B = its batches' id lists, a retry
 * collapsed into its batch. Batch k is Q's k-th run of QUEUE_BATCH_MAX ids (so B is a prefix of Q); a warning `batch k of n failed
 * twice` names Q from batch k's start as unassessed (their decisions `unassessed`), n batches, k the last sent; without it a
 * run that reached finalize sent every batch (B = Q), and a run with queued questions that reached finalize had its `phase adjust`. */
export const queueConservation: Check = ({ effects, run, info, steps }) => {
  const out: string[] = [];
  const finalized = effects.some((e) => e.kind === "phase" && e.name === "finalize");
  const adjust = effects.findIndex((e) => e.kind === "phase" && e.name === "adjust");
  const queued = run.ledger.filter((e) => !e.question.blocking);
  if (adjust === -1) {
    if (finalized && info.cfg.workflows.hybrid.guardian.enable && queued.length > 0) out.push(`queued ${queued.map((e) => e.qid).join(", ")} and no phase adjust before finalize`);
    return out;
  }
  const open = effects.findIndex((e, i) => i > adjust && e.kind === "openWorktree");
  const opened = open === -1 ? null : effects[open];
  const adjId = opened?.kind === "openWorktree" ? opened.worktree.replace(/^slice-/, "") : null;
  const consults = [
    { kind: "queue", from: adjust, to: open === -1 ? effects.length : open, q: queued.filter((e) => e.sources[0].sliceId !== adjId) },
    { kind: "assess-only", from: open === -1 ? effects.length : open, to: effects.length, q: queued.filter((e) => e.sources[0].sliceId === adjId) },
  ];
  for (const c of consults) {
    const Q = c.q.map((e) => e.qid);
    const B: string[][] = [];
    let prev = -1;
    effects.forEach((e, i) => {
      if (!isGuardianSend(e)) return;
      const retry = isRetry(effects, prev, i);
      prev = i;
      if (i <= c.from || i >= c.to || !isQueueSend(e)) return;
      const ids = batchIds(e.prompt);
      if (retry && B.at(-1)?.join() === ids.join()) return;
      B.push(ids);
    });
    const label = c.kind === "queue" ? "queue" : "assess";
    const ruled = new Set(B.flatMap((ids, k) => (effects.some((e, i) => i > c.from && i < c.to && e.kind === "evidence" && e.label === `guardian:${label}:${k + 1}`) ? ids : [])));
    for (const qid of Q) {
      const e = run.ledger.find((x) => x.qid === qid);
      if (e === undefined) continue;
      if (ruled.has(qid) && (e.ruling === null || e.route === "queue")) out.push(`${c.kind}: ${qid} was ruled by its batch, its entry is ${e.route} ${e.decision}`);
      if (!ruled.has(qid) && finalized && (e.ruling !== null || e.route !== "queue" || e.decision !== "unassessed")) out.push(`${c.kind}: ${qid} no batch ruled is ${e.route} ${e.decision}`);
    }
    B.forEach((ids, k) => {
      const want = Q.slice(k * QUEUE_BATCH_MAX, (k + 1) * QUEUE_BATCH_MAX);
      if (ids.join() !== want.join()) out.push(`${c.kind} batch ${k + 1} sends ${ids.join(", ")}, not ${want.join(", ") || "nothing"} (Q ${Q.join(", ")})`);
    });
    const warned = run.warnings.flatMap((w) => {
      const m = FAILED_TWICE.exec(w);
      return m !== null && m[1] === c.kind ? [m] : [];
    });
    if (warned.length > 1) out.push(`${warned.length} failed-twice warnings of the ${c.kind} consult`);
    const n = Math.ceil(Q.length / QUEUE_BATCH_MAX);
    const m = warned[0];
    if (m !== undefined) {
      const k = Number(m[2]);
      const left = Q.slice((k - 1) * QUEUE_BATCH_MAX);
      if (Number(m[3]) !== n || B.length !== k) out.push(`${c.kind}: batch ${k} of ${m[3]} failed twice, with ${B.length} batches sent of ${n}`);
      if (m[4] !== left.join(", ")) out.push(`${c.kind}: the warning leaves ${m[4]} unassessed, not ${left.join(", ")}`);
      for (const qid of left) {
        const e = run.ledger.find((x) => x.qid === qid);
        if (e?.decision !== "unassessed") out.push(`${c.kind}: ${qid} left unassessed by the warning is ${e?.decision ?? "not in the ledger"}`);
      }
      // the failing batch was sent twice (its retry), not once
      const kIds = Q.slice((k - 1) * QUEUE_BATCH_MAX, k * QUEUE_BATCH_MAX).join();
      const sent = effects.filter((e, i) => i > c.from && i < c.to && isGuardianSend(e) && isQueueSend(e) && batchIds(e.prompt).join() === kIds).length;
      if (sent !== 2) out.push(`${c.kind}: batch ${k} failed twice after ${sent} sends`);
      // a consult that failed twice leaves no adjustment (spec §5.6: adjustment → backlog)
      for (const qid of Q) if (run.ledger.find((x) => x.qid === qid)?.decision === "adjustment") out.push(`${c.kind}: ${qid} stays adjustment after batch ${k} failed twice`);
    } else if (finalized && B.flat().join() !== Q.join()) out.push(`${c.kind}: the batches sent ${B.flat().join(", ") || "nothing"}, the queue held ${Q.join(", ")}`);
  }
  // an entry ends `adjustment` only if an adjustment slice ran; the owner's No and a slice not run send them to the backlog
  const ownerNo = steps.some((s, i) => (open === -1 || i < open) && s.effect.kind === "checkpoint" && isAdjustCheckpoint(s.effect.name) && s.result.ok && (s.result.value as { approved?: unknown }).approved === false);
  const adjRan = adjId !== null && !run.warnings.some((w) => w.includes("adjustment slice not opened"));
  if (ownerNo || (finalized && !adjRan)) for (const e of run.ledger) if (e.decision === "adjustment") out.push(`${e.qid} ends adjustment and no adjustment slice ran`);
  return out;
};

// ---------------------------------------------------------------- the branches of a runWave (M3.T2, spec §3.3)

export type TracedEffect = Exclude<Effect, RunWaveEffect> | WaveTrace;
export type WaveStepTrace = { effect: TracedEffect; answer: EffectResult } | { threw: string };
export interface WaveFinishTrace { status: "completed" | "paused" | "failed" | "capped" | "threw"; code: string | null; detail: unknown }
export interface WaveBranchTrace { id: string; worktree: string; priority: number | null; steps: WaveStepTrace[]; finish: WaveFinishTrace }
export interface WaveTrace { kind: "runWave"; waveIndex: number; truncated: boolean; branches: WaveBranchTrace[] }

/** The answers a branch takes at most (spec §3.3; a slice of today takes 15 effects when all goes well). */
const WAVE_STEP_CAP = 64;
/** How deep a wave nested in a branch is traced; a deeper one is marked `truncated`. */
const WAVE_NEST_CAP = 2;

const frozenCopy = <T>(x: T): T => deepFreeze(structuredClone(x));

/** The answer to an effect of a branch whose id is `branch` (spec §3.3). */
export type WaveAnswer = (e: Effect, branch: string) => EffectResult;

/** The answers when the caller gives none: sim.ts's happy world for the effects a branch may ask for, and an `openWorktree`
 * answered as the wave runner answers it (`WaveWorktreeInfo`). A wave is refused, as the wave runner refuses one. A fresh
 * world per trace, so that its counters start again. */
function happyAnswer(): WaveAnswer {
  const world = happyWorld({ plan: { slices: [], suiteCheck: null }, design: designOf("low") }, new Map());
  return (e, branch) => {
    switch (e.kind) {
      case "runWave": return err("WAVE_REFUSED", "a branch may not ask for a wave");
      case "openWorktree": return ok({ id: branch, name: e.worktree, path: `/runs/r1/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
      default: return world(e);
    }
  };
}

/** The answers a wave is also traced under (spec §3.3): every shell exits 1, or every agent fails; `openWorktree` succeeds in
 * both. Named, so that a failure says which answers showed it. */
export const WAVE_SCRIPTS: Readonly<Record<"shellFails" | "agentFails", () => WaveAnswer>> = {
  shellFails: () => {
    const base = happyAnswer();
    return (e, branch) => (e.kind === "shell" ? ok({ exitCode: 1, stdout: "FAIL\n", stderr: "" }) : base(e, branch));
  },
  agentFails: () => {
    const base = happyAnswer();
    return (e, branch) => (e.kind === "agent" ? err("AGENT_FAILED", "the agent failed") : base(e, branch));
  },
};

/** A start or an advance; null when it threw, the throw then being a step of the trace. */
function attempt(f: () => WaveBranchStep, steps: WaveStepTrace[]): WaveBranchStep | null {
  try {
    return f();
  } catch (x) {
    steps.push({ threw: x instanceof Error ? x.message : String(x) });
    return null;
  }
}

/** A finish as the wave runner ends it: a finish that is no JSON is a failed branch, `RESULT_INVALID` (`wave-runner.ts` `finished`). */
const finishTrace = (f: WaveBranchFinish): WaveFinishTrace => {
  const asValue: unknown = f; // the guard below narrows its argument: the finish itself keeps its type
  if (!jsonValue(asValue)) {
    const said = f.status === "failed" ? `failed (${f.code}: ${f.message})` : f.status;
    return { status: "failed", code: "RESULT_INVALID", detail: { message: `the branch ended as ${said}, but its outcome is no JSON` } };
  }
  switch (f.status) {
    case "completed": return { status: f.status, code: null, detail: frozenCopy({ payload: f.payload }) };
    case "paused": return { status: f.status, code: null, detail: frozenCopy({ reason: f.reason, payload: f.payload }) };
    case "failed": return { status: f.status, code: f.code, detail: frozenCopy({ message: f.message, payload: f.payload }) };
  }
};

function traceBranch(b: WaveBranchSpec, answer: WaveAnswer, depth: number): WaveBranchTrace {
  const steps: WaveStepTrace[] = [];
  const end = (finish: WaveFinishTrace): WaveBranchTrace => deepFreeze<WaveBranchTrace>({ id: b.id, worktree: b.worktree, priority: b.priority ?? null, steps, finish });
  let step = attempt(() => b.start(), steps);
  for (;;) {
    if (step === null) return end({ status: "threw", code: null, detail: {} });
    if (step.done) return end(finishTrace(step.outcome));
    if (steps.length >= WAVE_STEP_CAP) return end({ status: "capped", code: null, detail: {} });
    const { state, effect } = step;
    const result = deepFreeze(answer(effect, b.id));
    steps.push({ effect: effect.kind === "runWave" ? traceWave(effect, answer, depth + 1) : frozenCopy(effect), answer: result });
    step = attempt(() => b.advance(state, result), steps);
  }
}

function traceWave(w: RunWaveEffect, answer: WaveAnswer, depth: number): WaveTrace {
  if (depth > WAVE_NEST_CAP) return deepFreeze<WaveTrace>({ kind: "runWave", waveIndex: w.waveIndex, truncated: true, branches: [] });
  return deepFreeze<WaveTrace>({ kind: "runWave", waveIndex: w.waveIndex, truncated: false, branches: w.branches.map((b) => traceBranch(b, answer, depth)) });
}

const defaultTraces = new WeakMap<RunWaveEffect, WaveTrace>();

/** A `runWave` as plain JSON (spec §3.3): each branch is stepped, `start` then `advance` on the answer to each effect it
 * asked for, until it finishes or has taken 64 answers (then `capped`). `answer` chooses an answer by effect; without one
 * the happy world answers, and the trace is kept per effect object, so that a check never steps a branch twice. A throwing
 * start or advance is a step (`threw`). Effects are copied, answers frozen; a wave a branch asks for is traced in turn. */
export function traceWaveEffect(effect: RunWaveEffect, answer?: WaveAnswer): WaveTrace {
  if (answer !== undefined) return traceWave(effect, answer, 0);
  const known = defaultTraces.get(effect);
  if (known !== undefined) return known;
  const traced = traceWave(effect, happyAnswer(), 0);
  defaultTraces.set(effect, traced);
  return traced;
}

/** The fields of a traced wave: its index, and per branch its id, worktree and priority, its steps through `fieldsOf` (a
 * nested wave through this too) and the status and code of its finish. */
const waveFields = (w: WaveTrace): unknown[] => [
  w.kind,
  w.waveIndex,
  w.truncated,
  w.branches.map((b) => [
    b.id,
    b.worktree,
    b.priority,
    b.steps.map((s) => ("threw" in s ? ["threw", s.threw] : s.effect.kind === "runWave" ? waveFields(s.effect) : fieldsOf(s.effect))),
    [b.finish.status, b.finish.code],
  ]),
];

export const fieldsOf = (e: Effect): unknown[] => {
  switch (e.kind) {
    case "agent": return [e.kind, e.label, e.step, e.model, e.schema, e.worktree, e.session, e.guides];
    case "shell": return [e.kind, e.label, e.cmd, e.worktree];
    case "checkpoint": return [e.kind, e.name];
    case "evidence": return [e.kind, e.label];
    case "writeFiles": return [e.kind, e.target, e.worktree, Object.keys(e.files).sort()];
    case "phase": return [e.kind, e.name];
    case "openWorktree": return [e.kind, e.worktree];
    case "usage": return [e.kind];
    case "runWave": return waveFields(traceWaveEffect(e));
  }
};
/** A result of an agent that carries a question (a worker's report, a review's). */
const asks = (r: EffectResult): boolean =>
  r.ok && typeof r.value === "object" && r.value !== null && "questions" in r.value && Array.isArray(r.value.questions) && r.value.questions.length > 0;

/** A run without questions is the same with the guardian on and off (AC15, rev 6.1 M10): the run replayed on the same results
 * with `guardian.enable` flipped gives the effects equal on kind, label, step, model, schema name, worktree, session, guides,
 * shell command, checkpoint name, `writeFiles` target and file names (and the phase's name, the opened worktree); agent
 * prompts, evidence content and the checkpoints' texts are not compared. A run in which any agent asked is not compared. */
export const guardianOnOffEqual: Check = (t) => {
  if (t.steps.some((s) => (s.effect.kind === "agent" && asks(s.result)) || s.inner?.some((x) => x.effect.kind === "agent" && asks(x.result)))) return [];
  const cfg = structuredClone(t.info.cfg);
  cfg.workflows.hybrid.guardian.enable = !cfg.workflows.hybrid.guardian.enable;
  const other = replay({ ...t, info: { ...t.info, cfg } });
  const out: string[] = [];
  const n = Math.max(t.effects.length, other.effects.length);
  for (let i = 0; i < n && out.length === 0; i++) {
    const [a, b] = [t.effects[i], other.effects[i]];
    if (a === undefined || b === undefined || JSON.stringify(fieldsOf(a)) !== JSON.stringify(fieldsOf(b))) {
      out.push(`#${i}: ${a === undefined ? "none" : describe(a)} with the guardian ${cfg.workflows.hybrid.guardian.enable ? "off" : "on"}, ${b === undefined ? "none" : describe(b)} with it ${cfg.workflows.hybrid.guardian.enable ? "on" : "off"} (${JSON.stringify(a === undefined ? null : fieldsOf(a))} ≠ ${JSON.stringify(b === undefined ? null : fieldsOf(b))})`);
    }
  }
  return out;
};

export const CONSULT_PROPERTIES: Record<string, Check> = {
  "no guardian effect inside a scope": noGuardianEffectInScope,
  "one ledger entry per question at the run's end, SdlcResult.ledger iff one was kept": oneEntryPerQuestion,
  "a ledger write after every guardian result": ledgerAfterGuardian,
  "every sdlc-shift-* and sdlc-adjust checkpoint outside every scope": ownerCheckpointsOutside,
  "the consult count: maxConsults, the retry's +1, queue batches counted, never refused, ≤ QUEUE_BATCH_MAX ids": consultCount,
  "queue conservation: batches of the queued ids in ledger order, a batch failing twice leaves the rest unassessed": queueConservation,
  "question-free runs: guardian on ≡ off on the AC15 fields": guardianOnOffEqual,
};

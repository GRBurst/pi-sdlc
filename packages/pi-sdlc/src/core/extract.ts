// Plan-time extractors for the deterministic tier scoring (AC-4..AC-8, CT-7, CT-8): the planned
// paths, the test/doc/subject classification, the tree/manifest/refs read commands, and the reducer
// from their outputs to witnesses, levels and the `score` evidence. Pure: no node, pi or pew imports.
import { READ_CAP, READ_TIMEOUT_MS, boundedReadCmd, classifyRead, q, readCmd } from "./commands.ts";
import type { ShellOutput } from "./commands.ts";
import type { ScoringConfig } from "./config.ts";
import { clip } from "./decode.ts";
import { isTestPath, normPath } from "./plan.ts";
import { scoreTier } from "./scoring.ts";
import { SURFACES_PATH, globMatch, parseSurfaces } from "./surfaces.ts";
import { textLines } from "./text.ts";
import { RISK_SIGNAL_KINDS } from "./types.ts";
import type { Effect, Level, RiskSignalKind, TddPlan, TierScore, Witness } from "./types.ts";
import { parseWitnessDoc } from "./witness-doc.ts";

type ShellEffect = Extract<Effect, { kind: "shell" }>;

// --- CT-7: the read commands and their labels ---

export const TREE_LABEL = "score-tree:-:0";
export const SURFACES_LABEL = "score-surfaces:-:0";
export const refsLabel = (index: number): string => `score-refs:-:${index}`;
/** The label of a configured witness command by its position in `scoring.commands`. */
export const commandLabel = (index: number): string => `score-command:-:${index}`;

export function treeShell(launchHead: string): ShellEffect {
  return { kind: "shell", label: TREE_LABEL, worktree: null, ...readCmd(`git ls-tree -r -z --name-only ${launchHead}`) };
}

export function surfacesShell(launchHead: string): ShellEffect {
  return { kind: "shell", label: SURFACES_LABEL, worktree: null, ...readCmd(`git show ${launchHead}:${SURFACES_PATH}`) };
}

const RE_SPECIAL = new Set(["\\", ".", "[", "]", "{", "}", "(", ")", "*", "+", "?", "^", "$", "|"]);

export function refsShell(launchHead: string, basename: string, index = 0): ShellEffect {
  let body = "";
  for (const ch of basename) body += RE_SPECIAL.has(ch) ? `\\${ch}` : ch;
  const re = `(^|[^A-Za-z0-9_.-])${body}([^A-Za-z0-9_]|$)`;
  return {
    kind: "shell", label: refsLabel(index), worktree: null,
    ...readCmd(`git grep -l -z -I -E -e ${q(re)} ${launchHead} --; c=$?; [ $c -le 1 ] || exit $c`),
  };
}

/** A configured witness command as it is: a read in the launch checkout that ends itself, never a check (those mark the checkout's new files). */
export function commandShell(cmd: string, index: number): ShellEffect {
  return { kind: "shell", label: commandLabel(index), worktree: null, ...boundedReadCmd(cmd, READ_TIMEOUT_MS) };
}

// --- AC-5: the planned paths and their classification ---

export function plannedPaths(plan: TddPlan): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string): void => {
    const n = normPath(p);
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  for (const s of plan.slices) {
    for (const f of s.files) add(f);
    for (const t of s.tests) add(t);
  }
  return out;
}

const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export function isDocPath(path: string, docExtensions: readonly string[]): boolean {
  const b = baseOf(path);
  const i = b.lastIndexOf(".");
  return i > 0 && docExtensions.includes(b.slice(i));
}

/** The stem of a path (AC-7): its basename before its first `.` that is not at index 0. */
export function stemOf(path: string): string {
  const b = baseOf(path);
  const i = b.indexOf(".", 1);
  return i < 0 ? b : b.slice(0, i);
}

// --- the reducer ---

/** One subject's facts, reduced as the reads come in. */
export interface SubjectFacts {
  path: string;
  stemTest: boolean;
  relatedTest: boolean;
}

/** The score's sub-state across the plan phase's score steps. */
export interface ScoreState {
  planned: string[];
  tests: string[];
  docs: string[];
  subjects: SubjectFacts[];
  basenames: string[];
  remaining: string[];
  witnesses: Witness[];
  undecided: string | null;
  manifestTracked: boolean | null; // null: the tree was not read
}

export function scoreStart(plan: TddPlan, scoring: ScoringConfig, markers: readonly string[]): ScoreState {
  const planned = plannedPaths(plan);
  const listed = new Set(plan.slices.flatMap((s) => s.tests.map(normPath)));
  const tests = planned.filter((p) => listed.has(p) || isTestPath(p, { tests: [] }, markers));
  const docs = planned.filter((p) => isDocPath(p, scoring.docExtensions));
  return {
    planned, tests, docs, subjects: [], basenames: [], remaining: [],
    witnesses: [], undecided: null, manifestTracked: null,
  };
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const failed = (read: string, out: ShellOutput): string =>
  `${read}: exited ${out.exitCode === null ? "by signal" : out.exitCode}`;
/** The first reason stays, clipped: a manifest or a command's document can put up to 1 MiB of its own text into one. */
const undecide = (state: ScoreState, reason: string): ScoreState =>
  state.undecided !== null ? state : { ...state, undecided: clip(reason), remaining: [] };

export function applyTree(state: ScoreState, out: ShellOutput, markers: readonly string[]): ScoreState {
  if (state.undecided !== null) return state;
  if (out.exitCode !== 0) return undecide(state, failed("git ls-tree", out));
  const tracked = out.stdout.split("\0").filter((x) => x !== "");
  const trackedSet = new Set(tracked);
  const stems = new Set(
    tracked.filter((t) => state.tests.includes(t) || isTestPath(t, { tests: [] }, markers)).map(stemOf),
  );
  const subjects: SubjectFacts[] = state.planned
    .filter((p) => trackedSet.has(p) && !state.tests.includes(p) && !state.docs.includes(p))
    .map((path) => {
      const stemTest = stems.has(stemOf(path));
      return { path, stemTest, relatedTest: stemTest };
    });
  const basenames: string[] = [];
  for (const s of subjects) {
    const b = baseOf(s.path);
    if (!basenames.includes(b)) basenames.push(b);
  }
  const next: ScoreState = {
    ...state, subjects, basenames, remaining: basenames, manifestTracked: trackedSet.has(SURFACES_PATH),
  };
  const bad = basenames.find((b) => CONTROL.test(b));
  return bad === undefined ? next : undecide(next, `git grep ${JSON.stringify(bad)}: control character in basename`);
}

export function applySurfaces(state: ScoreState, out: ShellOutput): ScoreState {
  if (state.undecided !== null || !state.manifestTracked) return state;
  if (out.exitCode !== 0) return undecide(state, failed(SURFACES_PATH, out));
  const parsed = parseSurfaces(out.stdout);
  if (!parsed.ok) return undecide(state, `${SURFACES_PATH}: ${parsed.errors[0] ?? "invalid"}`);
  const found: Witness[] = [];
  for (const path of state.planned) {
    for (const kind of RISK_SIGNAL_KINDS) {
      const hits = parsed.entries.filter((e) => e.kind === kind && globMatch(e.glob, path));
      if (hits.length === 0) continue;
      const level = hits.some((e) => e.level === 2) ? 2 : 1;
      const first = hits.find((e) => e.level === level);
      if (first) found.push({ kind, level, path, rule: "surface", detail: first.glob });
    }
  }
  return { ...state, witnesses: [...state.witnesses, ...found] };
}

/** `all` with the command witness `w`: one per kind and path, the higher level where the pair first came. */
function withCommandWitness(all: readonly Witness[], w: Witness): Witness[] {
  const same = all.findIndex((x) => x.rule === "command" && x.kind === w.kind && x.path === w.path);
  if (same < 0) return [...all, w];
  return w.level > all[same].level ? all.with(same, w) : [...all];
}

/** A colour or cursor code (CSI). What a failed Node program prints after its message says nothing of why: its stack frames, the
 * list of its require stack, and its properties and version. */
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const NODE_AFTER = /^\s+at |^Require stack:/;
const NODE_VERSION = /^Node\.js v\d/;
const noise = (stderr: string): string => {
  const lines = stderr.replace(CSI, "").split("\n");
  const at = lines.findIndex((l) => NODE_AFTER.test(l));
  return (at < 0 ? lines : lines.slice(0, at)).filter((l) => !NODE_VERSION.test(l)).join("\n");
};

/** The output of the configured witness command `name`: its witnesses on planned paths join the score, those on other paths are
 * dropped. A command that failed, or a document with any error, undecides the score and adds none. */
export function applyCommand(state: ScoreState, out: ShellOutput, name: string): ScoreState {
  if (state.undecided !== null) return state;
  const read = `command ${name}`;
  if (classifyRead(out) === "oversized") return undecide(state, `${read}: stdout over ${READ_CAP} bytes`);
  if (out.exitCode === 124) return undecide(state, `${read}: timed out after ${READ_TIMEOUT_MS / 1000} s`);
  if (out.exitCode !== 0) {
    const said = clip(textLines(noise(out.stderr)).at(-1) ?? "", 200);
    return undecide(state, said === "" ? failed(read, out) : `${failed(read, out)}: ${said}`);
  }
  const parsed = parseWitnessDoc(out.stdout);
  if (!parsed.ok) return markUndecided(state, read, parsed.errors[0] ?? "invalid"); // an unknown key's name may hold line ends
  const found = parsed.witnesses
    .filter((w) => state.planned.includes(w.path))
    .map((w): Witness => ({ kind: w.kind, level: w.level, path: w.path, rule: "command", detail: `${name}: ${w.detail}` }));
  return { ...state, witnesses: found.reduce(withCommandWitness, state.witnesses) };
}

export function applyRefs(
  state: ScoreState,
  out: ShellOutput,
  launchHead: string,
  scoring: ScoringConfig,
  markers: readonly string[],
): ScoreState {
  if (state.undecided !== null) return state;
  const b = state.remaining[0];
  if (b === undefined) return state;
  const read = `git grep ${b}`;
  if (out.exitCode !== 0) return undecide(state, failed(read, out));
  const prefix = `${launchHead}:`;
  const entries = out.stdout.split("\0").filter((x) => x !== "");
  if (entries.some((e) => !e.startsWith(prefix))) {
    return undecide(state, `${read}: output entry lacks the ${prefix} prefix`);
  }
  const refs = [...new Set(entries.map((e) => e.slice(prefix.length)))];
  const isTest = (p: string): boolean => state.tests.includes(p) || isTestPath(p, { tests: [] }, markers);
  const isDoc = (p: string): boolean => isDocPath(p, scoring.docExtensions);
  const refTest = refs.some(isTest);
  const witnesses = [...state.witnesses];
  const subjects = state.subjects.map((s) => {
    if (baseOf(s.path) !== b) return s;
    const n = refs.filter((r) => r !== s.path && !isTest(r) && !isDoc(r)).length;
    const level = n >= scoring.fanIn.level2 ? 2 : n >= scoring.fanIn.level1 ? 1 : null;
    if (level !== null) {
      witnesses.push({ kind: "high_fan_in", level, path: s.path, rule: "fan_in", detail: `${n} referencing files` });
    }
    return { ...s, relatedTest: s.relatedTest || refTest };
  });
  return { ...state, subjects, witnesses, remaining: state.remaining.slice(1) };
}

/** Marks the score undecided (AC-8) for a score read whose effect failed. */
export function markUndecided(state: ScoreState, read: string, detail: string): ScoreState {
  return undecide(state, `${read}: ${detail}`.split("\n")[0] ?? read);
}

const RULE_ORDER = { surface: 0, command: 1, fan_in: 2, tests: 3 } as const;

/** The kinds no built-in extractor produces: only a surfaces manifest or a witness command sees them. */
const DECLARED_KINDS = RISK_SIGNAL_KINDS.filter((k) => k !== "high_fan_in" && k !== "thin_or_missing_tests");

export function scoreOf(state: ScoreState, scoring: ScoringConfig): TierScore {
  const all = [...state.witnesses];
  if (state.undecided === null) {
    const lacking = state.subjects.filter((s) => !s.relatedTest);
    const level = lacking.length === 0 ? null : lacking.length === state.subjects.length ? 2 : 1;
    if (level !== null) {
      for (const s of lacking) {
        all.push({ kind: "thin_or_missing_tests", level, path: s.path, rule: "tests", detail: "no related test" });
      }
    }
  }
  const seen = new Set<string>();
  const unique = all.filter((w) => {
    const key = JSON.stringify([w.kind, w.path, w.rule]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const pos = (p: string): number => state.planned.indexOf(p);
  const witnesses = unique.sort((a, c) =>
    RISK_SIGNAL_KINDS.indexOf(a.kind) - RISK_SIGNAL_KINDS.indexOf(c.kind)
    || pos(a.path) - pos(c.path)
    || RULE_ORDER[a.rule] - RULE_ORDER[c.rule]);
  const levels = Object.fromEntries(
    RISK_SIGNAL_KINDS.map((k) => [k, witnesses.reduce<number>((m, w) => (w.kind === k && w.level > m ? w.level : m), 0)]),
  ) as Record<RiskSignalKind, Level>;
  const r = scoreTier(levels, scoring);
  const declared = state.manifestTracked === true || (scoring.commands?.length ?? 0) > 0;
  // Nobody knows while the tree was not read, or when a declared source may be what left the score undecided.
  const unknown = state.manifestTracked === null || (declared && state.undecided !== null);
  return {
    levels, witnesses, score: r.score, vetoes: r.vetoes,
    tier: state.undecided !== null ? "critical" : r.tier, undecided: state.undecided,
    unmeasured: unknown ? null : declared ? [] : [...DECLARED_KINDS],
  };
}

export function scoreEvidence(score: TierScore, scoring: ScoringConfig): string {
  const { points } = scoreTier(score.levels, scoring);
  const doc = {
    tier: score.tier,
    score: score.score,
    thresholds: { standard: scoring.thresholds.standard, critical: scoring.thresholds.critical },
    levels: Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, score.levels[k]])),
    points: Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, points[k]])),
    vetoes: score.vetoes,
    undecided: score.undecided,
    witnesses: score.witnesses.map((w) => ({ kind: w.kind, level: w.level, path: w.path, rule: w.rule, detail: w.detail })),
  };
  return JSON.stringify(doc, null, 2);
}

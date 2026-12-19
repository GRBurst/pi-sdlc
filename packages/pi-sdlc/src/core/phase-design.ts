// The design phase (spec §3 phases 1 and 2, §6, §8): the launch HEAD, the language listing, recon, design, brief (and, when it leaves a
// requirement id out, one more brief: the overview gate), `overview.md` into the launch dir, C1 and C2. It ends with the owner's approval at the effective tier and hands
// over to the plan phase; a rejected C1 ends the run (`rejected`), any failed effect or malformed
// result fails it (§15), also an evidence or `phase` effect that fails. Every step is one effect and
// one `advance`; the sub-state names the effect that is being awaited. The phase never reads usage
// and never seals its end: the machine does both for every phase. Pure: no node, pi or pew imports.
import { appendOverviewSections, briefPrompt, c1Checkpoint, overviewProblems, tidyBrief } from "./brief.ts";
import { READ_CAP, classifyRead, gitCmd, readCmd } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { guidesFor, lsFiles, repoLanguages } from "./languages.ts";
import { designPrompt, reconPrompt } from "./prompts.ts";
import { COMMIT_ID, briefValue, checkpointValue, clip, designValue, isStrs, shellValue, signalFloorValue, textValue, writeValue } from "./decode.ts";
import { oneLine } from "./text.ts";
import { effectiveTier, raiseOffered, signalFloorBasis } from "./routing.ts";
import type { SignalFloorBasis } from "./routing.ts";
import { failedEffect, finish, freshAgent, handOver, proceed, withEvidence } from "./state.ts";
import type { Finished, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import type { Design, Effect, EffectResult, Tier } from "./types.ts";

/** The tier whose model cells recon and design read: they run before the design proposes a tier, so
 * `standard`, or the owner's floor when that is higher (a floor never lowers a cell). */
const PRE_DESIGN_TIER: Tier = "standard";

/** The language listing (spec §6): the tracked files of the launch HEAD, NUL-separated, one bounded read. */
const LS_FILES = "git ls-files -z";

const C2 = "sdlc-raise-critical";
const OVERVIEW_FILE = "overview.md";

/** The brief agents the overview gate allows: the first (0) and one more (1) after a miss (spec §8, X11). */
type Attempt = 0 | 1;

/** Which effect the phase awaits. `write` keeps the overview (the brief's text and the core's sections) until its
 * path is known; `design_evidence` keeps the `content` it asked the host to keep (as the plan phase's evidence steps
 * do: kept = sent) and the risk-signal floor the design step computed, so the brief names what the run's tier was
 * decided on, whatever config this step is advanced with; `brief` carries that floor on and its `attempt`;
 * `overview_gate` keeps the brief's text, the requirement ids it left out and the check's `content` that it asked the
 * host to keep; `approved` is the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "head" }
  | { step: "languages" }
  | { step: "phase" }
  | { step: "recon" }
  | { step: "design" }
  | { step: "design_evidence"; content: string; signal: SignalFloorBasis }
  | { step: "brief"; attempt: Attempt; signal: SignalFloorBasis }
  | { step: "overview_gate"; attempt: Attempt; signal: SignalFloorBasis; overview: string; missing: string[]; content: string }
  | { step: "write"; overview: string }
  | { step: "overview_evidence" }
  | { step: "c1" }
  | { step: "c2" }
  | { step: "approved" };

/** How a failure names the effect that was awaited (spec §15). */
const WHAT: Record<Sub["step"], string> = {
  head: "launch HEAD",
  languages: "language listing",
  phase: "phase design",
  recon: "recon",
  design: "design",
  design_evidence: "evidence design",
  brief: "brief",
  overview_gate: "evidence overview-gate",
  write: `writing ${OVERVIEW_FILE}`,
  overview_evidence: "evidence overview",
  c1: "C1",
  c2: "C2",
  approved: "design phase",
};

/** The label of the overview gate's evidence for brief `attempt` (spec §8: `overview-gate:<n>`). */
const gateLabel = (attempt: Attempt): string => `overview-gate:${attempt}`;

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "design", run, sub });

const unexpected = (state: RunState<Sub>, expected: string): Finished =>
  finish(state, "failed", `${WHAT[state.sub.step]}: unexpected result (${expected})`);

/** A step of this phase: step, role and registry entry share the name; `attempt` is 0 but for the gate's second brief.
 * Its guides are `guidesFor`'s for the run's languages: the design's only, recon and the briefs get none (spec §6). */
const agent = (cfg: SdlcConfig, step: "recon" | "design" | "brief", tier: Tier, prompt: string, languages: readonly string[], attempt: Attempt = 0): Effect =>
  freshAgent(cfg, step, step, tier, attempt, prompt, guidesFor(step, languages, cfg));

/** The overview gate's check as the evidence keeps it (spec §8): the attempt, the ids the design requires, the ones the brief left out. */
const gateEvidence = (attempt: Attempt, design: Design, missing: readonly string[]): string =>
  JSON.stringify({ attempt, required: design.requirements.map((r) => r.id), missing }, null, 2);

const isAttempt = (v: unknown): v is Attempt => v === 0 || v === 1;

/** The design as the evidence keeps it, with how its tier came about (spec §5.1): the proposal, the
 * owner's floor (null: none), the risk-signal floor and the signals it was computed from. */
const designEvidence = (design: Design, ownerFloor: Tier | undefined, signalTier: Tier): string =>
  JSON.stringify({ design, proposed: design.tier, floor: ownerFloor ?? null, signalFloor: signalTier, signals: design.riskSignals }, null, 2);

/** The design and the tier, which every step after the design reads; null in a state that lost them
 * (the state is plain data an adapter may copy). */
function decided(run: RunFacts): { design: Design; tier: Tier } | null {
  return run.design === null || run.tier === null ? null : { design: run.design, tier: run.tier };
}

const lost = (state: RunState<Sub>, what: string): Finished =>
  finish(state, "failed", `design phase: the state has no ${what} (at ${WHAT[state.sub.step]})`);

/** A sub-state of this phase, as far as `advance` reads it. */
function isSub(x: unknown): x is Sub {
  if (typeof x !== "object" || x === null || !("step" in x) || typeof x.step !== "string") return false;
  if (!Object.hasOwn(WHAT, x.step)) return false;
  if (x.step === "design_evidence") return "content" in x && typeof x.content === "string" && "signal" in x && signalFloorValue(x.signal) !== null;
  if (x.step === "brief") return "attempt" in x && isAttempt(x.attempt) && "signal" in x && signalFloorValue(x.signal) !== null;
  if (x.step === "overview_gate") {
    return "attempt" in x && isAttempt(x.attempt) && "signal" in x && signalFloorValue(x.signal) !== null &&
      "overview" in x && typeof x.overview === "string" && "content" in x && typeof x.content === "string" &&
      "missing" in x && isStrs(x.missing);
  }
  return x.step !== "write" || ("overview" in x && typeof x.overview === "string");
}

/** The tier of recon and design (see PRE_DESIGN_TIER). */
const preDesignTier = (run: RunFacts): Tier => effectiveTier(PRE_DESIGN_TIER, run.input.tierFloor);

const withWarning = (run: RunFacts, warning: string | null): RunFacts =>
  warning === null ? run : { ...run, warnings: [...run.warnings, clip(warning)] };

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

/** The listing could not give the run its languages (over the cap, a failed git, a failed effect): none, one warning, and
 * the run goes on without guides (spec §6: never a failure). */
function withoutGuides(run: RunFacts, why: string): PhaseAdvance {
  const next = withWarning({ ...run, languages: [] }, `language listing: ${why}; no language guides`);
  return proceed(at(next, { step: "phase" }), { kind: "phase", name: "design" });
}

function start(run: RunFacts): PhaseAdvance {
  const cmd = gitCmd("git rev-parse HEAD");
  return proceed(at(run, { step: "head" }), { kind: "shell", label: "launch-head", worktree: null, ...cmd });
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "design phase: unknown sub-state");
  const { run } = state;
  const sub = unchecked;
  if (!r.ok) {
    // A listing that failed to run is a warning, as a failing git is; a cancelled run still ends (spec §6, §15).
    if (sub.step === "languages" && r.code !== "CANCELLED") return withoutGuides(run, `${r.code}: ${r.message}`);
    return failedEffect(state, WHAT[sub.step], r);
  }
  switch (sub.step) {
    case "head": {
      const out = shellValue(r.value);
      if (out === null) return unexpected(state, "a shell result");
      if (out.exitCode !== 0) {
        const why = out.stderr.trim();
        return finish(state, "failed", `${WHAT.head}: git rev-parse HEAD ${exited(out.exitCode)}${why === "" ? "" : `: ${clip(why)}`}`);
      }
      const head = out.stdout.trim();
      if (!COMMIT_ID.test(head)) return unexpected(state, "a commit id");
      const listing = { kind: "shell" as const, label: "languages:-:0", worktree: null, ...readCmd(LS_FILES) };
      return proceed(at({ ...run, launchHead: head }, { step: "languages" }), listing);
    }
    case "languages": {
      const out = shellValue(r.value);
      if (out === null) return unexpected(state, "a shell result");
      const read = classifyRead(out);
      switch (read) {
        case "ok":
          return proceed(at({ ...run, languages: repoLanguages(lsFiles(out.stdout), cfg) }, { step: "phase" }), { kind: "phase", name: "design" });
        case "oversized":
          return withoutGuides(run, `git ls-files output is over ${READ_CAP / (1024 * 1024)} MiB`);
        case "error": {
          const why = oneLine(out.stderr);
          return withoutGuides(run, `git ls-files ${exited(out.exitCode)}${why === "" ? "" : `: ${why}`}`);
        }
        default:
          return read satisfies never;
      }
    }
    case "phase": {
      return proceed(at(run, { step: "recon" }), agent(cfg, "recon", preDesignTier(run), reconPrompt(run.input), run.languages));
    }
    case "recon": {
      const recon = textValue(r.value);
      if (recon === null) return unexpected(state, "the agent's text");
      return proceed(at(run, { step: "design" }), agent(cfg, "design", preDesignTier(run), designPrompt(run.input, recon), run.languages));
    }
    case "design": {
      const design = designValue(r.value);
      if (design === null) return unexpected(state, "a Design");
      const signal = signalFloorBasis(cfg, design.riskSignals);
      const next = { ...run, design, tier: effectiveTier(design.tier, run.input.tierFloor, signal.tier) };
      const content = designEvidence(design, run.input.tierFloor, signal.tier);
      return proceed(at(next, { step: "design_evidence", content, signal }), { kind: "evidence", label: "design", content });
    }
    case "design_evidence": {
      const known = decided(run);
      if (known === null) return lost(state, "design");
      const { design, tier } = known;
      const next = withEvidence(run, "design", sub.content);
      try {
        const prompt = briefPrompt(next.input.task, design, tier, next.input.tierFloor, next.input.startContext, sub.signal);
        return proceed(at(next, { step: "brief", attempt: 0, signal: sub.signal }), agent(cfg, "brief", tier, prompt, next.languages));
      } catch (e) {
        // A state whose tier and signal floor no longer agree (an adapter bug): a failed run, as for C1 below.
        if (!(e instanceof RangeError)) throw e;
        return finish(at(next, { step: "brief", attempt: 0, signal: sub.signal }), "failed", clip(e.message));
      }
    }
    case "brief": {
      const known = decided(run);
      if (known === null) return lost(state, "design");
      const brief = briefValue(r.value);
      if (brief === null) return unexpected(state, "a Brief of 1 to 32768 characters");
      // The overview gate (spec §8, X11): every check is kept as evidence, before anything else is done with the overview.
      // It scans, and keeps, the tidied text: what the owner will see (M6.8 review M1).
      const overview = tidyBrief(brief.overview);
      const missing = overviewProblems(overview, known.design);
      const content = gateEvidence(sub.attempt, known.design, missing);
      const gate = { step: "overview_gate" as const, attempt: sub.attempt, signal: sub.signal, overview, missing, content };
      return proceed(at(run, gate), { kind: "evidence", label: gateLabel(sub.attempt), content });
    }
    case "overview_gate": {
      const known = decided(run);
      if (known === null) return lost(state, "design");
      const { design, tier } = known;
      const next = withEvidence(run, gateLabel(sub.attempt), sub.content);
      if (sub.missing.length === 0) {
        // The owner sees the design's assumptions and risk signals at C1 whatever the brief wrote: the core adds them.
        const overview = appendOverviewSections(sub.overview, design, sub.signal);
        return proceed(at(next, { step: "write", overview }), {
          kind: "writeFiles", target: "launch", worktree: null, files: { [OVERVIEW_FILE]: overview },
        });
      }
      if (sub.attempt === 1) return finish(at(next, sub), "failed", `overview: requirement ids missing: ${clip(sub.missing.map(oneLine).join(", "))}`);
      try {
        const prompt = briefPrompt(next.input.task, design, tier, next.input.tierFloor, next.input.startContext, sub.signal, sub.missing);
        return proceed(at(next, { step: "brief", attempt: 1, signal: sub.signal }), agent(cfg, "brief", tier, prompt, next.languages, 1));
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        return finish(at(next, sub), "failed", clip(e.message));
      }
    }
    case "write": {
      const written = writeValue(r.value);
      const named = written === null ? [] : written.files.filter((f) => f.slice(f.lastIndexOf("/") + 1) === OVERVIEW_FILE);
      // The one overview.md, in the dir the result names (§14.3 writes it with a trailing slash).
      if (written === null || named.length !== 1 || named[0] !== `${written.dir.replace(/\/+$/, "")}/${OVERVIEW_FILE}`) {
        return unexpected(state, `the absolute path of ${OVERVIEW_FILE} in the launch dir`);
      }
      const next = { ...run, launchDir: written.dir, overview: { path: named[0], text: sub.overview } };
      return proceed(at(next, { step: "overview_evidence" }), { kind: "evidence", label: "overview", content: sub.overview });
    }
    case "overview_evidence": {
      const known = decided(run);
      if (known === null) return lost(state, "design");
      if (run.overview === null) return lost(state, "overview");
      const { design, tier } = known;
      const next = withEvidence(run, "overview", run.overview.text);
      try {
        const c1: Effect = { kind: "checkpoint", ...c1Checkpoint(design, tier, run.overview.path, run.overview.text) };
        return proceed(at(next, { step: "c1" }), c1);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        return finish(at(next, { step: "c1" }), "failed", clip(e.message));
      }
    }
    case "c1": {
      const decision = checkpointValue(r.value);
      if (decision === null) return unexpected(state, "an approval");
      const next = withWarning(run, decision.viewWarning);
      const known = decided(next);
      if (known === null) return lost(state, "design");
      const { tier } = known;
      if (!decision.approved) {
        return finish(at(next, sub), "rejected",
          `The design was rejected at C1 (tier ${tier}). Relaunch with the feedback in the task, or in a handover file passed with --context.`);
      }
      if (!raiseOffered(cfg, tier)) return handOver(at(next, { step: "approved" }));
      const c2: Effect = {
        kind: "checkpoint", name: C2, prompt: `Raise this run to tier critical? It is at tier ${tier}.`, context: [], view: null,
      };
      return proceed(at(next, { step: "c2" }), c2);
    }
    case "c2": {
      const decision = checkpointValue(r.value);
      if (decision === null) return unexpected(state, "an approval");
      const next = withWarning(run, decision.viewWarning);
      return handOver(at(decision.approved ? { ...next, tier: "critical" } : next, { step: "approved" }));
    }
    case "approved":
      return finish(state, "failed", "design phase: advanced after its end");
  }
}

export const phaseDesign: Phase<Sub> = { next: "plan", start, advance };

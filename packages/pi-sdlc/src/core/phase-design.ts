// The design phase (spec §3 phases 1 and 2, §8): the launch HEAD, recon, design, brief, `overview.md`
// into the launch dir, C1 and C2. It ends with the owner's approval at the effective tier and hands
// over to the plan phase; a rejected C1 ends the run (`rejected`), any failed effect or malformed
// result fails it (§15), also an evidence or `phase` effect that fails. Every step is one effect and
// one `advance`; the sub-state names the effect that is being awaited. The phase never reads usage
// and never seals its end: the machine does both for every phase. Pure: no node, pi or pew imports.
import { briefPrompt, c1Checkpoint } from "./brief.ts";
import { gitCmd } from "./commands.ts";
import type { SdlcConfig } from "./config.ts";
import { designPrompt, reconPrompt } from "./prompts.ts";
import { COMMIT_ID, briefValue, checkpointValue, clip, designValue, shellValue, textValue, writeValue } from "./decode.ts";
import { effectiveTier, raiseOffered } from "./routing.ts";
import { failedEffect, finish, freshAgent, handOver, proceed, withEvidence } from "./state.ts";
import type { Finished, Phase, PhaseAdvance, RunFacts, RunState } from "./state.ts";
import type { Design, Effect, EffectResult, Tier } from "./types.ts";

/** The tier whose model cells recon and design read: they run before the design proposes a tier, so
 * `standard`, or the owner's floor when that is higher (a floor never lowers a cell). */
const PRE_DESIGN_TIER: Tier = "standard";

const C2 = "sdlc-raise-critical";
const OVERVIEW_FILE = "overview.md";

/** Which effect the phase awaits. `write` keeps the overview until its path is known; `approved` is
 * the hand-over, after which the phase is never advanced. */
type Sub =
  | { step: "head" }
  | { step: "phase" }
  | { step: "recon" }
  | { step: "design" }
  | { step: "design_evidence" }
  | { step: "brief" }
  | { step: "write"; overview: string }
  | { step: "overview_evidence" }
  | { step: "c1" }
  | { step: "c2" }
  | { step: "approved" };

/** How a failure names the effect that was awaited (spec §15). */
const WHAT: Record<Sub["step"], string> = {
  head: "launch HEAD",
  phase: "phase design",
  recon: "recon",
  design: "design",
  design_evidence: "evidence design",
  brief: "brief",
  write: `writing ${OVERVIEW_FILE}`,
  overview_evidence: "evidence overview",
  c1: "C1",
  c2: "C2",
  approved: "design phase",
};

const at = (run: RunFacts, sub: Sub): RunState<Sub> => ({ phase: "design", run, sub });

const unexpected = (state: RunState<Sub>, expected: string): Finished =>
  finish(state, "failed", `${WHAT[state.sub.step]}: unexpected result (${expected})`);

/** A step of this phase: step, role and registry entry share the name; one attempt. */
const agent = (cfg: SdlcConfig, step: "recon" | "design" | "brief", tier: Tier, prompt: string): Effect =>
  freshAgent(cfg, step, step, tier, 0, prompt);

/** The design as the evidence keeps it. */
const designEvidence = (design: Design): string => JSON.stringify(design, null, 2);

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
  return x.step !== "write" || ("overview" in x && typeof x.overview === "string");
}

/** The tier of recon and design (see PRE_DESIGN_TIER). */
const preDesignTier = (run: RunFacts): Tier => effectiveTier(PRE_DESIGN_TIER, run.input.tierFloor);

const withWarning = (run: RunFacts, warning: string | null): RunFacts =>
  warning === null ? run : { ...run, warnings: [...run.warnings, clip(warning)] };

const exited = (code: number | null): string => (code === null ? "was ended by a signal" : `exited ${code}`);

function start(run: RunFacts): PhaseAdvance {
  const cmd = gitCmd("git rev-parse HEAD");
  return proceed(at(run, { step: "head" }), { kind: "shell", label: "launch-head", worktree: null, ...cmd });
}

function advance(state: RunState<Sub>, r: EffectResult, cfg: SdlcConfig): PhaseAdvance {
  const unchecked: unknown = state.sub;
  if (!isSub(unchecked)) return finish(state, "failed", "design phase: unknown sub-state");
  const { run } = state;
  const sub = unchecked;
  if (!r.ok) return failedEffect(state, WHAT[sub.step], r);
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
      return proceed(at({ ...run, launchHead: head }, { step: "phase" }), { kind: "phase", name: "design" });
    }
    case "phase": {
      return proceed(at(run, { step: "recon" }), agent(cfg, "recon", preDesignTier(run), reconPrompt(run.input)));
    }
    case "recon": {
      const recon = textValue(r.value);
      if (recon === null) return unexpected(state, "the agent's text");
      return proceed(at(run, { step: "design" }), agent(cfg, "design", preDesignTier(run), designPrompt(run.input, recon)));
    }
    case "design": {
      const design = designValue(r.value);
      if (design === null) return unexpected(state, "a Design");
      const next = { ...run, design, tier: effectiveTier(design.tier, run.input.tierFloor) };
      return proceed(at(next, { step: "design_evidence" }), { kind: "evidence", label: "design", content: designEvidence(design) });
    }
    case "design_evidence": {
      const known = decided(run);
      if (known === null) return lost(state, "design");
      const { design, tier } = known;
      const next = withEvidence(run, "design", designEvidence(design));
      const prompt = briefPrompt(next.input.task, design, tier, next.input.tierFloor, next.input.startContext);
      return proceed(at(next, { step: "brief" }), agent(cfg, "brief", tier, prompt));
    }
    case "brief": {
      const brief = briefValue(r.value);
      if (brief === null) return unexpected(state, "a Brief of 1 to 32768 characters");
      return proceed(at(run, { step: "write", overview: brief.overview }), {
        kind: "writeFiles", target: "launch", worktree: null, files: { [OVERVIEW_FILE]: brief.overview },
      });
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

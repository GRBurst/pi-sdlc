// The phase machine (spec §13): `start(input, cfg)` and `advance(state, result, cfg)`, each giving the
// next effect or the run's result. It composes one module per phase and only dispatches: the state
// names the current phase, that phase's module decides, and when a phase has no more effects the
// machine starts the phase it names as its successor. Two things are the machine's alone, for every
// phase: a run that ends without having read its usage reads it first (spec §11, §15), and an ended
// run stays ended. No phase logic lives here. Effects are a function of `(input, cfg, results)`
// alone: the machine holds no clock, randomness or run id.
// Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { usageRead } from "./decode.ts";
import { phaseDesign } from "./phase-design.ts";
import { phaseFinalize } from "./phase-finalize.ts";
import { phasePlan } from "./phase-plan.ts";
import { phaseSlices } from "./phase-slices.ts";
import { PHASE_NAMES, finish, initialFacts, proceed } from "./state.ts";
import type { Advance, Ended, Finished, Handover, PhaseAdvance, PhaseName, Phase, RunState } from "./state.ts";
import type { EffectResult, RunInput } from "./types.ts";

/** The phases a machine runs. */
export type PhaseTable = Partial<Record<PhaseName, Phase>>;

export const PHASES: PhaseTable = { design: phaseDesign, plan: phasePlan, slices: phaseSlices, finalize: phaseFinalize };

const FIRST_PHASE: PhaseName = "design";

export interface Machine {
  start(input: RunInput, cfg: SdlcConfig): Advance;
  advance(state: RunState, result: EffectResult, cfg: SdlcConfig): Advance;
}

const isHandover = (a: PhaseAdvance): a is Handover => a.effect === null && a.result === null;

/** The run is over with `done.result`. A result that carries neither a usage report nor a usageError
 * has not read its usage: the machine asks for it first, outside every scope (spec §9), and the
 * answer completes the result. A phase that read it itself (finalize) is not read twice. */
function ending(done: Finished): Advance {
  const { state, result } = done;
  if (result.usage !== null || result.usageError !== null) {
    return { ...done, state: { ...state, end: { result, usagePending: false } } };
  }
  return proceed({ ...state, end: { result, usagePending: true } }, { kind: "usage" });
}

const failRun = (state: RunState, message: string): Advance => ending(finish(state, "failed", message));

/** An advance of a state that has ended: the usage answer completes the result (an unreadable usage
 * sets `usageError` and leaves the status alone, spec §15); after that, and for any other result,
 * the same result again and no effect, so that a replayed or late result revives nothing. */
function advanceEnded(state: RunState, end: Ended, r: EffectResult): Finished {
  if (!end.usagePending) return { state, effect: null, result: end.result };
  const result = { ...end.result, ...usageRead(r) };
  return { state: { ...state, end: { result, usagePending: false } }, effect: null, result };
}

export function createMachine(phases: PhaseTable): Machine {
  /** Follows hand-overs until a phase gives an effect or the run's result. Each hand-over moves to
   * a phase of the table, so a chain with more hops than the table has phases is a cycle. */
  function settle(first: PhaseAdvance, cfg: SdlcConfig): Advance {
    let current = first;
    for (let hops = 0; hops <= PHASE_NAMES.length; hops++) {
      if (!isHandover(current)) return current.effect === null ? ending(current) : current;
      const from = current.state.phase;
      const next = phases[from]?.next ?? null;
      if (next === null) return failRun(current.state, `phase ${from} ended with no result and names no successor`);
      const successor = phases[next];
      if (successor === undefined) return failRun(current.state, `phase ${next} (after ${from}) is not part of this machine`);
      current = successor.start(current.state.run, cfg);
    }
    return failRun(current.state, "the phases hand over in a cycle");
  }

  return {
    start(input, cfg) {
      const run = initialFacts(input);
      const first = phases[FIRST_PHASE];
      if (first === undefined) {
        return failRun({ phase: FIRST_PHASE, run, sub: null }, `phase ${FIRST_PHASE} is not part of this machine`);
      }
      return settle(first.start(run, cfg), cfg);
    },
    advance(state, result, cfg) {
      if (state.end !== undefined) return advanceEnded(state, state.end, result);
      const phase = phases[state.phase];
      if (phase === undefined) return failRun(state, `phase ${state.phase} is not part of this machine`);
      return settle(phase.advance(state, result, cfg), cfg);
    },
  };
}

const machine = createMachine(PHASES);
export const start = machine.start;
export const advance = machine.advance;

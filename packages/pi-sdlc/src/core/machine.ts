// The phase machine (spec §13): `start(input, cfg)` and `advance(state, result, cfg)`, each giving the
// next effect or the run's result. It composes one module per phase and only dispatches: the state
// names the current phase, that phase's module decides, and when a phase has no more effects the
// machine starts the phase it names as its successor. Three things are the machine's alone, for every
// phase: the accepted slices are kept on the partial branch, after each acceptance and at the end of a run that
// does not complete (`partial-branch.ts`), a run that ends without having read its usage reads it first (spec §11, §15), and an ended
// run stays ended. No phase logic lives here. Effects are a function of `(input, cfg, results)`
// alone: the machine holds no clock, randomness or run id.
// Pure: no node, pi or pew imports.
import type { SdlcConfig } from "./config.ts";
import { LEDGER_WRITE_EXPECTED, clip, ledgerWritten, usageRead } from "./decode.ts";
import { ledgerWrite } from "./ledger.ts";
import { askPartial, keeping, keptBefore, partialAnswered } from "./partial-branch.ts";
import { phaseAdjust } from "./phase-adjust.ts";
import { phaseDesign } from "./phase-design.ts";
import { phaseFinalize } from "./phase-finalize.ts";
import { phasePlan } from "./phase-plan.ts";
import { phaseSlices } from "./phase-slices.ts";
import { PHASE_NAMES, capWarnings, finish, initialFacts, ledgerUnwritten, proceed, sealed, warningsOf } from "./state.ts";
import type { Advance, Continue, Ended, Finished, Handover, PhaseAdvance, PhaseName, Phase, RunFacts, RunState } from "./state.ts";
import type { EffectResult, RunInput, SdlcResult } from "./types.ts";

/** The phases a machine runs. */
export type PhaseTable = Partial<Record<PhaseName, Phase>>;

export const PHASES: PhaseTable = { design: phaseDesign, plan: phasePlan, slices: phaseSlices, adjust: phaseAdjust, finalize: phaseFinalize };

const FIRST_PHASE: PhaseName = "design";

export interface Machine {
  start(input: RunInput, cfg: SdlcConfig): Advance;
  advance(state: RunState, result: EffectResult, cfg: SdlcConfig): Advance;
}

const isHandover = (a: PhaseAdvance): a is Handover => a.effect === null && a.result === null;

/** The end flush (spec §5.6 Ledger, rev 6.1 M7): a `usage` effect, the machine's or a phase's (finalize (5)), of a run that
 * keeps ledger entries not yet written is preceded by one more write of `ledger.json` and `ledger.md` (outside every scope;
 * after the partial branch's effect, which comes before the run ends). The state waits for its answer with `flush` set; any other
 * effect passes. A run that is `behind` its record writes none: the file may hold decisions that its replay has not come to. */
function beforeUsage(c: Continue): Continue {
  if (c.effect.kind !== "usage" || c.state.run.behind === true || !ledgerUnwritten(c.state.run)) return c;
  return proceed({ ...c.state, flush: true }, ledgerWrite(c.state.run));
}

/** The final write answered: the path of `ledger.md`, or one warning (the status unchanged, the ledger file stays null);
 * then the usage the write preceded. An ended run's result takes both: its warnings are the run's, the final write's
 * among them, within `WARNINGS_MAX_BYTES` again (M6.24 review M1). */
function flushed(state: RunState, r: EffectResult): Continue {
  const { flush: _flush, ...rest } = state;
  const path = r.ok ? ledgerWritten(r.value) : null;
  const warning = path !== null ? [] : [r.ok ? `final ledger write: unexpected result (${LEDGER_WRITE_EXPECTED})` : clip(`final ledger write: ${r.code}: ${r.message}`)];
  const run: RunFacts = { ...state.run, ledgerFile: path, warnings: [...state.run.warnings, ...warning] };
  const end = rest.end === undefined ? {} : { end: { ...rest.end, result: { ...rest.end.result, ledger: path, warnings: capWarnings(warningsOf(run)) } } };
  return proceed({ ...rest, run, ...end }, { kind: "usage" });
}

/** The run is over with `done.result`, the partial branch behind it. A result that carries neither a usage report nor a usageError
 * has not read its usage: the machine asks for it first, outside every scope (spec §9), and the
 * answer completes the result (the end flush before it). A phase that read it itself (finalize) is not read twice. A complete result is
 * `sealed`. */
function sealing(done: Finished): Advance {
  const { state, result } = done;
  if (result.usage !== null || result.usageError !== null) return over(state, result);
  return beforeUsage(proceed({ ...state, end: { result, usagePending: true } }, { kind: "usage" }));
}

function over(state: RunState, complete: SdlcResult): Finished {
  const result = sealed(state.run, complete);
  return { state: { ...state, end: { result, usagePending: false } }, effect: null, result };
}

/** Every end of a run passes here, once: its accepted slices are kept first (A9), then it is sealed. */
function ending(done: Finished, cfg: SdlcConfig): Advance {
  const kept = askPartial(cfg, done);
  return kept.effect === null ? sealing(kept) : kept;
}

/** The end `failed` of a run that the adapter cannot carry on, from whatever `state` its replay had come to: as every end, it keeps the
 * accepted slices and reads its usage. */
export function endFailed({ phase, run, sub }: RunState, message: string, cfg: SdlcConfig): Advance {
  return ending(finish({ phase, run: { ...run, behind: true }, sub }, "failed", message), cfg);
}

/** An advance of a state that has ended: the usage answer completes the result (an unreadable usage
 * sets `usageError` and leaves the status alone, spec §15); after that, and for any other result,
 * the same result again and no effect, so that a replayed or late result revives nothing. */
function advanceEnded(state: RunState, end: Ended, r: EffectResult): Finished {
  if (!end.usagePending) return { state, effect: null, result: end.result };
  return over(state, { ...end.result, ...usageRead(r) });
}

export function createMachine(phases: PhaseTable): Machine {
  /** Follows hand-overs until a phase gives an effect or the run's result. Each hand-over moves to
   * a phase of the table, so a chain with more hops than the table has phases is a cycle. */
  function settle(first: PhaseAdvance, cfg: SdlcConfig): Advance {
    const failRun = (state: RunState, message: string): Advance => ending(finish(state, "failed", message), cfg);
    let current = first;
    for (let hops = 0; hops <= PHASE_NAMES.length; hops++) {
      if (!isHandover(current)) return current.effect === null ? ending(current, cfg) : beforeUsage(current);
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
      const run = initialFacts(input, cfg.workflows.hybrid.guardian.enable);
      const first = phases[FIRST_PHASE];
      if (first === undefined) {
        return ending(finish({ phase: FIRST_PHASE, run, sub: null }, "failed", `phase ${FIRST_PHASE} is not part of this machine`), cfg);
      }
      return settle(first.start(run, cfg), cfg);
    },
    advance(state, result, cfg) {
      if (state.flush === true) return flushed(state, result);
      if (state.partial !== undefined) return sealing(partialAnswered(cfg, state, state.partial, result));
      if (state.end !== undefined) return advanceEnded(state, state.end, result);
      const phase = phases[state.phase];
      if (phase === undefined) return ending(finish(state, "failed", `phase ${state.phase} is not part of this machine`), cfg);
      if (state.accepted !== undefined) return settle(phase.advance(keptBefore(cfg, state, state.accepted.before, result), state.accepted.answer, cfg), cfg);
      return settle(keeping(cfg, state, result, phase.advance(state, result, cfg)), cfg);
    },
  };
}

const machine = createMachine(PHASES);
export const start = machine.start;
export const advance = machine.advance;

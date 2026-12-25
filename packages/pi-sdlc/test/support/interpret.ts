// The interpreter as a function of the effect: every effect runs live, on the run's own context. For the tests that are not about the
// record or a resume.
import { makeInterpreter } from "../../src/adapter/interpreter.ts";
import type { InterpreterDeps, PewContext } from "../../src/adapter/interpreter.ts";
import type { Effect, EffectResult } from "../../src/core/types.ts";

export type Interpret = (e: Effect) => Promise<EffectResult>;

export function interpretOn(ctx: PewContext, deps: InterpreterDeps): Interpret {
  const { run } = makeInterpreter(ctx, deps);
  return (e) => run(e, ctx);
}

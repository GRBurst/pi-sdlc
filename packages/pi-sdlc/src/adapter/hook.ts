// The pew preparation hook `sdlcStep` (spec §6). Adapter: no pew or typebox import; the
// shapes below are the structural part of pew's `AgentPreparation` this hook touches.
import { loadConfig, message } from "./config-io.ts";
import type { IoDeps } from "./config-io.ts";
import type { ContextScope } from "../core/config.ts";
import { stepContextFiles, stepExtensions, stepSkills, stepTools } from "../core/steps.ts";
import { STEPS } from "../core/types.ts";
import type { Step } from "../core/types.ts";

export interface PreparationConfiguration {
  tools: string[];
  skills: string[];
  extensions: string[];
  contextFiles?: ContextScope[];
  systemPromptAppend: string;
}

export interface PreparationContext {
  readonly options: Readonly<Record<string, unknown>>;
}

/** Structural mirror of pew's `JsonValue`/`JsonSchema` (no pew import), so the hook is assignable to pew's `AgentPreparationHook`. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };
export type JsonSchema = { [k: string]: JsonValue };

export interface SdlcStepHook {
  optionsSchema: JsonSchema;
  prepare(configuration: PreparationConfiguration, context: PreparationContext): Promise<void>;
}

const isStep = (v: unknown): v is Step => typeof v === "string" && (STEPS as readonly string[]).includes(v);

/** Open schema (pew checks it against the whole options object): no `additionalProperties`. */
const OPTIONS_SCHEMA: JsonSchema = {
  type: "object",
  properties: { sdlcStep: { enum: [...STEPS] }, sdlcTurnToken: { type: "string" } },
};

export function makeSdlcStepHook(deps: IoDeps): SdlcStepHook {
  return {
    optionsSchema: OPTIONS_SCHEMA,
    async prepare(configuration, context) {
      const s = context.options.sdlcStep;
      if (s === undefined) return;
      if (!isStep(s)) throw new Error(`sdlcStep: unknown step ${JSON.stringify(s)}`);
      const loaded = await loadConfig(deps);
      if (!loaded.ok) throw new Error(`sdlcStep: ${loaded.error}`);
      const cfg = loaded.value;
      const path = cfg.steps[s].instructions;
      let text: string;
      try {
        text = await deps.readFile(path);
      } catch (e) {
        throw new Error(`sdlcStep: cannot read the instructions of ${s} (${path}): ${message(e)}`);
      }
      const had = configuration.systemPromptAppend;
      configuration.systemPromptAppend = had === "" ? text : `${had}\n\n${text}`;
      configuration.skills = stepSkills(s, cfg);
      configuration.extensions = stepExtensions(s, cfg);
      configuration.tools = stepTools(s);
      configuration.contextFiles = stepContextFiles(s, cfg);
    },
  };
}

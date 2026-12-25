// The pew preparation hook `sdlcStep` (spec §6). Adapter: no pew or typebox import; the
// shapes below are the structural part of pew's `AgentPreparation` this hook touches.
// pew does not tell a preparation hook its run; the agent's `sdlcTurnToken` does.
import { message } from "./config-io.ts";
import type { IoDeps, RunConfigs } from "./config-io.ts";
import { runOfToken } from "./interpreter.ts";
import type { ContextScope, LanguageGuide } from "../core/config.ts";
import { dropUnauthorizedExclusions, stepContextFiles, stepExtensions, stepSkills, stepTools } from "../core/steps.ts";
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
  properties: {
    sdlcStep: { enum: [...STEPS] },
    sdlcTurnToken: { type: "string" },
    sdlcGuides: { type: "array", items: { type: "string" } },
  },
};

const clip = (t: string): string => (t.length > 200 ? `${t.slice(0, 200)}…` : t);

/** `Language guide: <name>\n<bytes>` per requested name, in order; throws `sdlcGuides: …`. */
async function guideSections(deps: Pick<IoDeps, "readFile">, known: readonly LanguageGuide[], req: unknown): Promise<string[]> {
  if (req === undefined) return [];
  if (!Array.isArray(req) || !req.every((n) => typeof n === "string")) {
    throw new Error(`sdlcGuides: expected an array of language names, got ${clip(JSON.stringify(req))}`);
  }
  const out: string[] = [];
  for (const name of req as string[]) {
    const g = known.find((k) => k.name === name);
    if (g === undefined) throw new Error(`sdlcGuides: unknown language ${JSON.stringify(name)}`);
    try {
      out.push(`Language guide: ${name}\n${await deps.readFile(g.guide)}`);
    } catch (e) {
      throw new Error(`sdlcGuides: cannot read the guide of ${name} (${g.guide}): ${message(e)}`);
    }
  }
  return out;
}

export function makeSdlcStepHook(deps: Pick<IoDeps, "readFile">, configs: Pick<RunConfigs, "of">): SdlcStepHook {
  return {
    optionsSchema: OPTIONS_SCHEMA,
    async prepare(configuration, context) {
      const s = context.options.sdlcStep;
      if (s === undefined) return;
      if (!isStep(s)) throw new Error(`sdlcStep: unknown step ${JSON.stringify(s)}`);
      const loaded = await configs.of(runOfToken(context.options.sdlcTurnToken));
      if (!loaded.ok) throw new Error(`sdlcStep: ${loaded.error}`);
      const cfg = loaded.value;
      const path = cfg.steps[s].instructions;
      let text: string;
      try {
        text = await deps.readFile(path);
      } catch (e) {
        throw new Error(`sdlcStep: cannot read the instructions of ${s} (${path}): ${message(e)}`);
      }
      const guides = await guideSections(deps, cfg.languages.guides, context.options.sdlcGuides);
      const had = configuration.systemPromptAppend;
      const body = [text, ...guides].join("\n\n");
      configuration.systemPromptAppend = had === "" ? body : `${had}\n\n${body}`;
      configuration.skills = stepSkills(s, cfg);
      configuration.extensions = stepExtensions(s, cfg);
      configuration.tools = dropUnauthorizedExclusions(stepTools(s), (context as { capabilities?: { tools?: unknown } }).capabilities?.tools);
      configuration.contextFiles = stepContextFiles(s, cfg);
    },
  };
}

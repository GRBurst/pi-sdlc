// Config loading at the IO boundary (spec §14): `<agentDir>/pi-sdlc/config.json`, read per
// call and parsed by the core's `parseConfig`. Failures are results, never throws.
import { parseConfig } from "../core/config.ts";
import type { SdlcConfig } from "../core/config.ts";

export interface IoDeps {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  readFile: (path: string) => Promise<string>;
}

export type LoadResult = { ok: true; value: SdlcConfig } | { ok: false; error: string };

/** pi's agent directory: `$PI_CODING_AGENT_DIR` (when non-empty; a leading `~` or `~/` is the home) or `<home>/.pi/agent`. */
export function agentDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const v = env.PI_CODING_AGENT_DIR;
  if (!v) return `${home}/.pi/agent`;
  if (v === "~") return home;
  return v.startsWith("~/") ? `${home}/${v.slice(2)}` : v;
}

export function configPath(deps: Pick<IoDeps, "env" | "home">): string {
  return `${agentDir(deps.env, deps.home)}/pi-sdlc/config.json`;
}

export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function loadConfig(deps: IoDeps): Promise<LoadResult> {
  const path = configPath(deps);
  let text: string;
  try {
    text = await deps.readFile(path);
  } catch (e) {
    return { ok: false, error: `cannot read ${path}: ${message(e)}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `${path} is not valid JSON: ${message(e)}` };
  }
  const parsed = parseConfig(raw);
  if (parsed.ok) return parsed;
  const lines = parsed.errors.map((x) => `${x.path}: ${x.message}`);
  return { ok: false, error: `${path} is invalid: ${lines.join("; ")}` };
}

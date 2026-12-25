// Config loading at the IO boundary (spec §14): `<agentDir>/pi-sdlc/config.json`, read per
// call and parsed by the core's `parseConfig`. Failures are results, never throws.
// A run reads it once, when it is started or resumed; `RunConfigs` hands that one to the hooks that prepare its agents.
import { parseConfig } from "../core/config.ts";
import type { SdlcConfig } from "../core/config.ts";

export interface IoDeps {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  readFile: (path: string) => Promise<string>;
}

export type LoadResult = { ok: true; value: SdlcConfig } | { ok: false; error: string };

/** `path` with a leading `~` or `~/` as the home (pi passes words and settings unexpanded); `~user/…` and every other path as given. */
export function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
}

/** pi's agent directory: `$PI_CODING_AGENT_DIR` (when non-empty; a leading `~` or `~/` is the home) or `<home>/.pi/agent`. */
export function agentDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const v = env.PI_CODING_AGENT_DIR;
  return v ? expandHome(v, home) : `${home}/.pi/agent`;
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

/** The configurations of the runs that work in this process, each as its run has read it. */
export interface RunConfigs {
  /** Keeps the run's until the returned function is called. */
  keep(runId: string, cfg: SdlcConfig): () => void;
  /** The run's; for an agent of another workflow what the file holds now. */
  of(runId: string | undefined): Promise<LoadResult>;
}

/** One per extension, shared by the workflow and the hooks. */
export function makeRunConfigs(deps: IoDeps): RunConfigs {
  const kept = new Map<string, SdlcConfig>();
  return {
    keep(runId, cfg) {
      kept.set(runId, cfg);
      return () => {
        if (kept.get(runId) === cfg) kept.delete(runId); // else the run has been resumed since
      };
    },
    async of(runId) {
      const cfg = runId === undefined ? undefined : kept.get(runId);
      return cfg === undefined ? loadConfig(deps) : { ok: true, value: cfg };
    },
  };
}

// The `tool_call` guards (spec §7 G1, §8 G3, AC12): host code run before a tool executes. pi lets a
// handler mutate `event.input` in place (no re-validation) and block with `{block: true, reason}`.
// Tool names and inputs per pew 6.4.0 (`host.ts`): `workflow` {name, script?, scriptPath?, args?, …},
// `workflow_respond` {runId, name?, proposalId?, approved}, `workflow_retry` {runId, expectedState?, foreground?}.
import { LAUNCH_NAME } from "../core/launch.ts";
import type { LaunchStore } from "./launch-store.ts";

/** The part of pi's `tool_call` event the guards read. */
export interface ToolCallEvent {
  toolName: string;
  input: unknown;
}
export type ToolCallVerdict = { block: true; reason: string } | undefined;

export interface GuardDeps {
  store: Pick<LaunchStore, "pending">;
  /** The runIds of this session's sdlc-hybrid runs (filled by `sdlcHybrid` from `ctx.run.runId`), read live. */
  runs: ReadonlySet<string>;
}

export const LAUNCH_REASON = "sdlcHybrid runs only from a pending launch: start it with /sdlc-hybrid";
export const RESPOND_REASON = "sdlc-hybrid checkpoints are answered by the owner in /workflow; do not answer them";
export const RETRY_REASON = "sdlc-hybrid runs are relaunched with /sdlc-hybrid, not retried";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const block = (reason: string): ToolCallVerdict => ({ block: true, reason });

/** One handler for every tool call. G1 (`workflow`): a pending `args.nonce` → `event.input` becomes a
 * copy of the recorded call, in place (every own key deleted, then assigned; identity kept); otherwise
 * a call named `sdlc-hybrid` (trimmed, as pew trims it) → blocked, whatever its script (G2 accepts only
 * that name, so no obfuscated spelling of `sdlcHybrid` can run under it), and under another name a
 * `script` naming `sdlcHybrid` → blocked (best effort; G2's name check fails the rest). G3: `workflow_respond` of a run in `runs` or of a checkpoint
 * named `sdlc-*`, and `workflow_retry` of a run in `runs` → blocked. Every other call is untouched. */
export function makeToolCallGuard(deps: GuardDeps): (event: ToolCallEvent) => ToolCallVerdict {
  const isSdlcRun = (runId: unknown): boolean => typeof runId === "string" && deps.runs.has(runId);

  return (event) => {
    const input = event.input;
    if (!isRecord(input)) return undefined;
    switch (event.toolName) {
      case "workflow": {
        const nonce = isRecord(input.args) ? input.args.nonce : undefined;
        const call = typeof nonce === "string" ? deps.store.pending(nonce) : undefined;
        if (call !== undefined) {
          for (const k of Reflect.ownKeys(input)) Reflect.deleteProperty(input, k);
          Object.assign(input, structuredClone(call));
          return undefined;
        }
        if (typeof input.name === "string" && input.name.trim() === LAUNCH_NAME) return block(LAUNCH_REASON);
        if (typeof input.script === "string" && input.script.includes("sdlcHybrid")) return block(LAUNCH_REASON);
        return undefined;
      }
      case "workflow_respond":
        if (isSdlcRun(input.runId) || (typeof input.name === "string" && input.name.startsWith("sdlc-"))) return block(RESPOND_REASON);
        return undefined;
      case "workflow_retry":
        return isSdlcRun(input.runId) ? block(RETRY_REASON) : undefined;
      default:
        return undefined;
    }
  };
}

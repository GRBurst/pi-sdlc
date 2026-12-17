// The launch store (spec §7, G1/G2): the pending `/sdlc-hybrid` calls, in memory and in
// `<launch dir>/call.json` (`{call, runId}`), and G2's `consume`, which binds a nonce to one run.
// Lookups use memory only: a pi restart ends every pending launch (recovery = relaunch, §15).
import { join } from "node:path";
import { sameCall } from "../core/launch.ts";
import type { LaunchCall } from "../core/launch.ts";
import { launchDirPath } from "./launch-dir.ts";

export interface LaunchStoreDeps {
  agentDir: string;
  /** Writes the whole file; the launch dir exists already (`createLaunchDir`). */
  writeFile: (path: string, data: string) => Promise<void>;
}

export type RecordResult = { ok: true; path: string } | { ok: false; reason: string };

/** G2's verdict on a workflow's input: `ok` (bound now, or bound to this runId before: pause/resume),
 * `altered` (any difference from the recorded `args`, `startContext` included), `reused` (bound to
 * another run: a `workflow_retry` child, a second launch), `unknown` (no recorded call). `warning`:
 * the binding holds in memory but `call.json` could not be rewritten. */
export interface ConsumeResult {
  status: "ok" | "altered" | "reused" | "unknown";
  warning?: string;
}

export interface LaunchStore {
  /** The agent dir every launch dir lies under: the one source the command and the workflow read (M2.9). */
  readonly agentDir: string;
  /** Record a call as pending: `call.json` first, memory only after the write succeeded. A nonce that is
   * recorded, or being recorded, throws a RangeError before anything is written. */
  record(call: LaunchCall): Promise<RecordResult>;
  /** The recorded call of a nonce that is not bound yet (deep-frozen; G1 clones it). */
  pending(nonce: string): LaunchCall | undefined;
  /** Drop a pending, unbound nonce from memory (its launch message was never sent: M2.7 review H2); true iff
   * dropped. An unknown or bound nonce, or one still being recorded, is left alone (false). No file is
   * touched: the command removes its launch dir itself. */
  discard(nonce: string): boolean;
  /** G2: judge a workflow's input (untrusted) for the run `runId`. */
  consume(input: unknown, runId: string): Promise<ConsumeResult>;
}

interface Entry {
  call: LaunchCall;
  path: string;
  runId: string | null;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fileText = (call: LaunchCall, runId: string | null): string => `${JSON.stringify({ call, runId }, null, 2)}\n`;

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null) {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

export function createLaunchStore(deps: LaunchStoreDeps): LaunchStore {
  const entries = new Map<string, Entry>();
  /** Nonces whose `record` is writing: reserved synchronously, so a concurrent second record throws
   * before it writes (file = memory). */
  const reserved = new Set<string>();

  return {
    agentDir: deps.agentDir,

    async record(call) {
      const nonce = call.args.nonce;
      const path = join(launchDirPath(deps.agentDir, nonce), "call.json");
      if (entries.has(nonce) || reserved.has(nonce)) throw new RangeError(`launch nonce ${nonce} is recorded already`);
      const text = fileText(call, null);
      // the memory copy is the file's content, so memory and file cannot differ
      const copy = (JSON.parse(text) as { call: LaunchCall }).call;
      if (!sameCall(copy, call)) throw new RangeError("the launch call is not a strict JSON value (an undefined or non-JSON value)");
      reserved.add(nonce); // after the last synchronous throw, before the first await
      try {
        await deps.writeFile(path, text);
      } catch (e) {
        return { ok: false, reason: `cannot write ${path}: ${message(e)}` };
      } finally {
        reserved.delete(nonce);
      }
      entries.set(nonce, { call: deepFreeze(copy), path, runId: null });
      return { ok: true, path };
    },

    pending(nonce) {
      const e = entries.get(nonce);
      return e !== undefined && e.runId === null ? e.call : undefined;
    },

    discard(nonce) {
      const e = entries.get(nonce);
      return e !== undefined && e.runId === null && entries.delete(nonce);
    },

    async consume(input, runId) {
      if (!isRecord(input) || typeof input.nonce !== "string") return { status: "unknown" };
      const e = entries.get(input.nonce);
      if (e === undefined) return { status: "unknown" };
      if (!sameCall(e.call.args, input)) return { status: "altered" };
      if (e.runId !== null) return e.runId === runId ? { status: "ok" } : { status: "reused" };
      e.runId = runId; // bound before the write: a concurrent consume sees it
      try {
        await deps.writeFile(e.path, fileText(e.call, runId));
      } catch (err) {
        return { status: "ok", warning: `cannot write ${e.path}: ${message(err)}` };
      }
      return { status: "ok" };
    },
  };
}

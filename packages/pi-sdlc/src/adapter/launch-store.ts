// The launch store (spec §7, G1/G2): the pending `/sdlc-hybrid` calls, in memory and in
// `<launch dir>/call.json` (`{call, runId, version}`), and G2's `consume`, which binds a nonce to one run.
// A pending (unbound) call lives in memory only: a pi restart ends every pending launch (recovery = relaunch, §15). A bound one
// is also on disk: `consume` passes only when the binding is written (fail closed), and a nonce missing from memory (a cold
// resume: every `activate` starts a new store) is judged from its call.json when that record can be trusted
// (`launch-record.ts`): bound to this runId with the same args → ok and cached as bound; unbound → unknown (no nonce replay: a
// new launch goes through the command's pending nonce); bound to another run → reused (a `workflow_retry` child stays failed). A record
// in another shape that names another version → foreign: this build cannot judge it, and only its version is used.
import { join } from "node:path";
import { sameCall } from "../core/launch.ts";
import type { LaunchCall } from "../core/launch.ts";
import { launchDirPath } from "./launch-dir.ts";
import { CALL_FILE, codeOf, recallCall } from "./launch-record.ts";
import type { RecordFs } from "./launch-record.ts";

export interface LaunchStoreDeps {
  agentDir: string;
  /** This build's version, written into every record. */
  version: string;
  /** Writes the whole file (production: `writeCallFile`, 0600 by temp file and rename); the launch dir exists already
   * (`createLaunchDir`). */
  writeFile: (path: string, data: string) => Promise<void>;
  /** This process's uid, the owner call.json must have on a cold resume (default `process.getuid()`; a test seam). */
  uid?: number;
  /** The file-system calls of the cold resume's read (default node's; a test seam). */
  fs?: RecordFs;
}

export type RecordResult = { ok: true; path: string } | { ok: false; reason: string };

/** G2's verdict on a workflow's input: `ok` (bound now and written, or bound to this runId before: pause/resume, a cold
 * resume), `altered` (any difference from the recorded `args`, `startContext` included), `reused` (bound to another run: a
 * `workflow_retry` child, a second launch), `unknown` (no pending call and no call.json that binds it to a run),
 * `unpersisted` (the binding could not be written to call.json: a resume could not find it, so the run fails closed), `foreign` (another
 * version wrote the record, in a shape that this build does not know: the run is not to go on, its owner is asked).
 * `version`: of the pi-sdlc that began the run, this build's for a run bound now; null: 0.4 or older. `resumed`: it was bound
 * before. `reason`: what the store found, when it says more than the status. */
export type ConsumeResult =
  | { status: "ok"; version: string | null; resumed: boolean; reason?: undefined }
  | { status: "foreign"; version: string; reason?: undefined }
  | { status: "altered" | "reused" | "unknown" | "unpersisted"; reason?: string };

export interface LaunchStore {
  /** The agent dir every launch dir lies under: the one source the command and the workflow read (M2.9). */
  readonly agentDir: string;
  /** Record a call as pending: `call.json` first, memory only after the write succeeded. A nonce that is
   * recorded, or being recorded, throws a RangeError before anything is written. */
  record(call: LaunchCall): Promise<RecordResult>;
  /** The recorded call of a nonce that is not bound yet (deep-frozen; G1 clones it). */
  pending(nonce: string): LaunchCall | undefined;
  /** Whether any call is pending (recorded, not bound yet). */
  hasPending(): boolean;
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
  version: string | null;
  /** The binding's write (set with `runId`): undefined once it is on disk, else why it is not (the entry is then dead). */
  written?: Promise<string | undefined>;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ON_DISK: Promise<string | undefined> = Promise.resolve(undefined);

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
  const uid = "uid" in deps ? deps.uid : process.getuid?.();
  const { version } = deps;
  const fileText = (call: LaunchCall, runId: string | null): string => `${JSON.stringify({ call, runId, version }, null, 2)}\n`;

  /** G2 on an entry in memory; binds a pending one to `runId` and writes the binding. */
  async function judge(e: Entry, input: Record<string, unknown>, runId: string): Promise<ConsumeResult> {
    if (!sameCall(e.call.args, input)) return { status: "altered" };
    const resumed = e.runId !== null;
    if (!resumed) {
      e.runId = runId; // bound before the write: a concurrent consume sees it
      e.written = deps.writeFile(e.path, fileText(e.call, runId)).then(
        () => undefined,
        (err: unknown) => `cannot write launch/${e.call.args.nonce}/${CALL_FILE}: ${codeOf(err)}`,
      );
    }
    if (e.runId !== runId) return { status: "reused" };
    const unwritten = await e.written;
    return unwritten === undefined ? { status: "ok", version: e.version, resumed } : { status: "unpersisted", reason: unwritten };
  }

  return {
    agentDir: deps.agentDir,

    async record(call) {
      const nonce = call.args.nonce;
      const path = join(launchDirPath(deps.agentDir, nonce), CALL_FILE);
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
      entries.set(nonce, { call: deepFreeze(copy), path, runId: null, version });
      return { ok: true, path };
    },

    pending(nonce) {
      const e = entries.get(nonce);
      return e !== undefined && e.runId === null ? e.call : undefined;
    },

    hasPending() {
      for (const e of entries.values()) if (e.runId === null) return true;
      return false;
    },

    discard(nonce) {
      const e = entries.get(nonce);
      return e !== undefined && e.runId === null && entries.delete(nonce);
    },

    async consume(input, runId) {
      if (!isRecord(input) || typeof input.nonce !== "string") return { status: "unknown" };
      const nonce = input.nonce;
      const known = entries.get(nonce);
      if (known !== undefined) return judge(known, input, runId);
      // a cold resume: the nonce's call.json, read only when it can be trusted (the nonce is checked before any fs call)
      const found = await recallCall(deps.agentDir, nonce, uid, deps.fs);
      const meanwhile = entries.get(nonce); // recorded or recalled during the read: memory wins
      if (meanwhile !== undefined) return judge(meanwhile, input, runId);
      if (!found.ok) return found.version === undefined || found.version === version ? { status: "unknown", reason: found.reason } : { status: "foreign", version: found.version };
      if (found.runId === null) {
        return { status: "unknown", reason: `launch/${nonce}/${CALL_FILE} is not bound to a run: an unbound launch of an ended pi process never binds one` };
      }
      if (!sameCall(found.call.args, input)) return { status: "altered" };
      if (found.runId !== runId) return { status: "reused" };
      entries.set(nonce, { call: deepFreeze(found.call), path: found.path, runId, version: found.version, written: ON_DISK });
      return { status: "ok", version: found.version, resumed: true };
    },
  };
}

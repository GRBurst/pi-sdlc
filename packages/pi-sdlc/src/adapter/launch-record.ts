// The launch record `<launch dir>/call.json` = `{call, runId, version}` on disk (spec §7 G1/G2, §15; M6.28b): written whole, read back
// for G2 when a nonce is not in memory (a cold resume: a pi restart, or a `/resume` reload, activates a new launch store).
// - `writeCallFile`: the whole file to a temp file (mode 0600, no symbolic link followed, synced), renamed over the record, the
//   directory synced (best effort). A crash leaves the old record or the new one, never a torn one.
// - `recallCall`: the record of a nonce, trusted only when the nonce is one path segment (checked before any file-system call),
//   the launch dir and its parent are real directories (no symbolic link) of this process's uid with mode 0700, and call.json
//   is a regular file of this uid with no group or other bits, at most CALL_MAX_BYTES, opened without following a link or
//   blocking, strict UTF-8 JSON of exactly `{call, runId, version}` with the launch call's constants and this nonce. Anything else is
//   `{ok: false, reason}`. Residual risk (§15): a writer of our own uid can write a record that passes.
// `version` is the pi-sdlc that wrote the record. 0.4 and older wrote none; such a record is read with the version null. A later version
// may write a record of another shape. So `version` and `call.args.nonce` keep their places in every version, and a private record of this
// nonce that is refused for its shape says which version it names. Nothing else of it is told.
// Adapter: no pew import.
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_CONCURRENCY } from "../core/config.ts";
import { LAUNCH_NAME, LAUNCH_SCRIPT } from "../core/launch.ts";
import type { LaunchCall } from "../core/launch.ts";
import { launchDirPath } from "./launch-dir.ts";

export const CALL_FILE = "call.json";
/** A launch call is a task and a few paths; a record over this size is no record of ours. */
export const CALL_MAX_BYTES = 1024 * 1024;
const TEMP_FILE = `.${CALL_FILE}.tmp`;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
/** No group or other bit: the launch dir and its parent are 0700, call.json 0600. */
const PRIVATE = 0o077;
const RECORD_KEYS = ["call", "runId", "version"];
const RECORD_KEYS_0_4 = ["call", "runId"];
/** It is shown to the owner as the version to install. */
const isVersion = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(v);
const CALL_KEYS = ["args", "concurrency", "foreground", "name", "script"];

interface Owned {
  readonly uid: number;
  readonly mode: number;
}
/** The file-system calls of `recallCall` (a test seam; production: node's). */
export interface RecordFs {
  lstat(path: string): Promise<Owned & { isDirectory(): boolean; isSymbolicLink(): boolean }>;
  open(path: string, flags: number): Promise<RecordFile>;
}
export interface RecordFile {
  stat(): Promise<Owned & { readonly size: number; isFile(): boolean }>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}
const NODE_FS: RecordFs = { lstat: (p) => lstat(p), open: (p, flags) => open(p, flags) };

/** `version`: null for a record of 0.4 or older; with a refusal, that of a record whose shape alone is wrong. */
export type Recalled = { ok: true; path: string; call: LaunchCall; runId: string | null; version: string | null } | { ok: false; reason: string; version?: string };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** What an error says without its paths: the system error code (a refusal's reason reaches the model and pew's result.json). */
export const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : message(e).split(":")[0].slice(0, 40); // no code: the text before its first colon
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(v).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};
const octal = (mode: number): string => `0${(mode & 0o777).toString(8)}`;

/** Why `path` (lstat) is no private directory of `uid`, or undefined. */
async function privateDirFault(fs: RecordFs, path: string, uid: number, label: string): Promise<string | undefined> {
  let st;
  try {
    st = await fs.lstat(path);
  } catch (e) {
    return `cannot inspect ${label}: ${codeOf(e)}`;
  }
  if (st.isSymbolicLink()) return `${label} is a symbolic link`;
  if (!st.isDirectory()) return `${label} is not a directory`;
  if (st.uid !== uid) return `${label} is owned by uid ${st.uid}, not ${uid}`;
  if ((st.mode & PRIVATE) !== 0) return `${label} has mode ${octal(st.mode)}, not 0700`;
  return undefined;
}

/** call.json's bytes, or why it is no private regular file of `uid` within the size cap. */
async function readPrivate(fs: RecordFs, path: string, uid: number, label: string): Promise<{ bytes: Buffer } | { fault: string }> {
  let file: RecordFile;
  try {
    file = await fs.open(path, READ_FLAGS);
  } catch (e) {
    return { fault: `cannot open ${label} (no symbolic link is followed): ${codeOf(e)}` };
  }
  try {
    const st = await file.stat();
    if (!st.isFile()) return { fault: `${label} is not a regular file` };
    if (st.uid !== uid) return { fault: `${label} is owned by uid ${st.uid}, not ${uid}` };
    if ((st.mode & PRIVATE) !== 0) return { fault: `${label} has mode ${octal(st.mode)}, not 0600` };
    if (st.size > CALL_MAX_BYTES) return { fault: `${label} is larger than ${CALL_MAX_BYTES} bytes` };
    const buf = Buffer.alloc(CALL_MAX_BYTES + 1); // one byte over the cap tells a file that grew after the fstat
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await file.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n > CALL_MAX_BYTES) return { fault: `${label} is larger than ${CALL_MAX_BYTES} bytes` };
    return { bytes: buf.subarray(0, n) };
  } catch (e) {
    return { fault: `cannot read ${label}: ${codeOf(e)}` };
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** A concurrency `buildLaunchCall` can have written: an integer in 1..MAX_CONCURRENCY. */
const isConcurrency = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= MAX_CONCURRENCY;

/** The version that a record of `nonce` names, whatever its shape. */
function versionOf(raw: unknown, nonce: string): string | undefined {
  if (!isRecord(raw) || !isRecord(raw.call) || !isRecord(raw.call.args) || raw.call.args.nonce !== nonce) return undefined;
  return isVersion(raw.version) ? raw.version : undefined;
}

/** The record's parts, or why the text is not exactly `{call, runId, version}` of a launch call of `nonce`. */
function parseRecord(raw: unknown, label: string, nonce: string): { call: LaunchCall; runId: string | null; version: string | null } | { fault: string } {
  const without = isRecord(raw) && hasKeys(raw, RECORD_KEYS_0_4);
  if (!isRecord(raw) || (!without && !hasKeys(raw, RECORD_KEYS))) return { fault: `${label} is not exactly {call, runId, version}` };
  const { call, runId, version } = raw;
  if (!without && !isVersion(version)) return { fault: `${label}: version is no version of pi-sdlc` };
  if (runId !== null && (typeof runId !== "string" || runId === "")) return { fault: `${label}: runId is neither null nor a run id` };
  if (
    !isRecord(call) || !hasKeys(call, CALL_KEYS) || call.name !== LAUNCH_NAME || call.script !== LAUNCH_SCRIPT ||
    call.foreground !== true || !isConcurrency(call.concurrency) || !isRecord(call.args)
  ) {
    return { fault: `${label}: call is not the /sdlc-hybrid launch call` };
  }
  if (call.args.nonce !== nonce) return { fault: `${label}: the call is not the one of nonce ${nonce}` };
  return { call: call as unknown as LaunchCall, runId, version: isVersion(version) ? version : null };
}

/** The record of `nonce` under `agentDir`, when it can be trusted (header); `uid`: this process's (`process.getuid()`). */
export async function recallCall(agentDir: string, nonce: string, uid: number | undefined, fs: RecordFs = NODE_FS): Promise<Recalled> {
  let dir: string;
  try {
    dir = launchDirPath(agentDir, nonce);
  } catch (e) {
    return { ok: false, reason: message(e) };
  }
  if (uid === undefined) return { ok: false, reason: "this process has no uid: the owner of call.json cannot be checked" };
  const shown = `launch/${nonce}`; // reasons name the record relative to the launch tree, never by an absolute path
  for (const [d, label] of [[dirname(dir), "launch/"], [dir, shown]] as const) {
    const fault = await privateDirFault(fs, d, uid, label);
    if (fault !== undefined) return { ok: false, reason: fault };
  }
  const path = join(dir, CALL_FILE);
  const read = await readPrivate(fs, path, uid, `${shown}/${CALL_FILE}`);
  if ("fault" in read) return { ok: false, reason: read.fault };
  const label = `${shown}/${CALL_FILE}`;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
  } catch (e) {
    // the parser's own message quotes the file: only the kind of failure is kept
    return { ok: false, reason: `${label} is not UTF-8 JSON${e instanceof TypeError ? " (invalid UTF-8)" : ""}` };
  }
  const parsed = parseRecord(raw, label, nonce);
  if ("fault" in parsed) {
    const version = versionOf(raw, nonce);
    return { ok: false, reason: parsed.fault, ...(version === undefined ? {} : { version }) };
  }
  return { ok: true, path, ...parsed };
}

/** The directory's entries to disk after the rename. Best effort: some file systems refuse it, and the rename is done. */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // best effort
  }
}

/** Opens a temp file for writing (mode 0600; no link followed; it never blocks: a FIFO planted at the name fails the open with ENXIO
 * or, with a reader, the type check, instead of holding the write for good) and pins the mode. Throws unless it is a regular file. */
async function openTempFile(temp: string): Promise<FileHandle> {
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error("the temp file is not a regular file");
    await file.chmod(0o600); // a leftover temp file keeps its old mode: pin it
    return file;
  } catch (e) {
    await file.close().catch(() => undefined);
    throw e;
  }
}

/** Writes `data` as the whole file `path` (call.json): a temp file in its directory (mode 0600, opened without following a
 * link, a leftover truncated and its mode pinned), synced, renamed over `path`, the directory synced (best effort). Throws when
 * it cannot write; a failed write leaves no temp file. */
export async function writeCallFile(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, TEMP_FILE);
  let renamed = false;
  try {
    const file = await openTempFile(temp);
    try {
      await file.writeFile(data, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
    renamed = true;
    await syncDir(dir);
  } finally {
    if (!renamed) await rm(temp, { force: true }).catch(() => undefined);
  }
}

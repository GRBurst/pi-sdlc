// The guardian's `contextTokens` (spec §5.3 "Persistence", rev 6.2; probes P4 and P6b): the context size of a guardian send's
// last model request, the input of the rotation rule (§5.6). Two halves:
// - the in-memory entries, one store per `activate` (no module-level state, P6b): the setup hook opens the entry of a guardian
//   send's `sdlcTurnToken` (null) and every real request's `message_end` updates it; the interpreter clears it before the send
//   and takes it after. An entry present after an `ok` send means the send ran live in this process; absent means pew replayed
//   it from its journal, which runs no setup hook (P6b);
// - the record `<launch dir>/context-tokens.json`, `{runId, entries: {<handle>: {<k>: number | null}}}`, keyed by
//   `[runId, handle, k]` (k = the send's ordinal on the handle in the function invocation, pew's `turn:<k>`), so that a
//   replayed send answers the value its live run had and a cold resume decides every rotation alike. Mode 0600, written
//   whole by temp file and rename (the data synced before it, the directory after it, best effort); read only as a regular
//   file (a symbolic link, a FIFO or a directory is refused, the read never blocks); entries of another runId are ignored.
//   A record that does not parse fails closed.
// Adapter: no pew import.
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { openTempFile } from "./launch-record.ts";

export const RECORD_FILE = "context-tokens.json";
const TEMP_FILE = `.${RECORD_FILE}.tmp`;

/** The entries the setup hook writes and the interpreter takes, by `sdlcTurnToken`. */
export interface ContextTokenEntries {
  /** The setup hook, at a guardian send's setup: the entry is null (no request seen yet), whatever was there. */
  open(token: string): void;
  /** The setup hook, at a real request's `message_end`: the context of the send's latest request. Only an open entry. */
  update(token: string, tokens: number): void;
  /** The interpreter, before each guardian send: an entry of an earlier send is never read. */
  clear(token: string): void;
  /** The interpreter, after an ok send: the entry (a live send) or undefined (a replayed send); deleted. */
  take(token: string): { readonly tokens: number | null } | undefined;
}

export function makeContextTokenEntries(): ContextTokenEntries {
  const entries = new Map<string, number | null>();
  return {
    open: (token) => void entries.set(token, null),
    update(token, tokens) {
      if (entries.has(token)) entries.set(token, tokens);
    },
    clear: (token) => void entries.delete(token),
    take(token) {
      if (!entries.has(token)) return undefined;
      const tokens = entries.get(token) ?? null;
      entries.delete(token);
      return { tokens };
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A real request's context (P4): `input + cacheRead + cacheWrite` of an assistant `message_end` whose `stopReason` is not
 * `aborted` and whose sum is > 0 (pew aborts every send after `workflow_result`: its last `message_end` is an aborted one of
 * zero usage). An absent field counts 0; a field that is no finite count ≥ 0 makes it no request. Else undefined. */
export function requestContext(event: unknown): number | undefined {
  if (!isRecord(event) || event.type !== "message_end") return undefined;
  const m = event.message;
  if (!isRecord(m) || m.role !== "assistant" || m.stopReason === "aborted" || !isRecord(m.usage)) return undefined;
  let sum = 0;
  for (const field of ["input", "cacheRead", "cacheWrite"]) {
    const v = m.usage[field];
    if (v === undefined) continue;
    if (!isCount(v)) return undefined;
    sum += v;
  }
  return sum > 0 ? sum : undefined;
}

type Entries = Record<string, Record<string, number | null>>;

/** The record's text, undefined when there is none. Opened without following a link and without blocking (a FIFO planted at the
 * path would hold the read for good), and read only when it is a regular file. */
async function readRecord(dir: string): Promise<string | undefined> {
  let file: FileHandle;
  try {
    file = await open(join(dir, RECORD_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${RECORD_FILE}: not a regular file`);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** The directory's entries to disk, so that a power loss after the rename cannot lose it. Best effort: some file systems refuse
 * it, and the rename is done either way; a lost rename leaves a replay without an entry, which fails closed (`RESUME_STATE`). */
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

/** This run's entries of the record in `dir`: {} when there is none or it is another run's; throws when it cannot be read, is no
 * regular file or does not have the record's shape. */
async function load(dir: string, runId: string): Promise<Entries> {
  const text = await readRecord(dir);
  if (text === undefined) return Object.create(null) as Entries;
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || typeof raw.runId !== "string" || !isRecord(raw.entries)) throw new Error(`${RECORD_FILE}: not a record of {runId, entries}`);
  const entries = Object.create(null) as Entries;
  for (const [handle, ks] of Object.entries(raw.entries)) {
    if (!isRecord(ks)) throw new Error(`${RECORD_FILE}: the entries of ${handle} are not an object`);
    const byK = Object.create(null) as Record<string, number | null>;
    for (const [k, v] of Object.entries(ks)) {
      if (v !== null && !isCount(v)) throw new Error(`${RECORD_FILE}: ${handle} ${k} is not a count or null`);
      byK[k] = v;
    }
    entries[handle] = byK;
  }
  return raw.runId === runId ? entries : (Object.create(null) as Entries);
}

/** The recorded context of `[runId, handle, k]`: a number or null; undefined when the record has no such entry. Throws when the
 * record cannot be read or does not parse. */
export async function readRecorded(dir: string, runId: string, handle: string, k: number): Promise<number | null | undefined> {
  const entries = await load(dir, runId);
  const byK = Object.hasOwn(entries, handle) ? entries[handle] : undefined;
  return byK !== undefined && Object.hasOwn(byK, String(k)) ? byK[String(k)] : undefined;
}

/** Records `[runId, handle, k] → tokens`, overwriting, the rest of this run's entries kept: the whole record to a temp file
 * (mode 0600, no symbolic link followed), then renamed over the record and the directory synced (best effort). Throws when the
 * record cannot be read or written. */
export async function writeRecorded(dir: string, runId: string, handle: string, k: number, tokens: number | null): Promise<void> {
  const entries = await load(dir, runId);
  const byK = Object.hasOwn(entries, handle) ? entries[handle] : (Object.create(null) as Record<string, number | null>);
  byK[String(k)] = tokens;
  entries[handle] = byK;
  const temp = join(dir, TEMP_FILE);
  let renamed = false;
  try {
    const file = await openTempFile(temp); // 0600, no link followed, never blocks, a regular file only
    try {
      await file.writeFile(`${JSON.stringify({ runId, entries })}\n`);
      await file.sync(); // a crash after the rename finds the bytes, not an empty record
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, RECORD_FILE));
    renamed = true;
    await syncDir(dir);
  } finally {
    if (!renamed) await rm(temp, { force: true }).catch(() => undefined);
  }
}

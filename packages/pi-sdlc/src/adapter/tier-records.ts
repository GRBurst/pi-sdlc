// The tier records of earlier launches (F4), `<agentDir>/pi-sdlc/launch/<nonce>/tier.json`, and the notice the next
// launch shows when the tier question was asked too often. IO boundary on the real file system: it only reads and
// never throws; a file that cannot be read or is no record is skipped. A launch waits for it `AUDIT_WAIT_MS` at most.
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { AUDIT_WINDOW, TIER_FILE, parseTierRecord, tierAudit } from "../core/tier-audit.ts";
import type { TierRecord } from "../core/types.ts";
import { launchRoot } from "./launch-dir.ts";

const MAX_BYTES = 16 * 1024;
/** What a launch waits for the audit: launch directories are never pruned, so a scan has no bound of its own. */
export const AUDIT_WAIT_MS = 1000;
/** A FIFO that replaced a checked file blocks nothing, a symlink that did is not followed. */
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | constants.O_NOFOLLOW;

/** What a scan looks at before each file call: once aborted it makes no other. */
type Stop = Pick<AbortSignal, "aborted">;
const NEVER: Stop = { aborted: false };

interface Found {
  readonly path: string;
  readonly mtimeMs: number;
}

/** The record files of the launch directories that are directories and hold a regular file, the newest first. */
async function recordFiles(root: string, stop: Stop): Promise<Found[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const found: Found[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (stop.aborted) return [];
    const path = join(root, entry.name, TIER_FILE);
    const st = await lstat(path).catch(() => null);
    if (st?.isFile() === true) found.push({ path, mtimeMs: st.mtimeMs });
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function readRecord(path: string): Promise<TierRecord | null> {
  try {
    const file = await open(path, READ_FLAGS);
    try {
      const st = await file.stat();
      return st.isFile() && st.size <= MAX_BYTES ? parseTierRecord(await file.readFile("utf8")) : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** The records of earlier launches, the newest first, up to the last one the audit can count: launch directories are
 * never pruned, so reading stops there. */
export async function readTierRecords(agentDir: string, stop: Stop = NEVER): Promise<TierRecord[]> {
  const records: TierRecord[] = [];
  let askable = 0;
  for (const { path } of await recordFiles(launchRoot(agentDir), stop)) {
    if (stop.aborted) break;
    const record = await readRecord(path);
    if (record === null) continue;
    records.push(record);
    if (record.askable && ++askable === AUDIT_WINDOW) break;
  }
  return records;
}

/** What a launch says about the question rate of earlier runs, or null: also after `AUDIT_WAIT_MS`, which stops the
 * scan. A file call that hangs cannot be ended, so the wait is over without it. */
export async function readTierNotice(agentDir: string, read: typeof readTierRecords = readTierRecords): Promise<string | null> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const givenUp = new Promise<null>((done) => {
    timer = setTimeout(() => {
      stop.abort();
      done(null);
    }, AUDIT_WAIT_MS);
  });
  try {
    return await Promise.race([read(agentDir, stop.signal).then(tierAudit), givenUp]);
  } finally {
    clearTimeout(timer);
  }
}

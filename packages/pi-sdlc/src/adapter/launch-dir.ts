// The launch dir `<agentDir>/pi-sdlc/launch/<nonce>/` and the run's starting context (spec §7, P12,
// step (1b), D20). IO boundary on the real file system; failures are results, programming errors
// (an unsafe nonce, a relative context path) throw before anything is written.
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { snapshotName } from "../core/launch-args.ts";
import { CONTEXT_MAX_BYTES } from "../core/precheck.ts";
import type { ContextFileFact } from "../core/precheck.ts";
import type { StartContextItem } from "../core/types.ts";

export type LaunchDirResult =
  | { ok: true; dir: string; startContext: StartContextItem[] }
  | { ok: false; reason: string };

/** A failed `stat` that means the path is simply not there. */
const STAT_NOT_FOUND: readonly string[] = ["ENOENT", "ENOTDIR"];
/** A nonce is one path segment: a random UUID in practice. */
const NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Open for reading without blocking on a FIFO that replaced a checked file, and without a tty that
 * replaced it becoming the controlling terminal. */
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;
/** The launch dir, its parent and context/ (owner only: handover files can be private, and G2 trusts a call.json only in a
 * launch dir and a parent of mode 0700, M6.28b). */
const DIR_MODE = 0o700;
/** A snapshot, whatever the source's mode. */
const FILE_MODE = 0o600;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `<agentDir>/pi-sdlc/launch` (absolute): the directory of every launch's own directory. */
export const launchRoot = (agentDir: string): string => join(resolve(agentDir), "pi-sdlc", "launch");

/** `<agentDir>/pi-sdlc/launch/<nonce>` (absolute); throws a RangeError for a nonce that is not one safe
 * path segment (`[A-Za-z0-9_-]{1,64}`). */
export function launchDirPath(agentDir: string, nonce: string): string {
  if (!NONCE_RE.test(nonce)) throw new RangeError(`launch nonce must match ${NONCE_RE}, got ${JSON.stringify(nonce)}`);
  return join(launchRoot(agentDir), nonce);
}

/** A `--context` argument as a path: absolute as typed, a relative one against `cwd` (`ctx.cwd`). */
export function resolveContextPath(cwd: string, arg: string): string {
  return resolve(cwd, arg); // an absolute `arg` ignores `cwd`
}

/** The errno code of a failed `stat` worth naming: not "not found" (ENOENT, ENOTDIR) and not node's own
 * argument errors (a NUL byte: `ERR_INVALID_ARG_VALUE`), which stay plain "not found". */
function statErrorCode(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) && !STAT_NOT_FOUND.includes(code) ? code : undefined;
}

async function opensForReading(path: string): Promise<boolean> {
  try {
    const fh = await open(path, READ_FLAGS);
    await fh.close();
    return true;
  } catch {
    return false;
  }
}

/** P12's facts, one per `--context` argument in order (`stat` follows symlinks). A path `stat` cannot
 * take is reported as missing, with `error` = its errno code unless it is simply not there (a denied
 * parent: EACCES, a symlink loop: ELOOP); `readable` = it opens for reading. */
export async function contextFacts(paths: readonly string[], cwd: string): Promise<ContextFileFact[]> {
  const facts: ContextFileFact[] = [];
  for (const arg of paths) {
    const path = resolveContextPath(cwd, arg);
    let st;
    try {
      st = await stat(path);
    } catch (e) {
      const error = statErrorCode(e);
      facts.push({ arg, exists: false, regular: false, readable: false, bytes: 0, ...(error === undefined ? {} : { error }) });
      continue;
    }
    const regular = st.isFile();
    facts.push({ arg, exists: true, regular, readable: regular && (await opensForReading(path)), bytes: st.size });
  }
  return facts;
}

/** Read a regular file, at most `limit` bytes (the caller passes its remaining budget + 1, so a longer
 * read tells the file is over it). */
async function readBounded(path: string, limit: number): Promise<Buffer> {
  const fh = await open(path, READ_FLAGS);
  try {
    if (!(await fh.stat()).isFile()) throw new Error("not a regular file");
    const buf = Buffer.alloc(limit);
    let n = 0;
    while (n < limit) {
      const { bytesRead } = await fh.read(buf, n, limit - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

/** The parent `<agentDir>/pi-sdlc/launch`: created 0700 (with its missing ancestors), a real directory (no symbolic link), and
 * without group or other bits (an existing one made by an older version, 0755, loses them; its owner bits are kept). */
async function privateParent(parent: string): Promise<void> {
  await mkdir(parent, { recursive: true, mode: DIR_MODE });
  const st = await lstat(parent);
  if (st.isSymbolicLink()) throw new Error(`${parent} is a symbolic link`);
  if (!st.isDirectory()) throw new Error(`${parent} is not a directory`);
  if ((st.mode & 0o077) !== 0) await chmod(parent, st.mode & 0o700);
}

/** Step (1b): create `launch/<nonce>/context/` and copy the `i`-th file (absolute paths, argument order)
 * to `context/snapshotName(i, path)`. `startContext` names the copies with the bytes actually copied;
 * the 256 KiB total is checked again on them. Any failure → `{ok: false, reason}` and the dir removed
 * (only when this call created it). The parent `launch/` is made private first (`privateParent`). */
export async function createLaunchDir(agentDir: string, nonce: string, paths: readonly string[]): Promise<LaunchDirResult> {
  const dir = launchDirPath(agentDir, nonce);
  for (const p of paths) {
    if (!isAbsolute(p)) throw new RangeError(`createLaunchDir: context path must be absolute, got ${JSON.stringify(p)}`);
  }
  const names = paths.map((p, i) => snapshotName(i + 1, p));

  try {
    await privateParent(dirname(dir));
    await mkdir(dir, { mode: DIR_MODE });
  } catch (e) {
    return { ok: false, reason: `cannot create the launch dir ${dir}: ${message(e)}` };
  }

  const fail = async (reason: string): Promise<LaunchDirResult> => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (e) {
      return { ok: false, reason: `${reason} (could not remove ${dir}: ${message(e)})` };
    }
    return { ok: false, reason };
  };

  const contextDir = join(dir, "context");
  try {
    await mkdir(contextDir, { mode: DIR_MODE });
  } catch (e) {
    return fail(`cannot create ${contextDir}: ${message(e)}`);
  }

  const startContext: StartContextItem[] = [];
  let total = 0;
  for (let i = 0; i < paths.length; i++) {
    const remaining = CONTEXT_MAX_BYTES - total;
    let bytes: Buffer;
    try {
      // `remaining + 1` (not the whole cap): one byte over tells the overrun and bounds the read
      bytes = await readBounded(paths[i], remaining + 1);
    } catch (e) {
      return fail(`cannot copy context file ${paths[i]}: ${message(e)}`);
    }
    if (bytes.length > remaining) {
      return fail(`the context files total more than ${CONTEXT_MAX_BYTES} B (256 KiB) at ${paths[i]}: a file grew since the check`);
    }
    const target = join(contextDir, names[i]);
    try {
      // `wx` (O_CREAT|O_EXCL) is not dead code: it never follows a symlink or overwrites a file that a
      // concurrent writer planted in context/ (no test can tell it from `w` in one process)
      await writeFile(target, bytes, { flag: "wx", mode: FILE_MODE });
    } catch (e) {
      return fail(`cannot write ${target}: ${message(e)}`);
    }
    total += bytes.length;
    startContext.push({ path: target, bytes: bytes.length });
  }
  return { ok: true, dir, startContext };
}

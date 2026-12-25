// M6.28b: G2's launch record on disk (spec §7 G2, §15 rev 6.19): `recallCall` reads `<launch dir>/call.json` for a nonce that
// is not in memory (a cold resume: a pi restart or a `/resume` reload activates a new store), and `writeCallFile` writes it
// whole (mode 0600, temp file and rename). The record is trusted only as a regular file of our uid, at most CALL_MAX_BYTES,
// in a launch dir and a parent that are real directories of our uid with mode 0700, and of the record's exact shape; the nonce
// is checked before any file-system call. Real files in temp dirs; a foreign owner through the injected `lstat`/`open`.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLaunchDir, launchDirPath } from "../src/adapter/launch-dir.ts";
import { CALL_FILE, CALL_MAX_BYTES, recallCall, writeCallFile } from "../src/adapter/launch-record.ts";
import type { RecordFs } from "../src/adapter/launch-record.ts";
import { buildLaunchCall } from "../src/core/launch.ts";
import type { LaunchCall } from "../src/core/launch.ts";
import { hasMkfifo, mkfifo } from "./support/fifo.ts";

const NONCE = "0b4f3c1e-2a6d-4e8f-9b10-3c5d7e9f1a2b";
const UID = process.getuid?.() ?? -1;
const isRoot = UID === 0;
const call = (nonce = NONCE): LaunchCall => buildLaunchCall({ task: "Add a --dry-run flag", seed: "a1b2c3d4", nonce, startContext: [] });
const text = (c: unknown, runId: unknown): string => `${JSON.stringify({ call: c, runId }, null, 2)}\n`;
/** The temp file the record is written to before the rename (an implementation name: the tests plant files at it). */
const TEMP = `.${CALL_FILE}.tmp`;

interface Box {
  agent: string;
  dir: string;
  parent: string;
  file: string;
}
/** A launch dir made by `createLaunchDir` (parent and dir 0700), with `body` as its call.json (0600) unless null. */
async function box(base: string, body: string | null = text(call(), "run-1")): Promise<Box> {
  const agent = join(base, "agent");
  const made = await createLaunchDir(agent, NONCE, []);
  assert.equal(made.ok, true);
  const dir = launchDirPath(agent, NONCE);
  const file = join(dir, CALL_FILE);
  if (body !== null) await writeFile(file, body, { mode: 0o600 });
  return { agent, dir, parent: join(agent, "pi-sdlc", "launch"), file };
}
function withTemp(fn: (base: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const base = await mkdtemp(join(tmpdir(), "sdlc-launch-record-"));
    try {
      await fn(base);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  };
}
const refused = (r: Awaited<ReturnType<typeof recallCall>>, re: RegExp): void => {
  assert.equal(r.ok, false, JSON.stringify(r));
  if (!r.ok) assert.match(r.reason, re);
};

/** The real calls, counted; `uidOf` may report another owner for one path (lstat) or for the opened file (fstat). */
function spyFs(over: { lstatUid?: (path: string) => number | undefined; fileUid?: number } = {}) {
  const calls: string[] = [];
  const fs: RecordFs = {
    async lstat(path) {
      calls.push(`lstat ${path}`);
      const st = await lstat(path);
      const uid = over.lstatUid?.(path);
      return uid === undefined ? st : Object.assign(Object.create(Object.getPrototypeOf(st) as object) as typeof st, st, { uid });
    },
    async open(path, flags) {
      calls.push(`open ${path}`);
      const fh = await open(path, flags);
      if (over.fileUid === undefined) return fh;
      const uid = over.fileUid;
      return new Proxy(fh, {
        get(target, key) {
          if (key === "stat") return async () => Object.assign(Object.create(null) as object, await target.stat(), { uid, isFile: () => true });
          const v = Reflect.get(target, key, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    },
  };
  return { fs, calls };
}

describe("recallCall: a record that can be trusted", () => {
  test("a bound record: {ok, path, call, runId}", withTemp(async (base) => {
    const b = await box(base);
    assert.deepEqual(await recallCall(b.agent, NONCE, UID), { ok: true, path: b.file, call: call(), runId: "run-1", version: null });
  }));

  test("an unbound record (runId null) is returned as unbound: the store refuses it", withTemp(async (base) => {
    const b = await box(base, text(call(), null));
    assert.deepEqual(await recallCall(b.agent, NONCE, UID), { ok: true, path: b.file, call: call(), runId: null, version: null });
  }));

  test("a record names the version that wrote it; 0.4 and older wrote none", withTemp(async (base) => {
    const b = await box(base, null);
    for (const version of ["0.5.0", "1.0.0-rc.1+build.7"]) {
      await writeFile(b.file, JSON.stringify({ call: call(), runId: "run-1", version }), { mode: 0o600 });
      assert.deepEqual(await recallCall(b.agent, NONCE, UID), { ok: true, path: b.file, call: call(), runId: "run-1", version });
    }
  }));

  test("exactly CALL_MAX_BYTES (trailing JSON whitespace) passes; one byte more is refused", withTemp(async (base) => {
    const body = text(call(), "run-1");
    const b = await box(base, body + " ".repeat(CALL_MAX_BYTES - Buffer.byteLength(body)));
    assert.equal((await stat(b.file)).size, CALL_MAX_BYTES);
    assert.equal((await recallCall(b.agent, NONCE, UID)).ok, true);
    await writeFile(b.file, body + " ".repeat(CALL_MAX_BYTES + 1 - Buffer.byteLength(body)));
    refused(await recallCall(b.agent, NONCE, UID), /larger than|bytes/);
  }));

  test("the size is checked twice: on fstat (nothing read) and on the bytes read (a file that grew after the fstat)", withTemp(async (base) => {
    const b = await box(base);
    const sized = (size: number, onRead: () => void): RecordFs => ({
      lstat: (p) => lstat(p),
      async open(p, f) {
        const fh = await open(p, f);
        return {
          stat: async () => Object.assign(Object.create(null) as object, await fh.stat(), { size, isFile: () => true }),
          read: (buf, off, len, pos) => (onRead(), fh.read(buf, off, len, pos)),
          close: () => fh.close(),
        };
      },
    });
    let reads = 0;
    refused(await recallCall(b.agent, NONCE, UID, sized(CALL_MAX_BYTES + 1, () => reads++)), /larger than/);
    assert.equal(reads, 0, "an oversized fstat reads nothing");
    await writeFile(b.file, text(call(), "run-1") + " ".repeat(CALL_MAX_BYTES));
    refused(await recallCall(b.agent, NONCE, UID, sized(10, () => reads++)), /larger than/);
    assert.ok(reads > 0);
  }));
});

describe("recallCall: the nonce is checked before any file-system call", () => {
  for (const bad of ["../x", "a/b", "", ".", "..", "x".repeat(65), "n\u0000", "/etc"]) {
    test(`nonce ${JSON.stringify(bad)}: refused, no call`, async () => {
      const spy = spyFs();
      refused(await recallCall("/agent", bad, UID, spy.fs), /nonce/);
      assert.deepEqual(spy.calls, []);
    });
  }
  test("a process without a uid (no POSIX owner check) is refused before any call", async () => {
    const spy = spyFs();
    refused(await recallCall("/agent", NONCE, undefined, spy.fs), /uid/);
    assert.deepEqual(spy.calls, []);
  });
});

describe("recallCall: the directories", () => {
  test("no launch dir, no parent: refused", withTemp(async (base) => {
    refused(await recallCall(join(base, "agent"), NONCE, UID), /launch/);
    await mkdir(join(base, "agent", "pi-sdlc", "launch"), { recursive: true, mode: 0o700 });
    refused(await recallCall(join(base, "agent"), NONCE, UID), new RegExp(NONCE));
  }));

  test("the launch dir is a symbolic link (to a real launch dir of ours): refused", withTemp(async (base) => {
    const b = await box(base);
    const elsewhere = join(base, "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    await writeFile(join(elsewhere, CALL_FILE), text(call(), "run-1"), { mode: 0o600 });
    await rm(b.dir, { recursive: true });
    await symlink(elsewhere, b.dir);
    refused(await recallCall(b.agent, NONCE, UID), /symbolic link/);
  }));

  test("the parent launch/ is a symbolic link: refused", withTemp(async (base) => {
    const b = await box(base);
    const moved = join(base, "moved");
    await mkdir(moved, { mode: 0o700 });
    await (await import("node:fs/promises")).rename(b.parent, join(moved, "launch"));
    await symlink(join(moved, "launch"), b.parent);
    refused(await recallCall(b.agent, NONCE, UID), /symbolic link/);
  }));

  test("a file where the launch dir or its parent should be: refused", withTemp(async (base) => {
    const b = await box(base);
    await rm(b.dir, { recursive: true });
    await writeFile(b.dir, "x", { mode: 0o600 });
    refused(await recallCall(b.agent, NONCE, UID), /not a directory/);
    await rm(b.parent, { recursive: true });
    await writeFile(b.parent, "x", { mode: 0o600 });
    refused(await recallCall(b.agent, NONCE, UID), /not a directory/);
  }));

  for (const mode of [0o750, 0o705, 0o755, 0o710]) {
    test(`a launch dir of mode 0${mode.toString(8)}: refused; its parent of that mode: refused`, withTemp(async (base) => {
      const b = await box(base);
      await chmod(b.dir, mode);
      refused(await recallCall(b.agent, NONCE, UID), /mode/);
      await chmod(b.dir, 0o700);
      assert.equal((await recallCall(b.agent, NONCE, UID)).ok, true);
      await chmod(b.parent, mode);
      refused(await recallCall(b.agent, NONCE, UID), /mode/);
    }));
  }

  test("a foreign owner of the parent, of the launch dir (injected lstat): refused", withTemp(async (base) => {
    const b = await box(base);
    for (const path of [b.parent, b.dir]) {
      const spy = spyFs({ lstatUid: (p) => (p === path ? UID + 1 : undefined) });
      refused(await recallCall(b.agent, NONCE, UID, spy.fs), /owned by/);
    }
    assert.equal((await recallCall(b.agent, NONCE, UID, spyFs().fs)).ok, true, "the spy alone changes nothing");
    refused(await recallCall(b.agent, NONCE, UID + 1), /owned by/);
  }));
});

describe("recallCall: the file", () => {
  test("call.json missing: refused", withTemp(async (base) => {
    const b = await box(base, null);
    refused(await recallCall(b.agent, NONCE, UID), /call\.json/);
  }));

  test("call.json is a symbolic link (to a valid record of ours): refused, the link not followed", withTemp(async (base) => {
    const b = await box(base, null);
    const target = join(b.dir, "real.json");
    await writeFile(target, text(call(), "run-1"), { mode: 0o600 });
    await symlink(target, b.file);
    refused(await recallCall(b.agent, NONCE, UID), /call\.json/);
  }));

  test("call.json is a directory: refused", withTemp(async (base) => {
    const b = await box(base, null);
    await mkdir(b.file, { mode: 0o700 });
    refused(await recallCall(b.agent, NONCE, UID), /regular file/);
  }));

  test("call.json is a FIFO without a writer: refused at once, the read never blocks", { skip: hasMkfifo ? false : "no mkfifo" }, withTemp(async (base) => {
    const b = await box(base, null);
    mkfifo(b.file);
    await chmod(b.file, 0o600);
    refused(await recallCall(b.agent, NONCE, UID), /regular file/);
  }));

  for (const mode of [0o644, 0o640, 0o604, 0o620, 0o602]) {
    test(`call.json of mode 0${mode.toString(8)}: refused`, withTemp(async (base) => {
      const b = await box(base);
      await chmod(b.file, mode);
      refused(await recallCall(b.agent, NONCE, UID), /mode/);
    }));
  }

  test("call.json of a foreign owner (injected fstat): refused", withTemp(async (base) => {
    const b = await box(base);
    refused(await recallCall(b.agent, NONCE, UID, spyFs({ fileUid: UID + 1 }).fs), /owned by/);
  }));

  test("the file is opened without following a link and without blocking", withTemp(async (base) => {
    const b = await box(base);
    const { constants } = await import("node:fs");
    let flags = -1;
    const fs: RecordFs = { lstat: (p) => lstat(p), open: (p, f) => ((flags = f), open(p, f)) };
    assert.equal((await recallCall(b.agent, NONCE, UID, fs)).ok, true);
    assert.equal(flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
    assert.equal(flags & constants.O_NONBLOCK, constants.O_NONBLOCK);
    assert.equal(flags & (constants.O_WRONLY | constants.O_RDWR), 0);
  }));

  const malformed: [string, string | Buffer][] = [
    ["not JSON", "{"],
    ["empty", ""],
    ["invalid UTF-8", Buffer.from([0x7b, 0xff, 0x7d])],
    ["an array", "[]"],
    ["null", "null"],
    ["an extra key", JSON.stringify({ call: call(), runId: "run-1", extra: 1 })],
    ["an extra key beside the version", JSON.stringify({ call: call(), runId: "run-1", version: "0.5.0", extra: 1 })],
    ...[null, "", 5, "0.5", "0.5.0; rm -rf ~", "0.5.0\n", `0.5.0-${"x".repeat(100)}`].map((version): [string, string] => [`version ${JSON.stringify(version)}`, JSON.stringify({ call: call(), runId: "run-1", version })]),
    ["no runId beside the version", JSON.stringify({ call: call(), version: "0.5.0" })],
    ["no runId", JSON.stringify({ call: call() })],
    ["no call", JSON.stringify({ runId: "run-1" })],
    ["runId a number", text(call(), 7)],
    ["runId empty", text(call(), "")],
    ["call not an object", text("x", "run-1")],
    ["call an array", text([call()], "run-1")],
    ["call with an extra key", text({ ...call(), budget: 1 }, "run-1")],
    ["call without foreground", text((({ foreground: _f, ...rest }) => rest)(call()), "run-1")],
    ["call of another name", text({ ...call(), name: "other" }, "run-1")],
    ["call of another script", text({ ...call(), script: "return 1" }, "run-1")],
    ["foreground false", text({ ...call(), foreground: false }, "run-1")],
    ...[0, -1, 1.5, 17, "2", null, [4]].map((c): [string, string] => [`concurrency ${JSON.stringify(c)}`, text({ ...call(), concurrency: c }, "run-1")]),
    ["call without concurrency", text((({ concurrency: _c, ...rest }) => rest)(call()), "run-1")],
    ["args not an object", text({ ...call(), args: [] }, "run-1")],
    ["args of another nonce", text(call("11111111-2222-4333-8444-555555555555"), "run-1")],
    ["args without a nonce", text({ ...call(), args: (({ nonce: _n, ...rest }) => rest)(call().args) }, "run-1")],
  ];
  for (const concurrency of [1, 2, 4, 16]) {
    test(`a record with concurrency ${concurrency}: recalled with it`, withTemp(async (base) => {
      const recorded = { ...call(), concurrency };
      const b = await box(base, text(recorded, "run-1"));
      assert.deepEqual(await recallCall(b.agent, NONCE, UID), { ok: true, path: b.file, call: recorded, runId: "run-1", version: null });
    }));
  }

  test("strict UTF-8: a record that is valid JSON but for one 0xFF byte inside a string is refused", withTemp(async (base) => {
    const b = await box(base, null);
    const whole = Buffer.from(text(call(), "run-1"));
    const at = whole.indexOf("run-1") + "run-1".length;
    await writeFile(b.file, Buffer.concat([whole.subarray(0, at), Buffer.from([0xff]), whole.subarray(at)]), { mode: 0o600 });
    refused(await recallCall(b.agent, NONCE, UID), /UTF-8/);
  }));

  test("CALL_MAX_BYTES is spec §7's 1 MiB", () => {
    assert.equal(CALL_MAX_BYTES, 1024 * 1024);
  });

  test("no refusal reason carries an absolute path or a JSON.parse excerpt", withTemp(async (base) => {
    const reasonOf = async (agent: string): Promise<string> => {
      const r = await recallCall(agent, NONCE, UID);
      assert.equal(r.ok, false);
      return r.ok ? "" : r.reason;
    };
    const reasons: string[] = [await reasonOf(join(base, "agent"))]; // no launch dir
    const b = await box(base, null);
    reasons.push(await reasonOf(b.agent)); // no call.json
    await writeFile(b.file, '{"secret": nope', { mode: 0o600 });
    reasons.push(await reasonOf(b.agent)); // not JSON
    await chmod(b.file, 0o644);
    reasons.push(await reasonOf(b.agent)); // file mode
    await chmod(b.dir, 0o755);
    reasons.push(await reasonOf(b.agent)); // dir mode
    for (const r of reasons) {
      assert.ok(r.length > 0);
      assert.ok(!r.includes(base) && !r.includes("/home") && !r.includes("/tmp"), r);
      assert.ok(!r.includes("secret") && !r.includes("nope") && !r.includes("position"), r);
    }
  }));

  for (const [label, body] of malformed) {
    test(`a malformed record (${label}): refused`, withTemp(async (base) => {
      const b = await box(base, null);
      await writeFile(b.file, body, { mode: 0o600 });
      refused(await recallCall(b.agent, NONCE, UID), /call\.json/);
    }));
  }
});

// Which versions there will be, and what they write, nobody knows: `version` and the nonce stay in their places, and that is all we read.
describe("recallCall: a record in a shape that this build does not write", () => {
  const ALIEN = "2.0.0";
  const [plain] = [call() as unknown as Record<string, unknown>];
  const shapes: [string, unknown][] = [
    ["a key more", { call: plain, runId: "run-1", version: ALIEN, extra: 1 }],
    ["a key less", { call: plain, version: ALIEN }],
    ["another run id", { call: plain, runId: { id: "run-1" }, version: ALIEN }],
    ["another launch call", { call: { ...plain, script: "return 1", budget: 1 }, runId: "run-1", version: ALIEN }],
    ["the arguments and nothing else", { call: { args: { nonce: NONCE } }, version: ALIEN }],
  ];
  for (const [what, record] of shapes) {
    test(`${what}: refused, with the version it names and nothing else of it`, withTemp(async (base) => {
      const b = await box(base, JSON.stringify(record));
      const r = await recallCall(b.agent, NONCE, UID);
      refused(r, /call\.json/);
      assert.deepEqual(Object.keys(r).sort(), ["ok", "reason", "version"]);
      assert.equal(!r.ok && r.version, ALIEN);
    }));
  }

  const nameless: [string, unknown][] = [
    ["no version", { call: plain, runId: "run-1", extra: 1 }],
    ["a version that is none", { call: plain, runId: "run-1", version: "2.0.0; rm -rf ~", extra: 1 }],
    ["another nonce", { call: { args: { nonce: "11111111-2222-4333-8444-555555555555" } }, version: ALIEN }],
    ["no nonce", { nonce: NONCE, version: ALIEN }],
    ["another nonce in the shape of this build", { call: call("11111111-2222-4333-8444-555555555555"), runId: "run-1", version: ALIEN }],
  ];
  for (const [what, record] of nameless) {
    test(`${what}: refused, and no version is told`, withTemp(async (base) => {
      const r = await recallCall((await box(base, JSON.stringify(record))).agent, NONCE, UID);
      refused(r, /call\.json/);
      assert.deepEqual(Object.keys(r).sort(), ["ok", "reason"]);
    }));
  }

  test("a file or a directory that others may write, a foreign owner, a symbolic link: refused, and no version is told", withTemp(async (base) => {
    const body = JSON.stringify(shapes[0][1]);
    const b = await box(base, body);
    const told = async (fs?: RecordFs): Promise<void> => {
      const r = await recallCall(b.agent, NONCE, UID, fs);
      assert.deepEqual([r.ok, "version" in r], [false, false], JSON.stringify(r));
    };
    await told(spyFs({ fileUid: UID + 1 }).fs);
    await told(spyFs({ lstatUid: (p) => (p === b.dir ? UID + 1 : undefined) }).fs);
    await chmod(b.file, 0o644);
    await told();
    await chmod(b.file, 0o600);
    await chmod(b.dir, 0o755);
    await told();
    await chmod(b.dir, 0o700);
    await rm(b.file);
    await writeFile(join(base, "elsewhere"), body, { mode: 0o600 });
    await symlink(join(base, "elsewhere"), b.file);
    await told();
  }));
});

describe("writeCallFile: the whole file at once, mode 0600", () => {
  test("writes the data with mode 0600 (also under umask 0) and leaves no temp file", withTemp(async (base) => {
    const b = await box(base, null);
    const old = process.umask(0);
    try {
      await writeCallFile(b.file, "{\"a\":1}\n");
    } finally {
      process.umask(old);
    }
    assert.equal(await readFile(b.file, "utf8"), "{\"a\":1}\n");
    assert.equal((await stat(b.file)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(b.dir)).sort(), [CALL_FILE, "context"]);
  }));

  test("replaces an existing file by rename (a new inode), a 0644 one included", withTemp(async (base) => {
    const b = await box(base, "old\n");
    await chmod(b.file, 0o644);
    const before = (await stat(b.file)).ino;
    const held = await open(b.file, "r"); // an open reader keeps its inode: the old inode is not reused
    try {
      await writeCallFile(b.file, "new\n");
      assert.notEqual((await stat(b.file)).ino, before);
      assert.equal(await readFile(b.file, "utf8"), "new\n");
      assert.equal((await stat(b.file)).mode & 0o777, 0o600);
      assert.equal((await held.readFile("utf8")), "old\n", "a reader of the old file sees it whole");
    } finally {
      await held.close();
    }
  }));

  test("a planted temp symbolic link is not followed; its target is untouched and the link is gone", withTemp(async (base) => {
    const b = await box(base, null);
    const target = join(base, "target");
    await writeFile(target, "precious\n");
    await symlink(target, join(b.dir, TEMP));
    await assert.rejects(writeCallFile(b.file, "x\n"));
    assert.equal(await readFile(target, "utf8"), "precious\n");
    assert.deepEqual((await readdir(b.dir)).sort(), ["context"]);
  }));

  test("a long 0644 leftover temp is truncated and pinned to 0600", withTemp(async (base) => {
    const b = await box(base, null);
    await writeFile(join(b.dir, TEMP), "y".repeat(4000), { mode: 0o644 });
    await writeCallFile(b.file, "short\n");
    assert.equal(await readFile(b.file, "utf8"), "short\n");
    assert.equal((await stat(b.file)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(b.dir)).sort(), [CALL_FILE, "context"]);
  }));

  test("a FIFO planted at the temp path fails the write instead of hanging (no reader; and with a reader)", { skip: hasMkfifo ? false : "no mkfifo", timeout: 15_000 }, withTemp(async (base) => {
    const b = await box(base, null);
    mkfifo(join(b.dir, TEMP));
    await assert.rejects(writeCallFile(b.file, "x\n"));
    assert.deepEqual((await readdir(b.dir)).sort(), ["context"]);
    mkfifo(join(b.dir, TEMP));
    const reader = await open(join(b.dir, TEMP), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      await assert.rejects(writeCallFile(b.file, "x\n"), /regular file/);
    } finally {
      await reader.close();
    }
    assert.deepEqual((await readdir(b.dir)).sort(), ["context"]);
  }));

  test("no directory: throws", withTemp(async (base) => {
    await assert.rejects(writeCallFile(join(base, "gone", CALL_FILE), "x\n"));
  }));

  test("a read-only launch dir: throws, nothing left", { skip: isRoot ? "root writes into read-only dirs" : false }, withTemp(async (base) => {
    const b = await box(base, null);
    await chmod(b.dir, 0o500);
    try {
      await assert.rejects(writeCallFile(b.file, "x\n"));
    } finally {
      await chmod(b.dir, 0o700);
    }
    assert.deepEqual((await readdir(b.dir)).sort(), ["context"]);
  }));

  test("round trip: what writeCallFile writes, recallCall reads", withTemp(async (base) => {
    const b = await box(base, null);
    await writeCallFile(b.file, text(call(), "run-9"));
    assert.deepEqual(await recallCall(b.agent, NONCE, UID), { ok: true, path: b.file, call: call(), runId: "run-9", version: null });
  }));
});

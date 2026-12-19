// M2.3a: the launch dir and the starting-context snapshot (spec §7 step (1b), P12, D20), on a real
// file system in temp dirs.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { contextFacts, createLaunchDir, launchDirPath, resolveContextPath } from "../src/adapter/launch-dir.ts";
import { snapshotName } from "../src/core/launch-args.ts";
import { CONTEXT_MAX_BYTES } from "../src/core/precheck.ts";
import { hasMkfifo, mkfifo } from "./support/fifo.ts";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const NONCE = "0b4f3c1e-2a6d-4e8f-9b10-3c5d7e9f1a2b";

function withTemp(fn: (base: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), "sdlc-launch-dir-"));
    try {
      await fn(base);
    } finally {
      // restore permissions so that the cleanup can remove everything
      for (const p of [base, join(base, "agent"), join(base, "agent", "pi-sdlc"), join(base, "agent", "pi-sdlc", "launch")]) {
        try {
          chmodSync(p, 0o755);
        } catch {
          /* absent */
        }
      }
      rmSync(base, { recursive: true, force: true });
    }
  };
}

// ---------- contextFacts ----------

test(
  "contextFacts: a regular file gives its byte size (not its character count), as typed, in argument order",
  withTemp(async (base) => {
    const a = join(base, "a.md");
    const b = join(base, "b.md");
    writeFileSync(a, "äöü\n"); // 7 bytes, 4 characters
    writeFileSync(b, "x".repeat(1000));
    const facts = await contextFacts([b, a], base);
    assert.deepEqual(facts, [
      { arg: b, exists: true, regular: true, readable: true, bytes: 1000 },
      { arg: a, exists: true, regular: true, readable: true, bytes: 7 },
    ]);
  }),
);

test(
  "contextFacts: a missing file does not exist and counts 0 bytes",
  withTemp(async (base) => {
    const facts = await contextFacts([join(base, "nope.md")], base);
    assert.deepEqual(facts, [{ arg: join(base, "nope.md"), exists: false, regular: false, readable: false, bytes: 0 }]);
  }),
);

test(
  "contextFacts: a directory exists but is not regular",
  withTemp(async (base) => {
    const d = join(base, "dir");
    mkdirSync(d);
    const [f] = await contextFacts([d], base);
    assert.equal(f.arg, d);
    assert.equal(f.exists, true);
    assert.equal(f.regular, false);
  }),
);

test(
  "contextFacts: relative paths resolve against cwd (not the process's working directory), the arg stays as typed",
  withTemp(async (base) => {
    const cwd = join(base, "work");
    mkdirSync(join(cwd, "notes"), { recursive: true });
    writeFileSync(join(cwd, "notes", "h.md"), "hello");
    assert.notEqual(resolve(process.cwd()), resolve(cwd));
    const facts = await contextFacts(["notes/h.md", "./notes/missing.md"], cwd);
    assert.deepEqual(facts, [
      { arg: "notes/h.md", exists: true, regular: true, readable: true, bytes: 5 },
      { arg: "./notes/missing.md", exists: false, regular: false, readable: false, bytes: 0 },
    ]);
  }),
);

test(
  "contextFacts: a symlink to a regular file counts as that file",
  withTemp(async (base) => {
    writeFileSync(join(base, "target.md"), "abc");
    symlinkSync(join(base, "target.md"), join(base, "link.md"));
    const facts = await contextFacts(["link.md"], base);
    assert.deepEqual(facts, [{ arg: "link.md", exists: true, regular: true, readable: true, bytes: 3 }]);
  }),
);

test(
  "contextFacts: an unreadable regular file (chmod 000) is not readable",
  { skip: isRoot ? "root reads every file" : false },
  withTemp(async (base) => {
    const f = join(base, "secret.md");
    writeFileSync(f, "12345");
    chmodSync(f, 0o000);
    try {
      const facts = await contextFacts([f], base);
      assert.deepEqual(facts, [{ arg: f, exists: true, regular: true, readable: false, bytes: 5 }]);
    } finally {
      chmodSync(f, 0o644);
    }
  }),
);

test(
  "contextFacts: a path that stat cannot take (a NUL byte) is reported as missing, never thrown",
  withTemp(async (base) => {
    const facts = await contextFacts(["a\u0000b.md"], base);
    assert.deepEqual(facts, [{ arg: "a\u0000b.md", exists: false, regular: false, readable: false, bytes: 0 }]);
  }),
);

test("contextFacts: no paths, no facts", async () => {
  assert.deepEqual(await contextFacts([], "/"), []);
});

test("resolveContextPath: absolute stays, relative joins cwd", () => {
  assert.equal(resolveContextPath("/w", "/abs/x.md"), "/abs/x.md");
  assert.equal(resolveContextPath("/w", "rel/x.md"), "/w/rel/x.md");
  assert.equal(resolveContextPath("/w", "../y.md"), "/y.md");
});

// ---------- createLaunchDir ----------

test("launchDirPath: <agentDir>/pi-sdlc/launch/<nonce>, absolute", () => {
  assert.equal(launchDirPath("/a/agent", NONCE), `/a/agent/pi-sdlc/launch/${NONCE}`);
  assert.ok(isAbsolute(launchDirPath("rel/agent", NONCE)));
});

test("launchDirPath and createLaunchDir: a nonce that is not one safe path segment is a programming error", async () => {
  for (const bad of ["", ".", "..", "../x", "a/b", "a\u0000b", "x".repeat(200)]) {
    assert.throws(() => launchDirPath("/a", bad), RangeError, JSON.stringify(bad));
    await assert.rejects(createLaunchDir("/nonexistent-agent", bad, []), RangeError, JSON.stringify(bad));
  }
});

test("createLaunchDir: a relative context path is a programming error (the caller resolves against ctx.cwd)", async () => {
  await assert.rejects(createLaunchDir("/nonexistent-agent", NONCE, ["rel.md"]), RangeError);
  assert.equal(existsSync(`/nonexistent-agent`), false);
});

test(
  "createLaunchDir: copies file i to context/snapshotName(i, path), bytes equal, startContext absolute in argument order",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const b = join(base, "src", "b notes.md");
    const a = join(base, "src", "a.bin");
    mkdirSync(join(base, "src"));
    const binary = Buffer.from([0, 255, 0xc3, 0x28, 10, 13, 0xe2, 0x82]); // not valid UTF-8
    writeFileSync(b, "äöü"); // 6 bytes
    writeFileSync(a, binary);
    const r = await createLaunchDir(agent, NONCE, [b, a]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const dir = join(agent, "pi-sdlc", "launch", NONCE);
    assert.equal(r.dir, dir);
    assert.deepEqual(r.startContext, [
      { path: join(dir, "context", snapshotName(1, b)), bytes: 6 },
      { path: join(dir, "context", snapshotName(2, a)), bytes: binary.length },
    ]);
    assert.equal(r.startContext[0].path, join(dir, "context", "1-b_notes.md"));
    for (const c of r.startContext) assert.ok(isAbsolute(c.path));
    assert.deepEqual(readFileSync(r.startContext[0].path), readFileSync(b));
    assert.deepEqual(readFileSync(r.startContext[1].path), binary);
    assert.deepEqual(readdirSync(join(dir, "context")).sort(), ["1-b_notes.md", "2-a.bin"]);
  }),
);

test(
  "createLaunchDir: a snapshot — a later edit of the source leaves the copy",
  withTemp(async (base) => {
    const f = join(base, "h.md");
    writeFileSync(f, "first");
    const r = await createLaunchDir(join(base, "agent"), NONCE, [f]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    writeFileSync(f, "second, longer");
    assert.equal(readFileSync(r.startContext[0].path, "utf8"), "first");
    assert.equal(r.startContext[0].bytes, 5);
  }),
);

test(
  "createLaunchDir: without context files the empty context/ dir exists and startContext is []",
  withTemp(async (base) => {
    const r = await createLaunchDir(join(base, "agent"), NONCE, []);
    assert.deepEqual(r, { ok: true, dir: join(base, "agent", "pi-sdlc", "launch", NONCE), startContext: [] });
    assert.deepEqual(readdirSync(join(base, "agent", "pi-sdlc", "launch", NONCE, "context")), []);
  }),
);

test(
  "createLaunchDir: the same file twice gives two snapshots",
  withTemp(async (base) => {
    const f = join(base, "h.md");
    writeFileSync(f, "abc");
    const r = await createLaunchDir(join(base, "agent"), NONCE, [f, f]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(
      r.startContext.map((c) => c.bytes),
      [3, 3],
    );
    assert.notEqual(r.startContext[0].path, r.startContext[1].path);
  }),
);

test(
  "createLaunchDir: a total of exactly 256 KiB passes",
  withTemp(async (base) => {
    const a = join(base, "a");
    const b = join(base, "b");
    writeFileSync(a, Buffer.alloc(CONTEXT_MAX_BYTES - 100, 97));
    writeFileSync(b, Buffer.alloc(100, 98));
    const r = await createLaunchDir(join(base, "agent"), NONCE, [a, b]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(
      r.startContext.reduce((s, c) => s + c.bytes, 0),
      CONTEXT_MAX_BYTES,
    );
  }),
);

test(
  "createLaunchDir: a source that grew between the stat and the copy over 256 KiB total → {ok:false, reason}, dir removed",
  withTemp(async (base) => {
    const a = join(base, "a");
    const b = join(base, "b");
    writeFileSync(a, Buffer.alloc(200 * 1024, 97));
    writeFileSync(b, Buffer.alloc(50 * 1024, 98));
    const facts = await contextFacts([a, b], base);
    assert.equal(
      facts.reduce((s, f) => s + f.bytes, 0),
      250 * 1024,
    ); // P12 would pass
    appendFileSync(b, Buffer.alloc(20 * 1024, 99)); // grows after the stat
    const r = await createLaunchDir(join(base, "agent"), NONCE, [a, b]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.reason, /262144/);
    assert.equal(existsSync(join(base, "agent", "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "createLaunchDir: one source alone over 256 KiB → {ok:false}, dir removed",
  withTemp(async (base) => {
    const a = join(base, "a");
    writeFileSync(a, Buffer.alloc(CONTEXT_MAX_BYTES + 1, 97));
    const r = await createLaunchDir(join(base, "agent"), NONCE, [a]);
    assert.equal(r.ok, false);
    assert.equal(existsSync(join(base, "agent", "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "createLaunchDir: a source deleted after the stat → {ok:false, reason naming it}, dir removed",
  withTemp(async (base) => {
    const a = join(base, "a.md");
    const gone = join(base, "gone.md");
    writeFileSync(a, "a");
    const r = await createLaunchDir(join(base, "agent"), NONCE, [a, gone]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.includes(gone), r.reason);
    assert.equal(existsSync(join(base, "agent", "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "createLaunchDir: a source that became a directory after the stat → {ok:false}, dir removed",
  withTemp(async (base) => {
    const d = join(base, "d");
    mkdirSync(d);
    const r = await createLaunchDir(join(base, "agent"), NONCE, [d]);
    assert.equal(r.ok, false);
    assert.equal(existsSync(join(base, "agent", "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "createLaunchDir: a write failure (read-only parent) → {ok:false, reason}, no dir left",
  { skip: isRoot ? "root writes into read-only dirs" : false },
  withTemp(async (base) => {
    const agent = join(base, "agent");
    mkdirSync(join(agent, "pi-sdlc", "launch"), { recursive: true });
    chmodSync(join(agent, "pi-sdlc", "launch"), 0o555);
    const f = join(base, "h.md");
    writeFileSync(f, "abc");
    const r = await createLaunchDir(agent, NONCE, [f]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.length > 0);
    assert.equal(existsSync(join(agent, "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "createLaunchDir: a write failure (a file where pi-sdlc/ should be) → {ok:false, reason}",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    mkdirSync(agent);
    writeFileSync(join(agent, "pi-sdlc"), "not a dir");
    const r = await createLaunchDir(agent, NONCE, []);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.length > 0);
    assert.equal(readFileSync(join(agent, "pi-sdlc"), "utf8"), "not a dir");
  }),
);

test(
  "createLaunchDir: an existing launch dir of the same nonce → {ok:false} and that dir is left alone",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const dir = join(agent, "pi-sdlc", "launch", NONCE);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "call.json"), "{}");
    const r = await createLaunchDir(agent, NONCE, []);
    assert.equal(r.ok, false);
    assert.equal(readFileSync(join(dir, "call.json"), "utf8"), "{}");
  }),
);

test(
  "createLaunchDir: two launches with different nonces share the launch root",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const other = "11111111-2222-4333-8444-555555555555";
    assert.equal((await createLaunchDir(agent, NONCE, [])).ok, true);
    assert.equal((await createLaunchDir(agent, other, [])).ok, true);
    assert.deepEqual(readdirSync(join(agent, "pi-sdlc", "launch")).sort(), [NONCE, other].sort());
  }),
);

// ---------- M2.3a review ----------

test(
  "F1: a FIFO never blocks: contextFacts says not regular, createLaunchDir fails fast and removes the dir",
  { skip: hasMkfifo ? false : "no mkfifo", timeout: 5000 },
  withTemp(async (base) => {
    const fifo = join(base, "pipe.md");
    mkfifo(fifo);
    assert.deepEqual(await contextFacts([fifo], base), [{ arg: fifo, exists: true, regular: false, readable: false, bytes: 0 }]);
    const agent = join(base, "agent");
    const r = await createLaunchDir(agent, NONCE, [fifo]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.includes(fifo), r.reason);
    assert.equal(existsSync(join(agent, "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "F1: a device (/dev/null) is not copied as an empty snapshot",
  { skip: existsSync("/dev/null") ? false : "no /dev/null" },
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const r = await createLaunchDir(agent, NONCE, ["/dev/null"]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.includes("/dev/null") && r.reason.includes("not a regular file"), r.reason);
    assert.equal(existsSync(join(agent, "pi-sdlc", "launch", NONCE)), false);
  }),
);

test(
  "F2: a real write failure (ENAMETOOLONG: deep agent dir + long basename) after context/ exists → {ok:false}, dir removed",
  withTemp(async (base) => {
    // the agent dir near PATH_MAX (4096): context/ still fits, context/1-<250 chars> does not
    let agent = join(base, "agent");
    while (agent.length < 3840) agent = join(agent, "d".repeat(Math.min(200, 3840 - agent.length)));
    mkdirSync(agent, { recursive: true });
    const src = join(base, `${"n".repeat(250)}.md`);
    writeFileSync(src, "abc");
    const dir = launchDirPath(agent, NONCE);
    assert.ok(join(dir, "context").length < 4096 && join(dir, "context", snapshotName(1, src)).length > 4096);
    const r = await createLaunchDir(agent, NONCE, [src]);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.startsWith("cannot write "), r.reason);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(readdirSync(join(agent, "pi-sdlc", "launch")), []);
  }),
);

test(
  "F3: the launch dir and context/ are 0700, every snapshot 0600 (also from a 0644 source)",
  withTemp(async (base) => {
    const f = join(base, "h.md");
    writeFileSync(f, "abc", { mode: 0o644 });
    const r = await createLaunchDir(join(base, "agent"), NONCE, [f]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(statSync(r.dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(r.dir, "context")).mode & 0o777, 0o700);
    assert.equal(statSync(r.startContext[0].path).mode & 0o777, 0o600);
  }),
);

test(
  "M6.28b: the parent launch/ is created 0700; an existing one loses its group and other bits (G2 trusts call.json only under it)",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const parent = join(agent, "pi-sdlc", "launch");
    assert.equal((await createLaunchDir(agent, NONCE, [])).ok, true);
    assert.equal(statSync(parent).mode & 0o777, 0o700);
    for (const [before, after] of [[0o755, 0o700], [0o750, 0o700], [0o705, 0o700], [0o777, 0o700], [0o700, 0o700]] as const) {
      rmSync(parent, { recursive: true });
      mkdirSync(parent);
      chmodSync(parent, before);
      assert.equal((await createLaunchDir(agent, NONCE, [])).ok, true);
      assert.equal(statSync(parent).mode & 0o777, after, before.toString(8));
      assert.equal(statSync(join(parent, NONCE)).mode & 0o777, 0o700);
    }
  }),
);

test(
  "M6.28b: the missing ancestors of launch/ are created 0700 too (<agentDir>/pi-sdlc)",
  withTemp(async (base) => {
    const agent = join(base, "deep", "agent");
    assert.equal((await createLaunchDir(agent, NONCE, [])).ok, true);
    assert.equal(statSync(join(agent, "pi-sdlc")).mode & 0o777, 0o700);
    assert.equal(statSync(join(agent, "pi-sdlc", "launch")).mode & 0o777, 0o700);
  }),
);

test(
  "M6.28b: a symbolic link as the parent launch/ → {ok:false}, nothing created behind it, its target's mode unchanged",
  withTemp(async (base) => {
    const agent = join(base, "agent");
    const target = join(base, "elsewhere");
    mkdirSync(target);
    chmodSync(target, 0o755);
    mkdirSync(join(agent, "pi-sdlc"), { recursive: true });
    symlinkSync(target, join(agent, "pi-sdlc", "launch"));
    const r = await createLaunchDir(agent, NONCE, []);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.reason, /symbolic link/);
    assert.deepEqual(readdirSync(target), []);
    assert.equal(statSync(target).mode & 0o777, 0o755);
  }),
);

test(
  "F4: a denied parent and a symlink loop are reported with their cause, not as missing without one",
  { skip: isRoot ? "root passes every permission" : false },
  withTemp(async (base) => {
    const locked = join(base, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "a.md"), "abc");
    symlinkSync(join(base, "loop-b"), join(base, "loop-a"));
    symlinkSync(join(base, "loop-a"), join(base, "loop-b"));
    chmodSync(locked, 0o000);
    try {
      const facts = await contextFacts(["locked/a.md", "loop-a", "gone.md"], base);
      assert.deepEqual(facts, [
        { arg: "locked/a.md", exists: false, regular: false, readable: false, bytes: 0, error: "EACCES" },
        { arg: "loop-a", exists: false, regular: false, readable: false, bytes: 0, error: "ELOOP" },
        { arg: "gone.md", exists: false, regular: false, readable: false, bytes: 0 },
      ]);
    } finally {
      chmodSync(locked, 0o755);
    }
  }),
);

test(
  "F6: a failed cleanup is named in the reason",
  withTemp(async (base) => {
    const d = join(base, "d");
    mkdirSync(d);
    const agent = join(base, "agent");
    const rm = mock.method(fsp, "rm", async () => {
      throw new Error("EBUSY: resource busy");
    });
    syncBuiltinESMExports();
    let r;
    try {
      r = await createLaunchDir(agent, NONCE, [d]);
    } finally {
      rm.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.ok(r.reason.startsWith(`cannot copy context file ${d}`), r.reason);
    assert.ok(r.reason.includes(`(could not remove ${launchDirPath(agent, NONCE)}: EBUSY`), r.reason);
  }),
);

test("F6: resolveContextPath normalizes an absolute path and joins a relative one", () => {
  assert.equal(resolveContextPath("/w", "/a/../b/./c.md"), "/b/c.md");
  assert.equal(resolveContextPath("/w/x", "../y.md"), "/w/y.md");
});

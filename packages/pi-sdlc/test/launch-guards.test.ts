// M2.3: the launch store (pending calls, G2's consume) and the tool_call guards G1 and G3 (spec §7, §8,
// AC12). The store runs on an injected writeFile; one case writes into a real launch dir (M2.3a).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat as lstatP, open as openP, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import { LAUNCH_REASON, LAUNCH_REASON_PENDING, makeToolCallGuard, RESPOND_REASON, RETRY_REASON } from "../src/adapter/guards.ts";
import { createLaunchDir } from "../src/adapter/launch-dir.ts";
import { writeCallFile } from "../src/adapter/launch-record.ts";
import type { RecordFs } from "../src/adapter/launch-record.ts";
import { buildLaunchCall, LAUNCH_SCRIPT } from "../src/core/launch.ts";
import type { LaunchCall } from "../src/core/launch.ts";

const NONCE = "0b4f3c1e-2a6d-4e8f-9b10-3c5d7e9f1a2b";
const NONCE2 = "11111111-2222-4333-8444-555555555555";
const AGENT = "/agent";

function call(over: { nonce?: string; tierFloor?: "low" | "standard" | "critical"; ctx?: { path: string; bytes: number }[] } = {}): LaunchCall {
  const nonce = over.nonce ?? NONCE;
  return buildLaunchCall({
    task: "Add a --dry-run flag",
    seed: "a1b2c3d4",
    nonce,
    startContext: over.ctx ?? [
      { path: `${AGENT}/pi-sdlc/launch/${nonce}/context/1-h.md`, bytes: 120 },
      { path: `${AGENT}/pi-sdlc/launch/${nonce}/context/2-notes.md`, bytes: 7 },
    ],
    ...(over.tierFloor === undefined ? {} : { tierFloor: over.tierFloor }),
  });
}

interface Write {
  path: string;
  data: string;
}
function fakeFs(fail: (path: string, n: number) => boolean = () => false) {
  const writes: Write[] = [];
  let n = 0;
  return {
    writes,
    writeFile: async (path: string, data: string): Promise<void> => {
      n++;
      if (fail(path, n)) throw new Error("ENOSPC: no space left on device");
      writes.push({ path, data });
    },
  };
}

const clone = <T>(v: T): T => structuredClone(v);
const callJson = (dir: string, nonce: string): string => `${dir}/pi-sdlc/launch/${nonce}/call.json`;

// ---------- the launch store: record ----------

test("agentDir: the store's own, the one source of every launch dir (the command and the workflow read it, M2.9)", () => {
  assert.equal(createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile }).agentDir, AGENT);
});

test("record: writes {call, runId: null} to <agentDir>/pi-sdlc/launch/<nonce>/call.json and keeps the call pending", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const c = call();
  const r = await store.record(c);
  assert.deepEqual(r, { ok: true, path: callJson(AGENT, NONCE) });
  assert.equal(fs.writes.length, 1);
  assert.equal(fs.writes[0].path, callJson(AGENT, NONCE));
  assert.deepEqual(JSON.parse(fs.writes[0].data), { call: c, runId: null, version: "1.0.0" });
  assert.deepEqual(store.pending(NONCE), c);
  assert.equal(store.pending(NONCE2), undefined);
});

test("record: the memory copy is independent of the caller's object", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const c = call();
  const before = clone(c);
  await store.record(c);
  (c.args as { task: string }).task = "changed";
  c.args.startContext[0].bytes = 999;
  assert.deepEqual(store.pending(NONCE), before);
});

test("record: a write failure → {ok: false, reason}, nothing pending, consume → unknown", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs(() => true).writeFile });
  const c = call();
  const r = await store.record(c);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.reason, /ENOSPC/);
  assert.ok(r.reason.includes(callJson(AGENT, NONCE)), r.reason);
  assert.equal(store.pending(NONCE), undefined);
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "unknown");
});

test("record: a call that is not a strict JSON value (an undefined key) is a programming error", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const c = call();
  const bad = { ...c, args: { ...c.args, tierFloor: undefined } } as unknown as LaunchCall;
  await assert.rejects(store.record(bad), RangeError);
  assert.equal(fs.writes.length, 0);
  assert.equal(store.pending(NONCE), undefined);
});

test("record: an unsafe nonce and a second record of the same nonce are programming errors", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  await assert.rejects(store.record(call({ nonce: "../x" })), RangeError);
  await store.record(call());
  await assert.rejects(store.record(call()), RangeError);
});

// ---------- the launch store: consume (G2) ----------

// ---------- the launch store: discard (M2.7 review H2) ----------

test("discard: drops a pending, unbound nonce from memory only (no write); pending and consume no longer know it", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  await store.record(call());
  await store.record(call({ nonce: NONCE2 }));
  assert.equal(store.discard(NONCE), true);
  assert.equal(fs.writes.length, 2);
  assert.equal(store.pending(NONCE), undefined);
  assert.equal((await store.consume(clone(call().args), "run-1")).status, "unknown");
  assert.deepEqual(store.pending(NONCE2), call({ nonce: NONCE2 }), "another nonce is untouched");
  assert.equal(store.discard(NONCE), false, "a second discard is a no-op");
});

test("discard: an unknown nonce, a bound nonce and a nonce still being recorded → false, nothing changes", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  assert.equal(store.discard(NONCE), false);
  await store.record(call());
  assert.deepEqual(await store.consume(clone(call().args), "run-1"), { status: "ok", version: "1.0.0", resumed: false });
  assert.equal(store.discard(NONCE), false);
  assert.deepEqual(await store.consume(clone(call().args), "run-1"), { status: "ok", version: "1.0.0", resumed: true }, "still bound to run-1");
  assert.deepEqual(await store.consume(clone(call().args), "run-2"), { status: "reused" });

  let release!: () => void;
  const slow = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: () => new Promise<void>((r) => (release = r)) });
  const recording = slow.record(call({ nonce: NONCE2 }));
  assert.equal(slow.discard(NONCE2), false);
  release();
  assert.equal((await recording).ok, true);
  assert.deepEqual(slow.pending(NONCE2), call({ nonce: NONCE2 }));
});

test("consume: unknown for an unrecorded nonce, a non-object input or a nonce that is not a string", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  await store.record(call());
  assert.equal((await store.consume(clone(call({ nonce: NONCE2 }).args), "run-1")).status, "unknown");
  for (const input of [null, undefined, "x", 42, [], [call().args]]) {
    assert.equal((await store.consume(input, "run-1")).status, "unknown", JSON.stringify(input));
  }
  assert.equal((await store.consume({ ...clone(call().args), nonce: 7 }, "run-1")).status, "unknown");
  assert.equal((await store.consume({ ...clone(call().args), nonce: "constructor" }, "run-1")).status, "unknown");
});

test("consume: ok binds the nonce to the runId in memory and in call.json; the call is no longer pending", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const c = call();
  await store.record(c);
  const r = await store.consume(clone(c.args), "run-1");
  assert.deepEqual(r, { status: "ok", version: "1.0.0", resumed: false });
  assert.equal(fs.writes.length, 2);
  assert.equal(fs.writes[1].path, callJson(AGENT, NONCE));
  assert.deepEqual(JSON.parse(fs.writes[1].data), { call: c, runId: "run-1", version: "1.0.0" });
  assert.equal(store.pending(NONCE), undefined);
});

test("consume: the same runId again (pause/resume) is ok without a new write; another runId is reused", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const c = call();
  await store.record(c);
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
  assert.equal(fs.writes.length, 2);
  assert.equal((await store.consume(clone(c.args), "run-2")).status, "reused"); // a workflow_retry child
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok"); // the binding stays
  assert.equal(fs.writes.length, 2);
});

test("consume: key order does not matter", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const c = call({ tierFloor: "standard" });
  await store.record(c);
  const a = c.args;
  const reordered = {
    startContext: a.startContext.map((s) => ({ bytes: s.bytes, path: s.path })),
    nonce: a.nonce,
    seed: a.seed,
    tierFloor: a.tierFloor,
    slug: a.slug,
    task: a.task,
  };
  assert.equal((await store.consume(reordered, "run-1")).status, "ok");
});

test("consume: any difference is altered, startContext included, and an altered input binds nothing", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const c = call();
  await store.record(c);
  const a = (): Record<string, unknown> & typeof c.args => clone(c.args) as Record<string, unknown> & typeof c.args;
  const variants: [string, unknown][] = [
    ["task", { ...a(), task: "Delete the repo" }],
    ["slug", { ...a(), slug: "other" }],
    ["seed", { ...a(), seed: "00000000" }],
    ["tierFloor added", { ...a(), tierFloor: "low" }],
    ["undefined key", { ...a(), tierFloor: undefined }],
    ["extra key", { ...a(), extra: 1 }],
    ["missing key", (({ seed: _s, ...rest }) => rest)(a())],
    ["startContext bytes", { ...a(), startContext: [{ ...c.args.startContext[0], bytes: 121 }, c.args.startContext[1]] }],
    ["startContext path", { ...a(), startContext: [{ ...c.args.startContext[0], path: "/etc/passwd" }, c.args.startContext[1]] }],
    ["startContext order", { ...a(), startContext: [c.args.startContext[1], c.args.startContext[0]] }],
    ["startContext dropped item", { ...a(), startContext: [c.args.startContext[0]] }],
    ["startContext extra item", { ...a(), startContext: [...c.args.startContext, { path: "/x", bytes: 1 }] }],
    ["startContext empty", { ...a(), startContext: [] }],
    ["startContext item extra key", { ...a(), startContext: [{ ...c.args.startContext[0], note: "x" }, c.args.startContext[1]] }],
    ["startContext bytes as string", { ...a(), startContext: [{ ...c.args.startContext[0], bytes: "120" }, c.args.startContext[1]] }],
  ];
  for (const [label, input] of variants) {
    assert.equal((await store.consume(input, "run-x")).status, "altered", label);
  }
  assert.deepEqual(store.pending(NONCE), c, "still pending");
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
});

test("consume: a failed bind write fails the launch closed (unpersisted, its reason); the nonce stays bound in memory, dead", async () => {
  const fs = fakeFs((_p, n) => n === 2);
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const c = call();
  await store.record(c);
  const r = await store.consume(clone(c.args), "run-1");
  assert.equal(r.status, "unpersisted");
  assert.match(r.reason ?? "", /ENOSPC/);
  assert.ok((r.reason ?? "").includes(`launch/${NONCE}/call.json`) && !(r.reason ?? "").includes(AGENT), r.reason); // relative, no absolute path (M6.28b N4)
  assert.equal("warning" in r, false, "no warning: a binding that is not on disk is no ok");
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "unpersisted", "the same run again: still refused, no second write");
  assert.equal(fs.writes.length, 1);
  assert.equal((await store.consume(clone(c.args), "run-2")).status, "reused");
  assert.equal(store.pending(NONCE), undefined);
  assert.equal(store.discard(NONCE), false);
});

test("consume: a second consume of the same run while the bind write runs waits for it: one write, both ok (or both refused)", async () => {
  for (const fails of [false, true]) {
    let release!: () => void;
    let writes = 0;
    const store = createLaunchStore({
      version: "1.0.0",
      agentDir: AGENT,
      writeFile: (_p, _d) => (++writes === 1 ? Promise.resolve() : new Promise<void>((ok, no) => (release = () => (fails ? no(new Error("EIO")) : ok())))),
    });
    const c = call();
    await store.record(c);
    const first = store.consume(clone(c.args), "run-1");
    const second = store.consume(clone(c.args), "run-1");
    await new Promise((r) => setImmediate(r));
    release();
    const want = fails ? "unpersisted" : "ok";
    assert.deepEqual([(await first).status, (await second).status], [want, want]);
    assert.equal(writes, 2, "record + one bind write");
  }
});

test("consume: two concurrent consumes of one nonce with different runIds bind only the first", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const c = call();
  await store.record(c);
  const [r1, r2] = await Promise.all([store.consume(clone(c.args), "run-1"), store.consume(clone(c.args), "run-2")]);
  assert.deepEqual([r1.status, r2.status], ["ok", "reused"]);
});

test("record: two concurrent records of one nonce → one RangeError before any second write; memory = file (M2.3 review F3)", async () => {
  const fs = fakeFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  const a = call();
  const b = { ...call(), args: { ...call().args, task: "another task" } };
  const rs = await Promise.allSettled([store.record(a), store.record(b)]);
  assert.deepEqual(rs.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.ok(rs[1].status === "rejected" && rs[1].reason instanceof RangeError);
  assert.equal(fs.writes.length, 1);
  assert.deepEqual(store.pending(NONCE), JSON.parse(fs.writes[0].data).call);
  assert.deepEqual(store.pending(NONCE), a);
});

test("record: a failed write releases the nonce, so the same call can be recorded again", async () => {
  let failing = true;
  const fs = fakeFs(() => failing);
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fs.writeFile });
  assert.equal((await store.record(call())).ok, false);
  failing = false;
  assert.equal((await store.record(call())).ok, true);
  assert.deepEqual(store.pending(NONCE), call());
});

test("record and consume on a real launch dir (M2.3a): call.json sits next to context/, memory equals the file", async () => {
  const base = mkdtempSync(join(tmpdir(), "sdlc-launch-store-"));
  try {
    const agent = join(base, "agent");
    const dir = await createLaunchDir(agent, NONCE, []);
    assert.equal(dir.ok, true);
    if (!dir.ok) return;
    const store = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: (p, d) => writeFile(p, d) });
    const c = call({ ctx: [] });
    const r = await store.record(c);
    assert.deepEqual(r, { ok: true, path: join(dir.dir, "call.json") });
    const onDisk = JSON.parse(readFileSync(join(dir.dir, "call.json"), "utf8")) as { call: unknown; runId: unknown };
    assert.deepEqual(onDisk, { call: c, runId: null, version: "1.0.0" });
    assert.deepEqual(store.pending(NONCE), onDisk.call);
    assert.equal((await store.consume(clone(onDisk.call as LaunchCall).args, "run-7")).status, "ok");
    assert.deepEqual(JSON.parse(readFileSync(join(dir.dir, "call.json"), "utf8")), { call: c, runId: "run-7", version: "1.0.0" });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("record without its launch dir (the write fails on a real fs) → {ok: false}", async () => {
  const base = mkdtempSync(join(tmpdir(), "sdlc-launch-store-"));
  try {
    const store = createLaunchStore({ version: "1.0.0", agentDir: join(base, "agent"), writeFile: (p, d) => writeFile(p, d) });
    const r = await store.record(call({ ctx: [] }));
    assert.equal(r.ok, false);
    assert.equal(store.pending(NONCE), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- the launch store: a cold resume (M6.28b, spec §7 G2) ----------

/** A launch on a real file system: its dir, a first store (the process that launched) with the production writer. */
async function launched(base: string) {
  const agent = join(base, "agent");
  const made = await createLaunchDir(agent, NONCE, []);
  assert.equal(made.ok, true);
  const c = call({ ctx: [] });
  const first = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: writeCallFile });
  assert.equal((await first.record(c)).ok, true);
  const file = join(agent, "pi-sdlc", "launch", NONCE, "call.json");
  return { agent, c, first, file };
}
const withBase = (fn: (base: string) => Promise<void>) => async () => {
  const base = mkdtempSync(join(tmpdir(), "sdlc-launch-cold-"));
  try {
    await fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};
/** A store's G2 file-system calls, counted (the real ones). */
function countingFs() {
  const calls: string[] = [];
  const fs: RecordFs = {
    lstat: (p) => (calls.push(`lstat ${p}`), lstatP(p)),
    open: (p, f) => (calls.push(`open ${p}`), openP(p, f)),
  };
  return { fs, calls };
}

test("cold resume: the first consume writes the binding into call.json, mode 0600", withBase(async (base) => {
  const { c, first, file } = await launched(base);
  assert.deepEqual(await first.consume(clone(c.args), "run-1"), { status: "ok", version: "1.0.0", resumed: false });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { call: c, runId: "run-1", version: "1.0.0" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
}));

test("cold resume: a fresh store on the same agentDir passes the bound run (call.json), caches it as bound, reads the disk once", withBase(async (base) => {
  const { agent, c, first } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  const spy = countingFs();
  const fresh = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => assert.fail("a cold pass writes nothing"), fs: spy.fs });
  assert.deepEqual(await fresh.consume(clone(c.args), "run-1"), { status: "ok", version: "1.0.0", resumed: true });
  const reads = spy.calls.length;
  assert.ok(reads > 0);
  assert.equal(fresh.pending(NONCE), undefined, "bound, never pending: G1 never rewrites a call to it");
  assert.equal(fresh.discard(NONCE), false);
  await assert.rejects(fresh.record(c), RangeError, "the nonce is known now");
  assert.deepEqual(await fresh.consume(clone(c.args), "run-1"), { status: "ok", version: "1.0.0", resumed: true }, "pause/resume again");
  assert.equal((await fresh.consume(clone(c.args), "run-2")).status, "reused", "a workflow_retry child");
  assert.equal((await fresh.consume({ ...clone(c.args), task: "x" }, "run-1")).status, "altered");
  assert.equal(spy.calls.length, reads, "memory from now on");
}));

test("cold resume of a run that another version began: ok with that version, again and again; the record is not touched", withBase(async (base) => {
  const { agent, c, first, file } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  const begun = readFileSync(file, "utf8");
  const older = `${JSON.stringify({ call: c, runId: "run-1" }, null, 2)}\n`;
  for (const [record, version] of [[begun, "1.0.0"], [older, null]] as const) { // 0.4 wrote no version
    writeFileSync(file, record);
    const later = createLaunchStore({ version: "1.0.1", agentDir: agent, writeFile: async () => assert.fail("no write") });
    assert.deepEqual(await later.consume(clone(c.args), "run-1"), { status: "ok", version, resumed: true });
    assert.deepEqual(await later.consume(clone(c.args), "run-1"), { status: "ok", version, resumed: true }, "from memory");
    assert.equal(readFileSync(file, "utf8"), record);
  }
}));

test("cold resume of a record in another shape: foreign, with its version, if another version wrote it; this build's own is refused; nothing is cached or written", withBase(async (base) => {
  const { agent, c, first, file } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  const store = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => assert.fail("no write") });
  const written = (version: string): void => writeFileSync(file, JSON.stringify({ call: c, runId: "run-1", version, extra: 1 }));
  for (const version of ["1.0.1", "0.9.9"]) {
    written(version);
    assert.deepEqual(await store.consume(clone(c.args), "run-1"), { status: "foreign", version });
  }
  written("1.0.0");
  const own = await store.consume(clone(c.args), "run-1");
  assert.equal(own.status, "unknown");
  assert.match(own.reason ?? "", /call\.json is not exactly/);
}));

test("cold resume: a fresh store refuses another runId (reused) and changed args (altered), and caches neither", withBase(async (base) => {
  const { agent, c, first } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  const fresh = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => assert.fail("no write") });
  assert.equal((await fresh.consume(clone(c.args), "run-2")).status, "reused");
  for (const input of [{ ...clone(c.args), task: "Delete the repo" }, { ...clone(c.args), extra: 1 }, { ...clone(c.args), startContext: [{ path: "/x", bytes: 1 }] }]) {
    assert.equal((await fresh.consume(input, "run-1")).status, "altered");
  }
  assert.equal(fresh.discard(NONCE), false);
  assert.equal((await fresh.consume(clone(c.args), "run-1")).status, "ok", "the refusals cached nothing");
}));

test("cold resume: an unbound record (the launch's process ended before G2) stays unknown: no nonce replay", withBase(async (base) => {
  const { agent, c, file } = await launched(base);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { call: c, runId: null, version: "1.0.0" });
  const fresh = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => assert.fail("never bound") });
  for (const runId of ["run-1", "run-2"]) {
    const r = await fresh.consume(clone(c.args), runId);
    assert.equal(r.status, "unknown");
    assert.match(r.reason ?? "", /not bound/);
  }
  assert.equal(fresh.pending(NONCE), undefined, "not pending either: G1 has nothing to rewrite");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { call: c, runId: null, version: "1.0.0" }, "the record is untouched");
}));

test("cold resume: a record that cannot be trusted is unknown with its reason (a 0644 call.json, a symlinked launch dir)", withBase(async (base) => {
  const { agent, c, first, file } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  chmodSync(file, 0o644);
  const r = await createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => {} }).consume(clone(c.args), "run-1");
  assert.equal(r.status, "unknown");
  assert.match(r.reason ?? "", /mode/);
  chmodSync(file, 0o600);
  const dir = join(agent, "pi-sdlc", "launch", NONCE);
  renameSync(dir, join(base, "moved"));
  symlinkSync(join(base, "moved"), dir);
  const s = await createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => {} }).consume(clone(c.args), "run-1");
  assert.equal(s.status, "unknown");
  assert.match(s.reason ?? "", /symbolic link/);
}));

test("cold resume: a foreign owner (injected uid) is unknown", withBase(async (base) => {
  const { agent, c, first } = await launched(base);
  assert.equal((await first.consume(clone(c.args), "run-1")).status, "ok");
  const r = await createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: async () => {}, uid: (process.getuid?.() ?? 0) + 1 }).consume(clone(c.args), "run-1");
  assert.equal(r.status, "unknown");
  assert.match(r.reason ?? "", /owned by/);
}));

test("cold resume: a nonce that is no path segment is unknown before any file-system call", async () => {
  const spy = countingFs();
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: async () => {}, fs: spy.fs });
  for (const nonce of ["../launch/x", "a/b", "..", "", "x".repeat(65)]) {
    assert.equal((await store.consume({ ...clone(call().args), nonce }, "run-1")).status, "unknown", nonce);
  }
  assert.deepEqual(spy.calls, []);
});

test("cold resume: a record that a store of the same process is writing is judged from memory (record wins the race)", withBase(async (base) => {
  const agent = join(base, "agent");
  assert.equal((await createLaunchDir(agent, NONCE, [])).ok, true);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slowFs: RecordFs = { lstat: async (p) => (await gate, lstatP(p)), open: (p, f) => openP(p, f) };
  const store = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: writeCallFile, fs: slowFs });
  const c = call({ ctx: [] });
  const judged = store.consume(clone(c.args), "run-1"); // a miss: the disk read waits
  assert.equal((await store.record(c)).ok, true); // the call is recorded meanwhile (unbound on disk)
  release();
  assert.equal((await judged).status, "ok", "the in-memory pending call is bound, not the stale disk read");
  assert.deepEqual(JSON.parse(readFileSync(join(agent, "pi-sdlc", "launch", NONCE, "call.json"), "utf8")), { call: c, runId: "run-1", version: "1.0.0" });
}));

// ---------- G1 ----------

async function setup() {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const runs = new Set<string>();
  const guard = makeToolCallGuard({ store, runs });
  const c = call();
  await store.record(c);
  return { store, runs, guard, c };
}

test("G1: a workflow call with a pending nonce gets the same event.input object rewritten to the recorded call", async () => {
  const { guard, c } = await setup();
  const input: Record<string, unknown> = {
    name: "sdlc-hybrid",
    script: "return await sdlcHybrid(args)",
    args: { ...clone(c.args), task: "Something the model retyped", startContext: [] },
    budget: { hard: { tokens: 1 } }, // extra key: deleted
    concurrency: 16,
    // foreground missing: restored
  };
  const event = { toolName: "workflow", toolCallId: "t1", input };
  const verdict = await guard(event);
  assert.equal(verdict, undefined);
  assert.equal(event.input, input, "identity kept");
  assert.deepEqual(input, c);
  assert.equal(Object.prototype.hasOwnProperty.call(input, "budget"), false);
  assert.deepEqual(Object.keys(input).sort(), ["args", "concurrency", "foreground", "name", "script"]);
});

test("G1: the rewritten input is a copy — mutating it later leaves the record, and it passes consume", async () => {
  const { guard, store, c } = await setup();
  const input: Record<string, unknown> = { name: "x", script: "return 1", args: { nonce: NONCE } };
  await guard({ toolName: "workflow", input });
  const args = input.args as LaunchCall["args"];
  assert.equal((await store.consume(clone(args), "run-1")).status, "ok");
  args.startContext.push({ path: "/x", bytes: 1 });
  (args as { task: string }).task = "mutated";
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
});

test("G1: a workflow script naming sdlcHybrid without a pending nonce is blocked, its input untouched", async () => {
  const { guard, store, c } = await setup();
  const cases: Record<string, unknown>[] = [
    { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)", args: { task: "x" } }, // no nonce
    { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)" }, // no args
    { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)", args: "{\"nonce\":\"" + NONCE2 + "\"}" }, // args as a string, unknown nonce
    { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)", args: "{\"nonce\":" }, // args as a string, not JSON
    { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)", args: JSON.stringify(NONCE) }, // args as a string, JSON but no object
    { name: "mine", script: "const r = await sdlcHybrid({task: 'x'}); return r;", args: { nonce: NONCE2 } }, // unknown nonce
    { name: "mine", script: "return sdlcHybrid(args)", args: { nonce: 42 } },
  ];
  for (const input of cases) {
    const before = clone(input);
    const verdict = await guard({ toolName: "workflow", input });
    assert.ok(verdict && verdict.block === true, JSON.stringify(input));
    assert.equal(verdict.reason, LAUNCH_REASON_PENDING);
    assert.deepEqual(input, before);
  }
  // a consumed (bound) nonce is no longer pending: a second launch with it is blocked too
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
  const again = { name: "sdlc-hybrid", script: "return await sdlcHybrid(args)", args: clone(c.args) };
  const verdict = await guard({ toolName: "workflow", input: again });
  assert.ok(verdict && verdict.block === true);
});

test("G1: `args` sent as a JSON string (models stringify pew's untyped `args`) with a pending nonce is rewritten to the recorded call", async () => {
  const { guard, store, c } = await setup();
  const input: Record<string, unknown> = {
    name: "sdlc-hybrid",
    script: "return await sdlcHybrid(args)",
    args: JSON.stringify({ ...clone(c.args), task: "retyped" }),
    foreground: true,
    concurrency: 1,
  };
  const verdict = await guard({ toolName: "workflow", input });
  assert.equal(verdict, undefined);
  assert.deepEqual(input, c);
  assert.equal(typeof input.args, "object");
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
});

test("G1: every call named sdlc-hybrid without a pending nonce is blocked, obfuscated scripts and scriptPath included (M2.3 review F1)", async () => {
  const { guard, c } = await setup();
  const model = { foreground: false, concurrency: 16, budget: { hard: { tokens: 1 } }, parentRunId: "run-0" };
  const cases: Record<string, unknown>[] = [
    // nonce nested, a unicode escape in an identifier
    { name: "sdlc-hybrid", script: "return await sdlc\\u0048ybrid(args.a)", args: { a: clone(c.args) }, ...model },
    // nonce in a JSON string, a computed global
    { name: "sdlc-hybrid", script: "return await globalThis['sdlc'+'Hybrid'](JSON.parse(args.a))", args: { a: JSON.stringify(c.args) }, ...model },
    // args as an array, a computed `this`
    { name: "sdlc-hybrid", script: "return await this['sdlcHy'+'brid'](args[0])", args: [clone(c.args)], ...model },
    // pew trims the name
    { name: " sdlc-hybrid\n", script: "return 1", args: { a: clone(c.args) } },
    { name: "sdlc-hybrid", scriptPath: "./wf.js", args: { a: clone(c.args) } },
    { name: "sdlc-hybrid" },
  ];
  for (const input of cases) {
    if (typeof input.script === "string") assert.equal(input.script.includes("sdlcHybrid"), false, "the script test alone misses it");
    const before = clone(input);
    const verdict = await guard({ toolName: "workflow", input });
    assert.ok(verdict && verdict.block === true, JSON.stringify(input));
    assert.equal(verdict.reason, LAUNCH_REASON_PENDING);
    assert.deepEqual(input, before);
  }
});

test("G1: under another name an obfuscated script stays untouched (best effort; G2's name check fails such a run)", async () => {
  const { guard, c } = await setup();
  const input = { name: "mine", script: "return await globalThis['sdlc'+'Hybrid'](args.a)", args: { a: clone(c.args) } };
  const before = clone(input);
  assert.equal(await guard({ toolName: "workflow", input }), undefined);
  assert.deepEqual(input, before);
});

test("G1: the rewrite also deletes symbol keys (Reflect.deleteProperty)", async () => {
  const { guard, c } = await setup();
  const sym = Symbol("extra");
  const input: Record<string | symbol, unknown> = { name: "sdlc-hybrid", args: { nonce: NONCE }, [sym]: 1 };
  assert.equal(await guard({ toolName: "workflow", input }), undefined);
  assert.deepEqual(Reflect.ownKeys(input).sort(), Object.keys(c).sort());
  assert.deepEqual(input, c);
});

test("G1: other workflow calls are untouched", async () => {
  const { guard } = await setup();
  const cases: unknown[] = [
    { name: "mine", script: "return 1", args: { nonce: NONCE2 } },
    { name: "mine", scriptPath: "./wf.js", args: { x: 1 } },
    { name: "mine", script: "return 1" },
    "not an object",
    null,
  ];
  for (const input of cases) {
    const before = clone(input);
    assert.equal(await guard({ toolName: "workflow", input }), undefined, JSON.stringify(input));
    assert.deepEqual(input, before);
  }
});

// ---------- G3 ----------

test("G3: workflow_respond is blocked iff its runId is an sdlc-hybrid run or its name starts with sdlc-; the reason names /workflow", async () => {
  const { guard, runs } = await setup();
  runs.add("run-sdlc");
  const blocked: Record<string, unknown>[] = [
    { runId: "run-sdlc", name: "anything", approved: true },
    { runId: "run-sdlc", proposalId: "p1", approved: true }, // a budget decision of an sdlc-hybrid run
    { runId: "run-other", name: "sdlc-approve-design", approved: true },
    { runId: "run-other", name: "sdlc-raise-critical", approved: false },
  ];
  for (const input of blocked) {
    const before = clone(input);
    const verdict = await guard({ toolName: "workflow_respond", input });
    assert.deepEqual(verdict, { block: true, reason: RESPOND_REASON }, JSON.stringify(input));
    assert.deepEqual(input, before);
  }
  assert.ok(RESPOND_REASON.includes("/workflow"));
  for (const input of [
    { runId: "run-other", name: "approve", approved: true },
    { runId: "run-other", name: "xsdlc-approve", approved: true },
    { runId: "run-other", proposalId: "p1", approved: true },
  ]) {
    const before = clone(input);
    assert.equal(await guard({ toolName: "workflow_respond", input }), undefined, JSON.stringify(input));
    assert.deepEqual(input, before);
  }
});

test("G3: workflow_retry is blocked iff its runId is an sdlc-hybrid run, with the relaunch reason", async () => {
  const { guard, runs } = await setup();
  runs.add("run-sdlc");
  assert.equal(RETRY_REASON, "sdlc-hybrid runs are relaunched with /sdlc-hybrid, not retried");
  assert.deepEqual(await guard({ toolName: "workflow_retry", input: { runId: "run-sdlc" } }), { block: true, reason: RETRY_REASON });
  assert.deepEqual(await guard({ toolName: "workflow_retry", input: { runId: "run-sdlc", expectedState: "failed", foreground: true } }), {
    block: true,
    reason: RETRY_REASON,
  });
  const other = { runId: "run-other", expectedState: "failed" };
  assert.equal(await guard({ toolName: "workflow_retry", input: other }), undefined);
  assert.deepEqual(other, { runId: "run-other", expectedState: "failed" });
});

test("G3: the run set is read live (a run added after the guard was made counts)", async () => {
  const { guard, runs } = await setup();
  assert.equal(await guard({ toolName: "workflow_retry", input: { runId: "late" } }), undefined);
  runs.add("late");
  assert.deepEqual(await guard({ toolName: "workflow_retry", input: { runId: "late" } }), { block: true, reason: RETRY_REASON });
  assert.deepEqual(await guard({ toolName: "workflow_respond", input: { runId: "late", name: "x", approved: true } }), {
    block: true,
    reason: RESPOND_REASON,
  });
});

test("other tools are untouched, also with sdlc-looking input", async () => {
  const { guard, runs, c } = await setup();
  runs.add("run-sdlc");
  const cases: [string, unknown][] = [
    ["bash", { command: "echo sdlcHybrid" }],
    ["read", { path: "/x" }],
    ["workflow_status", { runId: "run-sdlc" }],
    ["workflow_stop", { runId: "run-sdlc" }],
    ["workflow_resume", { runId: "run-sdlc" }],
    ["workflow_catalog", {}],
    ["my_tool", { name: "sdlc-approve-design", runId: "run-sdlc", args: clone(c.args), script: "sdlcHybrid" }],
  ];
  for (const [toolName, input] of cases) {
    const before = clone(input);
    assert.equal(await guard({ toolName, input }), undefined, toolName);
    assert.deepEqual(input, before, toolName);
  }
});

test("G1: the recorded concurrency replaces the model's", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const guard = makeToolCallGuard({ store, runs: new Set<string>() });
  const c = { ...call(), concurrency: 4 };
  assert.equal((await store.record(c)).ok, true);
  const input: Record<string, unknown> = { ...clone(c), concurrency: 16 };
  assert.equal(await guard({ toolName: "workflow", input }), undefined);
  assert.equal(input.concurrency, 4);
});

// ---------- the refusal text: pending or not ----------

test("the refusal of a launch without a pending call keeps the present text", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  const guard = makeToolCallGuard({ store, runs: new Set<string>() });
  assert.equal(store.hasPending(), false);
  assert.deepEqual(await guard({ toolName: "workflow", input: { name: "sdlc-hybrid", script: LAUNCH_SCRIPT } }), { block: true, reason: LAUNCH_REASON });
});

test("the refusal while a launch is pending says so and names the workflow call with the launch message's args", async () => {
  const { guard, store } = await setup();
  assert.equal(store.hasPending(), true);
  const verdict = await guard({ toolName: "workflow", input: { name: "sdlc-hybrid", script: LAUNCH_SCRIPT, args: { task: "x" } } });
  assert.deepEqual(verdict, { block: true, reason: LAUNCH_REASON_PENDING });
  assert.match(LAUNCH_REASON_PENDING, /pending/);
  assert.match(LAUNCH_REASON_PENDING, /workflow tool/);
  assert.match(LAUNCH_REASON_PENDING, /exactly the args that the launch message gave/);
  assert.equal(LAUNCH_REASON_PENDING.includes(NONCE), false, "no nonce in the text");
  assert.equal(LAUNCH_REASON_PENDING.includes("/sdlc-hybrid"), false, "it does not send the owner to type the command again");
});

test("the script form of the refusal gets the pending text too", async () => {
  const { guard } = await setup();
  assert.deepEqual(await guard({ toolName: "workflow", input: { name: "other", script: "return await sdlcHybrid(args)" } }), { block: true, reason: LAUNCH_REASON_PENDING });
});

test("the refusal reverts to the present text once the pending call is bound", async () => {
  const { guard, store, c } = await setup();
  assert.equal((await store.consume(clone(c.args), "run-1")).status, "ok");
  assert.equal(store.hasPending(), false);
  assert.deepEqual(await guard({ toolName: "workflow", input: { name: "sdlc-hybrid", script: LAUNCH_SCRIPT } }), { block: true, reason: LAUNCH_REASON });
});

test("hasPending: false after a discard, true for another pending nonce", async () => {
  const store = createLaunchStore({ version: "1.0.0", agentDir: AGENT, writeFile: fakeFs().writeFile });
  await store.record(call());
  await store.record(call({ nonce: NONCE2 }));
  assert.equal(store.discard(NONCE), true);
  assert.equal(store.hasPending(), true);
  assert.equal(store.discard(NONCE2), true);
  assert.equal(store.hasPending(), false);
});

// M2.7b: the launch of `/sdlc-hybrid` (spec §7 steps (0)–(4), §15): START_NOTICE, the seed and nonce,
// the launch dir with the starting context, the recorded call, then exactly one launch message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCommand } from "../src/adapter/command.ts";
import { contextFacts, createLaunchDir } from "../src/adapter/launch-dir.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import { LAUNCH_ENTRY, LAUNCH_INSTRUCTION, START_NOTICE, buildLaunchCall, buildLaunchMessage } from "../src/core/launch.ts";
import type { LaunchCall } from "../src/core/launch.ts";
import { NO_CHECKS_HINT } from "../src/core/repo-checks.ts";
import { HOME, NONCE, REPO, WORLD_VERSION, cleanRepo, makeWorld } from "./support/command-world.ts";
import type { WorldOptions } from "./support/command-world.ts";

/** What the owner reads in a repository without `.pi-sdlc/checks.json`. */
const STARTED = `${START_NOTICE}\n${NO_CHECKS_HINT}`;
const AGENT = `${HOME}/.pi/agent`;
const DIR = `${AGENT}/pi-sdlc/launch/${NONCE}`;

async function launch(text: string, o: WorldOptions = {}) {
  const w = makeWorld(o);
  await makeCommand(w.deps).handler(text, w.ctx);
  return w;
}

const sentCall = (message: unknown): LaunchCall => {
  const lines = String(message).split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], LAUNCH_INSTRUCTION);
  return JSON.parse(lines[1]) as LaunchCall;
};

test("success: START_NOTICE, the launch dir, the record, then exactly one launch message, in this order", async () => {
  const w = await launch(`--tier critical --context a.md --context "/abs/b c.md" -- fix the bug`);
  assert.deepEqual(w.log.events, ["notify:info", "launchDir", "record", "entry", "send"]);
  assert.deepEqual(w.log.notes, [{ message: STARTED, type: "info" }]);
  assert.deepEqual(w.log.random.sort(), ["bytes(4)", "uuid"]);
  assert.deepEqual(w.log.launchDirs, [{ agentDir: AGENT, nonce: NONCE, paths: [`${REPO}/a.md`, "/abs/b c.md"] }]);
  const call = buildLaunchCall({
    task: "fix the bug",
    tierFloor: "critical",
    seed: "deadbeef",
    nonce: NONCE,
    startContext: [
      { path: `${DIR}/context/1-a.md`, bytes: 10 },
      { path: `${DIR}/context/2-b c.md`, bytes: 20 },
    ],
    repo: REPO,
  }, 4);
  assert.deepEqual(w.log.records, [call]);
  assert.deepEqual(w.log.sent, [buildLaunchMessage(call)]);
  assert.deepEqual(sentCall(w.log.sent[0]).args.startContext.map((c) => c.path), [`${DIR}/context/1-a.md`, `${DIR}/context/2-b c.md`]);
});

test("the call's concurrency is the config's local + cloud, in the record and in the message; the config is read once", async () => {
  const worlds: [WorldOptions, number][] = [
    [{}, 4], // the fixture's 1 + 3
    [{ config: (c) => void Object.assign(c.workflows.hybrid, { concurrency: { local: 2, cloud: 5 } }) }, 7],
    // the limit of slices built at once is none of the agents'
    [{ config: (c) => void Object.assign(c.slices, { maxParallel: 1 }) }, 4],
  ];
  for (const [o, concurrency] of worlds) {
    const w = await launch("fix the bug", o);
    assert.deepEqual(w.log.records.map((c) => c.concurrency), [concurrency]);
    assert.deepEqual(w.log.sent.map((m) => sentCall(m).concurrency), [concurrency]);
    assert.equal(w.log.reads.length, 1);
  }
});

test("v0.2.1: a `--context ~/x` is copied from the home, not from `<cwd>/~/x` (the paths P12 stat'ed)", async () => {
  const w = await launch(`--context ~/notes.md --context "~/a b.md" fix the bug`, { home: "/h" });
  assert.deepEqual(w.log.notes, [{ message: STARTED, type: "info" }]);
  assert.deepEqual(w.log.launchDirs, [{ agentDir: "/h/.pi/agent", nonce: NONCE, paths: ["/h/notes.md", "/h/a b.md"] }]);
});

test("success without --tier and --context: no tierFloor key, startContext [], the agent dir the launch store's (one source, M2.9)", async () => {
  const w = await launch("fix the bug", { env: { PI_CODING_AGENT_DIR: "/elsewhere" }, agentDir: "/agent" });
  assert.deepEqual(w.log.launchDirs, [{ agentDir: "/agent", nonce: NONCE, paths: [] }]);
  const call = sentCall(w.log.sent[0]);
  assert.deepEqual(Object.keys(call.args), ["task", "slug", "seed", "nonce", "startContext", "repo"]);
  assert.deepEqual([call.args.startContext, call.args.repo], [[], REPO]);
  assert.deepEqual(w.log.records, [call]);
});

test("the seed is 8 lowercase hex chars of 4 random bytes (leading zeros kept); the nonce is the random UUID", async () => {
  const w = makeWorld();
  w.deps.random.bytes = (n: number) => Uint8Array.from([0x00, 0x0a, 0xf0, 0x7f, 0xff].slice(0, n));
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  const call = sentCall(w.log.sent[0]);
  assert.equal(call.args.seed, "000af07f");
  assert.equal(call.args.nonce, NONCE);
});

test("missing read tools: activated, one info line, then the launch proceeds", async () => {
  const w = await launch("fix the bug", { active: ["read", "bash", "workflow"] });
  assert.deepEqual(w.log.events, ["notify:info", "notify:info", "launchDir", "record", "entry", "send"]);
  assert.equal(w.log.notes[1].message, STARTED);
  assert.equal(w.log.sent.length, 1);
});

test("a launch dir failure → one error naming the reason; no record, no message", async () => {
  const w = await launch("--context a.md fix the bug", { launchDirFails: "cannot write /x/context/1-a.md: ENOSPC" });
  assert.deepEqual(w.log.events, ["notify:info", "launchDir", "notify:error"]);
  const err = w.log.notes[1].message;
  assert.ok(err.startsWith("sdlc-hybrid: ") && err.includes("ENOSPC"), err);
  assert.deepEqual(w.log.records, []);
  assert.deepEqual(w.log.sent, []);
});

test("a record failure → one error naming the reason; no message", async () => {
  const w = await launch("fix the bug", { recordFails: "cannot write /agent/call.json: EROFS" });
  assert.deepEqual(w.log.events, ["notify:info", "launchDir", "record", "removeLaunchDir", "notify:error"]);
  assert.ok(w.log.notes[1].message.startsWith("sdlc-hybrid: ") && w.log.notes[1].message.includes("EROFS"));
  assert.deepEqual(w.log.sent, []);
});

test("a throwing launch step → one error notification, no message (the handler does not throw)", async () => {
  const w = makeWorld();
  w.deps.launches.record = async () => {
    throw new RangeError("launch nonce x is recorded already");
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  const errors = w.log.notes.filter((n) => n.type === "error");
  assert.equal(errors.length, 1);
  assert.ok(errors[0].message.startsWith("sdlc-hybrid: ") && errors[0].message.includes("recorded already"));
  assert.deepEqual(w.log.sent, []);
});

test("on the real file system: the snapshots, call.json = the sent call, context in argument order", async () => {
  const base = mkdtempSync(join(tmpdir(), "sdlc-command-"));
  try {
    const repo = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(repo);
    mkdirSync(home);
    writeFileSync(join(repo, "a.md"), "alpha\n");
    writeFileSync(join(base, "b c.md"), "bravo!\n");
    const w = makeWorld({ cwd: repo, home, git: cleanRepo(repo) });
    const agentDir = join(home, ".pi", "agent");
    const store = createLaunchStore({ version: "1.0.0", agentDir, writeFile: (p, d) => writeFile(p, d, "utf8") });
    const deps = { ...w.deps, contextFacts, createLaunchDir, launches: store };
    await makeCommand(deps).handler(`--context a.md --context "${join(base, "b c.md")}" fix it`, w.ctx);
    assert.deepEqual(w.log.notes.filter((n) => n.type === "error"), []);
    const call = sentCall(w.log.sent[0]);
    const dir = join(agentDir, "pi-sdlc", "launch", NONCE);
    assert.deepEqual(call.args.startContext, [
      { path: join(dir, "context", "1-a.md"), bytes: 6 },
      { path: join(dir, "context", "2-b_c.md"), bytes: 7 },
    ]);
    assert.equal(readFileSync(join(dir, "context", "2-b_c.md"), "utf8"), "bravo!\n");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "call.json"), "utf8")), { call, runId: null, version: "1.0.0" });
    assert.deepEqual(store.pending(NONCE), call);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- M2.7 review: busy at the send (H2), the launch dir removed on a failure after (1b) (M1) ----------

test("H2: the session turned busy during the handler → one error, no message; the pending nonce discarded, the launch dir removed", async () => {
  const w = await launch("fix the bug", { idle: (n) => n < 2 }); // idle for the activation and P1, busy afterwards
  assert.deepEqual(w.log.events, ["notify:info", "launchDir", "record", "discard", "removeLaunchDir", "notify:error"]);
  assert.deepEqual(w.log.sent, []);
  assert.deepEqual(w.log.discarded, [NONCE]);
  assert.deepEqual(w.log.removed, [DIR]);
  const err = w.log.notes[1].message;
  assert.ok(err.startsWith("sdlc-hybrid: cannot start: ") && /busy/.test(err) && err.includes("/sdlc-hybrid"), err);
});

test("H2: no await between the last idle check and the send (a turn that starts on the next microtask cannot slip in)", async () => {
  const w = makeWorld();
  let step = 0;
  let checkedAt = -1;
  w.ctx.isIdle = () => {
    checkedAt = step;
    queueMicrotask(() => void step++); // any await after this check runs it before the code that follows
    return true;
  };
  const sameStep: boolean[] = [];
  const send = w.deps.pi.sendUserMessage;
  w.deps.pi.sendUserMessage = (content: unknown) => (sameStep.push(step === checkedAt), send(content));
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(sameStep, [true]);
  assert.deepEqual(w.log.notes.filter((n) => n.type === "error"), []);
});

test("M1: a record failure removes the launch dir this call created (the dir createLaunchDir returned); no discard", async () => {
  const w = makeWorld({ recordFails: "cannot write /agent/call.json: EROFS" });
  w.deps.createLaunchDir = async (_agentDir, nonce) => {
    w.log.events.push("launchDir");
    return { ok: true as const, dir: `/elsewhere/${nonce}`, startContext: [] };
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(w.log.events, ["notify:info", "launchDir", "record", "removeLaunchDir", "notify:error"]);
  assert.deepEqual(w.log.removed, [`/elsewhere/${NONCE}`]);
  assert.deepEqual(w.log.discarded, []);
  assert.match(w.log.notes[1].message, /EROFS/);
});

test("M1: a throwing record removes the launch dir; no discard (the nonce may be another call's)", async () => {
  const w = makeWorld();
  w.deps.launches.record = async () => {
    throw new RangeError("launch nonce x is recorded already");
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(w.log.removed, [DIR]);
  assert.deepEqual(w.log.discarded, []);
  assert.deepEqual(w.log.notes.filter((n) => n.type === "error").length, 1);
  assert.deepEqual(w.log.sent, []);
});

test("M1: a send that throws → the nonce discarded, the dir removed, one error", async () => {
  const w = makeWorld();
  w.deps.pi.sendUserMessage = () => {
    throw new Error("send exploded");
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(w.log.discarded, [NONCE]);
  assert.deepEqual(w.log.removed, [DIR]);
  const errors = w.log.notes.filter((n) => n.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /send exploded/);
});

test("M1: a launch dir failure removes nothing (EEXIST and partial dirs are createLaunchDir's own matter); success removes nothing", async () => {
  const failed = await launch("fix the bug", { launchDirFails: "EEXIST" });
  assert.deepEqual(failed.log.removed, []);
  const ok = await launch("fix the bug");
  assert.deepEqual(ok.log.removed, []);
  assert.deepEqual(ok.log.discarded, []);
});

test("M1: a failed removal is named in the one error, next to the reason", async () => {
  const w = await launch("fix the bug", { recordFails: "cannot write call.json: EROFS", removeFails: "EBUSY: rm failed" });
  const errors = w.log.notes.filter((n) => n.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /EROFS/);
  assert.match(errors[0].message, new RegExp(`${DIR}.*EBUSY: rm failed`));
});

test("M1 on the real file system: a record failure leaves no launch dir", async () => {
  const base = mkdtempSync(join(tmpdir(), "sdlc-command-"));
  try {
    const repo = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(repo);
    mkdirSync(home);
    writeFileSync(join(repo, "a.md"), "alpha\n");
    const w = makeWorld({ cwd: repo, home, git: cleanRepo(repo) });
    const agentDir = join(home, ".pi", "agent");
    const store = createLaunchStore({ version: "1.0.0", agentDir, writeFile: async () => { throw new Error("EROFS: read-only"); } });
    const deps = { ...w.deps, contextFacts, createLaunchDir, launches: store, removeLaunchDir: (p: string) => rm(p, { recursive: true, force: true }) };
    await makeCommand(deps).handler("--context a.md fix it", w.ctx);
    assert.match(w.log.notes.find((n) => n.type === "error")?.message ?? "", /EROFS/);
    assert.equal(existsSync(join(agentDir, "pi-sdlc", "launch", NONCE)), false);
    assert.ok(existsSync(join(agentDir, "pi-sdlc", "launch")), "only the nonce's own dir is removed");
    assert.equal(store.pending(NONCE), undefined);
    assert.deepEqual(w.log.sent, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- v0.2.2: the TUI-only launch line (spec §7 (4), AC6) ----------

test("v0.2.2: one launch entry, right before the message, with exactly {task, tierFloor, contextFiles, nonce}", async () => {
  const w = await launch(`--tier critical --context a.md --context "/abs/b c.md" -- fix the bug`);
  assert.deepEqual(w.log.entries, [
    { type: LAUNCH_ENTRY, data: { version: WORLD_VERSION, task: "fix the bug", tierFloor: "critical", contextFiles: 2, nonce: NONCE } },
  ]);
  assert.equal(LAUNCH_ENTRY, "sdlc-launch");
  assert.deepEqual(w.log.events.slice(-2), ["entry", "send"]);
});

test("v0.2.2: without --tier the entry has no tierFloor key; the message is byte for byte the launch message", async () => {
  const w = await launch("fix the bug");
  assert.deepEqual(w.log.entries, [{ type: LAUNCH_ENTRY, data: { version: WORLD_VERSION, task: "fix the bug", contextFiles: 0, nonce: NONCE } }]);
  assert.equal("tierFloor" in (w.log.entries[0].data as object), false);
  const call = buildLaunchCall({ task: "fix the bug", seed: "deadbeef", nonce: NONCE, startContext: [], repo: REPO }, 4);
  assert.deepEqual(w.log.sent, [buildLaunchMessage(call)]);
});

test("v0.2.2: no entry on any failure path (precheck, launch dir, record, busy at the send)", async () => {
  assert.deepEqual((await launch("")).log.entries, []); // P3
  assert.deepEqual((await launch("fix the bug", { idle: false })).log.entries, []); // P1
  assert.deepEqual((await launch("fix the bug", { launchDirFails: "EEXIST" })).log.entries, []);
  assert.deepEqual((await launch("fix the bug", { recordFails: "EROFS" })).log.entries, []);
  assert.deepEqual((await launch("fix the bug", { idle: (n) => n < 2 })).log.entries, []);
  const w = makeWorld();
  w.deps.launches.record = async () => {
    throw new Error("boom");
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(w.log.entries, []);
});

test("v0.2.2: a throwing appendEntry does not block the launch (no notification either); the message is sent", async () => {
  const w = makeWorld();
  w.deps.pi.appendEntry = () => {
    throw new Error("ui gone");
  };
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.equal(w.log.sent.length, 1);
  assert.deepEqual(w.log.notes, [{ message: STARTED, type: "info" }]);
  assert.deepEqual(w.log.discarded, []);
});

test("v0.2.2: H2 still holds with the entry: no await between the last idle check, the entry and the send", async () => {
  const w = makeWorld();
  let step = 0;
  let checkedAt = -1;
  w.ctx.isIdle = () => {
    checkedAt = step;
    queueMicrotask(() => void step++);
    return true;
  };
  const same: string[] = [];
  const append = w.deps.pi.appendEntry;
  const send = w.deps.pi.sendUserMessage;
  w.deps.pi.appendEntry = (t: string, d?: unknown) => (same.push(`entry:${step === checkedAt}`), append(t, d));
  w.deps.pi.sendUserMessage = (c: unknown) => (same.push(`send:${step === checkedAt}`), send(c));
  await makeCommand(w.deps).handler("fix the bug", w.ctx);
  assert.deepEqual(same, ["entry:true", "send:true"]);
});

// --- F4: the notice about the tier question's rate ---

const NOTICE = "tier question: asked in 3 of the last 10 runs that could ask (30 %, target at most 20 %). …";

test("F4 AC-13: after passed prechecks the tier notice is shown once, as a warning, and the launch goes on", async () => {
  const w = await launch("fix the bug", { tierNotice: NOTICE });
  assert.equal(w.log.tierNotices, 1);
  assert.deepEqual(w.log.notes, [{ message: STARTED, type: "info" }, { message: NOTICE, type: "warning" }]);
  assert.deepEqual(w.log.events, ["notify:info", "notify:warning", "launchDir", "record", "entry", "send"]);
});

test("F4 AC-13: no notice, no warning", async () => {
  const w = await launch("fix the bug");
  assert.equal(w.log.tierNotices, 1);
  assert.deepEqual(w.log.notes, [{ message: STARTED, type: "info" }]);
});

test("F4 AC-13: a refused launch reads and shows none", async () => {
  for (const [text, o] of [["", {}], ["fix the bug", { idle: false }], ["fix the bug", { git: {} }]] as [string, WorldOptions][]) {
    const w = await launch(text, { ...o, tierNotice: NOTICE });
    assert.equal(w.log.tierNotices, 0, JSON.stringify(o));
    assert.deepEqual(w.log.notes.map((n) => n.type), ["error"]);
  }
});

test("F4 AC-13: an audit that throws or rejects changes nothing about the launch", async () => {
  const plain = await launch("fix the bug");
  const throwing = [() => Promise.reject(new Error("EACCES")), (): Promise<string | null> => { throw new TypeError("a bug"); }];
  for (const tierNotice of throwing) {
    const w = await launch("fix the bug", { tierNotice });
    assert.deepEqual(w.log.events, plain.log.events);
    assert.deepEqual(w.log.notes, plain.log.notes);
    assert.deepEqual(w.log.sent, plain.log.sent);
  }
});

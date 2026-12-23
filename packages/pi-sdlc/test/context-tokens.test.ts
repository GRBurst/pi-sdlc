// T context-tokens (spec §5.3 "Persistence", rev 6.2 F1; §5.6 rotation; §13 adapter; plan M6.28 with the fake-ctx
// requirements (a)–(c) of rev 6.4; probes P4 and P6b of m6-probes.md). The rule under test, from the spec: before each guardian
// send the adapter deletes the in-memory entry under the send's token; the setup hook creates it (null) at setup and every real
// request's `message_end` updates it; after an `ok` send an entry present means a live send (its value is written to
// `<launch dir>/context-tokens.json` as `[runId, handle, k]` and returned), an entry absent means pew replayed the send from its
// journal (the record's value is returned). A replayed send without a record entry, or a record that cannot be written, is
// `{ok: false, code: "RESUME_STATE"}`. Variant F's plain agents are neither recorded nor read. The expected records and rotation
// events are literals written from the spec and the scripted token table, independent of the adapter's code.
// M6.28 review (R2–R4, R7, R8, L3, L5): the record write's hardening (a planted temp link, a long 0644 leftover), a record that is no
// regular file, two runs on one entries store, a failed send across a resume.
// M6.28b: the same crash through the registered function `sdlcHybrid.run` with a new launch store per process: G2 passes the
// resumed run from call.json, a retry (new runId) and an unbound launch fail before any agent.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { chmod, link, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContextTokenEntries, readRecorded, RECORD_FILE, requestContext, writeRecorded } from "../src/adapter/context-tokens.ts";
import type { ContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import type { Interpret } from "../src/adapter/interpreter.ts";
import { createLaunchDir, launchDirPath } from "../src/adapter/launch-dir.ts";
import { writeCallFile } from "../src/adapter/launch-record.ts";
import { createLaunchStore } from "../src/adapter/launch-store.ts";
import { makeBudgetMarks, makeTurnBudgetHook } from "../src/adapter/turn-budget.ts";
import { makeSdlcHybrid } from "../src/adapter/workflow.ts";
import { beginConsult, normalise, stepConsult } from "../src/core/consult.ts";
import type { ConsultState, ConsultStep } from "../src/core/consult.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { LAUNCH_NAME, LAUNCH_SCRIPT } from "../src/core/launch.ts";
import type { LaunchCall } from "../src/core/launch.ts";
import type { Machine } from "../src/core/machine.ts";
import { initialFacts, resultOf } from "../src/core/state.ts";
import type { Advance, RunFacts } from "../src/core/state.ts";
import type { Design, Effect, EffectResult, LedgerEvent, LedgerSource, Question, Ruling, RunInput, SdlcResult, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import { abortedEnd, handleId, pewDisk, pewProcess, requestEnd, sendEvents } from "./support/fake-pew.ts";
import type { ChildAnswer, ChildSend, PewDisk } from "./support/fake-pew.ts";
import { hasMkfifo, mkfifo } from "./support/fifo.ts";

const TIMEOUTS = { agentMs: 111_000, implementMs: 222_000 };
const readUsage = async () => ({ usage: null, usageError: "x" });
const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), "ctx-tokens-"));
const recordOf = async (dir: string): Promise<unknown> => JSON.parse(await readFile(join(dir, RECORD_FILE), "utf8"));
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
/** The temp file the record is written to before the rename (an implementation name: the tests plant files at it). */
const TEMP = ".context-tokens.json.tmp";

/** `p`'s result, or "pending" when it has not settled within `ms`: a read that blocks is a failed assertion, not a stuck run. */
async function settled<T>(p: Promise<T>, ms = 2_000): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<"pending">((resolve) => void (timer = setTimeout(() => resolve("pending"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
const prompt = async <T>(p: Promise<T>): Promise<T> => {
  const r = await settled(p);
  return r === "pending" ? assert.fail("still pending after 2 s: the call blocks") : r;
};
const rejected = async (p: Promise<unknown>): Promise<void> => {
  assert.equal(await prompt(p.then(() => "resolved", () => "rejected")), "rejected");
};
/** Opens a FIFO's write end without blocking, which frees a reader that blocks in its open (a failing test must not hang the run). */
const unblock = (fifo: string): Promise<void> => open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).then((f) => f.close(), () => undefined);

type AgentEffect = Extract<Effect, { kind: "agent" }>;
const GUARDIAN: AgentEffect = {
  kind: "agent", label: "guardian:-:1", step: "guardian", model: "sdlc-hybrid-guardian", prompt: "consult", schema: "ruling",
  worktree: null, session: "guardian-g1", retries: 0, guides: [],
};
const gen = (g: number): AgentEffect => ({ ...GUARDIAN, label: `guardian:-:${g}`, session: `guardian-g${g}` });
const VARIANT_F: AgentEffect = { ...GUARDIAN, session: null };
const RULED = { rulings: [] };

// ---- P4: which event is a request, and its context ----

describe("requestContext (P4): input + cacheRead + cacheWrite of an assistant message_end that is not aborted, usage > 0", () => {
  test("a real request: the three fields summed, output not counted", () => {
    assert.equal(requestContext(requestEnd(41_000)), 41_000);
    assert.equal(requestContext({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 7, output: 9, cacheRead: 100, cacheWrite: 30 } } }), 137);
    assert.equal(requestContext({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: { input: 12 } } }), 12, "an absent field counts 0");
  });
  test("no request: pew's aborted end, an aborted end with usage, zero usage, output only, a user message, no usage, another event", () => {
    for (const e of [
      abortedEnd,
      { type: "message_end", message: { role: "assistant", stopReason: "aborted", usage: { input: 5, cacheRead: 9_000, cacheWrite: 0 } } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 0, output: 800, cacheRead: 0, cacheWrite: 0 } } },
      { type: "message_end", message: { role: "user", usage: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0 } } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
      { type: "message_end" },
      { type: "turn_end", message: { role: "assistant", stopReason: "stop", usage: { input: 50, cacheRead: 0, cacheWrite: 0 } } },
      null,
      "message_end",
    ]) assert.equal(requestContext(e), undefined, JSON.stringify(e));
  });
  test("a field that is no finite count ≥ 0 makes it no request", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "40", null]) {
      const e = { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, cacheRead: bad, cacheWrite: 0 } } };
      assert.equal(requestContext(e), undefined, String(bad));
    }
  });
});

// ---- the in-memory entries ----

describe("the entries (one store per activate: the setup hook writes, the interpreter clears and takes)", () => {
  test("open → null; update sets an open entry only; take reads and deletes; clear deletes; open resets", () => {
    const e = makeContextTokenEntries();
    assert.equal(e.take("t"), undefined);
    e.update("t", 5);
    assert.equal(e.take("t"), undefined, "an update without a setup creates nothing (a late event of a finished send)");
    e.open("t");
    assert.deepEqual(e.take("t"), { tokens: null });
    assert.equal(e.take("t"), undefined, "take deletes");
    e.open("t");
    e.update("t", 40_000);
    e.update("t", 45_000);
    e.open("u");
    assert.deepEqual(e.take("t"), { tokens: 45_000 });
    e.open("t");
    e.update("t", 1);
    e.clear("t");
    assert.equal(e.take("t"), undefined);
    assert.deepEqual(e.take("u"), { tokens: null }, "tokens are independent");
    e.open("t");
    e.update("t", 3);
    e.open("t");
    assert.deepEqual(e.take("t"), { tokens: null }, "a new setup starts afresh");
  });
  test("the last request wins, not the largest: a context that shrinks inside a send (a fold: 50 062 → 25 431, P4) is the smaller one", () => {
    const e = makeContextTokenEntries();
    e.open("t");
    e.update("t", 50_062);
    e.update("t", 25_431);
    assert.deepEqual(e.take("t"), { tokens: 25_431 });
  });
  test("two stores share nothing (no module-level state)", () => {
    const a = makeContextTokenEntries();
    const b = makeContextTokenEntries();
    a.open("t");
    a.update("t", 9);
    assert.equal(b.take("t"), undefined);
    assert.deepEqual(a.take("t"), { tokens: 9 });
  });
});

// ---- the record file ----

describe("the record <launch dir>/context-tokens.json: {runId, entries: {<handle>: {<k>: number | null}}}", () => {
  test("written and read back by [runId, handle, k]; null is a value; an absent file or key is undefined", async () => {
    const dir = await tmp();
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 1), undefined, "no file");
    await writeRecorded(dir, "r1", "guardian-g1", 1, 40_000);
    await writeRecorded(dir, "r1", "guardian-g1", 2, null);
    await writeRecorded(dir, "r1", "guardian-g2", 1, 7);
    await writeRecorded(dir, "r1", "guardian-g1", 1, 41_000); // overwrites
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 41_000, 2: null }, "guardian-g2": { 1: 7 } } });
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 1), 41_000);
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 2), null);
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 3), undefined);
    assert.equal(await readRecorded(dir, "r1", "guardian-g3", 1), undefined);
    assert.equal(await readRecorded(dir, "r1", "toString", 1), undefined, "no inherited keys");
    await rm(dir, { recursive: true });
  });
  test("entries of another runId are ignored: read undefined; a write replaces them with this run's", async () => {
    const dir = await tmp();
    await writeFile(join(dir, RECORD_FILE), JSON.stringify({ runId: "old", entries: { "guardian-g1": { 1: 5 } } }));
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 1), undefined);
    await writeRecorded(dir, "r1", "guardian-g2", 1, 6);
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g2": { 1: 6 } } });
    await rm(dir, { recursive: true });
  });
  test("mode 0600, written whole by rename: a hard link to the old file keeps the old bytes, no temp file stays", async () => {
    const dir = await tmp();
    const file = join(dir, RECORD_FILE);
    await writeFile(file, JSON.stringify({ runId: "r1", entries: { "guardian-g1": { 1: 1 } } }), { mode: 0o644 });
    await chmod(file, 0o644);
    const before = await readFile(file, "utf8");
    await link(file, join(dir, "old"));
    await writeRecorded(dir, "r1", "guardian-g1", 2, 2);
    assert.equal(await readFile(join(dir, "old"), "utf8"), before, "the old inode is untouched: the new record was renamed over it");
    assert.notEqual((await stat(file)).ino, (await stat(join(dir, "old"))).ino);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 1, 2: 2 } } });
    assert.deepEqual((await readdir(dir)).sort(), ["context-tokens.json", "old"]);
    const fresh = await tmp();
    await writeRecorded(fresh, "r1", "guardian-g1", 1, 3);
    assert.equal((await stat(join(fresh, RECORD_FILE))).mode & 0o777, 0o600, "a new record too");
    assert.deepEqual(await readdir(fresh), [RECORD_FILE]);
    await rm(dir, { recursive: true });
    await rm(fresh, { recursive: true });
  });
  test("a record that does not parse or has another shape fails a read and a write; the write leaves it as it was", async () => {
    const dir = await tmp();
    const file = join(dir, RECORD_FILE);
    for (const text of [
      "{", "[]", "null", JSON.stringify({ entries: {} }), JSON.stringify({ runId: "r1" }), JSON.stringify({ runId: "r1", entries: [] }),
      JSON.stringify({ runId: "r1", entries: { "guardian-g1": 5 } }), JSON.stringify({ runId: "r1", entries: { "guardian-g1": { 1: "5" } } }),
      JSON.stringify({ runId: "r1", entries: { "guardian-g1": { 1: -1 } } }),
    ]) {
      await writeFile(file, text);
      await assert.rejects(readRecorded(dir, "r1", "guardian-g1", 1), Error, text);
      await assert.rejects(writeRecorded(dir, "r1", "guardian-g1", 1, 1), Error, text);
      assert.equal(await readFile(file, "utf8"), text);
    }
    await rm(dir, { recursive: true });
  });
  test("a temp file a crash left (0644, longer than the record) is overwritten whole: the record is 0600 and parses, no temp stays", async () => {
    const dir = await tmp();
    const temp = join(dir, TEMP);
    await writeFile(temp, "x".repeat(4_000), { mode: 0o644 });
    await chmod(temp, 0o644);
    await writeRecorded(dir, "r1", "guardian-g1", 1, 7);
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 7 } } }, "no byte of the leftover survives");
    assert.equal((await stat(join(dir, RECORD_FILE))).mode & 0o777, 0o600, "the leftover's mode is not the record's");
    assert.deepEqual(await readdir(dir), [RECORD_FILE]);
    await rm(dir, { recursive: true });
  });
  test("a symbolic link at the temp path is not followed: the write fails, the target (present or absent) is untouched, the link is gone", async () => {
    const dir = await tmp();
    const outside = join(dir, "outside");
    await writeFile(outside, "keep");
    await symlink(outside, join(dir, TEMP));
    await assert.rejects(writeRecorded(dir, "r1", "guardian-g1", 1, 1));
    assert.equal(await readFile(outside, "utf8"), "keep");
    assert.deepEqual((await readdir(dir)).sort(), ["outside"], "no record, and a failed write leaves no temp path behind");
    await symlink(join(dir, "nowhere"), join(dir, TEMP)); // dangling: O_CREAT would create the target
    await assert.rejects(writeRecorded(dir, "r1", "guardian-g1", 1, 1));
    assert.deepEqual((await readdir(dir)).sort(), ["outside"]);
    await rm(dir, { recursive: true });
  });
  test("a FIFO planted at the temp path fails the write at once (no reader; and with a reader), the record untouched", { skip: hasMkfifo ? false : "no mkfifo", timeout: 15_000 }, async () => {
    const dir = await tmp();
    const temp = join(dir, `.${RECORD_FILE}.tmp`);
    await writeRecorded(dir, "r1", "guardian-g1", 1, 5);
    mkfifo(temp);
    try {
      await rejected(writeRecorded(dir, "r1", "guardian-g1", 2, 6)); // no reader: a blocking open is the hang
      mkfifo(temp); // the failed write removed the first one
      const reader = await open(temp, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        await rejected(writeRecorded(dir, "r1", "guardian-g1", 2, 6)); // a reader: the type check refuses it
      } finally {
        await reader.close();
      }
    } finally {
      await unblock(temp);
    }
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 1), 5);
    assert.equal(await readRecorded(dir, "r1", "guardian-g1", 2), undefined);
    await rm(dir, { recursive: true });
  });
  test("a record that is no regular file is refused, never read: a FIFO (it must not block), a symbolic link, a directory", { skip: hasMkfifo ? false : "no mkfifo", timeout: 15_000 }, async () => {
    const dir = await tmp();
    const file = join(dir, RECORD_FILE);
    mkfifo(file);
    try {
      await rejected(readRecorded(dir, "r1", "guardian-g1", 1)); // no writer: an open that blocks is the hang
      await rejected(writeRecorded(dir, "r1", "guardian-g1", 1, 1));
    } finally {
      await unblock(file);
    }
    // a valid record in the pipe, its writer gone (a reader that is held keeps the bytes): a read that does not look at the type returns it
    const keeper = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const writer = await open(file, constants.O_WRONLY | constants.O_NONBLOCK);
      await writer.writeFile(JSON.stringify({ runId: "r1", entries: { "guardian-g1": { 1: 5 } } }));
      await writer.close();
      await rejected(readRecorded(dir, "r1", "guardian-g1", 1));
      await rejected(writeRecorded(dir, "r1", "guardian-g1", 2, 6));
    } finally {
      await keeper.close();
      await unblock(file);
    }
    await rm(file);
    const real = join(dir, "real.json");
    await writeFile(real, JSON.stringify({ runId: "r1", entries: { "guardian-g1": { 1: 5 } } }));
    await symlink(real, file);
    await rejected(readRecorded(dir, "r1", "guardian-g1", 1));
    await rejected(writeRecorded(dir, "r1", "guardian-g1", 2, 6));
    assert.deepEqual(JSON.parse(await readFile(real, "utf8")), { runId: "r1", entries: { "guardian-g1": { 1: 5 } } }, "the link's target is untouched");
    await rm(file);
    await mkdir(file);
    await rejected(readRecorded(dir, "r1", "guardian-g1", 1));
    await rm(dir, { recursive: true });
  });
  test("the directory sync after the rename is best effort: a launch dir that cannot be opened for reading (mode 0300) takes the write", async () => {
    const dir = await tmp();
    await chmod(dir, 0o300);
    try {
      await writeRecorded(dir, "r1", "guardian-g1", 1, 5);
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 5 } } });
    await rm(dir, { recursive: true });
  });
  test("a write into a missing directory, or over a directory, fails", async () => {
    const dir = await tmp();
    await assert.rejects(writeRecorded(join(dir, "gone"), "r1", "guardian-g1", 1, 1));
    await mkdir(join(dir, RECORD_FILE));
    await assert.rejects(writeRecorded(dir, "r1", "guardian-g1", 1, 1));
    await rm(dir, { recursive: true });
  });
});

// ---- the interpreter: one guardian send at a time ----

/** How pew answers one agent call: live (the hook opened the entry and set the last request's context, or saw none: null),
 * replayed from the journal (no hook ran), or failed. */
type Play = { live: number | null } | "replay" | { fail: string; seen?: number };

/** `dir`: the launch dir the run bound; null: none bound; "throws": binding it throws (a nonce launchDirPath refuses). */
function rig(dir: string | null, plays: Play[], opts: { runId?: string; entries?: ContextTokenEntries | null; marks?: Record<string, number> } = {}) {
  const entries = opts.entries === null ? undefined : (opts.entries ?? makeContextTokenEntries());
  const budgetMarks = makeBudgetMarks();
  for (const [t, n] of Object.entries(opts.marks ?? {})) budgetMarks.set(t, n);
  const ctx = makeFakeCtx({
    run: { runId: opts.runId ?? "r1" },
    respond: (c) => {
      if (c.op !== "send" && c.op !== "agent") return null;
      const p = plays.shift();
      if (p === undefined) throw new Error("no play left");
      if (p === "replay") return RULED;
      const token = String((c.op === "send" ? c.merged : c.options).sdlcTurnToken);
      if ("fail" in p) {
        if (p.seen !== undefined) {
          entries?.open(token); // the hook ran, a request was seen, then the send failed
          entries?.update(token, p.seen);
        }
        throw workflowError(p.fail, "the send failed");
      }
      entries?.open(token);
      if (p.live !== null) entries?.update(token, p.live);
      return RULED;
    },
  });
  const interpret = makeInterpreter(ctx, {
    timeouts: TIMEOUTS,
    budgetMarks,
    readUsage,
    ...(entries === undefined ? {} : { contextTokens: entries }),
    ...(dir === null ? {} : {
      dirs: {
        launch: () => {
          if (dir === "throws") throw new RangeError("launch nonce must match");
          return dir;
        },
        archive: () => "",
        worktree: () => undefined,
      },
    }),
  });
  return { interpret, entries, ctx };
}

const resumeState = (r: EffectResult, ...parts: RegExp[]): void => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(!r.ok);
  assert.equal(r.code, "RESUME_STATE");
  for (const p of parts) assert.match(r.message, p);
};

describe("the interpreter: a guardian handle's send (spec §5.3)", () => {
  test("a live send: ok with the entry's value as contextTokens, written to the record as [runId, handle, k]", async () => {
    const dir = await tmp();
    const { interpret } = rig(dir, [{ live: 47_500 }, { live: null }]);
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 47_500 });
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: null }, "a live send without a request: null, recorded");
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 47_500, 2: null } } });
    await rm(dir, { recursive: true });
  });
  test("k is the send's ordinal on its handle in this invocation; another runId keys its own record", async () => {
    const dir = await tmp();
    const { interpret } = rig(dir, [{ live: 1 }, { live: 2 }, { live: 3 }, { live: 4 }]);
    await interpret(gen(1));
    await interpret(gen(1));
    await interpret(gen(2));
    const refused = await interpret({ ...gen(1), model: "another" }); // a core fault: never reaches pew, so no turn of the handle
    assert.equal(refused.ok === false && refused.code, "INVALID_METADATA");
    await interpret(gen(1));
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 1, 2: 2, 3: 4 }, "guardian-g2": { 1: 3 } } });
    const other = rig(dir, [{ live: 9 }], { runId: "r2" });
    assert.deepEqual(await other.interpret(gen(1)), { ok: true, value: RULED, contextTokens: 9 });
    assert.deepEqual(await recordOf(dir), { runId: "r2", entries: { "guardian-g1": { 1: 9 } } });
    await rm(dir, { recursive: true });
  });
  test("a live send overwrites what the record held for its key", async () => {
    const dir = await tmp();
    await writeRecorded(dir, "r1", "guardian-g1", 1, 5);
    const { interpret } = rig(dir, [{ live: 47_500 }]);
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 47_500 });
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 47_500 } } });
    await rm(dir, { recursive: true });
  });
  test("a replayed send (no entry): the record's value of [runId, handle, k], null included; the record is not rewritten", async () => {
    const dir = await tmp();
    await writeRecorded(dir, "r1", "guardian-g1", 1, 41_000);
    await writeRecorded(dir, "r1", "guardian-g1", 2, null);
    const ino = (await stat(join(dir, RECORD_FILE))).ino;
    const { interpret } = rig(dir, ["replay", "replay", { live: 60_000 }]);
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 41_000 });
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: null });
    assert.equal((await stat(join(dir, RECORD_FILE))).ino, ino, "a replay writes nothing");
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 60_000 }, "the live send after the replays is k = 3");
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 41_000, 2: null, 3: 60_000 } } });
    await rm(dir, { recursive: true });
  });
  test("a stale in-memory entry of an earlier send is never returned: it is cleared before each send", async () => {
    const dir = await tmp();
    await writeRecorded(dir, "r1", "guardian-g1", 1, 41_000);
    const entries = makeContextTokenEntries();
    entries.open("r1:guardian-g1");
    entries.update("r1:guardian-g1", 999_999);
    const { interpret } = rig(dir, ["replay", "replay"], { entries });
    assert.deepEqual(await interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 41_000 });
    entries.open("r1:guardian-g1");
    entries.update("r1:guardian-g1", 999_999);
    resumeState(await interpret(GUARDIAN), /guardian-g1/, /\b2\b/);
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 41_000 } } }, "the stale value was not recorded either");
    await rm(dir, { recursive: true });
  });
  test("a replayed send without an entry → RESUME_STATE (fail closed): no file, no key, another run's record", async () => {
    const dir = await tmp();
    resumeState(await rig(dir, ["replay"]).interpret(GUARDIAN), /^contextTokens: /, /guardian-g1/);
    await writeRecorded(dir, "r1", "guardian-g1", 1, 41_000);
    const two = rig(dir, ["replay", "replay"]);
    assert.equal((await two.interpret(GUARDIAN)).ok, true);
    resumeState(await two.interpret(GUARDIAN), /guardian-g1/, /\b2\b/);
    resumeState(await rig(dir, ["replay"], { runId: "r2" }).interpret(GUARDIAN), /guardian-g1/);
    await writeFile(join(dir, RECORD_FILE), "{");
    resumeState(await rig(dir, ["replay"]).interpret(GUARDIAN), /guardian-g1/);
    await rm(dir, { recursive: true });
  });
  test("a record that cannot be written → RESUME_STATE: a missing launch dir, none at all, a directory in the way, a record that does not parse", async () => {
    const dir = await tmp();
    resumeState(await rig(join(dir, "gone"), [{ live: 1 }]).interpret(GUARDIAN), /^contextTokens: /, /guardian-g1/);
    resumeState(await rig(null, [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/);
    resumeState(await rig("throws", [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/, /launch nonce must match/);
    resumeState(await rig(".", [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/); // a relative dir, though it exists
    await mkdir(join(dir, RECORD_FILE));
    resumeState(await rig(dir, [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/);
    await rm(join(dir, RECORD_FILE), { recursive: true });
    await writeFile(join(dir, RECORD_FILE), "{");
    resumeState(await rig(dir, [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/);
    assert.equal(await readFile(join(dir, RECORD_FILE), "utf8"), "{", "a record it cannot read is not overwritten");
    await rm(dir, { recursive: true });
  });
  test("a symbolic link planted at the temp path → RESUME_STATE, its target untouched; a FIFO as the record → RESUME_STATE, no blocked read (live and replayed)", { skip: hasMkfifo ? false : "no mkfifo", timeout: 15_000 }, async () => {
    const dir = await tmp();
    const outside = join(dir, "outside");
    await writeFile(outside, "keep");
    await symlink(outside, join(dir, TEMP));
    resumeState(await rig(dir, [{ live: 1 }]).interpret(GUARDIAN), /guardian-g1/);
    assert.equal(await readFile(outside, "utf8"), "keep");
    assert.deepEqual((await readdir(dir)).sort(), ["outside"], "the failed write removed the planted link");
    const file = join(dir, RECORD_FILE);
    mkfifo(file);
    try {
      resumeState(await prompt(rig(dir, [{ live: 1 }]).interpret(GUARDIAN)), /guardian-g1/);
      resumeState(await prompt(rig(dir, ["replay"]).interpret(GUARDIAN)), /guardian-g1/);
    } finally {
      await unblock(file);
    }
    await rm(dir, { recursive: true });
  });
  test("two runs on one entries store (one activate) in one process: interleaved on the same session name, each send keeps its own entry and record", async () => {
    const dir1 = await tmp();
    const dir2 = await tmp();
    const entries = makeContextTokenEntries();
    let opened!: () => void;
    const hasOpened = new Promise<void>((resolve) => (opened = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const ctx1 = makeFakeCtx({
      run: { runId: "r1" },
      respond: async (c) => {
        if (c.op !== "send") return null;
        const token = String(c.merged.sdlcTurnToken);
        entries.open(token); // r1's setup...
        opened();
        await released; // ...r2's whole send runs here...
        entries.update(token, 40_000); // ...then r1's request ends
        return RULED;
      },
    });
    const i1 = makeInterpreter(ctx1, {
      timeouts: TIMEOUTS, budgetMarks: makeBudgetMarks(), contextTokens: entries, readUsage, dirs: { launch: () => dir1, archive: () => "", worktree: () => undefined },
    });
    const r2 = rig(dir2, [{ live: 90_000 }], { runId: "r2", entries });
    const first = i1(GUARDIAN);
    await hasOpened;
    assert.deepEqual(await r2.interpret(GUARDIAN), { ok: true, value: RULED, contextTokens: 90_000 });
    release();
    assert.deepEqual(await first, { ok: true, value: RULED, contextTokens: 40_000 }, "r2's clear and take left r1's entry alone");
    assert.deepEqual(await recordOf(dir1), { runId: "r1", entries: { "guardian-g1": { 1: 40_000 } } });
    assert.deepEqual(await recordOf(dir2), { runId: "r2", entries: { "guardian-g1": { 1: 90_000 } } });
    await rm(dir1, { recursive: true });
    await rm(dir2, { recursive: true });
  });
  test("without an entries store (not wired) every guardian handle send fails closed", async () => {
    const dir = await tmp();
    resumeState(await rig(dir, [{ live: 1 }], { entries: null }).interpret(GUARDIAN), /guardian-g1/);
    await rm(dir, { recursive: true });
  });
  test("a failed guardian send is pew's failure as it was (the turn budget mapped): nothing recorded", async () => {
    const dir = await tmp();
    const { interpret, entries } = rig(dir, [{ fail: "AGENT_TIMEOUT", seen: 70_000 }, { fail: "RESULT_INVALID", seen: 80_000 }], { marks: { "r1:guardian-g2": 15 } });
    assert.deepEqual(await interpret(GUARDIAN), { ok: false, code: "AGENT_TIMEOUT", message: "the send failed" });
    assert.deepEqual(await interpret(gen(2)), { ok: false, code: "AGENT_FAILED", message: "turn_budget:15" });
    assert.equal(await exists(join(dir, RECORD_FILE)), false);
    assert.equal(entries?.take("r1:guardian-g1"), undefined, "the failed send's entry is taken too: none lingers");
    assert.equal(entries?.take("r1:guardian-g2"), undefined);
    await rm(dir, { recursive: true });
  });
});

describe("the interpreter: variant F and every other effect", () => {
  test("variant F (session null): the live entry's value or null; the record is neither written nor read", async () => {
    const dir = await tmp();
    const { interpret } = rig(dir, [{ live: 30_000 }, "replay", { live: null }]);
    assert.deepEqual(await interpret(VARIANT_F), { ok: true, value: RULED, contextTokens: 30_000 });
    assert.deepEqual(await interpret({ ...VARIANT_F, label: "guardian:-:2" }), { ok: true, value: RULED, contextTokens: null }, "a replayed plain agent: null, no RESUME_STATE");
    assert.equal(await exists(join(dir, RECORD_FILE)), false);
    await writeFile(join(dir, RECORD_FILE), "{");
    assert.deepEqual(await interpret({ ...VARIANT_F, label: "guardian:-:3" }), { ok: true, value: RULED, contextTokens: null }, "an unreadable record is never read");
    assert.equal(await readFile(join(dir, RECORD_FILE), "utf8"), "{");
    await rm(dir, { recursive: true });
  });
  test("any other step: no contextTokens key, no record, also with a session and an entry under its token", async () => {
    const dir = await tmp();
    const entries = makeContextTokenEntries();
    const { interpret } = rig(dir, [{ live: 5 }, { live: 6 }], { entries });
    assert.deepEqual(await interpret({ ...GUARDIAN, step: "implement", label: "implement:s1:0", session: "s1-a0", schema: null }), { ok: true, value: RULED });
    assert.deepEqual(await interpret({ ...GUARDIAN, step: "plan", label: "plan:-:0", session: null, schema: "plan" }), { ok: true, value: RULED });
    assert.equal(await exists(join(dir, RECORD_FILE)), false);
    await rm(dir, { recursive: true });
  });
});

// ---- a scripted run across a crash: the consult machine, the real hook, a pew that replays its journal ----

const LAUNCH = "/home/u/.pi/agent/pi-sdlc/launch/n-1/";
const INPUT: RunInput = { task: "t", slug: "ctx-flag", seed: "ab12cd34", nonce: "n-1", startContext: [] };
const DESIGN: Design = {
  title: "A --context flag", summary: "Copy each file into the launch dir.", design: "Parse the flags.\nCopy the files.",
  requirements: [{ id: "AC-1", kind: "ac", text: "copies a.md" }, { id: "AC-2", kind: "ac", text: "no context is []" }],
  assumptions: [], alternatives: [], riskSignals: [], tier: "standard", tierRationale: "The task names no tier.",
};
const PLAN: TddPlan = {
  slices: [
    { id: "s1", goal: "parse the flag", files: ["src/a.ts"], tests: ["test/a.test.ts"], check: "true", estImplLines: 10, covers: ["AC-1"] },
    { id: "s2", goal: "copy the files", files: ["src/c.ts"], tests: ["test/c.test.ts"], check: "true", estImplLines: 10, covers: ["AC-2"] },
  ],
  suiteCheck: null,
};
const FACTS: RunFacts = {
  ...initialFacts(INPUT, true), launchHead: "0123abcd", launchDir: LAUNCH, overview: { path: `${LAUNCH}overview.md`, text: "The overview.\n" },
  design: DESIGN, tier: "standard", plan: PLAN, baseline: "skipped", slices: [{ id: "s1", commit: "c0ffee1", implLines: 9, audited: false, attempts: 1, finalModel: "m", checks: [] }],
  worktrees: [{ id: "s1", name: "slice-s1", path: "/wt/s1", branch: "b/s1" }, { id: "s2", name: "slice-s2", path: "/wt/s2", branch: "b/s2" }],
};
const SRC: LedgerSource = { step: "implement", sliceId: "s2", attempt: 1, turn: "green", gate: null, chunk: null };
const Q = (id: string): Question => ({ id, blocking: true, kind: "gap", question: "Which unit?", evidence: "", proposedDefault: "seconds" });
const NO_FLAGS = { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false };
const R = (id: string): Ruling => ({
  id, shiftTier: 1, flags: { ...NO_FLAGS }, addPaths: [], baseline: "ms", decision: "seconds", answer: `answer ${id}`,
  assessment: "[verified: code] fine", escalate: false, escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "",
});
const cfgOf = (rotateAfterSends = 8): SdlcConfig => {
  const cfg = defaultConfig();
  cfg.workflows.hybrid.guardian.rotateAfterSends = rotateAfterSends; // rotateAtTokens 100000 (the default), maxConsults 20
  return cfg;
};

/** The last real request of guardian send n (the run's n-th consult), before the rotation limit 100000 and after it. */
const TOKENS = [40_000, 50_000, 120_000, 50_000, 60_000, 130_000, 30_000];
const CONSULTS = TOKENS.length;
/** The child: two requests per send (the last one the table's), pew's aborted end; the answer rules the consult's one question. */
const child = (s: ChildSend): ChildAnswer => ({
  events: sendEvents(Math.round(TOKENS[s.ordinal - 1] * 0.8), TOKENS[s.ordinal - 1]),
  value: { rulings: [R(`q${s.ordinal}`)] },
});

interface Process {
  interpret: Interpret;
  log: ReturnType<typeof pewProcess>["log"];
}
/** One pi process: its own activate state (entries, marks, the setup hook), its own pew view of the shared disk, a new interpreter. */
function processOf(disk: PewDisk, dir: string, name: string, cfg: SdlcConfig, killAfterJournal?: number, childOf: (s: ChildSend) => ChildAnswer = child): Process {
  const entries = makeContextTokenEntries();
  const budgetMarks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks, cfg: async () => ({ ok: true, value: cfg }) });
  const { ctx, log } = pewProcess({ disk, hook, child: childOf, name, ...(killAfterJournal === undefined ? {} : { killAfterJournal }) });
  const interpret = makeInterpreter(ctx, {
    timeouts: TIMEOUTS, budgetMarks, contextTokens: entries, readUsage, dirs: { launch: () => dir, archive: () => "", worktree: () => undefined },
  });
  return { interpret, log };
}

interface RunTrace {
  agents: Effect[];
  results: EffectResult[];
  rotations: LedgerEvent[];
  end: string;
}
/** The run loop: CONSULTS blocking consults of one question each, every effect through the interpreter; stops (pi is KILLed)
 * right after the `stopAfter`-th guardian send was answered. */
async function scriptedRun(p: Process, cfg: SdlcConfig, stopAfter?: number): Promise<RunTrace> {
  let run = FACTS;
  const agents: Effect[] = [];
  const results: EffectResult[] = [];
  const trace = (end: string, at: RunFacts): RunTrace => ({ agents, results, rotations: at.ledgerEvents.filter((e) => e.event === "rotation"), end });
  for (let i = 1; i <= CONSULTS; i++) {
    const n = normalise(run, cfg, [Q(`w${i}`)], SRC);
    let s = beginConsult(n.run, cfg, "blocking", n.asked, SRC);
    while (s.kind === "effect") {
      const r = await p.interpret(s.effect);
      if (s.effect.kind === "agent") {
        agents.push(s.effect);
        results.push(r);
        if (agents.length === stopAfter) return trace("killed", s.run);
      }
      s = stepConsult(s.run, s.cs, r, cfg);
    }
    if (s.kind !== "done") return trace(`${s.kind}: ${s.message}`, s.run);
    run = s.run;
  }
  return trace("done", run);
}

/** Send n's generation and turn on it: rotations by tokens before sends 4 (120000 after send 3) and 7 (130000 after send 6). */
const AT = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1]] as const;
const ID = (g: number): string => handleId(null, `guardian-g${g}`);
const ROTATIONS: LedgerEvent[] = [
  { event: "rotation", consult: 4, generation: 2, reason: "tokens" },
  { event: "rotation", consult: 7, generation: 3, reason: "tokens" },
];
const RECORD = {
  runId: "r1",
  entries: { "guardian-g1": { 1: 40_000, 2: 50_000, 3: 120_000 }, "guardian-g2": { 1: 50_000, 2: 60_000, 3: 130_000 }, "guardian-g3": { 1: 30_000 } },
};

describe("cold resume (P6b): the same scripted run, KILLed after send k and resumed in a new process, decides alike", () => {
  const cfg = cfgOf();

  test("the uninterrupted run: two token-triggered rotations, contextTokens per send, the record", async () => {
    const dir = await tmp();
    const p = processOf(pewDisk(), dir, "p0", cfg);
    const t = await scriptedRun(p, cfg);
    assert.equal(t.end, "done");
    assert.deepEqual(t.rotations, ROTATIONS);
    assert.deepEqual(t.results.map((r) => (r.ok ? r.contextTokens : r.code)), TOKENS);
    assert.deepEqual(t.agents.map((e) => (e.kind === "agent" ? e.session : null)), AT.map(([g]) => `guardian-g${g}`));
    assert.deepEqual(p.log.setups, AT.map(([g, turn]) => ({ handle: ID(g), turn, token: `r1:guardian-g${g}` })));
    assert.deepEqual(await recordOf(dir), RECORD);
    assert.equal((await stat(join(dir, RECORD_FILE))).mode & 0o777, 0o600);
    await rm(dir, { recursive: true });
  });

  for (let k = 1; k < CONSULTS; k++) {
    test(`KILL after send ${k}: sends 1..${k} replay with their recorded contextTokens; byte-equal guardian effects, the same rotations`, async () => {
      const dir0 = await tmp();
      const uninterrupted = await scriptedRun(processOf(pewDisk(), dir0, "p0", cfg), cfg);
      await rm(dir0, { recursive: true });
      const dir = await tmp();
      const disk = pewDisk();
      const p1 = processOf(disk, dir, "p1", cfg);
      const first = await scriptedRun(p1, cfg, k);
      assert.equal(first.end, "killed");
      const p2 = processOf(disk, dir, "p2", cfg); // fresh hook maps, a new run loop, the same launch dir and pew disk
      const resumed = await scriptedRun(p2, cfg);
      assert.equal(resumed.end, "done");
      assert.equal(JSON.stringify(resumed.agents), JSON.stringify(uninterrupted.agents), "byte-equal guardian effects");
      assert.deepEqual(resumed.rotations, ROTATIONS);
      assert.deepEqual(resumed.results, uninterrupted.results, "the same results, contextTokens included");
      assert.deepEqual(p2.log.replayed, AT.slice(0, k).map(([g, turn]) => `${ID(g)}/turn:${turn}`), "no setup hook for a replayed send");
      assert.deepEqual(p2.log.setups, AT.slice(k).map(([g, turn]) => ({ handle: ID(g), turn, token: `r1:guardian-g${g}` })));
      const preparedBefore = new Set(AT.slice(0, k).map(([g]) => ID(g)));
      assert.deepEqual(p2.log.prepared, [...new Set(AT.slice(k).map(([g]) => ID(g)))].filter((h) => !preparedBefore.has(h)), "a handle is prepared once across processes");
      assert.deepEqual(await recordOf(dir), RECORD);
      await rm(dir, { recursive: true });
    });
  }

  test("(a), (b): resumed after send 2, the live send 3 on guardian-g1 gets the stored configuration, the same token, turn 3, and is recorded", async () => {
    const dir = await tmp();
    const disk = pewDisk();
    await scriptedRun(processOf(disk, dir, "p1", cfg), cfg, 2);
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 40_000, 2: 50_000 } } });
    const p2 = processOf(disk, dir, "p2", cfg);
    const t = await scriptedRun(p2, cfg, 3);
    assert.deepEqual(p2.log.setups, [{ handle: ID(1), turn: 3, token: "r1:guardian-g1" }]);
    assert.deepEqual(p2.log.prepared, [], "no preparation hook runs for guardian-g1 in the new process");
    assert.deepEqual(p2.log.sessions, [{ preparedBy: "p1", for: ID(1) }]);
    assert.deepEqual(t.results[2], { ok: true, value: { rulings: [R("q3")] }, contextTokens: 120_000 }, "the live entry");
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 40_000, 2: 50_000, 3: 120_000 } } });
    await rm(dir, { recursive: true });
  });

  test("a KILL after pew journaled send 3 but before the record was written: its replay has no entry → RESUME_STATE, the run fails", async () => {
    const dir = await tmp();
    const disk = pewDisk();
    const first = await scriptedRun(processOf(disk, dir, "p1", cfg, 3), cfg, 3);
    assert.equal(first.results[2]?.ok, false, "the KILL interrupted send 3 after the journal");
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 40_000, 2: 50_000 } } });
    const p2 = processOf(disk, dir, "p2", cfg);
    const t = await scriptedRun(p2, cfg);
    assert.deepEqual(t.results.slice(0, 2), [
      { ok: true, value: { rulings: [R("q1")] }, contextTokens: 40_000 },
      { ok: true, value: { rulings: [R("q2")] }, contextTokens: 50_000 },
    ]);
    resumeState(t.results[2], /guardian-g1/, /\b3\b/);
    assert.equal(t.agents.length, 3, "no guardian send after it");
    assert.match(t.end, /^failed: .*RESUME_STATE/);
    assert.deepEqual(p2.log.setups, [], "nothing ran live");
    await rm(dir, { recursive: true });
  });

  test("a failed send is no journal entry: KILLed right after it, it runs live again in the new process as the same [handle, k], and the run goes on as if it had not failed", async () => {
    const dir0 = await tmp();
    const uninterrupted = await scriptedRun(processOf(pewDisk(), dir0, "p0", cfg), cfg);
    const dir = await tmp();
    const disk = pewDisk();
    const timesOut = (s: ChildSend): ChildAnswer =>
      s.handle === ID(1) && s.turn === 2 ? { events: sendEvents(55_000, 70_000), fail: { code: "AGENT_TIMEOUT", message: "timed out" } } : child(s);
    const p1 = processOf(disk, dir, "p1", cfg, undefined, timesOut);
    const first = await scriptedRun(p1, cfg, 2);
    assert.equal(first.end, "killed");
    assert.deepEqual(first.results.map((r) => (r.ok ? r.contextTokens : r.code)), [40_000, "AGENT_TIMEOUT"]);
    assert.deepEqual(p1.log.setups.map((s) => s.turn), [1, 2], "the failed send ran its setup hook");
    assert.equal(disk.journal.size, 1, "pew journals an ok outcome only");
    assert.deepEqual(await recordOf(dir), { runId: "r1", entries: { "guardian-g1": { 1: 40_000 } } }, "nothing is recorded for a failed send");
    const p2 = processOf(disk, dir, "p2", cfg); // the timeout was transient
    const resumed = await scriptedRun(p2, cfg);
    assert.equal(resumed.end, "done");
    assert.deepEqual(p2.log.replayed, [`${ID(1)}/turn:1`]);
    assert.deepEqual(p2.log.setups[0], { handle: ID(1), turn: 2, token: "r1:guardian-g1" }, "the failed send runs live again, as turn 2");
    assert.equal(JSON.stringify(resumed.agents), JSON.stringify(uninterrupted.agents));
    assert.deepEqual(resumed.results, uninterrupted.results);
    assert.deepEqual(resumed.rotations, ROTATIONS);
    assert.deepEqual(await recordOf(dir), RECORD);
    await rm(dir, { recursive: true });
    await rm(dir0, { recursive: true });
  });

  test("variant F (rotateAfterSends 1): plain agents, no record; a resume after send 3 gives the same effects and rotations", async () => {
    const f = cfgOf(1);
    const dir0 = await tmp();
    const u = await scriptedRun(processOf(pewDisk(), dir0, "p0", f), f);
    assert.equal(u.end, "done");
    assert.ok(u.agents.every((e) => e.kind === "agent" && e.session === null));
    assert.deepEqual(u.rotations.map((e) => e.event === "rotation" && e.reason), Array(CONSULTS - 1).fill("sends"));
    assert.deepEqual(u.results.map((r) => r.ok && r.contextTokens), TOKENS, "a live plain agent's value");
    const dir = await tmp();
    const disk = pewDisk();
    await scriptedRun(processOf(disk, dir, "p1", f), f, 3);
    const t = await scriptedRun(processOf(disk, dir, "p2", f), f);
    assert.equal(t.end, "done");
    assert.equal(JSON.stringify(t.agents), JSON.stringify(u.agents));
    assert.deepEqual(t.rotations, u.rotations);
    assert.deepEqual(t.results.map((r) => r.ok && r.contextTokens), [null, null, null, ...TOKENS.slice(3)], "replayed plain agents: null, never RESUME_STATE");
    assert.equal(await exists(join(dir, RECORD_FILE)), false);
    assert.equal(await exists(join(dir0, RECORD_FILE)), false);
    await rm(dir, { recursive: true });
    await rm(dir0, { recursive: true });
  });
});

// ---- M6.28b: the same crash through the registered function: G2 passes the resumed run from call.json (spec §7 G2, §15) ----

const LAUNCH_CALL: LaunchCall = { name: LAUNCH_NAME, script: LAUNCH_SCRIPT, args: INPUT, foreground: true, concurrency: 1 };

/** The scripted consults as the run's machine: every effect goes through `sdlcHybrid.run`'s loop (after G2), the agents and
 * their results are traced; `stopAfter`: pi is KILLed right after that guardian send was answered (the run ends there). */
function consultMachine(cfg: SdlcConfig, stopAfter?: number) {
  type Sub = { i: number; cs: ConsultState; effect: Effect };
  const agents: Effect[] = [];
  const results: EffectResult[] = [];
  let end = "not started";
  const finish = (run: RunFacts, why: string): Advance => {
    end = why;
    return { state: { phase: "design", run, sub: null }, effect: null, result: { ...resultOf(run, "failed", why), usageError: "scripted" } };
  };
  const stepped = (s: ConsultStep, i: number): Advance => {
    if (s.kind === "effect") return { state: { phase: "design", run: s.run, sub: { i, cs: s.cs, effect: s.effect } satisfies Sub }, effect: s.effect, result: null };
    if (s.kind !== "done") return finish(s.run, `${s.kind}: ${s.message}`);
    return i < CONSULTS ? consult(s.run, i + 1) : finish(s.run, "done");
  };
  const consult = (run: RunFacts, i: number): Advance => {
    const n = normalise(run, cfg, [Q(`w${i}`)], SRC);
    return stepped(beginConsult(n.run, cfg, "blocking", n.asked, SRC), i);
  };
  const machine: Machine = {
    start: () => consult(FACTS, 1),
    advance: (state, r) => {
      const sub = state.sub as Sub;
      if (sub.effect.kind === "agent") {
        agents.push(sub.effect);
        results.push(r);
        if (agents.length === stopAfter) return finish(state.run, "killed");
      }
      return stepped(stepConsult(state.run, sub.cs, r, cfg), sub.i);
    },
  };
  return { machine, trace: () => ({ agents, results, end }) };
}

/** One pi process as `activate` wires it: a new launch store on the shared agent dir (nothing in memory), the setup hook's entries
 * shared with the run, a pew view of the shared disk; the run is `sdlcHybrid.run(args, ctx)`, G2 first. */
function piProcess(agent: string, disk: PewDisk, name: string, cfg: SdlcConfig, o: { runId?: string; stopAfter?: number } = {}) {
  const launches = createLaunchStore({ agentDir: agent, writeFile: writeCallFile });
  const entries = makeContextTokenEntries();
  const budgetMarks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks, cfg: async () => ({ ok: true, value: cfg }) });
  const { ctx, log } = pewProcess({ disk, hook, child, name, runId: o.runId ?? "r1", args: structuredClone(INPUT) });
  const m = consultMachine(cfg, o.stopAfter);
  const config = join(agent, "pi-sdlc", "config.json");
  const fn = makeSdlcHybrid({
    io: { env: { PI_CODING_AGENT_DIR: agent }, home: "/nonexistent", readFile: async (p) => (p === config ? JSON.stringify(cfg) : Promise.reject(new Error(`ENOENT: ${p}`))) },
    launches,
    runs: new Set(),
    budgetMarks,
    contextTokens: entries,
    RunStore: class {
      async loadStatus() {
        return {};
      }
    },
    sleep: async () => {},
    machine: m.machine,
  });
  return { launches, log, trace: m.trace, run: (): Promise<SdlcResult> => fn.run(structuredClone(INPUT), ctx) };
}

describe("M6.28b: KILL and cold resume of the registered function: G2 passes the bound run from call.json, the guardian replays", () => {
  const cfg = cfgOf();
  /** A launch: its dir and the launching process's record (unbound), as the command leaves it. */
  const launch = async (): Promise<{ base: string; agent: string; dir: string }> => {
    const base = await tmp();
    const agent = join(base, "agent");
    assert.equal((await createLaunchDir(agent, INPUT.nonce, [])).ok, true);
    return { base, agent, dir: launchDirPath(agent, INPUT.nonce) };
  };

  test("the uninterrupted run through sdlcHybrid.run: done, the record as the interpreter-level run's", async () => {
    const l = await launch();
    const p = piProcess(l.agent, pewDisk(), "p0", cfg);
    assert.equal((await p.launches.record(LAUNCH_CALL)).ok, true);
    const r = await p.run();
    assert.equal(p.trace().end, "done", r.message);
    assert.deepEqual(p.trace().results.map((x) => (x.ok ? x.contextTokens : x.code)), TOKENS);
    assert.deepEqual(await recordOf(l.dir), RECORD);
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: "r1" });
    await rm(l.base, { recursive: true });
  });

  for (const k of [1, 3, 6]) {
    test(`KILL after send ${k}: a new process (a new store, nothing in memory) resumes runId r1; G2 passes, sends 1..${k} replay, the run equals the uninterrupted one`, async () => {
      const u = await launch();
      const p0 = piProcess(u.agent, pewDisk(), "p0", cfg);
      await p0.launches.record(LAUNCH_CALL);
      await p0.run();
      const uninterrupted = p0.trace();
      await rm(u.base, { recursive: true });

      const l = await launch();
      const disk = pewDisk();
      const p1 = piProcess(l.agent, disk, "p1", cfg, { stopAfter: k });
      assert.equal((await p1.launches.record(LAUNCH_CALL)).ok, true);
      await p1.run();
      assert.equal(p1.trace().end, "killed");
      const p2 = piProcess(l.agent, disk, "p2", cfg);
      const r = await p2.run();
      assert.ok(!r.message.startsWith("launch arguments altered or reused"), `G2 refused the resumed run: ${r.message}`);
      assert.equal(p2.trace().end, "done", r.message);
      assert.equal(r.message, "done");
      assert.deepEqual(p2.log.replayed, AT.slice(0, k).map(([g, turn]) => `${ID(g)}/turn:${turn}`), "the guardian replay");
      assert.equal(JSON.stringify(p2.trace().agents), JSON.stringify(uninterrupted.agents), "byte-equal guardian effects");
      assert.deepEqual(p2.trace().results, uninterrupted.results, "the same results, contextTokens included");
      assert.deepEqual(await recordOf(l.dir), RECORD);
      assert.equal(p2.launches.pending(INPUT.nonce), undefined);
      await rm(l.base, { recursive: true });
    });
  }

  test("KILL after send 3, then workflow_retry (a new runId) in the new process: reused before any agent, nothing replayed or sent", async () => {
    const l = await launch();
    const disk = pewDisk();
    const p1 = piProcess(l.agent, disk, "p1", cfg, { stopAfter: 3 });
    await p1.launches.record(LAUNCH_CALL);
    await p1.run();
    const journal = disk.journal.size;
    const p2 = piProcess(l.agent, disk, "p2", cfg, { runId: "r2" });
    const r = await p2.run();
    assert.equal(r.status, "failed");
    assert.ok(r.message.startsWith("launch arguments altered or reused"), r.message);
    assert.match(r.message, /another run/);
    assert.equal(p2.trace().end, "not started");
    assert.deepEqual([p2.log.replayed, p2.log.setups, p2.log.prepared], [[], [], []]);
    assert.equal(disk.journal.size, journal);
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: "r1" }, "the binding stays r1's");
    await rm(l.base, { recursive: true });
  });

  test("a launch whose process ended before the workflow ran (call.json unbound): the run in a new process is unknown before any agent", async () => {
    const l = await launch();
    const p1 = piProcess(l.agent, pewDisk(), "p1", cfg);
    await p1.launches.record(LAUNCH_CALL); // the launch message was sent, pi died before the tool ran
    const p2 = piProcess(l.agent, pewDisk(), "p2", cfg);
    const r = await p2.run();
    assert.ok(r.message.startsWith("launch arguments altered or reused"), r.message);
    assert.match(r.message, /not bound/);
    assert.equal(p2.trace().end, "not started");
    assert.deepEqual(p2.log.setups, []);
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: null });
    await rm(l.base, { recursive: true });
  });

  test("a binding that cannot be written fails the run closed before any agent (unpersisted)", async () => {
    const l = await launch();
    const p1 = piProcess(l.agent, pewDisk(), "p1", cfg);
    await p1.launches.record(LAUNCH_CALL);
    await chmod(l.dir, 0o500); // the bind write cannot create its temp file
    try {
      const r = await p1.run();
      assert.ok(r.message.startsWith("launch arguments altered or reused"), r.message);
      assert.match(r.message, /call\.json/);
      assert.equal(p1.trace().end, "not started");
      assert.deepEqual(p1.log.setups, []);
    } finally {
      await chmod(l.dir, 0o700);
    }
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: null });
    await rm(l.base, { recursive: true });
  });
});

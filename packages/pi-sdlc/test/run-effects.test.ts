// What a run may not ask its record for (0.5 amendment A8), and the locks that a killed git leaves in a worktree of the run (A11), on
// real git. How an effect runs and replays is tested through the run loop and the waves.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EFFECT_FUNCTION, RecordError, makeEffectRecord } from "../src/adapter/effect-record.ts";
import type { RecordedEffect } from "../src/adapter/effect-record.ts";
import { makePerform, removeLocks } from "../src/adapter/run-effects.ts";
import type { Clock } from "../src/adapter/run-effects.ts";
import type { WorktreeRef } from "../src/adapter/workflow.ts";
import { userCheckCmd } from "../src/core/commands.ts";
import type { EffectResult } from "../src/core/types.ts";
import { makeFakeCtx } from "./support/fake-ctx.ts";
import { gitSandbox } from "./support/git.ts";

/** A clock that only a sleep moves; `each` is told the time after every one. */
function clockOf(each: (now: number) => void = () => undefined): Clock & { slept: number } {
  const start = 1_700_000_000_000;
  const clock = {
    slept: 0,
    now: () => start + clock.slept,
    async sleep(ms: number) {
      clock.slept += ms;
      each(clock.now());
    },
  };
  return clock;
}
/** A lock that was last changed `seconds` before `now`. */
function lockAt(path: string, now: number, seconds = 0): void {
  writeFileSync(path, "");
  const at = now / 1000 - seconds;
  utimesSync(path, at, at);
}

describe("what cannot be brought back after a resume is refused before it is asked", () => {
  /** One life of a run on `journal`: `ran` is what was asked for live. */
  function life(journal: Map<string, unknown>, answer: (e: RecordedEffect) => EffectResult) {
    const record = makeEffectRecord();
    const ctx = makeFakeCtx({ journal });
    ctx.functions[EFFECT_FUNCTION] = record.fn;
    const ran: string[] = [];
    const interpreter = { run: async (e: RecordedEffect) => (ran.push(e.kind === "checkpoint" ? e.prompt : e.kind), answer(e)), replayed: () => undefined };
    return { ran, perform: makePerform(ctx, { record, interpreter: interpreter as Parameters<typeof makePerform>[1]["interpreter"], opened: new Map(), clock: clockOf() }) };
  }

  test("a second checkpoint of one name: pew keeps an answer by the name, and counts only what this process asked", async () => {
    const ask = (prompt: string): RecordedEffect => ({ kind: "checkpoint", name: "sdlc-x", prompt, context: [], view: null });
    const yes: EffectResult = { ok: true, value: { approved: true, viewWarning: null } };
    const journal = new Map<string, unknown>();
    const refused = (e: unknown): boolean => e instanceof RecordError && /programming error: .*checkpoint sdlc-x.* twice/.test(e.message);
    for (const ran of [["Go on?"], []]) { // the run, then its replay
      const p = life(journal, () => yes);
      assert.deepEqual(await p.perform(ask("Go on?")), yes);
      await assert.rejects(p.perform(ask("Delete it all?")), refused);
      await assert.rejects(p.perform(ask("Go on?")), refused);
      assert.deepEqual(p.ran, ran);
    }
  });

  test("a send in a session after one that failed: pew keeps no failed turn", async () => {
    const send = (label: string): RecordedEffect => ({ kind: "agent", label, step: "implement", model: "m", prompt: "p", schema: null, worktree: null, session: "a-a0", retries: 0, guides: [] });
    const late: EffectResult = { ok: false, code: "AGENT_TIMEOUT", message: "late" };
    const journal = new Map<string, unknown>();
    for (const ran of [["agent"], []]) {
      const p = life(journal, () => late);
      assert.deepEqual(await p.perform(send("implement:a:0")), late);
      await assert.rejects(p.perform(send("fix:a:0")), (e) => e instanceof RecordError && /agent fix:a:0 would go on in the session of agent implement:a:0, which failed/.test(e.message));
      assert.deepEqual(p.ran, ran);
    }
  });
});

describe("removeLocks", () => {
  const box = gitSandbox("sdlc-lock-");
  after(() => box.remove());
  const git = box.git(box.dir);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(box.base, "wt");
  git("worktree", "add", "-q", "-b", "slice", worktree);
  const common = ["index.lock", "HEAD.lock", "packed-refs.lock"].map((lock) => join(box.dir, ".git", lock));

  const lockOf = (lock: string): string => join(box.dir, ".git", "worktrees", "wt", lock);

  for (const lock of ["index.lock", "HEAD.lock"]) {
    test(`a worktree's ${lock} that has not changed for 30 s goes at once and git commits there again; the owner's locks stay`, async () => {
      const clock = clockOf();
      const its = lockOf(lock);
      for (const path of [its, ...common.slice(0, 2)]) lockAt(path, clock.now(), 30);
      const commit = (): string => box.git(worktree)("commit", "-q", "--allow-empty", "-m", "slice");
      assert.throws(commit, new RegExp(lock.replace(".", "\\.")));
      await removeLocks(worktree, clock);
      commit();
      assert.equal(clock.slept, 0);
      assert.deepEqual([its, ...common.slice(0, 2)].map((path) => existsSync(path)), [false, true, true]);
    });
  }

  // a git that outlived the pi that started it holds its lock while it works
  test("a younger lock is waited for: it goes once it has not changed for 30 s", async () => {
    const clock = clockOf();
    lockAt(lockOf("index.lock"), clock.now(), 20);
    await removeLocks(worktree, clock);
    assert.ok(!existsSync(lockOf("index.lock")));
    assert.ok(clock.slept >= 10_000 && clock.slept < 11_000, String(clock.slept));
  });

  test("a git that ends in the meantime takes its lock with it, and nothing more is waited for", async () => {
    const start = clockOf().now();
    const clock = clockOf((now) => void (now >= start + 5000 && rmSync(lockOf("HEAD.lock"), { force: true })));
    lockAt(lockOf("HEAD.lock"), start);
    await removeLocks(worktree, clock);
    assert.ok(clock.slept >= 5000 && clock.slept < 6000, String(clock.slept));
  });

  test("a git at work, whose lock changes, or that takes the other lock after the first, is not disturbed", async () => {
    const start = clockOf().now();
    let stage = 0;
    const clock = clockOf((now) => {
      if (stage === 0 && now >= start + 25_000) (stage = 1), lockAt(lockOf("index.lock"), now);
      if (stage === 1 && now >= start + 50_000) (stage = 2), rmSync(lockOf("index.lock")), lockAt(lockOf("HEAD.lock"), now);
      if (stage === 2 && now >= start + 75_000) (stage = 3), rmSync(lockOf("HEAD.lock"));
    });
    lockAt(lockOf("index.lock"), start);
    await removeLocks(worktree, clock);
    assert.equal(stage, 3);
    assert.ok(clock.slept < 76_000, String(clock.slept));
  });

  test("a lock from the future (the machine's clock was set back) goes when it was watched for 30 s", async () => {
    const clock = clockOf();
    lockAt(lockOf("index.lock"), clock.now(), -86_400);
    await removeLocks(worktree, clock);
    assert.ok(!existsSync(lockOf("index.lock")));
    assert.ok(clock.slept >= 30_000 && clock.slept < 31_000, String(clock.slept));
  });

  test("the wait ends at once when the run is stopped, and the lock stays", async () => {
    const stopper = new AbortController();
    const clock: Clock = { now: clockOf().now, sleep: () => (setImmediate(() => stopper.abort()), new Promise(() => undefined)) };
    lockAt(lockOf("index.lock"), clock.now());
    await removeLocks(worktree, clock, stopper.signal);
    assert.ok(existsSync(lockOf("index.lock")));
    await removeLocks(worktree, clock, stopper.signal); // it had stopped before
    rmSync(lockOf("index.lock"));
  });

  test("the owner's checkout is left alone also when it is named", async () => {
    const clock = clockOf();
    for (const path of common) lockAt(path, clock.now(), 60);
    await removeLocks(box.dir, clock);
    assert.deepEqual(common.map((path) => existsSync(path)), [true, true, true]);
  });

  test("no lock, no worktree: nothing is waited for", async () => {
    const clock = clockOf();
    await removeLocks(worktree, clock);
    await removeLocks(join(box.base, "gone"), clock);
    assert.equal(clock.slept, 0);
  });
});

describe("a live effect in a worktree that an earlier life of the run opened", () => {
  const box = gitSandbox("sdlc-live-");
  after(() => box.remove());
  const BRANCH = `pi-extensible-workflows/r1/${"a".repeat(16)}`;
  const lock = join(box.base, "gitdir", "index.lock");
  const ref = { path: join(box.base, "wt"), branch: BRANCH };
  for (const dir of [ref.path, join(box.base, "gitdir")]) mkdirSync(dir);
  writeFileSync(join(ref.path, ".git"), `gitdir: ${join(box.base, "gitdir")}\n`);
  const OPEN: RecordedEffect = { kind: "openWorktree", worktree: "slice-a" };
  const CHECK: RecordedEffect = { kind: "shell", label: "check:a:0", worktree: "slice-a", ...userCheckCmd("npm test", 1000) };

  /** The worktree was opened at `ref`; the next life finds it at `now` and asks for the check. */
  async function resumed(now: WorktreeRef, clock: Clock, signal?: AbortSignal) {
    const journal = new Map<string, unknown>();
    const ran: boolean[] = [];
    const interpreter = { run: async (): Promise<EffectResult> => (ran.push(existsSync(lock)), { ok: true, value: "ran" }), replayed: () => undefined };
    const life = (at: WorktreeRef) => {
      const record = makeEffectRecord();
      const ctx = makeFakeCtx({ journal, run: { signal }, respond: (call) => (call.op === "withWorktree" ? at : null) });
      ctx.functions[EFFECT_FUNCTION] = record.fn;
      return makePerform(ctx, { record, interpreter: interpreter as Parameters<typeof makePerform>[1]["interpreter"], opened: new Map(), clock });
    };
    assert.deepEqual(await life(ref)(OPEN), { ok: true, value: ref });
    const perform = life(now);
    assert.deepEqual(await perform(OPEN), { ok: true, value: ref }, "from the record");
    return { ran, outcome: perform(CHECK) };
  }

  test("a git that is still at work there is waited for before the effect starts", async () => {
    const start = clockOf().now();
    const clock = clockOf((now) => void (now >= start + 3000 && rmSync(lock, { force: true })));
    lockAt(lock, start);
    const { ran, outcome } = await resumed(ref, clock);
    assert.deepEqual(await outcome, { ok: true, value: "ran" });
    assert.deepEqual(ran, [false]);
    assert.ok(clock.slept >= 3000, String(clock.slept));
  });

  test("a stop during that wait: the effect does not run and is no entry", async () => {
    const stopper = new AbortController();
    const clock: Clock = { now: clockOf().now, sleep: async () => stopper.abort() };
    lockAt(lock, clock.now());
    const { ran, outcome } = await resumed(ref, clock, stopper.signal);
    await assert.rejects(outcome, { code: "CANCELLED" });
    assert.deepEqual(ran, []);
    rmSync(lock);
  });

  test("the worktree is at another path than it was opened at: the effect fails, names both and runs nothing", async () => {
    const other = { path: join(box.base, "elsewhere"), branch: BRANCH };
    const { ran, outcome } = await resumed(other, clockOf());
    assert.deepEqual(await outcome, { ok: false, code: "WORKTREE_FAILED", message: `the worktree slice-a is at ${other.path}, it was opened at ${ref.path}` });
    assert.deepEqual(ran, []);
  });
});

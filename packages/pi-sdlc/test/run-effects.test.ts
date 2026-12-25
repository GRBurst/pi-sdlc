// What a run may not ask its record for (0.5 amendment A8), and the locks that a killed git leaves in a worktree of the run (A11), on
// real git. How an effect runs and replays is tested through the run loop and the waves.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EFFECT_FUNCTION, RecordError, makeEffectRecord } from "../src/adapter/effect-record.ts";
import type { RecordedEffect } from "../src/adapter/effect-record.ts";
import { makePerform, removeLocks } from "../src/adapter/run-effects.ts";
import type { EffectResult } from "../src/core/types.ts";
import { makeFakeCtx } from "./support/fake-ctx.ts";
import { gitSandbox } from "./support/git.ts";

describe("what cannot be brought back after a resume is refused before it is asked", () => {
  /** One life of a run on `journal`: `ran` is what was asked for live. */
  function life(journal: Map<string, unknown>, answer: (e: RecordedEffect) => EffectResult) {
    const record = makeEffectRecord();
    const ctx = makeFakeCtx({ journal });
    ctx.functions[EFFECT_FUNCTION] = record.fn;
    const ran: string[] = [];
    const interpreter = { run: async (e: RecordedEffect) => (ran.push(e.kind === "checkpoint" ? e.prompt : e.kind), answer(e)), replayed: () => undefined };
    return { ran, perform: makePerform(ctx, { record, interpreter: interpreter as Parameters<typeof makePerform>[1]["interpreter"], opened: new Map() }) };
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

  for (const lock of ["index.lock", "HEAD.lock"]) {
    test(`a worktree's ${lock} goes and git commits there again; the owner's locks stay`, async () => {
      const its = join(box.dir, ".git", "worktrees", "wt", lock);
      for (const path of [its, ...common.slice(0, 2)]) writeFileSync(path, "");
      const commit = (): string => box.git(worktree)("commit", "-q", "--allow-empty", "-m", "slice");
      assert.throws(commit, new RegExp(lock.replace(".", "\\.")));
      await removeLocks(worktree);
      commit();
      assert.deepEqual([its, ...common.slice(0, 2)].map((path) => existsSync(path)), [false, true, true]);
    });
  }

  test("the owner's checkout is left alone also when it is named", async () => {
    for (const path of common) writeFileSync(path, "");
    await removeLocks(box.dir);
    assert.deepEqual(common.map((path) => existsSync(path)), [true, true, true]);
  });

  test("no lock, no worktree: nothing happens", async () => {
    await removeLocks(worktree);
    await removeLocks(join(box.base, "gone"));
  });
});

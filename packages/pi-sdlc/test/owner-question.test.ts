// The owner's answer about a run that this build cannot continue (0.5, A5), over a fake of pi's `ctx.ui.select`. That pi's own dialogs
// behave as the fake does is measured in checks/real-pew and docs/runtime-facts.md.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { makeOwnerQuestion } from "../src/adapter/owner-question.ts";
import type { SessionContext } from "../src/adapter/owner-question.ts";
import { END, KEEP } from "../src/core/cannot-continue.ts";

const Q = { dialog: "the facts\nand more", waiting: "it waits", ended: "it is over" };
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await tick(); };

interface Dialog {
  readonly title: string;
  readonly options: readonly string[];
  readonly signal: AbortSignal | undefined;
  answer(option: string | undefined): void;
  fail(why: Error): void;
}
/** A session's context, whose open dialogs the test answers. `deaf`: its dialogs do not hear their signal. */
function session({ id = "s", hasUI = true, deaf = false } = {}) {
  const dialogs: Dialog[] = [];
  const ctx: SessionContext = {
    hasUI,
    sessionManager: { getSessionId: () => id },
    ui: {
      select: (title, options, { signal } = {}) => new Promise((answer, fail) => {
        dialogs.push({ title, options, signal, answer, fail });
        if (!deaf) signal?.addEventListener("abort", () => answer(undefined));
      }),
    },
  };
  return { ctx, dialogs };
}
/** A run that asks: what became of the call, and its log. */
function asking(owner: ReturnType<typeof makeOwnerQuestion>, { sessionId = "s", stopper = new AbortController() } = {}) {
  const log: string[] = [];
  let state = "open";
  void owner.end({ run: { sessionId, signal: stopper.signal }, log: (m) => void log.push(m) }, Q).then(
    () => (state = "ended"),
    (e: { code?: unknown }) => (state = String(e.code)),
  );
  return { log, stop: () => stopper.abort(), state: () => state };
}

describe("makeOwnerQuestion", () => {
  test("it asks in the session's dialog, keep first, and only \"End it\" ends the run; nothing is logged", async () => {
    const s = session();
    const owner = makeOwnerQuestion();
    owner.started(s.ctx);
    const run = asking(owner);
    await settle();
    assert.deepEqual(s.dialogs.map((d) => [d.title, d.options]), [[Q.dialog, [KEEP, END]]]);
    assert.equal(run.state(), "open");
    s.dialogs[0].answer(END);
    await settle();
    assert.deepEqual([run.state(), run.log], ["ended", []]);
  });

  const keeps: [string, (d: Dialog) => void][] = [
    ["Keep it", (d) => d.answer(KEEP)],
    ["Escape or a closed dialog", (d) => d.answer(undefined)],
    ["an answer that was not offered", (d) => d.answer("yes")],
    ["an error of the dialog", (d) => d.fail(new Error("no terminal"))],
  ];
  for (const [name, close] of keeps) {
    test(`${name}: the run waits, says once in its log why, and a stop ends the wait as any stop`, async () => {
      const s = session();
      const owner = makeOwnerQuestion();
      owner.started(s.ctx);
      const run = asking(owner);
      await settle();
      close(s.dialogs[0]);
      await settle();
      assert.deepEqual([run.state(), run.log, s.dialogs.length], ["open", [Q.waiting], 1]);
      run.stop();
      await settle();
      assert.deepEqual([run.state(), run.log.length], ["CANCELLED", 1]);
    });
  }

  for (const [name, ctx] of [
    ["no UI", session({ hasUI: false }).ctx],
    ["another session's UI", session({ id: "other" }).ctx],
    ["a context that pi has given up", { get hasUI(): boolean { throw new Error("stale"); } } as unknown as SessionContext],
  ] as const) {
    test(`${name}: nothing is asked, the log has the facts, the run waits`, async () => {
      const owner = makeOwnerQuestion();
      owner.started(ctx);
      const run = asking(owner);
      await settle();
      assert.deepEqual([run.state(), run.log], ["open", [Q.waiting]]);
      run.stop();
      await settle();
      assert.equal(run.state(), "CANCELLED");
    });
  }

  for (const deaf of [false, true]) {
    test(`a stop while it asks: CANCELLED, no log, the dialog got the run's signal${deaf ? "; also when the dialog does not hear it" : ""}`, async () => {
      const s = session({ deaf });
      const owner = makeOwnerQuestion();
      owner.started(s.ctx);
      const run = asking(owner);
      await settle();
      run.stop();
      await settle();
      assert.equal(s.dialogs[0].signal?.aborted, true);
      assert.deepEqual([run.state(), run.log], ["CANCELLED", []]);
    });
  }

  test("a run that was stopped before is not asked about", async () => {
    const s = session();
    const owner = makeOwnerQuestion();
    owner.started(s.ctx);
    const stopper = new AbortController();
    stopper.abort();
    const run = asking(owner, { stopper });
    await settle();
    assert.deepEqual([run.state(), run.log, s.dialogs.length], ["CANCELLED", [], 0]);
  });

  test("a run that asks before pi has told the session waits for it; the latest session counts", async () => {
    const [old, now] = [session(), session()];
    const owner = makeOwnerQuestion();
    const run = asking(owner);
    await settle();
    assert.deepEqual([run.state(), run.log], ["open", []]);
    owner.started(now.ctx);
    await settle();
    assert.equal(now.dialogs.length, 1);
    owner.started(old.ctx);
    asking(owner);
    await settle();
    assert.deepEqual([now.dialogs.length, old.dialogs.length], [1, 1]);
  });

  test("two runs ask at once: each has its own dialog and its own answer", async () => {
    const s = session();
    const owner = makeOwnerQuestion();
    owner.started(s.ctx);
    const [one, two] = [asking(owner), asking(owner)];
    await settle();
    assert.equal(s.dialogs.length, 2);
    s.dialogs[1].answer(END);
    s.dialogs[0].answer(KEEP);
    await settle();
    assert.deepEqual([one.state(), one.log.length, two.state(), two.log.length], ["open", 1, "ended", 0]);
    one.stop();
  });
});

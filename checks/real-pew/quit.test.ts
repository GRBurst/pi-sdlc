// Quitting pi under the real pi and the real pew, while a run is attached in the foreground: pi aborts the call, pew stops the run,
// and `src/adapter/quit.ts` takes the stop back. Each run here has one slice; a quit in a wave is in real-pew.test.ts. Every one is
// compared with a run that nobody ended.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ONE_SLICE, answer, closeAll, counted, essence, nothingLeft, pause, play, term, tipOf, told } from "./play.ts";
import type { End, Played, PlayOptions, Stop } from "./play.ts";
import { world } from "./world.ts";
import type { Pi, RunOnDisk, Terminal, World } from "./world.ts";

const RED = "implement:base:1.0";
const GREEN = "implement:base:2.0";
const quits = (...stops: Stop[]): PlayOptions => ({ plan: ONE_SLICE, stops });
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await pause();
};
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const json = (r: RunOnDisk | null, name: string): Record<string, unknown> => JSON.parse(readFileSync(join(r?.dir ?? "", name), "utf8")) as Record<string, unknown>;

/** The terminal is closed: the kernel tells pi's whole process group, pew's worker too. */
const hangup: End = (pi) => process.kill(-(pi.child.pid ?? 0), "SIGHUP");
/** Esc, and pew has stopped the run. */
const cancel = async (pi: Pi, w: World): Promise<void> => {
  await pi.ask("abort");
  await until(() => w.run()?.state === "stopped");
};
/** `/workflow`, the run, Stop, out again. */
const stopInWorkflow = async (pi: Pi, w: World): Promise<void> => {
  await pi.ask("prompt", { message: "/workflow" });
  await until(() => w.run()?.state === "stopped");
};
const inWorkflow: PlayOptions["choose"] = (options, w) =>
  options.find((x) => x === "Stop") ?? options.find((x) => x === "Back") ?? (w.run()?.state === "stopped" ? "Close" : options[0]);

describe("quitting pi with a run in the foreground", { concurrency: true }, () => {
  let whole: Promise<Played>;
  before(() => {
    whole = play({ plan: ONE_SLICE });
    whole.catch(() => undefined); // a failure is each test's to report
  });
  after(closeAll);

  /** The run went on to the same end, and only `again` was asked twice. */
  async function asWhole(cut: Played, again: readonly string[]): Promise<void> {
    const a = await whole;
    const [one, two] = [a.w.result(), cut.w.result()];
    assert.equal(two.status, "completed", two.message);
    assert.deepEqual(essence(two), essence(one));
    assert.equal(tipOf(cut), tipOf(a));
    assert.deepEqual(counted(cut.requests.flat()), counted([...a.requests.flat(), ...again]));
    assert.deepEqual({ ...two.usage?.total, agents: 0 }, { ...one.usage?.total, agents: 0 });
    nothingLeft(cut.w);
  }

  const cuts: Record<string, { readonly stops: readonly Stop[]; readonly again?: readonly string[] }> = {
    "while an agent works, and once more in the next life": { stops: [{ asked: [RED], end: term }, { asked: [GREEN], end: term }], again: [RED, GREEN] },
    "while a shell works": { stops: [{ when: "quit", args: "*commit -q -m *: Do base*" }] },
    "with a shell that ends before pew hears of it": { stops: [{ when: "shutdown", args: "*commit -q -m *: Do base*" }] },
    "while the owner is asked": { stops: [{ question: "design", end: term }] },
    "while the last command works": { stops: [{ when: "quit", args: "*branch -D *" }] },
    "by closing the terminal": { stops: [{ asked: [RED], end: hangup }], again: [RED] },
    "by the end of the input": { stops: [{ asked: [RED], end: (pi) => pi.child.stdin?.end() }], again: [RED] },
    "right after Esc": { stops: [{ asked: [RED], end: async (pi, w) => (await cancel(pi, w), term(pi, w)) }], again: [RED] },
  };
  for (const [name, { stops, again = [] }] of Object.entries(cuts)) {
    test(`${name}: the next start offers the run, and it is the one that nobody stopped`, async () => {
      const cut = await play(quits(...stops));
      assert.deepEqual(cut.states, [...stops.map(() => "interrupted"), "completed"]);
      assert.equal(cut.w.offered().length, stops.length);
      await asWhole(cut, again);
    });
  }

  // the nix check gives a terminal; a sandbox may refuse one
  const skip = process.env.TERMINAL === undefined && "no terminal";
  const ways: Record<string, { readonly endsIn?: number; leave(t: Terminal, w: World): unknown }> = {
    "Ctrl-C twice": { leave: (t) => t.type("\x03\x03") },
    // pi has given the terminal back by then, so the third is a SIGINT
    "Ctrl-C a third time, once pew has stopped the run": { endsIn: 2_000, leave: async (t, w) => {
      t.type("\x03\x03");
      await until(() => w.run()?.state === "stopped");
      await wait(200); // pew tells it once it is on disk
      t.type("\x03");
      await t.sees("^C");
    } },
    "closing the window": { leave: (t) => t.close() },
  };
  for (const [name, { endsIn, leave }] of Object.entries(ways)) {
    test(`in a terminal, ${name}: the next start offers the run, and it completes`, { skip }, async () => {
      let ended = false;
      const w = await world({ ...(endsIn === undefined ? {} : { endsIn }), approve: (prompt) => !prompt.includes("critical"), script: (r) => (ended ? answer(r, ONE_SLICE) : new Promise(() => undefined)) });
      try {
        const t = w.terminal();
        await t.sees("(local) fast"); // the line below the input: pi reads it now
        t.type("/sdlc-hybrid Add a context flag");
        await t.sees("Add a context flag");
        t.type("\r");
        await until(() => w.requests.length > 0);
        await leave(t, w);
        await t.exited;
        assert.equal(w.run()?.state, "interrupted");
        ended = true;
        const pi = w.start();
        await w.until("the end of the run", pi, () => ["completed", "failed", "stopped"].includes(w.run()?.state ?? ""));
        assert.deepEqual([w.offered().length, w.result().status], [1, "completed"], w.result().message);
      } finally {
        await w.close();
      }
    });
  }

  const finals: Record<string, PlayOptions> = {
    "Stop in /workflow, then a quit": { ...quits({ asked: [RED], end: async (pi, w) => (await stopInWorkflow(pi, w), term(pi, w)) }), choose: inWorkflow },
    "Esc, then a quit 11 s later": quits({ asked: [RED], end: async (pi, w) => (await cancel(pi, w), await wait(11_000), term(pi, w)) }),
    "Esc, then a new session at once": quits({ asked: [RED], end: async (pi, w) => (await cancel(pi, w), await pi.ask("new_session"), term(pi, w)) }),
  };
  for (const [name, options] of Object.entries(finals)) {
    test(`${name}: the run stays stopped`, async () => {
      const { w, states, requests } = await play(options);
      await w.lives[1].ask("get_state"); // its session has started
      assert.deepEqual([states, w.run()?.state, w.offered()], [["stopped", "stopped"], "stopped", []]);
      assert.deepEqual(requests[1], []);
    });
  }

  test("a run that completed just before the quit stays as it is", async () => {
    const { w } = await play({ plan: ONE_SLICE });
    term(w.lives[0], w);
    await w.lives[0].exited;
    assert.equal(w.run()?.state, "completed");
    await w.start().ask("get_state");
    assert.deepEqual([w.run()?.state, w.offered()], ["completed", []]);
  });

  test("a new session: the run waits in the one it was begun in, and goes on when that is opened again", async () => {
    let left = false;
    const cut = await play({ plan: ONE_SLICE, hold: async (r, w) => {
      if (told(r) !== RED || left) return;
      left = true;
      const [pi] = w.lives;
      const { data } = await pi.ask("get_state");
      await pi.ask("new_session");
      assert.equal(w.run()?.state, "interrupted");
      await pi.ask("switch_session", { sessionPath: (data as { sessionFile: string }).sessionFile });
      await new Promise(() => undefined); // the call that was cut
    } });
    assert.equal(cut.w.offered().length, 1);
    await asWhole(cut, [RED]);
  });

  test("the run is left as a crash leaves it: the same fields, no error, still attached", async () => {
    const [quit, crash] = await Promise.all([term, undefined].map(async (end) => {
      const { w } = await play(quits({ asked: [RED], ...(end === undefined ? {} : { end }) }));
      const [run] = w.offered();
      const { delivery, ...state } = json(run, "state.json");
      const { toolCallId: _id, ...how } = delivery as Record<string, unknown>;
      return { delivery: how, state: state.state, fields: Object.keys(state).sort() };
    }));
    assert.deepEqual(quit, crash);
    assert.deepEqual([quit.state, quit.delivery], ["interrupted", { mode: "foreground", state: "attached" }]);
  });
});

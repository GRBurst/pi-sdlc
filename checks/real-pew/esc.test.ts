// Esc under the real pi and the real pew, while a run is attached in the foreground (0.6, stop.md part A): the run is kept at once, and the
// transcript says how to go on with it and how to end it. Every way it names is walked here, and so are those that it says do not work. Also
// Pause in `/workflow` and "Abort workflow" after a provider error. Each run has one slice; Esc in a wave is in real-pew.test.ts, a quit
// after Esc and Stop in `/workflow` are in quit.test.ts.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { waits } from "../../packages/pi-sdlc/src/core/stopped-run.ts";
import { ONE_SLICE, answer, asWhole, closeAll, play, term, told, until, wait } from "./play.ts";
import type { End, Played, PlayOptions } from "./play.ts";
import { world } from "./world.ts";
import type { Answer, Pi, Terminal, World, WorldOptions } from "./world.ts";

const RED = "implement:base:1.0";
const NEVER = new Promise<never>(() => undefined);
/** A provider's error. No `Error`: its stack may hold a word like "listOnTimeout", and pi would try again by itself. */
const QUOTA = "quota";
const [ESC, ENTER] = ["\x1b", "\r"];
const HAS_ENDED = ["completed", "failed", "stopped"];
const waitsOf = (w: World): string => waits({ slug: "add-a-context-flag", runId: w.run()?.runId ?? "?" });
/** The place of a text in what a model was sent; fails when it is not there. */
function place(request: string, text: string): number {
  const at = request.indexOf(JSON.stringify(text).slice(1, -1));
  assert.notEqual(at, -1, `${text}\nis not in\n${request}`);
  return at;
}

describe("Esc with a run in the foreground", { concurrency: true }, () => {
  let whole: Promise<Played>;
  before(() => {
    whole = play({ plan: ONE_SLICE });
    whole.catch(() => undefined); // a failure is each test's to report
  });
  after(closeAll);

  /** A world in which the first requests to the implementer get `first`; a failure has its log. */
  async function inWorld(options: Omit<WorldOptions, "script">, first: readonly (() => Promise<Answer>)[], body: (w: World, asked: () => boolean) => Promise<void>): Promise<void> {
    let asked = 0;
    const w = await world({ approve: (prompt) => !prompt.includes("critical"), ...options, script: (r) => {
      return told(r) === RED && asked < first.length ? first[asked++]() : answer(r, ONE_SLICE);
    } });
    try {
      await body(w, () => asked > 0);
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}\n${w.log()}`, { cause: e });
    } finally {
      await w.close();
    }
  }

  test("nothing is sent to the model; its next request has, after pew's words, that the run waits and what to leave alone", () => inWorld({}, [() => NEVER], async (w, asked) => {
    const pi = w.start();
    w.launch(pi, "Add a context flag");
    await until(asked);
    await pi.ask("abort");
    assert.equal(w.run()?.state, "interrupted");
    const { length } = w.main;
    await wait(1_000);
    assert.equal(w.main.length, length, "no turn");
    await pi.ask("prompt", { message: "What now?" });
    await until(() => w.main.length > length);
    assert.ok(w.main[length].indexOf("CANCELLED") < place(w.main[length], waitsOf(w)));
  }));

  test("pi is killed right after Esc: the next start offers the run, and it completes", async () => {
    const cut = await play({ plan: ONE_SLICE, stops: [{ asked: [RED], end: async (pi) => (await pi.ask("abort"), pi.child.kill("SIGKILL")) }] });
    assert.deepEqual([cut.states, cut.w.offered().length], [["interrupted", "completed"], 1]);
    asWhole(await whole, cut, [RED]);
  });

  /** `/workflow`, the run, this action, out again; resolves with what pew says to it. */
  function picker(): { choose: (options: readonly string[]) => string; act(pi: Pi, label: string): Promise<string[]> } {
    let label: string | null = null;
    return {
      choose(options) {
        const wanted = options.find((x) => x === label);
        if (wanted !== undefined) label = null;
        return wanted ?? options.find((x) => (label === null ? x === "Close" || x === "Back" : false)) ?? options[0];
      },
      async act(pi, wanted) {
        const { length } = pi.records;
        label = wanted;
        await pi.ask("prompt", { message: "/workflow" });
        await until(() => label === null);
        await wait(500);
        return pi.records.slice(length).filter((r) => r.method === "notify").map((r) => String(r.message));
      },
    };
  }

  test("the owner does not want the run any more: no use to say so in this session; after the next start and Skip, Stop ends it for good, and Delete removes it", async () => {
    const { choose, act } = picker();
    await inWorld({ choose, skips: true }, [() => NEVER], async (w, asked) => {
      const pi = w.start();
      w.launch(pi, "Add a context flag");
      await until(asked);
      await pi.ask("abort");
      assert.match((await act(pi, "Resume")).join("\n"), /Unknown workflow run/);
      assert.match((await act(pi, "Stop")).join("\n"), /the run is no longer available/);
      assert.equal(w.run()?.state, "interrupted");
      term(pi, w);
      await pi.exited;
      const next = w.start();
      await next.ask("get_state"); // its session has started
      assert.deepEqual([w.offered().length, w.run()?.state], [1, "interrupted"]);
      await act(next, "Stop");
      assert.equal(w.run()?.state, "stopped");
      term(next, w);
      await next.exited;
      const last = w.start();
      await last.ask("get_state");
      assert.deepEqual([w.offered().length, w.run()?.state], [1, "stopped"], "not offered again");
      await act(last, "Delete");
      assert.deepEqual([w.runs(), w.box.git(w.repo)("branch", "--list", "pi-extensible-workflows/*")], [[], ""]);
    });
  });

  /** Pause in `/workflow` while the implementer works. Its answer comes then, and the run is paused. */
  function paused(then: End): PlayOptions {
    let wants = "Pause";
    return {
      plan: ONE_SLICE,
      stops: [{ asked: [], end: async (pi, w) => {
        await until(() => w.run()?.state === "paused");
        wants = "Resume";
        await then(pi, w);
      } }],
      hold: async (r, w, life) => {
        if (told(r) !== RED || life > 1) return;
        await w.lives[0].ask("prompt", { message: "/workflow" });
        await until(() => w.run()?.state !== "running");
      },
      choose: (options, w) => options.find((x) => x === wants) ?? options.find((x) => x === "Back") ?? (w.run()?.state === "running" === (wants === "Pause") ? options[0] : "Close"),
    };
  }
  const afterPause: Record<string, End> = {
    "a quit": term,
    "Esc and a quit": async (pi, w) => (await pi.ask("abort"), term(pi, w)),
  };
  for (const [name, end] of Object.entries(afterPause)) {
    test(`Pause in /workflow while an agent works, then ${name}: the run completes, and no agent is asked twice`, async () => {
      const cut = await play(paused(end));
      assert.deepEqual([cut.states, cut.w.offered().length], [["interrupted", "completed"], 1]);
      asWhole(await whole, cut, []);
    });
  }

  test("two runs in a session, each ended with Esc: both are kept, and both complete", async () => {
    let life = 1;
    const w = await world({
      approve: (prompt) => !prompt.includes("critical"),
      script: (r) => (life === 1 && told(r) === RED ? NEVER : answer(r, ONE_SLICE)),
    });
    try {
      const pi = w.start();
      const states = (): string[] => w.runs().map((r) => r.state);
      for (const [n, task] of ["Add a context flag", "Add a second flag"].entries()) {
        w.launch(pi, task);
        await until(() => w.requests.filter((r) => told(r) === RED).length > n);
        await pi.ask("abort");
        assert.deepEqual(states(), Array(n + 1).fill("interrupted"));
      }
      term(pi, w);
      await pi.exited;
      life = 2;
      await w.until("the end of both runs", w.start(), () => states().every((s) => HAS_ENDED.includes(s)));
      assert.deepEqual([states(), w.offered().length], [["completed", "completed"], 2]);
    } finally {
      await w.close();
    }
  });

  // the nix check gives a terminal; a sandbox may refuse one
  const skip = process.env.TERMINAL === undefined && "no terminal";

  const inTerminal = (options: Omit<WorldOptions, "script">, first: readonly (() => Promise<Answer>)[], body: (t: Terminal, w: World) => Promise<void>): Promise<void> =>
    inWorld(options, first, async (w, asked) => {
      const t = w.terminal();
      await t.sees("(local) fast"); // the line below the input: pi reads it now
      await enters(t, "/sdlc-hybrid Add a context flag");
      await until(asked);
      await body(t, w);
    });
  /** Types it, and goes on once pi has drawn `shows` since. */
  async function types(t: Terminal, keys: string, shows: string): Promise<void> {
    const from = t.drawn();
    t.type(keys);
    await t.sees(shows, from);
  }
  async function enters(t: Terminal, text: string): Promise<void> {
    await types(t, text, text);
    t.type(ENTER);
  }
  /** `/workflow`, the run's actions, the n-th of them from 0 on. */
  async function acts(t: Terminal, n: number, label: string): Promise<void> {
    const from = t.drawn();
    await enters(t, "/workflow");
    await t.sees("a menu", from);
    await types(t, "a", label);
    await types(t, "j".repeat(n), `→ ${label}`);
    t.type(ENTER);
  }
  /** Out of `/workflow`, which comes back after an action. */
  async function leaves(t: Terminal): Promise<void> {
    await t.sees("a menu", t.drawn());
    await types(t, ESC, "(local) fast");
  }
  /** The owner loads the session again in the same pi and resumes the run, which then ends as the one that nobody stopped. */
  async function reloads(t: Terminal, w: World): Promise<void> {
    await wait(2_000); // pi refuses it while the model's answer is not at its end
    await enters(t, "/reload");
    await until(() => w.offered().length === 1);
    assert.equal(w.offered()[0].state, "interrupted");
    await until(() => HAS_ENDED.includes(w.run()?.state ?? ""));
    asWhole(await whole, { w, requests: [w.requests.map(told)] }, [RED]);
  }

  test("in a terminal: it says that the run waits; /reload and Resume go on with it", { skip }, () => inTerminal({}, [() => NEVER], async (t, w) => {
    t.type(ESC);
    await t.sees("waits. It is not over");
    assert.equal(w.run()?.state, "interrupted");
    await reloads(t, w);
  }));

  test("in a terminal, Escape again and again: the same", { skip }, () => inTerminal({}, [() => NEVER], async (t, w) => {
    for (let i = 0; i < 4; i++) {
      t.type(ESC);
      await wait(60);
    }
    await t.sees("waits. It is not over");
    t.type(ESC);
    await reloads(t, w);
  }));

  test("in a terminal, the owner does not want the run any more: /reload, Skip, Stop in /workflow; neither a quit nor the next start brings it back", { skip }, () =>
    inTerminal({ skips: true }, [() => NEVER], async (t, w) => {
      t.type(ESC);
      await t.sees("waits. It is not over");
      await enters(t, "/reload");
      await until(() => w.offered().length === 1);
      await t.sees("Reloaded");
      await acts(t, 1, "Stop");
      await t.sees("This cannot be undone.");
      t.type(ENTER);
      await leaves(t);
      assert.equal(w.run()?.state, "stopped");
      t.type("\x03\x03");
      await t.exited;
      await w.start().ask("get_state"); // its session has started
      assert.deepEqual([w.run()?.state, w.offered().length], ["stopped", 1]);
    }));

  test("in a terminal, \"Abort workflow\" after a provider error, also by Escape: kept in the same way, and the model is told at once", { skip }, () =>
    inTerminal({}, [() => Promise.reject(QUOTA)], async (t, w) => {
      await t.sees("Abort workflow");
      const { length } = w.main;
      t.type(ESC);
      await t.sees("waits. It is not over");
      await until(() => w.main.length > length);
      place(w.main[length], waitsOf(w));
      await t.sees("Noted.");
      await reloads(t, w);
    }));

  test("in a terminal, the same in a run that was moved to the background, which hangs on no call any more", { skip }, () => {
    let fail: (e: string) => void = () => undefined;
    return inTerminal({}, [() => new Promise((_, no) => (fail = no))], async (t, w) => {
      await acts(t, 1, "Move to background");
      await leaves(t);
      await t.sees("Noted.");
      fail(QUOTA);
      await t.sees("Abort workflow");
      const { length } = w.main;
      t.type(ESC);
      await until(() => w.main.length > length);
      place(w.main[length], waitsOf(w));
      assert.equal(w.run()?.state, "interrupted");
      await reloads(t, w);
    });
  });
});

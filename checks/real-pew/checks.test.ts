// The repository's own check at launch, under the real pi: `/sdlc-hybrid` runs it before any model is asked, shows that it runs, and
// whatever ends it, Esc, a quit or a closed window, leaves no process, no worktree and no launch directory.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LaunchCall } from "../../packages/pi-sdlc/src/core/launch.ts";
import { ONE_SLICE, answer, pause, term } from "./play.ts";
import { world } from "./world.ts";
import type { Terminal, World } from "./world.ts";

const LAUNCH = "/sdlc-hybrid Add a context flag";
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await pause();
};
const silent = (): Promise<never> => new Promise(() => undefined);

/** A repository that names `suiteCheck`; each run of it adds its pid to a file. */
async function checked(suiteCheck: string, choose?: (options: readonly string[]) => string) {
  const files = { ".pi-sdlc/checks.json": JSON.stringify({ version: 1, suiteCheck: `echo $$ >>"$TMPDIR/pids"; ${suiteCheck}` }) };
  const w = await world({ script: silent, files, ...(choose === undefined ? {} : { choose }) });
  const pids = (): string[] => {
    const file = join(w.box.base, "tmp", "pids");
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
  };
  const launches = join(w.box.home, ".pi", "agent", "pi-sdlc", "launch");
  const nothingLeft = (): void => {
    assert.deepEqual(pids().filter((pid) => existsSync(join("/proc", pid))), []);
    assert.deepEqual(readdirSync(launches), []);
    assert.equal(w.box.git(w.repo)("worktree", "list").split("\n").length, 1);
    assert.deepEqual([w.requests, w.run()], [[], null]);
  };
  return { w, pids, launches, nothingLeft };
}

describe("the repository's check at launch", { concurrency: true }, () => {
  test("green: its verdict is in the call, its worktree is gone, and then the first model is asked", async () => {
    const { w, launches, pids } = await checked('test "$(git rev-parse HEAD)" != "" && test ! -e ignored');
    try {
      const pi = w.start();
      w.launch(pi, "Add a context flag");
      await w.until("the first request", pi, () => w.requests.length > 0);
      const [nonce] = readdirSync(launches);
      const { call } = JSON.parse(readFileSync(join(launches, nonce, "call.json"), "utf8")) as { call: LaunchCall };
      assert.deepEqual([call.args.suite?.verdict, call.args.suite?.head], ["green", w.box.git(w.repo)("rev-parse", "HEAD")]);
      assert.deepEqual([pids().length, existsSync(join(launches, nonce, "suite"))], [1, false]);
    } finally {
      await w.close();
    }
  });

  test("green: a whole run: no baseline, the command after the slice, and never the planner's own suite check", async () => {
    const files = { ".pi-sdlc/checks.json": JSON.stringify({ version: 1, suiteCheck: 'pwd >>"$TMPDIR/ran"' }) };
    const w = await world({ files, approve: (prompt) => !prompt.includes("critical"), script: (r) => answer(r, { ...ONE_SLICE, suiteCheck: "false" }) });
    try {
      const pi = w.start();
      w.launch(pi, "Add a context flag");
      await w.until("the end of the run", pi, () => ["completed", "failed", "stopped"].includes(w.run()?.state ?? ""));
      assert.equal(w.result().status, "completed", w.result().message);
      assert.deepEqual(w.kept().match(/(?:baseline|suite):base:0/g), ["suite:base:0"]);
      const [first, ...later] = readFileSync(join(w.box.base, "tmp", "ran"), "utf8").trimEnd().split("\n");
      assert.match(first, /\/pi-sdlc\/launch\/[^/]+\/suite$/);
      assert.ok(later.length === 1 && later[0].includes("/worktrees/"), later.join(" ")); // a baseline would be one more
    } finally {
      await w.close();
    }
  });

  for (const anyway of [false, true]) {
    test(`red, and the owner ${anyway ? "starts anyway: the run has the output" : "does not start: no model is asked"}`, async () => {
      const { w, launches, nothingLeft } = await checked("echo leaks: spec.md; exit 1", (options) => (anyway && options.find((o) => o.startsWith("Start anyway"))) || options[0]);
      try {
        const pi = w.start();
        await pi.ask("get_state");
        if (!anyway) {
          await pi.ask("prompt", { message: LAUNCH });
          await w.until("the answer", pi, () => pi.records.some((r) => String(r.message).includes("not started: the repository's check is red")));
          return nothingLeft();
        }
        w.launch(pi, "Add a context flag");
        await w.until("the first request", pi, () => w.requests.length > 0);
        assert.equal(readFileSync(join(launches, readdirSync(launches)[0], "suite.txt"), "utf8"), "leaks: spec.md\n");
      } finally {
        await w.close();
      }
    });
  }

  test("pi is told to end while the check runs: nothing is left", async () => {
    const { w, pids, nothingLeft } = await checked("sleep 600");
    try {
      const pi = w.start();
      w.launch(pi, "Add a context flag");
      await w.until("the check", pi, () => pids().length > 0);
      term(pi, w);
      await pi.exited;
      nothingLeft();
    } finally {
      await w.close();
    }
  });

  // the nix check gives a terminal; a sandbox may refuse one
  const skip = process.env.TERMINAL === undefined && "no terminal";
  const RUNNING = "The repository's check is running";
  const inTerminal = async (then: (t: Terminal, w: World, pids: () => string[]) => Promise<void>): Promise<void> => {
    const { w, pids, nothingLeft } = await checked("sleep 600");
    try {
      const t = w.terminal();
      await t.sees("(local) fast"); // the line below the input: pi reads it now
      t.type(LAUNCH);
      await t.sees("Add a context flag");
      t.type("\r");
      await t.sees(RUNNING);
      await until(() => pids().length > 0);
      await then(t, w, pids);
      nothingLeft();
    } finally {
      await w.close();
    }
  };

  test("in a terminal, Esc stops it, and pi goes on", { skip }, () => inTerminal(async (t) => {
    await t.sees("of at most 15 min"); // the footer
    t.type("\x1b");
    await t.sees("not started: you stopped the repository's check");
  }));

  test("in a terminal, the dialog closed and another launch typed, then Ctrl-C twice: pi ends, and the other never begins", { skip }, () => inTerminal(async (t, _w, pids) => {
    t.type("\r"); // keep checking
    t.type("/sdlc-hybrid Another task");
    await t.sees("Another task");
    t.type("\r");
    await new Promise((done) => setTimeout(done, 500));
    t.type("\x03\x03");
    await t.exited;
    assert.equal(pids().length, 1);
  }));

  test("in a terminal, the window is closed: pi ends, and the check with it", { skip }, () => inTerminal(async (t) => {
    t.close();
    await t.exited;
  }));
});

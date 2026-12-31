// The repository's own check at launch, under the real pi: `/sdlc-hybrid` runs it before any model is asked, shows that it runs, and
// whatever ends it, Esc, a quit or a closed window, leaves no process, no worktree and no launch directory.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LaunchCall } from "../../packages/pi-sdlc/src/core/launch.ts";
import { ONE_SLICE, answer, pause, term } from "./play.ts";
import { world } from "./world.ts";
import type { Pi, Terminal, World } from "./world.ts";

const LAUNCH = "/sdlc-hybrid Add a context flag";
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await pause();
};
const silent = (): Promise<never> => new Promise(() => undefined);

/** A repository that names `suiteCheck`; each run of it adds its pid to a file. */
async function checked(suiteCheck: string, choose?: (options: readonly string[]) => string, more: Readonly<Record<string, string>> = {}) {
  const files = { ".pi-sdlc/checks.json": JSON.stringify({ version: 1, suiteCheck: `echo $$ >>"$TMPDIR/pids"; ${suiteCheck}` }), ...more };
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

  // pi asks for trust because of a file like this one; in RPC mode it cannot, so without a saved answer the project is not trusted
  const UNTRUSTED = { ".pi/settings.json": "{}" };
  const dialogs = (pi: Pi) => pi.records.filter((r) => r.type === "extension_ui_request" && r.method === "select").map((r) => ({ title: String(r.title), options: r.options }));

  test("a project that pi does not trust: the owner is asked with the whole command, and without his word it does not run", async () => {
    const { w, pids, nothingLeft } = await checked(`true ${"x".repeat(400)}; echo the end`, undefined, UNTRUSTED);
    try {
      const pi = w.start();
      await pi.ask("get_state");
      await pi.ask("prompt", { message: LAUNCH });
      await w.until("the end of the launch", pi, () => w.requests.length > 0 || pi.records.some((r) => String(r.message).includes("not started: you did not let the repository's check run")));
      const [asked, ...more] = dialogs(pi);
      assert.deepEqual([asked.options, more], [["Do not start", "Run it"], []]);
      assert.ok(asked.title.includes(`\nRepository: ${w.repo}\nCommand: echo $$ >>`) && asked.title.endsWith("x; echo the end"), asked.title);
      assert.deepEqual(pids(), []);
      nothingLeft();
    } finally {
      await w.close();
    }
  });

  test("a project that the owner has declined (--no-approve): it runs once he allows it, and the run begins", async () => {
    const { w, pids } = await checked("true", (options) => options.find((o) => o === "Run it") ?? options[0]);
    try {
      const pi = w.start("--no-approve");
      w.launch(pi, "Add a context flag");
      await w.until("the first request", pi, () => w.requests.length > 0);
      assert.match(dialogs(pi)[0].title, /^pi does not trust this project/);
      assert.equal(pids().length, 1);
    } finally {
      await w.close();
    }
  });

  for (const mode of ["print", "json"] as const) {
    test(`${mode} mode: refused with the reason on stderr and exit code 1, and the check does not run`, async () => {
      const { w, pids, launches } = await checked("true");
      try {
        const { code, stderr } = await w.once(mode, "Add a context flag");
        assert.equal(code, 1);
        assert.match(stderr, /^sdlc-hybrid: cannot start: in this mode pi ends before a run can begin; launch in the terminal, in pi-web or in RPC mode\n$/m);
        assert.deepEqual([pids(), existsSync(launches), w.main, w.run()], [[], false, [], null]);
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

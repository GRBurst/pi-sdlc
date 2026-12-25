// A run that is ended and resumed (0.5, resume.md D1; amendments A1 to A8): the real machine, run loop, waves, record and interpreter
// over a fake pew whose journal outlives the process (slice-world.ts). Ended after every single effect in turn, a run must end as the
// one that nobody ended, and no model or shell may be asked for what it has answered. The same under pew itself: checks/real-pew.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SdlcConfig } from "../src/core/config.ts";
import type { Effect, EffectResult, SdlcResult, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { pewDisk } from "./support/fake-pew.ts";
import type { PewDisk } from "./support/fake-pew.ts";
import { keyOf, slice } from "./support/sim.ts";
import type { Policy } from "./support/sim.ts";
import { Killed, asking, makeWorld } from "./support/slice-world.ts";
import type { World, WorldOptions } from "./support/slice-world.ts";

async function scratch(use: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), "sdlc-resume-"));
  try {
    await use(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const SERIAL: TddPlan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
const WAVE: TddPlan = { slices: [slice("alpha"), slice("beta"), slice("gamma")], suiteCheck: "npm test" };
const TIMED_OUT: EffectResult = { ok: false, code: "AGENT_TIMEOUT", message: "timed out" };

/** Alpha asks the guardian in its red turn; the first turn of beta fails. */
const eventful = (): Policy => {
  const asks = asking({ "implement:alpha:0": [0] });
  return (e, key, nth) => (key === "implement:beta:0" && nth === 0 ? TIMED_OUT : asks(e, key, nth));
};

interface Ended {
  readonly result: string;
  readonly ledger: string;
  readonly worlds: World[];
}
/** The run in as many lives as `stops` say, on one disk: each but the last must be ended by its stop. */
async function lives(o: Partial<WorldOptions>, stops: readonly Partial<WorldOptions>[], change: Partial<WorldOptions> = {}): Promise<Ended> {
  let ended!: Ended;
  await scratch(async (tmp) => {
    const disk: PewDisk = pewDisk();
    const worlds: World[] = [];
    for (const stop of stops) {
      const w = makeWorld({ tmp, pew: { disk, name: `p${String(worlds.length)}` }, ...o, ...stop });
      worlds.push(w);
      await assert.rejects(w.run(), (e) => e instanceof Killed || (e as { code?: unknown }).code === "CANCELLED");
    }
    const last = makeWorld({ tmp, pew: { disk, name: "last" }, ...o, ...change });
    worlds.push(last);
    const result = JSON.stringify(await last.run()).replaceAll(tmp, "<tmp>"); // it names the launch dir
    ended = { result, ledger: await readFile(join(last.launchDir, "ledger.json"), "utf8").catch(() => ""), worlds };
  });
  return ended;
}
const resultOf = ({ result }: Ended): SdlcResult => JSON.parse(result) as SdlcResult;

/** What ran in all lives, without the phases, which every life names again. */
const ran = ({ worlds }: Ended): string[] => worlds.flatMap((w) => w.interpreted.filter((x) => x.effect.kind !== "phase").map((x) => keyOf(x.effect))).sort();
/** The turns that a model was asked for. */
const turns = ({ worlds }: Ended): string[] => worlds.flatMap((w) => w.log?.setups.map((s) => `${String(s.token)} ${String(s.turn)}`) ?? []).sort();
const more = (xs: readonly string[], than: readonly string[]): string[] => {
  const left = [...than];
  return xs.filter((x) => {
    const i = left.indexOf(x);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
};

for (const [name, plan] of [["two slices one after the other", SERIAL], ["three slices of one wave", WAVE]] as const) {
  describe(`${name}, with a consult and a failed turn, killed after each effect in turn`, async () => {
    const whole = await lives({ plan, policy: eventful() }, []);
    const recorded = whole.worlds[0].asked.length;
    const live = whole.worlds[0].interpreted.length;

    test("the undisturbed run reaches all of it", () => {
      const r = resultOf(whole);
      assert.equal(r.status, "completed", r.message);
      assert.equal(r.slices.find((s) => s.id === "beta")?.attempts, 2);
      assert.ok(turns(whole).some((t) => t.includes("guardian")));
      assert.ok(recorded > 60 && live > 60, `${String(recorded)} ${String(live)}`);
    });

    test("after its outcome was recorded: the same result and ledger, nothing runs twice, no worktree is entered for a replay", async () => {
      for (let n = 1; n <= recorded; n++) {
        const cut = await lives({ plan, policy: eventful() }, [{ killRecorded: (_e, i) => i === n }]);
        const at = `killed after ${String(n)}: ${keyOf(cut.worlds[0].asked[n - 1].effect)}`;
        assert.equal(cut.result, whole.result, at);
        assert.equal(cut.ledger, whole.ledger, at);
        assert.deepEqual(turns(cut), turns(whole), at);
        const again = more(ran(cut), ran(whole));
        assert.ok(again.length <= (plan === WAVE ? 2 : 0), `${at}: ${again.join(", ")}`); // in a wave the siblings' effects in flight
        const { asked, ctx } = cut.worlds[1];
        const entered = ctx.trace.filter((t) => t.startsWith("withWorktree")).length;
        assert.equal(entered, asked.filter((x) => !x.replayed && "worktree" in x.effect && x.effect.worktree !== null).length, at);
      }
    });

    test("before its outcome was recorded, after pew had it: the same, and that one effect is asked for again", async () => {
      for (let n = 1; n <= live; n++) {
        const cut = await lives({ plan, policy: eventful() }, [{ killAfter: (_e, i) => i === n }]);
        const last = cut.worlds[0].interpreted[n - 1].effect;
        const at = `killed after ${String(n)}: ${keyOf(last)}`;
        assert.equal(cut.result, whole.result, at);
        assert.equal(cut.ledger, whole.ledger, at);
        const again = more(turns(cut), turns(whole));
        assert.ok(again.every((x) => x.startsWith("r1:beta-a0")), `${at}: ${again.join(", ")}`); // pew keeps no failed turn
        assert.ok(again.length <= (plan === WAVE || keyOf(last) === "implement:beta:0" ? 1 : 0), at);
      }
    });
  });
}

test("one effect per life: the run ends as the undisturbed one, no turn is asked for twice", async () => {
  const o = { plan: SERIAL, policy: eventful() };
  const whole = await lives(o, []);
  const steps = whole.worlds[0].asked.length;
  const cut = await lives(o, Array.from({ length: steps }, () => ({ killRecorded: (_e: Effect, _n: number, replayed: boolean) => !replayed })));
  assert.equal(cut.result, whole.result);
  assert.equal(cut.ledger, whole.ledger);
  assert.deepEqual(turns(cut), turns(whole));
  assert.deepEqual(ran(cut), ran(whole));
});

test("a session that goes on after a resume has its turns again, in order; one that has ended is not touched", async () => {
  const cut = await lives({ plan: SERIAL, policy: eventful() }, [{ killRecorded: (e) => keyOf(e) === "red-check:beta:1" }]);
  const [first, last] = cut.worlds.map((w) => w.ctx.handleTrace);
  assert.ok(first.includes("send alpha-a0 @slice-alpha") && first.includes("send guardian-g1 @-"));
  assert.deepEqual(last, ["create beta-a1 @slice-beta", "send beta-a1 @slice-beta", "send beta-a1 @slice-beta"], "the red turn, which pew answers, then the green one");
  assert.deepEqual(cut.worlds[1].log?.replayed, ["function-handle/slice-beta/beta-a1/turn:1"]);
});

test("a worktree of an earlier life loses the locks of a git that was killed, before the first effect in it; in the run's first life nothing is removed", async () => {
  for (const resumed of [true, false]) {
    let seen: boolean[] = [];
    let lock = "";
    const world = (w: Partial<WorldOptions>): Partial<WorldOptions> => ({ ...w, policy: (e) => {
      if (keyOf(e) === "check:beta:0") seen.push(existsSync(lock));
      return undefined;
    } });
    const plant = (e: Effect): boolean => {
      if (keyOf(e) !== "red-check:beta:0" || lock !== "") return false;
      assert.ok(e.kind === "shell");
      return true;
    };
    await scratch(async (tmp) => {
      const disk = pewDisk();
      const w1 = makeWorld({ tmp, plan: SERIAL, pew: { disk, name: "p1" }, ...world({ killRecorded: (e) => {
        if (!plant(e)) return false;
        const at = w1.refs["slice-beta"].path;
        const gitDir = join(tmp, "gitdir");
        mkdirSync(at, { recursive: true });
        mkdirSync(gitDir);
        writeFileSync(join(at, ".git"), `gitdir: ${gitDir}\n`);
        lock = join(gitDir, "index.lock");
        writeFileSync(lock, "");
        return resumed;
      } }) });
      if (resumed) {
        await assert.rejects(w1.run(), Killed);
        seen = [];
        assert.equal((await makeWorld({ tmp, plan: SERIAL, pew: { disk, name: "p2" }, ...world({}) }).run()).status, "completed");
      } else assert.equal((await w1.run()).status, "completed");
    });
    assert.deepEqual(seen, [!resumed]);
  }
});

describe("a configuration that was changed while the run was ended", () => {
  const changed = (change: (cfg: SdlcConfig) => void): SdlcConfig => {
    const cfg = defaultConfig();
    change(cfg);
    return cfg;
  };
  const stopAt = (key: string): Partial<WorldOptions> => ({ killRecorded: (e) => keyOf(e) === key });

  test("another time limit, model or prompt is no other step: the run goes on", async () => {
    const o = { plan: SERIAL, policy: eventful() };
    const cfg = changed((c) => {
      c.timeouts.checkMs *= 2;
      c.timeouts.agentMs += 1;
      for (const alias of Object.keys(c.aliases)) c.aliases[alias] = c.aliases["sdlc-hybrid-implementCloud"];
    });
    const [whole, cut] = [await lives(o, []), await lives(o, [stopAt("commit:beta:1")], { cfg })];
    assert.equal(resultOf(cut).status, "completed", resultOf(cut).message);
    assert.deepEqual(resultOf(cut).slices.map((s) => [s.id, s.attempts]), resultOf(whole).slices.map((s) => [s.id, s.attempts]));
    assert.deepEqual(turns(cut), turns(whole));
  });

  // [what was changed, the plan, the last step before the stop, the change, the two steps]
  for (const [what, plan, at, change, steps] of [
    ["no cleanup any more, after the cleanup was committed", SERIAL, "cleanup-commit:-:0", (c: SdlcConfig) => void (c.workflows.hybrid.finalizeCleanup = false), [/agent cleanup:-:0/, /shell caller:-:0/]],
    ["fewer slices at once, after a wave", WAVE, "commit:alpha:0", (c: SdlcConfig) => void (c.slices.maxParallel = 2), [/runWave 0 \(alpha, beta, gamma\)/, /runWave 0 \(alpha, beta\)/]],
  ] as const) {
    test(`${what}: the run ends failed, names the recorded step and its own, and nothing ran`, async () => {
      const cut = await lives({ plan }, [stopAt(at)], { cfg: changed(change) });
      const r = resultOf(cut);
      assert.equal(r.status, "failed");
      for (const step of steps) assert.match(r.message, step);
      assert.match(r.message, /the configuration or the build changed since the run began/);
      assert.ok(r.worktrees.length > 0, "the worktrees are named: the work is in them");
      const last = cut.worlds[1];
      assert.deepEqual(last.interpreted.filter((x) => x.effect.kind !== "phase"), []);
      assert.deepEqual(last.log?.setups, []);
    });
  }
});

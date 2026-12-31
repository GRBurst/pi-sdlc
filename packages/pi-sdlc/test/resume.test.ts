// A run that is ended and resumed (0.5, resume.md D1; amendments A1 to A8): the real machine, run loop, waves, record and interpreter
// over a fake pew whose journal outlives the process (slice-world.ts). Ended after every single effect in turn, a run must end as the
// one that nobody ended, and no model or shell may be asked for what it has answered. The same under pew itself: checks/real-pew.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepOf } from "../src/adapter/effect-record.ts";
import type { RecordedEffect } from "../src/adapter/effect-record.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import type { Effect, EffectResult, SdlcResult, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { workflowError } from "./support/fake-ctx.ts";
import { pewDisk } from "./support/fake-pew.ts";
import type { PewDisk } from "./support/fake-pew.ts";
import { fileDiff, keyOf, shell, slice, staged } from "./support/sim.ts";
import type { Policy } from "./support/sim.ts";
import { Killed, asking, keptOn, makeWorld } from "./support/slice-world.ts";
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
  /** Everything pew keeps of the run for its replay, after each life but the last. */
  readonly kept: string[];
  readonly ledger: string;
  readonly worlds: World[];
}
/** The run in as many lives as `stops` say, on one disk: each but the last must be ended by its stop. */
async function lives(o: Partial<WorldOptions>, stops: readonly Partial<WorldOptions>[], change: Partial<WorldOptions> = {}, between: (disk: PewDisk, life: number) => void = () => undefined): Promise<Ended> {
  let ended!: Ended;
  await scratch(async (tmp) => {
    const disk: PewDisk = pewDisk();
    const worlds: World[] = [];
    const kept: string[] = [];
    for (const stop of stops) {
      const w = makeWorld({ tmp, pew: { disk, name: `p${String(worlds.length)}` }, ...o, ...stop });
      worlds.push(w);
      await assert.rejects(w.run(), (e) => e instanceof Killed || (e as { code?: unknown }).code === "CANCELLED");
      for (let i = 0; i < 5; i++) await new Promise((go) => setImmediate(go)); // what another branch had in flight is on the disk
      between(disk, worlds.length);
      kept.push(keptOn(disk));
    }
    const last = makeWorld({ tmp, pew: { disk, name: "last" }, ...o, ...change });
    worlds.push(last);
    const result = JSON.stringify(await last.run()).replaceAll(tmp, "<tmp>"); // it names the launch dir
    ended = { result, ledger: await readFile(join(last.launchDir, "ledger.json"), "utf8").catch(() => ""), worlds, kept };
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

/** What an effect but a phase ran. */
const work = (w: World): string[] => w.interpreted.filter((x) => x.effect.kind !== "phase").map((x) => keyOf(x.effect));
const changed = (change: (cfg: SdlcConfig) => void): SdlcConfig => {
  const cfg = defaultConfig();
  change(cfg);
  return cfg;
};
const stopAt = (key: string): Partial<WorldOptions> => ({ killRecorded: (e) => keyOf(e) === key });

describe("a configuration that was changed while the run was ended", () => {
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

  // Three chunks at 100 lines each. Under another number of lines the chunk `k` of the record is not the chunk `k` of the diff.
  for (const chunkLines of [120, 150]) {
    test(`${String(chunkLines)} lines a chunk, not 100, after two of three chunks of a slice were reviewed: no review stands for lines that it was not shown`, async () => {
      const big: Policy = (e, key) => (key.startsWith("diff:alpha:") ? shell(0, staged(fileDiff("src/alpha.ts", 300))) : undefined);
      const lines = (c: SdlcConfig, n: number): void => void (c.review.chunkLines = n);
      const cut = await lives({ plan: SERIAL, policy: big, cfg: changed((c) => lines(c, 100)) }, [stopAt("pre_review:alpha:0:2")], { cfg: changed((c) => lines(c, chunkLines)), owner: "end" });
      const r = resultOf(cut);
      assert.equal(r.status, "failed");
      assert.match(r.message, /The record has agent pre_review:alpha:0:1 where the run now asks for the same step with another/);
      assert.deepEqual(turns({ ...cut, worlds: cut.worlds.slice(1) }), []);
    });
  }
});

const withoutPreReview = changed((c) => {
  for (const gates of Object.values(c.workflows.hybrid.reviews)) gates.splice(gates.findIndex((g) => g.name === "pre_review"), 1);
});
const PARTIAL = "sdlc/context-flag-partial";
const ORIGIN = "It was begun by pi-sdlc 1.0.0. pi-sdlc 1.0.0 is installed.";

describe("a run that this build cannot continue asks its owner before it does anything", () => {
  interface Case {
    readonly what: string;
    readonly plan: TddPlan;
    readonly at: string;
    readonly now: Partial<WorldOptions>;
    /** Parts of the question, of the log and of the result's message. */
    readonly says: readonly string[];
    /** What the core has accepted by then, in the order of the plan. */
    readonly accepted: readonly string[];
  }
  const cases: Case[] = [
    ...(["1.0.0", null] as const).map((begun): Case => ({
      what: `begun by ${begun ?? "0.4 or older"}`, plan: SERIAL, at: "commit:beta:1", now: { version: "1.0.1", begun },
      says: [`It was begun by pi-sdlc ${begun ?? "0.4 or older"}.`, "pi-sdlc 1.0.1 is installed."], accepted: [],
    })),
    { // to repair the file would not help
      what: "begun by 1.0.0, and a typo in the config file", plan: SERIAL, at: "commit:beta:1", now: { version: "1.0.1", begun: "1.0.0", configText: "{" },
      says: ["It was begun by pi-sdlc 1.0.0.", "pi-sdlc 1.0.1 is installed.", "Only the version that began a run can go on with it"], accepted: [],
    },
    ...([["a typo in the config file", "{", "is not valid JSON"], ["a config file that is gone", null, "cannot read"], ["a config of an unknown key", '{"bogus":1}', "is invalid"]] as const).map(([what, configText, why]): Case => ({
      what, plan: SERIAL, at: "commit:beta:1", now: { configText }, says: ["The configuration cannot be used: ", ".pi/agent/pi-sdlc/config.json", why], accepted: [],
    })),
    {
      what: "no cleanup any more, after the cleanup was committed", plan: SERIAL, at: "cleanup-commit:-:0", now: { cfg: changed((c) => void (c.workflows.hybrid.finalizeCleanup = false)) },
      says: ["agent cleanup:-:0", "shell caller:-:0"], accepted: ["alpha", "beta"],
    },
    {
      what: "one review less, in a line of slices", plan: SERIAL, at: "commit:beta:1", now: { cfg: withoutPreReview },
      says: ["agent pre_review:alpha:0", "agent final_review:alpha:0"], accepted: [],
    },
    {
      what: "fewer slices at once, after a wave", plan: WAVE, at: "commit:alpha:0", now: { cfg: changed((c) => void (c.slices.maxParallel = 2)) },
      says: ["runWave 0 (alpha, beta, gamma)", "runWave 0 (alpha, beta)"], accepted: [],
    },
    { what: "one review less, in a wave", plan: WAVE, at: "commit:alpha:0", now: { cfg: withoutPreReview }, says: ["agent pre_review:", "agent final_review:"], accepted: [] },
  ];
  /** Asked before the record is read. */
  const isUnread = (c: Case): boolean => c.now.version !== undefined || c.now.configText !== undefined;

  for (const c of cases) {
    const o = { plan: c.plan, policy: eventful() };

    test(`${c.what}; kept: nothing ran, nothing was written, the log says why; as it was before the change it ends as if nobody had asked`, async () => {
      const whole = await lives(o, []);
      const cut = await lives(o, [stopAt(c.at), { ...c.now, owner: "keep" }, { ...c.now, owner: "keep" }]);
      assert.equal(cut.result, whole.result);
      assert.equal(cut.ledger, whole.ledger);
      assert.deepEqual(turns(cut), turns(whole));
      assert.equal(cut.kept[1], cut.kept[0]);
      assert.equal(cut.kept[2], cut.kept[0]);
      for (const asked of cut.worlds.slice(1, 3)) {
        assert.deepEqual(work(asked), []);
        assert.equal(asked.questions.length, 1, "at every start");
        assert.equal(asked.ctx.logged.length, 1);
        for (const text of [asked.questions[0], asked.ctx.logged[0]]) for (const part of c.says) assert.ok(text.includes(part), text);
        if (isUnread(c)) assert.deepEqual([asked.interpreted, asked.asked], [[], []], "no phase, and its record is not read");
      }
      assert.match(cut.worlds[1].ctx.logged[0], /it waits: nothing runs in it/);
    });

    test(`${c.what}; ended: failed with the same facts, and the slices known by then are on the partial branch`, async () => {
      const cut = await lives(o, [stopAt(c.at)], { ...c.now, owner: "end" });
      const r = resultOf(cut);
      const last = cut.worlds[1];
      assert.equal(r.status, "failed");
      for (const part of [...c.says, "`git branch -lv '*/context-flag*' '*/r1*'`"]) assert.ok(r.message.includes(part), r.message);
      assert.equal(r.message.includes("git branch my-r1 "), c.now.begun === null, r.message);
      if (c.now.configText !== undefined && c.now.version === undefined) assert.ok(r.message.includes(ORIGIN), r.message);
      if (!isUnread(c)) assert.ok(r.message.includes(ORIGIN) && r.message.includes("The configuration or the build changed since the run began."));
      assert.deepEqual([last.questions.length, last.ctx.logged], [1, []]);
      assert.deepEqual(r.slices.map((s) => s.id), c.accepted);
      assert.equal(r.partialBranch, c.accepted.length === 0 ? null : PARTIAL);
      assert.deepEqual(work(last).filter((k) => k !== "usage"), c.accepted.length === 0 ? [] : ["partial:beta:1"], "no ledger either: the replay may not have come to all of its decisions");
      assert.deepEqual(last.log?.setups, [], "no agent");
      assert.equal(isUnread(c) || r.worktrees.length > 0, true, "the worktrees are named: the work is in them");
      assert.equal(r.usageError, isUnread(c) ? "no usage: the run ended before it was read" : null);
    });
  }

  test("a slice of the wave that was behind the others: the question comes before its next step, which the run's own configuration takes later", async () => {
    const o = { plan: WAVE }; // without a consult: it is stopped in its one wave
    /** pi was killed when gamma had only its worktree. */
    const behind = (disk: PewDisk, life: number): void => {
      if (life !== 1) return;
      const gamma = [...disk.record.keys()].filter((k) => k.includes("/gamma/"));
      assert.ok(gamma.length > 3);
      for (const k of gamma.slice(1)) disk.record.delete(k);
      for (const k of [...disk.journal.keys()].filter((x) => x.includes("gamma"))) disk.journal.delete(k);
      for (const k of [...disk.shells.keys()].filter((x) => x.includes("gamma"))) disk.shells.delete(k);
    };
    const cut = await lives(o, [stopAt("commit:alpha:0"), { cfg: withoutPreReview, owner: "keep" }], {}, behind);
    assert.deepEqual([work(cut.worlds[1]), cut.kept[1] === cut.kept[0]], [[], true]);
    assert.deepEqual(cut.worlds[1].ctx.logged.map((x) => x.slice(0, 23)), ["pi-sdlc cannot continue"], "it did not go on, so the log does not say so");
    assert.equal(cut.result, (await lives(o, [])).result);
  });

  test("a stop right after \"End it\": the owner is asked again, and the partial branch is never the answer to another one's command", async () => {
    const o = { plan: SERIAL, policy: eventful() };
    const cut = await lives(o, [stopAt("cleanup-commit:-:0"), {
      cfg: changed((c) => void (c.workflows.hybrid.finalizeCleanup = false)), owner: "end", killRecorded: (e) => keyOf(e).startsWith("partial:"),
    }], { // another change, seen earlier: only alpha is accepted by then
      cfg: changed((c) => { for (const gates of Object.values(c.workflows.hybrid.reviews)) for (const g of gates) g.when = "every_attempt"; }), owner: "end",
    });
    const commands = cut.worlds.slice(1).map((w) => w.interpreted.flatMap(({ effect: e }) => (e.kind === "shell" ? [e.bare] : [])));
    assert.deepEqual(commands.map((xs) => xs.length), [1, 1]);
    assert.notEqual(commands[0][0], commands[1][0]);
    const r = resultOf(cut);
    assert.deepEqual([r.status, r.partialBranch, r.slices.map((s) => s.id)], ["failed", PARTIAL, ["alpha"]]);
  });
});

describe("after \"End it\", while the partial branch is brought up", () => {
  const o = { plan: SERIAL, policy: eventful() };
  const ended: Partial<WorldOptions> = { cfg: changed((c) => void (c.workflows.hybrid.finalizeCleanup = false)), owner: "end" };
  const partial = (r: EffectResult): Partial<WorldOptions> => ({ ...ended, policy: (e, key, nth) => (key.startsWith("partial:") ? r : o.policy(e, key, nth)) });

  test("a stop that the run's signal does not show yet is a stop: the run is not over, and its owner is asked again", async () => {
    const cut = await lives(o, [stopAt("cleanup-commit:-:0"), partial({ ok: false, code: "CANCELLED", message: "Workflow cancelled" })], ended);
    const [, stopped, last] = cut.worlds;
    assert.deepEqual([stopped.questions.length, last.questions.length, cut.kept[1] === cut.kept[0]], [1, 1, true]);
    const r = resultOf(cut);
    assert.deepEqual([r.status, r.partialBranch, r.warnings], ["failed", PARTIAL, []]);
  });

  const unknown = (why: string): RegExp => new RegExp(`^it is not known whether partial branch ${PARTIAL} was moved to commit [0-9a-f]{40}: ${why}; commit [0-9a-f]{40} holds every slice accepted before this step$`);

  test("its shell fails: the result names no branch, and warns", async () => {
    const r = resultOf(await lives(o, [stopAt("cleanup-commit:-:0")], partial({ ok: false, code: "SHELL_FAILED", message: "spawn" })));
    assert.deepEqual([r.status, r.partialBranch, r.featureBranch, r.warnings.length], ["failed", null, null, 1]);
    assert.match(r.warnings[0], unknown("SHELL_FAILED: spawn"));
  });

  test("pew does not run it at all: the same", async () => {
    await scratch(async (tmp) => {
      const disk = pewDisk();
      await assert.rejects(makeWorld({ tmp, pew: { disk, name: "p1" }, ...o, ...stopAt("cleanup-commit:-:0") }).run(), Killed);
      const w = makeWorld({ tmp, pew: { disk, name: "p2" }, ...o, ...ended });
      const r = await w.run(Object.assign(Object.create(w.ctx) as typeof w.ctx, { parallel: async () => { throw workflowError("INVALID_METADATA", "no place"); } }));
      assert.deepEqual([r.status, r.partialBranch, r.warnings.length], ["failed", null, 1]);
      assert.match(r.warnings[0], unknown("INVALID_METADATA: no place"));
    });
  });

  test("the feature branch holds the slices: the result names it, and no partial branch", async () => {
    const r = resultOf(await lives(o, [stopAt("cleanup-commit:-:0")], partial(shell(0, "held\n"))));
    assert.deepEqual([r.status, r.partialBranch, r.featureBranch, r.warnings], ["failed", null, "sdlc/context-flag", []]);
  });
});

describe("a resumed run that goes on says so once in its log", () => {
  for (const [plan, at] of [
    [SERIAL, "commit:beta:1"],
    [WAVE, "commit:alpha:0"],
  ] as const) {
    test(`after ${at}: how many recorded steps it has taken over and its first new one`, async () => {
      const cut = await lives({ plan, policy: eventful() }, [stopAt(at)]);
      const [one, last] = cut.worlds;
      assert.deepEqual(one.ctx.logged, []);
      const n = last.asked.filter((x) => x.replayed).length;
      assert.ok(n > 10);
      assert.equal(last.ctx.logged.length, 1);
      const news = last.asked.filter((x) => !x.replayed).map((x) => stepOf(x.effect as RecordedEffect));
      const named = last.ctx.logged[0].split(`resumed: ${String(n)} recorded steps are taken over, the first new one is `)[1];
      assert.ok(plan === WAVE ? news.includes(named) : news[0] === named, last.ctx.logged[0]);
    });
  }

  test("stopped before its first step was recorded, it is as a new one", async () => {
    const cut = await lives({ plan: SERIAL }, [{ killAfter: (e) => e.kind !== "phase" }]);
    assert.deepEqual(cut.worlds.map((w) => w.ctx.logged), [[], []]);
  });
});

describe("a run that names a finalCheck", () => {
  const FINAL = "npm run all";
  const GREEN: EffectResult = shell(0, "ok\n");
  const RED: EffectResult = shell(1, "FAIL x\n");
  const withFinal = (final: EffectResult): Partial<WorldOptions> => {
    const base = eventful();
    return { plan: SERIAL, finalCheck: FINAL, policy: (e, key, nth) => (key === "final-check:-:0" ? final : base(e, key, nth)) };
  };

  test("AC-16: killed while the final check runs, the resumed run starts it again, repeats no recorded effect, and ends as the one nobody stopped", async () => {
    const whole = await lives(withFinal(GREEN), []);
    const cut = await lives(withFinal(GREEN), [{ killAfter: (e) => keyOf(e) === "final-check:-:0" }]);
    assert.equal(cut.result, whole.result);
    const [first, last] = cut.worlds;
    // The killed effect never reaches `asked` (its answer never lands), but it ran: it is in the interpreted ones.
    assert.ok(first.interpreted.some((x) => keyOf(x.effect) === "final-check:-:0"), "the first life reached the final check");
    const keys = last.asked.map((x) => keyOf(x.effect));
    const at = keys.indexOf("final-check:-:0");
    assert.ok(at !== -1, keys.join(", "));
    assert.ok(keys.includes("branch:-:0") && keys.includes("delete-partial:-:0"), keys.join(", "));
    assert.deepEqual(last.asked.slice(0, at).filter((x) => !x.replayed).map((x) => keyOf(x.effect)), [], "nothing recorded is asked again");
    assert.equal(last.asked[at].replayed, false, "the final check is asked for again");
    assert.deepEqual(turns(cut), turns(whole), "no model was asked twice");
    const r = resultOf(cut);
    assert.equal(r.status, "completed", r.message);
    assert.ok(r.message.endsWith("final check green."), r.message);
    assert.equal(r.checks.at(-1), FINAL);
  });

  test("AC-17: a final check whose verdict was recorded before the stop does not run again after the resume, and the result is that of the run nobody stopped, green or red", async () => {
    for (const [name, final, status] of [["green", GREEN, "completed"], ["red", RED, "failed"]] as const) {
      const whole = await lives(withFinal(final), []);
      const cut = await lives(withFinal(final), [{ killRecorded: (e) => keyOf(e) === "final-check:-:0" }]);
      assert.equal(cut.result, whole.result, name);
      const last = cut.worlds.at(-1)!;
      const fin = last.asked.filter((x) => keyOf(x.effect) === "final-check:-:0");
      assert.ok(fin.length > 0, name);
      assert.ok(fin.every((x) => x.replayed), `${name}: the recorded verdict stands`);
      assert.equal(resultOf(cut).status, status, name);
    }
  });
});

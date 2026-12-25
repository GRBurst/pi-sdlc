// T context-tokens (spec §5.3 "Persistence"; §5.6 rotation; §13 adapter; probes P4 and P6b of m6-probes.md). The rule under test: before
// each guardian send the adapter deletes the in-memory entry under the send's token; the setup hook creates it (null) at setup and every
// real request's `message_end` updates it; after an `ok` send its value is a part of the outcome, which the run's record keeps. No
// entry means that pew answered from its journal: null. The expected rotation events are literals written from the spec and the scripted
// token table, independent of the adapter's code.
// M6.28b: the same crash through the registered function `sdlcHybrid.run` with a new launch store per process: G2 passes the
// resumed run from call.json, a retry (new runId) and an unbound launch fail before any agent.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContextTokenEntries, requestContext } from "../src/adapter/context-tokens.ts";
import type { ContextTokenEntries } from "../src/adapter/context-tokens.ts";
import { EFFECT_FUNCTION, makeEffectRecord } from "../src/adapter/effect-record.ts";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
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
import { interpretOn } from "./support/interpret.ts";
import { abortedEnd, handleId, pewDisk, pewProcess, requestEnd, sendEvents } from "./support/fake-pew.ts";
import type { ChildAnswer, ChildSend, PewDisk } from "./support/fake-pew.ts";

const TIMEOUTS = { agentMs: 111_000, implementMs: 222_000 };
const readUsage = async () => ({ usage: null, usageError: "x" });
const tmp = (): Promise<string> => mkdtemp(join(tmpdir(), "ctx-tokens-"));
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

// ---- the interpreter: one guardian send at a time ----

/** How pew answers one agent call: live (the hook opened the entry and set the last request's context, or saw none: null),
 * replayed from the journal (no hook ran), or failed. */
type Play = { live: number | null } | "replay" | { fail: string; seen?: number };

function rig(plays: Play[], opts: { runId?: string; entries?: ContextTokenEntries; marks?: Record<string, number> } = {}) {
  const entries = opts.entries ?? makeContextTokenEntries();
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
          entries.open(token); // the hook ran, a request was seen, then the send failed
          entries.update(token, p.seen);
        }
        throw workflowError(p.fail, "the send failed");
      }
      entries.open(token);
      if (p.live !== null) entries.update(token, p.live);
      return RULED;
    },
  });
  return { interpret: interpretOn(ctx, { timeouts: TIMEOUTS, budgetMarks, readUsage, contextTokens: entries }), entries };
}
const ruled = (contextTokens: number | null): EffectResult => ({ ok: true, value: RULED, contextTokens });

describe("the interpreter: the context tokens are a part of a guardian's outcome (spec §5.3)", () => {
  for (const [name, effect] of [["a send", GUARDIAN], ["a plain agent (variant F)", VARIANT_F]] as const) {
    test(`${name}: the entry's value; null without a request, and when pew answered from its journal`, async () => {
      const { interpret } = rig([{ live: 47_500 }, { live: null }, "replay"]);
      assert.deepEqual([await interpret(effect), await interpret(effect), await interpret(effect)], [ruled(47_500), ruled(null), ruled(null)]);
    });
  }
  test("a stale in-memory entry of an earlier send is never returned: it is cleared before each send", async () => {
    const entries = makeContextTokenEntries();
    entries.open("r1:guardian-g1");
    entries.update("r1:guardian-g1", 999_999);
    assert.deepEqual(await rig(["replay"], { entries }).interpret(GUARDIAN), ruled(null));
  });
  test("two runs on one entries store (one activate) in one process: interleaved on the same session name, each send keeps its own entry", async () => {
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
    const first = interpretOn(ctx1, { timeouts: TIMEOUTS, budgetMarks: makeBudgetMarks(), contextTokens: entries, readUsage })(GUARDIAN);
    await hasOpened;
    assert.deepEqual(await rig([{ live: 90_000 }], { runId: "r2", entries }).interpret(GUARDIAN), ruled(90_000));
    release();
    assert.deepEqual(await first, ruled(40_000), "r2's clear and take left r1's entry alone");
  });
  test("a failed guardian send is pew's failure as it was (the turn budget mapped), and its entry does not linger", async () => {
    const { interpret, entries } = rig([{ fail: "AGENT_TIMEOUT", seen: 70_000 }, { fail: "RESULT_INVALID", seen: 80_000 }], { marks: { "r1:guardian-g2": 15 } });
    assert.deepEqual(await interpret(GUARDIAN), { ok: false, code: "AGENT_TIMEOUT", message: "the send failed" });
    assert.deepEqual(await interpret(gen(2)), { ok: false, code: "AGENT_FAILED", message: "turn_budget:15" });
    assert.deepEqual([entries.take("r1:guardian-g1"), entries.take("r1:guardian-g2")], [undefined, undefined]);
  });
  test("any other step: no contextTokens key, also with a session and an entry under its token", async () => {
    const { interpret } = rig([{ live: 5 }, { live: 6 }]);
    assert.deepEqual(await interpret({ ...GUARDIAN, step: "implement", label: "implement:s1:0", session: "s1-a0", schema: null }), { ok: true, value: RULED });
    assert.deepEqual(await interpret({ ...GUARDIAN, step: "plan", label: "plan:-:0", session: null, schema: "plan" }), { ok: true, value: RULED });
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

/** Send n's generation and turn on it: rotations by tokens before sends 4 (120000 after send 3) and 7 (130000 after send 6). */
const AT = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1]] as const;
const ID = (g: number): string => handleId(null, `guardian-g${g}`);
const ROTATIONS: LedgerEvent[] = [
  { event: "rotation", consult: 4, generation: 2, reason: "tokens" },
  { event: "rotation", consult: 7, generation: 3, reason: "tokens" },
];
// ---- M6.28b: the same crash through the registered function: G2 passes the resumed run from call.json (spec §7 G2, §15) ----

const LAUNCH_CALL: LaunchCall = { name: LAUNCH_NAME, script: LAUNCH_SCRIPT, args: INPUT, foreground: true, concurrency: 1 };

/** The scripted consults as the run's machine: every effect goes through `sdlcHybrid.run`'s loop (after G2), the agents and
 * their results are traced; `stopAfter`: pi is KILLed right after that guardian send was answered (the run ends there). */
function consultMachine(cfg: SdlcConfig, stopAfter?: number) {
  type Sub = { i: number; cs: ConsultState; effect: Effect };
  const agents: Effect[] = [];
  const results: EffectResult[] = [];
  let end = "not started";
  let rotations: LedgerEvent[] = [];
  const finish = (run: RunFacts, why: string): Advance => {
    end = why;
    rotations = run.ledgerEvents.filter((e) => e.event === "rotation");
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
  return { machine, trace: () => ({ agents, results, end, rotations }) };
}

interface ProcessOptions {
  readonly runId?: string;
  /** pi is KILLed right after this guardian send was answered and recorded. */
  readonly stopAfter?: number;
  /** The same between pew's entry of the send and the record's. */
  readonly stopWithin?: number;
  readonly childOf?: (s: ChildSend) => ChildAnswer;
}
/** One pi process as `activate` wires it: a new launch store on the shared agent dir (nothing in memory), the setup hook's entries
 * shared with the run, a pew view of the shared disk; the run is `sdlcHybrid.run(args, ctx)`, G2 first. */
function piProcess(agent: string, disk: PewDisk, name: string, cfg: SdlcConfig, o: ProcessOptions = {}) {
  const launches = createLaunchStore({ version: "1.0.0", agentDir: agent, writeFile: writeCallFile });
  const entries = makeContextTokenEntries();
  const budgetMarks = makeBudgetMarks();
  const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks, cfg: async () => ({ ok: true, value: cfg }) });
  const { ctx, log } = pewProcess({ disk, hook, child: o.childOf ?? child, name, runId: o.runId ?? "r1", args: structuredClone(INPUT) });
  const record = makeEffectRecord();
  ctx.functions[EFFECT_FUNCTION] = record.fn;
  const m = consultMachine(cfg, o.stopAfter);
  const config = join(agent, "pi-sdlc", "config.json");
  let die: (e: Error) => void;
  const death = new Promise<never>((_, reject) => void (die = reject));
  death.catch(() => undefined);
  let agents = 0;
  const fn = makeSdlcHybrid({
    version: "1.0.0",
    owner: { end: async () => assert.fail("the owner was asked") },
    io: { env: { PI_CODING_AGENT_DIR: agent }, home: "/nonexistent", readFile: async (p) => (p === config ? JSON.stringify(cfg) : Promise.reject(new Error(`ENOENT: ${p}`))) },
    configs: { keep: () => () => undefined },
    launches,
    runs: new Set(),
    record,
    budgetMarks,
    contextTokens: entries,
    RunStore: class {
      async loadStatus() {
        return {};
      }
    },
    sleep: async () => {},
    machine: m.machine,
    makeInterpreter: (c, d) => {
      const real = makeInterpreter(c, d);
      return {
        replayed: real.replayed,
        async run(e, inner) {
          const r = await real.run(e, inner);
          if (e.kind !== "agent" || ++agents !== o.stopWithin) return r;
          die(new Error("killed"));
          return death;
        },
      };
    },
  });
  return { launches, log, trace: m.trace, run: (): Promise<SdlcResult> => Promise.race([fn.run(structuredClone(INPUT), ctx), death]) };
}

describe("M6.28b: KILL and cold resume of the registered function: G2 passes the bound run from call.json, the guardian's answers come from the record", () => {
  const cfg = cfgOf();
  /** A launch: its dir and the launching process's record (unbound), as the command leaves it. */
  const launch = async (): Promise<{ base: string; agent: string; dir: string }> => {
    const base = await tmp();
    const agent = join(base, "agent");
    assert.equal((await createLaunchDir(agent, INPUT.nonce, [])).ok, true);
    return { base, agent, dir: launchDirPath(agent, INPUT.nonce) };
  };
  /** One process after the other on one disk, the last to the end. */
  async function lives(c: SdlcConfig, ...options: ProcessOptions[]) {
    const l = await launch();
    try {
      const disk = pewDisk();
      const processes = [];
      for (const [i, o] of options.entries()) {
        const p = piProcess(l.agent, disk, `p${String(i)}`, c, o);
        if (i === 0) assert.equal((await p.launches.record(LAUNCH_CALL)).ok, true);
        const r = await p.run().catch((e: Error) => e);
        assert.ok(!r.message.startsWith("launch arguments altered or reused"), `G2 refused the resumed run: ${r.message}`);
        assert.equal(p.launches.pending(INPUT.nonce), undefined);
        processes.push(p);
      }
      const last = processes[processes.length - 1];
      return { log: last.log, ...last.trace(), files: await readdir(l.dir), call: JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")) as unknown };
    } finally {
      await rm(l.base, { recursive: true });
    }
  }
  const tokensOf = (results: readonly EffectResult[]): unknown[] => results.map((x) => (x.ok ? x.contextTokens : x.code));

  test("the uninterrupted run: two rotations by tokens, contextTokens per send; no file keeps them", async () => {
    const u = await lives(cfg, {});
    assert.equal(u.end, "done");
    assert.deepEqual(tokensOf(u.results), TOKENS);
    assert.deepEqual(u.rotations, ROTATIONS);
    assert.deepEqual(u.log.setups, AT.map(([g, turn]) => ({ handle: ID(g), turn, token: `r1:guardian-g${g}` })));
    assert.deepEqual(u.call, { call: LAUNCH_CALL, runId: "r1", version: "1.0.0" });
    assert.ok(!u.files.some((name) => name.includes("token")), u.files.join(", "));
  });

  for (let k = 1; k < CONSULTS; k++) {
    test(`KILL after send ${k}: a new process (nothing in memory) goes on with send ${k + 1}; the run equals the uninterrupted one`, async () => {
      const [u, r] = [await lives(cfg, {}), await lives(cfg, { stopAfter: k }, {})];
      assert.equal(r.end, "done");
      assert.equal(JSON.stringify(r.agents), JSON.stringify(u.agents), "byte-equal guardian effects");
      assert.deepEqual(r.results, u.results, "the same results, contextTokens included");
      assert.deepEqual(r.rotations, ROTATIONS);
      assert.deepEqual(r.log.setups, AT.slice(k).map(([g, turn]) => ({ handle: ID(g), turn, token: `r1:guardian-g${g}` })), "each with its own turn and token");
      const before = AT.slice(0, k);
      assert.deepEqual(r.log.replayed, before.filter(([g]) => g === AT[k][0]).map(([g, turn]) => `${ID(g)}/turn:${turn}`), "pew repeats the turns of the generation that goes on");
      assert.deepEqual(r.log.prepared, [...new Set(AT.slice(k).map(([g]) => ID(g)))].filter((h) => !before.some(([g]) => ID(g) === h)), "a handle is prepared once across processes");
      const first = AT[k][1] === 1 ? "p1" : "p0";
      assert.deepEqual(r.log.sessions[0], { preparedBy: first, for: ID(AT[k][0]) }, "and keeps its configuration");
    });
  }

  test("a KILL between pew's entry of send 3 and the record's: pew answers it, its context is unknown (null), the run goes on", async () => {
    const r = await lives(cfg, { stopWithin: 3 }, {});
    assert.equal(r.end, "done");
    assert.deepEqual(tokensOf(r.results).slice(0, 4), [40_000, 50_000, null, 50_000]);
    assert.ok(r.log.replayed.includes(`${ID(1)}/turn:3`));
    assert.equal(r.log.setups.length, CONSULTS - 3, "no send is paid for twice");
  });

  test("a failed send is an outcome like any other: after a KILL it is not asked again, though it would succeed now", async () => {
    const timesOut = (s: ChildSend): ChildAnswer =>
      s.handle === ID(1) && s.turn === 2 ? { events: sendEvents(55_000, 70_000), fail: { code: "AGENT_TIMEOUT", message: "timed out" } } : child(s);
    const u = await lives(cfg, { childOf: timesOut });
    assert.equal(u.end, "done");
    assert.deepEqual(tokensOf(u.results).slice(0, 3), [40_000, "AGENT_TIMEOUT", 50_000]);
    const r = await lives(cfg, { stopAfter: 2, childOf: timesOut }, {});
    assert.equal(JSON.stringify(r.agents), JSON.stringify(u.agents));
    assert.deepEqual(r.results, u.results);
    assert.deepEqual(r.log.setups[0], { handle: ID(2), turn: 1, token: "r1:guardian-g2" }, "it goes on with the retry, on a new handle");
  });

  test("variant F (rotateAfterSends 1): plain agents; a resume after send 3 gives the same effects, results and rotations", async () => {
    const f = cfgOf(1);
    const u = await lives(f, {});
    assert.equal(u.end, "done");
    assert.ok(u.agents.every((e) => e.kind === "agent" && e.session === null));
    assert.deepEqual(u.rotations.map((e) => e.event === "rotation" && e.reason), Array(CONSULTS - 1).fill("sends"));
    assert.deepEqual(tokensOf(u.results), TOKENS);
    const r = await lives(f, { stopAfter: 3 }, {});
    assert.deepEqual([r.end, JSON.stringify(r.agents), r.results, r.rotations], ["done", JSON.stringify(u.agents), u.results, u.rotations]);
    assert.deepEqual(r.log.replayed, []);
  });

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
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: "r1", version: "1.0.0" }, "the binding stays r1's");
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
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: null, version: "1.0.0" });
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
    assert.deepEqual(JSON.parse(await readFile(join(l.dir, "call.json"), "utf8")), { call: LAUNCH_CALL, runId: null, version: "1.0.0" });
    await rm(l.base, { recursive: true });
  });
});

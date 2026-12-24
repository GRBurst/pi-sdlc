// The attempt of one slice alone (`core/slice-attempt.ts`; Package 2B-2, amendments B1 and B3): what the serial run
// cannot reach. The driver of a wave gets the same steps outside a phase, so they are driven here without one: every
// step kind with what it hands over, the entry points, `base` and `wave`, and the guards on a state that was handed
// back. What an attempt does in the serial run is told by machine-slice, machine-escalation and machine-consult.
// Every state is copied through JSON, checked by its guard and frozen before it is advanced.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { gitCmd } from "../src/core/commands.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { fixPrompt, implementPrompt } from "../src/core/prompts.ts";
import type { PromptExtras } from "../src/core/prompts.ts";
import {
  advanceAttempt, answerTurn, capTurn, firstWhere, fixAttempt, headCmd, isAskedTurn, isAttemptState, nextAttempt, redAttempt, resumeTurn,
} from "../src/core/slice-attempt.ts";
import type { AskedTurn, AttemptCtx, AttemptFailure, AttemptState, AttemptStep, Where } from "../src/core/slice-attempt.ts";
import type { Effect, EffectResult, Question } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { REVIEWED_TREE, baseInput, branchOf, deepFreeze, designOf, err, fileDiff, happyWorld, ok, shell, slice, staged } from "./support/sim.ts";

const BASE = "ba5e".repeat(10);
const AHEAD = "feed".repeat(10);
const ALPHA = slice("alpha");
const INPUT = baseInput();
const DESIGN = designOf("standard");
const ctx = (over: Partial<AttemptCtx> = {}): AttemptCtx => ({
  input: INPUT, tier: "standard", design: DESIGN, suiteCheck: "npm test", slice: ALPHA, name: "slice-alpha", branch: branchOf("alpha"), ledger: [], ...over,
});
const C = ctx();
const CFG = defaultConfig();
const FIX = (n: number): string => `sdlc-hybrid-fix${n}`;
const EX: PromptExtras = { tier: "standard", covers: DESIGN.requirements, inForce: [], flags: [], guardian: true };
const DIFF = fileDiff("src/alpha.ts", 3) + fileDiff("test/alpha.test.ts", 3);
const RED_OUT = "FAIL: nothing implemented\n"; // sim's happy world

const Q = (id: string, over: Partial<Question> = {}): Question => ({ id, blocking: true, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "as is", ...over });
const asks = (...questions: Question[]): EffectResult => ok({ claimedPassed: false, summary: "asking", questions });
const DONE = ok({ claimedPassed: false, summary: "implemented" });
const FAIL = shell(1, "boom\n");
const head = (ref: string, at: string, descends = true): EffectResult => shell(0, `${ref}\n${at}\n${descends ? 1 : 0}\n`);

/** Per label one answer for every occurrence, or a list for the 1st, 2nd, … (null: the happy answer). */
type Script = Record<string, EffectResult | (EffectResult | null)[]>;
const labelOf = (e: Effect): string => {
  if (!("label" in e)) throw new Error(`the attempt emitted a ${e.kind} effect`);
  return e.label;
};
type Of<K extends AttemptStep["kind"]> = Extract<AttemptStep, { kind: K }>;

interface Walk {
  steps: AttemptStep[];
  effects: Effect[];
  labels: string[];
  states: AttemptState[];
  end: Exclude<AttemptStep, { kind: "effect" }>;
}

/** Drives an attempt from `first` until it hands over something else than an effect. */
function walk(first: AttemptStep, script: Script = {}, cfg: SdlcConfig = CFG, c: AttemptCtx = C): Walk {
  const happy = happyWorld({ plan: { slices: [ALPHA], suiteCheck: null }, design: DESIGN }, new Map());
  const used = new Map<string, number>();
  const w: Omit<Walk, "end"> = { steps: [first], effects: [], labels: [], states: [] };
  let step = first;
  while (step.kind === "effect") {
    assert.ok(w.effects.length < 200, "the attempt does not end");
    const label = labelOf(step.effect);
    const n = used.get(label) ?? 0;
    used.set(label, n + 1);
    const scripted = script[label];
    const answer = (Array.isArray(scripted) ? scripted[n] : scripted) ?? happy(step.effect);
    const copy: unknown = deepFreeze(JSON.parse(JSON.stringify(step.state)));
    assert.deepEqual(copy, step.state, `plain data at ${label}`);
    assert.ok(isAttemptState(copy), `the guard refuses the state at ${label}`);
    w.effects.push(step.effect);
    w.labels.push(label);
    w.states.push(copy);
    step = advanceAttempt(cfg, c, copy, answer);
    w.steps.push(step);
  }
  return { ...w, end: step };
}
function ends<K extends "asked" | "accepted" | "stopped" | "failed">(w: Walk, kind: K): Of<K> {
  assert.equal(w.end.kind, kind, JSON.stringify(w.end));
  return w.end as Of<K>;
}
const effectOf = (s: AttemptStep): Effect => {
  if (s.kind !== "effect") throw new Error(`no effect: ${JSON.stringify(s)}`);
  return s.effect;
};
const agent = (e: Effect | undefined): Extract<Effect, { kind: "agent" }> => {
  if (e?.kind !== "agent") throw new Error(`no agent effect: ${JSON.stringify(e)}`);
  return e;
};
const cmdOf = (w: Walk, label: string): string => {
  const e = w.effects[w.labels.indexOf(label)];
  if (e?.kind !== "shell") throw new Error(`no shell effect ${label}`);
  return e.cmd;
};

const first = (over: { base?: string; wave?: number | null } = {}, cfg: SdlcConfig = CFG, c: AttemptCtx = C): Where =>
  firstWhere(cfg, c, { index: 0, base: BASE, wave: null, ...over });
const failedAt = (rung: number, kind: AttemptFailure["kind"] = "check_failed", sig = `${kind}:0000000${rung}`) => ({ rung, red: kind !== "not_red", failure: { kind, sig } });
/** Attempt 1, a fix on rung 1 after a failed check. */
const second = (over: Partial<Where> = {}): Where => ({ ...first(), a: 1, rung: 1, red: true, history: [failedAt(0)], ...over });
const BOOM: AttemptFailure = { kind: "check_failed", detail: "boom\n", findings: [] };
const NOTHING = { raised: null, evidence: [], flags: [] };
const src = (over: object = {}): object => ({ step: "implement", sliceId: "alpha", attempt: 0, turn: "red", gate: null, chunk: null, ...over });

const ACCEPTED = ["head", "status", "check", "suite", "diff"].map((k) => `${k}:alpha:`);
/** The labels of attempt `a` from the checkout read to the commit id; `first`: the first-attempt gate runs. */
const gated = (a: number, firstAttempt: boolean): string[] => [
  ...ACCEPTED.map((l) => `${l}${a}`), ...(firstAttempt ? [`pre_review:alpha:${a}:1`, `review:pre_review:alpha:${a}`] : []),
  `final_review:alpha:${a}:1`, `review:final_review:alpha:${a}`, `commit:alpha:${a}`, `commit-id:alpha:${a}`,
];

describe("the steps of an attempt (B1)", () => {
  test("effect: the next effect with its state, nothing gained; the first is the red turn", () => {
    const w = first();
    assert.deepEqual(w, { index: 0, a: 0, rung: 0, red: false, rungs: ["sdlc-hybrid-implement", FIX(1), FIX(2), FIX(3), FIX(4)], history: [], base: BASE, wave: null });
    assert.deepEqual(redAttempt(CFG, C, w), {
      kind: "effect", ...NOTHING, state: { step: "red", w, guides: ["typescript"] },
      effect: {
        kind: "agent", label: "implement:alpha:0", step: "implement", model: "sdlc-hybrid-implement", prompt: implementPrompt(INPUT, DESIGN, ALPHA, "red", "npm test", undefined, EX),
        schema: "impl", worktree: "slice-alpha", session: "alpha-a0", retries: 0, guides: ["typescript"],
      },
    });
  });

  test("accepted: the outcome with the one record of the check that passed, and the tree the gates reviewed", () => {
    const w = walk(redAttempt(CFG, C, first()));
    assert.deepEqual(w.labels, ["implement:alpha:0", "red-check:alpha:0", "implement:alpha:0", ...gated(0, true)]);
    assert.deepEqual(ends(w, "accepted"), {
      kind: "accepted", ...NOTHING, tree: REVIEWED_TREE,
      outcome: {
        id: "alpha", commit: "61".repeat(20), implLines: 3, audited: false, attempts: 1, finalModel: "local/fast:high",
        checks: [{ gateId: "slice_gate", scope: "slice_gate", status: "PASS", exitCode: 0, durationMs: 0, command: null, skipReason: null, artifactSha256: null, failureSignature: null }],
      },
    });
  });

  test("asked at the red turn: the turn and its round, the handle's guides; all its questions raw, with their source", () => {
    const questions = [Q("a"), Q("n", { blocking: false })];
    const w = walk(redAttempt(CFG, C, first()), { "implement:alpha:0": asks(...questions) });
    assert.deepEqual(ends(w, "asked"), {
      kind: "asked", evidence: [], flags: [], raised: { questions, source: src() },
      turn: { turn: "red", round: 1, w: first(), guides: ["typescript"] },
    });
  });

  test("asked at the green turn: the red check's output, which a session that has not seen it needs", () => {
    const w = walk(redAttempt(CFG, C, first()), { "implement:alpha:0": [null, asks(Q("a"))] });
    const asked = ends(w, "asked");
    assert.deepEqual(asked.turn, { turn: "green", round: 1, w: { ...first(), red: true }, guides: ["typescript"], redOutput: RED_OUT });
    assert.deepEqual(asked.raised.source, src({ turn: "green" }));
  });

  test("the red check's output is kept as a failure keeps one: stdout then stderr, its last 8 KiB", () => {
    const w = walk(redAttempt(CFG, C, first()), { "implement:alpha:0": [null, asks(Q("a"))], "red-check:alpha:0": shell(1, `${"x".repeat(9000)}\n`, "why\n") });
    const { turn } = ends(w, "asked");
    assert.equal(turn.turn === "green" && turn.redOutput, `${"x".repeat(8192 - 6)}\n\nwhy\n`);
  });

  test("asked at a fix turn: the failure it answers, from which the turn can be asked again", () => {
    const w = walk(fixAttempt(CFG, C, second(), BOOM), { "fix:alpha:1": asks(Q("f")) });
    const asked = ends(w, "asked");
    assert.deepEqual(asked.turn, { turn: "fix", round: 1, w: second(), guides: ["typescript"], fail: BOOM });
    assert.deepEqual(asked.raised.source, src({ step: "fix", attempt: 1, turn: "fix" }));
  });

  test("a scope question asks whatever the worker marked it; with the guardian off none does, and all are handed over all the same", () => {
    const scope = Q("s", { kind: "scope", blocking: false });
    ends(walk(redAttempt(CFG, C, first()), { "implement:alpha:0": asks(scope) }), "asked");
    const off = defaultConfig();
    off.workflows.hybrid.guardian.enable = false;
    const w = walk(redAttempt(off, C, first()), { "implement:alpha:0": asks(scope, Q("a")) }, off);
    ends(w, "accepted");
    assert.deepEqual(w.steps.flatMap((s) => s.raised ?? []), [
      { questions: [scope, Q("a")], source: src() }, { questions: [scope, Q("a")], source: src({ turn: "green" }) },
    ]);
  });

  test("questions that block nothing come with the step that follows them, a reviewer's with its gate and chunk", () => {
    const n = Q("n", { blocking: false });
    const w = walk(redAttempt(CFG, C, first()), { "implement:alpha:0": [asks(n), DONE], "pre_review:alpha:0:1": ok({ verdict: "pass", findings: [], questions: [n] }) });
    ends(w, "accepted");
    assert.deepEqual(w.steps.flatMap((s, i) => (s.raised === null ? [] : [[w.labels[i], s.raised.source]])), [
      ["red-check:alpha:0", src()],
      ["review:pre_review:alpha:0", src({ step: "pre_review", turn: null, gate: "pre_review", chunk: 1 })],
    ]);
  });

  test("a failure does not lose the questions of the result it follows", () => {
    const n = Q("n", { blocking: false });
    const c = ctx({ slice: { ...ALPHA, check: "node\u0000--test" } }); // no command can be built for the red check
    const failed = ends(walk(redAttempt(CFG, c, first()), { "implement:alpha:0": asks(n) }, CFG, c), "failed");
    assert.match(failed.message, /^red check of slice alpha \(attempt 0\): .*NUL/);
    assert.deepEqual(failed.raised, { questions: [n], source: src() });
  });

  test("stopped: the ladder's end, with the attempt that failed and the message of the run", () => {
    const w = walk(redAttempt(CFG, C, first()), Object.fromEntries(["a", "b", "c", "d", "e"].map((x, a) => [`check:alpha:${a}`, shell(1, `${x}\n`)])));
    assert.deepEqual(ends(w, "stopped"), { kind: "stopped", ...NOTHING, failed: 4, message: "slice alpha: attempt 4 failed with check_failed; the ladder ends here\ne" });
  });

  test("stopped: a checkout out of bounds before the next attempt names the attempt that failed, not the next", () => {
    const off = head("refs/heads/x", BASE);
    const w = walk(redAttempt(CFG, C, first()), { "head:alpha:0": off, "verify:alpha:1": off });
    const s = ends(w, "stopped");
    assert.equal(s.failed, 0);
    assert.equal(
      s.message,
      `checkout of slice alpha before attempt 1: the checkout left branch ${branchOf("alpha")} (attempt 0 failed with out_of_scope: the checkout left branch ${branchOf("alpha")})`,
    );
  });

  test("failed: an effect that failed, a command that exited, an answer of no shape", () => {
    const of = (script: Script): string => ends(walk(redAttempt(CFG, C, first()), script), "failed").message;
    assert.equal(of({ "check:alpha:0": err("CANCELLED", "stopped") }), "check of slice alpha (attempt 0): CANCELLED: stopped");
    assert.equal(of({ "commit-id:alpha:0": shell(128, "", "fatal: bad\n") }), "HEAD of slice alpha after its commit exited 128: fatal: bad");
    assert.equal(of({ "status:alpha:0": ok(null) }), "git status of slice alpha (attempt 0): unexpected result (a shell result)");
  });

  test("an evidence that was kept is handed over once, with the step after it, also by a gate that blocks", () => {
    const w = walk(redAttempt(CFG, C, first()), { "final_review:alpha:0:1": ok({ verdict: "fail", findings: [] }), "final_review:alpha:1:1": err("CANCELLED", "stop") });
    const kept = w.steps.flatMap((s, i) => s.evidence.map((e) => [e.label, w.labels[i]]));
    assert.deepEqual(kept, [["review:pre_review:alpha:0", "final_review:alpha:0:1"], ["review:final_review:alpha:0", "verify:alpha:1"]]);
    const asked = w.effects.flatMap((e) => (e.kind === "evidence" ? [{ label: e.label, content: e.content }] : []));
    assert.deepEqual(w.steps.flatMap((s) => s.evidence), asked);
  });

  test("the flags of a staged diff are handed over with the step after its read, a tampered one's too", () => {
    const tampered = ["diff --git a/test/alpha.test.ts b/test/alpha.test.ts", "index 1111111..2222222 100644", "--- a/test/alpha.test.ts", "+++ b/test/alpha.test.ts", "@@ -1,2 +1,1 @@", "-assert.equal(a, 1);", " b();"].join("\n") + "\n";
    const flags = { sliceId: "alpha", attempt: 0, hygiene: 0, tamper: 1, lines: ["removed_assertion (1):", "- test/alpha.test.ts:1: removed_assertion: assert.equal(a, 1);"] };
    for (const [tamper, next] of [["flag", "pre_review:alpha:0:1"], ["fail", "fix-diff:alpha:1"]] as const) {
      const cfg = defaultConfig();
      cfg.review.tamper = tamper;
      const w = walk(redAttempt(cfg, C, first()), { "diff:alpha:0": shell(0, staged(tampered)) }, cfg);
      assert.deepEqual(w.steps.flatMap((s, i) => s.flags.map((f) => [f, w.labels[i]])), [[{ ...flags, failed: tamper === "fail" }, next]]);
    }
  });
});

describe("going on with a turn that asked", () => {
  const askedAt = (turn: "red" | "green" | "fix", c = C, w: Where = turn === "fix" ? second() : first()): AskedTurn => {
    const start = turn === "fix" ? fixAttempt(CFG, c, w, BOOM) : redAttempt(CFG, c, w);
    return ends(walk(start, { "implement:alpha:0": turn === "red" ? asks(Q("a")) : [null, asks(Q("a"))], "fix:alpha:1": asks(Q("a")) }, CFG, c), "asked").turn;
  };
  const NIX = ctx({ slice: { ...ALPHA, files: [...ALPHA.files, "flake.nix"] } }); // the slice as a ruling extended it

  test("answerTurn: the prompt as given, on the turn's handle with the guides of its create, whatever the slice holds by now", () => {
    for (const [turn, label, session] of [["red", "implement:alpha:0", "alpha-a0"], ["green", "implement:alpha:0", "alpha-a0"], ["fix", "fix:alpha:1", "alpha-f1"]] as const) {
      const asked = askedAt(turn);
      const step = answerTurn(NIX, asked, "Answers to your questions:\na: yes");
      const e = agent(effectOf(step));
      assert.deepEqual([e.label, e.session, e.prompt, e.guides], [label, session, "Answers to your questions:\na: yes", ["typescript"]], turn);
      assert.deepEqual(step.kind === "effect" && step.state, { step: "answer", ...asked });
    }
  });

  test("the result of an answered turn is the turn's: the red check, or the gates; asking again is the next round", () => {
    assert.equal(walk(answerTurn(C, askedAt("red"), "x")).labels[1], "red-check:alpha:0");
    assert.equal(walk(answerTurn(C, askedAt("green"), "x")).labels[1], "head:alpha:0");
    assert.equal(walk(answerTurn(C, askedAt("fix"), "x")).labels[1], "head:alpha:1");
    for (const turn of ["red", "green", "fix"] as const) {
      const asked = askedAt(turn);
      const again = ends(walk(answerTurn(C, asked, "x"), { "implement:alpha:0": asks(Q("b")), "fix:alpha:1": asks(Q("b")) }), "asked");
      assert.deepEqual(again.turn, { ...asked, round: 2 }, turn);
    }
  });

  const later = { base: AHEAD, wave: 3 };
  test("resumeTurn: the turn's own prompt and then the text, in the session of the given wave, with the guides the slice has now", () => {
    for (const turn of ["red", "green"] as const) {
      const asked = askedAt(turn);
      const moved = { ...asked, w: { ...asked.w, ...later } };
      const step = resumeTurn(CFG, NIX, moved, "\nWhat about a? Yes.\n");
      const e = agent(effectOf(step));
      const own = implementPrompt(INPUT, DESIGN, NIX.slice, turn, "npm test", turn === "green" ? RED_OUT : undefined, EX);
      assert.equal(e.prompt, `${own}\nWhat about a? Yes.\n`);
      assert.deepEqual([e.label, e.session, e.guides], ["implement:alpha:0", "alpha-a0w3", ["nix", "typescript"]]);
      assert.deepEqual(step.kind === "effect" && step.state, { step: "answer", ...moved, guides: ["nix", "typescript"] });
    }
  });

  test("resumeTurn of a fix: the staged diff is read again first, for the tree may stand on another base", () => {
    const asked = askedAt("fix");
    const w = walk(resumeTurn(CFG, C, { ...asked, w: { ...asked.w, ...later } }, "\nYes.\n"), { "fix-diff:alpha:1": shell(0, DIFF), "fix:alpha:1": asks(Q("b")) });
    assert.deepEqual(w.labels, ["fix-diff:alpha:1", "fix:alpha:1"]);
    const e = agent(w.effects[1]);
    assert.equal(e.prompt, `${fixPrompt(INPUT, ALPHA, BOOM, [], DIFF, "npm test", EX)}\nYes.\n`);
    assert.equal(e.session, "alpha-f1w3");
    assert.deepEqual(ends(w, "asked").turn, { ...asked, w: { ...asked.w, ...later }, round: 2 });
  });

  test("a turn resumed in its second round that asks again is in its third: the round cap counts over the waves", () => {
    const again = { "fix-diff:alpha:1": shell(0, DIFF), "implement:alpha:0": asks(Q("b")), "fix:alpha:1": asks(Q("b")) };
    for (const turn of ["red", "green", "fix"] as const) {
      const asked = { ...askedAt(turn), round: 2 };
      const w = walk(resumeTurn(CFG, C, { ...asked, w: { ...asked.w, ...later } }, "\nYes.\n"), again);
      assert.equal(ends(w, "asked").turn.round, 3, turn);
    }
  });

  test("capTurn: the turn failed on the questions still open, by the names the caller gives; the checkout is read first", () => {
    const open = [{ name: "q7", text: "Which?" }, { name: "q8", text: "Why?" }];
    const red = capTurn(CFG, C, { ...askedAt("red"), round: 3 }, open);
    assert.equal(labelOf(effectOf(red)), "verify:alpha:1");
    const state = red.kind === "effect" ? red.state : null;
    assert.ok(state?.step === "settle_head");
    assert.deepEqual(state.fail, { kind: "not_red", detail: "the red turn failed: questions still blocking after 2 rounds: q7, q8", findings: [], blocking: ["Which?", "Why?"] });
    assert.equal(state.w.red, false);
    const w = walk(capTurn(CFG, C, { ...askedAt("green"), round: 2 }, open));
    assert.deepEqual(w.labels.slice(0, 3), ["verify:alpha:1", "fix-diff:alpha:1", "fix:alpha:1"]);
    assert.ok(agent(w.effects[2]).prompt.includes("Questions still blocking:\n- Which?\n- Why?\n"));
    const last = { ...askedAt("fix"), w: { ...second(), a: 4, rung: 4, history: [0, 1, 2, 3].map((r) => failedAt(r)) } };
    const stop = capTurn(CFG, C, last, open);
    assert.deepEqual([stop.kind, stop.kind === "stopped" && stop.failed], ["stopped", 4]);
  });
});

describe("nextAttempt: what follows a failure, also one that no result of the attempt told", () => {
  const regressed: AttemptFailure = { kind: "regression", detail: "failed after the merge\nFAIL x\n", findings: [] };

  test("a fix on the rung the ladder names, on the same base and wave; the failure joins the history", () => {
    const w = { ...first({ wave: 2 }), red: true };
    const n = nextAttempt(CFG, C, w, regressed);
    assert.ok("next" in n);
    // a regression is a trigger: past the local rung
    assert.deepEqual({ ...n.next, history: [] }, { ...w, a: 1, rung: 2, red: true });
    assert.deepEqual(n.next.history.map((h) => [h.rung, h.red, h.failure.kind]), [[0, true, "regression"]]);
  });

  test("red-first after a failure without an established red", () => {
    const n = nextAttempt(CFG, C, first(), { kind: "not_red", detail: "passes", findings: [] });
    assert.equal("next" in n && n.next.red, false);
  });

  test("the run's message where the ladder ends", () => {
    const w = second({ a: 4, rung: 4, history: [0, 1, 2, 3].map((r) => failedAt(r)) });
    assert.deepEqual(nextAttempt(CFG, C, w, regressed), { stop: "slice alpha: attempt 4 failed with regression; the ladder ends here\nfailed after the merge\nFAIL x" });
  });

  test("the fix it names runs from the failure: the staged diff, then the fix turn with the failure, and no checkout read", () => {
    const n = nextAttempt(CFG, C, { ...first(), red: true }, regressed);
    assert.ok("next" in n);
    const w = walk(fixAttempt(CFG, C, { ...n.next, base: AHEAD, wave: 1 }, regressed), { "fix-diff:alpha:1": shell(0, DIFF) });
    assert.deepEqual(w.labels, ["fix-diff:alpha:1", "fix:alpha:1", ...gated(1, false)]);
    const e = agent(w.effects[1]);
    assert.deepEqual([e.model, e.session, e.prompt], [FIX(2), "alpha-f1w1", fixPrompt(INPUT, ALPHA, regressed, [], DIFF, "npm test", EX)]);
    assert.equal(ends(w, "accepted").outcome.attempts, 2);
  });
});

describe("base, wave and an attempt that ended without a failure (B3, C11)", () => {
  test("every command of the attempt names its base, wherever the slice stands in the plan", () => {
    const w = walk(redAttempt(CFG, C, firstWhere(CFG, C, { index: 7, base: AHEAD, wave: null })), {
      "red-check:alpha:0": shell(0, "ok\n"), "verify:alpha:1": head(`refs/heads/${branchOf("alpha")}`, BASE), "head:alpha:1": head(`refs/heads/${branchOf("alpha")}`, BASE),
    });
    ends(w, "accepted");
    assert.equal(cmdOf(w, "verify:alpha:1"), headCmd(AHEAD).cmd);
    assert.equal(cmdOf(w, "reset:alpha:1"), gitCmd(`git reset -q --hard '${AHEAD}' && git clean -fdq`).cmd);
    assert.equal(cmdOf(w, "head:alpha:1"), headCmd(AHEAD).cmd);
    assert.equal(cmdOf(w, "uncommit:alpha:1"), gitCmd(`git reset -q --soft '${AHEAD}'`).cmd);
    assert.ok(cmdOf(w, "commit:alpha:1").includes(AHEAD));
    assert.equal(JSON.stringify(w.effects).includes(BASE), false);
  });

  test("the sessions of a wave end in w<wave>, wave 0 too; without one they are the serial run's", () => {
    const sessions = (wave: number | null): (string | null)[] => {
      const w = walk(redAttempt(CFG, C, first({ wave })), { "check:alpha:0": FAIL });
      return [...new Set(w.effects.flatMap((e) => (e.kind === "agent" && e.session !== null ? [e.session] : [])))];
    };
    assert.deepEqual(sessions(null), ["alpha-a0", "alpha-f1"]);
    assert.deepEqual(sessions(0), ["alpha-a0w0", "alpha-f1w0"]);
    assert.deepEqual(sessions(12), ["alpha-a0w12", "alpha-f1w12"]);
  });

  test("an attempt that was begun again without a failure counts in the labels and the attempts, and is a first attempt to the gates", () => {
    const w = walk(redAttempt(CFG, C, { ...first({ wave: 1 }), a: 2 }));
    assert.deepEqual(w.labels, ["implement:alpha:2", "red-check:alpha:2", "implement:alpha:2", ...gated(2, true)]);
    assert.equal(ends(w, "accepted").outcome.attempts, 3);
    assert.equal(agent(w.effects[0]).model, "sdlc-hybrid-implement");
  });

  test("the ladder counts the failures, not the attempts: after one begun again the next failure is the first", () => {
    const w = walk(redAttempt(CFG, C, { ...first(), a: 2 }), { "check:alpha:2": FAIL });
    assert.equal(agent(w.effects[w.labels.indexOf("fix:alpha:3")]).model, FIX(1));
    assert.deepEqual(w.labels.slice(-9), gated(3, false));
  });

  test("redAttempt has no red yet, whatever the attempt it repeats had", () => {
    const step = redAttempt(CFG, C, { ...first(), a: 1, red: true });
    assert.equal(step.kind === "effect" && step.state.step === "red" && step.state.w.red, false);
  });
});

describe("the guards on what was handed back", () => {
  const w = walk(redAttempt(CFG, C, first()), {
    "implement:alpha:0": [null, asks(Q("n", { blocking: false }))], "check:alpha:0": FAIL,
    "head:alpha:1": head(`refs/heads/${branchOf("alpha")}`, AHEAD), "final_review:alpha:1:1": ok({ verdict: "fail", findings: [] }), "verify:alpha:2": head(`refs/heads/${branchOf("alpha")}`, AHEAD),
    "commit:alpha:2": FAIL,
  });
  const again = walk(redAttempt(CFG, C, first()), { "red-check:alpha:0": shell(0, "ok\n") });
  const states = new Map([...w.states, ...again.states].map((s) => [s.step, s]));
  const asked = ends(walk(fixAttempt(CFG, C, second(), BOOM), { "fix:alpha:1": asks(Q("a")) }), "asked").turn;
  states.set("answer", { step: "answer", ...asked });

  test("every step of an attempt is one of the states held to the guard here", () => {
    assert.deepEqual([...states.keys()].sort(), [
      "answer", "check", "commit", "commit_id", "diff", "evidence", "fix", "fix_diff", "green", "head", "red", "red_check", "reset", "review",
      "settle_fold", "settle_head", "status", "suite", "uncommit",
    ]);
  });

  test("a state without one of its fields, or with one of another shape, is refused, whatever the step", () => {
    for (const s of states.values()) {
      assert.equal(isAttemptState(s), true, s.step);
      for (const key of Object.keys(s)) {
        const { [key]: _dropped, ...rest } = s as unknown as Record<string, unknown>;
        assert.equal(isAttemptState(rest), false, `${s.step} without ${key}`);
        assert.equal(isAttemptState({ ...s, [key]: { no: "such" } }), false, `${s.step} with another ${key}`);
      }
    }
  });

  test("an attempt's base is a commit id, its wave a count or null, its history no longer than its number", () => {
    const red = (over: object): boolean => isAttemptState({ step: "red", w: { ...second(), ...over }, guides: [] });
    assert.equal(red({}), true);
    assert.equal(red({ a: 5 }), true);
    assert.equal(red({ wave: 0 }), true);
    for (const bad of [{ a: 0 }, { base: "HEAD" }, { base: null }, { wave: -1 }, { wave: 1.5 }, { wave: "1" }, { wave: undefined }]) assert.equal(red(bad), false, JSON.stringify(bad));
  });

  test("a step after a failure needs one in the history: an attempt begun again is not enough", () => {
    const begun = { ...second(), rung: 0, history: [] };
    assert.equal(isAttemptState({ step: "fix_diff", w: begun, fail: BOOM }), false);
    assert.equal(isAttemptState({ step: "reset", w: begun }), false);
    assert.equal(isAttemptState({ step: "red", w: begun, guides: [] }), true);
  });

  test("a record that is no passed slice gate is refused", () => {
    const check = states.get("suite");
    assert.ok(check?.step === "suite");
    for (const bad of [{ status: "FAIL_CODE" }, { scope: "post_merge" }, { exitCode: 1 }, { command: "x" }]) {
      assert.equal(isAttemptState({ ...check, checked: { ...check.checked, ...bad } }), false, JSON.stringify(bad));
    }
  });

  test("isAskedTurn: the fields of its turn, a round from 1 on", () => {
    const base = { w: first(), round: 1, guides: [] };
    assert.equal(isAskedTurn(asked), true);
    assert.equal(isAskedTurn({ ...base, turn: "red" }), true);
    assert.equal(isAskedTurn({ ...base, turn: "green", redOutput: "" }), true);
    for (const bad of [
      { ...base, turn: "green" }, { ...base, turn: "blue" }, { ...base, turn: "red", round: 0 }, { ...base, turn: "red", guides: [1] }, { ...asked, w: first() },
      { ...base, w: second(), turn: "fix" }, { ...asked, fail: { ...BOOM, blocking: [1] } }, null, "red",
    ]) assert.equal(isAskedTurn(bad), false, JSON.stringify(bad));
  });

  test("a fix's diff read keeps the text of a resumed turn, or none", () => {
    const fix = { step: "fix_diff", w: second(), fail: BOOM };
    assert.equal(isAttemptState({ ...fix, resume: { round: 1, text: "x" } }), true);
    for (const resume of [null, {}, { round: 0, text: "x" }, { round: 1 }]) assert.equal(isAttemptState({ ...fix, resume }), false, JSON.stringify(resume));
  });
});

// The record of a run's effects (0.5, resume.md D1; amendments A1, A7): what names an effect, and `sdlcEffect`, whose result pew
// stores. pew's part, `invoke`, is the fake ctx's here; `checks/pew-record` runs the same on pew itself.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EFFECT_FUNCTION, RecordError, keyOf, makeEffectRecord } from "../src/adapter/effect-record.ts";
import type { EffectContext, RecordedEffect } from "../src/adapter/effect-record.ts";
import { userCheckCmd } from "../src/core/commands.ts";
import type { EffectResult } from "../src/core/types.ts";
import { makeFakeCtx, workflowError } from "./support/fake-ctx.ts";
import type { FakeCtxOptions } from "./support/fake-ctx.ts";
import { schemaErrors } from "./support/schema-validate.ts";

type Of<K extends RecordedEffect["kind"]> = Extract<RecordedEffect, { kind: K }>;
const shell = (over: Partial<Of<"shell">> = {}): Of<"shell"> => ({ kind: "shell", label: "check:a:0", worktree: "slice-a", ...userCheckCmd("npm test", 1000), ...over });
const agent = (over: Partial<Of<"agent">> = {}): Of<"agent"> => ({
  kind: "agent", label: "implement:a:0", step: "implement", model: "m", prompt: "p", schema: "impl", worktree: "slice-a", session: "a-a0", retries: 0, guides: [], ...over,
});
const checkpoint = (over: Partial<Of<"checkpoint">> = {}): Of<"checkpoint"> => ({ kind: "checkpoint", name: "sdlc-x", prompt: "Go on?", context: ["a", "b"], view: null, ...over });
const files = (over: Partial<Of<"writeFiles">> = {}): Of<"writeFiles"> => ({ kind: "writeFiles", target: "launch", worktree: null, files: { "a.md": "1", "b.md": "2" }, ...over });
const wave = (ids: string[], waveIndex = 0): Of<"runWave"> => ({
  kind: "runWave", waveIndex, branches: ids.map((id) => ({ id, worktree: `slice-${id}`, start: () => assert.fail("not started"), advance: () => assert.fail("not advanced") })),
});
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("keyOf: what names an effect (A1)", () => {
  test("each kind by the fields the design names; a command and a question by their hash", () => {
    assert.deepEqual(keyOf(shell()), ["shell", "check:a:0", "slice-a", sha256("npm test")]);
    assert.deepEqual(keyOf(agent()), ["agent", "implement:a:0", "implement", "a-a0", "slice-a", "impl"]);
    assert.deepEqual(keyOf(agent({ subject: "the chunk" })), ["agent", "implement:a:0", "implement", "a-a0", "slice-a", "impl", sha256("the chunk")]);
    assert.deepEqual(keyOf(checkpoint()), ["checkpoint", "sdlc-x", sha256(JSON.stringify(["Go on?", ["a", "b"]]))]);
    assert.deepEqual(keyOf(files()), ["writeFiles", "launch", null, ["a.md", "b.md"]]);
    assert.deepEqual(keyOf(files({ subject: "the proposal" })), ["writeFiles", "launch", null, ["a.md", "b.md"], sha256("the proposal")]);
    assert.deepEqual(keyOf({ kind: "evidence", label: "e", content: "c" }), ["evidence", "e"]);
    assert.deepEqual(keyOf({ kind: "openWorktree", worktree: "slice-a" }), ["openWorktree", "slice-a"]);
    assert.deepEqual(keyOf({ kind: "usage" }), ["usage"]);
    assert.deepEqual(keyOf(wave(["b", "a"], 2)), ["runWave", 2, ["b", "a"]]);
  });

  const same: Record<string, [RecordedEffect, RecordedEffect]> = {
    "a shell with another timeout": [shell(), shell(userCheckCmd("npm test", 900_000))],
    "an agent with another model, prompt, retries, guides, priority": [agent(), agent({ model: "n", prompt: "q", retries: 1, guides: ["rust"], priority: 3 })],
    "a checkpoint with another view": [checkpoint(), checkpoint({ view: "/l/overview.md" })],
    "files with other contents": [files(), files({ files: { "a.md": "x", "b.md": "y" } })],
    "evidence with another content": [{ kind: "evidence", label: "e", content: "c" }, { kind: "evidence", label: "e", content: "d" }],
  };
  for (const [name, [a, b]] of Object.entries(same)) test(`the same: ${name}`, () => assert.deepEqual(keyOf(a), keyOf(b)));

  const other: Record<string, [RecordedEffect, RecordedEffect]> = {
    "a shell with another label": [shell(), shell({ label: "check:a:1" })],
    "a shell in another worktree": [shell(), shell({ worktree: null })],
    "a shell with another command": [shell(), shell(userCheckCmd("npm run test", 1000))],
    "an agent with another label": [agent(), agent({ label: "implement:a:1" })],
    "an agent of another step": [agent(), agent({ step: "fix" })],
    "an agent in another session": [agent(), agent({ session: null })],
    "an agent in another worktree": [agent(), agent({ worktree: null })],
    "an agent with another schema": [agent(), agent({ schema: null })],
    "an agent that judges another text": [agent({ subject: "a" }), agent({ subject: "b" })],
    "an agent that judges a text, and one that is given none": [agent({ subject: "a" }), agent()],
    "a checkpoint with another name": [checkpoint(), checkpoint({ name: "sdlc-y" })],
    "a checkpoint with another prompt": [checkpoint(), checkpoint({ prompt: "Go on now?" })],
    "a checkpoint with another context": [checkpoint(), checkpoint({ context: ["a", "c"] })],
    "files for another target": [files(), files({ target: "archive" })],
    "files in another worktree": [files({ target: "worktree", worktree: "a" }), files({ target: "worktree", worktree: "b" })],
    "files with another name": [files(), files({ files: { "a.md": "1" } })],
    "files that stand for something else": [files({ subject: "a" }), files({ subject: "b" })],
    "another worktree": [{ kind: "openWorktree", worktree: "a" }, { kind: "openWorktree", worktree: "b" }],
    "other evidence": [{ kind: "evidence", label: "e", content: "c" }, { kind: "evidence", label: "f", content: "c" }],
    "a wave of other slices": [wave(["a", "b", "c"]), wave(["a", "b"])],
    "a wave in another order": [wave(["a", "b"]), wave(["b", "a"])],
    "a later wave": [wave(["a"], 0), wave(["a"], 1)],
  };
  for (const [name, [a, b]] of Object.entries(other)) test(`another: ${name}`, () => assert.notDeepEqual(keyOf(a), keyOf(b)));
});

/** One process: a context over the journal, the function registered in it. */
function life(journal: Map<string, unknown>, run: FakeCtxOptions["run"] = {}) {
  const ctx = makeFakeCtx({ journal, run });
  const record = makeEffectRecord();
  ctx.functions[EFFECT_FUNCTION] = record.fn;
  const lived: string[] = [];
  /** Asks for `e`; run live it is answered with `outcome`. */
  const ask = (e: RecordedEffect, outcome: EffectResult | ((inner: EffectContext) => Promise<EffectResult>)) =>
    record.ask(ctx, e, async (inner) => {
      lived.push("label" in e ? e.label : e.kind);
      return typeof outcome === "function" ? outcome(inner) : outcome;
    });
  return { ctx, record, ask, lived };
}
const ok = (value: unknown): EffectResult => ({ ok: true, value });
const never = (): Promise<EffectResult> => assert.fail("it ran again");

describe("sdlcEffect: one entry per effect", () => {
  test("an outcome is recorded, a failure too, and answered from the record without a second run", async () => {
    const journal = new Map<string, unknown>();
    const failed: EffectResult = { ok: false, code: "AGENT_FAILED", message: "turn_budget:40" };
    const guardian: EffectResult = { ok: true, value: { rulings: [] }, contextTokens: 1234 };
    const first = life(journal);
    assert.deepEqual(await first.ask(shell(), ok({ exitCode: 0 })), { outcome: ok({ exitCode: 0 }), replayed: false });
    assert.deepEqual(await first.ask(agent(), failed), { outcome: failed, replayed: false });
    assert.deepEqual(await first.ask(agent({ step: "guardian" }), guardian), { outcome: guardian, replayed: false });

    const second = life(journal);
    assert.deepEqual(await second.ask(shell(), never), { outcome: ok({ exitCode: 0 }), replayed: true });
    assert.deepEqual(await second.ask(agent(), never), { outcome: failed, replayed: true });
    assert.deepEqual(await second.ask(agent({ step: "guardian" }), never), { outcome: guardian, replayed: true });
    assert.deepEqual(second.lived, []);
    assert.deepEqual(await second.ask(shell({ label: "next" }), ok(1)), { outcome: ok(1), replayed: false }, "and it goes on");
  });

  test("the entry is {key, outcome} and satisfies the function's schema; pew shows the step's name", async () => {
    const journal = new Map<string, unknown>();
    const a = life(journal);
    await a.ask(shell(), ok(1));
    assert.deepEqual([...journal.values()], [{ key: keyOf(shell()), outcome: ok(1) }]);
    for (const entry of journal.values()) assert.deepEqual(schemaErrors(a.record.fn.output, entry), []);
    assert.deepEqual(a.ctx.invoked.map((x) => x.label), ["check:a:0"]);
    assert.ok(a.record.fn.description.length <= 80 && !a.record.fn.description.includes("\n"));
  });

  test("the effect runs in the context the function is given, whose shells count from 1", async () => {
    const a = life(new Map());
    const run = async (inner: EffectContext): Promise<EffectResult> => ok(await inner.shell("x"));
    await a.ask(shell(), run);
    await a.ask(shell(), run);
    assert.deepEqual(a.ctx.identities, [`shell ${EFFECT_FUNCTION}:1 @- #1`, `shell ${EFFECT_FUNCTION}:2 @- #1`]);
  });

  for (const [name, aborts, outcome] of [
    ["an effect that was cancelled", false, { ok: false, code: "CANCELLED", message: "Run is interrupted" }],
    ["any other failure once the run's signal has aborted (A7)", true, { ok: false, code: "SHELL_FAILED", message: "killed" }],
  ] as const) {
    test(`${name} is no entry: it rejects with CANCELLED and runs again after the resume`, async () => {
      const journal = new Map<string, unknown>();
      const stopper = new AbortController();
      const a = life(journal, { signal: stopper.signal });
      await assert.rejects(a.ask(shell(), async () => (aborts && stopper.abort(), outcome)), { code: "CANCELLED", message: aborts ? "Workflow cancelled" : outcome.message });
      assert.deepEqual([...journal], []);
      assert.deepEqual(await life(journal).ask(shell(), ok("again")), { outcome: ok("again"), replayed: false });
    });
  }

  test("work that was done when the signal aborted is recorded", async () => {
    const journal = new Map<string, unknown>();
    const stopper = new AbortController();
    await life(journal, { signal: stopper.signal }).ask(shell(), async () => (stopper.abort(), ok("done")));
    assert.deepEqual(await life(journal).ask(shell(), never), { outcome: ok("done"), replayed: true });
  });

  test("each branch of a wave has its own entries, whatever the order between them", async () => {
    const journal = new Map<string, unknown>();
    const branch = (l: ReturnType<typeof life>, id: string, late: boolean, outcome?: EffectResult) => async () => {
      for (const n of [1, 2]) {
        if (late) for (let i = 0; i < 5; i++) await new Promise((go) => setImmediate(go));
        const label = `${id}${String(n)}`;
        const { outcome: got } = await l.ask(shell({ label }), outcome === undefined ? ok(label) : never);
        assert.deepEqual(got, ok(label));
      }
      return null;
    };
    const first = life(journal);
    await first.ctx.parallel("wave-0", { a: branch(first, "a", true), b: branch(first, "b", false) });
    assert.deepEqual(first.lived, ["b1", "b2", "a1", "a2"]);
    const second = life(journal);
    await second.ctx.parallel("wave-0", { a: branch(second, "a", false, ok(null)), b: branch(second, "b", true, ok(null)) });
    assert.deepEqual(second.lived, []);
  });

  describe("a shell that was killed: its answer is not taken for the command's own until it was killed twice in one process (A2)", () => {
    const killed = ok({ exitCode: 143, stdout: "", stderr: "" });
    const done = ok({ exitCode: 0, stdout: "done", stderr: "" });
    const marks = (journal: Map<string, unknown>): boolean[] => [...journal.values()].map((x) => (x as { again?: boolean }).again === true);

    for (const [name, answer] of [["ended by a signal", ok({ exitCode: null, stdout: "", stderr: "" })], ["whose wrapper was ended by a TERM", killed]] as const) {
      test(`one ${name} is asked again as the next entry; the replay takes neither for an answer of its own process`, async () => {
        const journal = new Map<string, unknown>();
        const answers = [answer, done];
        const first = life(journal);
        assert.deepEqual(await first.ask(shell(), async () => answers.shift() ?? never()), { outcome: done, replayed: false });
        assert.deepEqual([first.lived.length, marks(journal)], [2, [true, false]]);
        for (const entry of journal.values()) assert.deepEqual(schemaErrors(first.record.fn.output, entry), []);
        const second = life(journal);
        assert.deepEqual(await second.ask(shell(), never), { outcome: done, replayed: true });
        assert.deepEqual(await second.ask(shell({ label: "next" }), ok(1)), { outcome: ok(1), replayed: false });
      });
    }

    test("killed twice in one process, it was the command itself: two runs, and none on a replay", async () => {
      const journal = new Map<string, unknown>();
      const first = life(journal);
      assert.deepEqual(await first.ask(shell(), killed), { outcome: killed, replayed: false });
      assert.deepEqual([first.lived.length, marks(journal)], [2, [true, false]]);
      assert.deepEqual(await life(journal).ask(shell(), never), { outcome: killed, replayed: true });
    });

    test("killed at one shutdown after another: one run in each process, and the answer is the one of the process that lives", async () => {
      const journal = new Map<string, unknown>();
      const cancelled: EffectResult = { ok: false, code: "CANCELLED", message: "Run is interrupted" };
      for (const aborts of [true, false, true, false]) { // the signal aborts at once, or pew has only marked the run and refuses the next call
        const stopper = new AbortController();
        const down = life(journal, { signal: stopper.signal });
        let answered = false;
        await assert.rejects(down.ask(shell(), async () => {
          if (answered) return cancelled;
          answered = true;
          if (aborts) stopper.abort();
          return killed;
        }), { code: "CANCELLED" });
        assert.equal(down.lived.length, aborts ? 1 : 2);
      }
      assert.deepEqual(marks(journal), [true, true, true, true]);
      const last = life(journal);
      assert.deepEqual(await last.ask(shell(), done), { outcome: done, replayed: false });
      assert.equal(last.lived.length, 1);
    });

    test("the second kill of a process is the shutdown's when the signal has aborted", async () => {
      const journal = new Map<string, unknown>();
      const stopper = new AbortController();
      const down = life(journal, { signal: stopper.signal });
      await assert.rejects(down.ask(shell(), async () => (down.lived.length === 2 && stopper.abort(), killed)), { code: "CANCELLED" });
      assert.deepEqual([down.lived.length, marks(journal)], [2, [true, true]]);
      assert.deepEqual(await life(journal).ask(shell(), done), { outcome: done, replayed: false });
    });

    test("in the branches of a wave each has its own marks", async () => {
      const journal = new Map<string, unknown>();
      const wave = (l: ReturnType<typeof life>, order: string, answer: (id: string) => EffectResult[]) => l.ctx.parallel("wave-0", Object.fromEntries(["a", "b"].map((id) => [id, async () => {
        for (let i = 0; i < 5 * order.indexOf(id); i++) await new Promise((go) => setImmediate(go));
        const answers = answer(id);
        return [await l.ask(shell({ label: id }), async () => answers.shift() ?? never()), await l.ask(shell({ label: `${id}2` }), async () => answers.shift() ?? never())].map((x) => (x.outcome as { value: unknown }).value);
      }])));
      const expected = { a: [{ exitCode: 0, stdout: "done", stderr: "" }, "a2"], b: ["b", "b2"] };
      assert.deepEqual(await wave(life(journal), "ab", (id) => (id === "a" ? [killed, done, ok("a2")] : [ok("b"), ok("b2")])), expected);
      assert.deepEqual(await wave(life(journal), "ba", () => []), expected);
    });

    test("an agent's answer is never a killed shell's", async () => {
      const a = life(new Map());
      assert.deepEqual(await a.ask(agent(), killed), { outcome: killed, replayed: false });
      assert.equal(a.lived.length, 1);
    });
  });

  test("another effect than the recorded one gets no outcome: the error names both steps and says why", async () => {
    const journal = new Map<string, unknown>();
    await life(journal).ask(shell(), ok("secret"));
    const b = life(journal);
    const err = await b.ask(agent(), never).then(() => assert.fail("it was answered"), (e: unknown) => e);
    assert.ok(err instanceof RecordError);
    assert.match(err.message, /shell check:a:0/);
    assert.match(err.message, /agent implement:a:0/);
    assert.match(err.message, /configuration or the build changed/);
    assert.ok(!err.message.includes("secret"));
    const same = await life(journal).ask(shell(userCheckCmd("other", 1000)), never).then(() => assert.fail("it was answered"), (e: unknown) => e);
    assert.ok(same instanceof RecordError);
    assert.match(same.message, /shell check:a:0.*another command/s);
  });

  test("an entry that cannot be stored ends the run: the outcome does not reach the core, a resume would have another", async () => {
    const a = life(new Map());
    a.ctx.invoke = async () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    await assert.rejects(a.ask(shell(), ok(1)), (e) => e instanceof RecordError && /check:a:0/.test(e.message) && /ENOSPC/.test(e.message));
  });

  test("called by a script, not by the workflow function, it throws", async () => {
    const a = life(new Map());
    for (const input of [{}, { ticket: "1" }]) await assert.rejects(a.ctx.invoke(EFFECT_FUNCTION, input), /only .*sdlcHybrid/);
  });
});

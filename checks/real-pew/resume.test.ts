// What a resume must keep under the real pew and the real pi, each in a run of one slice: every outcome of the run so far, a failed
// turn's too, is answered from the record, whatever ended pi. A run whose steps are others now than they were: question.test.ts.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { PlayOptions } from "./play.ts";
import { ONE_SLICE, SUITE, closeAll, counted, essence, nothingLeft, play, tipOf } from "./play.ts";

/** The first implementer turn answers in words, also when pew asks for the result twice: it fails, and the slice's second attempt is
 * the one accepted. */
function failsOnce(): Pick<PlayOptions, "answers" | "plan"> {
  let words = 3;
  return { plan: ONE_SLICE, answers: (r) => (r.step === "implement" && words > 0 ? (words--, { text: "I would rather not." }) : undefined) };
}
const ACCEPTED = "*commit -q -m *: Do base*";

describe("a resumed run under the real pi and the real pew", { concurrency: true }, () => {
  after(closeAll);

  test("a failed implementer turn, then a stop, a longer check time, two shutdowns that end the shell too: the run is the one that nobody stopped", async () => {
    const [whole, cut] = await Promise.all([
      play(failsOnce()),
      play({
        ...failsOnce(),
        stops: [{ when: "after", args: ACCEPTED }, { when: "shutdown", args: "*branch --no-track*" }, { when: "shutdown", args: "*worktree remove*" }],
        between: (w, life) => life === 1 && w.configure((c) => void (c.timeouts.checkMs *= 2)),
      }),
    ]);
    const [a, b] = [whole.w.result(), cut.w.result()];
    assert.deepEqual([a.status, a.slices.map((s) => [s.id, s.attempts])], ["completed", [["base", 2]]], a.message);
    assert.deepEqual(cut.states, ["running", "interrupted", "interrupted", "completed"]);
    assert.deepEqual(essence(b), essence(a));
    assert.equal(tipOf(cut), tipOf(whole));
    assert.deepEqual(counted(cut.requests.flat()), counted(whole.requests.flat()), "no model was asked twice");
    assert.deepEqual(b.usage?.total, a.usage?.total);
    nothingLeft(cut.w);
  });

  test("a run stopped during its final check, and resumed: the check runs again, and the run ends as the one nobody stopped", async () => {
    const finalCheck = "git rev-parse --short HEAD && echo final ok";
    const files = { ".pi-sdlc/checks.json": JSON.stringify({ version: 1, suiteCheck: SUITE, finalCheck }) };
    const [whole, cut] = await Promise.all([
      play({ files, plan: ONE_SLICE }),
      play({ files, plan: ONE_SLICE, stops: [{ when: "before", args: "*rev-parse --short HEAD*" }] }),
    ]);
    const [a, b] = [whole.w.result(), cut.w.result()];
    assert.deepEqual([a.status, b.status], ["completed", "completed"], b.message);
    assert.ok(b.message.endsWith("final check green."), b.message);
    assert.equal(b.checks.at(-1), finalCheck);
    assert.equal(b.featureBranch, a.featureBranch);
    assert.deepEqual(essence(b), essence(a));
    assert.equal(tipOf(cut), tipOf(whole));
    assert.deepEqual(counted(cut.requests.flat()), counted(whole.requests.flat()), "no model was asked twice");
    assert.deepEqual(b.usage?.total, a.usage?.total);
    nothingLeft(cut.w);
  });
});

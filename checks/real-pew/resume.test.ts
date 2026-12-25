// What a resume must keep under the real pew and the real pi, each in a run of one slice: every outcome of the run so far, a failed
// turn's too, is answered from the record, whatever ended pi; and a run whose steps are others now than they were gets no answer of
// another step.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { PlayOptions } from "./play.ts";
import { ONE_SLICE, closeAll, counted, essence, nothingLeft, play, tipOf } from "./play.ts";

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
        recfg: (c) => void (c.timeouts.checkMs *= 2),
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

  const scoring = (cmd: string): PlayOptions["cfg"] => (c) => void (c.workflows.hybrid.scoring.commands = [{ name: "mine", cmd }]);
  const NONE = `echo '{"version":1,"witnesses":[]}'`;
  const changes: Record<string, PlayOptions & { readonly message: RegExp }> = {
    "a scoring command was replaced": {
      stops: [{ when: "after", args: ACCEPTED }], cfg: scoring(NONE), recfg: scoring(`true; ${NONE}`),
      message: /the record has shell score-command:-:0 where the run now asks for the same step with another command/,
    },
    "the prefix of the feature branch was changed after it was made": {
      stops: [{ when: "before", args: "*worktree remove*" }], recfg: (c) => void (c.featureBranchPrefix = "feature/"),
      message: /the record has shell branch:-:0 where the run now asks for the same step with another command/,
    },
  };
  for (const [name, { message, ...o }] of Object.entries(changes)) {
    test(`${name}: the run ends and names the step, asks no model and runs no command`, async () => {
      const { w, requests, head } = await play({ plan: ONE_SLICE, ...o });
      assert.equal(w.result().status, "failed");
      assert.match(w.result().message, message);
      assert.match(w.result().message, /the configuration or the build changed since the run began/);
      assert.deepEqual(requests[1], []);
      assert.equal(w.box.git(w.repo)("rev-parse", "HEAD").trim(), head);
    });
  }
});

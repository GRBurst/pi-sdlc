// What the transcript says of a run that was stopped (0.6, stop.md part A). Who says it, and when: quit.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ended, over, waits } from "../src/core/stopped-run.ts";

const RUN = { slug: "add-a-context-flag", runId: "8229785e-5d6f-4a7b-8c9d-0e1f2a3b4c5d" };

test("a run that is kept: for the owner how to go on with it and how to end it, then for the model what it leaves alone", () =>
  assert.deepEqual(waits(RUN).split("\n"), [
    "The run add-a-context-flag (8229785e) waits. It is not over, and what it has finished is kept. " +
      "To go on, type /reload, or start pi again in this session, and choose Resume. " +
      "To end it, choose Skip there, then Stop in /workflow. Before that, neither Resume nor Stop works in /workflow.",
    "",
    "For the model: Do not start the run again, do not do its work, and leave its worktrees and branches alone, unless the owner asks for it.",
  ]));

test("a run that has ended", () => assert.equal(ended(RUN), "The run add-a-context-flag (8229785e) has ended."));

test("a run that could not be set back: it is over, and what to do the next time", () =>
  assert.equal(over(RUN), "The run add-a-context-flag (8229785e) is over and cannot be resumed. Next time use /workflow → Pause, or quit pi."));

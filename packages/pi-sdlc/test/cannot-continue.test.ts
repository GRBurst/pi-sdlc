// The question about a run that this build cannot continue (0.5, resume.md D3; amendments A5, A6): its texts. Who asks, and when:
// owner-question.test.ts, resume.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { END, KEEP, branchesOf, otherStep, otherVersion } from "../src/core/cannot-continue.ts";
import type { Question } from "../src/core/cannot-continue.ts";

const RUN = { slug: "context-flag", runId: "3f2b-8c1e" };
const LIST = "git branch --list 'pi-extensible-workflows/3f2b-8c1e/*' --format='%(refname:short) %(contents:subject)'";
const texts = (q: Question): string[] => [q.dialog, q.waiting, q.ended];

test("the two answers say what they do", () => {
  assert.match(KEEP, /^Keep it: .*waits.*asked again/);
  assert.match(END, /^End it: .*failed.*cannot be resumed/);
});

test("the command that lists the run's branches has its id", () => assert.equal(branchesOf("3f2b-8c1e"), LIST));

describe("another version", () => {
  const q = otherVersion({ ...RUN, begun: "0.5.0", installed: "0.5.1" });

  test("the dialog has every fact, one a line", () => {
    assert.deepEqual(q.dialog.split("\n"), [
      "pi-sdlc cannot continue the run context-flag (3f2b-8c1e).",
      "It was begun by pi-sdlc 0.5.0.",
      "pi-sdlc 0.5.1 is installed.",
      "Only the version that began a run can go on with it, because another one may take other steps.",
      "To finish it: keep it, quit pi, install pi-sdlc 0.5.0, start pi in this session again and resume the run.",
      `The slices that it has accepted are commits on its own branches, which this command lists: ${LIST}`,
    ]);
  });

  test("the log says it on one line, and that the run waits; the result says it without the way to finish the run", () => {
    const lines = q.dialog.split("\n");
    assert.equal(q.waiting, [...lines.slice(0, -1), "Until then it waits: nothing runs in it and its record stays as it is.", lines.at(-1)].join(" "));
    assert.equal(q.ended, lines.filter((line) => !line.startsWith("To finish")).join(" "));
  });

  test("a record without a version is of 0.4 or older, and no version number is invented", () => {
    const old = otherVersion({ ...RUN, begun: null, installed: "0.5.0" });
    for (const text of texts(old)) assert.match(text, /It was begun by pi-sdlc 0\.4 or older\./);
    assert.match(old.dialog, /install the pi-sdlc that began it,/);
  });

  test("no branch is promised", () => {
    for (const text of texts(q)) assert.doesNotMatch(text, /partial/);
  });
});

describe("another step", () => {
  const differs = "the record has shell check:a:0 where the run now asks for agent implement:a:0";
  const of = (accepted: readonly string[]): Question => otherStep({ ...RUN, version: "0.5.0", differs, accepted, branch: "sdlc/context-flag-partial" });

  test("the dialog names both steps, the change, and what ending the run keeps", () => {
    assert.deepEqual(of(["a", "b"]).dialog.split("\n"), [
      "pi-sdlc cannot continue the run context-flag (3f2b-8c1e).",
      "It was begun by pi-sdlc 0.5.0.",
      "pi-sdlc 0.5.0 is installed.",
      "The record has shell check:a:0 where the run now asks for agent implement:a:0.",
      "The configuration or the build changed since the run began.",
      "To finish it: keep it, quit pi, restore the configuration and the build that it began with, start pi in this session again and resume the run.",
      `The slices that it has accepted are commits on its own branches, which this command lists: ${LIST}`,
      "If you end it, the slices accepted before this step (a, b) also go on the branch sdlc/context-flag-partial.",
    ]);
  });

  test("the result claims no branch: only that one it names holds the slices accepted before the step", () => {
    const { ended } = of(["a", "b"]);
    assert.match(ended, /The record has shell check:a:0 .* The configuration or the build changed since the run began\./);
    assert.match(ended, / The partial branch, if this result names one, holds the slices accepted before this step \(a, b\)\. The slices that it has accepted are commits on its own branches, which this command lists: git branch /);
    assert.doesNotMatch(ended, /To finish|context-flag-partial/);
  });

  test("without an accepted slice no branch is spoken of", () => {
    const q = of([]);
    assert.ok(q.dialog.endsWith("No slice was accepted before this step, so ending the run makes no partial branch."));
    assert.doesNotMatch(q.ended, /partial/);
    assert.doesNotMatch(q.waiting, /ending/);
  });

  test("a step's name cannot break the lines", () => {
    const q = otherStep({ ...RUN, version: "0.5.0", differs: `the record has checkpoint x\ny${"z".repeat(9000)}`, accepted: [], branch: "b" });
    assert.equal(q.dialog.split("\n").length, 8);
    for (const text of texts(q)) assert.ok(text.length < 3000);
  });
});

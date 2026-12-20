// v0.2.2: the launch line's entry renderer (spec §7 (4)): Box ⊃ one Text(the core's one-line text). Fake pi-tui constructors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLaunchRenderer } from "../src/adapter/launch-view.ts";
import { formatLaunchLine } from "../src/core/launch.ts";

class Rec {
  args: unknown[];
  children: Rec[] = [];
  constructor(...args: unknown[]) {
    this.args = args;
  }
  addChild(c: Rec) {
    this.children.push(c);
  }
}
const render = makeLaunchRenderer({ Box: Rec as never, Text: Rec as never });
const DATA = { task: "fix the bug", tierFloor: "low", contextFiles: 1, nonce: "6f1c2b3a-4d5e" };

test("the renderer builds Box(1, 0, customMessageBg) ⊃ Text(the core's line, 0, 0)", () => {
  const asked: string[] = [];
  const box = render({ data: DATA }, { expanded: false }, { bg: (k: string, s: string) => (asked.push(k), `<${s}>`) }) as Rec;
  assert.equal(box.args[0], 1);
  assert.equal((box.args[2] as (s: string) => string)("x"), "<x>");
  assert.deepEqual(asked, ["customMessageBg"]);
  assert.equal(box.children.length, 1);
  assert.deepEqual(box.children[0].args, [formatLaunchLine(DATA), 0, 0]);
});

test("without a theme background the Box has none; an entry without data still renders one line", () => {
  const box = render({}, { expanded: true }, {}) as Rec;
  assert.equal(box.args[2], undefined);
  const text = box.children[0].args[0] as string;
  assert.ok(text.startsWith("sdlc-hybrid ▸ ") && !text.includes("\n"), text);
});

test("hostile task text (newline, U+2028, bidi override, ESC) is one line in the Text", () => {
  const box = render({ data: { ...DATA, task: "a\nb\u2028c\u202ed\u001b[2Je" } }, { expanded: false }, {}) as Rec;
  const text = box.children[0].args[0] as string;
  assert.doesNotMatch(text, /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u);
  assert.ok(text.includes("a b c d [2Je"), text);
});

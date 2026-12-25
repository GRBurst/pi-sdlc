// `contained`: markdown a model wrote (the brief's overview, the design's texts) stays markdown, but nothing it leaves open reaches
// what the core writes after it. checks/inline-render renders the result with pi and with GitHub's parser.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { contained } from "../src/core/contained.ts";
import { hostileMarkdown } from "./support/hostile-text.ts";
import { Rng } from "./support/sim.ts";

describe("contained: markdown a model wrote ends where it ends", () => {
  test("markdown that leaves nothing open is returned as it is", () => {
    for (const text of [
      "", "# T\n\n**Tier** `standard`, [why](http://e.x).\n\n- AC-1: a\n- AC-2: b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n", "a < b, a <= b, 3 <4, x <- y",
      "[why](http://e.x) and [a note] at a start", "Costs $5, `$HOME`, and \\[ in a line", "<https://e.x/a_b> and `pi-sdlc <task>`", "``a ` <b>``",
      "1. Run:\n   ```sh\n   pi <file>\n   ```\n2. Look", "- a\n\n  ```\n  <pre>\n  ```\n\nb", "- ```\n  code\n  ```\n\nb", "```html\n<pre>\n[a\n$$\n```\nb", "> a\n> b\n\nc",
      "~~~\n```\n~~~", "- a\n  - b\n\n    ```\n    code\n    ```\n",
    ]) assert.equal(contained(text), text);
  });

  // [what would stay open, the text, the text contained]
  const OPEN: readonly [string, string, string][] = [
    ["a fence", "```ts\ncode\n", "```ts\ncode\n```"],
    ["a fence that may be a list item's: its lines and its end keep the item open", "- a\n\n  ```\n  code\nb", "- a\n\n  ```\n  code\n  b\n  ```"],
    ["a fence after an item's marker", "- ```\n  code", "- ```\n  code\n  ```"],
    ["a fence after a number", "1. ```\n\n   code", "1. ```\n\n   code\n   ```"],
    ["a fence whose end only GitHub reads", "```\na\n```\t\nb", "```\na\n```\nb"],
    ["a fence whose end only pi reads", "```\na\n```~~~\nb", "````\na\n```~~~\nb\n````"],
    ["a fence whose end has a blank that is none", "```\na\n```\u00a0\nb", "````\na\n```\u00a0\nb\n````"],
    ["a fence after a line end that is not \\n", "a\r```\rb", "a\n```\nb\n```"],
    ["a fence with a line separator in its first line, which ends no line", "```\u2028\na", "```\u2028\na\n```"],
    ["a fence whose end is indented", "- a\n\n  ```\n  x\n    ```\nb", "- a\n\n  ```\n  x\n  ```\nb"],
    ["a fence whose end only pi reads, behind a tab", "```\na\n\t```\nb", "````\na\n\t```\nb\n````"],
    ["a fence for pi, which reads a tab as three blanks", "\t```\na\n \t \t```", "    ```\na\n        ```"],
    ["a footnote, whose text comes last", "- [^1]: a[^1]", "- [\\^1]: a[\\^1]"],
    ["a quote, whose paragraph may go on without its mark: pi's parser then loses count of what it has read", "> a\nb\n > c\n```\nd\n```", "> a\n\nb\n > c\n\n```\nd\n```"],
    ["a comment", "a <!-- b", "a &lt;!-- b"],
    ["an html block", "<pre>\na", "\\<pre>\na"],
    ["an html block of another kind", "<?a\n\n<!A\n\n<![CDATA[", "\\<?a\n\n\\<!A\n\n\\<![CDATA["],
    ["an element, which hides or styles what comes after", "a <details>b</details> <a href=\"x\">", "a \\<details>b\\</details> \\<a href=\"x\">"],
    ["an element behind an escaped backslash", "\\\\<b> \\<b>", "\\\\\\<b> \\<b>"],
    ["an element beside code", "`a` <b> `<b>` `", "`a` \\<b> `<b>` `"],
    ["an element that is no code: the line above opened some", "a `\n`<b>` c\n\n`<b>`", "a `\n`\\<b>` c\n\n`<b>`"],
    ["an element that is no code: a line further above opened some", "a `\nb\n`<b>`", "a `\nb\n`\\<b>`"],
    ["an element that is no code: the backticks are not as many", "`<b>`` a", "`\\<b>`` a"],
    ["an element that is no code: an address in angle brackets would take the backtick", "<mailto:a`> ` `<b>`", "\\<mailto:a`> ` `<b>`"],
    ["what a line below open code has", "a `\nhttps://e.x<b> [^1]", "a `\nhttps://e.x \\<b> [\\^1]"],
    ["an element that is no code: the backtick is escaped", "\\`<b>\\`", "\\`\\<b>\\`"],
    ["an element behind an address, which takes a backslash as its own", "https://e.x<b> www.e.x\\<b> `https://e.x/<id>`", "https://e.x \\<b> www.e.x\\ \\<b> `https://e.x/<id>`"],
    ["an element that is no code: an address takes the backtick as its own", "https://e.x` `<b>`\n`<b>`", "https://e.x` `\\<b>`\n`\\<b>`"],
    ["an element that is no code for GitHub: backticks before it open none", "``` `a` `<b>`", "``` `a` `\\<b>`"],
    ["an element that is no code: a cell of a table took a backtick", "| ` | ` `<b>` |", "| ` | ` `\\<b>` |"],
    ["an element that is no code: two cells of a table", "| ` | <b>` |", "| ` | \\<b>` |"],
    ["math", "$$ a\n\n\\[ b", "``$$`` a\n\n``\\[`` b"],
    ["math behind a paragraph's first character, where pi looks for it too", "a $$ b\n\n\\\\[ c\n\n\\$$ d", "a ``$$`` b\n\n``\\[`` c\n\n``$$`` d"],
    ["a definition, whose title takes all up to the next quote", "[a]: b \"c", "``[``a]: b \"c"],
    ["an indented definition", "  [a]: b", "  ``[``a]: b"],
    ["the label of a definition, which takes all up to the next `]:`", "a\n\n[b c\n", "a\n\n``[``b c\n"],
  ];
  for (const [what, text, want] of OPEN) test(`closed or shown as text: ${what}`, () => assert.equal(contained(text), want));

  test("in a fence that may be another one's content, html is stopped too", () => {
    assert.equal(contained("- a\n\n     ```\n  ```\n  <b>\n  ```"), "- a\n\n     ```\n  ```\n  \\<b>\n  ```");
    const certain = "- a\n\n     ```\n```\n<b>\n```";
    assert.equal(contained(certain), certain, "one that is not indented is no other one's");
  });

  test("code after an escaped backtick, or after a quote that opened some, is code", () => {
    assert.equal(contained("\\` `<b>`"), "\\` `<b>`");
    assert.equal(contained("> a `\n`<b>`"), "> a `\n\n`<b>`");
  });

  test("code after a fence is code again, whatever was open above it", () => {
    const text = "a `\n```\nx\n```\n`<b>`";
    assert.equal(contained(text), text);
  });

  test("property: it is idempotent: the overview gate and the sections each apply it", () => {
    const rng = new Rng(0x7a11);
    for (let i = 0; i < 20000; i++) {
      const text = hostileMarkdown(rng);
      const once = contained(text);
      assert.equal(contained(once), once, JSON.stringify(text));
    }
  });

  test("time: linear in the length for what makes a scan start again", () => {
    for (const part of ["`", "``` ", "[", "[a\\", "<", "\\", "$$", "```\n", "- ```\n", "`<b>\n", "a`b``c```d", " ", "\n"]) {
      const text = part.repeat(Math.ceil(32768 / part.length));
      const start = process.cpuUsage();
      contained(text);
      const { user, system } = process.cpuUsage(start);
      assert.ok(user + system < 1_000_000, `${JSON.stringify(part)}: ${(user + system) / 1000} ms`);
    }
  });
});

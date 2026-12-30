// The one byte helper of the core (spec §8; review note N3): `utf8Bytes` counts UTF-8 bytes like
// `Buffer.byteLength` does, for every string including lone surrogates (3 bytes, U+FFFD), and
// `utf8Encode` is the hand-written encoder behind it (the core has no TextEncoder or Buffer).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { cell, code, cutLine, inline, oneLine, span, utf8Bytes, utf8Encode } from "../src/core/text.ts";
import { hostileText, withoutEscapes } from "./support/hostile-text.ts";
import { Rng } from "./support/sim.ts";

test("oneLine: whitespace runs, controls, line/paragraph separators and bidi controls become one blank; trimmed (M2.7 review L5)", () => {
  assert.equal(oneLine("  a\n\r\n b\tc\u0000d\u2028e\u2029f\u202eg\u2066h  "), "a b c d e f g h");
  assert.equal(oneLine("plain"), "plain");
  assert.equal(oneLine("\n \n"), "");
  assert.equal(oneLine("a\u200eb\u200fc\u061cd\u200be\u200cf\u200dg"), "a b c d e f g");
});

/** mulberry32: a small deterministic PRNG over a 32-bit seed. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Code units of every width, boundary code points and lone surrogates of both kinds. */
const PIECES = [
  "a", "Z", "0", " ", "\n", "\t", "\u0000", "\u001f", "\u007f", "\u0080", "\u07ff", "\u0800", "é", "€",
  "\uffff", "\ufffd", "\ud7ff", "\ue000", "😀", "\u{10000}", "\u{10ffff}", "\ud800", "\udbff", "\udc00", "\udfff",
];

describe("utf8Bytes", () => {
  test("ASCII, multibyte and astral strings", () => {
    assert.equal(utf8Bytes(""), 0);
    assert.equal(utf8Bytes("abc"), 3);
    assert.equal(utf8Bytes("é"), 2);
    assert.equal(utf8Bytes("€"), 3);
    assert.equal(utf8Bytes("日本語"), 9);
    assert.equal(utf8Bytes("😀"), 4); // a surrogate pair is one 4-byte code point
    assert.equal(utf8Bytes("a😀é"), 1 + 4 + 2);
  });

  test("a lone surrogate counts 3 bytes, as Buffer.byteLength does", () => {
    for (const s of ["\ud800", "\udbff", "\udc00", "\udfff", "a\ud800b", "\udc00\ud800", "\ud800\ud800", "😀\ud800", "\udc00😀"]) {
      assert.equal(utf8Bytes(s), Buffer.byteLength(s, "utf8"), JSON.stringify(s));
    }
    assert.equal(utf8Bytes("\ud800"), 3);
    assert.equal(utf8Bytes("\udc00\ud800"), 6, "a low surrogate before a high one is not a pair");
  });

  test("equals Buffer.byteLength for random strings of every kind of code point", () => {
    const r = prng(0xb17e5);
    for (let i = 0; i < 500; i++) {
      let s = "";
      for (let n = Math.floor(r() * 40); n > 0; n--) s += PIECES[Math.floor(r() * PIECES.length)];
      assert.equal(utf8Bytes(s), Buffer.byteLength(s, "utf8"), JSON.stringify(s));
    }
  });
});

describe("utf8Encode", () => {
  test("is the UTF-8 encoding Buffer.from gives, a lone surrogate as U+FFFD (EF BF BD)", () => {
    assert.deepEqual(utf8Encode("a€😀"), [0x61, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80]);
    assert.deepEqual(utf8Encode("\ud800"), [0xef, 0xbf, 0xbd]);
    assert.deepEqual(utf8Encode("\udc00x"), [0xef, 0xbf, 0xbd, 0x78]);
    const r = prng(0xe9c0de);
    for (let i = 0; i < 500; i++) {
      let s = "";
      for (let n = Math.floor(r() * 40); n > 0; n--) s += PIECES[Math.floor(r() * PIECES.length)];
      assert.deepEqual(utf8Encode(s), [...Buffer.from(s, "utf8")], JSON.stringify(s));
      assert.equal(utf8Encode(s).length, utf8Bytes(s));
    }
  });
});

describe("one byte helper (N3)", () => {
  test("no module of src/core but text.ts defines a byte counter or an encoder, and none uses a host encoder", () => {
    const dir = new URL("../src/core/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const src = readFileSync(new URL(f, dir), "utf8");
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      assert.ok(!/\bTextEncoder\b|\bBuffer\b/.test(code), `${f} uses a host encoder`);
      if (f === "text.ts") continue;
      assert.ok(!/(?:const|function)\s+(?:bytes|utf8Bytes|utf8Encode)\s*[=(]/.test(src), `${f} defines its own byte helper`);
    }
  });
});

describe("inline: one line of prose, readable, that no renderer reads as markup", () => {
  test("what a model writes in passing stays as it is", () => {
    for (const text of [
      "plain words", "(int 0..20 / int 1..100)", "a-b", "v1.2.3", "src/core/text.ts:37", "f(x)", "snake_case", "Use {x: 1} | null!", "a[0", "C:\\dir\\new", "\\d+",
      "2 * 3", "a _ b", "a < b", "a > b", "x => y", "R&D & more", "&copy", "#12 and C# too", "#tag", "-5 to +5", "--flag", "1.5 s", "1.x", "a - b", "a = b",
      "about ~5 ms", "@scope/name", "user@host", "ssh: a/b", "WWW.e.x", "wow. ok", "Az09 /,;\"'?=@^%éü日本😀",
    ]) assert.equal(inline(text), text);
  });

  test("a line is oneLine's", () => {
    assert.equal(inline("  a\n## b  "), "a ## b");
    assert.equal(inline("a\u2028b\u202ec"), "a b c", "line separators and bidi controls are one blank");
    assert.equal(inline(" \n\t "), "");
  });

  // one line per clause of the rule: [what it would be, the text, the text escaped]
  const ESCAPED: readonly [string, string, string][] = [
    ["an escape", "a\\*b \\\\ \\(x\\)", "a\\\\\\*b \\\\\\ \\\\(x\\\\)"],
    ["an escape of what the caller writes next", "a\\", "a\\\\"],
    ["code", "`a` ```", "\\`a\\` \\`\\`\\`"],
    ["a link", "[a](http://e.x) [a][b] [a]", "[a\\](http\\://e.x) [a\\][b\\] [a\\]"],
    ["an image", "![a](b)", "![a\\](b)"],
    ["a definition, a footnote", "[a]: b [^1]", "[a\\]: b [^1\\]"],
    ["a footnote's text, which GitHub shows nowhere", "[^1]: a", "[\\^1\\]: a"],
    ["a task", "[x] done", "[x\\] done"],
    ["math", "$x$ $$x$$ $", "\\$x\\$ \\$\\$x\\$\\$ \\$"],
    ["emphasis", "*a* **b** 2*3", "\\*a\\* \\*\\*b\\*\\* 2\\*3"],
    ["emphasis, with _ outside a word", "_a_ (_b_) é_é __c__", "\\_a\\_ (\\_b\\_) é\\_é \\_\\_c\\_\\_"],
    ["a strikethrough", "~~a~~ ~b~", "\\~\\~a\\~\\~ ~b\\~"],
    ["what GitHub looks past for the end of the caller's bold", "a ~", "a \\~"],
    ["html", "<b>x</b>", "\\<b>x\\</b>"],
    ["a comment, also where an escape does not count: in html the caller's text left open", "<!-- c -->", "\\<\\!-- c -->"],
    ["what pi takes for html, up to the next >, when it looks for the end of the caller's bold", "a <= b", "a \\<= b"],
    ["an entity", "&amp; &#35; &#x23;", "\\&amp; \\&#35; \\&#x23;"],
    ["a bare address", "http://e.x www.e.x", "http\\://e.x www\\.e.x"],
    ["a mail address", "m.a+b@e.co p@1.2.3", "m.a+b\\@e.co p\\@1.2.3"],
    ["a heading", "# a", "\\# a"],
    ["a heading of the lowest level", "###### a", "\\###### a"],
    ["an empty heading", "##", "\\##"],
    ["the end of a heading", "a ##", "a \\##"],
    ["a quote", ">a", "\\>a"],
    ["a bullet", "- a", "\\- a"],
    ["a bullet with a plus", "+ a", "\\+ a"],
    ["an empty bullet", "+", "\\+"],
    ["a number", "1. a", "1\\. a"],
    ["a number with a bracket", "12) a", "12\\) a"],
    ["a number of nine digits, the longest a list starts with", "123456789. a", "123456789\\. a"],
    ["an empty item", "1.", "1\\."],
    ["a rule, or the line that makes the one above it a heading", "---", "\\---"],
    ["a rule with blanks", "- - -", "\\- - -"],
    ["the line that makes the one above it a heading", "===", "\\==="],
    ["the line that makes the one above it a table's head", "|:-:| - |", "\\|:-:| - |"],
    ["the same of a table with one column", ":-", "\\:-"],
  ];
  for (const [what, text, escaped] of ESCAPED) {
    test(`escaped, ${what}: ${text}`, () => assert.equal(inline(text), escaped));
  }

  test("property: the result is one line, and without the backslashes that escape it is oneLine's text", () => {
    const rng = new Rng(0x1d3a5);
    for (let i = 0; i < 20000; i++) {
      const text = hostileText(rng);
      const out = inline(text);
      assert.ok(!/[\n\r\u2028\u2029]/.test(out), JSON.stringify(text));
      assert.equal(withoutEscapes(out), oneLine(text), JSON.stringify(text));
    }
  });

  test("property: no bracket is behind a backslash that escapes it: pi reads \\( and \\[ as math", () => {
    const rng = new Rng(0x3a7);
    for (let i = 0; i < 20000; i++) {
      const text = hostileText(rng);
      assert.ok(!/(?<!\\)(?:\\\\)*\\[([]/.test(inline(text)), JSON.stringify(text));
    }
  });

  test("the core has this one escape: no other module puts a backslash before what it matches", () => {
    const dir = new URL("../src/core/", import.meta.url);
    const holders = readdirSync(dir)
      .filter((n) => n.endsWith(".ts"))
      .filter((f) => readFileSync(new URL(f, dir), "utf8").includes('"\\\\$&"'));
    assert.deepEqual(holders, ["text.ts"]);
  });
});

/** What a reader sees of a line the core wrote: escapes and code spans read, anything else that is markup refused. */
function read(line: string): string {
  let shown = "";
  for (let rest = line; rest !== "";) {
    const m = /^\\([!-/:-@[-`{-~])|^(`+)(?!`)([^]*?[^`])\2(?!`)|^[^`]/u.exec(rest);
    assert.ok(m !== null, `a code span is open in ${line}`);
    shown += m[1] ?? (m[3] === undefined ? m[0] : /^ .* $/.test(m[3]) ? m[3].slice(1, -1) : m[3]);
    rest = rest.slice(m[0].length);
  }
  return shown;
}

describe("cutLine: a line the core wrote, cut to a length without opening what an escape or a code span closed", () => {
  test("a line within the length is returned as it is; a longer one ends in …", () => {
    assert.equal(cutLine("abcd", 4), "abcd");
    assert.equal(cutLine("abcde", 4), "abc…");
    assert.equal(cutLine("a😀😀b", 3), "a😀…", "characters, not code units");
  });
  test("an escape is kept or left out, never cut in two", () => {
    assert.equal(cutLine("a\\*b\\*", 4), "a\\*…");
    assert.equal(cutLine("a\\*b\\*", 3), "a…");
  });
  test("a code span is closed where it is cut", () => {
    assert.equal(cutLine("`abcdef` → `g`", 6), "`abc…`");
    assert.equal(cutLine("``a`bcdef`` x", 9), "``a`bc…``");
    assert.equal(cutLine("`` `abcdef ``", 9), "`` `a… ``", "the blanks beside a backtick stay a pair");
  });
  test("a code span with no room for one character of it is left out", () => {
    assert.equal(cutLine("ab `cdefgh`", 6), "ab …");
    assert.equal(cutLine(`a ${code("`".repeat(9))}`, 20), "a …");
  });
  test("property: a line of the core's, cut at any length, reads as the start of the whole line and …", () => {
    const rng = new Rng(0xc07);
    for (let i = 0; i < 3000; i++) {
      const [a, b] = [hostileText(rng), hostileText(rng)];
      for (const line of [`${span(a)} → ${span(b)}`, `- ${span(a)}: ${inline(b)}`, `# q3: ${inline(a)}`]) {
        const whole = read(line);
        const n = Array.from(line).length;
        for (let max = 1; max < n; max++) {
          const cut = cutLine(line, max);
          assert.ok(Array.from(cut).length <= max, `${max} of ${line}: ${cut}`);
          const shown = read(cut);
          assert.ok(shown.endsWith("…") && whole.startsWith(shown.slice(0, -1)), `${max} of ${line}: ${cut}`);
        }
        assert.equal(cutLine(line, n), line);
      }
    }
  });
});

describe("code and span (M6.8 review L4): the one inline code span of the core", () => {
  test("code: one line, fenced by a backtick run longer than any inside, padded when it starts or ends with a backtick", () => {
    assert.equal(code("src/auth.ts:10"), "`src/auth.ts:10`");
    assert.equal(code("a\nb"), "`a b`");
    assert.equal(code("a`b"), "``a`b``");
    assert.equal(code("`a"), "`` `a ``");
    assert.equal(code("a``b`"), "``` a``b` ```");
  });

  test("code: two backticks before what pi reads as display math behind one, at the start of a paragraph", () => {
    assert.equal(code("$$ a"), "``$$ a``");
    assert.equal(code("\\[a\\]"), "``\\[a\\]``");
    assert.equal(code("$a \\[b"), "`$a \\[b`");
  });

  test("span: code, and an empty (or blank) text is `-`: an empty span is no span", () => {
    assert.equal(span("auth_security_trust"), "`auth_security_trust`");
    assert.equal(span(""), "-");
    assert.equal(span(" \n\t "), "-");
    assert.equal(span("\u200b"), "-");
  });

  test("one copy: ledger.ts, proposal.ts and brief.ts define neither", () => {
    const dir = new URL("../src/core/", import.meta.url);
    for (const f of ["ledger.ts", "proposal.ts", "brief.ts"]) {
      const src = readFileSync(new URL(f, dir), "utf8");
      assert.ok(!/(?:const|function)\s+(?:code|span)\s*[=(<]/.test(src), `${f} defines its own code span`);
    }
  });
});

describe("cell (M6.12 review decision 7, M6.24): the one table cell of the core", () => {
  test("one line (oneLine), then `\\` and `|` escaped, backslashes first", () => {
    assert.equal(cell("a|b"), "a\\|b");
    assert.equal(cell("a\\"), "a\\\\");
    assert.equal(cell("a\\|b"), "a\\\\\\|b");
    assert.equal(cell(" x\r\n## H\u202e\t "), "x ## H");
    assert.equal(cell(""), "");
  });

  test("model text is escaped as in prose: no link, bold or html in a cell; a plain sentence gets no backslash", () => {
    assert.equal(cell("**b** a|b"), "\\*\\*b\\*\\* a\\|b");
    assert.equal(cell("Use the core, then a - b (c)."), "Use the core, then a - b (c).");
    assert.equal(cell("see [x](y) <i>z</i>"), inline("see [x](y) <i>z</i>"));
  });

  test("one copy: ledger.ts and report.ts define no cell, code or oneLine of their own (they import text.ts')", () => {
    const dir = new URL("../src/core/", import.meta.url);
    for (const f of ["ledger.ts", "report.ts"]) {
      const src = readFileSync(new URL(f, dir), "utf8");
      assert.ok(!/(?:const|function)\s+(?:cell|code|oneLine)\s*[=(<]/.test(src), `${f} defines its own cell, code or oneLine`);
    }
  });
});

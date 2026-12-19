// The one byte helper of the core (spec §8; review note N3): `utf8Bytes` counts UTF-8 bytes like
// `Buffer.byteLength` does, for every string including lone surrogates (3 bytes, U+FFFD), and
// `utf8Encode` is the hand-written encoder behind it (the core has no TextEncoder or Buffer).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { cell, code, inline, oneLine, span, utf8Bytes, utf8Encode } from "../src/core/text.ts";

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

describe("inline (M6.8): the one markdown escape of the core's one-lined texts", () => {
  /** Every ASCII character that can open or continue markup in one line of prose. */
  const SPECIAL = "\\`*_{}[]()#+-.!|<>&~:";

  test("a line is oneLine's, with every markdown-significant ASCII character behind a backslash", () => {
    assert.equal(inline("plain words"), "plain words");
    assert.equal(inline("  a\n## b  "), "a \\#\\# b");
    assert.equal(
      inline("*a* _b_ `c` [d](e) #f 1. g | h <i> &j ~k !l +m -n {o} p:q \\r"),
      "\\*a\\* \\_b\\_ \\`c\\` \\[d\\]\\(e\\) \\#f 1\\. g \\| h \\<i\\> \\&j \\~k \\!l \\+m \\-n \\{o\\} p\\:q \\\\r",
    );
    assert.equal(inline("a\u2028b\u202ec"), "a b c", "line separators and bidi controls are one blank, as in oneLine");
    assert.equal(inline(" \n\t "), "");
  });

  test("a character that is not special stays as it is: letters, digits, blanks, slash, comma, quotes, non-ASCII", () => {
    const keep = "Az09 /,;\"'?=@^%$éü日本😀";
    assert.equal(inline(keep), keep);
  });

  test("property: the result is one line, oneLine's text with each special character escaped once, and no special character stays bare", () => {
    let seed = 0x1d3a5;
    const next = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    const alphabet = [...SPECIAL, "a", "B", "7", " ", "\n", "\t", "é", "😀", "\u2028", "\u200b", "\r"];
    for (let i = 0; i < 400; i++) {
      let raw = "";
      for (let n = Math.floor(next() * 40); n > 0; n--) raw += alphabet[Math.floor(next() * alphabet.length)];
      const out = inline(raw);
      assert.ok(!/[\n\r\u2028\u2029]/.test(out), `one line: ${JSON.stringify(raw)}`);
      assert.equal(out, [...oneLine(raw)].map((c) => (SPECIAL.includes(c) ? `\\${c}` : c)).join(""), JSON.stringify(raw));
      // read back: a backslash is always followed by the special character it escapes, nothing special is bare
      const chars = [...out];
      for (let k = 0; k < chars.length; k++) {
        if (chars[k] === "\\") {
          assert.ok(SPECIAL.includes(chars[k + 1]), `a backslash that escapes nothing: ${JSON.stringify(out)}`);
          k++;
        } else assert.ok(!SPECIAL.includes(chars[k]), `a bare ${chars[k]} in ${JSON.stringify(out)}`);
      }
    }
  });

  test("the escape class is written once in src/core: no module copies it (proposal.ts and brief.ts share text.ts's)", () => {
    const dir = new URL("../src/core/", import.meta.url);
    const holders = readdirSync(dir)
      .filter((n) => n.endsWith(".ts"))
      .filter((f) => readFileSync(new URL(f, dir), "utf8").includes("`*_{}[\\]()#+\\-.!|<>&~:"));
    assert.deepEqual(holders, ["text.ts"]);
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

  test("one copy: ledger.ts and report.ts define no cell, code or oneLine of their own (they import text.ts')", () => {
    const dir = new URL("../src/core/", import.meta.url);
    for (const f of ["ledger.ts", "report.ts"]) {
      const src = readFileSync(new URL(f, dir), "utf8");
      assert.ok(!/(?:const|function)\s+(?:cell|code|oneLine)\s*[=(<]/.test(src), `${f} defines its own cell, code or oneLine`);
    }
  });
});

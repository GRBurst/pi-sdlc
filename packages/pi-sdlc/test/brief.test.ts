// The brief and C1 (spec §8, D19; plan M1.10b): the brief prompt, and `c1Checkpoint`, the checkpoint
// effect that asks the owner to approve the design. pew caps the ENCODED value of a checkpoint
// (prompt ≤ 1024 bytes, `JSON.stringify(context)` ≤ 4096 bytes), so the properties below run over
// random titles, paths and overviews full of newlines, quotes, backslashes, tabs, control
// characters, non-ASCII, astral and lone-surrogate text, with `Buffer.byteLength` and a mirror of
// pew's `validateCheckpoint` as the oracle (the core itself has neither).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { C1_CONTEXT_MAX, C1_PROMPT_MAX, TRUNCATION_LINE, briefPrompt, c1Checkpoint } from "../src/core/brief.ts";
import { contextListing } from "../src/core/prompts.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import type { Design, StartContextItem, Tier } from "../src/core/types.ts";
import { PewValidationError, pewInput, validateCheckpoint } from "./support/pew-validation.ts";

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
const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[int(r, 0, xs.length - 1)];

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
/** pew's measure of a checkpoint's context. */
const encoded = (context: unknown): number => bytes(JSON.stringify(context));
/** The code point of `s` that starts at UTF-16 index `i` (a lone surrogate is its own). */
const codePointAt = (s: string, i: number): string => String.fromCodePoint(s.codePointAt(i) as number);
const splitsPair = (whole: string, at: number): boolean => /[\ud800-\udbff]/.test(whole[at - 1] ?? "") && /[\udc00-\udfff]/.test(whole[at] ?? "");

const TIER: Tier = "standard";
const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir and name it in the call.",
  design: "Parse the flags, stat the files, copy them, list them in args.startContext.",
  acceptance: ["--context a.md b.md copies both", "no context is a [] startContext"],
  tier: "standard",
  tierRationale: "The task names no tier.",
};
const TASK = "Add a --context flag to /sdlc-hybrid";
const OVERVIEW_PATH = "/home/u/.pi/agent/pi-sdlc/launch/0b9e7c1e-4f4f-4c2a-9f3a-6c1d2e3f4a5b/overview.md";
const SENTINEL: StartContextItem = { path: "/agent/pi-sdlc/launch/n-1/context/1-SENTINEL-9f3a.md", bytes: 4096 };
const NAME = "sdlc-approve-design";
const fixedPart = (tier: Tier, path: string): string => `Approve design  at tier ${tier}? Overview: ${path}`;

describe("the pew mirror (test support)", () => {
  const ok = { name: "n", prompt: "p", context: ["a"] };
  const code = (f: () => unknown): string | undefined => {
    try {
      f();
    } catch (e) {
      assert.ok(e instanceof PewValidationError, String(e));
      return e.code;
    }
    return undefined;
  };

  test("accepts exactly name, prompt and a JSON context within the caps", () => {
    assert.deepEqual(validateCheckpoint(ok), ok);
    assert.deepEqual(validateCheckpoint({ ...ok, prompt: "x".repeat(1024) }).prompt.length, 1024);
    assert.equal(code(() => validateCheckpoint({ ...ok, prompt: "x".repeat(1025) })), "INVALID_METADATA");
    assert.equal(code(() => validateCheckpoint({ ...ok, prompt: "é".repeat(513) })), "INVALID_METADATA", "bytes, not characters");
    const fits = ["a".repeat(4092)]; // ["…"] = 4 + 4092 bytes
    assert.equal(encoded(fits), 4096);
    validateCheckpoint({ ...ok, context: fits });
    assert.equal(code(() => validateCheckpoint({ ...ok, context: ["a".repeat(4093)] })), "INVALID_METADATA");
    assert.equal(code(() => validateCheckpoint({ ...ok, context: "a".repeat(4095) })), "INVALID_METADATA", "the two quote bytes count");
    assert.equal(code(() => validateCheckpoint({ ...ok, context: ['"'.repeat(2047)] })), "INVALID_METADATA", "an escaped quote is two bytes");
  });

  test("rejects other keys, an empty name and a context that is not JSON", () => {
    for (const bad of [
      { ...ok, kind: "checkpoint" },
      { ...ok, view: "/x" },
      { ...ok, name: "" },
      { ...ok, name: " \t" },
      { ...ok, name: 3 },
      { ...ok, prompt: 3 },
      { name: "n", prompt: "p" },
      { ...ok, context: undefined },
      { ...ok, context: () => 1 },
      { ...ok, context: [Number.NaN] },
      null,
      [],
      "x",
    ]) {
      assert.equal(code(() => validateCheckpoint(bad)), "INVALID_METADATA", JSON.stringify(bad));
    }
  });
});

describe("constants", () => {
  test("C1_CONTEXT_MAX is 4000, a margin below pew's 4096; the prompt cap is pew's 1024", () => {
    assert.equal(C1_CONTEXT_MAX, 4000);
    assert.equal(C1_PROMPT_MAX, 1024);
    assert.equal(TRUNCATION_LINE, "… (truncated, see overview.md)");
  });
});

describe("c1Checkpoint: the shape and the prompt", () => {
  test("the effect: name, prompt, context lines and the overview's path as view, nothing else", () => {
    const e = c1Checkpoint(DESIGN, "critical", OVERVIEW_PATH, "# Title\n\nA short overview.\n");
    assert.deepEqual(e, {
      name: NAME,
      prompt: `Approve design A --context flag at tier critical? Overview: ${OVERVIEW_PATH}`,
      context: ["# Title", "", "A short overview.", ""],
      view: OVERVIEW_PATH,
    });
    assert.deepEqual(Object.keys(e).sort(), ["context", "name", "prompt", "view"]);
  });

  test("a prompt that fits is the template whole; the tier is the argument's, not the design's proposal", () => {
    for (const tier of ["low", "standard", "critical"] as const) {
      const e = c1Checkpoint(DESIGN, tier, OVERVIEW_PATH, "x");
      assert.equal(e.prompt, `Approve design ${DESIGN.title} at tier ${tier}? Overview: ${OVERVIEW_PATH}`);
    }
  });

  test("an overview that fits keeps every line and adds no truncation line", () => {
    const text = "# Title\n\n- one\n- \"two\" \\ three\n\ttabbed\n";
    const e = c1Checkpoint(DESIGN, TIER, OVERVIEW_PATH, text);
    assert.deepEqual(e.context, text.split("\n"));
    assert.ok(!e.context.includes(TRUNCATION_LINE));
    assert.deepEqual(c1Checkpoint(DESIGN, TIER, OVERVIEW_PATH, "").context, [""]);
  });

  test("the title is cut first, at a code-point boundary, and the path is never cut", () => {
    const title = "😀é".repeat(600); // 3600 bytes
    const e = c1Checkpoint({ ...DESIGN, title }, TIER, OVERVIEW_PATH, "x");
    assert.ok(bytes(e.prompt) <= 1024 && bytes(e.prompt) >= 1024 - 4, String(bytes(e.prompt)));
    assert.ok(e.prompt.startsWith("Approve design 😀é"));
    assert.ok(e.prompt.endsWith(`… at tier ${TIER}? Overview: ${OVERVIEW_PATH}`), "a cut title ends with …");
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(e.prompt), "no lone surrogate from the cut");
    assert.equal(e.view, OVERVIEW_PATH);
  });

  test("the budget is exact: a title that fills 1024 bytes stays whole, one byte more is cut, the … counted", () => {
    const room = 1024 - bytes(fixedPart(TIER, OVERVIEW_PATH));
    const whole = c1Checkpoint({ ...DESIGN, title: "t".repeat(room) }, TIER, OVERVIEW_PATH, "x");
    assert.equal(bytes(whole.prompt), 1024);
    assert.ok(whole.prompt.includes("t".repeat(room)));
    const cut = c1Checkpoint({ ...DESIGN, title: "t".repeat(room + 1) }, TIER, OVERVIEW_PATH, "x");
    assert.equal(bytes(cut.prompt), 1024);
    assert.equal(cut.prompt, `Approve design ${"t".repeat(room - 3)}… at tier ${TIER}? Overview: ${OVERVIEW_PATH}`, "the … (3 bytes) takes the place of the last three");
  });

  test("a path that leaves no room even for an empty title is a caller's error: RangeError, never a cut path", () => {
    const room = 1024 - bytes(fixedPart(TIER, ""));
    const edge = "/" + "p".repeat(room - 1);
    const e = c1Checkpoint(DESIGN, TIER, edge, "x");
    assert.equal(bytes(e.prompt), 1024);
    assert.equal(e.prompt, `Approve design  at tier ${TIER}? Overview: ${edge}`, "the title is cut down to nothing");
    assert.throws(() => c1Checkpoint(DESIGN, TIER, `${edge}p`, "x"), RangeError);
    assert.throws(() => c1Checkpoint(DESIGN, TIER, "é".repeat(600), "x"), RangeError);
  });

  test("the RangeError names the path's bytes and the prompt's fixed text, also for a path under 1024 bytes (F5)", () => {
    const fixed = bytes(fixedPart(TIER, ""));
    const path = "p".repeat(1024 - fixed + 1); // 1000-odd bytes: under the cap alone, over it with the fixed text
    assert.ok(bytes(path) < 1024);
    assert.throws(
      () => c1Checkpoint(DESIGN, TIER, path, "x"),
      (e: unknown) =>
        e instanceof RangeError &&
        e.message.includes(`path (${bytes(path)} bytes)`) &&
        e.message.includes(`fixed text takes ${fixed} bytes`) &&
        !/alone/.test(e.message),
    );
  });

  test("the … needs its 3 bytes: with 3 left a cut title is just …, with fewer it is empty (F2)", () => {
    // `left` = what the path leaves for the title
    for (const [left, shown] of [[3, "…"], [2, ""], [1, ""], [0, ""], [4, "a…"]] as const) {
      const path: string = "/" + "p".repeat(1024 - bytes(fixedPart(TIER, "")) - 1 - left);
      const e = c1Checkpoint({ ...DESIGN, title: "abcdefgh" }, TIER, path, "x");
      assert.equal(bytes(e.prompt) <= 1024, true, String(left));
      assert.equal(e.prompt, `Approve design ${shown} at tier ${TIER}? Overview: ${path}`, `room ${left}`);
    }
    const two = "/" + "p".repeat(1024 - bytes(fixedPart(TIER, "")) - 1 - 2);
    assert.equal(c1Checkpoint({ ...DESIGN, title: "ab" }, TIER, two, "x").prompt, `Approve design ab at tier ${TIER}? Overview: ${two}`, "a title that fits whole needs no …");
  });

  test("newlines and control characters (C0, DEL, C1) in the title become one space per run, before measuring (F7)", () => {
    const title = "Add\n\n\tflag\u0001\u007fnow\u0085end";
    const e = c1Checkpoint({ ...DESIGN, title }, TIER, OVERVIEW_PATH, "x");
    assert.equal(e.prompt, `Approve design Add flag now end at tier ${TIER}? Overview: ${OVERVIEW_PATH}`);
    assert.equal(c1Checkpoint({ ...DESIGN, title: "\n a \r\n" }, TIER, OVERVIEW_PATH, "x").prompt, `Approve design a at tier ${TIER}? Overview: ${OVERVIEW_PATH}`, "the ends are trimmed");
    assert.equal(c1Checkpoint({ ...DESIGN, title: "\n\n" }, TIER, OVERVIEW_PATH, "x").prompt, `Approve design  at tier ${TIER}? Overview: ${OVERVIEW_PATH}`);
    // measured after the collapse: 600 newlines cost one space, not 600 bytes
    const many = c1Checkpoint({ ...DESIGN, title: `a${"\n".repeat(600)}b` }, TIER, OVERVIEW_PATH, "x");
    assert.equal(many.prompt, `Approve design a b at tier ${TIER}? Overview: ${OVERVIEW_PATH}`);
    // a title cut after the collapse keeps no control character
    const cut = c1Checkpoint({ ...DESIGN, title: "ab\ncd ".repeat(400) }, TIER, OVERVIEW_PATH, "x");
    assert.ok(cut.prompt.includes("ab cd ab cd") && cut.prompt.includes("… at tier"));
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(cut.prompt));
  });

  test("the effect minus kind and view is what pew's checkpoint() accepts", () => {
    validateCheckpoint(pewInput(c1Checkpoint(DESIGN, TIER, OVERVIEW_PATH, "# t\n\nbody")));
  });
});

/** What the cut of `overview` must be, checked with `Buffer.byteLength` (the oracle) and not with the
 * implementation's helper: within the cap; whole iff the whole fits; else the kept lines are a prefix
 * of the overview's lines (the last one possibly cut, at a code-point boundary, and only when it alone
 * exceeds the cap), the cut is as late as it can be, and the truncation line closes the list. */
function assertContext(overview: string, context: string[], label: string): "whole" | "lines" | "line" {
  const lines = overview.split("\n");
  assert.ok(encoded(context) <= C1_CONTEXT_MAX, `${label}: ${encoded(context)} bytes`);
  validateCheckpoint({ name: NAME, prompt: "p", context });
  if (encoded(lines) <= C1_CONTEXT_MAX) {
    assert.deepEqual(context, lines, `${label}: a fitting overview is kept whole, with no truncation line`);
    return "whole";
  }
  assert.equal(context[context.length - 1], TRUNCATION_LINE, `${label}: a cut overview ends with the truncation line`);
  const kept = context.slice(0, -1);
  let whole = 0;
  while (whole < kept.length && kept[whole] === lines[whole]) whole++;
  assert.ok(whole >= kept.length - 1, `${label}: only the last kept line may differ from the overview's`);
  const next = lines[whole];
  assert.notEqual(next, undefined, `${label}: something was cut`);
  if (whole === kept.length) {
    if (encoded([next, TRUNCATION_LINE]) <= C1_CONTEXT_MAX) {
      assert.ok(encoded([...kept, next, TRUNCATION_LINE]) > C1_CONTEXT_MAX, `${label}: the next whole line would still fit`);
      return "lines";
    }
    assert.ok(encoded([...kept, codePointAt(next, 0), TRUNCATION_LINE]) > C1_CONTEXT_MAX, `${label}: not even one code point of the next line fits`);
    return "lines";
  }
  const part = kept[whole];
  assert.ok(part !== "" && next.startsWith(part) && part.length < next.length, `${label}: a cut line is a proper prefix of its line`);
  assert.ok(!splitsPair(next, part.length), `${label}: the cut splits a surrogate pair`);
  assert.ok(encoded([next, TRUNCATION_LINE]) > C1_CONTEXT_MAX, `${label}: only a line that alone exceeds the cap is cut`);
  const more = part + codePointAt(next, part.length);
  assert.ok(encoded([...kept.slice(0, -1), more, TRUNCATION_LINE]) > C1_CONTEXT_MAX, `${label}: one more code point would still fit`);
  return "line";
}

describe("c1Checkpoint: the context", () => {
  const ctx = (overview: string): string[] => c1Checkpoint(DESIGN, TIER, OVERVIEW_PATH, overview).context;
  const truncCost = encoded(TRUNCATION_LINE);

  test("the cap is on the encoded array: 4000 bytes fit, 4001 are cut", () => {
    const one = (n: number): string => "a".repeat(n);
    assert.equal(encoded([one(3996)]), 4000);
    assert.deepEqual(ctx(one(3996)), [one(3996)]);
    const cut = ctx(one(3997));
    assert.equal(encoded([one(3997)]), 4001);
    assert.equal(cut.length, 2);
    assert.equal(cut[1], TRUNCATION_LINE);
    assert.ok(one(3997).startsWith(cut[0]));
    assert.equal(encoded(cut), 4000, "the cut fills the cap to the byte");
    assert.equal(encoded(cut), 2 + (cut[0].length + 2) + 1 + truncCost);
    assert.equal(assertContext(one(3997), cut, "4001"), "line");
  });

  test("the commas count: two lines of exactly 4000 encoded bytes are kept whole, one more byte cuts the second (F6)", () => {
    const two = (x: number, y: number): string => `${"a".repeat(x)}\n${"b".repeat(y)}`;
    assert.equal(encoded(two(1000, 2993).split("\n")), 4000);
    assert.deepEqual(ctx(two(1000, 2993)), ["a".repeat(1000), "b".repeat(2993)]);
    assert.equal(encoded(two(1000, 2994).split("\n")), 4001);
    const cut = ctx(two(1000, 2994));
    assert.deepEqual(cut, ["a".repeat(1000), TRUNCATION_LINE], "the second line fits alone but not after the first: dropped whole");
    assert.equal(assertContext(two(1000, 2994), cut, "4001 in two lines"), "lines");
    // three lines, the escapes and the empty line included
    const three = ["\u0001".repeat(10), "", "x".repeat(3925)]; // 2 + 62 + 2 + 3927 + 2 commas = 3995
    assert.equal(encoded(three), 3995);
    assert.deepEqual(ctx(three.join("\n")), three);
    const over = [three[0], three[1], "x".repeat(3930)];
    assert.equal(encoded(over), 4000);
    assert.deepEqual(ctx(over.join("\n")), over);
    const over2 = [three[0], three[1], "x".repeat(3931)];
    assert.equal(encoded(over2), 4001);
    assert.equal(assertContext(over2.join("\n"), ctx(over2.join("\n")), "3 lines"), "lines");
  });

  test("many lines: whole lines up to the cap, cut at a line boundary, then the truncation line", () => {
    const lines = Array.from({ length: 700 }, (_, i) => `line ${i}: the owner sees this row`);
    const overview = lines.join("\n");
    const got = ctx(overview);
    assert.equal(assertContext(overview, got, "many"), "lines");
    assert.ok(got.length > 50 && got.length < 700);
    assert.deepEqual(got.slice(0, -1), lines.slice(0, got.length - 1), "the kept lines are a prefix");
  });

  test("a line that alone exceeds the cap is cut at a code-point boundary, after the lines before it", () => {
    const overview = ["# Title", "", "x".repeat(9000), "after"].join("\n");
    const got = ctx(overview);
    assert.deepEqual(got.slice(0, 2), ["# Title", ""]);
    assert.ok(got[2].length > 3000 && got[2].length < 9000 && "x".repeat(9000).startsWith(got[2]));
    assert.equal(got[3], TRUNCATION_LINE);
    assert.equal(got.length, 4, "nothing after the cut line");
    assert.equal(assertContext(overview, got, "long"), "line");
  });

  test("an astral line is never cut inside a surrogate pair", () => {
    const overview = "😀".repeat(3000);
    const got = ctx(overview);
    assert.equal(got.length, 2);
    assert.ok(/^(?:😀)+$/.test(got[0]) && !got[0].includes("\ufffd"));
    assert.equal(assertContext(overview, got, "astral"), "line");
    // 4-byte code points: the greedy cut leaves < 4 bytes of the cap unused
    assert.ok(C1_CONTEXT_MAX - encoded(got) < 4);
  });

  test("escapes cost what JSON says: a quote or backslash 2 bytes, a control character 6, a lone surrogate 6", () => {
    for (const [name, piece, size] of [
      ["quotes", '"', 2],
      ["backslashes", "\\", 2],
      ["tabs", "\t", 2],
      ["controls", "\u0001", 6],
      ["lone surrogates", "\ud800", 6],
      ["lone low surrogates", "\udc00", 6],
      ["CR", "\r", 2],
    ] as const) {
      const overview = `${piece.repeat(Math.ceil(5000 / size))}\nsecond`;
      const got = ctx(overview);
      assert.equal(assertContext(overview, got, name), "line", name);
      assert.ok(got[0].length * size < 4000 && got[0].length * size > 4000 - truncCost - 20 - size, `${name}: ${got[0].length}`);
    }
  });

  test("a CR before the newline stays in its line (lines split at \\n only)", () => {
    assert.deepEqual(ctx("a\r\nb"), ["a\r", "b"]);
  });

  test("the result is a fresh array of the overview's lines, in order", () => {
    const a = ctx("a\nb");
    assert.deepEqual(a, ["a", "b"]);
    a.push("mutated");
    assert.deepEqual(ctx("a\nb"), ["a", "b"]);
  });
});

// ---- properties (seeded) ----

const WORDS = ["the", "owner", "design", "tier", "plan", "see", "flag", "file", "run", "change"];
const GLYPHS = [
  "\"", "\\", "\t", "\r", "\u0001", "\u001f", "\u007f", "\u0085", "\u2028", "\u2029", "é", "€", "日本", "\ufffd", "\uffff",
  "😀", "\u{10000}", "\u{10ffff}", "\ud800", "\udbff", "\udc00", "\udfff", "'", "`", "$", "{", "}", "[", "]", ":", ",",
];
const rawText = (r: () => number, pieces: number, newlines: number): string => {
  let s = "";
  for (let i = 0; i < pieces; i++) {
    const x = r();
    s += x < newlines ? "\n" : x < 0.55 ? `${pick(r, WORDS)} ` : x < 0.7 ? pick(r, WORDS) : pick(r, GLYPHS);
  }
  return s;
};
const randomTitle = (r: () => number): string =>
  rawText(r, pick(r, [0, 1, 3, 8, 30, 120, 400, 1200]), pick(r, [0, 0.02]));
/** An absolute-looking path of at most 512 bytes, with unicode, quotes, spaces and lone surrogates in it. */
const randomPath = (r: () => number): string => {
  let p = "";
  for (let n = int(r, 0, 40); n > 0; n--) {
    const seg = `/${r() < 0.5 ? pick(r, WORDS) : rawText(r, int(r, 1, 5), 0).replace(/\n/g, "")}`;
    if (bytes(p + seg) > 512) break;
    p += seg;
  }
  return p === "" ? "/o.md" : p;
};
const randomOverview = (r: () => number): string => {
  switch (int(r, 0, 4)) {
    case 0: // many short lines
      return rawText(r, int(r, 0, 2500), 0.3);
    case 1: // one very long line
      return rawText(r, int(r, 800, 12000), 0);
    case 2: // a few lines, one of them long
      return [rawText(r, int(r, 0, 30), 0), rawText(r, int(r, 400, 4000), 0), rawText(r, int(r, 0, 300), 0.2)].join("\n");
    case 3: // a typical overview: fits
      return rawText(r, int(r, 0, 120), 0.2);
    default: // near the cap
      return rawText(r, int(r, 150, 700), 0.1);
  }
};

describe("c1Checkpoint: properties over random input (seeded)", () => {
  test("random unicode titles and paths ≤ 512 B: the prompt ≤ 1024 bytes, the path whole, the title a maximal code-point prefix", () => {
    let cutTitles = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const r = prng(seed * 7919);
      const title = randomTitle(r);
      const path = randomPath(r);
      assert.ok(bytes(path) <= 512);
      const tier = pick(r, ["low", "standard", "critical"] as const);
      const e = c1Checkpoint({ ...DESIGN, title }, tier, path, "overview");
      const label = `seed ${seed}`;
      assert.ok(bytes(e.prompt) <= 1024, `${label}: ${bytes(e.prompt)}`);
      const head = "Approve design ";
      const tail = ` at tier ${tier}? Overview: ${path}`;
      assert.ok(e.prompt.startsWith(head) && e.prompt.endsWith(tail), `${label}: head and tail are the template's, the path whole`);
      const shown = e.prompt.slice(head.length, e.prompt.length - tail.length);
      const line = title.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim(); // F7: what the dialog shows of the title
      assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(shown), `${label}: no control character in the title`);
      assert.equal(e.view, path);
      assert.equal(e.name, NAME);
      if (shown === line) assert.equal(e.prompt, `${head}${line}${tail}`);
      else {
        cutTitles++;
        assert.ok(shown.endsWith("…"), `${label}: a cut title ends with …`);
        const kept = shown.slice(0, -1);
        assert.ok(line.startsWith(kept), `${label}: the shown title is a prefix, then …`);
        assert.ok(!splitsPair(line, kept.length), `${label}: the cut splits a surrogate pair`);
        const more = codePointAt(line, kept.length);
        assert.ok(bytes(head + kept + more + "…" + tail) > 1024, `${label}: the cut is as late as it can be`);
      }
      validateCheckpoint(pewInput(e));
    }
    assert.ok(cutTitles > 40, `titles that need the cut: ${cutTitles}`);
  });

  test("random overviews: both caps, pew's validation, kept lines a prefix of the overview's, the cut as late as it can be", () => {
    const seen = { whole: 0, lines: 0, line: 0 };
    for (let seed = 1; seed <= 400; seed++) {
      const r = prng(seed * 104729);
      const overview = randomOverview(r);
      const title = randomTitle(r);
      const path = randomPath(r);
      const e = c1Checkpoint({ ...DESIGN, title }, pick(r, ["low", "standard", "critical"] as const), path, overview);
      const label = `seed ${seed}`;
      validateCheckpoint(pewInput(e));
      assert.ok(encoded(e.context) <= C1_CONTEXT_MAX, label);
      assert.ok(bytes(e.prompt) <= 1024, label);
      seen[assertContext(overview, e.context, label)]++;
    }
    assert.ok(seen.whole > 30 && seen.lines > 30 && seen.line > 30, JSON.stringify(seen));
  });

  test("a very long single line (up to the 32768-character brief) is cut once, never beyond the cap", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = prng(seed * 31);
      const overview = rawText(r, 32768, 0).slice(0, 32768);
      const e = c1Checkpoint(DESIGN, TIER, OVERVIEW_PATH, overview);
      assert.equal(assertContext(overview, e.context, `long ${seed}`), "line");
    }
  });
});

describe("briefPrompt", () => {
  const brief = (tier: Tier = "standard", floor?: Tier, ctxFiles: StartContextItem[] = [], design: Design = DESIGN): string =>
    briefPrompt(TASK, design, tier, floor, ctxFiles);

  test("carries the task and the design, and answers with the brief's JSON", () => {
    const p = brief();
    assert.ok(p.startsWith("# Brief\n"));
    assert.ok(p.includes(`Task: ${TASK}`));
    assert.ok(p.includes(JSON.stringify(DESIGN)), "the design as JSON, whole");
    assert.ok(p.includes('{"overview"'), "the answer's shape");
    assert.ok(p.endsWith("\n") && !p.endsWith("\n\n"));
  });

  test("demands the four contents: title, tier with its why, acceptance criteria, what changes for the owner", () => {
    const p = brief();
    for (const phrase of ["The title", "The tier", "The acceptance criteria", "What changes for the owner"]) {
      assert.equal(p.split(phrase).length, 2, `${phrase}: exactly once`);
    }
    const at = (s: string): number => p.indexOf(s);
    assert.ok(at("The title") < at("The tier") && at("The tier") < at("The acceptance criteria") && at("The acceptance criteria") < at("What changes for the owner"));
    assert.ok(p.includes(`**${DESIGN.title}**`) || p.includes(`"${DESIGN.title}"`), "the title is named");
  });

  test("names the effective tier and the design's reason for it", () => {
    for (const tier of ["low", "standard", "critical"] as const) {
      const p = brief(tier, undefined, [], { ...DESIGN, tier });
      assert.ok(p.includes(`Effective tier: ${tier}.`), tier);
      assert.ok(p.includes(DESIGN.tierRationale));
    }
  });

  test("iff the effective tier differs from the design's proposal: the proposal and the floor too", () => {
    const same = brief("standard", undefined);
    assert.ok(!/floor|proposed/i.test(same), "no floor and no proposal when the tier is the design's own");
    assert.ok(!/floor|proposed/i.test(brief("standard", "low")), "a floor below the proposal changes nothing");
    assert.ok(!/floor|proposed/i.test(brief("standard", "standard")), "a floor equal to the proposal changes nothing");
    const raised = brief("critical", "critical", [], { ...DESIGN, tier: "low" });
    assert.ok(raised.includes("Effective tier: critical."));
    assert.ok(raised.includes("The design proposed low"), raised);
    assert.ok(raised.includes("the owner's floor is critical"), raised);
    assert.ok(raised.includes(DESIGN.tierRationale));
  });

  test("plain language and the markdown limit of the brief's schema", () => {
    const p = brief();
    assert.ok(/plain language/i.test(p));
    const max = SCHEMAS.brief.properties.overview.maxLength;
    assert.equal(max, 32768);
    assert.ok(p.includes(`${max} characters`), "the schema's limit is in the prompt");
    assert.ok(p.includes("markdown"));
  });

  test("lists the context files (D20) and says nothing of them without any", () => {
    const withCtx = brief("standard", undefined, [SENTINEL]);
    assert.ok(withCtx.includes(contextListing([SENTINEL])));
    assert.ok(withCtx.includes(`${SENTINEL.path} (${SENTINEL.bytes} B)`));
    const none = brief();
    const header = contextListing([SENTINEL]).split("\n")[0];
    assert.ok(!none.includes(header) && !/context file/i.test(none), "no listing, no duty without context");
  });

  test("tier must be max(design tier, floor): a RangeError otherwise, so the prompt never claims a raise that did not happen (F1)", () => {
    const err = (f: () => unknown): boolean => {
      try {
        f();
      } catch (e) {
        return e instanceof RangeError && /max\(/.test(e.message);
      }
      return false;
    };
    const tiers = ["low", "standard", "critical"] as const;
    const rank = (t: Tier): number => tiers.indexOf(t);
    for (const proposed of tiers) {
      for (const floor of [undefined, ...tiers]) {
        const want = floor !== undefined && rank(floor) > rank(proposed) ? floor : proposed;
        for (const tier of tiers) {
          const run = (): string => brief(tier, floor, [], { ...DESIGN, tier: proposed });
          if (tier === want) assert.doesNotThrow(run, `${proposed} ${floor} ${tier}`);
          else assert.ok(err(run), `${proposed} floor ${floor} tier ${tier} must throw`);
        }
      }
    }
    // the cases of the review: a raise without a floor, a tier below the proposal, a tier below the floor
    assert.ok(err(() => brief("critical", undefined)));
    assert.ok(err(() => brief("low", undefined)));
    assert.ok(err(() => brief("standard", "critical")));
    assert.ok(err(() => brief("standard", "critical", [], { ...DESIGN, tier: "low" })));
    assert.ok(!/none/.test(brief("critical", "critical", [], { ...DESIGN, tier: "low" })), "no 'floor none' wording is left");
  });

  test("is a pure function of its inputs", () => {
    const frozen = Object.freeze({ ...DESIGN, acceptance: Object.freeze([...DESIGN.acceptance]) as string[] });
    const ctxFiles = Object.freeze([Object.freeze({ ...SENTINEL })]) as StartContextItem[];
    assert.equal(brief("critical", "critical", ctxFiles, frozen), brief("critical", "critical", ctxFiles, frozen));
  });
});

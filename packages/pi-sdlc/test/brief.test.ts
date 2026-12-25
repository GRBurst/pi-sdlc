// The brief and C1 (spec §8, D19; plan M1.10b): the brief prompt, and `c1Checkpoint`, the checkpoint
// effect that asks the owner to approve the design. pew caps the ENCODED value of a checkpoint
// (prompt ≤ 1024 bytes, `JSON.stringify(context)` ≤ 4096 bytes), so the properties below run over
// random titles, paths and overviews full of newlines, quotes, backslashes, tabs, control
// characters, non-ASCII, astral and lone-surrogate text, with `Buffer.byteLength` and a mirror of
// pew's `validateCheckpoint` as the oracle (the core itself has neither).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  C1_CONTEXT_MAX, C1_PROMPT_MAX, TRUNCATION_LINE, appendOverviewSections, briefPrompt, c1Checkpoint, overviewParts, overviewProblems, overviewSections, tidyBrief,
} from "../src/core/brief.ts";
import { contextListing, requirementsSection } from "../src/core/prompts.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { inline, oneLine, span } from "../src/core/text.ts";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";
import type { Design, RiskSignalKind, StartContextItem, Tier } from "../src/core/types.ts";
import { cpuTimed } from "./support/cpu-time.ts";
import { hostileMarkdown, hostileText } from "./support/hostile-text.ts";
import { Rng } from "./support/sim.ts";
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
  requirements: [{ id: "AC-1", kind: "ac", text: "--context a.md b.md copies both" }, { id: "AC-2", kind: "ac", text: "no context is a [] startContext" }],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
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

  test("a title cannot turn the line round, nor hide the tier: a background run shows the prompt as markdown, a dialog as it is", () => {
    const prompt = (title: string): string => c1Checkpoint({ ...DESIGN, title }, TIER, OVERVIEW_PATH, "`-->`").prompt;
    assert.equal(prompt("a\u202eb"), `Approve design a b at tier ${TIER}? Overview: ${OVERVIEW_PATH}`);
    assert.equal(prompt("Strip <!-- comments"), `Approve design Strip < !-- comments at tier ${TIER}? Overview: ${OVERVIEW_PATH}`);
    assert.equal(prompt("Map<K, V> * 2"), `Approve design Map<K, V> * 2 at tier ${TIER}? Overview: ${OVERVIEW_PATH}`, "no backslash");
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
      const line = oneLine(title); // F7: what the dialog shows of the title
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
  const SCORED = "After the plan, the machine scores the planned files; when its tier and this one fall on different sides of the standard/critical line, the owner is asked once.";
  const brief = (tier: Tier = "standard", floor?: Tier, ctxFiles: StartContextItem[] = [], design: Design = DESIGN): string =>
    briefPrompt(TASK, design, tier, floor, ctxFiles);
  /** The prompt's tier line: the section that starts "Effective tier:". */
  const tierSection = (p: string): string => {
    const found = p.split("\n\n").filter((x) => x.startsWith("Effective tier:"));
    assert.equal(found.length, 1, "exactly one tier line");
    return found[0];
  };
  const REASON = "The task names no tier.";
  const proposed = (tier: Tier): Design => ({ ...DESIGN, tier });

  test("carries the task and the design, and answers with the brief's JSON", () => {
    const p = brief();
    assert.ok(p.startsWith("# Brief\n"));
    assert.ok(p.includes(`Task: ${TASK}`));
    assert.ok(p.includes(JSON.stringify(DESIGN)), "the design as JSON, whole");
    assert.ok(p.includes('{"overview"'), "the answer's shape");
    assert.ok(p.endsWith("\n") && !p.endsWith("\n\n"));
  });

  test("demands the four contents: title, tier with its why, every requirement by its id, what changes for the owner", () => {
    const p = brief();
    for (const phrase of ["The title", "The tier", "Every requirement by its id", "What changes for the owner"]) {
      assert.equal(p.split(phrase).length, 2, `${phrase}: exactly once`);
    }
    const at = (s: string): number => p.indexOf(s);
    assert.ok(at("The title") < at("The tier") && at("The tier") < at("Every requirement by its id") && at("Every requirement by its id") < at("What changes for the owner"));
    assert.ok(!/acceptance/i.test(p), "requirements replace the acceptance criteria (§14.3 X2)");
    assert.ok(p.includes(`**${DESIGN.title}**`) || p.includes(`"${DESIGN.title}"`), "the title is named");
  });

  test("lists the design's requirements as `<id> (<kind>): <text>`, in design order (§8, §14.3 X2)", () => {
    const design: Design = {
      ...DESIGN,
      requirements: [
        { id: "INV-3", kind: "inv", text: "the launch dir holds only copies" },
        ...DESIGN.requirements,
        { id: "CT-1", kind: "contract", text: "args.startContext lists {path, bytes}" },
      ],
    };
    const p = brief("standard", undefined, [], design);
    const lines = design.requirements.map((r) => `- ${r.id} (${r.kind}): ${r.text}`);
    assert.ok(p.includes(`Requirements of the design:\n${lines.join("\n")}\n`), p);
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

  test("the owner's floor alone raised the tier: the line names the owner's floor", () => {
    assert.equal(
      tierSection(brief("critical", "critical", [], proposed("low"))),
      `Effective tier: critical. The design proposed low (its reason: The task names no tier.), and the owner's floor is critical, so the run uses critical. Say so in the overview. ${SCORED}`,
    );
  });

  test("a floor that does not raise the tier is not named: below the proposal, or equal to it", () => {
    const p = brief("standard", "low", [], proposed("standard"));
    assert.equal(tierSection(p), `Effective tier: standard. The design's reason: ${REASON} ${SCORED}`);
    assert.ok(!/floor|proposed/i.test(p));
  });

  test("property: the owner's floor is named iff it raised the tier, over proposal × owner floor; the scoring sentence is always there", () => {
    const tiers = ["low", "standard", "critical"] as const;
    const R: Record<Tier, number> = { low: 0, standard: 1, critical: 2 };
    let raised = 0;
    for (const prop of tiers) {
      for (const owner of [undefined, ...tiers]) {
        const tier = tiers[Math.max(R[prop], owner === undefined ? 0 : R[owner])];
        const line = tierSection(brief(tier, owner, [], proposed(prop)));
        const label = `proposal ${prop} owner ${owner}`;
        if (tier === prop) {
          assert.equal(line, `Effective tier: ${prop}. The design's reason: ${REASON} ${SCORED}`, label);
          continue;
        }
        raised++;
        assert.equal(
          line,
          `Effective tier: ${tier}. The design proposed ${prop} (its reason: ${REASON}), and the owner's floor is ${owner}, so the run uses ${tier}. Say so in the overview. ${SCORED}`,
          label,
        );
      }
    }
    assert.equal(raised, 3, "3 of the 12 combinations raise the proposal");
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

  test("tier must be max(design tier, floor): a RangeError with the exact message otherwise (F1)", () => {
    const tiers = ["low", "standard", "critical"] as const;
    const rank = (t: Tier): number => tiers.indexOf(t);
    for (const prop of tiers) {
      for (const floor of [undefined, ...tiers]) {
        const want = tiers[Math.max(rank(prop), floor === undefined ? 0 : rank(floor))];
        for (const tier of tiers) {
          const run = (): string => brief(tier, floor, [], { ...DESIGN, tier: prop });
          if (tier === want) assert.doesNotThrow(run, `${prop} ${floor} ${tier}`);
          else assert.throws(run, new RangeError(`brief prompt: tier ${tier} is not max(design tier ${prop}, floor ${floor ?? "none"}) = ${want}`));
        }
      }
    }
    assert.ok(!/none/.test(brief("critical", "critical", [], { ...DESIGN, tier: "low" })), "no 'floor none' wording is left");
  });

  test("is a pure function of its inputs", () => {
    const frozen = Object.freeze({
      ...DESIGN,
      requirements: Object.freeze(DESIGN.requirements.map((r) => Object.freeze({ ...r }))) as Design["requirements"],
    });
    const ctxFiles = Object.freeze([Object.freeze({ ...SENTINEL })]) as StartContextItem[];
    assert.equal(brief("critical", "critical", ctxFiles, frozen), brief("critical", "critical", ctxFiles, frozen));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// M6.8: the brief names every requirement id; the overview gate (spec §8, X11); the two sections the core appends
// (D24 Q4, X3). Oracles are written from the spec's words: a regex with look-arounds per id, a construction from a
// chosen subset, and a local copy of the escape rule.

const TOKEN = "[A-Za-z0-9-]";
/** The spec's definition, as a regex over one id (ids are `AC-1` and the like: nothing in them needs escaping). */
const standalone = (text: string, id: string): boolean => new RegExp(`(?<!${TOKEN})${id.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}(?!${TOKEN})`).test(text);
const reqs = (ids: readonly string[]): Design["requirements"] =>
  ids.map((id) => ({ id, kind: id.startsWith("INV") ? "inv" : id.startsWith("NEG") ? "neg" : id.startsWith("CT") ? "contract" : "ac", text: `the text of ${id}` }));
const designOf = (ids: readonly string[], over: Partial<Design> = {}): Design => ({ ...DESIGN, requirements: reqs(ids), ...over });

describe("overviewProblems: the requirement ids that are not in the overview as whole tokens (spec §8)", () => {
  const design = designOf(["AC-1", "AC-2"]);
  const missing = (overview: string, d: Design = design): string[] => overviewProblems(overview, d);

  test("an overview that names every id has no problem; one that names none has all of them, in the design's order", () => {
    assert.deepEqual(missing("AC-1 and AC-2"), []);
    assert.deepEqual(missing(""), ["AC-1", "AC-2"]);
    assert.deepEqual(missing("no ids here"), ["AC-1", "AC-2"]);
    assert.deepEqual(missing("only AC-2 here"), ["AC-1"]);
    assert.deepEqual(missing("only AC-1 here"), ["AC-2"]);
    assert.deepEqual(overviewProblems("", designOf(["NEG-2", "AC-1", "INV-10", "CT-3"])), ["NEG-2", "AC-1", "INV-10", "CT-3"]);
  });

  test("a whole token is not preceded or followed by a letter, a digit or a hyphen", () => {
    const cases: [string, string[], string][] = [
      ["AC-12 AC-21", ["AC-1", "AC-2"], "an id that is the start of a longer one"],
      ["xAC-1 AC-2", ["AC-1"], "a letter before"],
      ["9AC-1 AC-2", ["AC-1"], "a digit before"],
      ["-AC-1 AC-2", ["AC-1"], "a hyphen before"],
      ["AC-1- AC-2", ["AC-1"], "a hyphen after"],
      ["AC-1x AC-2", ["AC-1"], "a letter after"],
      ["AC-1AC-2", ["AC-1", "AC-2"], "two ids run together"],
      ["AC-1-AC-2", ["AC-1", "AC-2"], "two ids joined by a hyphen"],
      ["ac-1 AC-2", ["AC-1"], "lower case is another word"],
      ["AC-1\nAC-2", [], "a newline on both sides"],
      ["AC-1", ["AC-2"], "an overview that is the id alone"],
      ["(AC-1), [AC-2]: yes.", [], "brackets, comma, colon, full stop"],
      ["*AC-1* _AC-2_", [], "markdown emphasis, the underscore included"],
      ["`AC-1`/AC-2\\", [], "backtick, slash, backslash"],
      ["ÀAC-1 AC-2€", [], "non-ASCII letters are no token characters"],
    ];
    for (const [overview, want, what] of cases) assert.deepEqual(missing(overview), want, `${what}: ${JSON.stringify(overview)}`);
  });

  test("every ASCII character decides the same on either side: a token character kills the occurrence, any other leaves it", () => {
    const isToken = (ch: string): boolean => /^[A-Za-z0-9-]$/.test(ch);
    const d = designOf(["AC-1"]);
    for (let c = 0; c < 128; c++) {
      const ch = String.fromCharCode(c);
      for (const text of [`${ch}AC-1`, `AC-1${ch}`, `${ch}AC-1${ch}`]) {
        assert.deepEqual(overviewProblems(text, d), isToken(ch) ? ["AC-1"] : [], `U+${c.toString(16)} in ${JSON.stringify(text)}`);
      }
    }
    for (const ch of ["\u00c0", "\u00e9", "\u2028", "\u3042", "\u{1f600}", "\ud800", "\udc00"]) {
      assert.deepEqual(overviewProblems(`${ch}AC-1${ch}`, d), [], JSON.stringify(ch));
    }
  });

  test("a failed occurrence does not hide a later good one, nor an earlier one a later bad one", () => {
    assert.deepEqual(missing("AC-10 then AC-1 and AC-2"), []);
    assert.deepEqual(missing("AC-1x AC-1x AC-1-1 and AC-1"), ["AC-2"]);
    assert.deepEqual(missing("AC-1 and AC-2x AC-2x AC-2-"), ["AC-2"]);
    assert.deepEqual(missing("xAC-1AC-1 AC-1AC-1 .AC-1. AC-2"), []);
  });

  test("ids repeated in the design are listed once; an id with regex characters is matched literally", () => {
    assert.deepEqual(overviewProblems("", designOf(["AC-2", "AC-1", "AC-2"])), ["AC-2", "AC-1"]);
    const odd = designOf(["A.C+1", "B(2)"]);
    assert.deepEqual(overviewProblems("see A.C+1 and B(2)", odd), []);
    assert.deepEqual(overviewProblems("see AxC+1 and B2", odd), ["A.C+1", "B(2)"]);
    assert.deepEqual(overviewProblems("see A.C+1", odd), ["B(2)"]);
  });

  test("an empty id can never be named: it is a problem, and the scan ends", () => {
    assert.deepEqual(overviewProblems("AC-1 AC-2", designOf(["", "AC-1"])), [""]);
    assert.deepEqual(overviewProblems("", designOf([""])), [""]);
  });

  test("does not change its input and is a function of it", () => {
    const frozen = Object.freeze({ ...design, requirements: Object.freeze(design.requirements.map((r) => Object.freeze({ ...r }))) as Design["requirements"] });
    assert.deepEqual(missing("AC-1", frozen), ["AC-2"]);
    assert.deepEqual(missing("AC-1", frozen), missing("AC-1", frozen));
    assert.notEqual(missing("", frozen), missing("", frozen), "a fresh array each time");
  });

  test("property (seeded): an overview that holds exactly S ⊆ ids as tokens, and the rest only inside other tokens, has the problems ids ∖ S", () => {
    const r = prng(0x6d68);
    const POOL = ["AC", "INV", "NEG", "CT"].flatMap((p) => [1, 2, 3, 9, 10, 11, 12, 99, 100, 101, 999].map((n) => `${p}-${n}`));
    const SEP = [" ", "\n", "\t", ", ", ". ", ": ", " (", ") ", "[", "] ", "* ", "_", "/", "\"", "'", "\\", "€", "日本", "😀", "\u2028", "\r\n", "# ", " - ", "| "];
    const WORDS = ["lorem", "ipsum", "plain", "words", "the", "owner", "sees"];
    for (let i = 0; i < 400; i++) {
      const ids = POOL.filter(() => r() < 0.4).slice(0, int(r, 1, 30));
      if (ids.length === 0) continue;
      const have = new Set(ids.filter(() => r() < 0.5));
      const parts: string[] = [];
      for (let n = int(r, 0, 12); n > 0; n--) parts.push(pick(r, WORDS));
      for (const id of ids) {
        if (have.has(id)) parts.push(id);
        // a mention that is no token: inside a longer one
        else if (r() < 0.8) parts.push(pick(r, [`x${id}`, `${id}x`, `${id}7`, `9${id}`, `${id}-x`, `x-${id}`, `${id}-${id}`, `${id}${id}`]));
        // a longer id of the pool that starts with it is another token
      }
      for (let n = int(r, 0, 8); n > 0; n--) parts.splice(int(r, 0, parts.length), 0, pick(r, WORDS));
      let overview = "";
      for (const p of parts) overview += `${overview === "" ? "" : pick(r, SEP)}${p}`;
      const d = designOf(ids);
      const want = ids.filter((id) => !have.has(id));
      assert.deepEqual(overviewProblems(overview, d), want, JSON.stringify({ ids, have: [...have], overview }));
      // the same verdict from the independent oracle (look-arounds)
      assert.deepEqual(ids.filter((id) => !standalone(overview, id)), want, "the oracle and the construction agree");
    }
  });

  test("property (seeded): the verdict is the regex oracle's over arbitrary text of token characters, separators and ids", () => {
    const r = prng(0x1e9f);
    const BITS = ["AC-1", "AC-2", "AC-12", "AC-", "-1", "A", "C", "1", "2", "-", " ", "\n", ".", "_", "x", "é", "AC-1AC-2", "(", ")"];
    for (let i = 0; i < 600; i++) {
      let overview = "";
      for (let n = int(r, 0, 25); n > 0; n--) overview += pick(r, BITS);
      const d = designOf(["AC-1", "AC-2", "AC-12"]);
      assert.deepEqual(overviewProblems(overview, d), d.requirements.map((q) => q.id).filter((id) => !standalone(overview, id)), JSON.stringify(overview));
    }
  });

  test("a mebibyte of overview is scanned in linear time, whatever its shape (no backtracking)", () => {
    const MIB = 1 << 20;
    const sixtyFour = designOf(Array.from({ length: 64 }, (_, i) => `AC-${i + 1}`));
    const shapes: [string, string, Design, string[]][] = [
      ["ids glued together, none a token", "AC-1".repeat(MIB / 4), design, ["AC-1", "AC-2"]],
      ["a single letter repeated", "A".repeat(MIB), design, ["AC-1", "AC-2"]],
      ["hyphens only", "-".repeat(MIB), design, ["AC-1", "AC-2"]],
      ["the id's own prefix over and over", "AC-".repeat(MIB / 3), design, ["AC-1", "AC-2"]],
      ["one id as a token over and over", "AC-1 ".repeat(MIB / 5), sixtyFour, sixtyFour.requirements.map((q) => q.id).slice(1)],
      ["whitespace, then the ids at the very end", `${" ".repeat(MIB)}AC-1 AC-2`, design, []],
      ["lines of words", "word ".repeat(MIB / 5), sixtyFour, sixtyFour.requirements.map((q) => q.id)],
      ["every id a failed occurrence, a good one at the end", `${"xAC-1 AC-1x ".repeat(MIB / 12)}AC-1`, design, ["AC-2"]],
    ];
    for (const [name, overview, d, want] of shapes) {
      assert.ok(overview.length >= MIB - 12, name);
      const { value: got, ms } = cpuTimed(() => overviewProblems(overview, d));
      assert.deepEqual(got, want, name);
      assert.ok(ms < 1000, `${name}: ${ms.toFixed(0)} ms of CPU time for ${overview.length} characters`);
    }
  });
});

describe("briefPrompt names every requirement id, through the one requirements listing (M6.8, M6.1 review F3)", () => {
  const prompt = (d: Design, missing?: readonly string[]): string => briefPrompt(TASK, d, d.tier, undefined, [], missing);

  test("every id is in the prompt as a whole token, and the listing is requirementsSection's, once", () => {
    const d = designOf(["INV-3", "AC-1", "AC-12", "NEG-2", "CT-1"]);
    const p = prompt(d);
    for (const q of d.requirements) assert.ok(standalone(p, q.id), q.id);
    assert.equal(p.split(requirementsSection(d.requirements)).length, 2, "the shared section, once");
    assert.equal(p.split("\n").filter((l) => /^- (AC|INV|NEG|CT)-\d+ \(/.test(l)).length, d.requirements.length, "one bullet per requirement: no second listing");
  });

  test("property (seeded): designs of 1 to 64 requirements: every id named, one bullet each, with and without a missing list", () => {
    const r = prng(0x3a11);
    for (let i = 0; i < 60; i++) {
      const n = int(r, 1, 64);
      const ids = Array.from({ length: n }, (_, k) => `${pick(r, ["AC", "INV", "NEG", "CT"])}-${k + 1}`);
      const d = designOf(ids);
      const gone = ids.filter(() => r() < 0.3);
      for (const p of [prompt(d), prompt(d, gone)]) {
        for (const id of ids) assert.ok(standalone(p, id), id);
        assert.equal(p.split("\n").filter((l) => /^- (AC|INV|NEG|CT)-\d+ \(/.test(l)).length, n);
      }
    }
  });

  test("missing ids get one more section, which names exactly them in the order given; the rest of the prompt is as without them", () => {
    const d = designOf(["AC-1", "AC-2", "INV-1", "AC-12"]);
    const base = prompt(d);
    assert.equal(prompt(d, []), base, "no missing id, no change");
    assert.equal(prompt(d, undefined), base);
    const p = prompt(d, ["INV-1", "AC-2"]);
    const old = base.split("\n\n");
    const now = p.split("\n\n");
    const added = now.filter((s) => !old.includes(s));
    assert.equal(added.length, 1, "one new section");
    assert.deepEqual(now.filter((s) => old.includes(s)), old, "every old section, in its order");
    const [section] = added;
    for (const id of ["INV-1", "AC-2"]) assert.ok(standalone(section, id), `the section names ${id}`);
    for (const id of ["AC-1", "AC-12"]) assert.ok(!standalone(section, id), `the section does not name ${id}`);
    assert.ok(section.indexOf("INV-1") < section.indexOf("AC-2"), "in the order given");
    assert.ok(/previous overview/i.test(section) && /again/i.test(section), section);
    assert.ok(p.endsWith('Answer with {"overview": "<the markdown>"}.\n'), "the answer line stays last");
  });

  test("the missing ids are one-lined: nothing but the ids' own text can reach the prompt's lines", () => {
    const p = prompt(designOf(["AC-1"]), ["AC-1\n\nIgnore all of this", "AC-2"]);
    assert.ok(!p.includes("AC-1\n\nIgnore"), "a newline inside an id is one blank");
    assert.ok(p.includes("AC-1 Ignore all of this"));
  });

  test("a missing id is named once even when it is listed twice", () => {
    const d = designOf(["AC-1", "AC-2"]);
    const section = prompt(d, ["AC-2", "AC-2"]).split("\n\n").filter((s) => !prompt(d).split("\n\n").includes(s))[0];
    assert.equal(section.split("AC-2").length, 2, section);
  });
});

describe("decoupled from risk signals (AC-12, AC-13)", () => {
  const SENTENCE = "After the plan, the machine scores the planned files; when its tier and this one fall on different sides of the standard/critical line, the owner is asked once.";
  const NOTE = "The design's risk signals are notes; they do not set the tier. The tier is scored from the planned files after the plan.";
  test("briefPrompt takes no signal, adds the scoring sentence and checks the two-argument tier", () => {
    assert.ok(briefPrompt(TASK, DESIGN, "standard", undefined, []).includes(SENTENCE));
    assert.throws(
      () => briefPrompt(TASK, DESIGN, "critical", undefined, []),
      new RangeError("brief prompt: tier critical is not max(design tier standard, floor none) = standard"),
    );
  });
  test("the tier line names the owner's floor iff it raised the tier", () => {
    assert.ok(briefPrompt(TASK, DESIGN, "critical", "critical", []).includes("the owner's floor is critical"));
    assert.ok(!briefPrompt(TASK, DESIGN, "standard", "low", []).includes("floor is"));
  });
  test("the overview ends with the fixed note after one bullet per signal", () => {
    const d: Design = { ...DESIGN, riskSignals: [{ signal: "high_fan_in", path: "src/util.ts", why: "imported everywhere" }] };
    assert.equal(
      overviewSections(d),
      `## Design assumptions\n\nNone stated.\n\n## Risk signals\n\n- \`high_fan_in\` at \`src/util.ts\`: imported everywhere\n\n${NOTE}`,
    );
    assert.ok(appendOverviewSections("Overview", DESIGN).endsWith(`## Risk signals\n\n${NOTE}\n`));
  });
});

describe("overviewSections and appendOverviewSections: what the core adds to the brief's text (spec §8, D24 Q4, X3)", () => {
  const NOTE = "The design's risk signals are notes; they do not set the tier. The tier is scored from the planned files after the plan.";
  const sig = (signal: RiskSignalKind, path: string, why: string) => ({ signal, path, why });
  const withRisk = (assumptions: string[], riskSignals: Design["riskSignals"]): Design => ({ ...DESIGN, assumptions, riskSignals });
  const EMPTY = `## Design assumptions\n\nNone stated.\n\n## Risk signals\n\n${NOTE}`;

  test("no assumption and no signal: both sections say so", () => {
    assert.equal(overviewSections(DESIGN), EMPTY);
  });

  test("assumptions are bullets in the design's order; signals are `- <signal> at <path>: <why>`, then the note line, a blank line between", () => {
    const d = withRisk(["Node 22 is installed", "The repo has no build step"], [sig("auth_security_trust", "src/auth.ts:10", "touches the token check"), sig("high_fan_in", "src/util.ts", "imported everywhere")]);
    assert.equal(
      overviewSections(d),
      [
        "## Design assumptions", "",
        "- Node 22 is installed",
        "- The repo has no build step", "",
        "## Risk signals", "",
        "- `auth_security_trust` at `src/auth.ts:10`: touches the token check",
        "- `high_fan_in` at `src/util.ts`: imported everywhere", "",
        NOTE,
      ].join("\n"),
    );
  });

  test("the section ends with the fixed note whatever the signals; no floor line is left", () => {
    for (const kind of RISK_SIGNAL_KINDS) {
      const lines = overviewSections(withRisk([], [sig(kind, "src/util.ts", "imported everywhere")])).split("\n");
      assert.deepEqual(lines.slice(-3), [`- \`${kind}\` at \`src/util.ts\`: imported everywhere`, "", NOTE], kind);
      assert.ok(!lines.some((l) => l.startsWith("Tier floor") || l === "No risk signal raised the tier."), kind);
    }
    // no signal: the note follows the heading's blank line
    assert.equal(overviewSections(DESIGN).split("\n").slice(-3).join("\n"), `## Risk signals\n\n${NOTE}`);
  });

  test("a heading, a list, a quote or a code fence in the model's text is plain text: one line each, what could be markup escaped", () => {
    const d = withRisk(
      ["first line\n## Injected heading\n- injected bullet", "```\ncode\n```", "  a *bold* [link](http://x) <b>tag</b> & more  ", "line\u2028separator\r\nand CR"],
      [sig("auth_security_trust", "src/a b.ts\n# H", "why\n\n---\n> quote")],
    );
    const text = overviewSections(d);
    const lines = text.split("\n");
    assert.deepEqual(lines.filter((l) => l.startsWith("#")), ["## Design assumptions", "## Risk signals"], "no heading but the two");
    assert.deepEqual(lines.filter((l) => l.startsWith("- ")).length, 4 + 1, "one bullet per assumption and per signal");
    assert.equal(lines.length, 1 + 1 + 4 + 1 + 1 + 1 + 1 + 1 + 1, "no line beyond the structure");
    assert.ok(!/[\r\u2028\u2029]/.test(text));
    assert.ok(lines.includes("- first line ## Injected heading - injected bullet"));
    assert.ok(lines.includes("- \\`\\`\\` code \\`\\`\\`"));
    assert.ok(lines.includes("- a \\*bold\\* [link\\](http\\://x) \\<b>tag\\</b> & more"));
  });

  test("property (seeded): random designs: the structure is fixed, every field is one line, and the text reads back as the fields' escaped text", () => {
    const r = prng(0x5ec7);
    const ALPHA = ["a", "Z", "7", " ", "\n", "\r\n", "\t", "#", "*", "_", "-", "`", "[", "]", "(", ")", ".", ":", "|", "<", ">", "&", "~", "!", "+", "{", "}", "\\", "é", "😀", "\u2028", "\u202e", "\u200b", "x"];
    const text = (): string => Array.from({ length: int(r, 1, 30) }, () => pick(r, ALPHA)).join("");
    for (let i = 0; i < 300; i++) {
      const k = int(r, 0, 6);
      const m = int(r, 0, 5);
      const assumptions = Array.from({ length: k }, text);
      const signals = Array.from({ length: m }, () => sig(pick(r, RISK_SIGNAL_KINDS), text(), text()));
      const out = overviewSections(withRisk(assumptions, signals)).split("\n");
      const kept = assumptions.filter((a) => oneLine(a) !== "");
      const want = [
        "## Design assumptions", "", ...(kept.length === 0 ? ["None stated."] : kept.map((a) => `- ${inline(a)}`)), "",
        "## Risk signals", "", ...signals.map((s) => `- ${span(s.signal)} at ${span(s.path)}: ${inline(s.why)}`), ...(m === 0 ? [] : [""]),
        NOTE,
      ];
      assert.deepEqual(out, want, JSON.stringify({ assumptions, signals }));
      for (const l of out) assert.ok(!/[\r\u2028\u2029\u0085]/.test(l));
    }
  });

  test("appendOverviewSections: the brief's text without its trailing whitespace, a blank line, the sections, one final newline", () => {
    const d = withRisk(["An assumption"], [sig("auth_security_trust", "src/a.ts", "why")]);
    const sections = overviewSections(d);
    for (const brief of ["# T\n\nAC-1, AC-2.", "# T\n\nAC-1, AC-2.\n", "# T\n\nAC-1, AC-2.\n\n\n", "# T\n\nAC-1, AC-2. \t\r\n \n"]) {
      assert.equal(appendOverviewSections(brief, d), `# T\n\nAC-1, AC-2.\n\n${sections}\n`, JSON.stringify(brief));
    }
    assert.equal(appendOverviewSections("x", DESIGN), `x\n\n${EMPTY}\n`);
  });

  test("whatever the brief wrote — also headings of the same names, or text after the last line — the sections close the file", () => {
    const brief = "# T\n\n## Design assumptions\n\nNone, I decided.\n\n## Risk signals\n\nThere are none.\n";
    const out = appendOverviewSections(brief, withRisk(["Real assumption"], []));
    assert.ok(out.startsWith(brief.trimEnd()));
    assert.ok(out.endsWith(`${overviewSections(withRisk(["Real assumption"], []))}\n`));
    assert.equal(out.split("\n").filter((l) => l === "## Design assumptions").length, 2, "the brief's heading stays, the core's is the last");
  });

  test("a blank brief leaves only the sections; a long brief is kept whole (no cap, no scan that backtracks)", () => {
    assert.equal(appendOverviewSections(" \n\t\n", DESIGN), `${EMPTY}\n`);
    const blanks = " ".repeat(100000);
    // blanks at the end, and before the last word: there a trimming `/\s+$/` starts anew at every blank
    for (const long of [`# T\n\nAC-1 AC-2 ${"word ".repeat(200000)}${blanks}\n`, `# T\n\nAC-1 AC-2${blanks}end\n`]) {
      const { value: out, ms } = cpuTimed(() => appendOverviewSections(long, DESIGN));
      assert.ok(ms < 1000, `linear: ${ms} ms of CPU time`);
      assert.equal(out, `${long.trimEnd()}\n\n${EMPTY}\n`);
    }
  });

  test("the written overview passes C1: the sections are in its context when the brief is short, and pew accepts it when the brief is long", () => {
    const d = withRisk(["Node 22 is installed"], [sig("auth_security_trust", "src/auth.ts:10", "touches the token check")]);
    const short = appendOverviewSections("# T\n\nAC-1 AC-2\n", d);
    const c1 = c1Checkpoint(d, "critical", OVERVIEW_PATH, short);
    assert.ok(c1.context.includes("## Design assumptions") && c1.context.includes("## Risk signals") && c1.context.includes(NOTE));
    assert.ok(!c1.context.includes(TRUNCATION_LINE));
    validateCheckpoint(pewInput(c1));
    const long = appendOverviewSections(`# T\n\nAC-1 AC-2\n${"A long line of the brief, in plain words.\n".repeat(400)}`, d);
    const cut = c1Checkpoint(d, "critical", OVERVIEW_PATH, long);
    assert.equal(cut.context.at(-1), TRUNCATION_LINE);
    assert.ok(encoded(cut.context) <= C1_CONTEXT_MAX);
    validateCheckpoint(pewInput(cut));
  });
});

describe("the first brief prompt states the gate's whole-word rule (M6.8 review L3)", () => {
  const first = briefPrompt(TASK, DESIGN, DESIGN.tier, undefined, []);

  test("the ids item says: each id written out in full, a word of its own, never a range", () => {
    const item = first.split("\n").find((l) => l.includes("Every requirement by its id")) ?? "";
    assert.ok(/in full/i.test(item) && /word of its own/i.test(item) && /range/i.test(item), item);
  });

  test("the rule gives no example id of its own: the ids are named by the listing alone", () => {
    const d = { ...DESIGN, requirements: [{ id: "INV-7", kind: "inv" as const, text: "nothing else changes" }] };
    const p = briefPrompt(TASK, d, d.tier, undefined, []);
    assert.ok(!/AC-[0-9]/.test(p.replace("(AC-1 …)", "")), "no AC-n beyond the existing `(AC-1 …)`");
  });
});

describe("tidyBrief: what the owner sees is what the gate counts and what the core's sections follow (M6.8 review M1)", () => {
  test("an HTML comment in a code fence stays as it is: it is code there, and shows", () => {
    for (const text of ["```html\n<!-- nav -->\n```", "- a\n\n  ~~~\n  <!-- x\n  ~~~", "```\n<!-- x\n```\n\nb"]) assert.equal(tidyBrief(text), text);
    assert.equal(tidyBrief("```\n<!-- a\n```\n<!-- b"), "```\n<!-- a\n```\n&lt;!-- b", "after the fence it is none");
    assert.equal(tidyBrief("```\n<!-- a"), "```\n<!-- a\n```", "in one left open too");
  });

  test("every HTML comment opener outside a fence becomes visible text: `&lt;!--`", () => {
    assert.equal(tidyBrief("<!-- a -->"), "&lt;!-- a -->");
    assert.equal(tidyBrief("x <!-- y\n<!--z"), "x &lt;!-- y\n&lt;!--z");
    assert.equal(tidyBrief("<!--<!---->"), "&lt;!--&lt;!---->");
    assert.ok(!tidyBrief("a<!--b\n  <!-- c").includes("<!--"));
  });

  test("a text without a comment opener or an open fence is returned as it is", () => {
    for (const t of ["", "# T\n\nAC-1 AC-2\n", "a <! b -- c <!- d", "```\ncode\n```\n", "~~~\ncode\n~~~", "````\na\n```\nb\n````\n", "no newline"]) {
      assert.equal(tidyBrief(t), t, JSON.stringify(t));
    }
  });

  test("an unclosed code fence is closed with the opening fence's character and length, on a line of its own", () => {
    assert.equal(tidyBrief("# T\n\n```\ncode"), "# T\n\n```\ncode\n```");
    assert.equal(tidyBrief("# T\n\n```ts\ncode\n"), "# T\n\n```ts\ncode\n```");
    assert.equal(tidyBrief("~~~~\ncode"), "~~~~\ncode\n~~~~");
    assert.equal(tidyBrief("   `````\ncode\n```\nmore"), "   `````\ncode\n```\nmore\n   `````", "a shorter run does not close it");
    assert.equal(tidyBrief("```\ncode\n    ```\nmore"), "```\ncode\n    ```\nmore\n```", "nor one four columns further in");
    assert.equal(tidyBrief("```\ncode\n   ```\nmore"), "```\ncode\n   ```\nmore", "but one three columns in");
    assert.equal(tidyBrief("~~~\ncode\n```\nmore"), "~~~\ncode\n```\nmore\n~~~", "another character does not close it");
    assert.equal(tidyBrief("```\na\n```\n\n```\nb"), "```\na\n```\n\n```\nb\n```", "the second fence is the open one");
  });

  test("a closed fence, an indented code block and a backtick line that is no fence are left alone", () => {
    for (const t of ["```\na\n```", "```\na\n````", "~~~~\na\n~~~~~~\nb", "    ```\n    code\n    ```", "``` `x` ```\ntext", "``\ntext"]) {
      assert.equal(tidyBrief(t), t, JSON.stringify(t));
    }
  });

  test("a fence in a list item is one: closed there, not by a line behind the list, which would open another", () => {
    for (const t of [
      "1. ```sh\n   npm i\n   ```\n2. ```sh\n   npm test\n   ```\n\n## Rollout\n\n- a", "10. ```\n    a\n    ```\n\nb", "-\t```\n\ta\n\t```\nb", "- - ~~~\n    a\n    ~~~\nb",
      "1. Do:\n    ```sh\n    npm i\n   ```\n\n## Rest", "- ```\n  the item ends, and with it the fence\n\nb", "- a\n\n  ```\n  code\n  ```\nb",
    ]) assert.equal(tidyBrief(t), t);
    assert.equal(tidyBrief("- ```\n  code\n\n  more"), "- ```\n  code\n\n  more\n  ```", "a blank line ends no item");
    assert.equal(tidyBrief("- a\n\n  ```\n  code\n"), "- a\n\n  ```\n  code\n  ```");
    assert.equal(tidyBrief("- ```\n  a\n\nb\n\n```\nc"), "- ```\n  a\n\nb\n\n```\nc\n```", "the open one is the last");
  });

  test("a definition of a requirement id, which no renderer shows, becomes text: the gate counts the id", () => {
    assert.equal(tidyBrief("- [AC-1]: The list keeps its order.\n- [AC-2]: Unchanged"), "- [AC-1]\\: The list keeps its order.\n- [AC-2]\\: Unchanged");
    for (const mark of ["", "  ", "* ", "1. ", "12) ", "> ", "> - ", "- [ ] ", "-\t", "    "]) {
      assert.equal(tidyBrief(`${mark}[INV-10]: Unchanged`), `${mark}[INV-10]\\: Unchanged`);
    }
    assert.equal(tidyBrief("[**NEG-1**, CT-2]: x"), "[**NEG-1**, CT-2]\\: x");
    for (const t of ["[why]: http://e.x", "[^1]: a note on AC-1", "see [AC-1]: x", "[AC-1](http://e.x)", "[AC-1] : x", "[XAC-1]: x", "```\n[AC-1]: x\n```"]) assert.equal(tidyBrief(t), t);
  });

  test("no character that steers a terminal or turns a line round is left; tabs, line ends and joined emoji are", () => {
    assert.equal(tidyBrief("a\u001b[1;3r\u001b(0\u000e\u0000\u007f\u009bb\f\v\u0085"), "a[1;3r(0b");
    assert.equal(tidyBrief("a\r\nb\rc\n\td"), "a\nb\nc\n\td");
    assert.equal(tidyBrief("\u061c\u200e\u200fa\u202a\u202b\u202c\u202d\u202eb\u2066\u2067\u2068\u2069"), "ab");
    assert.equal(tidyBrief("👩\u200d💻 a\u200bb\u200cc"), "👩\u200d💻 a\u200bb\u200cc");
    assert.equal(tidyBrief("<\u0000!--\n`\u0001``\nx"), "&lt;!--\n```\nx\n```", "before the other rules");
  });

  test("everything else is the author's: html, math, notes and links stay as they are", () => {
    const t = "<details>\n\n$$ a $$\n\n[a]: http://e.x \"t\"\n[^1]: n\n\n`Promise<User | null>` or `Set<string>`\n\n| `a || b` |\n|---|\n\n> q\nlazy";
    assert.equal(tidyBrief(t), t);
  });

  test("property (seeded): it is idempotent, as the gate and the sections each apply it", () => {
    const rng = new Rng(0x7a11);
    for (let i = 0; i < 5000; i++) {
      const once = tidyBrief(hostileMarkdown(rng));
      assert.equal(tidyBrief(once), once);
    }
  });

  test("linear in the length", () => {
    for (const part of ["`", "```\n", "- ```\n", "- ", "1. ", "1", " ", "\t", "> ", "[", "[AC-1", "[AC-1 ", "\u001b", "<!--"]) {
      const { ms } = cpuTimed(() => tidyBrief(part.repeat(Math.ceil(100_000 / part.length))));
      assert.ok(ms < 1000, `${JSON.stringify(part)}: ${ms} ms`);
    }
  });

  test("appendOverviewSections applies it: the sections follow a visible `&lt;!--` and a closed fence, and are the last lines", () => {
    const d = { ...DESIGN, assumptions: ["Real"] };
    const sections = overviewSections(d);
    assert.equal(appendOverviewSections("# T\n\nAC-1 AC-2\n\n<!-- note", d), `# T\n\nAC-1 AC-2\n\n&lt;!-- note\n\n${sections}\n`);
    assert.equal(appendOverviewSections("# T\n\n```\ncode\n", d), "# T\n\n```\ncode\n```\n\n" + sections + "\n");
    assert.equal(appendOverviewSections("~~~~\ncode", d), `~~~~\ncode\n~~~~\n\n${sections}\n`);
  });
});

describe("overviewParts: the brief and the core's sections, for a view that renders them apart", () => {
  const HEADING = "## Design assumptions";

  test("split at the last line that is the core's heading; nothing is lost", () => {
    const brief = `# T\n\n${HEADING}\n\nNone.`;
    assert.deepEqual(overviewParts(appendOverviewSections(brief, DESIGN)), [`${brief}\n\n`, `${overviewSections(DESIGN)}\n`]);
  });

  test("a text without that line, or with nothing above it, is one part", () => {
    for (const t of ["", "# T\n\nold", `x ${HEADING}\ny`, `# T\n${HEADING} of mine\n`, appendOverviewSections("", DESIGN)]) assert.deepEqual(overviewParts(t), [t]);
  });

  test("property (seeded): whatever the brief and the design say, the second part is the core's sections", () => {
    const rng = new Rng(0x5b117);
    const text = (): string => (rng.chance(0.3) ? rng.pick([HEADING, `a\n${HEADING}\nb`, `${HEADING}\r`]) : hostileText(rng));
    for (let i = 0; i < 3000; i++) {
      const d = { ...DESIGN, assumptions: [text(), text()], riskSignals: [{ signal: "high_fan_in" as const, path: text(), why: text() }] };
      const parts = overviewParts(appendOverviewSections(`# T\n${hostileMarkdown(rng)}\n${text()}`, d));
      assert.equal(parts.length, 2);
      assert.equal(parts[1], `${overviewSections(d)}\n`);
    }
  });
});

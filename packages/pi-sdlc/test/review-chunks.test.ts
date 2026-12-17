// Review chunking (spec §5.3, sizing.md §3): chunkDiff over fixture diffs, then properties over
// seeded random diffs (deterministic, no Math.random). The properties use their own oracle: every
// generated body line carries a unique id (`#17`), so "occurs exactly once, in order" is a lookup
// in the chunk text, with no second parser of chunk bodies.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CHUNK_MAX_BYTES, chunkDiff } from "../src/core/review-chunks.ts";
import type { ChunkedDiff, ReviewChunk } from "../src/core/review-chunks.ts";
import { countImplLines, isTestPath } from "../src/core/plan.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import type { Slice } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";

type ReviewConfig = SdlcConfig["review"];
type SliceView = Pick<Slice, "goal" | "tests">;

const REVIEW = defaultConfig().review;
const rv = (chunkLines: number, over: Partial<ReviewConfig> = {}): ReviewConfig => ({ ...REVIEW, chunkLines, ...over });
const sl = (tests: string[] = ["test/a.test.ts"], goal = "G"): SliceView => ({ goal, tests });
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

const hunk = (header: string, ...lines: string[]): string => [header, ...lines].join("\n");
const fileDiff = (path: string, ...hunks: string[]): string =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...hunks].join("\n") + "\n";
const rows = (kind: string, n: number, tag = "l"): string[] => Array.from({ length: n }, (_, i) => `${kind}${tag}${i}`);
const adds = (path: string, n: number): string => fileDiff(path, hunk(`@@ -0,0 +1,${n} @@`, ...rows("+", n)));
const lines = (r: ChunkedDiff): string[] => r.chunks.flatMap((c) => c.body.split("\n"));
const NOTE = /^# test file: (\d+) of (\d+) lines kept \(testKeep markers\), (\d+) stripped$/;

describe("chunkDiff: fixtures", () => {
  test("an empty diff, or text with no file section, has no chunks (the summary still states the goal)", () => {
    for (const d of ["", "\n", "noise\n@@ -1 +1 @@\n+x\n"]) {
      const r = chunkDiff(d, rv(150), sl([], "do it"), "done");
      assert.deepEqual(r.chunks, []);
      assert.equal(r.summary, "Goal: do it\nImplementer's unchecked claim: done\nFiles (0, +0 −0):");
    }
  });

  test("one small file: one chunk 1/1 with the whole hunk, and the summary row with its hunk context", () => {
    const d = fileDiff("src/a.ts", hunk("@@ -1,3 +1,4 @@ fn a", " keep", "-old", "+new1", "+new2", " keep2"));
    const r = chunkDiff(d, rv(150), sl(), "added new1");
    assert.equal(r.chunks.length, 1);
    const c = r.chunks[0];
    assert.deepEqual([c.index, c.total, c.paths, c.implLines, c.strippedLines], [1, 1, ["src/a.ts"], 3, 0]);
    assert.equal(c.header, "chunk 1/1: src/a.ts");
    assert.equal(
      c.body,
      ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,3 +1,4 @@ fn a", " keep", "-old", "+new1", "+new2", " keep2"].join("\n"),
    );
    assert.equal(r.summary, "Goal: G\nImplementer's unchecked claim: added new1\nFiles (1, +2 −1):\n- src/a.ts (+2 −1) @ fn a");
  });

  test("5 files of 40 lines at 150: whole files, packed in order 3 + 2, k/n on both", () => {
    const d = [1, 2, 3, 4, 5].map((i) => adds(`src/f${i}.ts`, 40)).join("");
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.paths), [["src/f1.ts", "src/f2.ts", "src/f3.ts"], ["src/f4.ts", "src/f5.ts"]]);
    assert.deepEqual(r.chunks.map((c) => [c.index, c.total, c.implLines]), [[1, 2, 120], [2, 2, 80]]);
    assert.equal(r.chunks[0].header, "chunk 1/2: src/f1.ts, src/f2.ts, src/f3.ts");
    assert.equal(r.chunks[0].body.split("\n").filter((l) => l.startsWith("+++ ")).length, 3);
  });

  test("a file that does not fit the open chunk starts the next one, whole; small budgets pack 2, 2, 1", () => {
    const five = (n: number) => [1, 2, 3, 4, 5].map((i) => adds(`src/f${i}.ts`, n)).join("");
    assert.deepEqual(chunkDiff(five(12), rv(20), sl(), "").chunks.map((c) => c.paths.length), [1, 1, 1, 1, 1]);
    assert.deepEqual(chunkDiff(five(8), rv(20), sl(), "").chunks.map((c) => c.paths.length), [2, 2, 1]);
  });

  test("a file over the budget is split per hunk, hunks packed whole, in order", () => {
    const d = fileDiff(
      "src/a.ts",
      hunk("@@ -1,0 +1,60 @@ one", ...rows("+", 60, "a")),
      hunk("@@ -90,0 +91,60 @@ two", ...rows("+", 60, "b")),
      hunk("@@ -200,0 +201,30 @@ three", ...rows("+", 30, "c")),
    );
    const r = chunkDiff(d, rv(100), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.implLines), [60, 90]);
    assert.deepEqual(r.chunks[1].body.split("\n").filter((l) => l.startsWith("@@")), ["@@ -90,0 +91,60 @@ two", "@@ -200,0 +201,30 @@ three"]);
    assert.equal(r.chunks[1].body.split("\n").filter((l) => l.startsWith("--- ")).length, 1);
  });

  test("one 400-line hunk at 150: parts of 150, 150, 100; each part repeats the file header and a recomputed hunk header", () => {
    const d = fileDiff("src/big.ts", hunk("@@ -0,0 +1,400 @@ section", ...rows("+", 400, "x")));
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.implLines), [150, 150, 100]);
    assert.deepEqual(r.chunks[1].body.split("\n").slice(0, 5), [
      "--- a/src/big.ts",
      "+++ b/src/big.ts",
      "@@ -0,0 +151,150 @@ section",
      "# part 2/3 of a split hunk (original header: @@ -0,0 +1,400 @@ section)",
      "+x150",
    ]);
    assert.equal(r.chunks[2].body.split("\n")[2], "@@ -0,0 +301,100 @@ section");
    assert.deepEqual(lines(r).filter((l) => l.startsWith("+x")), rows("+", 400, "x"));
  });

  test("a split hunk's parts: trailing context stays with the earlier part, start lines follow git's rules", () => {
    const body = [" c0", "-a1", "+b1", " c1", "-a2", "+b2", " c2"];
    const r = chunkDiff(fileDiff("s.ts", hunk("@@ -10,5 +10,5 @@ f", ...body)), rv(2), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.body.split("\n").slice(2)), [
      ["@@ -10,3 +10,3 @@ f", "# part 1/2 of a split hunk (original header: @@ -10,5 +10,5 @@ f)", " c0", "-a1", "+b1", " c1"],
      ["@@ -13,2 +13,2 @@ f", "# part 2/2 of a split hunk (original header: @@ -10,5 +10,5 @@ f)", "-a2", "+b2", " c2"],
    ]);
    // a pure insertion: the old side's start is the line before (count 0), a count of 1 has no `,1`
    const ins = chunkDiff(fileDiff("s.ts", hunk("@@ -7,0 +8,3 @@ g", "+x", "+y", "+z")), rv(2), sl(), "");
    assert.deepEqual(ins.chunks.map((c) => c.body.split("\n")[2]), ["@@ -7,0 +8,2 @@ g", "@@ -7,0 +10 @@ g"]);
  });

  test("an unparsable hunk header is repeated as it is in every part", () => {
    const r = chunkDiff(fileDiff("s.ts", hunk("@@@ -1,2 -1,2 +1,4 @@@ m", "+a", "+b", "+c")), rv(2), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.body.split("\n")[2]), ["@@@ -1,2 -1,2 +1,4 @@@ m", "@@@ -1,2 -1,2 +1,4 @@@ m"]);
  });

  test("test + source mix: the test file keeps marker lines and the hunk header, the count is stated; the chunk is shared", () => {
    const d =
      fileDiff("src/a.ts", hunk("@@ -1,2 +1,3 @@", " k", "+n1", "+n2", "-o")) +
      fileDiff(
        "test/a.test.ts",
        hunk("@@ -1,6 +1,7 @@ describe x", " ctx", '+it("works", () => {', "+const v = f();", "+assert.equal(v, 1);", "-expect(old)", "-gone", " tail assert"),
      );
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.equal(r.chunks.length, 1);
    const c = r.chunks[0];
    assert.deepEqual([c.paths, c.implLines, c.strippedLines], [["src/a.ts", "test/a.test.ts"], 3, 3]);
    assert.equal(
      c.body,
      [
        "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,3 @@", " k", "+n1", "+n2", "-o",
        "--- a/test/a.test.ts", "+++ b/test/a.test.ts",
        "# test file: 4 of 7 lines kept (testKeep markers), 3 stripped",
        "@@ -1,6 +1,7 @@ describe x", '+it("works", () => {', "+assert.equal(v, 1);", "-expect(old)", " tail assert",
      ].join("\n"),
    );
    assert.match(r.summary, /- test\/a\.test\.ts \(\+3 −2\) \[test\]/);
  });

  test("a test-only diff has one chunk with no implementation lines; a test file with no marker keeps its header only", () => {
    const only = chunkDiff(fileDiff("test/a.test.ts", hunk("@@ -1,2 +1,2 @@", "-x", "+y")), rv(150), sl(), "");
    assert.equal(only.chunks.length, 1);
    assert.deepEqual([only.chunks[0].implLines, only.chunks[0].strippedLines], [0, 2]);
    assert.deepEqual(only.chunks[0].body.split("\n").slice(2), [
      "# test file: 0 of 2 lines kept (testKeep markers), 2 stripped",
      "@@ -1,2 +1,2 @@",
    ]);
    const byList = chunkDiff(fileDiff("pkg/t.ts", hunk("@@ -1 +1 @@", "-assert(a)", "+assert(b)")), rv(150), sl(["pkg/t.ts"]), "");
    assert.match(byList.chunks[0].body, /^\+assert\(b\)$/m); // listed in slice.tests: a test file
    assert.equal(byList.chunks[0].implLines, 0);
  });

  test("kept test lines have a cap of their own (chunkLines per chunk), apart from the non-test cap", () => {
    const t = fileDiff("test/a.test.ts", hunk("@@ -0,0 +1,7 @@", ...rows("+", 7, 'it("t').map((l) => l + '")')));
    const r = chunkDiff(adds("src/a.ts", 3) + t, rv(3), sl(), "");
    assert.deepEqual(r.chunks.map((c) => [c.implLines, c.strippedLines]), [[3, 0], [0, 0], [0, 0]]);
    const kept = r.chunks.map((c) => c.body.split("\n").filter((l) => l.startsWith('+it("t')).length);
    assert.deepEqual(kept, [3, 3, 1]);
    assert.deepEqual(r.chunks.map((c) => c.paths), [["src/a.ts", "test/a.test.ts"], ["test/a.test.ts"], ["test/a.test.ts"]]);
  });

  test("a pure rename, a binary file and a mode change are listed, in the chunk and the summary, and add no chunk of their own", () => {
    const rename = "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/b.ts\n";
    const bin = "diff --git a/src/img.png b/src/img.png\nindex 1..2 100644\nBinary files a/src/img.png and b/src/img.png differ\n";
    const mode = "diff --git a/src/run.sh b/src/run.sh\nold mode 100644\nnew mode 100755\n";
    const r = chunkDiff(rename + bin + mode + adds("src/z.ts", 2), rv(150), sl(), "");
    assert.equal(r.chunks.length, 1);
    assert.deepEqual(r.chunks[0].body.split("\n").slice(0, 3), [
      "# src/b.ts [renamed from src/a.ts, no line changes]",
      "# src/img.png [binary]",
      "# src/run.sh [no line changes]",
    ]);
    assert.equal(r.chunks[0].implLines, 2);
    assert.match(r.summary, /- src\/b\.ts \(\+0 −0\) \[renamed from src\/a\.ts, no line changes\]\n- src\/img\.png \(\+0 −0\) \[binary\]\n- src\/run\.sh \(\+0 −0\) \[no line changes\]\n/);
    for (const d of [rename, bin, mode]) {
      const alone = chunkDiff(d, rv(150), sl(), "");
      assert.deepEqual([alone.chunks.length, alone.chunks[0].implLines], [1, 0]); // chunks = 0 iff the diff is empty
    }
  });

  test("a rename with edits keeps both paths in its file header; an added and a deleted file use /dev/null", () => {
    const d =
      "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to src/b.ts\n--- a/src/a.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-x\n+y\n" +
      "diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1 @@\n+a\n" +
      "diff --git a/o.ts b/o.ts\ndeleted file mode 100644\n--- a/o.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n";
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.deepEqual(r.chunks[0].body.split("\n").filter((l) => /^(---|\+\+\+) /.test(l)), [
      "--- a/src/a.ts", "+++ b/src/b.ts", "--- /dev/null", "+++ b/n.ts", "--- a/o.ts", "+++ /dev/null",
    ]);
    assert.match(r.summary, /- src\/b\.ts \(\+1 −1\) \[renamed from src\/a\.ts\]\n- n\.ts \(\+1 −0\) \[added\]\n- o\.ts \(\+0 −1\) \[deleted\]/);
  });

  test("a line longer than any budget goes in whole and counts as one line", () => {
    const long = "x".repeat(20000);
    const r = chunkDiff(fileDiff("s.ts", hunk("@@ -0,0 +1,3 @@", `+${long}`, "+b", "+c")), rv(2), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.implLines), [2, 1]);
    assert.ok(r.chunks[0].body.split("\n").includes(`+${long}`));
  });

  test("chunkLines must be a positive integer", () => {
    for (const n of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => chunkDiff(adds("a.ts", 1), rv(n), sl(), ""), RangeError);
  });

  test("a path with a control character is quoted in headers and the summary, so a row stays one line", () => {
    const d = 'diff --git "a/x\\ty" "b/x\\ty"\n--- "a/x\\ty"\n+++ "b/x\\ty"\n@@ -1 +1 @@\n-a\n+b\n';
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.equal(r.chunks[0].header, 'chunk 1/1: "x\\ty"');
    assert.ok(r.summary.split("\n").includes('- "x\\ty" (+1 −1)'));
    assert.equal(r.chunks[0].body.split("\n")[0], '--- "a/x\\ty"');
  });
});

describe("chunkDiff: the summary (≤ 1 KiB of UTF-8)", () => {
  const manyFiles = (n: number, name: (i: number) => string, added = 1): string =>
    Array.from({ length: n }, (_, i) => adds(name(i), added)).join("");

  test("priority: the file list first (complete, or complete up to a counted tail), then goal, implementer summary, contexts", () => {
    const r = chunkDiff(manyFiles(60, (i) => `src/module-${String(i).padStart(2, "0")}/file.ts`, 2), rv(150), sl([], "g".repeat(500)), "i".repeat(500));
    assert.ok(bytes(r.summary) <= 1024, String(bytes(r.summary)));
    const ls = r.summary.split("\n");
    assert.equal(ls[ls.length - 1].replace(/\d+/g, "N"), "… and N more files (+N −N)");
    assert.equal(ls.find((l) => l.startsWith("Files "))?.replace(/\d+/g, "N"), "Files (N, +N −N):");
    const shown = ls.filter((l) => l.startsWith("- ")).length;
    const tail = /^… and (\d+) more files \(\+(\d+) −0\)$/.exec(ls[ls.length - 1]);
    assert.deepEqual([shown + Number(tail?.[1]), Number(tail?.[2])], [60, 2 * (60 - shown)]);
    assert.ok(ls[0].startsWith("Goal: g") && ls[0].endsWith("…") && bytes(ls[0]) >= 150, "the goal is clipped with an ellipsis, not dropped");
  });

  test("a long goal and implementer summary are clipped (one line each), the file list stays complete", () => {
    const goal = "line one\nline two " + "ü".repeat(600);
    const r = chunkDiff(manyFiles(8, (i) => `src/f${i}.ts`), rv(150), sl([], goal), "a\n\n b\t" + "é".repeat(600));
    assert.ok(bytes(r.summary) <= 1024);
    const ls = r.summary.split("\n");
    assert.ok(ls[0].startsWith("Goal: line one line two ü"));
    assert.ok(ls[1].startsWith("Implementer's unchecked claim: a b é"));
    for (let i = 0; i < 8; i++) assert.ok(ls.includes(`- src/f${i}.ts (+1 −0)`));
    assert.ok(ls.every((l) => !l.startsWith("…")), "no tail when every file fits");
  });

  test("bytes are UTF-8 bytes, not characters: a path of 3-byte characters, a goal of 4-byte ones", () => {
    const path = "日本語".repeat(40); // 120 characters, 360 bytes
    const d = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
    const r = chunkDiff(d + manyFiles(2, (i) => `${path}${i}`), rv(150), sl([], "😀".repeat(300)), "");
    assert.ok(bytes(r.summary) <= 1024 && r.summary.length < bytes(r.summary), `${bytes(r.summary)} bytes, ${r.summary.length} units`);
    assert.ok(r.summary.includes(`- ${path} (+1 −1)`));
    assert.ok(r.summary.split("\n")[0].endsWith("…"));
  });

  test("hunk contexts come last, whole, in file order, each clipped to 64 bytes; none when there is no room", () => {
    const d = [0, 1, 2, 3, 4, 5].map((i) => fileDiff(`src/f${i}.ts`, hunk(`@@ -1 +1 @@ function f${i}()`, "+a"), hunk(`@@ -9 +9 @@ function f${i}()`, "+b"), hunk(`@@ -20 +20 @@ other${i}`, "+c")));
    const r = chunkDiff(d.join(""), rv(150), sl(), "done");
    assert.ok(r.summary.split("\n").includes(`- src/f0.ts (+3 −0) @ function f0(); other0`), "equal contexts of one file once");
    const clip = chunkDiff(fileDiff("a.ts", hunk(`@@ -1 +1 @@ ${"c".repeat(200)}`, "+a")), rv(150), sl(), "");
    const ctx = clip.summary.split("\n")[2].split(" @ ")[1];
    assert.ok(bytes(ctx) <= 64 && ctx.endsWith("…"), ctx);
    // little room: goal and implementer summary take theirs first; contexts are a prefix in file order
    const small = Array.from({ length: 12 }, (_, i) => fileDiff(`src/dir/file-${i}.ts`, hunk(`@@ -1 +1 @@ ctx${i}`, "+a"))).join("");
    const crowded = chunkDiff(small, rv(150), sl([], "g".repeat(400)), "i".repeat(400));
    assert.ok(bytes(crowded.summary) <= 1024);
    const withCtx = crowded.summary.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.includes(" @ "));
    assert.equal(withCtx.length, 12, "every file is named");
    assert.deepEqual(withCtx, [...withCtx].sort((a, b) => Number(b) - Number(a)), "contexts are a prefix in file order");
    assert.ok(withCtx[0] && !withCtx[11], "some contexts fit, the last do not");
  });

  test("a single path longer than the budget is elided into the counted tail instead of breaking the cap", () => {
    const r = chunkDiff(adds("a/b.ts", 1) + adds(`${"p".repeat(2000)}.ts`, 3) + adds("c.ts", 1), rv(150), sl(), "");
    assert.ok(bytes(r.summary) <= 1024);
    assert.ok(r.summary.endsWith("… and 2 more files (+4 −0)"), r.summary);
    assert.ok(r.summary.includes("- a/b.ts (+1 −0)"));
  });
});

describe("chunkDiff: summary room (M1.9 review F1, F2)", () => {
  const manyFiles = (n: number, name: (i: number) => string): string => Array.from({ length: n }, (_, i) => adds(name(i), 1)).join("");

  test("the goal's reserve is what the goal needs, up to 160 B: 18 monorepo paths and a short goal all fit", () => {
    const name = (i: number): string => `packages/pi-sdlc/src/core/module-${String(i).padStart(2, "0")}.ts`;
    const r = chunkDiff(manyFiles(18, name), rv(150), sl([], "G"), "");
    const ls = r.summary.split("\n");
    assert.ok(bytes(r.summary) <= 1024, String(bytes(r.summary)));
    assert.equal(ls[0], "Goal: G");
    assert.deepEqual(ls.filter((l) => l.startsWith("- ")), Array.from({ length: 18 }, (_, i) => `- ${name(i)} (+1 −0)`));
    assert.ok(!ls.some((l) => l.startsWith("… and ")), "no tail");
    // a long goal keeps its 160 B: the same list is cut to a prefix with an exact tail
    const long = chunkDiff(manyFiles(18, name), rv(150), sl([], "g".repeat(500)), "").summary.split("\n");
    assert.match(long[long.length - 1], /^… and \d+ more files \(\+\d+ −0\)$/);
    assert.ok(bytes(long[0]) >= 150);
    // no goal at all: nothing is reserved
    assert.ok(!chunkDiff(manyFiles(18, name), rv(150), sl([], ""), "").summary.includes("… and "));
  });

  test("M1 cleanup A: the reserve is the goal line plus its newline, to the byte: a file block of 1016 B fits beside `Goal: G`, 1017 B does not", () => {
    const named = (pad: number): string => manyFiles(18, (i) => (i < 17 ? `packages/pi-sdlc/src/core/module-${String(i).padStart(2, "0")}.ts` : `p/${"x".repeat(pad)}.ts`));
    const block = (d: string): number => bytes(chunkDiff(d, rv(150), sl([], ""), "").summary); // no goal: the block alone
    const sized = (target: number): string => {
      for (let pad = 1; pad < 200; pad++) if (block(named(pad)) === target) return named(pad);
      throw new Error(`no block of ${target} B`);
    };
    const fits = chunkDiff(sized(1016), rv(150), sl([], "G"), "").summary;
    assert.equal(bytes(fits), 1024);
    assert.ok(!fits.includes("… and "), "all 18 files listed");
    const over = chunkDiff(sized(1017), rv(150), sl([], "G"), "").summary;
    assert.ok(bytes(over) <= 1024, String(bytes(over)));
    assert.ok(over.includes("… and 1 more file"), over);
  });

  /** Contexts that cost exactly `room` bytes in the summary row: ` @ c0`, then `; c1`…; each ≤ 64 B, distinct. */
  const fill = (room: number): string[] => {
    const out: string[] = [];
    let left = room;
    while (left > 66) {
      out.push(String(out.length).padStart(2, "0").padEnd(60, "x"));
      left -= out.length === 1 ? 63 : 62;
    }
    out.push(String(out.length).padEnd(left - 2, "y")); // left is 4..66 here: 2 B of "; " and 2..64 B of text
    return out;
  };
  // one file with 99 added lines always; k of them are one-line hunks whose headers carry the contexts
  const withContexts = (ctxs: string[]): string =>
    fileDiff("a.ts", hunk("@@ -1 +1 @@", ...rows("+", 99 - ctxs.length)), ...ctxs.map((c) => hunk(`@@ -5 +5 @@ ${c}`, "+z")));

  test("the exact 1 KiB boundary through the hunk contexts: a last context of exactly the room fits, one byte more is left out", () => {
    const base = chunkDiff(withContexts([]), rv(150), sl([], "G"), "").summary;
    const room = 1024 - bytes(base);
    assert.ok(room > 300 && room < 1000, String(room));
    const fitting = fill(room);
    const exact = chunkDiff(withContexts(fitting), rv(150), sl([], "G"), "").summary;
    assert.equal(bytes(exact), 1024);
    assert.ok(exact.endsWith(fitting[fitting.length - 1]), "the last context is in");
    const ctxs = fill(room + 1);
    const over = chunkDiff(withContexts(ctxs), rv(150), sl([], "G"), "").summary;
    assert.ok(bytes(over) <= 1024, `${bytes(over)} bytes`);
    assert.ok(!over.includes(ctxs[ctxs.length - 1]), "the context that would be byte 1025 is left out");
    assert.equal(over, chunkDiff(withContexts(ctxs.slice(0, -1)), rv(150), sl([], "G"), "").summary, "and nothing else changes");
  });
});

describe("chunkDiff: names, cuts, bytes, no newline and CR (M1.9 review F3, F4, F6, F8)", () => {
  /** git's quoting of a path: bytes ≥ 0x7f and control characters as octal escapes, `"` and `\`. */
  const quoteGit = (p: string): string =>
    '"' + [...Buffer.from(p, "utf8")].map((b) => (b === 0x22 ? '\\"' : b === 0x5c ? "\\\\" : b < 0x20 || b >= 0x7f ? "\\" + b.toString(8).padStart(3, "0") : String.fromCharCode(b))).join("") + '"';
  const quotedDiff = (p: string): string =>
    `diff --git ${quoteGit("a/" + p)} ${quoteGit("b/" + p)}\n--- ${quoteGit("a/" + p)}\n+++ ${quoteGit("b/" + p)}\n@@ -1 +1 @@\n-a\n+b\n`;

  test("F3: a crafted file name cannot make a line that starts with `chunk `, nor put a raw separator in a header or row", () => {
    const SEPS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
    const RAW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
    for (const c of ["\u2028", "\u2029", "\u0085", "\u000b", "\u000c", "\r", "\n", "\u007f", "\u202e", "\u0001"]) {
      const path = `src/a${c}chunk 9/9: x.ts`;
      const r = chunkDiff(quotedDiff(path), rv(150), sl(), "");
      assert.equal(r.chunks[0].paths[0], path, "parseDiff decodes the name");
      const text = [r.chunks[0].header, r.chunks[0].body, r.summary].join("\n");
      assert.equal(RAW.test(text), false, JSON.stringify(c));
      assert.deepEqual(text.split(SEPS).filter((l) => l.startsWith("chunk ")), [r.chunks[0].header], JSON.stringify(c));
      assert.deepEqual(text.split(SEPS).filter((l) => l.startsWith("- ")).length, 1, "one summary row");
    }
    const r = chunkDiff(quotedDiff("src/a\u2028chunk 9/9: x.ts"), rv(150), sl(), "");
    assert.equal(r.chunks[0].header, 'chunk 1/1: "src/a\\u2028chunk 9/9: x.ts"');
    assert.equal(chunkDiff(quotedDiff(" lead.ts"), rv(150), sl(), "").chunks[0].header, 'chunk 1/1: " lead.ts"');
    // a section text with U+2028 is still a hunk header (a split part gets its recomputed counts)
    const sect = chunkDiff(fileDiff("s.ts", hunk("@@ -0,0 +1,3 @@ f\u2028g", "+a", "+b", "+c")), rv(2), sl(), "");
    assert.equal(sect.chunks[1].body.split("\n")[2], "@@ -0,0 +3 @@ f\u2028g");
  });

  test("F3 (M1 cleanup A): `\\uXXXX` is padded to four digits, in a rename source and in the marker line of a hunkless rename too", () => {
    for (const [c, esc] of [["\u007f", "\\u007f"], ["\u0085", "\\u0085"], ["\u0001", "\\u0001"]] as const) {
      assert.equal(chunkDiff(quotedDiff(`z${c}w`), rv(150), sl(), "").chunks[0].header, `chunk 1/1: "z${esc}w"`);
      const rename = `diff --git ${quoteGit(`a/o${c}ld.ts`)} b/new.ts\nsimilarity index 100%\nrename from ${quoteGit(`o${c}ld.ts`)}\nrename to new.ts\n`;
      const r = chunkDiff(rename, rv(150), sl(), "");
      assert.equal(r.chunks[0].body, `# new.ts [renamed from "o${esc}ld.ts", no line changes]`);
      assert.ok(r.summary.split("\n").includes(`- new.ts (+0 −0) [renamed from "o${esc}ld.ts", no line changes]`));
      const moved = `diff --git a/old.ts ${quoteGit(`b/n${c}ew.ts`)}\nsimilarity index 100%\nrename from old.ts\nrename to ${quoteGit(`n${c}ew.ts`)}\n`;
      assert.equal(chunkDiff(moved, rv(150), sl(), "").chunks[0].body, `# "n${esc}ew.ts" [renamed from old.ts, no line changes]`);
    }
  });

  test("M1 cleanup A: goal, claim and hunk contexts are one line of printable text: controls, ESC, NEL and separators become a blank", () => {
    const evil = "g\u0085h\u001b[31mi\u2028j\u202ek\u0000l\u007fm";
    const ctx = "f\u0085\u001b[1mx";
    const r = chunkDiff(fileDiff("a.ts", hunk(`@@ -1 +1 @@ ${ctx}`, "-a", "+b")), rv(150), sl([], evil), evil);
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(r.summary), false);
    const ls = r.summary.split("\n");
    assert.equal(ls[0], "Goal: g h [31mi j k l m");
    assert.equal(ls[1], "Implementer's unchecked claim: g h [31mi j k l m");
    assert.ok(ls.some((l) => l.startsWith("- a.ts (+1 −1) @ f [1mx")), r.summary);
  });

  test("F4: a cut inside a replacement block backs off to the last context line when that keeps half the budget", () => {
    const body = [" c0", "-m1", "-m2", " c1", "-a1", "-a2", "+b1", "+b2"];
    const r = chunkDiff(fileDiff("s.ts", hunk("@@ -10,6 +10,4 @@ f", ...body)), rv(4), sl(), "");
    const orig = "@@ -10,6 +10,4 @@ f";
    assert.deepEqual(r.chunks.map((c) => c.body.split("\n").slice(2)), [
      ["@@ -10,4 +10,2 @@ f", `# part 1/2 of a split hunk (original header: ${orig})`, " c0", "-m1", "-m2", " c1"],
      ["@@ -14,2 +12,2 @@ f", `# part 2/2 of a split hunk (original header: ${orig})`, "-a1", "-a2", "+b1", "+b2"],
    ]);
    assert.deepEqual(r.chunks.map((c) => c.implLines), [2, 4]);
  });

  test("F4: when backing off would keep less than half the budget, the cut stays where the budget ends", () => {
    const r = chunkDiff(fileDiff("s.ts", hunk("@@ -10,5 +10,3 @@ f", " c0", "-m1", "-a1", "-a2", "-a3", "+b1", "+b2")), rv(4), sl(), "");
    assert.deepEqual(r.chunks.map((c) => [c.body.split("\n")[2], c.implLines]), [["@@ -10,5 +10 @@ f", 4], ["@@ -14,0 +11,2 @@ f", 2]]);
    // a pure insertion has no context to back off to: cut at the budget, as before
    const ins = chunkDiff(fileDiff("s.ts", hunk("@@ -0,0 +1,5 @@", ...rows("+", 5))), rv(3), sl(), "");
    assert.deepEqual(ins.chunks.map((c) => c.implLines), [3, 2]);
  });

  test("F6: CHUNK_MAX_BYTES is 24 KiB", () => {
    assert.equal(CHUNK_MAX_BYTES, 24 * 1024);
  });

  test("F6: ten kept test lines of 5 KB and no implementation line: chunks of 4, 4, 2 lines, each under 24 KiB", () => {
    const t = fileDiff("test/a.test.ts", hunk("@@ -0,0 +1,10 @@", ...Array.from({ length: 10 }, (_, i) => `+it("t${i}")${"x".repeat(4990)}`)));
    const r = chunkDiff(t, rv(150), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.body.split("\n").filter((l) => l.startsWith('+it("t')).length), [4, 4, 2]);
    assert.ok(r.chunks.every((c) => c.implLines === 0 && c.strippedLines === 0 && bytes(c.body) <= CHUNK_MAX_BYTES));
    assert.deepEqual(lines(r).filter((l) => l.startsWith('+it("t')).map((l) => /^\+it\("t(\d+)"\)/.exec(l)?.[1]), rows("", 10, "").map(String));
  });

  test("F6: 30 implementation lines of 1 KB, and 20 context lines of 3 KB: split by bytes, nothing lost, in order", () => {
    const body = Array.from({ length: 30 }, (_, i) => `+r${i} ${"y".repeat(990)}`);
    const r = chunkDiff(fileDiff("s.ts", hunk("@@ -0,0 +1,30 @@", ...body)), rv(150), sl(), "");
    assert.ok(r.chunks.length >= 2 && r.chunks.every((c) => bytes(c.body) <= CHUNK_MAX_BYTES));
    assert.ok(r.chunks.slice(0, -1).every((c) => bytes(c.body) > 20 * 1024), "a chunk is not closed early");
    assert.deepEqual(lines(r).filter((l) => l.startsWith("+r")).map((l) => l.slice(0, l.indexOf(" "))), body.map((l) => l.slice(0, l.indexOf(" "))));
    assert.equal(r.chunks.reduce((a, c) => a + c.implLines, 0), 30);
    // context lines are free in the line budget but count as bytes
    const ctx = [...Array.from({ length: 10 }, (_, i) => ` c${i} ${"z".repeat(3000)}`), "+x", ...Array.from({ length: 10 }, (_, i) => ` d${i} ${"z".repeat(3000)}`)];
    const c = chunkDiff(fileDiff("s.ts", hunk("@@ -1,20 +1,21 @@", ...ctx)), rv(150), sl(), "");
    assert.ok(c.chunks.length >= 3 && c.chunks.every((x) => bytes(x.body) <= CHUNK_MAX_BYTES));
    assert.deepEqual(c.chunks.map((x) => x.implLines), [0, 1, 0].concat(c.chunks.slice(3).map(() => 0)));
  });

  test("F6: the cap holds at every line length around the boundary: with a file header, with a test note, with a marker per line", () => {
    for (const path of ["src/a.ts", "test/a.test.ts"]) {
      for (const marker of [false, true]) {
        for (let len = 3000; len <= 3100; len++) {
          const row = (i: number): string[] => {
            const line = path.startsWith("test/") ? `+it(${i})${"x".repeat(len - 6 - String(i).length)}` : `+${"x".repeat(len - 1)}`;
            return marker ? [line, "\\ No newline at end of file"] : [line];
          };
          const r = chunkDiff(fileDiff(path, hunk("@@ -0,0 +1,10 @@", ...Array.from({ length: 10 }, (_, i) => row(i)).flat())), rv(150), sl(), "");
          const sizes = r.chunks.map((c) => bytes(c.body));
          assert.ok(sizes.every((n) => n <= CHUNK_MAX_BYTES), `${path} marker=${marker} len=${len}: ${sizes}`);
          assert.equal(r.chunks.reduce((a, c) => a + c.body.split("\n").filter((l) => l.startsWith("+")).length - 1, 0), 10, "every line once (-1: the +++ header)");
        }
      }
    }
  });

  test("F6: a single line larger than the cap goes alone and whole, between its neighbours", () => {
    const huge = `+${"z".repeat(100_000)}`;
    const one = chunkDiff(fileDiff("s.ts", hunk("@@ -0,0 +1,3 @@", "+small1", huge, "+small2")), rv(150), sl(), "");
    assert.deepEqual(one.chunks.map((c) => [c.implLines, bytes(c.body) > CHUNK_MAX_BYTES]), [[1, false], [1, true], [1, false]]);
    assert.ok(one.chunks[1].body.split("\n").includes(huge));
    const files = chunkDiff(adds("a.ts", 2) + fileDiff("big.ts", hunk("@@ -0,0 +1 @@", huge)) + adds("z.ts", 2), rv(150), sl(), "");
    assert.deepEqual(files.chunks.map((c) => c.paths), [["a.ts"], ["big.ts"], ["z.ts"]]);
  });

  test("F6: 3 000 pure renames (weight 0) are cut into chunks of under 24 KiB too", () => {
    const d = Array.from({ length: 3000 }, (_, i) => `diff --git a/old${i}.ts b/new${i}.ts\nsimilarity index 100%\nrename from old${i}.ts\nrename to new${i}.ts\n`).join("");
    const r = chunkDiff(d, rv(150), sl(), "");
    assert.ok(r.chunks.length >= 2 && r.chunks.every((c) => bytes(c.body) <= CHUNK_MAX_BYTES && c.implLines === 0));
    assert.equal(r.chunks.reduce((a, c) => a + c.paths.length, 0), 3000);
  });

  test("F8: `\\ No newline at end of file` is a line of weight 0 after its line; a CR line ends in `␍`", () => {
    const eof = "\\ No newline at end of file";
    const r = chunkDiff(fileDiff("a.ts", hunk("@@ -1,2 +1,2 @@", "-a", eof, "+a", " c")), rv(150), sl(), "");
    assert.deepEqual(r.chunks[0].body.split("\n").slice(3), ["-a", eof, "+a", " c"]);
    assert.equal(r.chunks[0].implLines, 2);
    const cr = chunkDiff(fileDiff("a.ts", hunk("@@ -1,2 +1,2 @@", "-a", "+a\r", " c\r", eof)), rv(150), sl(), "");
    assert.deepEqual(cr.chunks[0].body.split("\n").slice(3), ["-a", "+a␍", " c␍", eof], "a CR-only change differs on the page");
    assert.equal(cr.chunks[0].implLines, 2);
    const crlf = chunkDiff(fileDiff("a.ts", hunk("@@ -1 +1 @@", "-x", "+y")).replace(/\n/g, "\r\n"), rv(150), sl(), "");
    assert.ok(!crlf.chunks[0].body.includes("␍") && !crlf.chunks[0].body.includes("\r"), "a CRLF-terminated diff has no content CR");
  });

  test("F8: the marker stays with its line when a hunk is split, and with a kept test line only", () => {
    const eof = "\\ No newline at end of file";
    const r = chunkDiff(fileDiff("a.ts", hunk("@@ -1 +1 @@", "-a", eof, "+a", eof)), rv(1), sl(), "");
    assert.deepEqual(r.chunks.map((c) => c.body.split("\n").slice(4)), [["-a", eof], ["+a", eof]]);
    const t = chunkDiff(fileDiff("test/a.test.ts", hunk("@@ -1 +1 @@", "-x", eof, '+it("t")', eof)), rv(150), sl(), "");
    assert.deepEqual(t.chunks[0].body.split("\n").slice(2), [
      "# test file: 1 of 2 lines kept (testKeep markers), 1 stripped", "@@ -1 +1 @@", '+it("t")', eof,
    ]);
  });

  test("F9: a testKeep marker is matched against the line's text, not its `+`/`-` sign", () => {
    const r = chunkDiff(fileDiff("test/a.test.ts", hunk("@@ -0,0 +1,2 @@", "+ab", "+c+a")), rv(150, { testKeep: ["+a"] }), sl(), "");
    assert.deepEqual(r.chunks[0].body.split("\n").slice(4), ["+c+a"]);
  });
});

// ---- properties over random diffs (seeded) ----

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

/** `raw` is what the diff says (a content CR before the terminator), `line` what a chunk shows (`␍`). */
interface GRow { raw: string; line: string; kind: string; keep: boolean; eof: boolean }
const NO_NEWLINE = "\\ No newline at end of file";
interface GHunk { id: number; test: boolean; start: [number, number]; counts: [number, number]; rows: GRow[] }
interface GFile { path: string; test: boolean; hunks: GHunk[] }

const DIRS = ["src", "test", "lib", "my dir", "latest", "__tests__", "a"];
const NAMES = ["a.ts", "b.test.ts", "c.spec.js", "x y.ts", "d_test.go", "plain"];
const TEXTS = ["foo", "plain text", "-- hdr", "++ hdr", "diff --git a/z b/z", "@@ -1 +1 @@", "  indented", "assert.ok(x)", 'it("works")', "expect(y)", "def test_x", ""];
const MARKER_SETS = [[], ["test/", ".test."], REVIEW.testPathMarkers] as const;
const KEEP_SETS = [[], REVIEW.testKeep, ["assert", ""]] as const;
const fmtSpan = (s: number, c: number): string => (c === 1 ? String(s) : `${s},${c}`);
const hits = (text: string, keep: readonly string[]): boolean => keep.some((m) => m !== "" && text.includes(m));

/** A random diff and what it contains: unique `#id` on every body line and `#hN` on every hunk
 * header; test files by `isTestPath`; hunkless files (binary, rename, mode change) too. */
function generate(seed: number, slice: SliceView, markers: readonly string[], keep: readonly string[], longLines = false): { diff: string; files: GFile[] } {
  const r = prng(seed);
  let uid = 0;
  const out: string[] = [];
  const files: GFile[] = [];
  for (let i = 0, n = int(r, 0, 6); i < n; i++) {
    const path = `${pick(r, DIRS)}/${i}${pick(r, NAMES)}`;
    const kind = pick(r, ["modify", "modify", "add", "delete", "binary", "rename", "mode", "rename-edit"] as const);
    const old = kind === "rename" || kind === "rename-edit" ? `${pick(r, DIRS)}/o${i}.ts` : path;
    const test = isTestPath(path, slice, markers);
    const tab = (p: string): string => (p.includes(" ") ? p + "\t" : p);
    const head = [`diff --git a/${old} b/${path}`];
    const f: GFile = { path, test, hunks: [] };
    if (kind === "binary") head.push("index 1..2 100644", `Binary files a/${path} and b/${path} differ`);
    else if (kind === "rename") head.push("similarity index 100%", `rename from ${old}`, `rename to ${path}`);
    else if (kind === "mode") head.push("old mode 100644", "new mode 100755");
    else {
      if (kind === "rename-edit") head.push("similarity index 80%", `rename from ${old}`, `rename to ${path}`);
      head.push(kind === "add" ? "--- /dev/null" : `--- a/${tab(old)}`, kind === "delete" ? "+++ /dev/null" : `+++ b/${tab(path)}`);
      for (let h = int(r, 1, 3); h > 0; h--) {
        const rowsOf: GRow[] = Array.from({ length: int(r, 1, 30) }, () => {
          const k = kind === "add" ? "+" : kind === "delete" ? "-" : pick(r, ["+", "+", "-", " ", " "]);
          const filler = longLines && r() < 0.1; // 2 000 to 30 000 characters: 2 to 90 KB
          const body = filler ? (r() < 0.5 ? "it(" : "") + pick(r, ["x", "é", "日"]).repeat(int(r, 2000, 30000)) : pick(r, TEXTS);
          const text = `${body} #${++uid}`;
          const cr = r() < 0.1;
          return { raw: k + text + (cr ? "\r" : ""), line: k + text + (cr ? "␍" : ""), kind: k, keep: !test || hits(text, keep), eof: r() < 0.1 };
        });
        const oc = rowsOf.filter((x) => x.kind !== "+").length;
        const nc = rowsOf.filter((x) => x.kind !== "-").length;
        const start: [number, number] = [int(r, 1, 99), int(r, 1, 99)];
        const id = ++uid;
        const header = `@@ -${fmtSpan(start[0], oc)} +${fmtSpan(start[1], nc)} @@${r() < 0.7 ? " ctx" : ""} #h${id}`;
        head.push(header, ...rowsOf.flatMap((x) => (x.eof ? [x.raw, NO_NEWLINE] : [x.raw])));
        f.hunks.push({ id, test, start, counts: [oc, nc], rows: rowsOf });
      }
    }
    out.push(...head);
    files.push(f);
  }
  return { diff: out.join("\n") + (out.length > 0 ? "\n" : ""), files };
}

const q = (p: string): string => (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|^\s|\s$/.test(p) ? JSON.stringify(p) : p);

describe("chunkDiff: properties over generated diffs", () => {
  const SEEDS = 400;
  const BUDGETS = [1, 2, 3, 7, 20, 150];

  test(`${SEEDS} seeds: chunking, order, caps, test reduction, headers, summary and the cross-check with countImplLines`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = prng(seed * 7919);
      const markers = pick(r, MARKER_SETS);
      const keep = pick(r, KEEP_SETS);
      const B = pick(r, BUDGETS);
      const slice = sl(["lib/0a.ts"], "the goal");
      const g = generate(seed, slice, markers, keep, seed % 4 === 0); // every 4th seed: lines of up to 90 KB
      const res = chunkDiff(g.diff, rv(B, { testPathMarkers: [...markers], testKeep: [...keep] }), slice, "the impl summary");
      const at = `seed ${seed} (B=${B})`;

      assert.equal(res.chunks.length === 0, g.diff === "", `${at}: chunks = 0 iff the diff is empty`);
      assert.deepEqual(chunkDiff(g.diff, rv(B, { testPathMarkers: [...markers], testKeep: [...keep] }), slice, "the impl summary"), res, `${at}: deterministic`);
      const n = res.chunks.length;
      res.chunks.forEach((c, i) => {
        assert.deepEqual([c.index, c.total], [i + 1, n], at);
        assert.ok(c.header.startsWith(`chunk ${i + 1}/${n}: `), `${at}: ${c.header}`);
        for (const p of c.paths) assert.ok(c.header.includes(q(p)), `${at}: header names ${p}`);
      });

      // where every body line went: line → [chunk, position]; the lines carry unique ids
      const pos = new Map<string, [number, number][]>();
      const bodies = res.chunks.map((c) => c.body.split("\n"));
      let flat = 0;
      const starts = bodies.map((ls) => ((flat += ls.length), flat - ls.length));
      flat = 0;
      bodies.forEach((ls, ci) => ls.forEach((l) => (pos.get(l) ?? pos.set(l, []).get(l)!).push([ci, flat++])));
      let last = -1;
      const rowsIn = new Array<number>(n).fill(0);
      const implIn = new Array<number>(n).fill(0);
      const keptIn = new Array<number>(n).fill(0);
      let kept = 0;
      for (const f of g.files) {
        for (const h of f.hunks) {
          for (const row of h.rows) {
            const where = pos.get(row.line) ?? [];
            assert.equal(where.length, row.keep ? 1 : 0, `${at}: ${row.line} occurs exactly once iff kept`);
            if (!row.keep) continue;
            assert.ok(where[0][1] > last, `${at}: ${row.line} is out of order`);
            last = where[0][1];
            const [ci, at0] = where[0];
            assert.equal(bodies[ci][at0 - starts[ci] + 1] === NO_NEWLINE, row.eof, `${at}: the marker follows exactly the lines that had one: ${row.line.slice(0, 40)}`);
            rowsIn[ci]++;
            assert.ok(res.chunks[where[0][0]].paths.includes(f.path), `${at}: the chunk of ${row.line} names ${f.path}`);
            if (f.test) (keptIn[where[0][0]]++, kept++);
            else if (row.kind !== " ") implIn[where[0][0]]++;
          }
          // the hunk header of every hunk survives (test files too), with its context
          const headers = bodies.flat().filter((l) => l.startsWith("@@") && l.endsWith(` #h${h.id}`));
          assert.ok(headers.length >= 1, `${at}: hunk header #h${h.id}`);
        }
      }
      res.chunks.forEach((c, i) => {
        // a chunk is ≤ CHUNK_MAX_BYTES of body, unless it is one line (a content line or a marker) that is larger
        const alone = rowsIn[i] + c.paths.filter((p) => g.files.some((f) => f.path === p && f.hunks.length === 0)).length;
        assert.ok(bytes(c.body) <= CHUNK_MAX_BYTES || alone <= 1, `${at}: chunk ${i + 1} has ${bytes(c.body)} bytes and ${alone} lines`);
        assert.equal(c.implLines, implIn[i], `${at}: implLines of chunk ${i + 1}`);
        assert.ok(implIn[i] <= B && keptIn[i] <= B, `${at}: chunk ${i + 1} has ${implIn[i]} non-test and ${keptIn[i]} kept test lines`);
      });
      assert.equal(implIn.reduce((a, b) => a + b, 0), countImplLines(g.diff, slice, markers), `${at}: Σ chunks = countImplLines`);

      // the stripped count is stated, per file section, and adds up
      const total = g.files.filter((f) => f.test).flatMap((f) => f.hunks).reduce((a, h) => a + h.rows.length, 0);
      assert.equal(res.chunks.reduce((a, c) => a + c.strippedLines, 0), total - kept, `${at}: strippedLines`);
      const notes = bodies.flat().map((l) => NOTE.exec(l)).filter((m) => m !== null);
      assert.equal(notes.reduce((a, m) => a + Number(m[1]), 0), kept, `${at}: kept lines in the notes`);
      assert.equal(notes.reduce((a, m) => a + Number(m[3]), 0), total - kept, `${at}: stripped lines in the notes`);
      assert.ok(notes.every((m) => Number(m[1]) + Number(m[3]) === Number(m[2])), at);

      // a non-test hunk, part by part: the header's counts and starts describe the lines that follow it
      const next = new Map<number, [number, number, number]>(); // hunk id → next row, old line, new line
      for (const ls of bodies) {
        for (let i = 0; i < ls.length; i++) {
          const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.* #h(\d+)$/.exec(ls[i]);
          const gh = m === null ? undefined : g.files.flatMap((f) => f.hunks).find((x) => x.id === Number(m[5]));
          if (m === null || gh === undefined || gh.test) continue;
          const [row0, oldAt, newAt] = next.get(gh.id) ?? [0, gh.start[0] + (gh.counts[0] === 0 ? 1 : 0), gh.start[1] + (gh.counts[1] === 0 ? 1 : 0)];
          let oc = Number(m[2] ?? 1);
          let nc = Number(m[4] ?? 1);
          const oldHere = oldAt - (oc === 0 ? 1 : 0); // git: a count of 0 names the line before
          const newHere = newAt - (nc === 0 ? 1 : 0);
          assert.deepEqual([Number(m[1]), Number(m[3])], [oldHere, newHere], `${at}: start lines of a part of #h${gh.id}`);
          assert.ok(m[2] !== "1" && m[4] !== "1", `${at}: a count of 1 is written without ",1"`);
          let k = i + 1 + (ls[i + 1]?.startsWith("# part ") ? 1 : 0);
          let used = 0;
          while (oc > 0 || nc > 0) {
            const row: (typeof gh.rows)[number] = gh.rows[row0 + used];
            assert.equal(ls[k], row.line, `${at}: lines after #h${gh.id} follow its rows`);
            if (row.kind !== "+") oc--;
            if (row.kind !== "-") nc--;
            used++;
            k++;
            if (row.eof) assert.equal(ls[k++], NO_NEWLINE, `${at}: the marker stays with its line`);
          }
          next.set(gh.id, [row0 + used, oldAt + Number(m[2] ?? 1), newAt + Number(m[4] ?? 1)]);
        }
      }
      for (const [id, [row]] of next) {
        assert.equal(row, g.files.flatMap((f) => f.hunks).find((x) => x.id === id)?.rows.length, `${at}: every row of #h${id} was reached`);
      }

      // the summary: ≤ 1 KiB, goal, implementer summary, every file with +a −d
      assert.ok(bytes(res.summary) <= 1024, at);
      assert.ok(res.summary.includes("Goal: the goal") && res.summary.includes("Implementer's unchecked claim: the impl summary"), at);
      for (const f of g.files) {
        const plus = f.hunks.flatMap((h) => h.rows).filter((x) => x.kind === "+").length;
        const minus = f.hunks.flatMap((h) => h.rows).filter((x) => x.kind === "-").length;
        assert.ok(res.summary.includes(`${q(f.path)} (+${plus} −${minus})`), `${at}: ${f.path}`);
      }
    }
  });

  test("200 seeds, many long paths and long goals: ≤ 1 KiB, the file list a prefix in order plus an exact tail", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = prng(seed);
      const n = int(r, 0, 90);
      const files = Array.from({ length: n }, (_, i) => ({ path: `d${i}/${"n".repeat(int(r, 1, 70))}.ts`, plus: int(r, 0, 9) }));
      const text = (len: number, alphabet = ["a", "é", "日", "😀", " ", "\n"]) => Array.from({ length: len }, () => pick(r, alphabet)).join("");
      // hunk headers with section text of every width, multibyte too: the contexts fill whatever room is left
      const ctx = (): string => (r() < 0.6 ? " " + text(int(r, 0, 90), ["a", "é", "日", "😀", " ", "("]) : "");
      const diff = files
        .map((f) => (f.plus === 0 ? `diff --git a/${f.path} b/${f.path}\nold mode 100644\nnew mode 100755\n` : fileDiff(f.path, hunk(`@@ -0,0 +1,${f.plus} @@${ctx()}`, ...rows("+", f.plus)))))
        .join("");
      const goal = text(int(r, 0, 400));
      const res = chunkDiff(diff, rv(pick(r, BUDGETS)), sl([], goal), r() < 0.8 ? text(int(r, 0, 400)) : "");
      assert.ok(bytes(res.summary) <= 1024, `seed ${seed}: ${bytes(res.summary)}`);
      const ls = res.summary.split("\n");
      const oneLine = goal.replace(/\s+/g, " ").trim();
      if (oneLine !== "" && bytes(oneLine) <= 153) {
        assert.ok(ls[0] === `Goal: ${oneLine}`, `seed ${seed}: a short goal is whole, whatever the file list: ${JSON.stringify(ls[0])}`);
      }
      if (bytes(oneLine) >= 200) {
        assert.ok(ls[0].startsWith("Goal: ") && bytes(ls[0]) >= 150, `seed ${seed}: a long file list leaves the goal its floor: ${bytes(ls[0])}`);
      }
      const rowsShown = ls.filter((l) => l.startsWith("- ")).map((l) => /^- (.*) \(\+(\d+) −(\d+)\)/.exec(l));
      assert.deepEqual(rowsShown.map((m) => [m?.[1], Number(m?.[2])]), files.slice(0, rowsShown.length).map((f) => [f.path, f.plus]), `seed ${seed}: prefix`);
      const tail = /^… and (\d+) more files? \(\+(\d+) −(\d+)\)$/.exec(ls[ls.length - 1]);
      const rest = files.slice(rowsShown.length);
      if (rest.length === 0) assert.equal(tail, null, `seed ${seed}: complete, no tail`);
      else assert.deepEqual([Number(tail?.[1]), Number(tail?.[2]), Number(tail?.[3])], [rest.length, rest.reduce((a, f) => a + f.plus, 0), 0], `seed ${seed}: tail`);
      assert.ok(ls.includes(`Files (${n}, +${files.reduce((a, f) => a + f.plus, 0)} −0):`), `seed ${seed}: header`);
    }
  });
});

// Bounded shell commands (spec §5.5): the quoting `q`, the wrappers of checks, reads and git plumbing,
// and the classification of their results. Only the strings are pinned here; running them through `sh`
// is M2.6's e2e. The check text is the spec's, copied verbatim with its placeholders `<s>` and
// `<q(cmd)>`. Quoting is proved structurally by a POSIX-sh reading of one word (below), over seeded
// random strings: deterministic, no Math.random.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_GRACE_MS,
  GIT_TIMEOUT_MS,
  READ_CAP,
  READ_STDERR_BYTES,
  READ_TIMEOUT_MS,
  boundedReadCmd,
  checkArgv,
  checkCmd,
  checkSeconds,
  classifyCheck,
  classifyRead,
  gitCmd,
  q,
  readCmd,
  userCheckCmd,
} from "../src/core/commands.ts";
import type { ShellOutput } from "../src/core/commands.ts";
import { MAX_TIMER_MS } from "../src/core/config.ts";

/**
 * How POSIX sh reads `text` when it must be exactly one word built from single-quoted runs and `\'`:
 * the word's value, or null. Inside single quotes every character is literal up to the next `'`;
 * outside them only `\'` (a literal quote) is accepted: any other unquoted character (a blank, a
 * metacharacter, `$`, a backtick, a backslash before anything else, even a letter) and an unterminated
 * quote give null.
 */
function shWord(text: string): string | null {
  let out = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === "'") quoted = false;
      else out += ch;
    } else if (ch === "'") quoted = true;
    else if (ch === "\\" && text[i + 1] === "'") {
      out += "'";
      i++;
    } else return null;
  }
  return quoted ? null : out;
}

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

const ALPHABET = [..."'\"$`\\\n\t ;|&<>(){}[]*?#~=%!^a-z0-9", "''", "'\\''", "$(", "${", "é", "€", "😀", "\r"];
const randomString = (r: () => number): string => {
  let s = "";
  const n = Math.floor(r() * 24);
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
  return s;
};
const MAX_CHECK_MS = MAX_TIMER_MS - CHECK_GRACE_MS;

/** §5.5's check text, verbatim: a trap is set before anything it cleans up exists, `mktemp` ignores the TERM, and once
 * the check has ended the trap no longer kills by its pid, which may be another process's by then. */
const SPEC_CHECK_TEXT =
  `f=; trap '{ kill -TERM -$! || { kill -KILL $! -$!; wait $!; }; } 2>/dev/null; rm -f "$f"; exit 143' TERM; ` +
  `f=$(trap '' TERM; exec mktemp) || exit 125; timeout -k 10 <s> /bin/sh -c <q(cmd)> >"$f" 2>&1 & wait $!; c=$?; ` +
  `trap 'kill -TERM -$! 2>/dev/null; rm -f "$f"; exit 143' TERM; tail -c 65536 "$f"; rm -f "$f"; exit $c`;
// Function replacers: a quoted word can hold `$'` or `$&`, which a replacement string would expand.
const checkText = (s: string, word: string): string =>
  SPEC_CHECK_TEXT.replace("<s>", () => s).replace("<q(cmd)>", () => word);
/** Spec §5.5's marking of new files, verbatim: the untracked, non-ignored paths go into `$f` (NUL-separated, so that no
 * name is cut or unquoted) and `git add -N` records them as intent-to-add. A marking that fails is exit 125. */
const SPEC_MARK_TEXT =
  `git ls-files -z --others --exclude-standard >"$f" && ` +
  `{ [ ! -s "$f" ] || git -c advice.addEmbeddedRepo=false --literal-pathspecs add -N --pathspec-from-file="$f" --pathspec-file-nul; } || ` +
  `{ echo 'sdlc: marking new files (git add -N) failed' >&2; rm -f "$f"; exit 125; }; `;
/** The check text of a user command: the same wrapper, the marking between the temp file and `timeout`. */
const userCheckText = (s: string, word: string): string =>
  checkText(s, word).replace("; timeout -k", () => `; ${SPEC_MARK_TEXT}timeout -k`);
const PRINT_TEXT =
  `[ $c -eq 125 ] && c=1; if [ $c -eq 0 ]; then if n=$(wc -c <"$f"); then if [ $n -le 1048576 ]; then cat "$f" || c=126; ` +
  `else c=125; fi; else c=126; fi; fi; tail -c 8192 "$e" >&2; rm -f "$f" "$e"; exit $c`;
const TWO_FILES_TEXT = `f=$(trap '' TERM; exec mktemp) || exit 126; e=$(trap '' TERM; exec mktemp) || { rm -f "$f"; exit 126; }; `;
const readText = (word: string): string =>
  `f= e=; trap 'rm -f "$f" "$e"; exit 143' TERM; ${TWO_FILES_TEXT}/bin/sh -c ${word} >"$f" 2>"$e"; c=$?; ${PRINT_TEXT}`;
/** The read that ends itself: the read's files and printing around the check's `timeout` and traps. */
const boundedReadText = (s: string, word: string): string =>
  `f= e=; trap '{ kill -TERM -$! || { kill -KILL $! -$!; wait $!; }; } 2>/dev/null; rm -f "$f" "$e"; exit 143' TERM; ${TWO_FILES_TEXT}` +
  `timeout -k 10 ${s} /bin/sh -c ${word} >"$f" 2>"$e" & wait $!; c=$?; trap 'kill -TERM -$! 2>/dev/null; rm -f "$f" "$e"; exit 143' TERM; ${PRINT_TEXT}`;
const out = (exitCode: number | null, stdout = "", stderr = ""): ShellOutput => ({ exitCode, stdout, stderr });

describe("the oracle shWord", () => {
  test("reads quoted runs and \\' and refuses everything else", () => {
    assert.equal(shWord("''"), "");
    assert.equal(shWord("'a b'\\''c'"), "a b'c");
    assert.equal(shWord("'a' 'b'"), null);
    assert.equal(shWord("'a'b"), null);
    assert.equal(shWord("'a"), null);
    assert.equal(shWord("\"a\""), null);
    assert.equal(shWord("'a'\\$"), null);
  });
});

describe("q", () => {
  test("POSIX single quotes: ' becomes '\\''", () => {
    assert.equal(q(""), "''");
    assert.equal(q("npm test"), "'npm test'");
    assert.equal(q("it's"), "'it'\\''s'");
    assert.equal(q("'"), "''\\'''");
  });
  test("random strings: one word that reads back exactly, opened and closed by '", () => {
    const r = prng(0x5eed10a);
    for (let i = 0; i < 2000; i++) {
      const s = randomString(r);
      const w = q(s);
      assert.equal(shWord(w), s, JSON.stringify(s));
      assert.ok(w.startsWith("'") && w.endsWith("'"), JSON.stringify(w));
    }
  });
  test("a NUL cannot be in a shell word: RangeError", () => {
    assert.throws(() => q("a\u0000b"), RangeError);
    assert.throws(() => checkCmd("\u0000", 1000), RangeError);
    assert.throws(() => readCmd("git status\u0000"), RangeError);
  });
});

describe("checkCmd", () => {
  test("the spec text keeps its placeholders once each, and runs the check under /bin/sh", () => {
    assert.equal(SPEC_CHECK_TEXT.split("<s>").length, 2);
    assert.equal(SPEC_CHECK_TEXT.split("<q(cmd)>").length, 2);
    assert.equal(checkText("1", "'$''$&'"), SPEC_CHECK_TEXT.replace("<s>", "1").split("<q(cmd)>").join("'$''$&'"));
    assert.ok(checkCmd("x", 1000).cmd.includes(" /bin/sh -c 'x' "));
  });
  test("the §5.5 text, with timeoutMs = ms + 30000", () => {
    assert.deepEqual(checkCmd("npm test", 1500), { bare: "npm test", cmd: checkText("1.5", "'npm test'"), timeoutMs: 31500 });
    assert.deepEqual(checkCmd("it's", 600000), { bare: "it's", cmd: checkText("600", "'it'\\''s'"), timeoutMs: 630000 });
    assert.equal(CHECK_GRACE_MS, 30000);
  });
  test("<s> = ms/1000 in plain decimals, never an exponent", () => {
    const cases: [number, string][] = [
      [1, "0.001"], [10, "0.01"], [100, "0.1"], [1000, "1"], [1234, "1.234"], [60000, "60"],
      [MAX_CHECK_MS, "2147453.647"],
    ];
    for (const [ms, s] of cases) {
      assert.equal(checkSeconds(ms), s, String(ms));
      assert.equal(checkCmd("x", ms).cmd, checkText(s, "'x'"));
    }
    assert.equal(checkCmd("x", MAX_CHECK_MS).timeoutMs, MAX_TIMER_MS);
  });
  test("a fractional ms is rounded up to a whole millisecond, in <s> and in timeoutMs", () => {
    assert.deepEqual(checkCmd("x", 0.5), { bare: "x", cmd: checkText("0.001", "'x'"), timeoutMs: 30001 });
    assert.deepEqual(checkCmd("x", 1500.2), { bare: "x", cmd: checkText("1.501", "'x'"), timeoutMs: 31501 });
  });
  test("ms outside (0, MAX_TIMER_MS - 30000] or not finite: RangeError", () => {
    for (const ms of [0, -1, -0.5, NaN, Infinity, -Infinity, MAX_CHECK_MS + 1]) {
      assert.throws(() => checkCmd("x", ms), RangeError, String(ms));
    }
  });
  test("random commands and ms: fixed prefix and suffix around q(cmd)", () => {
    const r = prng(0xc0ffee);
    for (let i = 0; i < 500; i++) {
      const cmd = randomString(r);
      const ms = 1 + Math.floor(r() * MAX_CHECK_MS);
      const s = String(ms / 1000);
      assert.match(s, /^[0-9]+(\.[0-9]{1,3})?$/);
      assert.deepEqual(checkCmd(cmd, ms), { bare: cmd, cmd: checkText(s, q(cmd)), timeoutMs: ms + 30000 });
    }
  });
});

describe("userCheckCmd", () => {
  test("a check of the user's command: the §5.5 text with the marking of new files before `timeout`, timeoutMs as checkCmd's", () => {
    assert.equal(userCheckText("1", "'x'").split("git add -N").length, 2, "the marking is in the text once");
    assert.ok(userCheckText("1", "'x'").includes(`; f=$(trap '' TERM; exec mktemp) || exit 125; git ls-files -z --others --exclude-standard >"$f" && `));
    assert.deepEqual(userCheckCmd("npm test", 1500), { bare: "npm test", cmd: userCheckText("1.5", "'npm test'"), timeoutMs: 31500 });
    assert.deepEqual(userCheckCmd("it's", 600000), { bare: "it's", cmd: userCheckText("600", "'it'\\''s'"), timeoutMs: 630000 });
  });
  test("the marking is the user's checks' alone: checkCmd (the commits' wrapper) never touches the index", () => {
    assert.equal(checkCmd("npm test", 1000).cmd.includes("git"), false);
    assert.equal(checkCmd("git commit -q -m x", 1000).cmd.split("git ls-files").length, 1);
    assert.notEqual(userCheckCmd("x", 1000).cmd, checkCmd("x", 1000).cmd);
  });
  test("same bounds as checkCmd: ms rounded up, outside (0, MAX_TIMER_MS - 30000] or not finite is a RangeError, a NUL is one", () => {
    assert.deepEqual(userCheckCmd("x", 1500.2), { bare: "x", cmd: userCheckText("1.501", "'x'"), timeoutMs: 31501 });
    for (const ms of [0, -1, NaN, Infinity, MAX_CHECK_MS + 1]) assert.throws(() => userCheckCmd("x", ms), RangeError, String(ms));
    assert.equal(userCheckCmd("x", MAX_CHECK_MS).timeoutMs, MAX_TIMER_MS);
    assert.throws(() => userCheckCmd("a\u0000b", 1000), RangeError);
  });
  test("random commands and ms: fixed prefix and suffix around q(cmd), as checkCmd's", () => {
    const r = prng(0xc0ffee);
    for (let i = 0; i < 500; i++) {
      const cmd = randomString(r);
      const ms = 1 + Math.floor(r() * MAX_CHECK_MS);
      assert.deepEqual(userCheckCmd(cmd, ms), { bare: cmd, cmd: userCheckText(String(ms / 1000), q(cmd)), timeoutMs: ms + 30000 });
    }
  });
  test("a marking that fails is exit 125: the wrapper's own failure, `error` and never a `fail`", () => {
    assert.deepEqual(classifyCheck(out(125), 1000), { outcome: "error", detail: "check could not run (exit 125)" });
  });
});

describe("checkArgv", () => {
  test("the same bound and the same shell as userCheckCmd, for a program started without a shell", () => {
    assert.deepEqual(checkArgv("it's", 1500.2), ["timeout", "-k", "10", "1.501", "/bin/sh", "-c", "it's"]);
    assert.ok(userCheckCmd("it's", 1500.2).cmd.includes(checkArgv("it's", 1500.2).slice(0, -1).join(" ")));
    assert.throws(() => checkArgv("x", 0), RangeError);
  });
});

describe("readCmd and gitCmd", () => {
  test("a read prints its output iff ≤ READ_CAP, else exits 125, and the last 8 KiB of stderr; 120 s", () => {
    assert.equal(READ_CAP, 1024 * 1024);
    assert.equal(READ_STDERR_BYTES, 8192);
    assert.equal(READ_TIMEOUT_MS, 120000);
    const cmd = "git status --porcelain --untracked-files=all";
    assert.deepEqual(readCmd(cmd), { bare: cmd, cmd: readText(q(cmd)), timeoutMs: 120000 });
    const r = prng(0x4ead);
    for (let i = 0; i < 200; i++) {
      const c = randomString(r);
      assert.deepEqual(readCmd(c), { bare: c, cmd: readText(q(c)), timeoutMs: 120000 });
    }
  });
  test("git plumbing is unwrapped, 120 s", () => {
    assert.equal(GIT_TIMEOUT_MS, 120000);
    assert.deepEqual(gitCmd("git rev-parse HEAD"), { bare: "git rev-parse HEAD", cmd: "git rev-parse HEAD", timeoutMs: 120000 });
  });
});

describe("boundedReadCmd", () => {
  test("a read bounded by `timeout` like a check, pew's timer CHECK_GRACE_MS above it; no new file is marked", () => {
    assert.deepEqual(boundedReadCmd("scan --json", 120000), { bare: "scan --json", cmd: boundedReadText("120", "'scan --json'"), timeoutMs: 150000 });
    const r = prng(0xb0d);
    for (let i = 0; i < 200; i++) {
      const c = randomString(r);
      assert.deepEqual(boundedReadCmd(c, 1500), { bare: c, cmd: boundedReadText("1.5", q(c)), timeoutMs: 31500 });
    }
  });
  test("the bound is a check's: RangeError outside of it", () => {
    for (const ms of [0, -1, NaN, Infinity, MAX_CHECK_MS + 1]) assert.throws(() => boundedReadCmd("x", ms), RangeError, String(ms));
    assert.throws(() => boundedReadCmd("a\u0000b", 1000), RangeError);
  });
});

describe("classifyCheck and classifyRead", () => {
  test("check: 0 pass; 124, 137 timeout; 125, 126, 127 error; any other code and null fail; output is not read", () => {
    assert.deepEqual(classifyCheck(out(0, "FAIL", "error"), 1500), { outcome: "pass" });
    assert.deepEqual(classifyCheck(out(124), 1500), { outcome: "timeout", detail: "timeout after 1.5 s" });
    assert.deepEqual(classifyCheck(out(137), 600000), {
      outcome: "timeout",
      detail: "killed after at most 600 s (timeout or out of memory)",
    });
    for (const c of [125, 126, 127]) {
      assert.deepEqual(classifyCheck(out(c, "ok"), 1000), { outcome: "error", detail: `check could not run (exit ${c})` });
    }
    for (const c of [1, 2, 123, 128, 136, 138, 143, 255, null]) {
      assert.deepEqual(classifyCheck(out(c, "ok"), 1000), { outcome: "fail" }, String(c));
    }
  });
  test("check: the details' <s> is checkCmd's (rounded up); ms out of range is a RangeError", () => {
    assert.deepEqual(classifyCheck(out(124), 1500.2), { outcome: "timeout", detail: "timeout after 1.501 s" });
    assert.deepEqual(classifyCheck(out(137), 1), {
      outcome: "timeout",
      detail: "killed after at most 0.001 s (timeout or out of memory)",
    });
    for (const ms of [0, NaN, MAX_CHECK_MS + 1]) assert.throws(() => classifyCheck(out(0), ms), RangeError, String(ms));
  });
  test("read: 0 ok, 125 oversized, any other code and null error", () => {
    assert.equal(classifyRead(out(0, "", "warning")), "ok");
    assert.equal(classifyRead(out(125)), "oversized");
    for (const c of [1, 124, 126, 127, 128, 137, null]) assert.equal(classifyRead(out(c, "M a.ts\n")), "error", String(c));
  });
});

describe("the command without its wrapper (what the record knows a shell by)", () => {
  const wrappers = { checkCmd, userCheckCmd, boundedReadCmd } as const;
  for (const [name, wrap] of Object.entries(wrappers)) {
    test(`${name}: the text it was given, whatever the bound`, () => {
      assert.equal(wrap("npm test -- 'a b'", 900_000).bare, "npm test -- 'a b'");
      assert.equal(wrap("npm test", 1).bare, wrap("npm test", 900_000).bare);
    });
  }

  test("readCmd and gitCmd: the text they were given", () => {
    assert.equal(readCmd("git status --porcelain").bare, "git status --porcelain");
    assert.equal(gitCmd("git rev-parse HEAD").bare, "git rev-parse HEAD");
  });
});

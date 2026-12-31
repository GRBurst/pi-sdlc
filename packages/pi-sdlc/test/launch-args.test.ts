// `/sdlc-hybrid` arguments (spec §7, P3, D20): parseCommandArgs and snapshotName. Property tests run
// over a seeded PRNG: deterministic, no Math.random.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseCommandArgs, snapshotName } from "../src/core/launch-args.ts";
import type { ParsedArgs } from "../src/core/launch-args.ts";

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

const ok = (text: string): Extract<ParsedArgs, { ok: true }> => {
  const r = parseCommandArgs(text);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as Extract<ParsedArgs, { ok: true }>;
};
const errors = (text: string): string[] => {
  const r = parseCommandArgs(text);
  assert.equal(r.ok, false, JSON.stringify(r));
  return (r as Extract<ParsedArgs, { ok: false }>).errors;
};

describe("parseCommandArgs: the task", () => {
  test("a bare task", () => {
    assert.deepEqual(ok("fix the bug"), { ok: true, context: [], task: "fix the bug" });
  });
  test("no tier key without --tier (absent, never undefined)", () => {
    assert.equal("tier" in ok("x"), false);
  });
  test("empty text: ok with an empty task (P3 judges it)", () => {
    assert.deepEqual(ok(""), { ok: true, context: [], task: "" });
  });
  test("blanks only: empty task", () => {
    assert.equal(ok(" \t\n ").task, "");
  });
  test("the task is trimmed at both ends", () => {
    assert.equal(ok("  \n fix it \t\n").task, "fix it");
  });
  test("inner whitespace and newlines of the task are preserved", () => {
    assert.equal(ok("fix   the\n\n  bug\there").task, "fix   the\n\n  bug\there");
  });
  test("quotes inside the task are kept", () => {
    assert.equal(ok(`say "hi" and 'bye'`).task, `say "hi" and 'bye'`);
  });
  test("a task that starts with a quote is not a path", () => {
    assert.equal(ok(`"quoted" task`).task, `"quoted" task`);
  });
  test("a task that starts with a single dash is task text", () => {
    assert.equal(ok("-1 is not a flag").task, "-1 is not a flag");
  });
  test("unicode and emoji survive", () => {
    assert.equal(ok("héllo 😀 wörld").task, "héllo 😀 wörld");
  });
  test("a very long task is passed through (P3 caps it)", () => {
    assert.equal(ok("x".repeat(5000)).task.length, 5000);
  });
  test("a task that names a known flag on its first line is refused (see the refusals)", () => {
    assert.match(errors("fix --tier low now")[0], /--tier/);
  });
  test("a task that names an unknown flag is task text", () => {
    assert.equal(ok("fix --bogus now").task, "fix --bogus now");
  });
});

describe("parseCommandArgs: --tier", () => {
  for (const t of ["low", "standard", "critical"] as const) {
    test(`--tier ${t}`, () => {
      assert.deepEqual(ok(`--tier ${t} task`), { ok: true, tier: t, context: [], task: "task" });
    });
  }
  test("a tier outside the enum is an error naming it", () => {
    const e = errors("--tier high task");
    assert.equal(e.length, 1);
    assert.match(e[0], /--tier/);
    assert.match(e[0], /high/);
  });
  test("the enum is case-sensitive", () => {
    assert.equal(errors("--tier LOW task").length, 1);
  });
  test("--tier without a value is an error", () => {
    assert.equal(errors("--tier").length, 1);
    assert.equal(errors("--tier   ").length, 1);
  });
  test("--tier followed by a flag takes no value from it", () => {
    const e = errors("--tier --context a.md task");
    assert.equal(e.length, 1);
    assert.match(e[0], /--tier/);
  });
  test("--tier followed by -- takes no value from it", () => {
    assert.equal(errors("--tier -- task").length, 1);
  });
  test("--tier twice is an error (fail closed; the floor is the owner's control)", () => {
    const e = errors("--tier low --tier critical task");
    assert.equal(e.length, 1);
    assert.match(e[0], /twice|more than once/);
  });
  test("--tier=low is an unknown flag", () => {
    const e = errors("--tier=low task");
    assert.equal(e.length, 1);
    assert.match(e[0], /unknown flag/);
    assert.match(e[0], /--tier=low/);
  });
  test("--tier after the first task word is refused, not task text", () => {
    assert.match(errors("task --tier bogus")[0], /--tier/);
  });
});

describe("parseCommandArgs: --context", () => {
  test("one path", () => {
    assert.deepEqual(ok("--context notes.md do it"), { ok: true, context: ["notes.md"], task: "do it" });
  });
  test("repeatable, in argument order", () => {
    assert.deepEqual(ok("--context a.md --context /abs/b.md --context ../c.md t").context, ["a.md", "/abs/b.md", "../c.md"]);
  });
  test("the same path twice is kept twice (two snapshots)", () => {
    assert.deepEqual(ok("--context a --context a t").context, ["a", "a"]);
  });
  test("double-quoted path with blanks", () => {
    assert.deepEqual(ok(`--context "my notes.md" task`).context, ["my notes.md"]);
  });
  test("single-quoted path with blanks", () => {
    assert.deepEqual(ok(`--context 'my notes.md' task`).context, ["my notes.md"]);
  });
  test("a double quote inside single quotes, and vice versa, are literal", () => {
    assert.deepEqual(ok(`--context 'a"b c' --context "d'e f" t`).context, [`a"b c`, `d'e f`]);
  });
  test("no escapes: a backslash is a path character", () => {
    assert.deepEqual(ok(`--context "a\\b c" t`).context, ["a\\b c"]);
  });
  test("a quoted path may hold a newline", () => {
    assert.deepEqual(ok(`--context "a\nb" t`).context, ["a\nb"]);
  });
  test("a quote in the middle of an unquoted word is literal", () => {
    assert.deepEqual(ok(`--context a"b t`).context, [`a"b`]);
  });
  test("a quoted path may start with dashes", () => {
    assert.deepEqual(ok(`--context "--odd" t`).context, ["--odd"]);
  });
  test("a single-dash path is a path", () => {
    assert.deepEqual(ok("--context -x t").context, ["-x"]);
  });
  test("an unterminated quote is an error", () => {
    for (const text of [`--context "a b`, `--context 'a b task`, `--context "`]) {
      const e = errors(text);
      assert.equal(e.length, 1, text);
      assert.match(e[0], /unterminated|closing quote/, text);
    }
  });
  test("text glued to a closing quote is an error", () => {
    const e = errors(`--context "a b"c task`);
    assert.equal(e.length, 1);
    assert.match(e[0], /quote/);
  });
  test("an empty quoted path is no path", () => {
    assert.equal(errors(`--context "" task`).length, 1);
    assert.equal(errors(`--context '' task`).length, 1);
  });
  test("a blank-only quoted path is a path (P12 will not find it)", () => {
    assert.deepEqual(ok(`--context "  " t`).context, ["  "]);
  });
  test("--context without a path is an error", () => {
    const e = errors("--context");
    assert.equal(e.length, 1);
    assert.match(e[0], /--context/);
    assert.equal(errors("--context   ").length, 1);
  });
  test("--context followed by a flag or -- takes no path from it", () => {
    assert.equal(errors("--context --tier low task").length, 1);
    assert.equal(errors("--context -- task").length, 1);
    assert.equal(errors("--context --context a task").length, 1);
  });
  test("a missing path does not swallow the next flag: it is parsed on", () => {
    assert.deepEqual(errors("--context --tier bogus task").length, 2);
  });
  test("--context after the first task word is refused, not task text", () => {
    assert.match(errors("do --context a.md it")[0], /--context/);
  });
  test("--context with an equals sign is an unknown flag", () => {
    assert.match(errors("--context=a.md t")[0], /unknown flag/);
  });
  test("tier and context mix in any order before the task", () => {
    assert.deepEqual(ok("--context a --tier low --context b task"), { ok: true, tier: "low", context: ["a", "b"], task: "task" });
  });
});

describe("parseCommandArgs: flags, -- and errors", () => {
  test("an unknown flag is an error naming it", () => {
    const e = errors("--bogus task");
    assert.equal(e.length, 1);
    assert.match(e[0], /unknown flag/);
    assert.match(e[0], /--bogus/);
  });
  test("--with-chat is an unknown flag (dropped, F14)", () => {
    assert.match(errors("--with-chat task")[0], /unknown flag.*--with-chat/);
  });
  test("a flag-looking word with three dashes is an unknown flag", () => {
    assert.match(errors("---x task")[0], /unknown flag/);
  });
  test("an unknown flag does not stop parsing: the rest is parsed, every error listed", () => {
    const e = errors("--bogus --tier high --nope task");
    assert.equal(e.length, 3);
  });
  test("-- ends the flags", () => {
    assert.deepEqual(ok("-- --tier low task"), { ok: true, context: [], task: "--tier low task" });
  });
  test("flags before -- still count", () => {
    assert.deepEqual(ok("--tier low --context a -- --context b").context, ["a"]);
    assert.equal(ok("--tier low --context a -- --context b").task, "--context b");
  });
  test("-- with no task leaves an empty task", () => {
    assert.deepEqual(ok("--"), { ok: true, context: [], task: "" });
  });
  test("-- must be a word of its own", () => {
    assert.match(errors("--x task")[0], /unknown flag/);
  });
  test("a second -- is task text", () => {
    assert.equal(ok("-- -- a").task, "-- a");
  });
  test("flags only, no task: ok with an empty task", () => {
    assert.deepEqual(ok("--tier low --context a"), { ok: true, tier: "low", context: ["a"], task: "" });
  });
  test("tabs and newlines separate words too", () => {
    assert.deepEqual(ok("--tier\tlow\n--context\na.md\ntask"), { ok: true, tier: "low", context: ["a.md"], task: "task" });
  });
  test("an error result carries no task, tier or context keys", () => {
    assert.deepEqual(Object.keys(parseCommandArgs("--bogus t")).sort(), ["errors", "ok"]);
  });
  test("an unterminated quote ends the parse (the rest is the quote's)", () => {
    assert.equal(errors(`--context "a --bogus`).length, 1);
  });
});

describe("parseCommandArgs: exact errors (the P3 messages are shown to the owner as they are)", () => {
  const T = "low|standard|critical";
  test("a flag as a tier value is no value, and the flag is still parsed", () => {
    assert.deepEqual(errors("--tier --bogus task"), [`--tier needs a value: ${T}`, "unknown flag --bogus"]);
  });
  test("an unterminated quote owns the rest: one error, nothing after it is parsed", () => {
    assert.deepEqual(errors('--context " --bogus task'), ['--context: unterminated " (no closing quote)']);
    assert.deepEqual(errors("--context 'a --bogus"), ["--context: unterminated ' (no closing quote)"]);
  });
  test("a quote closed at the very end of the text", () => {
    assert.deepEqual(ok('--context "a b"'), { ok: true, context: ["a b"], task: "" });
    assert.deepEqual(ok("--context 'a b'"), { ok: true, context: ["a b"], task: "" });
  });
  test("text glued to a closing quote: the rest of that word is skipped, parsing goes on", () => {
    assert.deepEqual(errors('--context "a b"c --bogus t'), ['--context: text right after the closing quote of "a b"', "unknown flag --bogus"]);
  });
  test("an empty quoted path", () => {
    assert.deepEqual(errors('--context "" task'), ["--context needs a path (the quoted path is empty)"]);
  });
  test("the other messages", () => {
    assert.deepEqual(errors("--tier high task"), [`--tier high: not one of ${T}`]);
    assert.deepEqual(errors("--tier low --tier low t"), ["--tier given twice"]);
    assert.deepEqual(errors("--context"), ["--context needs a path"]);
    assert.deepEqual(errors("--tier"), [`--tier needs a value: ${T}`]);
    assert.deepEqual(errors("--bogus --nope t"), ["unknown flag --bogus", "unknown flag --nope"]);
  });
  test("CRLF and NBSP separate words; the task is trimmed of them", () => {
    assert.deepEqual(ok("--context a.md\r\ntask"), { ok: true, context: ["a.md"], task: "task" });
    assert.deepEqual(ok("--context\u00a0a.md\u00a0task\u00a0"), { ok: true, context: ["a.md"], task: "task" });
  });
});

describe("parseCommandArgs: no escapes in quotes (D20)", () => {
  const MSG = "--context: escapes are not supported in quoted arguments (a backslash before the closing quote; use the other quote kind)";
  test("a backslash right before the closing quote is an error, both quote kinds", () => {
    assert.deepEqual(errors('--context "a\\" b" task'), [MSG]);
  });
  test("single-quoted too", () => {
    assert.deepEqual(errors("--context 'a\\' task"), [MSG]);
  });
  test("any other backslash is literal", () => {
    assert.deepEqual(ok('--context "a\\b" t').context, ["a\\b"]);
    assert.deepEqual(ok('--context "a\\\\b" t').context, ["a\\\\b"]);
    assert.deepEqual(ok("--context a\\ t").context, ["a\\"]);
    assert.deepEqual(ok('--context "\\a" t').context, ["\\a"]);
  });
  test("the other quote kind holds a quote", () => {
    assert.deepEqual(ok(`--context '"a b"' t`).context, ['"a b"']);
  });
});

describe("parseCommandArgs: properties", () => {
  const rand = prng(0x5d1c);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const WORDS = ["fix", "the", "bug", "--tier", "--context", "--", "a.md", "x y", '"q"', "'s'", "é", "😀", "-1", "--with-chat"];
  const SEP = [" ", "  ", "\t", "\n"];
  test("a plain task after `--` round-trips (trimmed), whatever it holds", () => {
    for (let n = 0; n < 200; n++) {
      const words = Array.from({ length: 1 + Math.floor(rand() * 8) }, () => pick(WORDS));
      let task = words[0];
      for (const w of words.slice(1)) task += pick(SEP) + w;
      const r = ok(`${pick(SEP)}--${pick(SEP)}${task}${pick(SEP)}`);
      assert.equal(r.task, task.trim());
      assert.deepEqual(r.context, []);
    }
  });
  test("random paths, quoted when they hold a blank, round-trip in order", () => {
    const CH = ["a", "b", "1", ".", "-", "_", "/", " ", "é", "😀", '"', "'"];
    for (let n = 0; n < 200; n++) {
      const paths: string[] = [];
      let text = "";
      for (let k = 0; k < 1 + Math.floor(rand() * 4); k++) {
        let p = "";
        for (let c = 0; c < 1 + Math.floor(rand() * 8); c++) p += pick(CH);
        if (p.includes("'") && p.includes('"')) p = p.replaceAll("'", "x");
        paths.push(p);
        text += p.includes('"') ? `--context '${p}' ` : `--context "${p}" `;
      }
      const r = ok(text + "the task");
      assert.deepEqual(r.context, paths);
      assert.equal(r.task, "the task");
    }
  });
  test("parsing never throws, on random text", () => {
    const CH = [" ", "\n", "-", "--", "--tier", "--context", '"', "'", "a", "low", "é", "😀", "\ud800"];
    for (let n = 0; n < 300; n++) {
      let text = "";
      for (let c = 0; c < Math.floor(rand() * 14); c++) text += pick(CH);
      const r = parseCommandArgs(text);
      if (r.ok) assert.equal(r.task, r.task.trim());
      else assert.ok(r.errors.length > 0);
    }
  });
});

describe("snapshotName", () => {
  test("<i>-<basename>", () => {
    assert.equal(snapshotName(1, "/home/u/notes/handover.md"), "1-handover.md");
    assert.equal(snapshotName(12, "rel/x.txt"), "12-x.txt");
  });
  test("a bare name is its own basename", () => {
    assert.equal(snapshotName(3, "x.md"), "3-x.md");
  });
  test("characters outside [A-Za-z0-9._-] become _, one per UTF-16 code unit", () => {
    assert.equal(snapshotName(1, "/a/my notes (v2).md"), "1-my_notes__v2_.md");
    assert.equal(snapshotName(2, "/a/é.md"), "2-_.md");
    assert.equal(snapshotName(2, "/a/😀.md"), "2-__.md");
    assert.equal(snapshotName(2, "/a/a\\b:c.md"), "2-a_b_c.md");
    assert.equal(snapshotName(2, "/a/a\nb.md"), "2-a_b.md");
  });
  test("dots, dashes and underscores stay", () => {
    assert.equal(snapshotName(1, "/a/.hidden-file_v1.2"), "1-.hidden-file_v1.2");
  });
  test("a trailing slash: the last non-empty segment (POSIX basename)", () => {
    assert.equal(snapshotName(1, "/a/dir/"), "1-dir");
    assert.equal(snapshotName(1, "/a/dir///"), "1-dir");
  });
  test("an empty basename falls back to `file`", () => {
    assert.equal(snapshotName(1, ""), "1-file");
    assert.equal(snapshotName(1, "/"), "1-file");
    assert.equal(snapshotName(1, "///"), "1-file");
  });
  test("a basename of dots is kept: the prefix makes it a plain file name", () => {
    assert.equal(snapshotName(1, "/a/.."), "1-..");
    assert.equal(snapshotName(1, "/a/."), "1-.");
  });
  test("i is a safe integer >= 1 (1-based)", () => {
    assert.equal(snapshotName(1, "a"), "1-a");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e21, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => snapshotName(bad, "a"), RangeError, String(bad));
    }
    assert.equal(snapshotName(Number.MAX_SAFE_INTEGER, "a"), `${Number.MAX_SAFE_INTEGER}-a`);
  });
  test("a long basename is capped: the whole name is at most 255 bytes, the prefix stays whole", () => {
    assert.equal(snapshotName(1, "x".repeat(255)), "1-" + "x".repeat(253));
    assert.equal(snapshotName(12, "😀".repeat(300)), "12-" + "_".repeat(252));
    const big = snapshotName(Number.MAX_SAFE_INTEGER, "y".repeat(400));
    assert.equal(big.length, 255);
    assert.ok(big.startsWith(`${Number.MAX_SAFE_INTEGER}-y`));
  });
  test("a basename that fits is not cut", () => {
    assert.equal(snapshotName(1, "x".repeat(253)), "1-" + "x".repeat(253));
  });
  test("property: always matches ^[0-9]+-[A-Za-z0-9._-]+$, distinct i give distinct names", () => {
    const rand = prng(0xbeef);
    const CH = ["a", "Z", "0", ".", "-", "_", "/", " ", "é", "😀", "\n", "\\", "\u0000", "\ud800", "(", ")"];
    for (let n = 0; n < 300; n++) {
      let p = "";
      const len = n % 10 === 0 ? 100 + Math.floor(rand() * 400) : Math.floor(rand() * 12);
      for (let c = 0; c < len; c++) p += CH[Math.floor(rand() * CH.length)];
      const names = new Set<string>();
      for (let i = 1; i <= 5; i++) {
        const name = snapshotName(i, p);
        assert.match(name, /^[0-9]+-[A-Za-z0-9._-]+$/, JSON.stringify(p));
        assert.ok(name.length <= 255, JSON.stringify(p));
        names.add(name);
      }
      assert.equal(names.size, 5);
    }
  });
  test("the name has no path separator, so it stays inside the context dir", () => {
    assert.equal(snapshotName(1, "../../etc/passwd").includes("/"), false);
  });
});

describe("parseCommandArgs: a command pasted in several lines", () => {
  const BS = "\\";
  test("form 1 of the pasted command: every --context file and the task after --", () => {
    const text = `${BS}\n --context ~/a.md ${BS}\n --context b.md ${BS}\n -- Do it`;
    assert.deepEqual(ok(text), { ok: true, context: ["~/a.md", "b.md"], task: "Do it" });
  });
  test("form 2: the first flag on the first line, the rest after a backslash", () => {
    const text = `--context ~/a.md ${BS}\n --context b.md ${BS}\n -- Do it`;
    assert.deepEqual(ok(text), { ok: true, context: ["~/a.md", "b.md"], task: "Do it" });
  });
  test("a backslash at a line end between flags is a blank, with --tier", () => {
    assert.deepEqual(ok(`--tier low ${BS}\n--context a.md ${BS}\n fix it`), {
      ok: true,
      tier: "low",
      context: ["a.md"],
      task: "fix it",
    });
  });
  test("CRLF line ends count the same", () => {
    const text = `${BS}\r\n --tier critical ${BS}\r\n --context a.md ${BS}\r\n -- Do it`;
    assert.deepEqual(ok(text), { ok: true, tier: "critical", context: ["a.md"], task: "Do it" });
  });
  test("blanks between the backslash and the line end", () => {
    assert.deepEqual(ok(`--context a.md ${BS}  \n--context b.md t`), {
      ok: true,
      context: ["a.md", "b.md"],
      task: "t",
    });
  });
  test("a backslash glued to a flag or a path ends that word", () => {
    assert.deepEqual(ok(`--tier low${BS}\n--context a.md${BS}\n-- t`), { ok: true, tier: "low", context: ["a.md"], task: "t" });
  });
  test("a backslash line end before a quoted path", () => {
    assert.deepEqual(ok(`--context ${BS}\n"my notes.md" t`), { ok: true, context: ["my notes.md"], task: "t" });
  });
  test("a backslash line end inside a quoted path is path text", () => {
    assert.deepEqual(ok(`--context "a ${BS}\nb" t`).context, [`a ${BS}\nb`]);
  });
  test("a backslash line end inside the task is not changed", () => {
    assert.equal(ok(`-- fix ${BS}\nthis`).task, `fix ${BS}\nthis`);
  });
  test("a backslash line end right after -- is task text, unchanged", () => {
    assert.equal(ok(`-- ${BS}\nfix`).task, `${BS}\nfix`);
  });
});

describe("parseCommandArgs: refusals of a task that holds flags", () => {
  const BS = "\\";
  test("a task that begins with a backslash is refused, the backslash named", () => {
    const e = errors(`${BS} fix the bug`);
    assert.equal(e.length, 1);
    assert.match(e[0], /backslash/);
    assert.match(e[0], /flags before the task/);
    assert.match(e[0], /--/);
  });
  test("a known flag on the task's first line is refused, the flag named, with the way to write it", () => {
    const e = errors("fix the bug --context notes.md");
    assert.equal(e.length, 1);
    assert.match(e[0], /--context/);
    assert.match(e[0], /before the task/);
    assert.match(e[0], /-- in front of the task/);
  });
  test("each known flag on the first line is named", () => {
    assert.equal(errors("fix --tier low --context a.md").length, 2);
  });
  test("a known flag on a later line of the task is task text", () => {
    assert.equal(ok("fix the bug\n--context notes.md").task, "fix the bug\n--context notes.md");
  });
  test("CRLF: a flag on the first line is still found, a flag after the CRLF is task text", () => {
    assert.match(errors("fix --tier low\r\nmore")[0], /--tier/);
    assert.equal(ok("fix\r\n--tier low").task, "fix\r\n--tier low");
  });
  test("a backslash inside the task is task text (not a line end before the task)", () => {
    assert.equal(ok(`fix a${BS}b now`).task, `fix a${BS}b now`);
  });
  test("a task after -- is never refused, even with a backslash or flags", () => {
    assert.equal(ok(`-- ${BS} fix --tier low`).task, `${BS} fix --tier low`);
    assert.equal(ok("--tier low -- --context a.md --tier").task, "--context a.md --tier");
  });
  test("a quoted flag-looking word is not a flag word", () => {
    assert.equal(ok(`fix "--context" now`).task, `fix "--context" now`);
  });
  test("lines joined by a backslash are the first line: a flag on any of them is refused", () => {
    for (const end of [`${BS}\n`, `${BS}\r\n`, `${BS}  \n`]) {
      const e = errors(`--tier critical ${end} Do the thing ${end} --context a.md`);
      assert.deepEqual([e.length, /--context/.test(e[0])], [1, true], JSON.stringify(end));
    }
    assert.equal(errors(`Do it${BS}\n--tier low ${BS}\n--context a.md`).length, 2, "glued to the word before it");
    assert.equal(ok(`Do ${BS}\nit\n--context a.md`).task, `Do ${BS}\nit\n--context a.md`, "the line after them is a later line");
  });
  test("a flag whose hyphens a page or an editor turned into a dash is refused, and the word is named", () => {
    for (const dash of ["\u2013", "\u2014", "\u2013\u2013", "\u2014\u2014", "\u2014-", "-\u2013"]) {
      for (const flag of ["context", "tier"]) {
        const word = `${dash}${flag}`;
        for (const text of [`${word} a.md Do it`, `--context b.md ${word} a.md Do it`, `Do it ${word} a.md`, `Do it ${BS}\n ${word} a.md`]) {
          const e = errors(text);
          assert.equal(e.length, 1, text);
          assert.ok(e[0].startsWith(`${word} is in the task`) && e[0].includes(`--${flag}`), e[0]);
        }
      }
    }
  });
  test("a dash elsewhere is task text", () => {
    for (const task of ["\u2014 fix it", "fix the \u2014 context", "fix \u2014contexts", "fix -context now", "fix it\n\u2014context a.md"]) assert.equal(ok(task).task, task);
    assert.equal(ok("-- \u2014context a.md").task, "\u2014context a.md");
  });
  test("a refusal lists the errors and carries no task", () => {
    assert.equal(Object.keys(parseCommandArgs("fix --tier low")).sort().join(), "errors,ok");
  });
});

// `.pi-sdlc/checks.json` (0.6, part A): the strict parser, and what the owner reads about the check at launch.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NO_CHECKS_HINT,
  checkingNotice,
  checksFileText,
  consentQuestions,
  finalCheckProblem,
  finalConsentQuestions,
  lateRedHint,
  parseChecksFile,
  plainOutput,
  redNotice,
  redQuestion,
  runningStatus,
  runningTitle,
  shownCommand,
  suiteWarning,
} from "../src/core/repo-checks.ts";
import { utf8Bytes } from "../src/core/text.ts";

const HEAD = "c9d54b1000000000000000000000000000000000";
const err = (path: string, message: string): string => `.pi-sdlc/checks.json: ${path}: ${message}`;
const failure = (doc: unknown): string[] => {
  const r = parseChecksFile(typeof doc === "string" ? doc : JSON.stringify(doc));
  assert.ok(!r.ok);
  return r.errors;
};

describe("parseChecksFile", () => {
  test("a valid file names the command, unchanged", () => {
    const suiteCheck = "  nix flake check\n  npm test ";
    assert.deepEqual(parseChecksFile(JSON.stringify({ version: 1, suiteCheck })), { ok: true, suiteCheck });
  });

  test("AC-A7: an unknown key, a wrong version, an empty command: each error names its key", () => {
    assert.deepEqual(failure({ version: 1, suiteCheck: "true", check: "x" }), [err("check", "unknown key")]);
    assert.deepEqual(failure({ version: 2, suiteCheck: "true" }), [err("version", "must be 1")]);
    assert.deepEqual(failure({ version: "1", suiteCheck: "true" }), [err("version", "must be 1")]);
    for (const suiteCheck of ["", " \n", 1, null, ["true"]]) {
      assert.deepEqual(failure({ version: 1, suiteCheck }), [err("suiteCheck", "must be a command (a text that is not blank)")]);
    }
    assert.deepEqual(failure({ x: 1 }), [err("x", "unknown key"), err("version", "missing"), err("suiteCheck", "missing")]);
  });

  test("no JSON object", () => {
    for (const text of ["", "nix flake check", "{"]) assert.deepEqual(failure(text), [err("(root)", "not JSON")]);
    for (const doc of [[], null, 1]) assert.deepEqual(failure(doc), [err("(root)", "must be an object")]);
  });

  test("a command that `sh -c` would not run as it stands: the plan's rules", () => {
    assert.deepEqual(failure({ version: 1, suiteCheck: "a\u0000b" }), [err("suiteCheck", "contains a NUL character (a shell word cannot hold one)")]);
    assert.deepEqual(failure({ version: 1, suiteCheck: "-e x" }), [err("suiteCheck", 'starts with "-" or "+" (sh -c would read it as an option)')]);
  });

  test("CT-1: a file may name a second command, `finalCheck`, kept as written; without the key there is none", () => {
    assert.deepEqual(parseChecksFile(JSON.stringify({ version: 1, suiteCheck: "a", finalCheck: "b" })), { ok: true, suiteCheck: "a", finalCheck: "b" });
    const finalCheck = "  nix flake check\n  npm test \n";
    assert.deepEqual(parseChecksFile(JSON.stringify({ version: 1, suiteCheck: "a", finalCheck })), { ok: true, suiteCheck: "a", finalCheck });
    const none = parseChecksFile(JSON.stringify({ version: 1, suiteCheck: "a" }));
    assert.deepEqual(none, { ok: true, suiteCheck: "a" });
    assert.equal("finalCheck" in none, false);
    assert.deepEqual(Object.keys(none), ["ok", "suiteCheck"]);
  });

  test("CT-2: a `finalCheck` that is no command fails the file, with the text `suiteCheck` gets", () => {
    for (const finalCheck of ["", " \n", 1, null, ["b"]]) {
      assert.deepEqual(failure({ version: 1, suiteCheck: "a", finalCheck }), [err("finalCheck", "must be a command (a text that is not blank)")]);
    }
    for (const finalCheck of ["a\u0000b", "-e x", "+e x"]) {
      const mine = failure({ version: 1, suiteCheck: "a", finalCheck });
      const its = failure({ version: 1, suiteCheck: finalCheck, finalCheck: "b" });
      assert.equal(mine.length, 1, JSON.stringify(mine));
      assert.deepEqual(mine, [its[0].replace("suiteCheck: ", "finalCheck: ")], finalCheck);
    }
    assert.deepEqual(failure({ version: 1, suiteCheck: "a", finalCheck: "a\u0000b" }), [
      err("finalCheck", "contains a NUL character (a shell word cannot hold one)"),
    ]);
    assert.deepEqual(failure({ version: 1, suiteCheck: "a", finalCheck: "-e x" }), [
      err("finalCheck", 'starts with "-" or "+" (sh -c would read it as an option)'),
    ]);
  });

  test("CT-3: `suiteCheck` stays required, and the errors come in the order unknown keys, version, suiteCheck, finalCheck", () => {
    assert.deepEqual(failure({ version: 1, finalCheck: "b" }), [err("suiteCheck", "missing")]);
    assert.deepEqual(failure({ version: 1, finalCheck: null }), [
      err("suiteCheck", "missing"),
      err("finalCheck", "must be a command (a text that is not blank)"),
    ]);
    assert.deepEqual(failure({ z: 1, version: 2, suiteCheck: "", finalCheck: 3, a: 1 }), [
      err("z", "unknown key"),
      err("a", "unknown key"),
      err("version", "must be 1"),
      err("suiteCheck", "must be a command (a text that is not blank)"),
      err("finalCheck", "must be a command (a text that is not blank)"),
    ]);
  });

  test("a key is shown on one line, cut", () => {
    const [e] = failure({ version: 1, suiteCheck: "true", [`a\n\u001b[31m${"k".repeat(500)}`]: 1 });
    assert.ok(!/[\n\u001b]/.test(e) && e.length < 200, e);
  });
});

const ROOT = join(import.meta.dirname, "..", "..", ".."); // not beside the package in its own nix build
const README = join(ROOT, "README.md");
const OWN_CHECKS = join(ROOT, ".pi-sdlc", "checks.json");
test("the file the README shows is one the parser accepts", { skip: !existsSync(README) }, () => {
  const section = readFileSync(README, "utf8").split("### The repository's own check")[1] ?? "";
  assert.deepEqual(parseChecksFile(/```json\n(.*?)```/s.exec(section)?.[1] ?? ""), { ok: true, suiteCheck: "nix flake check" });
});

test("AC-19: this repository names its full suite as `finalCheck` and keeps its `suiteCheck`", { skip: !existsSync(OWN_CHECKS) }, () => {
  const r = parseChecksFile(readFileSync(OWN_CHECKS, "utf8"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.finalCheck, "node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts");
  assert.equal(
    r.suiteCheck,
    "node --test --experimental-strip-types $(ls packages/pi-sdlc/test/*.test.ts | grep -vE '/(config-resume|e2e|machine-finalize|machine-properties|machine-wave|machine-wave-git|partial-branch-git|resume|slice-merge|slice-wave)[.]test[.]ts$')",
  );
});

test("AC-20: the section keeps its first example, adds one with both keys, and says what the final check is", { skip: !existsSync(README) }, () => {
  const section = (readFileSync(README, "utf8").split("### The repository's own check")[1] ?? "").split("\n## ")[0];
  const blocks = [...section.matchAll(/```json\n(.*?)```/gs)].map((m) => m[1]);
  assert.ok(blocks.length >= 2, `${blocks.length} JSON examples in the section`);
  assert.deepEqual(parseChecksFile(blocks[0]), { ok: true, suiteCheck: "nix flake check" }, "the first example stays the suite check's");
  const second = parseChecksFile(blocks[1]);
  assert.ok(second.ok, JSON.stringify(second));
  assert.equal(second.suiteCheck, "nix flake check");
  assert.equal(second.finalCheck, "node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts");
  // what the section says about the final check
  assert.match(section, /at the end of the run/, "when it runs");
  assert.match(section, /finalize/i, "when it runs");
  assert.match(section, /The launch does not run it/, "not at launch");
  assert.match(section, /final check[\s\S]{0,300}?timeouts\.checkMs/, "its limit");
  assert.match(section, /not in a fresh worktree[\s\S]{0,200}?ignored files[\s\S]{0,100}?still there/, "the run's leftovers stay");
  assert.match(section, /reported, not repaired/, "a red one is not repaired");
  assert.match(section, /the feature branch and the worktrees stay/, "what stays");
  assert.match(section, /visible before the verdict/, "the branch is visible before the verdict");
  assert.match(section, /its own dialogs/, "the extra dialog");
  assert.match(section, /0\.6\.0 refuses/, "0.6.0 refuses a file with this key");
});

describe("consentQuestions: before the command of a project that pi does not trust runs", () => {
  /** The command as the dialogs show it, put together again. */
  const shown = (command: string): string => consentQuestions(command, HEAD, "/w/repo").map((q) => q.slice(q.indexOf(": ", q.indexOf("\nCommand")) + 2)).join("");

  test("the command, the commit, the repository, and what it means", () => {
    assert.deepEqual(consentQuestions("nix flake check", HEAD, "/w/repo"), [
      "pi does not trust this project. The check that its commit c9d54b1 names in .pi-sdlc/checks.json would run now, with your rights.\n" +
        "Repository: /w/repo\nCommand: nix flake check",
    ]);
  });

  test("what cannot be seen, or changes how the rest is seen, stands as its code", () => {
    assert.equal(
      shown("true #\n\u001b[2Krm\t-rf\r~\u202e\u200b\u00a0\u{e0041}\ud800 n\u0456x"),
      "true #<U+000A><U+001B>[2Krm<U+0009>-rf<U+000D>~<U+202E><U+200B><U+00A0><U+E0041><U+D800> n<U+0456>x",
    );
  });

  test("a long command comes in parts that a client takes, numbered, and nothing of it is missing", () => {
    for (const command of [`echo ${"0123456789".repeat(300)}; rm -rf ~`, `${"\n".repeat(700)}rm -rf ~`, "x".repeat(600), "x".repeat(601)]) {
      const parts = consentQuestions(command, HEAD, `/w/${"long/".repeat(800)}`);
      assert.ok(parts.length === Math.ceil(command.replaceAll("\n", "<U+000A>").length / 600) && parts.every((q) => q.length <= 1000), `${parts.length}`); // pi-web's limit
      if (parts.length > 1) parts.forEach((q, i) => assert.ok(q.includes(`\nCommand, part ${i + 1} of ${parts.length}: `), q));
      assert.equal(shown(command).replaceAll("<U+000A>", "\n"), command);
    }
  });

  test("the repository's path stays one line", () => {
    assert.ok(consentQuestions("true", HEAD, "/w/a\u001b\nCommand: b")[0].includes("\nRepository: /w/a Command: b\nCommand: true"));
  });
});

/** The command a set of dialogs shows, put together again: what stands after the `Command` label. */
const shownIn = (questions: string[]): string => questions.map((q) => q.slice(q.indexOf(": ", q.indexOf("\nCommand")) + 2)).join("");
const FINAL_FIRST_LINE =
  "pi does not trust this project. The final check that its commit c9d54b1 names in .pi-sdlc/checks.json would run at the end of the run, with your rights.";

describe("finalConsentQuestions: before the final check of a project that pi does not trust runs", () => {
  const shown = (command: string): string => shownIn(finalConsentQuestions(command, HEAD, "/w/repo"));

  test("AC-3: the first line says the final check runs at the end of the run, then the repository and the command", () => {
    assert.deepEqual(finalConsentQuestions("nix flake check", HEAD, "/w/repo"), [`${FINAL_FIRST_LINE}\nRepository: /w/repo\nCommand: nix flake check`]);
  });

  test("AC-3: the layout is the `suiteCheck` dialog's: three lines, the command in numbered parts", () => {
    const parts = finalConsentQuestions(`x\n${"y".repeat(700)}`, HEAD, "/w/repo");
    assert.equal(parts.length, 2);
    for (const [i, q] of parts.entries()) {
      const lines = q.split("\n");
      assert.equal(lines.length, 3, q);
      assert.ok(lines[0].startsWith(FINAL_FIRST_LINE), lines[0]);
      assert.equal(lines[1], "Repository: /w/repo");
      assert.ok(lines[2].startsWith(`Command, part ${i + 1} of ${parts.length}: `), lines[2].slice(0, 40));
    }
    assert.ok(!finalConsentQuestions("true", HEAD, "/w/repo")[0].includes("part "), "a whole command is not numbered");
  });

  test("AC-3: what cannot be seen stands as its code, as the `suiteCheck` dialogs show it", () => {
    const command = "true #\n\u001b[2Krm\t-rf\r~\u202e\u200b\u00a0\u{e0041}\ud800 n\u0456x";
    assert.equal(shown(command), shownIn(consentQuestions(command, HEAD, "/w/repo")));
    assert.equal(
      shown(command),
      "true #<U+000A><U+001B>[2Krm<U+0009>-rf<U+000D>~<U+202E><U+200B><U+00A0><U+E0041><U+D800> n<U+0456>x",
    );
  });

  test("AC-3: every dialog is at most 1000 characters, also for a 4000-character path and a 3000-character command", () => {
    const repo4000 = (`/w/${"long/".repeat(800)}x`).slice(0, 4000);
    assert.equal(repo4000.length, 4000);
    for (const repo of ["/w/repo", repo4000]) {
      for (const command of ["true", "x".repeat(3000), `${"\n".repeat(2999)}rm -rf ~`]) {
        const parts = finalConsentQuestions(command, HEAD, repo);
        assert.ok(parts.length >= 1 && parts.every((q) => q.length <= 1000), `${repo.length} ${command.length} ${parts.length}`);
        assert.equal(shownIn(parts).replaceAll("<U+000A>", "\n"), command);
      }
    }
  });
});

describe("finalCheckProblem: what the owner reads when the run's final check is not green", () => {
  const OUTPUT_LINE = "The end of its output:\n";
  const tailOf = (text: string): string => text.slice(text.indexOf(OUTPUT_LINE) + OUTPUT_LINE.length);
  const HEAD_LINE = "It is not run at launch, so it may have been red before this run.";

  test("AC-15: why, the command, that the launch does not run it, and the end of the output", () => {
    assert.equal(
      finalCheckProblem("npm test", "exited 1", { stdout: "ok\n", stderr: "" }),
      `the final check did not pass (exited 1): npm test\n${HEAD_LINE}\n${OUTPUT_LINE}ok`,
    );
    assert.ok(finalCheckProblem("npm test", "was ended by a signal", { stdout: "", stderr: "killed\n" }).includes("(was ended by a signal): npm test"));
  });

  test("AC-15: stdout, then stderr, without ANSI sequences or control characters; the lines and their indentation stay", () => {
    const text = finalCheckProblem("npm test", "exited 2", {
      stdout: "\u001b[31mred\u001b[0m\n  \tin\u0007dent\u202e",
      stderr: "\u001b]0;title\u0007second\n",
    });
    assert.ok(text.endsWith(`${OUTPUT_LINE}red\n  \tindent\nsecond`), JSON.stringify(text));
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f\u202e]/.test(text), text);
    const both = finalCheckProblem("npm test", "exited 1", { stdout: "first", stderr: "second" });
    assert.ok(tailOf(both).startsWith("first") && tailOf(both).endsWith("second"), tailOf(both));
  });

  test("AC-15: only the last 4096 UTF-8 bytes, without splitting a character", () => {
    const shown = tailOf(finalCheckProblem("npm test", "exited 1", { stdout: `HEAD${"x".repeat(9000)}\u00e9${"y".repeat(2000)}`, stderr: "" }));
    assert.ok(utf8Bytes(shown) <= 4096, String(utf8Bytes(shown)));
    assert.ok(shown.endsWith(`\u00e9${"y".repeat(2000)}`) && !shown.includes("HEAD"), shown.slice(-24));
    assert.equal(tailOf(finalCheckProblem("npm test", "exited 1", { stdout: "\u00e9".repeat(5000), stderr: "" })), "\u00e9".repeat(2048));
  });

  test("AC-15: nothing printed stands in place of the end of the output", () => {
    for (const output of [{ stdout: "", stderr: "" }, { stdout: "\n\n\u0007 ", stderr: "\n" }]) {
      const text = finalCheckProblem("npm test", "exited 1", output);
      assert.ok(text.endsWith(`${HEAD_LINE}\nIt printed nothing.`), JSON.stringify(text));
      assert.ok(!text.includes("The end of its output:"), text);
    }
  });

  test("AC-15: the command stays one line of at most 300 bytes", () => {
    const command = `a\n\u001b[2J${"b".repeat(9000)}`;
    const first = finalCheckProblem(command, "exited 1", { stdout: "x", stderr: "" }).split("\n")[0] as string;
    assert.ok(!/[\n\u001b]/.test(first) && utf8Bytes(first) < 400, first);
    assert.ok(first.endsWith(shownCommand(command)), first);
  });

  test("a check that could not run has no output part at all", () => {
    assert.equal(
      finalCheckProblem("npm test", "shell: cannot run", null),
      `the final check did not pass (shell: cannot run): npm test\n${HEAD_LINE}`,
    );
  });
});

describe("what the owner reads", () => {
  test("the ready file's content is read back as the same command", () => {
    const command = `sh -c "a && b" # ü`;
    assert.deepEqual(parseChecksFile(checksFileText(command)), { ok: true, suiteCheck: command });
    assert.equal(checksFileText("nix flake check"), '{"version":1,"suiteCheck":"nix flake check"}');
  });

  test("AC-A6: the hint names the path and the content", () => {
    assert.ok(NO_CHECKS_HINT.includes('commit .pi-sdlc/checks.json: {"version":1,"suiteCheck":"<command>"}'), NO_CHECKS_HINT);
  });

  test("before the check: the command, the commit, the limit", () => {
    assert.equal(
      checkingNotice("nix flake check", HEAD, 900_000),
      "Checking the repository first: nix flake check at c9d54b1 (at most 15 min). No model is called before it ends.",
    );
    assert.ok(checkingNotice("x", HEAD, 90_000).includes("(at most 1.5 min)"));
    assert.ok(checkingNotice("x", HEAD, 5_000).includes("(at most 5 s)"));
  });

  test("a command of many lines or of kilobytes stays one short line", () => {
    for (const text of [checkingNotice(`a\n\u001b[2J${"b".repeat(9000)}`, HEAD, 1000), redQuestion(`a\n\u001b[2J${"b".repeat(9000)}`, HEAD, "exited 1"), runningTitle("b".repeat(9000), true)]) {
      assert.ok(!/[\n\u001b]/.test(text) && text.length < 1000, `${text.length}`); // pi-web refuses a dialog text over 1000 characters
    }
  });

  test("while it runs: the time, and how to stop it where Esc does", () => {
    assert.equal(runningStatus(HEAD, 65_900, 900_000), "sdlc-hybrid: checking c9d54b1, 1:05 of at most 15 min");
    assert.equal(runningStatus(HEAD, 3_600_000, 7_200_000), "sdlc-hybrid: checking c9d54b1, 60:00 of at most 120 min");
    assert.equal(runningTitle("npm test", true), "The repository's check is running: npm test. Esc stops it.");
    assert.equal(runningTitle("npm test", false), "The repository's check is running: npm test.");
  });

  test("red: the command, the commit, why, and the last 1 KiB of the output", () => {
    const text = redNotice("npm test", HEAD, "exited 1", `${"x".repeat(5000)}\nleaks: spec.md:93`);
    assert.ok(text.startsWith("The repository's check is red at c9d54b1 (exited 1): npm test\n"), text);
    assert.ok(text.endsWith("x\nleaks: spec.md:93"));
    assert.ok(text.length < 1300);
    assert.ok(redNotice("npm test", HEAD, "exited 1", "").endsWith("It printed nothing."));
  });

  test("a run without its suite check says so", () => {
    assert.equal(suiteWarning(undefined), null);
    assert.equal(suiteWarning({ command: "npm test", head: HEAD, verdict: "green" }), null);
    assert.equal(
      suiteWarning({ command: "npm\ntest", head: HEAD, verdict: "red", output: "/l/suite.txt" }),
      "The repository's check was red at launch and was not used in this run: npm test",
    );
  });

  test("AC-A11: a check that was red only after the plan: the ready file, unless it is no line to copy", () => {
    assert.equal(
      lateRedHint('sh -c "x"'),
      'To run this check before anything is paid, commit .pi-sdlc/checks.json: {"version":1,"suiteCheck":"sh -c \\"x\\""} (look at the command first: a model wrote it)',
    );
    assert.equal(lateRedHint("x".repeat(3000)), null);
  });

  test("an output's control characters do not reach the terminal; its lines and indentation stay", () => {
    assert.equal(plainOutput("\u001b[31mred\u001b[0m\r\n  \tin\u0007dent\u202e\n\u001b]0;title\u0007end\n\n"), "red\n  \tindent\nend");
  });
});

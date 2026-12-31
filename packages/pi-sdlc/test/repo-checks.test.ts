// `.pi-sdlc/checks.json` (0.6, part A): the strict parser, and what the owner reads about the check at launch.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NO_CHECKS_HINT, checkingNotice, checksFileText, consentQuestions, lateRedHint, parseChecksFile, plainOutput, redNotice, redQuestion, runningStatus, runningTitle, suiteWarning } from "../src/core/repo-checks.ts";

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

  test("a key is shown on one line, cut", () => {
    const [e] = failure({ version: 1, suiteCheck: "true", [`a\n\u001b[31m${"k".repeat(500)}`]: 1 });
    assert.ok(!/[\n\u001b]/.test(e) && e.length < 200, e);
  });
});

const README = join(import.meta.dirname, "..", "..", "..", "README.md"); // not beside the package in its own nix build
test("the file the README shows is one the parser accepts", { skip: !existsSync(README) }, () => {
  const section = readFileSync(README, "utf8").split("### The repository's own check")[1] ?? "";
  assert.deepEqual(parseChecksFile(/```json\n(.*?)```/s.exec(section)?.[1] ?? ""), { ok: true, suiteCheck: "nix flake check" });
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

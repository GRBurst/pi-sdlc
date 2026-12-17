// The hermetic git of the tests (test/support/git.ts, M1.14 review F2): a test that runs real git must not see the
// caller's GIT_* variables or configuration, nor run its hooks, whoever started the test run.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv, gitSandbox } from "./support/git.ts";

const HOSTILE: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  XDG_CONFIG_HOME: "/nonexistent/xdg",
  GIT_DIR: "/nonexistent/.git",
  GIT_WORK_TREE: "/nonexistent",
  GIT_INDEX_FILE: "/nonexistent/index",
  GIT_OBJECT_DIRECTORY: "/nonexistent/objects",
  GIT_CONFIG_GLOBAL: "/nonexistent/gitconfig",
  GIT_AUTHOR_NAME: "evil",
  GIT_EXEC_PATH: "/nonexistent",
};

describe("gitEnv", () => {
  test("drops every GIT_* variable and XDG_CONFIG_HOME of the base and keeps the rest", () => {
    const env = gitEnv({ ...HOSTILE, EDITOR: "vi" }, "/h", "/c");
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_EXEC_PATH", "XDG_CONFIG_HOME"]) {
      assert.equal(env[k], undefined, k);
    }
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.EDITOR, "vi");
  });

  test("no global or system configuration, no hooks, no signing, a fixed author, a ceiling, the given home", () => {
    const env = gitEnv(HOSTILE, "/h", "/c");
    assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_AUTHOR_NAME, "t");
    assert.equal(env.GIT_CEILING_DIRECTORIES, "/c");
    assert.equal(env.HOME, "/h");
    const pairs = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
    assert.deepEqual(pairs, { "core.hooksPath": "/dev/null", "commit.gpgsign": "false" });
  });
});

describe("a real git under gitEnv", () => {
  test("works with a hostile base: the repository is made where it is asked for, and the user's configuration is not read", () => {
    const base = mkdtempSync(join(tmpdir(), "sdlc-git-support-"));
    try {
      const home = join(base, "home");
      const work = join(base, "work");
      mkdirSync(home);
      mkdirSync(work);
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = evil\n[alias]\n\tst = status\n");
      const env = gitEnv({ ...HOSTILE, GIT_CONFIG_GLOBAL: join(home, ".gitconfig") }, home, base);
      const git = (...args: string[]) => spawnSync("git", args, { cwd: work, encoding: "utf8", env });
      const init = git("init", "-q", "-b", "main");
      assert.equal(init.status, 0, init.stderr);
      assert.equal(existsSync(join(work, ".git")), true);
      assert.equal(existsSync("/nonexistent"), false);
      assert.notEqual(git("st").status, 0, "the global alias is not there");
      assert.equal(git("config", "--get", "user.name").stdout, "");
      const commit = git("commit", "-q", "--allow-empty", "-m", "x");
      assert.equal(commit.status, 0, commit.stderr);
      assert.equal(git("log", "-1", "--format=%an <%ae>").stdout, "t <t@t>\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("gitSandbox", () => {
  test("the environment of the test run is scrubbed: a GIT_DIR in it neither redirects git nor reaches a shell command", () => {
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = "/nonexistent/.git";
    process.env.GIT_WORK_TREE = "/nonexistent";
    const box = gitSandbox("sdlc-git-sandbox-");
    try {
      const git = box.git();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "x");
      assert.equal(existsSync(join(box.dir, ".git")), true);
      const seen = box.sh("echo \"[$GIT_DIR][$GIT_WORK_TREE]\"");
      assert.equal(seen.stdout, "[][]\n");
      assert.equal(box.sh("git rev-parse --show-toplevel").stdout.trim(), box.dir);
    } finally {
      box.remove();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("git() fails the test on a non-zero exit, naming the command and git's message", () => {
    const box = gitSandbox("sdlc-git-sandbox-");
    try {
      assert.throws(() => box.git()("rev-parse", "HEAD"), /git rev-parse HEAD: exit 128/);
    } finally {
      box.remove();
    }
  });

  test("the sandbox's directory and home are removed, and hooks do not run", () => {
    const box = gitSandbox("sdlc-git-sandbox-");
    const { dir } = box;
    try {
      const git = box.git();
      git("init", "-q", "-b", "main");
      mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
      writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      git("commit", "-q", "--allow-empty", "-m", "x");
    } finally {
      box.remove();
    }
    assert.equal(existsSync(dir), false);
  });
});

describe("every real-git spawn goes through gitSandbox (M1 cleanup E)", () => {
  test("no test file but this one (which tests gitEnv itself, with a hostile base), support/git.ts and support/fifo.ts (mkfifo only) imports node:child_process", () => {
    const dir = import.meta.dirname;
    const tests = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    const support = readdirSync(join(dir, "support")).filter((f) => f.endsWith(".ts")).map((f) => `support/${f}`);
    assert.ok(tests.length > 10 && support.includes("support/git.ts"), "the scan sees the test files");
    const spawners = [...tests, ...support].filter((f) => /node:child_process|\bchild_process\b/.test(readFileSync(join(dir, f), "utf8")));
    assert.deepEqual(spawners.sort(), ["git-support.test.ts", "support/fifo.ts", "support/git.ts"]);
  });
});

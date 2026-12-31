// Launch prechecks P0–P14 and the launch call (spec §7, D7, D20, G1/G2). Pure: the facts are plain data
// (gathered by host code in M2.7). Property tests run over a seeded PRNG: deterministic, no Math.random.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONTEXT_MAX_BYTES,
  GIT_ERROR_MAX_BYTES,
  TASK_MAX_CHARS,
  taskError,
  evaluatePrechecks,
  formatPrecheckFailure,
  LOCAL_HEALTH_TIMEOUT_MS,
} from "../src/core/precheck.ts";
import type { PrecheckFacts, PrecheckError } from "../src/core/precheck.ts";
import {
  LAUNCH_INSTRUCTION,
  LAUNCH_NAME,
  LAUNCH_SCRIPT,
  START_NOTICE,
  buildLaunchCall,
  buildLaunchEntry,
  buildLaunchMessage,
  formatLaunchLine,
  sameCall,
} from "../src/core/launch.ts";
import type { LaunchCall, LaunchParams } from "../src/core/launch.ts";
import { parseCommandArgs } from "../src/core/launch-args.ts";
import { featureBranch, featureBranchRef, partialBranchName, partialBranchRef, slugify } from "../src/core/plan.ts";
import type { StartContextItem, Tier } from "../src/core/types.ts";
import { jsonValue } from "./support/pew-validation.ts";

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

/** Facts under which every check passes. */
function good(): PrecheckFacts {
  return {
    pewLoaded: true,
    idle: true,
    config: { ok: true },
    args: { ok: true, context: [], task: "add a feature" },
    cwd: "/work/repo",
    home: "/home/u",
    gitDotDirs: ["/home/u/.git-dot"],
    gitEnvSet: false,
    git: {
      toplevel: "/work/repo",
      commonDir: "/work/repo/.git",
      hasHead: true,
      head: "0123456789abcdef0123456789abcdef01234567",
      porcelain: "",
    },
    branch: { ref: "refs/heads/feature/add-a-feature", exists: false },
    partial: { ref: "refs/heads/feature/add-a-feature-partial", exists: false },
    localHealth: { url: "http://h:1/health", status: 200 },
    identityOk: true,
    readToolsActive: true,
    contextFiles: [],
    gitVersion: { printed: "git version 2.41.0\n" },
    checks: null,
  };
}
const file = (arg: string, over: Partial<PrecheckFacts["contextFiles"][number]> = {}): PrecheckFacts["contextFiles"][number] => ({
  arg,
  exists: true,
  regular: true,
  readable: true,
  bytes: 100,
  ...over,
});
const branchWith = (over: Partial<NonNullable<PrecheckFacts["branch"]>>): PrecheckFacts["branch"] => ({ ...good().branch!, ...over });
const partialWith = (over: Partial<NonNullable<PrecheckFacts["partial"]>>): PrecheckFacts["partial"] => ({ ...good().partial!, ...over });
const gitWith = (over: Partial<NonNullable<PrecheckFacts["git"]>>): PrecheckFacts["git"] => ({ ...good().git!, ...over });
const checks = (f: PrecheckFacts): string[] => evaluatePrechecks(f).errors.map((e) => e.check);
const errs = (f: PrecheckFacts): PrecheckError[] => evaluatePrechecks(f).errors;

describe("evaluatePrechecks: the good case", () => {
  test("all facts good: ok, no errors", () => {
    assert.deepEqual(evaluatePrechecks(good()), { ok: true, errors: [] });
  });
  test("a good run with context, a tier and a skipped server probe", () => {
    const f = good();
    f.args = { ok: true, tier: "low", context: ["a.md", "b.md"], task: "t" };
    f.contextFiles = [file("a.md"), file("b.md")];
    f.localHealth = null;
    assert.equal(evaluatePrechecks(f).ok, true);
  });
  test("the facts are not mutated", () => {
    const f = good();
    f.contextFiles = [file("a.md", { exists: false })];
    const before = JSON.stringify(f);
    evaluatePrechecks(f);
    assert.equal(JSON.stringify(f), before);
  });
});

describe("evaluatePrechecks: each fact alone yields exactly its error", () => {
  const alone: [string, (f: PrecheckFacts) => void, RegExp][] = [
    ["P0", (f) => void (f.pewLoaded = false), /workflow/],
    ["P1", (f) => void (f.idle = false), /idle/],
    ["P2", (f) => void (f.config = { ok: false, errors: ["missing: /a/config.json"] }), /missing: \/a\/config\.json/],
    ["P3", (f) => void (f.args = { ok: true, context: [], task: "" }), /empty/],
    ["P4", (f) => void (f.git = null), /git/],
    ["P5", (f) => void ((f.cwd = "/home/u"), (f.git = gitWith({ toplevel: "/home/u", commonDir: "/home/u/.git" }))), /HOME/],
    ["P6", (f) => void (f.git = gitWith({ hasHead: false })), /commit|HEAD/],
    ["P7", (f) => void (f.git = gitWith({ porcelain: " M a.ts\n" })), /clean|uncommitted|changes/],
    ["P8", (f) => void (f.branch = branchWith({ exists: true })), /refs\/heads\/feature\/add-a-feature/],
    ["P9", (f) => void (f.localHealth = { url: "http://h:1/health", status: 503 }), /503/],
    ["P10", (f) => void (f.identityOk = false), /GIT_COMMITTER_IDENT|identity/],
    ["P11", (f) => void (f.readToolsActive = false), /grep.*find.*ls/],
    ["P12", (f) => void (f.contextFiles = [file("n.md", { exists: false })]), /n\.md/],
    ["P13", (f) => void (f.gitVersion = { printed: "git version 2.40.1\n" }), /2\.40\.1/],
    ["P14", (f) => void (f.checks = { ok: false, errors: [".pi-sdlc/checks.json: version: must be 1"] }), /checks\.json: version: must be 1/],
  ];
  for (const [id, mutate, re] of alone) {
    test(`${id}`, () => {
      const f = good();
      mutate(f);
      const e = errs(f);
      assert.deepEqual(e.map((x) => x.check), [id]);
      assert.match(e[0].message, re);
      assert.equal(evaluatePrechecks(f).ok, false);
    });
  }
  test("each failing fact is undone by restoring it: the verdict is a function of the facts", () => {
    for (const [id, mutate] of alone) {
      const f = good();
      mutate(f);
      assert.equal(evaluatePrechecks(f).ok, false, id);
      assert.deepEqual(evaluatePrechecks(good()), { ok: true, errors: [] }, id);
    }
  });
});

describe("P14: the repository's checks file", () => {
  test("a valid file and no file pass; each error of a broken one is named, last", () => {
    for (const checksFile of [null, { ok: true, suiteCheck: "npm test" }] as const) assert.deepEqual(checks({ ...good(), checks: checksFile }), []);
    assert.deepEqual(errs({ ...good(), gitVersion: { printed: "git version 2.40.1\n" }, checks: { ok: false, errors: ["a", "b"] } }).slice(1), [
      { check: "P14", message: "a" }, { check: "P14", message: "b" },
    ]);
  });
});

describe("P13: git 2.41 or newer, for slices built in parallel", () => {
  const withVersion = (gitVersion: PrecheckFacts["gitVersion"]): PrecheckFacts => ({ ...good(), gitVersion });
  const printed = (text: string): PrecheckFacts => withVersion({ printed: `${text}\n` });

  test("2.41 and newer pass, whatever follows the numbers", () => {
    for (const v of ["2.41.0", "2.41.0.rc1", "2.41.0.windows.1", "2.56.1", "2.100.0", "3.0.0", "10.1"]) {
      assert.deepEqual(checks(printed(`git version ${v}`)), [], v);
    }
  });
  test("an older git fails: the found version, the needed one and the way on without an update", () => {
    for (const v of ["2.39.3 (Apple Git-146)", "2.40.9", "2.9.5", "1.99.0"]) {
      const [e, ...more] = errs(printed(`git version ${v}`));
      assert.deepEqual([e?.check, more.length], ["P13", 0], v);
      assert.ok(e.message.includes(`git version ${v}`), e.message);
      assert.match(e.message, /2\.41 or newer/);
      assert.match(e.message, /slices\.maxParallel = 1/);
    }
  });
  test("the found version is quoted on one line and capped", () => {
    const [e] = errs(printed(`git version 2.30.0\nhint: ${"x".repeat(5000)}`));
    assert.match(e.message, /git version 2\.30\.0 hint: x/);
    assert.ok(!e.message.includes("\n") && Buffer.byteLength(e.message) < GIT_ERROR_MAX_BYTES + 300, String(e.message.length));
  });
  test("a version that cannot be read fails and quotes what git said, one line and capped", () => {
    for (const said of ["", "hub version 2.14", "git version x.y", "git version 3", "warning: x\ngit version 2.45.0"]) {
      const [e, ...more] = errs(withVersion({ printed: said }));
      assert.deepEqual([e?.check, more.length], ["P13", 0], said);
      assert.match(e.message, /cannot read git's version/);
      assert.ok(e.message.includes(said.replace("\n", " ")), e.message);
      assert.match(e.message, /slices\.maxParallel = 1/);
    }
    const [long] = errs(withVersion({ printed: "x".repeat(5000) }));
    assert.ok(Buffer.byteLength(long.message) < GIT_ERROR_MAX_BYTES + 300, String(long.message.length));
  });
  test("a failing `git --version` fails, naming how it failed", () => {
    const [e] = errs(withVersion({ printed: "git version 2.56.1\n", error: "git --version exited 127: not found" }));
    assert.equal(e?.check, "P13");
    assert.match(e.message, /exited 127: not found/);
  });
  test("not asked (null): nothing is checked", () => {
    assert.deepEqual(checks(withVersion(null)), []);
  });
  test("it needs no repository: reported with P4", () => {
    assert.deepEqual(checks({ ...printed("git version 2.30.0"), git: null }), ["P4", "P13"]);
  });
});

describe("P3: the task", () => {
  const withArgs = (args: PrecheckFacts["args"]): PrecheckFacts => ({ ...good(), args });
  test("blank-only task", () => {
    assert.deepEqual(checks(withArgs({ ok: true, context: [], task: " \n\t " })), ["P3"]);
  });
  test("exactly 4000 characters passes, 4001 fails", () => {
    assert.equal(TASK_MAX_CHARS, 4000);
    assert.equal(evaluatePrechecks(withArgs({ ok: true, context: [], task: "x".repeat(4000) })).ok, true);
    const e = errs(withArgs({ ok: true, context: [], task: "x".repeat(4001) }));
    assert.deepEqual(e.map((x) => x.check), ["P3"]);
    assert.match(e[0].message, /4001/);
    assert.match(e[0].message, /4000/);
  });
  test("an argument error: P3 names it", () => {
    const e = errs(withArgs({ ok: false, errors: ["unknown flag --bogus"] }));
    assert.deepEqual(e.map((x) => x.check), ["P3"]);
    assert.match(e[0].message, /unknown flag --bogus/);
  });
  test("every argument error is its own P3 error", () => {
    const e = errs(withArgs({ ok: false, errors: ["unknown flag --a", "--tier high: nope", "--context needs a path"] }));
    assert.deepEqual(e.map((x) => x.check), ["P3", "P3", "P3"]);
  });
  test("the parser's own errors flow through: unknown tier, unknown flag, --context without a path, --with-chat", () => {
    for (const text of ["--tier high t", "--bogus t", "--context", "--with-chat t", "--tier"]) {
      const f = withArgs(parseCommandArgs(text));
      assert.ok(checks(f).length >= 1 && checks(f).every((c) => c === "P3"), text);
    }
  });
  test("an empty command line is P3 (the parser accepts it, the check rejects it)", () => {
    assert.deepEqual(checks(withArgs(parseCommandArgs(""))), ["P3"]);
    assert.deepEqual(checks(withArgs(parseCommandArgs("--tier low"))), ["P3"]);
  });
  test("a parsed good command line passes", () => {
    assert.equal(evaluatePrechecks(withArgs(parseCommandArgs("--tier critical do it"))).ok, true);
  });
});

describe("P4: git repo at its root", () => {
  test("no repository: names git-dot as unsupported", () => {
    const f = good();
    f.git = null;
    assert.match(errs(f)[0].message, /git-dot/);
  });
  test("no repository: the checks that need one are skipped (only P4)", () => {
    const f = good();
    f.git = null;
    assert.deepEqual(checks(f), ["P4"]);
  });
  test("cwd below the toplevel", () => {
    const f = good();
    f.cwd = "/work/repo/sub";
    const e = errs(f);
    assert.deepEqual(e.map((x) => x.check), ["P4"]);
    assert.match(e[0].message, /\/work\/repo\/sub/);
    assert.match(e[0].message, /\/work\/repo/);
  });
  test("cwd above or beside the toplevel", () => {
    for (const cwd of ["/work", "/work/other", "/"]) {
      const f = good();
      f.cwd = cwd;
      assert.deepEqual(checks(f), ["P4"], cwd);
    }
  });
  test("trailing slashes do not matter", () => {
    const f = good();
    f.cwd = "/work/repo/";
    assert.equal(evaluatePrechecks(f).ok, true);
    const g = good();
    g.git = gitWith({ toplevel: "/work/repo/" });
    assert.equal(evaluatePrechecks(g).ok, true);
  });
  test("a prefix is not the same directory", () => {
    const f = good();
    f.cwd = "/work/repo2";
    assert.deepEqual(checks(f), ["P4"]);
  });
});

describe("P5: not git-dot", () => {
  test("toplevel = $HOME", () => {
    const f = good();
    f.cwd = "/home/u";
    f.git = gitWith({ toplevel: "/home/u", commonDir: "/home/u/.git" });
    assert.deepEqual(checks(f), ["P5"]);
  });
  test("git-dot shape: toplevel = $HOME, pi started below it: P4 and P5", () => {
    const f = good();
    f.cwd = "/home/u/projects/x";
    f.git = gitWith({ toplevel: "/home/u", commonDir: "/home/u/.git" });
    assert.deepEqual(checks(f), ["P4", "P5"]);
  });
  test("cwd = $HOME but the toplevel elsewhere: P4 only", () => {
    const f = good();
    f.cwd = "/home/u";
    assert.deepEqual(checks(f), ["P4"]);
  });
  test("toplevel = $HOME with a trailing slash", () => {
    const f = good();
    f.home = "/home/u/";
    f.cwd = "/home/u";
    f.git = gitWith({ toplevel: "/home/u", commonDir: "/elsewhere/.git" });
    assert.deepEqual(checks(f), ["P5"]);
  });
  test("common dir in gitDotDirs", () => {
    const f = good();
    f.git = gitWith({ commonDir: "/home/u/.git-dot" });
    const e = errs(f);
    assert.deepEqual(e.map((x) => x.check), ["P5"]);
    assert.match(e[0].message, /\/home\/u\.git-dot|\/home\/u\/\.git-dot/);
  });
  test("common dir equal to a later gitDotDirs entry", () => {
    const f = good();
    f.gitDotDirs = ["/x", "/y", "/work/repo/.git"];
    assert.deepEqual(checks(f), ["P5"]);
  });
  test("a common dir that merely starts like an entry passes", () => {
    const f = good();
    f.git = gitWith({ commonDir: "/home/u/.git-dot2" });
    assert.equal(evaluatePrechecks(f).ok, true);
  });
  test("empty gitDotDirs: no rule", () => {
    const f = good();
    f.gitDotDirs = [];
    assert.equal(evaluatePrechecks(f).ok, true);
  });
  test("GIT_DIR or GIT_WORK_TREE set", () => {
    const f = good();
    f.gitEnvSet = true;
    const e = errs(f);
    assert.deepEqual(e.map((x) => x.check), ["P5"]);
    assert.match(e[0].message, /GIT_DIR/);
    assert.match(e[0].message, /GIT_WORK_TREE/);
  });
  test("the environment rule holds without a repository too (P4 and P5)", () => {
    const f = good();
    f.git = null;
    f.gitEnvSet = true;
    assert.deepEqual(checks(f), ["P4", "P5"]);
  });
  test("all three rules at once: three P5 errors", () => {
    const f = good();
    f.cwd = "/home/u";
    f.git = gitWith({ toplevel: "/home/u", commonDir: "/home/u/.git-dot" });
    f.gitEnvSet = true;
    assert.deepEqual(checks(f), ["P5", "P5", "P5"]);
  });
});

describe("P6, P7, P8: history, clean, branch free", () => {
  test("P6: no HEAD", () => {
    assert.deepEqual(checks({ ...good(), git: gitWith({ hasHead: false }) }), ["P6"]);
  });
  test("P7: any porcelain output, also untracked (`??`)", () => {
    for (const p of ["?? new.ts\n", " M a\n", "A  b\n", "x"]) {
      assert.deepEqual(checks({ ...good(), git: gitWith({ porcelain: p }) }), ["P7"], p);
    }
  });
  test("P7: whitespace-only output is still non-empty (pew's own test)", () => {
    assert.deepEqual(checks({ ...good(), git: gitWith({ porcelain: "\n" }) }), ["P7"]);
  });
  test("P8: names the ref", () => {
    const e = errs({ ...good(), branch: branchWith({ exists: true, ref: "refs/heads/x/y" }) });
    assert.deepEqual(e.map((x) => x.check), ["P8"]);
    assert.match(e[0].message, /refs\/heads\/x\/y/);
  });
  test("P6 and P7 and P8 together", () => {
    assert.deepEqual(checks({ ...good(), git: gitWith({ hasHead: false, porcelain: "?? a" }), branch: branchWith({ exists: true }) }), ["P6", "P7", "P8"]);
  });
});

describe("P8: the partial branch is there (follow-ups 0.5, A9, A14)", () => {
  const ref = "refs/heads/feature/add-a-feature-partial";
  const there = errs({ ...good(), partial: partialWith({ exists: true }) });

  // exact: the owner acts on every sentence of it, and each one must hold for every run the branch can be from (review A14, finding 1)
  test("it refuses the launch while it is there: whose the branch can be, which runs go on, and what to do with the branch of one that cannot", () => {
    assert.deepEqual(there.map((x) => x.check), ["P8"]);
    const name = "feature/add-a-feature-partial";
    assert.equal(there[0].message,
      `the partial branch refs/heads/${name} already exists. A run of this task, or of one that begins the same, keeps its accepted slices there ` +
      `(a task ending in "partial" has its feature branch there). See git log ${name}. Let a working run end; resume an interrupted one, ` +
      `or any /workflow offers to resume. A stopped or ended run cannot be resumed: rename its branch (git branch -m ${name} <new-name>) ` +
      `or delete it (git branch -d ${name} refuses unmerged work; -D drops it too)`);
  });

  test("it stays short, and no forced delete is a command of its own to copy", () => {
    const prose = there[0].message.replace(/\(git branch -m [^)]*\)|git log \S+|git branch -d \S+|refs\/\S+/g, "");
    assert.ok(prose.split(/\s+/).filter((w) => w !== "").length <= 70, prose);
    assert.doesNotMatch(there[0].message, /git branch -D|--force|reset/);
  });

  test("a feature branch whose name ends as a partial branch's may be the one of another task's run", () => {
    const e = errs({ ...good(), branch: branchWith({ exists: true, ref: "refs/heads/sdlc/add-a-flag-partial" }) });
    assert.deepEqual(e.map((x) => x.message), [
      "the feature branch refs/heads/sdlc/add-a-flag-partial already exists: a run of a task named add-a-flag keeps its accepted slices on a branch of this name. Look at it (git log sdlc/add-a-flag-partial) before you rename or delete it",
    ]);
    assert.deepEqual(errs({ ...good(), branch: branchWith({ exists: true, ref: "refs/heads/sdlc/add-a-flag" }) }).map((x) => x.message), ["the feature branch refs/heads/sdlc/add-a-flag already exists"]);
  });

  test("an unknown answer fails closed and names git's text", () => {
    const e = errs({ ...good(), partial: partialWith({ error: "git show-ref exited 128: fatal: bad packed-refs" }) });
    assert.deepEqual(e.map((x) => x.check), ["P8"]);
    assert.ok(e[0].message.startsWith(`cannot check the partial branch ${ref} (`), e[0].message);
    assert.match(e[0].message, /exited 128: fatal: bad packed-refs/);
  });

  test("both branches there: both are told; none computed or no repository: skipped", () => {
    const both = errs({ ...good(), branch: branchWith({ exists: true }), partial: partialWith({ exists: true }) });
    assert.deepEqual(both.map((x) => x.check), ["P8", "P8"]);
    assert.match(both[0].message, /^the feature branch /);
    assert.match(both[1].message, /^the partial branch /);
    assert.deepEqual(checks({ ...good(), partial: null }), []);
    assert.deepEqual(checks({ ...good(), git: null, partial: partialWith({ exists: true }) }), ["P4"]);
  });

  test("the single source: the ref is the machine's partial branch name under the configured prefix", () => {
    assert.equal(partialBranchName("sdlc/", "fix-the-bug"), "sdlc/fix-the-bug-partial");
    assert.equal(partialBranchRef("sdlc/", "fix-the-bug"), "refs/heads/sdlc/fix-the-bug-partial");
  });
});

describe("P8: the branch fact", () => {
  test("branch null (config or args invalid: no ref could be computed): P8 is skipped", () => {
    const f = { ...good(), branch: null };
    assert.deepEqual(checks(f), []);
    assert.deepEqual(checks({ ...f, config: { ok: false, errors: ["x"] } }), ["P2"]);
  });
  test("a free branch passes, also inside a repo with other failures", () => {
    assert.deepEqual(checks({ ...good(), git: gitWith({ hasHead: false }) }), ["P6"]);
  });
  test("without a repository a branch fact is ignored", () => {
    assert.deepEqual(checks({ ...good(), git: null, branch: branchWith({ exists: true }) }), ["P4"]);
  });
  test("the single source: P8's ref is the call's slug under the configured prefix", () => {
    const prefix = "sdlc/";
    const c = buildLaunchCall({ task: "Fix the Bug, now!", seed: "00000000", nonce: "n", startContext: [] });
    assert.equal(c.args.slug, "fix-the-bug-now");
    assert.equal(featureBranch(prefix, c.args.slug), "sdlc/fix-the-bug-now");
    assert.equal(featureBranchRef(prefix, c.args.slug), "refs/heads/sdlc/fix-the-bug-now");
    const e = errs({ ...good(), branch: { ref: featureBranchRef(prefix, c.args.slug), exists: true } });
    assert.deepEqual(e.map((x) => x.check), ["P8"]);
    assert.match(e[0].message, /refs\/heads\/sdlc\/fix-the-bug-now/);
  });
});

describe("M2.7 review: an unknown git answer fails closed and names git's text (H1, L5)", () => {
  const NOISY = `fatal: bad object\nsecond line\r\n\u2028${"z".repeat(2000)}`;
  const oneLineCapped = (m: string): void => {
    assert.ok(!/[\n\r\u2028\u2029]/.test(m), m);
    assert.ok(Buffer.byteLength(m) <= GIT_ERROR_MAX_BYTES + 200, `${Buffer.byteLength(m)} B`);
  };
  test("P8: a branch fact with an error (exit neither 0 nor 1) → P8 'cannot check', naming the ref and the error", () => {
    const e = errs({ ...good(), branch: branchWith({ exists: false, error: "git show-ref exited 128: fatal: bad packed-refs" }) });
    assert.deepEqual(e.map((x) => x.check), ["P8"]);
    assert.match(e[0].message, /cannot check the feature branch refs\/heads\/feature\/add-a-feature/);
    assert.match(e[0].message, /exited 128: fatal: bad packed-refs/);
  });
  test("P8: an error is one line and capped", () => {
    const e = errs({ ...good(), branch: branchWith({ exists: false, error: NOISY }) });
    assert.deepEqual(e.map((x) => x.check), ["P8"]);
    oneLineCapped(e[0].message);
    assert.match(e[0].message, /fatal: bad object second line z+…/);
  });
  test("P6: a HEAD error → P6 'cannot verify HEAD' with the error, one line, capped", () => {
    const e = errs({ ...good(), git: gitWith({ hasHead: false, headError: "git rev-parse exited 128: fatal: x" }) });
    assert.deepEqual(e.map((x) => x.check), ["P6"]);
    assert.match(e[0].message, /cannot verify HEAD \(git rev-parse exited 128: fatal: x\)/);
    oneLineCapped(errs({ ...good(), git: gitWith({ hasHead: false, headError: NOISY }) })[0].message);
  });
  test("P7: a status error fails P7 also with an empty porcelain; the message names the error, one line, capped", () => {
    const e = errs({ ...good(), git: gitWith({ porcelain: "", statusError: "git status exited 128: fatal: bad index" }) });
    assert.deepEqual(e.map((x) => x.check), ["P7"]);
    assert.match(e[0].message, /fatal: bad index/);
    oneLineCapped(errs({ ...good(), git: gitWith({ statusError: NOISY }) })[0].message);
  });
  test("formatPrecheckFailure keeps one line per error with noisy git text", () => {
    const f = { ...good(), git: gitWith({ hasHead: false, headError: NOISY, statusError: NOISY }), branch: branchWith({ error: NOISY }) };
    const text = formatPrecheckFailure(errs(f));
    assert.equal(text.split("\n").length, 4, text);
  });
});

describe("P3's task rule is one function (L3)", () => {
  test("taskError: empty after trimming, too long, else null; evaluatePrechecks reports exactly it", () => {
    assert.equal(taskError("fix it"), null);
    assert.equal(taskError("x".repeat(TASK_MAX_CHARS)), null);
    for (const t of ["", "   ", "\n\t", "x".repeat(TASK_MAX_CHARS + 1)]) {
      const why = taskError(t);
      assert.ok(why !== null, JSON.stringify(t));
      assert.deepEqual(errs({ ...good(), args: { ok: true, context: [], task: t } }), [{ check: "P3", message: why }]);
    }
  });
});

describe("P9: local server", () => {
  test("the probe timeout is one constant, named in the message", () => {
    assert.equal(LOCAL_HEALTH_TIMEOUT_MS, 3000);
    const e = errs({ ...good(), localHealth: { url: "http://h:1/health", status: null } });
    assert.match(e[0].message, /no answer within 3 s/);
    assert.match(e[0].message, /expected 200 within 3 s/);
  });
  test("skipped (null) when localHealthUrl is null", () => {
    assert.equal(evaluatePrechecks({ ...good(), localHealth: null }).ok, true);
  });
  test("200 passes", () => {
    assert.equal(evaluatePrechecks({ ...good(), localHealth: { url: "u", status: 200 } }).ok, true);
  });
  test("any other status fails, naming the url and the status", () => {
    for (const status of [201, 204, 301, 404, 500, 503]) {
      const e = errs({ ...good(), localHealth: { url: "http://h:9/health", status } });
      assert.deepEqual(e.map((x) => x.check), ["P9"], String(status));
      assert.match(e[0].message, /http:\/\/h:9\/health/);
      assert.match(e[0].message, new RegExp(String(status)));
    }
  });
  test("no answer (null status: refused, DNS, 3 s timeout) fails", () => {
    const e = errs({ ...good(), localHealth: { url: "http://h:9/health", status: null } });
    assert.deepEqual(e.map((x) => x.check), ["P9"]);
    assert.match(e[0].message, /3 s|no answer/);
  });
});

describe("P10, P11: identity and read tools", () => {
  test("P10", () => {
    assert.deepEqual(checks({ ...good(), identityOk: false }), ["P10"]);
  });
  test("P10 does not need a repository", () => {
    assert.deepEqual(checks({ ...good(), git: null, identityOk: false }), ["P4", "P10"]);
  });
  test("P11 names the three tools", () => {
    const e = errs({ ...good(), readToolsActive: false });
    assert.deepEqual(e.map((x) => x.check), ["P11"]);
    for (const t of ["grep", "find", "ls"]) assert.match(e[0].message, new RegExp(t));
  });
});

describe("P12: starting context", () => {
  const withFiles = (...fs: PrecheckFacts["contextFiles"]): PrecheckFacts => ({ ...good(), contextFiles: fs });
  test("a regular readable file passes", () => {
    assert.equal(evaluatePrechecks(withFiles(file("a.md"))).ok, true);
  });
  test("missing", () => {
    const e = errs(withFiles(file("gone.md", { exists: false, regular: false, readable: false, bytes: 0 })));
    assert.deepEqual(e.map((x) => x.check), ["P12"]);
    assert.match(e[0].message, /gone\.md/);
    assert.match(e[0].message, /not found|missing|does not exist/);
  });
  test("a stat error other than not found names its cause (M2.3a review F4), once per file", () => {
    const gone = (arg: string, error: string) => file(arg, { exists: false, regular: false, readable: false, bytes: 0, error });
    const e = errs(withFiles(gone("a.md", "EACCES"), gone("b.md", "EPERM"), gone("c.md", "ELOOP"), gone("d.md", "ENAMETOOLONG")));
    assert.deepEqual(e.map((x) => x.check), ["P12", "P12", "P12", "P12"]);
    assert.match(e[0].message, /^context file a\.md is not accessible \(access denied, EACCES\)$/);
    assert.match(e[1].message, /^context file b\.md is not accessible \(access denied, EPERM\)$/);
    assert.match(e[2].message, /^context file c\.md cannot be resolved \(a symbolic link loop, ELOOP\)$/);
    assert.match(e[3].message, /^context file d\.md cannot be checked \(ENAMETOOLONG\)$/);
  });
  test("not a regular file (a directory, a fifo, a device)", () => {
    const e = errs(withFiles(file("dir", { regular: false, readable: true, bytes: 0 })));
    assert.deepEqual(e.map((x) => x.check), ["P12"]);
    assert.match(e[0].message, /regular file/);
  });
  test("unreadable", () => {
    const e = errs(withFiles(file("secret", { readable: false })));
    assert.deepEqual(e.map((x) => x.check), ["P12"]);
    assert.match(e[0].message, /readable/);
  });
  test("one error per bad file, in argument order, none for the good ones", () => {
    const e = errs(withFiles(file("a"), file("b", { exists: false, regular: false }), file("c"), file("d", { readable: false })));
    assert.deepEqual(e.map((x) => x.check), ["P12", "P12"]);
    assert.match(e[0].message, /\bb\b/);
    assert.match(e[1].message, /\bd\b/);
  });
  test("a directory's size is not counted: only the 'not a regular file' error", () => {
    const e = errs(withFiles(file("dir", { regular: false, bytes: 262144 }), file("a", { bytes: 1 })));
    assert.equal(e.length, 1);
    assert.match(e[0].message, /dir.*regular file/);
  });
  test("a file that is neither regular nor readable reports once", () => {
    assert.equal(errs(withFiles(file("x", { regular: false, readable: false }))).length, 1);
  });
  test("a missing file reports once, not also as non-regular or unreadable", () => {
    const e = errs(withFiles(file("m", { exists: false, regular: false, readable: false })));
    assert.equal(e.length, 1);
  });
  test("the total: 262144 B passes, 262145 B fails", () => {
    assert.equal(CONTEXT_MAX_BYTES, 262144);
    assert.equal(evaluatePrechecks(withFiles(file("a", { bytes: 262144 }))).ok, true);
    assert.equal(evaluatePrechecks(withFiles(file("a", { bytes: 131072 }), file("b", { bytes: 131072 }))).ok, true);
    const e = errs(withFiles(file("a", { bytes: 131072 }), file("b", { bytes: 131073 })));
    assert.deepEqual(e.map((x) => x.check), ["P12"]);
    assert.match(e[0].message, /262145/);
    assert.match(e[0].message, /262144/);
  });
  test("one file over the cap fails the total", () => {
    assert.deepEqual(checks(withFiles(file("a", { bytes: 300000 }))), ["P12"]);
  });
  test("a bad file and an over-cap total: both listed", () => {
    const e = errs(withFiles(file("a", { bytes: 262144 }), file("b", { bytes: 1 }), file("c", { readable: false, bytes: 0 })));
    assert.deepEqual(e.map((x) => x.check), ["P12", "P12"]);
  });
  test("files that do not exist add nothing to the total", () => {
    const e = errs(withFiles(file("a", { bytes: 262144 }), file("m", { exists: false, regular: false, readable: false, bytes: 99999 })));
    assert.equal(e.length, 1);
    assert.match(e[0].message, /\bm\b/);
  });
  test("no context files: no P12", () => {
    assert.equal(evaluatePrechecks(withFiles()).ok, true);
  });
});

describe("several failing facts: all listed, in check order", () => {
  test("everything broken at once", () => {
    const f: PrecheckFacts = {
      ...good(),
      pewLoaded: false,
      idle: false,
      config: { ok: false, errors: ["bad"] },
      args: { ok: false, errors: ["unknown flag --x"] },
      git: null,
      gitEnvSet: true,
      localHealth: { url: "u", status: null },
      identityOk: false,
      readToolsActive: false,
      contextFiles: [file("m", { exists: false })],
    };
    assert.deepEqual(checks(f), ["P0", "P1", "P2", "P3", "P4", "P5", "P9", "P10", "P11", "P12"]);
  });
  test("a repo with everything wrong inside it", () => {
    const f: PrecheckFacts = {
      ...good(),
      cwd: "/work/repo/sub",
      git: gitWith({ hasHead: false, porcelain: "?? x" }),
      branch: branchWith({ exists: true }),
    };
    assert.deepEqual(checks(f), ["P4", "P6", "P7", "P8"]);
  });
  test("P2 lists its errors in one message", () => {
    const e = errs({ ...good(), config: { ok: false, errors: ["a: one", "b: two"] } });
    assert.equal(e.length, 1);
    assert.match(e[0].message, /a: one/);
    assert.match(e[0].message, /b: two/);
  });
  test("pairs: any two failing facts give exactly those two checks", () => {
    const breaks: [string, (f: PrecheckFacts) => void][] = [
      ["P0", (f) => void (f.pewLoaded = false)],
      ["P1", (f) => void (f.idle = false)],
      ["P2", (f) => void (f.config = { ok: false, errors: ["x"] })],
      ["P3", (f) => void (f.args = { ok: true, context: [], task: "" })],
      ["P4", (f) => void (f.git = null)],
      ["P9", (f) => void (f.localHealth = { url: "u", status: 500 })],
      ["P10", (f) => void (f.identityOk = false)],
      ["P11", (f) => void (f.readToolsActive = false)],
      ["P12", (f) => void (f.contextFiles = [file("m", { exists: false })])],
    ];
    for (let i = 0; i < breaks.length; i++) {
      for (let j = i + 1; j < breaks.length; j++) {
        const f = good();
        breaks[i][1](f);
        breaks[j][1](f);
        assert.deepEqual(checks(f), [breaks[i][0], breaks[j][0]]);
      }
    }
  });
});

describe("formatPrecheckFailure", () => {
  test("starts with `sdlc-hybrid: ` and lists every error with its check", () => {
    const f = good();
    f.pewLoaded = false;
    f.idle = false;
    const text = formatPrecheckFailure(errs(f));
    assert.ok(text.startsWith("sdlc-hybrid: "));
    assert.match(text, /P0/);
    assert.match(text, /P1/);
    for (const e of errs(f)) assert.ok(text.includes(e.message));
  });
  test("one line per error", () => {
    const f = good();
    f.pewLoaded = false;
    f.idle = false;
    f.identityOk = false;
    assert.equal(formatPrecheckFailure(errs(f)).split("\n").length, 4);
  });
});

const CALL_SEED = "0123abcd";
const NONCE = "123e4567-e89b-12d3-a456-426614174000";
const sc = (n: number): StartContextItem[] =>
  Array.from({ length: n }, (_, i) => ({ path: `/agent/pi-sdlc/launch/${NONCE}/context/${i + 1}-n${i}.md`, bytes: 10 * (i + 1) }));
const params: LaunchParams = { task: "Add the Thing!", seed: CALL_SEED, nonce: NONCE, startContext: [] };
const call = (over: Partial<{ task: string; tierFloor: Tier | undefined; startContext: StartContextItem[] }> = {}): LaunchCall =>
  buildLaunchCall({ ...params, ...over });

describe("buildLaunchCall", () => {
  test("exactly name, script, args, foreground, concurrency", () => {
    assert.deepEqual(Object.keys(call()), ["name", "script", "args", "foreground", "concurrency"]);
  });
  test("constants", () => {
    const c = call();
    assert.equal(c.name, "sdlc-hybrid");
    assert.equal(LAUNCH_NAME, "sdlc-hybrid");
    assert.equal(c.script, "return await sdlcHybrid(args)");
    assert.equal(LAUNCH_SCRIPT, c.script);
    assert.equal(c.foreground, true);
    assert.equal(c.concurrency, 1);
  });
  test("concurrency: 1, 4 and 16 are kept, with exactly the five keys", () => {
    for (const concurrency of [1, 4, 16]) {
      const c = buildLaunchCall(params, concurrency);
      assert.deepEqual(c, { ...call(), concurrency });
      assert.deepEqual(Object.keys(c), ["name", "script", "args", "foreground", "concurrency"]);
    }
  });
  test("concurrency outside the integers 1..16 is a RangeError", () => {
    for (const bad of [0, -1, 1.5, 17, Number.NaN, Infinity, "2" as never, null as never]) {
      assert.throws(() => buildLaunchCall(params, bad), { name: "RangeError", message: /concurrency.*1\.\.16/ }, String(bad));
    }
  });
  test("args: task, slug, seed, nonce, startContext in that order, no tierFloor key without a floor", () => {
    const a = call().args;
    assert.deepEqual(Object.keys(a), ["task", "slug", "seed", "nonce", "startContext"]);
    assert.equal("tierFloor" in a, false);
  });
  test("an explicit undefined tierFloor is omitted, never kept", () => {
    const a = call({ tierFloor: undefined }).args;
    assert.equal("tierFloor" in a, false);
    assert.equal(Object.values(a).includes(undefined as never), false);
  });
  test("a tierFloor sits between slug and seed", () => {
    for (const t of ["low", "standard", "critical"] as const) {
      const a = call({ tierFloor: t }).args;
      assert.deepEqual(Object.keys(a), ["task", "slug", "tierFloor", "seed", "nonce", "startContext"]);
      assert.equal(a.tierFloor, t);
    }
  });
  test("repo comes last and is kept as given; without one the key is absent", () => {
    const a = buildLaunchCall({ ...params, tierFloor: "low", repo: "/work/a \"b\"" }).args;
    assert.deepEqual(Object.keys(a), ["task", "slug", "tierFloor", "seed", "nonce", "startContext", "repo"]);
    assert.equal(a.repo, "/work/a \"b\"");
    assert.equal("repo" in buildLaunchCall({ ...params, repo: undefined }).args, false);
  });
  test("slug = slugify(task)", () => {
    assert.equal(call().args.slug, "add-the-thing");
    for (const task of ["", "!!!", "Ünïcode 😀", "x".repeat(100), "A  b\nc"]) assert.equal(call({ task }).args.slug, slugify(task));
  });
  test("startContext is always present: [] without context", () => {
    assert.deepEqual(call().args.startContext, []);
    assert.ok(Array.isArray(call().args.startContext));
  });
  test("startContext is copied item by item (path, bytes only), in order, not aliased", () => {
    const given = sc(3);
    const c = call({ startContext: given });
    assert.deepEqual(c.args.startContext, given);
    assert.notEqual(c.args.startContext, given);
    assert.notEqual(c.args.startContext[0], given[0]);
    given[0].bytes = 999;
    assert.equal(c.args.startContext[0].bytes, 10);
  });
  test("extra keys of a context item or of the parameters do not leak", () => {
    const item = { path: "/p", bytes: 1, extra: true } as StartContextItem;
    const c = buildLaunchCall({ task: "t", seed: CALL_SEED, nonce: NONCE, startContext: [item], junk: 1 } as never);
    assert.deepEqual(Object.keys(c.args.startContext[0]), ["path", "bytes"]);
    assert.deepEqual(Object.keys(c.args), ["task", "slug", "seed", "nonce", "startContext"]);
  });
  test("the task is passed as given", () => {
    assert.equal(call({ task: "  keep \n me " }).args.task, "  keep \n me ");
  });
  test("a call is a strict JSON value: pew's jsonValue (the test mirror) accepts it", () => {
    for (const c of [call(), call({ tierFloor: "critical" }), call({ startContext: sc(2) }), call({ task: "é😀\n\"'", tierFloor: "low", startContext: sc(1) })]) {
      assert.equal(jsonValue(c), true);
    }
  });
  test("a maximal call (4000 UTF-16 units, several context items) is a strict JSON value", () => {
    const c = call({ task: "😀".repeat(2000), tierFloor: "low", startContext: sc(8) });
    assert.equal(c.args.task.length, 4000);
    assert.equal(jsonValue(c), true);
  });
  test("the mirror rejects an undefined property: the guard is real", () => {
    const bad = { ...call(), args: { ...call().args, tierFloor: undefined } };
    assert.equal(jsonValue(bad), false);
  });
  test("survives structuredClone with equal keys (G1) and JSON round trip (G2: file copy)", () => {
    const c = call({ tierFloor: "standard", startContext: sc(2) });
    assert.deepEqual(structuredClone(c), c);
    assert.deepEqual(JSON.parse(JSON.stringify(c)), c);
    assert.equal(Object.keys(structuredClone(call()).args).length, 5);
  });
  test("the call is plain data: a plain object prototype", () => {
    const c = call({ startContext: sc(1) });
    for (const o of [c, c.args, c.args.startContext, c.args.startContext[0]]) {
      const p = Object.getPrototypeOf(o);
      assert.ok(p === Object.prototype || p === Array.prototype);
    }
  });
});

describe("buildLaunchMessage", () => {
  test("two lines: the instruction, then the call as one JSON line", () => {
    const lines = buildLaunchMessage(call()).split("\n");
    assert.equal(lines.length, 2);
    assert.equal(lines[0], LAUNCH_INSTRUCTION);
    assert.equal(lines[1], JSON.stringify(call()));
  });
  test("the instruction", () => {
    assert.equal(LAUNCH_INSTRUCTION, "Call the `workflow` tool exactly once with exactly these arguments; then report its result.");
  });
  test("no trailing newline", () => {
    assert.ok(!buildLaunchMessage(call()).endsWith("\n"));
  });
  test("line 2 parses back to the call", () => {
    const c = call({ tierFloor: "low", startContext: sc(2) });
    assert.deepEqual(JSON.parse(buildLaunchMessage(c).split("\n")[1]), c);
  });
  test("a task with newlines, quotes and separators stays one line", () => {
    const c = call({ task: 'a\nb\r\nc "d" \'e\' \\ \u2028 \u2029 \t' });
    const msg = buildLaunchMessage(c);
    assert.equal(msg.split("\n").length, 2);
    assert.equal(msg.split(/[\r\u2028\u2029]/).length, 1);
    assert.deepEqual(JSON.parse(msg.split("\n")[1]), c);
  });
  test("lone surrogates round trip", () => {
    const c = call({ task: "x\ud800y\udfffz" });
    assert.equal(JSON.parse(buildLaunchMessage(c).split("\n")[1]).args.task, "x\ud800y\udfffz");
  });
  test("property: line 2 parses back to the call over random tasks and startContext", () => {
    const rand = prng(0x1a2b);
    const CH = ["a", "Z", " ", "\n", "\r", "\t", '"', "'", "\\", "{", "}", "[", "]", ":", ",", "é", "€", "😀", "\u2028", "\u2029", "\u0085", "\u0000", "\u001f", "\ud800", "\udc00", "/", "--"];
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const str = (n: number): string => Array.from({ length: Math.floor(rand() * n) }, () => pick(CH)).join("");
    for (let n = 0; n < 300; n++) {
      const startContext = Array.from({ length: Math.floor(rand() * 4) }, () => ({ path: "/" + str(12), bytes: Math.floor(rand() * 300000) }));
      const tierFloor = pick([undefined, "low", "standard", "critical"] as const);
      const c = call({ task: n % 25 === 0 ? str(4000) : str(40), tierFloor, startContext });
      assert.equal(jsonValue(c), true);
      const msg = buildLaunchMessage(c);
      const lines = msg.split("\n");
      assert.equal(lines.length, 2);
      const back = JSON.parse(lines[1]);
      assert.deepEqual(back, c);
      assert.ok(sameCall(c, back));
      assert.equal("tierFloor" in back.args, tierFloor !== undefined);
      assert.equal(/[\u2028\u2029\u0085]/.test(lines[1]), false);
    }
  });
});

describe("sameCall", () => {
  const base = (): LaunchCall => call({ tierFloor: "standard", startContext: sc(2) });
  test("equal: itself, a structuredClone, a JSON round trip, a rebuilt call", () => {
    const c = base();
    assert.ok(sameCall(c, c));
    assert.ok(sameCall(c, structuredClone(c)));
    assert.ok(sameCall(c, JSON.parse(JSON.stringify(c))));
    assert.ok(sameCall(c, base()));
  });
  test("key order does not matter", () => {
    const c = base();
    const reordered = { concurrency: 1, foreground: true, args: { startContext: c.args.startContext, nonce: c.args.nonce, seed: c.args.seed, tierFloor: "standard", slug: c.args.slug, task: c.args.task }, script: c.script, name: c.name };
    assert.ok(sameCall(c, reordered));
    assert.ok(sameCall(reordered, c));
  });
  const differs: [string, (c: Record<string, any>) => void][] = [
    ["name", (c) => void (c.name = "other")],
    ["script", (c) => void (c.script = "return await x(args)")],
    ["foreground", (c) => void (c.foreground = false)],
    ["concurrency", (c) => void (c.concurrency = 2)],
    ["task", (c) => void (c.args.task += " ")],
    ["slug", (c) => void (c.args.slug = "other")],
    ["tierFloor value", (c) => void (c.args.tierFloor = "low")],
    ["tierFloor removed", (c) => void delete c.args.tierFloor],
    ["tierFloor undefined", (c) => void (c.args.tierFloor = undefined)],
    ["seed", (c) => void (c.args.seed = "ffffffff")],
    ["nonce", (c) => void (c.args.nonce = "other")],
    ["startContext emptied", (c) => void (c.args.startContext = [])],
    ["startContext removed", (c) => void delete c.args.startContext],
    ["startContext item added", (c) => void c.args.startContext.push({ path: "/x", bytes: 1 })],
    ["startContext item dropped", (c) => void c.args.startContext.pop()],
    ["startContext order", (c) => void c.args.startContext.reverse()],
    ["startContext path", (c) => void (c.args.startContext[1].path += "x")],
    ["startContext bytes", (c) => void (c.args.startContext[0].bytes += 1)],
    ["startContext item extra key", (c) => void (c.args.startContext[0].extra = 1)],
    ["extra key in args", (c) => void (c.args.extra = 1)],
    ["extra top-level key", (c) => void (c.extra = 1)],
    ["args missing", (c) => void delete c.args],
    ["bytes as a string", (c) => void (c.args.startContext[0].bytes = "10")],
    ["foreground as a string", (c) => void (c.foreground = "true")],
  ];
  for (const [what, mutate] of differs) {
    test(`differs: ${what}`, () => {
      const other = structuredClone(base()) as Record<string, any>;
      mutate(other);
      assert.equal(sameCall(base(), other), false);
      assert.equal(sameCall(other, base()), false);
    });
  }
  test("two built calls that differ only in concurrency (1 and 2) differ", () => {
    assert.equal(sameCall(buildLaunchCall(params, 1), buildLaunchCall(params, 2)), false);
    assert.ok(sameCall(buildLaunchCall(params, 2), buildLaunchCall(params, 2)));
  });
  test("a call without a floor differs from one with it, either way", () => {
    assert.equal(sameCall(call(), call({ tierFloor: "low" })), false);
  });
  test("not a call: null, undefined, a string, a number, an array, an empty object", () => {
    for (const v of [null, undefined, "x", 1, [], {}, [base()]]) {
      assert.equal(sameCall(base(), v), false);
      assert.equal(sameCall(v, base()), false);
    }
  });
  test("NaN is never equal", () => {
    const o = structuredClone(base()) as Record<string, any>;
    o.args.startContext[0].bytes = Number.NaN;
    assert.equal(sameCall(o, o), false);
  });
  test("an own `__proto__` key is a key, not a prototype", () => {
    const o = JSON.parse(JSON.stringify(base()));
    const p = JSON.parse(JSON.stringify(base()));
    o.args = JSON.parse(`{"__proto__": {"x": 1}, "task": ${JSON.stringify(o.args.task)}}`);
    assert.equal(sameCall(o, p), false);
  });
  test("an inherited property is not compared", () => {
    const c = base();
    const withProto = Object.create({ inherited: 1 });
    Object.assign(withProto, structuredClone(c));
    assert.ok(sameCall(c, withProto));
  });
  test("G2 compares the workflow's input (args) with the recorded call's args, not the whole call", () => {
    const c = call({ tierFloor: "low", startContext: sc(2) });
    const line2 = buildLaunchMessage(c).split("\n")[1];
    assert.ok(sameCall(c.args, JSON.parse(line2).args));
    assert.equal(sameCall(c, c.args), false);
    assert.equal(sameCall(c.args, c), false);
  });
  test("property: a change of a random field (task, seed, nonce, slug, context) of a random call is detected, a copy is never", () => {
    const rand = prng(77);
    for (let n = 0; n < 100; n++) {
      const c = call({ task: "t" + n + "\n\"é", startContext: sc(Math.floor(rand() * 4)), tierFloor: rand() < 0.5 ? undefined : "low" });
      assert.ok(sameCall(c, structuredClone(c)));
      const m = structuredClone(c) as Record<string, any>;
      const field = (["task", "seed", "nonce", "slug"] as const)[Math.floor(rand() * 4)];
      m.args[field] = m.args[field] + "x";
      assert.equal(sameCall(c, m), false, field);
    }
  });
});

describe("the repository's check in the call", () => {
  test("it is the last key, copied; without it there is no key", () => {
    const p: LaunchParams = { task: "a b", seed: "00000000", nonce: "n", startContext: [] };
    const suite = { command: "npm test", head: "a".repeat(40), verdict: "red", output: "/l/suite.txt" } as const;
    const { args } = buildLaunchCall({ ...p, tierFloor: "low", suite });
    assert.deepEqual(Object.keys(args), ["task", "slug", "tierFloor", "seed", "nonce", "startContext", "suite"]);
    assert.deepEqual(args.suite, suite);
    assert.notEqual(args.suite, suite);
    assert.ok(!("suite" in buildLaunchCall(p).args));
    assert.ok(!sameCall(args, { ...args, suite: { ...suite, verdict: "green" } }), "G2 sees a changed verdict");
  });
});

describe("the repository's final check in the call", () => {
  const p: LaunchParams = { task: "a b", seed: "00000000", nonce: "n", startContext: [] };

  test("CT-4: `finalCheck` is the last key of the call, kept as given; without it there is no key", () => {
    const suite = { command: "npm test", head: "a".repeat(40), verdict: "green" } as const;
    const finalCheck = "  nix flake check\n  npm test \n";
    const { args } = buildLaunchCall({ ...p, tierFloor: "low", repo: "/w/repo", suite, finalCheck });
    assert.deepEqual(Object.keys(args), ["task", "slug", "tierFloor", "seed", "nonce", "startContext", "repo", "suite", "finalCheck"]);
    assert.equal(args.finalCheck, finalCheck);
    assert.ok(!("finalCheck" in buildLaunchCall(p).args));
    assert.ok(!("finalCheck" in buildLaunchCall({ ...p, finalCheck: undefined }).args));
  });

  test("CT-4: G2 sees a changed, an added or a dropped `finalCheck`, and never a copy", () => {
    const rand = prng(31);
    for (let n = 0; n < 50; n++) {
      const finalCheck = `check ${n}`;
      const named = rand() < 0.5;
      const { args } = buildLaunchCall({ task: "t", seed: "00000000", nonce: "n", startContext: [], ...(named ? { finalCheck } : {}) });
      assert.ok(sameCall(args, structuredClone(args)));
      const m = structuredClone(args) as Record<string, any>;
      if (named) {
        for (const other of [`${finalCheck} `, "check", "", `check ${n}\n`]) {
          m.finalCheck = other;
          assert.equal(sameCall(args, m), false, other);
        }
        delete m.finalCheck;
        assert.equal(sameCall(args, m), false, "a dropped key");
        m.finalCheck = undefined;
        assert.equal(sameCall(args, m), false, "an `undefined` key is not the absent one");
      } else {
        m.finalCheck = finalCheck;
        assert.equal(sameCall(args, m), false, "an added key");
      }
    }
  });

  test("NEG-4: the final check is a key of the file and of the call, not of the configuration or of the version", () => {
    const config = readFileSync(new URL("../src/core/config.ts", import.meta.url), "utf8");
    assert.ok(!config.includes("finalCheck"), "no configuration key");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(pkg.version, "0.6.0", "the version is not changed");
  });
});

describe("START_NOTICE", () => {
  test("is the spec's text and names `keep this checkout unchanged`", () => {
    assert.equal(START_NOTICE, "sdlc-hybrid: started; keep this checkout unchanged (no commits, no edits) until the run ends");
    assert.ok(START_NOTICE.includes("keep this checkout unchanged"));
  });
  test("starts with the command's prefix", () => {
    assert.ok(START_NOTICE.startsWith("sdlc-hybrid: "));
  });
});

describe("no host I/O in the core (facts are gathered in M2.7)", () => {
  for (const f of ["precheck.ts", "launch.ts", "launch-args.ts"]) {
    test(`${f}: no node, pi or pew import, no process, clock or randomness`, () => {
      const src = readFileSync(new URL(`../src/core/${f}`, import.meta.url), "utf8");
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const i of imports) assert.ok(i.startsWith("./"), `${f} imports ${i}`);
      assert.ok(!/\b(process|Date\.now|new Date|Math\.random|crypto|fetch|execFile)\b/.test(code), `${f} touches the host`);
    });
  }
});

// ---------- v0.2.2: the launch line (spec §7 (4), AC6) ----------

describe("v0.2.2 launch entry", () => {
  const call = buildLaunchCall({ task: "fix the bug", tierFloor: "low", seed: "deadbeef", nonce: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", startContext: [{ path: "/p/1-a.md", bytes: 3 }] });

  test("buildLaunchEntry: exactly {version, task, tierFloor?, contextFiles, nonce} from the call; JSON-safe (no undefined key)", () => {
    assert.deepEqual(buildLaunchEntry(call, "9.8.7"), { version: "9.8.7", task: "fix the bug", tierFloor: "low", contextFiles: 1, nonce: call.args.nonce });
    const bare = buildLaunchCall({ task: "t", seed: "deadbeef", nonce: "n", startContext: [] });
    assert.deepEqual(Object.keys(buildLaunchEntry(bare, "9.8.7")), ["version", "task", "contextFiles", "nonce"]);
  });

  test("formatLaunchLine: task, tier floor, context count, the first 8 characters of the nonce", () => {
    assert.equal(formatLaunchLine(buildLaunchEntry(call, "9.8.7")), "sdlc-hybrid ▸ fix the bug · tier floor low · context: 1 file · run code 6f1c2b3a · pi-sdlc 9.8.7");
    const bare = buildLaunchEntry(buildLaunchCall({ task: "t", seed: "deadbeef", nonce: "abcdefghijkl", startContext: [] }), "9.8.7");
    assert.equal(formatLaunchLine(bare), "sdlc-hybrid ▸ t · tier floor none · context: 0 files · run code abcdefgh · pi-sdlc 9.8.7");
  });

  test("formatLaunchLine: a foreign entry without a version shows pi-sdlc ?", () => {
    assert.equal(formatLaunchLine({ task: "t", contextFiles: 0, nonce: "abc" }), "sdlc-hybrid ▸ t · tier floor none · context: 0 files · run code abc · pi-sdlc ?");
  });

  test("a long task is cut to 120 code points with an ellipsis (never in the middle of a surrogate pair)", () => {
    const line = formatLaunchLine({ task: "x".repeat(500), contextFiles: 0, nonce: "n" });
    assert.ok(line.includes(`${"x".repeat(119)}… ·`), line);
    const emoji = formatLaunchLine({ task: "😀".repeat(500), contextFiles: 0, nonce: "n" });
    assert.ok(emoji.includes(`${"😀".repeat(119)}… ·`), emoji);
    assert.equal(formatLaunchLine({ task: "y".repeat(120), contextFiles: 0, nonce: "n" }).includes("…"), false, "120 fit");
  });

  test("v0.2.2 review L3: the cut is exactly at 120 code points: 121 show 119 and …, 120 show all (astral characters too)", () => {
    const TAIL = " · tier floor none · context: 0 files · run code n · pi-sdlc 9.8.7";
    const line = (task: string): string => formatLaunchLine({ version: "9.8.7", task, contextFiles: 0, nonce: "n" });
    for (const ch of ["x", "😀", "𝔸"]) {
      assert.equal(line(ch.repeat(121)), `sdlc-hybrid ▸ ${ch.repeat(119)}…${TAIL}`, `${ch} × 121`);
      assert.equal(line(ch.repeat(500)), `sdlc-hybrid ▸ ${ch.repeat(119)}…${TAIL}`, `${ch} × 500`);
      assert.equal(line(ch.repeat(120)), `sdlc-hybrid ▸ ${ch.repeat(120)}${TAIL}`, `${ch} × 120`);
      assert.equal(line(ch.repeat(119)), `sdlc-hybrid ▸ ${ch.repeat(119)}${TAIL}`, `${ch} × 119`);
    }
  });

  test("hostile text (newline, CR, U+2028/2029, NEL, bidi, ESC, zero-width) leaves one line with none of them", () => {
    const hostile = "a\nb\r\nc\u2028d\u2029e\u0085f\u202eg\u2066h\u200bi\u001b[31mj\u0000k";
    const line = formatLaunchLine({ task: hostile, tierFloor: "low\nx\u202e", contextFiles: 0, nonce: "ab\ncd\u202eefghij" });
    assert.doesNotMatch(line, /[\p{Cc}\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u);
    assert.ok(line.startsWith("sdlc-hybrid ▸ a b c d e f g h i [31mj k · "), line);
  });

  test("an entry of a foreign shape (the session file is not ours to trust) still renders one line", () => {
    for (const bad of [undefined, null, 7, "x", [], { task: 5, contextFiles: "many", nonce: {} }]) {
      const line = formatLaunchLine(bad);
      assert.ok(line.startsWith("sdlc-hybrid ▸ "), line);
      assert.equal(line.includes("\n"), false);
    }
  });

  test("v0.2.2 review L4: a foreign contextFiles (a string, a fraction, a negative, NaN, ∞) shows as 0 files, the exact line", () => {
    for (const contextFiles of ["1\n2", "many", "3", 1.5, -1, NaN, Infinity, null, [2], { n: 2 }, true]) {
      assert.equal(formatLaunchLine({ task: "t", contextFiles, nonce: "n" }), "sdlc-hybrid ▸ t · tier floor none · context: 0 files · run code n · pi-sdlc ?", String(contextFiles));
    }
    for (const bad of [undefined, null, 7, "x", [], { task: 5, contextFiles: "many", nonce: {} }]) {
      assert.equal(formatLaunchLine(bad), "sdlc-hybrid ▸  · tier floor none · context: 0 files · run code  · pi-sdlc ?", JSON.stringify(bad));
    }
  });
});

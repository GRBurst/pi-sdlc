// M2.7a: the facts of `/sdlc-hybrid` (spec §7 P0–P14, the read-tools activation, §15): each failing
// fact alone → one error notification naming exactly its check, no message, no launch dir, no record.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { GIT_TIMEOUT_MS, gather, makeCommand } from "../src/adapter/command.ts";
import { START_NOTICE } from "../src/core/launch.ts";
import { LOCAL_HEALTH_TIMEOUT_MS, evaluatePrechecks } from "../src/core/precheck.ts";
import { ALL_TOOLS, CHECKS_KEY, HEAD, HOME, REPO, checksFile, cleanRepo, failedChecks, makeWorld } from "./support/command-world.ts";
import type { WorldOptions } from "./support/command-world.ts";

const TASK = "fix the bug";
const BRANCH_KEY = "show-ref --verify --quiet refs/heads/sdlc/fix-the-bug";
const PARTIAL_KEY = `${BRANCH_KEY}-partial`;
const without = (xs: string[], ...drop: string[]) => xs.filter((x) => !drop.includes(x));
const gatherFacts = async (...args: Parameters<typeof gather>) => (await gather(...args)).facts;
const repoWith = (over: WorldOptions["git"]) => ({ ...cleanRepo(), ...over });

async function runHandler(o: WorldOptions, text = TASK) {
  const w = makeWorld(o);
  await makeCommand(w.deps).handler(text, w.ctx);
  return w;
}

test("the default world passes every check; git runs in ctx.cwd; nothing is activated", async () => {
  const w = makeWorld();
  const facts = await gatherFacts(w.deps, TASK, w.ctx);
  assert.deepEqual(evaluatePrechecks(facts), { ok: true, errors: [] });
  assert.deepEqual(facts.git, { toplevel: REPO, commonDir: `${REPO}/.git`, hasHead: true, head: HEAD, porcelain: "" });
  assert.equal(facts.checks, null);
  assert.deepEqual(facts.branch, { ref: "refs/heads/sdlc/fix-the-bug", exists: false });
  assert.deepEqual(facts.partial, { ref: "refs/heads/sdlc/fix-the-bug-partial", exists: false });
  assert.equal(facts.localHealth, null);
  assert.equal(facts.home, HOME);
  assert.ok(w.log.exec.length > 0 && w.log.exec.every((e) => e.file === "git" && e.cwd === REPO));
  assert.deepEqual(w.log.setActiveTools, []);
  assert.deepEqual(w.log.notes.filter((n) => n.type !== "info"), []);
});

const CASES: [string, string, WorldOptions, string?][] = [
  ["P0", "no workflow tool", { tools: without(ALL_TOOLS, "workflow"), active: without(ALL_TOOLS, "workflow") }],
  ["P1", "busy session", { idle: false }],
  ["P2", "config unreadable", { config: { readError: "EACCES" } }],
  ["P2", "config not JSON", { config: { text: "{" } }],
  ["P2", "config with an unknown key", { config: (c) => void ((c as unknown as Record<string, unknown>).bogus = 1) }],
  ["P3", "unknown tier", {}, `--tier bogus ${TASK}`],
  ["P3", "empty task", {}, "   "],
  ["P3", "--context without a path", {}, "--context"],
  ["P3", "task over 4000 characters", {}, "x".repeat(4001)],
  ["P4", "not a repository", { git: repoWith({ "rev-parse --show-toplevel --git-common-dir": { code: 128, stderr: "fatal" } }) }],
  ["P4", "cwd below the root", { cwd: `${REPO}/sub` }],
  ["P5", "toplevel = $HOME", { home: REPO }],
  ["P5", "GIT_DIR set", { env: { GIT_DIR: "/x" } }],
  ["P5", "GIT_WORK_TREE set", { env: { GIT_WORK_TREE: "/x" } }],
  ["P5", "git-dot dir (symlinked entry)", { config: (c) => void (c.gitDotDirs = ["/dots"]), real: { "/dots": `${REPO}/.git` } }],
  ["P5", "git-dot dir (symlinked common dir)", { config: (c) => void (c.gitDotDirs = ["/store/dots"]), real: { [`${REPO}/.git`]: "/store/dots" } }],
  ["P6", "no commit", { git: repoWith({ "rev-parse --verify --quiet HEAD": { code: 1 } }) }],
  ["P7", "untracked file", { git: repoWith({ "status --porcelain --untracked-files=normal": { code: 0, stdout: "?? new.txt\n" } }) }],
  ["P7", "status fails (fail closed)", { git: repoWith({ "status --porcelain --untracked-files=normal": { code: 128, stderr: "fatal: bad index" } }) }],
  ["P8", "feature branch exists", { git: repoWith({ [BRANCH_KEY]: { code: 0 } }) }],
  ["P8", "partial branch of an earlier run exists", { git: repoWith({ [PARTIAL_KEY]: { code: 0 } }) }],
  ["P9", "health 503", { config: (c) => void (c.localHealthUrl = "http://localhost:8080/health"), health: 503 }],
  ["P9", "health: no answer", { config: (c) => void (c.localHealthUrl = "http://localhost:8080/health"), health: null }],
  ["P10", "no identity", { git: repoWith({ "var GIT_COMMITTER_IDENT": { code: 128 } }) }],
  ["P11", "read tools cannot be activated", { active: ["read", "bash", "workflow"], ignored: ["grep", "find", "ls"] }],
  ["P12", "context file missing", { context: { "a.md": { exists: false, regular: false, readable: false, bytes: 0 } } }, `--context a.md ${TASK}`],
  ["P13", "git older than 2.41", { git: repoWith({ "--version": { code: 0, stdout: "git version 2.40.1\n" } }) }],
  ["P14", "AC-A7: a checks file with a wrong version", { git: repoWith(checksFile('{"version":2,"suiteCheck":"npm test"}')) }],
  ["P14", "a checks file that is a symbolic link", { git: repoWith({ [CHECKS_KEY]: { code: 0, stdout: `120000 blob ${"b".repeat(40)}\t.pi-sdlc/checks.json\0` } }) }],
  ["P14", "git cannot list the commit (fail closed)", { git: repoWith({ [CHECKS_KEY]: { code: 128, stderr: "fatal: x" } }) }],
  ["P14", "git cannot read the file (fail closed)", { git: repoWith({ ...checksFile("{}"), [`cat-file blob ${"b".repeat(40)}`]: { code: null } }) }],
];

for (const [check, what, o, text] of CASES) {
  test(`${check} alone (${what}) → one error naming ${check}; no message, no launch dir, no record`, async () => {
    const w = await runHandler(o, text ?? TASK);
    const errors = w.log.notes.filter((n) => n.type === "error");
    assert.equal(errors.length, 1, JSON.stringify(w.log.notes));
    assert.ok(errors[0].message.startsWith("sdlc-hybrid: "));
    assert.deepEqual(failedChecks(errors[0].message), [check]);
    assert.deepEqual(w.log.sent, []);
    assert.deepEqual(w.log.launchDirs, []);
    assert.deepEqual(w.log.records, []);
    assert.deepEqual(w.log.random, []);
  });
}

test("the checks file is read from the commit HEAD names, not from the checkout", async () => {
  const w = makeWorld({ git: repoWith(checksFile('{"version":1,"suiteCheck":"npm test"}')) });
  assert.deepEqual((await gatherFacts(w.deps, TASK, w.ctx)).checks, { ok: true, suiteCheck: "npm test" });
});

test("a `finalCheck` beside the `suiteCheck` is read from the commit HEAD names, as written", async () => {
  const w = makeWorld({ git: repoWith(checksFile(JSON.stringify({ version: 1, suiteCheck: "npm test", finalCheck: "  npm run test:all\n" }))) });
  assert.deepEqual((await gatherFacts(w.deps, TASK, w.ctx)).checks, { ok: true, suiteCheck: "npm test", finalCheck: "  npm run test:all\n" });
});

test("P14 names what git said; without a commit nothing is read", async () => {
  const w = await runHandler({ git: repoWith({ [CHECKS_KEY]: { code: 128, stderr: "fatal: not a tree object" } }) });
  assert.ok(w.log.notes.some((n) => n.message.includes("P14 cannot read .pi-sdlc/checks.json (git ls-tree exited 128: fatal: not a tree object)")), JSON.stringify(w.log.notes));
  const none = makeWorld({ git: repoWith({ "rev-parse --verify --quiet HEAD": { code: 1 } }) });
  assert.equal((await gatherFacts(none.deps, TASK, none.ctx)).checks, null);
  assert.ok(!none.log.exec.some((e) => e.args[0] === "ls-tree"));
});

test("P3: parseCommandArgs' errors are reported as typed", async () => {
  const w = await runHandler({}, `--tier bogus --what ${TASK}`);
  const msg = w.log.notes.find((n) => n.type === "error")?.message ?? "";
  assert.ok(msg.includes("--tier bogus: not one of low|standard|critical"), msg);
  assert.ok(msg.includes("unknown flag --what"), msg);
});

test("P8 is not computed (null, no git call) when P2 or P3 fails; the prefix comes from the config", async () => {
  for (const [o, text] of [[{ config: { readError: "x" } }, TASK], [{}, `--tier bogus ${TASK}`], [{}, " "]] as const) {
    const w = makeWorld(o);
    const facts = await gatherFacts(w.deps, text, w.ctx);
    assert.equal(facts.branch, null);
    assert.equal(facts.partial, null);
    assert.ok(!w.log.exec.some((e) => e.args[0] === "show-ref"));
  }
  const w = makeWorld({ config: (c) => void (c.featureBranchPrefix = "feat/x/") });
  const facts = await gatherFacts(w.deps, "Do It!", w.ctx);
  assert.deepEqual([facts.branch, facts.partial], [{ ref: "refs/heads/feat/x/do-it", exists: false }, { ref: "refs/heads/feat/x/do-it-partial", exists: false }]);
});

test("P9 fetches localHealthUrl exactly as configured (nothing appended), with an abort signal; null skips", async () => {
  for (const url of ["http://localhost:8080/health", "http://h:1/p?q=1#f", "https://h/"]) {
    const w = makeWorld({ config: (c) => void (c.localHealthUrl = url) });
    const facts = await gatherFacts(w.deps, TASK, w.ctx);
    assert.deepEqual(w.log.fetch, [url]);
    assert.deepEqual(facts.localHealth, { url, status: 200 });
  }
  const w = makeWorld();
  assert.equal((await gatherFacts(w.deps, TASK, w.ctx)).localHealth, null);
  assert.deepEqual(w.log.fetch, []);
  const bad = makeWorld({ config: (c) => void (c.localHealthUrl = "http://h/health"), health: null });
  assert.deepEqual((await gatherFacts(bad.deps, TASK, bad.ctx)).localHealth, { url: "http://h/health", status: null });
});

test("P12: contextFacts gets the --context paths as typed, in order, with ctx.cwd; no call on an argument error", async () => {
  const w = makeWorld({ cwd: "/link", real: { "/link": REPO } });
  const facts = await gatherFacts(w.deps, `--context a.md --context "b c.md" --context /abs/d ${TASK}`, w.ctx);
  assert.deepEqual(w.log.contextFacts, [{ paths: ["a.md", "b c.md", "/abs/d"], cwd: "/link" }]);
  assert.deepEqual(facts.contextFiles.map((c) => c.arg), ["a.md", "b c.md", "/abs/d"]);
  const bad = makeWorld();
  assert.deepEqual((await gatherFacts(bad.deps, "--context", bad.ctx)).contextFiles, []);
  assert.deepEqual(bad.log.contextFacts, []);
});

test("v0.2.1: P12 expands a leading `~` or `~/` to the home, as for PI_CODING_AGENT_DIR (pi passes the words unexpanded); `~user/x`, `a~/b` and `./~` stay as typed", async () => {
  const w = makeWorld({ cwd: "/link", home: "/h" });
  const facts = await gatherFacts(w.deps, `--context ~/notes.md --context ~ --context "~/a b.md" --context ~other/x --context a~/b --context ./~ ${TASK}`, w.ctx);
  const expanded = ["/h/notes.md", "/h", "/h/a b.md", "~other/x", "a~/b", "./~"];
  assert.deepEqual(w.log.contextFacts, [{ paths: expanded, cwd: "/link" }]);
  assert.deepEqual(facts.contextFiles.map((c) => c.arg), expanded);
});

test("paths: realpath of ctx.cwd, $HOME and every gitDotDirs entry; a failing realpath keeps the literal", async () => {
  const w = makeWorld({
    cwd: "/link",
    home: "/h",
    real: { "/link": REPO, "/h": "/real/h", "/gone": null },
    config: (c) => void (c.gitDotDirs = ["/gone", "/d"]),
  });
  const facts = await gatherFacts(w.deps, TASK, w.ctx);
  assert.equal(facts.cwd, REPO);
  assert.equal(facts.home, "/real/h");
  assert.deepEqual(facts.gitDotDirs, ["/gone", "/d"]);
  assert.ok(evaluatePrechecks(facts).ok);
  assert.ok(w.log.exec.every((e) => e.cwd === "/link")); // git runs in ctx.cwd as given
});

// ---------- the read-tools activation (revision 4/5) ----------

test("read tools: busy → no setActiveTools call, no info line; P1 and P11 reported", async () => {
  const w = await runHandler({ idle: false, active: ["read", "bash", "workflow"] });
  assert.deepEqual(w.log.setActiveTools, []);
  assert.deepEqual(w.log.notes.filter((n) => n.type === "info"), []);
  assert.deepEqual(failedChecks(w.log.notes.find((n) => n.type === "error")!.message), ["P1", "P11"]);
  assert.deepEqual(w.log.sent, []);
});

test("read tools: all missing → added after the active ones, one info line naming them, the checks pass", async () => {
  const active = ["read", "bash", "edit", "write", "workflow"];
  const w = makeWorld({ active });
  const facts = await gatherFacts(w.deps, TASK, w.ctx);
  assert.deepEqual(w.log.setActiveTools, [[...active, "grep", "find", "ls"]]);
  assert.ok(facts.readToolsActive);
  assert.ok(evaluatePrechecks(facts).ok);
  const infos = w.log.notes.filter((n) => n.type === "info");
  assert.equal(infos.length, 1);
  assert.ok(infos[0].message.startsWith("sdlc-hybrid: ") && infos[0].message.includes("grep, find, ls"), infos[0].message);
  assert.deepEqual(w.log.notes.filter((n) => n.type !== "info"), []);
  assert.deepEqual(w.activeNow(), [...active, "grep", "find", "ls"]);
});

test("read tools: only ls missing → only ls added and named; none missing → no call, no line", async () => {
  const w = makeWorld({ active: without(ALL_TOOLS, "ls") });
  await gatherFacts(w.deps, TASK, w.ctx);
  assert.deepEqual(w.log.setActiveTools, [[...without(ALL_TOOLS, "ls"), "ls"]]);
  const info = w.log.notes.filter((n) => n.type === "info");
  assert.equal(info.length, 1);
  assert.ok(info[0].message.includes("ls") && !info[0].message.includes("grep"), info[0].message);
  const none = makeWorld();
  await gatherFacts(none.deps, TASK, none.ctx);
  assert.deepEqual(none.log.setActiveTools, []);
  assert.deepEqual(none.log.notes, []);
});

test("read tools: a setActiveTools that does not activate them → P11 error, no message; the info line names only what became active", async () => {
  const w = await runHandler({ active: ["read", "bash", "workflow"], ignored: ["grep"] });
  assert.equal(w.log.setActiveTools.length, 1);
  assert.deepEqual(failedChecks(w.log.notes.find((n) => n.type === "error")!.message), ["P11"]);
  for (const n of w.log.notes.filter((x) => x.type === "info")) assert.ok(!n.message.includes("grep"), n.message);
  assert.deepEqual(w.log.sent, []);
  assert.deepEqual(w.log.launchDirs, []);
});

// ---------- M2.7 review: fail closed on every unknown git answer, P4's parse, P9's bound (H1, M2, L1, L2, L5) ----------

const TOP_KEY = "rev-parse --show-toplevel --git-common-dir";
const HEAD_KEY = "rev-parse --verify --quiet HEAD";
const STATUS_KEY = "status --porcelain --untracked-files=normal";
const IDENT_KEY = "var GIT_COMMITTER_IDENT";
const NEWLINE_REPO = "/re\npo";

const REVIEW_CASES: [string, string, WorldOptions, string?][] = [
  ["P4", "rev-parse ended without an exit code", { git: repoWith({ [TOP_KEY]: { code: null } }) }],
  ["P6", "rev-parse HEAD ended without an exit code", { git: repoWith({ [HEAD_KEY]: { code: null } }) }],
  ["P6", "rev-parse HEAD exited 128", { git: repoWith({ [HEAD_KEY]: { code: 128, stderr: "fatal: bad HEAD" } }) }],
  ["P7", "status ended without an exit code", { git: repoWith({ [STATUS_KEY]: { code: null } }) }],
  ["P7", "status exited 128 with an empty stdout and stderr", { git: repoWith({ [STATUS_KEY]: { code: 128 } }) }],
  ["P8", "show-ref ended without an exit code (H1)", { git: repoWith({ [BRANCH_KEY]: { code: null } }) }],
  ["P8", "show-ref exited 128 (H1)", { git: repoWith({ [BRANCH_KEY]: { code: 128, stderr: "fatal: bad packed-refs" } }) }],
  ["P8", "show-ref exited 2 (H1)", { git: repoWith({ [BRANCH_KEY]: { code: 2 } }) }],
  ["P8", "show-ref of the partial branch exited 128", { git: repoWith({ [PARTIAL_KEY]: { code: 128, stderr: "fatal: bad packed-refs" } }) }],
  ["P10", "var ended without an exit code", { git: repoWith({ [IDENT_KEY]: { code: null } }) }],
  ["P13", "git --version ended without an exit code", { git: repoWith({ "--version": { code: null } }) }],
  ["P13", "git --version exited 1", { git: repoWith({ "--version": { code: 1, stderr: "boom" } }) }],
  ["P4", "rev-parse printed one line", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: `${REPO}\n` } }) }],
  ["P4", "rev-parse printed three lines", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: `${REPO}\n.git\nextra\n` } }) }],
  ["P4", "rev-parse: empty first line", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: "\n.git\n" } }) }],
  ["P4", "rev-parse: empty second line", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: `${REPO}\n\n` } }) }],
  ["P4", "rev-parse: no final newline", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: `${REPO}\n.git` } }) }],
  ["P4", "rev-parse: nothing", { git: repoWith({ [TOP_KEY]: { code: 0, stdout: "" } }) }],
  ["P4", "a toplevel holding a newline", { cwd: NEWLINE_REPO, git: cleanRepo(NEWLINE_REPO) }],
  ["P5", "GIT_DIR set to the empty string", { env: { GIT_DIR: "" } }],
  ["P5", "GIT_WORK_TREE set to the empty string", { env: { GIT_WORK_TREE: "" } }],
  ["P9", "health 302 (a redirect is not followed)", { config: (c) => void (c.localHealthUrl = "http://localhost:8080/health"), health: 302 }],
];

for (const [check, what, o, text] of REVIEW_CASES) {
  test(`${check} alone (${what}) → one error naming ${check}; nothing launched`, async () => {
    const w = await runHandler(o, text ?? TASK);
    const errors = w.log.notes.filter((n) => n.type === "error");
    assert.equal(errors.length, 1, JSON.stringify(w.log.notes));
    assert.deepEqual(failedChecks(errors[0].message), [check], errors[0].message);
    assert.ok(!w.log.notes.some((n) => n.message === START_NOTICE));
    assert.deepEqual(w.log.sent, []);
    assert.deepEqual(w.log.launchDirs, []);
    assert.deepEqual(w.log.random, []);
  });
}

test("P4: a toplevel with blanks passes (git prints it raw); the facts hold it exactly", async () => {
  const top = "/tmp/a b";
  const w = makeWorld({ cwd: top, git: cleanRepo(top) });
  const facts = await gatherFacts(w.deps, TASK, w.ctx);
  assert.equal(facts.git?.toplevel, top);
  assert.equal(facts.git?.commonDir, `${top}/.git`);
  assert.ok(evaluatePrechecks(facts).ok);
});

test("H1: show-ref exit 1 = absent (passes); 0 = exists; any other outcome = an error fact, never 'absent'", async () => {
  const fact = async (a: { code: number | null; stderr?: string } | undefined) => {
    const w = makeWorld({ git: a === undefined ? cleanRepo() : repoWith({ [BRANCH_KEY]: a }) });
    return (await gatherFacts(w.deps, TASK, w.ctx)).branch;
  };
  const ref = "refs/heads/sdlc/fix-the-bug";
  assert.deepEqual(await fact({ code: 1 }), { ref, exists: false });
  assert.deepEqual(await fact({ code: 0 }), { ref, exists: true });
  const e128 = await fact({ code: 128, stderr: "fatal: bad packed-refs\n" });
  assert.equal(e128?.exists, false);
  assert.match(e128?.error ?? "", /exited 128: fatal: bad packed-refs/);
  const eNull = await fact({ code: null });
  assert.match(eNull?.error ?? "", /did not finish/);
});

test("L5: P6, P7 and P8 name git's stderr, one line each", async () => {
  const w = await runHandler({
    git: repoWith({
      [HEAD_KEY]: { code: 128, stderr: "fatal: bad HEAD\nhint: x\n" },
      [STATUS_KEY]: { code: 128, stderr: "fatal: bad index\n" },
    }),
  });
  const msg = w.log.notes.find((n) => n.type === "error")!.message;
  assert.deepEqual(failedChecks(msg), ["P6", "P7"]);
  assert.match(msg, /P6 .*fatal: bad HEAD hint: x/);
  assert.match(msg, /P7 .*fatal: bad index/);
  const b = await runHandler({ git: repoWith({ [BRANCH_KEY]: { code: 128, stderr: "fatal: bad packed-refs\n" } }) });
  assert.match(b.log.notes.find((n) => n.type === "error")!.message, /P8 cannot check the feature branch refs\/heads\/sdlc\/fix-the-bug .*fatal: bad packed-refs/);
});

test("L2: every git call carries the command's timeout (GIT_TIMEOUT_MS), in ctx.cwd, without a shell", async () => {
  const w = makeWorld();
  await gatherFacts(w.deps, TASK, w.ctx);
  assert.ok(Number.isFinite(GIT_TIMEOUT_MS) && GIT_TIMEOUT_MS > 0);
  assert.deepEqual(
    w.log.exec.map((e) => [e.file, e.args[0], e.timeoutMs]),
    [["git", "rev-parse", GIT_TIMEOUT_MS], ["git", "rev-parse", GIT_TIMEOUT_MS], ["git", "status", GIT_TIMEOUT_MS], ["git", "show-ref", GIT_TIMEOUT_MS], ["git", "show-ref", GIT_TIMEOUT_MS], ["git", "var", GIT_TIMEOUT_MS], ["git", "--version", GIT_TIMEOUT_MS], ["git", "ls-tree", GIT_TIMEOUT_MS]],
  );
});

test("P13's message says how `git --version` failed", async () => {
  for (const [answer, said] of [[{ code: 1, stdout: "git version 2.56.1\n", stderr: "boom" }, /git --version exited 1: boom/], [{ code: null }, /git --version did not finish/]] as const) {
    const w = await runHandler({ git: repoWith({ "--version": answer }) });
    assert.match(w.log.notes.find((n) => n.type === "error")!.message, said);
  }
});

test("P13 asks git for its version only when the config can build slices in parallel", async () => {
  const old = repoWith({ "--version": { code: 0, stdout: "git version 2.30.0\n" } });
  const oneAtATime: WorldOptions["config"] = (c) => void (c.slices.maxParallel = 1);
  for (const config of [oneAtATime, { readError: "x" }]) {
    const w = makeWorld({ git: old, config });
    const facts = await gatherFacts(w.deps, TASK, w.ctx);
    assert.equal(facts.gitVersion, null);
    assert.ok(!w.log.exec.some((e) => e.args[0] === "--version"));
  }
  const two = makeWorld({ git: old, config: (c) => void (c.slices.maxParallel = 2) });
  assert.deepEqual((await gatherFacts(two.deps, TASK, two.ctx)).gitVersion, { printed: "git version 2.30.0\n" });
});

test("a throwing fact source → one error notification, no START_NOTICE, no random, no launch dir; the handler resolves", async () => {
  const breakers: [string, (w: ReturnType<typeof makeWorld>) => void][] = [
    ["exec", (w) => void (w.deps.exec = async () => { throw new Error("spawn EAGAIN"); })],
    ["contextFacts", (w) => void (w.deps.contextFacts = async () => { throw new Error("stat exploded"); })],
    ["getAllTools", (w) => void (w.deps.pi.getAllTools = () => { throw new Error("tools exploded"); })],
    ["fetch (sync throw)", (w) => void (w.deps.fetch = () => { throw new Error("fetch exploded"); })],
  ];
  for (const [what, breakIt] of breakers) {
    const w = makeWorld({ config: (c) => void (c.localHealthUrl = "http://h/health") });
    breakIt(w);
    await assert.doesNotReject(makeCommand(w.deps).handler(TASK, w.ctx), what);
    const errors = w.log.notes.filter((n) => n.type === "error");
    if (what === "fetch (sync throw)") {
      // a fetch that throws is no answer: P9, not a crash
      assert.deepEqual(failedChecks(errors[0]?.message ?? ""), ["P9"], what);
    } else {
      assert.equal(errors.length, 1, what);
      assert.ok(errors[0].message.startsWith("sdlc-hybrid: cannot start: "), errors[0].message);
      assert.match(errors[0].message, /exploded|EAGAIN/);
    }
    assert.ok(!w.log.notes.some((n) => n.message === START_NOTICE), what);
    assert.deepEqual(w.log.random, [], what);
    assert.deepEqual(w.log.launchDirs, [], what);
    assert.deepEqual(w.log.sent, [], what);
  }
});

test("L1: P9 fetches with redirect 'manual' and an abort signal, and cancels the body", async () => {
  const w = makeWorld({ config: (c) => void (c.localHealthUrl = "http://h/health"), health: 302 });
  const facts = await gatherFacts(w.deps, TASK, w.ctx);
  assert.equal(w.log.fetchInit.length, 1);
  assert.equal(w.log.fetchInit[0].redirect, "manual");
  assert.ok(w.log.fetchInit[0].signal instanceof AbortSignal);
  assert.deepEqual(facts.localHealth, { url: "http://h/health", status: 302 });
  assert.equal(w.log.cancelled, 1);
  assert.match(evaluatePrechecks(facts).errors[0].message, /status 302/);
});

test("P9's 3 s bound holds even when fetch ignores its signal; the fetch starts before git; a late answer is cancelled", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = makeWorld({ config: (c) => void (c.localHealthUrl = "http://h/health") });
    let signal: AbortSignal | undefined;
    let execsAtFetch = -1;
    let answer!: (r: { status: number; body: { cancel(): Promise<void> } }) => void;
    let started!: () => void;
    const fetchStarted = new Promise<void>((r) => (started = r));
    w.deps.fetch = (_url, init) => {
      signal = init.signal;
      execsAtFetch = w.log.exec.length;
      started();
      return new Promise((r) => (answer = r)); // ignores the signal
    };
    const pending = gatherFacts(w.deps, TASK, w.ctx);
    await fetchStarted;
    assert.equal(execsAtFetch, 0, "the probe runs concurrently with git");
    for (let i = 0; i < 50; i++) await Promise.resolve(); // let git's fakes run
    mock.timers.tick(LOCAL_HEALTH_TIMEOUT_MS - 1);
    assert.equal(signal?.aborted, false);
    mock.timers.tick(1);
    assert.equal(signal?.aborted, true);
    const facts = await pending;
    assert.deepEqual(facts.localHealth, { url: "http://h/health", status: null });
    let cancelled = 0;
    answer({ status: 200, body: { cancel: async () => void cancelled++ } });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(cancelled, 1, "a late answer's body is cancelled too");
  } finally {
    mock.timers.reset();
  }
});

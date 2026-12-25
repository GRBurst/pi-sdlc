// Parallel slices under the real pew and the real pi (world.ts says what is real; only the models are scripted): a foundation slice,
// then three that do not depend on each other. `left` lands with the first wave. `right` asks a question and `middle` breaks
// `left`'s test once they are merged, so both go on in a second wave. First a run that nobody stops, then the same run ended seven
// times, each time resumed by a new pi: both must leave the same commits, the same result and the same usage. While they work the
// accepted slices are on the partial branch.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RESULT_MAX_BYTES } from "../../packages/pi-sdlc/src/core/state.ts";
import type { UsageReport } from "../../packages/pi-sdlc/src/core/types.ts";
import { FEATURE, ONE_SLICE, PARTIAL, SUITE, about, closeAll, counted, essence, nothingLeft, onPartial, pause, play, term, tipOf, told } from "./play.ts";
import type { Played } from "./play.ts";
import { TOKENS } from "./world.ts";

const GUARDIAN = "guardian:-:1.0";

describe("parallel slices under the real pi and the real pew", { concurrency: true }, () => {
  let whole: Promise<Played>;
  let cut: Promise<Played>;
  /** What the partial branch holds when a model is asked, by the life of pi and the request. */
  const seen = { whole: new Map<string, string[] | null>(), cut: new Map<string, string[] | null>() };
  before(() => {
    // no answer to a green turn of the first wave until both slices are at theirs: they work at the same time
    const green = new Set<string>();
    whole = play({ hold: async (r, w) => {
      seen.whole.set(told(r), onPartial(w));
      const [step, id, at] = told(r).split(":");
      if (step !== "implement" || at !== "2.0" || !["left", "middle"].includes(id)) return;
      green.add(id);
      while (green.size < 2) await pause();
    } });
    cut = play({ stops: [
      { when: "after", args: "*commit -q -m *: Do left*" }, // in the first wave: left is committed, middle's model is silent, right has asked
      { asked: [GUARDIAN] }, // the wave is over, its consult has no answer
      { when: "after", args: "*update-ref*" }, // left has landed, nobody has heard of it
      { when: "quit", args: "*checkout*--detach*" }, // SIGTERM: the merged tree of middle is about to be checked
      { when: "after", args: `branch -f ${PARTIAL} *` }, // the partial branch has been moved to left, nobody has heard of it
      { when: "before", args: "*cherry-pick*", in: "slice-middle" }, // the second wave: middle's tree has been reset to the tip, its work is not on it yet
      { asked: ["fix:middle:1.0", "implement:right:2.0"] }, // middle's rework and right's green turn are under way
    ], hold: async (r, w, life) => {
      seen.cut.set(`${life} ${told(r)}`, onPartial(w));
      if (life > 1 || r.step !== "implement" || r.send !== 2 || r.calls > 0) return;
      if (about(r) === "middle") await new Promise(() => undefined);
      if (about(r) === "left") while (!(w.journaled("right-a0w0/turn") && w.requests.some((x) => told(x) === "implement:middle:2.0"))) await pause();
    } });
    // a failure is each test's to report
    whole.catch(() => undefined);
    cut.catch(() => undefined);
  });
  after(async () => {
    await closeAll();
  });

  test("a run nobody stops: two waves on one integration branch, the feature branch, every request counted once", async () => {
    const { w, requests, head } = await whole;
    const git = w.box.git(w.repo);
    const r = w.result();
    assert.equal(r.status, "completed", r.message);
    const passed = ["slice_gate slice_gate PASS", "post_merge suiteCheck PASS"];
    assert.deepEqual(r.slices.map((s) => [s.id, s.attempts, s.checks.map((c) => `${c.scope} ${c.gateId} ${c.status}`)]), [["base", 1, passed.slice(0, 1)], ["left", 1, passed], ["middle", 2, passed], ["right", 1, passed]]);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) <= RESULT_MAX_BYTES);
    assert.deepEqual(git("log", "--first-parent", "--reverse", "--format=%s", `${head}..${FEATURE}`).trimEnd().split("\n"),
      ["(add-a-context-flag/base): Do base", ...["left", "middle", "right"].map((id) => `(add-a-context-flag): merge ${id}`)].map((x) => `sdlc${x}`));
    assert.deepEqual(git("ls-tree", "-r", "--name-only", FEATURE).trimEnd().split("\n"), ["README.md", ...["src", "test"].flatMap((d) => ["base", "left", "middle", "right"].map((id) => `${d}/${id}.${d === "src" ? "txt" : "sh"}`))]);
    git("clone", "-q", "-b", "sdlc/add-a-context-flag", w.repo, join(w.box.base, "clone"));
    assert.equal(w.box.sh(SUITE, join(w.box.base, "clone")).status, 0, "the checks pass in a fresh clone");
    // right asked in the first wave and went on in a new session of the second; middle was built, then reworked on the merge
    const of = (id: string): string[] => requests[0].filter((x) => x.startsWith(`implement:${id}:`) || x.startsWith(`fix:${id}:`)).filter((x) => x.endsWith(".0"));
    assert.deepEqual(of("right"), ["implement:right:1.0", "implement:right:1.0", "implement:right:2.0"]);
    assert.deepEqual(of("middle"), ["implement:middle:1.0", "implement:middle:2.0", "fix:middle:1.0"]);
    assert.equal(r.shifts?.consults, 1);
    // the usage is what the model server has told, step by step
    const steps = counted(requests[0].map((x) => x.split(":")[0]));
    assert.deepEqual(r.usage?.keys.map((k) => [k.name, k.input, k.output]).sort(), Object.entries(steps).map(([name, n]) => [name, n * TOKENS.input, n * TOKENS.output]).sort());
    assert.equal(r.usage?.total.input, requests[0].length * TOKENS.input);
  });

  test("the owner finds the accepted slices on the partial branch while the waves work, and after pi was killed", async () => {
    await Promise.all([whole, cut]);
    const at = (x: string): (string[] | null | undefined)[] => [...new Set([seen.whole.get(x), ...[...seen.cut].flatMap(([k, v]) => (k.endsWith(` ${x}`) ? [v] : []))].map((v) => JSON.stringify(v)))].map((v) => JSON.parse(v));
    assert.deepEqual(at("implement:base:1.0"), [null]);
    assert.deepEqual(at("implement:middle:1.0"), [["base"]], "the first wave");
    assert.deepEqual(at("fix:middle:1.0"), [["base", "left"]], "the second wave");
    // the last pi, started after the second wave was killed at its work: nothing has moved the branch in between
    assert.deepEqual([seen.cut.get("8 fix:middle:1.0"), seen.cut.get("8 implement:right:2.0")], [["base", "left"], ["base", "left"]]);
  });

  test("the same run, ended seven times: the same commits and result, only what a model had not answered is asked again", async () => {
    const [a, b] = await Promise.all([whole, cut]);
    assert.deepEqual(b.states, ["running", "running", "running", "interrupted", "running", "running", "running", "completed"]);
    // the slice whose commit it was, the landing (twice), the owner's checkout, the one slice of the second wave that has work to lose
    assert.deepEqual(b.w.kills(), ["slice-left", "integration", "integration", "work", "slice-middle"]);
    assert.equal(tipOf(b), tipOf(a));
    assert.deepEqual(essence(b.w.result()), essence(a.w.result()));
    const unanswered = ["implement:middle:2.0", GUARDIAN, "fix:middle:1.0", "implement:right:2.0"];
    assert.deepEqual(counted(b.requests.flat()), counted([...a.requests.flat(), ...unanswered]));

    // a request without an answer has no tokens; the send that was waiting for it stays as an agent of the run
    const [one, two] = [a, b].map((p) => p.w.result().usage);
    assert.ok(one && two);
    const tokens = (u: UsageReport): object => JSON.parse(JSON.stringify(u, (key, value: unknown) => (key === "agents" ? undefined : value))) as object;
    assert.deepEqual(tokens(two), tokens(one));
    const agents = (u: UsageReport): object => Object.fromEntries([["total", u.total.agents], ...u.keys.map((k) => [k.name, k.agents])]) as object;
    const more = counted(unanswered.map((x) => x.split(":")[0]));
    assert.deepEqual(agents(two), Object.fromEntries(Object.entries(agents(one)).map(([name, n]) => [name, (n as number) + (name === "total" ? unanswered.length : more[name] ?? 0)])));
  });

  test("pi is quit in a wave, all three branches at work: the next start goes on, and only what had no answer is asked again", async () => {
    const working = ["implement:left:1.0", "implement:middle:1.0", "implement:right:1.0"];
    const [a, b] = await Promise.all([whole, play({ stops: [{ asked: working, end: term }] })]);
    assert.deepEqual([b.states, b.w.offered().length], [["interrupted", "completed"], 1]);
    assert.equal(tipOf(b), tipOf(a));
    assert.deepEqual(essence(b.w.result()), essence(a.w.result()));
    assert.deepEqual(counted(b.requests.flat()), counted([...a.requests.flat(), ...working]));
    nothingLeft(b.w);
  });

  for (const [name, which] of [["the whole run", () => whole], ["the resumed run", () => cut]] as const) {
    test(`${name} leaves the owner's checkout as it was, no worktree and no branch of its own`, async () => {
      const { w, head } = await which();
      const git = w.box.git(w.repo);
      assert.equal(git("rev-parse", "HEAD").trim(), head);
      assert.equal(git("symbolic-ref", "HEAD").trim(), "refs/heads/main");
      assert.equal(git("status", "--porcelain"), "");
      nothingLeft(w);
    });
  }

  test("configured witness commands: each run at the top of the owner's checkout with an empty stdin; a finding on a planned file is put to the owner", async () => {
    const finding = { kind: "auth_security_trust", level: 2, path: "src/base.txt", rule: "command", detail: "holds a secret" };
    const print = (...witnesses: object[]): string => `echo '${JSON.stringify({ version: 1, witnesses })}'`;
    const { w, head } = await play({ plan: ONE_SLICE, cfg: (c) => void (c.workflows.hybrid.scoring.commands = [
      { name: "here", cmd: `test "$PWD" = "$(git rev-parse --show-toplevel)" && test "\${PWD##*/}" = work && test -z "$(cat)" && ${print()}` },
      { name: "secrets", cmd: print(finding, { ...finding, path: "README.md" }) },
    ]) });
    const r = w.result();
    assert.deepEqual([r.status, r.tier], ["completed", "standard"], r.message); // the owner declined the raise
    assert.ok(readFileSync(r.ledger ?? "", "utf8").includes("tier question: recommended critical (raise from standard)"));
    const evidence = join(w.run()?.dir ?? "", "evidence");
    const score = readdirSync(evidence).map((name) => JSON.parse(readFileSync(join(evidence, name), "utf8"))).find((x) => x.label === "score");
    const { undecided, witnesses } = JSON.parse(score.content);
    assert.deepEqual([undecided, witnesses], [null, [{ ...finding, detail: "secrets: holds a secret" }]]);
    assert.equal(w.box.git(w.repo)("rev-parse", "HEAD").trim(), head);
    assert.equal(w.box.git(w.repo)("status", "--porcelain"), "");
    nothingLeft(w);
  });

  test("a slice at the end of its ladder, pi killed as the end moves the partial branch: resumed, the run ends the same, the branch holds what landed and the result names it", async () => {
    const { w, head } = await play({
      cfg: (c) => void (c.workflows.hybrid.ladder.standard = c.workflows.hybrid.ladder.standard.slice(0, 1)),
      answers: (r) => (r.step === "implement" && about(r) === "middle" ? { text: "I would rather not." } : undefined),
      stops: [{ when: "before", args: `branch -f ${PARTIAL} *` }],
    });
    const r = w.result();
    assert.deepEqual([r.status, r.partialBranch, r.featureBranch, r.warnings], ["human_stop", PARTIAL, null, []], r.message);
    assert.deepEqual([r.slices.map((s) => s.id), onPartial(w)], [["base", "left"], ["base", "left"]]);
    const git = w.box.git(w.repo);
    assert.deepEqual(git("log", "--first-parent", "--reverse", "--format=%s", `${head}..${PARTIAL}`).trimEnd().split("\n"), ["sdlc(add-a-context-flag/base): Do base", "sdlc(add-a-context-flag): merge left"]);
    assert.deepEqual([git("symbolic-ref", "HEAD").trim(), git("rev-parse", "HEAD").trim(), git("status", "--porcelain")], ["refs/heads/main", head, ""]);
  });

  // a run of one slice, ended right after a git command whose outcome nobody has heard of
  for (const [where, args] of [["the partial branch has just been made", `branch ${PARTIAL} *`], ["the feature branch has just been made", "branch --no-track *"], ["the partial branch has just been deleted", `branch -q -D ${PARTIAL}`], ["a worktree has just been removed", "worktree remove *"], ["its branch has just been deleted", "branch -D *"]]) {
    test(`a run of one slice, ended when ${where}, completes`, async () => {
      const { w, head } = await play({ stops: [{ when: "after", args }], plan: ONE_SLICE });
      assert.deepEqual(w.kills(), ["work"]); // the owner's checkout
      assert.equal(w.result().status, "completed", w.result().message);
      const git = w.box.git(w.repo);
      assert.equal(git("log", "--format=%s", `${head}..${FEATURE}`), "sdlc(add-a-context-flag/base): Do base");
      assert.deepEqual(git("ls-tree", "-r", "--name-only", FEATURE).split("\n"), ["README.md", "src/base.txt", "test/base.sh"]);
      assert.equal(git("show", `${FEATURE}:src/base.txt`), "base ok");
      assert.equal(git("show", `${FEATURE}:test/base.sh`), "grep -q 'base ok' src/base.txt");
      nothingLeft(w);
    });
  }

  test("a run of one slice, ended when the feature branch has just been made, completes: the `git branch` that runs again takes it", async () => {
    const { w } = await cutInFinalize("branch --no-track *");
    assert.equal(w.result().status, "completed", w.result().message);
    nothingLeft(w);
  });

  // A defect of finalize, older than the waves: the run ends failed, its work is safe. One run and two tests: what holds today, and
  // what should, a `todo`, which is reported and does not fail the check. A fix turns the first one red: take it out then, and the
  // `todo` off the second.
  let removed: Promise<Played> | undefined;
  const cutInRemoval = (): Promise<Played> => (removed ??= cutInFinalize("worktree remove *"));

  test("a run of one slice, ended when a worktree has just been removed, fails with the known message, its work on the feature branch", async () => {
    const { w } = await cutInRemoval();
    assert.equal(w.result().status, "failed");
    assert.match(w.result().message, /^openWorktree slice-base: WORKTREE_FAILED: ENOENT: no such file or directory, access '[^']*\/worktrees\/[0-9a-f]{16}'$/);
  });

  test("a run of one slice, ended when a worktree has just been removed, completes", { todo: "pew cannot open the removed worktree again (WORKTREE_FAILED) and the run ends failed" }, async () => {
    const { w } = await cutInRemoval();
    assert.equal(w.result().status, "completed", w.result().message);
    nothingLeft(w);
  });
});

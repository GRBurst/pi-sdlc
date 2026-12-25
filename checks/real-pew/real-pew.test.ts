// Parallel slices under the real pew and the real pi (world.ts says what is real; only the models are scripted): a foundation slice,
// then three that do not depend on each other. `left` lands with the first wave. `right` asks a question and `middle` breaks
// `left`'s test once they are merged, so both go on in a second wave. First a run that nobody stops, then the same run ended six
// times, each time resumed by a new pi: both must leave the same commits, the same result and the same usage.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { designOf, s1Ruling, slice } from "../../packages/pi-sdlc/test/support/sim.ts";
import { RESULT_MAX_BYTES } from "../../packages/pi-sdlc/src/core/state.ts";
import type { WitnessCommand } from "../../packages/pi-sdlc/src/core/config.ts";
import type { SdlcResult, TddPlan, UsageReport } from "../../packages/pi-sdlc/src/core/types.ts";
import { TOKENS, world } from "./world.ts";
import type { Answer, GitStop, Request, World } from "./world.ts";

const SUITE = 'for t in test/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done';
const sliceOf = (id: string, dependsOn: string[]) => slice(id, { files: [`src/${id}.txt`], tests: [`test/${id}.sh`], check: `sh test/${id}.sh`, estImplLines: 1, dependsOn });
const PLAN: TddPlan = { slices: [sliceOf("base", []), ...["left", "middle", "right"].map((id) => sliceOf(id, ["base"]))], suiteCheck: SUITE };
const FEATURE = "refs/heads/sdlc/add-a-context-flag";

/** The slice a worker's or a reviewer's prompt is about. */
const about = (r: Request): string => (["implement", "fix", "pre_review", "final_review"].includes(r.step) ? /(?:src|test)\/([a-z]+)\.(?:txt|sh)/.exec(r.prompt)?.[1] ?? "?" : "-");
/** A request in short: the step, the slice, which send of its session, how many tools that send has called. */
const told = (r: Request): string => `${r.step}:${about(r)}:${r.send}.${r.calls}`;

const result = (value: unknown): Answer => ({ tool: "workflow_result", args: value });
const QUESTION = { id: "unit", blocking: true, kind: "gap", question: "Seconds or milliseconds?", evidence: "", proposedDefault: "seconds" };
const RESUMED = "An earlier session of this attempt asked these questions";

function answer(r: Request, plan: TddPlan): Answer {
  switch (r.step) {
    case "design": return result(designOf("standard"));
    case "brief": return result({ overview: "# A context flag\n\nAC-1 and AC-2.\n" });
    case "plan": return result(plan);
    case "guardian": return result({ rulings: [s1Ruling("q1")] });
    case "plan_review":
    case "pre_review":
    case "final_review": return result({ verdict: "pass", findings: [] });
    case "implement":
    case "fix": {
      const id = about(r);
      const red = r.step === "implement" && r.send === 1;
      if (red && id === "right" && !r.prompt.includes(RESUMED)) return result({ claimedPassed: false, summary: "asking", questions: [QUESTION] });
      if (r.calls > 0) return result({ claimedPassed: false, summary: red ? "wrote the test" : "wrote the code" });
      if (!red) return { tool: "write", args: { path: `src/${id}.txt`, content: `${id} ok${id === "middle" && r.step === "implement" ? " loud" : ""}\n` } };
      return { tool: "write", args: { path: `test/${id}.sh`, content: `grep -q '${id} ok' src/${id}.txt${id === "left" ? " && ! grep -q loud src/*.txt" : ""}\n` } };
    }
    default: return { tool: "workflow_result", args: { result: "Nothing to say." } }; // recon, cleanup: an answer in words
  }
}

/** pi is killed once the models have been asked all of this (`told`); they never answer it. */
interface AskedStop { readonly asked: readonly string[] }
type Stop = GitStop | AskedStop;

interface Played { readonly w: World; readonly requests: string[][]; readonly states: string[]; readonly head: string }

/** Between two looks at something; it keeps no process alive. */
const pause = (): Promise<void> => new Promise((done) => void setTimeout(done, 20).unref());

const worlds: World[] = [];
/** A run that hangs fails, with its log. It measures nothing: a run takes seconds, or minutes on a busy machine. */
const HANGS_MS = 1_200_000;

/** Launches a run in a world of its own and lets every stop end one pi; a new pi goes on each time. `hold` delays an answer. */
async function play(stops: readonly Stop[], hold: (r: Request, w: World, life: number) => Promise<void>, plan: TddPlan = PLAN, commands?: WitnessCommand[]): Promise<Played> {
  const lives: string[][] = [[]];
  let reached: () => void = () => undefined;
  const never = new Promise<void>(() => undefined);
  const w = await world({
    cfg: (c) => {
      Object.assign(c.workflows.hybrid.concurrency, { local: 3, cloud: 3 });
      if (commands !== undefined) c.workflows.hybrid.scoring.commands = commands;
    },
    approve: (prompt) => !prompt.includes("critical"),
    script: async (r) => {
      const requests = lives[lives.length - 1];
      requests.push(told(r));
      const stop = stops[lives.length - 1];
      if (stop !== undefined && "asked" in stop) {
        if (stop.asked.every((x) => requests.includes(x))) reached();
        if (stop.asked.includes(told(r))) await never;
      }
      await hold(r, w, lives.length);
      return answer(r, plan);
    },
  });
  worlds.push(w);
  const states: string[] = [];
  const head = w.box.git(w.repo)("rev-parse", "HEAD").trim();
  const ended = (): boolean => ["completed", "failed", "stopped"].includes(w.run()?.state ?? "");

  async function live(): Promise<void> {
    for (const stop of [...stops, null]) {
      const asked = new Promise<void>((done) => { reached = done; });
      if (stop !== null && "when" in stop) w.stopAt(stop);
      const pi = w.start();
      if (lives.length === 1) w.launch(pi, "Add a context flag");
      if (stop === null) await w.until("the end of the run", pi, ended);
      else {
        if ("asked" in stop) void asked.then(() => pi.child.kill("SIGKILL"));
        await w.until(`the stop ${JSON.stringify(stop)}`, pi, () => ended() || pi.child.exitCode !== null || pi.child.signalCode !== null);
        assert.ok(!ended(), `the run ended before the stop ${JSON.stringify(stop)}`);
        await pi.exited;
        lives.push([]);
      }
      states.push(w.run()?.state ?? "none");
    }
  }
  let timer: NodeJS.Timeout | undefined;
  const hangs = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("the run hangs")), HANGS_MS); });
  try {
    await Promise.race([live(), hangs]);
  } catch (e) {
    throw new Error(`life ${lives.length}: ${e instanceof Error ? e.message : String(e)}\n${w.log()}`, { cause: e });
  } finally {
    clearTimeout(timer);
  }
  return { w, requests: lives, states, head };
}

/** The result without the paths of its installation, and without the usage, which is compared apart. */
const essence = ({ usage: _u, launchDir: _d, overview: _o, ledger: _l, ...rest }: SdlcResult): object => rest;
/** How often each of `xs` occurs. */
const counted = (xs: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of [...xs].sort()) out[x] = (out[x] ?? 0) + 1;
  return out;
};

function nothingLeft({ box, repo }: World): void {
  const git = box.git(repo);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.deepEqual(git("for-each-ref", "--format=%(refname)").trimEnd().split("\n"), ["refs/heads/main", FEATURE]);
}

const GUARDIAN = "guardian:-:1.0";

describe("parallel slices under the real pi and the real pew", { concurrency: true }, () => {
  let whole: Promise<Played>;
  let cut: Promise<Played>;
  before(() => {
    // no answer to a green turn of the first wave until both slices are at theirs: they work at the same time
    const green = new Set<string>();
    whole = play([], async (r) => {
      const [step, id, at] = told(r).split(":");
      if (step !== "implement" || at !== "2.0" || !["left", "middle"].includes(id)) return;
      green.add(id);
      while (green.size < 2) await pause();
    });
    cut = play([
      { when: "after", args: "*commit -q -m *: Do left*" }, // in the first wave: left is committed, middle's model is silent, right has asked
      { asked: [GUARDIAN] }, // the wave is over, its consult has no answer
      { when: "after", args: "*update-ref*" }, // left has landed, nobody has heard of it
      { when: "quit", args: "*checkout*--detach*" }, // SIGTERM: the merged tree of middle is about to be checked
      { when: "before", args: "*cherry-pick*", in: "slice-middle" }, // the second wave: middle's tree has been reset to the tip, its work is not on it yet
      { asked: ["fix:middle:1.0", "implement:right:2.0"] }, // middle's rework and right's green turn are under way
    ], async (r, w, life) => {
      if (life > 1 || r.step !== "implement" || r.send !== 2 || r.calls > 0) return;
      if (about(r) === "middle") await new Promise(() => undefined);
      if (about(r) === "left") while (!(w.journaled("right-a0w0/turn") && w.requests.some((x) => told(x) === "implement:middle:2.0"))) await pause();
    });
    // a failure is each test's to report
    whole.catch(() => undefined);
    cut.catch(() => undefined);
  });
  after(async () => {
    await Promise.all(worlds.map((w) => w.close()));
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

  test("the same run, ended six times: the same commits and result, only what a model had not answered is asked again", async () => {
    const [a, b] = await Promise.all([whole, cut]);
    assert.deepEqual(b.states, ["running", "running", "running", "interrupted", "running", "running", "completed"]);
    // the slice whose commit it was, the landing (twice), the one slice of the second wave that has work to lose
    assert.deepEqual(b.w.kills(), ["slice-left", "integration", "integration", "slice-middle"]);
    const tip = (p: Played): string => p.w.box.git(p.w.repo)("rev-parse", FEATURE).trim();
    assert.equal(tip(b), tip(a));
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
    const { w, head } = await play([], () => Promise.resolve(), { slices: [sliceOf("base", [])], suiteCheck: SUITE }, [
      { name: "here", cmd: `test "$PWD" = "$(git rev-parse --show-toplevel)" && test "\${PWD##*/}" = work && test -z "$(cat)" && ${print()}` },
      { name: "secrets", cmd: print(finding, { ...finding, path: "README.md" }) },
    ]);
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

  // Two defects of finalize, older than the waves: the run ends failed, its work is safe. Of each, one run and two tests: what holds
  // today, and what should, a `todo`, which is reported and does not fail the check. A fix turns the first one red: take that out then,
  // and the `todo` off the second.
  for (const [where, args, message, todo] of [
    ["when the feature branch has just been made", "branch --no-track *",
      /^the feature branch sdlc\/add-a-context-flag was not created: git branch exited 128: fatal: a branch named 'sdlc\/add-a-context-flag' already exists\nskipped: removing the worktrees$/,
      "the `git branch` that runs again finds the branch and the run ends failed"],
    ["when a worktree has just been removed", "worktree remove *",
      /^openWorktree slice-base: WORKTREE_FAILED: ENOENT: no such file or directory, access '[^']*\/worktrees\/[0-9a-f]{16}'$/,
      "pew cannot open the removed worktree again (WORKTREE_FAILED) and the run ends failed"],
  ] as const) {
    let played: Promise<Played> | undefined;
    const cutOnce = (): Promise<Played> => (played ??= play([{ when: "after", args }], () => Promise.resolve(), { slices: [sliceOf("base", [])], suiteCheck: SUITE }));

    test(`a run of one slice, ended ${where}, fails with the known message, its work on the feature branch`, async () => {
      const { w, head } = await cutOnce();
      assert.deepEqual(w.kills(), ["work"]); // the owner's checkout
      const git = w.box.git(w.repo);
      assert.equal(git("log", "--format=%s", `${head}..${FEATURE}`), "sdlc(add-a-context-flag/base): Do base");
      assert.deepEqual(git("ls-tree", "-r", "--name-only", FEATURE).split("\n"), ["README.md", "src/base.txt", "test/base.sh"]);
      assert.equal(git("show", `${FEATURE}:src/base.txt`), "base ok");
      assert.equal(git("show", `${FEATURE}:test/base.sh`), "grep -q 'base ok' src/base.txt");
      assert.equal(w.result().status, "failed");
      assert.match(w.result().message, message);
    });

    test(`a run of one slice, ended ${where}, completes`, { todo }, async () => {
      const { w } = await cutOnce();
      assert.equal(w.result().status, "completed", w.result().message);
      nothingLeft(w);
    });
  }
});

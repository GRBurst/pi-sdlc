// A run that the installed build cannot continue, under the real pew and the real pi (0.5, resume.md D3; amendments A5, A6): its owner
// is asked in pi's own dialog. Kept, the run has lost nothing, whatever ends pi, and the version or the configuration that began it
// completes it as if nobody had asked. Ended, it says what the owner needs.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../../packages/pi-sdlc/src/adapter/activate.ts";
import { END, KEEP } from "../../packages/pi-sdlc/src/core/cannot-continue.ts";
import type { SdlcConfig } from "../../packages/pi-sdlc/src/core/config.ts";
import type { SdlcResult } from "../../packages/pi-sdlc/src/core/types.ts";
import { FEATURE, ONE_SLICE, answer, closeAll, counted, essence, nothingLeft, pause, play, tipOf } from "./play.ts";
import type { PlayOptions, Played } from "./play.ts";
import { SESSION, world } from "./world.ts";
import type { World } from "./world.ts";

const OTHER = "9.9.9";
const ACCEPTED = "*commit -q -m *: Do base*";
const PARTIAL = "sdlc/add-a-context-flag-partial";
const subjects = ({ w, head }: Played, ref: string): string[] => w.box.git(w.repo)("log", "--first-parent", "--reverse", "--format=%s", `${head}..${ref}`).trimEnd().split("\n");

describe("a run that this build cannot continue, under the real pi and the real pew", { concurrency: true }, () => {
  after(closeAll);
  /** The run of one slice that nobody stops. */
  const whole = play({ plan: ONE_SLICE });
  whole.catch(() => undefined); // each test's to report

  test("another version is installed: kept, over a SIGTERM and over a SIGKILL while the question is open, before the owner's checkpoints and after a slice; the version that began it completes the run", async () => {
    const versions = [OTHER, OTHER, VERSION, OTHER, VERSION];
    const cut = await play({
      plan: ONE_SLICE,
      stops: [
        { asked: ["brief:-:1.0"] }, // both checkpoints are still to come
        { owner: "keeps", by: "SIGTERM" },
        { owner: "is silent", by: "SIGKILL" },
        { when: "after", args: ACCEPTED },
        { owner: "escapes", by: "SIGTERM" },
      ],
      between: (w, life) => w.install(versions[life - 1]),
    });
    const [a, b] = [(await whole).w.result(), cut.w.result()];
    assert.deepEqual(cut.states, ["running", "interrupted", "running", "running", "interrupted", "completed"]);
    assert.deepEqual([cut.kept[1] === cut.kept[0], cut.kept[2] === cut.kept[0], cut.kept[4] === cut.kept[3]], [true, true, true], "the journal and the record are as they were");
    assert.deepEqual([1, 2, 4].map((i) => cut.requests[i]), [[], [], []]);
    assert.equal(b.status, "completed", b.message);
    assert.deepEqual(essence(b), essence(a));
    assert.equal(tipOf(cut), tipOf(await whole));
    assert.deepEqual(counted(cut.requests.flat().toSpliced(cut.requests[0].indexOf("brief:-:1.0"), 1)), counted((await whole).requests.flat()), "but for the brief, which had no answer");
    const paid = a.usage?.total;
    assert.ok(paid !== undefined);
    assert.deepEqual(b.usage?.total, { ...paid, agents: paid.agents + 1 }, "the brief that was killed counts as an agent, and nothing was paid for it");
    nothingLeft(cut.w);

    assert.deepEqual(cut.questions.map((q) => q.length), [0, 1, 1, 0, 1, 0]);
    for (const [text] of cut.questions.filter((q) => q.length > 0)) {
      for (const fact of [cut.w.run()?.runId ?? "?", `It was begun by pi-sdlc ${VERSION}.`, `pi-sdlc ${OTHER} is installed.`, `install pi-sdlc ${VERSION},`]) assert.ok(text.includes(fact), text);
    }
    const log = cut.w.logged();
    assert.deepEqual(log.map((m) => m.split(/ the run |: /)[0]), ["pi-sdlc cannot continue", "resumed", "pi-sdlc cannot continue", "resumed"], log.join("\n"));
    assert.match(log[0], /Until then it waits: nothing runs in it/);
    assert.match(log[1], /^resumed: \d+ recorded steps are taken over, the first new one is agent brief:-:0$/);
    assert.deepEqual((await whole).w.logged(), [], "a run that was never stopped has nothing to say");
  });

  test("another version is installed and the owner ends the run: failed with the facts, and the command it names lists the accepted slice", async () => {
    const played = await play({ plan: ONE_SLICE, stops: [{ when: "after", args: ACCEPTED }], between: (w) => w.install(OTHER), ends: true });
    const { w, requests, kept } = played;
    const r = w.result();
    assert.deepEqual([r.status, r.partialBranch, r.featureBranch, requests[1]], ["failed", null, null, []]);
    for (const fact of [`It was begun by pi-sdlc ${VERSION}.`, `pi-sdlc ${OTHER} is installed.`]) assert.ok(r.message.includes(fact), r.message);
    const command = /git branch --list .*$/.exec(r.message)?.[0] ?? "";
    assert.match(execFileSync("sh", ["-c", command], { cwd: w.repo, env: w.box.env, encoding: "utf8" }), /^pi-extensible-workflows\/\S+ sdlc\(add-a-context-flag\/base\): Do base$/m);
    assert.equal(JSON.stringify(kept[1]).includes("end-"), false, "no step ran");
  });

  /** Makes of the run what 0.4.0 would have left at the same point (its journal was read under this pew): a record without a version, and
   * pew's own entries alone, those of the agents and shells numbered through the run. The owner's answers are found by their names. */
  function asOf04({ box, run }: World): void {
    const launches = join(box.home, ".pi", "agent", "pi-sdlc", "launch");
    const call = join(launches, readdirSync(launches)[0], "call.json");
    const { version, ...rest } = JSON.parse(readFileSync(call, "utf8")) as Record<string, unknown>;
    assert.equal(version, VERSION);
    writeFileSync(call, JSON.stringify(rest));
    const file = join(run()?.dir ?? "", "journal.json");
    const journal = JSON.parse(readFileSync(file, "utf8")) as { completed: Record<string, { path: string; value: unknown }> };
    const counts: Record<string, number> = {};
    journal.completed = Object.fromEntries(Object.values(journal.completed).flatMap(({ path, value }) => {
      const kind = path.split("/")[0];
      if (kind === "function") return [];
      if (kind !== "agent" && kind !== "shell") return [[path, { path, value }]];
      counts[kind] = (counts[kind] ?? 0) + 1;
      const old = `${kind}/callsite%3Afunction%3Afunction%2FsdlcHybrid%2F1/occurrence%3A${String(counts[kind])}`;
      return [[old, { path: old, value }]];
    }));
    assert.deepEqual([counts.agent, Object.keys(journal.completed).filter((p) => p.startsWith("checkpoint/"))], [5, ["checkpoint/sdlc-approve-design", "checkpoint/sdlc-raise-critical"]]);
    writeFileSync(file, JSON.stringify(journal));
  }

  test("a run of 0.4, whose design the owner has approved: he is asked before the run can start again under this Yes with another design", async () => {
    const played = await play({
      plan: ONE_SLICE,
      stops: [{ when: "before", args: "*worktree add*" }, { owner: "keeps", by: "SIGTERM" }],
      between: (w, life) => life === 1 && asOf04(w),
      answers: (r, life) => (r.step === "brief" && life > 1 ? { tool: "workflow_result", args: { overview: "# Another design\n\nAC-1 and AC-2.\n" } } : undefined),
      ends: true,
    });
    const { w, requests, questions } = played;
    const r = w.result();
    assert.deepEqual([requests[1], requests[2], r.status, r.featureBranch], [[], [], "failed", null], r.message);
    for (const text of [questions[1][0], questions[2][0], r.message]) assert.match(text, /It was begun by pi-sdlc 0\.4 or older\./);
    assert.deepEqual(w.box.git(w.repo)("for-each-ref", "--format=%(refname)", "refs/heads/sdlc").trim(), "");
  });

  test("a typo in the config file made while the run was stopped; kept, and repaired: the run completes as the one that nobody stopped", async () => {
    const spoil = ({ box }: World): void => {
      const file = join(box.home, ".pi", "agent", "pi-sdlc", "config.json");
      writeFileSync(file, readFileSync(file, "utf8").slice(0, -1));
    };
    const cut = await play({
      plan: ONE_SLICE, stops: [{ when: "after", args: ACCEPTED }, { owner: "keeps", by: "SIGTERM" }],
      between: (w, life) => (life === 1 ? spoil(w) : w.configure(() => undefined)),
    });
    assert.deepEqual(cut.questions.map((q) => q.length), [0, 1, 0]);
    const [text] = cut.questions[1];
    assert.match(text, /^The configuration cannot be used: \/\S+\/pi-sdlc\/config\.json is not valid JSON: .+\.$/m);
    assert.deepEqual([cut.kept[1] === cut.kept[0], cut.requests[1]], [true, []]);
    assert.equal(cut.w.result().status, "completed", cut.w.result().message);
    assert.deepEqual(essence(cut.w.result()), essence((await whole).w.result()));
    assert.equal(tipOf(cut), tipOf(await whole));
    assert.deepEqual(counted(cut.requests.flat()), counted((await whole).requests.flat()));
    nothingLeft(cut.w);

    const { repo, box } = cut.w;
    box.git(repo)("branch", PARTIAL);
    const command = /git branch --list '\*.*$/m.exec(text)?.[0] ?? "";
    assert.equal(execFileSync("sh", ["-c", command], { cwd: repo, env: box.env, encoding: "utf8" }).trim(), PARTIAL);
  });

  const scoring = (cmd: string) => (c: SdlcConfig): void => void (c.workflows.hybrid.scoring.commands = [{ name: "mine", cmd }]);
  const NONE = `echo '{"version":1,"witnesses":[]}'`;
  interface Change extends Pick<PlayOptions, "stops" | "cfg"> {
    readonly now: (cfg: SdlcConfig) => void;
    readonly before: (cfg: SdlcConfig) => void;
    readonly differs: string;
    /** The partial branch when the owner ends the run. */
    readonly partial: string | null;
    /** What the run had to warn of until then. */
    readonly warnings: readonly string[];
  }
  const changes: Record<string, Change> = {
    "a scoring command was replaced": {
      stops: [{ when: "after", args: ACCEPTED }], cfg: scoring(NONE), now: scoring(`true; ${NONE}`), before: scoring(NONE),
      differs: "The record has shell score-command:-:0 where the run now asks for the same step with another command, text or place.", partial: null, warnings: [],
    },
    "the prefix of the feature branch was changed after it was made": {
      stops: [{ when: "before", args: "*worktree remove*" }], now: (c) => void (c.featureBranchPrefix = "feature/"), before: (c) => void (c.featureBranchPrefix = "sdlc/"),
      differs: "The record has shell branch:-:0 where the run now asks for the same step with another command, text or place.", partial: "feature/add-a-context-flag-partial", warnings: ["cleanup made no change"],
    },
  };
  for (const [name, { now, before, differs, partial, warnings, stops = [], cfg }] of Object.entries(changes)) {
    test(`${name}; kept, and changed back: the run completes as the one that nobody stopped`, async () => {
      const cut = await play({ plan: ONE_SLICE, cfg, stops: [...stops, { owner: "keeps", by: "SIGTERM" }], between: (w, life) => w.configure(life === 1 ? now : before) });
      assert.ok(cut.questions[1][0].includes(differs), cut.questions[1][0]);
      assert.deepEqual([cut.kept[1] === cut.kept[0], cut.requests[1]], [true, []]);
      assert.equal(cut.w.result().status, "completed", cut.w.result().message);
      assert.equal(tipOf(cut), tipOf(await whole));
      assert.deepEqual(counted(cut.requests.flat()), counted((await whole).requests.flat()));
      nothingLeft(cut.w);
    });

    test(`${name}; ended: failed, both steps are named, no model is asked, and the accepted slices that the run knew by then are kept`, async () => {
      const played = await play({ plan: ONE_SLICE, cfg, stops, between: (w) => w.configure(now), ends: true });
      const r = played.w.result();
      assert.equal(r.status, "failed");
      assert.ok(r.message.includes(differs) && r.message.includes("The configuration or the build changed since the run began."), r.message);
      assert.deepEqual([r.partialBranch, r.warnings], [partial, warnings]);
      if (partial !== null) assert.deepEqual(subjects(played, partial), ["sdlc(add-a-context-flag/base): Do base"]);
      assert.deepEqual(played.requests[1], []);
      assert.equal(played.w.box.git(played.w.repo)("rev-parse", "HEAD").trim(), played.head);
    });
  }

  describe("a step differs in a slice of the second wave", { concurrency: true }, () => {
    /** `middle` is at its second attempt there. */
    const every = (when: "first_attempt" | "every_attempt") => (c: SdlcConfig): void => {
      for (const gates of Object.values(c.workflows.hybrid.reviews)) for (const g of gates) if (g.name === "pre_review") g.when = when;
    };
    const FINALIZE = { when: "before", args: "*branch --no-track*" } as const;
    const DIFFERS = /The record has agent final_review:middle:1:1 where the run now asks for agent pre_review:middle:1:1\./;

    test("kept, and changed back: the run completes", async () => {
      const cut = await play({ stops: [FINALIZE, { owner: "keeps", by: "SIGKILL" }], between: (w, life) => w.configure(every(life === 1 ? "every_attempt" : "first_attempt")) });
      assert.match(cut.questions[1][0], DIFFERS);
      assert.deepEqual([cut.kept[1] === cut.kept[0], cut.requests[1], cut.requests[2]], [true, [], []]);
      assert.equal(cut.w.result().status, "completed", cut.w.result().message);
      assert.deepEqual(subjects(cut, FEATURE), ["(add-a-context-flag/base): Do base", ...["left", "middle", "right"].map((id) => `(add-a-context-flag): merge ${id}`)].map((x) => `sdlc${x}`));
      nothingLeft(cut.w);
    });

    test("ended: failed, and the slices accepted before the wave are on the partial branch", async () => {
      const played = await play({ stops: [FINALIZE], between: (w) => w.configure(every("every_attempt")), ends: true });
      const r = played.w.result();
      assert.equal(r.status, "failed");
      assert.match(r.message, DIFFERS);
      assert.match(played.questions[1][0], /^If you end it, the slices accepted before this step \(base, left\) also go on the branch sdlc\/add-a-context-flag-partial\.$/m);
      assert.deepEqual([r.partialBranch, r.warnings, r.slices.map((s) => s.id), played.requests[1]], [PARTIAL, [], ["base", "left"], []]);
      assert.deepEqual(subjects(played, PARTIAL), ["sdlc(add-a-context-flag/base): Do base", "sdlc(add-a-context-flag): merge left"]);
    });
  });

  test("two runs ask at once, and one of them again after the session was left and opened again in the same pi: no question is lost", { timeout: 600_000 }, async () => {
    let silent = true;
    const w: World = await world({
      cfg: (c) => void Object.assign(c.workflows.hybrid.concurrency, { local: 3, cloud: 3 }),
      script: async (r) => {
        while (silent && r.step === "brief") await pause();
        return answer(r, ONE_SLICE);
      },
    });
    try {
      const briefs = (): number => w.requests.filter((r) => r.step === "brief").length;
      const kill = async (pi: ReturnType<World["start"]>): Promise<void> => { pi.child.kill("SIGKILL"); await pi.exited; };
      const one = w.start();
      w.launch(one, "Add a context flag");
      await w.until("the first run's brief", one, () => briefs() === 1);
      await kill(one);
      const two = w.start(); // the first run goes on beside the session, which launches another
      await w.until("the first run's brief again", two, () => briefs() === 2);
      w.launch(two, "Add a second flag");
      await w.until("the second run's brief", two, () => briefs() === 3);
      await kill(two);
      silent = false;
      w.install(OTHER);

      const pi = w.start();
      await w.until("two questions", pi, () => pi.questions.length === 2);
      assert.deepEqual(pi.questions.map((q) => q.options), [[KEEP, END], [KEEP, END]]);
      const runOf = (title: string) => w.runs().find((r) => title.includes(r.runId));
      const [kept, ended] = pi.questions.map((q) => runOf(q.title)?.runId);
      assert.ok(kept !== undefined && ended !== undefined && kept !== ended);
      const stateOf = (id: string): string | undefined => w.runs().find((r) => r.runId === id)?.state;
      pi.answer(pi.questions[1], END);
      await w.until("the end of the one", pi, () => stateOf(ended) === "completed"); // so pew calls a run whose function returned
      pi.answer(pi.questions[0], KEEP);
      await w.until("the other waits", pi, () => w.logged(w.runs().find((r) => r.runId === kept)).length === 1);
      assert.equal(stateOf(kept), "running");

      pi.say({ type: "get_state", id: "where" });
      await w.until("the session's file", pi, () => pi.records.some((r) => r.id === "where"));
      const { data } = pi.records.find((r) => r.id === "where") as { data: { sessionFile: string; sessionId: string } };
      assert.equal(data.sessionId, SESSION);
      pi.say({ type: "new_session" });
      await w.until("the run is interrupted", pi, () => stateOf(kept) === "interrupted");
      pi.say({ type: "switch_session", sessionPath: data.sessionFile });
      await w.until("the question again", pi, () => pi.questions.length === 3);
      assert.equal(runOf(pi.questions[2].title)?.runId, kept);
      pi.answer(pi.questions[2], END);
      await w.until("the end of the other", pi, () => stateOf(kept) === "completed");
      const results = w.runs().map((r) => JSON.parse(readFileSync(join(r.dir, "result.json"), "utf8")) as SdlcResult);
      assert.deepEqual(results.map((r) => r.status), ["failed", "failed"]);
      assert.equal(briefs(), 3);
      pi.child.kill("SIGTERM");
      await pi.exited;
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}\n${w.log()}`, { cause: e });
    } finally {
      await w.close();
    }
  });
});

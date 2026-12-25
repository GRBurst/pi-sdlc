// A run that the installed build cannot continue, under the real pew and the real pi (0.5, resume.md D3; amendments A5, A6): its owner
// is asked in pi's own dialog. Kept, the run has lost nothing, whatever ends pi, and the version or the configuration that began it
// completes it as if nobody had asked. Ended, it says what the owner needs.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../../packages/pi-sdlc/src/adapter/activate.ts";
import { END, KEEP, otherVersion } from "../../packages/pi-sdlc/src/core/cannot-continue.ts";
import type { SdlcConfig } from "../../packages/pi-sdlc/src/core/config.ts";
import type { SdlcResult } from "../../packages/pi-sdlc/src/core/types.ts";
import { FEATURE, ONE_SLICE, answer, closeAll, counted, essence, nothingLeft, pause, play, term, tipOf } from "./play.ts";
import type { PlayOptions, Played } from "./play.ts";
import { SESSION, world } from "./world.ts";
import type { World } from "./world.ts";

const OTHER = "9.9.9";
/** The slice is committed; the partial branch is not made yet. */
const ACCEPTED = "*commit -q -m *: Do base*";
/** Every slice is accepted and on the partial branch. */
const FINALIZE = { when: "before", args: "*branch --no-track*" } as const;
const BASE = "sdlc(add-a-context-flag/base): Do base";
const PARTIAL = "sdlc/add-a-context-flag-partial";
const subjects = ({ w, head }: Played, ref: string): string[] => w.box.git(w.repo)("log", "--first-parent", "--reverse", "--format=%s", `${head}..${ref}`).trimEnd().split("\n");

const pasted = ({ w }: Pick<Played, "w">, command: string) => spawnSync("sh", ["-c", command], { cwd: w.repo, env: w.box.env, encoding: "utf8" });
/** The branches that the command in a text (the dialog has it on a line of its own) lists for the owner who runs it, each with the subject
 * of its last commit; of the run's own ones the root alone. */
const shown = (played: Pick<Played, "w">, text: string): string[] => {
  const command = /(?:^|`)(git branch -lv [^`\n]+)/m.exec(text)?.[1] ?? assert.fail(text);
  const lines = pasted(played, command).stdout.split("\n").filter((l) => l !== "");
  return lines.map((l) => l.slice(2).replace(/^(pi-extensible-workflows)\/\S+/, "$1").replace(/ +[0-9a-f]{7,} /, " "));
};
const OWN = "pi-extensible-workflows";
const NAME = "sdlc/add-a-context-flag";
/** Finalize has made the feature branch and deleted the partial one, and in a run of one slice its own branch, too. */
const DELETED = { when: "after", args: "*branch -D pi-ext*" } as const;
const REMOVES = { when: "before", args: "*worktree remove*" } as const;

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
        { asked: ["brief:-:1.0"], end: term }, // a quit with the run in the foreground (quit.ts); both checkpoints are still to come
        { owner: "keeps", by: "SIGTERM" },
        { owner: "is silent", by: "SIGKILL" },
        { when: "after", args: ACCEPTED },
        { owner: "escapes", by: "SIGTERM" },
      ],
      between: (w, life) => w.install(versions[life - 1]),
    });
    const [a, b] = [(await whole).w.result(), cut.w.result()];
    assert.deepEqual(cut.states, ["interrupted", "interrupted", "running", "running", "interrupted", "completed"]);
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

  test("another version is installed and the owner ends the run: failed with the facts, the partial branch as it was, and the commands show the accepted slice", async () => {
    const played = await play({ plan: ONE_SLICE, stops: [FINALIZE], between: (w) => w.install(OTHER), ends: true });
    const { w, requests, kept } = played;
    const r = w.result();
    assert.deepEqual([r.status, r.partialBranch, r.featureBranch, requests[1]], ["failed", null, null, []]);
    for (const fact of [`It was begun by pi-sdlc ${VERSION}.`, `pi-sdlc ${OTHER} is installed.`]) assert.ok(r.message.includes(fact), r.message);
    assert.deepEqual(shown(played, r.message), [`${OWN} ${BASE}`, `${PARTIAL} ${BASE}`]);
    assert.deepEqual(shown(played, played.questions[1][0]), shown(played, r.message));
    assert.deepEqual(subjects(played, PARTIAL), [BASE]);
    assert.equal(JSON.stringify(kept[1]).includes("end-"), false, "no step ran");
  });

  function withoutVersion({ box }: World): void {
    const launches = join(box.home, ".pi", "agent", "pi-sdlc", "launch");
    const call = join(launches, readdirSync(launches)[0], "call.json");
    const { version, ...rest } = JSON.parse(readFileSync(call, "utf8")) as Record<string, unknown>;
    assert.equal(version, VERSION);
    writeFileSync(call, JSON.stringify(rest));
  }

  /** Makes of the run what 0.4.0 would have left at the same point (its journal was read under this pew): a record without a version, and
   * pew's own entries alone, those of the agents and shells numbered through the run. The owner's answers are found by their names. */
  function asOf04(w: World): void {
    const { run } = w;
    withoutVersion(w);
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
    assert.deepEqual(shown(cut, text), [`${NAME} ${BASE}`]);
  });

  const scoring = (cmd: string) => (c: SdlcConfig): void => void (c.workflows.hybrid.scoring.commands = [{ name: "mine", cmd }]);
  const NONE = `echo '{"version":1,"witnesses":[]}'`;
  /** The code of the slice has 299 lines. */
  const long: PlayOptions["answers"] = (r) =>
    r.step === "implement" && r.send > 1 && r.calls === 0
      ? { tool: "write", args: { path: "src/base.txt", content: ["base ok", ...Array.from({ length: 298 }, (_, i) => `line ${String(i)}`), ""].join("\n") } }
      : undefined;
  const chunks = (n: number) => (c: SdlcConfig): void => void (c.review.chunkLines = n);
  const LAST_CHUNK = "pre_review:base:1.0#3";
  interface Change extends Pick<PlayOptions, "stops" | "cfg" | "answers"> {
    readonly now: (cfg: SdlcConfig) => void;
    readonly before: (cfg: SdlcConfig) => void;
    readonly differs: string;
    /** The partial branch when the owner ends the run. */
    readonly partial: string | null;
    /** What the command of the result's message shows then. */
    readonly shows: readonly string[];
    /** What pi was killed over, so that it is asked again. */
    readonly twice?: string;
  }
  const changes: Record<string, Change> = {
    "a scoring command was replaced": {
      stops: [{ when: "after", args: ACCEPTED }], cfg: scoring(NONE), now: scoring(`true; ${NONE}`), before: scoring(NONE),
      differs: "The record has shell score-command:-:0 where the run now asks for the same step with another command, text or place.", partial: null, shows: [`${OWN} ${BASE}`],
    },
    "the prefix of the feature branch was changed after it was made": {
      stops: [REMOVES], now: (c) => void (c.featureBranchPrefix = "feature/"), before: (c) => void (c.featureBranchPrefix = "sdlc/"),
      differs: "The record has shell keep:base:0 where the run now asks for the same step with another command, text or place.", partial: "feature/add-a-context-flag-partial",
      shows: ["feature/add-a-context-flag-partial", OWN, NAME].map((x) => `${x} ${BASE}`),
    },
    "a review was cut into other chunks, two of three reviewed": {
      stops: [{ asked: [LAST_CHUNK] }], answers: long, cfg: chunks(100), now: chunks(150), before: chunks(100), twice: LAST_CHUNK,
      differs: "The record has agent pre_review:base:0:1 where the run now asks for the same step with another command, text or place.", partial: null, shows: [`${OWN} ${OWN} runtime snapshot`],
    },
  };
  for (const [name, { now, before, differs, partial, shows, twice, stops = [], cfg, answers }] of Object.entries(changes)) {
    test(`${name}; kept, and changed back: the run completes as the one that nobody stopped`, async () => {
      const undisturbed = answers === undefined ? whole : play({ plan: ONE_SLICE, cfg, answers });
      const cut = await play({ plan: ONE_SLICE, cfg, answers, stops: [...stops, { owner: "keeps", by: "SIGTERM" }], between: (w, life) => w.configure(life === 1 ? now : before) });
      assert.ok(cut.questions[1][0].includes(differs), cut.questions[1][0]);
      assert.deepEqual([cut.kept[1] === cut.kept[0], cut.requests[1]], [true, []]);
      assert.equal(cut.w.result().status, "completed", cut.w.result().message);
      assert.equal(tipOf(cut), tipOf(await undisturbed));
      assert.deepEqual(counted(cut.requests.flat()), counted([...(await undisturbed).requests.flat(), ...(twice === undefined ? [] : [twice])]));
      nothingLeft(cut.w);
    });

    test(`${name}; ended: failed, both steps are named, no model is asked, and the accepted slices that the run knew by then are kept`, async () => {
      const played = await play({ plan: ONE_SLICE, cfg, answers, stops, between: (w) => w.configure(now), ends: true });
      const r = played.w.result();
      assert.equal(r.status, "failed");
      assert.ok(r.message.includes(differs) && r.message.includes("The configuration or the build changed since the run began."), r.message);
      assert.deepEqual([r.partialBranch, r.warnings], [partial, []]);
      if (partial !== null) assert.deepEqual(subjects(played, partial), [BASE]);
      assert.deepEqual(shown(played, r.message), shows);
      assert.deepEqual(played.requests[1], []);
      assert.equal(played.w.box.git(played.w.repo)("rev-parse", "HEAD").trim(), played.head);
    });
  }

  describe("a step differs in a slice of the second wave", { concurrency: true }, () => {
    /** `middle` is at its second attempt there. */
    const every = (when: "first_attempt" | "every_attempt") => (c: SdlcConfig): void => {
      for (const gates of Object.values(c.workflows.hybrid.reviews)) for (const g of gates) if (g.name === "pre_review") g.when = when;
    };
    const ALL = ["(add-a-context-flag/base): Do base", ...["left", "middle", "right"].map((id) => `(add-a-context-flag): merge ${id}`)].map((x) => `sdlc${x}`);
    const DIFFERS = /The record has agent final_review:middle:1:1 where the run now asks for agent pre_review:middle:1:1\./;

    test("kept, and changed back: the run completes", async () => {
      const cut = await play({ stops: [FINALIZE, { owner: "keeps", by: "SIGKILL" }], between: (w, life) => w.configure(every(life === 1 ? "every_attempt" : "first_attempt")) });
      assert.match(cut.questions[1][0], DIFFERS);
      assert.deepEqual([cut.kept[1] === cut.kept[0], cut.requests[1], cut.requests[2]], [true, [], []]);
      assert.equal(cut.w.result().status, "completed", cut.w.result().message);
      assert.deepEqual(subjects(cut, FEATURE), ALL);
      nothingLeft(cut.w);
    });

    test("ended: failed; the partial branch, further on than the replay had come, holds the slices accepted before the wave and stays where it is", async () => {
      const played = await play({ stops: [FINALIZE], between: (w) => w.configure(every("every_attempt")), ends: true });
      const r = played.w.result();
      assert.equal(r.status, "failed");
      assert.match(r.message, DIFFERS);
      assert.match(played.questions[1][0], /^Ending it brings the slices accepted before this step \(base, left\) to the partial branch sdlc\/add-a-context-flag-partial, unless it or the feature branch sdlc\/add-a-context-flag holds them; /m);
      assert.deepEqual([r.partialBranch, r.warnings, r.slices.map((s) => s.id), played.requests[1]], [PARTIAL, [], ["base", "left"], []]);
      assert.deepEqual(subjects(played, PARTIAL), ALL);
      assert.deepEqual(shown(played, r.message).filter((x) => !x.startsWith(OWN)), [`${PARTIAL} ${ALL[3]}`]);
    });

    test("ended after finalize made the feature branch: no partial branch is made beside it, and the result names the one that holds everything", async () => {
      const played = await play({ stops: [REMOVES], between: (w) => w.configure(every("every_attempt")), ends: true });
      const r = played.w.result();
      assert.equal(r.status, "failed");
      assert.match(r.message, DIFFERS);
      assert.deepEqual([r.featureBranch, r.partialBranch, r.warnings, r.slices.map((s) => s.id), played.requests[1]], [NAME, null, [], ["base", "left"], []]);
      assert.deepEqual(subjects(played, NAME), ALL);
      assert.deepEqual(shown(played, r.message).filter((x) => !x.startsWith(OWN)), [`${NAME} ${ALL[3]}`]);
    });

    test("begun by 0.4 or older: the two lines of the question make a branch of the owner's own that holds every slice", async () => {
      const played = await play({ stops: [FINALIZE], between: withoutVersion, ends: true });
      const [question] = played.questions[1];
      const lines = /^own\(\) .*\ngit branch my-.*$/m.exec(question)?.[0] ?? assert.fail(question);
      const made = pasted(played, lines);
      assert.deepEqual([made.status, made.stdout, made.stderr], [0, "", ""]);
      assert.deepEqual(subjects(played, `my-${played.w.run()?.runId.slice(0, 8) ?? "?"}`), ALL);
    });
  });

  for (const [what, now] of [["another version is installed", (w: World) => w.install(OTHER)], ["a step differs before the first slice was accepted", (w: World) => w.configure(scoring("true"))]] as const) {
    test(`${what}, and the run had been stopped after finalize removed its worktree and branch: ended, the owner is shown the feature branch`, async () => {
      const played = await play({ plan: ONE_SLICE, stops: [DELETED], between: now, ends: true });
      const r = played.w.result();
      assert.deepEqual([r.status, r.partialBranch, r.warnings], ["failed", null, []]);
      for (const text of [played.questions[1][0], r.message]) {
        assert.deepEqual(shown(played, text), [`${NAME} ${BASE}`]);
        assert.ok(text.includes("Look first at the feature branch, which ends in /add-a-context-flag:"), text);
      }
    });
  }

  test("pi's dialog breaks no command in a terminal of 80 columns, also for the longest slug", async () => {
    const { Text } = (await import(join(process.env.MODULES ?? "", "@earendil-works", "pi-tui", "dist", "index.js"))) as { Text: new (text: string, x: number, y: number) => { render(width: number): string[] } };
    const { dialog } = otherVersion({ slug: "a".repeat(40), runId: "3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d", begun: null, installed: OTHER });
    const commands = dialog.split("\n").filter((l) => /^(git |own\(\))/.test(l));
    assert.equal(commands.length, 3);
    const drawn = new Text(dialog, 1, 0).render(80).map((l) => l.trim()); // as pi's selector draws its title
    for (const command of commands) assert.ok(drawn.includes(command), drawn.join("\n"));
  });

  // the nix check gives a terminal; a sandbox may refuse one
  test("in a terminal: Enter keeps the run, Ctrl-C twice quits pi; the run is offered again, and the version that began it completes it", { skip: process.env.TERMINAL === undefined && "no terminal", timeout: 600_000 }, async () => {
    let silent = true;
    const w = await world({ approve: (prompt) => !prompt.includes("critical"), script: (r) => (silent ? new Promise(() => undefined) : answer(r, ONE_SLICE)) });
    try {
      const one = w.start();
      w.launch(one, "Add a context flag");
      await w.until("a request", one, () => w.requests.length > 0);
      term(one, w);
      await one.exited;
      const [kept, asked] = [w.kept(), w.requests.length];
      w.install(OTHER);

      const t = w.terminal();
      for (const text of ["pi-sdlc cannot continue the run add-a-context-flag", `pi-sdlc ${OTHER} is installed.`, KEEP, END]) await t.sees(text);
      assert.deepEqual(w.logged(), []);
      t.type("\r");
      while (w.logged().length === 0) await pause();
      assert.equal(w.run()?.state, "running");
      t.type("\x03\x03");
      await t.exited;
      assert.deepEqual([w.run()?.state, w.kept() === kept, w.requests.length], ["interrupted", true, asked]);

      w.install(VERSION);
      silent = false;
      const pi = w.start();
      await w.until("the end of the run", pi, () => ["completed", "failed", "stopped"].includes(w.run()?.state ?? ""));
      assert.deepEqual([w.offered().length, w.result().status], [2, "completed"], w.result().message);
    } finally {
      await w.close();
    }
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

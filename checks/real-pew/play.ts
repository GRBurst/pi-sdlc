// A run in a world of its own (world.ts), ended and resumed as a list of stops says, and what is compared of two such runs. The plan:
// a foundation slice, then three that do not depend on each other. `right` asks a question and `middle` breaks `left`'s test once
// they are merged, so both go on in a second wave.
import assert from "node:assert/strict";
import { overviewOf } from "../../packages/pi-sdlc/test/support/overview-fixture.ts";
import { designOf, s1Ruling, slice } from "../../packages/pi-sdlc/test/support/sim.ts";
import type { SdlcConfig } from "../../packages/pi-sdlc/src/core/config.ts";
import type { SdlcResult, TddPlan } from "../../packages/pi-sdlc/src/core/types.ts";
import { LOOKS_MS, world } from "./world.ts";
import type { Answer, GitStop, Pi, Request, World } from "./world.ts";

export const SUITE = 'for t in test/*.sh; do [ -e "$t" ] || continue; sh "$t" || exit 1; done';
export const sliceOf = (id: string, dependsOn: string[]) => slice(id, { files: [`src/${id}.txt`], tests: [`test/${id}.sh`], check: `sh test/${id}.sh`, estImplLines: 1, dependsOn });
export const PLAN: TddPlan = { slices: [sliceOf("base", []), ...["left", "middle", "right"].map((id) => sliceOf(id, ["base"]))], suiteCheck: SUITE };
export const ONE_SLICE: TddPlan = { slices: [sliceOf("base", [])], suiteCheck: SUITE };
export const FEATURE = "refs/heads/sdlc/add-a-context-flag";
export const PARTIAL = "sdlc/add-a-context-flag-partial";

/** The slice a worker's or a reviewer's prompt is about. */
export const about = (r: Request): string => (["implement", "fix", "pre_review", "final_review"].includes(r.step) ? /(?:src|test)\/([a-z]+)\.(?:txt|sh)/.exec(r.prompt)?.[1] ?? "?" : "-");
/** A request in short: the step, the slice, which send of its session, how many tools that send has called, and which chunk of a diff
 * that has several. */
export function told(r: Request): string {
  const chunk = /^# review gate .*: chunk (\d+)\/(?!1$)\d+$/m.exec(r.prompt)?.[1];
  return `${r.step}:${about(r)}:${r.send}.${r.calls}${chunk === undefined ? "" : `#${chunk}`}`;
}

const result = (value: unknown): Answer => ({ tool: "workflow_result", args: value });
const QUESTION = { id: "unit", blocking: true, kind: "gap", question: "Seconds or milliseconds?", evidence: "", proposedDefault: "seconds" };
const RESUMED = "An earlier session of this attempt asked these questions";

/** What the models say. */
export function answer(r: Request, plan: TddPlan): Answer {
  switch (r.step) {
    case "design": return result(designOf("standard"));
    case "brief": return result({ overview: overviewOf() });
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

/** How pi is made to end; without one it is killed. */
export type End = (pi: Pi, w: World) => unknown;
/** pi ends once the models have been asked all of this (`told`); they never answer it. */
export interface AskedStop { readonly asked: readonly string[]; readonly end?: End }
/** pi ends once the owner has been asked a question that says this; it stays open. */
export interface QuestionStop { readonly question: string; readonly end?: End }
/** The owner is asked about the run, which this pi cannot continue, and keeps it, or leaves the question open; then pi gets the signal. */
export interface OwnerStop {
  readonly owner: "keeps" | "escapes" | "is silent";
  readonly by: "SIGTERM" | "SIGKILL";
}
export type Stop = GitStop | AskedStop | QuestionStop | OwnerStop;
/** An orderly end, as by `kill`. */
export const term: End = (pi) => pi.child.kill("SIGTERM");

export interface Played {
  readonly w: World;
  /** What the models were asked (`told`), by the life of pi. */
  readonly requests: string[][];
  /** The run's state in pew at the end of each life. */
  readonly states: string[];
  /** What a resume reads (`World.kept`), at the end of each life. */
  readonly kept: string[];
  /** The questions about the run, by the life of pi. */
  readonly questions: string[][];
  readonly head: string;
}

export interface PlayOptions {
  /** Files committed into the repository before the first launch (a `.pi-sdlc/checks.json`, say). */
  readonly files?: Readonly<Record<string, string>>;
  /** Each ends one pi; a new one resumes the run. */
  readonly stops?: readonly Stop[];
  /** Delays an answer; what it throws fails the run at once. */
  readonly hold?: (r: Request, w: World, life: number) => Promise<void>;
  /** Answers in place of the script. */
  readonly answers?: (r: Request, life: number) => Answer | undefined;
  readonly plan?: TddPlan;
  readonly cfg?: (cfg: SdlcConfig) => void;
  /** Changes the installation while the run is stopped, after its `life` (from 1). */
  readonly between?: (w: World, life: number) => void;
  /** In the last life the owner is asked about the run and ends it. */
  readonly ends?: boolean;
  /** The owner's choice in a list that is no question of the run. */
  readonly choose?: (options: readonly string[], w: World) => string;
}

/** Between two looks at something; it keeps no process alive. */
export const pause = (): Promise<void> => new Promise((done) => void setTimeout(done, 20).unref());
export const until = async (holds: () => boolean): Promise<void> => {
  for (const begun = Date.now(); !holds(); await pause()) if (Date.now() - begun > 2 * LOOKS_MS) throw new Error(`still waiting for: ${String(holds)}`);
};
export const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const worlds: World[] = [];
export const closeAll = async (): Promise<void> => void (await Promise.all(worlds.splice(0).map((w) => w.close())));
/** A run that hangs fails, with its log. It measures nothing: a run takes seconds, or minutes on a busy machine. */
const HANGS_MS = 1_200_000;

export async function play({ files, stops = [], hold, answers, plan = PLAN, cfg, between, ends = false, choose }: PlayOptions = {}): Promise<Played> {
  const lives: string[][] = [[]];
  let reached: () => void = () => undefined;
  let broke: (e: unknown) => void = () => undefined;
  const broken = new Promise<never>((_, fail) => { broke = fail; });
  broken.catch(() => undefined);
  const never = new Promise<void>(() => undefined);
  const w: World = await world({
    ...(files === undefined ? {} : { files }),
    cfg: (c) => {
      Object.assign(c.workflows.hybrid.concurrency, { local: 3, cloud: 3 });
      cfg?.(c);
    },
    approve: (prompt) => {
      const stop = stops[lives.length - 1];
      if (stop === undefined || !("question" in stop) || !prompt.includes(stop.question)) return !prompt.includes("critical");
      reached();
      return undefined;
    },
    ...(choose === undefined ? {} : { choose: (options) => choose(options, w) }),
    script: async (r) => {
      const requests = lives[lives.length - 1];
      requests.push(told(r));
      const stop = stops[lives.length - 1];
      if (stop !== undefined && "asked" in stop) {
        if (stop.asked.every((x) => requests.includes(x))) reached();
        if (stop.asked.includes(told(r))) await never;
      }
      await hold?.(r, w, lives.length).catch((e: unknown) => (broke(e), never));
      return answers?.(r, lives.length) ?? answer(r, plan);
    },
  });
  worlds.push(w);
  const states: string[] = [];
  const kept: string[] = [];
  const questions: string[][] = [];
  const head = w.box.git(w.repo)("rev-parse", "HEAD").trim();
  /** A run that a quit cuts is `stopped` for a moment, in the life that launched it. */
  const ended = (): boolean => ["completed", "failed", ...(lives.length > 1 ? ["stopped"] : [])].includes(w.run()?.state ?? "");

  /** Plays the owner who is asked about the run. */
  async function owner(pi: Pi, does: OwnerStop["owner"] | "ends"): Promise<void> {
    await w.until("the question about the run", pi, () => pi.questions.length > 0);
    const [question] = pi.questions;
    const before = w.logged().length;
    if (does === "is silent") return;
    pi.answer(question, does === "escapes" ? undefined : question.options[does === "keeps" ? 0 : 1]);
    if (does !== "ends") await w.until("the line in the log", pi, () => w.logged().length > before);
  }

  async function live(): Promise<void> {
    for (const stop of [...stops, null]) {
      const asked = new Promise<void>((done) => { reached = done; });
      if (stop !== null && "when" in stop) w.stopAt(stop);
      const pi = w.start();
      if (lives.length === 1) w.launch(pi, "Add a context flag");
      if (stop === null) await Promise.all([w.until("the end of the run", pi, ended), ends ? owner(pi, "ends") : undefined]);
      else {
        if ("owner" in stop) void owner(pi, stop.owner).then(() => pi.child.kill(stop.by), () => undefined); // pi's end is reported below
        else if (!("when" in stop)) void asked.then(() => (stop.end === undefined ? pi.child.kill("SIGKILL") : stop.end(pi, w)));
        await w.until(`the stop ${JSON.stringify(stop)}`, pi, () => ended() || pi.child.exitCode !== null || pi.child.signalCode !== null);
        assert.ok(!ended(), `the run ended before the stop ${JSON.stringify(stop)}`);
        await pi.exited;
        between?.(w, lives.length);
        lives.push([]);
      }
      states.push(w.run()?.state ?? "none");
      kept.push(w.kept());
      questions.push(pi.questions.map((q) => q.title));
    }
  }
  let timer: NodeJS.Timeout | undefined;
  const hangs = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("the run hangs")), HANGS_MS); });
  try {
    await Promise.race([live(), hangs, broken]);
  } catch (e) {
    throw new Error(`life ${lives.length}: ${e instanceof Error ? e.message : String(e)}\n${w.log()}`, { cause: e });
  } finally {
    clearTimeout(timer);
  }
  return { w, requests: lives, states, kept, questions, head };
}

/** The result without the paths of its installation, and without the usage, which is compared apart. */
export const essence = ({ usage: _u, launchDir: _d, overview: _o, ledger: _l, ...rest }: SdlcResult): object => rest;
/** How often each of `xs` occurs. */
export const counted = (xs: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of [...xs].sort()) out[x] = (out[x] ?? 0) + 1;
  return out;
};
export const tipOf = ({ w }: Pick<Played, "w">): string => w.box.git(w.repo)("rev-parse", FEATURE).trim();

/** The run was cut and went on to the end of `whole`, which nobody stopped, and only `again` was asked twice. */
export function asWhole(whole: Played, cut: Pick<Played, "w" | "requests">, again: readonly string[]): void {
  const [one, two] = [whole.w.result(), cut.w.result()];
  assert.equal(two.status, "completed", two.message);
  assert.deepEqual(essence(two), essence(one));
  assert.equal(tipOf(cut), tipOf(whole));
  assert.deepEqual(counted(cut.requests.flat()), counted([...whole.requests.flat(), ...again]));
  assert.deepEqual({ ...two.usage?.total, agents: 0 }, { ...one.usage?.total, agents: 0 });
  nothingLeft(cut.w);
}

/** The slices whose code is on the partial branch, or null when there is none. */
export function onPartial({ box, repo }: World): string[] | null {
  const r = box.sh(`git ls-tree -r --name-only refs/heads/${PARTIAL} -- src`, repo);
  return r.status === 0 ? r.stdout.trimEnd().split("\n").map((x) => x.replace(/^src\/(.*)\.txt$/, "$1")) : null;
}

export function nothingLeft({ box, repo }: World): void {
  const git = box.git(repo);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.deepEqual(git("for-each-ref", "--format=%(refname)").trimEnd().split("\n"), ["refs/heads/main", FEATURE]);
}

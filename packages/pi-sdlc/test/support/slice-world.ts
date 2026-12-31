// A whole run of the registered function `sdlcHybrid` in a scripted world (M6.29): the real core machine, the real run loop and
// the real record and interpreter over a fake pew context; only what pew and the repository would answer is scripted, by effect. The
// record is wrapped to see which effect is asked for, so that the fake ctx's own answer to a send, a shell or a checkpoint is the
// simulated world's (`happyWorld` of sim.ts, then the test's `policy`); `writeFiles` is real, into a scratch directory (the launch
// dir, the ledger, the proposals). Every effect that runs is logged with the scope the fake ctx was in.
// Two kinds of context: the plain fake ctx, and `pewProcess` (fake-pew.ts: a journal that outlives a KILL, the setup hook), so
// that a crash or an orderly shutdown and a cold resume run the same world in a second process. `deps.launches.consume` always answers ok, so G2's
// cold-resume refusals (the launch store) are not exercised here; M6.28b's tests cover them. `run` closes the ctx it used when the
// function returns, as pew does. The branches of a wave run at the same time: which effect is in flight is async-local, as the scopes of
// the fake ctx are, and what the integration branch holds is the disk's (`IntegrationRepo`). Test support only.
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { makeContextTokenEntries } from "../../src/adapter/context-tokens.ts";
import type { ContextTokenEntries } from "../../src/adapter/context-tokens.ts";
import { EFFECT_FUNCTION, makeEffectRecord } from "../../src/adapter/effect-record.ts";
import { makeInterpreter } from "../../src/adapter/interpreter.ts";
import { makeOwnerQuestion } from "../../src/adapter/owner-question.ts";
import { makeBudgetMarks, makeTurnBudgetHook } from "../../src/adapter/turn-budget.ts";
import { makeSdlcHybrid } from "../../src/adapter/workflow.ts";
import type { SdlcHybridDeps, WorkflowContext, WorktreeRef } from "../../src/adapter/workflow.ts";
import { END, KEEP } from "../../src/core/cannot-continue.ts";
import type { SdlcConfig } from "../../src/core/config.ts";
import type { Machine } from "../../src/core/machine.ts";
import type { Effect, EffectResult, RunInput, SdlcResult, TddPlan } from "../../src/core/types.ts";
import { defaultConfig } from "./config-fixture.ts";
import { makeFakeCtx, workflowError } from "./fake-ctx.ts";
import type { FakeCall, FakeCtx } from "./fake-ctx.ts";
import { invokeFunction, pewProcess, sendEvents } from "./fake-pew.ts";
import type { ChildAnswer, ChildSend, PewDisk, PewProcessLog } from "./fake-pew.ts";
import { HEAD, baseInput, designOf, happyWorld, keyOf, slice } from "./sim.ts";
import type { Policy } from "./sim.ts";
import { IntegrationRepo } from "./wave-sim.ts";

export const ALPHA = "slice-alpha";
export const BETA = "slice-beta";
export const GAMMA = "slice-gamma";
export const INTEGRATION = "integration";
const HEX: Record<string, string> = { [ALPHA]: "a1a1a1a1a1a1a1a1", [BETA]: "b2b2b2b2b2b2b2b2", [GAMMA]: "c3c3c3c3c3c3c3c3", [INTEGRATION]: "d4d4d4d4d4d4d4d4" };
/** The integration branch of a repository that outlives a process. */
const repos = new WeakMap<PewDisk, IntegrationRepo>();
function repoOf(disk: PewDisk | undefined): IntegrationRepo {
  const repo = (disk === undefined ? undefined : repos.get(disk)) ?? new IntegrationRepo(HEAD);
  if (disk !== undefined) repos.set(disk, repo);
  return repo;
}

/** What a process has left on `disk`, for one more process that goes on from there. */
export function copyOf(disk: PewDisk): PewDisk {
  const { removed } = disk.repository;
  const copy = structuredClone({ ...disk, repository: { removed } });
  repos.set(copy, repoOf(disk).copy());
  return copy;
}

/** pew's `{path, branch}` for each slice scope and the integration's of run `runId`, below `tmp` (U6: `<worktreeRoot>/<16 hex>`, `pi-extensible-workflows/<runId>/<16 hex>`). */
export const refsOf = (tmp: string, runId = "r1"): Record<string, WorktreeRef> =>
  Object.fromEntries(Object.entries(HEX).map(([name, hex]) => [name, { path: join(tmp, "wt", hex), branch: `pi-extensible-workflows/${runId}/${hex}` }]));

/** The run's promise when pi was killed. */
export class Killed extends Error {}

/** One effect that ran, or a phase: the scope the fake ctx was in while it ran (null: outside every scope) and its result. */
export interface Interpreted {
  readonly effect: Effect;
  readonly scope: string | null;
  readonly result: EffectResult;
}

export interface WorldOptions {
  /** A scratch directory: the launch dir, the worktrees and the config live below it. */
  readonly tmp: string;
  readonly runId?: string;
  /** Consulted before the happy world, by effect (as `sim.runScripted`'s policy). */
  readonly policy?: Policy;
  readonly cfg?: SdlcConfig;
  readonly plan?: TddPlan;
  /** What `withWorktree` answers for a scope's `entry`-th entry (1-based); undefined: the fixed ref of the scope. */
  readonly ref?: (name: string, entry: number) => WorktreeRef | undefined;
  /** pi is KILLed right after the `n`-th effect that ran (1-based), before it is recorded: `run` rejects with `Killed`, and nothing
   * runs any more. What pew itself has journaled of the effect stays. */
  readonly killAfter?: (effect: Effect, n: number) => boolean;
  /** The same right after the `n`-th effect was recorded, or answered from the record. */
  readonly killRecorded?: (effect: Effect, n: number, replayed: boolean) => boolean;
  /** pi shuts down in an orderly way during this effect, named as `effects()` does without the scope, or this scope entry (`withWorktree <name>`);
   * `nth` (0-based) counts its like. The run's signal aborts and pew cancels the call in flight, a shell just after its work was done and before
   * pew journaled it (the worst case, `pew:execution.ts:521`); an effect that is no pew call ends as it would.
   * For a pew process. */
  readonly interruptAt?: (at: string, nth: number) => boolean;
  /** A scripted machine instead of the real one (the loop alone, over this world's answers). */
  readonly machine?: Machine;
  /** The version of this build (default "1.0.0") and of the one that began the run (default: this one). */
  readonly version?: string;
  readonly begun?: string | null;
  /** The text of the config file, in place of `cfg`; null: it cannot be read. */
  readonly configText?: string | null;
  /** The full suite the run names as `finalCheck` in its call; absent: the run names none. */
  readonly finalCheck?: string;
  /** The owner's answer about a run that cannot go on. After "keep" pi shuts down once the run waits: `run` rejects with `CANCELLED`.
   * For a pew process. Absent: the owner is not to be asked. */
  readonly owner?: "keep" | "end";
  /** A pew process on a disk that outlives it (the journal): the context is `pewProcess`'s. Absent: the plain fake ctx. */
  readonly pew?: { readonly disk: PewDisk; readonly name: string };
}

/** All that a disk holds, to be compared. */
export const keptOn = (disk: PewDisk): string =>
  JSON.stringify([[...disk.record], [...disk.journal], [...disk.prepared], [...disk.shells], disk.completed, [...disk.repository.removed]]);

export interface World {
  readonly input: RunInput;
  readonly refs: Record<string, WorktreeRef>;
  /** `<agentDir>/pi-sdlc/launch/<nonce>`: where the ledger, the proposals and the contextTokens record land. */
  readonly launchDir: string;
  readonly ctx: FakeCtx;
  readonly interpreted: Interpreted[];
  /** Every effect but a phase in the order it was asked for, with its outcome, which is the record's or a live one. */
  readonly asked: { readonly effect: Effect; readonly result: EffectResult; readonly replayed: boolean }[];
  /** The setup hook's guardian contexts: one store per process, as `activate` makes it. */
  readonly entries: ContextTokenEntries;
  /** The dialogs the owner saw. */
  readonly questions: string[];
  readonly deps: SdlcHybridDeps;
  readonly fn: ReturnType<typeof makeSdlcHybrid>;
  /** Present for a pew process. */
  readonly log: PewProcessLog | undefined;
  /** Another fake ctx on the same world (the plain kind), as pew makes one per invocation of the function. */
  newCtx(): FakeCtx;
  /** One invocation of the function on `ctx` (default: this world's); the world's counters start again. */
  run(ctx?: WorkflowContext): Promise<SdlcResult>;
  /** `<kind> <label|target|name> @<scope>` per interpreted effect, `-` outside every scope; `writeFiles` names its files. */
  effects(): string[];
}

const ATTACHED = { agents: [], delivery: { mode: "foreground", state: "attached" } };

export function makeWorld(o: WorldOptions): World {
  const runId = o.runId ?? "r1";
  const version = o.version ?? "1.0.0";
  const input = baseInput(o.finalCheck === undefined ? {} : { finalCheck: o.finalCheck });
  const cfg = o.cfg ?? defaultConfig();
  const plan = o.plan ?? { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
  const refs = refsOf(o.tmp, runId);
  const happy = happyWorld({ plan, design: designOf("standard") }, new Map(), repoOf(o.pew?.disk));
  /** The happy world always names `…/r1/slice-<id>` (or `…/r1/integration`) in its git output (whatever the run id); pew's branches are the 16-hex ones. */
  const translate = (r: EffectResult): EffectResult => {
    if (!r.ok || typeof r.value !== "object" || r.value === null || !("stdout" in r.value)) return r;
    const v = r.value as { stdout: string };
    const stdout = v.stdout.replace(/pi-extensible-workflows\/r1\/(slice-[a-z0-9-]+|integration)/g, (all, n: string) => refs[n]?.branch ?? all);
    return { ...r, value: { ...v, stdout } };
  };

  const current = new AsyncLocalStorage<{ readonly effect: Effect; readonly nth: number }>();
  const counts = new Map<string, number>();
  /** Counted once per effect asked for, not per answer: a replayed one runs nothing, yet it is the same effect in the same order,
   * so a resumed process's policy sees the `nth` of the uninterrupted run. */
  const enter = (e: Effect): { effect: Effect; nth: number } => {
    const key = keyOf(e);
    const nth = counts.get(key) ?? 0;
    counts.set(key, nth + 1);
    return { effect: e, nth };
  };
  const decide = (): EffectResult => {
    const asked = current.getStore();
    if (asked === undefined) throw new Error("programming error: a pew call outside every effect");
    const { effect, nth } = asked;
    return o.policy?.(effect, keyOf(effect), nth) ?? translate(happy(effect));
  };
  const valueOf = (r: EffectResult): unknown => {
    if (!r.ok) throw workflowError(r.code, r.message);
    return r.value;
  };
  const tokensOf = (r: EffectResult): number | null => (r.ok && typeof (r as { contextTokens?: unknown }).contextTokens === "number" ? (r as { contextTokens: number }).contextTokens : null);

  const stopper = new AbortController();
  const reached = new Map<string, number>();
  let interrupted = false;
  const reach = (at: string): void => {
    const nth = reached.get(at) ?? 0;
    reached.set(at, nth + 1);
    if (o.interruptAt?.(at, nth) === true) interrupted = true;
  };
  /** Called while a pew call is in flight: an interruption cancels it. */
  const inFlight = (): void => {
    if (!interrupted) return;
    stopper.abort();
    throw workflowError("CANCELLED", "Workflow cancelled");
  };

  const entered = new Map<string, number>();
  const entries = makeContextTokenEntries();
  const budgetMarks = makeBudgetMarks();
  const refFor = (name: string): WorktreeRef | undefined => {
    const entry = (entered.get(name) ?? 0) + 1;
    entered.set(name, entry);
    return o.ref === undefined ? refs[name] : (o.ref(name, entry) ?? refs[name]);
  };
  /** On a pew process's disk a removed worktree is gone. (That the commands of finalize may run twice is told on a real git.) */
  const inRepository = (command: string, answered: unknown): unknown => {
    if (o.pew === undefined || (answered as { exitCode?: unknown }).exitCode !== 0) return answered;
    const gone = /\bgit worktree remove --force '([^']+)'/.exec(command)?.[1];
    if (gone !== undefined) o.pew.disk.repository.removed.add(gone);
    return answered;
  };
  const enterWorktree = (name: string): WorktreeRef | undefined => {
    const ref = refFor(name);
    // pew keeps the record of a worktree and requires its directory (`pew:store.ts:516`)
    if (ref !== undefined && o.pew?.disk.repository.removed.has(ref.path)) throw workflowError("WORKTREE_FAILED", `ENOENT: no such file or directory, access '${ref.path}'`);
    return ref;
  };
  const other = (call: FakeCall): unknown => {
    if (call.op === "withWorktree") reach(`withWorktree ${call.name}`);
    if (call.op === "shell") {
      const answered = inRepository(call.command, valueOf(decide()));
      inFlight();
      return answered;
    }
    inFlight();
    switch (call.op) {
      case "withWorktree": return enterWorktree(call.name);
      case "checkpoint": return (valueOf(decide()) as { approved: boolean }).approved;
      case "evidence": return { ref: "ref:sha256:0" };
      default: return null;
    }
  };

  let ctx!: FakeCtx;
  const args = structuredClone(input);
  let log: PewProcessLog | undefined;
  const makePlain = (): FakeCtx =>
    makeFakeCtx({
      run: { runId, args: structuredClone(args) },
      worktreeRoot: join(o.tmp, "wt"),
      respond: (call) => {
        if (call.op !== "send" && call.op !== "agent") return other(call);
        const r = decide();
        const value = valueOf(r);
        if (call.op === "send" && call.merged.sdlcStep === "guardian") {
          // what the setup hook would have recorded of a live guardian send
          const token = String(call.merged.sdlcTurnToken);
          entries.open(token);
          const tokens = tokensOf(r);
          if (tokens !== null) entries.update(token, tokens);
        }
        return value;
      },
    });
  if (o.pew === undefined) ctx = makePlain();
  else {
    const hook = makeTurnBudgetHook({ contextTokens: entries, budgetMarks, cfg: async () => ({ ok: true, value: cfg }) });
    const child = (s: ChildSend): ChildAnswer => {
      inFlight();
      const r = decide();
      if (!r.ok) return { events: [], fail: { code: r.code, message: r.message } };
      const tokens = s.options.sdlcStep === "guardian" ? tokensOf(r) : null;
      return { events: tokens === null ? [] : sendEvents(Math.round(tokens * 0.8), tokens), value: r.value };
    };
    const made = pewProcess({ disk: o.pew.disk, hook, child, name: o.pew.name, runId, args: structuredClone(args), signal: stopper.signal, other });
    ctx = made.ctx;
    log = made.log;
  }

  const interpreted: Interpreted[] = [];
  /** A killed process answers nothing any more, in no branch of a wave: its calls hang, and whoever waits for the run hears `Killed`. */
  let kill: ((e: Killed) => void) | undefined;
  let killed = false;
  const forever = (): Promise<never> => new Promise(() => {});
  const die = (e: Effect): Promise<never> => {
    killed = true;
    kill?.(new Killed(`pi was killed after the effect ${keyOf(e)}`));
    return forever();
  };
  const questions: string[] = [];
  const owner = makeOwnerQuestion();
  owner.started({
    hasUI: true,
    sessionManager: { getSessionId: () => ctx.run.sessionId },
    ui: { select: async (title) => {
      questions.push(title);
      if (o.owner === "end") return END;
      if (o.owner === undefined) kill?.(new Error(`programming error: the owner was asked: ${title}`) as Killed);
      setImmediate(() => stopper.abort());
      return KEEP;
    } },
  });
  const record = makeEffectRecord();
  const asked: World["asked"] = [];
  const watched: typeof record = {
    fn: record.fn,
    async ask(c, e, live) {
      if (killed) return forever();
      const entry = enter(e);
      const answer = await record.ask(c, e, (inner) => current.run(entry, () => live(inner)));
      if (killed) return forever();
      asked.push({ effect: e, result: answer.outcome, replayed: answer.replayed });
      return o.killRecorded?.(e, asked.length, answer.replayed) === true ? die(e) : answer;
    },
  };
  let slept = 0;
  const configPath = join(o.tmp, ".pi/agent/pi-sdlc/config.json");
  const deps: SdlcHybridDeps = {
    io: { env: {}, home: o.tmp, readFile: async (p) => (p === configPath && o.configText !== null ? o.configText ?? JSON.stringify(cfg) : Promise.reject(new Error(`ENOENT: ${p}`))) },
    launches: { agentDir: join(o.tmp, ".pi/agent"), consume: async () => ({ status: "ok", version: o.begun === undefined ? version : o.begun, resumed: (o.pew?.disk.record.size ?? 0) > 0 }) },
    configs: { keep: () => () => undefined },
    version,
    owner,
    runs: new Map(),
    record: watched,
    budgetMarks,
    contextTokens: entries,
    RunStore: class {
      async loadStatus() {
        return structuredClone(ATTACHED);
      }
    },
    sleep: async (ms) => void (slept += ms),
    now: () => Date.now() + slept,
    ...(o.machine === undefined ? {} : { machine: o.machine }),
    makeInterpreter: (c, d) => {
      const real = makeInterpreter(c, d);
      return {
        replayed: real.replayed,
        async run(e, inner) {
          if (killed) return forever();
          const scope = (c as FakeCtx).scope;
          reach(label(e));
          const result = await real.run(e, inner);
          if (killed) return forever();
          if (interrupted) stopper.abort();
          interpreted.push({ effect: e, scope, result });
          return o.killAfter?.(e, interpreted.length) === true ? die(e) : result;
        },
      };
    },
  };
  const fn = makeSdlcHybrid(deps);
  const label = (e: Effect): string => {
    switch (e.kind) {
      case "writeFiles": return `writeFiles ${e.target} ${Object.keys(e.files).join(",")}`;
      case "openWorktree": return `openWorktree ${e.worktree}`;
      case "usage": return "usage";
      case "phase": return `phase ${e.name}`;
      case "checkpoint": return `checkpoint ${e.name}`;
      case "runWave": return `runWave ${e.waveIndex}`;
      default: return `${e.kind} ${e.label}`;
    }
  };
  return {
    input, refs, launchDir: join(o.tmp, ".pi/agent/pi-sdlc/launch", input.nonce), ctx, interpreted, asked, entries, questions, deps, fn, log,
    newCtx: makePlain,
    async run(c) {
      counts.clear(); // an invocation starts the world's counters again (the policy's `nth`, `ref`'s entries), as a resumed function does
      entered.clear();
      const used = c ?? ctx;
      const { functions } = used as Partial<FakeCtx>;
      if (functions !== undefined) functions[EFFECT_FUNCTION] = record.fn;
      const invoke = (): Promise<SdlcResult> => fn.run(structuredClone(input), used);
      try {
        const death = new Promise<never>((_, reject) => void (kill = reject));
        return await Promise.race([o.pew === undefined ? invoke() : invokeFunction(o.pew.disk, invoke), death]);
      } finally {
        (used as Partial<FakeCtx>).close?.(); // pew closes every handle when the invocation returns (host-runtime.ts:428)
      }
    },
    effects: () => interpreted.map((x) => `${label(x.effect)} @${x.scope ?? "-"}`),
  };
}

/** A policy: the `nth`-th time (0-based, an answer send counts) the effect `key` is asked (an implement label), the worker ends its turn with one blocking
 * question; every other effect is the happy world's, a guardian's S1 ruling included. */
export const asking = (at: Readonly<Record<string, readonly number[]>>): Policy => (e, key, nth) =>
  e.kind === "agent" && e.step === "implement" && !e.prompt.startsWith("Answers to your questions:") && at[key]?.includes(nth) === true
    ? { ok: true, value: { claimedPassed: false, summary: "asking before going on", questions: [{ id: "unit", blocking: true, kind: "gap", question: `Seconds or milliseconds (${key} #${String(nth)})?`, evidence: "", proposedDefault: "seconds" }] } }
    : undefined;

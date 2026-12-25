// An in-memory fake of the part of pew's `WorkflowFunctionContext` that the effect interpreter touches
// (pi-extensible-workflows 6.4.0). It checks what pew checks at the call, with the same error codes:
// the agent options (`validateAgentOptions`, `src/validation.ts:372`; not `INVALID_SCHEMA` nor the
// model-thinking form), the handle rules of `agent.create` (`src/host-runtime.ts:371-389`: a duplicate
// name per scope, a send only from the creating scope, `send` options only `outputSchema` and
// `timeoutMs`, the create config merged into every send; a send after the invocation returned, `close()`, `:384,428`), the shell options and `checkpoint`
// (M1.10b's `validateCheckpoint` mirror). Every call is recorded, with the options cloned as pew does;
// a scripted `respond` answers or throws. M2.5: `run` (pew's run facts) and `withWorktree` (U6's `{path, branch}`,
// the scope of the callback). Deliberate deviation from pew: a checkpoint or a nested `withWorktree` inside a scope
// THROWS here, as a tripwire for the run loop (it never does either); pew allows both (`host-runtime.ts:415-418`).
// A throw of this fake on those two calls says nothing about pew. Keep the rest equal to pew's text when the pin moves.
// The scope is async-local as pew's (`inheritedHostWorktreeOwner`, `inheritedHostAgentPath`), so the tasks of a `parallel`
// (`host-runtime.ts:226-248`) each have their own worktree and structural path; `identities` numbers the calls as pew does.
// `invoke` is pew's (`host-runtime.ts:341-355,428-430`): the result of a registered function is an entry of the journal, by the
// path of the calling function, the structural path and an occurrence number; an entry is answered without the function, a throw makes
// none. The function gets a context of its own: its agents and shells are numbered from 1, its handles end with it.
// `checks/pew-record` compares this with pew itself.
import { AsyncLocalStorage } from "node:async_hooks";
import { PewValidationError, jsonValue, validateCheckpoint } from "./pew-validation.ts";

export type FakeCall =
  | { op: "agent"; prompt: string; options: Record<string, unknown> }
  | { op: "create"; options: Record<string, unknown> }
  | { op: "send"; handle: string; prompt: string; options: Record<string, unknown>; merged: Record<string, unknown> }
  | { op: "shell"; command: string; options: Record<string, unknown> }
  | { op: "phase"; name: string }
  | { op: "evidence"; content: unknown }
  | { op: "checkpoint"; input: unknown }
  | { op: "withWorktree"; name: string };

/** pew's `ctx.run` (`WorkflowRunContext`, `src/types.ts:244`). */
export interface FakeRun {
  cwd: string;
  sessionId: string;
  runId: string;
  workflow: { name: string };
  args: unknown;
  /** Always set by pew, here only by a test that stops the run. The fake never reads it: `respond` answers for a stopped run. */
  signal?: AbortSignal;
}

/** What pew's `withWorktree` passes its callback (runtime-facts U6). */
export interface WorktreeRef {
  path: string;
  branch: string;
}

/** The answer of a call that reaches pew's bridge: a value, or a throw (`workflowError`); may be async. */
export type Respond = (call: FakeCall) => unknown;

export interface FakeHandle {
  readonly name: string;
  send(prompt: string, options?: Record<string, unknown>): Promise<unknown>;
}

export interface FakeCtx {
  agent: ((prompt: string, options?: Record<string, unknown>) => Promise<unknown>) & {
    create(options: Record<string, unknown>): FakeHandle;
  };
  shell(command: string, options?: Record<string, unknown>): Promise<unknown>;
  phase(name: string): void;
  evidence?: (content: unknown) => Promise<unknown>;
  checkpoint(input: unknown): Promise<boolean>;
  /** The scope entry (pew's `withWorktree` callback) creates and sends run in; `null` outside any. Not seen inside a
   * `withWorktree` or a `parallel`: those have their own. */
  enterScope(scope: string | null): void;
  readonly calls: FakeCall[];
  run: FakeRun;
  /** pew's `withWorktree` (U6): one `{path, branch}` per name (`<worktreeRoot>/<16 hex>`, branch
   * `pi-extensible-workflows/<runId>/<16 hex>`), the same on re-entry; the callback runs in that scope. The name is
   * trimmed, a blank one refused. A nested entry throws (the run loop never nests); `respond` may throw for it, or answer another
   * `{path, branch}`. */
  withWorktree<T>(name: string, callback: (ref: WorktreeRef) => T | Promise<T>): Promise<T>;
  /** pew's `parallel`: every task at once, each at the structural path `[...path, name, task]`. A result that is no JSON is
   * `RESULT_INVALID`, a throw without a pew code `INTERNAL_ERROR`; the first failure in task order is thrown when every task
   * has settled, a `CANCELLED` at once. It is in `trace`, not in `calls`: `respond` is not asked. */
  parallel<T>(name: string, tasks: Record<string, () => Promise<T>>): Promise<Record<string, T>>;
  /** The scope the next call would run in. */
  readonly scope: string | null;
  /** Every call as `<op>[ <name>] @<scope, - outside>`, in order. */
  readonly trace: string[];
  /** Every handle create and send that reached pew, as `<create|send> <handle> @<scope, - outside>`, in order. */
  readonly handleTrace: string[];
  /** Every agent call as `agent <structural path, joined by /> #<n>` and every shell as `shell <path> @<worktree, - outside> #<n>`,
   * in order: what pew's journal replays it by (`host-runtime.ts:360-364,404-409`; agents are counted per path, shells per path
   * and worktree). */
  readonly identities: string[];
  /** pew keeps the line with the run's state, not in its journal (`host.ts:334-349`), and returns nothing. */
  log(message: string): void;
  readonly logged: string[];
  /** Runs a function of `functions` as an entry of the journal; `label` is only shown. */
  invoke(name: string, input: Record<string, unknown>, label?: string): Promise<unknown>;
  /** The registered functions `invoke` knows. */
  readonly functions: Record<string, FakeFunction>;
  /** Every `invoke`, in order. */
  readonly invoked: { readonly path: string; readonly label: string | undefined; readonly replayed: boolean }[];
  /** The function invocation ends (pew: `closed = true` when the function returns, `host-runtime.ts:428`): every send on a handle
   * this ctx made is refused from now on. A new invocation has a new ctx, and its handles are made again by name. */
  close(): void;
}

export interface FakeFunction {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(input: any, ctx: any): Promise<unknown>;
}

/** What pew throws for a failed operation: a `WorkflowError` with a code from its `ERROR_CODES`. */
export const workflowError = (code: string, message: string): Error => new PewValidationError(code, message);

const fail = (code: string, message: string): never => {
  throw workflowError(code, message);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const positiveInteger = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v > 0;

function checkAgentOptions(value: unknown): Record<string, unknown> {
  if (!isObject(value) || !jsonValue(value)) return fail("INVALID_METADATA", "agent options must be a JSON object");
  if ("thinking" in value) fail("INVALID_METADATA", "agent thinking is not supported; use model provider/model:thinking");
  const { label, model, retries, timeoutMs } = value;
  if (label !== undefined && (typeof label !== "string" || !label.trim())) fail("INVALID_METADATA", "agent label must be a non-empty string");
  if (model !== undefined && (typeof model !== "string" || !model.trim())) fail("INVALID_METADATA", "agent model must be a non-empty string");
  if (retries !== undefined && !(typeof retries === "number" && Number.isInteger(retries) && retries >= 0)) {
    fail("INVALID_METADATA", "agent retries must be a non-negative integer");
  }
  if (timeoutMs !== undefined && timeoutMs !== null && !positiveInteger(timeoutMs)) {
    fail("INVALID_METADATA", "agent timeoutMs must be null or a positive integer");
  }
  return value;
}

function checkShellOptions(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value) || !jsonValue(value) || Object.keys(value).some((k) => k !== "timeoutMs" && k !== "env")) {
    return fail("INVALID_METADATA", "shell options must contain only timeoutMs and env");
  }
  if (value.timeoutMs !== undefined && !positiveInteger(value.timeoutMs)) {
    fail("INVALID_METADATA", "shell timeoutMs must be a positive integer");
  }
  return value;
}

const DEFAULTS: Record<FakeCall["op"], unknown> = {
  agent: "answer",
  create: null,
  send: "answer",
  shell: { exitCode: 0, stdout: "", stderr: "" },
  phase: null,
  evidence: { ref: "ref:sha256:0", sha256: "0", path: "/evidence/0.txt", bytes: 0 },
  checkpoint: true,
  withWorktree: null,
};

const isRef = (v: unknown): v is WorktreeRef => isObject(v) && typeof v.path === "string" && typeof v.branch === "string";

export interface FakeCtxOptions {
  respond?: Respond;
  evidence?: boolean;
  run?: Partial<FakeRun>;
  /** Where `withWorktree` places its worktrees (default `/runs/<runId>/worktrees`). */
  worktreeRoot?: string;
  /** The entries of `invoke`, when they outlive this context. */
  journal?: Map<string, unknown>;
}

/** Where a call runs: pew's inherited structural path (not empty in a `parallel` task) and worktree. */
interface Place {
  readonly path: readonly string[];
  readonly worktree: string | null;
}

export function makeFakeCtx(opts: FakeCtxOptions = {}): FakeCtx {
  const calls: FakeCall[] = [];
  const trace: string[] = [];
  const handles = new Set<string>();
  const journal = opts.journal ?? new Map<string, unknown>();
  const functions: Record<string, FakeFunction> = {};
  const invoked: FakeCtx["invoked"] = [];
  const logged: string[] = [];
  const handleTrace: string[] = [];
  let closed = false;
  const refs = new Map<string, WorktreeRef>();
  const run: FakeRun = { cwd: "/repo", sessionId: "s1", runId: "r1", workflow: { name: "sdlc-hybrid" }, args: null, ...opts.run };
  const inherited = new AsyncLocalStorage<Place>();
  let entered: string | null = null; // by `enterScope`
  const place = (): Place => inherited.getStore() ?? { path: [], worktree: entered };
  const scopeName = (): string => place().worktree ?? "-";
  const identities: string[] = [];
  const occurrences = new Map<string, number>();
  /** `fn`: the path of the function that calls, "" for the workflow function; the path of an invoked one holds the structural path. */
  const identify = (op: "agent" | "shell", fn: string): void => {
    const path = fn === "" ? place().path.join("/") : fn;
    const counted = op === "agent" ? `agent ${path}` : `shell ${path} @${scopeName()}`;
    const n = (occurrences.get(counted) ?? 0) + 1;
    occurrences.set(counted, n);
    identities.push(`${counted} #${n}`);
  };
  const record = (call: FakeCall, fn = ""): void => {
    calls.push(call);
    const name = call.op === "phase" || call.op === "withWorktree" ? ` ${call.name}` : "";
    trace.push(`${call.op}${name} @${scopeName()}`);
    if (call.op === "agent" || call.op === "shell") identify(call.op, fn);
  };
  const answer = async (call: FakeCall, fn = ""): Promise<unknown> => {
    record(call, fn);
    return opts.respond === undefined ? DEFAULTS[call.op] : await opts.respond(call);
  };

  /** The calls that pew knows by the function that makes them; `isClosed`: it has returned. */
  const callsOf = (fn: string, isClosed: () => boolean): Pick<FakeCtx, "agent" | "shell" | "invoke"> => {
    const create = (created: unknown): FakeHandle => {
      if (!isObject(created)) return fail("INVALID_METADATA", "agent.create requires one options object");
      const { name, ...rest } = created;
      if (typeof name !== "string" || !name.trim()) return fail("INVALID_METADATA", "agent.create requires a stable explicit name");
      const config = structuredClone(checkAgentOptions(rest));
      const owner = JSON.stringify(place());
      const key = JSON.stringify([fn, owner, name]);
      if (handles.has(key)) return fail("INVALID_METADATA", `Duplicate agent handle name: ${name}`);
      handles.add(key);
      record({ op: "create", options: structuredClone(created) });
      handleTrace.push(`create ${name} @${scopeName()}`);
      return {
        name,
        async send(prompt, options) {
          if (isClosed()) fail("INVALID_METADATA", `Agent handle outlived the function invocation that created it: ${name}`); // pew checks it first (:384)
          if (JSON.stringify(place()) !== owner) fail("INVALID_METADATA", `Agent handle sends must run in the scope that created the handle: ${name}`); // :389
          const sendOptions = options === undefined ? {} : options;
          if (!isObject(sendOptions) || Object.keys(sendOptions).some((k) => k !== "outputSchema" && k !== "timeoutMs")) {
            fail("INVALID_METADATA", "send options must contain only outputSchema and timeoutMs");
          }
          const merged = structuredClone(checkAgentOptions({ ...config, ...sendOptions }));
          handleTrace.push(`send ${name} @${scopeName()}`); // only a send that passed the checks reached pew
          return answer({ op: "send", handle: name, prompt, options: structuredClone(sendOptions), merged });
        },
      };
    };

    const agent = Object.assign(
      async (prompt: string, options?: Record<string, unknown>) => {
        const checked = checkAgentOptions(options === undefined ? {} : options);
        return answer({ op: "agent", prompt, options: structuredClone(checked) }, fn);
      },
      { create },
    );
    return {
      agent,
      async shell(command, options) {
        const checked = checkShellOptions(options);
        return answer({ op: "shell", command, options: structuredClone(checked) }, fn);
      },
      async invoke(name, input, label) {
        const counted = [...(fn === "" ? [] : [fn]), ...place().path, name].join("/");
        const n = (occurrences.get(counted) ?? 0) + 1;
        occurrences.set(counted, n);
        const path = `${counted}:${n}`;
        const replayed = journal.has(path);
        invoked.push({ path, label, replayed });
        if (!isObject(input) || !jsonValue(input)) fail("RESULT_INVALID", `Invalid input for ${name}`);
        if (replayed) return structuredClone(journal.get(path));
        const target = functions[name] ?? fail("INVALID_METADATA", `Unknown workflow function: ${name}`);
        let ended = false;
        const inner = { ...callsOf(path, () => ended), run, phase: ctx.phase, log: ctx.log, evidence: ctx.evidence, checkpoint: ctx.checkpoint, withWorktree: ctx.withWorktree, parallel: ctx.parallel };
        try {
          const value = await target.run(structuredClone(input), inner);
          if (!jsonValue(value)) fail("RESULT_INVALID", `Invalid output from ${name}`);
          journal.set(path, structuredClone(value));
          return structuredClone(value);
        } finally {
          ended = true;
        }
      },
    };
  };

  const ctx: FakeCtx = {
    ...callsOf("", () => closed),
    functions,
    invoked,
    logged,
    log: (message) => void logged.push(message),
    phase(name) {
      const call: FakeCall = { op: "phase", name };
      record(call);
      // pew's phase never throws to the caller (`ownSideEffect`, host-runtime.ts:315): a failure is parked
      // and rejects the whole function after it returns, so `respond` is not consulted.
    },
    enterScope(next) {
      entered = next;
    },
    async checkpoint(input) {
      const scope = place().worktree;
      if (scope !== null) throw new Error(`programming error: checkpoint inside the scope ${scope}`);
      validateCheckpoint(input);
      return (await answer({ op: "checkpoint", input: structuredClone(input) })) === true;
    },
    calls,
    run,
    async withWorktree(given, callback) {
      if (typeof given !== "string" || !given.trim()) fail("INVALID_METADATA", "withWorktree name must be a non-empty string"); // host-runtime.ts:212
      const name = given.trim(); // :215
      const { path, worktree: scope } = place();
      if (scope !== null) throw new Error(`programming error: withWorktree(${name}) inside the scope ${scope}`);
      const answered = await answer({ op: "withWorktree", name });
      if (!refs.has(name)) {
        const hex = (refs.size + 1).toString(16).padStart(16, "0");
        const root = opts.worktreeRoot ?? `/runs/${run.runId}/worktrees`;
        refs.set(name, { path: `${root}/${hex}`, branch: `pi-extensible-workflows/${run.runId}/${hex}` });
      }
      const ref = isRef(answered) ? answered : refs.get(name)!;
      return inherited.run({ path, worktree: name }, async () => callback(Object.freeze({ path: ref.path, branch: ref.branch })));
    },
    async parallel<T>(name: string, tasks: Record<string, () => Promise<T>>) {
      if (typeof name !== "string" || !name.trim()) fail("INVALID_METADATA", "parallel requires a stable explicit name");
      if (!isObject(tasks)) fail("INVALID_METADATA", "parallel tasks must be a record");
      const entries = Object.entries(tasks);
      for (const [task, run] of entries) {
        if (!task.trim()) fail("INVALID_METADATA", "parallel task requires a stable explicit name");
        if (typeof run !== "function") fail("INVALID_METADATA", "parallel task values must be run functions");
      }
      trace.push(`parallel ${name} @${scopeName()}`);
      const { path, worktree } = place();
      const results = await Promise.all(
        entries.map(async ([task, run]): Promise<{ readonly task: string; readonly value: T } | { readonly error: PewValidationError }> => {
          try {
            const value = await inherited.run({ path: [...path, name, task], worktree }, run);
            if (!jsonValue(value)) fail("RESULT_INVALID", "parallel task result must be JSON-compatible");
            return { task, value };
          } catch (err) {
            const error = err instanceof PewValidationError ? err : new PewValidationError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
            if (error.code === "CANCELLED") throw error;
            return { error };
          }
        }),
      );
      return Object.fromEntries(
        results.map((r): [string, T] => {
          if ("error" in r) throw r.error;
          return [r.task, r.value];
        }),
      );
    },
    get scope() {
      return place().worktree;
    },
    trace,
    handleTrace,
    identities,
    close() {
      closed = true;
    },
  };
  if (opts.evidence !== false) {
    ctx.evidence = async (content) => {
      if (typeof content !== "string" && !jsonValue(content)) {
        fail("INVALID_METADATA", "Evidence content must be a string or JSON-compatible value");
      }
      return answer({ op: "evidence", content: structuredClone(content) });
    };
  }
  return ctx;
}

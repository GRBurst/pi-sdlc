// The launch call and message of `/sdlc-hybrid` (spec §7, G1/G2). Pure: no node, pi or pew imports.
// The call is a strict JSON value (pew's `jsonValue`): an absent optional key is omitted, never
// `undefined`, because G1's `structuredClone` would keep an `undefined` key the model never sent, pew's
// input check rejects it, and G2's deep equality would differ between the memory copy and the file.
import { MAX_CONCURRENCY } from "./config.ts";
import { slugify } from "./plan.ts";
import { oneLine } from "./text.ts";
import type { RunInput, StartContextItem, Tier } from "./types.ts";

export const LAUNCH_NAME = "sdlc-hybrid";
export const LAUNCH_SCRIPT = "return await sdlcHybrid(args)";
/** The info notification shown first on success (§9: worktrees are made from the checkout after the
 * plan's approval, and finalize compares it with the launch HEAD). */
export const START_NOTICE = "sdlc-hybrid: started; keep this checkout unchanged (no commits, no edits) until the run ends";
/** Line 1 of the launch message. */
export const LAUNCH_INSTRUCTION = "Call the `workflow` tool exactly once with exactly these arguments; then report its result.";

/** The arguments of the call: `RunInput` without the slug, which the call derives from the task. */
export type LaunchParams = Omit<RunInput, "slug">;

/** The `workflow` tool call: exactly these five keys (`name` is required, runs are background by default). */
export interface LaunchCall {
  name: typeof LAUNCH_NAME;
  script: typeof LAUNCH_SCRIPT;
  args: RunInput;
  foreground: true;
  /** Agents at once, both lanes together: an integer in 1..MAX_CONCURRENCY. */
  concurrency: number;
}

/** `{task, slug, tierFloor?, seed, nonce, startContext, repo?, suite?, finalCheck?}` in this key order; `slug = slugify(task)`;
 * `startContext` always present (`[]` without context) and copied item by item. Throws a RangeError for a
 * `concurrency` outside the integers 1..MAX_CONCURRENCY: the parsed config never gives one. */
export function buildLaunchCall(p: LaunchParams, concurrency = 1): LaunchCall {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new RangeError(`concurrency must be an integer in 1..${MAX_CONCURRENCY} (is ${String(concurrency)})`);
  }
  const startContext: StartContextItem[] = p.startContext.map((c) => ({ path: c.path, bytes: c.bytes }));
  const args: RunInput = {
    task: p.task,
    slug: slugify(p.task),
    ...(p.tierFloor === undefined ? {} : { tierFloor: p.tierFloor }),
    seed: p.seed,
    nonce: p.nonce,
    startContext,
    ...(p.repo === undefined ? {} : { repo: p.repo }),
    ...(p.suite === undefined ? {} : { suite: { ...p.suite } }),
    ...(p.finalCheck === undefined ? {} : { finalCheck: p.finalCheck }),
  };
  return { name: LAUNCH_NAME, script: LAUNCH_SCRIPT, args, foreground: true, concurrency };
}

/** The user message that makes the main model call the tool: the instruction line, then the call as
 * one JSON line (U+2028, U+2029 and U+0085 escaped, so that no line splitter breaks it). */
export function buildLaunchMessage(call: LaunchCall): string {
  const json = JSON.stringify(call).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029").replace(/\u0085/g, "\\u0085");
  return `${LAUNCH_INSTRUCTION}\n${json}`;
}

/** The custom entry type of the TUI-only launch line (v0.2.2): shown to the owner, never sent to the model. */
export const LAUNCH_ENTRY = "sdlc-launch";
/** The longest task, in code points, the launch line shows (a longer one ends in `…`). */
export const LAUNCH_LINE_TASK_CHARS = 120;
const NONCE_SHOWN_CHARS = 8;

/** The entry's data: JSON-safe, an absent tier floor is an omitted key. */
export interface LaunchEntryData {
  /** The installed pi-sdlc version that launched the run. */
  version: string;
  task: string;
  tierFloor?: Tier;
  contextFiles: number;
  nonce: string;
}

/** What the launch line shows of a call: the version, the task, the tier floor, the number of starting-context files, the nonce. */
export function buildLaunchEntry(call: LaunchCall, version: string): LaunchEntryData {
  const { task, tierFloor, startContext, nonce } = call.args;
  return { version, task, ...(tierFloor === undefined ? {} : { tierFloor }), contextFiles: startContext.length, nonce };
}

/** The first `max` code points of an already one-lined text; `…` replaces the rest. */
function cut(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
}

/** The launch line: one line whatever the data holds (`oneLine` removes controls, line separators and bidi marks; the
 * session file is not ours to trust, so a foreign shape shows its fields as empty). */
export function formatLaunchLine(data: unknown): string {
  const d = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  const text = (v: unknown): string => (typeof v === "string" ? oneLine(v) : "");
  const files = typeof d.contextFiles === "number" && Number.isInteger(d.contextFiles) && d.contextFiles >= 0 ? d.contextFiles : 0;
  const version = cut(text(d.version), 32) || "?";
  const tier = cut(text(d.tierFloor), 16) || "none";
  const code = Array.from(text(d.nonce)).slice(0, NONCE_SHOWN_CHARS).join("");
  const parts = [
    `sdlc-hybrid ▸ ${cut(text(d.task), LAUNCH_LINE_TASK_CHARS)}`,
    `tier floor ${tier}`,
    `context: ${files} file${files === 1 ? "" : "s"}`,
    `run code ${code}`,
    `pi-sdlc ${version}`,
  ];
  return parts.join(" · ");
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function deepEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return a === b;
}

/** G2: whether two JSON values are deeply equal: key order does not matter, a missing, extra or
 * `undefined` key does, `startContext` included. G2 calls `sameCall(recorded.args, input)`: the workflow
 * function receives `args` (a `RunInput`), not the five-key call; `actual` is untrusted. */
export function sameCall(recorded: unknown, actual: unknown): boolean {
  return isRecord(recorded) && isRecord(actual) && deepEqual(recorded, actual);
}

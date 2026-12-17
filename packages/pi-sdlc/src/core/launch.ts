// The launch call and message of `/sdlc-hybrid` (spec §7, G1/G2). Pure: no node, pi or pew imports.
// The call is a strict JSON value (pew's `jsonValue`): an absent optional key is omitted, never
// `undefined`, because G1's `structuredClone` would keep an `undefined` key the model never sent, pew's
// input check rejects it, and G2's deep equality would differ between the memory copy and the file.
import { slugify } from "./plan.ts";
import type { RunInput, StartContextItem } from "./types.ts";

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
  concurrency: 1;
}

/** `{task, slug, tierFloor?, seed, nonce, startContext}` in this key order; `slug = slugify(task)`;
 * `startContext` always present (`[]` without context) and copied item by item. */
export function buildLaunchCall(p: LaunchParams): LaunchCall {
  const startContext: StartContextItem[] = p.startContext.map((c) => ({ path: c.path, bytes: c.bytes }));
  const args: RunInput =
    p.tierFloor === undefined
      ? { task: p.task, slug: slugify(p.task), seed: p.seed, nonce: p.nonce, startContext }
      : { task: p.task, slug: slugify(p.task), tierFloor: p.tierFloor, seed: p.seed, nonce: p.nonce, startContext };
  return { name: LAUNCH_NAME, script: LAUNCH_SCRIPT, args, foreground: true, concurrency: 1 };
}

/** The user message that makes the main model call the tool: the instruction line, then the call as
 * one JSON line (U+2028, U+2029 and U+0085 escaped, so that no line splitter breaks it). */
export function buildLaunchMessage(call: LaunchCall): string {
  const json = JSON.stringify(call).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029").replace(/\u0085/g, "\\u0085");
  return `${LAUNCH_INSTRUCTION}\n${json}`;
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

// Step registry and policy helpers (spec §6, §15): per step the tool class, the extension
// class, the retries and the output schema, plus the pure derivations the pew preparation
// hook needs (tools, extensions, skills, context files) from registry and config.
// Pure: no node, pi or pew imports.
import type { ContextScope, SdlcConfig } from "./config.ts";
import type { SchemaName, Step } from "./types.ts";

export type ToolClass = "read" | "all";
export type ExtClass = "base" | "research";

export interface StepEntry {
  toolClass: ToolClass;
  extClass: ExtClass;
  retries: 0 | 1;
  schema: SchemaName | null;
}

/** Spec §6 (D21): the per-step registry. A new step = a registry entry, its `steps/<s>.md`,
 * its config default and the HM option. The config's `steps.<s>` adds instructions, skills
 * and context files; this holds only what the spec fixes per step. */
export const STEP_REGISTRY: Readonly<Record<Step, Readonly<StepEntry>>> = deepFreeze({
  recon: { toolClass: "read", extClass: "base", retries: 0, schema: null },
  design: { toolClass: "read", extClass: "research", retries: 0, schema: "design" },
  brief: { toolClass: "read", extClass: "base", retries: 1, schema: "brief" },
  plan: { toolClass: "read", extClass: "research", retries: 0, schema: "plan" },
  plan_review: { toolClass: "read", extClass: "research", retries: 0, schema: "review" },
  implement: { toolClass: "all", extClass: "base", retries: 0, schema: "impl" },
  fix: { toolClass: "all", extClass: "base", retries: 0, schema: "impl" },
  pre_review: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  final_review: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  audit: { toolClass: "read", extClass: "research", retries: 1, schema: "review" },
  cleanup: { toolClass: "all", extClass: "base", retries: 0, schema: null },
  // v0.2.0 (D22): the queue consult overrides the schema with `queueRuling` in its effect
  guardian: { toolClass: "read", extClass: "base", retries: 0, schema: "ruling" },
});

/** Frozen all the way down: a caller's mutation throws instead of changing later derivations. */
function deepFreeze<T extends Record<string, object>>(table: T): Readonly<T> {
  for (const entry of Object.values(table)) Object.freeze(entry);
  return Object.freeze(table);
}

/** The registry entry of a step (read-only). */
export function stepClass(s: Step): Readonly<StepEntry> {
  return STEP_REGISTRY[s];
}

/** The child's tools (spec §6): class `all` opens everything but the nesting tools (they
 * inherit no `sdlcStep` and escape the ladder); class `read` keeps the read-only tools plus
 * the context-folding tools, and the web tools for research steps. */
export function stepTools(s: Step): string[] {
  const e = STEP_REGISTRY[s];
  if (e.toolClass === "all") return ["*", "!agent", "!get_subagent_result", "!steer_subagent"];
  const read = ["!*", "read", "grep", "find", "ls", "context_*"];
  return e.extClass === "research" ? [...read, "web_search", "web_fetch"] : read;
}

/** A tool name that pew's minimatch matches only as itself: ASCII letters, digits, `_` and `-` (v0.2.2 review L1: `!a`
 * also excludes `a/`, `!a/b` also `a//b` and `x\y`, `!a/../b` also `b`; magic characters match more still). */
const PLAIN_TOOL_NAME = /^[A-Za-z0-9_-]+$/;

/** Selectors that would warn for nothing (spec §6, v0.2.2): a negated plain name (`!name`, `name` of
 * `[A-Za-z0-9_-]` only) that is not among the authorized tools excludes a tool the child cannot get
 * anyway, so it is dropped. Every other selector stays, in order: positive ones, magic ones and any
 * name with another character (`/`, `.`, `\`, `!`, `#`, a blank, non-ASCII …) still warn when
 * unmatched, which is useful. Without an authorized list the selectors stay unchanged (stricter). */
export function dropUnauthorizedExclusions(selectors: readonly string[], authorized: unknown): string[] {
  if (!Array.isArray(authorized)) return [...selectors];
  return selectors.filter((sel) => {
    if (!sel.startsWith("!")) return true;
    const name = sel.slice(1);
    if (!PLAIN_TOOL_NAME.test(name)) return true;
    return authorized.includes(name);
  });
}

/** The child's extensions (spec §6): `!*` first, then the base class, plus the research
 * class for research steps. pi-sdlc names no extension install name; the selectors come
 * from the config (`childExtensions`, §12). */
export function stepExtensions(s: Step, config: SdlcConfig): string[] {
  const research = STEP_REGISTRY[s].extClass === "research";
  return ["!*", ...config.childExtensions.base, ...(research ? config.childExtensions.research : [])];
}

/** The child's skills (spec §6): `!*` first, then the step's configured skills. */
export function stepSkills(s: Step, config: SdlcConfig): string[] {
  return ["!*", ...config.steps[s].skills];
}

/** The AGENTS.md scopes the child loads (spec §6; a copy, the config stays untouched). */
export function stepContextFiles(s: Step, config: SdlcConfig): ContextScope[] {
  return [...config.steps[s].contextFiles];
}

/** Pew's retries for the step (spec §15): 1 for brief and the three review steps, 0
 * otherwise. */
export function stepRetries(s: Step): 0 | 1 {
  return STEP_REGISTRY[s].retries;
}

/** The step's output schema name (spec §3's Output column, §14.3's `schema` field), or null
 * when the step answers with plain text (recon) or produces no schema-bearing output
 * (cleanup). */
export function stepSchema(s: Step): SchemaName | null {
  return STEP_REGISTRY[s].schema;
}
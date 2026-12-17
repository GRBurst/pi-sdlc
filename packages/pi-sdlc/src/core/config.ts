// Config parsing (spec §14.1, §14.2): the strict validator of `<agentDir>/pi-sdlc/config.json`,
// rendered by Home Manager. Every error is collected with its dot-joined path, nothing is
// defaulted or rewritten. Pure: no node, pi or pew imports.
import { GATE_STEPS, GATE_WHEN, ROLES, STEPS, TIERS } from "./types.ts";
import type { ReviewGate, Step, TierMap } from "./types.ts";
import { PHYSICAL_REF, THINKING_LEVELS } from "./model-ref.ts";

export { THINKING_LEVELS };

/** AGENTS.md scopes a step's agent loads (spec §6). */
export const CONTEXT_SCOPES = ["global", "project", "cwd"] as const;
export type ContextScope = (typeof CONTEXT_SCOPES)[number];

export const ON_EXCEED = ["warn", "reject"] as const;

export interface StepConfig {
  instructions: string; // absolute
  skills: string[];
  contextFiles: ContextScope[];
}

export interface HybridConfig {
  models: Record<string, TierMap<string>>; // role → alias per tier
  ladder: TierMap<string[]>;
  reviews: TierMap<ReviewGate[]>;
  localRetryCap: number;
  planReviewRounds: number;
  askRaiseToCritical: boolean;
  finalizeCleanup: boolean;
}

export interface SdlcConfig {
  version: 1;
  aliases: Record<string, string>; // alias → provider/model:thinking
  localProviders: string[];
  workflows: { hybrid: HybridConfig };
  maxSlices: number;
  localHealthUrl: string | null;
  gitDotDirs: string[];
  featureBranchPrefix: string;
  artifacts: { commit: boolean; dir: string; archiveDir: string | null };
  slices: {
    maxFiles: number;
    maxImplLines: number;
    mechanicalFactor: number;
    onExceed: (typeof ON_EXCEED)[number];
  };
  review: { chunkLines: number; testPathMarkers: string[]; testKeep: string[] };
  budget: { implementTurns: number };
  steps: Record<Step, StepConfig>;
  childExtensions: { base: string[]; research: string[] };
  providerRequirements: Record<string, string>; // provider → selector
  timeouts: { agentMs: number; implementMs: number; checkMs: number };
}

/** The path of the document itself. */
export const ROOT = "(root)";

/** setTimeout's limit; pew waits `checkMs + CHECK_GRACE_MS` for a check (spec §5.5). */
export const MAX_TIMER_MS = 2147483647;
/** pew waits this long beyond a check's own bound (spec §5.5). */
export const CHECK_GRACE_MS = 30000;

export interface ConfigError {
  path: string; // dot-joined keys and indices, e.g. `workflows.hybrid.reviews.low.2.sample`; ROOT for the document
  message: string;
}
export type ConfigResult = { ok: true; value: SdlcConfig } | { ok: false; errors: ConfigError[] };

/** A field rule: the errors of value `v` found at `path`. */
type Check = (v: unknown, path: string) => ConfigError[];

const fail = (path: string, message: string): ConfigError[] => [{ path, message }];
const at = (path: string, key: string | number): string => (path === ROOT ? `${key}` : `${path}.${key}`);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const range = (min: number, max: number): string => (max === Infinity ? `≥ ${min}` : `in ${min}..${max}`);
const count = (min: number, max: number): string =>
  max === Infinity ? `at least ${min} ${min === 1 ? "entry" : "entries"}` : `${min}..${max} entries`;

const holds = (pred: (v: unknown) => boolean, message: string): Check => (v, p) =>
  pred(v) ? [] : fail(p, message);
const matches = (re: RegExp, what: string): Check =>
  holds((v) => isStr(v) && re.test(v), `must be ${what}`);
const oneOf = (values: readonly unknown[]): Check =>
  holds((v) => values.includes(v), `must be one of ${values.join(", ")}`);
const int = (min: number, max = Infinity): Check =>
  holds((v) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max, `must be an integer ${range(min, max)}`);
const nullOr = (c: Check): Check => (v, p) => (v === null ? [] : c(v, p));
const bool = holds((v) => typeof v === "boolean", "must be a boolean");
const text = holds((v) => isStr(v) && v !== "", "must be a non-empty string");
/** A child-extension selector: pew's last match wins, so a negation could disable a required one (spec 5.2). */
const selector = holds(
  (v) => isStr(v) && v !== "" && !v.startsWith("!"),
  'must be a non-empty selector without a leading "!"',
);
const absolute = holds((v) => isStr(v) && v.startsWith("/"), "must be an absolute path");
const relative = holds(
  (v) => isStr(v) && v !== "" && !v.startsWith("/") && !v.split("/").some((s) => s === "." || s === ".."),
  'must be a relative path without "." or ".." segments',
);
const physicalRef = matches(PHYSICAL_REF, "a physical ref provider/model:thinking");

function list(item: Check, min = 0, max = Infinity): Check {
  return (v, p) => {
    if (!Array.isArray(v)) return fail(p, "must be an array");
    const size = v.length < min || v.length > max ? fail(p, `must have ${count(min, max)}`) : [];
    return [...size, ...v.flatMap((x, i) => item(x, at(p, i)))];
  };
}

/** An object with exactly these keys: unknown keys and missing keys are errors. */
function strict(fields: Record<string, Check>): Check {
  return (v, p) => {
    if (!isRecord(v)) return fail(p, "must be an object");
    const unknown = Object.keys(v).filter((k) => !Object.hasOwn(fields, k));
    return [
      ...unknown.flatMap((k) => fail(at(p, k), "unknown key")),
      ...Object.entries(fields).flatMap(([k, check]) =>
        Object.hasOwn(v, k) ? check(v[k], at(p, k)) : fail(at(p, k), "missing")
      ),
    ];
  };
}

/** An open map: every key and value checked; `required` keys must be present. */
function record(key: Check, value: Check, required: readonly string[] = []): Check {
  return (v, p) => {
    if (!isRecord(v)) return fail(p, "must be an object");
    return [
      ...required.filter((k) => !Object.hasOwn(v, k)).flatMap((k) => fail(at(p, k), "missing")),
      ...Object.entries(v).flatMap(([k, x]) => [...key(k, at(p, k)), ...value(x, at(p, k))]),
    ];
  };
}

const tierMap = (c: Check): Check => strict(Object.fromEntries(TIERS.map((t) => [t, c])));

const gate = strict({
  name: matches(/^[a-z][a-z0-9_]*$/, "a gate name ^[a-z][a-z0-9_]*$"),
  step: oneOf(GATE_STEPS),
  role: text, // a key of models: cross-field rule (b)
  when: oneOf(GATE_WHEN),
  sample: holds((v) => isNum(v) && v >= 0 && v <= 1, "must be a number in [0, 1]"),
});

const step = strict({
  instructions: absolute,
  skills: list(text),
  contextFiles: list(oneOf(CONTEXT_SCOPES)),
});

/** The field rules; `known` = the alias names every reference must name (null: `aliases` invalid). */
function fields(known: Set<string> | null): Check {
  const alias = holds((v) => isStr(v) && (known === null || known.has(v)), "must name an alias of `aliases`");
  return strict({
    version: oneOf([1]),
    aliases: record(matches(/^[A-Za-z][A-Za-z0-9_-]*$/, "an alias name"), physicalRef),
    localProviders: list(text, 1),
    workflows: strict({
      hybrid: strict({
        models: record(matches(/^[a-z][A-Za-z0-9]*$/, "a role name ^[a-z][A-Za-z0-9]*$"), tierMap(alias), ROLES),
        ladder: tierMap(list(alias, 1, 8)),
        reviews: tierMap(list(gate, 0, 8)), // names and roles: cross-field rule (b)
        localRetryCap: int(1, 8),
        planReviewRounds: int(1, 5),
        askRaiseToCritical: bool,
        finalizeCleanup: bool,
      }),
    }),
    maxSlices: int(1, 50),
    localHealthUrl: nullOr(
      matches(/^https?:\/\/[^\s/:][^\s/]*\/\S*$/, "a full http(s) URL with a host and its path"),
    ),
    gitDotDirs: list(absolute),
    // §14.1's ^[a-z0-9][a-z0-9/_-]*/$ without empty components (git check-ref-format rejects "//")
    featureBranchPrefix: matches(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9_-]+)*\/$/, "lowercase ref components ending in /"),
    artifacts: strict({ commit: bool, dir: relative, archiveDir: nullOr(absolute) }),
    slices: strict({
      maxFiles: int(1),
      maxImplLines: int(1),
      mechanicalFactor: holds((v) => isNum(v) && v >= 1, "must be a number ≥ 1"),
      onExceed: oneOf(ON_EXCEED),
    }),
    review: strict({ chunkLines: int(20), testPathMarkers: list(text), testKeep: list(text) }),
    budget: strict({ implementTurns: int(1) }),
    steps: strict(Object.fromEntries(STEPS.map((s) => [s, step]))),
    childExtensions: strict({ base: list(selector), research: list(selector) }),
    providerRequirements: record(text, selector), // ∈ childExtensions.base: cross-field rule (a)
    timeouts: strict({
      agentMs: int(1, MAX_TIMER_MS),
      implementMs: int(1, MAX_TIMER_MS),
      checkMs: int(1, MAX_TIMER_MS - CHECK_GRACE_MS),
    }),
  });
}

/** The value under `keys` when every part above it is an object, else undefined. */
function get(v: unknown, ...keys: string[]): unknown {
  for (const k of keys) {
    if (!isRecord(v) || !Object.hasOwn(v, k)) return undefined;
    v = v[k];
  }
  return v;
}

/**
 * The cross-field rules read only what the field rules passed: a part with an error at or
 * under its path is skipped, so a broken part never adds a second error (or throws).
 */
const passed = (errors: ConfigError[], path: string): boolean =>
  !errors.some((e) => e.path === path || e.path.startsWith(`${path}.`));

/** (a) D17, fail closed: a provider some alias routes to gets its required selector in `base`. */
function providerRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const parts = ["aliases", "providerRequirements", "childExtensions.base"];
  const values = parts.map((p) => get(raw, ...p.split(".")));
  if (values.includes(undefined) || !parts.every((p) => passed(errors, p))) return [];
  const [aliases, required, base] = values as [Record<string, string>, Record<string, string>, string[]];
  // an alias's provider: its ref provider/model:thinking up to the first "/"
  const routed = new Set(Object.values(aliases).map((ref) => ref.slice(0, ref.indexOf("/"))));
  return Object.entries(required)
    .filter(([provider, selector]) => routed.has(provider) && !base.includes(selector))
    .flatMap(([provider]) =>
      fail(at("providerRequirements", provider), `aliases route to ${provider}: must be an entry of childExtensions.base`)
    );
}

/** (b) D21: gate names unique per tier and no other step's name; every gate's role a key of `models`. */
function gateRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const models = get(raw, "workflows", "hybrid", "models");
  const roles = isRecord(models) ? new Set(Object.keys(models)) : null;
  return TIERS.flatMap((tier) => {
    const gates = get(raw, "workflows", "hybrid", "reviews", tier);
    if (!Array.isArray(gates)) return [];
    const seen = new Set<string>();
    return gates.flatMap((g: ReviewGate, i) => {
      const p = `workflows.hybrid.reviews.${tier}.${i}`;
      if (!passed(errors, p)) return [];
      const duplicate = seen.has(g.name) ? fail(at(p, "name"), `duplicate gate name in ${tier}`) : [];
      seen.add(g.name);
      const otherStep = g.name !== g.step && (STEPS as readonly string[]).includes(g.name)
        ? fail(at(p, "name"), `names step ${g.name}, not its own step ${g.step}`)
        : [];
      const role = roles !== null && !roles.has(g.role)
        ? fail(at(p, "role"), "must be a key of workflows.hybrid.models")
        : [];
      return [...duplicate, ...otherStep, ...role];
    });
  });
}

/** Parse `<agentDir>/pi-sdlc/config.json` (spec §14.2): all errors at once, or the value as given. */
export function parseConfig(raw: unknown): ConfigResult {
  const aliases = isRecord(raw) && isRecord(raw.aliases) ? new Set(Object.keys(raw.aliases)) : null;
  const fieldErrors = fields(aliases)(raw, ROOT);
  const errors = [...fieldErrors, ...providerRule(raw, fieldErrors), ...gateRule(raw, fieldErrors)];
  return errors.length === 0 ? { ok: true, value: raw as SdlcConfig } : { ok: false, errors };
}

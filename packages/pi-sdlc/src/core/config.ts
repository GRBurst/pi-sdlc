// Config parsing (spec §14.1, §14.2): the strict validator of `<agentDir>/pi-sdlc/config.json`,
// rendered by Home Manager. Every error is collected with its dot-joined path (a version other than 2 is the one exception: the only error), nothing is
// defaulted or rewritten. Pure: no node, pi or pew imports.
import { GATE_STEPS, GATE_WHEN, RISK_SIGNAL_KINDS, ROLES, STEPS, TIERS } from "./types.ts";
import type { ReviewGate, RiskSignalKind, Step, Tier, TierMap } from "./types.ts";
import { PHYSICAL_REF, THINKING_LEVELS } from "./model-ref.ts";

export { THINKING_LEVELS };

/** AGENTS.md scopes a step's agent loads (spec §6). */
export const CONTEXT_SCOPES = ["global", "project", "cwd"] as const;
export type ContextScope = (typeof CONTEXT_SCOPES)[number];

export const ON_EXCEED = ["warn", "reject"] as const;

/** The config version this core reads (v0.2.0, GD §9); any other is one error (spec §14.2 (c)). */
export const CONFIG_VERSION = 2;

/** The lowest tier at which a shift goes to the owner, or never (spec §5.6, §14.1). */
export const HUMAN_AT = [...TIERS, "never"] as const;
export type HumanAt = (typeof HUMAN_AT)[number];

/** The concept guardian (v0.2.0, spec §5.6, §14.1). */
export interface GuardianConfig {
  enable: boolean;
  humanAt: { shift1: HumanAt; shift2: HumanAt }; // S3 always goes to the owner
  rotateAfterSends: number; // 1..50; 1 = a fresh guardian per consult
  rotateAtTokens: number | null; // ≥ 10000 or null
  seedLedgerBytes: number; // 1024..65536
  inForceBytes: number; // 0..32768; 0 = no decisions in force
  maxRoundsPerTurn: number; // 1..5
  maxConsults: number; // 1..100: guardian sends per run
  maxAddedPaths: number; // 0..8; 0 = any scope need is S3
  queueMax: number; // 0..50
  adjustment: boolean;
}

/** What a tamper finding does to a review (spec §5.4, X10). */
export const TAMPER = ["flag", "fail"] as const;

/** A floor on a run's tier: any of these signal kinds together raise it to `tier` (spec §5.1, X3). */
export interface RiskFloorRule {
  when: RiskSignalKind[]; // 1..6 unique
  tier: Tier;
}

/** A language guide (spec §6, X7). */
export interface LanguageGuide {
  name: string; // ^[a-z][a-z0-9-]*$, unique
  guide: string; // absolute
  manifests: string[]; // file names, matched exactly against a path's last segment
  extensions: string[]; // ".rs" …
  steps: Step[]; // where the guide applies
}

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
  startAtCloud: boolean; // v0.2.0 (D24 Q8, spec §5.2): a slice may start at the cloud rung only with this on
  finalizeCleanup: boolean;
  riskFloor: RiskFloorRule[]; // 0..16
  guardian: GuardianConfig;
}

export interface SdlcConfig {
  version: typeof CONFIG_VERSION;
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
  review: {
    chunkLines: number;
    testPathMarkers: string[];
    testKeep: string[];
    hygieneMarkers: string[]; // 0..64 non-empty
    skipMarkers: string[]; // 0..64 non-empty
    tamper: (typeof TAMPER)[number];
  };
  languages: { max: number; guides: LanguageGuide[] }; // max 0..8; 0 = no guides
  budget: { implementTurns: number; guardianTurns: number }; // guardianTurns 1..100, per guardian send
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

/** A 0.1.x rendering is one clear error: re-render, never migrate (spec §14.1, GD §9). */
const V1_MESSAGE = "config version 1 is from pi-sdlc 0.1.x: re-render it with the pi-sdlc 0.2 module (version 2)";
const version: Check = (v, p) =>
  v === CONFIG_VERSION ? [] : fail(p, v === 1 ? V1_MESSAGE : `must be ${CONFIG_VERSION}`);

const guardian = strict({
  enable: bool,
  humanAt: strict({ shift1: oneOf(HUMAN_AT), shift2: oneOf(HUMAN_AT) }),
  rotateAfterSends: int(1, 50),
  rotateAtTokens: (v, p) => (v === null ? [] : int(10000)(v, p).map((e) => ({ ...e, message: `${e.message} or null` }))),
  seedLedgerBytes: int(1024, 65536),
  inForceBytes: int(0, 32768),
  maxRoundsPerTurn: int(1, 5),
  maxConsults: int(1, 100),
  maxAddedPaths: int(0, 8),
  queueMax: int(0, 50),
  adjustment: bool,
});

/** No entry twice: the error sits at the list itself. */
const distinct = (what: string): Check => (v, p) =>
  Array.isArray(v) && new Set(v).size !== v.length ? fail(p, `must not repeat ${what}`) : [];
const both = (...cs: Check[]): Check => (v, p) => cs.flatMap((c) => c(v, p));

const riskRule = strict({
  when: both(list(oneOf(RISK_SIGNAL_KINDS), 1, RISK_SIGNAL_KINDS.length), distinct("a kind")), // rule (e)
  tier: oneOf(TIERS),
});

/** A manifest is matched against a path's last segment, an extension is ext(p): other values never match (F4). */
const manifest = holds((v) => isStr(v) && v !== "" && !v.includes("/"), "must be a file name (no /)");
const extension = matches(/^\.[^./]+$/, 'an extension like ".rs"');

const languageGuide = strict({
  name: matches(/^[a-z][a-z0-9-]*$/, "a guide name ^[a-z][a-z0-9-]*$"), // unique, and
  guide: absolute, // a manifest or an extension: rule (d)
  manifests: list(manifest),
  extensions: list(extension),
  steps: list(oneOf(STEPS)),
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
    version,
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
        startAtCloud: bool,
        finalizeCleanup: bool,
        riskFloor: list(riskRule, 0, 16),
        guardian,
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
    review: strict({
      chunkLines: int(20),
      testPathMarkers: list(text),
      testKeep: list(text),
      hygieneMarkers: list(text, 0, 64),
      skipMarkers: list(text, 0, 64),
      tamper: oneOf(TAMPER),
    }),
    languages: strict({ max: int(0, 8), guides: list(languageGuide) }),
    budget: strict({ implementTurns: int(1), guardianTurns: int(1, 100) }),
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

/** (d) languages.guides: names unique, each guide with a manifest or an extension. */
function languageRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const guides = get(raw, "languages", "guides");
  if (!Array.isArray(guides)) return [];
  const seen = new Set<string>();
  return guides.flatMap((g: LanguageGuide, i) => {
    const p = `languages.guides.${i}`;
    // the name counts once its own rule passed, whatever else is wrong with the guide
    const named = isRecord(g) && passed(errors, at(p, "name"));
    const duplicate = named && seen.has(g.name) ? fail(at(p, "name"), "duplicate guide name") : [];
    if (named) seen.add(g.name);
    if (!passed(errors, p)) return duplicate;
    const unmatched = g.manifests.length + g.extensions.length === 0
      ? fail(at(p, "manifests"), "needs at least one manifest or extension")
      : [];
    return [...duplicate, ...unmatched];
  });
}

/**
 * Parse `<agentDir>/pi-sdlc/config.json` (spec §14.2): all errors at once, or the value as given.
 * A version other than 2 is the only error (rule (c)): the rest of the document is another shape.
 */
export function parseConfig(raw: unknown): ConfigResult {
  const aliases = isRecord(raw) && isRecord(raw.aliases) ? new Set(Object.keys(raw.aliases)) : null;
  const fieldErrors = fields(aliases)(raw, ROOT);
  const versionErrors = fieldErrors.filter((e) => e.path === "version");
  if (versionErrors.length > 0) return { ok: false, errors: versionErrors };
  const errors = [...fieldErrors, ...providerRule(raw, fieldErrors), ...gateRule(raw, fieldErrors), ...languageRule(raw, fieldErrors)];
  return errors.length === 0 ? { ok: true, value: raw as SdlcConfig } : { ok: false, errors };
}

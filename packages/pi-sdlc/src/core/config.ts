// Config parsing (spec §14.1, §14.2): the strict validator of `<agentDir>/pi-sdlc/config.json`,
// rendered by Home Manager. Every error is collected with its dot-joined path (a version other than 4 is the one exception: the only error), nothing is
// defaulted or rewritten. Pure: no node, pi or pew imports.
import { GATE_STEPS, GATE_WHEN, RISK_SIGNAL_KINDS, ROLES, STEPS, TIERS } from "./types.ts";
import type { ReviewGate, Step, TierMap } from "./types.ts";
import { PHYSICAL_REF, THINKING_LEVELS } from "./model-ref.ts";

export { THINKING_LEVELS };

/** AGENTS.md scopes a step's agent loads (spec §6). */
export const CONTEXT_SCOPES = ["global", "project", "cwd"] as const;
export type ContextScope = (typeof CONTEXT_SCOPES)[number];

export const ON_EXCEED = ["warn", "reject"] as const;

/** The config version this core reads (GD §9); any other is one error (spec §14.2 (c)). */
export const CONFIG_VERSION = 4;

/** The most agents one pew launch may run at once (pew 6.4.0's upper bound). */
export const MAX_CONCURRENCY = 16;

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

/** A command of the owner's that prints a witness document (`witness-doc.ts`); the plan phase runs it once per run. */
export interface WitnessCommand {
  name: string; // ^[a-z][a-z0-9-]{0,31}$, unique
  cmd: string; // shell text, run as it is
}

/** Deterministic tier scoring: weights per kind and level, vetoes, thresholds (since config version 3). */
export interface ScoringConfig {
  weights: Record<(typeof RISK_SIGNAL_KINDS)[number], { level1: number; level2: number }>;
  veto: (typeof RISK_SIGNAL_KINDS)[number][];
  thresholds: { standard: number; critical: number };
  thinTestsCap: number;
  fanIn: { level1: number; level2: number };
  docExtensions: string[];
  commands?: WitnessCommand[]; // 0..8, run in this order; absent: none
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

/** How many agents run at once per lane; each 1..16, together at most MAX_CONCURRENCY. */
export interface ConcurrencyConfig {
  readonly local: number;
  readonly cloud: number;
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
  readonly concurrency: ConcurrencyConfig;
  scoring: ScoringConfig;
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
    maxParallel?: number | null; // 1..16, the most slices built at the same time; absent or null: as many as `concurrency` allows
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

/** The concurrency of a launch: both lanes together. */
export function launchConcurrency(cfg: SdlcConfig): number {
  return cfg.workflows.hybrid.concurrency.local + cfg.workflows.hybrid.concurrency.cloud;
}

/** The most slices built at the same time: both lanes together, or `slices.maxParallel` when that is less. At 1 no two are. */
export function batchWidth(cfg: SdlcConfig): number {
  const agents = launchConcurrency(cfg);
  return Math.min(cfg.slices.maxParallel ?? agents, agents);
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

/** An object with exactly these keys: unknown keys and missing keys are errors, but for a missing one of `optional`. */
function strict(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
  const fields = { ...required, ...optional };
  return (v, p) => {
    if (!isRecord(v)) return fail(p, "must be an object");
    const unknown = Object.keys(v).filter((k) => !Object.hasOwn(fields, k));
    return [
      ...unknown.flatMap((k) => fail(at(p, k), "unknown key")),
      ...Object.entries(fields).flatMap(([k, check]) =>
        Object.hasOwn(v, k) ? check(v[k], at(p, k)) : Object.hasOwn(optional, k) ? [] : fail(at(p, k), "missing")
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

/** An older rendering is one clear error: re-render, never migrate (spec §14.1, GD §9). */
const OLDER_RENDERINGS: ReadonlyMap<unknown, string> = new Map([[1, "0.1.x"], [2, "0.2.x"], [3, "0.3.x"]]);
const version: Check = (v, p) => {
  if (v === CONFIG_VERSION) return [];
  const release = OLDER_RENDERINGS.get(v);
  return fail(p, release === undefined
    ? `must be ${CONFIG_VERSION}`
    : `config version ${v} is from pi-sdlc ${release}: re-render it with the current pi-sdlc module (version ${CONFIG_VERSION})`);
};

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

const witnessCommand = strict({
  name: matches(/^[a-z][a-z0-9-]{0,31}$/, "a command name ^[a-z][a-z0-9-]{0,31}$"), // unique: rule (g)
  cmd: holds((v) => isStr(v) && v !== "" && !v.includes("\u0000"), "must be a non-empty command without NUL"), // `q` takes no NUL
});
const levelWeights = strict({ level1: int(0, 20), level2: int(0, 20) });
const scoring = strict({
  weights: strict(Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, levelWeights]))),
  veto: both(
    list(
      both(oneOf(RISK_SIGNAL_KINDS), holds((v) => v !== "thin_or_missing_tests", "must not be thin_or_missing_tests")),
      0,
      RISK_SIGNAL_KINDS.length - 1,
    ),
    distinct("a kind"),
  ),
  thresholds: strict({ standard: int(1, 100), critical: int(1, 100) }),
  thinTestsCap: int(0, 20),
  fanIn: strict({ level1: int(1, 10000), level2: int(1, 10000) }),
  docExtensions: list(matches(/^\.[^./]+$/, 'an extension like ".md"'), 0, 32),
}, { commands: list(witnessCommand, 0, 8) }); // optional: a file rendered before the option is valid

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
        concurrency: strict({ local: int(1, MAX_CONCURRENCY), cloud: int(1, MAX_CONCURRENCY) }), // sum: cross-field rule (f)
        scoring,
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
    }, { maxParallel: nullOr(int(1, MAX_CONCURRENCY)) }), // optional: a file rendered before the option is valid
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

/**
 * (e) scoring: level2 ≥ level1, critical > standard, fanIn, the thin cap and the two largest level-1 points stay below critical.
 * Each check reads only parts whose field rules passed, and only numbers it finds there: a broken document never throws.
 */
function scoringRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const base = "workflows.hybrid.scoring";
  const sc = get(raw, "workflows", "hybrid", "scoring");
  if (!isRecord(sc)) return [];
  const ok = (sub: string): boolean => passed(errors, `${base}.${sub}`);
  /** The number at `keys` under scoring when that part passed its field rules, else undefined. */
  const num = (...keys: string[]): number | undefined => {
    const v = get(sc, ...keys);
    return ok(keys.join(".")) && isNum(v) ? v : undefined;
  };
  const out: ConfigError[] = [];
  for (const k of RISK_SIGNAL_KINDS) {
    const l1 = num("weights", k, "level1");
    const l2 = num("weights", k, "level2");
    if (ok(`weights.${k}`) && l1 !== undefined && l2 !== undefined && l2 < l1) {
      out.push(...fail(`${base}.weights.${k}.level2`, `must be ≥ level1 (${l1})`));
    }
  }
  const thOk = ok("thresholds");
  const standard = thOk ? num("thresholds", "standard") : undefined;
  const critical = thOk ? num("thresholds", "critical") : undefined;
  if (standard !== undefined && critical !== undefined && critical <= standard) {
    out.push(...fail(`${base}.thresholds.critical`, `must be greater than thresholds.standard (${standard})`));
  }
  const fanOk = ok("fanIn");
  const f1 = fanOk ? num("fanIn", "level1") : undefined;
  const f2 = fanOk ? num("fanIn", "level2") : undefined;
  if (f1 !== undefined && f2 !== undefined && f2 < f1) {
    out.push(...fail(`${base}.fanIn.level2`, `must be ≥ fanIn.level1 (${f1})`));
  }
  const cap = num("thinTestsCap");
  if (critical !== undefined && cap !== undefined && cap >= critical) {
    out.push(...fail(`${base}.thinTestsCap`, `must be below thresholds.critical (${critical})`));
  }
  if (critical !== undefined && cap !== undefined && ok("weights")) {
    const pts: { k: string; i: number; p: number }[] = [];
    RISK_SIGNAL_KINDS.forEach((k, i) => {
      const l1 = num("weights", k, "level1");
      if (l1 !== undefined) pts.push({ k, i, p: k === "thin_or_missing_tests" ? Math.min(l1, cap) : l1 });
    });
    const [a, b] = [...pts].sort((x, y) => y.p - x.p || x.i - y.i);
    if (pts.length === RISK_SIGNAL_KINDS.length && a && b && a.p + b.p >= critical) {
      out.push(...fail(`${base}.weights`, `two level-1 signals reach the critical threshold: ${a.k} (${a.p}) + ${b.k} (${b.p}) ≥ ${critical}`));
    }
  }
  return out;
}

/** (f) concurrency: both lanes together at most MAX_CONCURRENCY, read once both lanes passed. */
function concurrencyRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const base = "workflows.hybrid.concurrency";
  const local = get(raw, ...base.split("."), "local");
  const cloud = get(raw, ...base.split("."), "cloud");
  if (!isNum(local) || !isNum(cloud) || !passed(errors, at(base, "local")) || !passed(errors, at(base, "cloud"))) return [];
  const sum = local + cloud;
  return sum > MAX_CONCURRENCY ? fail(base, `local + cloud must be at most ${MAX_CONCURRENCY} (is ${sum})`) : [];
}

/** (g) scoring.commands: names unique. A name counts once its own rule passed, whatever else is wrong with its entry. */
function commandRule(raw: unknown, errors: ConfigError[]): ConfigError[] {
  const base = "workflows.hybrid.scoring.commands";
  const commands = get(raw, ...base.split("."));
  if (!Array.isArray(commands)) return [];
  const names = commands.map((c: unknown, i) => (passed(errors, `${base}.${i}.name`) ? get(c, "name") : undefined));
  return names.flatMap((name, i) => (name !== undefined && names.indexOf(name) < i ? fail(`${base}.${i}.name`, "duplicate command name") : []));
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
 * A version other than 4 is the only error (rule (c)): the rest of the document is another shape.
 */
export function parseConfig(raw: unknown): ConfigResult {
  const aliases = isRecord(raw) && isRecord(raw.aliases) ? new Set(Object.keys(raw.aliases)) : null;
  const fieldErrors = fields(aliases)(raw, ROOT);
  const versionErrors = fieldErrors.filter((e) => e.path === "version");
  if (versionErrors.length > 0) return { ok: false, errors: versionErrors };
  const errors = [...fieldErrors, ...providerRule(raw, fieldErrors), ...gateRule(raw, fieldErrors), ...languageRule(raw, fieldErrors), ...scoringRule(raw, fieldErrors), ...concurrencyRule(raw, fieldErrors), ...commandRule(raw, fieldErrors)];
  return errors.length === 0 ? { ok: true, value: raw as SdlcConfig } : { ok: false, errors };
}

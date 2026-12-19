// The module's rendered config.json against the real parseConfig (packages/pi-sdlc/src/core/config.ts; spec §14.2,
// plan M3.4), on the cases of checks/config-parse.nix, which runs it with CORE (the core's directory) and CASES (the
// cases as a JSON file) in the environment:
//   accepted:  no HM assertion fails, and parseConfig accepts the rendered document;
//   rejected:  an HM assertion fails, and parseConfig rejects the rendered document too; each fixture names its
//              cause on both sides (a prefix of an HM message, the path of a parseConfig error), and both must occur;
//   agreement: an option type that mirrors a parseConfig rule gives parseConfig's verdict at that path, value by
//              value, each set into `base` (a valid rendered document); a number in the path is a list index;
//   refs:      the resolver's verdict on a physical ref is model-ref.ts's PHYSICAL_REF.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { CORE, CASES } = process.env;
if (!CORE || !CASES) throw new Error("CORE and CASES are required");
const { parseConfig } = await import(pathToFileURL(`${CORE}/config.ts`).href);
const { PHYSICAL_REF } = await import(pathToFileURL(`${CORE}/model-ref.ts`).href);

type Rendered = { name: string; failed: string[]; config: unknown };
type Agreement = { path: (string | number)[]; values: { value: unknown; nix: boolean }[] };
type Rejected = Rendered & { hmPrefix: string; tsPath: string };
type Cases = {
  accepted: Rendered[];
  rejected: Rejected[];
  agreement: Agreement[];
  refs: { ref: string; nix: boolean }[];
  base: unknown;
};
type ConfigError = { path: string; message: string };

const cases: Cases = JSON.parse(readFileSync(CASES, "utf8"));
const errorsOf = (config: unknown): ConfigError[] => {
  const r = parseConfig(config);
  return r.ok ? [] : r.errors;
};

const problems: string[] = [];
if (cases.accepted.length === 0 || cases.rejected.length === 0 || cases.agreement.length === 0 || cases.refs.length === 0) {
  problems.push("a case list is empty");
}
for (const c of cases.accepted) {
  if (c.failed.length > 0) problems.push(`accepted "${c.name}": HM assertions fail: ${c.failed.join(" | ")}`);
  const errors = errorsOf(c.config);
  if (errors.length > 0) problems.push(`accepted "${c.name}": parseConfig rejects it: ${JSON.stringify(errors)}`);
}
for (const c of cases.rejected) {
  if (!c.failed.some((m) => m.startsWith(c.hmPrefix))) {
    problems.push(`rejected "${c.name}": no HM message starts with "${c.hmPrefix}": ${c.failed.join(" | ")}`);
  }
  const errors = errorsOf(c.config);
  if (!errors.some((e) => e.path === c.tsPath)) {
    problems.push(`rejected "${c.name}": parseConfig has no error at ${c.tsPath}: ${JSON.stringify(errors)}`);
  }
}
const baseErrors = errorsOf(cases.base);
if (baseErrors.length > 0) problems.push(`agreement: the base document does not parse: ${JSON.stringify(baseErrors)}`);
let values = 0;
const isObject = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
for (const a of isObject(cases.base) ? cases.agreement : []) {
  const key = a.path.join(".");
  for (const { value, nix } of a.values) {
    values++;
    const doc = structuredClone(cases.base) as Record<string | number, unknown>;
    let parent: unknown = doc;
    for (const k of a.path.slice(0, -1)) parent = typeof parent === "object" && parent !== null ? (parent as Record<string | number, unknown>)[k] : undefined;
    if (typeof parent !== "object" || parent === null) {
      problems.push(`agreement ${key}: the base document has no ${key}`);
      break;
    }
    (parent as Record<string | number, unknown>)[a.path[a.path.length - 1]] = value;
    const ts = !errorsOf(doc).some((e) => e.path === key);
    if (ts !== nix) problems.push(`agreement ${key} = ${JSON.stringify(value)}: the option type says ${nix}, parseConfig ${ts}`);
  }
}

for (const { ref, nix } of cases.refs) {
  values++;
  const ts = PHYSICAL_REF.test(ref);
  if (ts !== nix) problems.push(`ref ${JSON.stringify(ref)}: the resolver says ${nix}, PHYSICAL_REF ${ts}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`config-parse: ${cases.accepted.length} accepted, ${cases.rejected.length} rejected, ${values} values agree`);

// parseWitnessDoc (F3: CT-2, AC-8..AC-10, AC-20, INV-1): the strict parser of the document a configured witness command prints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";
import { parseWitnessDoc } from "../src/core/witness-doc.ts";
import type { CommandWitness } from "../src/core/witness-doc.ts";
import { Rng } from "./support/sim.ts";

const KIND_ERROR =
  "must be one of high_fan_in, public_or_wire_contract, auth_security_trust, schema_serialization_migration, concurrency_unsafe_ffi, thin_or_missing_tests, destructive_irreversible";
const PATH_ERROR = "must be a toplevel-relative path";
const DETAIL_ERROR = "must be a string of 1..256 characters";

/** A valid entry as a command prints it, with the given fields in place of its own. */
const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "auth_security_trust", level: 1, path: "src/a.ts", rule: "command", detail: "reads a token", ...over,
});
const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(entry()).filter(([k]) => k !== key));
const doc = (witnesses: unknown, over: Record<string, unknown> = {}): string => JSON.stringify({ version: 1, witnesses, ...over });
const rejected = (text: string, errors: string[], message?: string): void => assert.deepEqual(parseWitnessDoc(text), { ok: false, errors }, message ?? text);

test("CT-2: a valid document gives its witnesses, without their rule", () => {
  const text = doc([entry(), entry({ kind: "destructive_irreversible", level: 2, path: "b", detail: "drops a table" })]);
  assert.deepEqual(parseWitnessDoc(text), {
    ok: true,
    witnesses: [
      { kind: "auth_security_trust", level: 1, path: "src/a.ts", detail: "reads a token" },
      { kind: "destructive_irreversible", level: 2, path: "b", detail: "drops a table" },
    ],
  });
});

test("CT-2: 0 and 256 witnesses, every kind, and whitespace around the document are valid", () => {
  assert.deepEqual(parseWitnessDoc(doc([])), { ok: true, witnesses: [] });
  assert.deepEqual(parseWitnessDoc(`\n\t ${doc([])} \r\n`), { ok: true, witnesses: [] });
  const most = parseWitnessDoc(doc(Array.from({ length: 256 }, (_, i) => entry({ path: `f${i}` }))));
  assert.equal(most.ok && most.witnesses.length, 256);
  for (const kind of RISK_SIGNAL_KINDS) assert.ok(parseWitnessDoc(doc([entry({ kind })])).ok, kind);
});

test("AC-8: what is no JSON, the empty output included, and what is no object", () => {
  for (const text of ["", " \n", "no findings", "{", `${doc([])}${doc([])}`, `warning: slow\n${doc([])}`]) rejected(text, ["(root): not JSON"]);
  for (const text of ["[]", "null", "1", '"x"', "true"]) rejected(text, ["(root): must be an object"]);
});

test("AC-8: the document's keys: unknown ones in their order, then version, then witnesses", () => {
  rejected("{}", ["version: missing", "witnesses: missing"]);
  rejected('{"b":1,"witnesses":[],"a":2,"version":1}', ["b: unknown key", "a: unknown key"]);
  rejected('{"witnesses":{},"b":1,"version":2}', ["b: unknown key", "version: must be 1", "witnesses: must have 0..256 entries"]);
  rejected('{"__proto__":{},"version":1,"witnesses":[]}', ["__proto__: unknown key"]);
});

test("AC-8: version is the number 1", () => {
  for (const version of [0, 2, "1", null, true, [1]]) rejected(doc([], { version }), ["version: must be 1"]);
});

test("AC-8: witnesses is an array of at most 256 entries; a longer one is one error, whatever its entries hold", () => {
  for (const witnesses of [null, "", {}, 3, Array.from({ length: 257 }, () => entry()), Array.from({ length: 257 }, () => 1)]) {
    rejected(doc(witnesses), ["witnesses: must have 0..256 entries"], typeof witnesses);
  }
});

test("AC-8: the document's errors come first, then those of the entries in array order", () => {
  rejected(JSON.stringify({ witnesses: [entry({ level: 3 }), entry(), null], extra: 1, version: 2 }), [
    "extra: unknown key", "version: must be 1", "witnesses.0.level: must be 1 or 2", "witnesses.2: must be an object",
  ]);
});

test("AC-20: an entry that is no object", () => {
  for (const e of [null, [], "x", 1, true]) rejected(doc([entry(), e]), ["witnesses.1: must be an object"]);
});

test("AC-20: each missing field is named", () => {
  for (const key of ["kind", "level", "path", "rule", "detail"]) rejected(doc([without(key)]), [`witnesses.0.${key}: missing`]);
  rejected(doc([{}]), ["kind", "level", "path", "rule", "detail"].map((key) => `witnesses.0.${key}: missing`));
});

test("AC-20: each wrong field gives its message", () => {
  for (const kind of ["guess", "", null, 1, "constructor"]) rejected(doc([entry({ kind })]), [`witnesses.0.kind: ${KIND_ERROR}`]);
  for (const level of [0, 3, 1.5, "1", null, true]) rejected(doc([entry({ level })]), ["witnesses.0.level: must be 1 or 2"]);
  for (const rule of ["surface", "fan_in", "tests", "", null, 1]) rejected(doc([entry({ rule })]), ['witnesses.0.rule: must be "command"']);
});

test("AC-20: within an entry: unknown keys in their order, then kind, level, path, rule, detail", () => {
  rejected('{"version":1,"witnesses":[{"z":1,"detail":"","rule":"x","path":"/","level":9,"kind":"k","a":1}]}', [
    "witnesses.0.z: unknown key", "witnesses.0.a: unknown key", `witnesses.0.kind: ${KIND_ERROR}`, "witnesses.0.level: must be 1 or 2",
    `witnesses.0.path: ${PATH_ERROR}`, 'witnesses.0.rule: must be "command"', `witnesses.0.detail: ${DETAIL_ERROR}`,
  ]);
});

test("AC-9: a path is relative to the toplevel, without empty, . and .. segments and without control characters", () => {
  for (const path of ["src/a.ts", "a", ".github/x", "a/..b/c", "...", "with a blank/ü.ts", "a\\b", "p".repeat(4096), "a\u0080b"]) {
    assert.ok(parseWitnessDoc(doc([entry({ path })])).ok, JSON.stringify(path.slice(0, 40)));
  }
  const bad = [
    "", "/src/a.ts", "./src/a.ts", "src//a.ts", "src/../a.ts", "src/./a.ts", "..", ".", "src/", "a\nb", "a\u0000b", "a\u001fb", "a\u007fb", "p".repeat(4097), null, 1, ["src/a.ts"],
  ];
  for (const path of bad) rejected(doc([entry({ path })]), [`witnesses.0.path: ${PATH_ERROR}`], JSON.stringify(path)?.slice(0, 40));
});

test("AC-10: a detail is a string of 1 to 256 UTF-16 code units", () => {
  for (const detail of ["x", "x".repeat(256), "😀".repeat(128), "two\nlines"]) assert.ok(parseWitnessDoc(doc([entry({ detail })])).ok, detail.slice(0, 20));
  for (const detail of ["", "x".repeat(257), `${"😀".repeat(128)}x`, null, 7, {}]) rejected(doc([entry({ detail })]), [`witnesses.0.detail: ${DETAIL_ERROR}`]);
});

test("INV-1: a key that occurs twice in one object, however it is spelt, is an error: JSON.parse would keep its last value only", () => {
  const TWICE = ["(root): a key occurs twice in one object"];
  const [found, twice] = [JSON.stringify(entry({ level: 2 })), (fields: string) => `{"version":1,"witnesses":[${fields}]}`];
  const hostile = 'zz","rule":"command","detail":"x"}],"witnesses":[{"kind":"high_fan_in","level":1,"path":"zz'; // a file's name, printed unescaped
  for (const text of [
    twice(`${found},${JSON.stringify(entry({ path: "NAME" }))}`).replace("NAME", hostile),
    `{"witnesses":[${found}],"version":1,"witnesses":[]}`,
    `{"witnesses":[${found}],"version":1,"\\u0077itnesses" : []}`,
    `{"witnesses":[{"level":9,"other":[]}],"version":1,"witnesses":[]}`,
    '{"version":1,"version":1,"witnesses":[]}',
    twice(found.replace('"level":2', '"level":2,"level":1')),
    twice(`${found},${found.replace("{", '{"\\u006bind"\n:"high_fan_in",')}`),
    `{"witnesses":"${'\\"'.repeat(500_000)}","version":1,"witnesses":[]}`,
  ]) {
    assert.doesNotThrow(() => JSON.parse(text));
    rejected(text, TWICE, text.slice(0, 200));
  }
});

test("INV-1: text that only looks like keys, in a path or a detail, is no key", () => {
  for (const like of ['"level":2,"level":1', 'a":', "\\", '\\"', '\\":"', '"', ":", "::", '{"a":1}', '\\u0022:"']) {
    const e = entry({ path: like, detail: like });
    assert.deepEqual(parseWitnessDoc(doc([e, e])).ok, true, like);
  }
});

/** What makes a generated entry wrong, each with the one error it gives. */
const FAULTS: readonly [error: string, spoil: (e: Record<string, unknown>) => unknown][] = [
  [": must be an object", () => null],
  [".extra: unknown key", (e) => ({ ...e, extra: 1 })],
  [".detail: missing", ({ detail: _, ...rest }) => rest],
  [`.kind: ${KIND_ERROR}`, (e) => ({ ...e, kind: "guess" })],
  [".level: must be 1 or 2", (e) => ({ ...e, level: 0 })],
  [`.path: ${PATH_ERROR}`, (e) => ({ ...e, path: "../a" })],
  ['.rule: must be "command"', (e) => ({ ...e, rule: "tests" })],
  [`.detail: ${DETAIL_ERROR}`, (e) => ({ ...e, detail: "" })],
];

test("INV-1: of 500 generated documents, those without a fault give their entries in order, the others every planted error and no witness", () => {
  const rng = new Rng(0xf3);
  const seen = { ok: 0, failed: 0 };
  for (let run = 0; run < 500; run++) {
    const errors: string[] = [];
    const clean: CommandWitness[] = [];
    const entries = Array.from({ length: rng.int(0, 12) }, (_, i): unknown => {
      const w: CommandWitness = {
        kind: rng.pick(RISK_SIGNAL_KINDS), level: rng.pick([1, 2] as const), path: rng.pick(["src/a.ts", "src/a.ts", "b", "c d/ü"]), detail: rng.pick(["x", "two\nlines", "y".repeat(256), '"level":2', "\\"]),
      };
      clean.push(w);
      const printed = { ...w, rule: "command" };
      if (!rng.chance(0.08)) return printed;
      const [error, spoil] = rng.pick(FAULTS);
      errors.push(`witnesses.${i}${error}`);
      return spoil(printed);
    });
    seen[errors.length === 0 ? "ok" : "failed"]++;
    assert.deepEqual(parseWitnessDoc(doc(entries)), errors.length === 0 ? { ok: true, witnesses: clean } : { ok: false, errors }, `run ${run}`);
  }
  assert.ok(seen.ok > 100 && seen.failed > 100, JSON.stringify(seen));
});

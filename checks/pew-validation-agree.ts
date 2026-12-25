// The tests' mirror of pew's checkpoint validation (packages/pi-sdlc/test/support/pew-validation.ts) against pew's
// own dist (`validateCheckpoint` of `./validation`, `jsonValue` of `./utils`), on one list of cases: the same
// verdict, the same error code and message, the same returned value. Then the interpreter of the same repository against
// pew's own `RunLifecycle`: a call of a run that pew has ended is `CANCELLED`, a checkpoint too, which the interpreter
// knows by pew's words. Run by checks/pew-validation.nix with PEW (pew's package root) and MIRROR (the mirror's path) in
// the environment.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const { PEW, MIRROR } = process.env;
if (!PEW || !MIRROR) throw new Error("PEW and MIRROR are required");
const real = {
  ...(await import(pathToFileURL(`${PEW}/dist/src/validation.js`).href)),
  ...(await import(pathToFileURL(`${PEW}/dist/src/utils.js`).href)),
};
const mirror = await import(pathToFileURL(MIRROR).href);

type Outcome = { ok: true; value: unknown } | { ok: false; code: unknown; message: string };
const run = (f: (v: unknown) => unknown, v: unknown): Outcome => {
  try {
    return { ok: true, value: f(v) };
  } catch (e) {
    const err = e as { code?: unknown; message?: string };
    return { ok: false, code: err.code, message: String(err.message) };
  }
};

const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
const shared = { a: 1 };
class Klass {
  x = 1;
}
const symKey = { [Symbol("k")]: 1 };
const nullProto = Object.assign(Object.create(null), { a: 1 });
// eslint-disable-next-line no-sparse-arrays
const holes = [1, , 3];

const values: [string, unknown][] = [
  ["null", null], ["true", true], ["string", "s"], ["number", 1.5], ["NaN", NaN], ["Infinity", Infinity], ["-0", -0],
  ["undefined", undefined], ["function", () => 1], ["symbol", Symbol("s")], ["bigint", 1n], ["date", new Date(0)],
  ["class instance", new Klass()], ["symbol key", symKey], ["null prototype", nullProto], ["cyclic", cyclic],
  ["shared, not cyclic", [shared, shared]], ["array with holes", holes], ["nested", { a: [1, { b: null }] }],
  ["array", []], ["empty object", {}], ["Map", new Map()], ["undefined member", { a: undefined }],
];

let n = 0;
const same = (what: string, f: string, ...args: [unknown]) => {
  const a = run(mirror[f], args[0]);
  const b = run(real[f], args[0]);
  assert.deepEqual(a, b, `${what}: ${f} differs (mirror ${JSON.stringify(a)}, pew ${JSON.stringify(b)})`);
  n++;
};

for (const [what, v] of values) {
  same(`jsonValue(${what})`, "jsonValue", v);
  same(`context ${what}`, "validateCheckpoint", { name: "n", prompt: "p", context: v });
  same(`input ${what}`, "validateCheckpoint", v);
}

const ok = { name: "n", prompt: "p", context: {} };
const shapes: [string, unknown][] = [
  ["valid", ok], ["extra key", { ...ok, view: 1 }], ["missing name", { prompt: "p", context: {} }],
  ["missing prompt", { name: "n", context: {} }], ["missing context", { name: "n", prompt: "p" }],
  ["empty name", { ...ok, name: "" }], ["blank name", { ...ok, name: " \t\n" }], ["padded name", { ...ok, name: " n " }],
  ["numeric name", { ...ok, name: 1 }], ["numeric prompt", { ...ok, prompt: 1 }], ["empty prompt", { ...ok, prompt: "" }],
  ["array input", [ok]], ["string input", "x"], ["symbol-keyed input", { ...ok, [Symbol("s")]: 1 }],
];
for (const [what, v] of shapes) same(what, "validateCheckpoint", v);

// Byte caps: the prompt's 1024 and the context's 4096 UTF-8 bytes, ASCII and multibyte, either side of the edge.
for (const ch of ["a", "é", "€", "😀"]) {
  const w = Buffer.byteLength(ch);
  for (let bytes = 1020; bytes <= 1032; bytes++) {
    const prompt = ch.repeat(Math.floor(bytes / w));
    same(`prompt ${ch} ${Buffer.byteLength(prompt)}B`, "validateCheckpoint", { ...ok, prompt });
  }
  for (let bytes = 4086; bytes <= 4100; bytes++) {
    const context = ch.repeat(Math.max(0, Math.floor((bytes - 2) / w)));
    same(`context ${ch} ${Buffer.byteLength(JSON.stringify(context))}B`, "validateCheckpoint", { ...ok, context });
  }
}
same("context object near the cap", "validateCheckpoint", { ...ok, context: { k: "x".repeat(4096 - 8) } });
same("context object over the cap", "validateCheckpoint", { ...ok, context: { k: "x".repeat(4096 - 7) } });
// A lone surrogate is one 3-byte replacement in Buffer.byteLength and an escape in JSON.stringify.
same("lone surrogate prompt", "validateCheckpoint", { ...ok, prompt: "\ud800".repeat(342) });
same("lone surrogate context", "validateCheckpoint", { ...ok, context: "\ud800".repeat(682) });

assert.ok(n > 150, `only ${n} cases ran`);
console.log(`pew-validation-agree: ${n} cases, the mirror agrees with pew`);

const { RunLifecycle } = await import(pathToFileURL(`${PEW}/dist/src/host-runtime.js`).href);
const { makeInterpreter } = await import(new URL("../../src/adapter/interpreter.ts", pathToFileURL(MIRROR)).href);
for (const state of ["stopped", "interrupted"]) {
  const lifecycle = new RunLifecycle(state);
  const ctx = { run: { runId: "r1" }, shell: () => lifecycle.enter(), checkpoint: () => lifecycle.enterAwaitingInput() };
  const interpreter = makeInterpreter(
    ctx,
    { timeouts: { agentMs: 1, implementMs: 1 }, budgetMarks: { take: () => undefined }, readUsage: () => Promise.reject(new Error("unused")) },
  );
  for (const effect of [
    { kind: "shell", label: "s", cmd: "true", bare: "true", worktree: null, timeoutMs: 1 },
    { kind: "checkpoint", name: "n", prompt: "p", context: [], view: null },
  ]) {
    const answer = await interpreter.run(effect, ctx);
    assert.equal(answer.code, "CANCELLED", `a ${effect.kind} of a run pew has marked ${state}: ${JSON.stringify(answer)}`);
  }
}
console.log("pew-validation-agree: the calls of a run that pew has ended are CANCELLED");

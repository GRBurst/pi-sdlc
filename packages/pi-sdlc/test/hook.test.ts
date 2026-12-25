// The pew preparation hook `sdlcStep` (spec §6): config loading, schema, and what `prepare` sets
// per step. Expected values are written out from §6, independent of the registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir, loadConfig, makeRunConfigs } from "../src/adapter/config-io.ts";
import type { IoDeps } from "../src/adapter/config-io.ts";
import { makeSdlcStepHook as makeHook } from "../src/adapter/hook.ts";
import { STEPS } from "../src/core/types.ts";
import type { Step } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { schemaErrors } from "./support/schema-validate.ts";

const READ = ["!*", "read", "grep", "find", "ls", "context_*"];
const ALL = ["*", "!agent", "!get_subagent_result", "!steer_subagent"];
const TOOLS: Record<Step, string[]> = {
  recon: READ,
  design: [...READ, "web_search", "web_fetch"],
  brief: READ,
  plan: [...READ, "web_search", "web_fetch"],
  plan_review: [...READ, "web_search", "web_fetch"],
  implement: ALL,
  fix: ALL,
  pre_review: [...READ, "web_search", "web_fetch"],
  final_review: [...READ, "web_search", "web_fetch"],
  audit: [...READ, "web_search", "web_fetch"],
  cleanup: ALL,
  guardian: READ, // v0.2.0: read-only, base extensions
};
const RESEARCH: Step[] = ["design", "plan", "plan_review", "pre_review", "final_review", "audit"];

/** Without a working run: the configuration is the file's (that of a run: run-configs.test.ts). */
const makeSdlcStepHook = (d: IoDeps) => makeHook(d, makeRunConfigs(d));

interface Env {
  home: string;
  dir: string; // <agentDir>/pi-sdlc
  cleanup: () => void;
}
function setup(): Env {
  const home = mkdtempSync(join(tmpdir(), "sdlc-hook-"));
  const dir = join(home, ".pi", "agent", "pi-sdlc");
  mkdirSync(dir, { recursive: true });
  return { home, dir, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

function writeConfig(e: Env, mutate?: (c: ReturnType<typeof defaultConfig>) => void) {
  const cfg = defaultConfig();
  cfg.childExtensions = { base: ["/e/base/**"], research: ["/e/research/**"] };
  for (const s of STEPS) {
    const p = join(e.dir, `${s}.md`);
    writeFileSync(p, `instructions of ${s}\n`);
    cfg.steps[s].instructions = p;
  }
  cfg.steps.design.skills = ["sk-a"];
  cfg.steps.plan.contextFiles = ["project"];
  mutate?.(cfg);
  writeFileSync(join(e.dir, "config.json"), JSON.stringify(cfg));
  return cfg;
}

const deps = (e: Env) => ({ env: {}, home: e.home, readFile: (p: string) => readFile(p, "utf8") });
const fresh = () => ({ tools: ["x"], skills: ["x"], extensions: ["x"], systemPromptAppend: "", settings: {} });
const ctxOf = (options: Record<string, unknown>) => ({
  options: { label: "L", model: "m", outputSchema: {}, timeoutMs: 1000, ...options },
});

test("agentDir: PI_CODING_AGENT_DIR wins, else <home>/.pi/agent; empty value ignored", () => {
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/x/agent" }, "/h"), "/x/agent");
  assert.equal(agentDir({}, "/h"), "/h/.pi/agent");
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "" }, "/h"), "/h/.pi/agent");
});

test("agentDir expands ~ and ~/x like pi's getAgentDir, nothing else", () => {
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~" }, "/h"), "/h");
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~/agent" }, "/h"), "/h/agent");
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "~x/agent" }, "/h"), "~x/agent");
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: "/a/~/b" }, "/h"), "/a/~/b");
});

test("loadConfig: missing file, bad JSON and parse errors are results, not throws", async () => {
  const e = setup();
  try {
    const d = deps(e);
    rmSync(join(e.dir, "config.json"), { force: true });
    const missing = await loadConfig(d);
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? "" : missing.error, /config\.json/);

    writeFileSync(join(e.dir, "config.json"), "{nope");
    const bad = await loadConfig(d);
    assert.equal(bad.ok, false);
    assert.match(bad.ok ? "" : bad.error, /JSON/);

    writeFileSync(join(e.dir, "config.json"), JSON.stringify({ version: 1 }));
    const invalid = await loadConfig(d);
    assert.equal(invalid.ok, false);
    assert.equal(
      invalid.ok ? "" : invalid.error,
      `${join(e.dir, "config.json")} is invalid: version: config version 1 is from pi-sdlc 0.1.x: re-render it with the current pi-sdlc module (version 4)`,
    );

    const cfg = writeConfig(e);
    const good = await loadConfig(d);
    assert.deepEqual(good.ok && good.value, cfg);
  } finally {
    e.cleanup();
  }
});

test("hook schema is exactly the open schema: sdlcStep (enum of the 12 steps), sdlcTurnToken and sdlcGuides", () => {
  const e = setup();
  try {
    const h = makeSdlcStepHook(deps(e));
    assert.deepEqual(h.optionsSchema, {
      type: "object",
      properties: {
        sdlcStep: { enum: [...STEPS] },
        sdlcTurnToken: { type: "string" },
        sdlcGuides: { type: "array", items: { type: "string" } },
      },
    });
  } finally {
    e.cleanup();
  }
});

test("hook schema behaviour: no step and foreign keys pass; bogus step and non-string token fail", () => {
  const e = setup();
  try {
    const schema = makeSdlcStepHook(deps(e)).optionsSchema;
    assert.deepEqual(schemaErrors(schema, { label: "L", model: "m", outputSchema: {}, timeoutMs: 1 }), []);
    assert.deepEqual(schemaErrors(schema, { sdlcStep: "recon", foreign: 1 }), []);
    for (const s of STEPS) assert.deepEqual(schemaErrors(schema, { sdlcStep: s, sdlcTurnToken: "t" }), []);
    assert.notDeepEqual(schemaErrors(schema, { sdlcStep: "bogus" }), []);
    assert.notDeepEqual(schemaErrors(schema, { sdlcStep: 3 }), []);
    assert.notDeepEqual(schemaErrors(schema, { sdlcTurnToken: 5 }), []);
  } finally {
    e.cleanup();
  }
});

test("no sdlcStep: configuration untouched, config not even read", async () => {
  const e = setup();
  try {
    let reads = 0;
    const h = makeSdlcStepHook({ ...deps(e), readFile: async (p) => (reads++, readFile(p, "utf8")) });
    const c = fresh();
    const before = structuredClone(c);
    await h.prepare(c, ctxOf({}));
    assert.deepEqual(c, before);
    assert.equal(reads, 0);
  } finally {
    e.cleanup();
  }
});

for (const s of STEPS) {
  test(`prepare sets append, skills, extensions, tools, contextFiles for ${s}`, async () => {
    const e = setup();
    try {
      const cfg = writeConfig(e);
      const h = makeSdlcStepHook(deps(e));
      const c: Record<string, unknown> = { ...fresh(), contextFiles: ["global"] };
      await h.prepare(c as never, ctxOf({ sdlcStep: s, sdlcTurnToken: "t" }));
      assert.equal(c.systemPromptAppend, `instructions of ${s}\n`);
      assert.deepEqual(c.skills, ["!*", ...cfg.steps[s].skills]);
      assert.deepEqual(c.extensions, ["!*", "/e/base/**", ...(RESEARCH.includes(s) ? ["/e/research/**"] : [])]);
      assert.deepEqual(c.tools, TOOLS[s]);
      assert.deepEqual(c.contextFiles, cfg.steps[s].contextFiles);
      assert.deepEqual(c.settings, {});
    } finally {
      e.cleanup();
    }
  });
}

test("prepare appends after an existing systemPromptAppend", async () => {
  const e = setup();
  try {
    writeConfig(e);
    const c = { ...fresh(), systemPromptAppend: "base" };
    await makeSdlcStepHook(deps(e)).prepare(c, ctxOf({ sdlcStep: "fix" }));
    assert.equal(c.systemPromptAppend, "base\n\ninstructions of fix\n");
  } finally {
    e.cleanup();
  }
});

test("the config and the instruction file are re-read on every call", async () => {
  const e = setup();
  try {
    const cfg = writeConfig(e);
    const h = makeSdlcStepHook(deps(e));
    const a = fresh();
    await h.prepare(a, ctxOf({ sdlcStep: "recon" }));
    writeConfig(e, (c) => {
      c.childExtensions.base = ["/e/other/**"];
    });
    writeFileSync(cfg.steps.recon.instructions, "changed\n");
    const b = fresh();
    await h.prepare(b, ctxOf({ sdlcStep: "recon" }));
    assert.equal(a.systemPromptAppend, "instructions of recon\n");
    assert.equal(b.systemPromptAppend, "changed\n");
    assert.deepEqual(b.extensions, ["!*", "/e/other/**"]);
  } finally {
    e.cleanup();
  }
});

test("the guide files are re-read on every call", async () => {
  const e = setup();
  try {
    writeGuides(e);
    const h = makeSdlcStepHook(deps(e));
    const a = fresh();
    await h.prepare(a, ctxOf({ sdlcStep: "fix", sdlcGuides: ["rust"] }));
    writeFileSync(join(e.dir, "rust.md"), "NEW rust\n");
    const b = fresh();
    await h.prepare(b, ctxOf({ sdlcStep: "fix", sdlcGuides: ["rust"] }));
    assert.equal(a.systemPromptAppend, "instructions of fix\n\n\nLanguage guide: rust\nRUST guide\n");
    assert.equal(b.systemPromptAppend, "instructions of fix\n\n\nLanguage guide: rust\nNEW rust\n");
  } finally {
    e.cleanup();
  }
});

test("a bad config, an unknown step or an unreadable instruction file rejects, naming the cause", async () => {
  const e = setup();
  try {
    const h = makeSdlcStepHook(deps(e));
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "recon" })), { message: /^sdlcStep: .*config\.json/ });
    writeConfig(e);
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "bogus" })), /bogus/);
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: 3 })), /sdlcStep/);
    rmSync(join(e.dir, "audit.md"));
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "audit" })), { message: /^sdlcStep: .*audit\.md/ });
  } finally {
    e.cleanup();
  }
});

function writeGuides(e: Env) {
  const rust = join(e.dir, "rust.md");
  const nix = join(e.dir, "nix.md");
  writeFileSync(rust, "RUST guide\n");
  writeFileSync(nix, "NIX guide");
  writeConfig(e, (c) => {
    c.languages.guides[0].guide = rust;
    c.languages.guides[1].guide = nix;
  });
}

test("sdlcGuides schema: array of strings passes, other shapes fail", () => {
  const e = setup();
  try {
    const schema = makeSdlcStepHook(deps(e)).optionsSchema;
    assert.deepEqual(schemaErrors(schema, { sdlcStep: "fix", sdlcGuides: ["rust", "nix"] }), []);
    assert.deepEqual(schemaErrors(schema, { sdlcGuides: [] }), []);
    assert.notDeepEqual(schemaErrors(schema, { sdlcGuides: "rust" }), []);
    assert.notDeepEqual(schemaErrors(schema, { sdlcGuides: [1] }), []);
  } finally {
    e.cleanup();
  }
});

test("sdlcGuides: after the instructions, in the given order, `Language guide: <name>` line then the file bytes", async () => {
  const e = setup();
  try {
    writeGuides(e);
    const h = makeSdlcStepHook(deps(e));
    const c = fresh();
    await h.prepare(c, ctxOf({ sdlcStep: "fix", sdlcGuides: ["nix", "rust"] }));
    assert.equal(
      c.systemPromptAppend,
      "instructions of fix\n\n\nLanguage guide: nix\nNIX guide\n\nLanguage guide: rust\nRUST guide\n",
    );
    const base = { ...fresh(), systemPromptAppend: "base" };
    await h.prepare(base, ctxOf({ sdlcStep: "recon", sdlcGuides: ["rust"] }));
    assert.equal(base.systemPromptAppend, "base\n\ninstructions of recon\n\n\nLanguage guide: rust\nRUST guide\n");
  } finally {
    e.cleanup();
  }
});

test("sdlcGuides absent or []: byte-identical to the no-guides output; guardian prepared from the registry", async () => {
  const e = setup();
  try {
    writeGuides(e);
    const h = makeSdlcStepHook(deps(e));
    for (const s of STEPS) {
      const a = fresh();
      await h.prepare(a, ctxOf({ sdlcStep: s }));
      const b = fresh();
      await h.prepare(b, ctxOf({ sdlcStep: s, sdlcGuides: [] }));
      assert.equal(a.systemPromptAppend, `instructions of ${s}\n`);
      assert.deepEqual(b, a);
    }
    const g = fresh();
    await h.prepare(g, ctxOf({ sdlcStep: "guardian", sdlcGuides: ["rust"] }));
    assert.equal(g.systemPromptAppend, "instructions of guardian\n\n\nLanguage guide: rust\nRUST guide\n");
    assert.deepEqual(g.tools, TOOLS.guardian);
    assert.deepEqual(g.extensions, ["!*", "/e/base/**"]);
    const n = fresh();
    await h.prepare(n, ctxOf({ sdlcGuides: ["rust"] }));
    assert.deepEqual(n, fresh());
  } finally {
    e.cleanup();
  }
});

test("sdlcGuides: unknown name, unreadable file or bad shape rejects with `sdlcGuides: …`", async () => {
  const e = setup();
  try {
    writeGuides(e);
    const h = makeSdlcStepHook(deps(e));
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "fix", sdlcGuides: ["rust", "cobol"] })), {
      message: /^sdlcGuides: .*cobol/,
    });
    rmSync(join(e.dir, "nix.md"));
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "fix", sdlcGuides: ["nix"] })), {
      message: /^sdlcGuides: .*nix\.md/,
    });
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "fix", sdlcGuides: "rust" })), { message: /^sdlcGuides: / });
    await assert.rejects(h.prepare(fresh(), ctxOf({ sdlcStep: "fix", sdlcGuides: [1] })), { message: /^sdlcGuides: expected an array/ });
    const long = await h.prepare(fresh(), ctxOf({ sdlcStep: "fix", sdlcGuides: ["x".repeat(5000), 1] })).then(
      () => "",
      (err: Error) => err.message,
    );
    assert.ok(long.startsWith("sdlcGuides: ") && long.length < 400, `message length ${long.length}`);
    for (const guides of [["rust", "cobol"], ["nix"], "rust", [1]]) {
      const c = fresh();
      await assert.rejects(h.prepare(c, ctxOf({ sdlcStep: "fix", sdlcGuides: guides })), { message: /^sdlcGuides: / });
      assert.deepEqual(c, fresh());
    }
  } finally {
    e.cleanup();
  }
});

test("prepare drops the exclusions of tools pew does not authorize (v0.2.2), keeps them otherwise", async () => {
  const e = setup();
  try {
    writeConfig(e);
    const h = makeSdlcStepHook(deps(e));
    const run = async (capabilities: unknown) => {
      const c: Record<string, unknown> = { ...fresh(), contextFiles: ["global"] };
      const ctx = { ...ctxOf({ sdlcStep: "implement", sdlcTurnToken: "t" }), ...(capabilities === undefined ? {} : { capabilities }) };
      await h.prepare(c as never, ctx as never);
      return c.tools;
    };
    assert.deepEqual(await run({ tools: ["read", "bash"] }), ["*"]);
    assert.deepEqual(await run({ tools: ["read", "agent"] }), ["*", "!agent"]);
    assert.deepEqual(await run(undefined), ALL);
    assert.deepEqual(await run({}), ALL);
    assert.deepEqual(await run({ tools: "agent" }), ALL);
  } finally {
    e.cleanup();
  }
});

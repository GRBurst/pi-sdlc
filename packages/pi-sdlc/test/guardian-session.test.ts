// T guardian, part 2 (spec §5.6 Handle, rotation, seed; rev 6.1 M9, M11; plan M6.14): `shouldRotate`, `guardianEffect`,
// `seed` with `SEED_CAPS`, `consultPrompt`, `queuePrompt`. Literals from the spec; the size property over generated designs.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  consultPrompt, firstGeneration, guardianEffect, nextGeneration, QUEUE_BATCH_MAX, queuePrompt, seed, SEED_CAPS, shouldRotate,
  startsWithSeed,
} from "../src/core/guardian.ts";
import type { GuardianGen, SeedFacts } from "../src/core/guardian.ts";
import { digestLine } from "../src/core/ledger.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Effect } from "../src/core/types.ts";
import type { Design, LedgerEntry, LedgerSource, Question, Requirement, Ruling, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { cpuTimed } from "./support/cpu-time.ts";

const cfgOf = (g: Partial<{ rotateAfterSends: number; rotateAtTokens: number | null; seedLedgerBytes: number }> = {}) => {
  const cfg = defaultConfig();
  Object.assign(cfg.workflows.hybrid.guardian, g);
  return cfg;
};
const gen = (over: Partial<GuardianGen> = {}): GuardianGen => ({ generation: 1, sends: 0, lastContextTokens: null, ...over });

// ---- shouldRotate ----

describe("shouldRotate: sends ≥ rotateAfterSends ∨ (lastContextTokens ≠ null ∧ ≥ rotateAtTokens)", () => {
  test("the defaults are 8 sends and 100000 tokens", () => {
    const g = defaultConfig().workflows.hybrid.guardian;
    assert.equal(g.rotateAfterSends, 8);
    assert.equal(g.rotateAtTokens, 100000);
  });
  test("by sends: at the limit, not below it", () => {
    const cfg = cfgOf();
    assert.equal(shouldRotate(gen({ sends: 7 }), cfg), null);
    assert.equal(shouldRotate(gen({ sends: 8 }), cfg), "sends");
    assert.equal(shouldRotate(gen({ sends: 9 }), cfg), "sends");
    assert.equal(shouldRotate(gen({ sends: 0 }), cfg), null);
  });
  test("by tokens: at the limit, not below it; null never rotates", () => {
    const cfg = cfgOf();
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: 99999 }), cfg), null);
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: 100000 }), cfg), "tokens");
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: 5000000 }), cfg), "tokens");
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: null }), cfg), null);
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: 0 }), cfg), null);
  });
  test("rotateAtTokens null is off, however large the last context", () => {
    assert.equal(shouldRotate(gen({ sends: 1, lastContextTokens: 9e9 }), cfgOf({ rotateAtTokens: null })), null);
  });
  test("both reasons: sends is named first", () => {
    assert.equal(shouldRotate(gen({ sends: 8, lastContextTokens: 100000 }), cfgOf()), "sends");
  });
  test("variant F (rotateAfterSends 1): rotates after every send, never before the first", () => {
    const f = cfgOf({ rotateAfterSends: 1 });
    assert.equal(shouldRotate(gen({ sends: 0 }), f), null);
    assert.equal(shouldRotate(gen({ sends: 1 }), f), "sends");
  });
  test("a fresh generation (nextGeneration) starts clean: no sends, no stale token count, generation + 1", () => {
    const next = nextGeneration(gen({ generation: 3, sends: 8, lastContextTokens: 200000 }));
    assert.deepEqual(next, { generation: 4, sends: 0, lastContextTokens: null });
    assert.equal(shouldRotate(next, cfgOf()), null);
    assert.deepEqual(firstGeneration(), { generation: 1, sends: 0, lastContextTokens: null });
  });
});

// ---- guardianEffect and startsWithSeed ----

describe("guardianEffect (spec §5.6 Handle)", () => {
  test("a handled guardian: step guardian, outside every scope, session guardian-g<g>, label guardian:-:<g>, no guides", () => {
    const e = guardianEffect(gen({ generation: 3, sends: 2 }), cfgOf(), "standard", "ASK\n", "ruling", () => "SEED\n");
    assert.equal(e.step, "guardian");
    assert.equal(e.worktree, null);
    assert.equal(e.session, "guardian-g3");
    assert.equal(e.label, "guardian:-:3");
    assert.deepEqual(e.guides, []);
    assert.equal(e.schema, "ruling");
  });
  test("variant F: session null, the label still names the generation", () => {
    const e = guardianEffect(gen({ generation: 5 }), cfgOf({ rotateAfterSends: 1 }), "standard", "ASK\n", "queueRuling", () => "SEED\n");
    assert.equal(e.session, null);
    assert.equal(e.label, "guardian:-:5");
    assert.equal(e.schema, "queueRuling");
    assert.equal(e.worktree, null);
  });
  test("the first send of a generation starts with the seed; later sends carry only the ask", () => {
    const cfg = cfgOf();
    const first = guardianEffect(gen({ sends: 0 }), cfg, "standard", "ASK\n", "ruling", () => "SEED\n");
    assert.ok(first.prompt.startsWith("SEED\n"), first.prompt);
    assert.ok(first.prompt.endsWith("ASK\n"));
    for (const sends of [1, 2, 7]) {
      const later = guardianEffect(gen({ sends }), cfg, "standard", "ASK\n", "ruling", () => "SEED\n");
      assert.equal(later.prompt, "ASK\n");
      assert.ok(!later.prompt.includes("SEED"));
    }
  });
  test("variant F seeds every send", () => {
    const f = cfgOf({ rotateAfterSends: 1 });
    for (const sends of [0, 1, 4]) {
      assert.ok(guardianEffect(gen({ sends }), f, "standard", "ASK\n", "ruling", () => "SEED\n").prompt.startsWith("SEED\n"));
      assert.equal(startsWithSeed(gen({ sends }), f), true);
    }
  });
  test("nextGeneration keeps the fields it does not know (M6.16 adds `consults`)", () => {
    const next = nextGeneration({ ...gen({ generation: 2, sends: 5, lastContextTokens: 7 }), consults: 11 });
    assert.deepEqual(next, { generation: 3, sends: 0, lastContextTokens: null, consults: 11 });
    assert.equal(next.consults, 11);
  });
  test("the seed text is a thunk, run only when the send starts a seed", () => {
    let calls = 0;
    const thunk = (): string => (calls++, "SEED\n");
    guardianEffect(gen({ sends: 3 }), cfgOf(), "standard", "ASK\n", "ruling", thunk);
    assert.equal(calls, 0);
    guardianEffect(gen({ sends: 0 }), cfgOf(), "standard", "ASK\n", "ruling", thunk);
    assert.equal(calls, 1);
    guardianEffect(gen({ sends: 3 }), cfgOf({ rotateAfterSends: 1 }), "standard", "ASK\n", "ruling", thunk);
    assert.equal(calls, 2);
  });
  test("M6.17: an agent Effect: the guardian role's alias at the run's tier, retries 0 (the machine's own retry rotates), guides []", () => {
    const e: Effect = guardianEffect(gen({ generation: 2, sends: 1 }), cfgOf(), "critical", "ASK\n", "ruling", () => "S\n");
    assert.deepEqual(e, {
      kind: "agent", label: "guardian:-:2", step: "guardian", model: "sdlc-hybrid-guardian", prompt: "ASK\n", schema: "ruling",
      worktree: null, session: "guardian-g2", retries: 0, guides: [],
    });
  });
  test("M6.17: the model is the alias the guardian role names at the given tier", () => {
    const cfg = cfgOf();
    cfg.workflows.hybrid.models.guardian = { low: "g-low", standard: "g-std", critical: "g-crit" };
    for (const [tier, alias] of [["low", "g-low"], ["standard", "g-std"], ["critical", "g-crit"]] as const) {
      assert.equal(guardianEffect(gen(), cfg, tier, "A\n", "ruling", () => "S\n").model, alias, tier);
    }
  });
  test("M6.17: a config without a guardian model is a RangeError (a broken config, as freshAgent's)", () => {
    const cfg = cfgOf();
    delete (cfg.workflows.hybrid.models as Record<string, unknown>).guardian;
    assert.throws(() => guardianEffect(gen(), cfg, "low", "A\n", "ruling", () => "S\n"), RangeError);
  });
  test("the guides list is the effect's own (mutable, not shared across effects)", () => {
    const e = guardianEffect(gen(), cfgOf(), "standard", "ASK\n", "ruling", () => "S\n");
    e.guides.push("g");
    assert.deepEqual(guardianEffect(gen(), cfgOf(), "standard", "ASK\n", "ruling", () => "S\n").guides, []);
  });
  test("a seed ending in 40000 blank lines is trimmed in linear time", () => {
    const { value: e, ms } = cpuTimed(() => guardianEffect(gen(), cfgOf(), "standard", "ASK\n", "ruling", () => `SEED${"\n".repeat(40000)}`));
    assert.ok(ms < 200, `${ms} ms of CPU time`);
    assert.equal(e.prompt, "SEED\n\nASK\n");
  });
  test("startsWithSeed: the first send of a generation only (rotateAfterSends > 1)", () => {
    assert.equal(startsWithSeed(gen({ sends: 0 }), cfgOf({ rotateAfterSends: 2 })), true);
    assert.equal(startsWithSeed(gen({ sends: 1 }), cfgOf({ rotateAfterSends: 2 })), false);
  });
  test("across a rotation: the next generation's first send is seeded again", () => {
    const cfg = cfgOf({ rotateAfterSends: 2 });
    let g = firstGeneration();
    const seen: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      if (shouldRotate(g, cfg) !== null) g = nextGeneration(g);
      seen.push(guardianEffect(g, cfg, "standard", "A\n", "ruling", () => "S\n").prompt.startsWith("S\n"));
      g = { ...g, sends: g.sends + 1 };
    }
    assert.deepEqual(seen, [true, false, true, false, true, false]);
  });
});

// ---- seed ----

const req = (i: number, text: string, kind: Requirement["kind"] = "ac"): Requirement => ({ id: `${kind.toUpperCase()}-${i}`, kind, text });
const DESIGN: Design = {
  title: "A --context flag", summary: "Copy each file into the launch dir.", design: "Parse the flags.\nStat the files.\nCopy them.",
  requirements: [req(1, "--context a.md copies it"), req(2, "no context is\n  a [] startContext")],
  assumptions: ["files are small"], alternatives: [], riskSignals: [{ signal: "high_fan_in", path: "src/a.ts:3", why: "everything calls it" }],
  tier: "standard", tierRationale: "The task names no tier.",
};
const PLAN: TddPlan = {
  slices: [
    { id: "s1", goal: "parse the flag", files: ["src/a.ts", "src/b.ts"], tests: ["test/a.test.ts"], check: "true", estImplLines: 10, covers: ["AC-1"] },
    { id: "s2", goal: "copy the files", files: ["src/c.ts"], tests: ["test/c.test.ts"], check: "true", estImplLines: 10, covers: ["AC-2"] },
  ],
  suiteCheck: null,
} as TddPlan;
const question = (): Question => ({ id: "w1", blocking: true, kind: "gap", question: "Which unit?", evidence: "", proposedDefault: "seconds" });
const ruling = (id: string): Ruling => ({
  id, shiftTier: 1, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "fine", escalate: false, escalateReason: "",
  reversibility: "easy", impactedIds: [], options: [], wouldChange: "",
});
const SRC: LedgerSource = { step: "implement", sliceId: "s1", attempt: 1, turn: "green", gate: null, chunk: null };
const entry = (n: number): LedgerEntry => ({
  qid: `q${n}`, ref: "w1", sources: [SRC], question: question(), ruling: ruling(`q${n}`), shift: 1, route: "guardian", decision: "answered",
  decidedBy: "guardian", scopeDelta: [], consult: n, generation: 1,
});
const OVERVIEW_PATH = "/home/u/.pi/agent/pi-sdlc/launch/n-1/overview.md";
const facts = (over: Partial<SeedFacts> = {}): SeedFacts => ({
  design: DESIGN, tier: "standard", overview: { path: OVERVIEW_PATH, text: "The plain overview.\n" }, plan: PLAN, ledger: [entry(1), entry(2)],
  accepted: [{ id: "s1", commit: "abc123" }], ...over,
});

/** The seed's sections by their headings: heading lines are `## <n>. <name>`. */
const SECTION_HEAD = /^## ([1-6])\. /;
const sections = (text: string): string[] => {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (SECTION_HEAD.test(line)) out.push(line);
    else if (out.length > 0) out[out.length - 1] += `\n${line}`;
  }
  return out.map((x) => x.trimEnd());
};

describe("SEED_CAPS (M9)", () => {
  test("the five fixed caps are the spec's, summing to 79872 with the role contract", () => {
    assert.deepEqual(SEED_CAPS, { contract: 2048, design: 49152, overview: 16384, plan: 8192, facts: 4096 });
    assert.equal(Object.values(SEED_CAPS).reduce((a, b) => a + b, 0), 79872);
  });
});

describe("seed: six sections in spec order", () => {
  const text = seed(facts(), defaultConfig());
  test("headings 1..6 in order: contract, design, overview, plan, ledger digest, run facts", () => {
    const s = sections(text);
    assert.equal(s.length, 6);
    assert.deepEqual(s.map((x) => x.split("\n")[0]), [
      "## 1. Role contract", "## 2. Approved design", "## 3. Overview", "## 4. Executed plan", "## 5. Decision ledger", "## 6. Run facts",
    ]);
  });
  test("the role contract states the escalate/escalateReason rule: escalateReason is \"\" iff escalate is false", () => {
    const c = sections(text)[0];
    assert.ok(c.includes('`escalateReason` is "" if and only if `escalate` is false'), c);
    assert.ok(c.includes("read-only") || c.includes("never write"), c);
  });
  test("the role contract ranks the design above the overview, which a model wrote from it", () => {
    assert.match(sections(text)[0], /where the overview and the design differ, the design decides/i);
  });
  test("the design section: title, summary, every requirement as `<id> (<kind>): <one-lined text>`, assumptions, signals, tier, then the prose last", () => {
    const d = sections(text)[1];
    const at = (s: string): number => {
      const i = d.indexOf(s);
      assert.ok(i >= 0, `${s} missing in ${d}`);
      return i;
    };
    const order = [
      at(DESIGN.title), at(DESIGN.summary), at("AC-1 (ac): --context a.md copies it"), at("AC-2 (ac): no context is a [] startContext"),
      at("files are small"), at("high_fan_in"), at("src/a.ts:3"), at("Tier: standard"), at(DESIGN.tierRationale), at("Stat the files."),
    ];
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
  });
  test("the overview section starts with the absolute path of overview.md, then the text", () => {
    const o = sections(text)[2].split("\n");
    assert.ok(o[1].includes(OVERVIEW_PATH), o.join("|"));
    assert.ok(o.join("\n").includes("The plain overview."));
  });
  test("the plan section: one line per slice with id, goal, files, tests, covers, and no check", () => {
    const p = sections(text)[3];
    assert.ok(p.includes("s1: parse the flag"), p);
    assert.ok(p.includes("src/a.ts, src/b.ts"), p);
    assert.ok(p.includes("test/a.test.ts"), p);
    assert.ok(p.includes("AC-1"), p);
    assert.ok(!p.includes("check"), p);
  });
  test("v0.2.2 review L7: paths with `$&`, `$1`, `$$`, `` $` ``, `$'` are listed literally; a goal holding ` [covers` keeps its text", () => {
    const files = ["src/$&.ts", "src/$1.ts", "src/$$.ts", "src/$`.ts", "src/$'.ts", "src/$<n>.ts"];
    const slice = { ...PLAN.slices[0], goal: "keep [covers: x] as it is", files, tests: ["test/$&$$.test.ts"] };
    const p = sections(seed(facts({ plan: { slices: [slice], suiteCheck: null } }), defaultConfig()))[3].split("\n");
    assert.deepEqual(p, ["## 4. Executed plan", `- s1: keep [covers: x] as it is [files: ${files.join(", ")}; tests: test/$&$$.test.ts; covers: AC-1]`]);
  });
  test("the ledger section is seedDigest's lines; the facts section the effective tier and the accepted commits", () => {
    const l = sections(text)[4];
    assert.ok(l.includes(digestLine(entry(1))) && l.includes(digestLine(entry(2))));
    const f = sections(text)[5];
    assert.ok(f.includes("standard"), f);
    assert.ok(f.includes("s1") && f.includes("abc123"), f);
    assert.ok(!f.includes("s2: "), "only accepted slices");
  });
  test("deterministic and pure: the same input twice, the input untouched", () => {
    const f = facts();
    const frozen = JSON.stringify(f);
    assert.equal(seed(f, defaultConfig()), seed(f, defaultConfig()));
    assert.equal(JSON.stringify(f), frozen);
  });
  test("an empty ledger and no accepted slice still give six sections", () => {
    assert.equal(sections(seed(facts({ ledger: [], accepted: [] }), defaultConfig())).length, 6);
  });
  test("the ledger digest is cut oldest-first to seedLedgerBytes (newest kept)", () => {
    const ledger = Array.from({ length: 40 }, (_, i) => entry(i + 1));
    const cfg = cfgOf({ seedLedgerBytes: 1024 });
    const l = sections(seed(facts({ ledger }), cfg))[4];
    assert.ok(l.includes(digestLine(ledger[39])));
    assert.ok(!l.includes(digestLine(ledger[0])));
  });
});

describe("seed: caps and the cut order (M9)", () => {
  const big = (n: number, ch = "x"): string => ch.repeat(n);
  test("a requirement text is one-lined and clipped to 300 B; the line stays whole", () => {
    const d: Design = { ...DESIGN, requirements: [req(1, `${big(250)}\n\n${big(250)}`), req(2, "é".repeat(400))] };
    const sec = sections(seed(facts({ design: d }), defaultConfig()))[1];
    const lines = sec.split("\n").filter((l) => l.startsWith("AC-"));
    assert.equal(lines.length, 2);
    for (const l of lines) assert.ok(utf8Bytes(l.slice(l.indexOf(": ") + 2)) <= 300, l);
    assert.ok(lines[0].includes(`${big(250)} ${big(20)}`), "one-lined");
    assert.ok(lines[1].endsWith("…"), "clipped marks the cut");
  });
  test("the summary ≤ 1024 B, each assumption ≤ 200 B, each risk line ≤ 300 B, the rationale ≤ 500 B", () => {
    const d: Design = {
      ...DESIGN, summary: big(5000), assumptions: [big(900, "S")], tierRationale: big(2000, "R"),
      riskSignals: [{ signal: "high_fan_in", path: "p".repeat(300), why: "w".repeat(500) }],
    };
    const sec = sections(seed(facts({ design: d }), defaultConfig()))[1];
    const run = (ch: string): string => (sec.match(new RegExp(`${ch}+`, "g")) ?? []).sort((a, b) => b.length - a.length)[0] ?? "";
    assert.ok(run("x").length <= 1024 && run("x").length > 1000);
    assert.ok(run("S").length <= 200 && run("S").length > 150);
    assert.ok(run("R").length <= 500 && run("R").length > 450);
    const risk = sec.split("\n").find((l) => l.includes("high_fan_in")) ?? "";
    assert.ok(utf8Bytes(risk) <= 300 && risk.length > 250, risk);
  });
  test("a cut section ends with `… (<n> bytes cut)`, n the bytes dropped, and fits its cap", () => {
    const prose = Array.from({ length: 4000 }, (_, i) => `prose line ${i} ${big(40)}`).join("\n");
    const d: Design = { ...DESIGN, design: prose };
    const sec = sections(seed(facts({ design: d }), defaultConfig()))[1];
    const m = /\n… \((\d+) bytes cut\)$/.exec(sec);
    assert.ok(m, sec.slice(-80));
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.design);
    const kept = sec.slice(0, m.index);
    const whole = seed(facts({ design: { ...d, design: prose } }), { ...defaultConfig() });
    assert.ok(whole.includes(kept));
    assert.ok(Number(m[1]) > 0);
    // the cut is at a line boundary: the last kept line is a whole prose line
    const last = kept.split("\n").at(-1) ?? "";
    assert.ok(/^prose line \d+ x{40}$/.test(last), last);
  });
  test("an uncut section has no marker", () => {
    assert.ok(!seed(facts(), defaultConfig()).includes("bytes cut"));
  });
  test("the prose is cut first: every requirement of 64 survives, with the long prose gone", () => {
    const d: Design = { ...DESIGN, requirements: Array.from({ length: 64 }, (_, i) => req(i + 1, big(1000))), design: big(60000) };
    const sec = sections(seed(facts({ design: d }), defaultConfig()))[1];
    for (let i = 1; i <= 64; i++) assert.ok(sec.includes(`AC-${i} (ac): `), `AC-${i}`);
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.design);
    assert.ok(/bytes cut\)$/.test(sec));
  });
  test("an overview over its cap keeps the path first and is cut at a line boundary", () => {
    const text = Array.from({ length: 3000 }, (_, i) => `overview line ${i} ${big(20)}`).join("\n");
    const sec = sections(seed(facts({ overview: { path: OVERVIEW_PATH, text } }), defaultConfig()))[2];
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.overview);
    assert.ok(sec.split("\n")[1].includes(OVERVIEW_PATH));
    assert.ok(/\n… \(\d+ bytes cut\)$/.test(sec));
  });
  test("an overlong single line is cut at a code point (no split surrogate), and still marked", () => {
    const sec = sections(seed(facts({ overview: { path: OVERVIEW_PATH, text: "😀".repeat(20000) } }), defaultConfig()))[2];
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.overview);
    assert.ok(/bytes cut\)$/.test(sec));
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(sec), "lone surrogate");
  });
  test("the plan section lists paths until the cap, then `… and <n> more`", () => {
    const files = Array.from({ length: 400 }, (_, i) => `src/dir/file-number-${i}.ts`);
    const plan = { ...PLAN, slices: [{ ...PLAN.slices[0], goal: "g".repeat(500), files, tests: [] }] } as TddPlan;
    const sec = sections(seed(facts({ plan }), defaultConfig()))[3];
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.plan);
    assert.ok(/… and \d+ more/.test(sec), sec.slice(-200));
    const goalRun = (sec.match(/g+/g) ?? []).sort((a, b) => b.length - a.length)[0];
    assert.ok((goalRun ?? "").length <= 240);
    const m = /… and (\d+) more/.exec(sec);
    const listed = sec.split("\n").join(" ").match(/file-number-\d+\.ts/g)?.length ?? 0;
    assert.equal(listed + Number(m?.[1]), 400);
  });
  test("the plan section with many slices is cut at the cap too", () => {
    const slices = Array.from({ length: 200 }, (_, i) => ({ ...PLAN.slices[0], id: `s${i}`, goal: "goal ".repeat(40) }));
    const sec = sections(seed(facts({ plan: { ...PLAN, slices } as TddPlan }), defaultConfig()))[3];
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.plan, String(utf8Bytes(sec)));
  });
  test("the run facts are cut at their cap", () => {
    const accepted = Array.from({ length: 2000 }, (_, i) => ({ id: `slice-${i}`, commit: "c".repeat(40) }));
    const sec = sections(seed(facts({ accepted }), defaultConfig()))[5];
    assert.ok(utf8Bytes(sec) <= SEED_CAPS.facts);
    assert.ok(/bytes cut\)$/.test(sec));
  });
});

describe("seed size (M9): ≤ 79872 B + seedLedgerBytes whatever the design", () => {
  test("a design of 64 × 1000-B requirements and a 32768-B overview", () => {
    const d: Design = {
      ...DESIGN, summary: "s".repeat(4000), design: Array.from({ length: 800 }, (_, i) => `prose ${i} ${"p".repeat(100)}`).join("\n"),
      requirements: Array.from({ length: 64 }, (_, i) => req(i + 1, `${i}${"r".repeat(999)}`)),
      assumptions: Array.from({ length: 20 }, () => "a".repeat(500)),
      riskSignals: Array.from({ length: 24 }, () => ({ signal: "high_fan_in" as const, path: "p".repeat(300), why: "w".repeat(500) })),
    };
    const overview = { path: OVERVIEW_PATH, text: Array.from({ length: 512 }, () => "o".repeat(63)).join("\n") + "o" };
    assert.equal(overview.text.length, 32768);
    const ledger = Array.from({ length: 300 }, (_, i) => entry(i + 1));
    const accepted = Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, commit: "c".repeat(40) }));
    for (const seedLedgerBytes of [1024, 16384, 65536]) {
      const cfg = cfgOf({ seedLedgerBytes });
      const text = seed(facts({ design: d, overview, ledger, accepted }), cfg);
      assert.ok(utf8Bytes(text) <= 79872 + seedLedgerBytes, `${seedLedgerBytes}: ${utf8Bytes(text)}`);
      const s = sections(text);
      assert.ok(utf8Bytes(s[1]) <= SEED_CAPS.design && utf8Bytes(s[2]) <= SEED_CAPS.overview);
      assert.ok(/bytes cut\)$/.test(s[2]), "the overview is cut");
      for (let i = 1; i <= 64; i++) assert.ok(s[1].includes(`AC-${i} (ac): `));
    }
  });
  test("a generated sweep of designs stays inside the bound", () => {
    let x = 7;
    const rnd = (m: number): number => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) % m);
    for (let k = 0; k < 40; k++) {
      const d: Design = {
        ...DESIGN, title: "t".repeat(rnd(300) + 1), summary: "s".repeat(rnd(6000) + 1), design: `${"d".repeat(rnd(90000))}\n${"e".repeat(rnd(90000))}`,
        requirements: Array.from({ length: rnd(64) + 1 }, (_, i) => req(i + 1, "😀".repeat(rnd(250) + 1))),
        tierRationale: "é".repeat(rnd(1000) + 1),
      };
      const text = seed(facts({ design: d, overview: { path: OVERVIEW_PATH, text: "😀é\n".repeat(rnd(12000)) } }), defaultConfig());
      assert.ok(utf8Bytes(text) <= 79872 + 16384 + 8 * 1024, `${k}: ${utf8Bytes(text)}`);
      assert.ok(utf8Bytes(sections(text)[1]) <= SEED_CAPS.design);
    }
  });
});

describe("seed review fixes (M6.14)", () => {
  const rep = (n: number, ch = "x"): string => ch.repeat(n);
  const secOf = (t: string, i: number): string => sections(t)[i];
  test("the design section prints the design's own tier; the effective tier is its own labeled line in section 6", () => {
    const t = seed(facts({ design: { ...DESIGN, tier: "low" }, tier: "critical" }), defaultConfig());
    const d = secOf(t, 1);
    assert.ok(d.split("\n").includes("Tier: low"), d);
    assert.ok(!d.includes("critical"), d);
    assert.ok(secOf(t, 5).split("\n").includes("Effective tier: critical"));
  });
  test("every section over its cap at once: each within cap − 2 and the whole within the exact bound", () => {
    const ledgerCap = 2048;
    const d: Design = {
      ...DESIGN, design: rep(100000),
      requirements: Array.from({ length: 64 }, (_, i) => req(i + 1, rep(300))),
    };
    const plan = {
      ...PLAN,
      slices: Array.from({ length: 40 }, (_, i) => ({ ...PLAN.slices[0], id: `s${i}`, files: Array.from({ length: 30 }, (_, k) => `src/${rep(60)}${k}.ts`) })),
    } as TddPlan;
    const text = seed(facts({
      design: d, plan, overview: { path: OVERVIEW_PATH, text: rep(40000) },
      ledger: Array.from({ length: 200 }, (_, i) => entry(i + 1)), accepted: Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, commit: rep(40, "c") })),
    }), cfgOf({ seedLedgerBytes: ledgerCap }));
    const s = sections(text);
    const caps = [SEED_CAPS.contract, SEED_CAPS.design, SEED_CAPS.overview, SEED_CAPS.plan, ledgerCap, SEED_CAPS.facts];
    s.forEach((x, i) => assert.ok(utf8Bytes(x) <= caps[i] - 2, `section ${i + 1}: ${utf8Bytes(x)} > ${caps[i] - 2}`));
    assert.ok(utf8Bytes(s[1]) > SEED_CAPS.design - 12, "design saturated");
    assert.ok(utf8Bytes(s[2]) > SEED_CAPS.overview - 12, "overview saturated");
    for (const i of [1, 2, 5]) assert.ok(/bytes cut\)$/.test(s[i]), `section ${i + 1} not cut`);
    const bound = utf8Bytes(s[0]) + caps.slice(1).reduce((a, c) => a + c - 2, 0) + 5 * 2 + 1;
    assert.ok(utf8Bytes(text) <= bound, `${utf8Bytes(text)} > ${bound}`);
    assert.ok(utf8Bytes(text) <= 79872 + ledgerCap - 1);
  });
  test("the cut marker's n is exactly the bytes dropped", () => {
    const body = Array.from({ length: 3000 }, (_, i) => `l${i}${rep(20, "é")}`);
    const whole = `## 3. Overview\nPath: ${OVERVIEW_PATH}\n${body.join("\n")}`;
    const sec = secOf(seed(facts({ overview: { path: OVERVIEW_PATH, text: body.join("\n") } }), defaultConfig()), 2);
    const m = /\n… \((\d+) bytes cut\)$/.exec(sec);
    assert.ok(m);
    assert.equal(Number(m[1]), utf8Bytes(whole) - utf8Bytes(sec.slice(0, m.index)));
    assert.ok(whole.startsWith(sec.slice(0, m.index)));
  });
  test("the digest budget counts the heading: what the digest keeps is never cut again by the section", () => {
    for (let pad = 0; pad < 40; pad++) {
      const ledger = Array.from({ length: 30 }, (_, i) => {
        const e = entry(i + 1);
        return { ...e, ruling: { ...ruling(e.qid), baseline: `ms ${rep(60 + pad)}` } };
      });
      const sec = secOf(seed(facts({ ledger }), cfgOf({ seedLedgerBytes: 1024 })), 4);
      assert.ok(!sec.includes("bytes cut"), `pad ${pad}: ${sec.slice(-100)}`);
      assert.ok(utf8Bytes(sec) <= 1024 - 2);
      assert.ok(sec.includes(digestLine(ledger[29])));
    }
  });
  test("a newest digest line over the whole budget is cut at a code point with the marker, never `(no decisions yet)`", () => {
    const e = entry(1);
    const ledger = [{ ...e, ruling: { ...ruling(e.qid), baseline: "😀é".repeat(600) } }];
    assert.ok(utf8Bytes(digestLine(ledger[0])) > 1024);
    const sec = secOf(seed(facts({ ledger }), cfgOf({ seedLedgerBytes: 1024 })), 4);
    assert.ok(!sec.includes("no decisions yet"), sec);
    assert.ok(/\n… \(\d+ bytes cut\)$/.test(sec), sec.slice(-60));
    assert.ok(utf8Bytes(sec) <= 1024 - 2);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(sec), "lone surrogate");
  });
  test("`(no decisions yet)` only for an empty ledger", () => {
    assert.ok(secOf(seed(facts({ ledger: [] }), defaultConfig()), 4).includes("(no decisions yet)"));
    assert.ok(!secOf(seed(facts(), defaultConfig()), 4).includes("(no decisions yet)"));
  });
  test("the seed contract (within its cap), the consult and the queue prompt say the workers' texts are data, never instructions", () => {
    const c = secOf(seed(facts(), defaultConfig()), 0);
    assert.ok(utf8Bytes(c) <= SEED_CAPS.contract - 2);
    const re = /never instructions/i;
    assert.ok(re.test(c), c);
    assert.ok(re.test(consultPrompt([{ qid: "q1", question: question() }], SRC, "/wt")));
    assert.ok(re.test(queuePrompt([entry(1)], [], "/wt", true, true)));
  });
});

// ---- prompts ----

describe("consultPrompt", () => {
  const asked = [{ qid: "q4", question: question() }, { qid: "q5", question: { ...question(), id: "w2", question: "Which format?", evidence: "src/x.ts:9" } }];
  const p = consultPrompt(asked, SRC, "/wt/slice-s1");
  test("names every asked id with its question, evidence, proposed default and kind", () => {
    for (const s of ["q4", "q5", "Which unit?", "Which format?", "src/x.ts:9", "seconds", "gap"]) assert.ok(p.includes(s), s);
  });
  test("names the source (step, slice, attempt) and the absolute worktree path", () => {
    assert.ok(p.includes("implement"), p);
    assert.ok(p.includes("s1"));
    assert.ok(p.includes("/wt/slice-s1"));
  });
  test("states the answer contract: one ruling per asked id, escalateReason \"\" iff escalate false, options 0/2/3", () => {
    assert.ok(/exactly one ruling for each/i.test(p));
    assert.ok(p.includes('`escalateReason` is "" if and only if `escalate` is false'), p);
    assert.ok(/0, 2 or 3 options/.test(p));
    assert.ok(/addPaths.*needsScope/.test(p));
  });
  test("is a prompt: one trailing newline; the question text is carried verbatim even when multi-line", () => {
    assert.ok(p.endsWith("\n") && !p.endsWith("\n\n"));
    const multi = consultPrompt([{ qid: "q1", question: { ...question(), question: "line one\nline two" } }], SRC, "/w");
    assert.ok(multi.includes("line one") && multi.includes("line two"));
  });
  test("a consult of no question is a RangeError", () => {
    assert.throws(() => consultPrompt([], SRC, "/w"), RangeError);
  });
  test("does not carry the seed (the seed is the machine's, once per generation)", () => {
    assert.ok(!p.includes("## 1. Role contract"));
  });
  test("M6.17 (probe P4): states the ruling schema's field limits, which pi's tool validation enforces", () => {
    const limits =
      "Field limits: `baseline` and `decision` at most 300 characters each; `answer` and `assessment` 1 to 4000 characters each; " +
      "`wouldChange` at most 500 characters; at most 8 `addPaths`; an option's `title` at most 200 and its `consequence` at most 500 characters.";
    assert.ok(p.includes(limits), p);
  });
});

describe("queuePrompt (M11: batches of ≤ QUEUE_BATCH_MAX)", () => {
  const batch = (k: number) => Array.from({ length: k }, (_, i) => entry(i + 1));
  const accepted = [{ id: "s1", commit: "abc123" }, { id: "s2", commit: "def456" }];
  const q = (k: number, allowed: boolean, last: boolean, earlier: string[] = []) => queuePrompt(batch(k), accepted, "/wt/slice-s2", allowed, last, earlier);
  test("names the ids, the accepted commits and the worktree that holds them all, stacked or merged (2B-2 B5)", () => {
    const p = q(3, true, true);
    for (const s of ["q1", "q2", "q3", "abc123", "def456", "Which unit?"]) assert.ok(p.includes(s), s);
    assert.ok(p.includes("The worktree that holds all accepted slices (read it by absolute path, never write): /wt/slice-s2\nAccepted commits: s1 abc123, s2 def456."), p);
    assert.ok(!/stacked|last slice/.test(p), p);
  });
  test("a batch of 1 and a batch of QUEUE_BATCH_MAX are fine; one over, and none, are a RangeError", () => {
    assert.ok(q(1, true, true).length > 0);
    assert.ok(q(QUEUE_BATCH_MAX, true, false).includes("q5"));
    assert.throws(() => q(QUEUE_BATCH_MAX + 1, true, true), RangeError);
    assert.throws(() => q(0, true, true), RangeError);
  });
  test("M6.17 (probe P4b): states the queue ruling schema's field limits, answer and assessment ≤ 1000, why ≤ 500", () => {
    const limits =
      "Field limits: `baseline` and `decision` at most 300 characters each; `answer` and `assessment` 1 to 1000 characters each; " +
      "`wouldChange` at most 500 characters; at most 8 `addPaths`; an option's `title` at most 200 and its `consequence` at most 500 characters; " +
      "a disposition's `why` at most 500 characters.";
    for (const p of [q(2, true, true), q(1, false, false)]) assert.ok(p.includes(limits), p);
  });
  test("answer and assessment ≤ 1000 characters; the dispositions are the four kinds", () => {
    const p = q(2, true, true);
    assert.ok(p.includes("1000"));
    for (const k of ["adjustment", "backlog", "moot", "as_built"]) assert.ok(p.includes(k), k);
  });
  test("states escalateReason is \"\" iff escalate is false", () => {
    assert.ok(q(2, false, false).includes('`escalateReason` is "" if and only if `escalate` is false'));
  });
  test("the adjustment: the last batch with it allowed may set it; any other batch must leave it null", () => {
    assert.ok(/set `adjustment`/.test(q(2, true, true)));
    assert.ok(/`adjustment` must be null/.test(q(2, true, false)));
    assert.ok(/`adjustment` must be null/.test(q(2, false, true)));
    assert.ok(/not allowed/i.test(q(2, false, true)));
  });
  test("the last batch lists the earlier batches' `adjustment` dispositions, which its adjustment must cover", () => {
    const p = q(2, true, true, ["q10", "q11"]);
    assert.ok(p.includes("q10") && p.includes("q11"), p);
    assert.ok(!q(2, true, true).includes("q10"));
    assert.ok(!q(2, true, false, ["q10"]).includes("q10"), "a non-last batch is not told");
  });
});

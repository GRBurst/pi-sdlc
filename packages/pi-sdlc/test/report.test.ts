// The usage report and the run report (plan M1.16; spec §11, §9, §14.3, §15).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clip, usageValue } from "../src/core/decode.ts";
import { inline } from "../src/core/text.ts";
import { FINDINGS_MAX_BYTES, findingsNote, openFindings } from "../src/core/findings.ts";
import { isUsageReport, labelKey, renderReport, reportFacts, summarizeUsage } from "../src/core/report.ts";
import type { ReportFacts, UsageRecord } from "../src/core/report.ts";
import { initialFacts, resultOf, RESULT_MAX_BYTES, sealed, WARNINGS_MAX_BYTES } from "../src/core/state.ts";
import { Rng } from "./support/sim.ts";
import { normalise } from "../src/core/consult.ts";
import { utf8Bytes } from "../src/core/text.ts";
import { makeCheckRecord } from "../src/core/verification.ts";
import type { RunFacts } from "../src/core/state.ts";
import type { CheckRecord, CheckScope, Finding, LedgerEntry, LedgerSource, Question, Ruling, RunFinding, Tier, TierQuestion, TierScore, Witness } from "../src/core/types.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import type { SdlcResult, UsageReport, UsageRow, UsageTotals } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { USAGE } from "./support/usage-fixture.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { unescaped } from "./support/markdown.ts";

const cfg = defaultConfig(); // localProviders: ["local"]
const LOCAL = "local/small:high";
const CLOUD = "cloud/big:high";
const CLOUD2 = "openai/gpt:low";

const acc = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0) => ({ input, output, cacheRead, cacheWrite, cost });
const rec = (label: string, model: string, accounting: UsageRecord["accounting"]): UsageRecord => ({ label, model, accounting });
const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;
const sum = (rows: readonly UsageTotals[], f: (typeof FIELDS)[number] | "agents"): number => rows.reduce((s, r) => s + r[f], 0);
const names = (rows: readonly UsageRow[]): string[] => rows.map((r) => r.name);
const row = (rows: readonly UsageRow[], name: string): UsageRow => {
  const r = rows.find((x) => x.name === name);
  assert.ok(r, `no row ${name}`);
  return r;
};

const SAMPLE: UsageRecord[] = [
  rec("design:-:0", CLOUD, acc(100, 10, 5, 1, 0.5)),
  rec("brief:-:0", CLOUD, acc(50, 5, 0, 0, 0.25)),
  rec("implement:a:0", LOCAL, acc(1000, 200, 0, 0, 0)),
  rec("final_review:a:0:0", CLOUD2, acc(30, 3, 2, 2, 0.125)),
  rec("final_review:a:0:1", CLOUD2, acc(20, 2, 1, 1, 0.125)),
  rec("final2:a:0:0", CLOUD, acc(7, 1, 0, 0, 0.0625)),
];

describe("labelKey (spec §11 labels)", () => {
  test("the step before the first colon", () => assert.equal(labelKey("implement:alpha:2"), "implement"));
  test("a chunk label folds into its key", () => assert.equal(labelKey("final_review:alpha:1:3"), "final_review"));
  test("a gate name is the key of its agent", () => assert.equal(labelKey("final2:alpha:0:0"), "final2"));
  test("a label of the outside scope", () => assert.equal(labelKey("design:-:0"), "design"));
  test("a label without a colon is its own key", () => assert.equal(labelKey("odd"), "odd"));
  test("an empty label is the empty key", () => assert.equal(labelKey(""), ""));
  test("a plan-review round's label", () => assert.equal(labelKey("plan_review:-:2"), "plan_review"));
});

describe("summarizeUsage: rows per key", () => {
  const u = summarizeUsage(cfg, SAMPLE);
  test("keys in order of first appearance", () => assert.deepEqual(names(u.keys), ["design", "brief", "implement", "final_review", "final2"]));
  test("chunk labels fold into one row", () => assert.equal(row(u.keys, "final_review").agents, 2));
  test("a folded row sums its chunks", () => assert.deepEqual(row(u.keys, "final_review"), { name: "final_review", agents: 2, input: 50, output: 5, cacheRead: 3, cacheWrite: 3, cost: 0.25 }));
  test("final2 is its own row, not folded into final_review", () => {
    assert.equal(row(u.keys, "final2").agents, 1);
    assert.equal(row(u.keys, "final_review").agents, 2);
  });
  test("a single record is a row of one agent", () => assert.deepEqual(row(u.keys, "design"), { name: "design", agents: 1, input: 100, output: 10, cacheRead: 5, cacheWrite: 1, cost: 0.5 }));
  test("a gate named like a step shares its row (default gate names equal their steps)", () => {
    const r = summarizeUsage(cfg, [rec("pre_review:a:0:0", CLOUD, acc(1)), rec("pre_review:b:0:0", CLOUD, acc(2))]);
    assert.deepEqual(names(r.keys), ["pre_review"]);
    assert.equal(r.keys[0].input, 3);
  });
  test("slices and attempts fold into the key", () => {
    const r = summarizeUsage(cfg, [rec("fix:a:1", CLOUD, acc(1)), rec("fix:b:3", CLOUD, acc(2))]);
    assert.deepEqual(names(r.keys), ["fix"]);
  });
  test("rows are not shared between keys with a common prefix", () => {
    const r = summarizeUsage(cfg, [rec("final:-:0", CLOUD, acc(1)), rec("final2:-:0", CLOUD, acc(2))]);
    assert.deepEqual(names(r.keys), ["final", "final2"]);
  });
});

describe("summarizeUsage: rows per physical model", () => {
  const u = summarizeUsage(cfg, SAMPLE);
  test("models sorted by name", () => assert.deepEqual(names(u.models), [CLOUD, CLOUD2, LOCAL].sort()));
  test("a model's row sums its agents", () => assert.deepEqual(row(u.models, CLOUD), { name: CLOUD, agents: 3, input: 157, output: 16, cacheRead: 5, cacheWrite: 1, cost: 0.8125 }));
  test("one agent of the local model", () => assert.equal(row(u.models, LOCAL).agents, 1));
  test("the same alias in different thinking levels is another model", () => {
    const r = summarizeUsage(cfg, [rec("a:-:0", "cloud/big:high", acc(1)), rec("a:-:0", "cloud/big:low", acc(1))]);
    assert.equal(r.models.length, 2);
  });
  test("the order of the records does not change the model rows", () => {
    const r = summarizeUsage(cfg, [...SAMPLE].reverse());
    assert.deepEqual(r.models, u.models);
  });
});

describe("summarizeUsage: local vs cloud", () => {
  const u = summarizeUsage(cfg, SAMPLE);
  test("local is the local provider's agents", () => assert.deepEqual(u.local, { agents: 1, input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0 }));
  test("cloud is the rest", () => assert.equal(u.cloud.agents, 5));
  test("cloud sums its tokens", () => assert.equal(u.cloud.input, 207));
  test("no local record: local is zero", () => assert.deepEqual(summarizeUsage(cfg, [rec("a:-:0", CLOUD, acc(1))]).local, { agents: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }));
  test("a configured local provider decides, not the model name", () => {
    const c2 = { ...cfg, localProviders: ["cloud"] };
    assert.equal(summarizeUsage(c2, [rec("a:-:0", CLOUD, acc(1))]).local.agents, 1);
  });
  test("a model that is no physical ref counts as cloud, never throws", () => {
    const r = summarizeUsage(cfg, [rec("a:-:0", "not-a-ref", acc(4))]);
    assert.equal(r.cloud.agents, 1);
    assert.equal(r.local.agents, 0);
  });
  test("a model without a thinking level is classified by its provider", () => {
    const r = summarizeUsage(cfg, [rec("a:-:0", "local/small-fast", acc(1)), rec("a:-:0", "cloud/big", acc(1)), rec("a:-:0", "local", acc(1))]);
    assert.equal(r.local.agents, 1);
    assert.equal(r.cloud.agents, 2);
  });
  test("an empty model counts as cloud", () => assert.equal(summarizeUsage(cfg, [rec("a:-:0", "", acc(1))]).cloud.agents, 1));
  test("a provider that merely starts with a local one is cloud", () => assert.equal(summarizeUsage(cfg, [rec("a:-:0", "localhost/x:high", acc(1))]).cloud.agents, 1));
});

describe("summarizeUsage: totals = Σ parts", () => {
  const u = summarizeUsage(cfg, SAMPLE);
  for (const f of [...FIELDS, "agents"] as const) {
    test(`total ${f} = Σ keys = Σ models = local + cloud`, () => {
      assert.ok(Math.abs(u.total[f] - sum(u.keys, f)) < 1e-9);
      assert.ok(Math.abs(u.total[f] - sum(u.models, f)) < 1e-9);
      assert.ok(Math.abs(u.total[f] - (u.local[f] + u.cloud[f])) < 1e-9);
    });
  }
  test("total agents = the records", () => assert.equal(u.total.agents, SAMPLE.length));
  test("total cost", () => assert.equal(u.total.cost, 0.5 + 0.25 + 0.125 + 0.125 + 0.0625));
  test("no records: empty rows and zero totals", () => {
    const e = summarizeUsage(cfg, []);
    assert.deepEqual(e.keys, []);
    assert.deepEqual(e.models, []);
    assert.deepEqual(e.total, { agents: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });
  test("a property over generated records: the parts always add up", () => {
    let seed = 12345;
    const next = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let round = 0; round < 50; round++) {
      const rs: UsageRecord[] = Array.from({ length: next(12) }, () =>
        rec(`${["design", "implement", "g1", "g2"][next(4)]}:${["-", "a", "b"][next(3)]}:${next(3)}${next(2) === 0 ? `:${next(4)}` : ""}`,
          [LOCAL, CLOUD, CLOUD2][next(3)], acc(next(1000), next(500), next(50), next(50), next(16) / 16)));
      const s = summarizeUsage(cfg, rs);
      for (const f of [...FIELDS, "agents"] as const) {
        assert.ok(Math.abs(s.total[f] - sum(s.keys, f)) < 1e-9, `keys ${f}`);
        assert.ok(Math.abs(s.total[f] - sum(s.models, f)) < 1e-9, `models ${f}`);
        assert.ok(Math.abs(s.total[f] - s.local[f] - s.cloud[f]) < 1e-9, `where ${f}`);
      }
      assert.equal(s.total.agents, rs.length);
    }
  });
});

describe("summarizeUsage: a missing or non-finite accounting field is 0 (spec §15)", () => {
  const bad: [string, unknown][] = [["undefined", undefined], ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity], ["a string", "12"], ["null", null], ["an object", {}], ["a bigint-like string", "1e3"]];
  for (const f of FIELDS) {
    for (const [what, v] of bad) {
      test(`${f} = ${what} counts 0 and the other fields still count`, () => {
        const a: Record<string, unknown> = { ...acc(1, 2, 3, 4, 5), [f]: v };
        const u = summarizeUsage(cfg, [rec("a:-:0", CLOUD, a)]);
        for (const g of FIELDS) assert.equal(u.total[g], g === f ? 0 : a[g], `${f}/${g}`);
      });
    }
  }
  test("a field that is absent altogether", () => {
    const u = summarizeUsage(cfg, [rec("a:-:0", CLOUD, { input: 3 })]);
    assert.deepEqual(u.total, { agents: 1, input: 3, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });
  test("accounting null: the agent counts, with zeros", () => {
    const u = summarizeUsage(cfg, [rec("a:-:0", CLOUD, null)]);
    assert.equal(u.total.agents, 1);
    assert.equal(u.total.cost, 0);
  });
  test("accounting missing: the agent counts, with zeros", () => assert.equal(summarizeUsage(cfg, [{ label: "a:-:0", model: CLOUD }]).total.agents, 1));
  test("accounting that is no object: zeros", () => assert.equal(summarizeUsage(cfg, [rec("a:-:0", CLOUD, 5 as never)]).total.input, 0));
  test("a NaN never reaches any part of the report", () => {
    const u = summarizeUsage(cfg, [rec("a:-:0", LOCAL, acc(NaN, NaN, NaN, NaN, NaN)), rec("b:-:0", CLOUD, acc(1, 1, 1, 1, 1))]);
    const all = JSON.stringify(u);
    assert.equal(all.includes("null"), false, "JSON.stringify turns NaN into null");
    assert.equal(isUsageReport(JSON.parse(all)), true);
  });
  test("the report is strict JSON: it survives a round trip unchanged", () => {
    const u = summarizeUsage(cfg, SAMPLE);
    assert.deepEqual(JSON.parse(JSON.stringify(u)), u);
  });
  test("a negative value counts 0 (the report holds numbers ≥ 0 only, spec §11)", () => {
    const u = summarizeUsage(cfg, [rec("a:-:0", CLOUD, acc(-5, 0, 0, 0, -1))]);
    assert.equal(u.total.cost, 0);
    assert.equal(u.total.input, 0);
    assert.equal(isUsageReport(u), true);
  });
});

describe("summarizeUsage: purity", () => {
  test("the records are not changed", () => {
    const copy = structuredClone(SAMPLE);
    summarizeUsage(cfg, SAMPLE);
    assert.deepEqual(SAMPLE, copy);
  });
  test("the same records give the same report", () => assert.deepEqual(summarizeUsage(cfg, SAMPLE), summarizeUsage(cfg, SAMPLE)));
  test("two calls share no row objects", () => {
    const a = summarizeUsage(cfg, SAMPLE);
    a.total.agents = 99;
    assert.equal(summarizeUsage(cfg, SAMPLE).total.agents, SAMPLE.length);
  });
});

describe("isUsageReport and the schema", () => {
  const good = summarizeUsage(cfg, SAMPLE);
  test("a summary is a usage report", () => assert.equal(isUsageReport(good), true));
  test("the empty summary is one", () => assert.equal(isUsageReport(summarizeUsage(cfg, [])), true));
  test("the test fixture is one", () => assert.equal(isUsageReport(USAGE), true));
  for (const [what, v] of [
    ["null", null], ["a string", "x"], ["an array", []], ["an empty object", {}], ["the old placeholder", { totals: { cost: 1 }, rows: [] }],
    ["keys missing", { ...good, keys: undefined }], ["a row without a name", { ...good, keys: [{ ...good.keys[0], name: 1 }] }],
    ["a NaN in a total", { ...good, total: { ...good.total, cost: NaN } }], ["a missing total field", { ...good, local: { agents: 0 } }],
    ["models that is no list", { ...good, models: {} }],
  ] as [string, unknown][]) {
    test(`not a usage report: ${what}`, () => assert.equal(isUsageReport(v), false));
  }
  test("a usage effect's value must hold a report", () => {
    assert.deepEqual(usageValue({ usage: good, usageError: null }), { usage: good, usageError: null });
    assert.equal(usageValue({ usage: { other: 1 }, usageError: null }), null);
  });
  test("the sdlcResult schema describes usage closed: keys, models, local, cloud, total", () => {
    const s = SCHEMAS.sdlcResult.properties.usage;
    assert.equal(s.additionalProperties, false);
    assert.deepEqual(s.required, ["keys", "models", "local", "cloud", "total"]);
    assert.deepEqual(Object.keys(s.properties).sort(), ["cloud", "keys", "local", "models", "total"]);
  });
  test("the schema's totals list exactly the fields the type has", () => {
    const t = SCHEMAS.sdlcResult.properties.usage.properties.total;
    assert.deepEqual([...t.required].sort(), ["agents", "cacheRead", "cacheWrite", "cost", "input", "output"]);
    assert.equal(t.additionalProperties, false);
  });
});

const RESULT: SdlcResult = {
  status: "completed", tier: "standard", featureBranch: "sdlc/flag", partialBranch: null,
  checks: ["npm test", "node --test a.test.ts"],
  slices: [
    { id: "alpha", attempts: 1, finalModel: LOCAL, audited: false, implLines: 42, checks: [] },
    { id: "beta", attempts: 3, finalModel: CLOUD, audited: true, implLines: 7, checks: [] },
  ],
  worktrees: [], findings: [], warnings: ["size guidance exceeded in alpha"], cleanup: "committed", usage: summarizeUsage(cfg, SAMPLE),
  usageError: null, evidence: ["design", "plan"], archive: null, overview: "/agent/pi-sdlc/launch/n-1/overview.md",
  launchDir: "/agent/pi-sdlc/launch/n-1", message: "Feature branch sdlc/flag: 2 slices accepted, cleanup committed.",
  ledger: null, proposal: null, shifts: null,
};
/** The facts of a run without requirements, slices, questions, flags or languages (the guardian off). */
const NO_TIER: ReportFacts["tier"] = { proposed: null, floor: null, score: null, points: null, thresholds: { standard: 2, critical: 5 }, question: null };
const NONE: ReportFacts = { requirements: [], slices: [], ledger: [], events: [], guardian: null, flags: [], languages: [], tier: NO_TIER, restarts: [], findings: [], minors: 0 };
const CONTEXT = [{ path: "/agent/pi-sdlc/launch/n-1/0-notes.md", bytes: 1234 }, { path: "/agent/pi-sdlc/launch/n-1/1-spec.txt", bytes: 7 }];
const lines = (r: SdlcResult = RESULT, c = CONTEXT): string[] => renderReport(r, c, NONE).split("\n");
const has = (text: string, part: string): boolean => text.split(part).length > 1;

describe("renderReport", () => {
  const text = renderReport(RESULT, CONTEXT, NONE);
  test("deterministic: the same input, the same text", () => assert.equal(renderReport(RESULT, CONTEXT, NONE), text));
  test("pure: the inputs are not changed", () => {
    const r = structuredClone(RESULT);
    renderReport(r, CONTEXT, NONE);
    assert.deepEqual(r, RESULT);
  });
  test("starts with the title, ends with one newline", () => {
    assert.equal(lines()[0], "# sdlc-hybrid report");
    assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  });
  test("the status and the tier", () => {
    assert.ok(lines().includes("- status: completed"));
    assert.ok(lines().includes("- tier: standard"));
  });
  test("a run without a tier says -", () => assert.ok(lines({ ...RESULT, tier: null }).includes("- tier: -")));
  test("every status is shown", () => {
    for (const status of ["rejected", "plan_rejected", "human_stop", "failed"] as const) assert.ok(lines({ ...RESULT, status }).includes(`- status: ${status}`));
  });
  test("the message, quoted line by line", () => {
    const l = lines({ ...RESULT, message: "first\nsecond" });
    assert.ok(l.includes("> first") && l.includes("> second"));
  });
  test("a check's output in the message is text: no heading, bullet, link or bold of its own", () => {
    const l = lines({ ...RESULT, message: "# Subtest\n* 3 passed\nsrc/__init__.py [a](http://e.x) (exit 1)" });
    const at = l.indexOf("## Message");
    assert.deepEqual(l.slice(at + 2, at + 5), ["> \\# Subtest", "> \\* 3 passed", "> src/\\_\\_init\\_\\_.py [a\\](http\\://e.x) (exit 1)"]);
  });
  test("an empty message leaves no trailing blanks in the quote", () => assert.equal(lines({ ...RESULT, message: "" }).some((x) => x !== x.trimEnd()), false));
  test("branches: the feature branch", () => assert.ok(lines().includes("- feature branch: `sdlc/flag`")));
  test("branches: no partial branch", () => assert.ok(lines().includes("- partial branch: none")));
  test("branches: a partial branch", () => assert.ok(lines({ ...RESULT, partialBranch: "sdlc/flag-partial" }).includes("- partial branch: `sdlc/flag-partial`")));
  test("branches: no feature branch", () => assert.ok(lines({ ...RESULT, featureBranch: null }).includes("- feature branch: none")));
  test("kept worktrees are listed with path and branch", () => {
    const r = { ...RESULT, worktrees: [{ name: "slice-beta", path: "/w/beta", branch: "pew/r1/slice-beta" }] };
    assert.ok(lines(r).includes("- kept worktree `slice-beta`: `/w/beta` (branch `pew/r1/slice-beta`)"));
  });
  test("slices with their implLines", () => {
    assert.ok(lines().includes("- `alpha`: 1 attempt, `local/small:high`, not audited, 42 impl lines"));
    assert.ok(lines().includes("- `beta`: 3 attempts, `cloud/big:high`, audited, 7 impl lines"));
  });
  test("slices keep the plan's order", () => {
    const l = lines();
    assert.ok(l.findIndex((x) => x.startsWith("- `alpha`")) < l.findIndex((x) => x.startsWith("- `beta`")));
  });
  test("no slices: none", () => assert.equal(sectionOf(lines({ ...RESULT, slices: [] }), "Slices")[0], "none"));
  test("a slice's item says each time it began again and why, its file names as code", () => {
    const restarts: ReportFacts["restarts"] = [
      { sliceId: "beta", attempt: 1, why: "conflict", files: ["src/b.ts", "a`\n# b"], more: 2 },
      { sliceId: "beta", attempt: 2, why: "ruling", files: ["src/x.ts"], more: 0 },
      { sliceId: "alpha", attempt: 1, why: "conflict", files: [], more: 0 },
    ];
    assert.deepEqual(sectionOf(renderReport(RESULT, CONTEXT, { ...NONE, restarts }).split("\n"), "Slices"), [
      "- `alpha`: 1 attempt, `local/small:high`, not audited, 42 impl lines",
      "  - began again as attempt 1: the work of an earlier attempt did not merge with the accepted slices",
      "- `beta`: 3 attempts, `cloud/big:high`, audited, 7 impl lines",
      "  - began again as attempt 1: the work of an earlier attempt did not merge with the accepted slices (conflicts in `src/b.ts`, ``a` # b``, 2 more)",
      "  - began again as attempt 2: a ruling gave another slice a path that an earlier attempt had built on (`src/x.ts`)",
    ]);
  });
  test("checks, in order, as code", () => assert.deepEqual(sectionOf(lines(), "Checks"), ["- `npm test`", "- `node --test a.test.ts`"]));
  test("no checks: none", () => assert.deepEqual(sectionOf(lines({ ...RESULT, checks: [] }), "Checks"), ["none"]));
  test("warnings verbatim", () => assert.deepEqual(sectionOf(lines(), "Warnings"), ["- size guidance exceeded in alpha"]));
  test("a warning is model text: escaped as prose, once", () => {
    const text = "see [y](http://z) **bold** <b> and \\|";
    assert.deepEqual(sectionOf(lines({ ...RESULT, warnings: [text] }), "Warnings"), [`- ${inline(text)}`]);
    assert.deepEqual(sectionOf(lines({ ...RESULT, warnings: ["plain words, a - b"] }), "Warnings"), ["- plain words, a - b"]);
  });
  test("no warnings: none", () => assert.deepEqual(sectionOf(lines({ ...RESULT, warnings: [] }), "Warnings"), ["none"]));
  test("cleanup outcome", () => assert.deepEqual(sectionOf(lines(), "Cleanup"), ["committed"]));
  test("cleanup null: none", () => assert.deepEqual(sectionOf(lines({ ...RESULT, cleanup: null }), "Cleanup"), ["none"]));
  for (const cleanup of ["discarded", "skipped"] as const) test(`cleanup ${cleanup}`, () => assert.deepEqual(sectionOf(lines({ ...RESULT, cleanup }), "Cleanup"), [cleanup]));
  test("evidence labels", () => assert.deepEqual(sectionOf(lines(), "Evidence"), ["- `design`", "- `plan`"]));
  test("no evidence: none", () => assert.deepEqual(sectionOf(lines({ ...RESULT, evidence: [] }), "Evidence"), ["none"]));
  test("the overview path", () => assert.ok(lines().includes("- overview: `/agent/pi-sdlc/launch/n-1/overview.md`")));
  test("no overview: none", () => assert.ok(lines({ ...RESULT, overview: null }).includes("- overview: none")));
  test("context files: names and bytes", () => assert.deepEqual(sectionOf(lines(), "Context files"), [
    "- `/agent/pi-sdlc/launch/n-1/0-notes.md` (1234 bytes)", "- `/agent/pi-sdlc/launch/n-1/1-spec.txt` (7 bytes)"]));
  test("no context files: none", () => assert.deepEqual(sectionOf(lines(RESULT, []), "Context files"), ["none"]));
});

describe("renderReport: archive and launch dir only when set", () => {
  test("archive null: no archive line", () => assert.equal(lines().some((l) => l.startsWith("- archive:")), false));
  test("archive set: its line", () => assert.ok(lines({ ...RESULT, archive: "/arch/flag-r1" }).includes("- archive: `/arch/flag-r1`")));
  test("launchDir null: no launch dir line", () => assert.equal(lines({ ...RESULT, launchDir: null }).some((l) => l.startsWith("- launch dir:")), false));
  test("launchDir set: its line", () => assert.ok(lines().includes("- launch dir: `/agent/pi-sdlc/launch/n-1`")));
  test("a failed run before the launch write has neither line", () => {
    const t = renderReport({ ...RESULT, status: "failed", launchDir: null, overview: null, archive: null }, [], NONE);
    assert.equal(has(t, "launch dir"), false);
    assert.equal(has(t, "- archive:"), false);
  });
});

describe("renderReport: the usage table", () => {
  const l = lines();
  test("a step table with a row per key", () => {
    assert.ok(l.includes("| step | agents | input | output | cache read | cache write | cost |"));
    assert.ok(l.includes("| final2 | 1 | 7 | 1 | 0 | 0 | $0.0625 |"));
    assert.ok(l.includes("| final_review | 2 | 50 | 5 | 3 | 3 | $0.2500 |"));
  });
  test("a model table", () => {
    assert.ok(l.includes("| model | agents | input | output | cache read | cache write | cost |"));
    assert.ok(l.includes(`| ${CLOUD} | 3 | 157 | 16 | 5 | 1 | $0.8125 |`));
  });
  test("a where table: local, cloud, total", () => {
    assert.ok(l.includes("| local | 1 | 1000 | 200 | 0 | 0 | $0.0000 |"));
    assert.ok(l.includes("| cloud | 5 | 207 | 21 | 8 | 4 | $1.0625 |"));
    assert.ok(l.includes("| total | 6 | 1207 | 221 | 8 | 4 | $1.0625 |"));
  });
  test("every table row has the header's column count", () => {
    for (const row of l.filter((x) => x.startsWith("|"))) assert.equal(row.split(/(?<!\\)\|/).length, 9, row);
  });
  test("a usage error is model text: escaped as prose, so no link or bold shows", () => {
    const t = renderReport({ ...RESULT, usage: null, usageError: "**x** [y](z)" }, [], NONE);
    assert.ok(t.split("\n").includes(`Usage unavailable: ${inline("**x** [y](z)")}`), t);
  });
  test("usage null: the usage error instead of tables", () => {
    const t = renderReport({ ...RESULT, usage: null, usageError: "usage: agent x is still running" }, [], NONE);
    assert.ok(t.split("\n").includes("Usage unavailable: usage: agent x is still running"));
    assert.equal(has(t, "| step |"), false);
  });
  test("a pipe in a name does not break the row", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "a|b" }] };
    assert.ok(lines({ ...RESULT, usage: u }).includes("| a\\|b | 1 | 10 | 5 | 0 | 0 | $0.4200 |"));
  });
  test("an empty usage report renders its tables without rows", () => {
    const t = renderReport({ ...RESULT, usage: summarizeUsage(cfg, []) }, [], NONE);
    assert.ok(t.split("\n").includes("| total | 0 | 0 | 0 | 0 | 0 | $0.0000 |"));
  });
  test("costs have four decimals, whatever the value", () => {
    const u: UsageReport = { ...USAGE, total: { ...USAGE.total, cost: 1 / 3 } };
    assert.ok(has(renderReport({ ...RESULT, usage: u }, [], NONE), "$0.3333 |"));
  });
});

/** The lines of the section `## <title>`, without blank lines. */
function sectionOf(all: string[], title: string): string[] {
  const i = all.indexOf(`## ${title}`);
  assert.ok(i >= 0, `no section ${title}`);
  const rest = all.slice(i + 1);
  const end = rest.findIndex((x) => x.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).filter((x) => x !== "");
}

const GOOD = summarizeUsage(cfg, SAMPLE);
const sdlcUsage = SCHEMAS.sdlcResult.properties.usage;

describe("isUsageReport is exactly as strict as the closed schema (review F1)", () => {
  test("every report summarizeUsage makes passes the sdlcResult usage schema and isUsageReport", () => {
    let seed = 7;
    const next = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    const junk = [NaN, Infinity, -Infinity, -3, "x", null, undefined, 1.5, 2];
    for (let round = 0; round < 100; round++) {
      const rs: UsageRecord[] = Array.from({ length: next(10) }, () =>
        rec(["design", "fix:a:1", "g1:a:0:2", "odd", ""][next(5)], [LOCAL, CLOUD, "bad"][next(3)],
          Object.fromEntries(FIELDS.map((f) => [f, next(4) === 0 ? junk[next(junk.length)] : next(1000) / 8]))));
      const u = summarizeUsage(cfg, rs);
      assert.deepEqual(schemaErrors(sdlcUsage, u), []);
      assert.equal(isUsageReport(u), true);
    }
  });
  test("whatever isUsageReport accepts passes the schema (a mutation sweep over a good report)", () => {
    const mutations: unknown[] = [
      { ...GOOD, extra: 1 }, { ...GOOD, total: { ...GOOD.total, extra: 1 } }, { ...GOOD, keys: [{ ...GOOD.keys[0], extra: 1 }] },
      { ...GOOD, total: { ...GOOD.total, agents: -1 } }, { ...GOOD, total: { ...GOOD.total, agents: 1.5 } },
      { ...GOOD, total: { ...GOOD.total, agents: Number.MAX_SAFE_INTEGER + 2 } },
      { ...GOOD, total: { ...GOOD.total, cost: -0.5 } }, { ...GOOD, cloud: { ...GOOD.cloud, input: -1 } },
      { ...GOOD, models: [{ ...GOOD.models[0], agents: -2 }] }, { ...GOOD, keys: [{ ...GOOD.keys[0], cacheRead: Infinity }] },
      { ...GOOD, keys: [{ ...GOOD.keys[0], name: undefined }] }, GOOD, { ...GOOD, keys: [] },
    ];
    for (const m of mutations) if (isUsageReport(m)) assert.deepEqual(schemaErrors(sdlcUsage, m), [], JSON.stringify(m));
    assert.equal(mutations.filter(isUsageReport).length, 2, "only the good report and the empty keys list are accepted");
  });
  for (const [what, v] of [
    ["an extra key on the report", { ...GOOD, extra: 1 }],
    ["an extra key on a total", { ...GOOD, total: { ...GOOD.total, extra: 1 } }],
    ["an extra key on a row", { ...GOOD, keys: [{ ...GOOD.keys[0], extra: 1 }] }],
    ["agents -1", { ...GOOD, total: { ...GOOD.total, agents: -1 } }],
    ["agents 1.5", { ...GOOD, local: { ...GOOD.local, agents: 1.5 } }],
    ["agents beyond the safe integers", { ...GOOD, cloud: { ...GOOD.cloud, agents: 2 ** 60 } }],
    ["a negative cost", { ...GOOD, total: { ...GOOD.total, cost: -0.01 } }],
    ["a negative token count in a row", { ...GOOD, models: [{ ...GOOD.models[0], input: -1 }] }],
    ["an array as a total", { ...GOOD, total: [] }],
  ] as [string, unknown][]) {
    test(`rejected: ${what}`, () => assert.equal(isUsageReport(v), false));
  }
  test("a malformed usage read gives no value (usageValue null), never a failed result validation", () => {
    assert.equal(usageValue({ usage: { ...GOOD, total: { ...GOOD.total, agents: -1 } }, usageError: null }), null);
    assert.equal(usageValue({ usage: { ...GOOD, extra: 1 }, usageError: null }), null);
  });
});

describe("summarizeUsage: stable totals and order (review F6)", () => {
  const nano = (n: number): number => Math.round(n * 1e9);
  test("the total cost is exactly Σ rows, in every table", () => {
    const rs = [0.1, 0.2, 0.3, 0.7, 0.000000001, 1 / 3].map((c, i) => rec(`k${i % 3}:-:0`, i % 2 === 0 ? CLOUD : LOCAL, acc(1, 0, 0, 0, c)));
    const u = summarizeUsage(cfg, rs);
    assert.equal(nano(u.total.cost), u.keys.reduce((a, r) => a + nano(r.cost), 0));
    assert.equal(nano(u.total.cost), u.models.reduce((a, r) => a + nano(r.cost), 0));
    assert.equal(nano(u.total.cost), nano(u.local.cost) + nano(u.cloud.cost));
  });
  test("0.1 + 0.2 sums to 0.3 (nano-dollar rounding)", () =>
    assert.equal(summarizeUsage(cfg, [rec("a:-:0", CLOUD, acc(0, 0, 0, 0, 0.1)), rec("a:-:0", CLOUD, acc(0, 0, 0, 0, 0.2))]).total.cost, 0.3));
  test("keys: the steps in registry order, then the gate names alphabetically", () => {
    const u = summarizeUsage(cfg, ["zeta", "final_review", "alpha", "implement", "design", "recon", "cleanup", "fix"].map((k) => rec(`${k}:-:0`, CLOUD, acc(1))));
    assert.deepEqual(names(u.keys), ["recon", "design", "implement", "fix", "final_review", "cleanup", "alpha", "zeta"]);
  });
  test("shuffled records give the same report", () => {
    let seed = 99;
    const next = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    const base = summarizeUsage(cfg, SAMPLE);
    for (let round = 0; round < 50; round++) {
      const rs = [...SAMPLE];
      for (let i = rs.length - 1; i > 0; i--) {
        const j = next(i + 1);
        [rs[i], rs[j]] = [rs[j], rs[i]];
      }
      assert.deepEqual(summarizeUsage(cfg, rs), base);
    }
  });
});

describe("renderReport: untrusted strings stay inert (review F4, F5)", () => {
  const withR = (change: Partial<SdlcResult>): string[] => lines({ ...RESULT, ...change });
  const noHeading = (l: string[], bad: string): void => assert.equal(l.some((x) => x.startsWith(bad)), false, `${bad} became a line`);
  test("a warning with a newline stays one list item", () => {
    const l = withR({ warnings: ["w\n## H"] });
    noHeading(l, "## H");
    assert.deepEqual(sectionOf(l, "Warnings"), ["- w ## H"]);
  });
  test("a warning with CR or other line ends stays one list item", () => {
    for (const w of ["w\r## H", "w\r\n## H", "w\u2028## H", "w\u0085## H"]) noHeading(withR({ warnings: [w] }), "## H");
  });
  test("a usageError with a newline or CR stays on its line", () => {
    const l = withR({ usage: null, usageError: "x\r## H\n## G" });
    noHeading(l, "## H");
    noHeading(l, "## G");
    assert.ok(l.includes("Usage unavailable: x ## H ## G"));
  });
  test("a message line ending in CR cannot leave the quote", () => {
    const l = withR({ message: "x\r## H" });
    noHeading(l, "## H");
    assert.ok(l.includes("> x"));
    assert.ok(l.includes("> \\## H"));
  });
  test("a check with a backtick is fenced by a longer run", () => assert.deepEqual(sectionOf(withR({ checks: ["npm `a` test"] }), "Checks"), ["- ``npm `a` test``"]));
  test("a check that starts or ends with a backtick is padded", () => assert.deepEqual(sectionOf(withR({ checks: ["`a`"] }), "Checks"), ["- `` `a` ``"]));
  test("a check with a longer run uses a longer fence", () => assert.deepEqual(sectionOf(withR({ checks: ["a``b"] }), "Checks"), ["- ```a``b```"]));
  test("a check with a newline stays on one line", () => {
    const l = withR({ checks: ["a\n## H"] });
    noHeading(l, "## H");
    assert.deepEqual(sectionOf(l, "Checks"), ["- `a ## H`"]);
  });
  test("evidence labels, branches, paths and slice texts are inert too", () => {
    const l = withR({
      evidence: ["e\n## X1"], featureBranch: "b\n## X2", partialBranch: "p`q",
      worktrees: [{ name: "n\n## X3", path: "/p\r## X4", branch: "x`y" }],
      slices: [{ id: "i\n## X5", attempts: 1, finalModel: "m\n## X6", audited: true, implLines: 1, checks: [] }],
      overview: "/o\n## X7", launchDir: "/l\n## X8", archive: "/a\n## X9",
    });
    for (const h of ["## X1", "## X2", "## X3", "## X4", "## X5", "## X6", "## X7", "## X8", "## X9"]) noHeading(l, h);
    assert.ok(l.includes("- partial branch: ``p`q``"));
  });
  test("a context path is inert", () => noHeading(lines(RESULT, [{ path: "/a\n## XC", bytes: 1 }]), "## XC"));
  test("a cell with CR stays in its row", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "a\r## H" }] };
    const l = lines({ ...RESULT, usage: u });
    noHeading(l, "## H");
    assert.ok(l.includes("| a ## H | 1 | 10 | 5 | 0 | 0 | $0.4200 |"));
  });
  test("a cell with a newline stays in its row", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "a\nb" }] };
    assert.ok(lines({ ...RESULT, usage: u }).includes("| a b | 1 | 10 | 5 | 0 | 0 | $0.4200 |"));
  });
  test("a trailing backslash cannot escape the cell's closing pipe", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "a\\" }] };
    const row = lines({ ...RESULT, usage: u }).find((x) => x.startsWith("| a"));
    assert.equal(row, "| a\\\\ | 1 | 10 | 5 | 0 | 0 | $0.4200 |");
  });
  test("a backslash before a pipe: both escaped, the row keeps its columns", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "a\\|b" }] };
    const row = lines({ ...RESULT, usage: u }).find((x) => x.startsWith("| a"));
    assert.equal(row, "| a\\\\\\|b | 1 | 10 | 5 | 0 | 0 | $0.4200 |");
  });
  test("a label with controls in a row name is one clean cell", () => {
    const u: UsageReport = { ...USAGE, keys: [{ ...USAGE.keys[0], name: "check\u0000\t|x" }] };
    assert.ok(lines({ ...RESULT, usage: u }).includes("| check \\|x | 1 | 10 | 5 | 0 | 0 | $0.4200 |"));
  });
});

// ---------------------------------------------------------------- v0.2.0 sections (spec §11; plan M6.24)

const SRC = (sliceId: string, over: Partial<LedgerSource> = {}): LedgerSource => ({ step: "implement", sliceId, attempt: 0, turn: "red", gate: null, chunk: null, ...over });
const QN = (id: string, question: string, blocking: boolean): Question => ({ id, blocking, kind: "gap", question, evidence: "", proposedDefault: "" });
const RU = (qid: string, over: Partial<Ruling> = {}): Ruling => ({
  id: qid, shiftTier: 1, flags: { changesAcceptance: false, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: `base ${qid}`, decision: `ships ${qid}`, answer: `answer ${qid}`, assessment: `assessed ${qid}`, escalate: false,
  escalateReason: "", reversibility: "easy", impactedIds: [], options: [], wouldChange: "", ...over,
});
const E = (qid: string, over: Partial<LedgerEntry>): LedgerEntry => ({
  qid, ref: qid, sources: [SRC("alpha")], question: QN(qid, `Question ${qid}?`, true), ruling: RU(qid), shift: 1, route: "guardian",
  decision: "answered", decidedBy: "guardian", scopeDelta: [], consult: 1, generation: 1, ...over,
});
const LEDGER: LedgerEntry[] = [
  E("q1", {}),
  E("q2", { sources: [SRC("alpha", { turn: "green" })], shift: 3, route: "owner", decision: "approved", decidedBy: "owner", consult: 2, generation: 2,
    ruling: RU("q2", { baseline: "ms", decision: "seconds" }), scopeDelta: [{ path: "src/x.ts", role: "file" }] }),
  E("q3", { sources: [SRC("beta", { step: "final_review", turn: null, gate: "final_review", chunk: 1 })], question: QN("r1", "Is the cache needed?\nsecond line", false),
    shift: 2, route: "queue", decision: "backlog", consult: 3, generation: 2, ruling: RU("q3", { assessment: "Later." }) }),
  E("q4", { sources: [SRC("beta")], question: QN("w4", "Which port?", false), ruling: null, shift: null, route: "queue", decision: "unassessed",
    decidedBy: "machine", consult: null, generation: null }),
  E("q5", { sources: [SRC("beta")], question: QN("w5", "Drop the flag?", false), shift: 3, route: "owner", decision: "rejected", decidedBy: "owner", consult: 3, generation: 2 }),
  E("q6", { question: QN("w6", "Nest it?", false), shift: 2, route: "queue", decision: "adjustment", consult: 3, generation: 2,
    ruling: RU("q6", { baseline: "flat", decision: "nested" }) }),
];
const FACTS: ReportFacts = {
  requirements: [
    { id: "AC-1", kind: "ac", text: "copies both" },
    { id: "AC-2", kind: "ac", text: "a missing file stops" },
    { id: "INV-1", kind: "inv", text: "nothing is copied twice" },
  ],
  slices: [
    { id: "alpha", covers: ["AC-1"], languages: ["typescript"], adjustment: false },
    { id: "beta", covers: ["AC-2", "INV-1"], languages: ["nix", "typescript"], adjustment: false },
    { id: "adj", covers: ["AC-2"], languages: [], adjustment: true },
  ],
  ledger: LEDGER,
  events: [{ event: "rotation", consult: 2, generation: 2, reason: "sends" }, { event: "guardian_failed", consult: 3, code: "AGENT_FAILED", message: "x" }],
  guardian: { consults: 3, generation: 2 },
  tier: NO_TIER,
  flags: [
    { sliceId: "beta", attempt: 1, hygiene: 2, tamper: 0, lines: ["hygiene (2):", "- src/b.ts:1: TODO: a", "- src/b.ts:2: TODO: b"], failed: false },
    { sliceId: "beta", attempt: 0, hygiene: 0, tamper: 1, lines: ["removed_assertion (1):", "- test/b.test.ts:2: removed_assertion: assert(x)"], failed: true },
    { sliceId: "beta", attempt: 2, hygiene: 1, tamper: 0, lines: ["hygiene (1):", "- src/b.ts:4: TODO: // TODO"], failed: false },
  ],
  languages: ["nix", "typescript"],
  restarts: [],
  findings: [],
  minors: 0,
};
const V2: SdlcResult = { ...RESULT, ledger: "/agent/pi-sdlc/launch/n-1/ledger.md", proposal: "/agent/pi-sdlc/launch/n-1/proposals/q5.md" };
const v2Lines = (r: SdlcResult = V2, f: ReportFacts = FACTS): string[] => renderReport(r, CONTEXT, f).split("\n");

describe("renderReport (v0.2.0, spec §11): the sections and their order", () => {
  test("the sections in order: Requirements before Slices, the Conceptual Shift Overview right after them, then Flags and Languages", () => {
    assert.deepEqual(v2Lines().filter((l) => l.startsWith("## ")), [
      "## Message", "## Tier", "## Branches", "## Findings", "## Requirements", "## Slices", "## Conceptual Shift Overview", "## Flags", "## Languages",
      "## Checks", "## Warnings", "## Cleanup", "## Evidence", "## Context files", "## Usage",
    ]);
  });
  const FOUND: RunFinding[] = [
    { id: "F1", severity: "major", state: "open", from: "review:final_review:alpha:0", earlier: false, file: "README.md", message: "The V10 bullet says **the opposite**.\n## of it", why: null },
    { id: "F2", severity: "blocker", state: "wrong", from: "review:audit:beta:1", earlier: false, file: "src/a`b.ts", message: "It leaks.", why: "It is a *false* key." },
  ];
  test("Findings: each with its state, its evidence and the reason; then the number of minors", () => {
    assert.deepEqual(sectionOf(v2Lines(V2, { ...FACTS, findings: FOUND, minors: 3 }), "Findings"), [
      "- F1 major, open, `README.md`: The V10 bullet says \\*\\*the opposite\\*\\*. ## of it (`review:final_review:alpha:0`)",
      "- F2 blocker, wrong, ``src/a`b.ts``: It leaks. (`review:audit:beta:1`)",
      "  - reason: It is a \\*false\\* key.",
      "- 3 minor findings, in the evidence only",
    ]);
    assert.deepEqual(sectionOf(v2Lines(V2, { ...FACTS, findings: FOUND.slice(0, 1), minors: 1 }), "Findings").at(-1), "- 1 minor finding, in the evidence only");
    assert.deepEqual(sectionOf(v2Lines(), "Findings"), ["none"]);
  });
  test("Findings: one of an earlier attempt says that nobody has looked at it again", () => {
    assert.deepEqual(sectionOf(v2Lines(V2, { ...FACTS, findings: [{ ...FOUND[0], earlier: true, message: "m" }] }), "Findings"), [
      "- F1 major, open, `README.md`: m (`review:final_review:alpha:0`, an earlier attempt: nobody has looked at it again since, it may be fixed)",
    ]);
  });
  test("Message: says that findings are open and leaves their lines to the section", () => {
    const open = FOUND.slice(0, 1);
    assert.deepEqual(sectionOf(v2Lines({ ...V2, message: "Feature branch sdlc/flag: done." }, { ...FACTS, findings: open }), "Message"), [
      "> Feature branch sdlc/flag: done.", "> OPEN: 1 major finding. Read it before you merge.",
    ]);
  });
  test("the ledger and the rejected proposal: a line each, only when set", () => {
    assert.ok(v2Lines().includes("- ledger: `/agent/pi-sdlc/launch/n-1/ledger.md`"));
    assert.ok(v2Lines().includes("- proposal: `/agent/pi-sdlc/launch/n-1/proposals/q5.md`"));
    assert.equal(lines().some((l) => l.startsWith("- ledger:") || l.startsWith("- proposal:")), false);
  });
  test("deterministic and pure: the same text twice, the facts unchanged", () => {
    const f = structuredClone(FACTS);
    assert.equal(renderReport(V2, CONTEXT, f), renderReport(V2, CONTEXT, FACTS));
    assert.deepEqual(f, FACTS);
  });
});

describe("renderReport: Requirements (X2)", () => {
  test("one row per requirement id: its kind, text, the covering slices in plan order, accepted iff every covering slice was", () => {
    assert.deepEqual(sectionOf(v2Lines(), "Requirements"), [
      "| id | kind | requirement | slices | accepted |",
      "| --- | --- | --- | --- | --- |",
      "| AC-1 | ac | copies both | alpha | yes |",
      "| AC-2 | ac | a missing file stops | beta, adj | no |",
      "| INV-1 | inv | nothing is copied twice | beta | yes |",
    ]);
  });
  test("a requirement no slice covers: slices -, not accepted", () => {
    const f = { ...FACTS, requirements: [{ id: "NEG-1", kind: "neg" as const, text: "never" }] };
    assert.ok(sectionOf(v2Lines(V2, f), "Requirements").includes("| NEG-1 | neg | never | - | no |"));
  });
  test("no requirement: none", () => assert.deepEqual(sectionOf(v2Lines(V2, NONE), "Requirements"), ["none"]));
  test("a requirement's text is one cell: line ends gone, pipes and backslashes escaped", () => {
    const f = { ...FACTS, requirements: [{ id: "AC-1", kind: "ac" as const, text: "a|b\n## H\\" }] };
    assert.ok(sectionOf(v2Lines(V2, f), "Requirements").includes("| AC-1 | ac | a\\|b ## H\\\\ | alpha | yes |"));
  });
});

describe("renderReport: the Conceptual Shift Overview (D22, GD §8)", () => {
  test("the scripted ledger: baseline vs shipped, the S1 count, slice impact, the backlog, the owner's rejections, the drift rate, the guardian", () => {
    assert.deepEqual(sectionOf(v2Lines(), "Conceptual Shift Overview"), [
      "| q | slice | S | decided by | baseline | shipped |",
      "| --- | --- | --- | --- | --- | --- |",
      "| q2 | alpha | S3 | owner | ms | seconds |",
      "| q6 | alpha | S2 | guardian | flat | nested |",
      "S1 entries: 1",
      "### Slice impact",
      "- `alpha`: 3 questions (2 blocking), S1/S2/S3 1/1/1, 1 added path, 2 rounds",
      "- `beta`: 3 questions (0 blocking), S1/S2/S3 0/1/1, 0 added paths, 0 rounds",
      "- `adj` (adjustment slice): 0 questions (0 blocking), S1/S2/S3 0/0/0, 0 added paths, 0 rounds",
      "### Deferred backlog",
      "- q3: Is the cache needed? (assessed: Later.)",
      "- q4: Which port? (not assessed)",
      "### Rejected by the owner",
      "- q5: Drop the flag?",
      "### Drift",
      "- drift rate: 1.00 (2 shifts over 2 accepted slices)",
      "- slices without a shift: 1 of 2",
      "- guardian: 3 consults, 2 generations, 1 rotation",
    ]);
  });
  test("an empty ledger: No questions were asked.", () => {
    assert.deepEqual(sectionOf(v2Lines(V2, { ...FACTS, ledger: [], events: [] }), "Conceptual Shift Overview"), ["No questions were asked."]);
    assert.deepEqual(sectionOf(v2Lines(V2, NONE), "Conceptual Shift Overview"), ["No questions were asked."]);
  });
  test("the drift rate has two decimals, half-up: 1 shift over 3 accepted slices is 0.33, 2 over 3 is 0.67", () => {
    const three = { ...V2, slices: [...V2.slices, { id: "adj", attempts: 1, finalModel: CLOUD, audited: false, implLines: 1, checks: [] }] };
    const drift = (ledger: LedgerEntry[]): string | undefined => sectionOf(v2Lines(three, { ...FACTS, ledger }), "Conceptual Shift Overview").find((l) => l.startsWith("- drift rate:"));
    assert.equal(drift(LEDGER), "- drift rate: 0.67 (2 shifts over 3 accepted slices)");
    assert.equal(drift(LEDGER.filter((e) => e.qid !== "q6")), "- drift rate: 0.33 (1 shift over 3 accepted slices)");
  });
  test("a shift is S ≥ 2 and applied (answered, approved, adjustment): a rejected or deferred S3 is none, nor an answered S1", () => {
    const only = (e: LedgerEntry): string[] => sectionOf(v2Lines(V2, { ...FACTS, ledger: [e] }), "Conceptual Shift Overview");
    assert.ok(only(E("q9", { shift: 2, decision: "answered" })).includes("| q9 | alpha | S2 | guardian | base q9 | ships q9 |"));
    for (const decision of ["rejected", "backlog", "moot", "as_built"] as const) {
      const s = only(E("q9", { shift: 3, decision }));
      assert.ok(s.includes("No shift (S ≥ 2) was applied."), decision);
      assert.ok(s.includes("- drift rate: 0.00 (0 shifts over 2 accepted slices)"), decision);
      assert.ok(s.includes("- slices without a shift: 2 of 2"), decision);
    }
  });
  test("model text is inert: cells escaped, list items one line with what could be markup escaped", () => {
    const evil = E("q7", { shift: 3, decision: "approved", ruling: RU("q7", { baseline: "a|b\n## H", decision: "c\\" }) });
    const back = E("q8", { sources: [SRC("beta")], question: QN("w8", "## H [x](y) <b>", false), shift: 2, decision: "backlog", ruling: RU("q8", { assessment: "*bold*\n## G" }) });
    const s = sectionOf(v2Lines(V2, { ...FACTS, ledger: [evil, back] }), "Conceptual Shift Overview");
    assert.ok(s.includes("| q7 | alpha | S3 | guardian | a\\|b ## H | c\\\\ |"), s.join("\n"));
    assert.ok(s.includes("- q8: \\## H [x\\](y) \\<b> (assessed: \\*bold\\* ## G)"), s.join("\n"));
    assert.equal(s.some((l) => l.startsWith("## ")), false);
  });
  test("the backlog's question is its first line; S1 entries count every S1 whatever its decision", () => {
    const s = sectionOf(v2Lines(), "Conceptual Shift Overview");
    assert.equal(s.some((l) => l.includes("second line")), false);
    const twoS1 = sectionOf(v2Lines(V2, { ...FACTS, ledger: [...LEDGER, E("q9", { shift: 1, decision: "backlog", route: "queue" })] }), "Conceptual Shift Overview");
    assert.ok(twoS1.includes("S1 entries: 2"));
  });
  test("rounds are the consults that answered the slice's blocking questions: a round cap's entry (no consult) adds none", () => {
    const capped = E("q9", { ruling: null, shift: null, decision: "unassessed", decidedBy: "machine", consult: null, generation: null });
    const s = sectionOf(v2Lines(V2, { ...FACTS, ledger: [...LEDGER, capped] }), "Conceptual Shift Overview");
    assert.ok(s.includes("- `alpha`: 4 questions (3 blocking), S1/S2/S3 1/1/1, 1 added path, 2 rounds"), s.join("\n"));
  });
  test("singular words for one: 1 question, 1 added path, 1 round, 1 consult, 1 generation", () => {
    const f: ReportFacts = { ...FACTS, ledger: [LEDGER[1]], events: [], guardian: { consults: 1, generation: 1 } };
    const s = sectionOf(v2Lines(V2, f), "Conceptual Shift Overview");
    assert.ok(s.includes("- `alpha`: 1 question (1 blocking), S1/S2/S3 0/0/1, 1 added path, 1 round"), s.join("\n"));
    assert.ok(s.includes("- guardian: 1 consult, 1 generation, 0 rotations"), s.join("\n"));
    assert.ok(s.includes("- drift rate: 0.50 (1 shift over 2 accepted slices)"), s.join("\n"));
    assert.ok(s.includes("### Deferred backlog") && s[s.indexOf("### Deferred backlog") + 1] === "none", s.join("\n"));
    assert.equal(s.includes("### Rejected by the owner"), false);
  });
});

describe("renderReport: Flags (X10) and Languages (X7)", () => {
  test("per slice: its attempts failed as test_tamper, then the accepted attempt's counts, each with its listed flags in a code block", () => {
    assert.deepEqual(sectionOf(v2Lines(), "Flags"), [
      "- `alpha`: 0 hygiene, 0 tamper",
      "- `beta`, attempt 0, failed as test_tamper: 0 hygiene, 1 tamper",
      "  ```", "  removed_assertion (1):", "  - test/b.test.ts:2: removed_assertion: assert(x)", "  ```",
      "- `beta`: 1 hygiene, 0 tamper",
      "  ```", "  hygiene (1):", "  - src/b.ts:4: TODO: // TODO", "  ```",
    ]);
  });
  test("the accepted attempt is the last one (attempts − 1): an earlier flagged attempt that failed otherwise is not shown", () => {
    const f = { ...FACTS, flags: [{ sliceId: "beta", attempt: 1, hygiene: 2, tamper: 0, lines: ["hygiene (2):"], failed: false }] };
    assert.deepEqual(sectionOf(v2Lines(V2, f), "Flags"), ["- `alpha`: 0 hygiene, 0 tamper", "- `beta`: 0 hygiene, 0 tamper"]);
  });
  test("no slice: none", () => assert.deepEqual(sectionOf(v2Lines(V2, NONE), "Flags"), ["none"]));
  test("a listed flag with backticks cannot close its block", () => {
    const f = { ...FACTS, flags: [{ sliceId: "alpha", attempt: 0, hygiene: 1, tamper: 0, lines: ["hygiene (1):", "- a.ts:1: TODO: ```\n## H"], failed: false }] };
    const s = sectionOf(v2Lines(V2, f), "Flags");
    assert.ok(s.includes("  ````"), s.join("\n"));
    assert.equal(s.some((l) => l.startsWith("## ")), false);
  });
  test("the run's languages, then each slice's, as code; none when there are none", () => {
    assert.deepEqual(sectionOf(v2Lines(), "Languages"), ["- run: `nix`, `typescript`", "- `alpha`: `typescript`", "- `beta`: `nix`, `typescript`", "- `adj`: none"]);
    assert.deepEqual(sectionOf(v2Lines(V2, NONE), "Languages"), ["- run: none"]);
  });
});

describe("reportFacts (spec §11: the facts taken from the state)", () => {
  const cfg2 = defaultConfig();
  const plan = {
    slices: [
      { id: "alpha", goal: "g", files: ["src/alpha.ts"], tests: ["test/alpha.test.ts"], check: "c", estImplLines: 1, covers: ["AC-1"] },
      { id: "adj", goal: "g", files: ["flake.nix"], tests: [], check: "c", estImplLines: 1, covers: ["AC-2"] },
    ],
    suiteCheck: null,
  };
  const design = {
    title: "t", summary: "s", design: "d", requirements: FACTS.requirements.map((r) => ({ ...r })), assumptions: [], alternatives: [], riskSignals: [],
    tier: "standard" as const, tierRationale: "r",
  };
  const run: RunFacts = {
    ...initialFacts({ task: "t", slug: "s", seed: "ab12cd34", nonce: "n", startContext: [] }, true), design, plan, adjust: "assess",
    ledger: LEDGER, ledgerEvents: FACTS.events, flags: FACTS.flags, languages: ["nix", "typescript"],
    guardian: { generation: 2, sends: 1, consults: 3, lastContextTokens: null },
  };
  test("requirements, the plan's slices (covers, languages by path, the adjustment slice marked), ledger, events, guardian, flags, languages", () => {
    assert.deepEqual(reportFacts(run, cfg2), {
      requirements: FACTS.requirements,
      slices: [
        { id: "alpha", covers: ["AC-1"], languages: ["typescript"], adjustment: false },
        { id: "adj", covers: ["AC-2"], languages: ["nix"], adjustment: true },
      ],
      ledger: LEDGER, events: FACTS.events, guardian: { consults: 3, generation: 2 }, flags: FACTS.flags, languages: ["nix", "typescript"],
      tier: { proposed: "standard", floor: null, score: null, points: null, thresholds: { standard: 2, critical: 5 }, question: null },
      restarts: [], findings: [], minors: 0,
    });
    const restarts = [{ sliceId: "alpha", attempt: 1, why: "ruling" as const, files: ["a"], more: 0 }];
    assert.deepEqual(reportFacts({ ...run, restarts }, cfg2).restarts, restarts);
  });
  test("the open findings of the accepted slices, all and uncut, and the number of minors", () => {
    const found = (severity: Finding["severity"], i: number): Finding => ({ severity, file: "a.ts", message: `${i} ${"long ".repeat(400)}` });
    const reviews = [{ verdict: "pass", findings: Array.from({ length: 40 }, (_, i) => found("major", i)) }, { verdict: "pass", findings: [found("minor", 40), found("minor", 41)] }];
    const f = reportFacts({
      ...run, slices: [{ id: "alpha", commit: "c", implLines: 1, audited: false, attempts: 1, finalModel: "m", checks: [] }],
      evidence: [{ label: "review:final_review:alpha:0", content: JSON.stringify({ reviews }) }],
    }, cfg2);
    assert.deepEqual(f.findings.map((x) => x.message), reviews[0].findings.map((x) => x.message));
    assert.equal(f.minors, 2);
  });
  test("no adjustment slice unless one was opened (run.adjust); the guardian off: null; no design or plan: empty", () => {
    assert.deepEqual(reportFacts({ ...run, adjust: null }, cfg2).slices.map((s) => s.adjustment), [false, false]);
    assert.equal(reportFacts({ ...run, guardianOn: false }, cfg2).guardian, null);
    const bare = reportFacts({ ...run, design: null, plan: null }, cfg2);
    assert.deepEqual([bare.requirements, bare.slices], [[], []]);
  });
});

describe("AC22: SdlcResult ≤ 96 KiB with queueMax questions of maximal length (spec §11, §14.3; M6.24 review M1)", () => {
  const big = (i: number): string => `${i} `.padEnd(1000, "\u{1F600}").slice(0, 1000);
  const sliceId = (i: number): string => `s${i}`.padEnd(24, "x");
  const path = (n: number): string => `/${"p".repeat(n - 1)}`;
  const row = (name: string): UsageRow => ({ name: name.padEnd(40, "n"), agents: 9007199254740991, input: 9007199254740991, output: 9007199254740991, cacheRead: 9007199254740991, cacheWrite: 9007199254740991, cost: 9007199254740991 });
  const totals: UsageTotals = { agents: 9007199254740991, input: 9007199254740991, output: 9007199254740991, cacheRead: 9007199254740991, cacheWrite: 9007199254740991, cost: 9007199254740991 };
  /** 18 step rows and 8 model rows of 212 bytes each, three totals: at the usage allowance (6656 bytes, the table in state.ts). */
  const usage: UsageReport = { keys: Array.from({ length: 18 }, (_, i) => row(`key${i}`)), models: Array.from({ length: 8 }, (_, i) => row(`model${i}`)), local: totals, cloud: totals, total: totals };

  /** The record of a check that passed, with a 9-digit duration: an accepted slice has no other. */
  const record = (scope: CheckScope, gateId: string): CheckRecord => {
    const made = makeCheckRecord({
      gateId, scope, status: "PASS", exitCode: 0, durationMs: 999999999, command: null, skipReason: null, artifactSha256: null, failureSignature: null,
    });
    if (!made.ok) throw new Error(made.error);
    return made.value;
  };
  const sliceRecords: readonly CheckRecord[] = [record("slice_gate", "slice_gate"), record("post_merge", "suiteCheck")];
  const noted = (c: string): Finding => ({ severity: "major", file: c.repeat(300), message: c.repeat(900) });
  /** The findings that take the most room in the list, or in the lines of the message. */
  const FOUND: readonly Finding[] = [noted('"'), { severity: "major", file: '"'.repeat(300), message: `${'"'.repeat(56)}${"\u{1F600}".repeat(300)}` }];

  /** Every field but `warnings` as large as in the table at `WARNINGS_MAX_BYTES` (state.ts): 51 slices with the two records above, 52 kept
   * worktrees, 60 findings, a message of 6000 bytes beside theirs, the usage above, 51 checks, 255 evidence labels, seven paths and two
   * branches, built as finalize builds its result, before it is `sealed`. */
  function atAllowance(run: RunFacts, found: Finding = FOUND[0]): { run: RunFacts; result: SdlcResult } {
    const withFields: RunFacts = {
      ...run, launchDir: path(300), ledgerFile: path(300), proposal: path(300), overview: { path: path(300), text: "" },
      slices: Array.from({ length: 51 }, (_, i) => ({ id: sliceId(i), commit: "c", implLines: 999999999, audited: false, attempts: 999999999, finalModel: "m".repeat(64), checks: sliceRecords })),
      worktrees: Array.from({ length: 52 }, (_, i) => ({ id: sliceId(i), name: `slice-${sliceId(i)}`.slice(0, 30), path: path(185), branch: "b".repeat(77) })),
      plan: { slices: [{ id: sliceId(0), goal: "g", files: [], tests: [], check: "c", estImplLines: 1, covers: [] }], suiteCheck: null },
      evidence: [
        ...Array.from({ length: 254 }, (_, i) => ({ label: `review:final_review:${sliceId(1 + (i % 50))}:${i % 4}`, content: "" })),
        { label: `review:g:${sliceId(0)}:999999998`, content: JSON.stringify({ reviews: [{ findings: Array.from({ length: 60 }, () => found) }] }) },
      ],
    };
    const result = {
      ...resultOf(withFields, "failed", "m".repeat(6000)),
      checks: Array.from({ length: 51 }, () => "c".repeat(200)), featureBranch: "f".repeat(100), partialBranch: "p".repeat(100), archive: path(300), usage,
    };
    return { run: withFields, result };
  }
  const bare = (): RunFacts => initialFacts({ task: "t", slug: "s", seed: "ab12cd34", nonce: "n", startContext: [] }, true);

  test("every field at its allowance: only findings are left out", () => {
    const { run, result } = atAllowance(bare());
    const out = sealed(run, result);
    assert.deepEqual(out.slices[0], { id: sliceId(0), attempts: 999999999, finalModel: "m".repeat(64), audited: false, implLines: 999999999, checks: [...sliceRecords] });
    assert.ok(result.findings.length > 10 && out.findings.length > 0 && out.findings.length < result.findings.length, String(out.findings.length));
    assert.ok(utf8Bytes(JSON.stringify(out)) <= RESULT_MAX_BYTES);
    assert.deepEqual({ ...out, findings: [], message: "" }, { ...result, findings: [], message: "" });
    assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, out), []);
  });

  test("the allowance comment in state.ts is exact: the records as measured, the findings' share, each row's product, the rows' sum and the warnings' share (AC-24)", () => {
    const src = readFileSync(new URL("../src/core/state.ts", import.meta.url), "utf8");
    const comment = src.slice(src.indexOf("/** The bytes the warnings may take"), src.indexOf("export const WARNINGS_MAX_BYTES"));
    const fields = [...comment.matchAll(/^ \*   [a-z].*? (\d+)   \(/gm)].reduce((n, m) => n + Number(m[1]), 0);
    const sum = fields + WARNINGS_MAX_BYTES;
    const perSlice = utf8Bytes(JSON.stringify(sliceRecords)) - 2; // the brackets are in the slices row's `checks`
    assert.match(comment, /^ \*   slices +51 × 185 +9435 /m);
    assert.match(comment, new RegExp(`^ \\*   records +51 × ${perSlice} +${51 * perSlice} `, "m"));
    assert.match(comment, new RegExp(`^ \\*   findings +${FINDINGS_MAX_BYTES} `, "m"));
    for (const [, count, each, total] of comment.matchAll(/(\d+) × (\d+) +(\d+)/g)) assert.equal(Number(count) * Number(each), Number(total));
    assert.match(comment, new RegExp(`^ \\* +${fields}$`, "m"), `the rows sum to ${fields}`);
    const last = `and ${fields} + ${WARNINGS_MAX_BYTES} = ${sum} > ${RESULT_MAX_BYTES}: so \`sealed\` cuts`;
    assert.ok(comment.includes(last), last);
    const lines = Number(/^ \*   their lines +(\d+) /m.exec(comment)?.[1]);
    for (const found of FOUND) {
      const { run, result: built } = atAllowance(bare(), found);
      const note = utf8Bytes(JSON.stringify(findingsNote(openFindings(run), 12, null).join("\n"))) - 2;
      assert.ok(note <= lines, `${note} bytes of findings in the message, ${lines} in the table`);
      const bytes = utf8Bytes(JSON.stringify(built));
      assert.ok(bytes <= fields - lines, `${bytes} bytes built, ${fields - lines} in the table`);
      const table = (name: string): number => Number(new RegExp(`^ \\*   ${name} .*? (\\d+)   \\(`, "m").exec(comment)?.[1]);
      for (const key of ["worktrees", "checks", "evidence", "usage"] as const) {
        assert.ok(utf8Bytes(JSON.stringify(built[key])) <= table(key) + 2, `${key}: ${utf8Bytes(JSON.stringify(built[key]))} built, ${table(key)} in the table`);
      }
    }
  });

  test("random runs (seeded): queueMax questions of maximal length, up to 300 warnings of every kind, every other field at its allowance: ≤ 98304 bytes", () => {
    const kinds = ["a", "\n", "\u0001", "\u{1F600}", '"', "\\", "é"];
    let capped = 0;
    for (let seed = 1; seed <= 80; seed++) {
      const rng = new Rng(seed);
      const c = defaultConfig();
      const queueMax = rng.int(1, 50);
      c.workflows.hybrid.guardian.queueMax = queueMax;
      let run: RunFacts = initialFacts({ task: "t", slug: "s", seed: "ab12cd34", nonce: "n", startContext: [] }, true);
      for (let k = 0; k < Math.ceil(queueMax / 5) + 2; k++) {
        const qs = Array.from({ length: 5 }, (_, j): Question => ({
          id: `w${k * 5 + j}`.padEnd(24, "x"), blocking: false, kind: "gap", question: big(k * 5 + j), evidence: big(j).repeat(2), proposedDefault: big(j),
        }));
        run = normalise(run, c, qs, SRC(`slice-${k}`.padEnd(24, "s"), { step: "final_review", turn: null, gate: "final_review", chunk: 1 })).run;
      }
      assert.equal(run.ledger.length, queueMax);
      const warnings = Array.from({ length: rng.int(0, 300) }, () => {
        const text = rng.pick(kinds).repeat(rng.pick([1, 80, 400, 1500, 6000]));
        return rng.chance(0.1) ? text.repeat(4) : clip(text); // a tenth unclipped, as the queue's own warning is
      });
      const full = atAllowance({ ...run, warnings: [...run.warnings, ...warnings] });
      const result = sealed(full.run, full.result);
      const bytes = utf8Bytes(JSON.stringify(result));
      assert.ok(bytes <= RESULT_MAX_BYTES, `seed ${seed}: ${bytes} bytes`);
      assert.equal(result.shifts?.questions, queueMax);
      if (result.warnings.at(-1)?.endsWith(" not shown")) capped++;
    }
    assert.ok(capped > 20, `the cap engaged in ${capped} of 80 runs`);
  });
});

// ---- M6.24 review: ready tests for the reviewer's survivors (R21, R30) ----
describe("M6.24 review: report survivors (R21, R30)", () => {
  test("R30: a listed flag with a line end cannot open a heading anywhere in the report", () => {
    const f = { ...FACTS, flags: [{ sliceId: "alpha", attempt: 0, hygiene: 1, tamper: 0, lines: ["hygiene (1):", "- a.ts:1: TODO: x\n## H\r## I\u2028## J"], failed: false }] };
    assert.deepEqual(v2Lines(V2, f).filter((l) => l.startsWith("## ")), [
      "## Message", "## Tier", "## Branches", "## Findings", "## Requirements", "## Slices", "## Conceptual Shift Overview", "## Flags", "## Languages",
      "## Checks", "## Warnings", "## Cleanup", "## Evidence", "## Context files", "## Usage",
    ]);
  });
  test("R21: an unassessed entry that the guardian ruled (an owner route never asked) shows its assessment; one without a ruling does not", () => {
    const ruledUnasked = E("q9", { sources: [SRC("beta")], shift: 3, route: "owner", decision: "unassessed", decidedBy: "machine", ruling: RU("q9", { assessment: "Ruled." }) });
    const s = sectionOf(v2Lines(V2, { ...FACTS, ledger: [ruledUnasked, LEDGER[3]] }), "Conceptual Shift Overview");
    assert.ok(s.includes("- q9: Question q9? (assessed: Ruled.)"), s.join("\n"));
    assert.ok(s.includes("- q4: Which port? (not assessed)"), s.join("\n"));
  });
});

describe("AC-14: the `## Tier` section directly after `## Message`", () => {
  const LEVELS = { high_fan_in: 2, public_or_wire_contract: 0, auth_security_trust: 0, schema_serialization_migration: 0, concurrency_unsafe_ffi: 0, thin_or_missing_tests: 1, destructive_irreversible: 0 } as const;
  const wit = (i: number, over: Partial<Witness> = {}): Witness => ({ kind: "high_fan_in", level: 2, path: `src/f${i}.ts`, rule: "fan_in", detail: `${i} files`, ...over });
  const score = (over: Partial<TierScore> = {}): TierScore => ({ levels: { ...LEVELS }, witnesses: [wit(1)], score: 4, vetoes: [], tier: "standard", undecided: null, unmeasured: [], ...over });
  const POINTS = { high_fan_in: 3, public_or_wire_contract: 0, auth_security_trust: 0, schema_serialization_migration: 0, concurrency_unsafe_ffi: 0, thin_or_missing_tests: 1, destructive_irreversible: 0 };
  const tierFacts = (sc: TierScore | null, question: TierQuestion | null = null, proposed: Tier | null = "standard", floor: Tier | null = null): ReportFacts =>
    ({ ...NONE, tier: { proposed, floor, score: sc, points: sc === null ? null : POINTS, thresholds: { standard: 2, critical: 5 }, question } });
  const section = (f: ReportFacts): string[] => sectionOf(renderReport(RESULT, CONTEXT, f).split("\n"), "Tier");

  test("it follows the Message section and precedes Branches", () => {
    const heads = renderReport(RESULT, CONTEXT, tierFacts(null)).split("\n").filter((l) => l.startsWith("## "));
    assert.deepEqual(heads.slice(0, 3), ["## Message", "## Tier", "## Branches"]);
  });
  test("no score: the single line `not scored`", () => {
    assert.deepEqual(section(tierFacts(null)), ["not scored"]);
  });
  test("a score: the nine lines in order, then Witnesses", () => {
    assert.deepEqual(section(tierFacts(score())), [
      "- proposed by the design: standard", "- owner floor: none", "- scored: standard (score 4; standard from 2, critical from 5)",
      "- vetoes: none", "- undecided: no", "- question: none",
      "- levels: `high_fan_in` 2 (+3), `thin_or_missing_tests` 1 (+1)",
      "- not measured: none",
      "### Witnesses", "- `high_fan_in` 2 at `src/f1.ts`: fan_in 1 files",
    ]);
  });
  test("floor, vetoes, undecided reason (one line) and an approved or rejected question", () => {
    const sc = score({ vetoes: ["auth_security_trust"], tier: "critical", undecided: "read failed\nbadly", witnesses: [] });
    const approved = section(tierFacts(sc, { recommended: "critical", previous: "standard", direction: "raise", approved: true }, "standard", "low"));
    assert.ok(approved.includes("- owner floor: low"));
    assert.ok(approved.includes("- vetoes: `auth_security_trust`"));
    assert.ok(approved.includes("- undecided: read failed badly"));
    assert.ok(approved.includes("- question: recommended critical (raise from standard): approved"));
    assert.equal(approved.at(-1), "none");
    const rejected = section(tierFacts(sc, { recommended: "low", previous: "standard", direction: "lower", approved: false }));
    assert.ok(rejected.includes("- question: recommended low (lower from standard): rejected"));
  });
  test("F4b AC-9: the kinds nothing measured are named", () => {
    const lines = section(tierFacts(score({ unmeasured: ["auth_security_trust", "destructive_irreversible"] })));
    assert.ok(lines.includes("- not measured: `auth_security_trust`, `destructive_irreversible`"), lines.join("\n"));
  });
  test("F4b: after a tree that was not read it is unknown what was measured", () => {
    const lines = section(tierFacts(score({ unmeasured: null, undecided: "git ls-tree: exited 128", tier: "critical" })));
    assert.ok(lines.includes("- not measured: unknown"), lines.join("\n"));
  });
  test("all levels zero: `- levels: none`", () => {
    const zero = score({ levels: Object.fromEntries(Object.keys(LEVELS).map((k) => [k, 0])) as TierScore["levels"], score: 0, tier: "low" });
    assert.ok(section(tierFacts(zero)).includes("- levels: none"));
  });
  test("F3, AC-16: a command's witness names the rule, the command and its detail, on one line", () => {
    const lines = section(tierFacts(score({ witnesses: [wit(1, { rule: "command", detail: "tokens: reads\na token" })] })));
    assert.equal(unescaped(lines.at(-1) ?? ""), "- `high_fan_in` 2 at `src/f1.ts`: command tokens: reads a token");
  });
  test("F3: what a command says, its detail or the unknown key of its document, is text and no markup: no image, link, tag, code or emphasis", () => {
    const said = "![x](http://evil.example/t.png) <img src=x> [ok](http://evil.example) `code` **now**";
    const lines = section(tierFacts(score({ undecided: `command scan: ${said}: unknown key`, witnesses: [wit(1, { rule: "command", detail: `scan: ${said}` })] })));
    const [undecided, witness] = [lines.find((l) => l.startsWith("- undecided: ")) ?? "", (lines.at(-1) ?? "").replace("- `high_fan_in` 2 at `src/f1.ts`: ", "")];
    assert.deepEqual([undecided, witness].map(unescaped), [`- undecided: command scan: ${said}: unknown key`, `command scan: ${said}`]);
    for (const line of [undecided, witness]) assert.doesNotMatch(line.replace(/\\./g, ""), /[\]<`*]/, "each of these begins or ends markup unless escaped");
  });
  test("a witness's detail is one line; at most 50 witnesses, then the count of the rest", () => {
    const many = score({ witnesses: Array.from({ length: 51 }, (_, i) => wit(i, i === 0 ? { detail: "a\nb" } : {})) });
    const lines = section(tierFacts(many));
    const at = lines.indexOf("### Witnesses");
    const rest = lines.slice(at + 1);
    assert.equal(rest.length, 51);
    assert.equal(rest[0], "- `high_fan_in` 2 at `src/f0.ts`: fan_in a b");
    assert.equal(rest[50], "- … 1 more in the score evidence");
  });
});

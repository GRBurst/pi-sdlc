// The result of a run is at most RESULT_MAX_BYTES, whatever the run was (spec §11, §14.3): `sealed`, the one place that every end passes,
// first leaves out findings from the end, then warnings, then the lists that only name things, and the message says so.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SCHEMAS } from "../src/core/schemas.ts";
import { initialFacts, resultOf, RESULT_MAX_BYTES, sealed } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Finding, SdlcResult, Slice, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { Rng, baseInput, designOf, ok, runScripted, shell, slice } from "./support/sim.ts";

const bytes = (v: unknown): number => utf8Bytes(JSON.stringify(v));
const major = (message: string): Finding => ({ severity: "major", file: "src/a.ts", message });
/** A run that accepted slice `a` with these majors. */
const facts = (findings: Finding[], over: Partial<RunFacts> = {}): RunFacts => ({
  ...initialFacts(baseInput(), true), plan: { slices: [slice("a")], suiteCheck: null },
  slices: [{ id: "a", commit: "c", implLines: 1, audited: false, attempts: 1, finalModel: "m", checks: [] }],
  evidence: [{ label: "review:final_review:a:0", content: JSON.stringify({ reviews: [{ findings }] }) }], ...over,
});
const FORTY = Array.from({ length: 40 }, (_, i) => major(`${i} `.padEnd(500, "x")));

describe("sealed: a result within RESULT_MAX_BYTES", () => {
  test("one that fits is whole; the open findings follow its message", () => {
    const run = facts([major("m1")], { warnings: ["w"] });
    const result = resultOf(run, "completed", "Done.");
    assert.equal(result.message, "Done.");
    assert.deepEqual(sealed(run, result), { ...result, message: "Done.\nOPEN: 1 major finding. Read it before you merge.\n- F1 major `src/a.ts`: m1" });
  });

  test("too large: findings go first, from the end, and the message says how many are listed", () => {
    const run = facts(FORTY, { warnings: ["w1", "w2"] });
    const whole = resultOf(run, "failed", "Done.");
    const result = sealed(run, { ...whole, checks: ["c".repeat(82_000)] });
    assert.ok(result.findings.length > 0 && result.findings.length < whole.findings.length, String(result.findings.length));
    assert.deepEqual(result.findings, whole.findings.slice(0, result.findings.length));
    assert.ok(result.message.endsWith(`\n… and 30 more. The result's \`findings\` hold the first ${result.findings.length}, the run's evidence all.`), result.message.slice(-200));
    assert.deepEqual([result.warnings, result.checks.length], [["w1", "w2"], 1]);
    assert.ok(bytes(result) <= RESULT_MAX_BYTES && bytes(result) > RESULT_MAX_BYTES - 1000, String(bytes(result)));
  });

  test("then warnings, with their last line; then the other lists, which the message counts", () => {
    const warnings = Array.from({ length: 7 }, (_, i) => `${i}`.padEnd(1000, "w"));
    const run = facts(FORTY, { warnings });
    const some = sealed(run, { ...resultOf(run, "failed", "Done."), checks: ["c".repeat(92_000)] });
    assert.deepEqual([some.findings, some.checks.length], [[], 1]);
    assert.match(some.warnings.at(-1) ?? "", /^… \d more warnings not shown$/);
    assert.ok(some.message.includes("hold none of them"));
    const none = sealed(run, { ...resultOf(run, "failed", "Done."), checks: ["c", "c".repeat(99_000)] });
    assert.deepEqual([none.findings, none.warnings, none.checks, none.evidence.length], [[], ["… 7 more warnings not shown"], ["c"], 1]);
    assert.ok(none.message.endsWith("\nLeft out, for the result's size: 1 of 2 checks."), none.message.slice(-200));
    assert.ok(bytes(some) <= RESULT_MAX_BYTES && bytes(none) <= RESULT_MAX_BYTES);
  });

  test("random results (seeded), every list and text up to several times its room: within the limit, valid, and still saying what became of the run", () => {
    const rng = new Rng(7);
    let cut = 0;
    for (let n = 0; n < 150; n++) {
      const text = (max: number): string => rng.pick(["x", '"', "\u0001", "ü", "\u{1F600}"]).repeat(rng.int(1, max));
      const list = <T>(max: number, item: (i: number) => T): T[] => Array.from({ length: rng.pick([0, 1, rng.int(1, max)]) }, (_, i) => item(i));
      const run = facts(list(60, () => ({ severity: "major" as const, file: text(300), message: text(900) })), { warnings: list(100, () => text(1500)) });
      const size = rng.pick([1, 4, 10]);
      const result: SdlcResult = {
        ...resultOf(run, "failed", text(6000 * size)), featureBranch: "sdlc/x",
        checks: list(51, () => text(300 * size)), evidence: list(400, (i) => `review:final_review:${"s".repeat(24)}:${i}`),
        worktrees: list(52, (i) => ({ name: `w${i}`, path: text(200 * size), branch: "b" })),
        slices: list(51, (i) => ({ id: `s${i}`, attempts: 1, finalModel: text(20), audited: false, implLines: 1, checks: [] })),
      };
      const out = sealed(run, result);
      assert.ok(bytes(out) <= RESULT_MAX_BYTES, `#${n}: ${bytes(out)}`);
      assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, out), []);
      assert.deepEqual([out.status, out.featureBranch], ["failed", "sdlc/x"]);
      if (out.message.includes("Left out, for the result's size")) cut++;
    }
    assert.ok(cut > 20 && cut < 130, `${cut} of 150 were cut`);
  });
});

test("the largest run there is: 50 parallel slices, each accepted at its fourth attempt, long checks and paths, a major left in each", () => {
  const cfg = defaultConfig();
  cfg.maxSlices = 50;
  Object.assign(cfg.slices, { maxImplLines: 10, maxFiles: 1 }); // two size warnings for each slice
  const id = (i: number): string => `s${i}`.padEnd(24, "x");
  const big = (i: number): Slice => slice(id(i), { files: [`src/${id(i)}.ts`, `src/${id(i)}-more.ts`], check: `node --test test/${id(i)}.test.ts # `.padEnd(200, "c"), covers: ["AC-1", "AC-2"] });
  const plan: TddPlan = { slices: Array.from({ length: 50 }, (_, i) => big(i)), suiteCheck: "npm test" };
  const { result, run } = runScripted({ input: baseInput(), cfg, design: designOf("standard"), plan }, { "branch:-:0": shell(1, "", "fatal: no space") }, (e) => {
    if (e.kind === "openWorktree") {
      // the simulated branch names are 25 bytes shorter than pew's: the path has them
      return ok({ path: `/home/user/.pi/workflows/projects/${"k".repeat(89)}/sessions/${"i".repeat(36)}/runs/${"r".repeat(36)}/worktrees/${e.worktree}`, branch: `pi-extensible-workflows/r1/${e.worktree}` });
    }
    if (e.kind !== "agent" || e.step !== "final_review") return undefined;
    const attempt = Number(e.label.split(":")[2]);
    return ok(attempt < 3
      ? { verdict: "fail", findings: [{ severity: "blocker", file: "src/a.ts", message: `not yet, ${attempt}` }] }
      : { verdict: "pass", findings: [{ ...major(`${e.label} `.padEnd(900, "long text ")), file: `packages/${"deep/".repeat(30)}a.ts` }] });
  });
  assert.equal(result.status, "failed", result.message);
  assert.deepEqual([result.slices.length, result.worktrees.length, result.checks.length], [50, 51, 51], "nothing else is left out");
  assert.ok(result.slices.every((s) => s.attempts === 4));
  assert.ok(result.evidence.length > 250 && result.evidence.length === run.evidence.length);
  assert.ok(bytes(result.warnings) > 7000, String(bytes(result.warnings)));
  assert.ok(bytes(result) <= RESULT_MAX_BYTES && bytes(result) > RESULT_MAX_BYTES - 1000, String(bytes(result)));
  assert.match(result.message, /\nOPEN: 50 major findings\. /);
  assert.ok(result.message.endsWith(`\n… and 40 more. The result's \`findings\` hold the first ${result.findings.length}, the run's evidence all.`), result.message.slice(-300));
  assert.ok(result.findings.length > 0 && result.findings.length < 30, String(result.findings.length));
  assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, result), []);
});

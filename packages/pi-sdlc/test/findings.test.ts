// The open findings of a run (majors.md §2.2 F2, §2.5; AC-2, AC-3, AC-13): what the accepted attempts' reviews left behind,
// in the result, in its message and in the report.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { FINDINGS_MAX_BYTES, findingsNote, listedFindings, minorFindings, openFindings } from "../src/core/findings.ts";
import { SCHEMAS } from "../src/core/schemas.ts";
import { initialFacts, RESULT_MAX_BYTES } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import { utf8Bytes } from "../src/core/text.ts";
import type { Finding, Review, RunFinding, TddPlan, Tier } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { schemaErrors } from "./support/schema-validate.ts";
import { baseInput, designOf, err, ok, runScripted, shell, slice } from "./support/sim.ts";
import type { Script } from "./support/sim.ts";

const major = (message: string, file = "src/alpha.ts"): Finding => ({ severity: "major", file, message });
const minor = (message: string, file = "src/alpha.ts"): Finding => ({ severity: "minor", file, message });
const blocker = (message: string, file = "src/alpha.ts"): Finding => ({ severity: "blocker", file, message });
const passing = (...findings: Finding[]): Review => ({ verdict: "pass", findings });

const outcome = (id: string, attempts = 1): RunFacts["slices"][number] => ({ id, commit: "c", implLines: 1, audited: false, attempts, finalModel: "m", checks: [] });
const evidence = (gate: string, id: string, attempt: number, ...reviews: Review[]): RunFacts["evidence"][number] => ({
  label: `review:${gate}:${id}:${attempt}`, content: JSON.stringify({ slice: id, attempt, gate, reviews: reviews.map((r, i) => ({ chunk: i + 1, ...r })) }),
});
const planOf = (...ids: string[]): TddPlan => ({ slices: ids.map((id) => slice(id)), suiteCheck: "npm test" });
const facts = (over: Partial<RunFacts>): RunFacts => ({ ...initialFacts(baseInput(), true), ...over });
const open = (id: string, from: string, f: Finding): RunFinding => ({ id, severity: f.severity as "major", state: "open", from, file: f.file, message: f.message, why: null });

describe("openFindings: the blockers and majors of the accepted attempts", () => {
  test("ids in the order of plan, gate and chunk; minors are counted only", () => {
    const run = facts({
      plan: planOf("alpha", "beta"),
      slices: [outcome("beta"), outcome("alpha", 2)], // accepted in another order than the plan's
      evidence: [
        { label: "design", content: "{}" },
        evidence("pre_review", "beta", 0, passing(major("b1", "src/beta.ts"))),
        evidence("final_review", "beta", 0, passing()),
        evidence("final_review", "alpha", 0, passing(major("of the attempt that failed"))),
        evidence("final_review", "alpha", 1, passing(minor("m"), major("a1")), passing(major("a2", "src/x.ts"), blocker("a3"))),
        evidence("audit", "alpha", 1, passing(minor("n"), major("a4"))),
      ],
    });
    assert.deepEqual(openFindings(run), [
      open("F1", "review:final_review:alpha:1", major("a1")),
      open("F2", "review:final_review:alpha:1", major("a2", "src/x.ts")),
      open("F3", "review:final_review:alpha:1", blocker("a3")),
      open("F4", "review:audit:alpha:1", major("a4")),
      open("F5", "review:pre_review:beta:0", major("b1", "src/beta.ts")),
    ]);
    assert.equal(minorFindings(run), 2);
  });

  test("a slice that was not accepted has none; a run without a plan has none", () => {
    const kept = [evidence("final_review", "alpha", 0, passing(major("a1")))];
    assert.deepEqual(openFindings(facts({ plan: planOf("alpha"), evidence: kept })), []);
    assert.deepEqual(openFindings(facts({ evidence: kept })), []);
  });

  test("an evidence whose label only begins like the slice's is another slice's", () => {
    const run = facts({ plan: planOf("a", "a-b"), slices: [outcome("a"), outcome("a-b")], evidence: [evidence("final_review", "a-b", 0, passing(major("x")))] });
    assert.deepEqual(openFindings(run).map((f) => f.from), ["review:final_review:a-b:0"]);
  });

  test("an evidence that is no review gives nothing and does not throw", () => {
    for (const content of ["", "{", "null", "[]", '{"reviews":1}', '{"reviews":[null,{"findings":1},{"findings":[null,{"severity":"huge","file":"f","message":"m"}]}]}']) {
      const run = facts({ plan: planOf("alpha"), slices: [outcome("alpha")], evidence: [{ label: "review:final_review:alpha:0", content }] });
      assert.deepEqual([openFindings(run), minorFindings(run)], [[], 0], content);
    }
  });
});

const many = (n: number, over: Partial<RunFinding> = {}): RunFinding[] =>
  Array.from({ length: n }, (_, i) => ({ id: `F${i + 1}`, severity: "major", state: "open", from: "review:final_review:alpha:0", file: "src/alpha.ts", message: `m${i + 1}`, why: null, ...over }));

describe("listedFindings: what the result holds", () => {
  test("at most 30, the first ones", () => {
    assert.deepEqual(listedFindings(many(30)), many(30));
    assert.deepEqual(listedFindings(many(31)), many(31).slice(0, 30));
  });

  test("a message is one line of at most 600 bytes, a file one of at most 200", () => {
    const [f] = listedFindings(many(1, { message: `one\ntwo ${"ü".repeat(600)}`, file: "p/".repeat(200) }));
    assert.ok(f.message.startsWith("one two üü") && f.message.endsWith("ü…"), f.message);
    assert.ok(utf8Bytes(f.message) <= 600 && utf8Bytes(f.message) > 590);
    assert.ok(utf8Bytes(f.file) <= 200 && f.file.endsWith("…"));
  });

  test("whatever the texts are, the list stays within its share of the result", () => {
    for (const c of ["x", '"', "\\", "\u0001", "ü", "\u{1F600}"]) {
      const listed = listedFindings(many(60, { message: c.repeat(2000), file: c.repeat(2000), from: `review:final_review:${"s".repeat(24)}:999` }));
      const bytes = utf8Bytes(JSON.stringify(listed));
      assert.ok(bytes <= FINDINGS_MAX_BYTES, `${JSON.stringify(c)}: ${bytes}`);
      assert.ok(listed.length >= 12, `${JSON.stringify(c)}: ${listed.length}`);
    }
  });
});

describe("findingsNote: what the message says", () => {
  const head = (l: readonly RunFinding[]): string => findingsNote(l)[0];
  test("nothing is open: no line", () => assert.deepEqual(findingsNote([]), []));

  test("one major", () => {
    assert.deepEqual(findingsNote([{ ...many(1)[0], file: "README.md", message: "The V10 bullet says the opposite." }]), [
      "OPEN: 1 major finding. Read it before you merge.",
      "- F1 major `README.md`: The V10 bullet says the opposite.",
    ]);
  });

  test("several, and blockers beside majors", () => {
    const [a, b, c] = many(3);
    assert.equal(head([a, b]), "OPEN: 2 major findings. Read them before you merge.");
    assert.equal(head([{ ...a, severity: "blocker" }]), "OPEN: 1 blocker finding. Read it before you merge.");
    assert.equal(head([{ ...a, severity: "blocker" }, b, c]), "OPEN: 1 blocker and 2 major findings. Read them before you merge.");
  });

  test("at most ten lines, then how many more there are", () => {
    assert.equal(findingsNote(many(10)).length, 11);
    const note = findingsNote(many(60));
    assert.equal(note.length, 12);
    assert.ok(note[10].startsWith("- F10 major "));
    assert.equal(note[11], "… and 50 more");
  });

  test("a line is one line of at most 200 characters, and what a model wrote is text in it", () => {
    const [, line] = findingsNote([{ ...many(1)[0], file: "a`b.ts", message: "# x\n**bold** [a](http://e.x) <b> `code`" }]);
    assert.equal(line, "- F1 major ``a`b.ts``: \\# x \\*\\*bold\\*\\* [a\\](http\\://e.x) \\<b> \\`code\\`");
    for (const c of ["x", "*", "`", "\\", "\n", "\u{1F600}"]) {
      const [, long] = findingsNote(many(1, { file: c.repeat(900), message: c.repeat(900) }));
      assert.ok(Array.from(long).length <= 200 && !/[\n\r]/.test(long), long);
    }
  });
});

const info = (tier: Tier, plan: TddPlan) => ({ input: baseInput(), cfg: defaultConfig(), design: designOf(tier), plan });
const ONE = planOf("alpha");
const answer = (...findings: Finding[]) => ok({ verdict: "pass", findings });

describe("a run tells its open findings (AC-2, AC-3)", () => {
  test("AC-2: a standard run whose accepted attempt has a major completes and tells it", () => {
    const { result } = runScripted(info("standard", ONE), { "final_review:alpha:0:1": answer(minor("a word"), major("The flag is not documented.", "README.md")) });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.findings, [open("F1", "review:final_review:alpha:0", major("The flag is not documented.", "README.md"))]);
    const [first, ...note] = result.message.split("\n");
    assert.match(first, /^Feature branch /);
    assert.deepEqual(note, ["OPEN: 1 major finding. Read it before you merge.", "- F1 major `README.md`: The flag is not documented."]);
    assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, result), []);
  });

  test("a run without one says nothing of findings", () => {
    const { result } = runScripted(info("standard", ONE), { "final_review:alpha:0:1": answer(minor("a word")) });
    assert.deepEqual(result.findings, []);
    assert.doesNotMatch(result.message, /OPEN|finding|\n/);
  });

  test("AC-3: a major of a failed attempt that the accepted one does not repeat is not open", () => {
    const failed: Script = { "final_review:alpha:0:1": ok({ verdict: "fail", findings: [blocker("b"), major("gone")] }) };
    assert.deepEqual(runScripted(info("standard", ONE), failed).result.findings, []);
    const { result } = runScripted(info("standard", ONE), { ...failed, "final_review:alpha:1:1": answer(major("new")) });
    assert.deepEqual(result.findings, [open("F1", "review:final_review:alpha:1", major("new"))]);
  });

  test("a run that ends early tells those of the slices it accepted, after its reason", () => {
    const TWO: TddPlan = { slices: [slice("alpha"), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" };
    const script: Script = { "final_review:alpha:0:1": answer(major("left open")) };
    const { result } = runScripted(info("standard", TWO), script, (e) => (e.kind === "agent" && e.label.includes(":beta:") ? err("AGENT_FAILED", "gone") : undefined));
    assert.equal(result.status, "human_stop");
    assert.deepEqual(result.slices.map((s) => s.id), ["alpha"]);
    assert.deepEqual(result.findings.map((f) => f.message), ["left open"]);
    assert.ok(result.message.endsWith("\nOPEN: 1 major finding. Read it before you merge.\n- F1 major `src/alpha.ts`: left open"), result.message);
  });

  test("a run that fails in finalize tells them too", () => {
    const { result } = runScripted(info("standard", ONE), { "final_review:alpha:0:1": answer(major("left open")), "branch:-:0": shell(1, "", "fatal: no") });
    assert.equal(result.status, "failed");
    assert.deepEqual(result.findings.map((f) => f.message), ["left open"]);
    assert.match(result.message, /\nOPEN: 1 major finding\./);
  });

  test("in waves: the plan's order, and of a slice that began again the accepted attempt", () => {
    const conflict = shell(1, `${"3e9e".repeat(10)}\0src/shared.ts\0\0`);
    const { result } = runScripted(info("standard", planOf("alpha", "beta")), {
      "final_review:alpha:0:1": answer(major("of alpha")), "final_review:beta:0:1": answer(major("of the first attempt")),
      "final_review:beta:1:1": answer(major("of the second")), "merge-tree:beta:0": conflict,
    });
    assert.equal(result.status, "completed", result.message);
    assert.deepEqual(result.slices.map((s) => [s.id, s.attempts]), [["alpha", 1], ["beta", 2]]);
    assert.deepEqual(result.findings.map((f) => [f.id, f.from, f.message]), [
      ["F1", "review:final_review:alpha:0", "of alpha"], ["F2", "review:final_review:beta:1", "of the second"],
    ]);
  });

  test("AC-13: 60 findings with long texts: a valid result below 96 KiB, and the message says how many more there are", () => {
    const sixty = Array.from({ length: 60 }, (_, i) => major(`${i} ${"long text ".repeat(300)}`, `src/${"deep/".repeat(30)}${i}.ts`));
    const { result } = runScripted(info("standard", ONE), { "final_review:alpha:0:1": answer(...sixty) });
    assert.equal(result.status, "completed");
    assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, result), []);
    assert.ok(utf8Bytes(JSON.stringify(result)) < RESULT_MAX_BYTES);
    assert.ok(result.findings.length >= 20 && result.findings.length <= 30, String(result.findings.length));
    assert.match(result.message, /\nOPEN: 60 major findings\. .*\n(- F\d+ major .*\n){10}… and 50 more$/);
  });
});

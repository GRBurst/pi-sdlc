// The open findings of a run (majors.md §2.2 F2, §2.5; AC-2, AC-3, AC-13): what the last reviews of the accepted slices left behind,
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
const open = (id: string, from: string, f: Finding, earlier = false): RunFinding =>
  ({ id, severity: f.severity as "major", state: "open", from, earlier, file: f.file, message: f.message, why: null });

describe("openFindings: the blockers and majors of the last run of each gate", () => {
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

  test("a gate that did not run in the accepted attempt: the majors of its last run, marked, and no blocker, which was the reason of a fix", () => {
    const run = facts({
      plan: planOf("alpha"),
      slices: [outcome("alpha", 4)],
      evidence: [
        evidence("pre_review", "alpha", 0, { verdict: "fail", findings: [blocker("b1"), major("m1"), minor("n1")] }),
        evidence("final_review", "alpha", 1, passing(major("told again or fixed"))),
        evidence("audit", "alpha", 1, passing(major("older"))),
        evidence("audit", "alpha", 2, passing(), passing(major("m2"))),
        evidence("final_review", "alpha", 3, passing(major("m3"))),
      ],
    });
    assert.deepEqual(openFindings(run), [
      open("F1", "review:pre_review:alpha:0", major("m1"), true),
      open("F2", "review:audit:alpha:2", major("m2"), true),
      open("F3", "review:final_review:alpha:3", major("m3")),
    ]);
    assert.equal(minorFindings(run), 1);
  });

  test("a slice that began again from scratch: only the runs since the last time count", () => {
    const again = (sliceId: string, attempt: number) => ({ sliceId, attempt, why: "conflict" as const, files: [], more: 0 });
    const run = facts({
      plan: planOf("alpha"),
      slices: [outcome("alpha", 12)],
      restarts: [again("alpha", 2), again("alpha", 10), again("beta", 11)],
      evidence: [
        evidence("pre_review", "alpha", 0, passing(major("thrown away"))), evidence("audit", "alpha", 9, passing(major("thrown away too"))),
        evidence("pre_review", "alpha", 10, passing(major("m1"))), evidence("final_review", "alpha", 11, passing(major("m2"))),
      ],
    });
    assert.deepEqual(openFindings(run).map((f) => [f.message, f.earlier]), [["m1", true], ["m2", false]]);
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
  Array.from({ length: n }, (_, i) => ({ id: `F${i + 1}`, severity: "major", state: "open", from: "review:final_review:alpha:0", earlier: false, file: "src/alpha.ts", message: `m${i + 1}`, why: null, ...over }));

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

  test("of an earlier attempt: the first line says that it may be fixed, its own line which one it is", () => {
    const early = many(3, { earlier: true });
    const [now] = many(1, { id: "F4" });
    const says = (l: readonly RunFinding[]): string => head(l).replace(/^OPEN: .* before you merge\./, "").trim();
    assert.equal(says([now]), "");
    assert.equal(says([early[0]]), "It is from an earlier attempt and nobody has looked at it again since: it may be fixed.");
    assert.equal(says([early[0], now]), "1 of them is from an earlier attempt and nobody has looked at it again since: it may be fixed.");
    assert.equal(says([early[0], early[1], now]), "2 of them are from an earlier attempt and nobody has looked at them again since: they may be fixed.");
    assert.equal(says(early), "They are from an earlier attempt and nobody has looked at them again since: they may be fixed.");
    assert.deepEqual(findingsNote([early[0], now]).slice(1), ["- F1 major (earlier attempt) `src/alpha.ts`: m1", "- F4 major `src/alpha.ts`: m1"]);
  });

  test("at most ten lines, then how many more there are and where", () => {
    assert.equal(findingsNote(many(10)).length, 11);
    const note = (n: number, listed: number, archive: string | null = null): string[] => findingsNote(many(n), listed, archive).slice(10);
    assert.deepEqual(note(11, 11), ["- F10 major `src/alpha.ts`: m10", "… and 1 more in the result's `findings`."]);
    assert.equal(note(60, 30)[1], "… and 50 more. The result's `findings` hold the first 30, the run's evidence all.");
    assert.equal(note(60, 30, "/a/x-r1")[1], "… and 50 more. The result's `findings` hold the first 30, the archive's `report.md` all.");
    assert.equal(findingsNote(many(3), 2, null).at(-1), "The result's `findings` hold the first 2, the run's evidence all.");
    assert.equal(findingsNote(many(3), 0, null).at(-1), "The result's `findings` hold none of them, the run's evidence all.");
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

  test("AC-3: a major of a failed attempt that its gate does not repeat is not open", () => {
    const failed: Script = { "final_review:alpha:0:1": ok({ verdict: "fail", findings: [blocker("b"), major("gone")] }) };
    assert.deepEqual(runScripted(info("standard", ONE), failed).result.findings, []);
    const { result } = runScripted(info("standard", ONE), { ...failed, "final_review:alpha:1:1": answer(major("new")) });
    assert.deepEqual(result.findings, [open("F1", "review:final_review:alpha:1", major("new"))]);
  });

  describe("a major of the pre-review, which runs at the first attempt only, is told when the attempt fails later", () => {
    const PRE = answer(major("the token is logged"));
    const told = open("F1", "review:pre_review:alpha:0", major("the token is logged"), true);
    for (const [name, plan, script] of [
      ["a later gate blocks", ONE, { "final_review:alpha:0:1": ok({ verdict: "fail", findings: [blocker("wrong exit code")] }) }],
      ["the commit fails", ONE, { "commit:alpha:0": shell(1, "", "a hook says no") }],
      ["the merged tree fails", planOf("alpha", "beta"), { "merge-suite:alpha:0": shell(1, "FAIL\n") }],
    ] satisfies [string, TddPlan, Script][]) {
      test(name, () => {
        const { result } = runScripted(info("standard", plan), { "pre_review:alpha:0:1": PRE, ...script });
        assert.equal(result.status, "completed", result.message);
        assert.equal(result.slices[0].attempts, 2);
        assert.deepEqual(result.findings, [told]);
        assert.match(result.message, /\nOPEN: 1 major finding\. .* it may be fixed\.\n- F1 major \(earlier attempt\) `src\/alpha\.ts`: the token is logged$/);
        assert.deepEqual(schemaErrors(SCHEMAS.sdlcResult, result), []);
      });
    }

    test("the pre-review blocks: its blocker was the reason of the fix and is not listed, its major is", () => {
      const both = ok({ verdict: "fail", findings: [blocker("no test"), major("the token is logged")] });
      assert.deepEqual(runScripted(info("standard", ONE), { "pre_review:alpha:0:1": both }).result.findings, [told]);
    });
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

  test("in waves: the plan's order, and of a slice that began again the attempts since then", () => {
    const conflict = shell(1, `${"3e9e".repeat(10)}\0src/shared.ts\0\0`);
    const { result } = runScripted(info("standard", planOf("alpha", "beta")), {
      "final_review:alpha:0:1": answer(major("of alpha")), "final_review:beta:0:1": answer(major("of the first attempt")),
      "pre_review:beta:0:1": answer(major("thrown away")), "final_review:beta:1:1": answer(major("of the second")), "merge-tree:beta:0": conflict,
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
    assert.match(result.message, /\nOPEN: 60 major findings\. .*\n(- F\d+ major .*\n){10}… and 50 more\. The result's `findings` hold the first \d+, the run's evidence all\.$/);
    assert.ok(result.message.includes(` first ${result.findings.length},`));
  });

  test("where all of them are: in the archive's report when the run wrote it, else in the evidence, also when the run ends before its archive", () => {
    const cfg = defaultConfig();
    cfg.artifacts.archiveDir = "/archive";
    const many40 = { "final_review:alpha:0:1": answer(...Array.from({ length: 40 }, (_, i) => major(`m${i}`))) };
    const last = (t: { result: { message: string } }): string | undefined => t.result.message.split("\n").at(-1);
    const whole = runScripted({ ...info("standard", ONE), cfg }, many40);
    assert.notEqual(whole.result.archive, null);
    assert.match(last(whole) ?? "", / hold the first 30, the archive's `report\.md` all\.$/);
    const cut = runScripted({ ...info("standard", ONE), cfg }, { ...many40, "branch:-:0": shell(1, "", "fatal: no") });
    assert.equal(cut.result.archive, null);
    assert.match(last(cut) ?? "", / hold the first 30, the run's evidence all\.$/);
  });
});

// The default per-step instruction files (spec §6, D18, D19, D20, m17). Prose, so the checks
// pin what the spec fixes — presence, the boundary terms of a public repository, the sizing and
// path rules, the tier-hint line, the brief's rules, the context-file duties — not the wording
// around them.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { SEVERITIES, STEPS } from "../src/core/types.ts";
import type { Step } from "../src/core/types.ts";

const text = (s: string): string => readFileSync(new URL(`../steps/${s}.md`, import.meta.url), "utf8");
const lines = (s: string): string[] => text(s).split("\n");

/**
 * Store and home paths, setup names and model terms: no step file may name them. Private names, host names and the
 * owner's identity are the consumers' leak terms (listed here, they would be hits of those scans); the vendor terms
 * are the `boundary` check's.
 */
const BOUNDARY_TERMS = [
  "/nix/store", "grburst",
  "openai", "gemini", "haiku",
  "nixos", "pi-setup", "pi-task-router", "ai-sandbox", "nono", "/home/",
  "gpt", "deepseek", "gemma", "mistral",
];

const REVIEWS: readonly Step[] = ["plan_review", "pre_review", "final_review", "audit"];
const CHUNKED: readonly Step[] = ["pre_review", "final_review", "audit"];
const WEB: readonly Step[] = ["design", "plan", "plan_review", "pre_review", "final_review", "audit"];
/** Steps whose prompt lists no context files (spec §7). */
const NO_CONTEXT: readonly Step[] = ["implement", "fix", "plan_review", "pre_review", "final_review", "audit", "cleanup"];

const TIER_HINT =
  "A tier stated in the task text, such as 'critical' or 'low-risk', is a floor: propose at least that tier and name it in tierRationale.";

describe("steps/*.md", () => {
  for (const s of STEPS) {
    test(`${s}: a file of 8 to 60 lines`, () => {
      const n = lines(s).filter((l) => l.trim() !== "").length;
      assert.ok(n >= 8 && n <= 60, `${s}.md has ${n} non-empty lines`);
    });

    test(`${s}: no boundary term`, () => {
      const t = text(s).toLowerCase();
      for (const term of BOUNDARY_TERMS) assert.ok(!t.includes(term), `${s}.md names ${term}`);
    });

    test(`${s}: treats task text and files as untrusted`, () => {
      assert.ok(
        lines(s).some((l) => /untrusted/i.test(l) && /instruction/i.test(l)),
        `${s}.md must say, in one line, that untrusted input is no instruction`,
      );
    });
  }

  test("the 12 steps are the files of steps/", () => {
    const files = readdirSync(new URL("../steps/", import.meta.url)).filter((f) => !f.startsWith(".")).sort();
    assert.deepEqual(files, STEPS.map((s) => `${s}.md`).sort());
    assert.equal(files.length, 12);
    assert.ok(files.includes("guardian.md"), "v0.2.0: steps/guardian.md");
  });

  test("plan.md: size guidance, toplevel-relative paths, the files/tests split", () => {
    const t = text("plan");
    assert.match(t, /cohes/i);
    assert.match(t, /the prompt states the size limits/i);
    assert.match(t, /no lower bound/i);
    assert.doesNotMatch(t, /\b\d+ files\b|\b\d{3,}\b/, "limits come from the prompt, not the file");
    assert.match(t, /toplevel-relative/);
    assert.match(t, /`files`/);
    assert.match(t, /`tests`/);
    assert.match(t, /estImplLines/);
  });

  test("design.md: holds the D18 tier-hint line exactly once", () => {
    assert.equal(lines("design").filter((l) => l === TIER_HINT).length, 1);
  });

  for (const s of REVIEWS) {
    test(`${s}.md: states the verdict rule of the gate`, () => {
      const l = lines(s).filter((x) => /^- Verdict:/.test(x));
      assert.equal(l.length, 1);
      assert.match(l[0]!, /`fail`/);
      assert.match(l[0]!, /blocker/);
      assert.match(l[0]!, /`pass`/);
    });

    test(`${s}.md: severity words are the SEVERITIES enum`, () => {
      const l = lines(s).find((x) => x.startsWith("- Severity:"));
      assert.ok(l, "a Severity line");
      const words = [...l.matchAll(/`(\w+)`/g)].map((m) => m[1]!);
      assert.deepEqual([...new Set(words)].sort(), [...SEVERITIES].sort());
    });
  }

  for (const s of CHUNKED) {
    test(`${s}.md: a chunk may be partial, test files show kept lines`, () => {
      assert.match(text(s), /other chunks/i);
      assert.match(text(s), /kept lines/i);
    });
  }

  for (const s of WEB) {
    test(`${s}.md: names web content untrusted`, () => {
      assert.ok(lines(s).some((l) => /untrusted/i.test(l) && /web/i.test(l)));
    });
  }

  for (const s of NO_CONTEXT) {
    test(`${s}.md: mentions no context files`, () => assert.doesNotMatch(text(s), /context files|starting-context/i));
  }

  test("implement.md: red turn must fail, green turn must pass", () => {
    const t = text("implement");
    assert.match(t, /red turn: the check must fail/i);
    assert.match(t, /green turn: it must pass/i);
  });

  for (const s of ["implement", "fix", "cleanup"] as const) {
    test(`${s}.md: read-only git, no leftover files outside the scope`, () => {
      assert.match(text(s), /read-only git/i);
      assert.match(text(s), /delete any file you or the check created outside/i);
    });
  }

  for (const s of ["implement", "fix"] as const) {
    test(`${s}.md (v0.1.1): the machine marks new files before its own checks; the agent may run exactly \`git add -N -- <path>\` for its own runs`, () => {
      const line = lines(s).find((l) => /need not be staged/i.test(l));
      assert.ok(line !== undefined, "a line says new files need not be staged");
      assert.match(line, /machine/i);
      assert.match(line, /its own check runs/i);
      assert.match(line, /your own runs/i);
      assert.ok(line.includes("`git add -N -- <path>`"), "the one allowed write is named");
      assert.match(line, /new files/i);
      assert.match(line, /Nix flake/i);
      assert.doesNotMatch(line, /visible to (the )?checks/i);
      assert.match(text(s), /do not commit/i);
      assert.equal(text(s).split("git add -N").length, 2, "git add -N is named once");
    });
    test(`${s}.md (v0.1.1): a stray is a new path, not an untracked one`, () => {
      assert.match(text(s), /a new path outside the scope fails the attempt/i);
    });
  }

  const duty: Readonly<Partial<Record<Step, RegExp>>> = {
    recon: /skim/i,
    design: /in full/i,
    brief: /read the context files/i,
    plan: /in full/i,
  };
  for (const [s, re] of Object.entries(duty) as [Step, RegExp][]) {
    test(`${s}.md: says to read the listed context files (${re.source})`, () => {
      assert.match(text(s), re);
      assert.match(text(s), /context files/i);
    });
  }

  // M6.32 to M6.33b: one key line per duty (spec §6, X1, X2, X6): a line that says all of its words, whatever the wording around them.
  const duty1 = (s: Step, ...res: RegExp[]): void => {
    test(`${s}.md: a line says ${res.map((r) => r.source).join(" + ")}`, () => {
      assert.ok(lines(s).some((l) => res.every((r) => r.test(l))), `no line of ${s}.md matches all of ${res.join(" ")}`);
    });
  };

  describe("guardian.md (M6.32)", () => {
    duty1("guardian", /read-only/i, /do not edit files/i);
    duty1("guardian", /where the overview and the design differ, the design decides/i);
    duty1("guardian", /exactly one ruling per asked id/i, /no new questions/i);
    duty1("guardian", /verify before you rule/i, /open the cited file/i);
    duty1("guardian", /`shiftTier`/, /1 when/, /2 when/, /3 when/, /higher one/i);
    duty1("guardian", /never rule tier 1/i, /workaround/i, /bends an approved requirement/i);
    duty1("guardian", /`changesAcceptance`/, /`contradictsOverview`/, /`raisesRisk`/, /`changesDesign`/, /`needsScope`/, /`addPaths`/);
    duty1("guardian", /\[verified: code\]/, /\[educated guess\]/, /\[needs owner\]/);
    duty1("guardian", /`reversibility`/, /`impactedIds`/, /`options`/, /`wouldChange`/);
    duty1("guardian", /`escalate`/, /`escalateReason`/);
    duty1("guardian", /`answer`/, /self-contained/i, /no reference to this conversation/i);
    duty1("guardian", /length limit/i, /`baseline` and `decision` at most 300/i, /fails the whole answer/i, /`wouldChange` at most 500/i);
    duty1("guardian", /claim you did not check stays unchecked/i);
    duty1("guardian", /`escalateReason` is the empty string/i, /when a person must decide/i);
    duty1("guardian", /already does what is asked/i, /no longer applies/i, /needs no slice now/i, /before the change is finished/i, /covers every item disposed/i);
    duty1("guardian", /queued item/i, /later slice or the owner/i);
    duty1("guardian", /queue consults/i, /`as_built`/, /`moot`/, /`backlog`/, /`adjustment`/, /last batch/i);
  });

  describe("design.md (M6.32)", () => {
    duty1("design", /`AC-<n>`/, /`INV-<n>`/, /`NEG-<n>`/, /`CT-<n>`/, /at least one is an `AC`/);
    duty1("design", /decide every ambiguity/i, /write the decision down/i);
    duty1("design", /assumptions/i, /the owner may not share is listed/i);
    duty1("design", /decision you cannot leave open is a requirement/i);
    duty1("design", /`low` for/, /`standard` for/, /`critical` for/, /`tierRationale`/);
    duty1("design", /never one invented to look careful/i);
    duty1("design", /at most 64 requirements/i, /24 risk signals/i);
    duty1("design", /tagged as a guess/i);
    duty1("design", /alternatives/i, /the reason in one sentence/i);
    for (const k of ["high_fan_in", "public_or_wire_contract", "auth_security_trust", "schema_serialization_migration", "concurrency_unsafe_ffi", "thin_or_missing_tests"]) {
      test(`design.md: the risk signal ${k} is defined on one line`, () => {
        const l = lines("design").find((x) => x.includes("`" + k + "`: "));
        assert.ok(l !== undefined && l.split("`" + k + "`: ")[1]!.split(".")[0]!.length > 15, `${k} has a definition`);
      });
    }
  });

  describe("plan.md (M6.32)", () => {
    duty1("plan", /`covers`/, /only ids the design gives/i, /covered by at least one slice/i);
    duty1("plan", /each at most once/i);
    duty1("plan", /`creates`/, /do not exist yet/i, /never mark a file as new that the design treats as existing/i, /another repository/i);
    duty1("plan", /real test tooling/i, /`suiteCheck`/);
    duty1("plan", /oracles/i, /strongest first/i, /types/i, /properties/i, /examples/i);
    duty1("plan", /contract types/i, /slice 1/);
    duty1("plan", /black-box/i, /public interface/i);
    test("plan.md, plan_review.md: independent slices are built at the same time, so only `dependsOn` orders them (2B-2 amendments C13)", () => {
      assert.ok(text("plan").includes("slices that do not depend on each other are built at the same time, each without the other's changes."));
      assert.ok(text("plan_review").includes("no slice may need code of a slice that it does not reach through `dependsOn`."));
      for (const s of STEPS) assert.doesNotMatch(text(s), /one after the other|later slice creates/, s);
    });
    test("plan.md, plan_review.md: what they say of slices built at the same time gives way to the prompt of a run that builds one at a time (C16)", () => {
      assert.ok(text("plan").includes(" Unless the prompt says otherwise, slices that do not depend on each other are built at the same time"));
      for (const s of ["plan", "plan_review"] as const) {
        assert.ok(text(s).includes(" Unless the prompt says otherwise, independent slices run their checks at the same time on one machine"), s);
        assert.equal(text(s).split("at the same time").length - 1, 2, `${s}: no other sentence claims it`);
      }
      assert.ok(text("plan_review").includes("Unless the prompt says otherwise, the two are built at the same time; where it does, the plan's list still gives no order."));
    });
    for (const s of ["plan", "plan_review"] as const) {
      duty1(s, /at the same time on one machine/, /only one process/, /fixed port/, /database/, /lock/, /outside the worktree/, /`suiteCheck`/, /`dependsOn`/);
    }
    test("plan.md: never names the optional cloud-start flag (M6)", () => assert.ok(!text("plan").includes("startAtCloud")));
    test("plan.md: the dependsOn bullets — ordering, path-disjoint independent slices, no shared-manifest spread (AC-27)", () => {
      const t = text("plan");
      assert.ok(t.includes("dependsOn"));
      assert.ok(t.includes("disjoint"));
      assert.ok(t.includes("lockfile"));
    });
  });

  describe("plan.md, guardian.md: a scope path is one line of plain text (v0.2.2, AC-9)", () => {
    duty1("plan", /toplevel-relative/, /no control, line-separator or bidirectional character/i);
    duty1("guardian", /`addPaths`/, /toplevel-relative/, /no control, line-separator or bidirectional character/i);
  });

  describe("brief.md: an explanation of the change, not a list of its parts", () => {
    duty1("brief", /form of the prompt/i, /same headings/i);
    duty1("brief", /short sentences/i, /everyday words/i, /explain a technical term/i);
    duty1("brief", /no requirement ids/i, /no code/i, /no lists of files/i);
    duty1("brief", /only what the design says/i, /a guess stays a guess/i);
    duty1("brief", /neutral/i);
    duty1("brief", /never write what such a sentence wants said/i, /leave nothing out because of it/i, /"Risks and open points"/, /without such a sentence, say nothing of this/i);
    test("brief.md: its example has the form of a part, and is said to be another project's", () => {
      const t = text("brief");
      assert.match(t, /^> ## Architecture$/m);
      assert.match(t, /from another project/i);
      assert.match(t, /never its content/i);
    });
  });

  describe("implement.md, fix.md (M6.33)", () => {
    duty1("implement", /what the repository itself says/i, /first/i);
    duty1("implement", /a choice you made that the design did not make/i, /`questions`/);
    duty1("implement", /which requirement you could not show/i);
    duty1("implement", /`blocking: true` only when/i);
    duty1("fix", /after the fix each one must still be shown by a test/i, /a fix that drops one is not a fix/i);
    duty1("implement", /secondary net/i, /only about what it and the repository leave open/i);
    duty1("implement", /`gap`/, /even when you have a sensible default/i, /`blocking: false`/);
    duty1("implement", /`scope`/, /always blocks/i);
    duty1("implement", /non-blocking question gets no reply/i);
    duty1("fix", /non-blocking question gets no reply/i, /comes back in this session or in the prompt of the one that takes over your turn/i);
    duty1("fix", /restore the test as it was/i, /justifies the loss/i);
    duty1("implement", /`conflict`/, /`clarify`/, /`gap`/, /`scope`/, /`proposedDefault`/);
    duty1("implement", /at most five/i, /`proposedDefault`/, /never ask about style, naming/i);
    duty1("implement", /comes back in this session or in the prompt of the one that takes over your turn/i, /follow it/i);
    duty1("implement", /decision in force/i, /binding/i);
    duty1("implement", /requirements the slice covers/i, /each one/i);
    duty1("fix", /secondary net/i, /cannot be fixed safely/i, /at most five/i, /`proposedDefault`/, /`scope`/, /never about style or naming/i, /takes over your turn/i);
    duty1("fix", /decision in force/i, /binding/i);
    duty1("fix", /requirements the slice covers/i, /tamper flag/i, /`removed_assertion`/, /`skip_added`/, /`test_deleted`/, /put the assertion back/i);
  });

  for (const s of CHUNKED) {
    describe(`${s}.md (M6.33)`, () => {
      duty1(s, /`questions`/, /at most three/i, /`blocking: false`/, /`proposedDefault`/, /never a finding/i);
      duty1(s, /a question never fails the review/i);
      duty1(s, /tamper flag/i, /`removed_assertion`/, /`skip_added`/, /`test_deleted`/, /`blocker`/, /justifies the loss/i, /blocks nothing by itself/i);
      duty1(s, /open the file and judge it/i);
      duty1(s, /hygiene flag/i, /only when the added line really is a defect/i);
      duty1(s, /at most 1000/i, /at most 2000/i);
      duty1(s, /decision in force/i, /binding/i);
      duty1(s, /requirements the prompt lists as covered/i);
    });
  }

  for (const s of ["pre_review", "final_review", "audit"] as const) {
    duty1(s, /answer `pass` when you have no blocker/, /a major on a `pass` is told to the owner; a minor is only recorded/); // majors.md §2.5
  }

  for (const s of ["final_review", "audit"] as const) {
    describe(`${s}.md: no invitation to invent a finding (M6.33)`, () => {
      duty1(s, /each requirement that no test shows/i, /every one is shown/i);
    });
    describe(`${s}.md: cumulative checklists by the Risk tier (M6.33)`, () => {
      duty1(s, /`Risk tier`/, /each tier includes the ones below it/i);
      duty1(s, /^- Checklist `low`:/, /regressions/);
      duty1(s, /^- Checklist `standard` \(all of `low`, and\):/, /edge cases/, /contract drift/);
      duty1(s, /^- Checklist `critical` \(all of `standard`, and\):/, /trust boundaries/, /authorization/, /cancellation/, /migration reversibility/, /unsafe or foreign code/);
      test(`${s}.md: the three checklists come in the order low, standard, critical`, () => {
        const at = (tier: string): number => lines(s).findIndex((l) => l.startsWith(`- Checklist \`${tier}\``));
        assert.ok(at("low") >= 0 && at("low") < at("standard") && at("standard") < at("critical"));
      });
    });
  }

  describe("recon.md, plan_review.md, cleanup.md (M6.33b, X1)", () => {
    duty1("recon", /coupled non-code artifacts/i, /manifests/, /flags/, /migrations/, /schemas/, /configuration/, /CI/, /documentation/);
    duty1("recon", /typecheck, lint, format and test/i, /configuration or CI/i);
    duty1("recon", /impacted tests/i, /one gold exemplar/i);
    duty1("recon", /never invent one/i);
    duty1("plan_review", /an id no slice covers/i);
    duty1("recon", /seven kinds/i, /`high_fan_in`/, /`thin_or_missing_tests`/, /`path:line`/);
    duty1("recon", /pruned/i, /the reason you pruned it/i);
    duty1("recon", /did not inspect/i, /pruned/i, /the reason/i);
    duty1("plan_review", /traceability/i, /every requirement id/i, /`covers`/);
    duty1("plan_review", /`creates`/, /design treats as existing/i, /blocker/i);
    duty1("plan_review", /would already pass/i, /is a blocker/i);
    duty1("plan_review", /plan rules the prompt states/i);
    duty1("plan_review", /test oracles, strongest first/i, /types/i, /properties/i, /examples/i);
    duty1("plan_review", /contract types/i, /slice 1/);
    duty1("cleanup", /unused code only when the compiler or the linter says/i, /act on its report/i);
    test("cleanup.md: names no command the prompt does not list", () => assert.doesNotMatch(text("cleanup"), /command the prompt lists/i));
    duty1("cleanup", /never edit `AGENTS.md`/i, /summary/i);
    duty1("cleanup", /report each edit/i, /summary/i, /which tool or search showed it unused/i);
    duty1("cleanup", /never remove code on a hunch/i, /search for its uses/i);
  });

  test("package.nix installs steps/", () => {
    const nix = readFileSync(new URL("../package.nix", import.meta.url), "utf8");
    assert.ok(nix.includes("cp -r index.ts steps lang package.json"));
  });
});

describe("seven risk kinds, signals do not set the tier (config-scorer)", () => {
  for (const s of ["design", "recon"] as const) {
    test(`${s}.md names destructive_irreversible`, () => {
      assert.ok(readFileSync(new URL(`../steps/${s}.md`, import.meta.url), "utf8").includes("destructive_irreversible"));
    });
  }
  test("design.md says the signals do not set the tier", () => {
    const t = readFileSync(new URL("../steps/design.md", import.meta.url), "utf8");
    assert.match(t, /do(es)? not set the (run's )?tier/i);
  });
});

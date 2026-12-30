// What a change of the configuration between a stop and the resume does to a run (the README's table in "Changing settings of a stopped
// run"). Every key of the configuration is changed, at several stops of two runs that between them ask for nearly every
// step. A resumed run may ask its owner, and has changed nothing by then; if it goes on, it ends as one of the two runs ends that nobody
// stopped (all of it under the old configuration, or all of it under the new one), and every recorded answer was given for what the run
// would show now.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/core/config.ts";
import type { SdlcConfig } from "../src/core/config.ts";
import { TIERS } from "../src/core/types.ts";
import type { Effect, ReviewGate, TddPlan } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { pewDisk } from "./support/fake-pew.ts";
import type { PewDisk } from "./support/fake-pew.ts";
import { askedIds, designOf, fileDiff, keyOf, ok, queueRulingAnswer, s1Ruling, shell, slice, staged } from "./support/sim.ts";
import type { Policy } from "./support/sim.ts";
import { Killed, copyOf, keptOn, makeWorld } from "./support/slice-world.ts";
import type { World, WorldOptions } from "./support/slice-world.ts";

type Change = (c: SdlcConfig) => void;
/** `stands`: every recorded step stands and the run goes on. `steps`: the run asks its owner once it has passed a step that the
 * setting decides. `told`: the steps whose answer is kept although the setting changes their prompt: advice to a worker, how much of the
 * decided questions is repeated, whether questions may be asked. */
interface Setting {
  readonly after: "stands" | "steps";
  readonly told?: RegExp;
  readonly changes: Readonly<Record<string, Change>>;
}

const hybrid = (f: (h: SdlcConfig["workflows"]["hybrid"]) => void): Change => (c) => f(c.workflows.hybrid);
const guardian = (over: Partial<SdlcConfig["workflows"]["hybrid"]["guardian"]>): Change => hybrid((h) => void Object.assign(h.guardian, over));
const gates = (f: (g: ReviewGate) => void): Change => hybrid((h) => TIERS.forEach((t) => h.reviews[t].forEach(f)));
const scoring = (f: (s: SdlcConfig["workflows"]["hybrid"]["scoring"]) => void): Change => hybrid((h) => f(h.scoring));
const slices = (over: Partial<SdlcConfig["slices"]>): Change => (c) => void Object.assign(c.slices, over);
const review = (over: Partial<SdlcConfig["review"]>): Change => (c) => void Object.assign(c.review, over);

const SETTINGS: Readonly<Record<string, Setting>> = {
  "aliases": { after: "stands", changes: { "another model": (c) => Object.keys(c.aliases).forEach((a) => (c.aliases[a] = "cloud/other:low")) } },
  "localProviders": { after: "steps", changes: { "all are local": (c) => void (c.localProviders = ["local", "cloud"]) } },
  "workflows.hybrid.models": { after: "stands", changes: { "one model for all roles": hybrid((h) => { const { cleanup, brief } = h.models; Object.keys(h.models).forEach((r) => (h.models[r] = r === "cleanup" ? brief : cleanup)); }) } },
  "workflows.hybrid.ladder": { after: "steps", changes: { "one rung": hybrid((h) => TIERS.forEach((t) => (h.ladder[t] = h.ladder[t].slice(0, 1)))) } },
  "workflows.hybrid.reviews": { after: "steps", changes: {
    "another name": gates((g) => void (g.name = `my_${g.name}`)),
    "another role": gates((g) => void (g.role = "audit")),
    "every attempt": gates((g) => void (g.when = "every_attempt")),
    "always sampled": gates((g) => void (g.sample = 1)),
    "one gate less": hybrid((h) => TIERS.forEach((t) => void h.reviews[t].shift())),
  } },
  "workflows.hybrid.localRetryCap": { after: "steps", changes: { "1": hybrid((h) => void (h.localRetryCap = 1)), "4": hybrid((h) => void (h.localRetryCap = 4)) } },
  "workflows.hybrid.planReviewRounds": { after: "steps", changes: { "1": hybrid((h) => void (h.planReviewRounds = 1)), "4": hybrid((h) => void (h.planReviewRounds = 4)) } },
  "workflows.hybrid.askRaiseToCritical": { after: "steps", changes: { "off": hybrid((h) => void (h.askRaiseToCritical = false)) } },
  "workflows.hybrid.startAtCloud": { after: "steps", told: /^plan:/, changes: { "off": hybrid((h) => void (h.startAtCloud = false)) } },
  "workflows.hybrid.finalizeCleanup": { after: "steps", changes: { "off": hybrid((h) => void (h.finalizeCleanup = false)) } },
  "workflows.hybrid.concurrency": { after: "steps", told: /^plan:/, changes: {
    "one lane each": hybrid((h) => void Object.assign(h.concurrency, { local: 1, cloud: 1 })), "more": hybrid((h) => void Object.assign(h.concurrency, { local: 2, cloud: 4 })),
  } },
  "workflows.hybrid.scoring": { after: "steps", changes: {
    "heavier weights": scoring((s) => Object.values(s.weights).forEach((w) => Object.assign(w, { level1: 3 - w.level1, level2: 6 }))),
    "lower thresholds": scoring((s) => void (s.thresholds = { standard: 1, critical: 6 })),
    "another veto": scoring((s) => void (s.veto = ["public_or_wire_contract"])),
    "thin tests count nothing": scoring((s) => void (s.thinTestsCap = 0)),
    "less fan-in": scoring((s) => void (s.fanIn = { level1: 1, level2: 2 })),
    "code is text": scoring((s) => void (s.docExtensions = [".ts"])),
    "another command": scoring((s) => void (s.commands = [{ name: "mine", cmd: "false" }])),
    "no command": scoring((s) => void delete s.commands),
  } },
  "workflows.hybrid.guardian.enable": { after: "steps", told: /^(implement|pre_review|final_review):/, changes: { "off": guardian({ enable: false }) } },
  "workflows.hybrid.guardian.humanAt": { after: "steps", changes: { "S1 to the owner": guardian({ humanAt: { shift1: "low", shift2: "critical" } }), "S2 to the owner": guardian({ humanAt: { shift1: "never", shift2: "low" } }) } },
  "workflows.hybrid.guardian.rotateAfterSends": { after: "steps", changes: { "1": guardian({ rotateAfterSends: 1 }), "2": guardian({ rotateAfterSends: 2 }) } },
  "workflows.hybrid.guardian.rotateAtTokens": { after: "steps", changes: { "10000": guardian({ rotateAtTokens: 10000 }), "never": guardian({ rotateAtTokens: null }) } },
  "workflows.hybrid.guardian.seedLedgerBytes": { after: "stands", told: /^guardian:/, changes: { "1024": guardian({ seedLedgerBytes: 1024 }) } },
  "workflows.hybrid.guardian.inForceBytes": { after: "stands", told: /^(implement|pre_review|final_review):/, changes: { "0": guardian({ inForceBytes: 0 }) } },
  "workflows.hybrid.guardian.maxRoundsPerTurn": { after: "steps", changes: { "1": guardian({ maxRoundsPerTurn: 1 }) } },
  "workflows.hybrid.guardian.maxConsults": { after: "steps", changes: { "1": guardian({ maxConsults: 1 }) } },
  "workflows.hybrid.guardian.maxAddedPaths": { after: "steps", changes: { "0": guardian({ maxAddedPaths: 0 }) } },
  "workflows.hybrid.guardian.queueMax": { after: "steps", changes: { "2": guardian({ queueMax: 2 }) } },
  "workflows.hybrid.guardian.adjustment": { after: "steps", told: /^guardian:/, changes: { "off": guardian({ adjustment: false }) } },
  "maxSlices": { after: "steps", told: /^plan:/, changes: { "1": (c) => void (c.maxSlices = 1), "9": (c) => void (c.maxSlices = 9) } },
  "localHealthUrl": { after: "stands", changes: { "one": (c) => void (c.localHealthUrl = "http://localhost:1/health") } },
  "gitDotDirs": { after: "stands", changes: { "one": (c) => void (c.gitDotDirs = ["/x"]) } },
  "featureBranchPrefix": { after: "steps", changes: { "another": (c) => void (c.featureBranchPrefix = "feature/") } },
  "artifacts.commit": { after: "steps", changes: { "off": (c) => void (c.artifacts.commit = false) } },
  "artifacts.dir": { after: "steps", changes: { "another": (c) => void (c.artifacts.dir = "docs/other") } },
  "artifacts.archiveDir": { after: "stands", changes: { "another": (c) => void (c.artifacts.archiveDir += "-other"), "none": (c) => void (c.artifacts.archiveDir = null) } },
  "slices.maxFiles": { after: "steps", changes: { "1": slices({ maxFiles: 1 }), "2": slices({ maxFiles: 2 }), "4": slices({ maxFiles: 4 }), "9": slices({ maxFiles: 9 }) } },
  "slices.maxImplLines": { after: "steps", changes: { "30": slices({ maxImplLines: 30 }), "42": slices({ maxImplLines: 42 }), "500": slices({ maxImplLines: 500 }) } },
  "slices.mechanicalFactor": { after: "steps", changes: { "1": slices({ mechanicalFactor: 1 }) } },
  "slices.onExceed": { after: "steps", changes: { "reject": slices({ onExceed: "reject" }) } },
  "slices.maxParallel": { after: "steps", told: /^plan:/, changes: { "1": slices({ maxParallel: 1 }), "2": slices({ maxParallel: 2 }) } },
  "review.chunkLines": { after: "steps", changes: { "120": review({ chunkLines: 120 }), "150": review({ chunkLines: 150 }) } },
  "review.testPathMarkers": { after: "steps", changes: { "another": review({ testPathMarkers: ["more"] }) } },
  "review.testKeep": { after: "steps", changes: { "all": review({ testKeep: ["const"] }) } },
  "review.hygieneMarkers": { after: "steps", changes: { "another": review({ hygieneMarkers: ["line7 "] }) } },
  "review.skipMarkers": { after: "steps", changes: { "fewer": review({ skipMarkers: ["xit("] }) } },
  "review.tamper": { after: "steps", changes: { "fail": review({ tamper: "fail" }) } },
  "languages.max": { after: "stands", changes: { "0": (c) => void (c.languages.max = 0) } },
  "languages.guides": { after: "stands", changes: { "none": (c) => void (c.languages.guides = []) } },
  "budget": { after: "stands", changes: { "more": (c) => void (c.budget = { implementTurns: 99, guardianTurns: 99 }) } },
  "steps": { after: "stands", changes: { "others": (c) => Object.values(c.steps).forEach((s) => Object.assign(s, { instructions: "/other.md", skills: ["x"], contextFiles: [] })) } },
  "childExtensions": { after: "stands", changes: { "none": (c) => void (c.childExtensions = { base: [], research: [] }) } },
  "providerRequirements": { after: "stands", changes: { "one": (c) => void (c.providerRequirements = { cloud: c.childExtensions.base[0] }) } },
  "timeouts": { after: "stands", changes: { "longer": (c) => Object.keys(c.timeouts).forEach((k) => (c.timeouts[k as "agentMs"] *= 2)), "shorter": (c) => Object.keys(c.timeouts).forEach((k) => (c.timeouts[k as "agentMs"] /= 2)) } },
};

/** The settings after whose change a run asked its owner. */
const questioned = new Set<string>();

// ---- the two runs ----

const asks = (id: string, blocking: boolean) => ({ id, blocking, kind: "gap", question: `What about ${id}?`, evidence: "", proposedDefault: "as it is" });
const asking = (...questions: ReturnType<typeof asks>[]) => ok({ claimedPassed: false, summary: "asking", questions });
const TIMED_OUT = { ok: false, code: "AGENT_TIMEOUT", message: "timed out" } as const;
const WITNESSES = JSON.stringify({ version: 1, witnesses: [{ kind: "public_or_wire_contract", level: 1, path: "src/alpha.ts", rule: "command", detail: "exported" }] });

/** An answer after which a proposal is longer than what its checkpoint repeats of it. */
const LONG = { answer: Array.from({ length: 150 }, (_, i) => `Point ${String(i)} of the answer.`).join("\n") };
const adding = (path: string) => ({ flags: { ...s1Ruling("q").flags, needsScope: true }, addPaths: [{ path, role: "file" as const }] });
/** A change of a test that was there before. */
const OLD_TEST = ["diff --git a/test/alpha.test.ts b/test/alpha.test.ts", "index 0000000..1111111 100644", "--- a/test/alpha.test.ts", "+++ b/test/alpha.test.ts",
  "@@ -1,1 +1,2 @@", " const line1 = 1;", "+it.skip(line1);", ""].join("\n");
/** The first plan is rejected. Alpha asks twice, is given a path by the owner and one by the guardian, queues three questions and is
 * reviewed in three chunks. Beta is accepted at its last attempt. The queue leads to a proposal and to an adjustment slice. */
const eventful: Policy = (e, key, nth) => {
  if (e.kind === "checkpoint" && e.name === "sdlc-adjust") return ok({ approved: true, viewWarning: null });
  if (key === "score-command:-:0") return shell(0, WITNESSES);
  if (key.startsWith("diff:alpha:")) return shell(0, staged(fileDiff("src/alpha.ts", 250) + fileDiff("src/more.ts", 20) + OLD_TEST));
  if (e.kind !== "agent") return undefined;
  if (e.step === "design") return ok(designOf("low"));
  if (key === "plan:-:adj") return ok({ slices: [slice("gamma", { estImplLines: 45 })], suiteCheck: null });
  if (key === "plan_review:-:0") return ok({ verdict: "fail", findings: [] });
  if (/^implement:beta:[0-3]$/.test(key)) return TIMED_OUT;
  if (key === "implement:alpha:0" && nth < 2) return asking(asks(`b${String(nth)}`, true));
  if (key === "implement:alpha:0" && nth === 3) return asking(asks("n1", false), asks("n2", false), asks("n3", false));
  if (e.schema === "queueRuling") return queueRulingAnswer(e.prompt, () => "adjustment", (id) => (id === "q4" ? { ...LONG, shiftTier: 3, ...adding("src/later.ts") } : {}), 20000);
  if (e.schema !== "ruling") return undefined;
  return { ok: true, value: { rulings: askedIds(e.prompt).map((id) => s1Ruling(id, { ...LONG, shiftTier: id === "q1" ? 3 : 2, ...adding(`src/${id}.ts`) })) }, contextTokens: 20000 };
};
const critical: Policy = (e) => (e.kind === "agent" && e.step === "design" ? ok(designOf("critical")) : undefined);

interface Scenario {
  readonly plan: TddPlan;
  readonly policy: Policy;
  readonly cfg: Change;
  /** The effects right after which pi is killed: `<key> #<how many of that key came before>`. */
  readonly stops: readonly string[];
}
const SCENARIOS: Readonly<Record<string, Scenario>> = {
  "a chain of two slices": {
    plan: { slices: [slice("alpha", { files: ["src/alpha.ts", "src/more.ts"] }), slice("beta", { dependsOn: ["alpha"] })], suiteCheck: "npm test" },
    policy: eventful, cfg: () => undefined,
    stops: [
      "checkpoint sdlc-approve-design", "plan_review:-:1", "guardian:-:1", "checkpoint sdlc-shift-q1", "implement:alpha:0 #3", "pre_review:alpha:0:2", "implement:beta:4",
      "guardian:-:1 #2", "write launch #5", "checkpoint sdlc-adjust", "plan_review:-:adj", "usage",
    ],
  },
  "a wave of three": {
    plan: { slices: [slice("alpha"), slice("beta"), slice("gamma", { startAtCloud: true, mechanical: true, files: ["src/gamma.ts", ...Array.from({ length: 8 }, (_, i) => `src/gamma${String(i)}.ts`)] })], suiteCheck: "npm test" },
    policy: critical, cfg: (c) => {
      c.workflows.hybrid.startAtCloud = true;
      c.slices.maxImplLines = 39; // each slice is a line over
    },
    stops: ["plan_review:-:0", "implement:beta:0", "final_review:alpha:0:1", "merge-check:beta:0", "write archive"],
  },
};

/** The configuration of a scenario. */
function configOf({ cfg: prepare }: Scenario, archiveDir: string): SdlcConfig {
  const cfg = defaultConfig();
  cfg.review.chunkLines = 100;
  cfg.artifacts = { commit: true, dir: "docs/sdlc", archiveDir };
  cfg.workflows.hybrid.scoring.commands = [{ name: "mine", cmd: "true" }];
  prepare(cfg);
  return cfg;
}

const leaves = (x: unknown, at: string[] = []): string[][] =>
  typeof x === "object" && x !== null && !Array.isArray(x) && Object.keys(x).length > 0 ? Object.entries(x).flatMap(([k, v]) => leaves(v, [...at, k])) : [at];
const valueAt = (c: SdlcConfig, path: readonly string[]): string => JSON.stringify(path.reduce<unknown>((x, k) => (x as Record<string, unknown> | undefined)?.[k], c));

test("every key of the configuration is changed by its entry", () => {
  const missed = [...leaves(defaultConfig()), ["workflows", "hybrid", "scoring", "commands"], ["slices", "maxParallel"]].filter((path) => {
    const name = path.join(".");
    if (name === "version") return false; // the build's own
    const entry = Object.keys(SETTINGS).find((k) => name === k || name.startsWith(`${k}.`));
    return entry === undefined || !Object.values(SETTINGS[entry].changes).some((change) => Object.values(SCENARIOS).some((s) => {
      const cfg = configOf(s, "/archive");
      change(cfg);
      return valueAt(cfg, path) !== valueAt(configOf(s, "/archive"), path);
    }));
  });
  assert.deepEqual(missed.map((path) => path.join(".")), []);
});

// ---- the comparison ----

/** What an answer was given for, as far as the effect tells. What the run only reports (evidence, the archive, the committed files) is
 * written anew from the answers. */
function shown(e: Effect): string {
  switch (e.kind) {
    case "agent": return e.prompt.replace(/^Size guidance: .*$/m, ""); // the limits; what the plan has over them stands apart in it
    case "writeFiles": return e.target !== "launch" ? "" : JSON.stringify("tier.json" in e.files ? (JSON.parse(e.files["tier.json"]) as { tier: string }).tier : e.files);
    default: return "";
  }
}
/** Each of `effects` by its name and how many of that name came before it: the branches of a wave have names of their own. */
function byName(effects: readonly Effect[]): Map<string, Effect> {
  const seen = new Map<string, number>();
  return new Map(effects.map((e) => {
    const nth = seen.get(keyOf(e)) ?? 0;
    seen.set(keyOf(e), nth + 1);
    return [`${keyOf(e)} #${String(nth)}`, e];
  }));
}

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  const { plan, policy, stops } = scenario;
  describe(`${name}: each setting changed at each of ${String(stops.length)} stops`, () => {
    let tmp = "";
    const cuts: { readonly at: string; readonly disk: PewDisk; readonly w: World }[] = [];
    let whole = "";
    const cfgOf = (change?: Change): SdlcConfig => {
      const cfg = configOf(scenario, join(tmp, "archive"));
      change?.(cfg);
      return cfg;
    };
    const worldOf = (cfg: SdlcConfig, disk: PewDisk, o: Pick<WorldOptions, "killRecorded" | "owner"> = {}): World => makeWorld({ tmp, plan, policy, cfg, pew: { disk, name: "p" }, ...o });

    before(async () => {
      tmp = await mkdtemp(join(tmpdir(), "sdlc-config-"));
      const first = await worldOf(cfgOf(), pewDisk()).run();
      assert.equal(first.status, "completed", first.message);
      whole = JSON.stringify(first);
      for (const at of stops) {
        const [key, nth = "0"] = at.split(" #");
        const disk = pewDisk();
        let n = 0;
        const w = worldOf(cfgOf(), disk, { killRecorded: (e) => keyOf(e) === key && String(n++) === nth });
        await assert.rejects(w.run(), Killed, at);
        cuts.push({ at, disk, w });
      }
    });
    after(() => rm(tmp, { recursive: true, force: true }));

    for (const [key, { after: then, told, changes }] of Object.entries(SETTINGS)) {
      for (const [what, change] of Object.entries(changes)) {
        test(`${key}: ${what}`, async () => {
          const cfg = cfgOf(change);
          const parsed = parseConfig(cfg);
          assert.ok(parsed.ok, JSON.stringify(parsed));
          const other = JSON.stringify(await worldOf(cfg, pewDisk()).run());
          for (const { at, disk, w: first } of cuts) {
            const mine = copyOf(disk);
            const w = worldOf(cfg, mine, { owner: "keep" });
            const r = await w.run().catch((err: unknown) => (w.questions.length > 0 ? null : Promise.reject(err)));
            if (r === null) {
              assert.equal(then, "steps", `after ${at}: ${w.questions[0]}`);
              assert.equal(keptOn(mine), keptOn(disk), `after ${at} the run had changed something when it asked`);
              questioned.add(key);
              continue;
            }
            assert.ok([whole, other].includes(JSON.stringify(r)), `after ${at} the run ends as neither of the two: ${JSON.stringify(r)}`);
            const [before, now] = [byName(first.interpreted.map((x) => x.effect)), byName(w.asked.map((x) => x.effect))];
            const live = new Set(w.asked.filter((x) => !x.replayed).map((x) => x.effect));
            for (const [step, e] of now) {
              if (live.has(e) || shown(e) === "" || told?.test(step) === true) continue;
              assert.equal(shown(before.get(step) ?? assert.fail(step)), shown(e), `after ${at} the answer to ${step} is the one to another question`);
            }
            const dropped = first.asked.length - [...now.values()].filter((e) => !live.has(e)).length;
            assert.ok(dropped <= (key === "artifacts.archiveDir" ? 1 : 0), `after ${at} ${String(dropped)} recorded steps were passed over`);
          }
        });
      }
    }
  });
}

const README = join(import.meta.dirname, "..", "..", "..", "README.md"); // not beside the package in its own nix build
test("the README's table names every setting, and calls free those after whose change nobody is asked", { skip: !existsSync(README) }, () => {
  const table = readFileSync(README, "utf8").split("### Changing settings of a stopped run")[1].split("\n## ")[0].matchAll(/^\| (`.*?) \| (.*) \|$/gm);
  const rows = [...table].flatMap(([, names, then]) => [...names.matchAll(/`([^`]+)`/g)].map(([, name]) => `${name}: ${then.startsWith("Free.") ? "stands" : "steps"}`));
  assert.deepEqual(rows.sort(), Object.entries(SETTINGS).map(([k, s]) => `${k.replace("workflows.hybrid.", "")}: ${s.after}`).sort());
});

test("the settings that are said to decide steps do", () => {
  assert.deepEqual([...questioned].sort(), Object.keys(SETTINGS).filter((k) => SETTINGS[k].after === "steps").sort());
});

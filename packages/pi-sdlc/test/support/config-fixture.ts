// The default config fixture shared by every core test: the shape of Home Manager's default
// rendering of `<agentDir>/pi-sdlc/config.json` (spec §14.1, §4) with the fixture slots and
// neutral names. pi-sdlc ships no model id; selectors and paths are neutral too. The module-level
// tables are frozen: tests mutate only their own `defaultConfig()`.
import type { SdlcConfig, StepConfig } from "../../src/core/config.ts";
import { STEPS, TIERS } from "../../src/core/types.ts";
import type { ReviewGate, Step, TierMap } from "../../src/core/types.ts";

export const FIXTURE_SLOTS = Object.freeze({
  F: "local/fast",
  D: "local/deep",
  M: "cloud/mid",
  T: "cloud/top",
} as const);

type Cells = readonly [low: string, standard: string, critical: string];
const cells = (low: string, standard: string, critical: string): Cells =>
  Object.freeze([low, standard, critical] as const);

/** Spec §4's routing matrix: role → `<slot>:<thinking>` per tier. */
export const DEFAULT_CELLS: Readonly<Record<string, Cells>> = Object.freeze({
  recon: cells("F:high", "F:high", "F:high"),
  design: cells("T:high", "T:high", "T:high"),
  brief: cells("M:medium", "M:medium", "M:medium"),
  plan: cells("M:medium", "M:medium", "M:high"),
  planReview: cells("M:medium", "M:medium", "M:high"),
  implement: cells("F:high", "F:high", "F:high"),
  implementCloud: cells("M:medium", "M:medium", "M:medium"),
  preReview: cells("F:high", "F:high", "F:high"),
  finalReview: cells("D:xhigh", "M:medium", "T:high"),
  audit: cells("M:medium", "M:medium", "M:medium"),
  cleanup: cells("F:low", "F:low", "F:low"),
  guardian: cells("T:high", "T:high", "T:high"), // v0.2.0 (D22)
});

/** Spec §4: the fix rungs 1..4, the same at every tier. */
export const DEFAULT_LADDER: readonly string[] = Object.freeze(["D:xhigh", "M:medium", "T:high", "T:xhigh"]);

function resolve(cell: string): string {
  const [slot, thinking] = cell.split(":");
  return `${FIXTURE_SLOTS[slot as keyof typeof FIXTURE_SLOTS]}:${thinking}`;
}

/** HM's alias naming (spec §4): one alias when the three tiers resolve equal, else one per tier. */
function render(name: string, row: Cells, aliases: Record<string, string>): TierMap<string> {
  const refs = row.map(resolve);
  const same = refs.every((r) => r === refs[0]);
  const entries = TIERS.map((tier, i) => {
    const alias = same ? `sdlc-hybrid-${name}` : `sdlc-hybrid-${name}-${tier}`;
    aliases[alias] = refs[i];
    return [tier, alias];
  });
  return Object.fromEntries(entries) as TierMap<string>;
}

function gates(): TierMap<ReviewGate[]> {
  const pre = (): ReviewGate => ({
    name: "pre_review", step: "pre_review", role: "preReview", when: "first_attempt", sample: 1,
  });
  const final = (): ReviewGate => ({
    name: "final_review", step: "final_review", role: "finalReview", when: "every_attempt", sample: 1,
  });
  const audit: ReviewGate = {
    name: "audit", step: "audit", role: "audit", when: "every_attempt", sample: 0.125,
  };
  return { low: [pre(), final(), audit], standard: [pre(), final()], critical: [pre(), final()] };
}

const EXT = "/agent/extensions";
const LANG_STEPS: Step[] = [
  "design", "plan", "plan_review", "implement", "fix", "pre_review", "final_review", "audit", "cleanup",
];

/** A fresh deep object on every call: tests mutate their copy. */
export function defaultConfig(): SdlcConfig {
  const aliases: Record<string, string> = {};
  const models = Object.fromEntries(
    Object.entries(DEFAULT_CELLS).map(([role, row]) => [role, render(role, row, aliases)]),
  );
  const rungs = DEFAULT_LADDER.map((c, i) => render(`fix${i + 1}`, cells(c, c, c), aliases));
  const ladder = Object.fromEntries(
    TIERS.map((tier) => [tier, rungs.map((r) => r[tier])]),
  ) as TierMap<string[]>;
  const steps = Object.fromEntries(
    STEPS.map((s): [Step, StepConfig] => [
      s,
      { instructions: `/pkg/pi-sdlc/steps/${s}.md`, skills: [], contextFiles: ["project", "cwd"] },
    ]),
  ) as Record<Step, StepConfig>;
  return {
    version: 4,
    aliases,
    localProviders: ["local"],
    workflows: {
      hybrid: {
        models,
        ladder,
        reviews: gates(),
        localRetryCap: 2,
        planReviewRounds: 2,
        askRaiseToCritical: true,
        startAtCloud: false,
        finalizeCleanup: true,
        concurrency: { local: 1, cloud: 3 },
        scoring: {
          weights: {
            high_fan_in: { level1: 1, level2: 3 },
            public_or_wire_contract: { level1: 1, level2: 4 },
            auth_security_trust: { level1: 2, level2: 5 },
            schema_serialization_migration: { level1: 2, level2: 5 },
            concurrency_unsafe_ffi: { level1: 1, level2: 4 },
            thin_or_missing_tests: { level1: 1, level2: 2 },
            destructive_irreversible: { level1: 2, level2: 5 },
          },
          veto: ["auth_security_trust", "schema_serialization_migration", "destructive_irreversible"],
          thresholds: { standard: 2, critical: 5 },
          thinTestsCap: 2,
          fanIn: { level1: 5, level2: 10 },
          docExtensions: [".md", ".markdown", ".txt", ".rst", ".adoc"],
        },
        guardian: {
          enable: true,
          humanAt: { shift1: "never", shift2: "critical" },
          rotateAfterSends: 8,
          rotateAtTokens: 100000,
          seedLedgerBytes: 16384,
          inForceBytes: 8192,
          maxRoundsPerTurn: 2,
          maxConsults: 20,
          maxAddedPaths: 2,
          queueMax: 20,
          adjustment: true,
        },
      },
    },
    maxSlices: 8,
    localHealthUrl: null,
    gitDotDirs: [],
    featureBranchPrefix: "sdlc/",
    artifacts: { commit: false, dir: "docs/sdlc", archiveDir: null },
    slices: { maxFiles: 8, maxImplLines: 400, mechanicalFactor: 2.5, onExceed: "warn" },
    review: {
      chunkLines: 150,
      testPathMarkers: ["test/", "tests/", "__tests__/", ".test.", ".spec.", "_test."],
      testKeep: ["assert", "expect(", "test(", "it(", "describe(", "def test", "func Test", "#[test]"],
      hygieneMarkers: [
        "@ts-ignore", "@ts-expect-error", "eslint-disable", "#[allow(", ".unwrap()", "dbg!(", "console.log(",
        "TODO", "FIXME", "XXX", "noqa", "nolint", "builtins.trace",
      ],
      skipMarkers: [
        ".skip(", ".only(", "xit(", "xdescribe(", "#[ignore]", "@Disabled", "mark.skip", "t.Skip(", "skip: true",
      ],
      tamper: "flag",
    },
    languages: {
      max: 3,
      guides: [
        { name: "rust", guide: "/pkg/pi-sdlc/lang/rust.md", manifests: ["Cargo.toml"], extensions: [".rs"], steps: [...LANG_STEPS] },
        {
          name: "nix", guide: "/pkg/pi-sdlc/lang/nix.md", manifests: ["flake.nix", "default.nix", "shell.nix"],
          extensions: [".nix"], steps: [...LANG_STEPS],
        },
        {
          name: "typescript", guide: "/pkg/pi-sdlc/lang/typescript.md", manifests: ["tsconfig.json"],
          extensions: [".ts", ".tsx", ".mts", ".cts"], steps: [...LANG_STEPS],
        },
      ],
    },
    budget: { implementTurns: 40, guardianTurns: 15 },
    steps,
    childExtensions: {
      base: [`${EXT}/auth-ext/**`, `${EXT}/meter-ext/**`],
      research: [`${EXT}/lookup-ext/**`],
    },
    providerRequirements: {},
    timeouts: { agentMs: 1200000, implementMs: 2700000, checkMs: 900000 },
  };
}

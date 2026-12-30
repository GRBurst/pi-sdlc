// The accepted plans of the owner's ten real runs of December 2026, as path lists
// only, for AC-B10. Taken from each run's record: the plan agent's last answer, and its own `git ls-files` at the launch commit.
// Test support only.

export interface RealPlan {
  /** The number of the run in the report. */
  readonly run: number;
  readonly slices: readonly { readonly files: readonly string[]; readonly tests: readonly string[] }[];
  /** The planned paths that the listing did not have. */
  readonly untracked: readonly string[];
  /** Those of them that the plan makes, as the design record counts them (start.md, part B); the others are in another repository. */
  readonly made: readonly string[];
}

export const REAL_PLANS: readonly RealPlan[] = [
  {
    run: 1,
    slices: [
      { files: ["packages/pi-sdlc/src/core/plan.ts", "packages/pi-sdlc/src/core/guardian.ts"], tests: [
        "packages/pi-sdlc/test/plan.test.ts",
        "packages/pi-sdlc/test/guardian.test.ts",
        "packages/pi-sdlc/test/machine-plan.test.ts",
      ] },
      { files: ["packages/pi-sdlc/src/core/prompts.ts", "packages/pi-sdlc/steps/plan.md", "packages/pi-sdlc/steps/guardian.md"], tests: ["packages/pi-sdlc/test/prompts.test.ts", "packages/pi-sdlc/test/steps.test.ts"] },
    ],
    untracked: [],
    made: [],
  },
  {
    run: 2,
    slices: [
      { files: ["packages/pi-sdlc/src/core/overview-footer.ts"], tests: ["packages/pi-sdlc/test/overview-footer.test.ts"] },
      { files: ["packages/pi-sdlc/src/adapter/overview-view.ts", "docs/runtime-facts.md"], tests: ["packages/pi-sdlc/test/overview-view.test.ts", "packages/pi-sdlc/test/activate.test.ts"] },
    ],
    untracked: ["packages/pi-sdlc/src/core/overview-footer.ts", "packages/pi-sdlc/test/overview-footer.test.ts"],
    made: ["packages/pi-sdlc/src/core/overview-footer.ts", "packages/pi-sdlc/test/overview-footer.test.ts"],
  },
  {
    run: 3,
    slices: [
      { files: [
        "packages/pi-sdlc/src/core/routing.ts",
        "packages/pi-sdlc/src/core/decode.ts",
        "packages/pi-sdlc/src/core/phase-design.ts",
        "packages/pi-sdlc/src/core/brief.ts",
      ], tests: [
        "packages/pi-sdlc/test/routing.test.ts",
        "packages/pi-sdlc/test/machine-design.test.ts",
        "packages/pi-sdlc/test/brief.test.ts",
        "packages/pi-sdlc/test/prompts.test.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
        "packages/pi-sdlc/test/e2e.test.ts",
      ] },
      { files: [
        "packages/pi-sdlc/src/core/types.ts",
        "packages/pi-sdlc/src/core/config.ts",
        "packages/pi-sdlc/src/core/scoring.ts",
        "packages/pi-sdlc/steps/design.md",
        "packages/pi-sdlc/steps/recon.md",
      ], tests: [
        "packages/pi-sdlc/test/scoring.test.ts",
        "packages/pi-sdlc/test/config.test.ts",
        "packages/pi-sdlc/test/config-rules.test.ts",
        "packages/pi-sdlc/test/types-schemas.test.ts",
        "packages/pi-sdlc/test/steps.test.ts",
        "packages/pi-sdlc/test/support/config-fixture.ts",
        "packages/pi-sdlc/test/support/sim.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
      ] },
      { files: ["packages/pi-sdlc/src/core/surfaces.ts"], tests: ["packages/pi-sdlc/test/surfaces.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/extract.ts"], tests: ["packages/pi-sdlc/test/extract.test.ts"] },
      { files: [
        "packages/pi-sdlc/src/core/types.ts",
        "packages/pi-sdlc/src/core/state.ts",
        "packages/pi-sdlc/src/core/ledger.ts",
        "packages/pi-sdlc/src/core/report.ts",
        "packages/pi-sdlc/src/core/phase-finalize.ts",
      ], tests: [
        "packages/pi-sdlc/test/ledger.test.ts",
        "packages/pi-sdlc/test/report.test.ts",
        "packages/pi-sdlc/test/machine-finalize.test.ts",
        "packages/pi-sdlc/test/state.test.ts",
      ] },
      { files: ["packages/pi-sdlc/src/core/phase-plan.ts", "packages/pi-sdlc/src/core/scoring.ts"], tests: [
        "packages/pi-sdlc/test/machine-plan.test.ts",
        "packages/pi-sdlc/test/scoring.test.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
        "packages/pi-sdlc/test/e2e.test.ts",
        "packages/pi-sdlc/test/support/sim.ts",
        "packages/pi-sdlc/test/support/ac4-properties.ts",
      ] },
      { files: ["modules/pi-sdlc.nix"], tests: ["checks/module-options.nix", "checks/module-render.nix", "checks/config-parse.nix", "checks/default.nix"] },
      { files: ["README.md", "docs/runtime-facts.md", "packages/pi-sdlc/package.json", ".pi-sdlc/surfaces.json"], tests: ["packages/pi-sdlc/test/docs.test.ts"] },
    ],
    untracked: [
      "packages/pi-sdlc/src/core/scoring.ts",
      "packages/pi-sdlc/test/scoring.test.ts",
      "packages/pi-sdlc/src/core/surfaces.ts",
      "packages/pi-sdlc/test/surfaces.test.ts",
      "packages/pi-sdlc/src/core/extract.ts",
      "packages/pi-sdlc/test/extract.test.ts",
      ".pi-sdlc/surfaces.json",
      "packages/pi-sdlc/test/docs.test.ts",
    ],
    made: [
      "packages/pi-sdlc/src/core/scoring.ts",
      "packages/pi-sdlc/test/scoring.test.ts",
      "packages/pi-sdlc/src/core/surfaces.ts",
      "packages/pi-sdlc/test/surfaces.test.ts",
      "packages/pi-sdlc/src/core/extract.ts",
      "packages/pi-sdlc/test/extract.test.ts",
      ".pi-sdlc/surfaces.json",
      "packages/pi-sdlc/test/docs.test.ts",
    ],
  },
  {
    run: 4,
    slices: [
      { files: ["flake.nix", "flake.lock", "modules/home-manager/features/apps.nix"], tests: ["checks/eval-assertions.nix"] },
      { files: ["AGENTS.md", "docs/plans/2026-12-20-tool-wiring-plan.md"], tests: ["checks/eval-assertions.nix"] },
    ],
    untracked: ["modules/home-manager/features/apps.nix", "checks/eval-assertions.nix", "docs/plans/2026-12-20-tool-wiring-plan.md"],
    made: ["docs/plans/2026-12-20-tool-wiring-plan.md"],
  },
  {
    run: 5,
    slices: [
      { files: ["packages/pi-sdlc/src/core/tier-question.ts"], tests: ["packages/pi-sdlc/test/tier-question.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/phase-plan.ts"], tests: [
        "packages/pi-sdlc/test/machine-plan.test.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
        "packages/pi-sdlc/test/e2e.test.ts",
        "packages/pi-sdlc/test/machine-adjust.test.ts",
        "packages/pi-sdlc/test/machine-design.test.ts",
        "packages/pi-sdlc/test/machine-slice.test.ts",
        "packages/pi-sdlc/test/machine-finalize.test.ts",
        "packages/pi-sdlc/test/support/sim.ts",
      ] },
      { files: ["modules/pi-sdlc.nix", "checks/default.nix"], tests: ["checks/module-render.nix", "checks/module-options.nix"] },
      { files: ["checks/default.nix"], tests: ["checks/config-parse.nix"] },
      { files: [".pi-sdlc/surfaces.json", "checks/default.nix"], tests: ["checks/surfaces-manifest.nix", "checks/surfaces-manifest.ts"] },
      { files: ["README.md", "packages/pi-sdlc/package.json", "packages/pi-sdlc/src/adapter/activate.ts"], tests: ["packages/pi-sdlc/test/activate.test.ts", "packages/pi-sdlc/test/overview-view.test.ts"] },
    ],
    untracked: [
      "packages/pi-sdlc/src/core/tier-question.ts",
      "packages/pi-sdlc/test/tier-question.test.ts",
      ".pi-sdlc/surfaces.json",
      "checks/surfaces-manifest.nix",
      "checks/surfaces-manifest.ts",
    ],
    made: [
      "packages/pi-sdlc/src/core/tier-question.ts",
      "packages/pi-sdlc/test/tier-question.test.ts",
      ".pi-sdlc/surfaces.json",
      "checks/surfaces-manifest.nix",
      "checks/surfaces-manifest.ts",
    ],
  },
  {
    run: 6,
    slices: [
      { files: ["packages/pi-sdlc/src/core/witness-doc.ts"], tests: ["packages/pi-sdlc/test/witness-doc.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/config.ts", "packages/pi-sdlc/src/adapter/activate.ts", "packages/pi-sdlc/package.json"], tests: [
        "packages/pi-sdlc/test/config.test.ts",
        "packages/pi-sdlc/test/hook.test.ts",
        "packages/pi-sdlc/test/activate.test.ts",
        "packages/pi-sdlc/test/scoring.test.ts",
        "packages/pi-sdlc/test/support/config-fixture.ts",
      ] },
      { files: ["packages/pi-sdlc/src/core/extract.ts", "packages/pi-sdlc/src/core/types.ts"], tests: ["packages/pi-sdlc/test/extract.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/phase-plan.ts"], tests: [
        "packages/pi-sdlc/test/machine-plan.test.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
        "packages/pi-sdlc/test/report.test.ts",
        "packages/pi-sdlc/test/tier-question.test.ts",
      ] },
      { files: ["modules/pi-sdlc.nix", "checks/default.nix"], tests: ["checks/config-parse.nix", "checks/module-render.nix", "checks/module-options.nix"] },
      { files: ["README.md"], tests: ["packages/pi-sdlc/test/readme-f3.test.ts"] },
    ],
    untracked: [
      "packages/pi-sdlc/src/core/witness-doc.ts",
      "packages/pi-sdlc/test/witness-doc.test.ts",
      "packages/pi-sdlc/test/readme-f3.test.ts",
    ],
    made: [
      "packages/pi-sdlc/src/core/witness-doc.ts",
      "packages/pi-sdlc/test/witness-doc.test.ts",
      "packages/pi-sdlc/test/readme-f3.test.ts",
    ],
  },
  {
    run: 7,
    slices: [
      { files: ["modules/home-manager/profile-merge.nix", "checks/module/default.nix", "README.md"], tests: ["checks/module/profile-laws.nix"] },
      { files: ["modules/home-manager/profile-validate.nix"], tests: ["checks/module/profile-laws.nix"] },
      { files: ["modules/home-manager/profile.nix"], tests: ["checks/module/profile-unit.nix"] },
      { files: [
        "modules/home-manager/credential-options.nix",
        "modules/home-manager/grants.nix",
        "modules/home-manager/profile-options.nix",
        "modules/home-manager/options.nix",
        "modules/home-manager/profiles.nix",
        "checks/module/default.nix",
        "README.md",
      ], tests: ["checks/module/env-creds.nix"] },
      { files: ["README.md"], tests: ["checks/readme-options.nix"] },
      { files: ["checks/default.nix", "README.md"], tests: ["checks/phantom-env.nix"] },
    ],
    untracked: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
    made: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
  },
  {
    run: 8,
    slices: [
      { files: ["modules/home-manager/profile-merge.nix", "checks/module/default.nix", "README.md"], tests: ["checks/module/profile-laws.nix"] },
      { files: ["modules/home-manager/profile-validate.nix"], tests: ["checks/module/profile-laws.nix"] },
      { files: ["modules/home-manager/profile.nix"], tests: ["checks/module/profile-unit.nix"] },
      { files: [
        "modules/home-manager/credential-options.nix",
        "modules/home-manager/grants.nix",
        "modules/home-manager/profile-options.nix",
        "modules/home-manager/options.nix",
        "modules/home-manager/profiles.nix",
        "checks/readme-options.nix",
        "checks/module/default.nix",
        "README.md",
      ], tests: ["checks/module/env-creds.nix"] },
      { files: ["checks/default.nix", "README.md"], tests: ["checks/phantom-env.nix"] },
    ],
    untracked: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
    made: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
  },
  {
    run: 9,
    slices: [
      { files: ["packages/pi-sdlc/src/core/types.ts", "packages/pi-sdlc/src/core/verification.ts"], tests: ["packages/pi-sdlc/test/verification.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/waves.ts"], tests: ["packages/pi-sdlc/test/waves.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/waves.ts"], tests: ["packages/pi-sdlc/test/waves.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/plan.ts", "packages/pi-sdlc/src/core/decode.ts", "packages/pi-sdlc/src/core/phase-adjust.ts"], tests: [
        "packages/pi-sdlc/test/plan.test.ts",
        "packages/pi-sdlc/test/machine-plan.test.ts",
        "packages/pi-sdlc/test/machine-adjust.test.ts",
      ] },
      { files: ["packages/pi-sdlc/src/core/schemas.ts", "packages/pi-sdlc/test/support/schema-validate.ts"], tests: ["packages/pi-sdlc/test/types-schemas.test.ts"] },
      { files: ["packages/pi-sdlc/src/core/prompts.ts", "packages/pi-sdlc/steps/plan.md"], tests: ["packages/pi-sdlc/test/prompts.test.ts", "packages/pi-sdlc/test/steps.test.ts"] },
      { files: [
        "packages/pi-sdlc/src/core/state.ts",
        "packages/pi-sdlc/src/core/types.ts",
        "packages/pi-sdlc/src/core/schemas.ts",
        "packages/pi-sdlc/src/core/phase-slices.ts",
      ], tests: [
        "packages/pi-sdlc/test/report.test.ts",
        "packages/pi-sdlc/test/context-tokens.test.ts",
        "packages/pi-sdlc/test/consult-machine.test.ts",
        "packages/pi-sdlc/test/machine-adjust.test.ts",
        "packages/pi-sdlc/test/machine-finalize.test.ts",
        "packages/pi-sdlc/test/machine-slice.test.ts",
        "packages/pi-sdlc/test/machine-escalation.test.ts",
        "packages/pi-sdlc/test/types-schemas.test.ts",
      ] },
    ],
    untracked: [
      "packages/pi-sdlc/src/core/verification.ts",
      "packages/pi-sdlc/test/verification.test.ts",
      "packages/pi-sdlc/src/core/waves.ts",
      "packages/pi-sdlc/test/waves.test.ts",
    ],
    made: [
      "packages/pi-sdlc/src/core/verification.ts",
      "packages/pi-sdlc/test/verification.test.ts",
      "packages/pi-sdlc/src/core/waves.ts",
      "packages/pi-sdlc/test/waves.test.ts",
    ],
  },
  {
    run: 10,
    slices: [
      { files: ["modules/home-manager/profile-merge.nix", "README.md"], tests: ["checks/module/profile-laws.nix", "checks/module/default.nix"] },
      { files: ["modules/home-manager/profile-validate.nix"], tests: ["checks/module/profile-laws.nix"] },
      { files: ["modules/home-manager/profile.nix"], tests: ["checks/module/profile-unit.nix"] },
      { files: [
        "modules/home-manager/credential-options.nix",
        "modules/home-manager/grants.nix",
        "modules/home-manager/profile-options.nix",
        "modules/home-manager/options.nix",
        "modules/home-manager/profiles.nix",
        "checks/readme-options.nix",
        "README.md",
      ], tests: ["checks/module/env-creds.nix", "checks/module/default.nix"] },
      { files: ["README.md"], tests: ["checks/phantom-env.nix", "checks/default.nix"] },
    ],
    untracked: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
    made: [
      "modules/home-manager/profile-merge.nix",
      "checks/module/profile-laws.nix",
      "modules/home-manager/profile-validate.nix",
      "modules/home-manager/credential-options.nix",
      "checks/module/env-creds.nix",
      "checks/phantom-env.nix",
    ],
  },
];

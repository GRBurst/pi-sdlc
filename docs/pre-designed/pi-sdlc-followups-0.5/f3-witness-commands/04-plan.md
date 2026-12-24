# Plan

{
  "slices": [
    {
      "id": "witness-doc",
      "goal": "Add the pure core module witness-doc.ts with parseWitnessDoc, a strict, path-prefixed parser of the {version:1, witnesses:[...]} document that returns all errors or the witnesses.",
      "files": [
        "packages/pi-sdlc/src/core/witness-doc.ts"
      ],
      "tests": [
        "packages/pi-sdlc/test/witness-doc.test.ts"
      ],
      "check": "cd packages/pi-sdlc && node --test --experimental-strip-types test/witness-doc.test.ts",
      "estImplLines": 120,
      "covers": [
        "CT-2",
        "AC-8",
        "AC-20",
        "AC-9",
        "AC-10",
        "INV-1"
      ]
    },
    {
      "id": "config-v4",
      "goal": "Bump the config contract to version 4 (and the package to 0.4.0) and add the validated scoring.commands list ({name, cmd}, 0..8, unique names) to ScoringConfig and parseConfig.",
      "files": [
        "packages/pi-sdlc/src/core/config.ts",
        "packages/pi-sdlc/src/adapter/activate.ts",
        "packages/pi-sdlc/package.json"
      ],
      "tests": [
        "packages/pi-sdlc/test/config.test.ts",
        "packages/pi-sdlc/test/hook.test.ts",
        "packages/pi-sdlc/test/activate.test.ts",
        "packages/pi-sdlc/test/scoring.test.ts",
        "packages/pi-sdlc/test/support/config-fixture.ts"
      ],
      "check": "cd packages/pi-sdlc && node --test --experimental-strip-types test/config.test.ts test/hook.test.ts test/activate.test.ts test/scoring.test.ts",
      "estImplLines": 50,
      "covers": [
        "CT-1",
        "AC-1",
        "AC-2",
        "AC-3",
        "AC-4",
        "AC-5"
      ]
    },
    {
      "id": "extract-command",
      "goal": "Add the command rule to Witness and RULE_ORDER and the extract.ts exports commandLabel, commandShell and applyCommand, which turn a command's stdout document into planned-path witnesses or an undecided score.",
      "files": [
        "packages/pi-sdlc/src/core/extract.ts",
        "packages/pi-sdlc/src/core/types.ts"
      ],
      "tests": [
        "packages/pi-sdlc/test/extract.test.ts"
      ],
      "check": "cd packages/pi-sdlc && node --test --experimental-strip-types test/extract.test.ts",
      "estImplLines": 60,
      "covers": [
        "CT-3",
        "CT-4",
        "AC-12",
        "INV-2",
        "INV-3",
        "NEG-1",
        "NEG-3"
      ]
    },
    {
      "id": "plan-commands",
      "goal": "Make the plan phase run each configured command after the surfaces read as a score_command step, folding results into the score with undecided-on-failure, and accept the new step and rule when a run is replayed.",
      "files": [
        "packages/pi-sdlc/src/core/phase-plan.ts"
      ],
      "tests": [
        "packages/pi-sdlc/test/machine-plan.test.ts",
        "packages/pi-sdlc/test/machine-properties.test.ts",
        "packages/pi-sdlc/test/report.test.ts",
        "packages/pi-sdlc/test/tier-question.test.ts"
      ],
      "check": "cd packages/pi-sdlc && node --test --experimental-strip-types test/machine-plan.test.ts test/machine-properties.test.ts test/report.test.ts test/tier-question.test.ts",
      "estImplLines": 55,
      "covers": [
        "AC-11",
        "AC-13",
        "AC-14",
        "AC-15",
        "AC-16",
        "AC-17",
        "NEG-2",
        "NEG-4"
      ]
    },
    {
      "id": "nix-commands",
      "goal": "Render config version 4 and the scoring.commands option from the Nix module with its two assertions, and move the default.nix plants to version 4 with one plant per new assertion; the config-parse, module-render and module-options check fixtures are the tests.",
      "files": [
        "modules/pi-sdlc.nix",
        "checks/default.nix"
      ],
      "tests": [
        "checks/config-parse.nix",
        "checks/module-render.nix",
        "checks/module-options.nix"
      ],
      "check": "nix build --option eval-cache false .#checks.x86_64-linux.config-parse .#checks.x86_64-linux.module-eval",
      "estImplLines": 80,
      "covers": [
        "AC-6",
        "AC-7",
        "AC-19"
      ]
    },
    {
      "id": "readme-f3",
      "goal": "Document scoring.commands in the README (scoring paragraph, witness format, command document and bounds, config version 4 and the 0.4 module) and remove the F3 follow-up bullet.",
      "files": [
        "README.md"
      ],
      "tests": [
        "packages/pi-sdlc/test/readme-f3.test.ts"
      ],
      "check": "cd packages/pi-sdlc && node --test --experimental-strip-types test/readme-f3.test.ts",
      "estImplLines": 20,
      "covers": [
        "AC-18"
      ]
    }
  ],
  "suiteCheck": "cd packages/pi-sdlc && node --test --experimental-strip-types $(find test -name '*.test.ts' | sort)"
}

## Check commands
- slice witness-doc: cd packages/pi-sdlc && node --test --experimental-strip-types test/witness-doc.test.ts
- slice config-v4: cd packages/pi-sdlc && node --test --experimental-strip-types test/config.test.ts test/hook.test.ts test/activate.test.ts test/scoring.test.ts
- slice extract-command: cd packages/pi-sdlc && node --test --experimental-strip-types test/extract.test.ts
- slice plan-commands: cd packages/pi-sdlc && node --test --experimental-strip-types test/machine-plan.test.ts test/machine-properties.test.ts test/report.test.ts test/tier-question.test.ts
- slice nix-commands: nix build --option eval-cache false .#checks.x86_64-linux.config-parse .#checks.x86_64-linux.module-eval
- slice readme-f3: cd packages/pi-sdlc && node --test --experimental-strip-types test/readme-f3.test.ts
- suiteCheck: cd packages/pi-sdlc && node --test --experimental-strip-types $(find test -name '*.test.ts' | sort)

## Size warnings
none

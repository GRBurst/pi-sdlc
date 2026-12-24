# F3: configured witness commands in the plan-time tier score

## Tier: critical
Critical means the most care and the closest review. The task gave no tier hint, so the design chose it. The config format changes (version 3 to 4) and three implementations must agree. Text the owner configures becomes a shell command whose output feeds the tier decision. Saved plan state that resumed runs replay gets wider. A scoring mistake could quietly lower the tier of later runs.

## What gets built
The owner can list 0 to 8 named commands in the scoring settings. After the plan is approved, the plan phase runs each one once in the launch checkout. Each command prints a small versioned JSON document of "witnesses" (findings about a file). Findings on planned files join the score like the built-in ones. A command that fails or prints a bad document makes the score undecided, which gives tier critical, and the run continues. The config version goes to 4 and the package to 0.4.0, so an old config file is rejected with a re-render message.

## Requirements
- CT-1 (contract): The scoring config gains a required list called commands. Each entry has a name and a cmd. A missing list is reported as "missing", and an extra key in an entry as "unknown key".
- AC-1: The config version is 4. Version 3 gives exactly one error telling the owner to re-render with the 0.4 module. Versions 1 and 2 get the same ending. Any other version gives "must be 4".
- AC-2: A command name must match a lowercase pattern: it starts with a letter, then letters, digits or dashes, at most 32 characters. Others are rejected. A 32-character name is accepted.
- AC-3: A command text that is not a string, is empty, or contains a NUL character is rejected.
- AC-4: The list must be an array of 0 to 8 entries. A non-array or 9 entries is rejected. An empty list is valid.
- AC-5: Repeated names are rejected on every entry after the first. Entries with an already invalid name are not counted. Malformed input never makes the parser crash.
- AC-6: The Nix module renders version 4 and offers the commands option (default empty). It adds two checks: at most 8 commands, and unique names.
- AC-7: The Nix check files and their planted-fault tests are updated: the bounds and all-keys cases are accepted, "nine commands" and "a duplicate command name" are rejected, defaults expect an empty list, and the version plants use version 4.
- CT-2 (contract): A new pure parser reads the command output. The document has version 1 and 0 to 256 witnesses, each with exactly the keys kind, level, path, rule and detail. Surrounding whitespace is allowed.
- AC-8: The parser gives exact document-level errors: not JSON (also for empty output), not an object, unknown key, version missing or not 1, witnesses missing or not 0 to 256 entries. Document errors come first, then entry errors in order.
- AC-20: The parser gives exact entry-level errors: not an object, unknown key, missing field, bad kind, level not 1 or 2, bad path, rule not "command", and bad detail. Within an entry the order is unknown keys, kind, level, path, rule, detail.
- AC-9: A path must be 1 to 4096 characters, relative, with no empty, "." or ".." parts and no control characters.
- AC-10: A detail must be a string of 1 to 256 characters.
- INV-1 (law): The parser succeeds exactly when it finds no error. On success the witnesses match the document's entries in length and order. On failure the error list is not empty.
- CT-3 (contract): Extraction gains a label for each command read, a way to build the shell read (plain, no worktree), and a function that applies a command's output to the score.
- AC-11: After the plan evidence, reads run in order: tree, surfaces (only if tracked and decided), each command (only while decided), the reference reads, then the score evidence. With no commands, behaviour is identical to today.
- AC-12: A successful command adds each witness on a planned path with rule "command" and the detail prefixed by the command name. Other paths are dropped silently, and that leaves the score decided.
- INV-2 (law): Per kind and path there is at most one command witness. It keeps the highest level. Ties go to the first emitted, and it keeps its first position.
- AC-13: A failed command makes the score undecided and the run continues. The reasons are: output over 1 MiB (exit 125), a non-zero exit code or signal, the first parse error, or a failed read such as a timeout. The rest of the command and reference reads are skipped. The name shows as "#index" if the config has no entry.
- AC-14: If the owner cancels a command read, the run ends failed. A read answered with something that is not a shell result also ends it failed.
- AC-15: Command witnesses count like built-in ones. For example, a level 2 auth_security_trust witness sets that level to 2, vetoes, and gives tier critical. The score evidence shows rule "command" and the prefixed detail.
- AC-16: The report's Tier section and the tier question show a command witness with its name and detail, with no change to those files.
- CT-4 (contract): The witness rule type gains "command", sorted after surface and before fan_in and tests. The plan phase accepts it.
- AC-17: The saved plan state accepts the new command step and command witnesses. A bad index or invalid score ends the run failed with "plan phase: unknown sub-state". An unknown rule like "guess" is still rejected.
- INV-3 (law): Adding a command's output never lowers any kind's level.
- NEG-1 (forbidden): A configured command never goes through the user-check path (no index marking), never runs in a slice worktree, and its text never comes from agent output.
- NEG-2 (forbidden): No command read is emitted when there are no commands, when the score is already undecided, or for a rejected plan.
- NEG-3 (forbidden): A document with any parse error adds no witnesses at all, even valid ones.
- NEG-4 (forbidden): The saved score shape and the score evidence keys do not change.
- AC-18: The README describes the commands, document format, rule, prefix, dropped paths, the 120 s and 1 MiB bounds, undecided on failure, and version 4 / 0.4 module. The F3 bullet is removed. The package version is 0.4.0.
- AC-19: All package tests pass, and the ten named Nix checks build.

## What changes for you
- You can add commands in your Nix settings. With none (the default), runs behave exactly as today.
- You must re-render your config file with the 0.4 module. An old file is rejected with one message.
- A broken command pushes the tier to critical instead of stopping the run.
- Commands run as your own shell, with no sandbox. They get no input, and each has the same 120 s limit.
- Out of scope: per-command timeouts, a warning for dropped findings, and resuming a run started on 0.3.x without re-rendering.
- Open point: dropped findings leave no trace in the evidence.

## Design assumptions

- Guess\: the launch checkout's working tree equals the launch HEAD while the plan phase scores, because the prechecks require a clean checkout at the repository root \(P4\) and the run never writes there\. Commands read the working tree, not \`git show \<launchHead\>\`\.
- Commands are written by the owner in Nix and are as trusted as the owner's shell\. The design adds no sandbox, allow\-list or environment scrubbing\.
- Home Manager re\-renders config\.json together with the package from one flake, so bumping to version 4 only costs a re\-render\. A stale version\-3 file gets the one\-message rejection\.
- Guess\: pew reports a shell that exceeds its timeoutMs either as a non\-CANCELLED error \(the tests already use code TIMEOUT for score reads\) or as a signal exit \(exitCode null\)\. Both mark the score undecided; only an owner cancel \(CANCELLED\) fails the run\.
- A command is expected to report on the whole repository\. The machine keeps only witnesses on planned paths, so commands need no input from the run\.
- The 120 s read bound \(READ\_TIMEOUT\_MS\) is enough for the owner's commands; a slower analysis needs a faster command or a follow\-up\.
- Dropped witnesses \(paths outside the plan\) leave no trace in the evidence; the owner sees only the witnesses that count\.
- Bumping the package to 0\.4\.0 is in scope because the new version message must name the module that renders version 4\.
- A run started on 0\.3\.x and resumed on 0\.4\.0 is out of scope\: its persisted sub\-states stay valid \(the new step and rule only widen the validators\), but its config must be re\-rendered first\.

## Risk signals

- `public_or_wire_contract` at `packages/pi-sdlc/src/core/config.ts:17`: The config version goes from 3 to 4 and \`scoring\` gains a required key\. The strict parser, the Nix renderer and options \(modules/pi\-sdlc\.nix\:204\-210, 448\-497\) and the AC\-13 mirror \(modules/pi\-sdlc\.nix\:267\-300, checks/config\-parse\.nix\) must stay in agreement\.
- `public_or_wire_contract` at `README.md:479`: The witness document a command prints becomes a documented external format \(\`\{version\:1, witnesses\:\[\.\.\.\]\}\`\) that owner scripts depend on\.
- `auth_security_trust` at `packages/pi-sdlc/src/core/commands.ts:104`: Configured text becomes host\-executed shell through readCmd \(\`/bin/sh \-c\`\) in the owner's checkout\. Its stdout is untrusted input parsed into the score and printed in the report and C3\.
- `schema_serialization_migration` at `packages/pi-sdlc/src/core/phase-plan.ts:105`: The persisted plan sub\-state gains the \`score\_command\` step and the \`command\` rule\. The replay validators \(isSub, isWitness\) must accept them or a resumed run fails with \`plan phase\: unknown sub\-state\`\.
- `high_fan_in` at `packages/pi-sdlc/src/core/extract.ts:198`: RULE\_ORDER and Witness\.rule feed scoreOf, scoreEvidence, report\.ts\:280, tier\-question\.ts\:80\-85 and label\-keyed harnesses \(test/support/sim\.ts\:166\-196, test/machine\-properties\.test\.ts\:874\)\.
- `schema_serialization_migration` at `checks/default.nix:226`: Plants edit the literal \`version = 3;\`\. The bump must move every such edit string or the plants stop applying\.

Tier floor from risk signals: critical

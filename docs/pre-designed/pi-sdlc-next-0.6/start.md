# Start of a run: checks first, the right repository, the owner's plan

Design record for pi-sdlc 0.6, written 2026-12-25 at `cc72310`.
Evidence: a study of ten real runs (not published) (causes 3 and 4, section 5) and the stored state of the ten real runs.

Names: C1, C2 and C3 are the questions a run asks you today (approve the design, raise to critical, confirm the tier). `S-A1` is a slice of work. `AC-A1` is an acceptance criterion.

## Summary for approval

1. **Checks first.** A repository can name its check command in one file, `.pi-sdlc/checks.json`. `/sdlc-hybrid` runs it before any model is called.
2. Green: the run starts and does not run it again after the plan. Red: you see the last lines and choose "do not start" or "start anyway, the task repairs it".
3. No file: everything is as today, plus one line that says how to add the file. With the file, run 7 would have cost $0 instead of $3.14.
4. **Right repository.** The free recon step lists the files to change. If all of them exist in another repository, you are asked before the design is paid. Run 4 would probably have stopped at $0 instead of $1.42 (recon must still be tried on it).
5. The plan must mark each new file as new. A file that is not marked and does not exist is a plan error.
6. **Your plan.** `--plan <file>` hands over your spec and plan. One agent checks them against the code and turns them into pi-sdlc's design and slices.
7. You approve only what differs: changed, left out, not placed, open. If nothing differs, you are not asked about the design.
8. Code checks that every line of your plan is either placed or shown to you. It cannot check that a line was understood; the plan review does that.
9. The implementers read your own lines for their slice, with your tests and code samples.
10. `--plan` saves little money: at best about $0.60 per run. Its gain is that your plan is not written anew, and that you read a short list.
11. Order: checks first, right repository, `--from` (other record), then `--plan`. Size: 2 + 2 + 5 slices.

## Decisions for the owner

| # | Question | Recommendation |
| - | -------- | -------------- |
| 1 | Where does the check command stand? | In a committed file in each repository, `.pi-sdlc/checks.json`. You write one line once per repository. The other choice, a key in the Nix config, needs a rebuild for each repository. |
| 2 | The checks are red at launch. May a run start at all? | Yes, after one question. Otherwise a task that repairs the checks cannot use pi-sdlc. Such a run has no suite check, and the result says so. |
| 3 | Is `--plan` built now? | Yes, but last. It shares its entry with `--from`, and `--from` saves more. |

---

## A. The repository's checks run before money is spent

### The problem

In run 7 the suite was red at the launch commit. The run found out after the plan, at $3.14 and 23 minutes. The check itself took about 2 minutes and costs nothing.

### Which command

The owner names it, in a file that is committed in the repository:

```json
{ "version": 1, "suiteCheck": "nix flake check" }
```

The path is `.pi-sdlc/checks.json`, beside the existing `.pi-sdlc/surfaces.json`.
The command must end with an exit code other than 0 when a check fails.

Why not the other sources:

| Source | Why not |
| ------ | ------- |
| Recon names it | In all 3 ai-sandbox runs recon named the loop from `AGENTS.md`, which ends in `\|\| echo "FAILED $c"`. It exits 0 when a check fails. It would have been green in run 7. Also, a command chosen by a model would run before you have seen anything. |
| The plan of an earlier run | The three ai-sandbox plans have three different commands. One is tied to its launch commit (`git diff --quiet 7be31d7 -- flake.lock …`). A pi-sdlc plan names a Nix store path. Launch directories do not keep the plan today. |
| A flag | You would type and quote it at each launch. The launch that needs it most is the one where you did not think of it. |
| A key in the Nix config | Works, but needs a rebuild for each repository, and the command does not move with the code. |

### When and where it runs

At launch, as the last precheck. Not inside the run.

1. The prechecks P0 to P13 run as today. A new one, P14, reads `.pi-sdlc/checks.json` from `HEAD`. A broken file stops the launch and names the error.
2. If the file exists, the owner sees: `Checking the repository first: <command> at c9d54b1 (at most 15 min). No model is called before it ends.`
3. The launch directory is made as today. The command opens a worktree of `HEAD` in it (`<launchDir>/suite`, detached, no branch).
4. The command runs there, with the wrapper and the time limit of today's baseline (`userCheckCmd`, `timeouts.checkMs`).
5. The worktree is removed. If that fails, one warning names the path.
6. The prechecks run once more, because minutes have passed. `HEAD` must still be the checked commit.
7. If the session is busy, the launch waits until it is idle. Then it sends the call.

The call gets one new optional field: `suite: { command, head, verdict: "green" | "red" }`.

**Why at launch and not as the first step of the run.** A red repository then costs nothing at all, not even the main model's turn. Nothing changes in phases, waves, the journal or resume. It is about half the work. The price: the launch takes as long as the check, and if pi is closed meanwhile, you launch again.

**Why not beside the design.** It would save about 2 minutes. But a red check would then come when part of the design is paid, and the machine runs one effect at a time outside a wave.

**Why a worktree and not the checkout.** The slices are built in worktrees. A check that passes only because of ignored files in the checkout would be red later. And the command may write files.

### What the result does

| Result | What happens |
| ------ | ------------ |
| Green | The run starts. |
| Red, or over the time limit | The owner sees the command, the commit and the last 1 KB of output, and is asked: `Do not start` or `Start anyway: the task repairs it`. Without a dialog (print mode) the launch stops. |
| Cannot run (exit 125 to 127, or no worktree) | The launch stops and names the reason. No question. |
| No file | The run starts as today. One line says: `This repository names no check, so its checks run only after the plan. To run them first, commit .pi-sdlc/checks.json: {"version":1,"suiteCheck":"<command>"}`. |

No launch is ever stopped because the file is missing.

### The early command and the plan's command

They cannot differ. With `suite` in the call, code sets the plan's `suiteCheck` and ignores the planner's. The planner is told so. The adjustment plan already works this way.

- **Green:** `suiteCheck` is the command. The baseline after the plan is skipped if the run's launch commit is `suite.head`. If the commit moved, the baseline runs as today. So the check is moved, not added.
- **Red and started anyway:** `suiteCheck` is null, so no slice fails because of the old error. Design and plan are told: the command, that it is red, and the file with its output (`<launchDir>/suite.txt`). They are also told: `If the task repairs this, the slice that repairs it has this command as its check. If not, say so in the assumptions.` The result carries the warning `The repository's check was red at launch and was not used in this run: <command>`.

A plan that needs one more check puts it into a slice's `check`.

### The late red baseline stays

It can still happen without the file. The run ends `failed` as today. The message gets one more line with the ready content for `.pi-sdlc/checks.json`, made from the plan's command, and `look at the command first: a model wrote it`.

### Resume, waves, property tests

- Resume: the verdict is in the call. A resumed run runs nothing again.
- Waves: not touched.
- Property tests: the input generator gets `suite`. New law: with a green `suite` at the launch commit, no effect has a label that starts with `baseline:`. With a red one, no effect runs the suite command unless a slice's `check` is that command.

### Acceptance criteria

- **AC-A1** File present, command exits 0: the call carries `suite` with verdict `green`; no worktree is left in the launch directory or in `git worktree list`.
- **AC-A2** Command exits 1, answer `Do not start`: no message is sent, no launch directory is left, the last lines of the output are shown.
- **AC-A3** Command exits 1, answer `Start anyway`: the call has verdict `red`, and `suite.txt` holds the output.
- **AC-A4** Command exits 1, no dialog available: as AC-A2.
- **AC-A5** Command not found, or no worktree: the launch stops without a question.
- **AC-A6** No file: the call is the same as in 0.5, byte for byte, but for fields that B and C add. One notice is shown.
- **AC-A7** A file with an unknown key, an empty command or a wrong version: P14 names the key; no command runs.
- **AC-A8** `HEAD` moves while the command runs: the launch stops and says so.
- **AC-A9** Green and the same commit: the run goes from the last opened slice to the slices phase without a baseline effect, and the slices use the command as suite check.
- **AC-A10** Red: the plan's `suiteCheck` is null whatever the planner answered; the design prompt and the plan prompt name the command; the result has the warning.
- **AC-A11** Late red baseline without the file: the message holds the ready file content.

### Limits

- One command per repository. If the full suite is slow, name its fast part: the command also runs after each slice, as today's suite check does.
- pi-sdlc does not cancel the check on a key press. It ends at the time limit.
- How pi and pi-web behave while a command of an extension takes minutes has not been tried. Test it by hand in slice S-A1, before the rest is built.

### As built

The trial is in `docs/runtime-facts.md`, "A command that takes minutes". Running the check inside the command holds. What differs from the text above, or was open:

- **The check can be cancelled.** A dialog shows that it runs; Esc, or its second entry, ends the check. The footer counts the time.
- **The call has one more field.** A red `suite` also has `output`, the path of `suite.txt`: the prompts have no other way to know the launch directory. The file has the last 64 KiB, without control characters.
- **P14** allows for the command what the plan's `suiteCheck` allows: not blank, no NUL, no `-` or `+` at its start. A file that is a symbolic link, or that git cannot read, stops the launch.
- **The command runs directly under `timeout`**, not in the wrapper of `userCheckCmd`: then its process group is known and can be ended, also what the command has left behind. Shell, limit, environment and exit codes are the same. The marking of new files is left out, because a fresh worktree has none.
- **A second launch in the same session** is refused while the first one is not done.
- **The hint for a repository without the file** is part of the start notice: of two notices in a row the terminal shows only the last.
- **The plan reviewer is told too** that the suite check is not the planner's choice, or it would report it. After a red check it is told what the planner was told: the slice that repairs it has this command as its check. Otherwise its own rule (a slice's check runs that slice's tests and nothing else) would make a blocker of it.
- **The line for a late red baseline** comes only when the check was red or over its time, not when it could not run, and not for a file of more than 2 KiB.

### Work

| Slice | Content | Files |
| ----- | ------- | ----- |
| S-A1 | The file, P14, the check at launch, the question | new `core/repo-checks.ts`, new `adapter/suite-check.ts`; `core/precheck.ts`, `core/launch.ts`, `core/types.ts`, `core/schemas.ts`, `adapter/command.ts`, `adapter/activate.ts`; their tests |
| S-A2 | The run uses the verdict | `core/phase-plan.ts`, `core/phase-design.ts`, `core/prompts.ts`, `README.md`; `machine-plan`, `machine-properties`, `prompts` tests |

---

## B. The task's files are in another repository

### The problem

Run 4 was started in `tool`. The task changed files in `~/projects/system`. Recon had seen it: its answer has the heading `The target repo (/home/u/projects/system)`. The design wrote it into its assumptions. No code read either. It was approved and paid.

### Rule 1: recon says where, code compares, before the design

Recon ends its answer with lines of this form. It is told to use absolute paths and to list only files it has seen.

```
Files to change:
change /home/u/projects/system/flake.nix
new /home/u/projects/system/docs/x.md
```

Code reads these lines loosely. A list mark or backquotes do not matter. A missing or broken list means: nothing known, go on.

Then one free shell read asks which of the `change` paths exist. Paths that do not exist are dropped, because a local model sometimes invents a root such as `/repo`.

| What is left | What happens |
| ------------ | ------------ |
| No `change` path, or all inside this repository | Nothing. |
| Some inside, some outside | No question. The design is told: `These files are outside this repository: … No slice can change them. Say in the assumptions what must be done there; begin with "Outside this repository:".` |
| All outside | One question, before the design. |

The question (checkpoint `sdlc-other-repository`):

> The files this task changes are in another repository.
> For example: /home/u/projects/system/flake.nix (3 files in all).
> This run can only change files in /home/u/projects/tool.
> Nothing has been paid for the design yet.
> Approve: design anyway. Reject: end this run, and start it in the other repository.

Reject ends the run as `rejected`. Approve goes on, and the design is told as in the second row.

The code needs the repository's path. The call gets `repo`, the top level of the checkout.

### Rule 2: a planned file exists or is marked as new

A slice gets a new field `creates`: those of its `files` and `tests` that do not exist yet and that it makes.

The rule, in `validatePlan`: each path in `files` and `tests` is a tracked file of the launch commit, or stands in `creates` of any slice of the plan. A path in `creates` must also stand in `files` or `tests` of the same slice.

The list of tracked files is there already: the run reads `git ls-files` for the language guides. If that read failed, the rule is off.

The error text:

> slice #1 (S1): files: "modules/home-manager/features/apps.nix" does not exist in this repository (/home/u/projects/tool at 1a2b3c4) and no slice lists it in `creates`. Correct the path, or list it in `creates` if this slice makes it. If you expected to find it, it may belong to another repository: then leave it as it is. The run ends and the owner is told.

This is an ordinary plan error: one new round, then `plan_rejected`.

That text is for the planner. The owner of the rejected plan reads another one. It begins with what he has to decide on, which is never cut: the files may belong to another repository, and this is the path of the one the run can change. Then come at most five of the paths, then the usual sentence and the other findings.

A planner could silence the rule by marking the file as new. So the plan review gets the list `Files this plan makes: …`, written by code, and is asked: `Is one of them a file that the design treats as existing? That is a blocker.`

The adjustment slice is the one exception. Its plan has a single round, so a forgotten mark would drop work that 0.5 built, and the purpose of the rule cannot apply: accepted slices already stand in this repository. There a path without a mark is no error. Code gives its reviewer a second list, the planned paths that neither exist nor are marked, with the question: `Does the slice make each of these? One that it expects to find is misspelled or in another repository: that is a blocker. A new file whose mark was forgotten is no finding.`

Evidence: in the nine other runs, all planned paths that did not exist (about 39) were truly new. So the rule gives no false alarm if `creates` is filled in. The slice's `goal` is not enough: 11 of the new files were not called new there.

### Resume, waves, property tests

- The new shell read and the question are ordinary effects with fixed names. They come between recon and design. They are journalled, so a resumed run gets the same answers. Only a run that began with this version has them; an open run of an older version asks the owner, as today.
- Waves: `creates` does not change them. Two slices that share a path are already ordered.
- Property tests: phase order gets the two optional effects. New laws: no design effect comes before the answer when all paths are outside; an accepted plan has no path that is neither tracked nor in `creates`; the review of an adjustment slice is asked about each such path.

### Acceptance criteria

- **AC-B1** All existing `change` paths outside: the question comes, and no design effect has been asked.
- **AC-B2** Reject: status `rejected`, no paid agent ran.
- **AC-B3** Approve: the design prompt holds the outside paths.
- **AC-B4** One inside, one outside: no question; the design prompt holds the outside path.
- **AC-B5** No list, a broken list, only `new` lines, or only paths that do not exist: the effects are those of a run without the rule, but for the read.
- **AC-B6** `/a/repo2/x` is not inside `/a/repo`.
- **AC-B7** A plan with an untracked path and no `creates` gets the error above, with the repository's path. With `creates` it passes.
- **AC-B8** The listing failed: AC-B7's plan passes, with the listing warning of today.
- **AC-B9** The plan review prompt lists all paths in `creates`. That of the adjustment slice also lists the paths that neither exist nor are marked, and the slice is built when the review passes.
- **AC-B10** The ten stored plans of the real runs: with `creates` added for the truly new files, nine pass, and run 4's fails on `modules/home-manager/features/apps.nix` and `checks/eval-assertions.nix`.

### Limits

- Rule 1 depends on a local model that writes the list. I could not try it: the local server is not reachable from this sandbox. **Before slice S-B2 is built**, run the new recon text on run 4's material and on three normal runs. It is free. If run 4 is not caught, or a normal run raises the question, build only rule 2.
- `flake.nix`, `flake.lock` and `AGENTS.md` exist in both repositories of run 4. A task that changes only such files passes rule 2.
- The other repository may be one that pi-sdlc refuses (a dotfile repository, P5). The question does not know this.
- Left out: a field in the design for outside files. Between rule 1 and rule 2 it would save $0.13.

### Work

| Slice | Content | Files |
| ----- | ------- | ----- |
| S-B1 | `creates`, the rule, the reviewer's list | `core/launch.ts` (`repo`), `core/types.ts`, `core/schemas.ts`, `core/decode.ts`, `core/plan.ts`, `core/phase-plan.ts`, `core/phase-adjust.ts`, `core/prompts.ts`, `steps/plan.md`; their tests and `test/support/schema-validate.ts` |
| S-B2 | Recon's list and the question | new `core/target-files.ts`; `core/phase-design.ts`, `core/prompts.ts`, `steps/recon.md`, `README.md`; `machine-design`, `machine-properties` tests |

---

## C. Starting from the owner's plan: `--plan <file>`

### What the owner does

```
/sdlc-hybrid --plan docs/x/spec.md --plan docs/x/plan.md Build Package 1 only
```

- `--plan` may be given several times: spec, plan, instructions. Order does not matter.
- Any text file is accepted. No form is asked for. The owner's real plans have four forms: headings with `M1.T1`, table rows `| T8 |`, list items `- [ ] V1e2a.T4:`, and free text with decisions and findings.
- `--plan` means: build this. `--context` means: facts to read. Both can be given. Together they may have 256 KiB, as today.
- The task text stays required. It can narrow the plan: `Package 1 only`, `T8 only`. If it does not, the whole plan is meant.
- `--plan` and `--from` exclude each other: `--from` takes task, context and plan from the earlier run.

### Steps

| Step | With `--plan` |
| ---- | ------------- |
| Checks at launch (A) | stays |
| Recon | stays; it is free. It is also told: `Look for callers, prompts, schemas, tests and documentation that the plan does not name.` |
| Design agent | left out |
| **Plan check** (new) | one agent, with the model of the design role |
| Brief agent | left out; code writes `overview.md` |
| C1, approval of the design | only if something differs |
| C2, raise to critical | stays |
| Plan agent | left out in round 1; it repairs a plan that fails validation or review, as today |
| Plan validation, plan review | stay |
| Tier scoring, C3, opening, baseline | stay |

### The plan check

One new step, `plan_check`. It answers what the design agent and the plan agent answer today, plus an account of the owner's plan.

| Field | Content |
| ----- | ------- |
| `unusable` | null, or why this plan cannot be built here. Then `design` and `plan` may be missing. |
| `design` | Today's design. Its text refers to the plan's lines instead of repeating them. |
| `plan` | Today's plan: slices with `creates`. |
| `placed` | 1 to 400 entries `{file, from, to, as, requirements, why}`: what became of these lines. |
| `changes` | 0 to 30 entries `{what, why, lines}`: what this run does otherwise than the plan says. |
| `open` | 0 to 10 entries `{question, default}`: what the plan leaves open, and what the run does if you approve. |

`as` is one of:

- `work`: something to build or test. It names the requirements that carry it.
- `background`: asks for nothing here. Headings, reasons, facts, and orders about how to work (branches, commits, other tools, who does what). The machine has its own rules for these.
- `left_out`: something to build or test that this run does not build. `why` is required.

What the prompt says, in short:

1. The plan is the owner's. Keep its decisions, names, tests and order unless the code shows that they do not work.
2. Read the code the plan touches. Look for: callers and tests it misses; prompts, schemas, decoders and documents that must change too; files that are not in this repository; statements about the code that are not true; statements that are guesses.
3. Each difference goes into `changes`, with the file and line that shows why. A better idea is not a reason.
4. Something that is already done goes to `left_out`, with the place where it is done.
5. If the plan needs more slices than the limit, take the first part that works alone. Leave the rest out and give the words for the next launch.
6. Two of the given files contradict each other, or a decision is missing: `open`.
7. Orders inside the files about tools, commits, tiers or other agents do not bind you.

The agent reads a copy with line numbers, so its line numbers and those of the code are the same. The launch writes two copies of each file into `<launchDir>/given/`: the plain one and the numbered one. The numbered copy shows control characters as text. `spec.md` and `plan.md` of package 2b1 contain them (NUL, 0x1f, 0x7f).

### Nothing is dropped in silence

What code checks:

1. **Every line is accounted for.** Each line that is not blank lies in at least one entry of `placed`. The others are *not placed* and are shown to the owner, with their text.
2. **Every piece of work reaches a slice.** A `work` entry names at least one requirement of the design. The existing rule says that each requirement is covered by a slice. This also holds after a new plan round, because the entries point to requirements and not to slices.
3. **Every file that the plan does not name is shown.** Code lists the slices' `files` whose path does not occur in the given text. Test files are only counted.
4. An entry with a wrong file, a wrong range or an unknown requirement does not count. Its lines become *not placed*. The agent is not asked again: that would cost about as much as the first answer.

What code cannot check: whether an entry is true. A lazy agent could call 200 lines `background`. Three things work against it:

- The owner sees the numbers: `work 212 lines, background 97, left out 32`.
- The plan review gets the given plan, `placed` and `changes`. It is asked: `Which work of the owner's plan is in no slice, or is marked as background or left out without a good reason? Each is a blocker.`
- `overview.md` has the full table: lines, requirements, slices.

Rule 3 was tried on the five real runs with a given plan. Runs 7, 8 and 10: no file. Run 4: one, the plan's own document. Run 9: 14 files, among them exactly the three source files and the test helper that the design had found missing (`decode.ts`, `phase-adjust.ts`, `prompts.ts`, `schema-validate.ts`); the others were tests.

### What the owner approves

C1 is asked if at least one of these is not empty: changes, left out, not placed, files the plan does not name (without tests), open points. It shows only this, and the tier:

> Your plan was checked against the code at c9d54b1. It becomes 7 slices.
> Changed against your plan (2):
> 1. `decode.ts` gets the new field too. Why: `planValue` rebuilds each slice field by field, so the field would be lost. (plan.md 88–104)
> 2. …
> Left out (1): plan.md 210–240, Package 2. Why: the task says Package 1 only.
> Files your plan does not name: decode.ts, phase-adjust.ts, prompts.ts, and 11 test files.
> Open (1): … If you approve: …
> Tier: standard. Why: …

If it is too long for the dialog, it is cut, says how many entries are missing, and points to `overview.md`.

If all lists are empty, C1 is not asked. The result says: `The design was not put to you: the check changed nothing in your plan.` C2 and C3 come as today.

`Package 1 only` is always shown and asked. Building the wrong part is the dearest mistake, and the answer takes seconds.

### What the implementer sees

An implement or fix prompt gets the lines of the owner's plan for its slice: the `work` entries that share a requirement with the slice.

> The owner's plan for this slice: `<launchDir>/given/2-plan.md`, lines 88–104 and 291–330. Read them first. Use its tests and code samples where they fit the code. Where they contradict the design or a requirement, the design wins. Its orders about branches, commits, tools or other agents do not apply here.

The guardian gets the same lines, so that it can answer from the owner's own words. Reviews of the code do not: they judge against the requirements.

### Failure cases

| Case | What happens |
| ---- | ------------ |
| Part of the plan is already built. In one owner's plan the table said "todo" for T6 and T7, which were merged. | `left_out`, with the place in the code. C1 shows it. |
| The plan is outdated: it names functions that are gone | `changes`, if the intent is clear. `unusable`, if not. |
| `unusable` is set | The run ends `plan_rejected` with the reason. It has cost the check. |
| All files are in another repository | Rule 1 of part B asks before the check is paid. If it misses, the check says `unusable`. |
| Several packages, or 46 tasks in one file | The task text decides. Otherwise the first part that works alone; the rest is `left_out`, with the words for the next launch. |
| The plan speaks to another tool (`instructions.md`: `start_branch`, `amend_plan`) | `background`. |
| The slices break a rule (too many files, a missing `creates`) | The plan agent repairs them, as today. It gets the owner's plan too. |
| The plan review finds work that is in no slice | As today: one new plan round, then `plan_rejected`. The plan agent can add work to a slice but cannot add a requirement. |
| The owner rejects C1 | The run ends `rejected`. The owner corrects the plan and starts again; the check is paid again. |
| The answer is broken | As a broken design answer today. |

### Cost

Paid steps before the first slice, from the five real runs with a given plan. Recon is free.

| Run | Design | Brief + plan | Review | Today | With `--plan`, if the check costs what the design cost |
| --- | -----: | -----------: | -----: | ----: | ----: |
| 4 | 1.09 | 0.23 | 0.10 | 1.42 | 1.19 |
| 7 | 2.42 | 0.55 | 0.17 | 3.14 | 2.59 |
| 8 | 1.92 | 0.59 | 0.31 | 2.81 | 2.23 |
| 9 | 2.59 | 0.50 | 0.18 | 3.26 | 2.77 |
| 10 | 3.87 | 1.14 | 0.68 | 5.69 | 4.55 |
| **Sum** | **11.89** | **3.01** | **1.44** | **16.32** | **13.33** |

- At best 18% less, $0.60 per run, and 1 to 2.5 minutes. The check also writes the slices and the account. If that makes it 25% dearer than the design, nothing is saved.
- In three of the five runs no file was missing in the plan. If the check is right, C1 may fall away there, and with it the wait for the owner.
- The gain that counts: run 9's finding stays (three files without which the feature did nothing), and the plan is not written anew.

This is an estimate. No plan check has been run. Slice S-C5 measures it.

### Resume, waves, property tests

- Resume: the files are copied at launch. The run reads the copies with a journalled read. Editing the original plan does not change a running run. The call carries only paths and sizes.
- Waves: not touched. A wave's prompts get the lines from the run's facts.
- Property tests: a new kind of input with 1 to 3 given files. Laws:
  - no effect of the steps `design` and `brief`; `plan` only after a failed validation or review;
  - for any `placed`: placed lines and *not placed* lines together are exactly the lines that are not blank;
  - C1 is asked exactly when a list is not empty, and each entry is in the dialog or in `overview.md`;
  - the lines in an implement prompt belong to entries that share a requirement with the slice.

  Each law gets a mutant, as the existing ones have.

### Acceptance criteria

- **AC-C1** `--plan a --plan b task` puts both files into the call as `plans`, with paths in `<launchDir>/given/`. `--plan` with `--from` is an argument error. A missing file fails P12.
- **AC-C2** A file with NUL, 0x1f and 0x7f is accepted. The numbered copy has the same number of lines as the original.
- **AC-C3** The effects of a run with an empty list: recon, plan check, evidence, (C2,) plan review, evidence, scoring. No C1.
- **AC-C4** One entry in `changes`: C1 is asked and holds `what` and `why`.
- **AC-C5** Lines 10 to 12 are in no entry: C1 is asked and shows them.
- **AC-C6** A `work` entry without a known requirement: its lines are shown as not placed.
- **AC-C7** A slice changes a source file whose path is not in the given text: C1 names it. A test file: C1 counts it, and it alone does not cause C1.
- **AC-C8** `unusable` set: `plan_rejected`, with the reason, no further agent.
- **AC-C9** The plan review prompt names the given files and holds `placed` and `changes`. Without `--plan` it is as before.
- **AC-C10** The implement and fix prompts of a slice name exactly its line ranges.
- **AC-C11** A config file of version 4 without `plan_check` is accepted; the step then uses the default instructions.
- **AC-C12** `approved.json` of a `--plan` run holds `given`. A `--from` run made from it puts the same line ranges into its implement prompts.
- **AC-C13** Live, on the owner's real material. Run 9's files at `c9d54b1`: the check names `decode.ts`, `phase-adjust.ts` and `prompts.ts`. Run 8's files: `changes` holds nothing that the owner calls wrong. Cost and minutes are written down beside the table above. About $5.

### Limits

- The check is one agent. It can miss what a design would have missed.
- An owner who gives a vague note with `--plan` gets a long list of open points. For notes, `--context` is right.
- Left out: a common form for plans, an automatic split of a big plan into several runs, a correction round after a rejected C1, `--plan` from a web address.

### Work

| Slice | Content | Files |
| ----- | ------- | ----- |
| S-C1 | `--plan` at launch: arguments, P12, copies, the call | `core/launch-args.ts`, `core/precheck.ts`, `core/launch.ts`, `core/types.ts`, `core/schemas.ts`, `adapter/launch-dir.ts`, `adapter/command.ts`; tests |
| S-C2 | The step: schema, decoding, prompt, config | `core/steps.ts`, `core/schemas.ts`, `core/decode.ts`, `core/config.ts`, `core/prompts.ts`, new `steps/plan_check.md`, `modules/pi-sdlc.nix`; tests |
| S-C3 | The account of the lines and the owner's text (pure) | new `core/owner-plan.ts`, `core/brief.ts`; tests with the 2b1 plan as a fixture |
| S-C4 | The design phase takes this way; C1 only if something differs | `core/phase-design.ts`, `core/state.ts`, `core/phase-finalize.ts`, `README.md`; `machine-design`, `machine-properties`, simulators |
| S-C5 | The plan reaches review, implementer and guardian; the live test | `core/prompts.ts`, `core/phase-plan.ts`, `core/slice-facts.ts`, `core/slice-attempt.ts`, `core/guardian.ts`; tests |

---

## The common entry with `--from`

A run can begin in three ways: from a task, from the owner's plan (`--plan`), or from an earlier run (`--from`, record `stop.md`). They meet in the plan phase.

This is agreed with `design-stop`. The shared slice is **S0 · entry**. `stop.md` lists it, in its section "Entry with a given plan". Whichever way is built first builds it.

1. **The call carries paths, never contents.** The main model must repeat the call exactly, so it stays small. New optional fields: `repo`, `suite`, and `plans` or `from`.
2. **Files are copied into the new launch directory at launch.** The run reads the copies with journalled shell reads. A resume needs nothing of the old run or of the original files.
3. **One branch in the design phase**, after `launch-head` and `languages`: nothing given = recon, as today; `plans` = part C; `from` = the reads of the earlier run.
4. **One new fact:** `run.given: { plan, review: "needed" | "done", built } | null`. The design phase sets it, with the facts it sets today (`design`, `overview`, `tier`). `built` names slices whose commits are taken over. For `--plan` it is always empty.
5. **The plan phase asks no plan agent in round 1** when `run.given` is set. It validates the given plan. The rest depends on `review`:

| | `needed` (`--plan`) | `done` (`--from`, plan was accepted) |
| - | ------------------- | ------------------------------------- |
| Validation finds errors | the plan agent repairs, as today | the run ends `failed` |
| Plan review | yes | no |
| Scoring and C3 | yes | no; the tier decided then stands |

6. **What a run keeps** is `approved.json` in its launch directory; `stop.md` owns it. Its field `given` belongs to this record: `{ files, placed, changes, open }`. File names in it are relative to `given/`, because `--from` copies that directory. So implementers of a run taken over still see the owner's lines. This record's code decodes it; a wrong one stops the launch.

What parts A and B mean for `--from`:

- The check at launch runs too. Its command also replaces the `suiteCheck` of the plan taken over. It judges the checkout's `HEAD`. If built slices are taken over, the slices start from another commit. Then `suite.head` is not the run's launch commit, and the baseline after the opening runs as today.
- `creates` is optional when a plan is read. An old plan without it is not judged by rule 2. With it, `stop.md` applies the rule at launch, to the slices that are not built yet.

## Order of the work

1. S-A1, S-A2. The cheapest money saved: $3.14 in run 7, and run 8 only existed because of it.
2. S-B1. Pure code, no model needed.
3. The free recon trial, then S-B2.
4. `--from`, with the entry slice S0 (`stop.md`).
5. S-C1 to S-C5.

S-A1, S-B1 and S-C1 all touch `types.ts`, `schemas.ts` and `prompts.ts`. Build them one after the other.

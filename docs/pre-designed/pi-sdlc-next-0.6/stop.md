# Stopping a run, and taking over an earlier one

Design record for pi-sdlc 0.6, written 2026-12-25 at `cc72310`.
Evidence: a study of ten real runs (not published) (cause 2, section 5), probes under the real pi 1.10.0 and pew 6.4.0, and the stored state of the ten real runs.

## Summary for approval

1. **Esc no longer ends a run.** pi-sdlc keeps it at once and asks nothing. One message says how to go on with it and how to end it.
2. To go on in the same pi: type `/reload` and choose `Resume`. Or start pi again in that session. Both were tried and work.
3. The main model is told that the run waits, and that it must not start it again or do its work by hand.
4. **`/sdlc-hybrid --from <run code>`** starts a new run from an earlier one that has ended.
5. It takes over the approved design, overview, tier, plan, rulings and accepted slices. No model is called for them.
6. You are not asked again. One exception: you changed files that the plan names. Then there is one question.
7. Accepted slices come from git: the partial branch, or your own branch if you merged them. The suite check runs on them before anything new is built.
8. The run writes the design and plan as data into its launch directory. pew's run files may be deleted.
9. Every run that ends early names the exact command. Resume stays the first choice where it is possible.
10. In the real runs this would have saved the second and third design of the same task: $8.50 and 32 minutes.
11. Only runs begun by 0.6 or later can be taken over. Size: 1 slice for Esc, 7 for `--from` (one of them shared with `--plan`).

## Decisions for the owner

| # | Question | Recommendation |
|---|---|---|
| 1 | After Esc: ask, with "keep" as default? Or keep without asking? | The design said: ask. **The owner chose on 2026-12-30: keep, without a question.** An unwanted run is ended in `/workflow`, after `/reload` or the next start of pi. Part A says what is built. |
| 2 | Your branch moved on, and accepted slices are not in it. Merge them for you, or stop and show the two git commands? | Stop and show the commands. Conflicts are then solved by you, with git, before the run. No real run needed an automatic merge. |
| 3 | You changed files that the plan names. One question, or a new plan review as well? | One question. The slices' own checks and reviews see the new files. A new review would cost $0.10 to $0.68 and could reject a plan that is half built. |

Marks: **[P]** measured or proven by a file. **[C]** read in the code, not run. **[U]** unknown.

---

## A. Esc

### What pew does today

Measured with whole runs and scripted models. The probe changed one thing: pi-sdlc set the run back to `interrupted` right after pew had stopped it.

| Question | Answer |
|---|---|
| What does Esc do? | pi aborts the tool call. pew sets the run to `stopped`, for good. It took 0.6 s. **[P]** |
| Can the run be set back while pi goes on? | Yes. It was `interrupted` 13 ms after pi answered. **[P]** |
| Does `/workflow` → Resume work then? | **No.** pew lists the run and offers Resume, but answers `Unknown workflow run … in the current project and Pi session`. It has dropped the run from its memory. **[P]** |
| Can the same pi process go on with it? | **Yes, after `/reload`.** pew then reads its runs from disk and offers `Resume`. Tried in a terminal. **[P]** |
| Is the resumed run right? | Same result as an undisturbed run. In a second probe with parallel slices also the same commit. Only the cut steps were asked again. **[P]** |
| Are worktrees and locks released? | The worktrees stay, as they must. pew's lock on the session moves with the reload. At the end no worktree, branch or worker process was left. **[P]** |
| Does the model start again by itself? | No. After Esc pi sends nothing. **[P]** |
| What does the model see later? | A failed call: `"state":"stopped" … "CANCELLED"`, with pew's file paths. Nothing says that the run can go on. In run 8 it then made a relaunch bundle for 48 minutes. **[P]** |
| Esc on a run that was resumed? | Nothing. It hangs on no call and works on. **[P]** |
| Esc while a question is open? | It closes the question. pew asks again. (0.5, README) |
| Do Stop and Delete in `/workflow` work right after Esc? | **No.** Stop answers `Cannot stop workflow …: the run is no longer available`, and Delete is not offered **[C]**. **[P]** |
| And after `/reload` or the next start of pi? | Yes. Both offer the run; choose `Skip`. Then Stop ends it for good, and Delete removes it. **[P]** |
| pi killed right after Esc? | The run is kept and completes at the next start. It was set back before pi had answered. **[P]** |
| "Abort workflow" in a run that was resumed? | It ends only the agent's turn. The run goes on: pew aborts a signal that the resumed run does not use. **[P]** |

### `/workflow` → Pause for a run in the foreground

It works today, without a change. **[P]**

- It takes hold when the current step has ended. An agent's step may take up to 45 minutes and is paid.
- While paused, no model is asked. pi stays busy.
- Resume in `/workflow` works at once, without `/reload`.
- Pause and then quitting pi: the next start offers the run. Pause and then Esc: kept, as below.

So: Pause if you can wait for the step. Esc if it must stop now, for example at a quota limit.

### Behaviour

After Esc there is no question. One message comes into the transcript, for the owner and the model. It starts no turn:

> The run add-a-context-flag (8229785e) waits. It is not over, and what it has finished is kept. To go on, type /reload in the session in which it was started, or start pi again there, and choose Resume. To end it, choose Skip there, then Stop in /workflow. Before that, neither Resume nor Stop works in /workflow.
>
> For the model: Do not start the run again, do not do its work, and leave its worktrees and branches alone, unless the owner asks for it. Until its session is loaded again, the tool workflow_stop answers "stopped" but does not end it.

It names the session because a clone of the session has the message, but not the run. The last sentence is there because pew answers `"state":"stopped"`, while the run stays `interrupted` **[P]**.

After Stop in `/workflow`:

> The run add-a-context-flag (8229785e) has ended.

It comes also for a run that has not worked in this pi, after `/reload` and Skip for example. The sentence then has the run code only.

After Esc in the first moment, before the run has begun:

> The run add-a-context-flag (8229785e) was stopped before it began. Nothing was done, and it cannot be resumed. To start it again, type /sdlc-hybrid with the task.

With part B a line follows there, if there is something to take over (`approved.json`): `Its approved design, its plan and its accepted slices can be used again: /sdlc-hybrid --from 8229785e`. Slice E1 does not print it, because the command does not exist yet.

### Rules

- **E1.** When pew reports `stopped` with the reason `CANCELLED` for a run of this session, pi-sdlc sets it back to `interrupted` at once. It waits for pew's last write first, as today (`quit.ts`, `isCut`). There is no 10-second limit any more. The message comes then, and the model's next request waits for it. A quit and leaving the session write the same message.
- **E2, E3.** Dropped with the question (decision 1).
- **E4.** `/new`, `/resume` and a fork after Esc keep the run too. In 0.5 they ended it.
- **E5.** Stop in `/workflow` stays final. The transcript then says that the run has ended.
- **E6.** "Abort workflow" in pew's dialog after a provider error is reported like Esc **[P]**, so the run is kept too. pew asks the model for an answer at once then; that request has our message already. The same holds for a run that was moved to the background; it hangs on no call, and its delivery is set back to `pending`.
- **E7.** If the run cannot be set back (pew wrote something else than expected), the text is: `The run … is over and cannot be resumed. Next time use /workflow → Pause, or quit pi.` With part B the `--from` line follows, if it holds.
- **E8.** Ctrl-C is held back only until the run is set back, no longer for 10 seconds.
- **E9.** When pi leaves a session and goes on (`/reload`, `/new`, `/resume`, a fork), it first waits for what a stopped run still does, and for a worktree that is being made for any run. Nothing stops pew's git for that, and a Resume that meets it fails **[P]**. It does not wait for the other work of a run that nobody has stopped: that may take hours, and pew stops it only after us. No new worktree is begun meanwhile. The wait ends after 10 minutes at the latest. A quit does not wait.
- **E10.** A run that is stopped before it has begun is over, and its launch is used up. A resumed run is not meant: it hangs on no call, and an abort does nothing to it **[P]**.

### Not chosen

| Alternative | Why not |
|---|---|
| Ask after Esc: *Keep it for later* or *End it* | It was the design's first choice. The owner wants no question (decision 1). |
| Reload by ourselves after Esc, so that `/workflow` works at once | It restarts all other extensions, background agents of your session among them, without being asked. |
| Catch the Esc key before pi and call pew's Pause | The current step would go on and cost money. pew offers no call for it. |
| Move the run to the background on Esc | It works on and costs money. |
| A flag `/sdlc-hybrid --resume` | It would do what `/reload` does. Can be added if `/reload` is not found. |

### Limits

- `/reload` loads the other extensions again too. Processes that they started run on, but the extension that comes back does not know them unless it takes care of that. **[P]** pew interrupts its other workflows that work in the session, and offers them with this one. **[C]** If background agents work in the session, wait for them or start pi again later.
- pi-web 1.202609.0 has its own `/reload` and shows an extension's lists in the browser. **[C]** It was not tried. **[U]**
- A quit during the making of a worktree in a large repository, then a quick Resume in a new pi: the old git still works, and the run fails. Seen with 60,000 files and Resume after 1 to 3 seconds, in 5 of 8 trials **[P]**. The README says to wait.
- Esc while pew still checks the launch, before there is a run: pew reports nothing, so no message comes, and the launch can still be used.
- This writes a state that pew thinks final. 0.5 does it already for a quit; `checks/real-pew` guards it for the pinned pew.

---

## B. Taking over an earlier run

### Which way is used when

| The earlier run | Use |
|---|---|
| waits (quit, crash, Esc, Pause), same version | **Resume.** It repeats nothing, and the slice at work goes on. |
| waits, but another version is installed | Install its version and resume. Or choose *End it* in the question that the resume asks, then `--from`. |
| ended `failed`, `human_stop` or `plan_rejected`; *End it*; Stop | `--from` |
| its files in pew were deleted | `--from` |
| `rejected` at the design approval | A new launch. Nothing was approved. |
| made its feature branch | Nothing. Merge that branch. |

### Behaviour

```
/sdlc-hybrid --from 8229785e
```

The code is the "run code" of the launch line, or the start of pew's run id. No task text and no other flag: task, tier and context files are those of the earlier run.

At launch one line says what is taken:

> Goes on from run 8229785e: design and plan as you approved them. Taken over: base (3ca4abb), left (997116f). Still to build: right, wire, docs. Your branch has 2 commits since; none changes a file of the plan.

Then the first open slice is built. No recon, design, overview, plan, plan review or tier question.

A run that ends early says so in its message:

> Go on with: /sdlc-hybrid --from 8229785e. It takes over the approved design, the plan and 2 of 5 slices, and asks nothing again. Remove the cause first.

### What is stored, and when

All in the launch directory `<agentDir>/pi-sdlc/launch/<nonce>/`. pew's `/workflow` → Delete does not touch it.

| File | Written | New? |
|---|---|---|
| `call.json` | at launch: task, version, run id | no |
| `context/`, `given/` | at launch: copies of the owner's files (`given/`: `start.md`) | no / `start.md` |
| `approved.json` | first after C1 and C2, with `plan: null`. Again when the plan is accepted and the tier is settled, in the same step as `tier.json`. | **yes** |
| `ledger.json` | after every ruling | no |
| `findings.json` | after a slice is accepted with an open blocker or major | **yes**, slice F6 |

```json
{ "format": 1,
  "launchHead": "<commit the plan was made on; the design, while there is no plan>",
  "input": { "task": "…", "slug": "…", "tierFloor": "standard" },
  "design": {}, "overview": "<text>", "tier": "critical",
  "plan": { "slices": [], "suiteCheck": "…" },
  "parallel": true,
  "given": null }
```

- `design` and `plan` have today's shapes and are read by today's decoders (`designValue`, `planValue`).
- `parallel`: the plan was reviewed for slices that are built at the same time.
- `given` belongs to `--plan` (`start.md`). This record only copies it.
- The copy that a `--from` launch makes has one more key, `takeover` (see "Resume").
- The biggest of the ten real runs would need about 70 KB. The limit is 1 MiB.
- Files in the launch directory are written to a temporary name and renamed, so a kill leaves no half file.
- A write that fails is one warning. The run goes on and does not offer `--from`.

**Accepted slices are not stored in a file.** Git has them. The partial branch is moved only after a slice has passed every gate. A second list could disagree with it.

### Which slices count as built

- *Start* is `launchHead` of `approved.json`. *Tip* is the partial branch, or your HEAD if that branch is gone or is contained in HEAD.
- A slice of the plan is **built** if a commit in `start..tip`, merges aside, has the subject `sdlc(<slug>/<slice>): …`. The machine writes this subject; an agent's commits are folded away.
- So a slice also counts if you merged or rebased it into your branch.
- Every other slice is built from its first attempt. What an open slice had in its worktree is not used.

Tried on the real runs with a script **[P]**:

| | Built | Your other commits | Changed files of the plan |
|---|---|---|---|
| run 3 → launch of run 5 | 5 of 8, all five that had been landed by hand | 3 | 10 → the question comes |
| run 7 → launch of run 8 (commit amended) | none | 1 | 0 → no question |
| run 8 → launch of run 10 | none | 0 | 0 → no question |

**How they are verified.** The command shows each taken commit. The suite check (`baseline`) runs on the tip before the first new slice, as it does on every run's start commit. The later slices, their reviews and the branch review of `majors.md` stand on it. What the machine cannot know: whether you changed a built slice afterwards. That is your commit, and you see it in the list.

### Where the new run starts

| Your HEAD and the partial branch | The new slices start from |
|---|---|
| no partial branch, or HEAD contains it | your HEAD |
| the partial branch contains HEAD (the usual case) | the tip of the partial branch |
| both have commits of their own | The launch stops and shows: `git switch -c <slug>-rest`, `git merge <partial branch>`, then the same command. |

- `run.launchHead` keeps its meaning: the commit every slice starts from. The checkout's HEAD goes into the new fact `callerHead`, which only finalize's look at the checkout reads.
- pew opens a worktree at the checkout's HEAD. If the start is another commit, the step that reads the worktree's HEAD first moves its branch forward to the start (`forwardCmd`, as stacked slices do today). No new step.
- The plan that runs is the stored plan **without the built slices**, and without `dependsOn` on them. So waves, the ladder, merges and finalize work as in any run.
- Paths that a ruling gave to an open slice (`scopeDelta` in the ledger) are added to it again.
- The run may move the partial branch from where it was at launch. After that the rules of 0.5 hold (`partial-branch.ts`).

### What is checked at launch

A new precheck, P15, and a change to P8. All of it is free, before any model is called. Every error says what to do.

| Check | If not |
|---|---|
| The code names one launch or run | no match, or the list of matches |
| If a later run already took this one over, the newest of them is used | the launch line says so |
| pew does not hold the run as one that can go on | `It can be resumed: open its session (pi --session <id>) and choose Resume. Or choose Skip and Stop it in /workflow, then use --from.` |
| `approved.json` is there and readable; `format` is known | `No design was approved in it`, `was begun by 0.5.0, which keeps no plan for this`, or `install <version>` |
| `launchHead` is a commit of this repository | `start pi in <repo>` |
| **P8** the feature branch is free | `The run made <branch>: its work is complete there.` |
| **P8** the partial branch may exist | — |
| something is left to build | `All 5 slices are on <partial branch>. Take them with git merge --ff-only …. Cleanup and the design files were not added.` |
| HEAD and partial branch fit (table above) | the git commands |
| the plan is valid under today's configuration (`validatePlan`) | the errors, `put the setting back` |
| a plan reviewed for one slice at a time is still built so | `set slices.maxParallel = 1` |
| `creates` (`start.md`): each path of an open slice is tracked at the start commit, or made by a slice of the plan | the missing paths |

- **The task text cannot change.** Text after `--from <code>` is an error: `The task is the earlier run's. For another task, launch without --from.`
- **Other settings** (models, ladder, reviews, limits) are today's. Built slices keep the reviews they had.
- **The tier** stands as decided, C3 included. `--tier` with `--from` is an error.
- **The repository's own check** (`start.md`, part A) runs at launch as always, on HEAD.

### What is asked

Nothing, unless files changed. A file is *changed* if the plan names it, it differs between `launchHead` and the start commit, and a commit that is not a slice of the run touched it. Then one checkpoint, `sdlc-take-over`, with the overview above it:

> Go on with the design and plan you approved? Your branch has changed 2 files since that the plan names: src/a.ts, src/b.ts.

- *Approve*: the run goes on. The plan is not reviewed again.
- *Reject*: the run ends `rejected`. No branch was touched. It says: `Launch the task without --from for a new design.`

If only the design was approved (`plan: null`), there is no question. The plan is made and reviewed as today, on today's code.

### Rulings, evidence, report

- `ledger.json` is copied. The new run's ledger starts with its entries, and question numbers go on. Implementers and the guardian see the decisions in force, as before. Open non-blocking questions are queued again.
- The guardian starts a new conversation, with the ledger as its seed.
- The design, the overview and the whole plan are evidence of the new run as well, so its archive and its committed files are complete.
- The reviews of built slices stay in the earlier run's evidence. The report names that run.
- `SdlcResult` gets `from: { run, slices: [{ id, commit }] } | null`. `slices` lists only what this run built. The message counts both: `5 slices accepted, 2 of them taken over from run 8229785e`.
- The report's table of requirements counts built slices as accepted. Usage is that of the new run alone.
- Open findings of built slices (`majors.md`) are read from `findings.json` and stay in the new result. The branch review looks at everything since `launchHead` of `approved.json`.

### Security

The stored plan is data that later runs commands: its checks go to a shell.

- **Who could have changed it?** Any process of your user. That includes the agents of an earlier run that had a shell. Such an agent could as well change your repository, your configuration or pi itself. A signature would not help, because its key would lie beside it. So this is a stated limit, as for `call.json`.
- The launch directory must be a real directory of your user with mode 0700. The files must be regular files of your user that nobody else can write, at most 1 MiB, and not reached through a link. The code of `launch-record.ts` is used for this.
- The decoders are strict. An unknown key, a broken value or a wrong slug stops the launch. Slug, ids and paths are checked before they stand in a command.
- Control characters are removed again before the overview or a path is shown.
- Only you can start it. The model cannot type the command, and the guard G1 replaces the arguments of the call by the recorded ones.
- The launch line shows what is taken over before it runs. The plan's checks are in the evidence and in the report, as today.

### Resume, waves, property tests

**Resume.** The command copies `approved.json`, `ledger.json`, `findings.json`, `context/` and `given/` into the new launch directory and adds what it found in git (`takeover`: earlier run, HEAD, start commit, built slices, changed files). The run reads these copies with journalled shell reads. So a resumed run needs nothing of the earlier one. If HEAD is not the one of the launch any more, the run fails before it opens a worktree.

**Another version.** `format` changes only when the shape does. A version reads the formats it knows. Therefore `--from` works across versions, where a resume does not.

**Waves.** Nothing changes. The open slices are packed as a plan of their own. The integration worktree is opened at the start commit.

**Property tests** (`machine-properties.test.ts`, each with a planted fault):

- P1: end a run at any step, take it over, end that one too, take it over again: the last one completes with the files of an undisturbed run.
- P2: no effect asks recon, design, brief, plan or plan review if a plan was taken over, and no agent gets a built slice.
- P3: every worktree starts at `launchHead`, whatever `callerHead` is.
- P4: `launchHead` differs from `callerHead` only if slices were taken over.
- P5: no effect writes to the caller's branch or checkout.
- P6: a run that made no feature branch never leaves the partial branch without a slice that it held at launch.

### Not chosen

| Alternative | Why not |
|---|---|
| Read design and plan from pew's evidence | You may delete it, and Delete is what the README recommends after a stop. |
| Fill the run's list of accepted slices and keep the whole plan | Finalize, waves and the report would need to know slices without worktrees. Leaving the built ones out of the plan changes none of them. |
| A file with the accepted commits, or marks in the commit messages | A second truth beside git; or our data in your history for ever. |
| Merge the partial branch by machine | See decision 2. |
| Always start at the old commit | Run 7 failed because of a fault in that very commit. |

### Left out

- A note of the owner for the open slices. Useful after `human_stop`, but no real run needed it.
- A slice that you finished by hand under another subject. It is built again, and its first test turn will probably fail. Commit it as `sdlc(<slug>/<slice>): …` and it counts.
- A slice that you reverted later still counts as built.
- Another tier or another task for a run taken over.
- Adding up the costs of both runs.
- Runs begun by 0.5 or older.
- If you take over a second time, the question about changed files comes again.

---

## Entry with a given plan

Shared with `--plan`. Agreed with `design-start`; the same text stands in `start.md`, "The common entry with `--from`". It is slice **S0**. The first way that is built builds it, so by the present order it comes with `--from`.

**The call** (`RunInput`, new optional keys). It carries paths, never contents.

```ts
repo?: string;                                   // top level of the checkout; 0.6 always sets it
suite?: { command; head; verdict };              // start.md, part A
plans?: { path: string; bytes: number }[];       // --plan
from?: { path: string; bytes: number; run: string }; // approved.json in the NEW launch dir; run: nonce of the earlier one
// `plans` and `from` exclude each other
```

**The design phase** has one branch, after `launch-head` and `languages`: nothing given = recon as today; `plans` = the plan check; `from` = the reads of part B. Each way sets the same facts as today (`design`, `overview`, `tier`, `launchDir`) and one new one:

```ts
given: { plan: TddPlan; review: "needed" | "done"; built: string[] } | null
```

**The plan phase**, if `given` is set, asks no plan agent in round 1 and goes to `validatePlan`:

| | `needed` (`--plan`) | `done` (`--from`) |
|---|---|---|
| errors | the plan agent repairs, as today | the run ends `failed` |
| plan review | yes | no |
| scoring and C3 | yes | no, the tier stands |
| `run.plan` | the plan | the plan without `built` |

After that, opening, baseline and all later phases are the same code. The baseline is left out only if `suite.head` is `run.launchHead`. With `from` and a stored `plan: null`, `given` is null and the plan phase is today's.

---

## Acceptance criteria

**Esc** (real pi and pew, `checks/real-pew`, unless marked *unit*)

- **AC-E1** Esc while an agent works, in a terminal: the message comes, and the state is `interrupted`. `/reload`, Resume: `completed`, with the commit of an undisturbed run, and only the cut step asked twice.
- **AC-E2** The same when Esc is pressed again and again.
- **AC-E3** The owner ends the kept run as the message says: `/reload` (or the next start), Skip, Stop in `/workflow`: `stopped`. A quit after that leaves it `stopped`, and the next start offers nothing. Before the `/reload` neither Resume nor Stop in `/workflow` changes the run.
- **AC-E4** SIGKILL right after Esc: the next start offers the run, and it completes.
- **AC-E5** Ctrl-C twice, SIGTERM and a closed window leave the run `interrupted` (0.5's tests, unchanged).
- **AC-E6** Esc, then a quit 11 seconds later, and Esc, then `/new`: `interrupted`. (Both tests say `stopped` today.)
- **AC-E7** After Esc the next request to the main model holds the sentence `Do not start the run again`. Without an owner's message no request is sent.
- **AC-E8** Stop in `/workflow`: `stopped`, and the model's next request says that the run has ended. (With part B: the `--from` line too.)
- **AC-E9** (*unit*) pew's record looks different from what E1 expects: nothing is written, and the text of E7 is shown.
- **AC-E10** Pause during an agent's step, then each of Resume, quit, Esc: the run completes, and no agent is asked twice.
- **AC-E11** Esc while pew makes a worktree with a slow git, `/reload` at once, Resume: the worktree is made once, and the run completes. The same for a run in the background, without Esc.
- **AC-E12** `/reload` while a run in the background waits for an agent that never answers, or is paused: pi does not hang.
- **AC-E13** Esc before the run has begun: the message of E10, and a second call with the old arguments starts nothing.

**`--from`**

- **AC-F1** After C1 and C2 `approved.json` holds design, overview, tier and `plan: null`. After the tier record it holds the plan and the final tier.
- **AC-F2** A run that ends `failed` in slice 3 of 4 names the command. That command completes with the same files, and recon, design, brief, plan, plan review and the slices 1 and 2 are asked nothing.
- **AC-F3** AC-F2 holds after `/workflow` → Delete of the earlier run.
- **AC-F4** HEAD has a commit that touches no planned file, nothing is built: no question, and the slices start from HEAD.
- **AC-F5** HEAD has a commit that touches a planned file: one question with its name. *Reject* gives `rejected`, and all branches are as before.
- **AC-F6** Slices rebased into HEAD, partial branch deleted: they count as built.
- **AC-F7** HEAD and the partial branch have both moved: the launch stops with the two git commands. After them the same command starts.
- **AC-F8** Each row of the check table has a test that sees its text, and no message is sent to the model.
- **AC-F9** A run that is `interrupted` or `running` is refused, with its session's id.
- **AC-F10** `approved.json` with a link in its path, a foreign owner, write permission for others, a size over 1 MiB, an unknown key, an unknown `format` or a slug that is no slug: refused, and no command is run with a part of it.
- **AC-F11** A path given by a ruling to an open slice may be changed by it in the new run.
- **AC-F12** In the new run an implementer's prompt holds the decisions in force of the earlier one.
- **AC-F13** The new run is ended and taken over: slices of all three runs are on the feature branch, once each.
- **AC-F14** The taken-over run is killed at any step and resumed: the same end as without the kill, also if the earlier launch directory is gone.
- **AC-F15** The partial branch is gone after `completed`, and no worktree is left.
- **AC-F16** A plan taken over whose slices run in one wave: the wave's merges stand on the start commit.
- **AC-F17** Open majors of a built slice are in the new result (after `majors.md` is built).

## Work

| Slice | Content | Files | Size |
|---|---|---|---|
| **E1** Esc | rules E1 to E8, the texts, the README part | new `core/stopped-run.ts`; `adapter/quit.ts`, `adapter/activate.ts`, `adapter/workflow.ts`; `test/quit.test.ts`, `test/activate.test.ts`, new `checks/real-pew/esc.test.ts`; README, `docs/runtime-facts.md` | small |
| **S0** entry | the section above, `callerHead` | `core/types.ts`, `core/schemas.ts`, `core/launch.ts`, `core/state.ts`, `core/open-slice.ts`, `core/phase-plan.ts`, `core/phase-finalize.ts` | small |
| **F1** keep | `approved.json`: form, decoder (the ledger's too), both writes, whole-file writes | new `core/approved.ts`; `core/decode.ts`, `core/phase-design.ts`, `core/phase-plan.ts`, `adapter/interpreter.ts` | medium |
| **F2** launch | `--from`, finding the run, git facts, P15 and P8, the copies, the launch line | new `core/take-over.ts` (pure verdict), new `adapter/take-over.ts`; `core/launch-args.ts`, `core/precheck.ts`, `adapter/command.ts`, `adapter/launch-dir.ts`, `adapter/launch-record.ts` | large |
| **F3** run | the reads, the question, the filtered plan, rulings, partial branch, guardian's list of accepted slices | `core/phase-design.ts`, `core/phase-plan.ts`, `core/partial-branch.ts`, `core/consult.ts` | medium |
| **F4** telling | the command at each early end and in the version question; `from` in result and report | `core/machine.ts`, `core/state.ts`, `core/report.ts`, `core/cannot-continue.ts`, `adapter/workflow.ts` | small |
| **F5** whole | property laws, runs under the real pi and pew, README, runtime facts | `test/support/ac4-properties.ts`, `test/support/sim.ts`, new `checks/real-pew/from.test.ts` | medium |
| **F6** findings | `findings.json`; after `majors.md` rule F2 | `core/phase-slices.ts`, `core/slice-barrier.ts`, `core/take-over.ts` | small |

Order: E1 at any time, alone. S0, F1, F2, F3, F4, F5. F6 when `majors.md` is built. F1 can ship before the rest: runs begun with it can be taken over by a later version.

**What most likely goes wrong.** The commit subjects are the only sign of a built slice. If the format in `slice-attempt.ts` is changed, slices are built twice. F2 therefore takes the subject from one shared function, and a test runs a real commit through both sides.

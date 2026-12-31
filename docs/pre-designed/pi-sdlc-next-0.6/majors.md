# Open findings, the review of the whole branch, and three smaller causes

## Summary for the owner

1. The ten real runs passed 21 different major findings without telling you. I checked each: all 21 were true.
2. **Every run lists its open findings** in the result and at the top of its message, whatever the tier.
3. **A fix turn gets all majors that the failed attempt's reviews found**, not only the blockers. Three of the 21 were known and not passed on.
4. **At `critical`, one agent reviews the whole branch** before the feature branch is made. It can run the program.
5. What it confirms gets **one** fix turn, all checks again, and **one** closing look. Then the run ends. There is no loop.
6. `completed` never stands over an open blocker: such a run ends `human_stop`, with its feature branch.
7. This costs about $3.50 to $13 and 20 to 70 minutes per critical run, about half of what the run cost before.
8. **A test file outside the slice** no longer stops the run to ask you. The guardian decides, the reviewer sees the whole edit, the result names it.
9. **A checkout that moved** is a warning, not a failure. The run ends `completed`.
10. **Keeping the verdict of an unchanged chunk is dropped.** It would have saved $2.00 of $84.65.
11. No new setting is needed. You decide three things: section 9.

Marks: **[P]** proven by a file or a command, **[I]** inferred, **[U]** unknown.
"Run 1" to "run 10" are the ten real runs of December 2026, from a study that is not published.

## 1. What the runs show

### 1.1 Majors left open by a pass

Counted from the evidence files `review:<gate>:<slice>:<attempt>` of the accepted attempts. **[P]**

| Run | Reports of a major | Different defects | Minors | Now |
|---|---|---|---|---|
| 2 | 3 | 2 | 1 | 1 shipped and fixed 4 days later, 1 still open, cannot happen today |
| 3 | 4 | 3 | 20 | 1 fixed by hand, 2 test gaps mostly open |
| 5 | 3 | 3 | 15 | 1 closed by a later slice of the same run, 2 test gaps open |
| 9 | 2 | 2 | 12 | 2 open |
| 10 | 16 | 11 | 43 | 11 fixed by hand the same night |
| 1, 4, 6, 7, 8 | 0 | 0 | 0 | – |
| **all** | **28** | **21** | **91** | |

- 10 of the 24 accepted slices had a major in their last final review, one more in its pre-review.
- **All 21 were true.** I checked them against the code, by running it, or against the later fix. 10 are defects in code, texts or checks. 11 are gaps in tests or weak code that no typed caller can reach.
- Examples: in run 2 a long code fence hid the decision from the owner (I ran that version). In run 10 a check for leaked secrets could pass on a real leak.
- An odd major exists too: in run 10 one review that failed said "the review chunk and the checked-out file disagree". So a rule must allow "this finding is wrong".
- The reviewer's grading is not stable. The same gap was major at attempt 0 and minor at attempt 1.
- Minors are 91. They must not start any work.

### 1.2 Known, but not told to the fixer

When a review has a blocker, the fix prompt gets the blockers only (`blockingFindings`, `src/core/gates.ts`). **[P]**

- Five final reviews failed in the ten runs. Beside their blockers they held 14 reports of majors. The fixer saw none.
- Three of the 21 open defects were among them. They were found again at the next attempt and stayed open.

### 1.3 The review of a whole branch, done by hand

Run 10, the night after. **[P]**

- One agent, the whole diff (182 KB), the design, six pointed questions, and a shell. 30 minutes, $6.34.
- It found 3 blockers and 3 majors. The 25 calls of the final review had not seen them. Two of them sent a real secret to the wrong place.
- It found most of them by **running** the program with false secrets. The reviewers of pi-sdlc have no shell.
- A second round found one more blocker that had been there before. A third and a fourth found little. So one review does not find everything, and more rounds find less.

In this repository, the same kind of review before a release:

| Reviewed | Diff | Cost | Time | Had to be fixed first |
|---|---|---|---|---|
| package 2B-1 | 119 KB | $3.11 | 10 min | 1 major |
| 0.4.0 | 873 KB | $7.49 | 23 min | checks of parallel slices disturb each other |
| 0.5.0, one half | 1.7 MB in all | $6.59 | 28 min | the update ends a working 0.4 run |
| ai-sandbox, run 10 | 182 KB | $6.34 | 30 min | 3 blockers, 3 majors |

The price depends little on the size: $3 to $7.50.

## 2. A and B: open findings, and one review of the whole branch

### 2.1 In plain words

A slice passes as today: only a blocker or `fail` stops it. Its majors are now remembered, also when the attempt fails later for another reason and the gate that found them does not run again.

When all slices are in and the cleanup is done, a critical run asks one fresh agent to read the whole change. It gets the list of remembered majors and says of each: still true, closed, or wrong. It adds what it finds itself. If blockers or majors are left, one agent gets them all in one turn and repairs what it can. All checks run again. One more fresh agent looks at the repair. What is still open then is written into the result.

At `low` and `standard` there is no such review. The remembered majors are listed.

### 2.2 Rules

**Words.** A *finding* here is a `blocker` or a `major`. Minors stay in the evidence, as today. A finding is `open`, `closed` (no longer true in the final code) or `wrong` (never was a defect).

**F1. More in the fix prompt.** When a gate fails, the fix prompt carries its blockers, then the majors of **all** chunks of **all** gates that ran in that attempt, passing ones too, in the order the gates ran. An attempt that fails for another reason after its reviews (a commit hook, a red check on the merged tree) gives its fix their majors in the same way. The attempt's state keeps them (`Where.left`). They are told once, to the fix that follows that attempt; a slice that begins again from scratch has none. They stand under two headings: "Why the attempt failed" and "Also found: fix what is right". The failure's kind and signature stay as they are (blockers only), so the ladder climbs as today.

**F2. What a run remembers.** For each accepted slice and each gate: the blockers and majors in the evidence of that gate's **last** run, whichever attempt it was.

- *Why not the accepted attempt alone:* `pre_review` runs at the first attempt only. When that attempt failed later, its majors were in no result, and nobody was told.
- A finding from a gate that has not run in the accepted attempt is still `open`, with `earlier: true`. The message and the report say that it is from an earlier attempt and that nobody has looked at it again since: it may be fixed.
- Of such a gate only the **majors** count. Its blockers were the reason of the fix that followed, and every gate after it had to pass. To list them would contradict what `completed` is to mean (F9).
- A slice that began again from scratch threw its work away, so only the runs since then count. The evidence label ends with the attempt's number and `run.restarts` holds the number of the attempt that began again: runs with a smaller number are left out. No other label is needed.

This is worked out from `run.evidence`, `run.slices` and `run.restarts` by one pure function, `openFindings(run)`. Ids are `F1`, `F2`, … in the order of plan, gate (in the order of their last runs), chunk.

**F3. When the branch is reviewed.** At tier `critical`, always, also for one slice. Place: in finalize, after the cleanup (committed, discarded or skipped) and before the artifacts and the feature branch.

**F4. Who.** The model of the role `finalReview` at the run's tier. A new step `branch_review` with its own instructions. Tools: those of the final review plus `bash`, without `edit` and `write`. Time limit `timeouts.implementMs` (45 min), since the hand review took 30. It works in the worktree that holds all slices.

**F5. What it leaves behind is thrown away.** After it, the machine reads the checkout and resets it to the commit before, with the guard that the cleanup has. Nothing a reviewer did reaches the branch.

**F6. What it answers.**

```
{ earlier: [{id, state: "open" | "closed" | "wrong", why}],
  findings: [{severity, file, message}],
  notRead: [path] }
```

An id it leaves out counts as open. An unknown id is ignored. A path in `notRead` becomes one warning.

**F7. The one fix turn.** It runs if a finding is open. All open findings go into one turn, worst first.

- Step `fix`, model: the last rung of the tier's ladder. There is one try, so it is the strongest.
- Scope: files and tests of all slices, as for the cleanup.
- Then the gates of the cleanup, in their order: checkout, scope, every slice's check, the suite check, staged paths, commit `sdlc(<slug>): fixes of the branch review`.
- Any failure discards the turn, with a warning. All its findings stay open. There is no second try.

**F8. The closing look.** Only after a committed fix. A fresh agent of the same step gets the findings, the commits before and after the fix, and one question: is each closed, and did the fix break something or weaken a test? Its new findings are added as open. Nobody works on them.

**F9. The end.**

| Open at the end | Status | Feature branch |
|---|---|---|
| nothing | `completed` | made |
| majors only | `completed`, the message begins with them | made |
| a blocker | `human_stop`, the message begins with it | made |

**F10. An agent that fails** (`AGENT_FAILED`, `AGENT_TIMEOUT`, `RESULT_INVALID`, after pew's retry) does not fail the finished run.

- The review fails: nothing is fixed, the remembered findings stay open, and the message says "The branch was NOT reviewed as a whole".
- The closing look fails: the fix stays, its findings stay open with "a fix was committed, nobody has judged it".

**F11. The bound.** A run has at most two `branch_review` agents and one fix turn after its last slice. The number is fixed in code.

### 2.3 Where it stands among the checks and branches

- The last suite check always ran on the very tree that becomes the feature branch: that of the last slice, of the cleanup, or of the fix. Only the artifacts commit (texts) comes later.
- The partial branch exists all the time and holds the accepted slices. It does not get the cleanup or the fix, as today. If the run is stopped during the review, nothing accepted is lost.
- A run without a suite check has the slices' checks only, as today.

### 2.4 What the reviewer sees

The prompt holds:

- the task, and the paths of `overview.md`, `design.md` and `ledger.md`
- the slices with goal, `covers` and check; the suite check
- the launch commit and the last commit
- the remembered findings, worst first, at most 40 (those beyond stay open, with one warning)
- the tamper flags of the accepted attempts, and the test files added by a ruling (section 3)

The diff itself is not in the prompt and is **not** cut into chunks. The agent reads it with git, file by file, and names what it did not read. So a diff larger than a review chunk needs no rule. Run 10's diff is about 50,000 tokens **[I]**.

`steps/branch_review.md` asks what a slice reviewer cannot answer:

1. Do the parts fit? Follow each name, format and rule from the slice that writes it to the slice that reads it.
2. Run it: the normal way, then the worst misuse that the checks accept. Use false data, never real secrets.
3. Which input passes every rule and still gives something weaker or unsafe?
4. What was covered before and is not now? What changes for someone who already uses it?
5. Which text says more, or something else, than the code does?
6. Take each requirement once from end to end.
7. Do commit messages or comments carry private paths or plan ids?

It begins with the command that sets the worktree to the last commit (a resumed run may find the leftovers of a cut one).

### 2.5 Result, report, texts

- `SdlcResult` gets two fields:
  - `findings`: `[{id, severity, state: "open" | "wrong", from, earlier, file, message, why}]`, open ones first, at most 30, `message` cut at 600 bytes, at most 24 KiB. When the whole result would be over its 96 KiB, `sealed` (`core/state.ts`), which every end passes, leaves findings out from the end, then warnings, then the lists of checks, evidence labels, worktrees and slices. The message says what is missing. Only a run of many slices comes there.
  - `branchReview`: `"none"`, `"done"` or `"failed"`.
- Every end of a run fills `findings`, also `failed` and `human_stop` with a partial branch.
- The message of a finished run:

```
Feature branch sdlc/x: 5 slices accepted, cleanup committed.
OPEN: 1 major finding. Read it before you merge.
- F3 major README.md: The V10 bullet says the opposite of what the validator does …
1 earlier finding was judged wrong: F5.
```

  At most ten findings, one line each. Then "… and N more", and where they are: in the result's `findings`; or, when that list is cut too, in the archive's `report.md`; or, without an archive, in the run's evidence.
- `report.md` gets `## Findings`: all with state and reason, and the number of minors. There is a report only with `artifacts.archiveDir`, and only of a run that finalize brings to its end.
- `steps/final_review.md`, `pre_review.md` and `audit.md` say today "majors and minors on a `pass` are recorded, not acted on". New: "a major on a `pass` is told to the owner; a minor is only recorded".

### 2.6 What it costs

| Run | Cost then | Review | Fix | Look | Added |
|---|---|---|---|---|---|
| 2 | $2.89 | $2 | $0.50 | $1 | about $3.50 |
| 5 | $13.64 | $3 | $1 | $1.50 | about $5.50 |
| 9 | $7.80 | $3 | $0.50 | $1.50 | about $5 |
| 10 | $30.44 | $6.30 | $4 | $3 | about $13 |
| all four | $54.77 | | | | **about $27, half again** |

Estimates **[I]**, from the measured prices in 1.3, the nine cloud fix turns of the runs (median $0.49, highest $1.34) and the repair by hand after run 10 ($6.47 for majors and minors). Time: 10 to 30 min, 5 to 27 min, 5 to 11 min.

Against that: after run 10, 14 hours and up to $59 by hand, much of it for gaps of the given spec.

### 2.7 Why not something else

| Option | Why not |
|---|---|
| Only list the majors | Free, and done for every tier. Alone it would leave run 10's leaks unseen: no slice review had them. |
| A fix turn per slice for each major | Run 10: five fix turns and all reviews again, about $13 and over an hour. Each new review finds new majors, so it has no natural end. A later slice may close a major by itself (run 5). |
| A question to the owner | His answer changes nothing that he cannot do with the branch in hand. The question would hold a finished run, in run 3 for a night. |
| The adjustment slice | It needs the guardian, a plan, a plan review and the ladder, and has room for one slice of 8 files. Too much for a list of small repairs. |
| More rounds | By hand, rounds three and four cost $7 and found one major. |

### 2.8 Limits

- All runs with reviews were `critical`. For `low` and `standard` there are no numbers **[U]**.
- That the automatic review finds what the one by hand found is **[I]**. Section 8 begins with a trial.
- A finding in a file outside all slices, or in a commit message, cannot be fixed in the run. It stays open and is listed.
- The reviewer may call a true finding wrong. That is why `wrong` is in the result with its reason.
- `review.tamper = "fail"` does not cover the fix turn, as it does not cover the cleanup. The closing look is asked about it.

## 3. C: a test file outside the slice

### 3.1 In plain words

A slice changes a message, and a test file that is not on its list still expects the old one. Today a critical run stops and asks you. This happened four times in the ten runs (run 3: q1, q3, q16; run 5: q6). It was always one test file. You approved three, the fourth waited when the machine was shut down. **[P]**

Now the guardian decides, and the edit is shown whole to the reviewer.

### 3.2 Rules

**T1. The condition**, all checked by code:

1. A worker's blocking question, not a queued one.
2. The ruling needs scope and nothing else: `needsScope` is set, the four other flags are not, the guardian's rank is 1 or 2, `escalate` is false.
3. Every path it adds has the role `test` **and** matches `review.testPathMarkers` by itself. The slice's own list does not count.
4. It stays within `guardian.maxAddedPaths` (2), as every S2.
5. The plan has a suite check.

**T2. The route.** Such a ruling stays an S2 in the ledger, the report and the later prompts. But `humanAt.shift1` (default `never`) decides who answers, not `humanAt.shift2`. An owner who wants every such question sets `humanAt.shift1 = "critical"`.

**T3. Which slice broke it?** Each slice starts from a commit on which the suite check passed. So a suite test that is red now was broken by this slice. That is why condition 5 is there. The code does **not** prove that the named file is red: in run 5 a slice before had broken the type check, which was not in the suite. That is no harm, because the protection is T4.

**T4. Nobody weakens a test unseen.** For a test file that a ruling added, at every tier and whoever decided:

- The review chunk shows **every** line of its diff. Today it shows only lines with a marker. In run 3 the reviewer saw 1 of the 24 lines of the file that q1 had allowed, and 2 of 8 for q3. **[P]**
- The chunk's note names the ruling: `added to the slice by q1`.
- `final_review.md` and `pre_review.md`: an edit that goes beyond the ruling, or makes an assertion say less without need, is a blocker.
- Tamper flags work as today.
- The branch review gets the list of these files.

**T5. You see it afterwards.** One warning per ruling that T2 kept from you: `q3: slice config-scorer changed packages/pi-sdlc/test/hook.test.ts, a test file outside its plan (decided by the guardian)`. The table of shifts has its row, as today.

### 3.3 Limits

- A project that keeps its tests beside the code without a marker in the name gets no help. The question goes to the owner as today.
- Left out: a proof that the old test fails with the new code. It needs a suite run with the old file put back, and a restore that survives a cut. It would prove the reason for the edit, not that the edit is good.

## 4. D: keep the verdict of an unchanged chunk. Dropped

**It is not sound.** A reviewer opens other files. In run 10, slice `options-wiring`, four of seven chunks failed because of a gap in the file of **another** chunk. Their own text did not change, but their verdict had to. A pass can turn the same way when another chunk changes. Only a pass could be kept at all, and only as a guess.

**It is not worth it.** Prompts compared in all ten runs **[P]**:

| Case | Chunks reviewed again | Same text | Of these passed before | Saved |
|---|---|---|---|---|
| run 1, `path-validate` | 1 | 1 | 1 | $0.31 |
| run 3, two slices | 3 | 0 | – | $0 |
| run 10, `validate-core`, `emitter` | 4 | 0 | – | $0 |
| run 10, `options-wiring` | 7 | 6 | 2 | $1.69 |
| **all** | 15 | 7 | 3 | **$2.00 of $84.65** |

The study's "at most $6.66" shrinks to $1.69. And the second look at two unchanged chunks of `options-wiring` found two new, true majors.

Look again if reviews of unchanged, passed chunks cost more than a tenth of ten runs.

## 5. E: the checkout moved during the run

### 5.1 In plain words

The run works in its own worktrees, from the commit it started at. When you commit on main in the meantime, the feature branch is still right. Run 5 ended `failed` for that, with all six slices accepted.

### 5.2 Rules

- **M1.** Finalize reads your checkout as today. A change, or a read that cannot be trusted, is one **warning** and nothing else. The run goes on and may end `completed`.
- **M2.** The run's worktrees and their branches are removed as in any completed run. The feature branch holds all of it, and the removal touches only the run's own worktrees. This drops the rule "every worktree is kept".
- **M3.** The warning says what to do: `your checkout moved during the run: HEAD from <a> to <b>. The feature branch starts at <a>: rebase it or merge it.` For files: `your checkout has changes that were not there at the start: <paths>. The run did not need them; look whether they are yours.`
- **M4.** Unchanged: before the first worktree opens, a moved HEAD fails the run (little is lost). For an adjustment slice it sends the items to the backlog.

### 5.3 Limits

- The run does not rebase. That can conflict, and it is your branch.
- A worktree that cannot be removed still ends the run `failed`. No real run had that.

## 6. Resume, waves, property tests

**Resume.**

- The new steps are ordinary effects with labels of their own: `branch_review:-:0`, `branch-head:-:0`, `branch-reset:-:0`, `branch_fix:-:0`, the checks and the commit `branch-fix-…:-:0`, `branch_review:-:1`, and the evidence `review:branch:-:0` and `:1`. A resumed run takes over those that ended.
- The effect's `subject` for both agents is the commit it judges and the list of findings.
- The commit uses `commitOnce`, so a cut commit is not made twice.
- What finalize knows stands in `Fin`: the findings with their states and `branchReview`. The state guard checks them.
- A run begun by 0.5 is not affected: 0.6 asks what to do with it, as with every other version.

**Waves.** Nothing changes. The review runs after the last wave, in `tipWorktree(run)`, which is right for stacked slices and for the integration branch. A slice that began again counts with the reviews since then (F2). A test file added by a ruling that two slices edit is a merge conflict, handled as today.

**Property tests** (`test/support/ac4-properties.ts`, with a planted fault for each):

- P1: no result is `completed` with an open blocker in `findings`.
- P2: at most two `branch_review` agents and one `branch_fix`; none below `critical`; none before the last slice is accepted.
- P3: every major of a gate's last run on an accepted slice since the slice last began, and every blocker of its accepted attempt, is in `findings` and nothing else is, or a branch review called it `closed`. The oracle reads the reviewers' answers, and takes the last red turn as the beginning. Planted faults: a major is missing; one of a gate that ran in an earlier attempt only is missing, or not marked; the message does not mark it; one that a later run of its gate did not repeat is listed; the blocker of an earlier attempt is listed.
- P4: between the last commit (artifacts aside) and the feature branch no agent leaves a change: after each `branch_review` comes a reset.
- P5: another answer about the owner's checkout changes the warnings only.
- P6: a ruling routed by T2 adds nothing but marked test paths.

`sim.ts` answers the new steps: by default no findings, in the generator random findings, states, failures and lost ids.

**Settings.** No new one is needed.

- `steps.branch_review` joins the family `steps.<step>`, for an owner who wants his own instructions. It is optional: absent means the package's file. The module writes it only when it is set, so that a working 0.5 run can still read `config.json`.
- The model comes from `finalReview` and `ladder`.
- `reviews.<tier>` stays the list of slice gates.

## 7. Acceptance criteria

**Findings and branch review**

- AC-1: a gate with a blocker in chunk 1 and a major in the passing chunk 2 gives a fix prompt with both, under the two headings. The failure's signature equals that of the blocker alone. A major of a gate that passed before is in the prompt too, also when the commit or the merged tree is what failed.
- AC-2: a `standard` run whose accepted attempt has a major ends `completed`, with the major in `findings` as `open` and in the message's second part, and with `branchReview: "none"`.
- AC-3: a major of a failed attempt that a later run of the same gate does not repeat is not in `findings`. One whose gate did not run again is, as `earlier`; a blocker of such a gate is not.
- AC-4: a `critical` run asks `branch_review:-:0` after the cleanup and before the artifacts, in the worktree of the last slice, and with waves in that of the integration.
- AC-5: a review without open findings leads to no fix, no second review, and `completed`.
- AC-6: one open major leads to one fix turn, then each slice's check, the suite check, the commit and one closing look. If the look says `closed`, `findings` is empty.
- AC-7: a red check after the fix resets the branch to the commit before, warns, and leaves the finding open. No second fix turn comes.
- AC-8: a blocker that is open at the end gives `human_stop`, `featureBranch` set, `partialBranch` null, and the partial branch deleted.
- AC-9: a review agent that fails twice gives `completed`, `branchReview: "failed"`, and the sentence in the message.
- AC-10: an id the reviewer left out stays open. A finding it calls `wrong` is in `findings` with its reason and not in the fix prompt.
- AC-11: a file the reviewer wrote or committed in the worktree is not on the feature branch (real git).
- AC-12: the `branch_review` child has `bash` and has neither `edit` nor `write`.
- AC-13: 60 findings with long texts give a valid result below 96 KiB, and the message says how many more there are.
- AC-14: a run that is cut at each new step and resumed ends with the same result and pays no recorded agent again.

**Test files**

- AC-15: the rulings q1, q3 and q16 of run 3 and q6 of run 5, taken from their ledgers, are answered by the guardian at `critical`, recorded as S2, and give one warning each.
- AC-16: the owner is asked as today if one thing differs: a path with role `file`, a path without a marker, `changesDesign` set, `escalate` set, three paths, or no suite check. Also with `humanAt.shift1 = "critical"`.
- AC-17: the review chunk of a test file added by a ruling holds every line of its diff and the ruling's id. A planned test file is cut as before.

**Checkout**

- AC-18: a HEAD that moved during the run gives `completed`, the feature branch, no kept worktrees, and one warning with both commits. The same holds for uncommitted files and for a read that failed.

## 8. Order of work and files

0. **Trial first, about $7.** Run the instructions of 2.4 as one agent on what run 10 left (`7be31d7..817f2d1` in ai-sandbox), without telling it what is known. Go on if it finds at least one of the two leaks: a credential and a route with the same name, or the real key behind an `env://` credential. If not, build steps 1, 2, 4 and 5 and bring the numbers back to the owner.
1. **F1, F2, listing** (all tiers): `core/gates.ts`, `core/slice-review.ts`, `core/prompts.ts`, new `core/findings.ts`, `core/types.ts`, `core/schemas.ts`, `core/state.ts`, `core/report.ts`, `core/phase-finalize.ts` (message), `steps/{final_review,pre_review,audit,fix}.md`.
2. **E**: `core/phase-finalize.ts`. It removes code.
3. **The branch review**: new `core/branch-review.ts`; `core/phase-finalize.ts` (the chain of the cleanup's gates is used by two jobs); `core/{steps,types,schemas,decode,config,prompts}.ts`; `adapter/interpreter.ts` (time limit); new `steps/branch_review.md`; `modules/pi-sdlc.nix`.
4. **C**: `core/guardian.ts` (`route`), `core/consult.ts`, `core/review-chunks.ts`, `core/slice-review.ts`, `steps/{guardian,final_review,pre_review}.md`.
5. **README**: phases 4 and 6, "Keep the checkout unchanged", the routing table, the table of who answers, "The ledger and the report", upgrading from 0.5.

Tests go with each step: `machine-finalize`, `machine-properties` with `ac4-properties` and `sim`, `guardian`, `consult-machine`, `review-chunks`, `report`, `types-schemas`, `config`, `steps-policy`, one run in `e2e`, and the module checks.

`stop.md` and `start.md` may also change the result, the state and finalize. Steps 1 and 2 should land first.

## 9. What the owner decides

1. **Is the review of the whole branch worth about half of a critical run's price, with a shell for the reviewer?** Recommended: yes, at `critical` only. It is the one thing that could have found run 10's leaks. The shell gives it no more than every implementer has.
2. **May a finished run with an open blocker end `human_stop`, although its feature branch is there?** Recommended: yes. Then `completed` means that nobody knows of a blocker. Open majors stay `completed` and stand at the top of the message.
3. **May the guardian allow edits of test files outside a slice at `critical` without asking you?** Recommended: yes, with the full diff for the reviewer and a warning for you. `humanAt.shift1 = "critical"` brings the question back.

## 10. Left out

- A branch review at `low` and `standard`: no data yet.
- Acting on minors.
- Merging findings that say the same. The branch reviewer does it by reading.
- Fewer slice reviews because a branch review follows. Worth a look once there are runs with both.
- Another meaning of `failed` for a worktree that cannot be removed.

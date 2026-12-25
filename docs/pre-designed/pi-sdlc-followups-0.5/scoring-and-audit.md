# Scoring follow-ups F1, F2, F4, F5, F6: what to build and what not

Stream S of `decisions.md`. Written 2026-12-25 against `3381597` (0.4.0 plus the 0.5 decisions).

## Overview for the owner

After a plan is approved, pi-sdlc **scores** the planned files with fixed rules and gets a tier: `low`,
`standard` or `critical`. If that disagrees with the design's tier across the critical line, you get one
yes/no question (`sdlc-confirm-tier`). Five follow-ups were open. The recommendation:

| item | what it is | verdict |
|---|---|---|
| **F4** | count how often that question is asked, warn above 20 % | **build in 0.5**, small, no model call |
| **F4b** (new, found on the way) | the question says what the rules could *not* see | **build in 0.5**, a few lines |
| F1 | a second model that may only raise the tier | later, when F4's records show a miss |
| F2 | scoring each slice's diff again | later, no real case found |
| F6 | a corpus of real tasks as a regression test | later, before the first change of a rule |
| F5 | remove the design's risk signals | drop as an item of its own |

**What the data says.** I read your 20 launch directories and the 10 runs they started, changing nothing.

1. **No recorded run was ever scored.** All 10 ran on a version before the scoring. There is no question
   rate yet, and nothing in a launch directory would tell a scored run without a question from an unscored
   one. This is why F4 comes first: without its record the other items stay guesses.
2. I replayed today's rules on the 10 real plans. **2 of 10 would ask you**, both times "lower from critical to
   standard". That is right at the 20 % target. None would ask to raise.
3. **Without a `.pi-sdlc/surfaces.json` the rules see two of the seven kinds of risk**: fan-in and missing tests.
   Security, migrations, public contracts, concurrency and destructive changes are invisible, and the
   question does not say so. In the replay no run without a manifest scored critical (0 of 8); both runs with
   one did, and without it both would have scored standard.
4. All 14 launches since 23 December set `--tier critical`. Such a run is never asked, and neither F1 nor F2
   could change anything in it.

**What you would notice in 0.5.** The tier question gets one more line when the rules were partly blind. A
notice appears at launch if more than 20 % of your recent runs asked. Nothing else changes: no new setting,
no model call, no new way for a run to fail.

**Cheapest improvement, no code:** add a `.pi-sdlc/surfaces.json` to the other repositories you run this in.

**Your decisions** (details at the end): Q1 warn at launch instead of in the report; Q2 keep asking
"lower?" when the rules were partly blind; Q3 drop F5; Q4 the triggers for F1, F2 and F6.

---

## 1. Evidence

Read only; no task text is quoted. "Replay" means: the real functions of `src/core/extract.ts` and
`tier-question.ts`, default scoring, the plan each run accepted, and git at that run's launch HEAD.

### 1.1 What past runs hold

- 20 launch directories, 10 with a run. 7 have a `ledger.json`; 0 hold a `tier_question` event.
- 10 run directories of pew. 0 have a `score` evidence. Their `design` evidence still has the 0.2 field
  `signalFloor`, so they predate the scoring (0.3.0).
- Floors: `critical` 14 (all since 23 December), `standard` 1, none 5.
- The design proposed `critical` in 7 of 10 runs, `standard` in 3.

### 1.2 The replay

| run | planned files | manifest | score | design | floor | outcome |
|---|---|---|---|---|---|---|
| 1 (B) | 16 | no | 4 standard | critical | critical | keep critical |
| 2 (B) | 16 | no | 4 standard | critical | critical | keep critical |
| 3 (B) | 16 | no | 2 standard | critical | critical | keep critical |
| 4 (C) | 6 | no | 2 standard | standard | none | keep standard |
| 5 (this repo) | 25 | yes | 8 critical (4 standard without it) | critical | standard | keep critical |
| 6 (this repo) | 26 | yes | 8 critical (3 standard without it) | critical | critical | keep critical |
| 7 (this repo) | 10 | no | 3 standard | standard | none | keep standard |
| 8 (this repo) | 24 | no | 2 standard | critical | none | **ask: lower** |
| 9 (this repo) | 47 | no | 3 standard | critical | none | **ask: lower** |
| 10 (this repo) | 6 | no | 0 low | standard | none | keep standard |

B and C are two other repositories. Runs 1 to 3 are attempts at closely related work, so these are fewer than
10 independent samples: enough to show shapes, not rates. Of the 6 runs without a critical floor, 2 ask (33 %).

### 1.3 Diffs (for F2)

- 24 commits the workflow itself made (4 runs): 286 hunks, 7 comment-only, 18 in documents. A trial
  deny-list (`rm -r/-f`, `git reset --hard`, `clean -f`, `branch -D`, `worktree remove --force`, SQL drops,
  `rmSync` and the like) hit **0** of them.
- The same list on this repository's 456 other commits hit 13: 6 real (finalize, slice reset, merge
  queue), 7 only `rm -f "$f"` of a temp file. So more than half of the hits were noise.
- Scope added by rulings after the plan (`scopeDelta` in 7 ledgers): 3 paths, all of them tests.

---

## 2. F4: record the tier decision, warn on the question rate. Build in 0.5

**Problem.** The owner set a target (2026-12-20): at most 15 to 20 % of runs get the tier question; above it
the rules need a look, never more questions. Today this cannot be computed: a scored run that asked nothing
leaves no trace in its launch directory (`hasLedger`, `state.ts:178`), and `report.md` is only written with
an `archiveDir`, which is `null` by default.

### Design

**(a) The record.** Right after the tier is decided (kept, or the question answered) and before the first
worktree opens, the plan phase writes `tier.json` to the launch directory with the existing `writeFiles`
effect:

```json
{
  "version": 1,
  "tier": "standard",
  "design": "critical",
  "floor": null,
  "score": { "tier": "standard", "points": 4, "undecided": false,
             "levels": { "high_fan_in": 2, "...": 0 },
             "unmeasured": ["public_or_wire_contract", "..."] },
  "askable": true,
  "question": { "recommended": "standard", "previous": "critical", "direction": "lower", "approved": true }
}
```

Only enums, numbers and booleans: no path, no text. `undecided` is a flag here because its text can hold a
path. `askable` is false when no score could have led to a question (critical floor, or an approved C2); it is
computed from `decideTier` itself: `TIERS.some((scored) => decideTier({...i, scored}).kind === "ask")`.

**(b) The audit.** At launch, after the prechecks pass, the command reads the `tier.json` files of the launch
directories, newest first, takes the last 20 askable ones and shows one warning if there are at least 10
and more than 20 % of them asked:

> tier question: asked in 4 of the last 12 runs that could ask (33 %, target at most 20 %). You kept the old
> tier in 3 of the 4. In 2 of the 4 the repository had neither a surfaces manifest nor a witness command. See README, "Tier audit".

The last two numbers point to the remedy: often rejected means the rules or weights are off; no manifest
means write one.

| aspect | answer |
|---|---|
| where | pure rules in new `src/core/tier-audit.ts`; the record step in `phase-plan.ts`; the reader in new `src/adapter/tier-records.ts`; the notice in `command.ts` |
| model role, cost | none; 0 calls, 0 tokens. One file under 1 KiB per run, at most a few dozen small reads per launch |
| fails safe | it never touches a tier. A failed write is one warning and the run goes on. An unreadable or foreign record is skipped; any error of the audit means no notice, never a refused launch |
| configuration | none. 20 %, 10 and 20 are constants; config version stays 4 |
| runs begun under 0.4.0 | `writeFiles` is no pew call (`workflow.ts` header), so nothing shifts in the replayed journal; a resumed run writes the record when it passes the step. Old launch directories without the file are not counted |
| parallel slices | none: the step ends before the first slice opens |
| result budget | no new result field. At most one more warning, inside `WARNINGS_MAX_BYTES` (`capWarnings`) |
| prompt injection | no model text is written or read; the reader accepts only the listed enums and numbers, and the notice prints only numbers |

**Honest limits.** The notice cannot appear before 10 askable runs. At 10 runs a true rate of 20 % gives 3 or
more questions about one time in three, so it is a hint to look, not a finding. Runs with `--tier critical`
do not count.

**Rejected.** *Read pew's `score` evidence:* it ties us to pew's private directory layout, and pew can be set
to delete old runs. *A `scored` event in the ledger:* every run would then have a ledger and
`result.ledger`, only to say that nothing was asked. *Compute it inside the run and add a result warning:*
the core is pure, so this needs a new effect kind for one sentence. *A setting for the threshold:* nobody has
asked for another value. *Count floor-critical runs too:* 14 of 20 launches would dilute the rate to nothing.

## 3. F4b: say what the rules could not see. Build in 0.5

**Problem.** Built-in extractors produce only `high_fan_in` and `thin_or_missing_tests`. The other five kinds
come from `.pi-sdlc/surfaces.json` or, with F3, a witness command. Without either, C3 can recommend `standard`
"with no veto" for a security change, and nothing tells the owner that security was never looked at. That
goes against the owner's rule that a check that cannot decide must not make a run look safer. Both questions in
the replay were of this kind.

**Design.** `TierScore` gets `unmeasured: RiskSignalKind[]`: the five kinds when the manifest is not tracked
and `scoring.commands` is empty, else `[]`. `scoreOf` sets it, since it has both facts. Two readers:

- C3's context starts with `- not measured: <kinds> (no .pi-sdlc/surfaces.json at the launch HEAD, no witness command)`.
  First, so that the cap on the context never cuts it.
- The report's `## Tier` section has a line `- not measured: …`, or `none`.

No tier changes and no question is added or removed. The `score` evidence stays as it is. pew replays an
answered checkpoint by its path, not its text (`store.ts:363-378`), so a run waiting at C3 under 0.4.0 can
be resumed. A manifest that exists but lists nothing useful counts as measured: the owner wrote it.

**Rejected.** *Keep critical without asking when partly blind:* this follows the hard rule more strictly and
takes the replay's rate from 2 of 10 to 0, but removes a choice the owner has today. That is Q2.
*Treat it as undecided, so critical:* every small run in a repository without a manifest would ask to
raise, which is the problem 0.3.0 was built to end.

---

## 4. F1: an isolated annotator. Later

**Problem.** Risk that neither the rules nor the design saw. **Does the data show it?** No. In the replay
every disagreement goes the other way: the design says critical, the rules say standard. The design's tier is
already a model opinion that can raise, with the owner as judge. The silent miss needs both the design and
the rules to be wrong, and there is no example. F1 would also add questions while the rate is at its limit
and unmeasured. The blind spot of 1.2 has a cheaper, deterministic remedy: a manifest.

**Design, when it is built.**

- *Where:* once at plan time, after the last score read and before the `score` evidence. Off by default:
  optional key `scoring.annotator` (absent = off), config version 4.
- *Input:* the planned paths, the slices' goals, the definitions of the five kinds; read-only tools in the
  launch checkout. Never the design's tier or signals, weights, thresholds, or the score (NEG-4 of 0.3.0).
- *Output:* at most 3 of `{kind, path, lineStart, lineEnd, symbol, rationale}`.
- *Verifier (code):* the kind is one of the five; the path is exactly a planned path; at the launch HEAD the
  lines exist and contain the symbol. A file that does not exist yet has no lines to check, so a claim on it
  is dropped. What fails is dropped and counted.
- *Effect:* a verified claim is a **level 1** witness with rule `annotator`, merged like F3's. By the
  existing laws no single level-1 witness and no pair of them reaches critical alone; three can, and then the
  owner is asked.
- *Prompt injection:* plan text and repository text can talk the annotator into a false claim. The worst
  result is one question to the owner, or a `low` run treated as `standard`. It cannot lower anything: levels
  only take the maximum.
- *Fails safe:* error, timeout or a malformed answer means no claims and one warning, as if it were off. It
  does not make the score undecided, or a flaky model would turn runs critical.
- *Cost:* one call the size of a plan review. In 11 recorded plan reviews: 19 to 110 s, $0.10 to $0.68,
  $0.22 on average, 2k to 18k output tokens.
- *State:* one more sub-step in the plan phase. An added agent call shifts the calls that follow in pew's
  journal, so it must not switch on for a run that began without it. This has to fit `resume.md`.
- *Parallel slices, result budget:* not touched; it runs before the slices, and claims live in the evidence
  and the report.

**Build it when** the records hold at least 10 askable runs and there is one run at `low` or `standard` in which
a review or the owner found a risk of the five kinds that the score had missed, in a repository with a manifest.

**Rejected.** *Level 2 claims:* one model sentence could then veto a run to critical. *At diff time:* one call
per slice and attempt, for a change that two reviewers read anyway.

## 5. F2: scoring each slice's diff. Later

**Problem.** Risk that shows only in the code, not in the planned paths. **Does the data show it?** No: 0 of 24
workflow commits (1.3). Most of F2 would also find nothing new by construction. The scope gate fails an attempt
that touches a path outside the slice (`outsideScope`, `slice-attempt.ts:590`), so path-based rules on the
diff can only repeat the plan's score. Two gaps remain: *content* (a deny-list), and paths a ruling adds
later (3 so far, all tests).

What a raise would buy is also small: after the plan, `critical` differs from `standard` in the final reviewer's
model and in who decides an S2 shift. With the default gates every slice's diff is read by the pre-review (first
attempt) and the final review (every attempt) at any tier. In a run that is critical already F2 does nothing.

**Design, when it is built.** A pure function `diffWitnesses(diff, slice)` beside `diffFlags`, run on the diff the
gates already read. Added lines only, not in documents or tests, not comment-only. The deny-list holds
recursive `rm`, `git reset --hard`, `clean -f`, `branch -D`, `push --force`, `worktree remove --force`, SQL drops
and recursive file-system calls, and leaves out plain `rm -f`. A hit gives *this attempt of this slice* the
critical tier in `ReviewCtx`; the run's tier and the other slices of the wave stay.

- *Cost:* no call of its own; the final reviews of that slice use the critical model.
- *Fails safe:* the only effect of a hit is `critical`, so it can only raise; a diff that cannot be parsed raises
  nothing and is handled as today.
- *Prompt injection:* the text was written by a model and only matched, never quoted into a prompt. A model
  can write around a deny-list, so it is a hint for reviewers, not a guard.
- *State and budget:* recomputed from the kept diff; one line in the report's flags section, no result
  field. Optional key `scoring.diff`, absent = off: a raise during a replay would ask for another model than
  the journal holds.

**Build it when** a run at `low` or `standard` accepts a slice with a destructive line, or a ruling adds a
non-test path that the manifest lists. **Rejected:** only listing the hits as a new flag kind. It is cheaper and
the likely first step then, but with 0 of 24 hits it is not worth a rule list now.

## 6. F6: a corpus of real tasks. Later

**Problem.** A changed weight, threshold or extractor can move real tasks to another tier unnoticed. **Does the
data show it?** No rule change is planned for 0.5: F3 is off by default. The laws and extractors have unit and
property tests. The replay shows a corpus is *possible* (10 of 10 runs could be replayed) and useful *when
rules change*: it found points 2 and 3 of the overview.

**Design, when it is built.** `test/corpus/<n>.json` holds the plan's `files` and `tests`, the recorded outputs of
the score reads (tree, manifest, refs), and the expected levels, score and tier, plus the owner's label where
one exists (the C3 answer from `tier.json`). One test, `test/scoring-corpus.test.ts`, runs the real extractors over
each. No model, no cost per run, no configuration, no run state. A failing case means "this change moves a
real task: intended?", never "wrong".

It must not be used to fit weights or to claim recall. The research behind 0.3.0 puts a set of about 20
changes, 6 to 8 of them critical, at a lower bound of 61 to 69 % recall even with no miss.

**Build it when** someone wants to change a default weight, threshold or built-in extractor; the corpus is then
the first slice of that work. Nothing is lost by waiting: the inputs are in pew's run directories (deleted only
if pew's `retention` is set) and git, and F4's record adds the label. **Privacy:** only runs of this
repository go into it; paths of other repositories do not.

## 7. F5: remove the design's risk signals. Drop

**Problem it was meant for.** A model rating its own plan set the tier. 0.3.0 ended that: the signals are notes.
They still have three readers: the owner's overview (`brief.ts`), `design.md` (`phase-finalize.ts`) and the
guardian's briefing (`guardian.ts:425`). F5 assumed F1 would replace them, but F1 gives at most three verified
claims after the plan, while the signals inform the owner *before* the plan, at C1.

Removing them also has a cost: the design's schema is strict and pew replays a finished design, so a run begun
under 0.4.0 needs a decoder that still accepts the field; about 20 test files mention it. No gain stands
against that. Cost of keeping: 4 to 10 short items per design. No configuration, state or budget changes.

**Recommendation:** delete F5 from the README's list. If F1 is ever built, its design decides again.

---

## 8. Ranking

1. **F4 with F4b, in 0.5.** Decided by the owner before, cheap, cannot hurt a run, and every other item waits for its
   data.
2. **F6, later**, with the first rule change.
3. **F1, later**, on evidence of a miss.
4. **F2, later**, on evidence of a case.
5. **F5, drop.**

## 9. Acceptance criteria (F4, F4b)

Record:

- **AC-1** `tierRecord(...)` in `src/core/tier-audit.ts` returns the document of section 2 with exactly those keys, for a
  kept tier (`question: null`) and for an answered question. It holds no path and no free text: with a score
  whose witnesses and `undecided` carry a marker string, the marker is not in the output.
- **AC-2** `askable` is false for a critical floor and after an approved C2, otherwise it equals "some scored tier
  makes `decideTier` ask". Checked over all combinations of tier, floor and design tier.
- **AC-3** After the `score` evidence (tier kept) or after C3's answer, the plan phase emits exactly one `writeFiles`
  effect `{target: "launch", worktree: null, files: {"tier.json"}}` and then opens the first slice. A rejected plan
  emits none.
- **AC-4** If that write fails, or answers something unexpected, the run goes on with the same tier and one more
  warning, `tier record: <code>: <message>`, clipped. A `CANCELLED` still ends the run as elsewhere.
- **AC-5** The new sub-state is validated by `isSub`; a malformed one is `plan phase: unknown sub-state`.
- **AC-6** The order, labels and count of `shell`, `agent`, `evidence` and `checkpoint` effects are the same as in
  0.4.0, so a run begun there replays. Running the step twice leaves the same file.

What was not measured:

- **AC-7** `scoreOf` sets `unmeasured` to the five kinds, in `RISK_SIGNAL_KINDS` order, when the manifest is not tracked and
  no command is configured; to `[]` when either is there. Score, vetoes, tier and the `score` evidence stay the same.
  *Amended after review:* it is null (report `unknown`, not counted in the notice) when the tree was not read, or a manifest or command is declared and the score is undecided; C3 also names the kinds at the end of its prompt, the only text pew's foreground dialog shows (overrides AC-8's unchanged prompt).
- **AC-8** C3's context begins with the `not measured` line when `unmeasured` is not empty, also when the witnesses
  are cut by the cap; without it the context is as in 0.4.0. The prompt is unchanged.
- **AC-9** The report's `## Tier` section shows `- not measured: <kinds>` or `- not measured: none`.

Audit:

- **AC-10** `parseTierRecord` accepts what `tierRecord` writes and returns null for anything else: another version, a
  missing or unknown key, a value outside its enum, no JSON.
- **AC-11** `tierAudit(records)` (newest first) uses the first 20 askable records. The notice is null with fewer than 10,
  null at 2 of 10 and at 4 of 20, and set at 3 of 10 and 5 of 20. It names asked, counted, percent, kept old tiers
  and questions with `unmeasured` kinds.
- **AC-12** `readTierRecords(agentDir)` returns records newest first by the file's mtime. It skips a missing file, a symlink, a
  non-regular file, a file over 16 KiB and a malformed one, blocks on none of them (FIFO), and writes nothing. A
  missing or unreadable launch directory gives an empty list. It never throws.
- **AC-13** After passed prechecks the command shows the notice, if any, once as a `warning`. A refused launch reads and
  shows none. An audit that throws changes nothing about the launch.
- **AC-14** README: a section "Tier audit" (record, limits, what to do), `tier.json` where the launch directory is
  described, F4 and F5 gone from the follow-ups, F1, F2 and F6 with their triggers.

Must not happen: a tier changed by the record, the audit or `unmeasured`; a run or launch that fails because of
them; a new config key; record contents in an agent's prompt.

## 10. Test-first plan

Base: `feat/followups-0.5` **after stream W is merged** (it changes `extract.ts`, `phase-plan.ts` and `types.ts`, and
AC-7 needs `scoring.commands`) **and stream G** (it changes `command.ts` and `test/support/command-world.ts`, which
S4 needs, and by its spec `report.ts`, which S2 needs).
Each slice: write the tests, see them fail, implement, run the slice's check from `packages/pi-sdlc` with
`node --test --experimental-strip-types <files>`.

| slice | criteria | source | tests |
|---|---|---|---|
| **S1 rules** | AC-1, 2, 7, 10, 11 | new `src/core/tier-audit.ts`; `types.ts` (`TierScore.unmeasured`, `TierRecord`); `extract.ts` (`scoreOf`) | new `test/tier-audit.test.ts`; `test/extract.test.ts`; the `TierScore` fixtures in `test/tier-question.test.ts` and `test/report.test.ts` |
| **S2 text** | AC-8, 9 | `tier-question.ts` (`tierCheckpoint`), `report.ts` (`tierLines`) | `test/tier-question.test.ts`, `test/report.test.ts` |
| **S3 record step** | AC-3, 4, 5, 6 | `phase-plan.ts` (sub-step `tier_record`) | `test/machine-plan.test.ts`, `test/machine-properties.test.ts`; where they pin the effects after the score: `test/support/sim.ts`, `test/e2e.test.ts` |
| **S4 audit** | AC-12, 13 | new `src/adapter/tier-records.ts`; `command.ts` (new dependency `tierNotice()`), `activate.ts` (wiring) | new `test/tier-records.test.ts` (real files in a temp directory; `support/fifo.ts`), `test/command.test.ts`, `test/support/command-world.ts`, `test/activate.test.ts` |
| **S5 docs** | AC-14 | `README.md` | read against the code; full suite, `typecheck` and `core-purity` checks |

**Order:** S1 first; then **S2, S3 and S4 in parallel** (no shared source or test file); then S5.

Traps for the implementer:

- S3: `advance` in `phase-plan.ts` sends every failed effect to `failedEffect` before its `switch`. The record step
  must be handled above that line, or a full disk would end a run (AC-4).
- S3: C3's answer and the kept tier are two paths into `openSlice(…, 0)`; both must go through the record.
- S3: AC-6 is best proven by comparing the effect list with the `writeFiles` of `tier.json` taken out against the
  list the existing tests pin today.
- S4: `writeFiles` creates files with the process's default mode, not 0600. The reader must not demand 0600 as
  `recallCall` does; the 0700 directories protect the content.
- S4: keep the rule of `command.ts` that nothing is awaited between the idle check and the send.

## 11. Decisions only the owner can take

- **Q1. Where the warning appears.** In December you said "the report warns". The report is only written with an
  archive directory, off by default. *Recommendation:* a notice at launch, where you always see it.
  *Alternative:* a warning in the run's result, which needs a new effect kind.
- **Q2. "Lower to standard?" while the rules were partly blind.** *Recommendation:* keep asking, now with the
  `not measured` line; decide again with F4's records. *Alternative:* stay critical without a question. It is
  stricter, and dearer: critical runs use the strongest model for each final review.
- **Q3. Drop F5.** *Recommendation:* yes; the signals no longer set the tier, and you and the guardian read them.
- **Q4. The triggers for F1, F2 and F6** (sections 4 to 6). *Recommendation:* accept them, and look again after 10
  runs without `--tier critical`. If you always launch with it, F1, F2 and F6 have no use, and the honest step is to
  drop them.

None of these blocks the start: S1 to S5 follow the recommendations. Another answer to Q1 changes S4; another
answer to Q2 adds one rule to `decideTier`.

## 12. Assumptions and risks

- The replay used the default scoring and the plans each run accepted; a different personal configuration would
  give other numbers. The deny-list and comment filter of 1.3 were a trial, not a proposed rule set.
- "Runs that can ask" is my reading of the owner's "runs"; counting all runs would hide the rate behind critical
  floors.
- If launch directories are pruned one day, the last 20 askable runs must survive or the audit restarts.
- Risk: the notice becomes noise. It is one line per launch and stops when the rate falls; if it annoys, raise the
  minimum rather than add a setting.

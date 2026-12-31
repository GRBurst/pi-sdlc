# pi-sdlc

`/sdlc-hybrid` runs a risk-gated, test-driven development loop inside the
[pi](https://github.com/earendil-works/pi) coding agent. Give it a task in a
plain git repository: it designs, asks you to approve a short overview, plans
test-first slices, has the plan reviewed, implements each slice (red, then
green), reviews and fixes until the checks and the reviewers agree, and leaves a
feature branch and a usage report.

The idea: **checks decide before models**. Routing, escalation, sizing and
chunking are plain tested code. Token-heavy work goes to cheap local models,
judgement to cloud models, and a slice that keeps failing climbs a fixed ladder
of stronger models until a human is asked. Since v0.2 a **concept guardian**
answers the questions the workers raise and decides which ones reach you.

It runs on [pi-extensible-workflows](https://www.npmjs.com/package/pi-extensible-workflows)
("pew", built and pinned by Nix) and installs as a Home Manager module. Measured
runtime facts: [`docs/runtime-facts.md`](docs/runtime-facts.md).

## The command

```
/sdlc-hybrid [--tier low|standard|critical] [--context <path>]… [--] <task>
```

- `--tier` is a floor for the risk tier. The design agent proposes a tier, the
  run uses the higher of the two, and you can raise it to `critical` at a
  checkpoint.
- `--context` (repeatable) names a file the agents read first, e.g. a handover
  note; 256 KiB in total at most. Files are copied into the run's launch
  directory (`<agentDir>/pi-sdlc/launch/<nonce>/`) when it starts (a snapshot:
  later edits do not reach the run) and agents get paths, never the content in a
  message. Only recon, design, brief and plan see them. A path that is `~` or
  starts with `~/` is in your home directory (pi passes the words unexpanded, so
  the command expands them itself; `~user` is not expanded); any other relative
  path is relative to the repository's top level.
- Flags go before the task; `--` ends them. A command pasted in several lines
  may end each line with `\`: the line end is then a blank. A task that begins
  with `\` or names `--tier` or `--context` on its first line is refused (lines
  joined by `\` are one line, and a long dash in place of the `--` counts too);
  write the flags before the task, or put `--` in front of a task that must speak of
  a flag.
- On launch one line is shown in the transcript (`sdlc-hybrid ▸ <task> · tier
  floor <x|none> · context: <n files> · run code <first 8 of the nonce> · pi-sdlc
  <version>`, the installed version); it is for you only and is not sent to the
  model.

Launch in the terminal, in pi-web or in RPC mode: in print and JSON mode
(`pi -p`) pi ends before a run can begin, so the command refuses there, with the
reason on stderr and exit code 1.

Prechecks report all failures at once: pew loaded, session idle, valid config, a
git repository at its root (not a dotfile repository) with a commit and a clean
tree, a free feature branch and partial branch, the local server answering, a
git identity, git 2.41 or newer if slices can be built in parallel, and a valid
`.pi-sdlc/checks.json` if there is one.

**Keep the checkout unchanged until the first slice has begun** (no commits, no
edits, no branch switch), and best until the run ends. The run creates its
worktrees from your checkout (under pew's run directory, not in
`<repo>/.worktrees`): one per planned slice once the plan review has passed; then,
if slices are built in parallel, one on which they are merged; and one for an
adjustment slice, after the planned ones. A checkout that is not as it was when the
planned ones are opened fails the run, instead of stacking work on a moved base.
Later it costs the adjustment slice, if there would be one: its items go to the
backlog. The rest of the run needs only its own worktrees, so it goes on and may
end `completed`. Finalize compares the checkout with the commit the run started
from and warns of a difference: the feature branch starts at that commit, so rebase
it or merge it. The run never modifies your checkout or branch.

It also activates `grep`, `find`, `ls` in the main session if inactive: one
tool-set change, a prompt-cache miss for providers that cannot patch a prompt
mid-conversation.

### The repository's own check

A repository can name the one command that checks it, in a committed file
`.pi-sdlc/checks.json`:

```json
{ "version": 1, "suiteCheck": "nix flake check" }
```

`/sdlc-hybrid` then runs it before any model is called, so a repository that is
red already costs nothing. The command must end with an exit code other than 0
when something is wrong (a loop that ends in `|| echo failed` is always green).
It runs with `/bin/sh -c`, pi's environment and no input, at the top level of a
fresh worktree of `HEAD`, so it must prepare what git ignores (`node_modules`).
It is ended after `timeouts.checkMs` (15 min by default). The run uses the same
command after each slice, also for several slices at once: if the whole suite is
slow or needs something only one process can have, name its fast part.

**A repository that is not yours:** launching in it runs its command with your
rights before you approve anything, and pi does not ask whether you trust a project
because of `.pi-sdlc/` alone, so look at the file first. Where pi does not trust the
project (for example because you declined, or started pi with `--no-approve`), you
are asked before the command runs. The dialog names the repository and shows the whole
command, a long one in parts, and each character that is not plain ASCII as its code
(`<U+001B>`). **Do not start** comes first; Esc and a dialog that pi-web has closed by
itself mean the same.

| The check | What happens |
|---|---|
| is green | The run starts. The command is its suite check, whatever the planner proposes, and the check before the first slice is left out. |
| is red, or over its time | You see the end of its output and choose. **Do not start** (also Esc, and a dialog that pi-web has closed by itself after a while): nothing was paid. **Start anyway**, when the task is to repair it: the run has no suite check, the design and the plan are told of the red one, and the result warns. |
| cannot run (exit 125 to 127, or git makes no worktree) | The launch ends with the reason. |
| is not named | The run starts as before, with a line that shows how to add the file. If the plan's suite check is then red before the first slice, the result has the ready file for you to copy: look at the command first, a model wrote it. |

A file may name a second command, `finalCheck`, the full test suite, too slow to
run at launch and after each slice:

```json
{ "version": 1, "suiteCheck": "nix flake check",
  "finalCheck": "node --test --experimental-strip-types packages/pi-sdlc/test/*.test.ts" }
```

Finalize runs the final check once at the end of the run, with the feature
branch's commit checked out, after the cleanup and the artifacts and before any
worktree is removed. It is ended after `timeouts.checkMs` (15 min by default),
the limit of every other check: raise `checkMs` for a slower suite. It runs with
`/bin/sh -c` and must prepare what git ignores, but not in a fresh worktree: it
reuses one of the run's, where ignored files that agents and earlier checks left
are still there. The launch does not run it, so a full suite that was already red at
the launch commit is noticed only here, at the end.

When the final check is red, over its time or cannot run, the run does not end
`completed`: it is reported, not repaired — the message shows the end of its
output — and ends `failed`: the feature branch and the worktrees stay, so you
can look at what the suite left, and nothing is deleted after a failure.
There is no archive and no `report.md` for such a run. Nothing repairs it either: a
fix round needs a slice with its ladder and review gates, and at finalize none
is left.

The feature branch is made before the check, so it is
visible before the verdict: wait for the run's result before merging it. A stop during the check
is not recorded; the resumed run checks again. Where pi does not trust the
project, the final check is shown whole in its own dialogs, after those of the
`suiteCheck` and before anything runs. 0.6.0 refuses a file with this key (an
unknown key), so a launch of this repository's own file needs the build that
reads it.

While it runs, a dialog names the command, and the footer of the terminal counts
the time. Esc, or **Stop the check, do not start**, ends it at once. **Keep
checking, close this dialog** gives you the input line back; what you send then
waits until the launch is done, and only the time limit or the end of pi ends the
check. In pi-web the dialog closes by itself after a while and the check goes on;
there is no footer line there, and a prompt that you send meanwhile is answered at
once: the launch waits for its end. After the check all prechecks run once more; if
`HEAD` has moved or the tree is no longer clean, the launch ends and says so.

A stop, a quit (Ctrl-C twice, a closed window) and a new session end the command
with all it has started, and remove the worktree and the launch directory. Two
launches in two sessions do not touch each other; a second one in the same session
is refused, or waits in the terminal's queue. Limits:

- If pi is killed, the command goes on until its time limit, and its worktree
  stays in the launch directory: `git worktree remove --force
  <agentDir>/pi-sdlc/launch/<nonce>/suite`. It blocks no later launch.
- A program that the command starts in a session of its own (a daemon) is not
  ended.
- As in the run's worktrees, submodules are empty. pew's own setting
  `worktreeSetup`, if you use it, prepares the run's worktrees but not this one.

## Phases

1. **Recon, design.** A read-only agent surveys the repository; a design agent
   proposes the approach and a tier. `--tier` is a hard floor: the run is never
   below it.
2. **Brief and checkpoint C1.** An overview in plain language (`overview.md`) is
   written to the launch directory and shown for approval. It explains the change:
   the parts and how they work together, why it is built this way, what must hold,
   what changes for you, and the risks and the tier. It does not list the
   requirements: `design.md` next to it has the whole design (requirements,
   assumptions, rejected alternatives, risk signals), and the overview's last
   section says how many there are. On reject the run ends: give feedback in
   chat or a handover file and relaunch. C2 optionally asks to raise the run to
   `critical` (`askRaiseToCritical`, default on). The form of the overview is
   checked (every part there, short enough to be shown whole, no requirement ids,
   no code block, no parts of its own): what is wrong goes back once for
   correction, and what is still wrong then is named in the overview's last
   section, and is a warning of the run. A correction that fails, or comes back
   worse, leaves you the first text, named and warned of in the same way. A model
   writes the overview, and nothing checks whether it is true to the design, as
   its last section says: when a decision hangs on a detail, read `design.md`.
   C1, C2 and C3 are the fixed human checkpoints; there is no plan approval. Only
   a guardian proposal (below) can add a checkpoint.
3. **Plan and plan review.** Slices, each with files, a test, a check command and
   a size estimate, reviewed by a fresh agent (two rounds at most by default).
   Every planned path is a file that git tracks at the launch, or a slice marks it
   as new (`creates`). Any other path sends the plan back; when it stays, the run
   ends before a slice begins and names the files and your repository: it may be a
   task for another one. The plan review is asked whether a file marked as new is
   one that the design treats as existing.
   The check commands run unseen by you; the review records and the report list
   them. Once the plan is accepted, and before the first worktree opens, the
   planned files are scored (see "Requirements, tier scoring and flags") and the
   run's tier is set. When the scored tier and the design's tier fall on
   different sides of the standard/critical line, checkpoint **C3**
   (`sdlc-confirm-tier`) asks one yes/no question. The decision is recorded
   (see "Tier audit").
4. **Slices**, each in its own worktree, in waves that follow the plan's
   `dependsOn`. Before the first one the plan's suite check runs once in the
   fresh worktree of the slice that is built first; if it is already red the run
   fails instead of blaming the slices. (A repository that names its own check has
   had it run at launch: it is not repeated.) Per slice: a **red** turn (its check must
   fail), a **green** turn, then the gates in order: scope (only the slice's
   files changed), the slice's check, the suite check, the tier's review gates.
   The machine commits, never an agent. A worker may end its turn with questions
   (see "Questions and the guardian"). A blocker or a `fail` verdict fails a review
   gate, a major alone does not. The fix of a failed attempt is told all majors of
   its reviews too, whatever it failed for. A major that is left when the slice is
   accepted is an open finding (see "The ledger and the report"). A failing
   attempt moves up the **escalation ladder**: fast local model, deep local model,
   then the cloud rungs (mid, top, top with more thinking), never back to local. `localRetryCap`
   (default 2) is how many local attempts a slice gets, the first included. A
   regression, a false "tests pass" claim or a repeated failure skips the
   remaining local attempts. When the ladder ends the run stops for a human.
   Slices accepted by then are on the partial branch, as they are while the run
   works and at every end that is not `completed` (see "Recovery").

   **Slices in parallel.** A wave holds slices whose dependencies have all been
   accepted; the next wave starts when all of its slices have been. The slices of
   a wave are built at the same time, at most `concurrency.local +
   concurrency.cloud` at once (or `slices.maxParallel`, if that is less), and
   those built at the same time do not see each other's changes. Of the slices
   that list a shared manifest or lockfile, a wave holds one. As long as each
   wave holds one slice, a slice starts on top of the one before it. From the
   first wave of two or more on, each finished slice is merged with an
   integration branch in turn. The branch takes the merge, and the slice is
   accepted, only if its check and the suite check pass again on the merged tree.
   A failure there is a regression: a failed attempt, fixed on the next cloud
   rung. A check that cannot run there (exit 125 to 127) fails the run. A slice
   that no longer merges begins again on the new tip, on the same rung.

   The checks and suite checks of slices built at the same time run at the same
   time on one machine, so neither may need what only one process there can have
   (a fixed port, one database, a lock or a file outside the worktree that it
   writes). The planner is told to chain such slices with `dependsOn`. Checks and
   suite checks must also prepare whatever they need that git ignores
   (`node_modules`): the merged tree is checked in a worktree where no agent
   worked.

   If your tests cannot do without such a thing, set `slices.maxParallel = 1`. The
   run then builds one slice at a time, each on top of the one before it, ordered
   by `dependsOn` and then by slice id. No two of its checks overlap and nothing is
   merged. The planner and the plan's reviewer are told so. One exception: if pi is
   killed during a check — a slice's check, the suite check or the final check —
   the check may still be running when you resume, and the resumed run starts it
   again. Wait for it to end, or stop it, first.

   Set the limit before you launch: a run that was stopped is resumed under another
   one only as far as "Changing settings of a stopped run" says.
5. **Adjustment** (only if questions were queued and the guardian is on). The
   queued non-blocking questions get a disposition in a batched consult; at most
   one extra slice may result, none if the plan is full (see "Owner proposals
   and the adjustment slice").
6. **Finalize.** Optional cleanup (re-checked against every slice's check and
   the suite; the adjustment slice is a slice like the others), optional
   committed artifacts, the feature branch, then the repository's `finalCheck`
   once on the feature branch's commit (see "The repository's own check"):
   removals follow only on a green one; a red, timed-out or unrunnable one ends
   the run `failed` and keeps the branch and the worktrees. Then removal of the slice and integration
   worktrees (and of the worktree of an adjustment slice that could not be opened
   because the checkout had moved; its branch is deleted even when nothing else
   points at its commit, which your reflog keeps), the usage report.

## Routing

Roles by tier in slot notation `<slot>:<thinking>`. Defaults (`F` = `localFast`,
`D` = `localDeep`, `M` = `cloudMid`, `T` = `cloudTop`; `cloudFast` is optional):

| Role | low | standard | critical |
|---|---|---|---|
| recon | F:high | F:high | F:high |
| design | T:high | T:high | T:high |
| brief, without the slot `cloudFast` | M:medium | M:medium | M:medium |
| brief, with it | cloudFast:off | cloudFast:off | M:medium |
| plan, plan review | M:medium | M:medium | M:high |
| implement (rung 0) | F:high | F:high | F:high |
| pre-review | F:high | F:high | F:high |
| final review | D:xhigh | M:medium | T:high |
| audit (a gate at `low` only) | M:medium | – | – |
| cleanup | F:low | F:low | F:low |
| guardian (questions, shifts) | T:high | T:high | T:high |
| fix ladder, rungs 1–4 | D:xhigh, M:medium, T:high, T:xhigh | same | same |

With `workflows.hybrid.startAtCloud` (default **off**) a critical slice the plan
marks to start in the cloud uses `implementCloud` (M:medium) as rung 0; off, the
plan prompt does not offer the flag and a plan that sets it is rejected. `recon`
and `design` run before a tier exists, so they read the `standard` cell (or the
`--tier` floor if higher): their `low` cells are never read. Every cell is
configurable, for all tiers or per tier.

## Sizing and review chunking

Generation stays reliable on slices of about 3–8 files and 150–400 non-test lines
(mechanical refactors may take 2.5 times the files, never more lines); review
quality drops on diffs over about 150 lines. The plan is validated against `slices.maxFiles` and
`slices.maxImplLines` (`slices.onExceed`: warn or reject), and each slice diff is
split into review chunks of at most `review.chunkLines` (150) non-test lines, by file,
then hunk; test files keep only signatures and assertions. Each chunk gets a
fresh reviewer and a short summary of the whole change; a gate passes only if
every chunk does.

## Review gates are data

Each tier has an ordered gate list (`workflows.hybrid.reviews.<tier>`): a name,
the review step it runs, the role whose model reviews, when it runs
(`first_attempt` or `every_attempt`) and the share of slices it samples. Defaults: `low` runs a
pre-review (first attempt only), the final review and an audit sampled on 1 in 8
slices (`sample = 0.125`); `standard` and `critical` run the pre-review and the
final review. A second final reviewer at `critical`:

```nix
programs.piSdlc.workflows.hybrid = {
  models.finalReview2 = "cloudTop:high"; # an extra role, for all tiers
  reviews.critical = [
    {name = "pre_review";   step = "pre_review";   role = "preReview";    when = "first_attempt"; sample = 1;}
    {name = "final_review"; step = "final_review"; role = "finalReview";  when = "every_attempt"; sample = 1;}
    {name = "final2";       step = "final_review"; role = "finalReview2"; when = "every_attempt"; sample = 1;}
  ];
};
```

A list replaces the tier's default, so write all its gates. A gate whose role is
not a key of `models` fails the build.

## Requirements, tier scoring and flags

The design lists numbered requirements, each `<id> (<kind>): <text>` with a kind
of `ac` (acceptance), `inv` (invariant), `neg` (forbidden behaviour) or
`contract` (boundary contract). Every slice names the ids it `covers`; the plan
is valid only if each id is covered. Plan, implement, fix and review prompts
quote the covered requirements, and the report lists, per requirement, its
slices and whether all of them were accepted.

The design's **risk signals** (high fan-in, public or wire contract,
auth/security/trust, schema or migration, concurrency or unsafe FFI, thin or
missing tests, destructive or irreversible) are notes: they do not set the tier.
After the plan is accepted the planned files are **scored** from built-in
extractors: the repository's surfaces manifest, fan-in (files that reference a
planned file's name) and related tests; and from the witness commands you
configure (`scoring.commands`, see "Extension points"), by default none. Each
witness has a kind and a level (1 or 2) and adds points by
`workflows.hybrid.scoring.weights`. Defaults, as
level 1 / level 2 points: high_fan_in 1/3, public_or_wire_contract 1/4,
auth_security_trust 2/5, schema_serialization_migration 2/5,
concurrency_unsafe_ffi 1/4, thin_or_missing_tests 1/2, destructive_irreversible
2/5. Vetoes (`veto`): a level-2 witness of auth_security_trust,
schema_serialization_migration or destructive_irreversible alone makes the run
`critical`. Thresholds: `standard` at 2 points, `critical` at 5. The thin-tests
cap (`thinTestsCap`) is 2 points. Fan-in is level 1 at 5 referencing files and
level 2 at 10 (`fanIn`). `docExtensions` lists documentation extensions. A score
that could not be decided (a read or a witness command failed) is `critical`.

The built-in extractors find only high fan-in and thin or missing tests. The
other five kinds come from the surfaces manifest or a witness command. Without
`.pi-sdlc/surfaces.json` at the launch HEAD and without `scoring.commands`
nothing measured them: C3's question names them at its end (and the first line
of its context too), and `tier.json` and the report's `## Tier` section list them (the
report is written only with `artifacts.archiveDir`), so that a
`low` or `standard` score is not read as "no security risk". The score, the tier
and whether you are asked stay the same. Sometimes nobody knows what was
measured: `git ls-tree` fails, or a manifest or command is there and the score is
undecided (it may be what failed). Then C3 says nothing about it, the report says
`unknown`, and `unmeasured` in `tier.json` is `null`.

The scored tier is never below `--tier`. When it and the design's tier fall on
different sides of the standard/critical line, the owner gets one question,
`sdlc-confirm-tier` (C3): Approve gives the recommended tier, Reject keeps the
previous one. It is never asked after an approved C2. The answer goes to the
ledger and to the report's `## Tier` section, which also shows the score and its
witnesses.

Each slice diff is also scanned for **flags**. Hygiene flags are added lines
with a marker of `review.hygieneMarkers` (`TODO`, `@ts-ignore`, `dbg!(` …).
Tamper flags sit in test files that already existed: a removed assertion
(`review.testKeep`), an added skip (`review.skipMarkers`) or a deleted test.
Reviewers see the flags; by default they never block by themselves.
`review.tamper = "fail"` makes a tamper flag fail the attempt before the review
gates (a failure on the ladder like any other); the default is `"flag"`.

## Tier audit

C3 should reach you in at most 20 % of the runs; above that the rules need a
look, never more questions. To measure it, each run writes `tier.json` into its
launch directory once its tier is settled, before the first worktree opens:

```json
{
  "version": 1,
  "tier": "standard",
  "design": "critical",
  "floor": null,
  "score": {
    "tier": "standard",
    "points": 3,
    "undecided": false,
    "levels": {
      "high_fan_in": 2,
      "public_or_wire_contract": 0,
      "auth_security_trust": 0,
      "schema_serialization_migration": 0,
      "concurrency_unsafe_ffi": 0,
      "thin_or_missing_tests": 0,
      "destructive_irreversible": 0
    },
    "unmeasured": [
      "public_or_wire_contract",
      "auth_security_trust",
      "schema_serialization_migration",
      "concurrency_unsafe_ffi",
      "destructive_irreversible"
    ]
  },
  "askable": true,
  "question": {"recommended": "standard", "previous": "critical", "direction": "lower", "approved": true}
}
```

`tier` is the tier the run went on with, `design` the design's, `floor` your
`--tier` (or `null`), `score` the plan-time score (`unmeasured` is `null` when
nobody knows what was measured). `askable` is false when no
score could have led to the question (`--tier critical`, or an approved C2).
`question` is `null` when you were not asked. The file holds these words,
numbers and booleans only: no path and no text.

At each launch, once the prechecks have passed, the records are read, newest
first by the file's time. When at least 10 of the newest 20 askable runs are
there and more than 20 % of them asked, one warning says so, for example:

> tier question: asked in 4 of the last 12 runs that could ask (33 %, target at most 20 %). You kept the old tier in 3 of the 4. In 2 of the 4 the repository had neither a surfaces manifest nor a witness command. See README, "Tier audit".

What to do:

- **Neither a surfaces manifest nor a witness command** (five kinds of risk were
  not measured): write a manifest or add a command (see "Extension points").
- **You often kept the old tier**: the rules or their weights do not fit.
  `tier.json` shows the levels and points of those runs, their `score` evidence (and
  the report's `## Tier` section, with `artifacts.archiveDir`) what counted; change `workflows.hybrid.scoring.*`.

Limits:

- It is a hint to look, not a finding: of 10 runs, a true rate of 20 % gives 3
  or more questions about one time in three.
- Nothing is said below 10 askable runs. Runs with `--tier critical` do not count,
  nor do runs that ended before their plan was accepted or that an earlier
  version ran.
- A launch waits about a second for it. With very many launch directories (they
  are never removed by pi-sdlc) it is then given up and nothing is said.
- It reads, and that is all: it never changes a tier and never stops a launch.
  A record that cannot be written is one warning of its run. There is no setting.

## Language guides

`languages.guides` maps a language to a short guide file (shipped: rust, nix,
typescript). A language counts as present when a tracked file of the repository
has one of its manifest names or extensions (detected once at run start with
`git ls-files`; a failure means no guides, no check of the planned paths, and a
warning). Design, plan and plan review get the repository's languages;
implement, fix and the review gates get those of the slice's own files (by
extension). Recon, brief and the guardian get none. At most `languages.max`
(default 3; 0 turns guides off). Each guide's `steps` say where it applies. A new language is one list entry and one file; a
list replaces the defaults.

## Questions and the guardian

A worker (implement or fix) or a reviewer can end its turn with questions (at
most 5 for a worker, 3 for a reviewer), each with its kind (`clarify`, `gap`,
`conflict`, `scope`), the evidence and what it would do by default. A
**blocking** question stops the turn: the machine consults the guardian, routes
each ruling, then sends the answer to the worker, which continues the turn: in
the same session or, from the first wave of two or more slices on (see
"Phases"), in a new one that is told the questions and answers and finds the
unfinished work in its worktree (at most `guardian.maxRoundsPerTurn` rounds,
default 2; a question still blocking after that fails the attempt). A
**non-blocking** one (every reviewer question) is queued, the worker continues
with its default, and the adjustment phase resolves the queue. A worker's
`scope` question always blocks. Questions beyond `guardian.queueMax` (20) are
counted and named in one warning, not queued.

The guardian is a read-only agent (role `guardian`, no web) that reads the
asking slice's worktree. It ranks each question as a **shift**: S1 stays inside
the approved design and slice; S2 changes the design, or needs up to
`guardian.maxAddedPaths` more paths (default 2) within the plan's file bound; S3
changes acceptance or the overview, raises the risk, or needs more scope than S2
allows. The machine derives a floor from the guardian's own flags and path list,
so a ruling can be ranked up, never down. Who answers:

| shift | `low` | `standard` | `critical` |
|---|---|---|---|
| S1 | guardian | guardian | guardian |
| S2 | guardian | guardian | owner |
| S3, or the guardian escalates | owner | owner | owner |

The owner is you, the person running pi. `guardian.humanAt.shift1` (default
`never`) and `humanAt.shift2` (default `critical`) are the lowest tier at which
that shift goes to you; S3 and an escalation always do. A guardian-routed answer
goes to the worker, and its added paths extend the slice's scope; later prompts
carry the applied S2/S3 decisions (`guardian.inForceBytes`, default 8192). One
guardian conversation serves several consults; a fresh one (seeded with the
design, overview, plan and a ledger digest) takes over after
`guardian.rotateAfterSends` sends (8) or at `rotateAtTokens` (100000) context
tokens. `guardian.enable = false` restores v0.1 behaviour: every question is
dropped with one warning. The other v0.2 items do not depend on it.

**The consult count and limit.** `guardian.maxConsults` (default 20) caps the
guardian's *sends* in a run, one metric for every purpose. Every send counts: a
blocking consult's first send and its retry, and each batch (with its retry) of
the queue consult and of the assess-only consult (run once after the adjustment
slice, for the questions raised inside it). A batch holds at most 5 question ids
(fixed), so a full queue takes `⌈queueMax / 5⌉` sends. Only the **first send of
a blocking consult** is checked: it goes out only if `consults + 1 ≤ maxConsults`,
else the run stops (below). A retry on a fresh guardian (after a failed or
undecodable answer) is not checked again, so the count may exceed the limit by
one. The queue and assess-only consults are never refused, but their sends
reduce what the adjustment slice's blocking consults may use.

The limit, a guardian that fails twice on a blocking question and a rejected
proposal each end the run as a `human_stop`, the ledger written first; the
message names the question still blocking. A queue consult that fails twice
leaves its remaining items unassessed (listed in the backlog), and the run goes on.

## Owner proposals and the adjustment slice

For each ruling routed to you the machine writes `proposals/q<n>.md` (the
question, evidence, the worker's default, the design's baseline for the decision
and the decision itself, the guardian's assessment, reversibility, the
requirement ids it touches, options) and asks the checkpoint `sdlc-shift-q<n>`.
Yes applies the decision; No stops the run with `shift proposal q<n> rejected`
and the proposal's path in the result. Relaunch with your decision in the task
or a `--context` file. The checkpoint is yes/no only, the one binding channel:
it takes no free text.

After the slices, the queue consult gives every queued question a disposition:
`adjustment` (a new slice does it), `backlog` (later), `moot` (no longer
applies) or `as_built` (the code already does it). If any is `adjustment`, the
guardian proposes **one** slice (at most one per run; it counts toward
`maxSlices`, so a full plan gets none; `guardian.adjustment = false` turns it
off). The plan and plan-review agents draft it, in one round; it must keep the
plan valid and the approved suite check, otherwise its items go to the backlog. A
new file that it forgot to mark (`creates`) does not refuse it: the plan review is
asked about that file. Rulings routed to you are bundled in
`proposals/adjust.md` behind one checkpoint, `sdlc-adjust`; No stops the run
(partial branch of the accepted slices, as above). The slice then runs like any
other, on the same ladder; if it exhausts the ladder the run stops with the
partial branch. Questions that come up inside it get a consult of their own:
`proposals/adjust-assess.md`, behind `sdlc-adjust-assess`. The backlog (every
`backlog` and unassessed item) is listed in the ledger and the report.

## The ledger and the report

After every consult the machine writes `ledger.json` and `ledger.md` into the
launch directory, and the proposals under `proposals/`. Each entry holds the
question and every asker, the ruling, the shift, the route (`guardian`, `owner`
or `queue`), the decision, who decided, the added paths and the consult number;
rotations and guardian failures are events. The report gains the requirements
table, per-slice flags, the languages and a **Conceptual Shift Overview**: the
design's baseline against what shipped for each applied S2/S3 decision,
per-slice impact, the backlog, the drift rate (shifts per accepted slice) and
the guardian's consults, generations and rotations (its cost has a usage row of
its own). The run result names the ledger file and a rejected
proposal's path, and counts questions by shift and those the owner decided.

**Open findings.** A slice is accepted with the majors its last reviews found:
they do not stop the run. However the run ends, its message says how many there
are and shows up to ten, one line each. **Read them before you merge.** The result
lists up to 30 in `findings` (fewer when the whole result would pass 96 KiB), long
texts cut, each with an id (`F1`), its file and the review it comes from (`from`).
When that is not all, the end of the message says where all of them are:

- In `report.md`, whole, under `## Findings`, with the number of minors. The run
  writes a report only with `artifacts.archiveDir` (default null), and only when it
  gets to its end: a run that stopped or failed before has none.
- Otherwise in the run's evidence alone. pew keeps one file per review under
  `~/.pi/workflows`; the result's `evidence` lists the labels. Look for the one in
  `from`:
  `grep -rl --include='*.txt' '"label": "review:final_review:alpha:0"' ~/.pi/workflows`.

What counts is the last run of each review. A review that did not run again (by
default `pre_review` runs at the first attempt only) may have left a major in an
earlier attempt: the fix was told of it, but nobody has looked again since. Such a
finding is marked as from an earlier attempt, `earlier` in the result: it may be
fixed. The blockers of such a review are not listed: they were the reason of the fix.

## Recovery

- **The accepted slices are on `<prefix><slug>-partial`** from the first one on,
  while the run works: the run makes the branch, and moves it on after each
  accepted slice, or after each wave that landed one. A completed run deletes it,
  once the feature branch is there and holds the work. A run that ends in any
  other way leaves it, and at an end of the run's own the result's
  `partialBranch` names it. A run that you end because the installed pi-sdlc
  cannot continue it (below) may not name it: its message has the command that
  lists the branches to look at. Once finalize has made the feature branch, that
  one holds the work, and the partial branch is deleted. A run that was stopped or
  interrupted, or whose process died, leaves it too, at the slices accepted by
  then.
- **To look at it while the run works,** use `git log` and `git diff`, or a
  worktree of its own (`git worktree add --detach ../look <branch>`); do not
  switch the checkout the run was started from. The run moves and deletes the
  branch only from a commit where it put it, never while a worktree has it
  checked out, and never if the name is a symbolic ref. It leaves alone one that
  you moved or that it did not make, goes on without it, and tries again after
  the next slice. If the branch is not right in the end, one warning says why,
  where it is, what it lacks and which commit holds every accepted slice. A run
  that made the feature branch says nothing of a partial branch it never made;
  one of its own that it could not delete stays, and the warning names it.
- **A launch is refused while the partial branch exists.** The slug is only the
  start of a task's text, so the branch can be that of a run of this task, or of
  a task that begins the same, or the feature branch of a task whose name ends in
  "partial". Let a run that works end. Resume one that `/workflow` offers to
  resume, an interrupted one for example (below): it goes on with the branch. A
  run that was stopped (Stop in `/workflow`) or that ended cannot be
  resumed: its branch is yours to keep, rename (`git branch -m`) or delete (`git
  branch -d` refuses work that is not merged; `-D` deletes it even so, and that
  work is then on no branch of yours). To run a task beside it, begin its text
  with other words.
- **To find the accepted slices of a run that died or cannot go on,** list its
  branches. `<slug>` is the start of the task's text, lower case with dashes, and
  `<id>` the first 8 characters of the run id:

  ```sh
  git branch -lv '*/<slug>*' '*/<id>*'
  ```

  Look first at the feature branch `<prefix><slug>`: finalize makes it from all
  slices, so if the run made it, nothing is missing. If it is not there, look at the
  partial branch `<prefix><slug>-partial`. If that is missing too, or is not the
  run's, the slices are on the run's own branches, `pi-extensible-workflows/<id>…`,
  which stay until `/workflow` → Delete removes them. These two lines make a branch
  `my-<id>` from them that holds every accepted slice. Paste them into sh, bash or
  zsh, in the checkout the run was started from, on the branch you started it on:

  ```sh
  own() { git rev-list -1 -E --branches='*/<id>*' --grep="$1" --not HEAD; }
  git branch my-<id> "$(own '^sdlc[(][^/]*[)]' | grep . || own '^sdlc[(]')"
  ```

  They print nothing when the branch is made. `not a valid object name` means that
  no accepted slice was found. If the run was stopped amid parallel slices, the last
  commit can be a slice that is committed but not accepted yet.
- **Quitting pi leaves the run resumable**, in the foreground too: Ctrl-C twice,
  Ctrl-D, `/quit`, a closed terminal, a `kill`. So does leaving the session with
  `/new`, `/resume`, `/fork` or `/clone`: the run waits in the session that it was
  started in. (Pew stops a foreground run then, for good; pi-sdlc sets it back to
  interrupted at once.) In a large repository, wait some seconds before you start pi
  again and resume: a git command that was making a worktree works on after pi has
  ended, and if the resumed run meets it, the run fails.
- **Esc stops a foreground run at once and keeps it**, without a question. The
  agents at work are cut, and their steps start again later; what had ended is
  kept. One message in the transcript says so to you and, with your next message,
  to the main model, which is told to leave the run and its work alone.
  - *To go on*: type `/reload` in the session in which the run was started, or start
    pi again there, and choose `Resume`. A clone or a fork of the session shows the
    message too, but it does not have the run.
  - If git is making a worktree of the run, `/reload` (and `/new`, `/resume`,
    `/fork`) waits until it is made, for 10 minutes at most. pi says so after a
    second. While `/reload` waits, pi takes no keys; a `kill` of pi still works, and
    the run is kept.
  - A check that ignores the signal TERM can work on for up to 10 seconds after Esc.
  - Esc in the first moment, before the run has begun, ends it: nothing was done yet.
    The message says so, and `/sdlc-hybrid` starts it again.
  - *To end it*: do the same, but choose `Skip`, then Stop in `/workflow`.
  - Before that, `/workflow` still lists the run, but Resume and Stop only answer
    that they do not find it: pew forgets a run that Esc has cut until the session
    is loaded again.
  - `/reload` loads every extension again, not only pi-sdlc. What becomes of
    agents that another extension runs in the background is up to that extension:
    their processes may run on without their results reaching you. Other workflows of
    pew that work in the session are interrupted and offered beside this run. So let
    them end first, or start pi again later: the run waits.
  - If you can wait for the steps at work, choose Pause in `/workflow` instead.
    Their answers are kept, and Resume there works without `/reload`.
  - Esc does not reach a run that was resumed or moved to the background: it works
    on. Use Pause or Stop in `/workflow`, or quit pi.
  - "Abort workflow" (or Escape) in pew's dialog after a provider error keeps the
    run like Esc. In a run that was resumed it ends only that agent's turn, and the
    run goes on (pew 6.4.0): use Stop there.
  - `/reload` is a command of the terminal. pi-web has one of its own, but this was
    not tried there. In RPC mode, open the session in the terminal to go on.
  - If the transcript says that the run is over and cannot be resumed, pew had
    recorded something that pi-sdlc does not know, and it left the run as it was.
- **To end a run for good**, choose Stop in `/workflow`; Delete removes it then. While
  a run asks you something, Escape and Ctrl-C only close the question, and pew asks it
  again: answer it, or close the terminal.
- **A failed run is relaunched** with `/sdlc-hybrid`, never retried
  (`workflow_retry` is blocked), and so is one that was stopped. Pew's per-run
  branches and worktrees never collide with a new run's, but the feature branch
  `<prefix><slug>` and the partial branch must be free. Check an old feature
  branch before you delete it: it may hold the finished work of a run that was
  stopped in finalize. `/workflow` can delete a run's kept worktrees. Do not move
  a run's worktrees; copy what you need: finalize takes one that was moved with
  `mv` for removed, and deletes its branch and git's record of it.
- **After a quit, a crash or Esc** the run is interrupted: pi offers
  `Resume: sdlc-hybrid` at the next start of the session and `/workflow` lists it
  as interrupted. Resume continues it under the same run id and replays every step
  that had ended, a failed one too, without new model requests or commands; the
  step that was in progress starts again. Only a person can resume, **in the
  TUI**: the model's `workflow_resume` is refused, and pi's RPC mode exits at
  startup when that prompt is raised. So if you quit pi in RPC mode during a run,
  RPC mode does not open that session again until you have resumed or stopped the
  run in the TUI. A run whose state cannot be replayed stops with an error that
  says to relaunch. A run that goes on says so once in its log:
  `resumed: 23 recorded steps are taken over, the first new one is agent implement:a:0`.
- **A resumed run that the installed pi-sdlc cannot continue asks you**, before
  any model, command or write. That is a run that another version began, the last
  digit included, one whose configuration file cannot be read or is invalid, or one
  that would now take another step than its record has, because the configuration
  or the build changed. The question says which version began it, what is wrong with
  the file or which two steps differ, how to finish the run, and where its accepted
  slices are to be looked for:
  - *Keep it* (also Escape or Ctrl-C): the run waits and says so in its log.
    Nothing in it changes. Quit pi, install the version that began it, or repair
    the configuration or put it back, start pi and resume the run: it goes on as if
    you had not been asked (a run of 0.4 may not: see "Upgrading while a run is
    open"). A pi that still cannot continue it asks you again. Pause and Resume in
    `/workflow` do not: the run goes on waiting.
  - *End it*: the run ends `failed` with the same facts and cannot be resumed.
    The message has the command that lists the branches to look at. If two steps
    differ, the run first sees to it that a branch holds the slices accepted before
    that step, and the result names it: the feature branch, if it was made and holds
    them, else the partial branch, which stays where it is if it is further on. If
    that fails, there is a warning. At another version, or without a usable
    configuration, the run's record is not read: no branch is changed, and none is
    named. `ledger.json` and `ledger.md` in the launch directory stay as they were.

  Without a dialog (pi's print mode) the run waits and its log has the facts.
- **A git that was still at work when pi was killed** keeps its lock in the run's
  worktree. The resumed run waits until the lock is gone or has not changed for
  30 seconds, then removes it.
- **A killed process (SIGKILL)** can leave pew's worker (`pi-wf-*/child.cjs`)
  running and `pi-wf-*` directories in the runtime temporary directory. Kill the
  worker and remove those directories before relaunching.

### Changing settings of a stopped run

A run reads `config.json` when it is started and again when it is resumed after a
stop, never in between: a change that you make while it works, or a file that is
broken or gone for a while, does not touch it (Pause and Resume in `/workflow` are no
stop). After a resume, what the run has recorded stands, and the new values hold for
the steps still to come; an agent session that had begun keeps its instructions,
model, skills and extensions. If a new value would have led to another step than the
recorded one, or a recorded answer was given for something else than the run would
show now (a review of other lines, say), the run asks you before anything new runs,
and names both steps: put the setting back, or end the run (see "Recovery"). So
nothing passes unreviewed or unchecked because of a change (but for a gap of
milliseconds that `docs/runtime-facts.md` names).

| Settings | Changed between a stop and the resume |
|---|---|
| `aliases`, `models`, `timeouts`, `budget`, `steps`, `languages.max`, `languages.guides`, `childExtensions`, `providerRequirements`, `localHealthUrl`, `gitDotDirs`, `guardian.seedLedgerBytes`, `guardian.inForceBytes`, `artifacts.archiveDir` | Free. |
| `ladder`, `localRetryCap`, `localProviders`, `planReviewRounds` | Asks you if the run has taken more attempts or rounds than are allowed now. |
| `askRaiseToCritical`, `startAtCloud`, `maxSlices` | Asks you if the question to raise the run would come or go, or the recorded plan would not be valid. |
| `slices.maxFiles`, `slices.maxImplLines`, `slices.mechanicalFactor`, `slices.onExceed` | Asks you if a reviewed plan is over other limits now, or a path that was added to a slice no longer fits. |
| `slices.maxParallel`, `concurrency` | Asks you if a wave would have other slices, or the plan was reviewed for slices built one at a time and now is not, or the reverse. |
| `scoring` | Asks you if another command would run, or the plan's score gives another tier. |
| `reviews`, `review.chunkLines`, `review.testPathMarkers`, `review.testKeep`, `review.hygieneMarkers`, `review.skipMarkers`, `review.tamper` | Asks you if a diff that was reviewed would have met another gate, or been cut or flagged in another way. The role of a gate is free. |
| `guardian.enable`, `guardian.humanAt`, `guardian.rotateAfterSends`, `guardian.rotateAtTokens`, `guardian.maxRoundsPerTurn`, `guardian.maxConsults`, `guardian.maxAddedPaths`, `guardian.queueMax`, `guardian.adjustment` | Asks you if a recorded consult would have gone another way. |
| `finalizeCleanup`, `artifacts.commit`, `artifacts.dir` | Asks you once finalize has taken the step. |
| `featureBranchPrefix` | Asks you once a slice was accepted. If you end the run then, look at the partial branch under the old prefix too: it can hold more slices than the one the result names. |

What a prompt is made of besides (the steps' instructions, skills, guides,
`AGENTS.md`) is free too. The evidence, the archive and the report name the models
and limits that hold at the end, also for steps that ran under others. If you turn
the guardian off, questions that were queued are dropped, with a warning.

## Guards

- The model never starts or answers a run: `/sdlc-hybrid` records the exact
  workflow call (any other is blocked or rewritten), and the main model's
  attempts to answer a checkpoint or retry a run are blocked. You answer in
  `/workflow`. Child agents get an explicit extension list (`!*` plus your
  names), a per-step tool class, and no nesting or spawning tools (an exclusion of
  a tool pew does not authorize is dropped, so pew prints no warning for it).
- A provider that needs an extension in every child (say an auth extension) is
  declared in `providerRequirements`. The build fails if a routed model's
  provider lacks it in `childExtensions.base`; otherwise the child would run
  silently without it.
- Check commands are time-bounded; one that cannot run is never read as a red.
  Before every check the machine marks the checkout's new files intent-to-add
  (`git add -N`), so a check that reads the git index (a Nix flake) sees what the
  agents just created; a marking that fails is "could not run", not a red.
  After each implementer turn the machine verifies the slice checkout: a commit
  is folded back; a branch switch, a detached HEAD or a reset off the slice's
  base stops the slice (`human_stop`) at once, so no further agent works in a
  checkout the run does not own.
  pi-extensible-workflows commits a worktree after every agent that runs in it
  (its runtime snapshot), the review agents included. The machine therefore
  records the tree the reviewers see, and its commit folds those snapshot
  commits back and commits exactly that tree: a tree that changed after the
  review is refused (`commit_failed`, naming both trees; nothing is committed),
  and no snapshot commit ends up on a slice branch. The repository's commit
  hooks run; a hook that changes the committed tree (say, a formatter that
  stages its edits) gets its commit undone and is refused the same way, so a
  slice commit is always exactly the reviewed tree. The start of a slice built
  inline no longer runs a `post-merge` hook; that of a wave's slice never did.

## Upgrading while a run is open

An open run belongs to the version that began it. After an update pi-sdlc asks
what to do with it when it is resumed (see "Recovery"); it neither goes on with it
nor ends it by itself. That is for a stopped run: let one that works end before
you activate another version, or (from 0.5 on) quit pi first. A run that works does
not read `config.json` again, but the files that it names (instructions, guides,
the agents' extensions and skills) are read as each agent starts, and may be other
ones by then, or gone. So finish the run first, or keep it and go back to its version
for as long as it takes. A run of 0.4 or older has no version in its record; the
question says so.

0.4 itself cannot resume every run that it began. If an agent turn had failed before
the stop, or if the run was stopped while finalize removed worktrees, it may ask
models again for what they have answered, and then end the run as `failed`. While a
run works, 0.4 keeps no partial branch either. So before you go back to 0.4, make a
branch of your own from the accepted slices, unless the feature branch is there: the
question has the two lines for it, and so has "Recovery" above.

And go back only for a run that the older version began: 0.4 refuses one that a later
version began (`call.json is not exactly {call, runId}`), and that run is then over.

## Upgrading from 0.6

`config.json` stays at version 4 and no setting is new.

- **Let every run that works end first**, or quit pi, and restart pi afterwards. A run
  that 0.6 began and that waits belongs to 0.6: 0.7 asks what to do with it (see
  "Upgrading while a run is open").
- **`finalCheck`** in `.pi-sdlc/checks.json` is new and optional (see "The repository's
  own check"). 0.6 refuses a file with this key, so upgrade everyone who launches in the
  repository before you add it.
- **With `finalCheck`, a run can end `failed` after it made the feature branch.** The
  branch stays. A file without the key works as before.
- **The flake is checked with pi 1.12.0** (0.6.0: pi 1.10.0).

From an older version, read the sections below as well.

## Upgrading from 0.5

`config.json` stays at version 4 and no setting is new.

- **Let every run that works end first**, or quit pi, and restart pi afterwards: 0.5
  reads `config.json` for every agent. A run that 0.5 began and that waits belongs to
  0.5: 0.6 asks what to do with it (see "Upgrading while a run is open").
- **`completed` can come with a warning about your checkout.** If you commit or edit in
  it while a run works, the run no longer ends `failed` and no longer keeps its
  worktrees. The warning says to rebase or merge the feature branch.
- **The message of a run has more lines when findings are open** (`OPEN: …`), and the
  result has the new field `findings`. A script that reads only the last line, or
  checks the result against the old fields, has to be changed.
- **Esc no longer ends a run.** It waits, and pi offers it again after `/reload` or at
  the next start. To end it, choose `Skip` there, then Stop in `/workflow` (see
  "Recovery").
- **A plan has to mark its new files** (`creates`). The planner is told so. A plan that
  names a file which is not there and not marked goes back to it.
- **Flags inside a task are refused**, also on a line joined by `\` and with a long dash
  for the `--`: put `--` before a task that speaks of `--tier` or `--context`.
- **`pi -p` and JSON mode refuse a launch**, with exit code 1: no run could begin there.
- **`.pi-sdlc/checks.json`** is new and optional: see "The repository's own check".
- If you have instructions of your own for `plan`, `plan_review`, `pre_review`,
  `final_review`, `audit` or `fix`, compare them with the package's: these changed.

From 0.2, read "Upgrading from 0.3" and "Upgrading from 0.4" as well. The option
`workflows.hybrid.riskFloor` is gone: `scoring` took its place (see "Requirements, tier
scoring and flags"). Remove it if you had set it. End a run that 0.2
began, and relaunch its task.

## Upgrading from 0.4

- **Do not activate the new version while a run works**, and restart pi afterwards.
  With a new setting in `config.json` (`scoring.commands`, say) a run of 0.4 that
  works ends as `failed` at its next agent.
- **Finish open runs with 0.4 first**, or relaunch them (see "Upgrading while a
  run is open"). `config.json` keeps its version; every new setting is optional.
- **A branch `<prefix><slug>-partial` that a run of 0.4 left** now refuses a
  launch of a task with the same name. Rename or delete it (see "Recovery").
- **Quitting pi no longer ends a run in the foreground.** The next start of the
  session offers to resume it. To end it for good, choose Stop in `/workflow`.
- **The overview at the design approval is a summary now.** It explains the
  change and its architecture; the requirements, assumptions and risk signals are in
  `design.md` beside it. If you approved by the list, read that file. The slot
  `cloudFast` lets a small model write the overview below tier `critical`. If you
  replaced `steps.brief.instructions`, take out a rule that asks for requirement ids:
  the overview's form allows none, so each run would pay for a correction and warn.
- **A launch that builds slices in parallel is refused if git is older than
  2.41.** 0.4 did not look, and the run failed later. `slices.maxParallel = 1` works
  with an older git.
- **A git hook less:** the start of a slice that is built alone no longer runs a
  `post-merge` hook.

## Upgrading from 0.3

- **Finish every open run before the upgrade**, or stop and delete it in
  `/workflow` (Delete also removes its worktrees and their branches). Version 0.4.0
  itself resumes a 0.3 run without a question, and resuming one with independent
  slices can reset the finished slices' branches, build and pay for every slice
  again, and still end `failed` without a feature branch.
- **Checks of independent slices now overlap.** 0.3 built one slice at a time;
  0.4 builds independent slices at the same time. A check or suite check that
  needs what only one process on the machine can have may now fail. If your
  tests need such a thing, set `slices.maxParallel = 1`; or say so in the task or
  a `--context` file: the planner is told to chain such slices.
- **What `slices.maxParallel = 1` gives back.** Checks run as in 0.3: one slice is
  built at a time, on top of all that were accepted before it; no two checks of a
  run overlap; a slice's checks run in the worktree it was built in, where files
  that its agent made and git ignores are still there, and not again on a merged
  tree. The order does not come back: 0.3 built slices as the plan listed them,
  0.4 goes by `dependsOn` and then by slice id. Open 0.3 runs cannot be resumed at 1
  either, and checks of two runs at the same time can overlap, as in 0.3.
- **A check must now prepare what git ignores.** A check or suite check that needs a git-ignored file
  which its agent made (`node_modules`, build output) passed in 0.3. The merged
  tree of parallel slices is checked where no agent worked, so it can fail there
  (not at `slices.maxParallel = 1`, where nothing is merged; the planner is asked
  for such checks all the same).

## Install (Home Manager)

The module sets options of [pi-setup](https://github.com/GRBurst/pi-setup)'s
module (`programs.pi`: the extension registry and the agent directory). Add both
flakes, make them follow your inputs, and import both modules:

```nix
inputs.pi-setup = {
  url = "github:GRBurst/pi-setup";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home-manager";
};
inputs.pi-sdlc = {
  url = "github:GRBurst/pi-sdlc";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home-manager";
  inputs.pi-setup.follows = "pi-setup";
};

# Home Manager configuration
imports = [inputs.pi-setup.homeModules.default inputs.pi-sdlc.homeModules.default];

programs.pi.enable = true;
programs.piSdlc = {
  enable = true;
  # Placeholders: use your providers' and extensions' real names; drop
  # providerRequirements if no provider needs a child extension.
  # The slots, "provider/model" without a thinking level. The default cells
  # need all but cloudFast: when it is set, it writes the overview (without
  # thinking) instead of cloudMid, but not at tier critical. Another choice:
  # workflows.hybrid.models.brief, for all tiers or per tier.
  slots = {
    localFast = "local/fast";
    localDeep = "local/deep";
    # cloudFast = "cloud/small";
    cloudMid = "cloud/mid";
    cloudTop = "cloud/top";
  };
  localHealthUrl = "http://localhost:8080/health"; # the full probe URL; null skips it
  # Extension install names every agent loads, and what a provider needs
  # (the required name must be in `base`; a name matching no extension is silent):
  childExtensions.base = ["auth-ext"];
  providerRequirements = {cloud = "auth-ext";};
};
```

`localProviders` (which providers count as local) defaults to the providers of
the two local slots. Extension names are links below
`<agentDir>/<extensionLinkDir>` (`extensions` by default). Set
`programs.pi.package` unless pi comes from elsewhere (default null: no pi binary).
`programs.piSdlc.enable` needs `programs.pi.enable`: pi-setup links the
extension registry only when pi is on, so the build fails otherwise.

**Required:** pi loads pew only if its `settings.json` `packages` list contains
`programs.piSdlc.pewPackageEntry` (a store-independent link path;
`pewSupersededEntries` lists older shapes to remove). The module does not edit
pi's settings: add the entry with your own settings mechanism. pi-setup's
`settings.seed` is written once, only when the settings file does not exist yet.
Without the entry `/sdlc-hybrid` stops at its first check, "pew loaded".

**Defaults you need.** Slices at most 8 files and 400 lines (`slices.maxFiles`,
`slices.maxImplLines`), `review.chunkLines` 150, `maxSlices` 8,
`workflows.hybrid.localRetryCap` 2, plan review rounds 2, check timeout 15 min
(`timeouts.checkMs`), agent 20 min (`agentMs`), implement/fix 45 min
(`implementMs`), 40 turns per implement attempt (`budget.implementTurns`).

**Config version 4.** `config.json` has `version = 4`; a file of an earlier
version (1, 2 or 3) is rejected with one error: re-render it with the current
pi-sdlc Home Manager module. Every v0.2 option has a default; two change behaviour: the guardian is
on, and `startAtCloud` is off (v0.1 allowed the slice flag at `critical`).

**Concurrency.** `workflows.hybrid.concurrency.local` (default 1, for
`localProviders`) and `.cloud` (default 3) limit the agents running at once per
lane; each is 1..16, together at most 16. Their sum is the `concurrency` of
pew's `settings.json` and the most slices built at the same time, unless
`slices.maxParallel` (1..16, default null: no limit of its own) is less. The lanes
limit agents only, not checks: those of slices built at the same time overlap. Set
`slices.maxParallel = 1` if your tests need a fixed port, one database or the like;
pew's `concurrency` stays as it is.

**Other options.** `workflows.hybrid.*` (models, ladder, reviews, caps,
`askRaiseToCritical`, `finalizeCleanup`, `startAtCloud`, `scoring.*`,
`guardian.*`), `slices.*`, `review.*`, `budget.*` (`guardianTurns`, default 15),
`languages.*`, `timeouts.*`, `steps.<step>.*`, `featureBranchPrefix` (default
`sdlc/`), `gitDotDirs`
(absolute git dirs of dotfile repositories the precheck refuses),
`childExtensions.research` (extra extensions for design, plan, plan-review and
review agents, e.g. web search), `artifacts.*`. Every option, default and bound
is in [`modules/pi-sdlc.nix`](modules/pi-sdlc.nix); invalid combinations fail the
build.

Home Manager manages `config.json` and the pew link in `<agentDir>/pi-sdlc/`,
pew's `settings.json` with the model aliases, and one registry entry; never
`<agentDir>/pi-sdlc/` as a whole, because launch directories are written there.
The resolved alias table is read-only as `programs.piSdlc.aliases`.

**Model aliases are managed through Nix only.** pew's `/workflow` alias editor
replaces its read-only settings link with a regular file and breaks the next
activation. Do not use it; change slots and cells in Nix.

**pew's `concurrency` is global.** The value the module writes to pew's
`settings.json` (local + cloud) is the default of every pew workflow you start,
not only of `/sdlc-hybrid`; a launch can name its own, as `/sdlc-hybrid` does, and
a trusted project can set another default. The local and the cloud limit hold per
run: two runs at once can each use both in full (pew runs at most 16 agents at once
per pi process).

## Artifacts

- Each run's **launch directory** `<agentDir>/pi-sdlc/launch/<nonce>/` (the
  recorded call, the `--context` snapshot, `overview.md`, `design.md`,
  `tier.json` (see "Tier audit"), and with questions `ledger.json`, `ledger.md` and `proposals/`)
  is kept.
- `artifacts.commit = true` also commits `overview.md`, `design.md` (with the
  design's assumptions, rejected alternatives and risk signals), `plan.md` (each
  slice's `covers` and `dependsOn`; the adjustment slice marked) and a non-empty
  `ledger.md` to the feature branch under `artifacts.dir/<slug>/` (default
  `docs/sdlc`; off by default).
- `artifacts.archiveDir` (absolute, default null) archives those texts, the
  ledger and `proposals/`, every kept review record and check output and the
  report to `<archiveDir>/<slug>-<runId>/`.
- The result is the branch `<featureBranchPrefix><slug>` (`<slug>`: the task
  text reduced to `[a-z0-9-]`, at most 40 characters). A run that does not
  complete leaves its accepted slices on `<prefix><slug>-partial` instead
  ("Recovery"); its worktrees are kept and listed. The report totals tokens and
  cost by step, model, and local or cloud.

## Extension points

Gates are data; phases are code (one pure module each). A new step is a registry
entry, an instructions file, a config default and a module option.

**Surfaces manifest.** `.pi-sdlc/surfaces.json` in the repository:
`{"version": 1, "surfaces": [{"glob": "src/auth/**", "kind": "auth_security_trust", "level": 1}]}`.
Globs are toplevel-relative; `kind` is a risk kind and `level` 1 or 2.

**Witness format.** A witness is `{kind, level, path, rule, detail}`: a risk of
one `kind` and `level`, as in the manifest, at one file. `rule` says what found it:
`surface`, `command`, `fan_in` or `tests`.

**Witness commands.** `workflows.hybrid.scoring.commands` lists up to 8 commands of
your own that report risks, for example a wrapper around a linter:

```nix
programs.piSdlc.workflows.hybrid.scoring.commands = [
  {
    name = "secrets";
    cmd = "sh tools/scan-secrets.sh";
  }
];
```

Once the plan is approved they are run in this order, each by `/bin/sh -c` at the
top of the checkout the run was launched from. A command prints one JSON document
on stdout:

```json
{"version": 1, "witnesses": [
  {"kind": "auth_security_trust", "level": 2, "path": "src/login.ts", "rule": "command", "detail": "reads a token"}
]}
```

- A document holds at most 256 witnesses, each with exactly these keys, none of
  them twice. `rule` is always `command`, `path` is relative to the top of the
  repository, without `.` and `..`, and `detail` has 1 to 256 characters.
- Build the document with a JSON tool, for example `jq`, not with `printf`: a file
  name with a quote in it can change what the document says. `sh` does not notice a
  scan that fails in `scan | jq …`: check its exit code yourself.
- A command is told nothing about the plan and reports on the whole repository.
  Witnesses on files outside the plan are dropped without a trace, and so is one
  whose `path` is not spelt exactly as `git ls-files -z` prints it (another case, a
  trailing blank). Of several on one file and kind the highest level counts.
- What counts adds points and vetoes like the built-in witnesses. A command can
  raise a level, never lower one. If the tier question follows from it, its dialog
  shows the kinds of risk or, for an undecided score, the command and its error,
  but neither files nor details. Those are in the run's `score` evidence and, with
  `artifacts.archiveDir`, in the report's `## Tier` section as
  `command <name>: <detail>`.
- A command may print 1 MiB and has 120 s, then it is ended. If it fails, takes
  longer or prints anything but the document, none of its witnesses counts, the
  commands after it are not run, and the score is undecided, so `critical`; the run
  goes on. For an exit code other than 0 the reason has the last line of its stderr.
- Commands run as you, without a sandbox and with an empty stdin. They must leave
  the checkout clean: pew opens no worktree beside uncommitted or new files, and
  the run would fail.

## Prerequisites

pi 1.12.0 and pew 6.4.0 (this flake pins pew), `git` 2.41 or newer (merging slices
built in parallel needs it, and the launch checks it; at `slices.maxParallel = 1`
nothing is merged, and pi-sdlc's own git commands also work with 2.36), and GNU
coreutils (`timeout`, `mktemp`, `tail`, `wc`, `cat`, `rm`) and `/bin/sh` on the pi
process's `PATH`.

## Limits and follow-ups

- F1: an isolated annotator that may only raise the tier, with a mechanical
  verifier. When: the records hold at least 10 askable runs, and in one run at
  `low` or `standard`, in a repository with a manifest, a review or the owner
  found a risk of the five declared kinds that the score had missed.
- F2: per-slice diff-time scoring (comment and doc hunk filter, destructive
  deny-list); it may raise slice gates. When: a run at `low` or `standard`
  accepts a slice with a destructive line, or a ruling adds a non-test path that
  the manifest lists.
- F6: a labelled corpus of real tasks as a regression harness. When: a default
  weight, threshold or built-in extractor is about to change; the corpus is then
  the first slice of that work.

- Normal git repositories only: no dotfile repositories, none without a commit.
- Only slices are built in parallel: the other phases, and the turns and reviews
  of one slice, run one agent at a time. `slices.maxParallel = 1` turns parallel
  slices off. It holds per run: checks of two runs at the same time can overlap.
- Starting context is files only. A chat export, starting from a given plan, and
  context for review and fix prompts are not supported yet.
- A free-text note channel at a proposal's checkpoint (an ask tool) and design
  clarification rounds at C1 are follow-ups.
- Open: phases as data, local-only and cloud-only workflows, a plan checkpoint
  for tier `critical`, pruning of launch directories.

## License

MIT, see [`LICENSE`](LICENSE).

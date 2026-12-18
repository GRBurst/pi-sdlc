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
of stronger models until a human is asked.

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
  directory (`<agentDir>/pi-sdlc/launch/<nonce>/`) when it starts (a snapshot: later edits do not reach the run) and
  agents get paths, never the content in a message. Only recon, design, brief and
  plan see them.
- Flags go before the task; `--` ends them.

Prechecks report all failures at once: pew loaded, session idle, valid config, a
git repository at its root (not a dotfile repository) with a commit and a clean
tree, a free feature branch, the local server answering, a git identity.

**Keep the checkout unchanged until the run ends** (no commits, no edits, no
branch switch). The slice worktrees are created from your checkout once, when
the plan review has passed (under pew's run directory, not in
`<repo>/.worktrees`), and finalize compares the checkout with the commit the run
started from. A run takes hours and does not re-check along the way: a moved
checkout fails the run instead of stacking work on a moved base. The run never
modifies your checkout or branch.

It also activates `grep`, `find`, `ls` in the main session if inactive: one
tool-set change, a prompt-cache miss for providers that cannot patch a prompt
mid-conversation.

## Phases

1. **Recon, design.** A read-only agent surveys the repository; a design agent
   proposes the approach and the tier.
2. **Brief and checkpoint C1.** A plain-language overview (`overview.md`: tier
   and why, acceptance criteria, what changes for you) is written to the launch
   directory and shown for approval. On reject the run ends: give feedback in
   chat or a handover file and relaunch. C2 optionally asks to raise the run to
   `critical` (`askRaiseToCritical`, default on). These are the only human
   checkpoints; there is no plan approval.
3. **Plan and plan review.** Slices, each with files, a test, a check command and
   a size estimate, reviewed by a fresh agent (two rounds at most by default).
   The check commands run unseen by you; the review records and the report list
   them.
4. **Slices**, in plan order, each in its own worktree. Before slice 1 the plan's
   suite check runs once in slice 1's fresh worktree; if it is already red the
   run fails instead of blaming the slices. Per slice: a **red** turn (its check
   must fail), a **green** turn, then the gates in order: scope (only the slice's
   files changed), the slice's check, the suite check, the tier's review gates.
   The machine commits, never an agent. A failing attempt moves up the
   **escalation ladder**: fast local model, deep local model, then the cloud rungs
   (mid, top, top with more thinking), never back to local. `localRetryCap`
   (default 2) is how many local attempts a slice gets, the first included. A
   regression, a false "tests pass" claim or a repeated failure skips the
   remaining local attempts. When the ladder ends the run stops for a human; if
   any slice was accepted it leaves a partial branch (`<prefix><slug>-partial`).
5. **Finalize.** Optional cleanup (re-checked against every slice's check and
   the suite), optional committed artifacts, the feature branch, removal of the
   slice worktrees, the usage report.

## Routing

Roles by tier in slot notation `<slot>:<thinking>`. Defaults (`F` = `localFast`,
`D` = `localDeep`, `M` = `cloudMid`, `T` = `cloudTop`):

| Role | low | standard | critical |
|---|---|---|---|
| recon | F:high | F:high | F:high |
| design | T:high | T:high | T:high |
| brief | M:medium | M:medium | M:medium |
| plan, plan review | M:medium | M:medium | M:high |
| implement (rung 0) | F:high | F:high | F:high |
| pre-review | F:high | F:high | F:high |
| final review | D:xhigh | M:medium | T:high |
| audit (a gate at `low` only) | M:medium | – | – |
| cleanup | F:low | F:low | F:low |
| fix ladder, rungs 1–4 | D:xhigh, M:medium, T:high, T:xhigh | same | same |

A critical slice marked to start in the cloud uses `implementCloud` (M:medium)
as rung 0. `recon` and `design` run before a tier exists, so they read the
`standard` cell (or the `--tier` floor if higher): their `low` cells are never
read. Every cell is configurable, for all tiers or per tier.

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

## Guards

- The model never starts or answers a run: `/sdlc-hybrid` records the exact
  workflow call (any other is blocked or rewritten), and the main model's
  attempts to answer a checkpoint or retry a run are blocked. You answer in
  `/workflow`. Child agents get an explicit extension list (`!*` plus your
  names), a per-step tool class, and no nesting or spawning tools.
- A provider that needs an extension in every child (say an auth extension) is
  declared in `providerRequirements`. The build fails if a routed model's
  provider lacks it in `childExtensions.base`; otherwise the child would run
  silently without it.
- Check commands are time-bounded; one that cannot run is never read as a red.
  Before every check the machine marks the checkout's new files intent-to-add
  (`git add -N`), so a check that reads the git index (a Nix flake) sees what the
  agents just created; a marking that fails is "could not run", not a red.
  After each implementer turn the machine verifies the slice checkout: a commit
  is folded back, a reset or branch switch fails the attempt.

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
  # Four slots, "provider/model" without a thinking level (all four are
  # needed by the default cells):
  slots = {
    localFast = "local/fast";
    localDeep = "local/deep";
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

**Other options.** `workflows.hybrid.*` (models, ladder, reviews, caps,
`askRaiseToCritical`, `finalizeCleanup`), `slices.*`, `review.*`, `budget.*`,
`timeouts.*`, `steps.<step>.*`, `featureBranchPrefix` (default `sdlc/`), `gitDotDirs`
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

## Artifacts

- Each run's **launch directory** `<agentDir>/pi-sdlc/launch/<nonce>/` (the
  recorded call, the `--context` snapshot, `overview.md`) is kept.
- `artifacts.commit = true` also commits `overview.md`, `design.md` and `plan.md`
  to the feature branch under `artifacts.dir/<slug>/` (default `docs/sdlc`; off by default).
- `artifacts.archiveDir` (absolute, default null) archives those three texts,
  every kept review record and check output and the report to
  `<archiveDir>/<slug>-<runId>/`.
- The result is the branch `<featureBranchPrefix><slug>` (`<slug>`: the task
  text reduced to `[a-z0-9-]`, at most 40 characters). A run that stops for a
  human after accepting slices leaves `<prefix><slug>-partial`; worktrees of a run
  that did not complete are kept and listed. The report totals tokens and cost
  by step, model, and local or cloud.

## Extension points

Gates are data; phases are code (one pure module each). A new step is a registry
entry, an instructions file, a config default and a module option.

## Requirements

pi 1.10.0 and pew 6.4.0 (this flake pins pew), `git`, and coreutils (`timeout`,
`mktemp`, `tail`, `wc`, `cat`, `rm`) and `/bin/sh` on the pi process's `PATH`.

## Limits and follow-ups (v1)

- Normal git repositories only: no dotfile repositories, none without a commit.
- One agent at a time (concurrency 1); parallel cloud agents are a follow-up.
- Starting context is files only. A chat export, starting from a given plan, and
  context for review and fix prompts are not supported yet.
- A failed run is relaunched, not retried (`workflow_retry` is blocked).
- Open: phases as data, local-only and cloud-only workflows, a plan checkpoint
  for tier `critical`, pruning of launch directories.

## License

MIT, see [`LICENSE`](LICENSE).

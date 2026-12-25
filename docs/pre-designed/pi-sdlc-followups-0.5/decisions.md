# Follow-ups after 0.4.0: decisions

Base: `feat/2b2-max-parallel` (0.4.0 with `slices.maxParallel`). Integration branch:
`feat/followups-0.5`. One branch and worktree per stream, tests first, a fresh
review per stream, one final review of the whole. Version 0.5.0 is set once, at the
end, by the orchestrator: no stream touches the package version.

| stream | item | state |
|---|---|---|
| G | refuse a launch with a git too old for waves; say why a slice began again | decided below |
| T | readable one-line model text (`inline`) | decided below |
| W | F3, witness commands | design approved by the owner, adapted below |
| R | resume: finalize, interrupted runs, a run of an older version | own spec: `resume.md` |
| S | F1, F2, F4, F5, F6 | own spec: `scoring-and-audit.md` |

## G1: git too old

`git --attr-source` came with git 2.41; without it a wave fails late, after paid
work. A new precheck `P13` refuses the launch when the configuration can build
slices in parallel (`batchWidth(cfg) > 1`) and git is older than 2.41. The message
names the found version, the needed one, and `slices.maxParallel = 1` as the way
to go on without an update. With a width of 1 nothing is checked: 0.3's needs
stand. A version that cannot be read fails the check and quotes what git said
(refusing is cheap before a run, a late failure is not). `git version 2.39.3
(Apple Git-146)`, `2.41.0.rc1` and `2.41.0.windows.1` must parse.

## G2: why a slice began again

A slice begins again after a merge conflict, or because a ruling widened a path it
had built on. The reason is dropped today; only the attempt count shows it. Keep
it (bounded, one line, names the conflicting files where the queue knows them) and
show it where the owner reads about attempts: the slice's section in `report.md`,
and the live phase or log line if one exists. The new attempt's implementer is
told too, as plain context, since its worktree differs from the first one.
A persisted record that lacks the field (a run begun under 0.4.0) stays valid.

## T: readable one-line text

`inline` escapes every markdown-significant character. The guarantee that stays:
nothing in the result opens a heading, list, quote, table, code, emphasis, link,
autolink, image, entity or tag, wherever the callers put it (at the start of a
block, after a bullet, in the middle of a line). What changes: a character is
escaped only where it could start one of those. The owner's example
`(int 0..20 / int 1..100)` must come out unchanged, and so must `a-b`, `v1.2.3`,
`src/core/text.ts:37`, `f(x)`, `snake_case` if the renderer agrees. The proof is
pi's own renderer (the `marked` version it ships), not a reading of the CommonMark
text: for generated hostile input the rendered text equals the input's one line and
holds no markup token.

Text that stays Markdown (the brief in `overview.md`, the design's summary and
design in `design.md`) is separated, not sanitized. Two rounds of escaping
whatever a brief may leave open still leaked and put backslashes into its code.

- **T1. The view separates.** pi shows an `overview.md` as two components, the
  brief and the core's sections, split at the last `## The full design`
  line (`## Design assumptions` in entries of older versions). What a brief leaves open ends there. The file is unchanged.
- **T2. Control characters go** where the text enters, before the overview's gate:
  a terminal obeys them across components. Bidi controls go too; the zero-width
  characters stay, as emoji need them.
- **T3. Three rules are left** (`tidyBrief`): a comment opener outside a fence
  shows as text, an
  open fence is closed, and a link definition with a requirement id for its label
  shows as text, as the gate counts the id.
- **Known limit.** On GitHub `overview.md` and `design.md` are one text: an html
  element, math or a definition the model left open may swallow the core's sections
  there. The brief comes from the same design work as the assumptions, so the rules
  guard against accidents, not an attacker; the owner decides in pi.

## W: F3 on top of 0.4.0

`f3-witness-commands/` holds the design (31 requirements) and overview the owner
approved on 2026-12-21, and the reviewed plan. They were written against 0.3. Changes:

- **W1. No config version bump** (replaces AC-1, CT-1's "required", the version
  parts of AC-6, AC-7, AC-18). 0.4.0 already is version 4, and `slices.maxParallel`
  brought optional keys. `scoring.commands` is optional and means `[]`; a file
  rendered by the 0.4.0 module stays valid, and a run without commands is unchanged.
- **W2. No package version change** in this stream (see the top).
- **W3.** Line numbers in the design are of 0.3: find the code by name. Baseline and
  plan evidence have changed since (`firstBuilt`); the reads keep the order of AC-11.
- **W4. A dropped witness is counted** in the plan evidence's log line if one exists;
  otherwise as designed (silently). No new state for it.
- All other requirements stand.

## S: scoring and audit

`scoring-and-audit.md` is accepted as written, with its recommendations for Q1 to Q4
(orchestrator's decision; the owner may overrule Q1 to Q4). Built in 0.5: F4 and F4b,
slices S1 to S5, after streams W and G are merged. F1, F2 and F6 wait for the
triggers named there; F5 is dropped.

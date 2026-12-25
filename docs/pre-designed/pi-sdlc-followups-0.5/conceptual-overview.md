# The overview at C1 is conceptual

Owner's request (25 Dec 2026): the report shown for the design approval is only for the human. It should explain, on a
conceptual level, the change, how it is applied and why, with the architecture as its focus. Acceptance criteria and the rest are
summarised, not listed. Plain language, without losing architectural detail. Written by a separate small model (Haiku, no
reasoning) with instructions made for it. The owner is building a tool for a mechanical quality gate that is added later.

## Today

The step `brief` writes `overview.md`. Its prompt asks for every requirement by its id, the overview gate fails the run when one is
missing, and the core appends every assumption and every risk signal. A real design gives 30 bullets of ids and exact values
(`f3-witness-commands/02-overview.md`), and nowhere says how the parts work together.

## Decisions

- **O1, one step, new content.** `brief` stays the dedicated step; no phase is added. The overview has these parts, under fixed headings:
  1. title, and in two or three sentences what changes and why;
  2. the architecture: the parts, what each is responsible for, how they work together, where the new part sits in what exists,
     which boundaries (interfaces, stored data, trust) move. The longest part;
  3. why this way: the decisions that shape it, and what was rejected for which reason;
  4. what must hold: the acceptance, grouped into a few statements by meaning. No ids, no exact error texts or limits, unless the
     decision hangs on one;
  5. what changes for the owner, and what stays;
  6. risks and open points: the assumptions the owner may not share and the risks that matter, in plain words; the tier with its reason.
  Exact headings and wording are the implementer's, found by trying them (O6).
- **O2, nothing is lost.** The complete design (`design.md`: requirements, assumptions, alternatives, risk signals, tier) is written next to
  `overview.md` in the launch directory at the same time, by the core, with the function that writes the committed `design.md` today. The
  core ends the overview with one short section: that a model wrote the text above and nothing compared it with the design, where the full
  design is, and how many requirements, assumptions and risk signals it has. It replaces the two appended lists. When C1's context has to
  be cut, the text above is cut and this section stays whole. The launch directory is written once, so its `design.md` says that its tier
  is the one at C1. The guardian keeps getting the design itself, so no check depends on the overview's detail.
- **O3, the gate checks the form.** `overviewProblems` returns readable problems instead of missing ids: a missing or empty part, too long
  (the target is what fits a checkpoint's context, `C1_CONTEXT_MAX`, together with the core's section, so that a dialog shows all of it),
  a requirement id, a code block, a part that is not in the form (it could pass for the core's section). A problem of one passage quotes it,
  one of the whole text says so. The second brief is a correction, not a new text: its prompt is the first one plus the previous overview,
  as fenced data, and the problems, and asks to correct those passages, keep every other sentence and answer with the whole overview.
  A second miss no longer fails the run: a matter of style must not cost a finished design. The owner gets the text, and the run a
  warning that names the problems. The core's section names them too, briefly and in the core's words, so that the owner reads them where he
  decides. An empty first text fails as today. If the correction fails, or has more problems than the first text
  or lost a part of it, the first text stays, with the same kind of warning; only a stopped run ends there.
  The gate is one function from text to a list of problems, the place where the owner's tool is added. Its interface is not known yet:
  nothing is built for it, no option is reserved.
- **O4, model.** A fifth slot `cloudFast` in the Nix module, null by default. `models.brief` defaults to `cloudFast:off` when the slot is
  set, but at tier critical, and to today's `cloudMid:medium` otherwise (owner, 25 Dec: the trials had Haiku mislead on a security design). `config.json` holds resolved models, so its format and version do not change.
- **O5, instructions for a small model without reasoning.** Short, positive, concrete rules in a fixed order, the output's skeleton given, one
  short example of good and bad wording (not from the domain of this repository, so that it is not copied), input marked as data; a planted
  instruction is not followed, but reported among the risks. The
  prompt gives the design's fields in the order the overview needs them, not one JSON line, if that proves better.
- **O6, evidence.** The wording is chosen by trial on at least four real designs of past runs, of different size, with `anthropic/claude-haiku-5-5` and
  thinking off, against `claude-sonnet-5-6:medium` with the same prompt. Each result is compared with its design: invented facts, wrong
  facts, a missing decision or trust boundary, an assumption that should have been told. If Haiku without reasoning is not faithful
  enough, that is reported, not hidden.
- **O7, not in scope.** Proposals of the guardian and of the adjustment, C3, and the report.

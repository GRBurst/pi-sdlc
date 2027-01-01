# TODO

- [x] Abortion / cancellation and resume handling needs to be more robust
- [x] Execute independent slices in parallel
- [x] Escape model text also in table cells, ledger events and warnings (`cell`, `oneLine`): links and bold in it still render
- [x] The overview at the design approval explains the change and its architecture instead of listing requirements
- [ ] Connect the owner's quality gate tool to the overview's check (`overviewProblems` in `core/brief.ts`) — blocked on the tool: it is called offline (owner, 31 Dec), so no interface to wire yet; `overviewProblems` stays the one seam
- [ ] Let a second model compare the overview with the design: no check of its form finds a wrong fact
- [ ] Per-rung fallback models: a local rung whose model does not answer is retried once on its own fallback at the same thinking, instead of spending the local retries — brief: `docs/pre-designed/local-rung-fallback/brief.md`
- [x] It seems like only local main models are capable of starting the `/sdlc-hybrid` workflow. If the command is entered with a anthrophic model, it always fails. — the cause was G1 reading the nonce only from an object `args`: Claude models behind a LiteLLM gateway send it as a JSON string, so every launch was blocked as "runs only from a pending launch" (`b2597ad`, 0.3.0). The owner started a run with a Sonnet main model on 31 Dec; reopen with a transcript if it returns.

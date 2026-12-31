# TODO

- [x] Abortion / cancellation and resume handling needs to be more robust
- [x] Execute independent slices in parallel
- [x] Escape model text also in table cells, ledger events and warnings (`cell`, `oneLine`): links and bold in it still render
- [x] The overview at the design approval explains the change and its architecture instead of listing requirements
- [ ] Connect the owner's quality gate tool to the overview's check (`overviewProblems` in `core/brief.ts`)
- [ ] Let a second model compare the overview with the design: no check of its form finds a wrong fact
- [ ] Fall back to a cloud rung when a local model cannot be reached: an unreachable local server is only an `AGENT_FAILED`/`AGENT_TIMEOUT` attempt failure, so the ladder spends the `localRetryCap` local attempts (and pew's TUI "Change model" dialog each) before it climbs to cloud; a rung that failed on an agent fault should go to the next cloud rung, or to a `localFallback` alias, instead of the next local one (`core/ladder.ts:63-70`, `core/slice-attempt.ts:718-721`)
- [ ] It seems like only local main models are capable of starting the `/sdlc-hybrid` workflow. If the command is entered with a anthrophic model, it always fails.

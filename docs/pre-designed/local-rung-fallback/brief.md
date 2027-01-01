# Per-rung fallback models: brief

## Problem

An unreachable local model is only an `AGENT_FAILED` / `AGENT_TIMEOUT` attempt
failure. The ladder spends up to `localRetryCap` local attempts on the same dead
server (each with pew's TUI "Change model" dialog) before it climbs to cloud.

## Behaviour (agreed with the owner)

- A local rung may name its own fallback model. Not one global fallback.
- If that rung's model does not answer, the same rung is retried **once** on the
  fallback, **at the rung's thinking level**.
- "Does not answer" is `AGENT_FAILED` or `AGENT_TIMEOUT` only. `RESULT_INVALID`
  stays a work failure.
- If the fallback fails too, the ladder climbs as it does today.
- A rung without a fallback behaves as it does today.
- The fallback attempt does not count against `localRetryCap`.
- Implement and fix attempts only. Plan, review, design and guardian agents are
  unchanged.

## Configuration (proposed shape)

```nix
programs.piSdlc.workflows.hybrid.fallbacks = {
  "localDeep:xhigh" = "cloudFast";   # runs as cloudFast:xhigh
};
```

- The key is a rung's cell (`<slot>:<thinking>` or a full ref). It applies
  wherever implement or fix uses that cell, including the first attempt from the
  role's default, not only the later `ladder` entries.
- The value is a model without a thinking level (a slot or `provider/model`).
- The key is optional. Without it, nothing changes.

The shape of the generated `config.json` is for the design to decide.

## Acceptance

- A local rung with a fallback whose model does not answer is followed by exactly
  one attempt on the fallback model at the same thinking, then by the usual climb.
- A work failure (a red check, `RESULT_INVALID`, ...) never uses the fallback.
- Without `fallbacks`, the generated configuration and the ladder are unchanged.
- The usage report shows the fallback model's spend as that model's.
- A stopped run resumes correctly between the failed attempt and the fallback.
- The README documents the key and has an upgrade note: an older build refuses a
  `config.json` with an unknown key.

## Out of scope

pew's own "Change model" dialog, which appears once inside the failed attempt.

## Where to look

- `packages/pi-sdlc/src/core/ladder.ts`: `nextRung`, `rungs`
- `packages/pi-sdlc/src/core/slice-attempt.ts`: `Where`, `nextAttempt`,
  `AGENT_FAULTS`, `agentFault` (also covers `RESULT_INVALID`, so the two cases
  must be told apart), the agent effect's `model`
- `packages/pi-sdlc/src/core/config.ts`: `workflows.hybrid`, strict on unknown keys
- `modules/pi-sdlc.nix`, `modules/lib/models.nix`: `aliasTable`
- `todo.md`: the fallback item, to be checked off

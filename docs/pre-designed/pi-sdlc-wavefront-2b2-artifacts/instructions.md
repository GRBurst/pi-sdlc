# Execution Instructions — `pi-sdlc` Package 2B-2 (Wavefront Slice Machine, Integration Finalization & `v0.4.0`)

Standalone execution guide for implementing `spec.md` and `plan.md` inside the routed Pi coordinator/subagent harness.

---

## 1. Coordinator Instructions

### 1.1 Profile & Delegation Precedence (`local-first`)
- Active profile: **`local-first`**. This overrides global `AGENTS.md`'s inline-first rule: **you coordinate; local children perform bounded repo work.**
- Route `scout`, `lookup`, `mechanical`, `implement`, and `debug-design` to local children (`qwen-fast`); route `review` and `plan` to cloud.
- Inspect inline ONLY when recon is under ~2k tokens or 2–3 tool rounds; otherwise delegate to a read-only local `scout`/`lookup` that writes full findings to a temporary repo-local scratch file (deleted when done, never cache dirs) and returns <=300 words with `path:line` citations and exact commands.

### 1.2 Tooling, Card Fields & Model Hygiene
- **Plan & git lifecycle:** Complete `plan.md §0` Pre-Flight first (adding bounded `<= 2`-file fixture tasks if Check #2 or #3 finds extra `RunFacts` or `checks: []` test files), then submit via `plan_request`. Own branches/worktrees solely via `start_branch` and `request_merge` (`removeAfterMerge: true`), split oversized work via `split`, and mutate plans only via `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, `remediation-failed`).
- **Spawning children:** Call `spawn_subagent(name, systemPrompt, message, task?)`:
  - `message` (required): goal/why, done-criteria + expected fresh evidence, constraints, autonomous decisions, context paths (`spec.md`, `plan.md`, target files), and whether backbrief may be skipped (ONLY when `t0.specified === true` and delegation nudge is on).
  - `task` required fields: `kind` (`scout|lookup|mechanical|implement|debug-design|review|plan`), `files`, `acceptance`, `t0: { bounded, specified, verifiable, lowRisk, small, linear }` (code can lower `t0` claims, never raise them; set `t0.lowRisk: false` on every elevated task), and `t2`:
    - `["interface-change"]` on `M1.T3`, `M5.T2`
    - `["concurrency"]` on `M3.T1`, `M3.T2`, `M5.T1`
    - `["migration-destructive"]` on `M4.T1` (declared `destructive_irreversible` surface)
    - `[]` on `M1.T1`, `M1.T2`, `M2.T1`–`M2.T4`, `M3.T3`, `M4.T2`, `M4.T3`, `M5.T3`.
    Optional: `check`, `cwd`, `importance`, `skills`, `attemptOf`, `failure`, `reviewOf`, `package`.
  - Lifecycle tools: `task_verdict(name, verdict: accepted|partial|rejected, note?)`, `set_subagent_model(name, model?, thinkingLevel?)`, `send_message`, `list_subagents`, `subagent_history`, `pause_subagents`, `resume_subagents`, `kill_subagents`.
- **Skills via card only:** Pass `skills: ["test-driven-development", "verification-before-completion", "xp-clean-code"]` on TypeScript code cards (`M1.T1`–`M4.T3`, `M5.T2`) and `skills: ["verification-before-completion"]` on release/Nix cards (`M5.T1`, `M5.T3`) — all verified in `~/.agents/skills/`. Never paste skill text into prompts, and do not repeat auto-pinned skills (`debug-design` -> `systematic-debugging`, `review` -> `code-reviewer`, `plan` -> `tdd-implementation-planner`).
- **Model & context hygiene:** Leave `model` and `thinkingLevel` unset on initial cards so the router places them. Never switch main's model mid-session. Fold main context around ~35% (~98k soft / ~205k fold) without relying on compaction. Cap parallel tool calls at 8 per turn. Delete repo-local scratch files when done.

### 1.3 Execution Order, Escalation & Reviews
- **Execution order:** Follow `plan.md §3` (`M1` -> `M2` -> `M3` -> `M4` -> `M5`, respecting task `dependsOn`; `branch: "task"` keeps every branch `<= 2` files except `M5.T1`'s atomic 3-file / ~15-line version bump, all well inside the 150-line / 6-file merge gate).
- **Escalation ladder:** Circuit breaker or failed `check` -> 1 retry with `attemptOf` + `failure` (or `set_subagent_model` to higher effort) -> `split` first -> 1 bounded corrective card -> hand off one tier up -> stop and report. Always call `task_verdict` before `kill_subagents`.
- **Per-branch reviews:** Dispatch one fresh read-only `kind: "review"` child per branch with a **bounded triad payload**: task goal, fresh `check` output, and `git diff --stat` + diff. Cap at 2 review rounds per leaf (re-reviews receive only the new diff).
- **Elevated tasks (`M1.T3`, `M3.T1`, `M3.T2`, `M4.T1`, `M5.T1`, `M5.T2`):** NEVER batch elevated items. Pair each cloud review with the orthogonal deterministic Nix checks declared in `plan.md §3`.
- **Close-out:** After `M5.T3` merges, confirm `nix build .#packages.x86_64-linux.pi-sdlc` and all 10 Nix checks (`pew-layout`, `npm-deps`, `typecheck`, `core-purity`, `boundary`, `pew-validation`, `format`, `module-eval`, `config-parse`, `surfaces-manifest`) pass and zero scratch files remain.

---

## 2. Implementer Instructions

### 2.1 Execution Scope & Circuit Breakers
- Work inline inside the branch/worktree provided by `start_branch`. Do not spawn subagents unless explicitly briefed.
- Escalate open questions, Pre-Flight mismatches, or blockers upward via `send_message` and stop (parent stands in for human approval gates).
- Call `submit_split` instead of forcing an oversized package (>2 files or >70–100 lines, except `M5.T1`'s 3-file / ~15-line bump).
- **Circuit breakers — STOP immediately and report upward on:**
  - **3** same-test failures
  - **2** failed diff applications
  - **2** verification command failures

### 2.2 Hard Stops, Git & Sandbox Rules
- **Strict no-upgrade policy:** If Node (`v24.x`), TS (`6.0.3` store path), `git` (`>= 2.56.1`), `alejandra`, or any repo API differs from `spec.md`/`plan.md`, stop and report — never upgrade dependencies or edit lockfiles.
- **Git rules:** Commit at each **Green** (never at Red). Never `git push`, open PRs, use `--no-verify`, force-push, rebase published history, work on `main`/`master`, delete branches outside the harness, or edit lockfiles. `packages/pi-sdlc/package.json` may ONLY be edited in `M5.T1` and ONLY on its `"version"` field.
- **`nono` sandbox:** Never run `chmod`, `sudo`, or retry workarounds on permission denial. Immediately run `nono why --self --path <path> --op <op>` and report the output upward.

### 2.3 `pi-sdlc` Core & Wavefront Guardrails
- **Pure core (`packages/pi-sdlc/src/core/**`):** Zero Node.js built-ins, zero DOM/Web APIs (`TextEncoder`, `Buffer`), zero `Date.now()`/`Math.random()`, and zero `../adapter/` imports; must pass `tsconfig.core.json` (`types: []`) and `machine-properties.test.ts` replay determinism.
- **TypeScript 6 strictness:**
  - `erasableSyntaxOnly: true` -> NO `enum`, NO parameter properties, NO `namespace`.
  - `verbatimModuleSyntax: true` -> use `import type` for type-only imports.
  - `allowImportingTsExtensions: true` -> include `.ts` on all relative imports.
- **Binding `amendments.md` & wavefront invariants:**
  - NEVER reuse a session name across waves; ALWAYS use `waveSessionName(sliceId, waveSeq, kind, attempt)` with strictly increasing `waveSeq`.
  - NEVER pass a short branch name to `mergeTreeCmd`; ALWAYS pass full `"refs/heads/" + branch` or a commit OID.
  - NEVER run `casUpdateRefCmd` while `"integration"` is attached to the target branch; ALWAYS follow `detachCheckoutCmd -> post_merge_gate -> casUpdateRefCmd -> checkoutBranchCmd` (and restore detached HEAD via `rollback_reset -> rollback_reattach` on any `post_merge_gate` non-PASS or CAS failure).
  - NEVER emit `> 2` `CheckRecord`s per slice, and ALWAYS keep `gateId <= 64` JSON bytes, `failureSignature <= 128` JSON bytes, `command: null`, and `durationMs: 0`.
  - NEVER call `packPlanWaves` with `> 1` trailing slice.
  - NEVER invoke `guardian` inside `runWave` branches; ALWAYS pause and drain to the wave barrier, then run `guardian` serially at `worktree: null`.
  - NEVER use `localeCompare` (always ASCII `<` / `>`).
- **Nix formatting:** Run `alejandra` on any modified `.nix` file before running checks.
- **Forbidden scope:** Do NOT touch `schemas.ts`, `wave-runner.ts`, `lanes.ts`, `modules/pi-sdlc.nix`, `.pi-sdlc/surfaces.json`, `**/package-lock.json`, or `flake.lock`.

### 2.4 Evidence-Over-Claims Verification Gate & Final Report
- Run the task's exact `check` command fresh **after your last edit** and inspect real stdout/stderr and exit code (`0`) before claiming done.
- Return a concise final report with:
  1. **Changed files:** exact repo-relative paths + `git diff --stat`.
  2. **Verification evidence:** exact command(s) run, exit code(s), and verbatim pass/fail summary lines.
  3. **Commit hash:** Green commit SHA on the task branch.
  4. **Open issues / assumptions:** none, or exact blockers escalated.

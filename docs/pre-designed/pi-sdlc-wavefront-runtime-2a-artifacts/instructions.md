# Execution Instructions — `pi-sdlc` Package 2A (Config `v4`, Launch Gate & Dual-Lane Parallel Runtime)

Standalone execution guide for implementing `spec.md` and `plan.md` inside the routed Pi coordinator/subagent harness.

---

## 1. Coordinator Instructions

### 1.1 Profile & Delegation Precedence (`local-first`)
- Active profile: **`local-first`**. This overrides global `AGENTS.md`'s inline-first rule: **you coordinate; local children perform bounded repo work.**
- Route `scout`, `lookup`, `mechanical`, `implement`, and `debug-design` to local children (`qwen-fast`); route `review` and `plan` to cloud.
- Inspect inline ONLY when recon is under ~2k tokens or 2–3 tool rounds; otherwise delegate to a read-only local `scout`/`lookup` that writes full findings to a temporary repo-local scratch file (deleted when done, never cache dirs) and returns <=300 words with `path:line` citations and exact commands.

### 1.2 Tooling, Card Fields & Model Hygiene
- **Plan & git lifecycle:** Complete `plan.md §0` Pre-Flight first (incorporating any shared v3 test fixture helper or `checks/config-parse.nix` / `command` test edits discovered), then submit via `plan_request`. Own branches/worktrees solely via `start_branch` and `request_merge` (`removeAfterMerge: true`), split oversized work via `split`, and mutate plans only via `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, `remediation-failed`).
- **Spawning children:** Call `spawn_subagent(name, systemPrompt, message, task?)`:
  - `message` (required): goal/why, done-criteria + expected fresh evidence, constraints, autonomous decisions, context paths (`spec.md`, `plan.md`, target files), and whether backbrief may be skipped (ONLY when `t0.specified === true` and delegation nudge is on).
  - `task` required fields: `kind` (`scout|lookup|mechanical|implement|debug-design|review|plan`), `files`, `acceptance`, `t0: { bounded, specified, verifiable, lowRisk, small, linear }` (code can lower `t0` claims, never raise them; set `t0.lowRisk: false` on every elevated task), and `t2`:
    - `["interface-change"]` on `M1.T1`, `M1.T2`, `M3.T1`
    - `["concurrency"]` on `M1.T3`, `M1.T4`, `M2.T1`, `M3.T2`
    - `["interface-change", "concurrency"]` on `M2.T3`, `M3.T3`
    - `[]` on pure test tasks `M2.T2`, `M3.T4`, `M3.T5` (and `M1.T5` marked `t0.lowRisk: false` as Nix/CI).
    Optional: `check`, `cwd`, `importance`, `skills`, `attemptOf`, `failure`, `reviewOf`, `package`.
  - Lifecycle tools: `task_verdict(name, verdict: accepted|partial|rejected, note?)`, `set_subagent_model(name, model?, thinkingLevel?)`, `send_message`, `list_subagents`, `subagent_history`, `pause_subagents`, `resume_subagents`, `kill_subagents`.
- **Skills via card only:** Pass `skills: ["test-driven-development", "verification-before-completion", "xp-clean-code"]` on TypeScript code cards (`M1.T1`–`M1.T4`, `M2.T1`–`M3.T5`) and `skills: ["verification-before-completion"]` on Nix card `M1.T5` (all verified in `~/.agents/skills/`). Never paste skill text into prompts, and do not repeat auto-pinned skills (`debug-design` -> `systematic-debugging`, `review` -> `code-reviewer`, `plan` -> `tdd-implementation-planner`).
- **Model & context hygiene:** Leave `model` and `thinkingLevel` unset on initial cards so the router places them. Never switch main's model mid-session. Fold main context around ~35% (~98k soft / ~205k fold) without relying on compaction. Cap parallel tool calls at 8 per turn. Delete repo-local scratch files when done.

### 1.3 Execution Order, Escalation & Reviews
- **Execution order:** Follow `plan.md §3` (`M1` -> `M2` -> `M3`, respecting task `dependsOn`; `branch: "task"` keeps every branch `<=2` files except `M3.T3`'s atomic 3-file / ~45-line exhaustive-union commit, all well inside the 150-line / 6-file merge gate).
- **Escalation ladder:** Circuit breaker or failed `check` -> 1 retry with `attemptOf` + `failure` (or `set_subagent_model` to higher effort) -> `split` first -> 1 bounded corrective card -> hand off one tier up -> stop and report. Always call `task_verdict` before `kill_subagents`.
- **Per-branch reviews:** Dispatch one fresh read-only `kind: "review"` child per branch with a **bounded triad payload**: task goal, fresh `check` output (plus Red output on `M1.T1`/`M1.T2`/`M1.T3`), and `git diff --stat` + diff. Cap at 2 review rounds per leaf (re-reviews receive only the new diff).
- **Elevated tasks (`M1.T1`–`M1.T5`, `M2.T1`, `M2.T3`, `M3.T1`–`M3.T3`):** NEVER batch elevated items. Pair each cloud review with the orthogonal deterministic Nix checks declared in `plan.md §3`.
- **Close-out:** After `M3.T5` merges, confirm `nix build .#packages.x86_64-linux.pi-sdlc` and all 8 Nix checks (`typecheck`, `core-purity`, `boundary`, `config-parse`, `module-eval`, `format`, `pew-validation`, `surfaces-manifest`) pass and zero scratch files remain.

---

## 2. Implementer Instructions

### 2.1 Execution Scope & Circuit Breakers
- Work inline inside the branch/worktree provided by `start_branch`. Do not spawn subagents unless explicitly briefed.
- Escalate open questions, Pre-Flight mismatches, or blockers upward via `send_message` and stop (parent stands in for human approval gates).
- Call `submit_split` instead of forcing an oversized package (>3 files or >100 lines).
- **Circuit breakers — STOP immediately and report upward on:**
  - **3** same-test failures
  - **2** failed diff applications
  - **2** verification command failures

### 2.2 Hard Stops, Git & Sandbox Rules
- **Strict no-upgrade policy:** If Node (`v24.x`), TS (`6.0.3` store path), `pew` (`6.4.0`), `alejandra`, or any repo API differs from `spec.md`/`plan.md`, stop and report — never upgrade dependencies or edit `package.json`/lockfiles.
- **Git rules:** Commit at each **Green** (never at Red). Never `git push`, open PRs, use `--no-verify`, force-push, rebase published history, work on `main`/`master`, delete branches outside the harness, or edit `package.json`, `package-lock.json`, or `flake.lock`.
- **`nono` sandbox:** Never run `chmod`, `sudo`, or retry workarounds on permission denial. Immediately run `nono why --self --path <path> --op <op>` and report the output upward.

### 2.3 `pi-sdlc` & `pew 6.4.0` Coding Guardrails
- **Pure core (`packages/pi-sdlc/src/core/**`):** Zero Node.js built-ins and zero `../adapter/` imports; must pass `tsconfig.core.json` (`types: []`).
- **TypeScript 6 strictness:**
  - `erasableSyntaxOnly: true` -> NO `enum`, NO parameter properties, NO `namespace`.
  - `verbatimModuleSyntax: true` -> use `import type` for type-only imports.
  - `allowImportingTsExtensions: true` -> include `.ts` on all relative imports.
- **`pew 6.4.0` parallel invariants:**
  - NEVER use `Promise.all` or `.map` over `ctx.agent` calls (statically rejected by `pew` `INVALID_METADATA`); always dispatch parallel work via `ctx.parallel(...)`.
  - NEVER allow `session !== null` (persistent handles) inside `runWave` branches.
  - ALWAYS catch non-abort branch exceptions inside `ctx.parallel` task callbacks and return a JSON-serializable `WaveBranchOutcome` (only rethrow when `ctx.run.signal?.aborted`).
  - ALWAYS release semaphore slots in `finally` and remove `AbortSignal` listeners on slot grant.
  - NEVER use `localeCompare` for `local` lane tie-breaking or `WaveRunResult` sorting (use ASCII `<` / `>`).
- **Nix formatting:** Run `alejandra` on any modified `.nix` file before running checks.
- **Forbidden scope:** Do NOT touch `phase-slices.ts`, `phase-finalize.ts`, `state.ts`, `schemas.ts`, `.pi-sdlc/surfaces.json`, `package.json`, or lockfiles.

### 2.4 Evidence-Over-Claims Verification Gate & Final Report
- Run the task's exact `check` command fresh **after your last edit** (and `checkCounterexample` first on Red-Green tasks `M1.T1`–`M1.T3`) and inspect real stdout/stderr and exit code (`0`) before claiming done.
- Return a concise final report with:
  1. **Changed files:** exact repo-relative paths + `git diff --stat`.
  2. **Verification evidence:** exact command(s) run, exit code(s), and verbatim pass/fail summary lines.
  3. **Commit hash:** Green commit SHA on the task branch.
  4. **Open issues / assumptions:** none, or exact blockers escalated.

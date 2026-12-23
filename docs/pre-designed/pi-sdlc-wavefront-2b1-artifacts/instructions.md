# Execution Instructions — `pi-sdlc` Package 2B-1 (Pure Merge Queue, Wave-Runner Hardening, Result Budget & Property Harness)

Standalone execution guide for implementing `spec.md` and `plan.md` inside the routed Pi coordinator/subagent harness.

---

## 1. Coordinator Instructions

### 1.1 Profile & Delegation Precedence (`local-first`)
- Active profile: **`local-first`**. This overrides global `AGENTS.md`'s inline-first rule: **you coordinate; local children perform bounded repo work.**
- Route `scout`, `lookup`, `mechanical`, `implement`, and `debug-design` to local children (`qwen-fast`); route `review` and `plan` to cloud.
- Inspect inline ONLY when recon is under ~2k tokens or 2–3 tool rounds; otherwise delegate to a read-only local `scout`/`lookup` that writes full findings to a temporary repo-local scratch file (deleted when done, never cache dirs) and returns <=300 words with `path:line` citations and exact commands.

### 1.2 Tooling, Card Fields & Model Hygiene
- **Plan & git lifecycle:** Complete `plan.md §0` Pre-Flight first (updating `M3.T2`'s exact `ac4-properties.ts` path if under `test/support/`), then submit via `plan_request`. Own branches/worktrees solely via `start_branch` and `request_merge` (`removeAfterMerge: true`), split oversized work via `split`, and mutate plans only via `amend_plan` against an open trigger (`non-whitelisted`, `interface-break` with failing `evidenceCommand`, `regression`, `over-budget`, `remediation-failed`).
- **Spawning children:** Call `spawn_subagent(name, systemPrompt, message, task?)`:
  - `message` (required): goal/why, done-criteria + expected fresh evidence, constraints, autonomous decisions, context paths (`spec.md`, `plan.md`, target files), and whether backbrief may be skipped (ONLY when `t0.specified === true` and delegation nudge is on).
  - `task` required fields: `kind` (`scout|lookup|mechanical|implement|debug-design|review|plan`), `files`, `acceptance`, `t0: { bounded, specified, verifiable, lowRisk, small, linear }` (code can lower `t0` claims, never raise them; set `t0.lowRisk: false` on elevated tasks `M2.T1`, `M2.T2`, and `M3.T1`), and `t2`:
    - `["concurrency"]` on `M2.T1`, `M2.T2`
    - `["interface-change"]` on `M3.T1`
    - `[]` on `M1.T1`–`M1.T3`, `M3.T2`.
    Optional: `check`, `cwd`, `importance`, `skills`, `attemptOf`, `failure`, `reviewOf`, `package`.
  - Lifecycle tools: `task_verdict(name, verdict: accepted|partial|rejected, note?)`, `set_subagent_model(name, model?, thinkingLevel?)`, `send_message`, `list_subagents`, `subagent_history`, `pause_subagents`, `resume_subagents`, `kill_subagents`.
- **Skills via card only:** Pass `skills: ["test-driven-development", "verification-before-completion", "xp-clean-code"]` on code `implement` cards (`M1.T1`–`M3.T2`, all verified in `~/.agents/skills/`). Never paste skill text into prompts, and do not repeat auto-pinned skills (`debug-design` -> `systematic-debugging`, `review` -> `code-reviewer`, `plan` -> `tdd-implementation-planner`).
- **Model & context hygiene:** Leave `model` and `thinkingLevel` unset on initial cards so the router places them. Never switch main's model mid-session. Fold main context around ~35% (~98k soft / ~205k fold) without relying on compaction. Cap parallel tool calls at 8 per turn. Delete repo-local scratch files when done.

### 1.3 Execution Order, Escalation & Reviews
- **Execution order:** `M1` and `M2` are independent and may run in order `M1 -> M2 -> M3` (or `M1`/`M2` in parallel before `M3`). `branch: "task"` keeps every branch `<= 2` files except `M3.T1`'s atomic 3-file / ~70-line budget-table sync (well inside the 150-line / 6-file merge gate).
- **Escalation ladder:** Circuit breaker or failed `check` -> 1 retry with `attemptOf` + `failure` (or `set_subagent_model` to higher effort) -> `split` first -> 1 bounded corrective card -> hand off one tier up -> stop and report. Always call `task_verdict` before `kill_subagents`.
- **Per-branch reviews:** Dispatch one fresh read-only `kind: "review"` child per branch with a **bounded triad payload**: task goal, fresh `check` output (plus Red output on `M2.T1`/`M2.T2`), and `git diff --stat` + diff. Cap at 2 review rounds per leaf (re-reviews receive only the new diff).
- **Elevated tasks (`M2.T1`, `M2.T2`, `M3.T1`):** NEVER batch elevated items. Pair each cloud review with the orthogonal deterministic Nix checks declared in `plan.md §3`.
- **Close-out:** After `M3.T2` merges, confirm `nix build .#packages.x86_64-linux.pi-sdlc` and all 6 Nix checks (`typecheck`, `core-purity`, `boundary`, `surfaces-manifest`, `config-parse`, `pew-validation`) pass and zero scratch files remain.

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
- **Strict no-upgrade policy:** If Node (`v24.x`), TS (`6.0.3` store path), `git` (`>= 2.56.1`), or any repo API differs from `spec.md`/`plan.md`, stop and report — never upgrade dependencies or edit `package.json`/lockfiles.
- **Git rules:** Commit at each **Green** (never at Red). Never `git push`, open PRs, use `--no-verify`, force-push, rebase published history, work on `main`/`master`, delete branches outside the harness, or edit `package.json`, `package-lock.json`, or `flake.lock`.
- **`nono` sandbox:** Never run `chmod`, `sudo`, or retry workarounds on permission denial. Immediately run `nono why --self --path <path> --op <op>` and report the output upward.

### 2.3 `pi-sdlc` Coding Guardrails
- **Pure core (`packages/pi-sdlc/src/core/**`):** Zero Node.js built-ins and zero `../adapter/` imports; must pass `tsconfig.core.json` (`types: []`).
- **TypeScript 6 strictness:**
  - `erasableSyntaxOnly: true` -> NO `enum`, NO parameter properties, NO `namespace`.
  - `verbatimModuleSyntax: true` -> use `import type` for type-only imports.
  - `allowImportingTsExtensions: true` -> include `.ts` on all relative imports.
- **Merge-queue & wave-runner invariants:**
  - NEVER detect `merge-tree` conflicts by scanning for `<<<<<<<` markers or treating empty `<Conflicted file info>` as clean on exit `1`.
  - NEVER pass `--merge-base` to `merge-tree`; ALWAYS include `--attr-source=<base> -c core.attributesFile=/dev/null`.
  - NEVER allow `casUpdateRefCmd` to target `refs/heads/main`, `refs/heads/master`, or unvalidated refs.
  - NEVER use `localeCompare` (always ASCII `<` / `>`).
  - NEVER let `guardian-g\d+` or colliding cross-branch sessions pass `wave-runner.ts`, and NEVER convert a `CANCELLED` result or thrown `CANCELLED` error into a failed `WaveBranchOutcome`.
- **Forbidden scope:** Do NOT touch `phase-slices.ts`, `phase-finalize.ts`, `config.ts`, `schemas.ts`, `modules/pi-sdlc.nix`, `.pi-sdlc/surfaces.json`, `package.json`, or lockfiles.

### 2.4 Evidence-Over-Claims Verification Gate & Final Report
- Run the task's exact `check` command fresh **after your last edit** (and `checkCounterexample` first on Red-Green tasks `M2.T1`/`M2.T2`) and inspect real stdout/stderr and exit code (`0`) before claiming done.
- Return a concise final report with:
  1. **Changed files:** exact repo-relative paths + `git diff --stat`.
  2. **Verification evidence:** exact command(s) run, exit code(s), and verbatim pass/fail summary lines.
  3. **Commit hash:** Green commit SHA on the task branch.
  4. **Open issues / assumptions:** none, or exact blockers escalated.

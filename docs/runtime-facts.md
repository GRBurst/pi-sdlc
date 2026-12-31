# Runtime facts: pi 1.10.0 and pi-extensible-workflows 6.4.0 (pew)

These facts hold for **pi 1.10.0** and **pew 6.4.0** only. They were measured by running small probe workflows
against both (plus a reading of pew's source where a `pew:` citation stands without a probe result); the raw evidence
stays outside this repository. The checks now run pi 1.12.0 (`checks/npm`): `checks/real-pew` and `checks/inline-render` hold
what they cover on it; the other facts were not measured again. Notation: `pew:<file>:<line>` is `src/<file>` of the
pew 6.4.0 npm tarball, `pi:` is pi's documentation. Paths are generic: `<agentDir>` is pi's agent directory
(`PI_CODING_AGENT_DIR`, else `~/.pi/agent`), `<linkDir>` a directory of extension links below it, `<name>` an
install name, `<pewLink>` = `<agentDir>/pi-sdlc/pi-extensible-workflows` (a link to pew's package root). Extension
install names are configuration, never hardcoded: this file says "the auth extension", "the usage-meter extension".

- Runtime: pi runs under Bun 1.4.4; tests under Node 24; makeExec measured identical in both (M2.9 review). Under Bun a missing `cwd` reads `ENOENT … posix_spawn 'git'` (names the program, not the directory).

## Verdicts

The U rows are v0.1.0's probes (M0), the P rows and G v0.2.0's (M6.0: the guardian handle, its context and resume, the owner's channel); each row ends with its fallback where it has one. Dollar figures are what the probe's runs cost at the price table of the day, for orders of magnitude.

| Id | Verdict | Fact |
|---|---|---|
| U1 | GREEN | pew loads from `<pewLink>` as a `packages` entry with `extensions: ["-dist/starter/index.js", "-dist/subagents/index.js", "-dist/trajectory/index.js"]`, `prompts: []`, `skills: []`. Tools: `workflow`, `workflow_{respond,stop,status,retry,resume}`; no `subagents_*` tool, no starter prompt; commands `/workflow`, `/agents`. `skills: []` does not drop pew's bundled skill: pew adds it through `resources_discover` while `workflow` is active (`pew:host.ts:353-358`); children are covered by the hook's `skills = ["!*", …]`. |
| U2 | GREEN | `import("pi-extensible-workflows/registry")` and `…/persistence` resolve from a `node_modules/pi-extensible-workflows` link beside the extension's entry file (pi maps `typebox` and the pi packages). Fallback proven (see Fallbacks). |
| U3 | GREEN | A preparation hook's `systemPromptAppend` reaches the child's system prompt. `contextFiles: ["project","cwd"]` drops the global `AGENTS.md`: the child sees the project file only; a control agent without the step sees both (precondition of the claim). |
| U4 | GREEN (findings) | Selectors `["!*", "<agentDir>/<linkDir>/<name>/**", …]` load exactly the listed extensions (the realpath of the entry file is matched; the static prefix is realpath'd). `!*` also drops pew-side builtins `codemode`, `tool-search`, `mcp`; no nesting or spawn tool survives. A research child adds the search extension (`web_search`, `web_fetch`). The usage-meter extension logs every child's provider calls. **F-auth:** `["!*"]` alone does *not* fail an Anthropic-routed child: the stored OAuth token from `auth.json` is used directly. It runs without the auth extension's billing header (log shows no header injection; off-plan billing) and, inferred from code, not observed, with pi's own token refresh instead of the vendor CLI's single-writer refresh. The auth extension stays mandatory for every Anthropic-routed child; the failure is silent, so a config/launch pre-check must reject such a role whose child extension list lacks it. **F-read:** a class-`read` child asked for `["!*","read","grep","find","ls","context_*"]` got only `read` (+ `context_*`, search tools): pew's tool ceiling is the main session's active tools (`pew:utils.ts:185-188`, `pew:host.ts:1344`), pi activates only `read, bash, edit, write` by default, and a hook-set selector matching no authorized tool only logs a `workflow-warning` (`pew:agent-execution.ts:1113`), never `UNKNOWN_TOOL`. |
| U5 | GREEN, broken-ext half N/A | `ctx.agent.create({name, model, sdlcStep, label})` → handle; `options.sdlcStep` reaches the preparation hook once per handle; the setup hook and `createSession` run once per `send`, on the same child session (context kept across sends). Broken-ext half unreachable: pi 1.10.0 exits 1 at startup on any extension that fails to load, in every mode, and pew's load-error rule reads only what a tolerant host reports (`pew:host.ts:1361-1364`, `pew:agent-execution.ts:1090-1096`). Keep `source: import.meta.url` of the entry file. |
| U6 | GREEN | `ctx.withWorktree(name, fn)` passes `{path, branch}`: path `<workflows>/projects/<key>/sessions/<sid>/runs/<runId>/worktrees/<16hex>`, branch `pi-extensible-workflows/<runId>/<16hex>`; both start at the launch HEAD, later caller commits are not propagated. Re-entry by name returns the same path, no error; red and green from one handle in one entry work; `git merge --ff-only <branch of slice 1>` inside slice 2 exits 0. `git worktree remove --force` + `branch -D` before the run ends leave the run `completed`. `workflow:run-completed` data carries `workflowName`. |
| U7 | GREEN | The five-key call `{name, script, args, foreground: true, concurrency: 1}` runs in the foreground; the tool result is `{runId, state: "completed", value}`. `ctx.checkpoint({name, prompt, context})` → RPC `extension_ui_request` select, title = prompt, options `["Approve","Reject"]`; Approve → `true`. Never answer a foreground checkpoint with cancel: pew re-prompts (`pew:host.ts:958-962`). |
| U8 | GREEN (race) | Exact API under "RunStore". After `await ctx.agent()` resolves, `loadStatus()` can still show the last agent `running` with partial accounting (seen in five probe runs; a summary read 1 ms later said `completed`). The one U8 run itself ended `RESULT_INVALID` through a probe bug (an `undefined` property in the output, see "Function output"). |
| U9 | GREEN (scope) | A local OpenAI-compatible provider declared in `<agentDir>/models.json` runs as a workflow agent (session model `{provider, model, thinking}`); children read their own `models.json` and `auth.json`. Measured with one local model at one thinking level; other models or levels use the same mechanism, not run. |
| U10 | GREEN (run paths only) | No process of any run opened or wrote the pew global settings link or its target (strace audit; settings unchanged, link target read-only). pew does write that file in one place: `/workflow` → Model aliases → `saveModelAliases` (`pew:workflow-actions.ts:416`, `pew:settings.ts:190`) writes a temp file and renames it over the path, replacing a managed read-only link with a regular file. Aliases must be managed in the declarative config only. |
| U11a | GREEN | A `pi.on("tool_call")` handler returning `{block: true, reason}` blocks `workflow_respond`: the tool result is an error carrying the reason, the run stays `awaiting_input`; when pi exits it becomes `interrupted` and the pending `ctx.checkpoint` rejects with `CANCELLED` "Workflow cancelled". Only direct calls were tried; pi documents that calls nested in codemode scripts also pass `tool_call` (`pi:extensions.md`), unverified here. |
| U11b | GREEN | An in-place rewrite of `event.input` (delete every own key, `Object.assign(event.input, structuredClone(call))`) is executed: the function sees the replaced args while the model's transcript (`tool_execution_start`) still shows its original ones. |
| U12 | GREEN (vacuous: precondition absent) | Class-`all` tools `["*","!agent","!get_subagent_result","!steer_subagent"]` leave no nesting tools, but the control had none either: pew adds them only when the agent's tools include `agent` (`pew:agent-execution.ts:1017,1154,1634-1636`), and `agent` is not a root tool while pew's subagents entry is filtered. The exclusions are defence in depth and cost three `workflow-warning` lines ("matches no authorized tool: !agent", …) in the main session per class-`all` agent. |
| U13 | GREEN | Pause (`/workflow` picker → run → `Pause`): `pausing` until the in-flight `shell` ends, then `paused`; host code runs on to the next pew operation, which waits. Resume: `running`, `workflow:run-resumed`, same `runId`, no new `function_start`. A throw in host code fails the run (`INTERNAL_ERROR`); pew posts a custom message that starts a main-session turn (every background failure wakes the main model), and `workflow_retry` gave a new `runId` with `parentRunId`, ran the host code again with the same args, replayed completed operations from the journal (no new agent session) and emitted `workflow:run-resumed` under the new `runId`. |
| U14 | GREEN (changed rule) | See "Turn budget": one `abort()` does not fail an agent; aborting every later `turn_start` makes the function receive `RESULT_INVALID`; the run continues. |
| U15 | GREEN | See "Overview display": a markdown overview is shown right before the checkpoint select via `pi.appendEntry("sdlc-overview", {path, text})` + a `pi.registerEntryRenderer` registered at load; append only for an attached foreground run (RunStore delivery check); the overview never enters a model request; fallback if the mechanism breaks: the C1 prompt's path only. |
| P4 | GREEN (numbers, no stop) | **One guardian handle, 10 sends** (a top cloud model at high thinking, read-heavy consults, a first message of about 15k tokens): the context after each send (last real request, "Guardian send context") grows by about 8.5k tokens per send (40.7k after send 1, 94.9k to 99.7k after send 8, 122k to 127k after send 9; one send that reads a 45 KB file jumps by 25k); every answer decoded with the core's decoder; the next send's first request is the previous last request + its answer + the consult (cache continuity exact, −2 tokens), a long-lived handle pays cache reads, not rewrites: about $0.1 per send after the first (about $0.24 for the first, which carries the seed). At the quality check, the same control question at send 1 and at send 10 (127k tokens) gave answers of the same content, from context at send 10. **Tool-schema validation**: pi rejects a `workflow_result` whose field is over its schema limit (`rulings.0.baseline: expected at most 300 characters`) and the model re-sends inside the same send (+1 request, about 11 s; 3 of 41 sends, always the same consult, none on P7's 10 realistic consults, whose prompt states the limit; P4b's stress case, every field filled to its limit, still overshot `baseline` 300): invisible to the adapter. **Accounting**: RunStore's agent record is cumulative over the handle (per-send = difference of two reads = the hook's per-request sums, except around a validation retry), it never holds the last request's size; per-request usage persists only in the child transcripts, not in a pew record: for sends 2 and later in `runs/<runId>/handles/<handle>/turn-<k>-input-attempt-<a>.jsonl` (each holding every request including the zero-usage aborted one), for send 1 in the child's own session file (`state.json` → `session.locator.sessionFile`). **Context folding**: with the context-folding extension forced to act at 50k, the context stayed at 25k to 47k and folds carried across sends (the seed is never folded), but the cost rose 67 % (more requests, every fold rewrites the cache prefix), latency 9 %; with a 400k threshold it never acts within 10 sends (the peak was 127k). Verdict: rotation limits `rotateAtTokens` 100000 and `rotateAfterSends` 8 stay (at about 9k per send the sends limit fires first, the tokens limit for read-heavy consults); recommendation (a configuration choice, not pi-sdlc code): keep the context-folding extension out of the guardian's children (rotation is cheaper, its cost is a bounded seed re-send). pi-sdlc has no per-step extension selector: the selectors are per class (`base`, `research`), so it cannot exclude the extension for the guardian alone; the owner's configuration layer does. One task shape, one model. Fallback: variant F (`rotateAfterSends = 1`, plain agents with the seed in every prompt); if the hook's value were unavailable, the send count alone rotates, and the transcripts' per-request records could be parsed (a coupling to pew's file layout, not chosen). |
| P4b | GREEN (numbers, no stop) | **Queue ruling, 20 queued ids at maximal field lengths** (same handle setup): one send of 20 was valid on the first answer ($0.67, 113 s, 20.6 KB, about 1 KB per id, 8 requests); 4 sends of 5 were all valid ($1.54, 240 s, 31 KB): 2.3 times the cost and 2.1 times the time per id (every send re-reads the whole, growing context). The synthetic worst case (every bounded field filled to its limit, 86 KB) failed pi's tool-schema validation on the first answer (`rulings.17.baseline: expected at most 300 characters`) and decoded on the retry inside the same send (582 s, $2.33): a failed answer costs the whole batch's generation again, so it grows with the batch size (a single request generated 38.8k tokens in 376 s, about 100 tokens/s). Decision: `QUEUE_BATCH_MAX` 5 (all 4 × 5 answers were valid the first time; 20 in one send was valid on realistic content and 2.3 times cheaper per id, but a failed answer costs a whole batch's generation again, the worst case 582 s and $2.33 at 20; 10 would be an unmeasured interpolation); a queue of 20 is 4 counted sends. Fallback: a smaller batch. |
| P5 | GREEN | **A worker handle across scope exit and re-entry**: the handle is created in a worktree scope, the scope is left, a consult's interleave runs outside (an outside plain agent that reads a file of that worktree by absolute path, a launch `writeFiles`, an evidence, a checkpoint), the scope is entered again by the same name, and a second send on the handle passes the scope check (`pew:host-runtime.ts:389`) and continues the transcript: re-entry by name gives the same owner key (`operationPath("worktree", "named", name)`), `{path, branch}` equal to the first entry's, the same cwd for the preparation, the child and a `pwd -P`; the outside read sees the in-scope file. Control: a send on the handle outside its scope fails `INVALID_METADATA` "Agent handle sends must run in the scope that created the handle: <name>" and consumes no turn. Each send is a new child session restored from the previous turn's input transcript (setup hook and `createSession` per send, preparation once per handle). pew leaves a run's worktrees after the run. Fallback: a fresh agent whose prompt carries the question and the answer. |
| P6 | GREEN (replay via `workflow_retry` only) | **A handle created outside every scope**, sent to before, between and after worktree scope entries and across `ctx.phase` calls: every send passes and continues the transcript (the structural path stays empty outside every scope: pi-sdlc uses `parallel` only for `runWave`, which no phase emits yet, and no `pipeline`). Pause (U13's route): host code runs on to the next send, which waits; resume keeps the `runId`. After a host failure, `workflow_retry` (new `runId`, `parentRunId`) replays the sends the parent journaled in 6 to 7 ms with the journaled answers and **no model request**; the next send makes one request whose messages hold the whole transcript; the retry reused the parent's worktree paths and replayed the phases. By reading pew's source (not a probe): a handle is closed when its function invocation returns, a later `send` fails `INVALID_METADATA` "Agent handle outlived the function invocation that created it: <name>" (`pew:host-runtime.ts:384,428`, checked before the scope rule), so a handle object lives only inside the invocation; a resumed invocation makes every handle again by name, and a name is unique per scope within one invocation. Fallback: variant F (plain agents, the seed in every prompt). |
| P6b | GREEN on the crash route | **Cold resume of the same `runId`** (mock provider): pi killed after the journal held send 4 of a handle outside every scope, restarted on the same agent directory and session, the run resumed under the **same** `runId` (no `parentRunId`, one run directory): sends 1 to 4 replay in 2 to 7 ms with **no setup hook and no preparation** in the new process, send 5 makes one request holding the whole transcript, its setup hook gets the same `sdlcTurnToken` and `identity.turn` 5. Only a person resumes: `/workflow` → Resume, or pew's startup select `Resume: <name>`; the `workflow_resume` tool refuses an interrupted run (`pew:host-recovery.ts:55,216`) and `workflow_retry` is a new run. An orderly quit (SIGTERM) cancels a run attached in the foreground before pew's shutdown can mark it interrupted (`stopped`, `CANCELLED`, `pew:host.ts:1350-1351,1605-1617`), which pi-sdlc takes back ("Quitting pi"); a crash leaves it `interrupted`, and so does an orderly shutdown of a run in the background ("A stop and the function's result"). A runtime replacement (`/resume`, a session switch) reloads the extensions in the same process and activates them again: a process-wide registration guard made the resumed run fail (`<function> is not defined`), so registration happens in every runtime instance and no state is module-level ("Guardian send context", "The launch check (G2)"). A KILL leaves pew's worker process (`pi-wf-*/child.cjs`) alive as an orphan and `pi-wf-*` temporary run directories behind. pi's RPC mode cannot answer a dialog raised in the startup `session_start` (it exits 0), so over RPC a restart goes through a bootstrap session and `switch_session`. Fallback: relaunch with `/sdlc-hybrid` (G2's refusals say so). |
| P7 | GREEN, cloud rows; **local rows OPEN** | **The v0.2.0 prose and extended schemas on real cloud children** (mock main session): design 10/10, plan 5/5 (every `validatePlan` ok), brief 5/5, guardian 10/10 (every consult decodes with the asked ids, requirement ids and the slice; the 300-character failure of P4 did not recur once the prompt states the limits), queue consult 2/2, review 29/30 over three prose variants (one `findings` that was a string, decoded on the retry), implement 100 turns (51 slices; two stopped at red on a blocking question) with 0 retried `workflow_result`: first answers valid in all implement turns. Questions on the implement step, planted ambiguities against controls: the mid cloud rung 2/5 planted (the `conflict` and `scope` ones; `gap` and `clarify` decided silently) with 0 questions on controls, three prose variants did not move it; the top rung 5/5 planted with 3/5 controls quiet (the others asked non-blocking edge cases). Reviews: verdicts right 10/10 in every variant; concept observations as `questions` rather than findings 0/4 gates with the first wording, 3/4 with the last, never a blocking one, never on a control. Open: the local implement model (`RESULT_INVALID` rate with the extended schema against v0.1.x's on the same slices; questions planted and controls) and the local review row need the local model server and have not run. Fallback: prose edits only; `questions` is optional in the schemas, so an answer without it stays valid. |
| P8 | GREEN (RPC); **TUI capture pending** | **The guardian's owner channel, two `sdlc-shift-*` checkpoints in one run** (mock provider, the built extension loaded): in the foreground each proposal is one `entry_appended` (`sdlc-overview`, `data.path` = the proposal file, `data.text` = its text) directly before the select (`Approve shift proposal q<n> (S<tier>, slice <id>)? Proposal: <path>`, options exactly Approve and Reject); no proposal text in any model request; the real renderer's output starts with the file's name as the title line (no path). Detached and in the background the delivery gate skips the display, raises no dialog and pew posts the checkpoint's prompt and capped context (the prompt 177 B, a 3987 B context cut with a `… (truncated, see q1.md)` line) to the main model, whose `workflow_respond` call G3 blocks (the run stays `awaiting_input`); only `/workflow` → `Approve sdlc-shift-q<n>` answers, then the next checkpoint is posted. G3 fires by the checkpoint's `sdlc-` name here (the probe's function is not pi-sdlc's, so its `runId` was not in the runs set; the by-`runId` branch is a unit test). Not measured: the rendering in a real terminal UI (needs a pty; a capture script for the user, outside the sandbox). Fallback: the checkpoint prompt's path only (the display skipped, as for U15). |
| G | GREEN | `sdlcGuides` reaches the preparation hook as an array: `agent.create({…, sdlcGuides: ["a", "b"]})` and `ctx.agent(…, {sdlcGuides})` both give `context.options.sdlcGuides` an array (a deep-frozen clone), every hook of the call receives the same frozen `context` (`pew:agent-execution.ts:1078,1099,1101`), and an open `sdlcStep` schema accepted the extra option (no `INVALID_METADATA`). No fallback needed. |
| S | GREEN (source) | **pew commits a worktree after every agent in a worktree scope** (v0.2.1, read in pew's source; observed in the first production run): every agent call whose identity carries a `worktreeOwner` (a one-off `ctx.agent` or a handle send inside `withWorktree`) ends with `snapshotWorktree(owner)`: in `onBeforeComplete` when it completes (`pew:agent-execution.js:1364-1367`; its error fails the call `WORKTREE_FAILED`), and after a failed attempt unless that attempt failed `WORKTREE_FAILED` (`:1459-1460`, its error swallowed). `snapshotWorktree` (`pew:store.js:830-850`): up to 3 times `git add -A`, stop when `git status --porcelain` is empty, else `git commit -m "pi-extensible-workflows runtime snapshot"` under pew's fixed identity (`pew:io.js:41-44`: author and committer `pi-extensible-workflows <pi-extensible-workflows@localhost>`, dates 2000-01-01T00:00:00Z); then `git rev-parse HEAD`. Shells, checkpoints and evidence take no snapshot; an agent outside every scope none. So after any agent in a scope, HEAD may be ahead of what the host left and the index is clean: pi-sdlc reads the checkout and folds (`git reset --soft <base>`) after each implementer turn and before a fix after a blocked review gate, records the tree its reviewers see (`git write-tree` in the staged diff read) and commits exactly that tree (spec §3 R3 (e), R4). The end-to-end tests' context (`test/support/git-ctx.ts`) does the same. |

## RunStore (usage, agent records)

- Import `{ RunStore } from "pi-extensible-workflows/persistence"` (node builtins + `minimatch` only). Constructor
  `new RunStore(cwd, sessionId, runId, home = homedir())` (`pew:store.ts:60`), called with `ctx.run.cwd`,
  `ctx.run.sessionId`, `ctx.run.runId`; runs live under `~/.pi/workflows`, whatever `PI_CODING_AGENT_DIR` says.
  `.directory`, `loadStatus()`, `loadSummary()`. The module also exports `projectStorageKey`, `runsDirectory`,
  `projectSessionsDirectory`, `listRunIds`, `listPersistedSessionIds`, `SessionLease`, `acquireSessionLease`,
  `hasLiveSessionLease`, `isPersistedRun`, `structuralPath`, `atomicJson`, `atomicWriteFile`, `json`,
  `decodePreparedAgentConfiguration`, `processAlive`.
- `loadStatus()` keys: `id, workflowName, cwd, sessionId, state, agentSessions, agents, budgetVersion, usage,
  budgetEvents, delivery`. Agent record: `id` (`<runId>:<n>`), `name`, `label`, `state`, `model {provider, model,
  thinking}`, `attempts`, `accounting {input, output, cacheRead, cacheWrite, cost,
  speed}`, `attemptDetails[]`. `loadSummary()`: `{state, agents[{id, name, label, state, attempts}], usage {tokens,
  costUsd, durationMs, agentLaunches}}`.
- **`accounting` holds the whole session, not the send** (pew 6.4.0, seen in `checks/real-pew`): pi's session statistics
  (`pew:agent-execution.ts:1205`), summed over the record's attempts (`pew:execution.ts:747`). Turn n of a handle runs on a copy
  of the session of the last *completed* turn before it, with the same session id (`pew:host.ts handleTurnInput`; every retry
  makes its own copy); a failed or cut turn is passed over. So a send's own usage is its count less that turn's. Records are in
  admission order. A send that pi's death cut stays as a `cancelled` record with the last progress it wrote (its
  `attemptDetails` are zero), and the send made again is a second record of the same turn. What such a send was still waiting
  for is counted nowhere.
- **No freshness guarantee.** A store serializes writes per instance only (`pew:store.ts:51-52`: "cross-process run
  sharing remains unsupported"); a second instance in the function is unordered against pew's own writes. Read usage
  only once every agent of the run is settled (completed|failed|cancelled, pew `types.ts` `SETTLED_AGENT_STATES`) (a bounded re-read of `loadStatus()`, which is a poll, not a sync: a
  second instance waits only for its own lane; `workflow:run-completed` comes after the function returned); otherwise
  the caller reports no usage rather than a partial table.
- **Evidence storage form.** `ctx.evidence(content)` takes no label; `RunStore.saveEvidence` (`pew:store.ts:815-833`) writes
  a string verbatim and any other JSON value as `JSON.stringify(content, null, 2) + "\n"` to `evidence/<sha256>.txt`. The
  interpreter stores `{label, content}` (the shape of `RunFacts.evidence`), so the text is `jq -r .content <file>`.
- `attemptDetails[].setup.tools` is the capability list before extension selection (an `implement` agent still lists
  the search and spawn tools there), not the effective tool set. The effective set is the child session's
  `getState().tools`.
- One agent record per `send` of a handle (same label; `occurrence` and `turn` in the setup identity).

## Hooks

- Registration (in the extension factory, or in a `session_start` handler that runs before pew's, see Fallbacks): `registerWorkflowExtension({version, headline,
  source, functions, agentPreparationHooks, agentSetupHooks, …})` (`pew:registry.ts:275`); an unknown key is
  `INVALID_METADATA`. A function is `{description, input, output, run(input, ctx)}` with plain JSON Schemas.
- Preparation hook `{priority, optionsSchema, prepare(configuration, context)}`: `context.options` is the call's
  options (observed: `model`, `label` and custom keys such as `sdlcStep`; the probe passed no `outputSchema` or
  `timeoutMs`); `configuration` is
  mutable: `systemPromptAppend`, `systemPrompt`, `skills`, `extensions`, `tools`, `model`, `contextFiles`. The schema
  is checked against the whole options object, so it stays open. pew canonicalizes hook-set extension selectors after
  the hooks (`pew:agent-execution.ts:1107`). The context names no run (`pew:types.ts:357-371`): the hook knows it by the
  run id at the start of `sdlcTurnToken`.
- Setup hook `{priority, setup(agent, context)}`, once per `send`: `agent.options`, `agent.sessionInput`,
  `agent.transport`, `context.identity`, `context.attempt`, `context.run.runId`.

## Turn budget (setup hook)

- Wrap the transport: `agent.transport = Object.create(inner, {createSession: {value: async (prepared, tctx) => {
  const session = await inner.createSession(prepared, tctx); session.subscribe(event => …); return session; }}})`.
  Events seen: `state_changed`, `agent_start`, `turn_start`, `message_start|update|end`, `tool_execution_start|update|end`,
  `turn_end`, `agent_end`, `agent_settled`. Count `turn_end`; `session.abort()` aborts the current turn.
- **One abort is not enough.** pew answers it with its result follow-up ("Submit the final result now by calling
  workflow_result exactly once…", then "Your result was missing or invalid. Repair it…", `pew:pi-runtime-runner.ts:
  380-399`) and the agent completes with a partial result, no error. Abort again at every `turn_start` after the
  limit: the repair turns end within milliseconds and the function's `agent()` rejects with WorkflowError
  **`RESULT_INVALID`** ("Agent did not submit a valid workflow_result after one repair"), neither `AGENT_FAILED` nor
  `CANCELLED`; the agent record is `failed` with attempt error `{code: "RESULT_INVALID"}`; the run goes on.
- `RESULT_INVALID` also means a genuinely bad result, so the hook keeps its own mark to tell a budget stop from an
  invalid result. Correlate through an agent option such as `sdlcTurnToken`, given to `agent.create` (or `ctx.agent`),
  never to `handle.send`: `send` accepts only `outputSchema` and `timeoutMs`, any other key fails with
  `INVALID_METADATA` (`pew:host-runtime.ts:383-391`). The create options are merged into every send, so the setup hook
  sees them in `agent.options` on each send, with `context.identity.{handle, turn, occurrence}`.
- Setup and session creation run once per `send`, one session object per send (disposed after it, subscriptions do
  not accumulate): a budget per handle needs state outside the hook call. pew's `options.budget` turn policy
  (`BUDGET_EXHAUSTED`) is not a turn count.
- **Keying (M2.8 review).** The map is keyed by `[context.run.runId, context.identity.handle]`, not the handle alone: pew's
  handle id is `operationPath("function-handle", jsonDigest([path, structuralPath, worktreeOwner]), name)`
  (`host-runtime.ts:375`) with no run id, so a second run of the function in one pi process would start at the first
  run's count. The mark's `sdlcTurnToken` is `<runId>:<session name or label>`, unique across runs. A handle-less agent
  (a fix) counts per attempt: pew runs the setup hooks once per attempt (`agent-execution.ts:1220`), so a provider retry
  of it starts at 0 (bounded by pew's retries).
- **Lifetime.** Counts and marks are in memory of one pi process and never evicted (one small entry per run and implement
  handle). A restart forgets them: a recovered run's green turn starts with a full budget.
- **Scope.** Only pi's local transport events (`turn_start`, `turn_end`) are counted; the Herdr transport uses other
  names (`turn_started`, `turnEnded`) and gets no budget. The wrapper is a typed `{id, createSession}` object: pew reads only
  `id` (compared with `session.reference.transport`, `pi-runtime-runner.ts:276`) and calls `createSession`.
- **Guardian sends (M6.28).** The same hook budgets a guardian agent (`sdlcStep` `guardian`) with `budget.guardianTurns` **per
  send**: the count of a guardian handle is reset at each send (an implement or fix handle's is not). An inspection of the
  setup (`context.mode === "inspection"`, `pew:agent-execution.ts:966,1026-1030`: no send follows) is skipped.

## Guardian send context (`contextTokens`) across a cold resume

The rotation rule needs the context size of a guardian send's last model request; the setup hook sees it, a replay does not.

- **What a request is** (P4). The child's session emits an assistant `message_end` per model request; its context is
  `usage.input + usage.cacheRead + usage.cacheWrite` (`output` is not part of it). pew aborts every send after
  `workflow_result`, so the last `message_end` of a send is an aborted one with zero usage: take the last assistant
  `message_end` whose `stopReason` is not `aborted` and whose sum is > 0. **Last, not largest**: the context can shrink
  inside a send (a context fold took one send from 50 062 to 25 431 tokens).
- **A replay runs no setup hook.** pew answers a send whose journal entry exists before it prepares or spawns anything
  (`pew:host.ts:1118-1153`); the journal holds `{path, value}` only, so no event of the original send exists after a cold
  resume. The entry is written on an `ok` outcome only (`pew:host.ts:1152-1153`): pew journals no failed send. That is why
  every outcome is an entry of our own (`src/adapter/effect-record.ts`). A handle's preparation is stored too (`pew:agent-execution.ts:1063-1069`): a known
  handle gets no preparation hook in the new process, but its setup hook runs on every live send, with
  `identity {handle, turn}` (`turn` = the send's ordinal on the handle in this invocation, counted after the send's
  validations, `pew:host-runtime.ts:384-410`; the journal's `turn:<k>`).
- **So the number is part of the recorded outcome.** In memory, one store per `activate` (pi activates the extension again in
  each runtime instance, a `/resume` or a session switch reloads it in the same process: no module-level state): the setup hook
  opens an entry (null) under the send's `sdlcTurnToken` (`<runId>:<session name or label>`, unique across runs) and every real
  request updates it; the interpreter clears it before the send and takes it after, and the outcome with it is an entry of the
  record. If pi died between pew's entry of a send and the record's, pew answers the send and the number is unknown (null).
- **Not covered.** pew itself writes its journal by temp file and rename without a sync (`pew:io.ts:43-59`), so a power loss
  can lose its last entries: those steps run again.

## The launch check (G2) across a cold resume

pi activates the extension again in each runtime instance (a restart, a `/resume` reload: P6b), so the launch store starts
empty, and pew re-invokes the function of a resumed run with the same `runId` and `args` (U13; the function's result is not
journaled yet). G2 therefore keeps the binding on disk as well:

- **The binding is written first.** The first `consume` of a run writes `<launch dir>/call.json` = `{call, runId, version}` (mode 0600,
  whole by temp file and rename) and passes only when the write succeeded; a failed write fails the run before any agent.
- **A nonce not in memory** is judged from its `call.json`, read only when it can be trusted: the nonce is one path segment
  (checked before any file-system call); the launch dir and `launch/` are real directories of the process's uid with mode
  0700 (`createLaunchDir` makes `launch/` so, and takes the group and other bits off an older one); `call.json`, opened without
  following a link and without blocking, is a regular file of that uid without group or other bits, at most 1 MiB, exactly
  `{call, runId, version}`; one of exactly `{call, runId}` is a record of 0.4 or older, and its version is unknown. Bound to
  this `runId` with the same `args`: the run passes (cached as bound). Unbound (the launching pi
  ended before the run started): refused, a record never binds a new run. Another `runId` (a `workflow_retry` child): refused,
  and G3 blocks the retry anyway.
- **Not covered.** Another process of the same uid can write a record that passes (the agents' bash can write `~/.pi`); it
  must also match pew's persisted `args`, which G2 compares first. A run launched before this check has a 0644 `call.json`
  and is relaunched.

## A question to the owner outside the journal

A resumed run that this build cannot continue asks its owner (`src/adapter/owner-question.ts`). The version that began the run
must find the journal as it left it, so the question is no pew checkpoint. Measured with pi 1.10.0 and pew 6.4.0
(`checks/real-pew/question.test.ts`), and with 0.4.0 itself as the version that began the run.

- **The dialog is pi's own.** An extension gets it with `session_start` (`ctx.ui.select(title, options, {signal})`, `ctx.hasUI`).
  pi activates the extension again for each session it opens, so what one activation holds is the UI of its own session. pi
  runs the handlers in the order in which it loaded the extensions, and pi-sdlc's is before pew's, whose handler resumes the
  runs. The question waits for the event all the same and compares the session's id with the run's.
- **pi loses no question.** In the interactive mode dialogs lie on each other, and the one below shows again when the one above
  is answered. In RPC mode each is a request with an id, answered in any order. An abort of the signal closes a dialog, and it
  answers `undefined`, as Escape does.
- **pew writes nothing for a function that waits.** `journal.json` and `call.json` were the same, byte for byte, after the
  question, "Keep it", and a SIGTERM or a SIGKILL. The run is `running` in pew while it waits, `interrupted` after an orderly end of
  pi and `running` after a kill; pew offers to resume both. A session switch in the same pi ends the wait like a quit, and the
  question comes again when the session is opened again.
- **`ctx.log` is not journaled.** It adds an event to the run's `state.json` and a line `Workflow <name>: <message>` to the
  transcript (`pew:host.ts:334-349`). 0.4.0 resumed and completed a run with such events.
- **In a terminal** (`script` of util-linux, 120 columns) Enter keeps the run, and Ctrl-C twice then quits pi with the run
  `interrupted`. Two questions at once, Escape on the one, the arrow key and Enter on the other, were tried by hand, in the
  interactive mode on pipes.

## A stop and the function's result

Measured on pew's host extension under Node, without pi: `sdlcHybrid` over a scripted core whose effects are shells, one
worktree and launch writes; `session_shutdown` during a shell, then a new process on the same directories and `Resume`.

- **pew journals the function's own result** (`pew:host-runtime.ts:324,428-430`), also one returned after the run was marked
  `interrupted`. The resume then answers with it and never runs the function: a `failed` made of the shutdown's `CANCELLED`
  came back as the result of a `completed` run.
- **A function that rejects stores nothing.** The run stays `interrupted` (`stopped` after `workflow_stop` or an abort of the
  foreground tool call; see "Quitting pi, and Esc"), and the resume runs the function again: finished steps replay, the one in flight runs again. So the
  run loop rejects with `CANCELLED` once a stop shows, by the signal or a `CANCELLED` (`src/adapter/workflow.ts`).
- **pew marks the run before it aborts `ctx.run.signal`** (`pew:host.ts:878-879,1613-1614`). In between, its calls are
  `CANCELLED` already, with two exceptions. A checkpoint is `RESUME_INCOMPATIBLE` "Cannot await input for interrupted run"
  (`pew:host-runtime.ts:74`), which the interpreter answers as `CANCELLED` (`checks/pew-validation-agree.ts` compares
  it with pew). By reading: `ctx.phase` returns, and its rejection is the function's once that has ended
  (`pew:host-runtime.ts:420,429`). What is no pew call (`writeFiles`, `usage`) still runs, and a run that ends in between
  stores its result, a true one.
- **A resume cannot repeat what the run did to the repository** (measured on pew's `RunStore` and its shell). A worktree
  that was removed is `WORKTREE_FAILED` (`ENOENT`) at its next entry: pew keeps its record and requires the directory
  (`pew:store.ts:516`). Hence a replayed step enters no worktree. A shell that was cancelled after its
  work was done is not journaled (`pew:execution.ts:521`) and runs again on the state it left, where a plain `git branch` fails,
  exit 128: a command of the machine must take that state for its own.
- **What names a recorded step** (`src/adapter/effect-record.ts`): its kind, label and place, a command's or a question's text, and,
  where a setting decides what an answer was given for, a hash of that (`subject` of the effect): the chunk of a review with its
  summary and flags; for a plan review the limits the plan is over and whether slices are built one at a time; the questions of a
  consult; the text of a proposal; the ledger; the tier of `tier.json`. Which settings that leaves free is in the README ("Changing
  settings of a stopped run"); `test/config-resume.test.ts` changes every one of them at several stops.
- **A gap of milliseconds.** pew enters an agent's, a shell's or a checkpoint's answer by its position before the step has its own
  entry. A stop between the two **and** a change that puts another step there: the resumed run takes the answer for the new step's.
  The same holds for the shell of "End it": killed right after its entry, the next "End it" at that step names what it found then.

## Quitting pi, and Esc

pi 1.10.0, pew 6.4.0; `checks/real-pew/quit.test.ts` and `esc.test.ts` hold what is measured. `src/adapter/quit.ts` builds on it.

- **pi aborts first.** Every way out calls `session.abort()`, waits until the session is idle, so until the `workflow` call has
  ended, and only then emits `session_shutdown` (`agent-session-runtime.js`: `dispose` with the reason `quit`, `teardownCurrent`
  with `new`, `resume` or `fork`; measured for `new`). `/reload` is refused while a call runs. Measured in a terminal: Ctrl-C
  twice, Ctrl-D, `/quit`, a closed window; without one: SIGTERM, SIGHUP to the process group, the end of the input. A terminal
  that is lost gives all of it 5 s (`TERMINAL_LOST_EXIT_TIMEOUT_MS`).
- **So pew's own shutdown comes too late.** It marks a run `interrupted` (`pew:host.ts:1605-1613`), but the aborted call has made it
  `stopped` already (`:1437`), and pew passes over such a run at every later start (`:1262`). This holds for the life that launched
  the run. A resumed one hangs on no call, and pew interrupts it itself.
- **Which stop it was** only pew's event tells: `workflow:run-state-changed` on `pi.events`, sent after the state is stored, has the
  `reason` `CANCELLED` for an aborted call (Esc, a quit, "Abort workflow" after a provider error) and `stopped` for Stop in
  `/workflow` and `workflow_stop`. On disk the two look the same: both end with the error `CANCELLED`.
- **pew's lock is no lock for others**: `updateState` runs in a lane of its own `RunStore` object (`pew:store.ts:52,150`). After an abort
  pew writes, in this order: the state, the error, `delivery.state: "delivered"`; a cut shell's end in between
  (`activeShells`). A write is safe after the last of them. 60 runs with parallel slices, each quit at a random moment on a busy machine: all
  `interrupted`; in 24 more the write took 65 to 226 ms of pi's end and never had to wait for pew.
- **What is written**: `state: "interrupted"`, `delivery.state: "attached"` (`"pending"` for a run in the background), no `error`, no `failedAt`. With that the run is what a
  SIGKILL and pew's next start leave, but for two things. The agent that was cut is `cancelled` with its error, as after an
  interruption by pew, where the crash leaves `running`. And `summary.json` keeps the quit as `terminalAt`, also when the resumed run
  has ended (`pew:store.ts:33`): it only sorts lists (`pew:host-view.ts:592`), and pew's own late refresh would write it back. pew's
  shutdown gives the session's lease back in either case.
- **A further signal while pi ends.** After Ctrl-C twice pi gives the terminal back first and has no listener for SIGINT, so a third
  Ctrl-C ended it on the spot, often with the run `stopped`. pi-sdlc holds SIGINT from the stop until the run is set back, and no
  longer, because after Esc pi goes on. 60 runs in a terminal, a SIGINT every 15 ms from 40 to 512 ms after the first two on: 52 `interrupted`, 8 `running` (pi was gone
  before pew's stop, as in a crash), none `stopped`. Not cured: a second SIGTERM in RPC mode, at which pi exits at once.
- **After Esc pi goes on, and pew has forgotten the run** (`cleanupTerminalRun`). `/workflow` lists it from the disk as `interrupted`, but Resume
  answers `Unknown workflow run …` (`pew:host-recovery.ts:212`) and Stop `Cannot stop workflow …: the run is no longer available.`
  (`pew:workflow-actions.ts:316`); Delete is not offered (by reading). pew reads its runs again at `session_start`, so after `/reload` or in a new pi.
  Then all of it works (measured).
- **A stop does not end pew's git.** The commands that make a worktree get no signal and have no time limit (`pew:store.ts:679-705`); a command
  of `worktreeSetup` has 10 minutes (`pew:io.ts:73`). A Resume meanwhile makes the same worktree again, and the run ends `failed` with
  `WORKTREE_FAILED` (measured with a git slowed by 12 s). The git that keeps an agent's work is different: the stop waits for it.
- **At `/reload` a run in the background or a resumed one still works.** pi awaits the `session_shutdown` handlers one after the other, in the
  order in which it loaded the extensions, and pi-sdlc's is before pew's. pew's sets the run `interrupted`, aborts it and waits for its agents, not for a
  worktree (`pew:host.ts:1605-1625`): it was offered again after 0.3 to 1.6 s, with git still at work. So a handler that waits for all work of
  such a run never ends (measured). In a paused run every call to pew waits for Resume, one for a worktree too (`pew:host-runtime.ts:54`).
- **No branch of a wave makes a worktree**: the run loop asks for them one by one, outside pew's `parallel`. That one rejects early only for pew's own
  `CANCELLED` (`pew:host-runtime.ts:226-249`), so `sdlcHybrid` has not settled before the last branch has.
- **`stopped` with `CANCELLED` is never a resumed run**: only the call that launched a run is aborted (`pew:host.ts:1437`). 142 aborts in the first
  seconds of a resumed run did nothing.
- **pi gone, git not**: after a SIGTERM or SIGKILL during `git checkout` of 60,000 files git worked on for some seconds, and a new pi that resumed
  meanwhile, 1.2 to 3.3 s later, ended the run `failed` (`ENOTEMPTY`) in 5 of 8 trials. Once git had ended, both of 2 runs completed.
- **`workflow_stop` after Esc** answers `"state":"stopped","stopped":false,"reason":"already_terminal"`; on disk the run stays `interrupted` (measured).
- **The word to the model**: `sendMessage` with `triggerTurn: false` starts no turn. While pi works, pi holds the message until the turn's tool results
  are in, so the next request has it. pi-sdlc keeps back the result of `workflow` (`tool_result`) and a new turn (`before_agent_start`) until the
  run is dealt with; without the latter the turn that pew starts for a run in the background came first (measured).
- **"Abort workflow"** after a provider error: any end of that dialog but Retry and Change model, Escape too, aborts the run with the reason
  `CANCELLED`. In a run resumed at `session_start` it aborts a controller that the resume has replaced (`pew:host.ts:1285`,
  `pew:host-recovery.ts:121`): only the agent's turn fails, and the run goes on (measured).
- **`/reload` and other extensions**: each gets `session_shutdown` with the reason `reload` and is loaded again in the same process. A child process and
  a timer that the old instance does not end run on beside the new one (measured with an extension made for it). pew interrupts all of its runs
  that work in the session (by reading, `pew:host.ts:1605-1613`).
- **pi-web** 1.202609.0, by reading only: it runs pi in RPC mode with its own dialogs in the browser and has a `/reload` of its own; it refuses that
  while the session works.
- **At an open question** in the terminal Ctrl-C goes to the dialog, and pew asks again (`pew:host.ts:959-964`): it does not end pi.

## A command that takes minutes

pi 1.10.0, and by hand 1.11.0 with the same results; `checks/real-pew/checks.test.ts` holds what `src/adapter/suite-launch.ts` builds
on. The handler of an extension's command awaits a program for minutes.

- **pi stays alive.** The screen is drawn, `ctx.ui.setStatus` and `setWidget` show at once, and the owner can type. But nothing tells
  that a command works, and Esc does not reach it. In the terminal a text or a command that is sent meanwhile waits in pi's queue until
  the handler has returned. In RPC mode, so in pi-web, it does not wait: a prompt or a second command runs at the same time.
- **A dialog is the cheap way to cancel**: `ctx.ui.select(title, options, {signal})` works in the terminal, in RPC mode and in pi-web, where
  `ctx.ui.custom` works only in the terminal. Esc and Ctrl-C answer `undefined` at once; an abort of the signal closes it, with `undefined`
  too. While it is open the input line is hidden. pi-web closes a dialog by itself after 5 min (its default), also with `undefined`, and
  refuses a title of more than 1000 characters; it drops `setStatus`.
- **The end of pi** (Ctrl-C twice, a closed window, SIGTERM) and `/new` wait for the `session_shutdown` handlers and for nothing else. A
  program in a process group of its own outlives pi unless such a handler ends it.
- **After `session_shutdown` pi still begins the command that waited in its queue.** So a closed command must start nothing.
- **After `/new` the old `ctx` throws** ("This extension ctx is stale after session replacement"), also from a handler that still runs.
- Two info notifications in a row: the terminal shows only the second.
- **In print and JSON mode no run begins.** pi ends when the handler has returned, before the main model gets what `pi.sendUserMessage` sent
  it. `ctx.ui.notify` does nothing there; stderr reaches the owner, and pi keeps a `process.exitCode` that an extension has set.
- **`ctx.isProjectTrusted()`** is true for a project without `.pi/…` resources or `.agents/skills`, unless `--no-approve` or a saved
  decision says no. In RPC, print and JSON mode pi cannot ask: by default a project that has some and no saved decision is not trusted.

## Overview display (U15)

- **Mechanism** (candidate (a), chosen). At extension load:
  `pi.registerEntryRenderer("sdlc-overview", (entry, {expanded}, theme) => new Box(1, 1, bg) ⊃ Text(title) + Markdown(text) + Markdown(summary) + Text("Full text: <path>"))`,
  the whole text unchanged (`entry.data.text`; an `overview.md` in two Markdown components, the brief and the core's section, split by
  `overviewParts` at the sections' heading, since pi parses each component alone) and the footer (`summary`, the pointer) from the pure `overviewFooter(text, path)`
  (`src/core/overview-footer.ts`), computed at render time from the stored entry — the document's title, what is being decided
  and the pointer to the full file; each footer child is left out when empty, and both only when `data.path` is a string
  (imports `@earendil-works/pi-tui`, `@earendil-works/pi-coding-agent`; `pi` is captured in the registration closure). In the function, right before `ctx.checkpoint({name, prompt, context})`:
  `pi.appendEntry("sdlc-overview", {path, text})`.
- **Order measured over RPC**: `tool_execution_update` → `entry_appended` (custom type `sdlc-overview`) →
  `tool_execution_update` → `extension_ui_request` select, ~6 ms apart (37 ms with a real model). In pi's interactive
  mode `entry_appended` triggers the renderer (looked up by customType; no renderer → silently nothing; a throwing
  renderer → a red "[type] renderer failed" box) → `requestRender`, not conditioned on turn or tool state. The select
  still answers Approve → `{approved: true}`, Reject → `{approved: false}`, options exactly `["Approve", "Reject"]`.
- **No model request carries the overview**: in pi's interactive mode the next request after a mid-tool
  `appendEntry` is still valid (assistant tool call and tool result still paired); the session file order is
  assistant(toolCall) → custom `sdlc-overview` → toolResult. Neither a head nor a tail sentinel of the text appeared
  in any mock request; with a real model the sentinels appear once each, only in the custom entry.
- **What pi's Markdown view reads beyond GFM** (pi-tui 1.10.0 and 1.11.0, `dist/components/markdown.js` over marked 18): math,
  `$…$`, `$$…$$`, and also `\(…\)` and `\[…\]`, so a backslash before a bracket is no escape there: `f\(x\)` shows `fx`. Display
  math is looked for from a paragraph's second character on, so a paragraph that starts with `\\[` is cut in two and has no escaped
  spelling; the same holds for one that starts with a code span of `$$` or `\[` behind a single backtick. The label and the title of a
  link definition may go on over blank lines and headings: a paragraph that starts with `[a` hides all up to a later `]:`, also one in a
  code span or a fence. A tab is three blanks, so a fence behind a tab is a fence. GitHub's parser takes `[^1\]:` for a footnote's text,
  prints footnotes after everything else, links a mail address after its escapes are gone, and takes a backslash behind a bare address as
  the address's own, so that `http://e.x\<b>` holds a tag. `inline`, `code` and `cutLine` (`src/core/text.ts`), for a text the core
  prints in a line of its own, are written to this, and `checks/inline-render` measures them. Markdown a model wrote keeps its own
  constructs and may leave one open: in pi it ends with its component; in the file the core's sections may be taken in. Control
  characters pass through a Markdown component to the terminal, where a scroll region or a charset switch reaches every other one, so
  `tidyBrief` (`src/core/brief.ts`) takes them out of the text itself. A definition (`[AC-1]: text`) shows nothing in either renderer,
  `[AC-1]\: text` shows the text in both.
- **Taller than a screen**: an in-process render of the 6087-byte overview gives 139 lines at width 100; the top stays
  in scrollback and the select sits under the tail. The decision footer (title, question/decision, `Full text: <path>`) sits
  under the tail, directly above the select, so what is being decided stays visible however long the text is. A real TUI
  capture shows the rendered overview (tail sentinel, markdown, code block) directly above the select, the head sentinel
  in scrollback; with the run in the background or detached: no select line at all.
- **Rules for M2.2a / M2.9**: append only when the run's delivery is foreground and attached (`RunStore` delivery
  check: `loadStatus().delivery` = `{mode: "foreground", state: "attached"}`), else skip — a background run would
  still land a passive transcript entry. In the background pew delivers the checkpoint's `prompt` and `context` to
  the main model as a message. The full overview never enters a request. In the background pew posts the checkpoint's
  `prompt` and its capped `context` (the overview's lines, ≤ C1_CONTEXT_MAX = 4000 encoded bytes, spec §8) to the
  main model once: accepted on purpose, because the human answers there through `/workflow`, whose overlay shows that
  context; G3 blocks the model from answering. Entry renderers are not invoked in RPC mode (no chat components); the renderer
  itself was verified by an in-process render with a stub theme.
- **Evidence**: a scripted mock OpenAI-compatible provider over RPC, plus one confirmation run with a real local
  model; criterion 1 (rendered before the select) in a real TUI by a capture run outside the sandbox.
- **Fallback** if the mechanism breaks: the C1 prompt's path only (spec §8: M2.2a skipped, `showOverview` absent,
  `view` ignored). Candidate (b) (a captured `ctx.ui` viewer) was not tried.

## Function output and errors

- A registered function's return value must be strict JSON (`pew:utils.ts:32-45` `jsonValue`): null, boolean, string,
  finite number, array, plain object. `undefined` properties, `NaN`/`±Infinity`, class instances (`Date`, `Map`,
  `Error`), symbol keys and cycles make the run fail with `RESULT_INVALID` "Invalid output from <fn>"
  (`pew:registry.ts:190`); the input is checked alike. Test the result against a mirror of `jsonValue`.
- Codes seen: host throw → `INTERNAL_ERROR`; pi exits during a run → in-flight operations `CANCELLED` ("Workflow
  cancelled"), run `interrupted`; invalid function output or exhausted repair → `RESULT_INVALID`.

## Fallbacks

- U2 (proven): register through `globalThis[Symbol.for("pi-extensible-workflows.workflow-registry")].api.register({…})`
  inside the extension's own `session_start` handler. pew freezes the registry in its own `session_start`
  (`pew:host.ts:1245-1250`, `pew:registry.ts:36`), which runs after handlers of extensions loaded earlier;
  extensions load before packages, so "pew loaded first" never occurs. A complete run worked on this route.
- U5: if a handle's hook option were lost, two `agent()` calls (red output in the green prompt) replace the handle;
  not needed.
- U6: removal of worktrees by a `workflow:run-completed` listener (`workflowName`) is not needed; removal inside the
  run works.
- P4 to P8: the fallback of each is the last sentence of its row (variant F for the guardian handle, a smaller queue batch, a fresh
  agent for the consult, the checkpoint prompt's path only, relaunch after a failed resume).

## Unverified

The local implement and review rows of P7 (the `RESULT_INVALID` rate of a local model with the extended schema against v0.1.x's on the same slices, questions planted against controls) have not run; P8's rendering in a real terminal UI (a capture by the user) is pending; the per-request usage in the child transcripts after a cold resume was seen with a mock provider only, and P4's growth is one task shape on one model. Concurrent refresh by a child without the auth extension (inferred); `["!*"]` children on other providers; the effect
on a class-`read` child of activating `grep`, `find`, `ls` through `pi.setActiveTools()` before launch (the facts
above give the cause, no run tried the fix); whether pew's `import.meta.resolve` fallback for pi's core module ran (no
run printed an error).

# The next features, built with /sdlc-hybrid

One launch per section, in this order, each after the branch of the one before is on `main`: they touch the same
files. Install the version that has just been released before the first one. Start pi in the repository's root with a
clean checkout. Each command is one paste.

What every launch should know stands in `launch-rules.md`; it is given as context each time.

## 1. The full test suite once at the end of a run

The owner wants it for every run (31 Dec). Until it is built, run the full suite yourself before you merge a run's
branch: `.pi-sdlc/checks.json` names only the fast part.
Install the result before the next launch: 0.6.0 refuses a file with a key that it does not know.

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  -- A repository can name a second, optional command in .pi-sdlc/checks.json, finalCheck: the full test suite, which every run executes once at its end. Today the file knows only suiteCheck, which runs at launch and after each slice and so has to be fast (core/repo-checks.ts, README "The repository's own check"). Wanted: finalize runs finalCheck once on the tree that becomes the feature branch, after the cleanup and before the run may end completed. If it is red, over its time or cannot run, the run does not end completed: the feature branch stays, and the result shows the end of the output. A file without finalCheck works as before. A run that is stopped during it can be resumed. Say in the design whether the launch runs it too, which time limit it has, and whether a red one is repaired by the fix step or only reported. In the end name the full suite of this repository as finalCheck in its own .pi-sdlc/checks.json.
```

## 2. A cloud rung when the local model cannot be reached

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  -- Fall back to a cloud rung when a local model cannot be reached. Today an unreachable local server is an AGENT_FAILED or AGENT_TIMEOUT failure of the attempt, so the ladder spends the local attempts that localRetryCap allows, and pew's "Change model" dialog for each, before it climbs to a cloud rung (nextRung in core/ladder.ts, the failure handling in core/slice-attempt.ts). Wanted: an attempt on a local rung that failed because of the agent, not because of its work, is followed by the next cloud rung. Recon and the other roles that use a local model must not end the run for this reason either: say what each does. Tell apart, as far as pew's error allows it, a server that is down from a model that answered badly. The result names each fallback in one warning. Tell the owner in the design which settings are needed; prefer none.
```

## 3. The guardian decides about test files outside a slice

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/majors.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/decisions.md \
  -- Build section 3 of majors.md (C: a test file outside the slice, rules T1 to T5, step 4 of section 8), with its acceptance criteria AC-15 to AC-17 and property P6. The design is approved: check it against the code, do not design it anew. The point of T4 about the branch review waits until that review exists.
```

## 4. The review of the whole branch at critical

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/majors.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/decisions.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/branch_review.md \
  -- Build the branch review of majors.md, sections 2.2 to 2.5 (rules F3 to F11, step 3 of section 8), with AC-4 to AC-14 and the properties P1, P2 and P4. F1, F2 and the list of findings exist already. steps/branch_review.md takes over the text of branch_review.md, which was tried. The design is approved: check it against the code, do not design it anew.
```

## 5. Continue an earlier run: `--from`

Three launches, because one plan holds at most 8 slices. stop.md, part B, and "Entry with a given plan".

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/stop.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/decisions.md \
  -- Build slice F1 of stop.md: a run keeps its approved design, plan and tier in approved.json in its launch directory. Only this slice; nothing reads the file yet but its decoder and the tests. The design is approved: check it against the code, do not design it anew.
```

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/stop.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/decisions.md \
  -- Build the slices S0 and F2 of stop.md: the entry with a given plan, and the launch with --from up to the call. F1 exists already. Until the run itself can go on from the call (F3), the command refuses --from with a plain text. The design is approved: check it against the code, do not design it anew.
```

```
/sdlc-hybrid --context docs/pre-designed/pi-sdlc-next-0.6/launch-rules.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/stop.md \
  --context docs/pre-designed/pi-sdlc-next-0.6/decisions.md \
  -- Build the slices F3 to F6 of stop.md: the run that goes on from an earlier one, what it tells the owner, the property laws, the runs under the real pi and pew, and the open findings of built slices. S0, F1 and F2 exist already. The design is approved: check it against the code, do not design it anew.
```

## 6. Start from the owner's plan: `--plan`

start.md, part C: slices S-C1 to S-C5. Write the launch when `--from` is on `main`, because the entry (S0) may have
changed by then.

## Smaller items, when there is room

- start.md, rule 1 of part B: recon says where the files are. First the free trial of the recon text (Limits of part B).
- `todo.md`: the second model that compares overview and design; the owner's quality gate tool.

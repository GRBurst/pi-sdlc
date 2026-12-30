# Decisions for 0.6

## The owner's answers (30 Dec 2026)

- Review of the whole branch: yes, at `critical` only (`majors.md`, decision 1).
- A finished run with an open blocker ends `human_stop`, with its feature branch (decision 2).
- The guardian may allow edits of test files outside a slice at `critical`; the owner is told afterwards (decision 3).
- After Esc the run is kept without a question (`stop.md`, decision 1; the record had recommended one).
- `--from`, when the branch and the partial branch have both moved: stop and show the two git commands (decision 2).
- `--from`, when files of the plan have changed: one question, no new plan review (decision 3).

## The trial of the branch review (`majors.md`, section 8, step 0): passed

One agent (Opus, effort high, as the role `finalReview` at `critical`) reviewed what run 10 left, without
being told what is known.

| | By hand, 24 Dec | Trial |
|---|---|---|
| Time, calls, cost | 30 min, 41, $6.34 | 18 min, 25, $3.91 |
| Found | 3 blockers, 3 majors | 1 blocker, 4 majors, 4 minors |

- It found the leak through an `env://` credential, as a blocker, by running the pinned nono with made-up keys.
- It did not find the other known leak (a credential and a route with the same name), nor the ones that the second
  round by hand found. So one review does not find everything; the README must not promise it.
- Of the 16 earlier findings it called five `closed`, against the key. It was right: a later slice's check covers
  them. One of its mutations was repeated, with the same result. So `closed` is worth having.
- No finding is known to be false. Two were new (a replacement path without its placeholder; keystore sources
  behind the default wrapper) and were not checked again.
- The instructions that were used are `branch_review.md` in this directory; the step takes over their wording.

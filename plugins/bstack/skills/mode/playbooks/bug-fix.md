# Bug fix

**Goal:** the bug the user hit is gone at its cause, and a test keeps it gone.

**Done when** the PR shows, on the surface the user hit: the reproduction (steps and output) before the fix, the root cause in one sentence, a test that fails on the old code for the intended reason (failure line quoted) and passes on the new, and the same steps after the fix with the new output.

The order is part of the proof; a later step cannot stand in for an earlier one:
1. **Reproduce it yourself** on the surface the user hit (the `bstack:verify` skill: running app, HTTP, browser for UI). Cannot reproduce it: stop and report what you tried; never fix a guess.
2. **Failing test first**, in its own commit before the fix: a test written after the fix may never have failed. Test the behaviour at the boundary the user touched, not internals. No test at all beats a test that cannot fail. Pure styling or layout with no logic: a before/after screenshot replaces the test.
3. **Fix the cause** at the most durable level that holds (data shape, type, validation at the boundary), not the symptom at one call site.

**Same class elsewhere?** Search for the pattern. Identical cases go in this PR; others go to the final report for `bstack:correct`.

A cause traced to a PR: the fix commit and PR body carry `Introduced-by: #<n>`, so it counts as an escaped defect.

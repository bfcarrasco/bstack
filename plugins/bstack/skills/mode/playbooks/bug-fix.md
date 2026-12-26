# Bug fix

1. **Reproduce it yourself** on the surface the user hit (the `bstack:verify` skill: running app, HTTP, browser for UI). Record the steps and the output. Cannot reproduce it: stop and report what you tried; never fix a guess.
2. **Narrow the cause with evidence**: logs, a temporary print, a minimal input, `git bisect run <test>`. State the root cause in one sentence: what is wrong, where, and since which commit if known.
3. **Failing test first**: it fails on the current code for the intended reason; quote the failure line in the PR. Test the behaviour at the boundary the user touched, not internals. Where no honest test is possible, the PR says why and shows the fault before and after.
4. **Fix the cause** at the most durable level that holds (data shape, type, validation at the boundary), not the symptom at one call site. Remove any temporary instrumentation.
5. **Confirm on the same surface** as step 1: same steps, new output.
6. **Same class elsewhere?** Search for the pattern. Identical cases go in this PR; others go to the final report.
7. **Ship** ([ship](ship.md)).

**Gate to ship:** the reproduction output, the test failing before and passing after (or why there is none), and the confirmation output.

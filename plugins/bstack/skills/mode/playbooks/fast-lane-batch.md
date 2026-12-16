# Fast lane batch

The scheduled judge of what merged without a verdict. Runs on Claude Code in a fresh session, for one repo. It fixes, reverts and merges nothing.

**Done when** every waiting PR is labelled `fast-lane-judged` with its blocking findings filed, or is named in the result with what its proof needs.

1. `node "<bstack scripts>/fast-lane-batch.mjs" waiting -R <owner/repo>`. `prs` is empty: say so and end. Start no judge.
2. Start one `bstack:batch-judge` for the whole batch, with only: `Fast-lane batch of <owner/repo>. Report: <absolute path in a temp folder>. Scripts: <bstack scripts>`. Wait for it. Judge nothing yourself, and tell it nothing about the PRs.
3. `node "<bstack scripts>/fast-lane-batch.mjs" file <report> -R <owner/repo>` files one issue per blocking finding and labels the PRs. It refuses a report with a problem and writes nothing: send the problems to the same judge, never edit the report. After a failure on the way, run the same command again: it files nothing twice.
4. No report (the judge died): end and say so. The PRs still wait, and the next run takes them.

Result, in one short message: each issue filed and its PR, the PRs judged, each PR in `unproven` with what is missing, and those in `left`, which merged meanwhile.

# CI

For writing or changing workflows and `.github/bstack-checks.txt`. Removing a check, or moving it to where it gates nothing, is a weakened check and the user's call.

- What gates a PR runs on the builder's machine: the checks file holds one command per line (format, lint, types, tests); land runs them and the merge gate reads the result.
- Commands are plain program invocations that work in every shell sessions use, take minutes at most and need no secret. `BSTACK_PR_TITLE`, `BSTACK_BASE_SHA` and `BSTACK_HEAD_SHA` are set for a PR, unset on the nightly run.
- Workflows run on a schedule, not on `pull_request` or `push`: nightly on the default branch from the [template](nightly.yml), which runs the same commands, then what needs a clean machine or changes with time. It skips when the branch has not moved since a green run, except on Mondays. Its last job calls bstack's `nightly-report.yml`: one issue naming what failed, a comment only when a new step, command or advisory fails and as a reminder on Mondays, closed when a run is green. Set `mention` to the owner's login, or nobody may get a mail.
- A check that needs a platform no session has may stay on `pull_request`, with a `concurrency` group that cancels in progress, `timeout-minutes` and cached installs.
- A machine without the tools: `gh workflow run nightly.yml --ref <branch>` checks the head.
- CI never commits to a branch.
- No file that every PR edits (a hand-kept changelog or version line): parallel PRs conflict on it and every merge-in is a new head. Derive it from the squash titles at release.

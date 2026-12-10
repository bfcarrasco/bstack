# CI

For writing or changing workflows and `.github/bstack-checks.txt`. Removing a check, or moving it to where it gates nothing, is a weakened check and the user's call.

- What gates a PR runs on the builder's machine: the checks file holds one command per line (format, lint, types, tests); `scripts/checks.mjs` runs them and posts the status the merge gate reads.
- The fast tier, `.github/bstack-checks-fast.txt`, holds the build or typecheck plus lint (for Rust: `cargo check --workspace --all-targets --locked` and clippy). It runs instead of the full list on a head whose only new commits are merges of the base that leave the PR diff unchanged, so the fresh base before every merge stays cheap. Without it the full list runs.
- Commands are plain program invocations that work in every shell sessions use, take minutes at most and need no secret. `BSTACK_PR_TITLE`, `BSTACK_BASE_SHA` and `BSTACK_HEAD_SHA` are set for a PR, unset on the nightly run.
- Workflows run on a schedule, not on `pull_request` or `push`: nightly on the default branch from the [template](nightly.yml), which skips when the branch has not moved, runs the same commands, then what needs a clean machine or changes with time, and opens an issue naming the failed step. One of those is the share of merged code PRs of the last 30 days that needed a follow-up (`merge-quality.mjs`): above `FOLLOW_UP_MAX_PERCENT` the night fails.
- A check that needs a platform no session has may stay on `pull_request`, with a `concurrency` group that cancels in progress, `timeout-minutes` and cached installs.
- A machine without the tools: `gh workflow run nightly.yml --ref <branch>` checks the head.
- CI never commits to a branch.
- No file that every PR edits (a hand-kept changelog or version line): parallel PRs conflict on it and every merge-in is a new head. Derive it from the squash titles at release.

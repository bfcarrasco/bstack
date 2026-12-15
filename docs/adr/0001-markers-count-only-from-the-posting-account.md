# 1. Marker comments count only from the posting account

Accepted 2026-11-25 (#109).

**Context.** Judge reports and OK lines are PR comments that open with a fixed marker (`bstack-verdict`, `bstack-interrogate`, `bstack-judge`, `bstack-user-ok`, `bstack-orchestrator-ok`). Anyone who can comment on a PR can write one, and in a public repo that is everyone with a GitHub account. A stranger's `bstack-user-ok` line could lift a merge the gate had stopped.

**Decision.** Every reader of a marker comment ignores one whose author is not the account `gh` is logged in as (`gh api user`), which is the account the hook posts with. The gate then acts as if the comment were not there.

It fails closed: when that login cannot be read, no marker counts and the gate refuses the merge with "bstack could not check it", whatever the PR carries. GitHub shows a renamed account under its new name on its old comments too, so a rename keeps earlier markers valid.

**What it costs.**
- It cannot tell the hook, or the owner, from an agent running as the same account. The guard refuses agents that write those lines; that is mistake-proof, not forgery-proof (#391).
- An owner's OK from a second account, or a report posted from a machine logged in as someone else, does not count.
- A token without a user, such as the one GitHub Actions gives a workflow, cannot merge through the gate.

**Not covered.** The gate reads judge results from commit statuses, and does not check who wrote a status.

**To reverse.** Drop the author filter in `lib/verdicts.mjs` and its callers. No stored data changes, but every marker a stranger wrote counts again at once.

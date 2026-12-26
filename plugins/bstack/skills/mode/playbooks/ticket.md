# Ticket

Building one issue. The ticket is the contract: its acceptance criteria are the gate, and the judge judges against them.

**Done when** every acceptance criterion is proven on the real surface, not just in a unit test, the PR's Request section links the ticket and quotes its criteria, with a line `Closes #<n>`, and land answers `done` ([ship](ship.md)).

Before building, in this order, so two sessions never build one ticket:
1. **Load**: `gh issue view <n> --json number,title,body,labels,assignees,parent,blockedBy,comments` and the parent spec (its sources only where a decision is unclear). Without a number ("the next ticket"), take `next` from `node "<bstack scripts>/tracker.mjs" next [<spec>]`. A status comment from an earlier session means continue its branch or PR (`gh pr list --search "Closes #<n> in:body"`, or the branch it names), not start over.
2. **Can it start?** An open blocker, or an assignee (a session is on it now): take the next one; a claim left by a session that died (the user says so, or its last status comment ended the work) may be taken over. `ready-for-human`: say what the user is needed for, take the next one. A `plan:*` label is a decision, not a build: `bstack:plan`. No acceptance criteria you could check: `bstack:triage` first.
3. **Claim** it: `gh issue edit <n> --add-assignee @me`, before any other work.

Build through the playbook its content calls for. Something else you find is not part of the diff; it becomes a new issue (`needs-triage`, what you saw and where) only for a fault in normal use that a user will meet.

**After the merge:** a further ticket of the same lane starts in the worktree land kept: `git switch -c <branch> origin/<base>`. If it was the last open sub-issue of its spec, and the spec has no open question left, close the spec, and the request issue in its Sources, as completed with a comment of what landed. Report the next ticket (`tracker.mjs next [<spec>]`).

**Stopping mid-way:** push the branch and leave one status comment (on the PR if there is one, else on the ticket): how far, the branch, the next step, open questions. Then remove the claim (`--remove-assignee @me`).

## Several tickets in one PR

Only the tickets a brief names as one PR. All above holds for each, and:
- **Claim** all before building: `gh issue edit <n> <n> --add-assignee @me`. One that cannot start leaves the batch, with those it blocks.
- **One commit per ticket**, in the given order on one branch, its subject ending in `(#<n>)`. After each: `node "<bstack scripts>/risk-tier.mjs" --base HEAD~1`.
- **Tier 2**: the ticket leaves the batch. Its commits move off the shared branch (once pushed: by a revert) to a branch and PR of their own, after the batch merged when they build on it. Those it blocks leave too, their claims removed.
- **Request** has, per ticket, its link, criteria and a line `Closes #<n>`.
- **Stopping mid-way**: the one comment names the tickets built and not built; remove every claim.
- **Result**: `batch` gives the PR and state of each, also one that left.

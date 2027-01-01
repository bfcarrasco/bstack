# Ticket

Building one issue. The ticket is the contract: its acceptance criteria are the gate, and the judge judges against them.

**Done when** every acceptance criterion is proven on the real surface, not just in a unit test, the PR's Request section is the link to the ticket and a line `Closes #<n>`, with no quoted criteria, and land answers `done` ([ship](ship.md)).

Before building, in this order, so two sessions never build one ticket:
1. **Load**: `gh issue view <n> --json number,title,body,labels,assignees,parent,blockedBy,comments` and the parent spec (its sources only where a decision is unclear). Without a number ("the next ticket"), take `next` from `node "<bstack scripts>/tracker.mjs" next [<spec>]`. A status comment from an earlier session means continue its branch or PR (`gh pr list --search "Closes #<n> in:body"`, or the branch it names), not start over.
2. **Can it start?** An open blocker, or an assignee (a session is on it now): take the next one; a claim left by a session that died (the user says so, or its last status comment ended the work) may be taken over. `ready-for-human`: say what the user is needed for, take the next one. A `plan:*` label is a decision, not a build: `bstack:plan`. No acceptance criteria you could check: `bstack:triage` first.
3. **Claim** it: `gh issue edit <n> --add-assignee @me`, before any other work.

Build through the playbook its content calls for. Something else you find is not part of the diff; it becomes a new issue (`needs-triage`, what you saw and where) only for a fault in normal use that a user will meet.

**After the merge:** a further ticket of the same lane starts in the worktree land kept: `git switch -c <branch> origin/<base>`. If it was the last open sub-issue of its spec, and the spec has no open question left, close the spec as completed with one closing comment in this form, and the request issue in its Sources with a link to the spec:

```
Built: <what was built and for whom, in plain sentences on two to four lines>
Left out: <what the spec named that was not built, or `nothing`>
```

`node "<bstack scripts>/changes.mjs" specs` lists closed specs by that comment, so it opens with `Built:`, keeps the line `Left out:`, is three to five lines in all and holds nothing else. Report the next ticket (`tracker.mjs next [<spec>]`).

**Stopping mid-way:** push the branch and leave one status comment (on the PR if there is one, else on the ticket): how far, the branch, the next step, open questions. Then remove the claim (`--remove-assignee @me`).

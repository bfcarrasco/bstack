# Ticket

Building one issue. The ticket is the contract: its acceptance criteria are the gate, and the reviewer judges against them.

**Done when** every acceptance criterion is proven on the real surface, not just in a unit test; the PR's Request section links the ticket and quotes its criteria, with a line `Closes #<n>`; and after the merge the ticket reads back as closed.

Before building, in this order, so two sessions never build one ticket:
1. **Load**: `gh issue view <n> --json number,title,body,labels,assignees,parent,blockedBy,comments` and the parent spec (its sources only where a decision is unclear). Without a number ("the next ticket"), take `next` from `node "${CLAUDE_PLUGIN_ROOT}/scripts/tracker.mjs" next [<spec>]`. A status comment from an earlier session means continue its branch or PR (`gh pr list --search "Closes #<n> in:body"`, or the branch it names), not start over.
2. **Can it start?** An open blocker, or an assignee (a session is on it now): take the next one; a claim left by a session that died (the user says so, or its last status comment ended the work) may be taken over. `ready-for-human`: say what the user is needed for, take the next one. A `plan:*` label is a decision, not a build: `bstack:plan`. No acceptance criteria you could check: `bstack:triage` first.
3. **Claim** it: `gh issue edit <n> --add-assignee @me`, before any other work.

Build through the playbook its content calls for. Something else you find becomes a new issue (`needs-triage`, what you saw and where), not part of the diff.

**After the merge:** if it was the last open sub-issue of its spec, close the spec, and the request issue in its Sources, as completed with a comment of what landed. Report the next ticket from `tracker.mjs next <spec>`, or `tracker.mjs next` for a ticket without a spec.

**Stopping mid-way:** push the branch and leave one status comment (on the PR if there is one, else on the ticket): how far, the branch, the next step, open questions. Then remove the claim (`--remove-assignee @me`).

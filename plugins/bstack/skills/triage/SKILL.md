---
name: triage
description: Sort incoming GitHub issues (bug reports and requests) into work an agent can take. Checks the claim, finds duplicates and work already done, and writes the acceptance criteria. Use for "triage", "hvad ligger der", "gennemgå issues", "hvad er klar", or an issue without acceptance criteria.
---

# Triage

**Goal:** every open issue is ready for an agent with criteria the judge can check, ready for a person with the reason, or closed with the reason. One that waits on something outside stays open with a comment saying what.

Run `node "<bstack scripts>/tracker.mjs" labels` once per repo before the first label write. Issues labelled `plan:*` belong to a spec (`bstack:plan`) and are not triaged. The automatic jobs file with `needs-triage`; remove it from an issue you have judged.

Start from `gh issue list --state open --json number,title,labels,author,createdAt,updatedAt --limit 200`: the issues without a label or with `needs-triage`, oldest first, or the one the user names.

## Triage one issue

1. **Read all of it**: body, comments, labels, earlier triage notes (do not re-ask what is answered).
2. **Already there?** Search the code by concept, not only by the issue's words, and search open and closed issues. Already built: close it with where it lives (`gh issue close <n> --reason completed`). A duplicate: `gh issue close <n> --duplicate-of <original>`.
3. **Check the claim.** A bug is reproduced on the surface the reporter used (`bstack:verify`, test data only). Record what happened: confirmed with the code path, not reproduced, or too little detail.
4. **Grill if needed.** When the request is unclear and the user owns the decision, grill them (`bstack:plan`). Bigger than one PR: it becomes a spec. Remove this issue's state label, comment the link, and list it under the spec's Sources; it closes with the spec.
5. **Write the outcome** as one comment and set the label:
   - `ready-for-agent`: the ticket shape from `bstack:plan` ([tickets](../plan/tickets.md)): current and wanted behaviour, acceptance criteria the judge can check, `Expected tier`, out of scope. Describe behaviour and contracts, not files or lines.
   - `ready-for-human`: the same, plus why an agent cannot do it.
   - `wontfix`: the reason, then close.

Report what is now `ready-for-agent` (by title with the link), what needs a person, and what was closed.

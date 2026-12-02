# Investigate

Read-only. No branch, no PR.

**Goal:** the user's question, restated as something an observation can settle ("does the importer drop rows when a page fails?"), answered.

**Done when** the answer leads with the conclusion and every claim has a source (`file:line` for each hop from entry point to where the data lands, command output, commit, PR) or is labelled as inference, with the one observation that would confirm it.

- Run it when running settles it: a request against the app started per the `bstack:verify` skill, a query on fixture data, a script with a crafted input.
- "Why" comes from history, not guessed intent: `git log -S '<symbol>'`, `git blame -L`, and the PR that introduced it (`gh pr list --state merged --search <sha>`), including its review thread.

If the answer reveals a bug or a risk, say so and offer the matching playbook. Do not start fixing inside an investigation.

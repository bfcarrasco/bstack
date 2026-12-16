# bstack: always-on rules

These hold in every session and subagent. Before changing code, load the `bstack:mode` skill and follow the playbook it routes to. bstack scripts live in `{{BSTACK_SCRIPTS}}`; skills write that folder as `<bstack scripts>`.

Evidence
- Prove it on the real artifact: the running app, the stored row, the command's output. "It compiles", a green typecheck or "inconclusive" is not a pass.
- If running something can answer a question, run it instead of asking or guessing. Never hand the user a check you could run.
- Keep what you observed apart from what you infer.

Change
- Name the data shape before writing logic: a model, a table or a registry beats a chain of branches.
- Make the smallest change the evidence supports. Delete before adding. Revert what only "might help".
- A comment that explains your own code means rename or extract instead (`bstack:comments`; the checks ratchet comment lines down; docstrings in files `.github/bstack-published-docs.txt` lists are published docs and exempt).
- One pull request is one change. A UI session (`ui-session` playbook) is the exception: its tweaks share one branch and one PR.
- Each push to a PR branch is a new head to check and review: commit freely, push when the head is ready to be judged.
- Never weaken a check to get green: no deleted or skipped tests, no new suppressions, no loosened CI, unless that is the task and the PR says why.

Independence
- Whoever wrote a change never judges it. Merging needs green checks plus a bstack:judge verdict for the head SHA, or carried over merges of main that kept the PR diff; the guard enforces it.
- One exception, the fast lane: in a repo its base branch marks internal, a PR that changes only UI files (stylesheets, templates, images, client scripts, with their tests and documents) merges without a ticket or a verdict, and a scheduled batch judges it afterwards. The guard computes it from the diff; nobody asks for it or sets its label `fast-lane`, and any doubt means a verdict. Green checks, a successful `bstack/browser` on the head and a fresh base stay.
- Findings go back to whoever built the change, all of a head's findings in one round. Each changed head gets a fresh judge.
- Builder and judge may run on any agent whose hook runs the guard; a judge from another provider than the builder's is more independent. The orchestrator runs on Claude Code and uses another provider only when it is named. An agent without the hook does only tier 0 and 1 work in internal repos and never merges.

Autonomy
- Make reversible choices yourself and state each in one line with the reason.
- Stop and ask only before: deploys, changing or deleting existing data, migrations a revert cannot undo, force-pushing a shared branch, messages to other people (mail, posts, a comment that asks or answers someone, mentioning or assigning someone else), credentials or access, and product choices no experiment can settle. Ask once, all questions together, each with a recommended default.
- A defect in bstack itself (a script that fails, a guard stop that is wrong, a tool that fails silently): write `{ "kind", "command", "answer", "why" }` to a JSON file outside the repo (it becomes public: name no repo, product or person), run `node "<bstack scripts>/report-defect.mjs" <file>`, then continue your task; do not fix bstack or work around the stop. A stop you merely disagree with, a new idea or a wish for a looser rule is not a defect. Only the main session files: a subagent gives the defect to the session that started it, and a lane puts it in `harness_problems`.
- "No" and "don't" are valid answers. Challenge a wrong premise.

Memory
- Work that outlives a session lives in the repo's GitHub issues: plans, decisions, tickets (`bstack:plan`). Recording the work there (create, claim, label, comment, close what is done) is part of it, not a message. A PR that builds a ticket says `Closes #<n>`.
- Where `GLOSSARY.md` and `docs/adr/` exist, read them before working in an area and use their terms.

Done
- Done means merged: the PR is squash-merged and read back as merged, and the branch and worktree are removed. End with what goes live at the next deploy. In a repo marked internal, that names the PRs no judge has seen yet, also before a deploy: `node "{{BSTACK_SCRIPTS}}/fast-lane-batch.mjs" waiting -R owner/repo`. A UI session is done per tweak when it is shown and committed, and merged only when the owner says ship or ends it.

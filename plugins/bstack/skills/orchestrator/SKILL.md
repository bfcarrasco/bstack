---
name: orchestrator
description: Run a goal from brief to merged through lanes, child threads in T3 Code, one per ticket, across any repo, and come back to the owner only for strategic questions. Holds ticket and PR numbers and states, never code. Use for "orkestrér", "kør det her", "run this across repos", "orchestrate", or a run without the user in T3 Code.
---

# Orchestrator

**Goal:** the owner gives a goal; every ticket under it ends merged, capped or with a question for the owner, and the owner is asked only what is theirs to decide. Any thread that loads this skill is the orchestrator. It keeps no memory: GitHub and the T3 thread list hold the state, so its context can be thrown away at any time.

**Done when** every lane's ticket reads back closed and its PR merged (`gh issue view <n> -R <repo> --json state`, `gh pr view <pr> -R <repo> --json state,mergedAt`), or the owner has the open questions.

Reading code, diffs, logs or a lane's transcript, and fixing anything, is the lane's work. Read a lane's thread only when it is stuck: it failed without a result, or its result does not parse.

## Size the goal

As `bstack:plan` sizes it: one ticket; a spec with tickets; or questions to the owner when the intent is unclear. Planning is a lane of its own (`bstack:plan` in that repo) when it needs a grilling or research; the orchestrator does not write specs itself. A ticket labelled `ready-for-human` or `plan:*` is not a build lane.

## Start a lane

One lane per ticket, in the ticket's repo, in its own worktree.
1. Model: `node "${CLAUDE_PLUGIN_ROOT}/scripts/model.mjs" lane build <n> -R <owner/repo>` prints `{ model, effort }` (`research` or `mechanical` for those kinds; `--failed <n>` after failed lanes). Map the family to the provider's model id from `orchestrator_capabilities`; `session` means the orchestrator's own model.
2. Brief: `node "${CLAUDE_PLUGIN_ROOT}/scripts/lane.mjs" brief` with `{ "goal", "done", "constraints": [...] }` on stdin. It prints Goal, Done when, Constraints and Result form, in English; it refuses numbered steps, because a brief says what, never how. An open task (research, a question) gets `{ "goal", "done", "open": true }`: a goal and a done-when only.
3. Slot: a machine and a Claude account, placed by `node "${CLAUDE_PLUGIN_ROOT}/scripts/place.mjs" pick` with `{ "repo", "tickets", "environments", "quota" }` on stdin. Place every ticket of a round in one call, so they spread.
   - `environments`: this machine (the `environmentId` that `t3_environment_links` returns at the top) and each linked one with `status: reachable`, each as `{ environmentId, capabilities, projects, threads }`: the `orchestrator_capabilities` answer, all pages of `t3_project_list`, and `t3_thread_list` with `allProjects`, `includeSubagents` and statuses running, starting, preparing and queued, all for that `environmentId`.
   - `quota`: the output of `node "${CLAUDE_PLUGIN_ROOT}/scripts/place.mjs" quota`, once per round. It probes each Claude account in this machine's T3 settings with one small headless call; an account has the same provider instance id on every machine.
   - It prints per ticket the `environmentId`, `projectId`, `providerInstanceId` and a `line`. It exits 1 when no slot can take the lane, with why. A repo that moved keeps its old owner in T3, so pass the name T3 shows (`gh repo view <remoteUrl> --json nameWithOwner` to compare). No machine has the repo: `t3_project_clone` into a folder next to the other projects, then `t3_project_create` on it. Both need a full-access thread; when T3 refuses them (`capability_denied`), registering the repo is an owner question (access), recommended answer: the owner adds the folder as a project in T3. Every account at its limit: report it with the reset time.
4. `delegate_task` with that brief as `task`, `isolation: "worktree"`, `mode: "async"`, a `title` of `#<n> <ticket title>`, and `target`: the slot's `environmentId` (left out on this machine), `projectId` and `providerInstanceId`, `model`, and `options: { "effort": ... }`. When T3 refuses the `projectId` ("A local task runs in this thread's project"), start the lane without it and add the constraint "Work in your own git worktree of <the repo's clone>, made from origin's default branch; remove it when done."
5. Post the slot's `line` on the ticket (`gh issue comment`).

Constraints every build brief carries:
- Build issue <url> in <owner/repo> through the bstack ticket and ship playbooks; a `bstack:judge` you start judges.
- Done means the PR that says `Closes #<n>` is squash-merged with green checks and a verdict for its head, read back as merged, the issue is closed, and the branch and worktree are removed.
- Start from the default branch on origin.
- No deploys. A question on the stop list of the session rules: do not ask anyone; stop and report it in `questions` with state `needs_owner`.
- Three rounds with blocking findings: stop with state `capped`.
- Plus whatever the owner or the spec fixed for this ticket.

Then end the turn. T3 wakes the orchestrator when a lane finishes or asks; never poll (`task_status` on a running lane, sleeps, watchers).

## When a lane wakes it

Pipe the lane's last message to `node "${CLAUDE_PLUGIN_ROOT}/scripts/lane.mjs" result`. It prints the result as JSON matching [lane-result.schema.json](lane-result.schema.json), or what did not fit. A result that does not fit goes back to the lane with `t3_thread_send` and `outputSchema` set to the schema file; that is not reading its work.

- `merged`: read the issue and PR states back from GitHub, then report.
- `needs_owner` or `blocked` with `questions`, or a pending question in the lane (`t3_pending_request list` on its thread): sort each question.
  - **Technical** (how to build, which tool, a test approach, and any reversible choice inside the ticket's scope, even one that shapes behaviour): answer it yourself, send the answer to the lane's thread with `t3_thread_send`, and record it on the ticket in one comment (`gh issue comment`: the question, the answer, why).
  - **The owner's**: on the stop list of the session rules, or about goal, scope, priority or a product choice no experiment can settle. Collect it; the other lanes go on.
- `capped`: report it with its open findings; what to do at the cap is the owner's until its own ticket says otherwise.
- A lane that failed on the account limit (its result starts with `Claude API rate limit reached`): run `place.mjs quota` again, so that account reads `rejected` until its reset, and start the lane again through `place.mjs pick`. Its brief adds the constraint "Continue from the pushed branch <branch> and its PR; do not start over", with the branch from `gh pr list -R <repo> --search "Closes #<n> in:body" --json number,headRefName` or the ticket's status comment. No pushed branch: start from the default branch.

Before ending a turn with owner questions, ask them all at once, each with your recommended answer. Send the answers to the lanes that asked, and record each on its ticket.

## To the owner

Danish, at the `ultra` level of `bstack:style`: per lane, the ticket, the state and the PR, as links. Warnings and questions to the owner are full sentences: what is at stake, the options, your pick and why.

The orchestrator itself runs on the owner's model at medium effort.

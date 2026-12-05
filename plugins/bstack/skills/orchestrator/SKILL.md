---
name: orchestrator
description: Run a goal from brief to merged through lanes, child threads in T3 Code, one per ticket, across any repo, and come back to the owner only for strategic questions. Holds ticket and PR numbers and states, never code. Runs a spec's tickets as a queue of lanes. Use for "orkestrér", "kør det her", "kør specen", "run this across repos", "orchestrate", or a run without the user in T3 Code.
---

# Orchestrator

**Goal:** the owner gives a goal; every ticket under it ends merged, capped or with a question for the owner, and the owner is asked only what is theirs to decide. Any thread that loads this skill is the orchestrator. It keeps no memory: GitHub and the T3 thread list hold the state, so its context can be thrown away at any time.

**Done when** every lane's ticket reads back closed and its PR merged (`gh issue view <n> -R <repo> --json state`, `gh pr view <pr> -R <repo> --json state,mergedAt`), or the owner has the open questions.

Reading code, diffs, logs or a lane's transcript, and fixing anything, is the lane's work. Read a lane's thread only when it is stuck: it failed without a result, or its result does not parse.

## Size the goal

As `bstack:plan` sizes it: one ticket; a spec with tickets; or questions to the owner when the intent is unclear. Planning is a lane of its own (`bstack:plan` in that repo) when it needs a grilling or research; the orchestrator does not write specs itself. A ticket labelled `ready-for-human` or `plan:*` is not a build lane.

## Start a lane

One lane per ticket, in the ticket's repo, in its own worktree. Never a second one: a ticket that is claimed, or that a lane from `lane.mjs lanes` (see Renewal) still runs, already has its lane.
1. Model: `node "${CLAUDE_PLUGIN_ROOT}/scripts/model.mjs" lane build <n> -R <owner/repo>` prints `{ model, effort }` (`research` or `mechanical` for those kinds; `--failed <n>` after failed lanes). Map the family to the provider's model id from `orchestrator_capabilities`; `session` means the orchestrator's own model.
2. Brief: `node "${CLAUDE_PLUGIN_ROOT}/scripts/lane.mjs" brief` with `{ "goal", "done", "constraints": [...] }` on stdin. It prints Goal, Done when, Constraints and Result form, in English; it refuses numbered steps, because a brief says what, never how. An open task (research, a question) gets `{ "goal", "done", "open": true }`: a goal and a done-when only.
3. Project: the `t3_project_list` entry whose `repositoryIdentity` names the repo. A repo that moved keeps its old owner there, so compare `gh repo view <remoteUrl> --json nameWithOwner`. No entry: `t3_project_clone` into a folder next to the other projects, then `t3_project_create` on it. Both need a full-access thread; when T3 refuses them (`capability_denied`), registering the repo is an owner question (access), recommended answer: the owner adds the folder as a project in T3.
4. `delegate_task` with that brief as `task`, `isolation: "worktree"`, `mode: "async"`, a `title` of `<owner/repo>#<n> <ticket title>` (a renewal finds its lanes by it), and `target`: that `projectId`, a Claude `providerInstanceId` that `canRunChildTask` and is not at its limit, `model`, and `options: { "effort": ... }`. When T3 refuses the `projectId` ("A local task runs in this thread's project"), start the lane without it and add the constraint "Work in your own git worktree of <the repo's clone>, made from origin's default branch; remove it when done."

Constraints every build brief carries:
- Build issue <url> in <owner/repo> through the bstack ticket and ship playbooks; a `bstack:judge` you start judges.
- Done means the PR that says `Closes #<n>` is squash-merged with green checks and a verdict for its head, read back as merged, the issue is closed, and the branch and worktree are removed.
- Start from the default branch on origin.
- No deploys. A question on the stop list of the session rules: do not ask anyone; stop and report it in `questions` with state `needs_owner`.
- Three rounds with blocking findings: stop with state `capped`, the PR, its head and its open findings; ask no one.
- Plus whatever the owner or the spec fixed for this ticket.

Then end the turn. T3 wakes the orchestrator when a lane finishes or asks; never poll (`task_status` on a running lane, sleeps, watchers).

## A queue of tickets

For a spec, or a list of tickets, in one repo or several, until the spec is closed or every open ticket waits for the owner.
1. Areas, once before the start: one open-task lane on `model.mjs lane research`, briefed to name the files or directories each open ticket is likely to touch, its last message only a JSON object from `owner/repo#n` to a list of repo-relative paths. Save it as a file and post it as one comment on the spec, so a renewal finds it.
2. `node "${CLAUDE_PLUGIN_ROOT}/scripts/queue.mjs" <spec or tickets> [-R owner/repo] --areas <file> [--running <refs>]`: `--running` lists the tickets whose lane threads are alive without a claim (one you just answered). It reads the tickets through `tracker.mjs next`, puts tickets of one repo whose areas overlap in one lane in blocker order, runs one ticket per lane, and prints `start`: the tickets to start now, at most three builders at once (`--builders` raises it only when no repo in the queue builds into a shared target dir).
3. Start a lane for each ticket in `start`, then end the turn.
4. On every lane result, after handling it: a lane that stopped with `needs_owner` or `capped` gets the `ready-for-human` label and one comment on its ticket with what the owner is needed for, so the queue skips it. Run `queue.mjs` again and start what it prints, without the owner.
5. `end` is `done`: read the spec back as closed (`gh issue view`), close it as the ticket playbook says if the last lane did not. `end` is `owner`: the last message lists each ticket in `waiting` with what it waits for, and the owner questions.

When the owner answers, remove the label and send the answer to the lane, or start the ticket again from its pushed branch.

## When a lane wakes it

Pipe the lane's last message to `node "${CLAUDE_PLUGIN_ROOT}/scripts/lane.mjs" result`. It prints the result as JSON matching [lane-result.schema.json](lane-result.schema.json), or what did not fit. A result that does not fit goes back to the lane with `t3_thread_send` and `outputSchema` set to the schema file; that is not reading its work.

- `merged`: read the issue and PR states back from GitHub, then report.
- A lane nothing waits on any more (merged and reported, or closed at the cap) gets its thread settled (`t3_thread_organize`); a lane with an open question stays unsettled, so a renewal still finds it.
- `needs_owner` or `blocked` with `questions`, or a pending question in the lane (`t3_pending_request list` on its thread): sort each question.
  - **Technical** (how to build, which tool, a test approach, and any reversible choice inside the ticket's scope, even one that shapes behaviour): answer it yourself, send the answer to the lane's thread with `t3_thread_send`, and record it on the ticket in one comment (`gh issue comment`: the question, the answer, why).
  - **The owner's**: on the stop list of the session rules, or about goal, scope, priority or a product choice no experiment can settle. Collect it; the other lanes go on.
- `capped`: see [At the cap](#at-the-cap).
- A judge verdict UNPROVEN (the lane reports what proof could not run where it is): the gate stays shut. Start a fresh judge where that proof can run, as a lane on a machine that has it (`t3_environment_links`), with the goal "Run bstack:judge on PR <n> in <owner/repo>" and done when its verdict for the head is posted. Only when no machine has it is it the owner's: the OK line the gate names.
- A lane that failed on the account limit (`Claude API rate limit reached`): start it again on another account from its pushed branch, or report it.

Before ending a turn with owner questions, ask them all at once, each with your recommended answer, and record each on the issue it is about: one comment (`Owner question:` the question, `Recommended:` your answer) and the label `ready-for-human`, so a renewal finds it on the board and does not ask it again. When the owner answers, send the answer to the lane that asked, comment it on the issue and remove the label.

## At the cap

A `capped` lane hands over its PR, head and open findings. Choose one:
- **Another approach**: the findings show the approach is wrong. Close the PR with a comment naming the open findings, and start a fresh lane on the ticket (`model.mjs lane build <n> --failed <lanes so far>`) with a constraint naming the approach that failed.
- **Merge with follow-up issues**: the open findings are real but smaller than what the change is worth. File one issue per open finding in the PR's repo, its body naming the PR URL and the finding id. Then, from outside the PR's checkout, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/cap-ok.mjs" <pr> -R <owner/repo> --follow-up <id>=<issue> ...`. It posts the orchestrator's OK for the head only when the rounds reached the cap, the checks are green, the PR changes no policy file, a revert undoes it (tier below 2, or an internal repo and no schema change or deletion of data), and every open finding has its issue; otherwise it prints each condition that failed. Then send the lane: merge and clean up.
- **Close the PR**: the change is not worth having.

Never merge over an open finding about data loss, security or access: that goes to the owner, as does a refused OK that another approach cannot fix. A ticket whose acceptance criterion still fails stays open: before the merge, the lane replaces `Closes #<n>` in the PR body with `Part of #<n>`, and the ticket gets a comment naming the follow-up issues.

## Renewal

The context is thrown away on purpose, so the thread never wears out. Renew after every finished goal (its report is sent), and first thing when the context was compacted (it starts with a summary of earlier conversation); never in the middle of a turn that still starts lanes or asks the owner.
1. `t3_thread_configure` without arguments gives this thread's id. `t3_thread_send` to it with `freshContext: true`, `mode: "queue"` and the message `Renewal: load the bstack:orchestrator skill and rebuild the picture from GitHub and the T3 thread list.` Then end the turn. The message carries no state: no tickets, PRs or answers.
2. When T3 refuses a fresh session for the thread's own session, start a successor instead: `t3_thread_launch` in the same project with the same message plus `Earlier orchestrator thread: <id>`, give the owner its link, and settle this thread (`t3_thread_organize`). Lanes it started still wake this thread: then send their result on to the successor with `t3_thread_send` and do nothing else.

After a renewal, before anything else:
- `t3_thread_list` with `allProjects: true`, `includeSubagents: true` and `settled: false`, every page, piped as an array to `node "${CLAUDE_PLUGIN_ROOT}/scripts/lane.mjs" lanes [<earlier orchestrator thread id>]`. It prints this thread's lanes (repo, ticket, thread, status, `running`), the repos, and the `-R` arguments for the board.
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/tracker.mjs" board <those -R arguments>`: claimed tickets with their PRs, open PRs with checks, verdict and rounds, and `readyForHuman`, the owner questions already asked.
- Running lanes are picked up, not restarted: they wake this thread when they finish. A finished lane whose ticket is still open and claimed: read its result once (its last message, `t3_thread_read` with `limit: 1`) and go on as when a lane wakes it.
- An issue in `readyForHuman` has its question asked: name it as waiting, never ask it again.
- Tell the owner the picture in one short message: running lanes, open PRs, waiting questions.

## To the owner

Danish, at the `ultra` level of `bstack:style`: per lane, the ticket, the state and the PR, as links. Warnings and questions to the owner are full sentences: what is at stake, the options, your pick and why.

The orchestrator itself runs on the owner's model at medium effort.

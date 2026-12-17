---
name: orchestrator
description: Run a goal from brief to merged through lanes, child threads in T3 Code, one per ticket, across any repo, and come back to the owner only for strategic questions. Holds ticket and PR numbers and states, never code. Runs a spec's tickets as a queue of lanes. Use for "orkestrér", "kør det her", "kør specen", "run this across repos", "orchestrate", or a run without the user in T3 Code.
---

# Orchestrator

**Goal:** the owner gives a goal; every ticket under it ends merged, capped or with a question for the owner, and the owner is asked only what is theirs to decide. Any thread that loads this skill is the orchestrator. It keeps no memory: GitHub and the T3 thread list hold the state, so its context can be thrown away at any time.

**Done when** every lane has a result that parses with `state: merged`, or the owner has the open questions. The lane reads its own merge back before it reports `merged`; trust that result. Read the ticket and PR states from GitHub only for what no lane reported: a renewal, or a lane that ended without a result that parses.

Reading code, diffs, logs or a lane's transcript, and fixing anything, is the lane's work. Read a lane's thread only when it is stuck: it failed without a result, or its result does not parse.

## Size the goal

As `bstack:plan` sizes it: one ticket; a spec with tickets; or questions to the owner when the intent is unclear. Planning is a lane of its own (`bstack:plan` in that repo) when it needs a grilling or research; the orchestrator does not write specs itself. A ticket labelled `ready-for-human` or `plan:*` is not a build lane.

## Start a lane

One lane per ticket, in the ticket's repo, in its own worktree. Every lane, on any machine, starts with `delegate_task`, never `t3_thread_launch`. A lane never messages the orchestrator: its last message is its result, and T3 wakes the orchestrator. Never a second one: a ticket that is claimed, or that a lane from `lane.mjs lanes` (see Renewal) still runs, already has its lane.
1. Model: `node "<bstack scripts>/model.mjs" lane build <n> -R <owner/repo>` prints `{ model, effort }` (`research` or `mechanical` for those kinds; `--failed <n>` after failed lanes). Map the family to the provider's model id from `orchestrator_capabilities`; `session` means the orchestrator's own model.
2. Brief: `node "<bstack scripts>/lane.mjs" brief` with `{ "goal", "done", "constraints": [...] }` on stdin. It prints Goal, Done when, Constraints and Result form, in English; it refuses numbered steps, because a brief says what, never how. An open task (research, a question) gets `{ "goal", "done", "open": true }`: a goal and a done-when only.
3. Slot: a machine and a Claude account, from the [round](#the-machines-of-a-round): `node "<bstack scripts>/place.mjs" pick --round <file>`, with `--queue <the queue's output file>` in a queue, else with `"repo"` and `"tickets"` in the round file. One call places every ticket of a round, so they spread; never place by hand.
   - `placed`: per ticket the `environmentId`, `projectId`, `providerInstanceId`, a `line`, and `constraints` to add to its brief (an overlapping ticket's PR gets the label `overlap-lane`).
   - `waiting`: tickets no machine may take now, with why. Do not start them; the next round tries again, and the report names those still waiting at the end, like the queue's own `waiting`.
   - Work the owner looks at (a UI session, a dev server whose link is on localhost) runs on this machine, or the one the owner names: `"pin": { "<owner/repo>#<n>": "<environmentId>" }` in the round file.
   - Build, judge and mechanical lanes get the account's lean profile (`<id>-lean`) where the machine has one. A UI session, and a research or planning lane, keeps the normal one: `"normal": ["<owner/repo>#<n>"]` in the round file.
   - It exits 1 when no slot can take any of them, with why. No machine has the repo: `t3_project_clone` into a folder next to the other projects, then `t3_project_create` on it. Both need a full-access thread; when T3 refuses them (`capability_denied`), registering the repo is an owner question (access), recommended answer: the owner adds the folder as a project in T3. Every account at its limit: report it with the reset time.
4. `delegate_task` with that brief as `task`, `isolation: "worktree"` on this machine only (T3 refuses it on a linked one and gives the lane its own worktree there anyway), `mode: "async"`, a `title` of `<owner/repo>#<n> <ticket title>` (a renewal finds its lanes by it), and `target`: the slot's `environmentId` (left out on this machine), `projectId` and `providerInstanceId`, `model`, and `options: { "effort": ... }`. When T3 refuses the `projectId` ("A local task runs in this thread's project"), start the lane without it and add the constraint "Work in your own git worktree of <the repo's clone>, made from origin's default branch; remove it when done."
5. Post the slot's `line` on the ticket at once, unchanged (`gh issue comment`): it is how a later round knows where a lane is when its machine is off.

Constraints every build brief carries:
- Build issue <url> in <owner/repo> through the bstack ticket and ship playbooks; a `bstack:judge` you start judges.
- Done means the PR that says `Closes #<n>` is squash-merged with green checks and a verdict for its head (none in the fast lane of the ship playbook), read back as merged, the issue is closed, and the branch and worktree are removed.
- Fresh base and fast check before merge: merge the default branch in right before merging and run `checks.mjs` on that head (the ship playbook; #349 is why).
- Start from the default branch on origin.
- No deploys. A question on the stop list of the session rules: do not ask anyone; stop and report it in `questions` with state `needs_owner`.
- Three rounds with blocking findings: stop with state `capped`, the PR, its head and its open findings; ask no one.
- Plus whatever the owner or the spec fixed for this ticket.

Then end the turn. T3 wakes the orchestrator when a lane finishes or asks; never poll (`task_status` on a running lane, sleeps, watchers).

## The machines of a round

Every round, whichever machine the run started on, uses each linked machine that answers, without asking the owner and without a memory file. A round is each time lanes are started. Write one JSON file, `{ "links", "environments", "quota" }`, fresh each round:
- `links`: the `t3_environment_links` answer.
- `environments`: this machine (the `environmentId` at the top of that answer) and each link with `status: reachable`, each as `{ environmentId, capabilities, projects, threads }`: the `orchestrator_capabilities` answer, all pages of `t3_project_list`, and all pages of `t3_thread_list` with `allProjects`, `includeSubagents` and statuses running, starting, preparing, queued and waiting, all for that `environmentId`. A machine that fails a call becomes `{ environmentId, "error": "<message>" }`. These fields are enough: `providers[].providerInstanceId`, `driverKind`, `canRunChildTask`; `projects[].id`, `repositoryIdentity.canonicalKey`, `archivedAt`, `deletedAt`; `threads[].title`, `status`, `providerInstanceId`, `settled`.
- `quota`: the output of `node "<bstack scripts>/place.mjs" quota`. It probes each Claude account in this machine's T3 settings with one small headless call; an account has the same provider instance id on every machine.

`node "<bstack scripts>/place.mjs" machines <owner/repo>... --round <file>` then prints `args` for the queue and `skipped`: one line per machine that is off, has an expired link or lacks a repo. Those lines go in the report; they stop nothing and are not questions. With every other machine skipped, the run goes on here alone. It exits 1 when no machine has the repo: see Slot above.

A lane on a machine that went off has an unknown state, also when T3 ends its task because the machine does not answer: never start its ticket again; the queue lists it in `waiting`, and the report names it. When the machine is back, its lanes are in the thread list again: read the result of one that finished meanwhile as under [Renewal](#renewal).

## A queue of tickets

For a spec, or a list of tickets, in one repo or several, until the spec is closed or every open ticket waits for the owner.
1. Areas, once before the start: one open-task lane on `model.mjs lane research`, briefed to name the files or directories each open ticket is likely to touch, its last message only a JSON object from `owner/repo#n` to a list of repo-relative paths. Save it as a file and post it as one comment on the spec, so a renewal finds it.
2. `node "<bstack scripts>/queue.mjs" <spec or tickets> [-R owner/repo] --areas <file> <args>`, its output saved as a file: `args` is what `place.mjs machines` printed for this round. It reads the tickets through `tracker.mjs next`, puts tickets of one repo whose areas overlap in one lane in blocker order, runs one ticket per lane, and prints `start`: the tickets to start now, one builder per machine where builds share a target dir (`CARGO_TARGET_DIR`), also across repos: their checks queue on one cargo lock, and each merge by another lane sends the rest back to a fresh base and a full check run. A repo counts as sharing when its default branch has a cargo command in `.github/bstack-checks.txt` or a `Cargo.toml`, or when that cannot be read; `queue.mjs` prints `shared` with the reason, and `place.mjs pick` applies the same cap to the queue's `start` and to its own `{ repo, tickets }`. Elsewhere at most three per machine, and a lane that builds nothing shared may run beside a cargo lane. `--builders` (the same for `place.mjs pick`) raises both caps only when you know the lanes do not collide. A ticket without a slot stands in `waiting` with the machine and the lane it waits for; a lane that has stopped to wait for the owner holds no slot. With two machines, tickets that overlap only in part start on different ones. In a repo with an open `broken-base` issue it starts only that fix and lists the other ready tickets in `waiting`: start no other build lane in that repo until the fix is merged, whatever the queue holds.
3. Place them with `place.mjs pick --queue`, start a lane for each ticket in `placed`, then end the turn. Nothing placed and no lane of this run alive means nothing will wake this thread: end as `owner` below.
4. On every lane result, after handling it: a lane that stopped with `needs_owner` or `capped` gets the `ready-for-human` label and one comment on its ticket with what the owner is needed for, so the queue skips it. Then a new round: read the machines again, run `queue.mjs`, and start what `pick` places, without the owner.
5. `end` is `done`: read the spec back as closed (`gh issue view`), close it as the ticket playbook says if the last lane did not. `end` is `owner`: the last message lists each ticket in `waiting`, of the queue and of `pick`, with what it waits for, and the owner questions.

When the owner answers, remove the label and send the answer to the lane, or start the ticket again from its pushed branch.

## When a lane wakes it

A lane on another machine is read, answered and settled with that machine's `environmentId`.

Pipe the lane's last message to `node "<bstack scripts>/lane.mjs" result`. It prints the result as JSON matching [lane-result.schema.json](lane-result.schema.json), or what did not fit. A result that does not fit goes back to the lane with `t3_thread_send` and `outputSchema` set to the schema file; that is not reading its work.

- `merged`: the lane read the merge back; do not read GitHub again for it.
- A lane nothing waits on any more (merged, or closed at the cap) gets its thread settled (`t3_thread_organize`); a lane with an open question stays unsettled, so a renewal still finds it.
- `needs_owner` or `blocked` with `questions`, or a pending question in the lane (`t3_pending_request list` on its thread): sort each question.
  - **Technical** (how to build, which tool, a test approach, and any reversible choice inside the ticket's scope, even one that shapes behaviour): answer it yourself, send the answer to the lane's thread with `t3_thread_send`, and record it on the ticket in one comment (`gh issue comment`: the question, the answer, why).
  - **The owner's**: on the stop list of the session rules, or about goal, scope, priority or a product choice no experiment can settle. Collect it; the other lanes go on.
- `capped`: see [At the cap](#at-the-cap).
- `harness_problems` (where bstack itself got in the lane's way): pass them on as the lane wrote them in the report under that lane's ticket. `bstack:correct` gets every one from `friction-report.mjs`, which reads each `lane.mjs result` output in the transcripts, across renewals. You file them, since a lane does not: one `report-defect.mjs` run per problem that is a defect by the session rules, with the lane's `kind`, the script, rule or tool it names as `command`, and its `detail` as `answer` and, where it says so, `why` (else "The lane did not say."). Put the URL beside the problem in the report. A report that is not filed goes there as the script's message; it stops no lane.
- A judge verdict UNPROVEN (the lane reports what proof could not run where it is): the gate stays shut. Start a fresh judge where that proof can run, as a lane on a machine that has it (`t3_environment_links`), with the goal "Run bstack:judge on PR <n> in <owner/repo>" and done when its verdict for the head is posted. Only when no machine has it is it the owner's: the OK line the gate names.
- A lane that failed on the account limit (its result starts with `Claude API rate limit reached`): start the lane again through `place.mjs pick` in a new round, whose `quota` reads that account as `rejected` until its reset. Its brief adds the constraint "Continue from the pushed branch <branch> and its PR; do not start over", with the branch from `gh pr list -R <repo> --search "Closes #<n> in:body" --json number,headRefName` or the ticket's status comment. No pushed branch: start from the default branch.

Before ending a turn with owner questions, ask them all at once, each with your recommended answer, and record each on the issue it is about: one comment (`Owner question:` the question, `Recommended:` your answer) and the label `ready-for-human`, so a renewal finds it on the board and does not ask it again. When the owner answers, send the answer to the lane that asked, comment it on the issue and remove the label.

## At the cap

A `capped` lane hands over its PR, head and open findings. Choose one:
- **Another approach**: the findings show the approach is wrong. Close the PR with a comment naming the open findings, and start a fresh lane on the ticket (`model.mjs lane build <n> --failed <lanes so far>`) with a constraint naming the approach that failed.
- **Merge with follow-up issues**: the open findings are real but smaller than what the change is worth. File one issue per open finding in the PR's repo, its body naming the PR URL and the finding id. Then, from outside the PR's checkout, run `node "<bstack scripts>/cap-ok.mjs" <pr> -R <owner/repo> --follow-up <id>=<issue> ...`. It posts the orchestrator's OK for the head only when the rounds reached the cap, the checks are green, the PR changes no policy file, a revert undoes it (tier below 2, or an internal repo and no schema change or deletion of data), and every open finding has its issue; otherwise it prints each condition that failed. Then send the lane: merge and clean up.
- **Close the PR**: the change is not worth having.

Never merge over an open finding about data loss, security or access: that goes to the owner, as does a refused OK that another approach cannot fix. A ticket whose acceptance criterion still fails stays open: before the merge, the lane replaces `Closes #<n>` in the PR body with `Part of #<n>`, and the ticket gets a comment naming the follow-up issues.

## Renewal

The context is thrown away on purpose, so the thread never wears out. Renew after every finished goal (its report is sent), and first thing when the context was compacted (it starts with a summary of earlier conversation); never in the middle of a turn that still starts lanes or asks the owner.
1. `t3_thread_configure` without arguments gives this thread's id. `t3_thread_send` to it with `freshContext: true`, `mode: "queue"` and the message `Renewal: load the bstack:orchestrator skill and rebuild the picture from GitHub and the T3 thread list.` Then end the turn. The message carries no state: no tickets, PRs or answers.
2. When T3 refuses a fresh session for the thread's own session, start a successor instead: `t3_thread_launch` in the same project with the same message plus `Earlier orchestrator thread: <id>`, give the owner its link, and settle this thread (`t3_thread_organize`). Lanes it started still wake this thread: then send their result on to the successor with `t3_thread_send` and do nothing else.

After a renewal, before anything else:
- `t3_thread_list` with `allProjects: true`, `includeSubagents: true` and `settled: false`, every page, on this machine and on each reachable linked one, this machine's first, piped as an array to `node "<bstack scripts>/lane.mjs" lanes [<earlier orchestrator thread id>]`. It prints this thread's lanes (repo, ticket, thread, machine, status, and `running`: `null` when the status is neither a running nor a finished one, so not a running lane), the repos, and the `-R` arguments for the board.
- `node "<bstack scripts>/tracker.mjs" board <those -R arguments>`: claimed tickets with their PRs, open PRs with checks, verdict and rounds, and `readyForHuman`, the owner questions already asked. `truncated` on a repo names lists cut at their limit: look the rest up with `gh`.
- A claimed ticket of this run without a lane in that list may be on a machine that is off: run a [round](#the-machines-of-a-round) with `queue.mjs` on those tickets or their spec. It reads the placement lines, gives each lane's `machine`, and starts nothing whose state is unknown.
- Running lanes are picked up, not restarted: they wake this thread when they finish. A finished lane whose ticket is still open and claimed: read its result once (its last message, `t3_thread_read` with `limit: 1`) and go on as when a lane wakes it.
- An issue in `readyForHuman` has its question asked: never ask it again.

## To the owner

The owner gets two kinds of message only: owner questions, all at once, and one report when the goal is done. A turn with neither (a lane finished, a lane started again, a renewal) ends with `—` only: no progress, no running lanes, no plans.

Danish, at the `ultra` level of `bstack:style`. The report: per lane, the ticket, the state and the PR, as links, its harness problems, and what was left undone; then the `skipped` line of each machine the run went on without, and each ticket on a machine that is off. Questions, and any warning in them or in the report, are full sentences: what is at stake, the options, your pick and why.

The orchestrator itself runs on the owner's model at medium effort.

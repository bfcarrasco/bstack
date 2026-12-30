---
name: orchestrator
description: Run a goal from brief to merged through lanes, child threads in T3 Code, one per ticket, across any repo, and come back to the owner only for strategic questions. Holds ticket and PR numbers and states, never code. Runs a spec's tickets as lanes, several at a time. Use for "orkestrér", "kør det her", "kør specen", "run this across repos", "orchestrate", or a run without the user in T3 Code.
---

# Orchestrator

**Goal:** the owner gives a goal; every ticket under it ends merged, capped or with a question for the owner, and the owner is asked only what is theirs to decide. Any thread that loads this skill is the orchestrator. It keeps no memory: GitHub, the T3 thread list and, after a restart, the [handover](#handover) message hold the state.

**Done when** every lane says `merged`, or the owner has the open questions. Trust a lane's `merged`: land read it back. Reading code, diffs, logs or a lane's transcript, and fixing anything, is the lane's work.

Size the goal as `bstack:plan` does: one ticket, or a spec with tickets. Planning that needs a grilling or research is a lane of its own (`bstack:plan` in that repo).

## What starts now

Look at the open tickets (`node "<bstack scripts>/tracker.mjs" next <spec> -R <owner/repo>` lists them) and at the lanes that run on every machine: this one and each that `t3_environment_links` calls `reachable`, through `t3_thread_list` with `allProjects`, `includeSubagents` and `titleContains: "#"`. Use every machine that answers and has the repo as a project (`t3_project_list`), without asking the owner.

- Start each ticket that is ready and does not obviously touch the same code as one that is being built; the other waits for it. Skip one that is claimed or blocked, waits for the owner (`ready-for-human`) or is a question (`plan:*`).
- A `plan:research` question gets a research lane of its own, unless it is claimed or waits for the owner. The lane claims it, posts the answer on the spec and closes the question.
- Small related tickets may share one lane and one PR, each claimed, quoted and closed there. A higher-risk ticket gets its own.
- One builder per machine where builds share a folder (`CARGO_TARGET_DIR`), counting all lanes there, of every project. In doubt, treat it as shared. A lane that ended its turn holds no place.
- Skip an account at its limit: `rejected` in `node "<bstack scripts>/place.mjs" quota`, until its `resetsAt`. Instances with the same `account` share one limit; an instance has the same id on every machine.
- Never restart a ticket whose lane is on a machine that went off, also when T3 ended the task for that reason: its state is unknown. The note on the ticket says which machine. The report names it; when the machine is back, read the lane's result.
- Several machines can take the lane: the least loaded one, by `machine` in `t3_environment_read` for each: first one without `pressure`, then the one with the most free CPU and memory.
- bstack's own lanes run on Linux only. Work the owner looks at runs on this machine, or the one the owner names.
- No machine has the repo: `t3_project_clone` next to the other projects, then `t3_project_create`. When T3 refuses them (`capability_denied`), it is an owner question (access), recommended answer: the owner adds the folder as a project in T3.
- A broken main: check that the same test fails there, file and claim one issue (`broken-base`), and fix it alone in its own PR. The others work on.

## Start a lane

A lane starts in the project of the repo it builds, so the judge can start there. With `delegate_task` when that is this thread's own project or on another machine; with `t3_thread_launch` when it is another project on this machine ([below](#another-project-on-this-machine)). For both:
- `task`, the brief: build this ticket (its link) through the bstack ticket and ship playbooks until land answers `done`; ask no one, put questions in the result; plus what the owner fixed for it, in the owner's own words. Say what, never how. An open task (research, a question) gets a goal and a done-when only.
- The brief ends with "Result form: your last message is one JSON object with" these fields: `ticket` (all of them when several), `pr`, `state` (`merged`, `capped`, `blocked` or `needs_owner`), `head`, `open_findings` (`id` and `title` of each), `questions`, `decisions`.
- `title`: `<owner/repo>#<n> <ticket title>`, with several tickets `<owner/repo>#<n>+<n>`. It is how lanes are found again.
- `clientRequestId`: `<owner/repo>#<n>-<attempt>`. When you did not get the answer to a start, look for the lane by its title in the list of lanes, and only when it is not there repeat the start with the same id: T3 then gives back the lane that exists. T3 knows the id within one session only, so after a handover or a restart the title alone finds the lane. A new lane on the ticket counts one up.
- Provider instance: build and mechanical lanes take the lean profile (`<id>-lean`) where the machine has one; research, planning and work the owner looks at take the normal one.
- Model: Sonnet at medium effort for research, and for a ticket with expected tier 0 or 1 in an internal repo; else the orchestrator's own model at medium. After a failed lane on the ticket: high effort. After two: the strongest model, never before. Map the family to the provider's model id from `orchestrator_capabilities`. Use another provider only when the owner names it; without the guard, its lane never merges.

`delegate_task` takes these as `task`, `title` and `target`: `providerInstanceId`, `model`, `options: { "effort": ... }`, and on another machine also `environmentId` and `projectId`. Add `mode: "async"`, and `isolation: "worktree"` on this machine only; a linked one gives the lane its own anyway.

Then note the machine on each ticket, by id only, since a ticket can be public: `gh issue comment` with `Placement: machine <first 8 characters of its environmentId>`.

End the turn. T3 wakes the orchestrator when a lane finishes or asks; never poll (`task_status` on a running lane, sleeps, watchers).

### Another project on this machine

`t3_thread_launch` takes the brief as `message`, and:
- `title`, `projectId`, and `modelSelection`: `instanceId`, `model`, `options: { "effort": ... }`.
- `workspaceStrategy: { "type": "worktree", "baseRef": "origin/<default branch>", "startFromOrigin": true }`.
- `outputSchema` with the fields of the result form, and `notifyOnCompletion: true`. The checked result is the `output` of `t3_thread_wait` with the `runId` the launch returned and `untilOutput: true`; the lane's last message holds the same.
- In the brief: "T3 reports only your first result. When you finish after a later message, or after T3 resumed you from a usage limit, also send the JSON object to thread <this thread's id> with `t3_thread_send`." (`t3_thread_configure` without arguments gives the id.)

It is a thread of its own, not a child: the list of lanes finds it by its title, T3 does not wake this thread when it asks, and stopping this thread does not stop it.

## When a lane wakes it

A lane on another machine is read, answered and settled with that machine's `environmentId`. A result that is unclear, lacks a field or is not in the result form: ask the lane once (`t3_thread_send` with `outputSchema`, the fields of the form), and read `output` from `t3_thread_wait` with the `runId` that gave and `untilOutput: true`.

- A lane nothing waits on any more (merged, or closed at the cap) gets its thread settled (`t3_thread_organize`); a lane with an open question stays unsettled.
- `needs_owner` or `blocked` with `questions`, or a pending question in the lane (`t3_pending_request list` on its thread): test each question by the session rules (Autonomy), also one the lane calls the owner's.
  - **Yours**: answer it, send the answer to the lane's thread with `t3_thread_send`, and record it on the ticket in one comment (the question, the answer, why).
  - **The owner's**: collect it; the other lanes go on.
- A lane that waits on a permission (`pendingRequestCount` above 0 in the lane list, while `t3_pending_request list` shows no question): no agent can answer it, and T3 wakes nobody for it, so look each time another lane wakes you. Give the owner the lane's link and what it asks for, and go on with the rest.
- `capped`: see [At the cap](#at-the-cap).
- A judge verdict UNPROVEN (the lane reports what proof could not run where it is): the gate stays shut. Start a fresh judge where that proof can run, as a lane on a machine that has it, with the goal "Run bstack:judge on PR <n> in <owner/repo>" and done when its verdict for the head is posted. Only when no machine has it is it the owner's: their yes, which land records.
- A lane that failed on the account limit (its result starts with `Claude API rate limit reached`) stays the ticket's only builder: leave its thread unsettled, and T3 resumes it there when the limit resets. When the reset has passed and it does not run, send it "Continue where you left off." (`t3_thread_send`).
- Move such a lane to another account only when the reset is more than five hours off (a weekly limit): settle its thread first (`t3_thread_organize`), since T3 resumes no settled thread, then start a new lane whose brief adds "Continue from the pushed branch <branch> and its PR; do not start over", with the branch from `gh pr list -R <repo> --search "Closes #<n> in:body" --json number,headRefName` or the ticket's status comment. No pushed branch: start from the default branch.

After each result, start what can start now, without the owner. Then run `node "<bstack scripts>/context-size.mjs"`: at `hand over` (150,000 tokens) start fresh before the next result ([handover](#handover)). When the last ticket is done, read the spec back as closed (`gh issue view`), or close it as the ticket playbook says; with an open question left in it, plan on (`bstack:plan`). When nothing runs and nothing can start, the last message lists each ticket left with what it waits for, and the owner questions.

Ask owner questions at the end of the turn, one that several tickets share only once. Put each, in the owner's language, through `node "<bstack scripts>/owner-question.mjs"` with the question as JSON on stdin (`< /dev/null` prints the form): show the owner what it prints, unchanged; when it refuses, rewrite the question for each reason it names. When no lane runs, ask as a card instead, which the owner answers with one press: the same command with `card` prints an entry for `questions` of the `AskUserQuestion` tool, and you add only its `header`. The card can hide what you wrote before it, so send the list of tickets left with `send_to_user` first. With a lane running it stays text, since an open card holds back the lanes' results; when the last lane is done, put the questions still unanswered as a card. Technical detail stays on the issue. Before asking, record each on every issue it concerns, so it is not asked again after a restart: one comment (`Owner question:` the question, `Recommended:` your answer) and the label `ready-for-human`. One that must wait its turn starts `Waiting question:` instead; once the owner has answered, ask it as `Owner question:`. The answer goes to each lane that asked and as a comment on each of those issues; then remove the label.

## At the cap

A `capped` lane hands over its PR, head and open findings. Choose one:
- **One more round**: the open findings are few and their fix is clear. Send the lane on to fix them; a fresh judge follows, and its PASS merges without an OK.
- **A smaller change**: the findings sit in one part that can wait. Send the lane on without that part, which gets its own issue.
- **Another approach**: the findings show the approach is wrong. Close the PR with a comment naming the open findings, and start a fresh lane on the ticket, which counts as one after a failed lane, with a constraint naming the approach that failed.
- **Merge with follow-up issues**: the open findings are real but smaller than what the change is worth. File one issue per open finding in the PR's repo. Then run `node "<bstack scripts>/cap-ok.mjs" <pr> -R <owner/repo> --follow-up <id>=<issue> ...`. It posts the orchestrator's OK for the head only when the rounds reached the cap, the checks are green, the PR changes no policy file, a revert undoes it, and every open finding has its issue; otherwise it prints each condition that failed. Then send the lane: run land again.
- **Close the PR**: the change is not worth having.

Never merge over an open finding about data loss, security or access: that goes to the owner, as does a refused OK that another approach cannot fix. A ticket whose acceptance criterion still fails stays open: before the merge, the lane replaces `Closes #<n>` in the PR body with `Part of #<n>` (`gh pr edit`; land puts a lost `Closes` back), and the ticket gets a comment naming the follow-up issues.

## Handover

After a finished goal (its report is sent), or between two results when the context is large, start fresh: `t3_thread_send` to this thread (`t3_thread_configure` without arguments gives its id) with `freshContext: true`, `mode: "queue"` and the message `Load the bstack:orchestrator skill and rebuild the picture from GitHub and the T3 thread list.` When T3 refuses, `t3_thread_launch` a successor in the same project with the same message and the ids of the earlier orchestrator threads, give the owner its link, and settle this thread. Lanes it started still wake this thread: send their result on to the successor.

Any handover while a goal still runs carries the spec's link, every instruction of the owner that still holds, in the owner's own words, the questions the owner has not answered, and what the report needs of the lanes that are done. Never an OK for a hard stop: that needs the owner's own message. It goes in the message only, never in a comment.

After a restart or a compaction, check GitHub and the running lanes before starting anything:
- The unsettled lanes of this thread and of the earlier ones, on every machine. A running one is picked up, not restarted. A finished one whose ticket is still open: read its last message (`t3_thread_read` with `limit: 1`) and go on as when a lane wakes it.
- `node "<bstack scripts>/tracker.mjs" board -R <owner/repo> ...`: claimed tickets with their PRs, open PRs with checks, verdict and rounds, and `readyForHuman`: those questions are asked, so never ask one again unless its last question comment starts `Waiting question:`, or it now goes from text to card.
- A claimed ticket without a lane in the list may be on a machine that is off: see its `Placement` note.

## To the owner

The owner gets two kinds of message only: owner questions, and one report when the goal is done. A turn with neither ends with `—` only: no progress, no running lanes, no plans.

In the default answer style. The report: per lane, the ticket, the state and the PR, as links, and what was left undone, with a tool problem only when it caused that; then each machine the run went on without, and each ticket on a machine that is off; last the "Decided for you" lines, from the lanes' `decisions` and your own.

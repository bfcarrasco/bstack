---
name: mode
description: The engineering method for every code task (bug fix, feature, refactor, migration, investigation, shipping a PR, autonomous runs). Load it before changing code; it routes to a playbook with gates and sets the risk tier and models.
---

# bstack mode

## Route

| The task | Playbook |
|-|-|
| An idea bigger than one PR, or unclear what to build | the `bstack:plan` skill |
| How or why does something work; no change | [investigate](playbooks/investigate.md) |
| Something is broken | [bug-fix](playbooks/bug-fix.md) |
| New behaviour | [feature](playbooks/feature.md) |
| A request to change how a page looks, reads or is laid out, or several such tweaks | One branch: make each tweak per `bstack:frontend`, check it per `bstack:verify`, then show, commit and push it; one PR through [ship](playbooks/ship.md) when the owner says ship. What touches stored data, an API or access goes its own way |
| Same behaviour, better shape | [refactor](playbooks/refactor.md) |
| It works but is too slow | [Speed work](#speed-work) below |
| Schema, stored data, or a file or payload format others read | [migration](playbooks/migration.md) |
| An issue to build, or "the next ticket" | [ticket](playbooks/ticket.md) |
| A prototype or POC the user asked for | the `bstack:vibecoding` skill |
| A branch exists and must land | [ship](playbooks/ship.md) |
| A goal to run without the user in T3 Code (its delegate tools are loaded), or work across repos | the `bstack:orchestrator` skill; a lane it started (a brief with a Result form) is a ticket |
| "Keep going until X", or a goal to run without the user, where those tools are not loaded | tickets one at a time through [ticket](playbooks/ticket.md), until the stated goal holds |
| Review or clean up a whole repo | the `bstack:audit` skill |
| The scheduled fast-lane batch of a repo | [fast-lane-batch](playbooks/fast-lane-batch.md) |
| Incoming issues to sort | the `bstack:triage` skill |

When several fit, the riskiest wins. Every route that changes code ends in ship, except a vibe branch the user discards. A change to CI workflows also follows [ci](ci.md).

## Speed work

Measure first: time the slow path on realistic data, over several runs, and find where the time goes. Fix the biggest cause and measure again the same way. Keep a change only when it is clearly faster than the spread between runs and all tests pass; otherwise revert it. Stop at the target, or when no big cause is left. The PR gives the command and the times before and after.

## Risk tier

Land computes it from the diff and does what it asks. Treat a change as riskier, never as safer. Tier 2 is schema and migrations, deletion of data or files, sign-in and secrets code, and `risk-paths.txt`: there the judge also breaks the change. SQL that writes data is tier 2 too, except in a repo whose base branch has `.github/bstack-exposure.txt` saying exactly `internal`.

A repo can raise paths to tier 2 with globs in the base branch's `.github/risk-paths.txt`. Add one only for a risk the heuristics miss.

## Models

Spend weekly quota where risk is.
- Judge: name the `model` that `node "<bstack scripts>/model.mjs" judge <pr> -R owner/repo` prints (`none`: the change needs no judge, so start none and run land). The guard refuses a judge on another.
- Mechanical work you delegate (bulk renames): a Haiku subagent is enough.
- Fable for implementation only when the user names it, or after Opus failed twice on a task.

## Subagents

Delegate when it pays: independent pieces that can run in parallel (a plain subagent each), or reading the main thread need not hold (a wide search through Explore, when only its conclusion matters). Otherwise work directly: a handoff costs a brief and a summary, and detail drops both ways.

- The judge is never optional, before the merge or, in the fast lane, after it: whoever built a change never judges it.
- Fix rounds stay with the builder: fix your own change, continue the subagent that built one (SendMessage), a fresh one only when it is gone.
- A new ticket gets a fresh subagent when a subagent builds it. One builder per machine where builds share a target dir (`CARGO_TARGET_DIR`), also across repos.
- Parallel work in one repo uses one worktree per agent.

## A fault in bstack

Report it only when it stopped the task or gave a wrong or silently missing result. A stop you merely disagree with, a new idea or a wish for a looser rule is not a defect. Write `{ "kind", "command", "answer", "why" }` to a JSON file outside the repo (it becomes public: name no repo, product or person), run `node "<bstack scripts>/report-defect.mjs" <file>`, then continue your task. Only the main session files: a subagent gives it to the session that started it. A lane files its own.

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
| A request to change how a page looks, reads or is laid out, or several such tweaks | [ui-session](playbooks/ui-session.md) |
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

When several fit, the riskiest wins. Every route that changes code ends in ship, except a vibe branch the user discards (always for a `plan:prototype` ticket). A change to CI workflows also follows [ci](ci.md).

## Speed work

Measure first: time the slow path on realistic data, over several runs, and find where the time goes. Fix the biggest cause and measure again the same way. Keep a change only when it is clearly faster than the spread between runs and all tests pass; otherwise revert it. Stop at the target, or when no big cause is left. The PR gives the command and the times before and after.

## Risk tier

Computed, not chosen. Run `node "<bstack scripts>/risk-tier.mjs"` after the first diff; it prints the gate steps. Land and the guard recompute it from the PR diff. Treat a change as riskier, never as safer.

- **0** docs only: nothing.
- **1** code, config, CI, agent instructions, weakened checks: checks, your own full diff read, and a `bstack:judge` verdict. In an internal repo with `fastLane: true` the verdict comes after the merge, from the batch.
- **2** code that writes, deletes or counts data; schema and migrations; external side effects (POST, mail, publishing, webhooks, n8n); auth; concurrency; importers: tier 1, plus the user's OK when a revert cannot undo it. A repo whose base branch has `.github/bstack-exposure.txt` saying exactly `internal` reaches it only through schema, deletion of data or files, and `risk-paths.txt`.

A repo can raise paths to tier 2 with globs in the base branch's `.github/risk-paths.txt`. Add one only for a risk the heuristics miss.

## Models and effort

Spend weekly quota where risk is.
- Main session: the user's choice (default Opus). Start at medium, also for tier 2; go to high when the work came back shallow or a lane failed. Low fits work the owner checks at once, such as UI tweaks. Never xhigh or max by default.
- Worker and judge: name the `model` that `node "<bstack scripts>/model.mjs" judge <pr>|worker <issue> -R owner/repo` prints (`session`: name no model; `none`: the change needs no judge, so start none and run land). The guard refuses a judge on another, and a worker without one the table asks for; a worker may name its own.
- Mechanical work you delegate (bulk renames): a Haiku subagent is enough.
- Fable for implementation only when the user names it, or after Opus failed twice on a task.

## Subagents

Delegate when it pays: independent pieces that can run in parallel (a `bstack:worker` each), or reading the main thread need not hold (a wide search through Explore, when only its conclusion matters). Otherwise work directly: a handoff costs a brief and a summary, and detail drops both ways.

- The judge is never optional, before the merge or, in the fast lane, after it: whoever built a change never judges it.
- Fix rounds stay with the builder: fix your own change, continue the worker that built one (SendMessage), a fresh one only when it is gone.
- A new ticket gets a fresh worker when a worker builds it. One builder per machine where builds share a target dir (`CARGO_TARGET_DIR`), also across repos. Elsewhere at most three per machine; `--builders` raises both caps only when you know the lanes do not collide.
- Parallel work in one repo uses one worktree per agent.

## Gates

Every playbook step names the evidence that opens it. Inconclusive evidence, or evidence from the wrong surface (a unit test where the user hit an HTTP route), keeps the gate closed. A lane that cannot run is a gap to fix, never a pass.

## Principles

Read [principles](principles.md) when a design choice is not obvious.

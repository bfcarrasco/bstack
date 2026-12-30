---
name: plan
description: Plan work before building it, with GitHub issues as the memory between sessions and machines. Sizes the work, grills the user where intent is unclear, and writes a spec with ticket sub-issues. Use for "planlæg", "lav issues", "spec", "roadmap", or any idea bigger than one PR.
---

# Plan

**Goal:** every build session starts from a ticket that says what done looks like, and every decision made on the way is written once, in the issue that made it.

## Size it first

- **Clear, one PR**: no plan. Go to `bstack:mode`. One ticket only if the user wants it tracked.
- **Clear goal, several PRs**: grill until nothing is assumed, then a spec with tickets ([tickets](tickets.md)).
- **Destination known, way foggy** (questions one session cannot settle): open the spec issue early with its open questions, and record each answer there. Tickets follow as the answers allow.

State the size and reason in one line. In doubt, the smaller plan; move up when fog shows.

## Grill

Interview in rounds:
- A round opens with your assumptions, a short list the user can correct, your own decisions among them.
- Then at most three questions, numbered: those the session rules (Autonomy) send to the owner and whose prerequisites are settled. The rest wait for a later round. Put each, in the user's language, through `node "<bstack scripts>/owner-question.mjs"` with the question as JSON on stdin (`< /dev/null` prints the form), and show what it prints, unchanged; when it refuses, rewrite the question for each reason it names. With the `AskUserQuestion` tool, ask the round as one card instead: the same command with `card` prints each entry for its `questions`, and you add only the `header`. The card can hide what you wrote before it, so in T3 Code send the assumptions with `send_to_user` first.
- Facts are yours to find (code, tracker, docs, a read-only subagent).
- Test the picture with concrete scenarios and edge cases, and check what the user says against the code. Name contradictions.
- Done when nothing is silently assumed and no question is open. Then write it down.

## Shared language

`GLOSSARY.md` and `docs/adr/` at the repo root, created when the first term or decision settles, never upfront.
- Glossary: terms specific to this project, each written for a reader who meets the term mid-task: what the thing is (not how it is built), with the words to avoid. One word per concept, used the same in issues, code and tests.
- ADR (`docs/adr/NNNN-slug.md`, a paragraph is enough): only for a decision that is hard to reverse, surprising without context, and the result of a real trade-off.
- Say so when a plan contradicts an ADR.

## The tracker

GitHub issues in the repo where the work lands, through `gh` (2.94 or newer for sub-issues and blocking).
- Before the first issue write in a repo: `node "<bstack scripts>/tracker.mjs" labels` (only creates missing labels).
- What can start now: `node "<bstack scripts>/tracker.mjs" next [<parent>]` lists, in order, open tickets with no open blocker or assignee. Trust it over your eye.
- Children are sub-issues (`gh issue create --parent`), order is blocking (`gh issue edit --add-blocked-by`), wired in a second pass with real numbers: a guessed `#n` links an unrelated issue.
- To the user, name issues by title with the link inside, not bare numbers.
- Claim by assigning yourself before any work: a session is on it now. The ticket playbook says how to stop.
- The issue holds the question or contract; the answer goes in a comment, then close it. Link prototypes and long research.
- Issues are readable by everyone with repo access: no secrets, personal or customer data.

## Labels

- `plan:spec`: a spec. `plan:research`: a sub-issue that is a question, not a build.
- `ready-for-agent`: a build ticket an agent can do alone. `ready-for-human`: needs a person (judgement, access, manual testing), and the ticket says why.
- `bug`, `enhancement`, `needs-triage`, `wontfix`: intake, see `bstack:triage`.

## After the plan

When the user asked for the result, go on to building: `bstack:mode` on each ticket, one PR each. When they asked for a plan, or this session is itself a lane, stop at the tickets.

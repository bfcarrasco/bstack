# Spec and tickets

The spec is where multi-PR work is going. The tickets are the steps, each one PR. Both are temporary issues: once the code is merged, the code, the tests and the glossary are the truth, and the spec is closed.

## Spec

One issue labelled `plan:spec`, written from what was settled (in a grilling session or a map), not from a new interview. Terms from `GLOSSARY.md`; respect the ADRs in the area.

```markdown
## Problem
What the user faces, in their terms.

## Solution
What changes for them.

## Behaviour
Numbered: who does what, and what they get. Cover the edge cases that came up.

## Decisions
Data shape, interfaces and contracts (payloads or files others read), and why. No file paths or line numbers: they go stale.

## How it is proven
The boundary the tests drive (HTTP route, CLI, page), the hostile inputs, prior tests to copy.

## Out of scope
What this work deliberately leaves alone.

## Sources
Links to the request issue, the map and the decision tickets, if any.
```

Before writing tickets, check the proving boundary with the user.

## Tickets

Sub-issues of the spec, each one PR leaving main working:
- **One whole outcome** a builder can finish and check alone, through every layer it needs (data, logic, route, page, test). Not "all the models", then "all the routes".
- **Split where parts can land and be judged on their own**, never at a line count. A migration is its own ticket.
- **Prefactor first**: when a change is hard to make, the first ticket makes it easy, without changing behaviour.
- **A wide mechanical change** (a rename across many callers) is expand, migrate in batches, contract: add the new form beside the old, move callers over one ticket per batch, then delete the old form in a ticket blocked by every batch.

```markdown
## What to build
The behaviour this ticket makes work, from the user's side.
For a change to something existing: its current behaviour first, and the line "What is not mentioned stays as it is."
The sketch, screenshot or drawing itself where one exists, not a description of it.
With several sources: links to all, and the line "Report where the sources disagree."

## Acceptance criteria
- [ ] Each criterion checkable on its own, on the real surface; a target number or a failing test where one exists

Expected tier: 0|1|2 (2: schema, deletions, risk-paths; external repos also writes, auth, external calls)
Proof surface: (commands the proof needs, if any)

## Out of scope
- What a builder might be tempted to add
```

Name the types, areas and contracts it touches, not paths. Write the acceptance criteria as the test of done: the judge judges against them.

## Publish

1. Show the breakdown as a numbered list (title, blocked by, what it delivers) and ask once whether granularity and order are right, with your recommendation.
2. Run `tracker.mjs labels`. Create tickets in dependency order as sub-issues (`--parent <spec>`), then wire `--blocked-by` with the real numbers.
3. Label each `ready-for-agent`, or `ready-for-human` with the reason.
4. Leave the spec open. The ticket playbook closes it when its last ticket is merged; when a person does the last ticket, whoever records that closes the spec. The request issue it came from closes with it, as completed, with a link to the spec.

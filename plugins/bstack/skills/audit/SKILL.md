---
name: audit
description: Review and clean up a whole repository. Finds real bugs, data and security risks, broken contracts, missing checks and slop, proves each finding, and lands the fixes as small gated PRs. Use for "review this repo", "find fejl", "ryd op", "gennemgå repoet", or before building on code you did not write.
---

# Audit

**Goal:** the repo ends up correct and smaller, reached through small PRs that each prove one thing. The report is a means, not the product.

Run one audit per repo, in its own session and worktree.

## 1. Map (read-only)

- What the app is for, how it runs, where its data lives and who else reads or writes it. Read the consumer side's code or flow definitions where you can reach them.
- **Baseline**: run what exists (tests, linters, typecheck, the app per `bstack:verify`) and record what passes, fails and cannot run.
- If a skill or template defines this project's standards, deviations from it are findings, not decisions.

## 2. Find

Look in order of damage: wrong data, security at the boundary, failure handling, contracts others read, risky paths without checks, slop.

A large repo: parallel read-only Explore subagents, one per area, each returning findings with `file:line`.

## 3. Prove

A finding counts only with evidence: a failing test, a request against the running app, a command's output, or for slop, proof of non-use (search, import graph, coverage). Anything without evidence is listed as a hypothesis or dropped. Never run a path with real side effects to prove a point (see `bstack:verify`).

Rank by severity (data loss or security, then wrong results, then maintenance cost) and by confidence.

## 4. Present once

One message: the findings ranked, each with its evidence, its risk tier, and the PR it belongs to.

## 5. Fix

1. Add the checks that already pass to the repo's gate, per [CI](../mode/ci.md).
2. Fix by severity, one PR per finding or per class of identical findings, each through its playbook: bug-fix for bugs (the evidence from step 3 becomes the failing test), refactor for slop, migration for stored data or contracts. Independent PRs can run in parallel worktrees.

Final report: merged PRs, findings left open with the reason for each, and what goes live at the next deploy.

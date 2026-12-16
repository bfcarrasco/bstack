---
name: correct
description: Turn repeated mistakes into checks and drop checks that catch nothing. Run weekly, or after a revert, a follow-up fix, a judge FAIL or a review comment seen before.
---

# Correct

**Goal:** the same mistake cannot land twice; a gate catching nothing goes.

## Sources (last 7 days by default)

- `node "<bstack scripts>/friction-report.mjs" --since <date> --repo <dir>...`: stops per role, FAIL causes, findings that changed something, escaped defects, catches per gate, and the harness problems lanes reported (a script failed, a rule in the way, a tool failed silently), grouped by kind. Then `--merge <issue>` for both machines; if it warns of two plugin versions, compare no numbers.
- `merge-quality.mjs --days 7 <repo dirs>` beside it: reverts, and fixes naming an earlier PR, then per lane (`fast lane`, `normal lane`, `overlap lane`) the PRs, the follow-up share and the median minutes from opened to merged. A line `lanes: labels not readable` means no lane numbers: do not read the fast lane as empty.
- `risk-rules.mjs --days 60 <repo dirs>` before proposing a change to a tier 2 rule of the risk tier: per rule, the PRs it raised (and raised alone) and how many had a blocking judge result or a follow-up, against PRs no rule raised. Read-only; fetch the clones first.
- FAIL, NOTES and confirmed findings in judge comments; review threads on merged PRs.
- `gh run list --branch main --status failure`.

## Add

A class of mistake seen twice gets a check at the highest level that holds: architecture, a type, a lint rule, a test, docs last. Show it failing on the old mistake (old commit or its diff) and passing on main in each repo it covers; quote both in the PR.

## Remove

A gate, check or rule text block with no unique catch over at least 50 merged PRs gets an issue proposing removal, with the numbers; once a text test set exists, only if removing it changes no result there. The table counts all catches, not unique ones. Never a silent deletion.

## Lanes

Read the `fast lane` and `normal lane` shares of `merge-quality.mjs` each run.
- Fast lane at least 20 PRs and more than 5 points above the normal lane: open an issue proposing what to take out of the lane (which kinds of changed lines it should stop recognising as presentation), with the PRs and follow-ups that show it. Change nothing in the lane yourself.
- Fewer than 20 fast-lane PRs, or within 5 points: change nothing, and say the numbers.
- `overlap lane` at least 20 PRs: say whether its share is above the other PRs' share; when it is not, the limit of one extra lane per machine can go, and say so in the issue or the report.

## Output

- One PR per check, in its repo; a rule for several repos goes to the shared layer, then rolls out by PR. The error names the fix.
- **Merge:** once the Add proof holds. Adding or removing bstack's own rules needs the user's OK: it changes every session.
- "Nothing to add or remove" is valid; no quota. Say what was looked at.

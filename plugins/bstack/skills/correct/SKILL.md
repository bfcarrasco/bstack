---
name: correct
description: Turn repeated mistakes into checks and drop checks that catch nothing. Run weekly, or after a revert, a follow-up fix, a reviewer FAIL, a confirmed interrogate finding or a review comment seen before.
---

# Correct

**Goal:** the same mistake cannot land twice; a gate catching nothing goes.

## Sources (last 7 days by default)

- `node "${CLAUDE_PLUGIN_ROOT}/scripts/friction-report.mjs" --since <date> --repo <dir>...`: stops per role, FAIL causes, findings that changed something, escaped defects, catches per gate. Then `--merge <issue>` for both machines; if it warns of two plugin versions, compare no numbers.
- `merge-quality.mjs --days 7 <repo dirs>` beside it: reverts, and fixes naming an earlier PR.
- FAIL, NOTES and confirmed findings in judge comments; review threads on merged PRs.
- `gh run list --branch main --status failure`.

## Add

A class of mistake seen twice gets a check at the highest level that holds: architecture, a type, a lint rule, a test, docs last. Show it failing on the old mistake (old commit or its diff) and passing on main in each repo it covers; quote both in the PR.

## Remove

A gate, check or rule text block with no unique catch over at least 50 merged PRs gets an issue proposing removal, with the numbers; once a text test set exists, only if removing it changes no result there. Never a silent deletion.

## Output

- One PR per check, in its repo; a rule for several repos goes to the shared layer, then rolls out by PR. The error names the fix.
- **Merge:** when green on main in every affected repo and seen failing on the old mistake. Adding or removing bstack's own rules needs the user's OK: it changes every session.
- "Nothing to add or remove" is valid; no quota. Say what was looked at.

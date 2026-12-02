---
name: interrogate
description: Adversarial review for tier 2 changes (data writes, schema, migrations, side effects, auth, concurrency, importers): the bstack:judge agent tries to break the diff; findings count only when reproduced. Also when the user asks to stress-test a change.
---

# Interrogate

**When:** tier 2, or the user asks to stress-test, "angrib" or "find huller i" a change.

1. **Spawn `bstack:judge`** with only `PR <n> in owner/repo`; the guard picks its model. The older `bstack:adversary` still counts.
2. **Blocking findings** go back to the builder through the bug-fix playbook, each reproduction as the failing test, all in one push. The new head gets a fresh judge.
3. **Notes** worth keeping become `needs-triage` issues, ranked by real-use frequency.
4. **Rounds** until clean only for `risk-paths.txt` paths and policy files (which also need the user's OK line). After 3 heads with blocking findings, report fixed, open and a recommendation; only the user's OK line for the head reopens the merge. Same component blocked in all 3: propose a redesign.

## Exposure

The base branch's `.github/bstack-exposure.txt` is exactly `internal`, else `external`; `risk-tier.mjs` prints it. Internal lowers tier 2 to tier 1, except schema, deletion of data or files, and `risk-paths.txt` paths.

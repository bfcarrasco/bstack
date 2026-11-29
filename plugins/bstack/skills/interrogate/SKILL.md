---
name: interrogate
description: Adversarial review for tier 2 changes (data writes, schema, migrations, side effects, auth, concurrency, importers): the bstack:adversary agent tries to break the diff; findings count only when reproduced. Also when the user asks to stress-test a change.
---

# Interrogate

**When:** tier 2, first ready head, before the reviewer; or the user asks to stress-test, "angrib" or "find huller i" a change.

1. **Spawn `bstack:adversary`** once per PR, with only: `PR <n> in owner/repo`, the head SHA, the user's request verbatim (the PR's Request section) and the reasons from `risk-tier.mjs`. Not your reasoning or plan.
2. **Blocking findings** (only these block the merge) go through the bug-fix playbook, each reproduction as the failing test. Fix all, push once; `bstack:reviewer` re-runs each reproduction on the new head.
3. **Non-blocking findings** become `needs-triage` issues, ranked by real-use frequency; rare edge cases may share one.
4. **Rounds** until clean only for `risk-paths.txt` paths and policy-file changes (which also need the user's OK line): max 3 blocking, clean ones do not count. Then report fixed, open, recommendation; only the user's OK line for the head reopens the merge. Same component blocked in all 3: propose a redesign.

## Exposure

The base branch's `.github/bstack-exposure.txt` is exactly `internal`, else `external`; `risk-tier.mjs` prints it. Internal lowers tier 2 to tier 1, except schema, deletion of data or files, and `risk-paths.txt` paths.

**Cost:** one Opus run; `model: fable` for a large architecture change.

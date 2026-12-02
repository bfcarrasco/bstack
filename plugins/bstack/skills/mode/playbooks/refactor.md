# Refactor

Same behaviour, better shape. If behaviour changes, it is a feature or a bug fix.

**Lock the behaviour first.** A characterisation test or snapshot of the outputs that matter (HTTP responses, rows written, files produced), run green on the current code. A typecheck is not a lock. It comes first because a lock written after the change only describes the new code.

**Done when:**
- the lock is green after, with no edits to the lock itself; for data paths, old and new output match on the same fixture;
- every caller is moved and the old API is deleted in the same change: no shims, aliases or "deprecated" wrappers;
- dead code, unused parameters, duplicate helpers and unreachable branches in the way are deleted, each proven unused (search, import graph, coverage);
- a search outside the type system finds no stale name: strings, SQL, JSON keys, templates, environment names, files other systems read. A renamed payload field is a migration, not a refactor;
- the code reads easier than before. A refactor that only moves complexity is reverted.

**UI harmonisation** (to tokens, components and container queries per `bstack:frontend`) keeps routes, data and actions; the look may change. The lock is before and after screenshots at 375 and 1280 px in the PR plus a clean browser check (`bstack:verify`) on each changed page, not identical pixels.

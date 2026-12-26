# Migration

For schema changes, stored data and file or payload formats that something else reads (another app, n8n, an export, a dealer).

**Goal:** the new shape lands without any consumer reading a shape that does not exist yet, and it can be undone.

**An added field**: the PR shows who reads it, that the change runs twice safely, and how to undo it.

**A rename, removal, type change, new constraint on existing data or rewrite of data**: the PR shows
- the consumers: who reads the table, file or payload, found in code and in the flow definitions, not from memory, with the fields each one uses;
- the order, written out: usually expand (add the new shape and keep the old), deploy, switch consumers, then contract in a later PR;
- the rollback: the backup that exists before deploy and the command to restore it;
- an idempotency test: running it twice gives the same result;
- a run on realistic fixtures (an anonymised copy of the real shape, with nulls, duplicates, old formats, encodings), with row counts and key values before and after;
- a contract test: a fixture of the payload or file header consumers read, so a later rename fails CI.

Deploy only on the user's OK, in the planned order.

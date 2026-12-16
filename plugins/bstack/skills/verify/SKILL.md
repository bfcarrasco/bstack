---
name: verify
description: Run the app and prove behaviour on the real surface. Start it safely on test data, exercise the changed route over HTTP or in a browser, and check side effects where they land. Used by bug-fix, feature, refactor, audit and the judge.
---

# Verify

**Goal:** evidence from the running thing, not from reading code.

## Start safely

- Use the repo's launch configuration (`.claude/launch.json`) or its documented dev command on test fixtures, in a worktree, via `run_in_background`, on its own absolute temp path (`DATA_DIR=/tmp/review`). Never production data, production URLs or real accounts.
- **Side effects first.** Before running any path that could publish, send mail, call webhooks or paid APIs, or write to shared storage, confirm the app is in a dry-run, simulator or test mode and that outbound targets are empty or local mocks. If the mode lives in a database or a settings page, check it there, not in the code. A "test" mode that still talks to the real platform is not safe. If you cannot confirm it, do not run that path; report the gap.
- A binary in a shared target dir (`CARGO_TARGET_DIR`): start a copy on your temp path; a running exe blocks other worktrees' builds.
- No launch configuration: start it per the README or Dockerfile and list "add a launch config on fixtures" as a finding.

## Find the surface

- HTTP apps: list the routes (FastAPI's `/openapi.json`, or the router in source).
- UI: the browser check, not a preview pane or shared tab; else fetch the page and its APIs.
- CLI and jobs: run them with fixture input.
- MCP endpoints: list the tools and call the read-only ones.

## Prove

**Done when** the record shows the expected result, stated before the run; the command and its decisive output lines for the user path the change touches, with realistic input and one hostile input (empty, huge, wrong type, another user's id); and the side effects where they land: rows in SQLite (`sqlite3 <db> "select ..."`), written files, calls captured by the mock. Long output goes in a PR comment, not the body. Then stop the app and remove temporary data.

## UI changes

When the diff touches HTML, CSS, templates or client JS, run [browser-check-run.mjs](browser-check-run.mjs), next to this skill file: `node "<this skill's folder>/browser-check-run.mjs" <origin> /changed /other` (Node 22, Chrome or Edge). It loads pages top-level. Behind a login add `--login /login --user <u> --password <p>` or `--cookie <name>=<value>`; seed data via its forms with `curl -F` on localhost. With only browser tools, evaluate [browser-check.js](browser-check.js) then `({ paths: ['/changed'] })` on a same-origin page. It returns JSON:
- `findings`: overflow per width, duplicate ids, inputs without a label, `href="#"`, leftover template placeholders. One the change introduced is a FAIL.
- `breakpoints`: each grid or flex-wrap switch from 320 to 1600 px with its narrowest column in ch. A report, not a gate.

The runner reads each page once it is at rest: no request under way and no timer about to fire, for at most 2 s after it loaded; that wait does not count towards `--timeout`. Content that comes later, over a socket or event stream, from a repeat of an interval, from an animation, or after a click is not checked: show that another way.

On a PR add `--pr <n> --base <origin>` after the push: the base commit served on another port, with the same data. The runner then posts the status `bstack/browser` on the head: success when no page has a finding the base lacks, else failure. Without `--base`, or on a page the base answers with 404, every finding is new. Sideways overflow is compared by size alone, per page and width: new when the base does not overflow there, or overflows less. So a new overflow narrower than one the page already had is not reported, and an old one that moved further out counts as new. Inputs without a label and `href="#"` links are compared by what they are (tag, type, name, placeholder; a link by its text, title and `aria-label`) and how many there are, not by id. So swapping one for another of the same kind is not reported. It needs a clean tree at the PR's head, else it says why and posts nothing (exit 2).

## Verdict language

- **PASS**: the path works on the real surface and the evidence is attached.
- **PASS+NOTES**: it works; the notes are concrete and non-blocking.
- **FAIL**: it does not work, or could not be shown to work. Inconclusive is FAIL. A lane that could not run is a gap, never a pass.

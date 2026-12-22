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
- UI: the browser check ([UI changes](#ui-changes)); else fetch the page and its APIs.
- CLI and jobs: run them with fixture input, a long one through `<bstack scripts>/bounded-run.mjs run`.
- MCP endpoints: list the tools and call the read-only ones.

## Prove

**Done when** the record shows the expected result, stated before the run; the command and its decisive output lines for the user path the change touches, with realistic input and one hostile input (empty, huge, wrong type, another user's id); and the side effects where they land: rows in SQLite (`sqlite3 <db> "select ..."`), written files, calls captured by the mock. Long output goes in a PR comment, not the body. Then stop the app and remove temporary data, except an app a preview tab still shows (see below): leave it running for the owner and say how to stop it.

## UI changes

When the diff touches HTML, CSS, templates or client JS, run [browser-check-run.mjs](browser-check-run.mjs), next to this skill file: `node "<this skill's folder>/browser-check-run.mjs" <origin> /changed /other` (Node 22; it finds Chrome, Edge or Chromium, also in Playwright's cache, or takes `--browser <exe>`). It loads pages top-level. Behind a login add `--login /login --user <u> --password <p>` or `--cookie <name>=<value>`; seed data via its forms with `curl -F` on localhost. With only browser tools, evaluate [browser-check.js](browser-check.js) then `({ paths: ['/changed'] })` on a same-origin page. It returns JSON:
- `findings`: overflow per width, duplicate ids, inputs without a label, `href="#"`, leftover template placeholders. One the change introduced is a FAIL.
- `breakpoints`: each grid or flex-wrap switch from 320 to 1600 px with its narrowest column in ch. A report, not a gate.
- `redirects`: only when a path redirects within its origin: the path, and the page it `landed` on, which is the page checked. A landing page that shows a password field, a redirect to another origin and a redirect loop end with exit 2.

The runner reads each page once it is at rest: no request under way and no timer about to fire, for at most 2 s after it loaded; that wait does not count towards `--timeout`. Content that comes later, over a socket or event stream, from a repeat of an interval, from an animation, or after a click is not checked: show that another way.

On a PR add `--pr <n> --base <origin>` after the push: the base commit served on another port, with the same data. The runner then posts the status `bstack/browser` on the head: success when no page has a finding the base lacks, else failure. Without `--base`, or on a page the base answers with 404, every finding is new. Sideways overflow is compared by size alone, per page and width: new when the base does not overflow there, or overflows less. So a new overflow narrower than one the page already had is not reported, and an old one that moved further out counts as new. Inputs without a label and `href="#"` links are compared by what they are (tag, type, name, placeholder; a link by its text, title and `aria-label`) and how many there are, not by id. So swapping one for another of the same kind is not reported. It needs a clean tree at the PR's head, else it says why and posts nothing (exit 2).

### Look at the page

The check finds only what can be counted, so look too. `--screenshots` saves a full-page PNG of each page at 375 and 1280 px in a new temp folder and names the files under `screenshots` in the JSON; what a page scrolls inside an element shows only its visible part. Open every one, compare it with the request and any sketch or picture attached to it, fix what looks worst, and look again: at most two rounds. In T3's preview, a `preview_snapshot` of the changed page serves the same end.

A new page or a redesign: within the same two rounds, a fresh subagent that did not build it critiques the screenshots once, given only them and the request. A small tweak needs none. Remove the folder when done.

### In T3's preview browser

A standing request of the owner for every UI change, without a mention of a browser. It applies only where this thread has T3's `preview_*` tools, and never to the judge, who runs the headless check above, as does an agent without those tools or whose preview fails.

1. The app's address is `port` in `.preview/server.json` (`{ url, port, pid }`). Without that file, start the app as under Start safely, on fixture data only; the rules there hold unchanged.
2. `preview_status` first. Open the tab with `preview_open` and `target: { kind: "environment-port", port, path: "/changed" }`, so it shows the changed page with the change visible. `preview_open` reuses your current tab by default; a tab the owner drives (`control.owner` not `agent`) is not yours: pass `reuseExistingTab: false` to open a new one next to it.
3. Run the check in that tab: `preview_evaluate` with the text of [browser-check.js](browser-check.js) followed by `({ paths: ['/changed', '/other'] }).then(r => JSON.stringify(r))`, once for the whole list of changed pages. It frames each page off screen, so the tab is not resized: do not resize it. If you did, end with `preview_resize` `{ mode: "fill" }` and read `preview_status`: while the panel is not on screen `fill` may not take effect (the page stays at the old width), and then say so in the answer.
4. The result is the same JSON as the headless run. On the clean and defect pages in `tests/fixtures/browser-check` both runs give the same findings and breakpoints. The headless run loads each page top-level and signs in with `--login` or `--cookie`, the preview check frames it, so it reads the framed page itself once it has been still for 300 ms: where it landed, and the status of its navigation. A page that refuses framing, that ended on another page (a server redirect, a script, a meta refresh or a client route, to a login or elsewhere), that answers 401, 404 or any other error, or whose status the browser does not tell, fails there with a message, never with an empty result. On such a message the headless run counts.
5. Leave the tab open on the changed page when you give the answer: the owner reads the result with the page in the panel. Close only extra tabs you opened and never the owner's. The app stays running while the tab shows it: the launcher stops it when the thread settles; one you started yourself, say how to stop it.

## Verdict language

- **PASS**: the path works on the real surface and the evidence is attached.
- **PASS+NOTES**: it works; the notes are concrete and non-blocking.
- **FAIL**: it does not work, or could not be shown to work. Inconclusive is FAIL. A lane that could not run is a gap, never a pass.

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

When the diff touches HTML, CSS, templates or client JS, check each changed page in T3 Code's built-in browser (the `preview_*` tools; load them with ToolSearch when only their names show). This is a standing request of the owner for every UI change, for builder and judge alike, without a mention of a browser.

### Open the page

1. The app's address is `port` in `.preview/server.json` (`{ url, port, pid }`). Without that file, or as the judge, start the app as under Start safely, on fixture data only.
2. Open one tab per screen size, a phone at 375x800 and a desktop at 1280x850: `preview_open` with the page's `url`, `open: false`, `reuseExistingTab: false`, `profileId: "incognito"`, then at once `preview_resize` with `mode: "freeform"`. Resize a tab only that once: later resizes can get stuck. Confirm with `preview_evaluate` `innerWidth`; a wrong size means close it and open a new tab. To compare with the base, serve the base commit on another port with the same data and give it tabs of its own. Two ports on one host share cookies: behind a login open them as `head.localhost` and `base.localhost`.
3. Pass your own `tabId` in every call: other agents and the owner have tabs in the same thread. Never act on or close a tab you did not open.
4. Behind a login, sign in through the form with `preview_act`, once per tab if the tabs do not share it. After each page load click something before you type, else the first letters are lost. Answer a native dialog with `preview_dialog`.

### Count

Store the check once per origin, in any of its tabs: `preview_evaluate` with `localStorage.bstackCheck = String(<the text of browser-check.js>)`, the file [browser-check.js](browser-check.js), pasted as code, without quotes around it. Every tab of that origin then runs it without the text. For each changed page, in the desktop tab: `(0, eval)(localStorage.bstackCheck)({ paths: ['/changed'] }).then(r => JSON.stringify(r))`. It loads the page in frames off screen, so the tab keeps its size. One call may last at most 15 s: give a slow page a call of its own. It returns only findings: overflow at 375, 768 and 1280 px, duplicate ids, inputs without a label, `href="#"`, leftover template placeholders. One the change introduced is a fault to fix.

It fails with a message, never with an empty result, on a page that refuses framing, ended on another page, or answered with an error. It reads a frame once the page has been still for 300 ms. For an app that refuses framing (many with a login do), or a page that draws its content later or after a click, use the check in place: open the page in both tabs, and in a third at 768x1000, wait until it shows what it should, and run the check with `{ here: true }` in each. It checks the page as it stands, at that tab's width.

### Look

The check finds only what can be counted. Take a `preview_snapshot` with `includeImage: true` of each changed page in both tabs, scroll for the rest of a long page, and read `consoleEntries` in the same answer: an error the change introduced is a finding. For failed requests evaluate `JSON.stringify(performance.getEntriesByType('resource').filter(e => e.responseStatus >= 400).map(e => e.name))`; the snapshot may leave `networkEntries` out. When it lists `consoleEntries` under `omitted`, load the page in a fresh tab and read them there; still omitted, say so. Use what changed: click it, fill it in, see the result. Compare with the request and any sketch or picture attached to it, fix what looks worst, and look again until it matches the request.

A new page or a redesign: a fresh subagent that did not build it critiques the pages once, given only their addresses and the request. A small tweak needs none.

### When the browser does not work

- **No `preview_*` tools, or no T3 Code window open**: there is no browser to check in.
- **Clicks and snapshots time out while opening and evaluating work**: T3's window is hidden and its desktop stops drawing it. On Hyprland the window rule `render_unfocused = true` for class `com.t3tools.T3Code` cures it; tell the owner.
- **It stays that way**: say plainly that no browser check was made and why. The builder writes it in the PR's Proof; the judge answers UNPROVEN for each criterion that needs it. Never call it a pass, and never put reading the code in its place.

### Finish

The builder leaves one tab open on the changed page, shown with `preview_open` on its `tabId`, so the owner sees the page with the answer; the app stays running while the tab shows it, and the launcher stops it when the thread settles (one you started yourself: say how to stop it). Close your other tabs with `t3_preview_close`. The judge closes all of its own.

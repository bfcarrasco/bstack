# UI session

Many UI tweaks in one worktree, each made, proven and shown before the next, shipped once as one PR. For a request to change how a page looks, reads or is laid out: stylesheets, templates, copy, images, client scripts.

**Done when** each tweak was shown in the preview and committed, and, once the owner says ship or ends the session, the PR is merged per [ship](ship.md).

Not a UI session: a request that changes stored data, an API or who may do what. It gets a branch of its own and the playbook it has today, also when it comes up mid-session; the session's branch stays as it is.

**Start.** Look for an unmerged session first: `git ls-remote --heads origin "ui-session/*"`, minus each branch that has a PR, open, closed or merged (`gh pr list --head <branch> --state all`), and each one another live session uses (checked out in another worktree, `git worktree list`). Found: check it out in a worktree and continue it. Otherwise one worktree and branch `ui-session/<slug>` from the default branch. One session has one agent.

**Each tweak**
1. Make it, per `bstack:frontend`.
2. Prove it as `bstack:verify` says for a UI change, in the preview where its tools are loaded: show the changed page and run the browser check on it. Without those tools, or when the preview fails, run the headless browser check (`browser-check-run.mjs`) on the changed pages instead, as `bstack:verify` does. A failing check is fixed before the owner sees the result.
3. Read the clock at the turn's first tool call and again when the result is shown (its last). The clock starts at that first tool call, so the time from the request to it is not counted. Commit with the tweak as the subject and the measured seconds from first tool call to visible result in the body, never an estimate. Answer in one or two lines. No PR, no judge, no question whether to go on.

**Every turn ends with the branch pushed.** Nothing is shipped because time passed.

**Ship.** On "ship" or words that end the session, take the branch through [ship](ship.md) as one PR. Its Request section lists each tweak with its proof and its measured time.
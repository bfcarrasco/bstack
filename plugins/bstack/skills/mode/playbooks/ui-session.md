# UI session

Many UI tweaks in one worktree, each made, proven and shown before the next, shipped once as one PR. For a request to change how a page looks, reads or is laid out: stylesheets, templates, copy, images, client scripts.

**Done when** each tweak was shown in the preview and committed, and, once the owner says ship or ends the session, the PR is merged per [ship](ship.md).

Not a UI session: a request that changes stored data, an API or who may do what. It gets a branch of its own and the playbook it has today, also when it comes up mid-session; the session's branch stays as it is.

**Start.** Look for an unmerged session first: `git ls-remote --heads origin "ui-session/*"`, minus branches with a merged PR. Found: check it out in a worktree and continue it. Otherwise one worktree and branch `ui-session/<slug>` from the default branch. One session has one agent.

**Each tweak**
1. Make it, per `bstack:frontend`.
2. Prove it as `bstack:verify` says for a UI change, in the preview where its tools are loaded: show the changed page and run the browser check on it. A failing check is fixed before the owner sees the result.
3. Read the clock when the request arrives and when the result is shown (the thread's first tool call and the last). Commit with the tweak as the subject and the measured seconds from request to visible result in the body, never an estimate. Answer in one or two lines. No PR, no judge, no question whether to go on.

**Every turn ends with the branch pushed.** Nothing is shipped because time passed.

**Ship.** On "ship" or words that end the session, open one PR for the branch. Its Request section lists each tweak with its proof and its request-to-result time. Take it through [ship](ship.md): `risk-tier.mjs` computes the gate from the whole diff, so a tweak that reached code the tiers care about gets that tier's gate.
---
name: setup
description: Set up bstack on a machine: auto-update on, AI attribution off, git, gh and node checked, installs brought to main. In a repo marked internal, also schedule the fast-lane batch. Use after installing, or for "setup bstack".
---

# Setup

In every Claude config dir (`~/.claude`, and each `~/.claude*` used through `CLAUDE_CONFIG_DIR`), bring `settings.json` to this state, changing only these keys:

```json
{
  "attribution": { "commit": "", "pr": "", "sessionUrl": false },
  "extraKnownMarketplaces": {
    "bstack": { "source": { "source": "github", "repo": "bfcarrasco/bstack" }, "autoUpdate": true }
  },
  "enabledPlugins": { "bstack@bstack": true }
}
```

Then check, one line each:
1. `node --version` works (hooks need it).
2. `gh auth status` is logged in for your repos.
3. `git config --get user.email` is set.
4. List old copies of bstack's rules (a global CLAUDE.md, other skills) for the user to trim; never delete them.
5. `node "${CLAUDE_PLUGIN_ROOT}/scripts/install-status.mjs" <each config dir>` compares each install with main. Behind: run the update it prints, with the owner's OK.
6. `node "${CLAUDE_PLUGIN_ROOT}/scripts/install-antigravity.mjs"` places the Antigravity plugin in every Antigravity profile (`~/.gemini/config` and each `~/.t3/userdata/providers/antigravity/*/config`), replacing a copy from another bstack version. It prints one line per profile, or that there is none.

Changes take effect in the next session.

## A repo marked internal

What the fast lane merges there is judged afterwards by a scheduled batch. One machine owns a repo's schedule. Run from such a repo:

1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/fast-lane-batch.mjs" schedule` reads the mark on the default branch. `create` is `false`: say why, and stop here. Else `task` is the schedule: weekdays at 11:30, a fresh session each run.
2. **Look first**, on this machine and on each one `t3_environment_links` lists (pass its `environmentId`): find the repo's project with `t3_project_list` by `repositoryIdentity` (a remote with an old owner name is the same repo when `gh repo view` says so), then `list_scheduled_tasks` with its `projectId`. A task with the same title, also a paused one, on any of them: create none, and name the machine that has it. A linked machine that does not answer may have it: create none, name it, and say to run setup again when it is on.
3. None has it: `schedule_task` with the fields of `task` as printed and this machine's `projectId`. No project here, or no T3 tools: say so, and create none. Read it back with `list_scheduled_tasks` and report the next run.
4. `node "${CLAUDE_PLUGIN_ROOT}/scripts/tracker.mjs" labels` creates the labels the batch reads.

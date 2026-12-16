---
name: setup
description: Set up bstack on a machine: auto-update on, AI attribution off, git, gh and node checked, installs brought to main. In a repo with a web UI, also make each new T3 Code thread start the app by itself. Use after installing, or for "setup bstack" or "setup preview".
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

## A repo with a web UI

Run from such a repo, setup also makes every new T3 Code worktree thread start the app on fixture data, on a port of its own, and stop it when the thread settles.

1. **Files.** `node "${CLAUDE_PLUGIN_ROOT}/skills/setup/t3-preview.mjs"` places [the launcher](preview.mjs) in `.claude/` and the script in `t3.json`, and says what is missing. Test data: give the first configuration in `.claude/launch.json` a `seed`, a list such as `["python", "tools/seed.py"]`; it runs once per data folder, after the app answers, with `PREVIEW_URL` set.
2. **Try it** where a file changed: `node .claude/preview.mjs start` in the background until `.preview/server.json` appears (`{ url, port, pid }`), open the URL, then `node .claude/preview.mjs stop`. Land changed files through ship.
3. **Register**, once the files are on the default branch: T3 Code runs the scripts saved in its project on each machine, not `t3.json`. On this machine, and on each one `t3_environment_links` lists as reachable (pass its `environmentId`):
   - Find the repo's project with `t3_project_list` by `repositoryIdentity` (a remote with an old owner name is the same repo when `gh repo view` says so). No project there: say so, add none.
   - Write the `scripts` list `t3_project_read` gives to a temp file and run `node "${CLAUDE_PLUGIN_ROOT}/skills/setup/t3-preview.mjs" --saved <file>`. `unchanged`: nothing to do. Else pass the whole printed list as `scripts` to `t3_project_update`, which replaces the saved list, and read it back.
   - Name each machine that was off. T3 Code refuses `t3_project_update` from a thread without full access. Then, or without these tools, say that the script has to be imported by hand from `t3.json`, in the project's scripts in T3 Code on each machine.

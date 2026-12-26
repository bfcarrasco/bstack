---
name: setup
description: Set up bstack on a machine: auto-update on, AI attribution off, git, gh and node checked, installs brought to main, a lean profile for build threads. In a repo with a web UI, make each new T3 Code thread start the app by itself. In a repo marked internal, schedule the fast-lane batch. Use after installing, or for "setup bstack" or "setup preview".
---

# Setup

On Windows, start with [the Bash tool](#the-bash-tool-on-windows): without it no command below runs.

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
5. `node "${CLAUDE_PLUGIN_ROOT}/scripts/install-status.mjs" <each config dir>` compares each install with main. Behind: once no lane runs on this machine, run the update it prints, say so, and run this check again.

Changes take effect in the next session.

## The Bash tool on Windows

The guard refuses PowerShell, so a session where Claude Code does not find Git Bash has no shell. Check a fresh session of each config dir, lean ones too:

1. This session answers for its own config dir: is `Bash` among its tools?
2. For each other dir the owner runs this in a new PowerShell window. Do not run it yourself: a command started from a session inherits its `PATH` and settings, and can answer wrong.
   ```powershell
   $env:CLAUDE_CONFIG_DIR = '<config dir>'; (claude -p hi --output-format stream-json --verbose | Select-String '"subtype":"init"' | Select-Object -First 1).Line -match '"Bash"'
   ```
   `True`: the tool is there.
3. Missing: find `bin\bash.exe` in Git's folder (usually `C:\Program Files\Git`; else the owner runs `where.exe git`). No Git for Windows: the owner installs it. Once no lane runs on this machine, write this key in that dir's `settings.json`, with the path found, keeping the other `env` keys, and say so:
   ```json
   { "env": { "CLAUDE_CODE_GIT_BASH_PATH": "C:\\Program Files\\Git\\bin\\bash.exe" } }
   ```
4. Check that dir again in a new session.

## The lean profile

Build threads (a lane, with its subagents and judge) start from a second profile of the same account: bstack, what the repo itself declares, and nothing personal. Once per machine, for each normal config dir a T3 Code provider instance uses (`config.homePath` in `~/.t3/userdata/settings.json`, else `~/.claude`):

1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/lean-profile.mjs" <config dir>` creates or updates `<config dir>-lean` and says what a session there starts with. Run again, it changes nothing that is in place. It never writes in the normal profile. What it calls personal it leaves there: tell the owner, and run it again when it is gone.
2. The rest is the owner's. Never copy credentials from the normal profile. Give these steps as one list:
   - Sign in: the command the script printed, with the same account.
   - In T3 Code on this machine, Settings, Providers, add a Claude provider: Instance ID `<id of the normal instance>-lean` (the orchestrator finds it by that name), CLAUDE_CONFIG_DIR path `<config dir>-lean`.
3. Read it back: `orchestrator_capabilities` lists `<id>-lean` with `canRunChildTask: true`. Until then lanes run on the normal profile, as before.

## A repo with a web UI

Run from such a repo, setup also makes every new T3 Code worktree thread start the app on fixture data, on a port of its own, and stop it when the thread settles.

1. **Files.** `node "${CLAUDE_PLUGIN_ROOT}/skills/setup/t3-preview.mjs"` places [the launcher](preview.mjs) in `.claude/` and the script in `t3.json`, and says what is missing. Test data: give the first configuration in `.claude/launch.json` a `seed`, a list such as `["python", "tools/seed.py"]`; it runs once per data folder, after the app answers, with `PREVIEW_URL` set.
   An app started with `cargo run` is built under the target lock and runs as a copy, so worktrees can share a target dir. Only the program is copied: an app that looks for templates or assets beside its program, and not in the repo, does not find them in the preview. `--timeout` counts from the end of the build.
   A new worktree has only committed files. An app that needs installed packages (`node_modules`) must install them in the command `.claude/launch.json` starts, such as an npm script `npm ci && vite`; a slow install needs `start --timeout <seconds>` in the script.
2. **Try it** in a fresh worktree where a file changed: `node .claude/preview.mjs start` returns once the app answers and `.preview/server.json` holds `{ url, port, pid }`; the app runs on after the shell ends. Open the URL, then `node .claude/preview.mjs stop`. In a terminal, such as T3 Code's script, start stays until the app is stopped, and ending it ends the app. Land changed files through ship.
3. **Register**, once the files are on the default branch: T3 Code runs the scripts saved in its project on each machine, not `t3.json`. On this machine, and on each one `t3_environment_links` lists as reachable (pass its `environmentId`):
   - Find the repo's project with `t3_project_list` by `repositoryIdentity` (a remote with an old owner name is the same repo when `gh repo view` says so). No project there: say so, add none.
   - Write the `scripts` list `t3_project_read` gives to a temp file and run `node "${CLAUDE_PLUGIN_ROOT}/skills/setup/t3-preview.mjs" --saved <file>`. `unchanged`: nothing to do. Else pass the whole printed list as `scripts` to `t3_project_update`, which replaces the saved list, and read it back.
   - Name each machine that was off. T3 Code refuses `t3_project_update` with `capability_denied` from a thread without full access, and on a linked machine whose `access` in `t3_environment_links` is below full: run setup in a thread on that machine instead. Where that is not possible, or without these tools, say that the script has to be imported by hand from `t3.json`, in the project's scripts in T3 Code on each machine.

## A repo marked internal

What the fast lane merges there is judged afterwards by a scheduled batch. One machine owns a repo's schedule. Run from such a repo:

1. `node "${CLAUDE_PLUGIN_ROOT}/scripts/fast-lane-batch.mjs" schedule` reads the mark on the default branch. `create` is `false`: say why, and stop here. Else `task` is the schedule: weekdays at 11:30, a fresh session each run.
2. **Look first**, on this machine and on each one `t3_environment_links` lists (pass its `environmentId`): find the repo's project with `t3_project_list` by `repositoryIdentity` (a remote with an old owner name is the same repo when `gh repo view` says so), then `list_scheduled_tasks` with its `projectId`. A task with the same title, also a paused one, on any of them: create none, and name the machine that has it. A linked machine that does not answer may have it: create none, name it, and say to run setup again when it is on.
3. None has it: `schedule_task` with the fields of `task` as printed and this machine's `projectId`. No project here, or no T3 tools: say so, and create none. Read it back with `list_scheduled_tasks` and report the next run.
4. `node "${CLAUDE_PLUGIN_ROOT}/scripts/tracker.mjs" labels` creates the labels the batch reads.

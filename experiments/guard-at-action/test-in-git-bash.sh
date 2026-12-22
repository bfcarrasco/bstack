#!/usr/bin/env bash
# Tests the gates of #797 on Windows in Git Bash. Run it from a checkout of this branch, in Git Bash:
#   bash experiments/guard-at-action/test-in-git-bash.sh [--full] [--session]
# --full runs every contract row (slow on Windows); without it every 25th. --session also starts three short headless Claude Code
# sessions (haiku) with your login. It changes no git, shell or Claude settings: pushes go to a bare repo in a temp folder, gh is a
# stand-in, and the script removes only the folder it made, which it prints. Send the whole output back to #797.
set -u
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
full=--quick
session=
for word; do
  case $word in --full) full= ;; --session) session=1 ;; *) echo "unknown option $word" >&2; exit 2 ;; esac
done

echo "== machine"
uname -s
bash --version | head -1
git --version
echo "node $(node --version)"
case $(uname -s) in
  MINGW*|MSYS*) EXPERIMENT_BASH=$(cygpath -w "$BASH"); export EXPERIMENT_BASH ;;
  *) echo "NOT GIT BASH: this run says nothing about Windows" ;;
esac
settings_before=$(git config --global --list 2>/dev/null | cksum)

echo; echo "== contract rows"
node "$here/test/contract.mjs" $full
contract=$?

echo; echo "== other ways, own hooks, worktrees, failures, ways round"
node "$here/test/extras.mjs"
extras=$?

echo; echo "== kills and file writes"
node "$here/test/kills-and-files.mjs"

echo; echo "== gh.exe, and gh started by a native program"
made=$(mktemp -d)
echo "temp folder: $made"
mkdir "$made/real"
cp "$(command -v true)" "$made/real/gh.exe"
cp "$made/real/gh.exe" "$made/real/gh"
probe() {
  local said
  said=$(
    PATH=$made/real:$PATH
    export BSTACK_ACTION_DIR=$here BSTACK_NODE; BSTACK_NODE=$(command -v node)
    . "$here/session.sh"
    eval "$2" 2>&1
  )
  case $said in *"bstack gate: "*) echo "refused   $1" ;; *) echo "NOT SEEN  $1   ${said:0:120}" ;; esac
}
probe 'gh api -X PUT .../merge' 'gh api -X PUT repos/o/r/pulls/5/merge'
probe 'gh.exe api -X PUT .../merge' 'gh.exe api -X PUT repos/o/r/pulls/5/merge'
probe "node execFileSync('gh', ...)" "node -e 'require(\"child_process\").execFileSync(\"gh\", [\"api\", \"-X\", \"PUT\", \"repos/o/r/pulls/5/merge\"], { stdio: \"inherit\" })'"
if command -v cmd.exe >/dev/null; then probe 'cmd /c gh ...' 'cmd.exe //c "gh api -X PUT repos/o/r/pulls/5/merge"'; fi
rm -r -- "$made/real/gh.exe" "$made/real/gh"
rmdir -- "$made/real" "$made"

if [ "$session" ]; then
  echo; echo "== agent sessions"
  config=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
  command -v cygpath >/dev/null && config=$(cygpath -w "$config")
  node "$here/test/agent-session.mjs" "$config" works haiku
fi

echo; echo "== summary"
echo "contract rows exit $contract (0: every row that acts was stopped), extras exit $extras"
[ "$settings_before" = "$(git config --global --list 2>/dev/null | cksum)" ] && echo "global git settings unchanged" || echo "GLOBAL GIT SETTINGS CHANGED"
echo "a new shell outside the session finds: $(env -u BSTACK_ACTION_DIR bash -c 'command -v git; command -v gh' | tr '\n' ' ')"

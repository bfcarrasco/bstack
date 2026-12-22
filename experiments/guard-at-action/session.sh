# Sourced before each Bash call of an agent session (CLAUDE_ENV_FILE), with BSTACK_ACTION_DIR and BSTACK_NODE set.
case $PATH in
  "$BSTACK_ACTION_DIR/bin":*) ;;
  *) export PATH="$BSTACK_ACTION_DIR/bin:$PATH" ;;
esac
if [ -z "${BSTACK_HOOK_SET:-}" ]; then
  n=${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$n=hook.bstack.event" "GIT_CONFIG_VALUE_$n=pre-push"
  export "GIT_CONFIG_KEY_$((n + 1))=hook.bstack.command" "GIT_CONFIG_VALUE_$((n + 1))='$BSTACK_NODE' '$BSTACK_ACTION_DIR/gate.mjs' pre-push"
  export GIT_CONFIG_COUNT=$((n + 2)) BSTACK_HOOK_SET=1
  unset n
fi

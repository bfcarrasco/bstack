# Sourced by bin/gh, bin/git and bin/cargo: asks gate.mjs about the finished argument list, then becomes the real program.
own=${0%/*}
rest=
IFS=:
set -f
for dir in $PATH; do
  [ "$dir" -ef "$own" ] || rest=$rest${rest:+:}$dir
done
set +f
unset IFS
real=$(PATH=$rest; command -v "$program") || { echo "bstack gate: no $program behind the gate on PATH" >&2; exit 127; }

if [ "$program" = git ]; then
  asks=
  for word; do
    case $word in
      push|commit|rebase|pull) asks=1 ;;
      --force-with-lease*) export BSTACK_LEASE=1 ;;
    esac
  done
  [ "$asks" ] || exec "$real" "$@"
fi

gate() { PATH=$rest BSTACK_GATE=1 "${BSTACK_NODE:-node}" "$own/../gate.mjs" "$@"; }
refuse() { [ "$1" = 2 ] || echo "bstack gate: the check itself failed (exit $1), so $program does not run" >&2; exit 2; }

reads=
if [ "$program" = gh ]; then
  for word; do
    case $word in -|-F-|*=-|*=@-) reads=1 ;; esac
  done
fi

if [ "$reads" ]; then
  text=$(cat; echo .)
  held=$(printf %s "${text%.}" | BSTACK_STDIN=1 gate "$program" "$@") || refuse $?
  printf %s "${text%.}" | "$real" "$@"
  exit
fi

held=$(gate "$program" "$@" </dev/null) || refuse $?
[ "$held" ] || exec "$real" "$@"
"$real" "$@"
status=$?
gate release "$held"
exit $status

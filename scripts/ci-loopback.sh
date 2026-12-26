#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -eq 0 || $# -eq 0 ]]; then
  echo 'Run this wrapper as the CI user and supply a command.' >&2
  exit 2
fi

# Keep the runner command files and stdout connected. Pass PATH and HOME
# explicitly because sudo can replace them with its defaults.
runner_env=CI,GITHUB_ACTIONS,GITHUB_WORKSPACE,GITHUB_OUTPUT,GITHUB_ENV,GITHUB_PATH,GITHUB_STEP_SUMMARY,GITHUB_STATE
runner_env+=,RUNNER_TEMP,PLAYWRIGHT_BROWSERS_PATH,WEB_SUITE,LANG,LC_ALL,LC_CTYPE,TMPDIR
exec sudo --non-interactive --preserve-env="$runner_env" -- /usr/bin/unshare --net -- /bin/bash -euc '
  uid=$1 gid=$2 user=$3 home=$4 runner_path=$5
  shift 5
  /usr/sbin/ip link set dev lo up
  exec /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- \
    /usr/bin/env HOME="$home" PATH="$runner_path" USER="$user" LOGNAME="$user" "$@"
' ci-loopback "$EUID" "$(id -g)" "$(id -un)" "$HOME" "$PATH" "$@"

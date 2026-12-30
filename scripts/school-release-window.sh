#!/usr/bin/env bash
# Explicit operator action on the school host, separate from read-only preflight.
set -euo pipefail
umask 077
cd "$HOME"
[[ "$PWD" == "$(pwd -P)" && -O . && "$(stat -c %a .)" =~ ^7[05][05]$ ]]
exec 9<.
flock -n 9
dirs=(mamage-deploy mamage-deploy/releases mamage-releases)
state=.mamage-release-window
for dir in "${dirs[@]}"; do
  [[ -d "$dir" && -O "$dir" && ! -L "$dir" ]]
done
[[ ! -e mamage-deploy/kubernetes-release.lock && ! -L mamage-deploy/kubernetes-release.lock ]] ||
  { echo 'Release lock present. Leave the window unchanged.' >&2; exit 1; }

identity() { stat -c '%d:%i %n' -- "${dirs[@]}"; }
acl() { getfacl -pnE -- "${dirs[@]}"; }
# Compare every entry, including inherited defaults. The only permitted change
# is a narrower access mask on the same three directory inodes.
restricted() { sed 's/^mask::rwx$/mask::r-x/' "$state/before"; }
case "${1:-}" in
  open)
    # Do not reinterpret ordinary group permissions or touch the user's home.
    for dir in "${dirs[@]}"; do
      [[ "$(stat -c %a -- "$dir")" == 770 ]]
      entries=$(getfacl -cpnE -- "$dir")
      grep -Fxq 'mask::rwx' <<<"$entries"
      grep -Fxq 'group::---' <<<"$entries"
    done
    mkdir -m 700 -- "$state"
    identity > "$state/ids"
    acl > "$state/before"
    setfacl -m m::r-x -- "${dirs[@]}"
    cmp "$state/ids" <(identity)
    cmp <(restricted) <(acl)
    echo 'Release parent ACL masks restricted. Close the window after the release.'
    ;;
  close)
    [[ -d "$state" && -O "$state" && ! -L "$state" && "$(stat -c %a "$state")" == 700 ]]
    cmp "$state/ids" <(identity)
    cmp <(restricted) <(acl) || { echo 'ACL changed. Review the saved state before restoring.' >&2; exit 1; }
    setfacl -m m::rwx -- "${dirs[@]}"
    cmp "$state/before" <(acl)
    rm -- "$state/ids" "$state/before"
    rmdir -- "$state"
    echo 'Original release ACLs restored and verified.'
    ;;
  *) echo 'Usage: school-release-window.sh open|close' >&2; exit 2 ;;
esac

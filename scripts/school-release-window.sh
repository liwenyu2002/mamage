#!/usr/bin/env bash
# Manual open/close or one auto-open/auto-close pair per release, outside preflight.
# Automatic success prints one line: opened/skipped on entry, closed/absent on exit.
set -euo pipefail
export LC_ALL=C
umask 077

fail() { echo "$1" >&2; exit 1; }
usage() {
  echo 'Usage: school-release-window.sh {open|close} or {auto-open|auto-close} TOKEN (32 lowercase hex digits)' >&2
  exit 2
}

action=${1:-}
token=
case "$action" in
  open|close) [[ $# == 1 ]] || usage ;;
  auto-open|auto-close)
    [[ $# == 2 && ${2:-} =~ ^[0-9a-f]{32}$ ]] || usage
    token=$2
    ;;
  *) usage ;;
esac

[[ "$HOME" == /* ]] || fail 'Expected an absolute release home.'
cd "$HOME"
[[ "$PWD" == "$(pwd -P)" && -O . && "$(stat -c %a .)" =~ ^7[05][05]$ ]] ||
  fail 'Unsafe release home.'
exec 9<.
flock -n 9 || fail 'Another window operation is in progress.'
dirs=(mamage-deploy mamage-deploy/releases mamage-releases)
state=.mamage-release-window
lock=mamage-deploy/kubernetes-release.lock
normal=0
for dir in "${dirs[@]}"; do
  [[ -d "$dir" && -O "$dir" && ! -L "$dir" ]] || fail "Unsafe directory: $dir"
  mode=$(stat -c %a -- "$dir")
  case "$mode" in
    7[0145][0145]) ((++normal)) ;; # Owner rwx, no group or other write.
    770) ;;
    *) fail "Unexpected permissions on $dir." ;;
  esac
done
unlocked() {
  [[ ! -e "$lock" && ! -L "$lock" ]] || fail 'Release lock present. Leave the window unchanged.'
}
unlocked

# The manual record remains byte-compatible. An automatic record also binds
# the three inodes to this release, so even a delayed close must match both.
identity() {
  if [[ -n "$token" ]]; then printf 'auto %s\n' "$token"; fi
  stat -c '%d:%i %n' -- "${dirs[@]}"
}
verify_identity() {
  identity | cmp -s "$state/ids" - || fail 'Window owner or release directory identity differs.'
}
acl() { getfacl -pnE -- "${dirs[@]}"; }
# There is at most one access mask and one owning group per directory.
# Match whole lines so default entries and named groups never qualify.
verify_snapshot() {
  local entry
  for entry in mask::rwx group::---; do
    [[ "$(grep -Fxc "$entry" "$state/before")" == ${#dirs[@]} ]] ||
      fail 'Expected the original shared release ACLs.'
  done
}
# Compare every entry, including inherited defaults. The only permitted change
# is a narrower access mask on the same three directory inodes.
verify_restricted() {
  verify_identity
  acl | cmp -s - <(sed 's/^mask::rwx$/mask::r-x/' "$state/before") ||
    fail 'ACL changed. Review the saved state before restoring.'
}
remove_window() {
  rm -f -- "$state/ids" "$state/before"
  rmdir -- "$state"
}

case "$action" in
  open|auto-open)
    [[ ! -e "$state" && ! -L "$state" ]] || fail 'Release window already present.'
    if [[ "$action" == auto-open && $normal == ${#dirs[@]} ]]; then
      echo skipped
      exit 0
    fi
    (( normal == 0 )) || fail 'Expected three shared release directories.'
    command -v setfacl >/dev/null || fail 'Missing setfacl.'
    mkdir -m 700 -- "$state"
    # Before setfacl, a rejected snapshot cannot have changed any release ACL.
    trap remove_window EXIT
    identity > "$state/ids"
    acl > "$state/before"
    chmod 600 "$state/ids" "$state/before"
    verify_snapshot
    verify_identity
    unlocked
    trap - EXIT
    if ! setfacl -m m::r-x -- "${dirs[@]}"; then
      # A failed tool may already have written some masks. Keep the record
      # unless the same directories provably still have the original ACLs.
      verify_identity
      if acl | cmp -s "$state/before" -; then remove_window; fi
      fail 'Could not restrict release ACLs.'
    fi
    verify_restricted
    unlocked
    if [[ "$action" == auto-open ]]; then
      echo opened
    else
      echo 'Release parent ACL masks restricted. Close the window after the release.'
    fi
    ;;
  close|auto-close)
    if [[ "$action" == auto-close && ! -e "$state" && ! -L "$state" ]]; then
      echo absent
      exit 0
    fi
    [[ -d "$state" && -O "$state" && ! -L "$state" && "$(stat -c %a "$state")" == 700 ]] ||
      fail 'Missing or unsafe release window.'
    shopt -s dotglob nullglob
    records=("$state"/*)
    [[ ${#records[@]} == 2 ]] || fail 'Unexpected release window contents.'
    for file in "$state/ids" "$state/before"; do
      [[ -f "$file" && -O "$file" && ! -L "$file" ]] || fail 'Unsafe release window record.'
      # Pre-existing manual records may have inherited default ACLs inside 0700.
      meta=$(stat -c '%a:%h' "$file")
      [[ $meta == 600:1 || ( $action == close && $meta == 6[0246][0246]:1 ) ]] ||
        fail 'Missing or unsafe release window record.'
    done
    verify_snapshot
    # After an interrupted restore, all three masks may already be writable.
    # In that case only finish cleanup after matching the full original record.
    if (( normal != 0 )); then
      verify_restricted
      unlocked
      # Restore releases before its parent becomes writable by collaborators.
      setfacl -m m::rwx -- "${dirs[@]:1}" "${dirs[0]}"
    fi
    verify_identity
    acl | cmp -s "$state/before" - || fail 'Could not verify original release ACLs.'
    unlocked
    remove_window
    if [[ "$action" == auto-close ]]; then
      echo closed
    else
      echo 'Original release ACLs restored and verified.'
    fi
    ;;
esac

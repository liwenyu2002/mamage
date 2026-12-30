#!/usr/bin/env bash
set -euo pipefail
# Real Linux ACL inheritance, using a throwaway home with no application data.
here=$(cd "$(dirname "$0")" && pwd)
sandbox=$(mktemp -d)
trap 'rm -r -- "$sandbox"' EXIT
export HOME="$sandbox"
cd "$HOME"
dirs=(mamage-deploy mamage-deploy/releases mamage-releases)
state=.mamage-release-window
lock=mamage-deploy/kubernetes-release.lock
token=0123456789abcdef0123456789abcdef
other=abcdef0123456789abcdef0123456789

# Exercise the same stdin/argv boundary as the school host.
window() { bash -s -- "$@" < "$here/school-release-window.sh"; }
reject() {
  if window "$@" >/dev/null 2>&1; then
    echo "Unexpected success for $1 at line ${BASH_LINENO[0]}" >&2
    exit 1
  fi
}
expect() {
  local expected=$1 actual
  shift
  actual=$(window "$@")
  [[ "$actual" == "$expected" ]] || { echo "Expected $1 to report $expected" >&2; exit 1; }
}
acl() { getfacl -npE -- "${dirs[@]}"; }
unchanged() {
  [[ ! -e "$state" && ! -L "$state" ]]
  cmp original <(acl)
}

mkdir -p "${dirs[@]}"
chmod 700 "${dirs[@]}"
chmod 750 mamage-deploy/releases
chmod 755 mamage-releases
acl > original
for action in auto-open auto-close; do
  reject "$action"
  reject "$action" "${token:1}"
  reject "$action" "${token}0"
  reject "$action" "${token^^}"
  reject "$action" "g${token:1}"
  reject "$action" "$token" extra
done
# Even a transient chmod or a window created and removed would change ctime.
stat -c '%i %z' . "${dirs[@]}" > times
expect skipped auto-open "$token"
expect absent auto-close "$token"
cmp times <(stat -c '%i %z' . "${dirs[@]}")
touch "$lock"
reject auto-open "$token"
reject auto-close "$token"
unlink "$lock"
ln -s missing "$lock"
reject auto-open "$token"
unlink "$lock"
( flock -n 8; reject auto-open "$token" ) 8<.
ln -s missing "$state"
reject auto-open "$token"
reject auto-close "$token"
unlink "$state"
chmod 770 .
reject auto-open "$token"
chmod 700 .
chmod 777 mamage-releases
reject auto-open "$token"
chmod 755 mamage-releases
mv mamage-releases saved
reject auto-open "$token"
ln -s saved mamage-releases
reject auto-open "$token"
unlink mamage-releases
mv saved mamage-releases
if (( EUID == 0 )); then
  chown 65534 mamage-releases
  reject auto-open "$token"
  chown 0 mamage-releases
fi
unchanged

# Ordinary group write, mixed masks and a nonempty owning group are not eligible.
chmod 770 "${dirs[@]}"
acl > original
reject auto-open "$token"
unchanged
chmod 700 "${dirs[@]}"
setfacl -m u:65534:rwx,d:u:65534:rwx "${dirs[@]}"
setfacl -m g:65533:r-x,d:g:65533:r-x mamage-deploy/releases
setfacl -m m::r-x mamage-releases
acl > original
reject auto-open "$token"
unchanged
setfacl -m g::r-x,m::rwx mamage-releases
acl > original
reject auto-open "$token"
unchanged
setfacl -m g::---,m::rwx mamage-releases
acl > original
touch "$lock"
reject open
reject auto-open "$token"
unlink "$lock"
for cycle in 1 2; do
  window open
  # Older manual snapshots could inherit 0660 files inside the private directory.
  if (( cycle == 2 )); then chmod 660 "$state/ids" "$state/before"; fi
  reject open
  reject auto-open "$token"
  reject auto-close "$token"
  test "$(stat -c %a mamage-releases)" = 750
  setfacl -m d:u:65534:r-x mamage-releases
  reject close
  setfacl -m d:u:65534:rwx mamage-releases
  touch "$lock"
  reject close
  unlink "$lock"
  window close
  unchanged
done

sed 's/^mask::rwx$/mask::r-x/' original > restricted
# Distinguish an ACL tool error before writing from an error after writing.
(
  setfacl() { return 1; }
  export -f setfacl
  reject auto-open "$token"
)
unchanged
(
  setfacl() { command setfacl "$@"; return 1; }
  export -f setfacl
  reject auto-open "$token"
)
cmp restricted <(acl)
reject auto-close "$other"
expect closed auto-close "$token"
unchanged

expect opened auto-open "$token"
cmp restricted <(acl)
reject auto-open "$token"
reject auto-open "$other"
reject open
reject close
reject auto-close "$other"
touch "$lock"
reject auto-close "$token"
unlink "$lock"
( flock -n 8; reject auto-close "$token" ) 8<.
chmod 750 "$state"
reject auto-close "$token"
chmod 700 "$state"
if (( EUID == 0 )); then
  chown 65534 "$state/ids"
  reject auto-close "$token"
  chown 0 "$state/ids"
fi
chmod 660 "$state/ids"
reject auto-close "$token"
chmod 600 "$state/ids"
ln "$state/ids" linked
reject auto-close "$token"
unlink linked
touch "$state/.unexpected"
reject auto-close "$token"
unlink "$state/.unexpected"
mv "$state/before" saved
ln -s ../saved "$state/before"
reject auto-close "$token"
unlink "$state/before"
cp restricted "$state/before"
chmod 600 "$state/before"
reject auto-close "$token"
cmp restricted <(acl)
mv saved "$state/before"
setfacl -m d:u:65534:r-x mamage-releases
reject auto-close "$token"
setfacl -m d:u:65534:rwx mamage-releases
mv mamage-releases saved
cp -a saved mamage-releases
reject auto-close "$token"
rmdir mamage-releases
mv saved mamage-releases
cmp restricted <(acl)
expect closed auto-close "$token"
expect absent auto-close "$token"
unchanged

# A delayed finally from the previous release cannot close the next window.
expect opened auto-open "$other"
reject auto-close "$token"
cmp restricted <(acl)
expect closed auto-close "$other"
unchanged
# Simulate interruption after setfacl restored every mask but before cleanup.
expect opened auto-open "$token"
(
  setfacl() { command setfacl "$@"; kill -TERM "$BASHPID"; }
  export -f setfacl
  reject auto-close "$token"
)
cmp original <(acl)
reject auto-close "$other"
reject close
touch "$lock"
reject auto-close "$token"
unlink "$lock"
setfacl -m d:u:65534:r-x mamage-releases
reject auto-close "$token"
setfacl -m d:u:65534:rwx mamage-releases
(
  setfacl() { return 1; }
  export -f setfacl
  expect closed auto-close "$token"
)
expect absent auto-close "$token"
unchanged
expect opened auto-open "$other"
expect closed auto-close "$other"
unchanged
echo "Window tests OK"

#!/usr/bin/env bash
set -euo pipefail
# Real Linux ACL inheritance, using a throwaway home with no application data.
here=$(cd "$(dirname "$0")" && pwd)
sandbox=$(mktemp -d)
trap 'rm -r -- "$sandbox"' EXIT
export HOME="$sandbox"
cd "$HOME"
dirs=(mamage-deploy mamage-deploy/releases mamage-releases)
mkdir -p "${dirs[@]}"
chmod 700 "${dirs[@]}"
setfacl -m u:65534:rwx,d:u:65534:rwx "${dirs[@]}"
getfacl -npE "${dirs[@]}" > original
window() { bash "$here/school-release-window.sh" "$1"; }
reject() { if window "$1" >/dev/null 2>&1; then exit 1; fi; }
touch mamage-deploy/kubernetes-release.lock
reject open
unlink mamage-deploy/kubernetes-release.lock
for cycle in 1 2; do
  window open
  reject open
  test "$(stat -c %a mamage-releases)" = 750
  setfacl -m d:u:65534:r-x mamage-releases
  reject close
  setfacl -m d:u:65534:rwx mamage-releases
  touch mamage-deploy/kubernetes-release.lock
  reject close
  unlink mamage-deploy/kubernetes-release.lock
  window close
  cmp original <(getfacl -npE "${dirs[@]}")
done
echo "Window tests OK"

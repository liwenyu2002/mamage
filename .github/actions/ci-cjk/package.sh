#!/usr/bin/env bash
set -euo pipefail

# Playwright --with-deps has just updated the runner's signed Ubuntu index.
sha=$(apt-cache show --no-all-versions fonts-noto-cjk | awk '/^SHA256: / {print $2}')
[[ $sha =~ ^[0-9a-f]{64}$ ]] || { echo "Missing CJK package digest" >&2; exit 1; }
if [[ $1 == identify ]]; then
  printf 'sha=%s\n' "$sha" >> "$GITHUB_OUTPUT"
  exit 0
fi
[[ $1 == install ]]
mkdir -p .local/ci-fonts
cd .local/ci-fonts
file=fonts-noto-cjk.deb
if [[ ! -e $file ]]; then
  apt-get -o Acquire::Retries=2 download fonts-noto-cjk
  mv fonts-noto-cjk_*_all.deb "$file"
fi
# Validate hits and misses identically before invoking the privileged installer.
[[ -f $file && ! -L $file ]]
printf '%s  %s\n' "$sha" "$file" | sha256sum --check --strict
sudo apt-get install -y --no-install-recommends "$PWD/$file"

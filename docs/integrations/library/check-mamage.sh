#!/bin/sh
# Run from the supplied PhotoStory handoff. No changes to the caller's system trust store.
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export MAMAGE_ORIGIN=https://10.1.131.37:8443
export MAMAGE_CA_FILE="$base/mamage-library-ca.crt"
test -r "$MAMAGE_CA_FILE" || { echo "未找到图库 CA 公共证书" >&2; exit 1; }
if [ "$#" -eq 0 ]; then set -- --health; fi
exec python3 "$base/example.py" "$@"

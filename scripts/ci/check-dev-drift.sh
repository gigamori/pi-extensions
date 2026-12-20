#!/usr/bin/env bash
# Compare the tracked trees of the dev repo and this public repo, ignoring the paths that
# exist or differ only on the public side (the exclude pattern below).
#   usage: bash scripts/ci/check-dev-drift.sh <dev repo> <dev ref> <public repo> <public ref>
# Prints the differing paths; exit 0 when there are none, 1 when there are, 2 on usage error.
set -euo pipefail
[ "$#" -eq 4 ] || { echo "usage: $0 <dev repo> <dev ref> <public repo> <public ref>" >&2; exit 2; }
exclude=$'^(\\.github/|scripts/ci/|(pnpm-workspace\\.yaml|pnpm-lock\\.yaml|package\\.json|README\\.md|CONTRIBUTING\\.md|SECURITY\\.md)\t)'
list() { git -C "$1" ls-tree -r "$2" | awk -F'\t' '{split($1,a," "); print $2 "\t" a[3]}' | grep -Ev "$exclude" | sort; }
a=$(mktemp); b=$(mktemp); trap 'rm -f "$a" "$b"' EXIT
list "$1" "$2" > "$a"
list "$3" "$4" > "$b"
if diff "$a" "$b" > /dev/null; then
	echo "no drift ($(wc -l < "$a") paths compared)"
	exit 0
fi
echo "drift:"
diff "$a" "$b" | grep '^[<>]' | sed 's/^</  dev only or differs:/; s/^>/  public only or differs:/'
exit 1

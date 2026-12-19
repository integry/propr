#!/usr/bin/env bash

set -euo pipefail

# Fails fast when the runner's Git cannot identify its ref backend. Closed-PR
# branch cleanup deliberately keeps a branch unless `git rev-parse
# --show-ref-format` reports `files` (Git 2.45+); older Git echoes the option
# back, so those cleanup tests fail late in the suite instead. Upgrade Git on
# the runner; do not weaken the cleanup guard. Read-only.

probe="$(mktemp -d)"
trap 'rm -rf -- "$probe"' EXIT
git init --quiet "$probe"

version="$(git --version)"
format="$(git -C "$probe" rev-parse --show-ref-format 2>&1 || true)"
echo "Runner $version; ref format: $format"

if [[ "$format" != "files" ]]; then
  echo "::error title=Runner Git too old::$version cannot report its ref format (git rev-parse --show-ref-format returned '$format', expected 'files'). Upgrade Git on this runner to 2.45 or newer." >&2
  exit 1
fi

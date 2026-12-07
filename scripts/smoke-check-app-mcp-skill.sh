#!/usr/bin/env bash
# Bundled MCP skill check for a built app image, shared by
# scripts/smoke-test-images.sh and scripts/smoke-test-preview-runtime-images.sh.
#
# The MCP server serves the `propr` operator skill through the MCP Skills
# extension from its built copy (dist/packages/api/mcp/skill/propr), which the
# root build copies from packages/cli/skill/propr. Hash every file of this
# checkout's skill inside the image, then load the skill through the built
# server module itself, so an image without the files (or with different ones)
# fails here instead of silently serving no skill.
#
# Usage: smoke-check-app-mcp-skill.sh <app-image>

set -euo pipefail

if [[ $# -ne 1 || -z "$1" ]]; then
  echo 'usage: smoke-check-app-mcp-skill.sh <app-image>' >&2
  exit 2
fi
APP_IMAGE="$1"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL_SOURCE="$REPO_ROOT/packages/cli/skill/propr"
APP_CONTEXT=/usr/src/app
SKILL_IMAGE_DIR=dist/packages/api/mcp/skill/propr

files=()
while IFS= read -r -d '' file; do files+=("$SKILL_IMAGE_DIR/${file#./}"); done \
  < <(cd "$SKILL_SOURCE" && find . -type f -print0 | LC_ALL=C sort -z)
(( ${#files[@]} )) || { echo "✗ $SKILL_SOURCE has no files" >&2; exit 1; }

expected=$(cd "$SKILL_SOURCE" && for file in "${files[@]}"; do
  printf '%s  %s\n' "$(sha256sum < "${file#"$SKILL_IMAGE_DIR"/}" | cut -d' ' -f1)" "$file"
done)
# A missing file fails sha256sum; report it like a different one.
actual=$(docker run --rm --network none --workdir "$APP_CONTEXT" --entrypoint sha256sum "$APP_IMAGE" -- "${files[@]}") || true
if [[ "$expected" != "$actual" ]]; then
  echo "✗ $APP_IMAGE does not ship packages/cli/skill/propr at $APP_CONTEXT/$SKILL_IMAGE_DIR" >&2
  diff <(echo "$expected") <(echo "$actual") >&2 || true
  exit 1
fi

docker run --rm --network none -e "EXPECTED_MCP_SKILL_DIR=$APP_CONTEXT/$SKILL_IMAGE_DIR" -e "EXPECTED_MCP_SKILL_FILES=${#files[@]}" \
  --entrypoint node "$APP_IMAGE" --input-type=module -e '
  const { bundledSkill, PROPR_SKILL_URI } = await import("/usr/src/app/dist/packages/api/mcp/skills.js");
  if (!bundledSkill) throw new Error("the built MCP server did not load the bundled skill");
  if (bundledSkill.directory !== process.env.EXPECTED_MCP_SKILL_DIR) throw new Error(`skill loaded from ${bundledSkill.directory}`);
  if (bundledSkill.entry.uri !== PROPR_SKILL_URI) throw new Error(`skill served at ${bundledSkill.entry.uri}`);
  if (bundledSkill.entry.resources.length !== Number(process.env.EXPECTED_MCP_SKILL_FILES)) throw new Error(`skill manifest lists ${bundledSkill.entry.resources.length} files`);
  console.log(`${PROPR_SKILL_URI}: ${bundledSkill.entry.resources.length} files`);
'
echo "✓ $APP_IMAGE serves the bundled propr skill from packages/cli/skill/propr"

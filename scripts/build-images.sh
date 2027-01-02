#!/usr/bin/env bash
# Build (and optionally push) all Propr production images.
#
# Usage:
#   scripts/build-images.sh                    # build all images, no push
#   scripts/build-images.sh --push             # build + push to Docker Hub
#   scripts/build-images.sh --push-only        # stage, preflight, then publish smoke-tested images
#   scripts/build-images.sh --promote-latest   # promote immutable version tags to latest
#   scripts/build-images.sh --push --dockerhub # explicit Docker Hub selector (backward compatible)
#   scripts/build-images.sh --platform linux/amd64,linux/arm64 --push  # multi-arch (app/ui/docs only)
#   scripts/build-images.sh --only app,agent   # build a subset
#   scripts/build-images.sh --sha-only --only app,ui # local full-SHA tags only (preview preparation)
#
# Note: the agent image is pinned to linux/amd64 (Debian package pins include
# amd64 binNMU suffixes), so a multi-arch --platform value cannot build the full
# image set. Build the agent with --platform linux/amd64 (or natively) and use
# multi-arch platforms only for app/ui/docs.
#
# Tags produced per image:
#   <registry>/<name>:<version>   — exact version from package.json
#   <registry>/<name>:<sha>       — full git commit SHA (docs, agent, launcher)
#   <registry>/<name>:release-<sha> — full git commit SHA for app and ui; their
#                                   bare <sha> tag is reserved for the
#                                   two-architecture preview runtime publication
#   <registry>/<name>:latest      — latest, unless PUSH_LATEST=false

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# --- Config -------------------------------------------------------------------
DOCKERHUB_NS="${DOCKERHUB_NS:-propr}"
CLAUDE_CLI_VERSION="${CLAUDE_CLI_VERSION:-2.1.357}"
CODEX_CLI_VERSION="${CODEX_CLI_VERSION:-0.180.0}"
ANTIGRAVITY_CLI_VERSION="${ANTIGRAVITY_CLI_VERSION:-1.6.7}"
ANTIGRAVITY_CLI_RELEASE_ID="${ANTIGRAVITY_CLI_RELEASE_ID:-6098544143237120}"
ANTIGRAVITY_CLI_SHA512="${ANTIGRAVITY_CLI_SHA512:-2de21550d8eebf98b21e7c5bbb430dadece3dc66a1ae021cab3feeab2fe42b76fc5729f446f4d7158f645225034b78465dcbdbcda4b7cab20500744de58fba6b}"
OPENCODE_CLI_VERSION="${OPENCODE_CLI_VERSION:-2.7.0}"
VIBE_CLI_VERSION="${VIBE_CLI_VERSION:-3.2.10}"
GROK_CLI_VERSION="${GROK_CLI_VERSION:-2.0.31}"
PI_CLI_VERSION="${PI_CLI_VERSION:-1.12.0}"
# Keep this default identical to the ARG default in Dockerfile.agent: only the
# Dockerfile literal participates in the agent bundle content hash, so a
# mismatch here would ship a different Agent Tank build under an existing tag.
# `assert_agent_tank_version_matches_pin` enforces that, including for an
# environment override, rather than trusting the convention.
AGENT_TANK_CLI_VERSION="${AGENT_TANK_CLI_VERSION:-0.11.0}"
PUSH_LATEST="${PUSH_LATEST:-true}"

VERSION="$(node -p "require('./package.json').version")"
GIT_SHA="${GIT_SHA:-$(git rev-parse HEAD 2>/dev/null || echo 'nogit')}"
BUILD_DATE="${BUILD_DATE:-$(git show -s --format=%cI HEAD 2>/dev/null || date -u +'%Y-%m-%dT%H:%M:%SZ')}"
# `dev` for the nightly development build of main (.github/workflows/dev-app-image.yml, #4119);
# every other build is a release (or a preview of one).
PROPR_BUILD_CHANNEL="${PROPR_BUILD_CHANNEL:-stable}"
if [[ "$PROPR_BUILD_CHANNEL" != stable && "$PROPR_BUILD_CHANNEL" != dev ]]; then
  echo "PROPR_BUILD_CHANNEL must be stable or dev; got '$PROPR_BUILD_CHANNEL'" >&2
  exit 1
fi
IMAGE_SOURCE="${IMAGE_SOURCE:-https://github.com/integry/propr}"
IMAGE_URL="${IMAGE_URL:-https://github.com/integry/propr}"
PACKAGE_LICENSE="$(node -p "require('./package.json').license || 'Apache-2.0'")"
IMAGE_LICENSES="${IMAGE_LICENSES:-$PACKAGE_LICENSE}"

AGENT_BUNDLE_CONTENT_FILES=(
  Dockerfile.agent
  packages/cli/src/commands/runnerCommands.ts
  packages/cli/src/commands/runnerDialOutCommands.ts
  packages/cli/src/runner/attach.ts
  packages/cli/src/runner/backend.ts
  packages/cli/src/runner/dialOut.ts
  packages/cli/src/runner/dockerBackend.ts
  packages/cli/src/runner/egress.ts
  packages/cli/src/runner/forwardSidecar.ts
  packages/cli/src/runner/joinConfig.ts
  packages/cli/src/runner/processBackend.ts
  packages/cli/src/runner/runner.ts
  packages/cli/src/runner/runtimeImages.ts
  packages/cli/src/runner/serviceInstall.ts
  packages/cli/src/runner/spool.ts
  packages/cli/src/runner/stdioChannel.ts
  packages/cli/src/runner/transientSpool.ts
  packages/cli/src/utils/positiveInteger.ts
  packages/shared/src/agentRunDocker.ts
  packages/shared/src/agentRunners.ts
  packages/shared/src/claudeCodeConnectors.ts
  packages/shared/src/computeUsageParsers.ts
  packages/shared/src/egressAllowlist.ts
  packages/shared/src/egressBridge.ts
  packages/shared/src/egressConnect.ts
  packages/shared/src/egressProxy.ts
  packages/shared/src/egressStats.ts
  packages/shared/src/pluginRunnerProviders.ts
  packages/shared/src/remoteRunners.ts
  packages/shared/src/runnerEgress.ts
  packages/shared/src/runnerExports.ts
  packages/shared/src/runnerProtocol.ts
  packages/shared/src/runnerTransport.ts
  packages/shared/src/tarArchive.ts
  packages/cli/src/agentRunner.ts
  scripts/agent-entrypoint.sh
  scripts/agent-tank-runtime.mjs
  patches/agent-tank-0.11.0.patch
  scripts/claude-entrypoint.sh
  scripts/codex-entrypoint.sh
  scripts/antigravity-entrypoint.sh
  scripts/opencode-entrypoint.sh
  scripts/opencode-credentials.py
  scripts/privileged-post-task.sh
  scripts/task-file-transfer.py
  scripts/oauth_refresh_policy.py
  scripts/propr-pnpm-seed-consumer.cjs
  scripts/opencode-run.sh
  scripts/vibe-entrypoint.sh
  scripts/vibe-prompt-file-runner.py
  scripts/grok-entrypoint.sh
  scripts/pi-entrypoint.sh
  scripts/pi-credentials.py
  scripts/gh-wrapper.sh
  scripts/extension-stdio-bridge.mjs
  NOTICE
  THIRD_PARTY_LICENSES.md
)

# The bundled Agent Tank version reaches the agent bundle tag only through the
# `ARG AGENT_TANK_CLI_VERSION` literal in Dockerfile.agent, via the content hash
# above - unlike the agent CLI versions, it is not part of the version matrix,
# and the runtime tag generator (packages/core/src/agents/version) does not know
# about it at all. An override therefore installs a different Agent Tank binary
# and stamps a different image label while producing the byte-identical tag, so
# existing installs would keep a different binary under a supposedly
# version-specific tag. Refuse to build rather than publish that.
assert_agent_tank_version_matches_pin() {
  local -a pins=()
  while IFS= read -r pin; do pins+=("$pin"); done \
    < <(sed -n 's/^ARG AGENT_TANK_CLI_VERSION=\([^[:space:]]\{1,\}\)$/\1/p' Dockerfile.agent)

  if [[ ${#pins[@]} -eq 0 ]]; then
    echo "Dockerfile.agent must pin ARG AGENT_TANK_CLI_VERSION." >&2
    exit 1
  fi

  for pin in "${pins[@]}"; do
    if [[ "$pin" != "$AGENT_TANK_CLI_VERSION" ]]; then
      echo "AGENT_TANK_CLI_VERSION=$AGENT_TANK_CLI_VERSION does not match the Dockerfile.agent pin ($pin)." >&2
      echo "The bundled Agent Tank version only reaches the agent bundle tag through that Dockerfile literal," >&2
      echo "so building with an override would ship a different Agent Tank binary under an unchanged tag." >&2
      echo "Bump ARG AGENT_TANK_CLI_VERSION in Dockerfile.agent (every stage) and the default in this script instead." >&2
      exit 1
    fi
  done
}

resolve_agent_bundle_tag() {
  CLAUDE_CLI_VERSION="$CLAUDE_CLI_VERSION" \
  CODEX_CLI_VERSION="$CODEX_CLI_VERSION" \
  ANTIGRAVITY_CLI_VERSION="$ANTIGRAVITY_CLI_VERSION" \
  OPENCODE_CLI_VERSION="$OPENCODE_CLI_VERSION" \
  VIBE_CLI_VERSION="$VIBE_CLI_VERSION" \
  GROK_CLI_VERSION="$GROK_CLI_VERSION" \
  PI_CLI_VERSION="$PI_CLI_VERSION" \
    node --input-type=module -e '
      import crypto from "node:crypto";
      import fs from "node:fs";
      const types = ["claude", "codex", "antigravity", "opencode", "vibe", "pi", "grok"];
      const versions = Object.fromEntries(types.map(type => [
        type,
        process.env[`${type.toUpperCase()}_CLI_VERSION`]
      ]));
      const content = crypto.createHash("sha256");
      for (const file of process.argv.slice(1)) {
        if (fs.existsSync(file)) content.update(fs.readFileSync(file, "utf8"));
      }
      const contentHash = content.digest("hex").slice(0, 6);
      const matrix = types.map(type => `${type}=${versions[type]}`).join("\n");
      const matrixHash = crypto.createHash("sha256").update(matrix).digest("hex").slice(0, 12);
      process.stdout.write(`bundle-${matrixHash}-${contentHash}`);
    ' "${AGENT_BUNDLE_CONTENT_FILES[@]}"
}

AGENT_BUNDLE_TAG=""

# --- Arg parsing --------------------------------------------------------------
PUSH=false
PUSH_ONLY=false
PROMOTE_LATEST=false
SHA_ONLY=false
PLATFORM=""   # empty = native platform
ONLY=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --push) PUSH=true; shift ;;
    --push-only) PUSH=true; PUSH_ONLY=true; shift ;;
    --promote-latest) PROMOTE_LATEST=true; shift ;;
    --sha-only) SHA_ONLY=true; shift ;;
    --dockerhub) shift ;;
    --ghcr)
      echo "GHCR publishing is no longer supported; Docker Hub is ProPR's release registry." >&2
      exit 1
      ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --only) ONLY="$2"; shift 2 ;;
    -h|--help) sed -n '3,25p' "$0"; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if $PROMOTE_LATEST && { $PUSH || $PUSH_ONLY || [[ -n "$PLATFORM" ]]; }; then
  echo "--promote-latest cannot be combined with build or push options" >&2
  exit 1
fi
if $SHA_ONLY && { $PUSH || $PUSH_ONLY || $PROMOTE_LATEST; }; then
  echo "--sha-only is a local-build safety mode and cannot publish or promote images" >&2
  exit 1
fi
if $SHA_ONLY; then
  PUSH_LATEST=false
  if [[ ! "$GIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "--sha-only requires a full lowercase 40-character Git commit SHA; got '$GIT_SHA'" >&2
    exit 1
  fi
fi
if { $PUSH || $PROMOTE_LATEST; } && [[ ! "$GIT_SHA" =~ ^[0-9a-f]{40,64}$ ]]; then
  echo "Publishing requires a full Git commit SHA; got '$GIT_SHA'" >&2
  exit 1
fi

# --- Image definitions --------------------------------------------------------
# Each entry: <logical-name>|<dockerfile>|<context>
IMAGES=(
  "app|docker/Dockerfile.app.prod|."
  "ui|propr-ui/Dockerfile|."
  "docs|docs/Dockerfile|./docs"
  "agent|Dockerfile.agent|."
)

should_build() {
  [[ -z "$ONLY" ]] && return 0
  IFS=',' read -ra SELECTED <<< "$ONLY"
  for s in "${SELECTED[@]}"; do
    [[ "$s" == "$1" ]] && return 0
  done
  return 1
}

# --- Derive tags --------------------------------------------------------------
repositories_for() {
  local name="$1"
  printf '%s\n' "$DOCKERHUB_NS/$name"
}

# The commit-scoped immutable tag of one image. A release builds app and ui for
# linux/amd64 only, while the desktop previews and the preview CLI bundle need
# propr/app:<sha> and propr/ui:<sha> to be the two-architecture manifest that
# Preview Runtime Images publishes (and that shipped runtimes pin as
# propr/app:<sha>@sha256:...). So a release names its app/ui commit tag
# release-<sha> and never writes the bare SHA tag of those two repositories.
# The managed agent is linux/amd64-only in both flows, so it keeps the bare SHA,
# as do docs and the launcher, which have no preview counterpart. --sha-only
# (preview preparation) keeps the bare SHA: that is the tag being prepared.
commit_tag_for() {
  local name="$1"
  if ! $SHA_ONLY && [[ "$name" == app || "$name" == ui ]]; then
    printf 'release-%s\n' "$GIT_SHA"
  else
    printf '%s\n' "$GIT_SHA"
  fi
}

tags_for() {
  local name="$1" repository
  local -a tags=()
  while IFS= read -r repository; do
    if ! $SHA_ONLY; then
      tags+=("$repository:$VERSION")
    fi
    tags+=("$repository:$(commit_tag_for "$name")")
    if ! $SHA_ONLY && [[ "$PUSH_LATEST" == "true" ]]; then
      tags+=("$repository:latest")
    fi
    if ! $SHA_ONLY && [[ "$name" == "agent" ]]; then
      tags+=("$repository:$AGENT_BUNDLE_TAG")
    fi
  done < <(repositories_for "$name")
  printf '%s\n' "${tags[@]}"
}

candidate_ref_for() {
  printf '%s:reconcile-%s\n' "$1" "$GIT_SHA"
}

immutable_suffixes_for() {
  local name="$1"
  commit_tag_for "$name"
  if ! $SHA_ONLY; then
    printf '%s\n' "$VERSION"
    [[ "$name" == "agent" ]] && printf '%s\n' "$AGENT_BUNDLE_TAG"
  fi
}

manifest_ns() {
  if [[ -n "${MANIFEST_NS:-}" ]]; then
    echo "$MANIFEST_NS"
  else
    echo "$DOCKERHUB_NS"
  fi
}

manifest_prefix() {
  if [[ -n "${MANIFEST_PREFIX:-}" ]]; then
    echo "$MANIFEST_PREFIX"
  else
    echo ""
  fi
}

image_title() {
  case "$1" in
    app) echo "ProPR App" ;;
    ui) echo "ProPR Web UI" ;;
    docs) echo "ProPR Docs" ;;
    agent) echo "ProPR Agent Runtime" ;;
    launcher) echo "ProPR Launcher" ;;
    *) echo "ProPR $1" ;;
  esac
}

image_description() {
  case "$1" in
    app) echo "Backend service image for ProPR daemon, workers, and API roles." ;;
    ui) echo "Static web UI image for operating ProPR." ;;
    docs) echo "Static documentation site image for ProPR." ;;
    agent) echo "Unified Claude, Codex, Antigravity, OpenCode, and Vibe execution container for ProPR agent runs." ;;
    launcher) echo "Single-command launcher that starts and manages the ProPR Docker stack." ;;
    *) echo "ProPR production image." ;;
  esac
}

inspect_remote_digest() {
  local ref="$1" output digest
  if ! output="$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest.Digest}}' 2>&1)"; then
    if grep -Eqi 'manifest unknown|no such manifest|(^|: )not found([[:space:]]|$)' <<< "$output" \
      && ! grep -Eqi 'unauthorized|denied|insufficient_scope|authorization' <<< "$output"; then
      return 1
    fi
    echo "Failed to inspect remote image $ref:" >&2
    echo "$output" >&2
    return 2
  fi

  if ! digest="$(node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => {
      const digest = JSON.parse(input);
      if (!/^sha256:[0-9a-f]{64}$/.test(digest || "")) process.exit(1);
      process.stdout.write(digest);
    });
  ' <<< "$output")"; then
    echo "Registry returned an invalid manifest digest for $ref" >&2
    return 2
  fi
  printf '%s\n' "$digest"
}

copy_remote_digest() {
  local repository="$1" target="$2" digest="$3" published_digest
  echo "  publishing $target from $repository@$digest"
  docker buildx imagetools create --prefer-index=false --tag "$target" "$repository@$digest"
  if ! published_digest="$(inspect_remote_digest "$target")" \
    || [[ "$published_digest" != "$digest" ]]; then
    echo "Published digest for $target does not match source artifact $digest" >&2
    return 1
  fi
}

reconcile_immutable_tag() {
  local repository="$1" target="$2" rebuilt_digest="$3" existing_digest status
  if existing_digest="$(inspect_remote_digest "$target")"; then
    if [[ "$existing_digest" != "$rebuilt_digest" ]]; then
      echo "Refusing to overwrite immutable image tag $target" >&2
      echo "  existing digest: $existing_digest" >&2
      echo "  rebuilt digest:  $rebuilt_digest" >&2
      return 1
    fi
    echo "  keeping $target (digest already matches rebuilt artifact)"
    return 0
  else
    status=$?
    [[ $status -eq 1 ]] || return "$status"
  fi
  copy_remote_digest "$repository" "$target" "$rebuilt_digest"
}

reconcile_repository() {
  local name="$1" repository="$2" rebuilt_digest="$3" suffix
  while IFS= read -r suffix; do
    reconcile_immutable_tag "$repository" "$repository:$suffix" "$rebuilt_digest" || return
  done < <(immutable_suffixes_for "$name")
  if [[ "$PUSH_LATEST" == "true" ]]; then
    copy_remote_digest "$repository" "$repository:latest" "$rebuilt_digest"
  fi
}

verify_local_release_image() {
  local name="$1" repository source_ref
  while IFS= read -r repository; do
    source_ref="$repository:$VERSION"
    if ! docker image inspect "$source_ref" >/dev/null 2>&1; then
      echo "Refusing to publish missing local image $source_ref; build and smoke-test it first" >&2
      return 1
    fi
  done < <(repositories_for "$name")
}

stage_candidate_image() {
  local name="$1" repository source_ref candidate_ref existing_digest status
  while IFS= read -r repository; do
    source_ref="$repository:$VERSION"
    candidate_ref="$(candidate_ref_for "$repository")"
    if existing_digest="$(inspect_remote_digest "$candidate_ref")"; then
      echo "  keeping previously staged reconciliation artifact $candidate_ref ($existing_digest)"
      continue
    else
      status=$?
      [[ $status -eq 1 ]] || return "$status"
    fi
    docker tag "$source_ref" "$candidate_ref"
    echo "  pushing non-consumer reconciliation tag $candidate_ref"
    docker push "$candidate_ref"
  done < <(repositories_for "$name")
}

preflight_immutable_tag() {
  local target="$1" rebuilt_digest="$2" existing_digest status
  if existing_digest="$(inspect_remote_digest "$target")"; then
    if [[ "$existing_digest" != "$rebuilt_digest" ]]; then
      echo "Refusing to overwrite immutable image tag $target" >&2
      echo "  existing digest: $existing_digest" >&2
      echo "  rebuilt digest:  $rebuilt_digest" >&2
      return 1
    fi
    return 0
  else
    status=$?
    [[ $status -eq 1 ]] || return "$status"
  fi
}

declare -A PREFLIGHTED_CANDIDATE_DIGESTS=()

preflight_candidate_image() {
  local name="$1" repository candidate_ref staged_digest authoritative_digest suffix
  local existing_digest status
  while IFS= read -r repository; do
    candidate_ref="$(candidate_ref_for "$repository")"
    if ! staged_digest="$(inspect_remote_digest "$candidate_ref")"; then
      echo "Unable to resolve staged artifact digest from $candidate_ref" >&2
      return 1
    fi
    # The commit tag (full SHA, or release-<full SHA> for app/ui) is the only
    # consumer tag that can safely identify an artifact for this exact source
    # revision. A version tag on its own may be a collision from a different
    # commit, so it must never override staging.
    if authoritative_digest="$(inspect_remote_digest "$repository:$(commit_tag_for "$name")")"; then
      if [[ "$authoritative_digest" != "$staged_digest" ]]; then
        echo "  reusing existing immutable artifact for $repository ($authoritative_digest)"
        echo "  staged retry artifact differs ($staged_digest); immutable tags will not be overwritten"
      fi
    else
      status=$?
      [[ $status -eq 1 ]] || return "$status"
      authoritative_digest="$staged_digest"
    fi
    while IFS= read -r suffix; do
      if existing_digest="$(inspect_remote_digest "$repository:$suffix")"; then
        if [[ "$existing_digest" != "$authoritative_digest" ]]; then
          echo "Existing immutable image tags disagree for $repository" >&2
          echo "  expected digest: $authoritative_digest" >&2
          echo "  $repository:$suffix: $existing_digest" >&2
          return 1
        fi
      else
        status=$?
        [[ $status -eq 1 ]] || return "$status"
      fi
    done < <(immutable_suffixes_for "$name")
    while IFS= read -r suffix; do
      preflight_immutable_tag "$repository:$suffix" "$authoritative_digest" || return
    done < <(immutable_suffixes_for "$name")
    PREFLIGHTED_CANDIDATE_DIGESTS["$repository"]="$authoritative_digest"
  done < <(repositories_for "$name")
}

publish_candidate_image() {
  local name="$1" repository rebuilt_digest
  while IFS= read -r repository; do
    rebuilt_digest="${PREFLIGHTED_CANDIDATE_DIGESTS[$repository]:-}"
    if [[ -z "$rebuilt_digest" ]]; then
      echo "Refusing to publish $repository without a preflighted staged artifact digest" >&2
      return 1
    fi
    reconcile_repository "$name" "$repository" "$rebuilt_digest" || return
  done < <(repositories_for "$name")
}

PROMOTION_REPOSITORIES=()
PROMOTION_TARGETS=()
PROMOTION_DIGESTS=()
PROMOTION_PRIOR_DIGESTS=()

prepare_latest_promotions() {
  local entry name dockerfile context repository version_ref sha_ref target
  local version_digest sha_digest prior_digest status
  local -a published_images=("${IMAGES[@]}" "launcher|docker/Dockerfile.launcher|.")
  for entry in "${published_images[@]}"; do
    IFS='|' read -r name dockerfile context <<< "$entry"
    should_build "$name" || continue
    while IFS= read -r repository; do
      version_ref="$repository:$VERSION"
      sha_ref="$repository:$(commit_tag_for "$name")"
      target="$repository:latest"
      if ! version_digest="$(inspect_remote_digest "$version_ref")"; then
        echo "Cannot promote latest because immutable release image $version_ref is unavailable" >&2
        return 1
      fi
      if ! sha_digest="$(inspect_remote_digest "$sha_ref")"; then
        echo "Cannot promote latest because immutable commit image $sha_ref is unavailable" >&2
        return 1
      fi
      if [[ "$version_digest" != "$sha_digest" ]]; then
        echo "Cannot promote $target because version and commit tags disagree" >&2
        echo "  version digest: $version_digest" >&2
        echo "  commit digest:  $sha_digest" >&2
        return 1
      fi
      prior_digest=""
      if prior_digest="$(inspect_remote_digest "$target")"; then
        :
      else
        status=$?
        [[ $status -eq 1 ]] || return "$status"
        prior_digest=""
        echo "  warning: $target has no prior tag; a later promotion failure cannot remove a newly created tag with Docker buildx alone" >&2
      fi
      PROMOTION_REPOSITORIES+=("$repository")
      PROMOTION_TARGETS+=("$target")
      PROMOTION_DIGESTS+=("$version_digest")
      PROMOTION_PRIOR_DIGESTS+=("$prior_digest")
    done < <(repositories_for "$name")
  done
}

rollback_latest_promotions() {
  local count="$1" index prior_digest rollback_incomplete=false
  echo "Latest promotion failed; restoring previously published latest tags" >&2
  for ((index = count - 1; index >= 0; index--)); do
    prior_digest="${PROMOTION_PRIOR_DIGESTS[$index]}"
    if [[ -z "$prior_digest" ]]; then
      echo "  NON-ATOMIC PROMOTION: ${PROMOTION_TARGETS[$index]} had no prior tag and may now remain published; delete that tag through the registry before retrying if its digest changed" >&2
      rollback_incomplete=true
      continue
    fi
    if ! copy_remote_digest \
      "${PROMOTION_REPOSITORIES[$index]}" \
      "${PROMOTION_TARGETS[$index]}" \
      "$prior_digest"; then
      echo "  failed to restore ${PROMOTION_TARGETS[$index]} to $prior_digest" >&2
      rollback_incomplete=true
    fi
  done
  if $rollback_incomplete; then
    echo "Latest-tag rollback was incomplete; registry-side reconciliation is required for the targets listed above." >&2
    return 1
  fi
  return 0
}

promote_latest_images() {
  local index
  prepare_latest_promotions || return
  for ((index = 0; index < ${#PROMOTION_TARGETS[@]}; index++)); do
    if ! copy_remote_digest \
      "${PROMOTION_REPOSITORIES[$index]}" \
      "${PROMOTION_TARGETS[$index]}" \
      "${PROMOTION_DIGESTS[$index]}"; then
      if ! rollback_latest_promotions "$((index + 1))"; then
        echo "Latest promotion ended in an explicitly non-atomic state." >&2
      fi
      return 1
    fi
  done
}

# --- Rewrite launcher manifest ------------------------------------------------
# The launcher image bakes in the image tags it should pull. Write a fresh
# manifest so the baked tags match this build.
#
# To re-pin the cloudflared tunnel image, update the literal below AND the
# matching fallbacks: DEFAULT_CLOUDFLARED_IMAGE in packages/shared/src/proprServiceUrls.ts
# and its mirror in docker/launcher/orchestrator.mjs. The manifest (regenerated
# here) is the effective source at runtime; the shared constant is only a
# fallback. orchestratorProprUrlsDrift.test.ts reconciles all three and fails if
# they diverge.
write_manifest() {
  local runtime_ns runtime_prefix
  runtime_ns="$(manifest_ns)"
  runtime_prefix="$(manifest_prefix)"
  cat > docker/launcher/manifest.json <<EOF
{
  "version": "$VERSION",
  "git_sha": "$GIT_SHA",
  "registry": "$runtime_ns",
  "images": {
    "app": "$runtime_ns/${runtime_prefix}app:$VERSION",
    "ui": "$runtime_ns/${runtime_prefix}ui:$VERSION",
    "docs": "$runtime_ns/${runtime_prefix}docs:$VERSION",
    "agent": "$runtime_ns/${runtime_prefix}agent:$VERSION",
    "redis": "redis:7-alpine",
    "cloudflared": "cloudflare/cloudflared:2024.12.2"
  }
}
EOF
  echo "  → wrote docker/launcher/manifest.json (version=$VERSION, registry=$runtime_ns/$runtime_prefix*)"
}

refresh_notices() {
  if [[ -x scripts/generate-notices.sh ]]; then
    echo ""
    ./scripts/generate-notices.sh
  fi
}

# --- Build one image ----------------------------------------------------------
build_image() {
  local name="$1" dockerfile="$2" context="$3" repository
  local -a tag_args=()
  if $PUSH && ! $PUSH_ONLY && [[ -n "$PLATFORM" && "$PLATFORM" == *,* ]]; then
    while IFS= read -r repository; do
      tag_args+=("-t" "$(candidate_ref_for "$repository")")
    done < <(repositories_for "$name")
  else
    while IFS= read -r t; do tag_args+=("-t" "$t"); done < <(tags_for "$name")
  fi

  if [[ "$name" == "agent" && -n "$PLATFORM" && "$PLATFORM" != "linux/amd64" ]]; then
    echo "Agent image builds are currently pinned to linux/amd64 because Debian package pins include amd64 binNMU suffixes." >&2
    echo "Use --platform linux/amd64 for agent builds, or build app/ui/docs separately for other platforms." >&2
    exit 1
  fi

  local -a build_args=()
  if [[ -n "$PLATFORM" ]]; then
    build_args+=("--platform" "$PLATFORM")
  fi

  case "$name" in
    app)
      build_args+=(
        "--build-arg" "GIT_SHA=$GIT_SHA"
        "--build-arg" "PROPR_BUILD_CHANNEL=$PROPR_BUILD_CHANNEL"
        "--build-arg" "PROPR_BUILD_SHA=$GIT_SHA"
        "--build-arg" "PROPR_BUILD_DATE=$BUILD_DATE"
      )
      ;;
    agent)
      build_args+=(
        "--build-arg" "CLAUDE_CLI_VERSION=$CLAUDE_CLI_VERSION"
        "--build-arg" "CODEX_CLI_VERSION=$CODEX_CLI_VERSION"
        "--build-arg" "ANTIGRAVITY_CLI_VERSION=$ANTIGRAVITY_CLI_VERSION"
        "--build-arg" "ANTIGRAVITY_CLI_RELEASE_ID=$ANTIGRAVITY_CLI_RELEASE_ID"
        "--build-arg" "ANTIGRAVITY_CLI_SHA512=$ANTIGRAVITY_CLI_SHA512"
        "--build-arg" "OPENCODE_CLI_VERSION=$OPENCODE_CLI_VERSION"
        "--build-arg" "VIBE_CLI_VERSION=$VIBE_CLI_VERSION"
        "--build-arg" "GROK_CLI_VERSION=$GROK_CLI_VERSION"
        "--build-arg" "PI_CLI_VERSION=$PI_CLI_VERSION"
        "--build-arg" "AGENT_TANK_CLI_VERSION=$AGENT_TANK_CLI_VERSION"
      )
      ;;
  esac

  build_args+=(
    "--label" "org.opencontainers.image.title=$(image_title "$name")"
    "--label" "org.opencontainers.image.description=$(image_description "$name")"
    "--label" "org.opencontainers.image.version=$VERSION"
    "--label" "org.opencontainers.image.revision=$GIT_SHA"
    "--label" "org.opencontainers.image.created=$BUILD_DATE"
    "--label" "org.opencontainers.image.source=$IMAGE_SOURCE"
    "--label" "org.opencontainers.image.url=$IMAGE_URL"
    "--label" "org.opencontainers.image.licenses=$IMAGE_LICENSES"
  )

  echo ""
  # Match the app Dockerfile label on companion dev images without changing
  # release or desktop preview metadata.
  if [[ "$PROPR_BUILD_CHANNEL" == dev && "$name" != app ]]; then
    build_args+=("--label" "dev.propr.channel=dev")
  fi

  echo "━━━ Building: $name ━━━"
  echo "  dockerfile: $dockerfile"
  echo "  context:    $context"
  for t in $(tags_for "$name"); do echo "  tag:        $t"; done

  if $PUSH && [[ -n "$PLATFORM" && "$PLATFORM" == *,* ]]; then
    # Multi-arch cannot be loaded into the local daemon. Publish only a staging
    # reference. Immutable-tag checks and publication are deferred until every
    # selected image has been staged successfully.
    docker buildx build "${build_args[@]}" --push -f "$dockerfile" "${tag_args[@]}" "$context"
  else
    docker build "${build_args[@]}" -f "$dockerfile" "${tag_args[@]}" "$context"
  fi
}

# --- Main ---------------------------------------------------------------------
assert_agent_tank_version_matches_pin
AGENT_BUNDLE_TAG="$(resolve_agent_bundle_tag)"
RELEASE_IMAGES=("${IMAGES[@]}" "launcher|docker/Dockerfile.launcher|.")

echo "Propr image build"
echo "  version:    $VERSION"
echo "  git sha:    $GIT_SHA"
echo "  docker hub: $DOCKERHUB_NS"
echo "  platform:   ${PLATFORM:-native}"
echo "  push:       $PUSH"
echo "  latest:     $PUSH_LATEST"
echo "  sha only:   $SHA_ONLY"
echo "  agent tag:  $AGENT_BUNDLE_TAG"
[[ -n "$ONLY" ]] && echo "  only:       $ONLY"

if $PROMOTE_LATEST; then
  promote_latest_images
  echo ""
  echo "✓ latest promotion complete"
  exit 0
fi

if $PUSH_ONLY; then
  # Validate every local source before the first registry mutation. Candidates
  # are intentionally non-consumer tags; all immutable consumer tags across
  # both registries are then preflighted before any are created or changed.
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && verify_local_release_image "$name"
  done
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && stage_candidate_image "$name"
  done
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && preflight_candidate_image "$name"
  done
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && publish_candidate_image "$name"
  done
  echo ""
  echo "✓ staged artifacts preflighted and published"
  exit 0
fi

refresh_notices
write_manifest

for entry in "${IMAGES[@]}"; do
  IFS='|' read -r name dockerfile context <<< "$entry"
  if should_build "$name"; then
    build_image "$name" "$dockerfile" "$context"
  else
    echo "  · skipping $name (not in --only list)"
  fi
done

# Launcher is built last so it bakes the fresh manifest above.
if should_build "launcher"; then
  build_image "launcher" "docker/Dockerfile.launcher" "."
fi

if $PUSH; then
  if [[ -z "$PLATFORM" || "$PLATFORM" != *,* ]]; then
    # Native builds remain local until every selected image has built and can be
    # validated. Only then stage all candidates, without publishing consumers.
    for entry in "${RELEASE_IMAGES[@]}"; do
      IFS='|' read -r name _dockerfile _context <<< "$entry"
      should_build "$name" && verify_local_release_image "$name"
    done
    for entry in "${RELEASE_IMAGES[@]}"; do
      IFS='|' read -r name _dockerfile _context <<< "$entry"
      should_build "$name" && stage_candidate_image "$name"
    done
  fi

  # Multi-platform builds have already pushed only their candidate references.
  # Preflight every selected repository before publishing the first consumer.
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && preflight_candidate_image "$name"
  done
  for entry in "${RELEASE_IMAGES[@]}"; do
    IFS='|' read -r name _dockerfile _context <<< "$entry"
    should_build "$name" && publish_candidate_image "$name"
  done
fi

echo ""
echo "✓ done"

#!/usr/bin/env bash
# Verify that a built Dockerfile.agent image can produce visual previews (#4115):
#   1. ffmpeg is the pinned static build (FFMPEG_STATIC_VERSION in
#      Dockerfile.agent, not Debian's package) and encodes H.264 MP4, offline;
#   2. headless Chromium starts on the image's system libraries: the pinned
#      Playwright downloads its browser (as a repository does at run time),
#      takes a one-page screenshot and records a short video, which the
#      image's ffmpeg then re-encodes to H.264 MP4.
# Nothing is written to the image; every container is removed. Step 2 needs
# network access to npm and the Playwright CDN.
#
# Usage: AGENT_TAG=propr/agent:<tag> scripts/verify-agent-image-previews.sh
#        PLAYWRIGHT_VERSION defaults to the version in package-lock.json.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_TAG="${AGENT_TAG:-propr/agent:latest}"
FFMPEG_STATIC_VERSION="$(sed -n 's/^ARG FFMPEG_STATIC_VERSION=//p' "$REPO_ROOT/Dockerfile.agent")"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-$(node -p "require('$REPO_ROOT/package-lock.json').packages['node_modules/playwright'].version")}"

if [[ ! "$PLAYWRIGHT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "PLAYWRIGHT_VERSION must be an exact version, got '$PLAYWRIGHT_VERSION'" >&2
  exit 1
fi
docker image inspect "$AGENT_TAG" >/dev/null

label="$(docker image inspect --format '{{ index .Config.Labels "dev.propr.agent.visual-previews" }}' "$AGENT_TAG")"
if [[ "$label" != "chromium-libraries,ffmpeg" ]]; then
  echo "$AGENT_TAG lacks the dev.propr.agent.visual-previews label (got '$label')" >&2
  exit 1
fi

if [[ -z "$FFMPEG_STATIC_VERSION" ]]; then
  echo "Dockerfile.agent has no ARG FFMPEG_STATIC_VERSION" >&2
  exit 1
fi

echo "▸ static ffmpeg $FFMPEG_STATIC_VERSION encodes H.264 MP4 in $AGENT_TAG"
docker run --rm --pull never --network none --env "FFMPEG_STATIC_VERSION=$FFMPEG_STATIC_VERSION" \
  --entrypoint /bin/bash "$AGENT_TAG" -euo pipefail -c '
  out="$(mktemp -d)"
  test "$(command -v ffmpeg)" = /usr/local/bin/ffmpeg
  if dpkg-query -W -f "\${Status}" ffmpeg 2>/dev/null | grep -q "install ok installed"; then
    echo "Debian ffmpeg package is installed; the image should ship only the static build" >&2
    exit 1
  fi
  ffmpeg -hide_banner -version > "$out/version"
  head -n 1 "$out/version"
  grep -qF "ffmpeg version $FFMPEG_STATIC_VERSION" "$out/version"
  ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc=duration=1:size=320x240:rate=10 \
    -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$out/check.mp4"
  test -s "$out/check.mp4"
  ffmpeg -hide_banner -loglevel error -i "$out/check.mp4" -vf fps=5,scale=160:-1 "$out/check.gif"
  test -s "$out/check.gif"
'

echo "▸ headless Chromium (Playwright $PLAYWRIGHT_VERSION) starts in $AGENT_TAG"
docker run --rm --pull never --entrypoint /bin/bash \
  --env "PLAYWRIGHT_VERSION=$PLAYWRIGHT_VERSION" \
  "$AGENT_TAG" -euo pipefail -c '
  work="$(mktemp -d)"
  cd "$work"
  npm install --prefix "$work/tools" --no-save --no-audit --no-fund "playwright@$PLAYWRIGHT_VERSION" >/dev/null
  PLAYWRIGHT_BROWSERS_PATH="$work/browsers" "$work/tools/node_modules/.bin/playwright" install chromium >/dev/null
  PLAYWRIGHT_BROWSERS_PATH="$work/browsers" NODE_PATH="$work/tools/node_modules" node <<'"'"'JS'"'"'
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 640, height: 360 }, recordVideo: { dir: "video", size: { width: 640, height: 360 } } });
    const page = await context.newPage();
    await page.setContent("<main style=\"font: 32px system-ui, sans-serif\"><h1>Agent image preview</h1><span>WWWW</span> <span>iiii</span> 🎉</main>");
    const [wide, narrow] = await page.locator("span").evaluateAll(spans => spans.map(span => span.getBoundingClientRect().width));
    assert.ok(wide > narrow, "system-ui should render with proportional glyph widths");
    await page.screenshot({ path: "screenshot.png" });
    await page.waitForTimeout(500);
    await context.close();
    console.log("video:" + await page.video().path());
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
JS
  test -s screenshot.png
  webm="$(ls video/*.webm)"
  ffmpeg -hide_banner -loglevel error -i "$webm" -c:v libx264 -pix_fmt yuv420p -movflags +faststart recording.mp4
  test -s recording.mp4
  echo "screenshot $(stat -c %s screenshot.png) bytes, recording $(stat -c %s recording.mp4) bytes"
'

echo "✓ $AGENT_TAG can produce image and video previews"

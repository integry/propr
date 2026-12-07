/**
 * `propr doctor`: whether the local agent image can produce visual previews
 * (#4115). Headless Chromium needs its system libraries for screenshots and
 * recordings, and ffmpeg encodes H.264 MP4/GIF and shrinks recordings under
 * the publication caps. Without them a run finishes but publishes no previews,
 * so this check names what is missing instead of previews silently going
 * missing. It runs the image with networking disabled and never downloads a
 * browser: repositories install their own Playwright build at run time.
 */

import type { DockerCommandResult } from "../orchestrator/types.js";

type CheckStatus = "ok" | "warn" | "fail";

export interface VisualPreviewToolsCheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  group: "Images";
  fix?: string;
}

export const VISUAL_PREVIEW_TOOLS_CHECK_NAME = "Visual preview tools";

/** A sample of Chromium's library list covering each package group Dockerfile.agent installs. */
export const CHROMIUM_PROBE_LIBRARIES = [
  "libnss3.so", "libnspr4.so", "libgbm.so.1", "libdrm.so.2", "libX11.so.6",
  "libxkbcommon.so.0", "libatk-bridge-2.0.so.0", "libasound.so.2", "libcups.so.2", "libpango-1.0.so.0",
];

/** POSIX sh run in the agent image; prints `missing-libraries:<names>` and `ffmpeg=<status>`. */
export const VISUAL_PREVIEW_PROBE_SCRIPT = [
  "cached=\"$(ldconfig -p 2>/dev/null | awk 'NR > 1 { print $1 }')\"",
  "missing=",
  `for lib in ${CHROMIUM_PROBE_LIBRARIES.join(" ")}; do printf '%s\\n' "$cached" | grep -qxF "$lib" || missing="$missing $lib"; done`,
  "echo \"missing-libraries:$missing\"",
  "out=\"$(mktemp)\"",
  "if command -v ffmpeg >/dev/null 2>&1 && ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc=duration=1:size=64x64:rate=5 -c:v libx264 -pix_fmt yuv420p -f mp4 -y \"$out\" >/dev/null 2>&1 && [ -s \"$out\" ]; then echo ffmpeg=available; "
    + "elif command -v ffmpeg >/dev/null 2>&1; then echo ffmpeg=no-h264; else echo ffmpeg=missing; fi",
  "rm -f \"$out\"",
].join("\n");

export function visualPreviewProbeArgs(image: string): string[] {
  return ["run", "--rm", "--pull", "never", "--network", "none", "--memory", "512m", "--entrypoint", "/bin/sh", image, "-c", VISUAL_PREVIEW_PROBE_SCRIPT];
}

const FIX = "Pull the current agent image (`propr images pull`). A custom agent image needs Chromium's system libraries (the list in Dockerfile.agent) and ffmpeg with libx264 for previews.";

/** Reads the probe output into a doctor result. */
export function visualPreviewToolsResult(image: string, run: Pick<DockerCommandResult, "status" | "stdout" | "stderr">): VisualPreviewToolsCheckResult {
  const stdout = run.stdout ?? "";
  const libraries = /^missing-libraries:(.*)$/m.exec(stdout);
  const ffmpeg = /^ffmpeg=(available|no-h264|missing)$/m.exec(stdout)?.[1];
  if (run.status !== 0 || !libraries || !ffmpeg) {
    const reason = (run.stderr ?? "").trim().split("\n").pop() || `exit ${run.status ?? "unknown"}`;
    return { name: VISUAL_PREVIEW_TOOLS_CHECK_NAME, status: "warn", group: "Images",
      detail: `could not probe ${image} for Chromium libraries and ffmpeg (${reason})`, fix: FIX };
  }
  const missing = libraries[1].trim().split(/\s+/).filter(Boolean);
  const problems = [
    ...(missing.length ? [`headless Chromium cannot start (missing ${missing.join(", ")}): no screenshots or recordings`] : []),
    ...(ffmpeg === "missing" ? ["ffmpeg is not installed: recordings cannot be encoded as MP4 or GIF"] : []),
    ...(ffmpeg === "no-h264" ? ["ffmpeg cannot encode H.264 MP4: recordings stay WebM at best"] : []),
  ];
  if (!problems.length) {
    return { name: VISUAL_PREVIEW_TOOLS_CHECK_NAME, status: "ok", group: "Images",
      detail: `${image} has Chromium's system libraries and ffmpeg (image and video previews)` };
  }
  return { name: VISUAL_PREVIEW_TOOLS_CHECK_NAME, status: "warn", group: "Images", detail: `${image}: ${problems.join("; ")}`, fix: FIX };
}

export async function checkVisualPreviewTools(
  image: string,
  docker: (args: string[], opts?: { timeout?: number; signal?: AbortSignal }) => Promise<DockerCommandResult>,
  signal?: AbortSignal,
): Promise<VisualPreviewToolsCheckResult> {
  return visualPreviewToolsResult(image, await docker(visualPreviewProbeArgs(image), { timeout: 60_000, signal }));
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHROMIUM_PROBE_LIBRARIES, VISUAL_PREVIEW_PROBE_SCRIPT, visualPreviewProbeArgs, visualPreviewToolsResult } from "./visualPreviewToolsCheck.js";

const IMAGE = "propr/agent:0.9.5";

function installProbeUtilities(bin: string) {
  // Allow the shell's ordinary helpers, but never discover host ffmpeg or ldconfig.
  for (const tool of ["awk", "grep", "mktemp", "rm"]) {
    const executable = execFileSync("/bin/sh", ["-c", 'command -p -v "$1"', "sh", tool], { encoding: "utf8" }).trim();
    symlinkSync(executable, join(bin, tool));
  }
}

function runProbe(bin: string) {
  const result = spawnSync("/bin/sh", ["-c", VISUAL_PREVIEW_PROBE_SCRIPT], { env: { PATH: bin }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

test("an agent image with Chromium's libraries and ffmpeg passes", () => {
  const result = visualPreviewToolsResult(IMAGE, { status: 0, stdout: "missing-libraries:\nffmpeg=available\n", stderr: "" });
  assert.equal(result.status, "ok");
  assert.equal(result.fix, undefined);
  assert.match(result.detail, /image and video previews/);
});

test("missing Chromium libraries or ffmpeg warn with what is missing and how to fix it", () => {
  const noChromium = visualPreviewToolsResult(IMAGE, { status: 0, stdout: "missing-libraries: libnss3.so libgbm.so.1\nffmpeg=available\n", stderr: "" });
  assert.equal(noChromium.status, "warn");
  assert.match(noChromium.detail, /headless Chromium cannot start \(missing libnss3\.so, libgbm\.so\.1\)/);
  assert.doesNotMatch(noChromium.detail, /ffmpeg/);
  assert.match(noChromium.fix ?? "", /propr images pull/);

  const noFfmpeg = visualPreviewToolsResult(IMAGE, { status: 0, stdout: "missing-libraries:\nffmpeg=missing\n", stderr: "" });
  assert.equal(noFfmpeg.status, "warn");
  assert.match(noFfmpeg.detail, /ffmpeg is not installed/);
  assert.doesNotMatch(noFfmpeg.detail, /Chromium/);

  const noH264 = visualPreviewToolsResult(IMAGE, { status: 0, stdout: "missing-libraries:\nffmpeg=no-h264\n", stderr: "" });
  assert.match(noH264.detail, /cannot encode H\.264/);
});

test("a probe that fails or prints nothing usable warns instead of passing", () => {
  const failed = visualPreviewToolsResult(IMAGE, { status: 125, stdout: "", stderr: "docker: Error response from daemon: oci runtime error\n" });
  assert.equal(failed.status, "warn");
  assert.match(failed.detail, /could not probe .*oci runtime error/);
  assert.equal(visualPreviewToolsResult(IMAGE, { status: 0, stdout: "claude version 1.2.3\n", stderr: "" }).status, "warn");
});

test("the probe runs the image offline without pulling it", () => {
  const args = visualPreviewProbeArgs(IMAGE);
  assert.deepEqual(args.slice(0, 6), ["run", "--rm", "--pull", "never", "--network", "none"]);
  assert.deepEqual(args.slice(-4), ["/bin/sh", IMAGE, "-c", VISUAL_PREVIEW_PROBE_SCRIPT]);
});

test("the probe script reports missing libraries and ffmpeg from the image's own tools", () => {
  const bin = mkdtempSync(join(tmpdir(), "propr-preview-probe-"));
  try {
    installProbeUtilities(bin);
    const present = CHROMIUM_PROBE_LIBRARIES.filter((lib) => lib !== "libgbm.so.1");
    writeFileSync(join(bin, "ldconfig"), `#!/bin/sh\necho "${present.length} libs found in cache"\n${present.map((lib) => `printf '\\t%s (libc6,x86-64) => /lib/%s\\n' ${lib} ${lib}`).join("\n")}\n`);
    chmodSync(join(bin, "ldconfig"), 0o755);
    const run = (withFfmpeg: boolean) => {
      if (withFfmpeg) {
        writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\nfor last; do :; done\nprintf x > \"$last\"\n");
        chmodSync(join(bin, "ffmpeg"), 0o755);
      } else rmSync(join(bin, "ffmpeg"), { force: true });
      return runProbe(bin);
    };
    assert.equal(run(true), "missing-libraries: libgbm.so.1\nffmpeg=available\n");
    assert.equal(run(false), "missing-libraries: libgbm.so.1\nffmpeg=missing\n");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("the probe checks every Chromium library, not a sample: a missing libXcomposite is reported", () => {
  for (const lib of ["libXcomposite.so.1", "libXdamage.so.1", "libXrandr.so.2", "libatspi.so.0", "libexpat.so.1", "libudev.so.1"]) {
    assert.ok(CHROMIUM_PROBE_LIBRARIES.includes(lib), `expected the probe to check ${lib}`);
  }
  const bin = mkdtempSync(join(tmpdir(), "propr-preview-probe-"));
  try {
    installProbeUtilities(bin);
    const present = CHROMIUM_PROBE_LIBRARIES.filter((lib) => lib !== "libXcomposite.so.1");
    writeFileSync(join(bin, "ldconfig"), `#!/bin/sh\necho "${present.length} libs found in cache"\n${present.map((lib) => `printf '\\t%s (libc6,x86-64) => /lib/%s\\n' ${lib} ${lib}`).join("\n")}\n`);
    chmodSync(join(bin, "ldconfig"), 0o755);
    writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\nfor last; do :; done\nprintf x > \"$last\"\n");
    chmodSync(join(bin, "ffmpeg"), 0o755);
    const stdout = runProbe(bin);
    assert.equal(stdout, "missing-libraries: libXcomposite.so.1\nffmpeg=available\n");
    const result = visualPreviewToolsResult(IMAGE, { status: 0, stdout, stderr: "" });
    assert.equal(result.status, "warn");
    assert.match(result.detail, /missing libXcomposite\.so\.1/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

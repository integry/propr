import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";
import { DockerRunnerBackend } from "./dockerBackend.js";
import { probeRestrictedNetwork } from "./egress.js";

test("the enrolment probe requires both the HTTP challenge and an explicit proxy denial", async () => {
  let directory = "";
  const backend = new DockerRunnerBackend(async args => {
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert.ok(args.includes("--rm"));
    const mount = args[args.indexOf("-v") + 1];
    assert.match(mount, /:\/run\/propr-egress:ro$/);
    directory = mount.split(":")[0];
    // Run the container script locally with the bind source substituted. Reap the
    // bridge explicitly here since the test has no container PID namespace.
    const script = args.at(-1)!.replaceAll("/run/propr-egress", directory)
      .replace("exec node -e", "trap 'kill $! 2>/dev/null || true' EXIT\nnode -e");
    await promisify(execFile)("/bin/bash", ["-c", script], { timeout: 15000 });
    return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
  });
  assert.equal(await probeRestrictedNetwork(backend, "test-agent"), true);
  assert.equal(existsSync(directory), false);

  // A backend returning success without actually crossing the socket must fail.
  const ignoredMount = new DockerRunnerBackend(async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: "" }));
  assert.equal(await probeRestrictedNetwork(ignoredMount, "test-agent"), false);
  const failed = new DockerRunnerBackend(async () => { throw new Error("unusable socket"); });
  assert.equal(await probeRestrictedNetwork(failed, "test-agent"), false);
});

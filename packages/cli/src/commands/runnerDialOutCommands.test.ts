import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Command } from "commander";
import { createRunnerCommand } from "./runnerCommands.js";
import { readRunnerStatus } from "./runnerDialOutCommands.js";
import { readRunnerConfig, runnerKeyPath, runnerStatusPath, writePrivateFile } from "../runner/joinConfig.js";
import { runnerServiceDefinition, RUNNER_REFUSED_EXIT_CODE } from "../runner/serviceInstall.js";

const hostKey = String(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));

function fakeEnrolment(calls: Array<{ url: string; body: { token: string; publicKey: string } }>): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ runnerId: "build-box", hostKey, hostKeyFingerprint: "SHA256:host" }), { status: 200 });
  }) as typeof fetch;
}

async function runCli(args: string[], deps: Parameters<typeof createRunnerCommand>[0]): Promise<void> {
  const program = new Command().exitOverride();
  program.addCommand(createRunnerCommand(deps));
  await program.parseAsync(["node", "propr", "runner", ...args]);
}

test("`propr runner join` takes the instance URL and token from the environment and stores the key owner-only", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-join-cli-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const calls: Array<{ url: string; body: { token: string; publicKey: string } }> = [];
  const environment = { PROPR_RUNNER_HOME: configDir, PROPR_RUNNER_URL: "https://propr.example.com/", PROPR_RUNNER_TOKEN: "prre_build-box.secret" };
  await runCli(["join", "--no-connect"], { environment, fetchImpl: fakeEnrolment(calls), log: () => undefined });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://propr.example.com/api/runners/enrol");
  assert.equal(calls[0].body.token, "prre_build-box.secret");
  assert.match(calls[0].body.publicKey, /^-----BEGIN PUBLIC KEY-----/);
  const config = readRunnerConfig(configDir);
  assert.equal(config?.runnerId, "build-box");
  assert.equal(config?.instanceUrl, "https://propr.example.com");
  assert.equal(config?.hostKey, hostKey);
  assert.equal(statSync(runnerKeyPath(configDir)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(configDir, "config.json"), "utf8"), /PRIVATE KEY/);

  // Joining again needs no token and does not enrol again.
  await runCli(["join", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, fetchImpl: fakeEnrolment(calls), log: () => undefined });
  assert.equal(calls.length, 1);
  // Another instance is refused rather than silently replacing the identity.
  await assert.rejects(
    runCli(["join", "https://other.example.com", "--token", "x", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, fetchImpl: fakeEnrolment(calls), log: () => undefined }),
    /already joined/,
  );

  // Status reports the identity; the process is not running.
  const lines: string[] = [];
  await runCli(["status"], { environment: { PROPR_RUNNER_HOME: configDir }, out: line => lines.push(line) });
  assert.ok(lines.some(line => line.includes("build-box")));
  assert.ok(lines.some(line => line.includes("not running")));
  writePrivateFile(runnerStatusPath(configDir), JSON.stringify({ pid: process.pid, state: "connected", since: Date.now(), failures: 0 }));
  assert.equal(readRunnerStatus(configDir).process.running, true);
  assert.equal(readRunnerStatus(configDir).connection?.state, "connected");
});

test("`propr runner join` without a URL or token says which variables to set", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-join-cli-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  await assert.rejects(runCli(["join", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, log: () => undefined }), /PROPR_RUNNER_URL/);
  await assert.rejects(runCli(["join", "https://x.example.com", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, log: () => undefined }), /PROPR_RUNNER_TOKEN/);
});

test("`propr runner install` writes a systemd unit on Linux and a launchd user agent on macOS", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-install-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  await runCli(["join", "https://propr.example.com", "--token", "prre_build-box.secret", "--no-connect"], {
    environment: { PROPR_RUNNER_HOME: configDir }, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  const environment = { PROPR_RUNNER_HOME: configDir, HOME: configDir, PATH: "/usr/bin" };
  const out: string[] = [];
  await runCli(["install"], { environment, platform: "linux", serviceCommand: ["/usr/bin/node", "/opt/propr/cli.js"], out: line => out.push(line) });
  const unitPath = join(configDir, ".config", "systemd", "user", "propr-runner.service");
  assert.ok(existsSync(unitPath));
  const unit = readFileSync(unitPath, "utf8");
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/propr\/cli.js runner run --transport websocket$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, new RegExp(`^RestartPreventExitStatus=${RUNNER_REFUSED_EXIT_CODE}$`, "m"));
  assert.match(unit, /^WantedBy=default.target$/m);
  assert.ok(out.some(line => line.includes("systemctl --user enable --now propr-runner.service")));

  await runCli(["install"], { environment, platform: "darwin", serviceCommand: ["/usr/local/bin/node", "/opt/propr/cli.js"], out: () => undefined });
  const plist = readFileSync(join(configDir, "Library", "LaunchAgents", "dev.propr.runner.plist"), "utf8");
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<string>--transport<\/string>\s*<string>websocket<\/string>/);
  assert.match(plist, /\/Applications\/Docker.app\/Contents\/Resources\/bin/);

  const system = runnerServiceDefinition({ platform: "linux", command: ["node", "cli.js"], environment: {}, system: true, user: "propr" });
  assert.equal(system.path, "/etc/systemd/system/propr-runner.service");
  assert.match(system.content, /^User=propr$/m);
  assert.match(system.content, /^WantedBy=multi-user.target$/m);
  assert.throws(() => runnerServiceDefinition({ platform: "win32", command: [], environment: {} }), /Linux/);
});

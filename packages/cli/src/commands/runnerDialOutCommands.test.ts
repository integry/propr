import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { WebSocketServer } from "ws";
import { RUNNER_SESSION_CLOSE, RUNNER_SESSION_SUBPROTOCOL } from "@propr/shared";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Command } from "commander";
import { createRunnerCommand } from "./runnerCommands.js";
import { joinInstance, readRunnerStatus } from "./runnerDialOutCommands.js";
import { readRunnerConfig, runnerKeyPath, runnerStatusPath, writePrivateFile } from "../runner/joinConfig.js";
import { runnerServiceDefinition, RUNNER_REFUSED_EXIT_CODE } from "../runner/serviceInstall.js";
import { createOwnedStreamRunnerChannel, createStreamRunnerChannel } from "../runner/stdioChannel.js";
import { DockerRunnerBackend } from "../runner/dockerBackend.js";
import { DockerSimulator } from "../runner/testing/dockerSimulator.js";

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

test("a new token re-enrols a machine whose runner was revoked, and a stale token keeps the identity", async t => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-rejoin-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const enrol = (runnerId: string) => (async () => Response.json({ runnerId, hostKey, hostKeyFingerprint: "SHA256:host" })) as typeof fetch;
  const refuse = (async () => Response.json({ error: "The enrolment token is invalid or has already been used" }, { status: 401 })) as typeof fetch;
  await joinInstance({ configDir, instanceUrl: "https://propr.example.com", token: "prre_old-box.secret", log, fetchImpl: enrol("old-box") });
  const oldKey = readFileSync(runnerKeyPath(configDir), "utf8");

  // A stale or used token for the same runner keeps the stored identity.
  const kept = await joinInstance({ configDir, token: "prre_old-box.used", log, fetchImpl: refuse });
  assert.equal(kept.enrolled, false);
  assert.equal(readRunnerConfig(configDir)?.runnerId, "old-box");
  assert.match(lines.at(-1)!, /token was not accepted \(Enrolment refused \(HTTP 401\).*\), so this identity is kept/);

  // A refused token for another runner fails and leaves the identity alone.
  await assert.rejects(joinInstance({ configDir, token: "prre_new-box.bad", log, fetchImpl: refuse }), /Could not enrol this machine as runner new-box: .*unchanged/);
  assert.equal(readRunnerConfig(configDir)?.runnerId, "old-box");
  assert.equal(readFileSync(runnerKeyPath(configDir), "utf8"), oldKey);

  // A valid token re-enrols with a fresh key and sets the old identity aside.
  const calls: Array<{ url: string; body: { token: string; publicKey: string } }> = [];
  const fresh = await joinInstance({ configDir, token: "prre_new-box.secret", log, fetchImpl: (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ runnerId: "new-box", hostKey, hostKeyFingerprint: "SHA256:host" });
  }) as typeof fetch });
  assert.equal(fresh.enrolled, true);
  assert.equal(calls[0].url, "https://propr.example.com/api/runners/enrol");
  assert.equal(readRunnerConfig(configDir)?.runnerId, "new-box");
  assert.notEqual(readFileSync(runnerKeyPath(configDir), "utf8"), oldKey);
  assert.equal(statSync(runnerKeyPath(configDir)).mode & 0o777, 0o600);
  assert.match(lines.at(-1)!, /Enrolled as runner new-box, replacing runner old-box/);
  const archived = readdirSync(join(configDir, "replaced"));
  assert.equal(archived.length, 1);
  assert.match(archived[0], /^old-box-\d+$/);
  assert.deepEqual(readdirSync(join(configDir, "replaced", archived[0])).sort(), ["config.json", "runner-key.pem"]);
  assert.equal(readFileSync(join(configDir, "replaced", archived[0], "runner-key.pem"), "utf8"), oldKey);
});

test("join records the socket probe per runner and a failed recheck clears support", async t => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-network-join-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const agentImage = `registry.example.com/agent@sha256:${"a".repeat(64)}`;
  const log = () => {};
  await joinInstance({
    configDir, instanceUrl: "https://propr.example.com", token: "one-time", log,
    fetchImpl: async () => Response.json({ runnerId: "build-box", hostKey, agentImage }),
    probeNetwork: async image => image === agentImage,
  });
  assert.equal(readRunnerStatus(configDir).restrictedNetwork, true);
  await joinInstance({ configDir, log, probeNetwork: async () => { throw new Error("socket unavailable"); } });
  assert.equal(readRunnerStatus(configDir).restrictedNetwork, false);
});

test("`propr runner join` without a URL or token says which variables to set", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-join-cli-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  await assert.rejects(runCli(["join", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, log: () => undefined }), /PROPR_RUNNER_URL/);
  await assert.rejects(runCli(["join", "https://x.example.com", "--no-connect"], { environment: { PROPR_RUNNER_HOME: configDir }, log: () => undefined }), /PROPR_RUNNER_TOKEN/);
});

test("`sudo propr runner install --system --user bob` uses bob's home and joined config, never root's", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "propr-runner-bob-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bobConfig = join(home, ".propr", "runner");
  // As sudo leaves it: root's HOME and runner home in the environment.
  const environment = { HOME: "/root", PROPR_RUNNER_HOME: "/root/.propr/runner", PATH: "/usr/bin" };
  const unitPath = join(home, "propr-runner.service");
  const uid = process.getuid?.() ?? 0;
  const install = (account: { uid: number }) => runCli(["install", "--system", "--user", "bob", "--output", unitPath], {
    environment, platform: "linux", serviceCommand: ["/usr/bin/node", "/opt/propr/cli.js"], out: () => undefined,
    currentUser: "root", lookupAccount: name => ({ name, home, ...account }),
  });
  await assert.rejects(install({ uid }), /has not joined an instance \(config directory .*propr-runner-bob-.*\/\.propr\/runner\); run `sudo -u bob propr runner join`/);
  await runCli(["join", "https://propr.example.com", "--token", "prre_build-box.secret", "--no-connect"], {
    environment: { PROPR_RUNNER_HOME: bobConfig }, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  await install({ uid });
  const unit = readFileSync(unitPath, "utf8");
  assert.match(unit, /^User=bob$/m);
  assert.match(unit, new RegExp(`^Environment=PROPR_RUNNER_HOME=${bobConfig}$`, "m"));
  assert.match(unit, new RegExp(`^Environment=HOME=${home}$`, "m"));
  assert.doesNotMatch(unit, /\/root/);
  // A config bob does not own (joined as root and copied, say) would not be readable by his service.
  rmSync(unitPath);
  await assert.rejects(install({ uid: uid + 1 }), /is not owned by bob/);
  assert.equal(existsSync(unitPath), false);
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
  // launchd cannot exempt exit 78 from KeepAlive: a refused runner exits 0 there instead, which it does not restart.
  assert.match(plist, /<string>--refused-exit-code<\/string>\s*<string>0<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.doesNotMatch(unit, /--refused-exit-code/);

  const system = runnerServiceDefinition({ platform: "linux", command: ["node", "cli.js"], environment: {}, system: true, user: "propr" });
  assert.equal(system.path, "/etc/systemd/system/propr-runner.service");
  assert.match(system.content, /^User=propr$/m);
  assert.match(system.content, /^WantedBy=multi-user.target$/m);
  assert.throws(() => runnerServiceDefinition({ platform: "win32", command: [], environment: {} }), /Linux/);
});

test("`propr runner install` keeps the permissions of the directory it writes into", { skip: process.platform === "win32" }, async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-install-perm-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  await runCli(["join", "https://propr.example.com", "--token", "prre_build-box.secret", "--no-connect"], {
    environment: { PROPR_RUNNER_HOME: configDir }, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  // A shared service directory (like /etc/systemd/system) that others must still traverse.
  const shared = join(configDir, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o755);
  const environment = { PROPR_RUNNER_HOME: configDir, HOME: configDir, PATH: "/usr/bin" };
  const output = join(shared, "propr-runner.service");
  await runCli(["install", "--output", output], { environment, platform: "linux", serviceCommand: ["/usr/bin/node", "/opt/propr/cli.js"], out: () => undefined });
  assert.equal(statSync(shared).mode & 0o777, 0o755);
  assert.equal(statSync(output).mode & 0o777, 0o644);
  // A missing directory is created, but not owner-only.
  await runCli(["install"], { environment, platform: "darwin", serviceCommand: ["/usr/local/bin/node", "/opt/propr/cli.js"], out: () => undefined });
  assert.notEqual(statSync(join(configDir, "Library", "LaunchAgents")).mode & 0o077, 0);
  // The runner's own config directory stays owner-only.
  assert.equal(statSync(configDir).mode & 0o777, 0o700);
});

test("closing a forwarded protocol channel ends its stream; closing the stdio channel does not", () => {
  const forwarded = new PassThrough();
  const owned = createOwnedStreamRunnerChannel(forwarded);
  owned.close("replaced by a new connection");
  assert.equal(owned.closed, true);
  assert.equal(forwarded.destroyed, true);

  const input = new PassThrough();
  const output = new PassThrough();
  const stdio = createStreamRunnerChannel(input, output);
  stdio.close("replaced by a new connection");
  assert.equal(input.destroyed, false);
  assert.equal(output.destroyed, false);

  // A stream that ends on its own closes the channel; destroying it again is harmless.
  const ending = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback(); } });
  const channel = createOwnedStreamRunnerChannel(ending);
  ending.push(null);
  ending.resume();
  return new Promise<void>(resolve => ending.once("end", () => setImmediate(() => {
    assert.equal(channel.closed, true);
    resolve();
  })));
});

test("`propr runner run` backs off when Docker is down and recovers without exiting or logging stack traces", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-docker-wait-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const environment = { PROPR_RUNNER_HOME: configDir };
  await runCli(["join", "https://propr.example.com", "--token", "prre_build-box.secret", "--no-connect"], {
    environment, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  let probes = 0;
  let launched = 0;
  const logs: string[] = [];
  const delays: number[] = [];
  const diagnostics = [
    "Cannot connect to the Docker daemon at unix:///private/docker.sock. Is the docker daemon running?",
    'error during connect: Get "http://%2Fvar%2Frun%2Fdocker.sock/_ping": dial unix /var/run/docker.sock: connect: no such file or directory',
    'error during connect: Get "http://127.0.0.1:2376/_ping": dial tcp 127.0.0.1:2376: connect: connection refused',
  ];
  const backend = new DockerRunnerBackend(async args => {
    assert.equal(args[0], "ps");
    const attempt = probes++;
    return attempt < 5 ? { code: 1, stdout: Buffer.alloc(0), stderr: diagnostics[attempt % diagnostics.length] }
      : { code: 0, stdout: Buffer.alloc(0), stderr: "" };
  });
  await runCli(["run", "--transport", "websocket"], {
    environment, handleSignals: false, createBackend: () => backend, log: line => logs.push(line),
    onConnector: connector => { launched++; connector.stop(); },
    waitBeforeDockerRetry: async delay => {
      assert.equal(launched, 0, "an uninitialized backend is never connected as an available runner");
      delays.push(delay);
      const state = readRunnerStatus(configDir);
      assert.equal(state.process.running, true);
      assert.equal(state.connection?.state, "waiting");
      assert.match(state.connection?.lastError ?? "", /Docker is not reachable/);
    },
  });
  assert.equal(probes, 6);
  assert.equal(launched, 1);
  assert.deepEqual(delays, [5_000, 10_000, 20_000, 30_000, 30_000]);
  assert.equal(logs.length, 5);
  assert.ok(logs.every(line => /^Docker is not reachable\..*Retrying in \d+s\.$/.test(line)));
  assert.ok(logs.every(line => !line.includes("docker.sock")));
  assert.equal(readRunnerStatus(configDir).connection?.state, "stopped");
});

test("Docker startup retries stop on SIGTERM, and permission errors fail normally", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-docker-stop-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const environment = { PROPR_RUNNER_HOME: configDir };
  await runCli(["join", "https://propr.example.com", "--token", "prre_build-box.secret", "--no-connect"], {
    environment, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  const before = process.listenerCount("SIGTERM");
  let probes = 0;
  const failed = (stderr: string) => new DockerRunnerBackend(async () => {
    probes++;
    return { code: 1, stdout: Buffer.alloc(0), stderr };
  });
  await runCli(["run", "--transport", "websocket"], {
    environment,
    createBackend: () => failed("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"),
    log: () => { queueMicrotask(() => { process.emit("SIGTERM"); }); },
    onConnector: () => { assert.fail("stopping during startup must not start a connector"); },
  });
  assert.equal(probes, 1);
  assert.equal(process.listenerCount("SIGTERM"), before);
  assert.equal(readRunnerStatus(configDir).connection?.state, "stopped");

  await assert.rejects(runCli(["run", "--transport", "websocket"], {
    environment, handleSignals: false,
    createBackend: () => failed("Cannot connect to the Docker daemon: permission denied"),
    log: () => { assert.fail("permission errors must not be hidden as retryable"); },
  }), /docker ps failed: .*permission denied/);
  assert.equal(probes, 2, "shutdown released the state lock and the permission failure was attempted once");
});

test("a refused runner exits 78 by default, or the code --refused-exit-code names", async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), "propr-runner-refused-"));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  // An instance that refuses every runner session.
  const server = createServer();
  const wss = new WebSocketServer({ server, handleProtocols: protocols => protocols.has(RUNNER_SESSION_SUBPROTOCOL) ? RUNNER_SESSION_SUBPROTOCOL : false });
  wss.on("connection", socket => socket.close(RUNNER_SESSION_CLOSE.refused, "Runner connection refused"));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { wss.close(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await runCli(["join", url, "--token", "prre_build-box.secret", "--no-connect"], {
    environment: { PROPR_RUNNER_HOME: configDir }, fetchImpl: fakeEnrolment([]), log: () => undefined,
  });
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const deps = {
    environment: { PROPR_RUNNER_HOME: configDir }, log: () => undefined, createBackend: () => new DockerSimulator(),
    handleSignals: false, dialOut: { initialBackoffMs: 10, maxBackoffMs: 20, handshakeTimeoutMs: 2_000 },
  };
  await runCli(["run", "--transport", "websocket"], deps);
  assert.equal(process.exitCode, RUNNER_REFUSED_EXIT_CODE);
  await runCli(["run", "--transport", "websocket", "--refused-exit-code", "0"], deps);
  assert.equal(process.exitCode, 0);
  await assert.rejects(runCli(["run", "--transport", "websocket", "--refused-exit-code", "300"], deps), /--refused-exit-code/);
});

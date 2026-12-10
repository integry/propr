import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Command } from "commander";
import { RUNNER_PROTOCOL_VERSION, createInProcessRunnerChannelPair, type RunnerRunSpec } from "@propr/shared";
import { ProprRunner } from "../runner/runner.js";
import { createStreamRunnerChannel } from "../runner/stdioChannel.js";
import { DockerSimulator } from "../runner/testing/dockerSimulator.js";
import { TestInstance } from "../runner/testing/testInstance.js";
import { createRunnerCommand, defaultRunnerStateDir, runRunnerProcess } from "./runnerCommands.js";

const IMAGE = `ghcr.io/integry/propr-agent@sha256:${"e".repeat(64)}`;

const spec: RunnerRunSpec = {
  profile: { image: IMAGE },
  name: "run",
  args: ["--print", "task"],
  entrypoint: "claude",
  stdin: false,
  workdir: "/home/node/workspace",
  user: "0:0",
  workspace: { mode: "clone", clone: { resultDir: "/run/propr-result", script: "transport" } },
  env: [{ name: "PROPR_WORKSPACE_CLONE_TOKEN", value: "token", order: 0 }],
  mounts: [],
  envFiles: [],
  network: { mode: "bridge", name: "bridge" },
  security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false },
  labels: {},
};

test("`propr runner run` executes a run from an AgentRunSpec in Docker over an in-process channel", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.program = (container, docker) => {
    docker.emit(container.name, "stdout", `agent ran: ${container.command.join(" ")}\n`);
    docker.writeFile(container.name, "/run/propr-result/status", "pushed\n");
    docker.exit(container.name, 0);
  };
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  let runner: ProprRunner | undefined;
  const logs: string[] = [];

  const program = new Command().exitOverride();
  program.addCommand(createRunnerCommand({
    createBackend: () => simulator,
    createChannel: (transport) => { assert.equal(transport, "stdio"); return pair.runner; },
    onRunner: (started) => { runner = started; },
    log: (line) => logs.push(line),
    leaseCheckMs: 10,
    sampleIntervalMs: 0,
  }));
  const running = program.parseAsync(["node", "propr", "runner", "run", "--runner-id", "laptop", "--instance", "abc123", "--state-dir", stateDir]);

  const hello = await instance.hello;
  assert.equal(hello.protocolVersion, RUNNER_PROTOCOL_VERSION);
  assert.equal(hello.runnerId, "laptop");
  assert.equal(hello.instanceHash, "abc123");
  await instance.request<"start">({ op: "start", runId: "task-42", spec, files: [
    { path: "/run/propr/prompt.md", contentBase64: Buffer.from("prompt").toString("base64"), purpose: "prompt" },
  ] });
  await instance.waitFor(() => instance.runEvents("task-42").some(event => event.kind === "lifecycle" && event.state === "exited"));
  assert.match(instance.output("task-42"), /^agent ran: -lc transport propr-workspace-transport:run-as-agent claude --print task\n$/);
  const collected = await instance.request<"collect">({ op: "collect", runId: "task-42" });
  assert.deepEqual(collected.files, [{ path: "/run/propr-result/status", contentBase64: Buffer.from("pushed\n").toString("base64") }]);
  await instance.request<"remove">({ op: "remove", runId: "task-42" });
  assert.equal(simulator.containers.size, 0);
  assert.deepEqual(readdirSync(join(stateDir, "runs")), []);

  // Closing the channel with no run left ends the process.
  assert.ok(runner);
  pair.instance.close("instance done");
  await running;
  assert.ok(logs.some(line => line.includes("connected")));
  assert.ok(existsSync(stateDir));
});

test("`propr runner run` fails with both versions when the instance refuses its protocol", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const pair = createInProcessRunnerChannelPair();
  new TestInstance(pair.instance, { supportedVersions: [99] });
  const program = new Command().exitOverride();
  program.addCommand(createRunnerCommand({
    createBackend: () => new DockerSimulator(),
    createChannel: () => pair.runner,
    log: () => undefined,
  }));
  await assert.rejects(
    program.parseAsync(["node", "propr", "runner", "run", "--runner-id", "laptop", "--state-dir", stateDir]),
    /The instance refused this runner: Runner protocol version 1 is not supported: this instance supports runner protocol version 99\./,
  );
});

test("the stdio transport carries one JSON message per line in both directions", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const channel = createStreamRunnerChannel(input, output);
  const received: unknown[] = [];
  channel.onMessage(message => received.push(message));
  let closedWith = "";
  channel.onClose(reason => { closedWith = reason; });

  channel.send({ type: "run-reaped", report: { runId: "r", reason: "lease-expired", leaseExpiredAt: 1, reapedAt: 2, whileDown: false } });
  const written = output.read()?.toString("utf8");
  assert.equal(written, `${JSON.stringify({ type: "run-reaped", report: { runId: "r", reason: "lease-expired", leaseExpiredAt: 1, reapedAt: 2, whileDown: false } })}\n`);

  // Split across chunks, with noise that is not a protocol message.
  input.write('{"type":"ack","runId":"r",');
  input.write('"offset":10}\nnot json\n{"type":"bogus"}\n{"type":"welcome","protocolVersion":1}\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, [{ type: "ack", runId: "r", offset: 10 }, { type: "welcome", protocolVersion: 1 }]);
  input.end();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closedWith, "input ended");
  assert.equal(channel.closed, true);
});

test("the stdio transport reports what its output still holds and when it drained", async () => {
  const output = new PassThrough({ highWaterMark: 16 });
  const channel = createStreamRunnerChannel(new PassThrough(), output);
  assert.equal(channel.bufferedBytes, 0);
  channel.send({ type: "run-reaped", report: { runId: "r", reason: "lease-expired", leaseExpiredAt: 1, reapedAt: 2, whileDown: false } });
  assert.ok((channel.bufferedBytes ?? 0) > 16, "the unread message stays buffered");
  let drained = false;
  channel.whenDrained!(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, "still backed up while nobody reads");
  output.read();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, true);
  assert.equal(channel.bufferedBytes, 0);
});

test("the stdio transport keeps a UTF-8 character split across chunks intact", async () => {
  const input = new PassThrough();
  const channel = createStreamRunnerChannel(input, new PassThrough());
  const received: unknown[] = [];
  channel.onMessage(message => received.push(message));
  const line = Buffer.from(`${JSON.stringify({ type: "refused", message: "zażółć — 日本 🚀" })}\n`, "utf8");
  // Split inside every multi-byte sequence: one byte per chunk.
  for (const byte of line) input.write(Buffer.from([byte]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, [{ type: "refused", message: "zażółć — 日本 🚀" }]);
});

test("a failed handshake after a restart still enforces the leases of adopted runs before exiting", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.program = () => undefined;
  // An earlier runner process left a running run with a live lease.
  const earlier = new ProprRunner({ runnerId: "laptop", stateDir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10 });
  await earlier.start();
  const first = createInProcessRunnerChannelPair();
  const firstInstance = new TestInstance(first.instance);
  await earlier.connect(first.runner);
  // The lease must outlive the restart below (a lapsed lease is reaped at startup, not adopted), even on a slow machine.
  const { container } = await firstInstance.request<"start">({ op: "start", runId: "adopted", spec, files: [], leaseMs: 2_000 });
  await earlier.shutdown();

  // The restarted process adopts it, then its channel closes before the instance welcomes it.
  const pair = createInProcessRunnerChannelPair();
  pair.instance.onMessage((message) => { if (message.type === "hello") pair.instance.close("instance went away"); });
  const logs: string[] = [];
  let adopted: string[] = [];
  const running = runRunnerProcess({
    runnerId: "laptop", stateDir, spoolCapBytes: 1024 * 1024, graceMs: 50, backend: simulator, channel: pair.runner,
    log: line => logs.push(line), onRunner: runner => { adopted = runner.activeRunIds; }, sampleIntervalMs: 0, leaseCheckMs: 10,
  });
  await assert.rejects(running, /Channel closed before the instance welcomed the runner/);
  assert.deepEqual(adopted, ["adopted"]);
  assert.equal(simulator.containers.has(container), false, "the adopted run was reaped when its lease lapsed");
  assert.ok(logs.some(line => line.includes("Connection failed; enforcing leases")));
  assert.deepEqual(readdirSync(join(stateDir, "runs")), []);
});

test("a channel that closes while the runner starts up fails the handshake and lets the process finish", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  const pair = createInProcessRunnerChannelPair();
  // Container discovery is still pending when the instance goes away.
  simulator.beforeList = async () => { pair.instance.close("instance went away"); };
  const running = runRunnerProcess({
    runnerId: "laptop", stateDir, spoolCapBytes: 1024 * 1024, graceMs: 50, backend: simulator, channel: pair.runner,
    log: () => undefined, sampleIntervalMs: 0, leaseCheckMs: 10,
  });
  await assert.rejects(running, /Channel closed before the runner connected/);
});

test("the runner process keeps retrying an owed container removal after the channel closes", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.startError = "engine refused";
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  const logs: string[] = [];
  let runner: ProprRunner | undefined;
  const running = runRunnerProcess({
    runnerId: "laptop", stateDir, spoolCapBytes: 1024 * 1024, graceMs: 50, backend: simulator, channel: pair.runner,
    log: line => logs.push(line), onRunner: started => { runner = started; }, sampleIntervalMs: 0, leaseCheckMs: 10,
  });
  await instance.hello;
  // The failed start's removal fails a few times: the container is owed a removal.
  simulator.failRemovals = 5;
  await assert.rejects(instance.request<"start">({ op: "start", runId: "doomed", spec, files: [] }), /engine refused/);
  assert.ok(runner && runner.pendingCleanups.length === 1);
  pair.instance.close("instance done");
  await running;
  assert.equal(simulator.containers.size, 0, "the process exited only after the owed removal succeeded");
  assert.equal(simulator.failRemovals, 0);
  assert.ok(logs.some(line => line.includes("owed removal")));
});

test("runners serving different instances get separate default state directories", () => {
  assert.notEqual(defaultRunnerStateDir("laptop", "instance-a"), defaultRunnerStateDir("laptop", "instance-b"));
  assert.notEqual(defaultRunnerStateDir("laptop"), defaultRunnerStateDir("laptop", "instance-a"));
  assert.equal(defaultRunnerStateDir("laptop", "instance-a"), defaultRunnerStateDir("laptop", "instance-a"));
});

test("a replacement `propr runner run` reconnects to the supervising runner during the grace window", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.program = (container, docker) => docker.emit(container.name, "stdout", "before\n");
  const logs: string[] = [];
  const command = (pair: ReturnType<typeof createInProcessRunnerChannelPair>, onRunner?: (runner: ProprRunner) => void) => {
    const program = new Command().exitOverride();
    program.addCommand(createRunnerCommand({
      createBackend: () => simulator,
      createChannel: () => pair.runner,
      ...(onRunner ? { onRunner } : {}),
      log: line => logs.push(line),
      leaseCheckMs: 10,
      sampleIntervalMs: 0,
    }));
    return program.parseAsync(["node", "propr", "runner", "run", "--runner-id", "laptop", "--instance", "abc123",
      "--state-dir", stateDir, "--grace-seconds", "2"]);
  };

  // The first process starts a run, then its input ends: the channel is gone for good.
  const first = createInProcessRunnerChannelPair();
  const firstInstance = new TestInstance(first.instance);
  let supervisor: ProprRunner | undefined;
  const supervising = command(first, runner => { supervisor = runner; });
  await firstInstance.hello;
  const { container, leaseExpiresAt: initialLease } = await firstInstance.request<"start">({ op: "start", runId: "task-7", spec, files: [], leaseMs: 100 });
  await firstInstance.waitFor(() => firstInstance.output("task-7") === "before\n");
  const held = firstInstance.received.get("task-7")!;
  first.instance.close("ssh dropped");
  // Output produced while nobody is connected stays in the spool.
  simulator.emit(container, "stdout", "during\n");

  // A replacement process for the same identity and state directory, within the grace window.
  const second = createInProcessRunnerChannelPair();
  const secondInstance = new TestInstance(second.instance, { resume: { "task-7": held } });
  const relaying = command(second);
  const hello = await secondInstance.hello;
  assert.deepEqual(hello.runs.map(run => run.runId), ["task-7"], "the surviving run is offered for reattachment");
  await secondInstance.waitFor(() => secondInstance.output("task-7") === "during\n", 5_000, "replayed output");
  assert.deepEqual(secondInstance.violations, [], "no loss and no duplication across the reconnect");
  const renewed = await secondInstance.request<"renew-lease">({ op: "renew-lease", runId: "task-7", leaseMs: 60_000 });
  assert.ok(renewed.leaseExpiresAt > initialLease + 30_000, "the lease is renewed through the relayed connection");
  // Live output keeps flowing after the reconnect.
  simulator.emit(container, "stdout", "after\n");
  await secondInstance.waitFor(() => secondInstance.output("task-7") === "during\nafter\n", 5_000, "live output");
  assert.ok(simulator.containers.has(container), "the run was not reaped");
  assert.ok(supervisor?.activeRunIds.includes("task-7"));

  simulator.exit(container, 0);
  await secondInstance.waitFor(() => secondInstance.runEvents("task-7").some(event => event.kind === "lifecycle" && event.state === "exited"));
  await secondInstance.request<"remove">({ op: "remove", runId: "task-7" });
  second.instance.close("instance done");
  await relaying;
  await supervising;
  assert.equal(simulator.containers.size, 0);
  assert.ok(logs.some(line => line.includes("relayed to the runner process supervising")));
  assert.ok(logs.some(line => line.includes("reconnected")));
  assert.equal(existsSync(join(stateDir, "attach.json")), false, "the attach endpoint is removed when the process exits");
});

test("a replacement takes over the state directory once the supervising process has exited", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-cmd-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  const options = { runnerId: "laptop", stateDir, spoolCapBytes: 1024 * 1024, graceMs: 50, backend: simulator, log: () => undefined, sampleIntervalMs: 0, leaseCheckMs: 10 };
  const first = createInProcessRunnerChannelPair();
  const firstInstance = new TestInstance(first.instance);
  const running = runRunnerProcess({ ...options, channel: first.runner });
  await firstInstance.hello;
  first.instance.close("done");
  await running;
  // Nothing supervises the directory any more: the next process owns it, it does not relay.
  const second = createInProcessRunnerChannelPair();
  const secondInstance = new TestInstance(second.instance);
  let owner: ProprRunner | undefined;
  const next = runRunnerProcess({ ...options, channel: second.runner, onRunner: runner => { owner = runner; } });
  await secondInstance.hello;
  assert.ok(owner, "the replacement started its own runner");
  second.instance.close("done");
  await next;
});

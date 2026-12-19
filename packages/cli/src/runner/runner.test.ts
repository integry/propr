import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { arch, hostname, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  RUNNER_CONTAINER_LABELS,
  RUNNER_PROTOCOL_VERSION,
  createInProcessRunnerChannelPair,
  type RunnerRunSpec,
  type RunnerSideChannel,
} from "@propr/shared";
import { RunnerCreateNotSubmittedError, normalizeArchitecture, type BackendProcess } from "./backend.js";
import { FORWARD_FRAME, encodeForwardFrame } from "./forwardSidecar.js";
import {
  ProprRunner, RunnerRefusedError, acquireStateDir, admissionTokenDigest, releaseStateDir, runnerContainerName, uploadShadowingMount, type ProprRunnerOptions,
} from "./runner.js";
import { TransientRunSpool } from "./transientSpool.js";
import { DockerSimulator } from "./testing/dockerSimulator.js";
import { TestInstance, eventually } from "./testing/testInstance.js";

const IMAGE = `ghcr.io/integry/propr-agent@sha256:${"a".repeat(64)}`;
const TOKEN = "ghs_repository_token_value";
/** The container name runner-1 (serving instance-abc) gives a run. */
const containerOf = (runId: string) => runnerContainerName({ runnerId: "runner-1", instanceHash: "instance-abc" }, runId);

function cloneSpec(overrides: Partial<RunnerRunSpec> = {}): RunnerRunSpec {
  return {
    profile: { image: IMAGE },
    name: "instance-chosen-name",
    args: ["--print", "do the task"],
    entrypoint: "claude",
    stdin: false,
    workdir: "/home/node/workspace",
    user: "0:0",
    workspace: { mode: "clone", clone: { resultDir: "/run/propr-result", script: "echo transport" } },
    env: [
      { name: "PROPR_WORKSPACE_CLONE_TOKEN", value: TOKEN, order: 1 },
      { name: "HOME", value: "/home/node", order: 0 },
    ],
    mounts: [{ type: "tmpfs", target: "/tmp", options: "rw,size=64m", order: 2 }],
    envFiles: [],
    network: { mode: "bridge", name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: ["ALL"], readOnlyRootFilesystem: false },
    labels: { "propr.task.id": "task-1" },
    ...overrides,
  };
}

interface Harness {
  simulator: DockerSimulator;
  stateDir: string;
  runner: ProprRunner;
  instance: TestInstance;
  options: ProprRunnerOptions;
  reconnect(instanceOptions?: ConstructorParameters<typeof TestInstance>[1]): Promise<TestInstance>;
  drop(): void;
}

async function harness(t: TestContext, options: Partial<ProprRunnerOptions> = {}, instanceOptions: ConstructorParameters<typeof TestInstance>[1] = {}): Promise<Harness> {
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = (options.backend as DockerSimulator | undefined) ?? new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  const runnerOptions: ProprRunnerOptions = {
    runnerId: "runner-1", instanceHash: "instance-abc", stateDir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10, ...options,
  };
  const runner = new ProprRunner(runnerOptions);
  t.after(async () => {
    await runner.shutdown();
    simulator.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  });
  await runner.start();
  let channel = createInProcessRunnerChannelPair();
  const h: Harness = {
    simulator, stateDir, runner, options: runnerOptions,
    instance: new TestInstance(channel.instance, instanceOptions),
    async reconnect(next = {}) {
      channel = createInProcessRunnerChannelPair();
      h.instance = new TestInstance(channel.instance, next);
      await runner.connect(channel.runner);
      return h.instance;
    },
    drop() { channel.instance.close("dropped"); },
  };
  await runner.connect(channel.runner);
  return h;
}

test("an instance refuses a runner with an unsupported protocol version, naming both versions", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const runner = new ProprRunner({ runnerId: "runner-1", stateDir, backend: new DockerSimulator(), leaseCheckMs: 10 });
  t.after(async () => { await runner.shutdown(); rmSync(stateDir, { recursive: true, force: true }); });
  await runner.start();
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance, { supportedVersions: [RUNNER_PROTOCOL_VERSION + 1] });
  await assert.rejects(runner.connect(pair.runner), (error: unknown) => {
    assert.ok(error instanceof RunnerRefusedError);
    assert.match(error.message, new RegExp(`Runner protocol version ${RUNNER_PROTOCOL_VERSION} is not supported`));
    assert.match(error.message, new RegExp(`supports runner protocol version ${RUNNER_PROTOCOL_VERSION + 1}`));
    return true;
  });
  assert.equal(instance.refusal !== undefined, true);
  assert.equal(pair.runner.closed, true);
});

test("the runner reports its host, Docker engine, capacity and whether the agent image runs natively", async (t) => {
  const h = await harness(t);
  const capabilities = await h.instance.request<"capabilities">({ op: "capabilities", image: IMAGE });
  assert.equal(capabilities.runnerId, "runner-1");
  assert.equal(capabilities.os, platform());
  assert.equal(capabilities.hostArchitecture, normalizeArchitecture(arch()));
  assert.deepEqual(capabilities.docker, {
    version: "27.3.1", engineOs: "linux", engineArchitecture: "amd64", operatingSystem: "Docker Simulator", cpus: 8, memoryBytes: 16 * 1024 ** 3,
  });
  assert.equal(capabilities.runningCount, 0);
  assert.deepEqual(capabilities.agentImage, { image: IMAGE, architecture: "amd64", execution: "native" });
  assert.deepEqual(capabilities.workspaceTransports, ["clone", "none"]);

  // Docker Desktop on Apple Silicon: an arm64 engine runs the amd64 agent image under emulation.
  h.simulator.engine = { ...h.simulator.engine, engineArchitecture: "arm64", operatingSystem: "Docker Desktop" };
  const emulated = await h.instance.request<"capabilities">({ op: "capabilities", image: IMAGE });
  assert.equal(emulated.agentImage?.execution, "emulated");
  // Before the image is present the platform it is pulled for (linux/amd64) decides, not the host.
  const missing = await h.instance.request<"capabilities">({ op: "capabilities", image: `other@sha256:${"b".repeat(64)}` });
  assert.deepEqual(missing.agentImage, { image: `other@sha256:${"b".repeat(64)}`, architecture: null, execution: "emulated" });

  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  assert.equal((await h.instance.request<"capabilities">({ op: "capabilities" })).runningCount, 1);
});

test("images are prepared by digest", async (t) => {
  const h = await harness(t);
  const digest = `ghcr.io/integry/propr-agent@sha256:${"c".repeat(64)}`;
  assert.deepEqual(await h.instance.request<"prepare-image">({ op: "prepare-image", image: digest }), { image: digest, architecture: "amd64", user: "node" });
  assert.deepEqual(h.simulator.pulls, [digest]);
  await assert.rejects(h.instance.request<"prepare-image">({ op: "prepare-image", image: "ghcr.io/integry/propr-agent:latest" }), /by digest/);
});

test("a run streams lifecycle, startup and output events with byte offsets, and returns its result files", async (t) => {
  const h = await harness(t);
  h.simulator.program = (container, simulator) => {
    simulator.emit(container.name, "stdout", "hello ");
    simulator.emit(container.name, "stderr", "warning\n");
    simulator.emit(container.name, "stdout", "world\n");
    simulator.writeFile(container.name, "/run/propr-result/status", "pushed\n");
    simulator.writeFile(container.name, "/run/propr-result/result.bundle", Buffer.from([0, 1, 2, 3]));
    simulator.exit(container.name, 0);
  };
  const started = await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [], admissionToken: "admission-secret" });
  assert.equal(started.container, containerOf("run-1"));
  await h.instance.waitFor(() => h.instance.runEvents("run-1").some(event => event.kind === "lifecycle" && event.state === "exited"));

  const events = h.instance.runEvents("run-1");
  const lifecycle = events.flatMap(event => event.kind === "lifecycle" ? [`${event.state}${event.exitCode !== undefined ? `:${event.exitCode}` : ""}`] : []);
  assert.deepEqual(lifecycle, ["created", "started", "exited:0"]);
  assert.ok(events.some(event => event.kind === "startup" && event.step === "create"));
  assert.equal(h.instance.output("run-1", "stdout"), "hello world\n");
  assert.equal(h.instance.output("run-1", "stderr"), "warning\n");
  const stdoutOffsets = events.flatMap(event => event.kind === "output" && event.stream === "stdout" ? [event.streamOffset] : []);
  assert.deepEqual(stdoutOffsets, [0, 6]);
  assert.deepEqual(h.instance.violations, []);

  // Labels identify the runner, the instance and the admission (by digest, never the token).
  const container = h.simulator.containers.get(started.container)!;
  assert.equal(container.labels[RUNNER_CONTAINER_LABELS.runner], "runner-1");
  assert.equal(container.labels[RUNNER_CONTAINER_LABELS.instance], "instance-abc");
  assert.equal(container.labels[RUNNER_CONTAINER_LABELS.run], "run-1");
  assert.equal(container.labels[RUNNER_CONTAINER_LABELS.admission], admissionTokenDigest("admission-secret"));
  assert.equal(container.labels["propr.task.id"], "task-1");
  assert.ok(!container.createArgs.includes("--rm"));

  const collected = await h.instance.request<"collect">({ op: "collect", runId: "run-1" });
  assert.deepEqual(collected.files.map(file => [file.path, file.contentBase64]).sort(), [
    ["/run/propr-result/result.bundle", Buffer.from([0, 1, 2, 3]).toString("base64")],
    ["/run/propr-result/status", Buffer.from("pushed\n").toString("base64")],
  ]);
  const single = await h.instance.request<"collect">({ op: "collect", runId: "run-1", files: ["/run/propr-result/status", "/missing"] });
  assert.deepEqual(single.files, [
    { path: "/run/propr-result/status", contentBase64: Buffer.from("pushed\n").toString("base64") },
    { path: "/missing", contentBase64: null },
  ]);
});

test("uploaded files are root-owned and read-only, reach the container without bind mounts, and nothing remains after removal", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  const files = [
    { path: "/home/node/.claude/.credentials.json", contentBase64: Buffer.from('{"token":"x"}').toString("base64"), purpose: "credential" as const },
    { path: "/run/propr/prompt.md", contentBase64: Buffer.from("Fix the bug").toString("base64"), purpose: "prompt" as const },
    { path: "/home/node/.claude/skills/propr/SKILL.md", contentBase64: Buffer.from("skill").toString("base64"), purpose: "skill" as const },
    { path: "/run/propr/packages/package-lock.json", contentBase64: Buffer.from("{}").toString("base64"), purpose: "package-lock" as const },
    { path: "/run/propr/bin/helper", contentBase64: Buffer.from("#!/bin/sh").toString("base64"), purpose: "other" as const, executable: true },
  ];
  const { container: name } = await h.instance.request<"start">({ op: "start", runId: "run-files", spec: cloneSpec(), files });
  const container = h.simulator.containers.get(name)!;
  for (const file of files) {
    const stored = container.files.get(file.path);
    assert.ok(stored, `${file.path} uploaded`);
    assert.equal(stored.uid, 0);
    assert.equal(stored.gid, 0);
    assert.equal(stored.mode, file.executable ? 0o555 : 0o444);
    assert.equal(stored.data.toString("base64"), file.contentBase64);
  }
  // No host bind mount, no env file left behind, no credential in the create argv.
  assert.deepEqual(container.binds, []);
  assert.ok(h.simulator.operations.includes(`cp - ${name}:/`));
  assert.ok(!container.createArgs.some(arg => arg.includes(TOKEN)), "the token is not in argv");
  assert.equal(container.env.PROPR_WORKSPACE_CLONE_TOKEN, TOKEN);
  assert.ok(existsSync(join(h.stateDir, "runs", "run-files", "spool")));
  assert.ok(!existsSync(join(h.stateDir, "runs", "run-files", "env")));

  await h.instance.request<"stop">({ op: "stop", runId: "run-files" });
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "run-files" }), { removed: true });
  assert.equal(h.simulator.containers.has(name), false);
  assert.equal(existsSync(join(h.stateDir, "runs", "run-files")), false, "the run's state and spool are gone");
  assert.deepEqual(readdirSync(join(h.stateDir, "runs")), []);
  assert.ok(h.instance.runEvents("run-files").some(event => event.kind === "lifecycle" && event.state === "removed"));
});

test("specs a runner cannot honour are refused before anything is created", async (t) => {
  const h = await harness(t);
  const cases: Array<[Partial<RunnerRunSpec>, RegExp]> = [
    [{ mounts: [{ type: "bind", source: "/host/creds", target: "/home/node/.claude", readOnly: true, order: 0 }] }, /no host bind mounts/],
    [{ envFiles: [{ path: "/host/.env", order: 0 }] }, /no host env files/],
    [{ env: [{ name: "GITHUB_TOKEN", order: 0 }] }, /GITHUB_TOKEN has no value/],
    [{ env: [{ name: "RUNNER_HOST_SECRET\nSAFE", value: "x", order: 0 }] }, /variable name .* is empty or holds "="/],
    [{ network: { mode: "bridge", name: "bridge", restriction: { mode: "restricted" } } }, /restricted-network runs are refused/],
    [{ network: { mode: "named", name: "propr_internal" } }, /not a named network/],
    [{ workspace: { mode: "bind" } }, /clone workspace transport/],
  ];
  for (const [overrides, pattern] of cases) {
    await assert.rejects(h.instance.request<"start">({ op: "start", runId: "refused", spec: cloneSpec(overrides), files: [] }), pattern);
  }
  await assert.rejects(h.instance.request<"start">({
    op: "start", runId: "refused", spec: cloneSpec(), files: [{ path: "/etc/../root/x", contentBase64: "", purpose: "other" }],
  }), /normalized file path/);
  // A tmpfs mounted at start would hide a file copied in beneath it before the start.
  for (const [mounts, path] of [
    [cloneSpec().mounts, "/tmp/prompt.md"],
    [cloneSpec().mounts, "/tmp"],
    [[{ type: "tmpfs" as const, target: "/run/propr/", options: "rw", order: 0 }], "/run/propr/bin/helper"],
    [[{ type: "tmpfs" as const, target: "/", options: "rw", order: 0 }], "/home/node/x"],
  ] as const) {
    await assert.rejects(h.instance.request<"start">({
      op: "start", runId: "refused", spec: cloneSpec({ mounts: [...mounts] }), files: [{ path, contentBase64: "", purpose: "prompt" }],
    }), /beneath the tmpfs mount at .*would hide it/);
  }
  assert.equal(h.simulator.containers.size, 0);
  assert.deepEqual(readdirSync(join(h.stateDir, "runs")), []);
});

test("after a dropped channel the runner resumes where the instance stands, with no loss and no duplication", async (t) => {
  const h = await harness(t, {}, { autoAck: false });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  const container = containerOf("run-1");
  const produced: string[] = [];
  const write = (line: string) => { produced.push(line); h.simulator.emit(container, "stdout", line); };
  for (let index = 0; index < 5; index++) write(`before ${index}\n`);
  await h.instance.waitFor(() => h.instance.output("run-1").split("\n").length > 5);
  // The instance acknowledges part of what it received, then the connection drops.
  const events = h.instance.events.get("run-1")!;
  h.instance.ack("run-1", events[2].end);
  await eventually(() => h.runner["runs"].get("run-1")!.spool.ackedOffset === events[2].end, 2000, "ack");
  const held = h.instance.received.get("run-1")!;
  const before = h.instance.output("run-1");
  h.drop();
  for (let index = 0; index < 5; index++) write(`during ${index}\n`);

  // The instance still holds everything it received: the runner resumes at that offset.
  const resumed = await h.reconnect({ resume: { "run-1": held } });
  for (let index = 0; index < 3; index++) write(`after ${index}\n`);
  await resumed.waitFor(() => resumed.output("run-1").includes("after 2\n"));
  assert.deepEqual(resumed.violations, []);
  assert.equal(before + resumed.output("run-1"), produced.join(""));
});

test("after a dropped channel an instance that kept only acknowledged events gets a replay from the acknowledged offset", async (t) => {
  const h = await harness(t, {}, { autoAck: false });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  const container = containerOf("run-1");
  const produced: string[] = [];
  const write = (line: string) => { produced.push(line); h.simulator.emit(container, "stdout", line); };
  for (let index = 0; index < 6; index++) write(`line ${index}\n`);
  await h.instance.waitFor(() => h.instance.output("run-1").includes("line 5\n"));
  const events = h.instance.events.get("run-1")!;
  const acked = events[3].end;
  h.instance.ack("run-1", acked);
  await eventually(() => h.runner["runs"].get("run-1")!.spool.ackedOffset === acked, 2000, "ack");
  h.drop();
  // The instance crashes and keeps only what it acknowledged.
  h.instance.rewind("run-1", acked);
  const kept = h.instance.output("run-1");
  write("line 6\n");

  const replay = await h.reconnect({ resume: { "run-1": acked }, replayFromAck: true });
  await replay.waitFor(() => replay.output("run-1").includes("line 6\n"));
  assert.equal(replay.events.get("run-1")![0].offset, acked, "replay starts at the acknowledged offset");
  assert.deepEqual(replay.violations, []);
  assert.equal(kept + replay.output("run-1"), produced.join(""));
});

test("a slow instance gets events within the send window; the spool holds the rest", async (t) => {
  const h = await harness(t, { sendWindowBytes: 2048 }, { autoAck: false });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  const container = containerOf("run-1");
  const produced: string[] = [];
  for (let index = 0; index < 100; index++) {
    const line = `${index}:${"y".repeat(100)}\n`;
    produced.push(line);
    h.simulator.emit(container, "stdout", line);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  const sent = h.instance.received.get("run-1")!;
  assert.ok(sent <= 2048 + 400, `in flight ${sent} bytes`);
  // Acknowledging drains the spool in window-sized steps.
  while (!h.instance.output("run-1").includes("99:")) {
    h.instance.ack("run-1", h.instance.received.get("run-1")!);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.equal(h.instance.output("run-1"), produced.join(""));
  assert.deepEqual(h.instance.violations, []);
});

test("past the spool cap the stream carries an explicit truncation marker", async (t) => {
  const h = await harness(t, { spoolCapBytes: 4096 }, { autoAck: false });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  await h.instance.waitFor(() => h.instance.runEvents("run-1").some(event => event.kind === "lifecycle" && event.state === "started"));
  const startedAt = h.instance.received.get("run-1")!;
  h.instance.ack("run-1", startedAt);
  await eventually(() => h.runner["runs"].get("run-1")!.spool.ackedOffset === startedAt, 2000, "ack");
  h.drop();
  const container = containerOf("run-1");
  for (let index = 0; index < 200; index++) h.simulator.emit(container, "stdout", `${index}:${"z".repeat(200)}\n`);

  const resumed = await h.reconnect({ resume: { "run-1": startedAt } });
  await resumed.waitFor(() => resumed.output("run-1").includes("199:"));
  const events = resumed.events.get("run-1")!;
  assert.equal(events[0].event.kind, "truncated");
  assert.equal(events[0].offset, startedAt);
  assert.ok(events[0].event.kind === "truncated" && events[0].event.droppedBytes > 0);
  assert.equal(events.filter(message => message.event.kind === "truncated").length, 1);
  assert.deepEqual(resumed.violations, []);
  // What survived is the newest output, and its stream offset shows where the gap ends.
  const firstOutput = events.find(message => message.event.kind === "output")!.event;
  assert.ok(firstOutput.kind === "output" && firstOutput.streamOffset > 0);
  assert.ok(!resumed.output("run-1").includes("\n0:"));
});

test("a failed probe refuses restricted starts and a failed start releases its socket", async t => {
  const spec = cloneSpec({ network: { name: "bridge", policy: { mode: "restricted", allow: [], privateAddressAllow: [] } } });
  const request = { op: "start" as const, runId: "restricted", spec, files: [] };
  const failed = await harness(t, { restrictedNetwork: false });
  await assert.rejects(failed.instance.request<"start">(request), /restricted-network runs are refused/);
  assert.equal(failed.simulator.containers.size, 0);

  const passed = await harness(t, { restrictedNetwork: true });
  let directory = "";
  passed.simulator.afterCreate = async name => {
    directory = passed.simulator.containers.get(name)!.binds[0].split(":")[0];
    assert.ok(existsSync(join(directory, "proxy.sock")));
  };
  passed.simulator.startError = "failed launch";
  await assert.rejects(passed.instance.request<"start">(request), /failed launch/);
  assert.ok(directory);
  assert.equal(existsSync(directory), false);
});

const RESTRICTED = { name: "bridge", policy: { mode: "restricted" as const, allow: [], privateAddressAllow: [] } };

/** The status the run's proxy answers through its socket for a plain HTTP request to `host`. */
function proxyStatus(socketPath: string, host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    httpRequest({ socketPath, path: `http://${host}/`, headers: { host } }, response => { response.resume(); resolve(response.statusCode); })
      .on("error", reject).end();
  });
}

test("a restarted runner serves an adopted restricted run's proxy again in the directory its container mounts", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator, restrictedNetwork: true });
  await first.instance.request<"start">({ op: "start", runId: "confined", spec: cloneSpec({ network: RESTRICTED }), files: [], leaseMs: 60_000 });
  const directory = simulator.containers.get(containerOf("confined"))!.binds[0].split(":")[0];
  const socket = join(directory, "proxy.sock");
  assert.equal(await proxyStatus(socket, "denied-before.invalid"), 403);
  await first.runner.shutdown();
  assert.ok(existsSync(directory), "the container's bind source outlives the runner process");
  assert.equal(simulator.containers.get(containerOf("confined"))?.state, "running");

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(async () => { await restarted.shutdown(); rmSync(join(directory, ".."), { recursive: true, force: true }); });
  await restarted.start();
  assert.deepEqual(restarted.activeRunIds, ["confined"]);
  assert.equal(await proxyStatus(socket, "denied-after.invalid"), 403, "the adopted run reaches its proxy at the same path");

  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  simulator.exit(containerOf("confined"), 0);
  await instance.waitFor(() => instance.runEvents("confined").some(event => event.kind === "lifecycle" && event.state === "exited"));
  const egress = instance.runEvents("confined").filter(event => event.kind === "network.egress").at(-1);
  assert.ok(egress?.kind === "network.egress");
  // Denials from before and after the restart are both reported.
  assert.deepEqual(egress.stats.deniedHosts.map(entry => entry.host).sort(), ["denied-after.invalid", "denied-before.invalid"]);
  await eventually(() => !existsSync(directory), 2000, "proxy directory removed with the exited run");
  await restarted.shutdown();
});

test("a restarted runner that cannot restore a restricted run's proxy ends the run with that reason", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator, restrictedNetwork: true });
  await first.instance.request<"start">({ op: "start", runId: "stranded", spec: cloneSpec({ network: RESTRICTED }), files: [], leaseMs: 60_000 });
  const directory = simulator.containers.get(containerOf("stranded"))!.binds[0].split(":")[0];
  await first.runner.shutdown();
  // The temporary directory was cleaned while the runner was down: a new one would not be visible in the container.
  rmSync(join(directory, ".."), { recursive: true, force: true });

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.get(containerOf("stranded"))?.state, "exited", "a container left without any network is stopped");
  assert.equal(existsSync(directory), false);

  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  await instance.waitFor(() => instance.runEvents("stranded").some(event => event.kind === "lifecycle" && event.state === "exited"));
  const events = instance.runEvents("stranded");
  assert.ok(events.some(event => event.kind === "lifecycle" && event.state === "exited" && event.reason === "egress-proxy-lost"));
  assert.ok(events.some(event => event.kind === "startup" && event.step === "reattach" && event.status === "failed" && /restricted-network proxy could not be restored/.test(event.detail ?? "")));
  await restarted.shutdown();
});

test("when a lease lapses the runner stops and removes the run on its own and reports it", async (t) => {
  const h = await harness(t, { restrictedNetwork: true });
  h.simulator.program = () => undefined;
  // The renewed run's first lease is short, but each renewal grants far more
  // than the renewal interval, so a slow, loaded host that delays a renewal
  // tick or two cannot let it lapse.
  const renewedLeaseMs = 300;
  const renewedStartedAt = Date.now();
  await h.instance.request<"start">({ op: "start", runId: "renewed", spec: cloneSpec(), files: [], leaseMs: renewedLeaseMs });
  const renew = setInterval(() => { void h.instance.request<"renew-lease">({ op: "renew-lease", runId: "renewed", leaseMs: 2000 }); }, 40);
  t.after(() => clearInterval(renew));
  await h.instance.request<"renew-lease">({ op: "renew-lease", runId: "renewed", leaseMs: 2000 });
  await h.instance.request<"start">({ op: "start", runId: "abandoned", spec: cloneSpec({
    network: { name: "bridge", policy: { mode: "restricted", allow: [], privateAddressAllow: [] } },
  }), files: [], leaseMs: 150 });
  const dir = h.simulator.containers.get(containerOf("abandoned"))!.binds[0].split(":")[0];
  assert.ok(existsSync(join(dir, "proxy.sock")));

  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "abandoned"), 3000, "reap report");
  assert.equal(h.simulator.containers.has(containerOf("abandoned")), false);
  assert.equal(existsSync(join(h.stateDir, "runs", "abandoned")), false);
  await eventually(() => !existsSync(dir), 2000, "expired proxy removed");
  const report = h.instance.reaped.find(entry => entry.runId === "abandoned")!;
  assert.equal(report.reason, "lease-expired");
  assert.equal(report.whileDown, false);
  assert.ok(h.simulator.operations.includes(`stop SIGTERM ${containerOf("abandoned")}`));
  // A renewed lease keeps its run past the deadline its first lease set.
  const pastFirstLease = renewedStartedAt + renewedLeaseMs * 2 - Date.now();
  if (pastFirstLease > 0) await new Promise(resolve => setTimeout(resolve, pastFirstLease));
  assert.equal(h.simulator.containers.get(containerOf("renewed"))?.state, "running");
  assert.equal(h.instance.reaped.some(report => report.runId === "renewed"), false);
});

test("a run survives a dropped channel for the grace window; past it the run is reaped and reported on reconnect", async (t) => {
  const h = await harness(t, { graceMs: 200 });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "reattached", spec: cloneSpec(), files: [], leaseMs: 50 });
  await h.instance.request<"start">({ op: "start", runId: "lapsed", spec: cloneSpec(), files: [], leaseMs: 50 });
  h.drop();
  await new Promise(resolve => setTimeout(resolve, 100));
  // Within the grace window both runs are alive although their 50 ms leases passed.
  assert.equal(h.simulator.containers.get(containerOf("lapsed"))?.state, "running");
  const early = await h.reconnect();
  await early.hello;
  await early.request<"renew-lease">({ op: "renew-lease", runId: "reattached", leaseMs: 10_000 });
  h.drop();

  await eventually(() => !h.simulator.containers.has(containerOf("lapsed")), 3000, "lapsed run removed");
  assert.equal(h.simulator.containers.get(containerOf("reattached"))?.state, "running");
  const later = await h.reconnect();
  const hello = await later.hello;
  assert.deepEqual(hello.reaped.map(report => [report.runId, report.reason, report.whileDown]), [["lapsed", "lease-expired", false]]);
  assert.deepEqual(hello.runs.map(run => run.runId), ["reattached"]);
  // Reported once: the next connection does not repeat it.
  const again = await h.reconnect();
  assert.deepEqual((await again.hello).reaped, []);
});

test("a restarted runner finds its containers by label and reaps those whose lease lapsed while it was down", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "expires", spec: cloneSpec(), files: [], leaseMs: 100 });
  await first.instance.request<"start">({ op: "start", runId: "survives", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  // Another runner's container on the same engine is left alone.
  await simulator.create(["--name", "someone-else", "--label", `${RUNNER_CONTAINER_LABELS.runner}=runner-2`, IMAGE]);
  await first.runner.shutdown();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(simulator.containers.get(containerOf("expires"))?.state, "running", "nothing reaps while the runner is down");

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.has(containerOf("expires")), false);
  assert.equal(existsSync(join(stateDir, "runs", "expires")), false);
  assert.equal(simulator.containers.get(containerOf("survives"))?.state, "running");
  assert.ok(simulator.containers.has("someone-else"));
  assert.deepEqual(restarted.activeRunIds, ["survives"]);

  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  const hello = await instance.hello;
  assert.deepEqual(hello.reaped.map(report => [report.runId, report.whileDown]), [["expires", true]]);
  assert.deepEqual(hello.runs.map(run => run.runId), ["survives"]);
  // The adopted run keeps streaming.
  simulator.emit(containerOf("survives"), "stdout", "still here\n");
  await instance.waitFor(() => instance.output("survives").includes("still here\n"));
});

test("a spec's labels never override ownership labels, so a runner without an instance adopts its run after a restart", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator, instanceHash: undefined });
  const spec = cloneSpec({
    labels: {
      "propr.task.id": "task-1",
      [RUNNER_CONTAINER_LABELS.instance]: "instance-a",
      [RUNNER_CONTAINER_LABELS.admission]: "forged-digest",
      [RUNNER_CONTAINER_LABELS.runner]: "runner-2",
      [RUNNER_CONTAINER_LABELS.run]: "other-run",
    },
  });
  await first.instance.request<"start">({ op: "start", runId: "labelled", spec, files: [], leaseMs: 60_000 });
  const name = runnerContainerName({ runnerId: "runner-1" }, "labelled");
  const labels = simulator.containers.get(name)!.labels;
  assert.equal(labels[RUNNER_CONTAINER_LABELS.runner], "runner-1");
  assert.equal(labels[RUNNER_CONTAINER_LABELS.run], "labelled");
  assert.equal(RUNNER_CONTAINER_LABELS.instance in labels, false, "a runner without an instance labels no instance");
  assert.equal(RUNNER_CONTAINER_LABELS.admission in labels, false, "a run without an admission token carries no admission label");
  assert.equal(labels["propr.task.id"], "task-1");
  await first.runner.shutdown();

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.activeRunIds, ["labelled"]);
  assert.equal(simulator.containers.get(name)?.state, "running");
  assert.ok(existsSync(join(stateDir, "runs", "labelled")), "the adopted run keeps its state");
});

test("a loopback listener inside the run relays bytes to the instance over the channel", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-mcp", spec: cloneSpec(), files: [] });
  // The instance side of the forward: an upper-casing echo server standing in for ProPR MCP.
  h.instance.channel.onMessage((message) => {
    if (message.type !== "forward" || message.action !== "data") return;
    const reply = Buffer.from(message.dataBase64!, "base64").toString("utf8").toUpperCase();
    h.instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "data", dataBase64: Buffer.from(reply).toString("base64") });
  });
  const { port } = await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-mcp", forwardId: "mcp", port: 0 });
  assert.ok(port > 0);

  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  const reply = await new Promise<string>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("data", data => resolve(data.toString("utf8")));
    socket.write("ping from the agent");
  });
  assert.equal(reply, "PING FROM THE AGENT");
  socket.end();
  await h.instance.waitFor(() => h.instance.forwards.some(message => message.action === "end"), 3000, "connection end");
  assert.deepEqual(h.instance.forwards.map(message => message.action).filter(action => action !== "data"), ["open", "end"]);
  assert.deepEqual(await h.instance.request<"close-forward">({ op: "close-forward", runId: "run-mcp", forwardId: "mcp" }), { closed: true });
});

test("while the channel is backed up a forward stops reading from its run, and resumes once the channel drains", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-mcp", spec: cloneSpec(), files: [] });
  // A transport that buffers: the instance reads it slowly, so `send` leaves bytes behind.
  h.drop();
  const pair = createInProcessRunnerChannelPair();
  let buffered = 0;
  const drainWaiters: Array<() => void> = [];
  const slow: RunnerSideChannel = {
    send: message => pair.runner.send(message),
    onMessage: listener => pair.runner.onMessage(listener),
    onClose: listener => pair.runner.onClose(listener),
    close: reason => pair.runner.close(reason),
    get closed() { return pair.runner.closed; },
    get bufferedBytes() { return buffered; },
    whenDrained: listener => { drainWaiters.push(listener); },
  };
  const instance = new TestInstance(pair.instance);
  await h.runner.connect(slow);
  const { port } = await instance.request<"open-forward">({ op: "open-forward", runId: "run-mcp", forwardId: "mcp", port: 0 });
  const received = () => instance.forwards.filter(message => message.action === "data").map(message => Buffer.from(message.dataBase64!, "base64").toString("utf8")).join("");

  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once("connect", resolve));
  // Every forward message counts against the bound, the connection's open included: it goes out first.
  await instance.waitFor(() => instance.forwards.some(message => message.action === "open"), 3000, "the connection's open");
  buffered = 2 * 1024 * 1024;
  socket.write("first");
  await instance.waitFor(() => received() === "first", 3000, "the first bytes");
  assert.equal(drainWaiters.length, 1, "the forward waits for the channel to drain");
  socket.write("second");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(received(), "first", "nothing more is read from the run while the channel is backed up");

  buffered = 0;
  for (const waiter of drainWaiters.splice(0)) waiter();
  await instance.waitFor(() => received() === "firstsecond", 3000, "the bytes held back");
});

test("while the channel is backed up, connection churn without data pauses the forward too", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-mcp", spec: cloneSpec(), files: [] });
  h.drop();
  const pair = createInProcessRunnerChannelPair();
  let buffered = 0;
  const drainWaiters: Array<() => void> = [];
  const slow: RunnerSideChannel = {
    send: message => pair.runner.send(message),
    onMessage: listener => pair.runner.onMessage(listener),
    onClose: listener => pair.runner.onClose(listener),
    close: reason => pair.runner.close(reason),
    get closed() { return pair.runner.closed; },
    get bufferedBytes() { return buffered; },
    whenDrained: listener => { drainWaiters.push(listener); },
  };
  const instance = new TestInstance(pair.instance);
  await h.runner.connect(slow);
  const { port } = await instance.request<"open-forward">({ op: "open-forward", runId: "run-mcp", forwardId: "mcp", port: 0 });
  const actions = (action: string) => instance.forwards.filter(message => message.action === action).length;

  buffered = 64 * 1024 * 1024;
  const churn = 200;
  for (let index = 0; index < churn; index += 1) {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    await new Promise(resolve => socket.once("connect", resolve));
    socket.destroy();
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(drainWaiters.length, 1, "control messages alone pause the forward");
  assert.ok(actions("open") + actions("end") < 2 * churn, `the forward stopped reading from its run (${actions("open")} opens, ${actions("end")} ends sent)`);

  buffered = 0;
  for (const waiter of drainWaiters.splice(0)) waiter();
  await instance.waitFor(() => actions("open") === churn && actions("end") === churn, 5000, "the held-back connection messages");
});

test("a forwarded connection still gets its response after the agent half-closes it", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-mcp", spec: cloneSpec(), files: [] });
  // The instance answers only after the agent's FIN arrived, and then finishes its own side.
  const received = new Map<number, string>();
  h.instance.channel.onMessage((message) => {
    if (message.type !== "forward") return;
    if (message.action === "data") received.set(message.connectionId, (received.get(message.connectionId) ?? "") + Buffer.from(message.dataBase64!, "base64").toString("utf8"));
    if (message.action !== "end") return;
    const reply = Buffer.from(`response to ${received.get(message.connectionId)}`);
    setTimeout(() => {
      h.instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "data", dataBase64: reply.subarray(0, 9).toString("base64") });
      h.instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "data", dataBase64: reply.subarray(9).toString("base64") });
      h.instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "end" });
    }, 50);
  });
  const { port } = await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-mcp", forwardId: "mcp", port: 0 });

  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  const response = await new Promise<string>((resolve, reject) => {
    let body = "";
    socket.on("error", reject);
    socket.on("data", data => { body += data.toString("utf8"); });
    socket.on("end", () => resolve(body));
    socket.end("request from the agent");
  });
  assert.equal(response, "response to request from the agent");
  assert.deepEqual(h.instance.forwards.map(message => message.action).filter(action => action !== "data"), ["open", "end"]);
});

test("a forwarded connection still carries the agent's bytes after the instance half-closes it", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-mcp", spec: cloneSpec(), files: [] });
  // The instance finishes its side as soon as the connection opens.
  h.instance.channel.onMessage((message) => {
    if (message.type === "forward" && message.action === "open") h.instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "end" });
  });
  const { port } = await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-mcp", forwardId: "mcp", port: 0 });

  // The agent keeps its side open after the instance finishes.
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  t.after(() => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("end", resolve);
    socket.resume();
  });
  socket.end("written after the instance finished");
  await h.instance.waitFor(() => h.instance.forwards.some(message => message.action === "end"), 3000, "agent end");
  const sent = h.instance.forwards.flatMap(message => message.action === "data" ? [Buffer.from(message.dataBase64!, "base64").toString("utf8")] : []).join("");
  assert.equal(sent, "written after the instance finished");
});

test("resource samples report CPU seconds and memory from Docker", async (t) => {
  const h = await harness(t, { sampleIntervalMs: 15 });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  await h.instance.waitFor(() => h.instance.runEvents("run-1").filter(event => event.kind === "sample").length >= 2);
  const samples = h.instance.runEvents("run-1").flatMap(event => event.kind === "sample" ? [event] : []);
  assert.equal(samples[0].memoryBytes, 128 * 1024 * 1024);
  assert.ok(samples[1].cpuSeconds! > samples[0].cpuSeconds!);
});

test("stop signals the run and reports its exit code; inspect reflects it", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec({ stdin: true }), files: [], stdinBase64: Buffer.from("prompt on stdin").toString("base64") });
  assert.equal(h.simulator.containers.get(containerOf("run-1"))!.stdin?.toString("utf8"), "prompt on stdin");
  assert.equal((await h.instance.request<"inspect">({ op: "inspect", runId: "run-1" })).running, true);
  assert.deepEqual(await h.instance.request<"stop">({ op: "stop", runId: "run-1", signal: "SIGTERM", timeoutMs: 1000 }), { exitCode: 143 });
  const inspection = await h.instance.request<"inspect">({ op: "inspect", runId: "run-1" });
  assert.equal(inspection.running, false);
  assert.equal(inspection.exitCode, 143);
  assert.ok(h.instance.runEvents("run-1").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === 143));
});

test("an interactive stdin stays open for write-stdin until the instance ends it (an agent login)", async (t) => {
  const h = await harness(t);
  const typed: string[] = [];
  h.simulator.program = (container, simulator) => {
    container.input!.on("data", (chunk: Buffer) => {
      typed.push(chunk.toString("utf8"));
      simulator.emit(container.name, "stdout", `echo ${chunk.toString("utf8")}`);
    });
    container.input!.on("end", () => simulator.exit(container.name, 0));
  };
  const capabilities = await h.instance.request<"capabilities">({ op: "capabilities" });
  assert.equal(capabilities.interactiveStdin, true);
  assert.equal(capabilities.transientInteractiveOutput, true);
  await h.instance.request<"start">({ op: "start", runId: "login-1", spec: cloneSpec({ stdin: true }), files: [], interactiveStdin: true });
  assert.ok(h.simulator.containers.get(containerOf("login-1"))?.createArgs.includes("--log-driver=none"));
  assert.deepEqual(readdirSync(join(h.stateDir, "runs", "login-1")), ["run.json"]);
  assert.deepEqual(await h.instance.request<"write-stdin">({ op: "write-stdin", runId: "login-1", dataBase64: Buffer.from("1\n").toString("base64") }), { written: 2 });
  await h.instance.request<"write-stdin">({ op: "write-stdin", runId: "login-1", dataBase64: Buffer.from("code-123\n").toString("base64") });
  await h.instance.waitFor(() => typed.join("") === "1\ncode-123\n", 3000, "stdin");
  await h.instance.request<"write-stdin">({ op: "write-stdin", runId: "login-1", end: true });
  await h.instance.waitFor(() => h.instance.runEvents("login-1").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === 0), 3000, "exit");
  const output = h.instance.runEvents("login-1").flatMap(event => event.kind === "output" ? [Buffer.from(event.dataBase64, "base64").toString("utf8")] : []).join("");
  assert.equal(output, "echo 1\necho code-123\n");
  assert.deepEqual(readdirSync(join(h.stateDir, "runs", "login-1")), ["run.json"]);
  await assert.rejects(h.instance.request<"write-stdin">({ op: "write-stdin", runId: "login-1", dataBase64: "eA==" }), /no open stdin/);
});

test("login output is replayable on a channel reconnect in memory, but a runner restart never adopts it", async (t) => {
  const h = await harness(t);
  const marker = "plain fixture terminal prompt";
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "login-volatile", spec: cloneSpec({ stdin: true }), files: [], interactiveStdin: true });
  const held = h.instance.received.get("login-volatile")!;
  h.drop();
  h.simulator.emit(containerOf("login-volatile"), "stdout", marker);
  const replay = await h.reconnect({ resume: { "login-volatile": held } });
  await replay.waitFor(() => replay.runEvents("login-volatile").some(event => event.kind === "output"
    && Buffer.from(event.dataBase64, "base64").toString("utf8") === marker), 2000, "transient replay");
  assert.deepEqual(replay.violations, []);
  const dir = join(h.stateDir, "runs", "login-volatile");
  assert.deepEqual(readdirSync(dir), ["run.json"]);
  const state = readFileSync(join(dir, "run.json"), "utf8");
  assert.ok(!state.includes(marker) && !state.includes(Buffer.from(marker).toString("base64")));
  assert.equal(JSON.parse(state).interactiveStdin, true);
  await h.runner.shutdown();
  const successor = new ProprRunner(h.options);
  try {
    await successor.start();
    assert.deepEqual(successor.activeRunIds, []);
    assert.equal(h.simulator.containers.has(containerOf("login-volatile")), false);
    assert.equal(existsSync(dir), false, "restart removes metadata and never creates a disk transcript");
  } finally { await successor.shutdown(); }
});

test("bounded transient buffering drops old output, preserves ordered recent feedback, and clears on close", () => {
  const spool = new TransientRunSpool(512, 2);
  const terminalEvent = (text: string) => ({ kind: "output" as const, stream: "stdout" as const, streamOffset: 0, dataBase64: Buffer.from(text).toString("base64") });
  spool.append(terminalEvent("oversized fixture " + "x".repeat(900)));
  const start = spool.endOffset;
  spool.append(terminalEvent("new prompt"));
  const promptEnd = spool.endOffset;
  spool.append(terminalEvent("new feedback"));
  const frames = spool.readFrom(0, 4096);
  assert.deepEqual(frames.map(x => x.event.kind), ["truncated", "output", "output"]);
  assert.deepEqual(frames[0], { offset: 0, end: start, event: { kind: "truncated", droppedBytes: start } });
  assert.deepEqual(frames[1], { offset: start, end: promptEnd, event: terminalEvent("new prompt") });
  spool.ack(promptEnd);
  assert.deepEqual(spool.readFrom(0, 4096).map(x => x.event), [terminalEvent("new feedback")]);
  spool.close();
  assert.deepEqual(spool.readFrom(0, 4096), []);
});

test("write-stdin is refused for a run without an interactive stdin, and interactiveStdin needs spec.stdin", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "login-2", spec: cloneSpec(), files: [], interactiveStdin: true }), /does not keep stdin open/);
  await h.instance.request<"start">({ op: "start", runId: "run-3", spec: cloneSpec({ stdin: true }), files: [], stdinBase64: "eA==" });
  assert.ok(existsSync(join(h.stateDir, "runs", "run-3", "spool")), "ordinary run output is still durable");
  assert.equal(h.simulator.containers.get(containerOf("run-3"))?.createArgs.includes("--log-driver=none"), false);
  await assert.rejects(h.instance.request<"write-stdin">({ op: "write-stdin", runId: "run-3", dataBase64: "eA==" }), /no open stdin/);
  await assert.rejects(h.instance.request<"write-stdin">({ op: "write-stdin", runId: "missing", dataBase64: "eA==" }), /Unknown run/);
});

test("a missing image is pulled at start with its progress as startup steps", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  const image = `ghcr.io/integry/propr-agent@sha256:${"d".repeat(64)}`;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec({ profile: { image } }), files: [] });
  const pull = h.instance.runEvents("run-1").flatMap(event => event.kind === "startup" && event.step === "pull" ? [event.status] : []);
  assert.deepEqual(pull, ["started", "progress", "progress", "completed"]);
});

test("runners sharing a Docker engine never remove each other's containers", async (t) => {
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const a = await harness(t, { backend: simulator });
  const b = await harness(t, { backend: simulator, runnerId: "runner-2" });
  const nameB = b.runner.containerName("task-42");
  assert.notEqual(nameB, containerOf("task-42"), "names are namespaced by runner");

  // Both runners run their own task-42 side by side.
  await a.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [] });
  await b.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [] });
  assert.equal(simulator.containers.get(containerOf("task-42"))?.state, "running");
  assert.equal(simulator.containers.get(nameB)?.state, "running");
  await b.instance.request<"remove">({ op: "remove", runId: "task-42" });
  assert.equal(simulator.containers.get(containerOf("task-42"))?.state, "running", "runner-2's removal leaves runner-1's run");

  // A container already holding the name is not runner-2's: its failed create does not remove it...
  await simulator.create(["--name", nameB, "--label", `${RUNNER_CONTAINER_LABELS.runner}=someone-else`, IMAGE]);
  const squatted = simulator.operations.length;
  await assert.rejects(b.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [] }), /is in use/);
  assert.ok(simulator.containers.has(nameB), "a failed create removes nothing");
  // ...and neither does removing a run runner-2 does not track.
  assert.deepEqual(await b.instance.request<"remove">({ op: "remove", runId: "task-42" }), { removed: false });
  assert.ok(simulator.containers.has(nameB));
  assert.ok(!simulator.operations.slice(squatted).includes(`rm ${nameB}`), "runner-2 never tried to remove it");
  assert.equal(simulator.containers.get(containerOf("task-42"))?.state, "running");
});

/** Someone else's container holding the name runner-1 gives `runId`, running and carrying a file. */
async function squat(simulator: DockerSimulator, runId: string) {
  const name = containerOf(runId);
  await simulator.create(["--name", name, "--label", `${RUNNER_CONTAINER_LABELS.runner}=someone-else`, IMAGE]);
  await simulator.start(name, { onStdout: () => undefined, onStderr: () => undefined });
  simulator.writeFile(name, "/run/propr-result/secret", "not this runner's");
  return name;
}

/** Operations that stop, remove or read the named container. */
const touching = (simulator: DockerSimulator, name: string) => simulator.operations.filter(op => /^(stop|rm)/.test(op) && op.endsWith(name));

/** Holds a start at one of the engine calls it makes before its own container exists. */
function holdStartAt(simulator: DockerSimulator, step: "image inspection" | "image pull" | "create") {
  let release: (() => void) | undefined;
  const held = () => new Promise<void>(resolve => { release = resolve; });
  if (step === "image inspection") {
    const inspectImage = simulator.imageArchitecture.bind(simulator);
    simulator.imageArchitecture = async (image) => { await held(); return inspectImage(image); };
  } else if (step === "image pull") {
    simulator.images.delete(IMAGE);
    const pull = simulator.pullImage.bind(simulator);
    simulator.pullImage = async (image, onProgress) => { await held(); return pull(image, onProgress); };
  } else {
    simulator.beforeCreate = held;
  }
  return { get reached() { return release !== undefined; }, release: () => release!() };
}

for (const step of ["image inspection", "image pull", "create"] as const) {
  test(`removing a run whose start is pending at ${step} never touches a foreign container holding its name`, async (t) => {
    const h = await harness(t, { leaseCheckMs: 60_000 });
    h.simulator.program = () => undefined;
    const name = await squat(h.simulator, "task-42");
    const hold = holdStartAt(h.simulator, step);
    const starting = h.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [] });
    await eventually(() => hold.reached, 2000, `${step} pending`);

    // The registered start owns nothing yet: nothing of the foreign container is read or reported as the run's...
    await assert.rejects(h.instance.request<"collect">({ op: "collect", runId: "task-42" }), /has no container yet/);
    const inspected = await h.instance.request<"inspect">({ op: "inspect", runId: "task-42" });
    assert.equal(inspected.exists, false);
    assert.equal(inspected.running, false);
    // ...and its removal cancels the start without a name-based operation.
    const removing = h.instance.request<"remove">({ op: "remove", runId: "task-42" });
    if (step === "create") await assert.rejects(removing, /creation.*unconfirmed/i);
    else assert.deepEqual(await removing, { removed: true });
    assert.deepEqual(touching(h.simulator, name), []);
    assert.equal(h.simulator.containers.get(name)?.state, "running", "the foreign container still runs");

    hold.release();
    await assert.rejects(starting, /removed while it was starting/);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(touching(h.simulator, name), [], "the cancelled start's cleanup removes nothing it did not create");
    assert.equal(h.simulator.containers.get(name)?.state, "running");
    assert.equal(h.simulator.containers.get(name)?.labels[RUNNER_CONTAINER_LABELS.runner], "someone-else");
    assert.deepEqual(h.runner.activeRunIds, []);
    assert.deepEqual(h.runner.pendingCleanups, []);
    assert.equal(h.runner.hasOutstandingWork, false);
  });

  test(`a lease lapsing while a start is pending at ${step} never stops or removes a foreign container holding its name`, async (t) => {
    const h = await harness(t);
    h.simulator.program = () => undefined;
    const name = await squat(h.simulator, "task-42");
    const hold = holdStartAt(h.simulator, step);
    const starting = h.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [], leaseMs: 20 });
    await eventually(() => hold.reached, 2000, `${step} pending`);
    if (step === "create") {
      await eventually(() => h.runner.activeRunIds.length === 0, 3000, "lease cancelled the pending create");
      assert.equal(h.instance.reaped.length, 0, "create still pending");
    } else {
      await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "task-42"), 3000, "reap report");
    }
    assert.deepEqual(touching(h.simulator, name), []);
    assert.equal(h.simulator.containers.get(name)?.state, "running", "the foreign container still runs");
    assert.deepEqual(h.runner.activeRunIds, []);

    hold.release();
    await assert.rejects(starting, /removed while it was starting/);
    await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "task-42"), 3000, "confirmed reap");
    // Later lease checks owe nothing under the name either.
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(touching(h.simulator, name), []);
    assert.equal(h.simulator.containers.get(name)?.state, "running");
    assert.deepEqual(h.runner.pendingCleanups, []);
    assert.deepEqual(h.runner.pendingReaps, []);
    assert.equal(h.instance.reaped.filter(report => report.runId === "task-42").length, 1, "reported once");
    assert.equal(existsSync(join(h.stateDir, "reaping.json")) ? readFileSync(join(h.stateDir, "reaping.json"), "utf8") : "[]", "[]", "no reap of the name is committed");
  });
}

test("a forward id is unique across runs, so replies cannot reach another run's connection", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-a", spec: cloneSpec(), files: [] });
  await h.instance.request<"start">({ op: "start", runId: "run-b", spec: cloneSpec(), files: [] });
  await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-a", forwardId: "mcp", port: 0 });
  await assert.rejects(h.instance.request<"open-forward">({ op: "open-forward", runId: "run-b", forwardId: "mcp", port: 0 }), /Forward mcp is already open/);
  const other = await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-b", forwardId: "mcp-b", port: 0 });
  assert.ok(other.port > 0);
});

/** A forward sidecar the test drives: it reports listening and exits only when told to. */
function heldSidecar() {
  const stdout = new PassThrough();
  let exit!: (code: number | null) => void;
  const exited = new Promise<number | null>(resolve => { exit = resolve; });
  const process: BackendProcess = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), exited, kill: () => undefined };
  return { process, exit, listen: (port: number) => stdout.write(encodeForwardFrame(FORWARD_FRAME.listening, 0, Buffer.from(String(port)))) };
}

test("a forward that fails after it was closed never unregisters the forward that replaced it", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-a", spec: cloneSpec(), files: [] });
  const held = heldSidecar();
  const realExec = h.simulator.exec.bind(h.simulator);
  let execs = 0;
  h.simulator.exec = (container, argv) => (execs++ === 0 ? held.process : realExec(container, argv));
  const first = h.instance.request<"open-forward">({ op: "open-forward", runId: "run-a", forwardId: "mcp", port: 0 });
  const firstOutcome = first.then(() => "opened", (error: Error) => error.message);
  await eventually(() => execs === 1, 2000, "first sidecar started");
  assert.deepEqual(await h.instance.request<"close-forward">({ op: "close-forward", runId: "run-a", forwardId: "mcp" }), { closed: true });
  const second = await h.instance.request<"open-forward">({ op: "open-forward", runId: "run-a", forwardId: "mcp", port: 0 });
  assert.ok(second.port > 0);
  // The first sidecar only exits now: its failure belongs to it alone.
  held.exit(1);
  assert.match(await firstOutcome, /Forward sidecar exited/);
  assert.deepEqual(await h.instance.request<"close-forward">({ op: "close-forward", runId: "run-a", forwardId: "mcp" }), { closed: true });
});

test("a forward closed while its sidecar started does not report success once the sidecar listens", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-a", spec: cloneSpec(), files: [] });
  const held = heldSidecar();
  h.simulator.exec = () => held.process;
  const opening = h.instance.request<"open-forward">({ op: "open-forward", runId: "run-a", forwardId: "mcp", port: 0 });
  const outcome = opening.then(() => "opened", (error: Error) => error.message);
  assert.deepEqual(await h.instance.request<"close-forward">({ op: "close-forward", runId: "run-a", forwardId: "mcp" }), { closed: true });
  held.listen(43210);
  assert.match(await outcome, /closed while it was opening/);
  assert.deepEqual(await h.instance.request<"close-forward">({ op: "close-forward", runId: "run-a", forwardId: "mcp" }), { closed: false });
});

test("a collection never reads a replacement run's container, and fails once its run is removed", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
  const name = containerOf("run-1");
  h.simulator.writeFile(name, "/out/a", "from A");
  h.simulator.writeFile(name, "/out/b", "from A");
  let release!: () => void;
  let reads = 0;
  h.simulator.beforeCopyOut = () => (reads++ === 0 ? new Promise(resolve => { release = resolve; }) : Promise.resolve());
  const collecting = h.instance.request<"collect">({ op: "collect", runId: "run-1", files: ["/out/a", "/out/b"] });
  const outcome = collecting.then(() => "collected", (error: Error) => error.message);
  await eventually(() => release !== undefined, 2000, "first read pending");
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "run-1" }), { removed: true });
  // The name stays reserved while the collection still reads it.
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] }), /still being cleaned up/);
  release();
  assert.match(await outcome, /removed while its files were being collected/);
  assert.equal(reads, 1, "nothing is read past the removal");
  await h.instance.request<"start">({ op: "start", runId: "run-1", spec: cloneSpec(), files: [] });
});

test("a failed removal at lease expiry is retried until the run is gone, and the lease cannot be renewed meanwhile", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  await h.instance.request<"start">({ op: "start", runId: "flaky", spec: cloneSpec(), files: [], leaseMs: 30 });
  h.simulator.failRemovals = 2;
  await eventually(() => h.simulator.operations.filter(op => op === `rm-failed ${containerOf("flaky")}`).length === 2, 3000, "two failed removals");
  await assert.rejects(h.instance.request<"renew-lease">({ op: "renew-lease", runId: "flaky", leaseMs: 60_000 }), /being removed/);
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "flaky"), 3000, "reap report");
  assert.equal(h.simulator.containers.has(containerOf("flaky")), false);
  assert.deepEqual(h.runner.activeRunIds, []);
  assert.deepEqual(rejections, []);
});

test("a failed explicit removal keeps the run tracked and under lease enforcement", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "kept", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  h.simulator.failRemovals = 1;
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "kept" }), /Cannot connect/);
  assert.deepEqual(h.runner.activeRunIds, ["kept"]);
  // Still the runner's: output streams, and a lapsed lease reaps it.
  h.simulator.emit(containerOf("kept"), "stdout", "after the failed removal\n");
  await h.instance.waitFor(() => h.instance.output("kept").includes("after the failed removal"));
  await h.instance.request<"renew-lease">({ op: "renew-lease", runId: "kept", leaseMs: 20 });
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "kept"), 3000, "reap report");
  assert.equal(h.simulator.containers.has(containerOf("kept")), false);
});

test("remove retries after a reply is lost or the start was never delivered receive authenticated absence", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "lost-reply", spec: cloneSpec(), files: [] });
  // Drop the channel in the engine's remove callback, after physical removal but before the runner can reply.
  let dropped = false;
  h.simulator.afterRemove = async () => { h.drop(); dropped = true; };
  void h.instance.request<"remove">({ op: "remove", runId: "lost-reply" }).catch(() => undefined);
  await eventually(() => dropped && !h.runner.activeRunIds.length, 2000, "removal settled on the disconnected runner");
  h.simulator.afterRemove = undefined;
  const connected = await h.reconnect();
  assert.equal(connected.reaped.length, 0, "the original explicit removal produces no reap");
  assert.deepEqual(await connected.request<"remove">({ op: "remove", runId: "lost-reply" }), { removed: false });
  // The second handle was reserved by the instance but did not reach this runner in a start request.
  assert.deepEqual(await connected.request<"remove">({ op: "remove", runId: "undelivered" }), { removed: false });
});

test("a restarted runner cannot attest to absence while a previously issued create is unaccounted for", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  const runId = "pending-at-crash";
  const name = containerOf(runId);
  let reached = false;
  h.simulator.beforeCreate = () => { reached = true; return new Promise<void>(() => {}); };
  void h.instance.request<"start">({ op: "start", runId, spec: cloneSpec(), files: [] }).catch(() => undefined);
  await eventually(() => reached, 2000, "the first runner issued create");
  await h.runner.shutdown();
  const restarted = new ProprRunner(h.options);
  t.after(() => restarted.shutdown());
  await restarted.start();
  const channel = createInProcessRunnerChannelPair();
  const connected = new TestInstance(channel.instance);
  await restarted.connect(channel.runner);
  await assert.rejects(connected.request<"remove">({ op: "remove", runId }), /creation.*unconfirmed/i);
  assert.deepEqual(restarted.pendingReconciliations, [name]);
  assert.equal(connected.reaped.length, 0);

  // The simulator then exposes the delayed result of the old request to the same engine.
  h.simulator.beforeCreate = undefined;
  await h.simulator.create(["--name", name,
    "--label", `${RUNNER_CONTAINER_LABELS.runner}=runner-1`,
    "--label", `${RUNNER_CONTAINER_LABELS.instance}=instance-abc`,
    "--label", `${RUNNER_CONTAINER_LABELS.run}=${runId}`, IMAGE]);
  // Label-checked physical removal settles the uncertainty, not the earlier empty listing.
  assert.deepEqual(await connected.request<"remove">({ op: "remove", runId }), { removed: false });
  assert.equal(h.simulator.containers.has(name), false);
  assert.deepEqual(restarted.pendingReconciliations, []);
});

test("failed create client with a reachable engine can still leave an execution pending", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  const runId = "lost-create-reply";
  const name = containerOf(runId);
  let deliver!: () => Promise<void>;
  const create = h.simulator.create.bind(h.simulator);
  h.simulator.create = async (args) => {
    // Capture arguments as the engine received them before the client lost its reply.
    const wireArgs = args.filter((arg, index) => arg !== "--env-file" && args[index - 1] !== "--env-file");
    deliver = () => create(wireArgs);
    throw new Error("create transport closed while awaiting the engine");
  };
  await assert.rejects(h.instance.request<"start">({ op: "start", runId, spec: cloneSpec(), files: [] }), /transport closed/);
  assert.equal(h.simulator.containers.has(name), false);
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId }), /creation.*unconfirmed/i);
  await checkLeasesNow(h.runner);
  assert.deepEqual(h.runner.pendingReconciliations, [name], "an empty engine inspection is not enough");
  await deliver();
  assert.ok(h.simulator.containers.has(name));
  await checkLeasesNow(h.runner);
  assert.equal(h.simulator.containers.has(name), false);
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId }), { removed: false });
});

test("failure to persist the before-create marker does not send a create", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  mkdirSync(join(h.stateDir, "unconfirmed.json.tmp")); // prevent the atomic state write
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "not-sent", spec: cloneSpec(), files: [] }), /EISDIR|EACCES/);
  assert.ok(!h.simulator.operations.some(operation => operation.startsWith("create ")));
  assert.deepEqual(h.runner.pendingReconciliations, []);
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "not-sent" }), { removed: false });
});

test("a run removed while its container is being created never starts, and its late container is removed", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  let release!: () => void;
  h.simulator.beforeCreate = () => new Promise(resolve => { release = resolve; });
  const starting = h.instance.request<"start">({ op: "start", runId: "racing", spec: cloneSpec(), files: [] });
  await eventually(() => release !== undefined, 2000, "create pending");
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "racing" }), /creation.*unconfirmed/i);
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "racing" }), /creation.*unconfirmed/i);
  assert.ok(!h.instance.runEvents("racing").some(event => event.kind === "lifecycle" && event.state === "removed"));
  h.simulator.beforeCreate = undefined;
  release();
  await assert.rejects(starting, /removed while it was starting/);
  assert.equal(h.simulator.containers.has(containerOf("racing")), false, "late container removed");
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "racing" }), { removed: false });
  assert.ok(!h.simulator.operations.some(op => op.startsWith("cp ")));
  assert.deepEqual(h.runner.activeRunIds, []);
  assert.deepEqual(readdirSync(join(h.stateDir, "runs")), []);
});

test("a run whose lease lapses while its container is being created never starts", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => { throw new Error("must not start"); };
  let release!: () => void;
  h.simulator.beforeCreate = () => new Promise(resolve => { release = resolve; });
  const starting = h.instance.request<"start">({ op: "start", runId: "slow", spec: cloneSpec(), files: [], leaseMs: 20 });
  await eventually(() => release !== undefined && h.runner.activeRunIds.length === 0, 3000, "lease cancelled the pending create");
  assert.ok(!h.instance.reaped.some(report => report.runId === "slow"), "the still-pending create has not been reaped");
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "slow" }), /creation.*unconfirmed/i);
  h.simulator.beforeCreate = undefined;
  release();
  await assert.rejects(starting, /removed while it was starting/);
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "slow"), 3000, "reap report after cleanup");
  assert.equal(h.simulator.containers.has(containerOf("slow")), false, "late container removed");
  assert.deepEqual(h.runner.activeRunIds, []);
});

test("a response finishing after a reconnect never reaches the new connection", async (t) => {
  const h = await harness(t);
  let release!: () => void;
  h.simulator.beforeInspect = () => new Promise(resolve => { release = resolve; });
  // Connection A asks; its inspection is still pending when A drops.
  void h.instance.request<"inspect">({ op: "inspect", runId: "anything" }).catch(() => undefined);
  await eventually(() => release !== undefined, 2000, "inspect pending");
  h.drop();
  h.simulator.beforeInspect = undefined;
  const b = await h.reconnect();
  const responses: unknown[] = [];
  b.channel.onMessage(message => { if (message.type === "response") responses.push(message); });
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(responses, [], "A's response is not delivered to B");
  // B's own request 1 gets its own answer.
  const capabilities = await b.request<"capabilities">({ op: "capabilities" });
  assert.equal(capabilities.runnerId, "runner-1");
});

test("a reap reported while connected is repeated on reconnect until the instance acknowledges it", async (t) => {
  const h = await harness(t, {}, { ackReaped: false });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "lost", spec: cloneSpec(), files: [], leaseMs: 20 });
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "lost"), 3000, "live report");
  // The instance never confirmed it (its channel dropped with the report in flight).
  assert.deepEqual(h.runner.pendingReapedRuns.map(report => report.runId), ["lost"]);
  h.drop();
  const next = await h.reconnect();
  assert.deepEqual((await next.hello).reaped.map(report => report.runId), ["lost"]);
  // Welcomed with it: not repeated again.
  const again = await h.reconnect();
  assert.deepEqual((await again.hello).reaped, []);

  // An acknowledged live report is not repeated either.
  await again.request<"start">({ op: "start", runId: "acked", spec: cloneSpec(), files: [], leaseMs: 20 });
  await again.waitFor(() => again.reaped.some(report => report.runId === "acked"), 3000, "live report");
  await eventually(() => h.runner.pendingReapedRuns.length === 0, 2000, "acknowledged");
  const last = await h.reconnect();
  assert.deepEqual((await last.hello).reaped, []);
});

test("a container Docker could not start is reported as a failed start and removed", async (t) => {
  const h = await harness(t);
  h.simulator.startError = 'exec: "claude": executable file not found in $PATH';
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "broken", spec: cloneSpec(), files: [] }), /executable file not found/);
  assert.equal(h.simulator.containers.has(containerOf("broken")), false);
  assert.deepEqual(h.runner.activeRunIds, []);
});

test("a start cancelled mid-startup keeps its run id reserved until its cleanup settles, so it never removes a replacement", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  let release!: () => void;
  h.simulator.beforeStart = () => new Promise(resolve => { release = resolve; });
  const first = h.instance.request<"start">({ op: "start", runId: "reused", spec: cloneSpec(), files: [] });
  await eventually(() => release !== undefined, 2000, "start pending");
  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "reused" }), { removed: true });
  // The first start's cleanup is still outstanding: a replacement under the same id must wait.
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "reused", spec: cloneSpec(), files: [] }), /still being cleaned up/);
  h.simulator.beforeStart = undefined;
  release();
  await assert.rejects(first, /removed while it was starting/);
  // Once settled, the replacement starts and nothing of the first start touches it.
  const removalsBefore = h.simulator.operations.filter(op => op === `rm ${containerOf("reused")}`).length;
  await h.instance.request<"start">({ op: "start", runId: "reused", spec: cloneSpec(), files: [] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(h.simulator.containers.get(containerOf("reused"))?.state, "running");
  assert.equal(h.simulator.operations.filter(op => op === `rm ${containerOf("reused")}`).length, removalsBefore);
  assert.deepEqual(h.runner.activeRunIds, ["reused"]);
});

/** Holds the next removal of `container` before it reaches the engine; resolves `released` to let it go on. */
function holdRemoval(simulator: DockerSimulator, container: string) {
  let release!: () => void;
  let reached = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  simulator.beforeRemove = async (name) => {
    if (name !== container) return;
    simulator.beforeRemove = undefined;
    reached = true;
    await held;
  };
  return { release, get reached() { return reached; } };
}

test("a start cancelled by a removal that then fails is retired once its own cleanup removed the container", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  h.simulator.program = () => undefined;
  let releaseStart!: () => void;
  h.simulator.beforeStart = () => new Promise(resolve => { releaseStart = resolve; });
  const start = h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  await eventually(() => releaseStart !== undefined, 2000, "start pending");
  h.simulator.beforeStart = undefined;

  const removal = holdRemoval(h.simulator, containerOf("r"));
  h.simulator.failRemovals = 1;
  const remove = h.instance.request<"remove">({ op: "remove", runId: "r" });
  await eventually(() => removal.reached, 2000, "removal outstanding");
  // The start completes while the removal is outstanding: it gives up and queues its cleanup behind the removal.
  releaseStart();
  await new Promise(resolve => setTimeout(resolve, 20));
  removal.release();
  await assert.rejects(remove, /Cannot connect to the Docker daemon/);
  await assert.rejects(start, /removed while it was starting/);

  assert.equal(h.simulator.containers.has(containerOf("r")), false, "the start's own cleanup removed its container");
  assert.deepEqual(h.runner.activeRunIds, [], "the cancelled start leaves no registered run");
  assert.deepEqual(h.runner.pendingCleanups, []);
  assert.equal(existsSync(join(h.stateDir, "runs", "r")), false, "nothing of the run remains");
  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  assert.deepEqual(h.runner.activeRunIds, ["r"]);
  assert.equal(h.simulator.containers.get(containerOf("r"))?.state, "running");
});

test("a cancelled start retired after a failed removal keeps its container's removal owed, and its run id reserved, when its own cleanup fails too", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  h.simulator.program = () => undefined;
  let releaseStart!: () => void;
  h.simulator.beforeStart = () => new Promise(resolve => { releaseStart = resolve; });
  const start = h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  await eventually(() => releaseStart !== undefined, 2000, "start pending");
  h.simulator.beforeStart = undefined;

  const removal = holdRemoval(h.simulator, containerOf("r"));
  h.simulator.failRemovals = 2;
  const remove = h.instance.request<"remove">({ op: "remove", runId: "r" });
  await eventually(() => removal.reached, 2000, "removal outstanding");
  releaseStart();
  await new Promise(resolve => setTimeout(resolve, 20));
  removal.release();
  await assert.rejects(remove);
  await assert.rejects(start, /removed while it was starting/);

  assert.ok(h.simulator.containers.has(containerOf("r")), "both removals failed");
  assert.deepEqual(h.runner.activeRunIds, [], "the cancelled start leaves no registered run");
  assert.deepEqual(h.runner.pendingCleanups, [containerOf("r")], "the container's removal stays owed");
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /still being cleaned up/);
});

test("a start whose create fails after a removal cancelled it leaves nothing registered or owed", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  let failCreate!: (error: Error) => void;
  h.simulator.beforeCreate = () => new Promise((_, reject) => { failCreate = reject; });
  const start = h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  await eventually(() => failCreate !== undefined, 2000, "create pending");
  h.simulator.beforeCreate = undefined;

  // The start owns no container yet: the removal cancels it without asking the engine for anything.
  h.simulator.failRemovals = 1;
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "r" }), /creation.*unconfirmed/i);
  assert.equal(h.simulator.failRemovals, 1, "no removal reached the engine");
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /still being cleaned up/);
  failCreate(new RunnerCreateNotSubmittedError("engine refused the create"));
  await assert.rejects(start, /removed while it was starting/);
  h.simulator.failRemovals = 0;

  assert.deepEqual(h.runner.activeRunIds, [], "the cancelled start leaves no registered run");
  assert.deepEqual(h.runner.pendingCleanups, [], "a start that created nothing owes no removal");
  assert.ok(!h.simulator.operations.some(op => op.startsWith("rm")), "nothing was removed by name");
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  assert.deepEqual(h.runner.activeRunIds, ["r"]);
});

/** The engine creates the container, but its client fails before answering (a lost connection, the command timeout). */
function failCreateAfterCreating(simulator: DockerSimulator) {
  simulator.afterCreate = async () => { simulator.afterCreate = undefined; throw new Error("docker create failed: exit null"); };
}

test("a create that fails after the engine created the container has that container removed before the start settles", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  failCreateAfterCreating(h.simulator);
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /docker create failed/);

  assert.equal(h.simulator.containers.has(containerOf("r")), false, "the container the failed create left behind is removed");
  assert.deepEqual(h.runner.activeRunIds, []);
  assert.deepEqual(h.runner.pendingCleanups, []);
  assert.deepEqual(h.runner.pendingReconciliations, []);
  assert.equal(h.runner.hasOutstandingWork, false);
  // The name is free again: the run can be started anew.
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  assert.equal(h.simulator.containers.get(containerOf("r"))?.state, "running");
});

test("a create that failed and cannot be checked stays owed a reconciliation, reserving its run id, until the engine answers", async (t) => {
  const h = await harness(t, { leaseCheckMs: 600_000 });
  failCreateAfterCreating(h.simulator);
  h.simulator.inspectError = "cannot connect to the Docker daemon";
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /docker create failed/);

  assert.ok(h.simulator.containers.has(containerOf("r")), "the engine created it");
  assert.deepEqual(h.runner.activeRunIds, []);
  assert.deepEqual(h.runner.pendingReconciliations, [containerOf("r")]);
  assert.ok(h.runner.hasOutstandingWork, "an owed reconciliation keeps the supervisor alive");
  assert.deepEqual(JSON.parse(readFileSync(join(h.stateDir, "unconfirmed.json"), "utf8")), [{ container: containerOf("r"), runId: "r", awaitingReply: true }]);
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /still being cleaned up/);

  // Still unreachable: the reconciliation stays owed, and nothing is removed unconfirmed.
  await checkLeasesNow(h.runner);
  assert.deepEqual(h.runner.pendingReconciliations, [containerOf("r")]);
  assert.ok(!h.simulator.operations.some(op => op.startsWith("rm")));

  // Reachable, but the removal fails (as does the same check's retry of owed removals): the reconciliation became an owed removal.
  h.simulator.inspectError = undefined;
  h.simulator.failRemovals = 2;
  await checkLeasesNow(h.runner);
  assert.deepEqual(h.runner.pendingReconciliations, []);
  assert.deepEqual(h.runner.pendingCleanups, [containerOf("r")]);
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /still being cleaned up/);

  await checkLeasesNow(h.runner);
  assert.equal(h.simulator.containers.has(containerOf("r")), false);
  assert.deepEqual(h.runner.pendingCleanups, []);
  assert.equal(h.runner.hasOutstandingWork, false);
  assert.deepEqual(h.runner.pendingReapedRuns, [], "a failed start is not a lease reap");
});

test("a failed create never removes a foreign container holding the run's name, even once the engine answers late", async (t) => {
  const h = await harness(t, { leaseCheckMs: 600_000 });
  h.simulator.program = () => undefined;
  const name = await squat(h.simulator, "task-42");
  h.simulator.inspectError = "cannot connect to the Docker daemon";
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "task-42", spec: cloneSpec(), files: [] }), /in use/);
  assert.deepEqual(h.runner.pendingReconciliations, [name]);

  h.simulator.inspectError = undefined;
  await checkLeasesNow(h.runner);
  assert.deepEqual(h.runner.pendingReconciliations, []);
  assert.deepEqual(h.runner.pendingCleanups, []);
  assert.deepEqual(touching(h.simulator, name), []);
  assert.equal(h.simulator.containers.get(name)?.state, "running", "the foreign container still runs");
  assert.equal(h.runner.hasOutstandingWork, false);
});

for (const cancel of ["removal", "lapsed lease"] as const) {
  test(`a start cancelled by a ${cancel} whose create then fails after creating the container still has it removed`, async (t) => {
    const h = await harness(t, cancel === "removal" ? { leaseCheckMs: 60_000 } : {});
    let failCreate!: (error: Error) => void;
    h.simulator.afterCreate = () => new Promise((_, reject) => { failCreate = reject; });
    const start = h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [], ...(cancel === "removal" ? {} : { leaseMs: 20 }) });
    start.catch(() => undefined);
    await eventually(() => failCreate !== undefined, 2000, "create pending");
    h.simulator.afterCreate = undefined;
    if (cancel === "removal") await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "r" }), /creation.*unconfirmed/i);
    else await eventually(() => h.runner.activeRunIds.length === 0, 3000, "lease cancelled the pending create");
    assert.equal(h.instance.reaped.length, 0, "no proof before the engine answers");
    assert.ok(h.simulator.containers.has(containerOf("r")), "the cancellation touched nothing under the name");

    failCreate(new Error("docker create failed: exit null"));
    await assert.rejects(start, /removed while it was starting/);
    assert.equal(h.simulator.containers.has(containerOf("r")), false, "the cancelled start's cleanup removed what its create left behind");
    assert.deepEqual(h.runner.pendingReconciliations, []);
    assert.deepEqual(h.runner.pendingCleanups, []);
    assert.equal(h.instance.reaped.filter(report => report.runId === "r").length, cancel === "removal" ? 0 : 1);
  });
}

test("a restarted runner removes the container an unchecked failed create left behind, without reporting it as reaped", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  const h = await harness(t, { stateDir, backend: simulator, leaseCheckMs: 600_000 });
  failCreateAfterCreating(simulator);
  simulator.inspectError = "cannot connect to the Docker daemon";
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] }), /docker create failed/);
  assert.ok(simulator.containers.has(containerOf("r")));
  await h.runner.shutdown();
  simulator.inspectError = undefined;

  const restarted = new ProprRunner({ ...h.options });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.has(containerOf("r")), false);
  assert.deepEqual(restarted.pendingReconciliations, []);
  assert.deepEqual(restarted.pendingCleanups, []);
  assert.deepEqual(restarted.pendingReapedRuns, [], "a failed start is not a lease reap");
  assert.equal(readFileSync(join(stateDir, "unconfirmed.json"), "utf8").trim(), "[]");
  assert.equal(restarted.hasOutstandingWork, false);
});

test("a container whose removal is still owed reserves its run id until the retried removal succeeds", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  h.simulator.startError = "engine refused";
  h.simulator.failRemovals = 1;
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] }), /engine refused/);
  assert.deepEqual(h.runner.pendingCleanups, [containerOf("owed")]);
  assert.ok(h.runner.hasOutstandingWork, "an owed removal is outstanding work");
  h.simulator.startError = undefined;
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] }), /still being cleaned up/);
  assert.equal(h.simulator.containers.get(containerOf("owed"))?.state, "created", "the owed container is untouched by the refused start");
});

test("a restarted runner removes containers whose removal was owed, without reporting them as reaped", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  const h = await harness(t, { stateDir, backend: simulator, leaseCheckMs: 60_000 });
  simulator.startError = "engine refused";
  simulator.failRemovals = 1;
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] }), /engine refused/);
  assert.ok(simulator.containers.has(containerOf("owed")));
  await h.runner.shutdown();

  const restarted = new ProprRunner({ ...h.options });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.has(containerOf("owed")), false);
  assert.deepEqual(restarted.pendingCleanups, []);
  assert.deepEqual(restarted.pendingReapedRuns, [], "an owed removal is not a lease reap");
});

test("a state directory claimed by another runner identity is refused", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.program = () => undefined;
  const a = new ProprRunner({ runnerId: "laptop", instanceHash: "instance-a", stateDir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10 });
  t.after(() => a.shutdown());
  await a.start();
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await a.connect(pair.runner);
  await instance.request<"start">({ op: "start", runId: "run-a", spec: cloneSpec(), files: [] });

  assert.throws(() => new ProprRunner({ runnerId: "laptop", instanceHash: "instance-b", stateDir, backend: simulator }), /belongs to runner laptop serving instance instance-a/);
  assert.throws(() => new ProprRunner({ runnerId: "laptop", stateDir, backend: simulator }), /belongs to runner laptop/);
  assert.throws(() => new ProprRunner({ runnerId: "desktop", instanceHash: "instance-a", stateDir, backend: simulator }), /belongs to runner laptop/);
  assert.ok(existsSync(join(stateDir, "runs", "run-a", "run.json")), "runner A's lease and spool survive");
  // The same identity may use its own directory again, once runner A no longer does.
  await a.shutdown();
  const again = new ProprRunner({ runnerId: "laptop", instanceHash: "instance-a", stateDir, backend: simulator });
  await again.shutdown();
});

test("a closed channel is refused at once instead of leaving the handshake pending", async (t) => {
  const h = await harness(t);
  const pair = createInProcessRunnerChannelPair();
  pair.runner.close("gone");
  await assert.rejects(h.runner.connect(pair.runner), /Channel closed before the runner connected/);
});

test("an engine that cannot be inspected after the attachment ends is not taken for an exit; the run is reattached once it answers", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "flaky-engine", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  const container = containerOf("flaky-engine");
  h.simulator.inspectError = "Cannot connect to the Docker daemon";
  h.simulator.dropAttachments(container);
  await h.instance.waitFor(() => h.instance.runEvents("flaky-engine").some(event => event.kind === "startup" && event.step === "reattach" && event.status === "progress"));
  await new Promise(resolve => setTimeout(resolve, 50));
  const exited = () => h.instance.runEvents("flaky-engine").some(event => event.kind === "lifecycle" && event.state === "exited");
  assert.equal(exited(), false, "no exit is reported without the engine's word");
  assert.equal((await h.instance.request<"capabilities">({ op: "capabilities" })).runningCount, 1);

  // Inspection works again, but attaching does not yet.
  h.simulator.inspectError = undefined;
  h.simulator.attachError = "connection reset";
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(exited(), false, "a failed reattachment is not an exit either");

  h.simulator.attachError = undefined;
  await h.instance.waitFor(() => h.instance.runEvents("flaky-engine").some(event => event.kind === "startup" && event.step === "reattach" && event.status === "completed"));
  h.simulator.emit(container, "stdout", "after the outage\n");
  await h.instance.waitFor(() => h.instance.output("flaky-engine").includes("after the outage"));
  h.simulator.exit(container, 3);
  await h.instance.waitFor(() => h.instance.runEvents("flaky-engine").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === 3));
  assert.deepEqual(h.instance.violations, []);
});

test("a reattached Docker client that ends while the container runs is retried once per lease check, not in a loop", async (t) => {
  const h = await harness(t, { leaseCheckMs: 50 });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "dying-client", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  const container = containerOf("dying-client");
  // Attaching answers, but every client ends at once while inspection still reports the container running.
  h.simulator.attachEndsAtOnce = true;
  h.simulator.dropAttachments(container);
  await eventually(() => h.instance.runEvents("dying-client").some(event => event.kind === "startup" && event.step === "reattach" && event.status === "progress"));
  const before = h.simulator.attachCount;
  await new Promise(resolve => setTimeout(resolve, 300));
  const attempts = h.simulator.attachCount - before;
  assert.ok(attempts <= 8, `at most about one reattachment per lease check in 300 ms, got ${attempts}`);
  assert.ok(attempts >= 2, `the lease check keeps retrying, got ${attempts}`);
  const exited = () => h.instance.runEvents("dying-client").some(event => event.kind === "lifecycle" && event.state === "exited");
  assert.equal(exited(), false, "a dying client is not an exit");

  h.simulator.attachEndsAtOnce = false;
  const recovered = h.simulator.attachCount;
  await eventually(() => h.simulator.attachCount > recovered, 2_000, "a lasting reattachment");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.simulator.attachCount, recovered + 1, "a lasting attachment is not replaced");
  h.simulator.emit(container, "stdout", "after the outage\n");
  await h.instance.waitFor(() => h.instance.output("dying-client").includes("after the outage"));
  h.simulator.exit(container, 0);
  await h.instance.waitFor(() => h.instance.runEvents("dying-client").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === 0));
  assert.deepEqual(h.instance.violations, []);
});

test("a reattached client ending because the container exited records the exit at once", async (t) => {
  const h = await harness(t, { leaseCheckMs: 60_000 });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "reattached-exit", spec: cloneSpec(), files: [], leaseMs: 120_000 });
  const container = containerOf("reattached-exit");
  h.simulator.dropAttachments(container);
  await eventually(() => h.simulator.attachCount === 1);
  await new Promise(resolve => setTimeout(resolve, 10));
  h.simulator.exit(container, 4);
  // The lease check is a minute away: the exit is recorded from the inspection that follows the client's end.
  await h.instance.waitFor(() => h.instance.runEvents("reattached-exit").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === 4), 2_000);
});

test("a run whose container is gone when its attachment ends is recorded as exited", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "vanished", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  h.simulator.containers.delete(containerOf("vanished"));
  h.simulator.dropAttachments(containerOf("vanished"));
  await h.instance.waitFor(() => h.instance.runEvents("vanished").some(event => event.kind === "lifecycle" && event.state === "exited" && event.exitCode === null));
});

test("overlapping lease checks never issue a second removal of an owed container, and its run id stays reserved until the removal settles", async (t) => {
  const h = await harness(t, { leaseCheckMs: 5 });
  h.simulator.startError = "engine refused";
  h.simulator.failRemovals = 1;
  // The first retried removal is held before it reaches the engine, while further lease checks run.
  let releaseRemoval!: () => void;
  const held = new Promise<void>(resolve => { releaseRemoval = resolve; });
  let removalsSeen = 0;
  h.simulator.beforeRemove = async (container) => {
    if (container !== containerOf("owed")) return;
    removalsSeen++;
    // The failed start's own cleanup (removal 1) fails; the lease check's retry (removal 2) is held.
    if (removalsSeen === 2) await held;
  };
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] }), /engine refused/);
  h.simulator.startError = undefined;
  await eventually(() => removalsSeen === 2, 2000, "retried removal outstanding");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(removalsSeen, 2, "overlapping lease checks issue no further removal while one is outstanding");
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] }), /still being cleaned up/);
  assert.ok(h.runner.hasOutstandingWork);

  releaseRemoval();
  await eventually(() => h.runner.pendingCleanups.length === 0 && !h.simulator.containers.has(containerOf("owed")), 2000, "owed removal settled");
  h.simulator.program = () => undefined;
  await eventually(async () => {
    try {
      await h.instance.request<"start">({ op: "start", runId: "owed", spec: cloneSpec(), files: [] });
      return true;
    } catch { return false; }
  }, 2000, "replacement started");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(h.simulator.containers.get(containerOf("owed"))?.state, "running", "no late removal reaches the replacement");
  assert.equal(removalsSeen, 2);
});

test("a stop still outstanding when its run is removed keeps the run id reserved, so it never reaches a replacement", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "stopped", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  // The stop reaches the engine only once released.
  let releaseStop!: () => void;
  const stopHeld = new Promise<void>(resolve => { releaseStop = resolve; });
  const originalStop = h.simulator.stop.bind(h.simulator);
  h.simulator.stop = async (container, signal) => { await stopHeld; return originalStop(container, signal); };
  const stopping = h.instance.request<"stop">({ op: "stop", runId: "stopped" }).catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 20));
  // The removal waits behind the outstanding stop; neither can reach a container started under the id meanwhile.
  const removing = h.instance.request<"remove">({ op: "remove", runId: "stopped" });
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(h.instance.request<"start">({ op: "start", runId: "stopped", spec: cloneSpec(), files: [] }), /already exists|still being cleaned up/);
  releaseStop();
  assert.deepEqual(await removing, { removed: true });
  await stopping;
  h.simulator.stop = originalStop;
  await h.instance.request<"start">({ op: "start", runId: "stopped", spec: cloneSpec(), files: [] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(h.simulator.containers.get(containerOf("stopped"))?.state, "running");
});

test("a restarted runner whose reap of an expired run fails keeps recovering: it adopts the rest, enforces their leases and retries the reap", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  let now = Date.now();
  const first = await harness(t, { stateDir, backend: simulator, now: () => now });
  await first.instance.request<"start">({ op: "start", runId: "expires", spec: cloneSpec(), files: [], leaseMs: 50 });
  await first.instance.request<"start">({ op: "start", runId: "short", spec: cloneSpec(), files: [], leaseMs: 400 });
  await first.instance.request<"start">({ op: "start", runId: "survives", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  await first.runner.shutdown();
  now += 80; // Only "expires" lapses while the runner is down.

  // The engine refuses removals for now.
  simulator.failRemovals = 1_000;
  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.activeRunIds.sort(), ["short", "survives"], "the other containers are adopted despite the failed reap");
  assert.deepEqual(restarted.pendingReaps, [containerOf("expires")]);
  assert.deepEqual(restarted.pendingReapedRuns, [], "a reap is reported only once its removal succeeded");
  assert.ok(restarted.hasOutstandingWork);
  assert.ok(existsSync(join(stateDir, "runs", "expires")), "the owed reap keeps the run's lapsed lease");
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  await assert.rejects(instance.request<"start">({ op: "start", runId: "expires", spec: cloneSpec(), files: [] }), /still being cleaned up/);

  // The lease check retries the reap once the engine answers, and enforces the adopted runs' leases meanwhile.
  simulator.failRemovals = 0;
  await eventually(() => !simulator.containers.has(containerOf("expires")), 2000, "expired run reaped on retry");
  assert.deepEqual(restarted.pendingReaps, []);
  assert.equal(existsSync(join(stateDir, "runs", "expires")), false);
  now += 400; // "short" lapses after adoption.
  await eventually(() => !simulator.containers.has(containerOf("short")), 3000, "adopted run reaped at its lease");
  await instance.waitFor(() => instance.reaped.length === 2);
  assert.deepEqual(instance.reaped.map(report => [report.runId, report.whileDown]).sort(), [["expires", true], ["short", false]]);
  assert.equal(simulator.containers.get(containerOf("survives"))?.state, "running");
});

test("a restarted runner that cannot reattach an adopted run keeps it under its lease and reattaches once the engine answers", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "kept", spec: cloneSpec(), files: [], leaseMs: 60_000 });
  await first.runner.shutdown();

  simulator.attachError = "connection reset";
  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.activeRunIds, ["kept"]);
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  await new Promise(resolve => setTimeout(resolve, 40));
  simulator.attachError = undefined;
  await instance.waitFor(() => instance.runEvents("kept").some(event => event.kind === "startup" && event.step === "reattach" && event.status === "completed"
    && event.detail?.includes("detached")));
  simulator.emit(containerOf("kept"), "stdout", "after the restart\n");
  await instance.waitFor(() => instance.output("kept").includes("after the restart"));
});

test("only one process may use a state directory; a lock left by a dead process is broken", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const simulator = new DockerSimulator();
  const options = { runnerId: "laptop", instanceHash: "instance-a", stateDir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10 };
  const owner = new ProprRunner(options);
  t.after(() => owner.shutdown());
  // A second runner with the same identity (a replacement started while the first still supervises) is refused.
  assert.throws(() => new ProprRunner(options), /is in use by runner process/);
  await owner.shutdown();
  assert.equal(existsSync(join(stateDir, "owner.lock")), false, "shutdown releases the directory");

  // A lock left on this host by a process that died is broken.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  writeFileSync(join(stateDir, "owner.lock"), JSON.stringify({ pid: Number(dead.stdout), host: hostname(), token: "dead", since: 0 }));
  const recovered = new ProprRunner(options);
  assert.notEqual(JSON.parse(readFileSync(join(stateDir, "owner.lock"), "utf8")).token, "dead");
  await recovered.shutdown();

  // A lock naming a live process on another host cannot be checked here: refused, naming the file to remove.
  writeFileSync(join(stateDir, "owner.lock"), JSON.stringify({ pid: 4242, host: "another-host", token: "elsewhere", since: 0 }));
  assert.throws(() => new ProprRunner(options), /on host another-host; if that process is gone, remove/);
});

test("a restarted runner continues each stream after output recorded since its last checkpoint, even output already acknowledged", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  // Small segments: acknowledged output leaves the disk.
  const first = await harness(t, { stateDir, backend: simulator, spoolSegmentBytes: 64 });
  await first.instance.request<"start">({ op: "start", runId: "streams", spec: cloneSpec(), files: [], leaseMs: 600_000 });
  const container = containerOf("streams");
  simulator.emit(container, "stdout", "0123456789");
  simulator.emit(container, "stderr", "abc");
  await first.instance.waitFor(() => first.instance.output("streams") === "0123456789" && first.instance.output("streams", "stderr") === "abc");
  // Acknowledged: those records left the spool. The stdout record that follows is still only in the spool.
  await eventually(async () => {
    const state = await first.instance.request<"inspect">({ op: "inspect", runId: "streams" });
    return state.ackedOffset === state.endOffset;
  }, 2000, "acknowledged");
  first.drop();
  simulator.emit(container, "stdout", "XYZ");
  await new Promise(resolve => setTimeout(resolve, 20));
  // The counters were never checkpointed since the run started.
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "runs", "streams", "run.json"), "utf8")).streamOffsets, { stdout: 0, stderr: 0 });
  await first.runner.shutdown();

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  simulator.emit(container, "stdout", "next");
  simulator.emit(container, "stderr", "def");
  await instance.waitFor(() => instance.output("streams").endsWith("next") && instance.output("streams", "stderr").endsWith("def"));
  const outputs = instance.runEvents("streams").filter(event => event.kind === "output");
  const offsetOf = (stream: string, text: string) => outputs.find(event => event.kind === "output" && event.stream === stream
    && Buffer.from(event.dataBase64, "base64").toString() === text);
  assert.equal(offsetOf("stdout", "next")?.kind === "output" && offsetOf("stdout", "next")?.streamOffset, 13);
  assert.equal(offsetOf("stderr", "def")?.kind === "output" && offsetOf("stderr", "def")?.streamOffset, 3);
});

test("an upload is shadowed only by a tmpfs mounted at or above its path", () => {
  const spec = cloneSpec({ mounts: [{ type: "tmpfs", target: "/tmp", options: "rw", order: 0 }] });
  assert.equal(uploadShadowingMount(spec, "/tmp/prompt.md"), "/tmp");
  assert.equal(uploadShadowingMount(spec, "/tmp/a/b"), "/tmp");
  assert.equal(uploadShadowingMount(spec, "/tmp"), "/tmp");
  assert.equal(uploadShadowingMount(spec, "/tmpfiles/prompt.md"), undefined);
  assert.equal(uploadShadowingMount(spec, "/run/propr/prompt.md"), undefined);
});

test("a run whose reap removed its container just before the runner crashed is still reported after the restart", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "lapses", spec: cloneSpec(), files: [], leaseMs: 30 });
  // The removal takes effect, but the runner never hears back: it crashes before recording the reap.
  simulator.afterRemove = container => container === containerOf("lapses") ? new Promise<void>(() => {}) : Promise.resolve();
  await eventually(() => !simulator.containers.has(containerOf("lapses")), 3000, "container removed");
  assert.deepEqual(first.runner.pendingReapedRuns, [], "the crash comes before the report");
  await first.runner.shutdown();
  simulator.afterRemove = undefined;

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(existsSync(join(stateDir, "runs", "lapses")), false, "the run's state goes once the report is durable");
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "reaping.json"), "utf8")), []);
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  const hello = await instance.hello;
  assert.deepEqual(hello.reaped.map(report => [report.runId, report.reason, report.whileDown]), [["lapses", "lease-expired", false]]);

  // Once reported, a further restart does not report it again.
  await restarted.shutdown();
  const again = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => again.shutdown());
  await again.start();
  assert.deepEqual(again.pendingReapedRuns, []);
});

test("a run reaped at startup whose removal succeeded just before the runner crashed again is reported after the next restart", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "expired", spec: cloneSpec(), files: [], leaseMs: 50 });
  await first.runner.shutdown();
  await new Promise(resolve => setTimeout(resolve, 80));

  simulator.afterRemove = container => container === containerOf("expired") ? new Promise<void>(() => {}) : Promise.resolve();
  const crashing = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => crashing.shutdown());
  void crashing.start();
  await eventually(() => !simulator.containers.has(containerOf("expired")), 3000, "container removed");
  await crashing.shutdown();
  simulator.afterRemove = undefined;

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.pendingReapedRuns.map(report => [report.runId, report.whileDown]), [["expired", true]]);
  assert.equal(existsSync(join(stateDir, "runs", "expired")), false);
});

test("a run whose reap was committed is reaped after a restart even if a dropped channel extended its lease", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator, graceMs: 60_000 });
  await first.instance.request<"start">({ op: "start", runId: "doomed", spec: cloneSpec(), files: [], leaseMs: 30 });
  simulator.failRemovals = 1_000;
  await eventually(() => simulator.operations.includes(`rm-failed ${containerOf("doomed")}`), 3000, "failed reap");
  // The dropped channel extends every lease, the doomed run's too; then the runner crashes.
  first.drop();
  await first.runner.shutdown();
  simulator.failRemovals = 0;

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.has(containerOf("doomed")), false, "the committed reap goes on");
  assert.deepEqual(restarted.activeRunIds, []);
  assert.deepEqual(restarted.pendingReapedRuns.map(report => [report.runId, report.whileDown]), [["doomed", false]]);
});

test("a stale state-directory lock is taken over by one process only, never displacing a live owner", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const lock = join(stateDir, "owner.lock");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  writeFileSync(lock, JSON.stringify({ pid: Number(dead.stdout), host: hostname(), token: "dead", since: 0 }));

  // A judges the lock stale; before it acts, B breaks it and owns the directory, and C starts while A holds the takeover claim.
  let b: string | undefined;
  let cError: unknown;
  assert.throws(() => acquireStateDir(stateDir, (step) => {
    if (step === "judged-stale" && b === undefined) b = acquireStateDir(stateDir);
    else if (step === "claimed") {
      try { acquireStateDir(stateDir); } catch (error) { cError = error; }
    }
  }), /is in use/);
  assert.ok(b, "B took the directory over");
  assert.match(String(cError), /is in use/, "C is refused");
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, b, "B's lock was never displaced");
  assert.deepEqual(readdirSync(stateDir).sort(), ["owner.lock"]);
  releaseStateDir(stateDir, b);
});

test("a stale-lock takeover in progress by a live process is respected; one abandoned by a dead process is superseded", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const lock = join(stateDir, "owner.lock");
  const claim = join(stateDir, "owner.lock.break.dead");
  const deadPid = () => Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
  writeFileSync(lock, JSON.stringify({ pid: deadPid(), host: hostname(), token: "dead", since: 0 }));

  writeFileSync(claim, JSON.stringify({ pid: process.ppid, host: hostname(), token: "contender", since: 0 }));
  assert.throws(() => acquireStateDir(stateDir), /is taking it over/);
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "dead");

  writeFileSync(claim, JSON.stringify({ pid: deadPid(), host: hostname(), token: "crashed", since: 0 }));
  const token = acquireStateDir(stateDir);
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, token);
  assert.ok(!existsSync(join(stateDir, "owner.lock.break.crashed")), "its own claim is given up");
  releaseStateDir(stateDir, token);
});

test("a start whose lease lapsed mid-startup and whose reap was cut short by a crash is reaped and reported after the restart", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  // Startup stalls after the container exists (and is recorded as owed a removal).
  simulator.beforeStart = () => new Promise<void>(() => {});
  // The reap's removal never reaches the engine: the runner crashes while it is outstanding.
  simulator.beforeRemove = container => container === containerOf("stalled") ? new Promise<void>(() => {}) : Promise.resolve();
  void first.instance.request<"start">({ op: "start", runId: "stalled", spec: cloneSpec(), files: [], leaseMs: 20 }).catch(() => undefined);
  await eventually(() => {
    const reaping = existsSync(join(stateDir, "reaping.json")) ? JSON.parse(readFileSync(join(stateDir, "reaping.json"), "utf8")) as Array<{ runId: string }> : [];
    return reaping.some(obligation => obligation.runId === "stalled");
  }, 3000, "reap committed");
  await first.runner.shutdown();
  simulator.beforeStart = undefined;
  simulator.beforeRemove = undefined;
  assert.ok(simulator.containers.has(containerOf("stalled")), "the crash comes before the removal");
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "orphans.json"), "utf8")), [containerOf("stalled")]);

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.equal(simulator.containers.has(containerOf("stalled")), false);
  assert.deepEqual(restarted.pendingCleanups, []);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "orphans.json"), "utf8")), []);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "reaping.json"), "utf8")), []);
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);
  const hello = await instance.hello;
  assert.deepEqual(hello.reaped.map(report => [report.runId, report.reason]), [["stalled", "lease-expired"]]);
});

test("a missing image is never pulled for a run whose pull policy is never: the start fails before anything is created", async (t) => {
  const h = await harness(t);
  h.simulator.program = () => { throw new Error("must not start"); };
  const image = `ghcr.io/integry/propr-agent@sha256:${"e".repeat(64)}`;
  await assert.rejects(
    h.instance.request<"start">({ op: "start", runId: "unpulled", spec: cloneSpec({ profile: { image }, pull: "never" }), files: [] }),
    /not present on the runner/,
  );
  assert.deepEqual(h.simulator.pulls, []);
  assert.equal(h.simulator.operations.some(operation => operation.startsWith("create ")), false);
  assert.equal(h.simulator.containers.has(containerOf("unpulled")), false);
  assert.deepEqual(h.runner.activeRunIds, []);
});

/** Runs one lease check now (the harness's own timer is set far out). */
const checkLeasesNow = (runner: ProprRunner) => (runner as unknown as { checkLeases(): Promise<void> }).checkLeases();

test("a run whose lease reap failed and that is then removed explicitly is reported as reaped, and its run id is free again", async (t) => {
  const h = await harness(t, { leaseCheckMs: 600_000 });
  h.simulator.program = () => undefined;
  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [], leaseMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 50));
  h.simulator.failRemovals = 1;
  await checkLeasesNow(h.runner);
  assert.ok(h.simulator.containers.has(containerOf("r")), "the reap's removal failed");
  assert.deepEqual(h.runner.activeRunIds, ["r"]);
  assert.deepEqual(h.runner.pendingReapedRuns, [], "no report before the container is gone");

  assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "r" }), { removed: true });
  assert.equal(h.simulator.containers.has(containerOf("r")), false);
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "r"), 2000, "reap report");
  assert.deepEqual(h.instance.reaped.map(report => [report.runId, report.reason]), [["r", "lease-expired"]]);
  assert.deepEqual(JSON.parse(readFileSync(join(h.stateDir, "reaping.json"), "utf8")), [], "the reap obligation is settled durably");

  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  assert.deepEqual(h.runner.activeRunIds, ["r"]);
  assert.equal(h.simulator.containers.get(containerOf("r"))?.state, "running");
});

test("an expired run whose startup reap failed and that is then removed explicitly is reported once, and no later lease check reaps it again", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "expires", spec: cloneSpec(), files: [], leaseMs: 50 });
  await first.runner.shutdown();
  await new Promise(resolve => setTimeout(resolve, 80));

  // The restart's reap fails, so it stays scheduled with its reap committed and no run tracked.
  simulator.failRemovals = 1_000;
  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator, leaseCheckMs: 600_000 });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.pendingReaps, [containerOf("expires")]);
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);

  // The instance removes the run before the next lease check: the removal is the reap.
  simulator.failRemovals = 0;
  assert.deepEqual(await instance.request<"remove">({ op: "remove", runId: "expires" }), { removed: false });
  assert.equal(simulator.containers.has(containerOf("expires")), false);
  assert.deepEqual(restarted.pendingReaps, [], "the scheduled reap went with the removal");
  await instance.waitFor(() => instance.reaped.length === 1, 2000, "reap report");
  await eventually(() => restarted.pendingReapedRuns.length === 0, 2000, "the report acknowledged");
  assert.equal(existsSync(join(stateDir, "runs", "expires")), false);

  // The next lease check has nothing left to reap or report.
  await new Promise(resolve => setTimeout(resolve, 5));
  await checkLeasesNow(restarted);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(instance.reaped.map(report => [report.runId, report.reason, report.whileDown]), [["expires", "lease-expired", true]]);
  assert.deepEqual(restarted.pendingReapedRuns, []);
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "reaping.json"), "utf8")), []);
  assert.equal(restarted.hasOutstandingWork, false);
  await instance.request<"start">({ op: "start", runId: "expires", spec: cloneSpec(), files: [] });
  assert.deepEqual(restarted.activeRunIds, ["expires"]);
});

test("a run that could not be adopted and is removed explicitly before its lease lapses is never reaped or reported afterwards", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "propr-runner-"));
  const simulator = new DockerSimulator();
  simulator.program = () => undefined;
  const first = await harness(t, { stateDir, backend: simulator });
  await first.instance.request<"start">({ op: "start", runId: "broken", spec: cloneSpec(), files: [], leaseMs: 300 });
  await first.runner.shutdown();
  // Its spool cannot be opened, so the restarted runner cannot take the run over.
  rmSync(join(stateDir, "runs", "broken", "spool"), { recursive: true, force: true });
  writeFileSync(join(stateDir, "runs", "broken", "spool"), "not a directory");

  const restarted = new ProprRunner({ ...first.options, stateDir, backend: simulator, leaseCheckMs: 600_000 });
  t.after(() => restarted.shutdown());
  await restarted.start();
  assert.deepEqual(restarted.activeRunIds, []);
  assert.deepEqual(restarted.pendingReaps, [containerOf("broken")], "the run is reaped once its lease lapses");
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await restarted.connect(pair.runner);

  assert.deepEqual(await instance.request<"remove">({ op: "remove", runId: "broken" }), { removed: false });
  assert.equal(simulator.containers.has(containerOf("broken")), false);
  assert.deepEqual(restarted.pendingReaps, []);
  assert.equal(existsSync(join(stateDir, "runs", "broken")), false, "its state went with its container");

  // Past its lease, a lease check finds nothing to reap: the run was removed, not reaped.
  await new Promise(resolve => setTimeout(resolve, 350));
  await checkLeasesNow(restarted);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(instance.reaped, []);
  assert.deepEqual(restarted.pendingReapedRuns, []);
  assert.equal(restarted.hasOutstandingWork, false);
});

for (const settledBy of ["the lease check", "an explicit removal"] as const) test(`a doomed start retired after its reap and its removal failed is reported as reaped once ${settledBy} removes its container`, async (t) => {
  const h = await harness(t, { leaseCheckMs: 600_000 });
  h.simulator.program = () => undefined;
  let releaseStart!: () => void;
  h.simulator.beforeStart = () => new Promise(resolve => { releaseStart = resolve; });
  const start = h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [], leaseMs: 20 });
  await eventually(() => releaseStart !== undefined, 2000, "start pending");
  h.simulator.beforeStart = undefined;
  await new Promise(resolve => setTimeout(resolve, 50));

  // The lease lapses mid-startup: the reap is committed, but its removal fails.
  h.simulator.failRemovals = 1;
  await checkLeasesNow(h.runner);
  // The start gives up and its own cleanup fails; so does an explicit removal, which retires the run.
  h.simulator.failRemovals = 2;
  releaseStart();
  await assert.rejects(start, /removed while it was starting/);
  await assert.rejects(h.instance.request<"remove">({ op: "remove", runId: "r" }), /Cannot connect/);
  assert.deepEqual(h.runner.activeRunIds, []);
  assert.deepEqual(h.runner.pendingCleanups, [containerOf("r")]);
  assert.deepEqual(h.runner.pendingReapedRuns, []);

  if (settledBy === "the lease check") await checkLeasesNow(h.runner);
  else assert.deepEqual(await h.instance.request<"remove">({ op: "remove", runId: "r" }), { removed: false });
  assert.equal(h.simulator.containers.has(containerOf("r")), false);
  if (settledBy === "an explicit removal") {
    await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "r"), 2000, "reap report from the removal itself");
    // The plain removal it also owed is settled by the next lease check.
    await checkLeasesNow(h.runner);
  }
  assert.deepEqual(h.runner.pendingCleanups, []);
  await h.instance.waitFor(() => h.instance.reaped.some(report => report.runId === "r"), 2000, "reap report");
  assert.deepEqual(h.instance.reaped.map(report => [report.runId, report.reason]), [["r", "lease-expired"]]);
  await h.instance.request<"start">({ op: "start", runId: "r", spec: cloneSpec(), files: [] });
  assert.deepEqual(h.runner.activeRunIds, ["r"]);
});

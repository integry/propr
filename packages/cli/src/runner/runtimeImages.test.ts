import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  RUNNER_RUNTIME_IMAGE_LABELS,
  createInProcessRunnerChannelPair,
  runnerRuntimeImageTag,
  type RunnerRunSpec,
} from "@propr/shared";
import { DockerRunnerBackend, type DockerCommandOptions, type DockerCommandResult } from "./dockerBackend.js";
import { ProprRunner } from "./runner.js";
import { RUNNER_PREPARED_IMAGE_HOLD_MS, RunnerRuntimeImages, probeAgentImage } from "./runtimeImages.js";
import { DockerSimulator } from "./testing/dockerSimulator.js";
import { TestInstance } from "./testing/testInstance.js";
import { probeJoinedAgentImage } from "../commands/runnerDialOutCommands.js";

const IMAGE = `ghcr.io/integry/propr-agent@sha256:${"a".repeat(64)}`;
const DOCKERFILE = (packages: string[]) => `FROM ${IMAGE}\nLABEL dev.propr.agent-runtime="true"\nUSER root\nRUN apt-get install ${packages.join(" ")}\nUSER node\n`;
const DAY = 24 * 60 * 60 * 1000;

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "propr-runner-images-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runnerHarness(t: TestContext, simulator = new DockerSimulator()) {
  const dir = stateDir(t);
  const runner = new ProprRunner({ runnerId: "runner-1", instanceHash: "instance-abc", stateDir: dir, backend: simulator, sampleIntervalMs: 0, leaseCheckMs: 10 });
  t.after(async () => { await runner.shutdown(); simulator.dispose(); });
  await runner.start();
  const pair = createInProcessRunnerChannelPair();
  const instance = new TestInstance(pair.instance);
  await runner.connect(pair.runner);
  return { runner, simulator, instance };
}

function spec(image = IMAGE): RunnerRunSpec {
  return {
    profile: { image }, name: "n", args: [], entrypoint: "claude", stdin: false, workdir: "/home/node/workspace", user: "0:0",
    workspace: { mode: "clone", clone: { resultDir: "/run/propr-result", script: "echo transport" } },
    env: [], mounts: [], envFiles: [], network: { mode: "bridge", name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false }, labels: {},
  };
}

test("a run whose agent image cannot be pulled is refused with the registry and what to check", async (t) => {
  const { simulator, instance } = await runnerHarness(t);
  simulator.images.delete(IMAGE);
  simulator.pullError = "unauthorized: authentication required";
  await assert.rejects(instance.request<"start">({ op: "start", runId: "run-1", spec: spec(), files: [] }), (error: Error) => {
    assert.match(error.message, /could not pull the agent image ghcr\.io\/integry\/propr-agent@sha256:a{64} \(linux\/amd64\) from ghcr\.io/);
    assert.match(error.message, /unauthorized: authentication required/);
    assert.match(error.message, /docker login ghcr\.io/);
    return true;
  });
  await assert.rejects(instance.request<"prepare-image">({ op: "prepare-image", image: IMAGE }), /could not pull the agent image/);
  await assert.rejects(instance.request<"probe-image">({ op: "probe-image", image: IMAGE }), /could not pull the agent image/);
});

test("the probe starts the agent image with a trivial command and accepts a native amd64 engine", async (t) => {
  const { simulator, instance } = await runnerHarness(t);
  simulator.images.delete(IMAGE);
  const probe = await instance.request<"probe-image">({ op: "probe-image", image: IMAGE });
  assert.deepEqual(probe, { image: IMAGE, architecture: "amd64", engineArchitecture: "amd64", execution: "native" });
  assert.deepEqual(simulator.pulls, [IMAGE], "pulled by digest");
  assert.deepEqual(simulator.runs, [{ image: IMAGE, argv: ["true"] }]);
  await assert.rejects(instance.request<"probe-image">({ op: "probe-image", image: "ghcr.io/integry/propr-agent:latest" }), /by digest/);
});

test("an arm64 engine that runs the image under emulation (Docker Desktop on Apple Silicon) is accepted and flagged as emulated", async (t) => {
  const { simulator, instance } = await runnerHarness(t);
  simulator.images.set(IMAGE, "amd64");
  simulator.engine = { ...simulator.engine, engineArchitecture: "arm64", operatingSystem: "Docker Desktop" };
  const probe = await instance.request<"probe-image">({ op: "probe-image", image: IMAGE });
  assert.equal(probe.execution, "emulated");
  assert.equal(probe.engineArchitecture, "arm64");
  // Accepted by running it, not by the host architecture.
  assert.equal(simulator.runs.length, 1);
});

test("an engine that cannot start the image is refused with a message that says it is amd64 and how to enable emulation", async (t) => {
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  simulator.engine = { ...simulator.engine, engineArchitecture: "arm64", operatingSystem: "Ubuntu 24.04 LTS" };
  simulator.runError = "exec /usr/bin/true: exec format error";
  await assert.rejects(probeAgentImage(simulator, IMAGE, { os: "linux" }), (error: Error) => {
    assert.match(error.message, /is linux\/amd64 only and did not start on this runner's arm64 Docker engine/);
    assert.match(error.message, /exec format error/);
    assert.match(error.message, /tonistiigi\/binfmt --install amd64/);
    return true;
  });
  simulator.engine = { ...simulator.engine, operatingSystem: "Docker Desktop" };
  await assert.rejects(probeAgentImage(simulator, IMAGE, { os: "darwin" }), /Use Rosetta for x86_64\/amd64 emulation/);
  // `propr runner join` refuses the runner with the same message.
  await assert.rejects(probeJoinedAgentImage(IMAGE, image => probeAgentImage(simulator, image, { os: "darwin" }), () => {}), /Runner refused: The agent image .*amd64.*Running propr runner join again repeats the check\./);
  simulator.dispose();
});

test("the enrolment probe accepts an emulated runner and says its runs are slower", async () => {
  const lines: string[] = [];
  const result = await probeJoinedAgentImage(IMAGE, async image => ({ image, architecture: "amd64", engineArchitecture: "arm64", execution: "emulated" }), line => lines.push(line));
  assert.equal(result.execution, "emulated");
  assert.ok(lines.some(line => /runs under emulation on this arm64 Docker engine/.test(line)));
});

test("a derived runtime image is built once per base digest and package list, reused, and rebuilt when the list changes", async (t) => {
  const { simulator, instance } = await runnerHarness(t);
  simulator.images.delete(IMAGE);
  const first = await instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "1".repeat(16), dockerfile: DOCKERFILE(["jq"]) });
  assert.deepEqual(first, { image: runnerRuntimeImageTag(IMAGE, "1".repeat(16)), reused: false });
  assert.deepEqual(simulator.pulls, [IMAGE], "the base is pulled by digest first");
  assert.equal(simulator.builds.length, 1);
  assert.deepEqual(simulator.builds[0].labels, {
    [RUNNER_RUNTIME_IMAGE_LABELS.marker]: "true",
    [RUNNER_RUNTIME_IMAGE_LABELS.baseDigest]: `sha256:${"a".repeat(64)}`,
    [RUNNER_RUNTIME_IMAGE_LABELS.packagesDigest]: "1".repeat(16),
  });

  const again = await instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "1".repeat(16), dockerfile: DOCKERFILE(["jq"]) });
  assert.deepEqual(again, { image: first.image, reused: true });
  assert.equal(simulator.builds.length, 1, "reused without a build");

  const changed = await instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "2".repeat(16), dockerfile: DOCKERFILE(["jq", "ripgrep"]) });
  assert.equal(changed.reused, false);
  assert.notEqual(changed.image, first.image);
  assert.equal(simulator.builds.length, 2);

  // A run on the derived image is created for linux/amd64 like any other.
  simulator.program = () => undefined;
  await instance.request<"start">({ op: "start", runId: "run-1", spec: spec(changed.image), files: [] });
  const container = [...simulator.containers.values()][0];
  assert.equal(container.image, changed.image);
  assert.deepEqual(container.createArgs.slice(0, 2), ["--platform", "linux/amd64"]);

  await assert.rejects(instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "3".repeat(16), dockerfile: "FROM alpine\n" }), /must start FROM/);
  await assert.rejects(instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: "propr-agent:latest", packagesDigest: "3".repeat(16), dockerfile: "FROM propr-agent:latest\n" }), /by digest/);
});

test("concurrent requests for the same derived image share one build", async (t) => {
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  const images = new RunnerRuntimeImages({ backend: simulator, stateDir: stateDir(t) });
  const request = { op: "build-runtime-image" as const, baseImage: IMAGE, packagesDigest: "4".repeat(16), dockerfile: DOCKERFILE(["jq"]) };
  const [a, b] = await Promise.all([images.build(request), images.build(request)]);
  assert.equal(a.image, b.image);
  assert.equal(simulator.builds.length, 1);
  simulator.dispose();
});

test("derived images no run used within the retention period are pruned; recently used and in-use ones stay", async (t) => {
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  let now = Date.now();
  const images = new RunnerRuntimeImages({ backend: simulator, stateDir: stateDir(t), retentionMs: 7 * DAY, now: () => now });
  const build = (digest: string) => images.build({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: digest.repeat(16), dockerfile: DOCKERFILE([digest]) });
  const old = await build("5");
  const inUse = await build("6");
  now += 3 * DAY;
  const recent = await build("7");
  now += 5 * DAY;
  // 8 days after the first two were last used, 5 after the third.
  assert.deepEqual(await images.prune(new Set([inUse.image])), [old.image]);
  assert.ok(!simulator.images.has(old.image));
  assert.ok(simulator.images.has(inUse.image));
  assert.ok(simulator.images.has(recent.image));
  // Using an image renews it.
  images.touch(recent.image);
  now += 6 * DAY;
  assert.deepEqual(await images.prune(new Set()), [inUse.image]);
  assert.ok(simulator.images.has(recent.image));
  // The agent image itself is never a derived image.
  assert.ok(simulator.images.has(IMAGE));
  simulator.dispose();
});

test("the runner's prune skips the image a tracked run was created from", async (t) => {
  const { runner, simulator, instance } = await runnerHarness(t);
  const built = await instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "8".repeat(16), dockerfile: DOCKERFILE(["jq"]) });
  simulator.imageMeta.get(built.image)!.createdAt = 0;
  simulator.program = () => undefined;
  await instance.request<"start">({ op: "start", runId: "run-1", spec: spec(built.image), files: [] });
  assert.deepEqual(await runner.pruneRuntimeImages(), []);
  assert.ok(simulator.images.has(built.image));
});

test("a preparation during the removal of its expired image waits for it and builds the image again instead of reusing it", async (t) => {
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  let now = Date.now();
  const images = new RunnerRuntimeImages({ backend: simulator, stateDir: stateDir(t), retentionMs: 7 * DAY, now: () => now });
  const request = { op: "build-runtime-image" as const, baseImage: IMAGE, packagesDigest: "9".repeat(16), dockerfile: DOCKERFILE(["jq"]) };
  const first = await images.build(request);
  now += 8 * DAY;
  let finishRemoval!: () => void;
  const removalStarted = new Promise<void>(resolve => {
    simulator.beforeImageRemove = () => { resolve(); return new Promise<void>(done => { finishRemoval = done; }); };
  });
  const pruning = images.prune();
  await removalStarted;
  // The image is still listed while the engine deletes it: a preparation now must not reuse it.
  assert.ok(simulator.images.has(first.image));
  const preparing = images.build(request);
  await new Promise(resolve => setImmediate(resolve));
  finishRemoval();
  assert.deepEqual(await pruning, [first.image]);
  const prepared = await preparing;
  assert.deepEqual(prepared, { image: first.image, reused: false });
  assert.equal(simulator.builds.length, 2);
  assert.ok(simulator.images.has(prepared.image), "the image a preparation returned is present");
  // And it is not pruned before the run it was prepared for starts.
  simulator.beforeImageRemove = undefined;
  assert.deepEqual(await images.prune(), []);
  simulator.dispose();
});

test("an image a preparation returned is kept from pruning until the run is created, even past the retention period", async (t) => {
  const simulator = new DockerSimulator();
  simulator.images.set(IMAGE, "amd64");
  let now = Date.now();
  const images = new RunnerRuntimeImages({ backend: simulator, stateDir: stateDir(t), retentionMs: 1, now: () => now });
  const request = { op: "build-runtime-image" as const, baseImage: IMAGE, packagesDigest: "a".repeat(16), dockerfile: DOCKERFILE(["jq"]) };
  const prepared = await images.build(request);
  now += 10 * 60_000;
  assert.deepEqual(await images.prune(), [], "held after its preparation");
  now += RUNNER_PREPARED_IMAGE_HOLD_MS;
  // A run being created from it keeps it, whatever its age.
  const start = await images.beginStart(prepared.image);
  assert.equal(start.present, true);
  assert.deepEqual(await images.prune(), []);
  start.release();
  assert.deepEqual(await images.prune(), [prepared.image]);
  simulator.dispose();
});

test("a run created from a derived image removed meanwhile fails without pulling the local-only tag", async (t) => {
  const { simulator, instance } = await runnerHarness(t);
  const built = await instance.request<"build-runtime-image">({ op: "build-runtime-image", baseImage: IMAGE, packagesDigest: "b".repeat(16), dockerfile: DOCKERFILE(["jq"]) });
  simulator.images.delete(built.image);
  await assert.rejects(instance.request<"start">({ op: "start", runId: "run-1", spec: spec(built.image), files: [] }), /Runtime package image .* is not present on the runner/);
  assert.deepEqual(simulator.pulls.filter(image => image === built.image), []);
});

test("a probe channel answers probe-image only and leaves the protocol connection in place", async (t) => {
  const { runner, simulator, instance } = await runnerHarness(t);
  simulator.images.set(IMAGE, "amd64");
  const pair = createInProcessRunnerChannelPair();
  runner.serveProbe(pair.runner);
  const responses: unknown[] = [];
  pair.instance.onMessage(message => { responses.push(message); });
  pair.instance.send({ type: "request", id: 1, request: { op: "probe-image", image: IMAGE } });
  pair.instance.send({ type: "request", id: 2, request: { op: "start", runId: "run-1", spec: spec(), files: [] } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(responses.find(message => (message as { id: number }).id === 1),
    { type: "response", id: 1, ok: true, result: { image: IMAGE, architecture: "amd64", engineArchitecture: "amd64", execution: "native" } });
  assert.match((responses.find(message => (message as { id: number }).id === 2) as { error: string }).error, /probe-image only/);
  assert.ok(!responses.some(message => (message as { type: string }).type === "hello"), "a probe channel sends no hello");
  assert.deepEqual(runner.activeRunIds, []);
  // The protocol connection still answers.
  assert.equal((await instance.request<"capabilities">({ op: "capabilities" })).docker.engineArchitecture, "amd64");
});

function fakeDocker() {
  const calls: string[][] = [];
  const run = async (args: string[], _options?: DockerCommandOptions): Promise<DockerCommandResult> => {
    calls.push(args);
    return { code: 0, stdout: Buffer.from(args[0] === "image" && args[1] === "inspect" ? '"node"' : ""), stderr: "" };
  };
  return { calls, run };
}

test("pull, run and build always pass --platform linux/amd64", async () => {
  const docker = fakeDocker();
  const backend = new DockerRunnerBackend(docker.run);
  await backend.pullImage(IMAGE, () => {});
  await backend.runOnce(IMAGE, ["true"]);
  await backend.buildImage("propr/runner-runtime:x", DOCKERFILE(["jq"]), { a: "b" }, () => {});
  assert.equal(await backend.imageUser(IMAGE), "node");
  const [pull, run, build] = docker.calls;
  assert.deepEqual(pull, ["pull", "--platform", "linux/amd64", IMAGE]);
  assert.deepEqual(run, ["run", "--rm", "--pull", "never", "--platform", "linux/amd64", "--network", "none", "--entrypoint", "true", IMAGE]);
  assert.deepEqual(build.slice(0, 3), ["build", "--pull=false", "--platform"]);
  assert.equal(build[3], "linux/amd64");
  assert.deepEqual(build.slice(-3), ["-t", "propr/runner-runtime:x", "-"]);
});

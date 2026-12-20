/**
 * `propr runner` end to end against a real, second Docker daemon: the runner
 * in this process, its real Docker backend (the Docker CLI with `DOCKER_HOST`
 * pointing at the second daemon) and an instance driving the runner protocol
 * over an in-process channel. The CI job `Runner End-to-End`
 * (`.github/workflows/runner-e2e.yml`) starts the second daemon in a container
 * and sets the variables below; everywhere else this suite is skipped.
 *
 *   PROPR_RUNNER_E2E_DOCKER_HOST  the second daemon (`tcp://127.0.0.1:23750`)
 *   PROPR_RUNNER_E2E_IMAGE        image with `sh` and `node`, by digest or a tag
 *                                 resolved to its digest (default node:22-bookworm-slim)
 *   PROPR_TEST_REQUIRE_DOCKER=1   a missing daemon fails instead of skipping
 *
 * The real runner on a second host, over SSH, is `test/remoteRunner.live.test.ts`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, test } from "node:test";
import { RUNNER_CONTAINER_LABELS, createInProcessRunnerChannelPair, isDigestImageReference } from "@propr/shared";
import { DockerRunnerBackend } from "./dockerBackend.js";
import { ProprRunner, type ProprRunnerOptions } from "./runner.js";
import { TestInstance, type TestInstanceOptions } from "./testing/testInstance.js";
import {
  ACCEPTANCE_LEASE_MS, acceptanceRunId, acceptanceSpec, checkCapabilities, checkGraceExpiryRemovesRun, checkLoopbackForward, checkReattachResumes, checkReplayFromAcknowledged,
  checkRestartAdoptsRuns, checkRunCompletesWithLiveOutput, type RunnerAcceptanceTarget,
} from "./testing/runnerAcceptance.js";

const dockerHost = process.env.PROPR_RUNNER_E2E_DOCKER_HOST?.trim();
const imageReference = process.env.PROPR_RUNNER_E2E_IMAGE?.trim() || "node:22-bookworm-slim";
const missing = dockerHost ? false : "set PROPR_RUNNER_E2E_DOCKER_HOST to a second Docker daemon (the Runner End-to-End CI job starts one)";
const skip = missing && process.env.PROPR_TEST_REQUIRE_DOCKER !== "1" ? missing : false;
const GRACE_MS = 5_000;

const run = promisify(execFile);

/** `docker` against the second daemon, or (`defaultDaemon`) against whatever the environment names without it. */
async function docker(args: string[], { defaultDaemon = false } = {}): Promise<string> {
  const env = { ...process.env };
  if (defaultDaemon) delete env.DOCKER_HOST; else env.DOCKER_HOST = dockerHost;
  const { stdout } = await run("docker", args, { env, maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60_000 });
  return stdout.trim();
}

/** The image by digest: pulled for linux/amd64 on the second daemon when given by tag. */
async function digestOf(reference: string): Promise<string> {
  if (isDigestImageReference(reference)) return reference;
  await docker(["pull", "--platform", "linux/amd64", reference]);
  const digest = (await docker(["image", "inspect", "--format", "{{index .RepoDigests 0}}", reference])).trim();
  assert.ok(isDigestImageReference(digest), `${reference} resolved to ${digest}, not an image by digest`);
  return digest;
}

/** The runner in this process, reached over in-process channels: a drop closes the instance end, a restart replaces the process. */
class InProcessRunnerTarget implements RunnerAcceptanceTarget {
  readonly graceMs = GRACE_MS;
  private runner: ProprRunner;
  private channel?: ReturnType<typeof createInProcessRunnerChannelPair>;

  constructor(private readonly options: ProprRunnerOptions) {
    this.runner = new ProprRunner(options);
  }

  start(): Promise<void> { return this.runner.start(); }

  async connect(options: TestInstanceOptions = {}): Promise<TestInstance> {
    this.channel?.instance.close("replaced");
    const pair = createInProcessRunnerChannelPair();
    this.channel = pair;
    const instance = new TestInstance(pair.instance, options);
    await this.runner.connect(pair.runner);
    await instance.hello;
    return instance;
  }

  async drop(): Promise<void> { this.channel?.instance.close("dropped"); }

  containers(runId: string): Promise<string[]> {
    return containersOf(this.options.runnerId, runId);
  }

  async restart(): Promise<void> {
    await this.runner.shutdown();
    this.runner = new ProprRunner(this.options);
    await this.runner.start();
  }

  shutdown(): Promise<void> { return this.runner.shutdown(); }
}

async function containersOf(runnerId: string, runId?: string, options: { defaultDaemon?: boolean } = {}): Promise<string[]> {
  const filters = [`label=${RUNNER_CONTAINER_LABELS.runner}=${runnerId}`, ...(runId ? [`label=${RUNNER_CONTAINER_LABELS.run}=${runId}`] : [])];
  const output = await docker(["ps", "--all", ...filters.flatMap(filter => ["--filter", filter]), "--format", "{{.Names}}"], options);
  return output.split("\n").filter(Boolean);
}

describe("propr runner against a second Docker daemon", { skip, timeout: 20 * 60_000 }, () => {
  const runnerId = `e2e-${process.pid}-${Date.now().toString(36)}`;
  let stateDir: string;
  let image: string;
  let target: InProcessRunnerTarget;
  let previousDockerHost: string | undefined;

  before(async () => {
    assert.ok(dockerHost, missing || "PROPR_RUNNER_E2E_DOCKER_HOST is required");
    // The runner's backend runs the Docker CLI, which follows DOCKER_HOST.
    previousDockerHost = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = dockerHost;
    image = await digestOf(imageReference);
    stateDir = mkdtempSync(join(tmpdir(), "propr-runner-e2e-"));
    target = new InProcessRunnerTarget({
      runnerId, instanceHash: "e2e", stateDir, backend: new DockerRunnerBackend(), graceMs: GRACE_MS, leaseCheckMs: 250, sampleIntervalMs: 1_000,
      log: line => { if (process.env.PROPR_RUNNER_E2E_VERBOSE === "1") console.error(`[runner] ${line}`); },
    });
    await target.start();
  });

  after(async () => {
    await target?.shutdown().catch(() => undefined);
    const leftovers = dockerHost ? await containersOf(runnerId).catch(() => []) : [];
    if (leftovers.length) await docker(["rm", "--force", ...leftovers]).catch(() => undefined);
    if (stateDir) rmSync(stateDir, { recursive: true, force: true });
    if (previousDockerHost === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = previousDockerHost;
  });

  test("the runner drives the second daemon, not the default one", async () => {
    const second = await docker(["info", "--format", "{{.ID}}"]);
    const defaultId = await docker(["info", "--format", "{{.ID}}"], { defaultDaemon: true }).catch(() => null);
    // Without a reachable default daemon the second one is trivially the only one.
    if (defaultId !== null) assert.notEqual(second, defaultId, "PROPR_RUNNER_E2E_DOCKER_HOST names the default daemon, not a second one");
    const { capabilities, probe } = await checkCapabilities(target, image, "native");
    console.log(`second daemon ${second}: Docker ${capabilities.docker.version}, ${capabilities.docker.engineArchitecture}, image ${probe.execution}`);
  });

  test("a run streams live output, exits with its code, is collected and removed", async () => {
    await checkRunCompletesWithLiveOutput(target, image);
  });

  test("the run's container lives on the second daemon only", async () => {
    const instance = await target.connect();
    const runId = acceptanceRunId("placement");
    await instance.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", "sleep 30"]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
    try {
      assert.equal((await containersOf(runnerId, runId)).length, 1, "the container is on the second daemon");
      // Without a reachable default daemon there is nothing to compare with.
      const onDefault = await containersOf(runnerId, runId, { defaultDaemon: true }).catch(() => null);
      if (onDefault !== null) assert.deepEqual(onDefault, [], "nothing of the run is on the default daemon");
    } finally {
      await instance.request<"remove">({ op: "remove", runId });
    }
  });

  test("the loopback forward carries a connection from the run to the instance (ProPR MCP's path)", async () => {
    await checkLoopbackForward(target, image);
  });

  test("a dropped connection reattaches and resumes at the instance's offsets, in order", async () => {
    await checkReattachResumes(target, image);
  });

  test("unacknowledged output is replayed from the spool in order", async () => {
    await checkReplayFromAcknowledged(target, image);
  });

  test("past the grace window the runner removes the run before reporting it, and the run id can be reused", async () => {
    await checkGraceExpiryRemovesRun(target, image);
  });

  test("a restarted runner process adopts the containers of its runs", async () => {
    await checkRestartAdoptsRuns(target, image);
  });

  test("no container of this runner is left on the second daemon", async () => {
    assert.deepEqual(await containersOf(runnerId), []);
  });
});

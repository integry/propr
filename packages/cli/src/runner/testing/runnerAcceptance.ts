/**
 * Runner acceptance scenarios against a real Docker engine, shared by the CI
 * end-to-end job (a `ProprRunner` in this process driving a second Docker
 * daemon) and the live suite (a `propr runner run` on a second host, reached
 * over SSH). Each scenario drives the runner protocol as an instance would,
 * through {@link TestInstance}, which also checks that every run's event
 * stream is contiguous: an event that does not start where the previous one
 * ended is a loss or a duplicate.
 *
 * Images must be named by digest and ship `sh` and `node` (the loopback
 * forward's sidecar is a Node script): the ProPR agent image, or a Node base
 * image such as `node:22-bookworm-slim` resolved to its digest.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { RunnerCapabilities, RunnerImageProbe, RunnerRunEvent, RunnerRunSpec } from "@propr/shared";
import type { TestInstance, TestInstanceOptions } from "./testInstance.js";

/** How a scenario reaches the runner under test. */
export interface RunnerAcceptanceTarget {
  /** Opens a new protocol connection; the runner's `hello` has arrived when this resolves. */
  connect(options?: TestInstanceOptions): Promise<TestInstance>;
  /** Drops the current connection abruptly. The runner keeps supervising its runs. */
  drop(): Promise<void>;
  /** Names of the containers on the runner's Docker engine that carry this run's label. */
  containers(runId: string): Promise<string[]>;
  /** How long the runner keeps runs alive without a connection (its `--grace-seconds`). */
  readonly graceMs: number;
  /** Stops the runner process without touching its containers and starts a new one on the same state; absent when the target cannot. */
  restart?(): Promise<void>;
}

/** A run id unique to this acceptance pass. */
export function acceptanceRunId(label: string): string {
  return `acc-${label}-${randomBytes(4).toString("hex")}`;
}

/** A run spec as the instance renders one: no workspace, bridge network, every capability dropped. */
export function acceptanceSpec(image: string, runId: string, entrypoint: string, args: string[]): RunnerRunSpec {
  return {
    profile: { image },
    name: runId,
    entrypoint,
    args,
    stdin: false,
    workdir: "/",
    workspace: { mode: "none" },
    env: [{ name: "PROPR_RUNNER_ACCEPTANCE", value: runId, order: 0 }],
    mounts: [],
    envFiles: [],
    network: { mode: "bridge", name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: ["ALL"], readOnlyRootFilesystem: false },
    labels: { "propr.runner.acceptance": "1" },
  };
}

/**
 * Allow for a slow pull and startup. The grace scenario replaces this lease
 * only when the container is ready and the connection is about to drop.
 */
export const ACCEPTANCE_LEASE_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Polls `predicate` every `intervalMs` until it holds. */
export async function poll(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(intervalMs);
  }
}

function lifecycle(instance: TestInstance, runId: string, state: string): Extract<RunnerRunEvent, { kind: "lifecycle" }> | undefined {
  return instance.runEvents(runId).find((event): event is Extract<RunnerRunEvent, { kind: "lifecycle" }> =>
    event.kind === "lifecycle" && event.state === state);
}

/** Waits for the run's `exited` lifecycle event on this connection and returns its exit code. */
export async function waitForExit(instance: TestInstance, runId: string, timeoutMs: number): Promise<number | null | undefined> {
  await instance.waitFor(() => lifecycle(instance, runId, "exited") !== undefined, timeoutMs, `run ${runId} to exit`);
  return lifecycle(instance, runId, "exited")!.exitCode;
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const lines = (count: number) => Array.from({ length: count }, (_, index) => `line-${index + 1}`).join("\n") + "\n";
/** A run printing `line-1` … `line-<count>`, one every `pauseSeconds`. */
const countingScript = (count: number, pauseSeconds: string) =>
  `i=1; while [ $i -le ${count} ]; do echo line-$i; i=$((i+1)); sleep ${pauseSeconds}; done`;

export interface CapabilityOutcome {
  capabilities: RunnerCapabilities;
  probe: RunnerImageProbe;
}

/**
 * The runner reports its host and engine, and the image starts on it (natively
 * or under emulation). `expectExecution` pins which, for a host whose answer is
 * known (an Apple Silicon Mac runs the amd64 agent image emulated).
 */
export async function checkCapabilities(target: RunnerAcceptanceTarget, image: string, expectExecution?: "native" | "emulated"): Promise<CapabilityOutcome> {
  const instance = await target.connect();
  const capabilities = await instance.request<"capabilities">({ op: "capabilities", image });
  assert.ok(capabilities.docker.version, "the runner reports its Docker engine version");
  assert.ok(capabilities.docker.cpus > 0 && capabilities.docker.memoryBytes > 0, "the runner reports the engine's CPUs and memory");
  assert.ok(capabilities.workspaceTransports.includes("clone"), "the runner accepts the clone workspace transport");
  const probe = await instance.request<"probe-image">({ op: "probe-image", image });
  assert.equal(probe.image, image);
  assert.ok(["native", "emulated"].includes(probe.execution));
  if (expectExecution) assert.equal(probe.execution, expectExecution, `the image runs ${expectExecution} on this runner`);
  assert.deepEqual(instance.violations, []);
  return { capabilities, probe };
}

/**
 * A run starts with an uploaded file, streams its output while it is still
 * running, exits with its own code, leaves a file to collect, and is removed
 * from the engine on request.
 */
export async function checkRunCompletesWithLiveOutput(target: RunnerAcceptanceTarget, image: string): Promise<{ runId: string; exitCode: number | null | undefined }> {
  const instance = await target.connect();
  const runId = acceptanceRunId("complete");
  const resultPath = "/tmp/propr-acceptance-result.txt";
  const script = [
    "echo first-line",
    "sleep 3",
    "echo uploaded:$(cat /opt/propr/acceptance/input.txt)",
    "echo to-stderr >&2",
    `echo collected > ${resultPath} || exit 1`,
    "exit 7",
  ].join("; ");
  await instance.request<"start">({
    op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", script]),
    files: [{ path: "/opt/propr/acceptance/input.txt", contentBase64: base64("hello runner"), purpose: "prompt" }],
    leaseMs: ACCEPTANCE_LEASE_MS,
  });
  assert.equal((await target.containers(runId)).length, 1, "the run is one container on the runner's engine");

  await instance.waitFor(() => instance.output(runId).includes("first-line"), 5 * 60_000, "the first output line");
  const live = await instance.request<"inspect">({ op: "inspect", runId });
  assert.equal(live.running, true, "output arrives while the run is still running");

  const exitCode = await waitForExit(instance, runId, 5 * 60_000);
  assert.equal(exitCode, 7, "the run's own exit code is reported");
  assert.match(instance.output(runId), /uploaded:hello runner/);
  assert.match(instance.output(runId, "stderr"), /to-stderr/);
  const { files } = await instance.request<"collect">({ op: "collect", runId, files: [resultPath] });
  assert.equal(Buffer.from(files[0]?.contentBase64 ?? "", "base64").toString("utf8").trim(), "collected");
  assert.deepEqual(instance.violations, []);

  assert.deepEqual(await instance.request<"remove">({ op: "remove", runId }), { removed: true });
  await poll(async () => (await target.containers(runId)).length === 0, 60_000, "the removed run's container to go");
  return { runId, exitCode };
}

/**
 * The loopback forward ProPR MCP uses: a client inside the run connects to
 * `127.0.0.1:<port>` and its bytes reach the instance over the runner
 * connection; the instance's reply (here, the request upper-cased) comes back.
 */
export async function checkLoopbackForward(target: RunnerAcceptanceTarget, image: string, port = 39081): Promise<{ runId: string; reply: string }> {
  const instance = await target.connect();
  const runId = acceptanceRunId("forward");
  // Retries until the sidecar listens: the forward opens only after the run started.
  const client = [
    "const net = require('net'); let tries = 0;",
    "(function go() {",
    `  const socket = net.connect(${port}, '127.0.0.1');`,
    "  socket.on('error', () => { socket.destroy(); if (++tries > 300) process.exit(2); setTimeout(go, 200); });",
    "  socket.on('connect', () => socket.write('ping from the run'));",
    "  socket.on('data', data => { console.log('reply:' + data); socket.end(); setTimeout(() => process.exit(0), 200); });",
    "})();",
  ].join("\n");
  instance.channel.onMessage((message) => {
    if (message.type !== "forward" || message.action !== "data") return;
    const reply = Buffer.from(message.dataBase64 ?? "", "base64").toString("utf8").toUpperCase();
    instance.channel.send({ type: "forward", forwardId: message.forwardId, connectionId: message.connectionId, action: "data", dataBase64: base64(reply) });
  });
  await instance.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "node", ["-e", client]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  const opened = await instance.request<"open-forward">({ op: "open-forward", runId, forwardId: `${runId}-mcp`, port });
  assert.equal(opened.port, port, "the forward listens on the port the instance named");

  const exitCode = await waitForExit(instance, runId, 5 * 60_000);
  assert.equal(exitCode, 0, `the client in the run got its reply (stderr: ${instance.output(runId, "stderr")})`);
  assert.match(instance.output(runId), /reply:PING FROM THE RUN/);
  assert.ok(instance.forwards.some(message => message.action === "open"), "the connection opened over the runner connection");
  await instance.request<"remove">({ op: "remove", runId });
  return { runId, reply: /reply:(.*)/.exec(instance.output(runId))?.[1] ?? "" };
}

/**
 * The connection drops mid-run and a new one resumes at the offsets the
 * instance holds: together the two connections saw every line exactly once,
 * in order.
 */
export async function checkReattachResumes(target: RunnerAcceptanceTarget, image: string): Promise<{ runId: string; beforeDrop: number; afterReattach: number }> {
  const count = 60;
  const runId = acceptanceRunId("resume");
  const first = await target.connect();
  await first.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", countingScript(count, "0.1")]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  await first.waitFor(() => first.output(runId).includes("line-10\n"), 5 * 60_000, "ten lines before the drop");
  await target.drop();
  const held = first.received.get(runId) ?? 0;
  // The run keeps printing while no connection is up: those lines wait in the runner's spool.
  await sleep(2_000);

  const second = await target.connect({ resume: { [runId]: held } });
  const hello = await second.hello;
  assert.ok(hello.runs.some(run => run.runId === runId), "the runner still holds the run after the drop");
  await waitForExit(second, runId, 5 * 60_000);
  assert.deepEqual(second.violations, [], "the replay starts exactly where the first connection stopped");
  assert.equal(first.output(runId) + second.output(runId), lines(count), "every line once, in order, across both connections");
  await second.request<"remove">({ op: "remove", runId });
  return { runId, beforeDrop: first.output(runId).split("\n").length - 1, afterReattach: second.output(runId).split("\n").length - 1 };
}

/**
 * An instance that lost what it had not acknowledged reconnects without
 * resume offsets: the runner replays its spool from the last acknowledged
 * offset (here nothing was acknowledged, so from the start), in order.
 */
export async function checkReplayFromAcknowledged(target: RunnerAcceptanceTarget, image: string): Promise<{ runId: string }> {
  const count = 30;
  const runId = acceptanceRunId("replay");
  const first = await target.connect({ autoAck: false });
  await first.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", countingScript(count, "0.05")]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  await first.waitFor(() => first.output(runId).includes("line-5\n"), 5 * 60_000, "five unacknowledged lines");
  await target.drop();

  const second = await target.connect({ replayFromAck: true });
  await waitForExit(second, runId, 5 * 60_000);
  assert.deepEqual(second.violations, [], "the replay starts at offset 0 with nothing acknowledged");
  assert.equal(second.output(runId), lines(count), "the unacknowledged output is replayed in order, then the rest follows");
  await second.request<"remove">({ op: "remove", runId });
  return { runId };
}

/**
 * Past the grace window the runner stops and removes the run on its own, and
 * reports it on the next connection. The container is already gone when the
 * report arrives: the instance releases the run's slot only on that report
 * (or on the lapsed lease), so the slot is never reused while the run lives.
 * The same run id starts again afterwards.
 */
export async function checkGraceExpiryRemovesRun(target: RunnerAcceptanceTarget, image: string): Promise<{ runId: string; removedAfterMs: number }> {
  const runId = acceptanceRunId("grace");
  const instance = await target.connect();
  await instance.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", "sleep 600"]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  assert.equal((await target.containers(runId)).length, 1);
  // Start the short lease after startup. Both timestamps below come from the
  // runner, so neither SSH clock skew nor a slow Docker removal can fake grace.
  const leaseMs = Math.floor(target.graceMs / 2);
  const renewed = await instance.request<"renew-lease">({ op: "renew-lease", runId, leaseMs });
  const droppedAt = Date.now();
  await target.drop();

  await poll(async () => (await target.containers(runId)).length === 0, target.graceMs + 2 * 60_000, "the runner to remove the run past its grace window", 1_000);
  const removedAfterMs = Date.now() - droppedAt;

  const next = await target.connect();
  const hello = await next.hello;
  await next.waitFor(() => next.reaped.some(report => report.runId === runId), 30_000, "the reap report");
  const report = next.reaped.find(entry => entry.runId === runId)!;
  assert.equal(report.reason, "lease-expired");
  const renewedAt = renewed.leaseExpiresAt - leaseMs;
  assert.ok(report.leaseExpiredAt >= renewedAt + target.graceMs,
    "disconnect extended the renewed lease through the grace window");
  assert.ok(report.reapedAt >= report.leaseExpiredAt, "the runner did not reap the run early");
  assert.equal(hello.runs.some(run => run.runId === runId), false, "the runner no longer holds the run");
  assert.deepEqual(await target.containers(runId), [], "the container is gone when the report arrives");

  await next.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", "echo reused"]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  assert.equal(await waitForExit(next, runId, 5 * 60_000), 0);
  await next.request<"remove">({ op: "remove", runId });
  return { runId, removedAfterMs };
}

/**
 * The runner process dies (its containers keep running) and a new one on the
 * same state directory adopts the run by its labels: the run is still held,
 * the spooled output continues at the next offset, the stream says that output
 * produced while no runner was attached is missing (Docker does not replay
 * it), and the run's later output and exit arrive.
 */
export async function checkRestartAdoptsRuns(target: RunnerAcceptanceTarget, image: string): Promise<{ runId: string }> {
  if (!target.restart) throw new Error("This target cannot restart its runner process");
  const count = 20;
  const runId = acceptanceRunId("adopt");
  const first = await target.connect();
  await first.request<"start">({ op: "start", runId, spec: acceptanceSpec(image, runId, "sh", ["-c", countingScript(count, "0.2")]), files: [], leaseMs: ACCEPTANCE_LEASE_MS });
  await first.waitFor(() => first.output(runId).includes("line-3\n"), 5 * 60_000, "three lines before the restart");
  const held = first.received.get(runId) ?? 0;
  await target.restart();
  assert.equal((await target.containers(runId)).length, 1, "the container survived the runner process");

  const second = await target.connect({ resume: { [runId]: held } });
  assert.ok((await second.hello).runs.some(run => run.runId === runId), "the restarted runner adopted the run");
  assert.equal(await waitForExit(second, runId, 5 * 60_000), 0);
  assert.deepEqual(second.violations, [], "the adopted run's stream continues at the offset the instance holds");
  assert.ok(second.runEvents(runId).some(event => event.kind === "startup" && event.step === "reattach"),
    "the stream marks where the restarted runner reattached");
  assert.match(second.output(runId), new RegExp(`line-${count}\\n$`), "output after the restart arrives");
  await second.request<"remove">({ op: "remove", runId });
  return { runId };
}

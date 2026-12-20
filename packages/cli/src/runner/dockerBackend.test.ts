import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createTarArchive, extractSingleFileFromTar, extractTarFiles, renderDockerRunArgs, type RunnerRunSpec } from "@propr/shared";
import { INTERACTIVE_STDIN, RunnerCreateNotSubmittedError, normalizeArchitecture } from "./backend.js";
import {
  DockerRunnerBackend, dockerAttachmentSpawner, parseDockerInfo, parseDockerInspect,
  type DockerAttachSpawner, type DockerClientAttachment, type DockerCommandOptions, type DockerCommandResult,
} from "./dockerBackend.js";
import { runnerCreateArgs, runnerEnvFileContent, unsupportedRunnerSpec } from "./runner.js";

function fakeDocker(responses: Array<Partial<DockerCommandResult> & { match: RegExp }>) {
  const calls: Array<{ args: string[]; options?: DockerCommandOptions }> = [];
  const run = async (args: string[], options?: DockerCommandOptions): Promise<DockerCommandResult> => {
    calls.push({ args, options });
    const response = responses.find(entry => entry.match.test(args.join(" ")));
    return { code: response?.code !== undefined ? response.code : 0, stdout: response?.stdout ?? Buffer.alloc(0), stderr: response?.stderr ?? "" };
  };
  return { calls, run };
}

test("engine info comes from `docker info`, on Docker Engine and Docker Desktop alike", () => {
  assert.deepEqual(parseDockerInfo(JSON.stringify({
    ServerVersion: "27.3.1", OSType: "linux", Architecture: "aarch64", OperatingSystem: "Docker Desktop", NCPU: 10, MemTotal: 8_217_473_024,
  })), { version: "27.3.1", engineOs: "linux", engineArchitecture: "arm64", operatingSystem: "Docker Desktop", cpus: 10, memoryBytes: 8_217_473_024 });
  assert.equal(parseDockerInfo(JSON.stringify({ ServerVersion: "26.1.0", Architecture: "x86_64", NCPU: 4, MemTotal: 1 })).engineArchitecture, "amd64");
  assert.throws(() => parseDockerInfo("{}"), /server version/);
  assert.equal(normalizeArchitecture("x64"), "amd64");
  assert.equal(normalizeArchitecture("arm64"), "arm64");
});

test("container inspection reads state and labels", () => {
  assert.deepEqual(parseDockerInspect(JSON.stringify({
    Name: "/propr-runner-a", State: { Running: false, Status: "exited", ExitCode: 3 }, Config: { Labels: { "propr.runner.id": "r" } },
  })), { name: "propr-runner-a", labels: { "propr.runner.id": "r" }, running: false, exitCode: 3, started: true });
  assert.equal(parseDockerInspect(JSON.stringify({ Name: "/c", State: { Running: false, Status: "created", ExitCode: 0 } }))?.exitCode, null);
});

/** A `docker start --attach` client that ends (or not) as told. */
function fakeAttacher(end?: { code: number | null; stderrTail: string; afterMs?: number }) {
  const spawned: string[][] = [];
  let detached = false;
  const spawner: DockerAttachSpawner = (args) => {
    spawned.push(args);
    let finish!: (outcome: { code: number | null; stderrTail: string }) => void;
    const outcome = new Promise<{ code: number | null; stderrTail: string }>(resolve => { finish = resolve; });
    if (end) setTimeout(() => finish(end), end.afterMs ?? 0);
    const attachment: DockerClientAttachment = {
      outcome, ended: outcome.then(() => undefined), detach: () => { detached = true; finish({ code: null, stderrTail: "" }); },
    };
    return attachment;
  };
  return { spawner, spawned, get detached() { return detached; } };
}

const inspectJson = (state: Record<string, unknown>) => Buffer.from(JSON.stringify({ Name: "/c", State: state, Config: { Labels: {} } }));

test("a container Docker could not start is a start failure, with the engine's error", async () => {
  // The entrypoint does not exist: the client exits non-zero and the container stays `created`.
  const attacher = fakeAttacher({ code: 127, stderrTail: "Error response from daemon: exec: \"claude\": executable file not found in $PATH\n" });
  const docker = fakeDocker([{ match: /^inspect /, stdout: inspectJson({ Running: false, Status: "created", ExitCode: 127, Error: "exec: \"claude\": executable file not found in $PATH" }) }]);
  const backend = new DockerRunnerBackend(docker.run, attacher.spawner, 1);
  await assert.rejects(backend.start("c", { onStdout() {}, onStderr() {} }), /docker start failed: exec: "claude": executable file not found/);
  assert.deepEqual(attacher.spawned, [["start", "--attach", "c"]]);

  // No engine error recorded: the client's own stderr says why.
  const quiet = new DockerRunnerBackend(
    fakeDocker([{ match: /^inspect /, stdout: inspectJson({ Running: false, Status: "created", ExitCode: 0 }) }]).run,
    fakeAttacher({ code: 1, stderrTail: "Error: cannot start container c\n" }).spawner, 1,
  );
  await assert.rejects(quiet.start("c", { onStdout() {}, onStderr() {} }), /docker start failed: Error: cannot start container c/);
});

test("a run that started and exited at once is a successful start, not a failure", async () => {
  const attacher = fakeAttacher({ code: 3, stderrTail: "" });
  const docker = fakeDocker([{ match: /^inspect /, stdout: inspectJson({ Running: false, Status: "exited", ExitCode: 3 }) }]);
  const backend = new DockerRunnerBackend(docker.run, attacher.spawner, 1);
  const attachment = await backend.start("c", { onStdout() {}, onStderr() {} });
  await attachment.ended;
  assert.equal((await backend.inspect("c"))?.exitCode, 3);
});

test("start resolves once the engine shows the container running, while its client stays attached", async () => {
  const attacher = fakeAttacher();
  let polls = 0;
  const docker = async (args: string[]): Promise<DockerCommandResult> => {
    polls++;
    const state = polls < 3 ? { Running: false, Status: "created", ExitCode: 0 } : { Running: true, Status: "running", ExitCode: 0 };
    return { code: 0, stdout: args[0] === "inspect" ? inspectJson(state) : Buffer.alloc(0), stderr: "" };
  };
  const backend = new DockerRunnerBackend(docker, attacher.spawner, 1);
  await backend.start("c", { onStdout() {}, onStderr() {} });
  assert.equal(polls, 3);
  assert.equal(attacher.detached, false);
});

/**
 * A stand-in for the Docker client that proxies signals the way an attached `docker start` does:
 * every signal it catches is written to `proxied` (the container's main process would get it).
 */
function signalProxyingClient(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "propr-attach-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proxied = join(dir, "proxied");
  const client = join(dir, "docker");
  writeFileSync(proxied, "");
  writeFileSync(client, [
    "#!/usr/bin/env node",
    "const { appendFileSync } = require(\"node:fs\");",
    "const { join } = require(\"node:path\");",
    // The record file sits next to this script; its path is derived here, never spliced into the source.
    "const proxied = join(__dirname, \"proxied\");",
    "for (const signal of [\"SIGTERM\", \"SIGINT\", \"SIGHUP\", \"SIGQUIT\"]) {",
    "  process.on(signal, () => { appendFileSync(proxied, signal + \"\\n\"); process.exit(0); });",
    "}",
    "setInterval(() => undefined, 1000);",
    "process.stdout.write(\"attached\\n\");",
  ].join("\n"));
  chmodSync(client, 0o755);
  return { spawner: dockerAttachmentSpawner(client), proxied: () => readFileSync(proxied, "utf8") };
}

async function attachedClient(attach: (handlers: { onStdout(chunk: Buffer): void; onStderr(): void }) => Promise<{ detach(): void; ended: Promise<void> }>) {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  const attachment = await attach({ onStdout: (chunk) => { if (chunk.toString().includes("attached")) signalReady(); }, onStderr() {} });
  await ready;
  return attachment;
}

test("detaching ends the Docker client without a signal it would proxy into the container", async (t) => {
  const running = fakeDocker([{ match: /^inspect /, stdout: inspectJson({ Running: true, Status: "running", ExitCode: 0 }) }]);

  // The initial `docker start --attach` client, which proxies signals and has no --sig-proxy=false.
  const started = signalProxyingClient(t);
  const backend = new DockerRunnerBackend(running.run, started.spawner, 1);
  const startAttachment = await attachedClient(handlers => backend.start("c", handlers));
  startAttachment.detach();
  await startAttachment.ended;
  assert.equal(started.proxied(), "", "no signal reached the container through the start client");

  // A later `docker attach` client, detached the same way.
  const reattached = signalProxyingClient(t);
  const reattachBackend = new DockerRunnerBackend(running.run, reattached.spawner, 1);
  const reattachment = await attachedClient(handlers => reattachBackend.attach("c", handlers));
  reattachment.detach();
  await reattachment.ended;
  assert.equal(reattached.proxied(), "", "no signal reached the container through the attach client");
});

test("files go in through `docker cp -` as an archive at the container root, never a bind mount", async () => {
  const docker = fakeDocker([]);
  const backend = new DockerRunnerBackend(docker.run);
  const archive = createTarArchive([{ path: "run/propr/prompt.md", data: Buffer.from("hi"), mode: 0o444 }]);
  await backend.copyIn("propr-runner-x", archive);
  assert.deepEqual(docker.calls[0].args, ["cp", "-", "propr-runner-x:/"]);
  assert.equal(docker.calls[0].options?.input, archive);
});

test("samples read the container's own cgroup through docker exec, else docker stats", async () => {
  const cgroup = fakeDocker([{ match: /^exec /, stdout: Buffer.from("memory.current 1000\nusage_usec 2500000\n") }]);
  const fromCgroup = await new DockerRunnerBackend(cgroup.run).stats("c");
  assert.equal(fromCgroup?.memoryBytes, 1000);
  assert.equal(fromCgroup?.cpuSeconds, 2.5);
  assert.equal(cgroup.calls.length, 1);
  assert.equal(cgroup.calls[0].args.slice(0, 3).join(" "), "exec c sh");

  const stats = fakeDocker([
    { match: /^exec /, code: 1, stderr: "sh: not found" },
    { match: /^stats /, stdout: Buffer.from("50.00%\t512MiB / 2GiB\n") },
  ]);
  const sample = await new DockerRunnerBackend(stats.run).stats("c");
  assert.equal(sample?.cpuPercent, 50);
  assert.equal(sample?.memoryBytes, 512 * 1024 * 1024);
});

test("runner Docker commands: labelled listing, forced removal, signal then stop, missing containers", async () => {
  const docker = fakeDocker([
    { match: /^ps /, stdout: Buffer.from("propr-runner-a\n") },
    { match: /^inspect /, stdout: Buffer.from(JSON.stringify({ Name: "/propr-runner-a", State: { Running: true }, Config: { Labels: { "propr.runner.id": "r1" } } })) },
    { match: /^rm /, code: 1, stderr: "Error: No such container: gone" },
    { match: /^cp gone/, code: 1, stderr: "Error response from daemon: No such container: gone" },
  ]);
  const backend = new DockerRunnerBackend(docker.run);
  const listed = await backend.list({ "propr.runner.id": "r1" });
  assert.deepEqual(listed.map(container => container.name), ["propr-runner-a"]);
  assert.deepEqual(docker.calls[0].args, ["ps", "--all", "--no-trunc", "--format", "{{.Names}}", "--filter", "label=propr.runner.id=r1"]);
  await backend.remove("gone");
  assert.equal(await backend.copyOut("gone", "/x"), null);
  await backend.stop("propr-runner-a", "SIGINT", 5);
  const stopCalls = docker.calls.slice(-2).map(call => call.args.join(" "));
  assert.deepEqual(stopCalls, ["kill --signal SIGINT propr-runner-a", "wait propr-runner-a"]);
  assert.equal(docker.calls.at(-1)?.options?.timeoutMs, 5000);
  assert.ok(!docker.calls.some(call => call.args[0] === "stop"), "`docker stop` would send the container's own stop signal at once");
});

test("container absence needs the exact named Docker diagnostic, not transport failures", async () => {
  const backend = new DockerRunnerBackend(fakeDocker([
    { match: /^inspect .* gone$/, code: 1, stderr: "Error: No such object: gone" },
    { match: /^rm .* gone$/, code: 1, stderr: "Error response from daemon: No such container: gone" },
    { match: /^inspect .* socket-down$/, code: 1, stderr: "Cannot connect to Docker socket: no such file or directory" },
    { match: /^rm .* socket-down$/, code: 1, stderr: "Cannot connect to Docker socket: no such file or directory" },
    { match: /^inspect .* wrong-target$/, code: 1, stderr: "Error: No such object: a-different-container" },
    { match: /^rm .* timed-out$/, code: null, stderr: "Error: No such container: timed-out" },
  ]).run);
  assert.equal(await backend.inspect("gone"), null);
  await backend.remove("gone");
  await assert.rejects(backend.inspect("socket-down"), /Cannot connect/);
  await assert.rejects(backend.remove("socket-down"), /Cannot connect/);
  await assert.rejects(backend.inspect("wrong-target"), /a-different-container/);
  await assert.rejects(backend.remove("timed-out"), /No such container/);
});

test("Docker create classifies a client that never started, not generic client or daemon text", async (t) => {
  const local = mkdtempSync(join(tmpdir(), "propr-no-docker-"));
  const path = process.env.PATH;
  t.after(() => { rmSync(local, { recursive: true, force: true }); });
  process.env.PATH = local; // no executable named docker can be dispatched
  try {
    await assert.rejects(new DockerRunnerBackend().create([]), RunnerCreateNotSubmittedError);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  for (const result of [{ code: null, stderr: "client disconnected" }, { code: 1, stderr: "Error response from daemon: refused" }]) {
    const backend = new DockerRunnerBackend(fakeDocker([{ match: /^create$/, ...result }]).run);
    await assert.rejects(backend.create([]), error => error instanceof Error && !(error instanceof RunnerCreateNotSubmittedError));
  }
});

/**
 * A modelled container whose application starts asynchronous cleanup on SIGINT
 * (saving its result when done) and dies at once on SIGTERM; SIGKILL kills it.
 * `docker wait` honours the command timeout as the real client's kill would.
 */
function signalModelDocker(cleanupMs: number | null, model: { failedWaits?: number; rejectSignal?: boolean } = {}) {
  const calls: string[] = [];
  let failedWaits = model.failedWaits ?? 0;
  let running = true;
  let saved = false;
  let exitCode: number | null = null;
  const exitWaiters: Array<() => void> = [];
  const exit = (code: number) => {
    if (!running) return;
    running = false;
    exitCode = code;
    for (const waiter of exitWaiters.splice(0)) waiter();
  };
  const notRunning = (): DockerCommandResult => ({ code: 1, stdout: Buffer.alloc(0), stderr: "Error response from daemon: container c is not running" });
  const ok = (stdout = ""): DockerCommandResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: "" });
  const run = async (args: string[], options?: DockerCommandOptions): Promise<DockerCommandResult> => {
    calls.push(args.join(" "));
    if (args[0] === "kill") {
      if (!running) return notRunning();
      const signal = args[1] === "--signal" ? args[2] : "SIGKILL";
      if (model.rejectSignal && args[1] === "--signal") return { code: 1, stdout: Buffer.alloc(0), stderr: `invalid signal: ${signal}` };
      if (signal === "SIGINT") {
        if (cleanupMs !== null) setTimeout(() => { if (running) { saved = true; exit(0); } }, cleanupMs);
      } else exit(signal === "SIGKILL" ? 137 : 143);
      return ok();
    }
    if (args[0] === "stop") {
      // Docker's stop: the configured stop signal (SIGTERM) at once, SIGKILL after --time.
      if (!running) return ok();
      exit(143);
      return ok();
    }
    if (args[0] === "wait") {
      // A client whose connection to the daemon failed ends at once, saying nothing about the container.
      if (failedWaits > 0) { failedWaits -= 1; return { code: 1, stdout: Buffer.alloc(0), stderr: "error during connect: connection reset by peer" }; }
      if (!running) return ok(`${exitCode}\n`);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ code: null, stdout: Buffer.alloc(0), stderr: "" }), options?.timeoutMs ?? 60_000);
        exitWaiters.push(() => { clearTimeout(timer); resolve(ok(`${exitCode}\n`)); });
      });
    }
    return ok();
  };
  return { run, calls, get running() { return running; }, get saved() { return saved; }, get exitCode() { return exitCode; } };
}

test("a stop with SIGINT lets the application finish its SIGINT cleanup before anything else reaches it", async () => {
  const docker = signalModelDocker(50);
  await new DockerRunnerBackend(docker.run).stop("c", "SIGINT", 10);
  assert.equal(docker.saved, true, "the result saved during SIGINT cleanup");
  assert.equal(docker.exitCode, 0);
  assert.deepEqual(docker.calls, ["kill --signal SIGINT c", "wait c"]);
});

test("a stop forces the exit with SIGKILL only once the requested timeout has passed", async () => {
  const docker = signalModelDocker(null);
  const startedAt = Date.now();
  await new DockerRunnerBackend(docker.run).stop("c", "SIGINT", 0.1);
  assert.ok(Date.now() - startedAt >= 90, "the grace period was given");
  assert.equal(docker.running, false);
  assert.equal(docker.exitCode, 137);
  assert.deepEqual(docker.calls, ["kill --signal SIGINT c", "wait c", "kill c"]);
});

test("a stop of a container that is already gone or exited sends nothing further", async () => {
  const exited = signalModelDocker(null);
  await new DockerRunnerBackend(exited.run).stop("c", "SIGKILL", 10);
  await new DockerRunnerBackend(exited.run).stop("c", "SIGINT", 10);
  assert.deepEqual(exited.calls, ["kill --signal SIGKILL c", "wait c", "kill --signal SIGINT c"]);
  const gone = fakeDocker([{ match: /^kill /, code: 1, stderr: "Error: No such container: c" }]);
  await new DockerRunnerBackend(gone.run).stop("c", "SIGTERM", 10);
  assert.deepEqual(gone.calls.map(call => call.args.join(" ")), ["kill --signal SIGTERM c"]);
  const failing = fakeDocker([{ match: /^kill c$/, code: 1, stderr: "Cannot connect to the Docker daemon" }, { match: /^wait /, code: null }]);
  await assert.rejects(new DockerRunnerBackend(failing.run, undefined, 10).stop("c", "SIGTERM", 0.1), /docker kill failed: Cannot connect/);
});

test("a wait that fails early does not cut the grace period short: the cleanup the signal started still finishes", async () => {
  const docker = signalModelDocker(150, { failedWaits: 3 });
  await new DockerRunnerBackend(docker.run, undefined, 10).stop("c", "SIGINT", 10);
  assert.equal(docker.saved, true, "the SIGINT cleanup was not killed");
  assert.equal(docker.exitCode, 0);
  assert.ok(!docker.calls.includes("kill c"), `no SIGKILL was sent: ${docker.calls.join(", ")}`);
  assert.deepEqual(docker.calls.slice(0, 5), ["kill --signal SIGINT c", "wait c", "wait c", "wait c", "wait c"]);
});

test("waits that keep failing force the exit only once the requested timeout has passed", async () => {
  const docker = signalModelDocker(null, { failedWaits: Number.MAX_SAFE_INTEGER });
  const startedAt = Date.now();
  await new DockerRunnerBackend(docker.run, undefined, 10).stop("c", "SIGINT", 0.2);
  assert.ok(Date.now() - startedAt >= 190, `the grace period was given, took ${Date.now() - startedAt} ms`);
  assert.equal(docker.calls.at(-1), "kill c");
  assert.equal(docker.calls.filter(call => call === "kill c").length, 1);
  assert.equal(docker.exitCode, 137);
});

test("a signal Docker could not deliver fails the stop without forcing the container", async () => {
  const docker = signalModelDocker(null, { rejectSignal: true });
  await assert.rejects(new DockerRunnerBackend(docker.run).stop("c", "SIGBOGUS", 10), /docker kill failed: invalid signal: SIGBOGUS/);
  assert.deepEqual(docker.calls, ["kill --signal SIGBOGUS c"]);
  assert.equal(docker.running, true, "the container was left running, not killed");
  const unreachable = fakeDocker([{ match: /^kill /, code: 1, stderr: "Cannot connect to the Docker daemon" }]);
  await assert.rejects(new DockerRunnerBackend(unreachable.run).stop("c", "SIGINT", 10), /Cannot connect/);
  assert.deepEqual(unreachable.calls.map(call => call.args.join(" ")), ["kill --signal SIGINT c"]);
});

test("create arguments come from the shared Docker renderer, with variables in an env file and no --rm", () => {
  const spec: RunnerRunSpec = {
    profile: { image: "img@sha256:1" }, name: "ignored", args: ["--print"], entrypoint: "claude", stdin: true, workdir: "/w", user: "0:0",
    workspace: { mode: "clone", clone: { resultDir: "/r", script: "s" } },
    env: [{ name: "B", value: "2", order: 1 }, { name: "A", value: "1", order: 0 }],
    mounts: [], envFiles: [], network: { name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false }, labels: {},
    repoSetup: { shell: "/bin/bash", script: "setup", providerEntrypoint: "/entry", env: [{ name: "SETUP", value: "x" }] },
  };
  const args = runnerCreateArgs(spec, "propr-runner-r", { "propr.runner.id": "r" }, "/state/env");
  const rendered = renderDockerRunArgs({ ...spec, name: "propr-runner-r", labels: { "propr.runner.id": "r" }, env: [], repoSetup: { ...spec.repoSetup!, env: [] } });
  assert.deepEqual(args.slice(0, 2), ["--platform", "linux/amd64"], "the agent image platform is always named");
  assert.deepEqual(args.slice(2).filter(arg => arg !== "--env-file" && arg !== "/state/env"), rendered.slice(1));
  assert.ok(!args.includes("--rm"));
  assert.ok(!args.includes("-e"));
  assert.equal(args[args.indexOf("--env-file") + 2], "img@sha256:1", "the env file precedes the image");
  assert.equal(runnerEnvFileContent(spec), "SETUP=x\nA=1\nB=2\n");
  assert.equal(unsupportedRunnerSpec(spec), undefined);
});

test("a multi-line variable is refused, never passed as a literal -e argument", () => {
  const spec: RunnerRunSpec = {
    profile: { image: "img@sha256:1" }, name: "ignored", args: [], entrypoint: "claude", stdin: false, workdir: "/w", user: "0:0",
    workspace: { mode: "clone", clone: { resultDir: "/r", script: "s" } },
    env: [{ name: "GITHUB_TOKEN", value: "ghs_secret", order: 0 }, { name: "NOTE", value: "multi\nline", order: 1 }],
    mounts: [], envFiles: [], network: { name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false }, labels: {},
  };
  assert.match(unsupportedRunnerSpec(spec) ?? "", /NOTE has a multi-line value/);
  assert.match(unsupportedRunnerSpec({ ...spec, env: [], repoSetup: { shell: "sh", script: "s", providerEntrypoint: "/e", env: [{ name: "S", value: "a\rb" }] } }) ?? "", /S has a multi-line value/);
  assert.throws(() => runnerEnvFileContent(spec), /NOTE has a multi-line value/);
  // Whatever the variables, the create arguments carry none of them.
  const args = runnerCreateArgs(spec, "propr-runner-r", {}, "/state/env");
  assert.ok(!args.includes("-e"));
  assert.ok(!args.some(arg => arg.includes("ghs_secret")));
});

test("a variable name cannot introduce a bare env-file line that inherits the runner host's environment", () => {
  const spec: RunnerRunSpec = {
    profile: { image: "img@sha256:1" }, name: "ignored", args: [], entrypoint: "claude", stdin: false, workdir: "/w", user: "0:0",
    workspace: { mode: "clone", clone: { resultDir: "/r", script: "s" } },
    env: [{ name: "RUNNER_HOST_SECRET\nSAFE", value: "x", order: 0 }],
    mounts: [], envFiles: [], network: { name: "bridge" },
    security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false }, labels: {},
  };
  const setup = (name: string): RunnerRunSpec => ({ ...spec, env: [], repoSetup: { shell: "sh", script: "s", providerEntrypoint: "/e", env: [{ name, value: "x" }] } });
  const invalid = ["RUNNER_HOST_SECRET\nSAFE", "RUNNER_HOST_SECRET\rSAFE", "A\0B", "A=B", ""];
  for (const name of invalid) {
    for (const candidate of [{ ...spec, env: [{ name, value: "x", order: 0 }] }, setup(name)]) {
      const reason = unsupportedRunnerSpec(candidate) ?? "";
      assert.match(reason, /variable name .* is empty or holds "="/, `refused: ${JSON.stringify(name)}`);
      assert.ok(!/[\r\n\0]/.test(reason), "the refusal never reproduces the raw name");
      assert.throws(() => runnerEnvFileContent(candidate), /cannot be carried by an env file/);
    }
  }
  assert.equal(unsupportedRunnerSpec({ ...spec, env: [{ name: "SAFE", value: "x", order: 0 }] }), undefined);
  assert.equal(runnerEnvFileContent({ ...spec, env: [{ name: "SAFE", value: "x", order: 0 }] }), "SAFE=x\n");
});

test("only the renderer's own --rm is dropped: the container's command keeps its arguments", () => {
  const spec: RunnerRunSpec = {
    profile: { image: "img@sha256:1" }, name: "ignored", args: ["--rm", "img@sha256:1", "--rm"], entrypoint: "/bin/echo", stdin: false, workdir: "/w",
    workspace: { mode: "none" }, env: [], mounts: [], envFiles: [], network: { name: "none" },
    security: { noNewPrivileges: false, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: false }, labels: {},
    resources: { memory: "1g", memorySwap: "1g", cpus: "1", pidsLimit: "100", init: true },
  };
  const rendered = renderDockerRunArgs({ ...spec, name: "c", labels: {} });
  assert.ok(rendered.slice(0, rendered.indexOf("--name")).includes("--rm"), "the renderer removes a none-mode run itself");
  const args = runnerCreateArgs(spec, "c", {}, "/state/env");
  const image = args.indexOf("img@sha256:1");
  assert.ok(!args.slice(0, image).includes("--rm"), "no Docker --rm");
  assert.deepEqual(args.slice(image + 1).slice(-3), ["--rm", "img@sha256:1", "--rm"], "the command's arguments are untouched");
  assert.equal(args[image - 2], "--env-file");
});

test("tar archives carry root ownership and read-only modes and round-trip through the reader", () => {
  const longPath = `home/node/${"deep/".repeat(30)}file.txt`;
  const archive = createTarArchive([
    { path: "/run/propr/prompt.md", data: Buffer.from("prompt"), mode: 0o444 },
    { path: longPath, data: Buffer.from("deep"), mode: 0o555 },
  ]);
  const files = extractTarFiles(archive);
  assert.deepEqual(files.map(file => [file.path, file.mode, file.uid, file.gid, Buffer.from(file.data).toString()]), [
    ["run/propr/prompt.md", 0o444, 0, 0, "prompt"],
    [longPath, 0o555, 0, 0, "deep"],
  ]);
  assert.equal(Buffer.from(extractSingleFileFromTar(archive)!).toString(), "prompt");
  assert.throws(() => createTarArchive([{ path: "../escape", data: new Uint8Array(), mode: 0o444 }]), /Invalid archive path/);
});

test("the Docker runner uses no Linux-only host facilities", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  // serviceInstall.ts only renders a per-platform service definition (a
  // systemd unit on Linux, a launchd agent on macOS) for `propr runner
  // install`; the running runner never depends on it.
  // The direct backend runs only inside the Linux agent image.
  const platformServiceFiles = new Set(["serviceInstall.ts", "processBackend.ts"]);
  const sources = [
    ...readdirSync(dir)
      .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts") && !platformServiceFiles.has(name))
      .map(name => join(dir, name)),
    join(dir, "..", "commands", "runnerCommands.ts"),
  ];
  for (const source of sources) {
    // Comments may name what the runner avoids; only code counts.
    const content = readFileSync(source, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const forbidden of [/\/sys\/fs\/cgroup/, /\/proc\//, /systemctl|systemd/, /\/var\/run\/docker\.sock/, /process\.getuid|process\.getgid/]) {
      assert.doesNotMatch(content, forbidden, `${source} uses ${forbidden}`);
    }
  }
});

test("an interactive attachment keeps the client's stdin open as its input", async () => {
  let out = "";
  const attachment = dockerAttachmentSpawner("/bin/sh")(["-c", "cat"], { onStdout: chunk => { out += chunk.toString("utf8"); }, onStderr: () => undefined }, INTERACTIVE_STDIN);
  assert.ok(attachment.input, "the open stdin is exposed");
  attachment.input.write("first\n");
  attachment.input.end("second\n");
  assert.equal((await attachment.outcome).code, 0);
  assert.equal(out, "first\nsecond\n");
});

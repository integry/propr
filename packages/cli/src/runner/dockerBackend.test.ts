import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createTarArchive, extractSingleFileFromTar, extractTarFiles, renderDockerRunArgs, type RunnerRunSpec } from "@propr/shared";
import { normalizeArchitecture } from "./backend.js";
import {
  DockerRunnerBackend, parseDockerInfo, parseDockerInspect,
  type DockerAttachSpawner, type DockerClientAttachment, type DockerCommandOptions, type DockerCommandResult,
} from "./dockerBackend.js";
import { runnerCreateArgs, runnerEnvFileContent, unsupportedRunnerSpec } from "./runner.js";

function fakeDocker(responses: Array<Partial<DockerCommandResult> & { match: RegExp }>) {
  const calls: Array<{ args: string[]; options?: DockerCommandOptions }> = [];
  const run = async (args: string[], options?: DockerCommandOptions): Promise<DockerCommandResult> => {
    calls.push({ args, options });
    const response = responses.find(entry => entry.match.test(args.join(" ")));
    return { code: response?.code ?? 0, stdout: response?.stdout ?? Buffer.alloc(0), stderr: response?.stderr ?? "" };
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
  assert.deepEqual(stopCalls, ["kill --signal SIGINT propr-runner-a", "stop --time 5 propr-runner-a"]);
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
  assert.deepEqual(args.filter(arg => arg !== "--env-file" && arg !== "/state/env"), rendered.slice(1));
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

test("the runner uses no Linux-only host facilities", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const sources = [
    ...readdirSync(dir).filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts")).map(name => join(dir, name)),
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

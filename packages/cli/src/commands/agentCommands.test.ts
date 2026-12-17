import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDACTED_AGENT_ENV_VALUE } from "@propr/shared";
import { createAgentCommand } from "./agentCommands.js";

const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalError = console.error;
const originalHome = process.env.HOME;
const originalExitCode = process.exitCode;

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
  console.error = originalError;
  process.exitCode = originalExitCode;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

// Unmistakably synthetic sentinel; not a real credential.
const SENTINEL = "SENTINEL-NOT-A-REAL-SECRET-cli-3333";

// Simulates a backend that predates server-side redaction and returns raw values.
const agents = [{
  id: "vibe-agent-id",
  type: "vibe",
  alias: "vibe-primary",
  enabled: true,
  dockerImage: "propr/agent:test",
  configPath: "/tmp/vibe",
  supportedModels: ["devstral-2"],
  defaultModel: "devstral-2",
  runtime: ["opensuse-runner", "docker"],
  envVars: { MISTRAL_API_KEY: SENTINEL },
}];

async function runAgentCommand(args: string[]): Promise<string> {
  const temporaryHome = await mkdtemp(join(tmpdir(), "propr-agent-command-"));
  const output: string[] = [];
  process.env.HOME = temporaryHome;
  console.log = (...values: unknown[]) => output.push(values.map(String).join(" "));
  console.error = (...values: unknown[]) => output.push(values.map(String).join(" "));
  globalThis.fetch = (async (_input, init) => {
    const method = init?.method ?? "GET";
    const posted = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const body = method === "GET" ? { agents } : { success: true, agents: posted.agents };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await createAgentCommand().parseAsync(args, { from: "user" });
    return output.join("\n");
  } finally {
    await rm(temporaryHome, { recursive: true, force: true });
  }
}

test("agent list JSON shows env var names but never their values", async () => {
  const output = await runAgentCommand(["list", "--json"]);
  assert.equal(output.includes(SENTINEL), false);
  assert.deepEqual(JSON.parse(output).agents[0].envVars, { MISTRAL_API_KEY: REDACTED_AGENT_ENV_VALUE });
});

test("agent list text output never prints env var values", async () => {
  const output = await runAgentCommand(["list"]);
  assert.match(output, /vibe-primary/);
  assert.match(output, /Runtime/);
  assert.match(output, /opensuse-runner,docker/);
  assert.equal(output.includes(SENTINEL), false);
});

test("agent add JSON output never echoes existing env var values", async () => {
  const output = await runAgentCommand([
    "add", "codex-second", "-t", "codex", "-m", "gpt-5.6-sol", "--config-path", "/tmp/codex", "--json",
  ]);
  assert.equal(output.includes(SENTINEL), false);
  assert.deepEqual(JSON.parse(output).agents[0].envVars, { MISTRAL_API_KEY: REDACTED_AGENT_ENV_VALUE });
});

async function withRuntimeCli(t: TestContext, env: {
  request(method: string, pathname: string, body: unknown): Response;
}) {
  const home = await mkdtemp(join(tmpdir(), "propr-agent-runtime-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const stdout: string[] = [], stderr: string[] = [];
  console.log = (...line) => stdout.push(line.map(String).join(" "));
  console.error = (...line) => stderr.push(line.map(String).join(" "));
  globalThis.fetch = (async (input, init) => env.request(init?.method ?? "GET", new URL(String(input)).pathname,
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined)) as typeof fetch;
  return { home, stdout, stderr, run: (args: string[]) => createAgentCommand().parseAsync(args, { from: "user" }) };
}

test("agent add sends ordered runtime IDs and requires authoritative validation", async (t) => {
  const writes: unknown[] = [];
  const { run, stdout } = await withRuntimeCli(t, { request(method, path, body) {
    assert.equal(path, "/api/config/agents");
    if (method === "GET") return Response.json({ agents: [] });
    assert.equal(method, "POST");
    const request = body as { agents: unknown[] };
    writes.push(request);
    return Response.json({ success: true, agents: request.agents });
  } });
  await run(["add", "codex-local", "-t", "codex", "-m", "gpt-5.6-sol", "--runtime", " FlyM4 , Docker,flym4", "--json"]);
  assert.equal(writes.length, 1);
  const write = writes[0] as { agents: [{ runtime: string[] }]; requireKnownRunners: boolean };
  assert.deepEqual(write.agents[0].runtime, ["flym4", "docker"]);
  assert.equal(write.requireKnownRunners, true);
  assert.deepEqual(JSON.parse(stdout.join("\n")).agents[0].runtime, ["flym4", "docker"]);
});

test("agent add file honors its ordered runtime and warns by unknown key only", async (t) => {
  const { run, home, stdout, stderr } = await withRuntimeCli(t, { request(method, path, body) {
    assert.equal(path, "/api/config/agents");
    if (method === "GET") return Response.json({ agents: [] });
    const request = body as { agents: [{ runtime: string[]; unknownField?: string }] };
    assert.deepEqual(request.agents[0].runtime, ["opensuse-runner", "sprites"]);
    assert.equal(request.agents[0].unknownField, undefined);
    return Response.json({ success: true, agents: request.agents });
  } });
  const file = join(home, "agent.json");
  await writeFile(file, JSON.stringify({ alias: "codex-local", type: "codex", models: ["gpt-5.6-sol"],
    runtime: ["opensuse-runner", "sprites"], unknownField: SENTINEL }));
  await run(["add", "--file", file, "--json"]);
  assert.match(stderr.join("\n"), /Unknown agent configuration key "unknownField" ignored/);
  assert.ok([...stdout, ...stderr].every(line => !line.includes(SENTINEL)));
  assert.deepEqual(JSON.parse(stdout.join("\n")).agents[0].runtime, ["opensuse-runner", "sprites"]);
});

test("agent set sends one narrow PATCH and preserves order", async (t) => {
  const calls: unknown[] = [];
  const { run, stdout } = await withRuntimeCli(t, { request(method, path, body) {
    calls.push({ method, path, body });
    return Response.json({ success: true, alias: "vibe-primary", runtime: ["mac-worker", "docker"] });
  } });
  await run(["set", "vibe-primary", "--runtime", "mac-worker,docker", "--json"]);
  assert.deepEqual(calls, [{ method: "PATCH", path: "/api/config/agents/vibe-primary/runtime", body: { runtime: ["mac-worker", "docker"] } }]);
  assert.deepEqual(JSON.parse(stdout.join("\n")), { success: true, alias: "vibe-primary", runtime: ["mac-worker", "docker"] });
});

test("agent set shows unknown runner errors and refuses blank input before any request", async (t) => {
  let calls = 0;
  const { run, stderr } = await withRuntimeCli(t, { request() { calls++;
    return Response.json({ error: "Unknown runner 'not-found'; available: docker, sprites" }, { status: 400 });
  } });
  await run(["set", "vibe-primary", "--runtime", "not-found"]);
  assert.equal(process.exitCode, 1);
  assert.match(stderr.join("\n"), /Unknown runner 'not-found'; available: docker, sprites/);
  await run(["set", "vibe-primary", "--runtime", " , "]);
  assert.match(stderr.join("\n"), /Specify at least one runner ID/);
  assert.equal(calls, 1);
});

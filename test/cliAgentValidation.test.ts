import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import { ANTIGRAVITY_TOKEN_FILE, getManagedAgentConfigPath } from "@propr/shared";

import { DEFAULT_PI_LOGIN_PROVIDER, planAgentLogin, resolvePiAgentStore, resolvePiValidationProvider, validateAgentFilter, validateAgents } from "../packages/cli/src/commands/agentValidation.js";
import type { OrchestratorConfig, OrchestratorModule } from "../packages/cli/src/orchestrator/index.js";

function installFakeDocker(logFile?: string): () => void {
  const binDir = mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-"));
  const dockerPath = join(binDir, "docker");
  writeFileSync(dockerPath, `#!/bin/sh
if [ -n "$PROPR_FAKE_DOCKER_LOG" ]; then
  printf '%s\\n' "$*" >> "$PROPR_FAKE_DOCKER_LOG"
fi
if [ "$1" = "images" ]; then
  echo "image-id"
  exit 0
fi
if [ "$1" = "run" ]; then
  if [ -n "$PROPR_FAKE_DOCKER_STDIN" ]; then
    cat >> "$PROPR_FAKE_DOCKER_STDIN"
  fi
  case "$*" in
    *" auth check "*)
      if [ -n "$PROPR_FAKE_DOCKER_AUTH_STDERR" ]; then printf '%s\n' "$PROPR_FAKE_DOCKER_AUTH_STDERR" >&2; fi
      if [ -n "$PROPR_FAKE_DOCKER_AUTH_CHECK" ]; then printf '%s\n' "$PROPR_FAKE_DOCKER_AUTH_CHECK"; else echo '{"status":"ready","provider":"anthropic"}'; fi
      exit "\${PROPR_FAKE_DOCKER_AUTH_EXIT:-0}" ;;
  esac
  echo "claude version 1.2.3"
  exit 0
fi
echo "unexpected docker command: $*" >&2
exit 1
`);
  chmodSync(dockerPath, 0o755);
  const previousPath = process.env.PATH || "";
  const previousLog = process.env.PROPR_FAKE_DOCKER_LOG;
  process.env.PATH = `${binDir}${delimiter}${previousPath}`;
  if (logFile) process.env.PROPR_FAKE_DOCKER_LOG = logFile;
  return () => {
    process.env.PATH = previousPath;
    if (previousLog === undefined) {
      delete process.env.PROPR_FAKE_DOCKER_LOG;
    } else {
      process.env.PROPR_FAKE_DOCKER_LOG = previousLog;
    }
  };
}

function fakeConfig(overrides: Partial<OrchestratorConfig> = {}): OrchestratorConfig {
  return {
    stack: "propr",
    network: "propr-net",
    envFileLocal: "/tmp/propr/.env",
    validateHostPaths: false,
    apiPort: "4000",
    uiPort: "5173",
    docsPort: "8080",
    redisExternalPort: "",
    docsEnabled: false,
    vibePromptCacheDir: "/tmp/propr-vibe-prompts",
    manifest: { version: "test", images: {} },
    images: { agent: "propr/agent:test" },
    manifestPath: "/tmp/manifest.json",
    ...overrides,
  };
}

function fakeOrchestrator(): OrchestratorModule {
  return {
    docker: () => ({ status: 0, stdout: "image-id\n", stderr: "" }),
    dockerAsync: async () => ({ status: 0, stdout: "image-id\n", stderr: "" }),
    validateDockerBindPath: (name, value) => (!value || value.startsWith("/") ? null : `${name} must be absolute`),
  } as unknown as OrchestratorModule;
}

async function waitForLog(logFile: string, predicate: (contents: string) => boolean): Promise<string> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const contents = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    if (predicate(contents)) return contents;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for validation log:\n${existsSync(logFile) ? readFileSync(logFile, "utf8") : "(empty)"}`);
}

test("validateAgents skips image validation when the stack credential mount is not configured", async () => {
  const restore = installFakeDocker();
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig(), { agents: ["claude"] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].image.status, "warn");
    assert.match(rows[0].image.detail, /HOST_CLAUDE_DIR is not set/);
    assert.match(rows[0].image.detail, /stack will not mount/);
  } finally {
    restore();
  }
});

test("validateAgents defaults to configured stack agents only", async () => {
  const restore = installFakeDocker();
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig());
    assert.deepEqual(rows, []);
  } finally {
    restore();
  }
});

test("validateAgents includes a configured credential mount by default", async () => {
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "claude");
  mkdirSync(hostDir);
  const restore = installFakeDocker();
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig({ hostClaudeDir: hostDir }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, "claude");
  } finally {
    restore();
  }
});

test("validateAgentFilter accepts mixed-case agent names", () => {
  assert.deepEqual(validateAgentFilter(["Claude", " CODEX "]), { agents: ["claude", "codex"], unknown: [] });
});

test("validateAgents supports Vibe image validation with only MISTRAL_API_KEY", async () => {
  const restore = installFakeDocker();
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig({ mistralApiKey: "test-key" }), { agents: ["vibe"] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].image.status, "ok");
  } finally {
    restore();
  }
});

test("Claude validation cannot change ownership on the host credential bind", async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-")), "docker.log");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "claude");
  mkdirSync(hostDir);
  const restore = installFakeDocker(logFile);
  try {
    await validateAgents(fakeOrchestrator(), fakeConfig({ hostClaudeDir: hostDir }), { agents: ["claude"], skipHost: true });
    const logged = readFileSync(logFile, "utf8");
    assert.match(logged, /run .*--cap-drop CHOWN .*--user 1000:1000/);
    assert.match(logged, /run .*ENABLE_CLAUDEAI_MCP_SERVERS=false .*claude --settings \{"disableClaudeAiConnectors":true\}/);
  } finally {
    restore();
  }
});

test("Claude host validation applies the same denial without changing the host environment", async t => {
  const dir = mkdtempSync(join(tmpdir(), "propr-cli-claude-connectors-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Restore keys in place: replacing process.env detaches it from the real
  // environment, so later tests' PATH fixtures would not reach subprocesses.
  const changedKeys = ["PATH", "PROPR_FIXTURE_LOG", "ENABLE_CLAUDEAI_MCP_SERVERS"] as const;
  const saved = Object.fromEntries(changedKeys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of changedKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const log = join(dir, "invocations");
  writeFileSync(join(dir, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo fixture; exit; fi
printf '%s\n' "$ENABLE_CLAUDEAI_MCP_SERVERS" "$@" > "$PROPR_FIXTURE_LOG"
printf 'mock response\n'
`, { mode: 0o700 });
  process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.PROPR_FIXTURE_LOG = log;
  process.env.ENABLE_CLAUDEAI_MCP_SERVERS = "true";
  const rows = await validateAgents(fakeOrchestrator(), fakeConfig(), { agents: ["claude"] });
  assert.equal(rows[0]?.host?.status, "ok");
  assert.deepEqual(readFileSync(log, "utf8").split("\n").slice(0, 3), ["false", "--settings", '{"disableClaudeAiConnectors":true}']);
  assert.equal(process.env.ENABLE_CLAUDEAI_MCP_SERVERS, "true");
});

test("Antigravity image validation leaves the prompt on stdin", async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-")), "docker.log");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "antigravity");
  mkdirSync(dirname(join(hostDir, ANTIGRAVITY_TOKEN_FILE)), { recursive: true });
  writeFileSync(join(hostDir, ANTIGRAVITY_TOKEN_FILE), "token");
  const restore = installFakeDocker(logFile);
  try {
    await validateAgents(fakeOrchestrator(), fakeConfig({ hostAntigravityDir: hostDir }), { agents: ["antigravity"] });
    const logged = readFileSync(logFile, "utf8");
    assert.match(logged, /exec agy --dangerously-skip-permissions/);
    assert.doesNotMatch(logged, /--print -/);
  } finally {
    restore();
  }
});

test("Antigravity image validation skips the container run when the file token is missing", async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-")), "docker.log");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "antigravity");
  mkdirSync(hostDir);
  const restore = installFakeDocker(logFile);
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig({ hostAntigravityDir: hostDir }), { agents: ["antigravity"] });
    assert.equal(rows[0].image.status, "fail");
    assert.match(rows[0].image.detail ?? "", /antigravity-oauth-token not found/);
    assert.doesNotMatch(readFileSync(logFile, "utf8"), /exec agy --dangerously-skip-permissions/);
  } finally {
    restore();
  }
});

test("Antigravity image validation still runs the container when the file token cannot be inspected", { skip: process.getuid?.() === 0 && "root bypasses directory permissions" }, async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-")), "docker.log");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "antigravity");
  const tokenDir = dirname(join(hostDir, ANTIGRAVITY_TOKEN_FILE));
  mkdirSync(tokenDir, { recursive: true });
  writeFileSync(join(hostDir, ANTIGRAVITY_TOKEN_FILE), "token");
  chmodSync(tokenDir, 0o000); // e.g. owned by root with mode 0700; the container starts as root
  const restore = installFakeDocker(logFile);
  try {
    const rows = await validateAgents(fakeOrchestrator(), fakeConfig({ hostAntigravityDir: hostDir }), { agents: ["antigravity"] });
    assert.doesNotMatch(rows[0].image.detail ?? "", /not found/);
    assert.match(readFileSync(logFile, "utf8"), /exec agy --dangerously-skip-permissions/);
  } finally {
    chmodSync(tokenDir, 0o755);
    restore();
  }
});

test("validateAgents drains staggered version, host, and image children before cleanup and cancellation", async () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), "propr-cli-agent-drain-"));
  const eventLog = join(fixtureDir, "events.log");
  const executable = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const isDocker = path.basename(process.argv[1]) === "docker";
const kind = isDocker
  ? (args.includes("--network=none") ? "image-version" : "image-check")
  : (args[0] === "--version" ? "host-version" : "host-check");
const delay = { "host-version": 5, "host-check": 20, "image-check": 40, "image-version": 90 }[kind];
const log = process.env.PROPR_VALIDATION_EVENT_LOG;
const record = (event, ...extra) => fs.appendFileSync(log,
  [event, kind, process.pid, process.cwd(), ...extra].join("|") + "\\n");
// Each child reports whether the validation temporary root (the host check's
// parent directory) still exists at the moment it closes.
const temporaryRootPresent = () => {
  const hostCheck = fs.readFileSync(log, "utf8").split("\\n").find(line => line.startsWith("start|host-check|"));
  return hostCheck ? fs.existsSync(path.dirname(hostCheck.split("|")[3])) : "unknown";
};
process.on("SIGTERM", () => setTimeout(() => { record("exit", "root=" + temporaryRootPresent()); process.exit(0); }, delay));
record("start");
setInterval(() => undefined, 1000);
`;
  const dockerPath = join(fixtureDir, "docker");
  const claudePath = join(fixtureDir, "claude");
  writeFileSync(dockerPath, executable, { mode: 0o700 });
  writeFileSync(claudePath, executable, { mode: 0o700 });
  chmodSync(dockerPath, 0o700);
  chmodSync(claudePath, 0o700);
  const hostDir = join(fixtureDir, "claude-creds");
  mkdirSync(hostDir);
  const previousPath = process.env.PATH;
  const previousEventLog = process.env.PROPR_VALIDATION_EVENT_LOG;
  process.env.PATH = `${fixtureDir}${delimiter}${previousPath ?? ""}`;
  process.env.PROPR_VALIDATION_EVENT_LOG = eventLog;
  const controller = new AbortController();
  const cancellation = Object.assign(new Error("staggered cancellation"), { name: "AbortError" });
  let validation: Promise<unknown> | undefined;
  let logAtSettlement: string | undefined;
  let runningAtSettlement: string[] | undefined;
  try {
    validation = validateAgents(fakeOrchestrator(), fakeConfig({ hostClaudeDir: hostDir }), {
      agents: ["claude"],
      signal: controller.signal,
    });
    // Snapshot the children at settlement instead of polling for an
    // intermediate state, so a stalled event loop on a loaded runner cannot
    // make the ordering checks below miss or misread it. A child counts as
    // closed once it is gone, whether it exited on SIGTERM or was escalated
    // to SIGKILL after the grace period.
    const snapshot = () => {
      logAtSettlement = existsSync(eventLog) ? readFileSync(eventLog, "utf8") : "";
      runningAtSettlement = logAtSettlement.split("\n").filter(line => line.startsWith("start|")).filter(line => {
        try {
          process.kill(Number(line.split("|")[2]), 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      });
    };
    void validation.then(snapshot, snapshot);
    const started = await waitForLog(eventLog, contents =>
      ["host-version", "host-check", "image-version", "image-check"]
        .every(kind => contents.includes(`start|${kind}|`))
    );
    const hostCheck = started.split("\n").find(line => line.startsWith("start|host-check|"));
    assert.ok(hostCheck);
    const temporaryRoot = dirname(hostCheck.split("|")[3]);

    controller.abort(cancellation);
    await assert.rejects(validation, error => error === cancellation);
    assert.ok(logAtSettlement !== undefined && runningAtSettlement !== undefined);
    assert.equal(logAtSettlement.split("\n").filter(line => line.startsWith("start|")).length, 4);
    assert.deepEqual(runningAtSettlement, [], `cancellation settled before every child closed:\n${logAtSettlement}`);
    const exits = logAtSettlement.split("\n").filter(line => line.startsWith("exit|"));
    assert.ok(exits.length > 0, `no child drained on SIGTERM:\n${logAtSettlement}`);
    for (const exit of exits) {
      assert.ok(exit.endsWith("|root=true"), `temporary validation resources were removed while a child was still running:\n${logAtSettlement}`);
    }
    const completed = readFileSync(eventLog, "utf8");
    assert.equal(existsSync(temporaryRoot), false);
    for (const line of completed.split("\n").filter(line => line.startsWith("start|"))) {
      const pid = Number(line.split("|")[2]);
      assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH");
    }
  } finally {
    process.env.PATH = previousPath;
    if (previousEventLog === undefined) delete process.env.PROPR_VALIDATION_EVENT_LOG;
    else process.env.PROPR_VALIDATION_EVENT_LOG = previousEventLog;
    controller.abort(cancellation);
    await validation?.catch(() => undefined);
    if (existsSync(eventLog)) {
      for (const line of readFileSync(eventLog, "utf8").split("\n").filter(line => line.startsWith("start|"))) {
        try { process.kill(Number(line.split("|")[2]), "SIGKILL"); } catch { /* already reaped */ }
      }
    }
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("planAgentLogin validates configured host paths before callers create them", () => {
  const { plan, error } = planAgentLogin(
    "claude",
    fakeConfig({ hostClaudeDir: "relative/claude" }),
    "/tmp/propr-login",
    (name, value) => (!value || value.startsWith("/") ? null : `${name} must be absolute`)
  );
  assert.equal(plan, undefined);
  assert.equal(error, "HOST_CLAUDE_DIR must be absolute");
});

test("Claude login starts unprivileged and drops CHOWN even with an older entrypoint", () => {
  const { plan, error } = planAgentLogin("claude", fakeConfig({ hostClaudeDir: "/tmp/claude" }), "/tmp/propr-login");
  assert.equal(error, undefined);
  assert.ok(plan);
  assert.equal(plan.dockerArgs[plan.dockerArgs.indexOf("--user") + 1], "1000:1000");
  assert.equal(plan.dockerArgs[plan.dockerArgs.indexOf("--cap-drop") + 1], "CHOWN");
  assert.ok(plan.dockerArgs.includes("ENABLE_CLAUDEAI_MCP_SERVERS=false"));
  assert.deepEqual(plan.dockerArgs.slice(-5), ["claude", "--settings", '{"disableClaudeAiConnectors":true}', "auth", "login"]);
});

test("planAgentLogin runs a headless Pi login for one provider on the mounted agent dir", () => {
  const cfg = fakeConfig({ hostPiDir: "/tmp/pi-agent" });
  const { plan, error } = planAgentLogin("pi", cfg, "/tmp/propr-login", undefined, { provider: "openai-codex" });
  assert.equal(error, undefined);
  assert.ok(plan);
  assert.equal(plan.hostDir, "/tmp/pi-agent");
  assert.ok(plan.dockerArgs.includes("/tmp/pi-agent:/home/node/.pi/agent:rw"));
  for (const env of ["PROPR_AGENT_TYPE=pi", "PROPR_PI_LOGIN=1", "PROPR_PI_SOURCE_DIR=/home/node/.pi/agent"]) {
    assert.ok(plan.dockerArgs.includes(env), `${env} is set`);
  }
  assert.deepEqual(plan.dockerArgs.slice(-5), ["pi", "auth", "login", "openai-codex", "--no-browser"]);

  const apiKey = planAgentLogin("pi", cfg, "/tmp/propr-login", undefined, { provider: "openrouter", apiKey: true });
  assert.deepEqual(apiKey.plan?.dockerArgs.slice(-5), ["pi", "auth", "login", "openrouter", "--api-key"]);

  const keyOnly = planAgentLogin("pi", cfg, "/tmp/propr-login", undefined, { provider: "google" });
  assert.deepEqual(keyOnly.plan?.dockerArgs.slice(-5), ["pi", "auth", "login", "google", "--api-key"], "a key-only provider defaults to --api-key");

  const defaulted = planAgentLogin("pi", cfg, "/tmp/propr-login");
  assert.deepEqual(defaulted.plan?.dockerArgs.slice(-2), ["anthropic", "--no-browser"], "defaults to the first default model's provider");

  assert.match(planAgentLogin("pi", cfg, "/tmp/propr-login", undefined, { provider: "bad provider;" }).error ?? "", /Provider must use/);
  assert.match(planAgentLogin("claude", fakeConfig({ hostClaudeDir: "/tmp/claude" }), "/tmp/propr-login", undefined, { provider: "anthropic" }).error ?? "",
    /does not take --provider/);
});

test("Pi image validation runs the non-refreshing auth check, sends no prompt and leaves the read-only source untouched", async () => {
  const logDir = mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-"));
  const logFile = join(logDir, "docker.log");
  const stdinFile = join(logDir, "stdin.log");
  writeFileSync(stdinFile, "");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "pi");
  mkdirSync(hostDir);
  const authFile = join(hostDir, "auth.json");
  const authJson = JSON.stringify({ anthropic: { type: "oauth", refresh: "r-1", access: "a-1", expires: 0 } });
  writeFileSync(authFile, authJson, { mode: 0o600 });
  const before = statSync(authFile).mtimeMs;
  const restore = installFakeDocker(logFile);
  process.env.PROPR_FAKE_DOCKER_STDIN = stdinFile;
  try {
    const cfg = fakeConfig({ hostPiDir: hostDir });
    const rows = await validateAgents(fakeOrchestrator(), cfg, { skipHost: true });
    assert.deepEqual(rows.map(row => row.type), ["pi"], "a configured HOST_PI_DIR selects pi by default");
    assert.equal(rows[0].image.status, "ok");
    assert.equal(rows[0].image.detail, "anthropic credentials ready");
    const runs = readFileSync(logFile, "utf8").split("\n").filter(line => line.startsWith("run "));
    assert.equal(runs.length, 2, "one version run and one auth check run");
    assert.match(runs[0], / pi --version$/);
    const check = runs[1];
    assert.ok(check.includes(`${hostDir}:/home/node/.pi/agent:ro`), "the source stays read-only");
    assert.match(check, /PROPR_AGENT_TYPE=pi .* pi auth check --provider anthropic --json --no-refresh$/);
    assert.doesNotMatch(runs.join("\n"), / -p( |$)|--print|--prompt-file|--no-session/, "no prompt is run");
    assert.equal(readFileSync(stdinFile, "utf8"), "", "no prompt reaches stdin");
    assert.equal(readFileSync(authFile, "utf8"), authJson, "auth.json is unchanged");
    assert.equal(statSync(authFile).mtimeMs, before);
    assert.deepEqual(readdirSync(hostDir), ["auth.json"], "nothing is written to the source dir");
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_STDIN;
    restore();
  }
});

test("Pi validation checks the provider of the configured agent's default model, or an explicit one", async () => {
  const logDir = mkdtempSync(join(tmpdir(), "propr-cli-agent-docker-log-"));
  const logFile = join(logDir, "docker.log");
  const hostLog = join(logDir, "pi.log");
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "pi");
  mkdirSync(hostDir);
  // A host pi that records its arguments and reports ready without naming the provider.
  const piBin = mkdtempSync(join(tmpdir(), "propr-cli-agent-pi-"));
  writeFileSync(join(piBin, "pi"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${hostLog}"\necho '{"status":"ready"}'\n`, { mode: 0o755 });
  const restore = installFakeDocker(logFile);
  const previousPath = process.env.PATH;
  process.env.PATH = `${piBin}${delimiter}${process.env.PATH}`;
  process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "ready" });
  try {
    const cfg = fakeConfig({ hostPiDir: hostDir });
    const checks = () => {
      const image = readFileSync(logFile, "utf8").split("\n").filter(line => line.includes(" auth check "));
      const host = readFileSync(hostLog, "utf8").trim().split("\n");
      writeFileSync(logFile, "");
      writeFileSync(hostLog, "");
      return { image: image.map(line => line.slice(line.indexOf(" pi auth check "))), host };
    };

    // An OpenRouter-only agent: both checks cover OpenRouter, not the catalog's Anthropic.
    const openRouterAgent = { defaultModel: "pi-openrouter/qwen/qwen3-coder", supportedModels: ["pi-openrouter/qwen/qwen3-coder"], configPath: hostDir };
    const [configured] = await validateAgents(fakeOrchestrator(), cfg, { loadPiAgents: async () => [openRouterAgent] });
    assert.equal(configured.image.detail, "openrouter credentials ready");
    assert.equal(configured.host?.detail, "openrouter credentials ready");
    assert.deepEqual(checks(), {
      image: [" pi auth check --provider openrouter --json --no-refresh"],
      host: ["--version", "auth check --provider openrouter --json --no-refresh"],
    });

    // --provider for a standalone host-directory check wins over the configured agent.
    await validateAgents(fakeOrchestrator(), cfg, { piProvider: "openai-codex", loadPiAgents: async () => [openRouterAgent] });
    assert.deepEqual(checks(), {
      image: [" pi auth check --provider openai-codex --json --no-refresh"],
      host: ["--version", "auth check --provider openai-codex --json --no-refresh"],
    });

    // No configured agent (or no stack to ask): the default login provider.
    await validateAgents(fakeOrchestrator(), cfg, { loadPiAgents: async () => { throw new Error("stack not running"); } });
    assert.deepEqual(checks().image, [` pi auth check --provider ${DEFAULT_PI_LOGIN_PROVIDER} --json --no-refresh`]);

    // A not-ready result names the checked provider in the login hint.
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "not_ready", reason: "credentials_not_configured" });
    const [notReady] = await validateAgents(fakeOrchestrator(), cfg, { skipHost: true, loadPiAgents: async () => [openRouterAgent] });
    assert.equal(notReady.image.detail, "openrouter credentials not_ready (credentials_not_configured)");
    assert.match(notReady.image.fix ?? "", /propr agent login pi --provider openrouter/);

    await assert.rejects(validateAgents(fakeOrchestrator(), cfg, { piProvider: "bad provider;" }), /invalid Pi provider/);
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_AUTH_CHECK;
    process.env.PATH = previousPath;
    restore();
  }
});

test("Pi host and image checks open the same store: HOST_PI_DIR, or the configured agent's own", async () => {
  const root = mkdtempSync(join(tmpdir(), "propr-cli-agent-pi-stores-"));
  const logFile = join(root, "docker.log");
  const hostLog = join(root, "pi.log");
  // Two distinct stores: HOST_PI_DIR holds a login, the managed agent's store holds none.
  const hostStore = join(root, "host-pi");
  mkdirSync(hostStore);
  writeFileSync(join(hostStore, "auth.json"), "{}");
  const managedRoot = join(root, "agent-credentials");
  const managedPath = getManagedAgentConfigPath("agent-1", "pi");
  const managedStore = resolvePiAgentStore(managedPath, { managedCredentialsDir: managedRoot });
  assert.equal(managedStore, join(managedRoot, "agent-1", ".pi", "agent"));
  mkdirSync(managedStore, { recursive: true });
  // A host pi that reports ready only for a store holding a login, and records which it opened.
  const piBin = mkdtempSync(join(tmpdir(), "propr-cli-agent-pi-"));
  writeFileSync(join(piBin, "pi"), `#!/bin/sh
[ "$1" = "--version" ] && { echo 1.6.1; exit 0; }
printf '%s\\n' "\${PI_CODING_AGENT_DIR:-unset}" >> "${hostLog}"
if [ -f "\${PI_CODING_AGENT_DIR:-/nonexistent}/auth.json" ]; then echo '{"status":"ready"}'; else echo '{"status":"not_ready","reason":"credentials_not_configured"}'; fi
`, { mode: 0o755 });
  const restore = installFakeDocker(logFile);
  const previousPath = process.env.PATH;
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PATH = `${piBin}${delimiter}${process.env.PATH}`;
  // The invoking shell's own Pi dir must not decide what the host check opens.
  process.env.PI_CODING_AGENT_DIR = managedStore;
  process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "ready" });
  try {
    const cfg = fakeConfig({ hostPiDir: hostStore, managedCredentialsDir: managedRoot });
    const opened = () => {
      const image = readFileSync(logFile, "utf8").split("\n").filter(line => line.includes(" auth check "));
      const host = readFileSync(hostLog, "utf8").trim().split("\n");
      writeFileSync(logFile, "");
      writeFileSync(hostLog, "");
      return { image: image.map(line => line.match(/-v (\S+):\/home\/node\/\.pi\/agent:ro/)?.[1]), host };
    };

    // A standalone host-directory check: both open HOST_PI_DIR.
    const [standalone] = await validateAgents(fakeOrchestrator(), cfg, { loadPiAgents: async () => [] });
    assert.equal(standalone.host?.status, "ok");
    assert.deepEqual(opened(), { image: [hostStore], host: [hostStore] });

    // A configured managed-login agent: both open its own store, not HOST_PI_DIR's login.
    const agent = { defaultModel: "pi-anthropic/claude-opus-5-5", supportedModels: [], configPath: managedPath };
    const [configured] = await validateAgents(fakeOrchestrator(), cfg, { loadPiAgents: async () => [agent] });
    assert.equal(configured.host?.status, "fail");
    assert.match(configured.host?.fix ?? "", new RegExp(`PI_CODING_AGENT_DIR=${managedStore.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} pi auth check`));
    assert.deepEqual(opened(), { image: [managedStore], host: [managedStore] });
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_AUTH_CHECK;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    process.env.PATH = previousPath;
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi validation picks the configured agent that uses HOST_PI_DIR", () => {
  const anthropic = { defaultModel: "pi-anthropic/claude-opus-5-5", supportedModels: [], configPath: "/creds/a" };
  const openrouter = { defaultModel: "pi-openrouter/qwen/qwen3-coder", supportedModels: [], configPath: "/creds/b" };
  assert.equal(resolvePiValidationProvider(undefined, [anthropic, openrouter], "/creds/b"), "openrouter");
  assert.equal(resolvePiValidationProvider(undefined, [anthropic, openrouter], "/creds/other"), "anthropic");
  // Without a default model, the agent's first Pi model names the provider.
  assert.equal(resolvePiValidationProvider(undefined, [{ supportedModels: ["pi-xai/grok-5"] }]), "xai");
  assert.equal(resolvePiValidationProvider(undefined, []), DEFAULT_PI_LOGIN_PROVIDER);
  assert.equal(resolvePiValidationProvider(" OpenRouter ", [anthropic]), "openrouter");
});

test("Pi image validation fails on a not_ready or result-less auth check", async () => {
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "pi");
  mkdirSync(hostDir);
  const restore = installFakeDocker();
  try {
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" });
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "1";
    const [notReady] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.equal(notReady.image.status, "fail");
    assert.equal(notReady.image.detail, "anthropic credentials not_ready (credentials_not_configured)");
    assert.match(notReady.image.fix ?? "", /propr agent login pi/);

    // An exit 0 without the JSON result line (e.g. an entrypoint problem) is not ready.
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = "something else";
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "0";
    const [noResult] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.equal(noResult.image.status, "fail");
    assert.equal(noResult.image.detail, "pi auth check printed no result");
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_AUTH_CHECK;
    delete process.env.PROPR_FAKE_DOCKER_AUTH_EXIT;
    restore();
  }
});

test("Pi image validation reports a store the entrypoint refused as invalid, and a missing one as not_ready", async () => {
  const hostDir = join(mkdtempSync(join(tmpdir(), "propr-cli-agent-creds-")), "pi");
  mkdirSync(hostDir);
  const restore = installFakeDocker();
  try {
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" });
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "1";
    // The helper's warning and marker for a malformed auth.json (scripts/pi-credentials.py).
    process.env.PROPR_FAKE_DOCKER_AUTH_STDERR = "Warning: not importing Pi auth.json: it is not a JSON object, ...\nPROPR_PI_AUTH_STORE_REFUSED=invalid";
    const [refused] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.equal(refused.image.status, "fail");
    assert.match(refused.image.detail, /^anthropic credentials invalid \(auth_store_invalid\): Pi's credential store was not used: its auth\.json is not a valid JSON object/);
    assert.doesNotMatch(refused.image.detail, /not_ready|credentials_not_configured/);

    process.env.PROPR_FAKE_DOCKER_AUTH_STDERR = "PROPR_PI_AUTH_STORE_REFUSED=oversized";
    const [oversized] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.match(oversized.image.detail, /invalid \(auth_store_oversized\): .*larger than 1 MiB/);

    // A refused store does not hide a provider that is ready through its API key.
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "ready", provider: "anthropic", authType: "api_key" });
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "0";
    const [keyed] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.equal(keyed.image.status, "ok");

    // No store at all: no marker, Pi's not_ready.
    delete process.env.PROPR_FAKE_DOCKER_AUTH_STDERR;
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "not_ready", provider: "anthropic", reason: "credentials_not_configured" });
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "1";
    const [missing] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), { skipHost: true });
    assert.equal(missing.image.detail, "anthropic credentials not_ready (credentials_not_configured)");
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_AUTH_CHECK;
    delete process.env.PROPR_FAKE_DOCKER_AUTH_EXIT;
    delete process.env.PROPR_FAKE_DOCKER_AUTH_STDERR;
    restore();
  }
});

test("a configured Pi agent's image check runs through the stack's health check, with the credentials its tasks use", async () => {
  const root = mkdtempSync(join(tmpdir(), "propr-cli-agent-pi-configured-"));
  const logFile = join(root, "docker.log");
  // Supported setup: an OpenRouter agent whose key lives in its Settings env
  // vars, with an initially empty managed credential dir.
  const managedRoot = join(root, "agent-credentials");
  const managedPath = getManagedAgentConfigPath("agent-or", "pi");
  mkdirSync(resolvePiAgentStore(managedPath, { managedCredentialsDir: managedRoot }), { recursive: true });
  const agent = { id: "agent-or", defaultModel: "pi-openrouter/qwen/qwen3-coder", supportedModels: ["pi-openrouter/qwen/qwen3-coder"], configPath: managedPath };
  const restore = installFakeDocker(logFile);
  // The image check alone cannot see the key: the store is empty.
  process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "not_ready", provider: "openrouter", reason: "credentials_not_configured" });
  process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "1";
  try {
    const cfg = fakeConfig({ managedCredentialsDir: managedRoot });
    const checked: string[] = [];
    const ready = async (agentId: string) => {
      checked.push(agentId);
      return { agentId, status: "ready" as const, model: agent.defaultModel, credentials: { status: "ready" as const, provider: "openrouter" } };
    };
    const [configured] = await validateAgents(fakeOrchestrator(), cfg, { agents: ["pi"], skipHost: true, loadPiAgents: async () => [agent], checkPiAgentHealth: ready });
    assert.deepEqual(checked, ["agent-or"], "the stack checks the configured agent");
    assert.equal(configured.image.status, "ok");
    assert.equal(configured.image.detail, "openrouter credentials ready");
    assert.doesNotMatch(readFileSync(logFile, "utf8"), / auth check /, "no local image check with a credential set the tasks do not use");

    // A failed stack check is reported with its credential status and the fix.
    const failing = async (agentId: string) => ({
      agentId, status: "error" as const, errorCode: "auth_required",
      error: "Pi has no credentials for openrouter.", credentials: { status: "not_ready" as const, provider: "openrouter", reason: "credentials_not_configured" },
    });
    const [notReady] = await validateAgents(fakeOrchestrator(), cfg, { agents: ["pi"], skipHost: true, loadPiAgents: async () => [agent], checkPiAgentHealth: failing });
    assert.equal(notReady.image.status, "fail");
    assert.equal(notReady.image.detail, "openrouter credentials not_ready (credentials_not_configured): Pi has no credentials for openrouter.");
    // The agent's store is its managed dir, which `propr agent login pi`
    // (writing HOST_PI_DIR) would not repair: the fix is its Settings login.
    assert.match(notReady.image.fix ?? "", /Sign in to openrouter again with the agent's own login in Settings → Agents \(agent agent-or\).*API key in the agent's environment variables/);
    assert.doesNotMatch(notReady.image.fix ?? "", /propr agent login/);

    // An agent that uses the host Pi dir itself is repaired by the CLI login.
    const hostAgentDir = join(root, "host-agent-pi");
    mkdirSync(hostAgentDir);
    const hostAgent = { ...agent, id: "agent-host", configPath: hostAgentDir };
    const [hostNotReady] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostAgentDir, managedCredentialsDir: managedRoot }), {
      agents: ["pi"], skipHost: true, loadPiAgents: async () => [hostAgent], checkPiAgentHealth: failing,
    });
    assert.match(hostNotReady.image.fix ?? "", /propr agent login pi --provider openrouter.*API key in the agent's environment variables/);

    // Without the stack's health check, the local image check of the managed store gives the same Settings fix.
    const [localManaged] = await validateAgents(fakeOrchestrator(), cfg, { agents: ["pi"], skipHost: true, loadPiAgents: async () => [agent] });
    assert.equal(localManaged.image.status, "fail");
    assert.match(localManaged.image.fix ?? "", /Settings → Agents \(agent agent-or\)/);
    assert.doesNotMatch(localManaged.image.fix ?? "", /propr agent login/);

    // --provider is a standalone host-directory check: it still mounts the dir locally.
    writeFileSync(logFile, "");
    const hostDir = join(root, "host-pi");
    mkdirSync(hostDir);
    process.env.PROPR_FAKE_DOCKER_AUTH_CHECK = JSON.stringify({ status: "ready", provider: "openrouter" });
    process.env.PROPR_FAKE_DOCKER_AUTH_EXIT = "0";
    checked.length = 0;
    const [standalone] = await validateAgents(fakeOrchestrator(), fakeConfig({ hostPiDir: hostDir }), {
      agents: ["pi"], skipHost: true, piProvider: "openrouter", loadPiAgents: async () => [agent], checkPiAgentHealth: ready,
    });
    assert.deepEqual(checked, []);
    assert.equal(standalone.image.status, "ok");
    assert.match(readFileSync(logFile, "utf8"), new RegExp(`${hostDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:/home/node/\\.pi/agent:ro .* pi auth check --provider openrouter`));
  } finally {
    delete process.env.PROPR_FAKE_DOCKER_AUTH_CHECK;
    delete process.env.PROPR_FAKE_DOCKER_AUTH_EXIT;
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

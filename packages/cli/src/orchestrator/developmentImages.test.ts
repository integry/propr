import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createDefaultActions } from "../commands/setup/hostActions.js";
import { runSequentialSetup } from "../commands/setup/sequential.js";
import { createSetupCommand } from "../commands/setupCommand.js";
import { ConfigManager } from "../config/ConfigManager.js";
import { runStart } from "../tui/render.js";
import {
  assertSetupChannelSupported, configureOrchestratorAssetPath, configureOrchestratorManifestPath, getHostConfig, loadLauncherManifest,
} from "./index.js";
import { fetchDevelopmentImages, prepareChannelStart, readDevelopmentImages } from "./developmentImages.js";

const revision = "a".repeat(40);
const digest = (hex: string) => "sha256:" + hex.repeat(64);
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

// Model Docker CLI output, not the implementation. All helpers run against a
// temporary root and the executable below; no daemon, provider or registry.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "propr-channel-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of ["data", "repos", "logs", "home"]) mkdirSync(join(root, dir));
  const env = "AGENT_DOCKER_IMAGE=propr/agent:latest\nDOCS_ENABLED=true\n";
  writeFileSync(join(root, ".env"), env);
  writeFileSync(join(root, "data", "keep"), "original");
  const docker = join(root, "docker");
  writeFileSync(docker, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const root = __dirname;
const stateFile = path.join(root, "state");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : [];
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const defect = process.env.TEST_DEFECT;
const revision = "${revision}";
const sha = (key) => "sha256:" + ({app:"a",agent:"b",ui:"c",docs:"d"}[key] || "0").repeat(64);
fs.appendFileSync(path.join(root, "calls"), JSON.stringify(args) + "\\n");
const output = s => process.stdout.write(s + "\\n");
if (args[0] === "info") output("linux/x86_64");
else if (args[0] === "manifest") {
  // A platform child is not the cached manifest-list digest. No buildx fallback.
  output(JSON.stringify([{Ref:"docker.io/propr/app@" + sha("child"), Descriptor:{
    digest:sha("child"), platform:{os:"linux", architecture:"amd64"},
  }}]));
} else if (args[0] === "buildx") process.exit(1);
else if (args[0] === "ps") {
  if (args.includes("{{.ID}}")) state.forEach(s => output(s.id));
  else if (args.includes("{{.Names}}")) {
    const name = args.find(arg => arg.startsWith("name="));
    state.filter(s => name === "name=^propr-" + s.service + "$").forEach(s => output("propr-" + s.service));
  } else state.forEach(s => output("propr-" + s.service + "\\trunning\\tUp\\t"));
} else if (args[0] === "pull") {
  const key = args.at(-1).split("/").at(-1).split(":")[0];
  if (args.at(-1).includes("@")) process.exit(1); // registry unavailable after preflight
  if (defect === "missing" && key === "agent") process.exit(1);
  output("Digest: " + sha(defect === "pointer" && args.at(-1) === "propr/app:dev" ? "ui" : key));
} else if (args[0] === "image") {
  const key = args.at(-1).split("/").at(-1).split(":")[0];
  const format = args[3];
  const expected = defect === "pointer" && args.at(-1).startsWith("propr/app:dev@") ? sha("ui") : sha(key);
  if (format?.includes(".Config.Labels")) output(JSON.stringify(["linux", "amd64", {
    "org.opencontainers.image.revision": defect === "mixed" && key === "ui" ? "e".repeat(40) : revision,
    "org.opencontainers.image.source": "https://github.com/integry/propr",
    "dev.propr.channel": "dev", "dev.propr.agent-bundle": "true",
  }, ["other/repo@" + sha("ui"), "propr/" + key + "@" + expected]]));
  else if (format?.includes(".RepoDigests")) output(JSON.stringify(["propr/" + key + "@" + expected]));
  else output(expected);
} else if (args[0] === "run") {
  const service = args[args.indexOf("--name") + 1].slice(6);
  if (service === "migrate") {
    if (defect === "migration") process.exit(1);
  } else {
    state.push({service, id: (state.length + 1).toString(16).repeat(64)});
    save();
  }
} else if (args[0] === "inspect") {
  const s = state.find(s => s.id === args.at(-1));
  if (!s) process.exit(1);
  const mounts = s.service === "redis" ? [{ Type:"volume", Name:"propr-redis-data", Destination:"/data" }]
    : ["ui","docs"].includes(s.service) ? []
    : ["repos","data","logs",".env"].map(name => ({
        Type:"bind", Source:path.join(defect === "foreign" ? "/foreign" : root, name), Destination:"/usr/src/app/" + name,
      }));
  output([s.id, "/propr-" + s.service, {"propr.stack":"propr","propr.service":s.service}, mounts].map(JSON.stringify).join("\\t"));
} else if (args[0] === "rm") {
  const index = state.findIndex(s => s.id === args.at(-1));
  if (index < 0) process.exit(1);
  state.splice(index, 1); save();
} else if (!["network","stop","tag"].includes(args[0])) process.exit(1);
`);
  chmodSync(docker, 0o700);
  const path = root + ":" + process.env.PATH;
  const calls = (): string[][] => readFileSync(join(root, "calls"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  function start(args: string[], defect = "", ok = true) {
    writeFileSync(join(root, "calls"), "");
    const result = spawnSync(process.execPath, ["--import", "tsx", entry, "start", "--root", root, "--no-tui", "--restart", ...args], {
      encoding: "utf8", timeout: 60_000, env: {
        PATH: path, HOME: join(root, "home"), NODE_ENV: "test", TEST_DEFECT: defect,
      },
    });
    assert.equal(result.status, ok ? 0 : 1, result.stdout + "\n" + result.stderr);
    assert.equal(readFileSync(join(root, ".env"), "utf8"), env);
    assert.equal(readFileSync(join(root, "data", "keep"), "utf8"), "original");
    return { calls: calls(), output: result.stdout + result.stderr };
  }
  return { root, path, start, calls, pins: join(root, ".propr-dev-images.json") };
}

test("actual CLI switches stable → dev, restarts by digest, guards rollback and returns to stable", { skip: process.platform === "win32" }, async t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "state"), JSON.stringify([{ service: "api", id: "1".repeat(64) }]));
  for (const defect of ["missing", "pointer", "mixed", "foreign"]) {
    const { calls } = f.start(["--channel", "dev"], defect, false);
    assert.equal(calls.some(args => ["run", "stop", "rm", "tag"].includes(args[0])), false, defect);
    assert.equal(existsSync(f.pins), false);
  }
  const { calls } = f.start(["--channel", "dev"]);
  assert.equal(calls.filter(a => a[0] === "pull" && a[1] === "propr/app:dev").length, 1);
  assert.ok(calls.findIndex(a => a[0] === "stop") > calls.findIndex(a => a[0] === "pull" && a[1].startsWith("propr/docs:dev-")));
  assert.equal(calls.some(a => ["manifest", "buildx"].includes(a[0]) || (a[0] === "pull" && a.at(-1)?.includes("@"))), false);
  const pin = `propr/agent:dev-${revision}@${digest("b")}`;
  for (const service of ["worker", "daemon", "indexing-worker", "api"]) {
    const run = calls.find(a => a[0] === "run" && a.includes("propr-" + service));
    assert.ok(run?.includes(`PROPR_MANAGED_AGENT_IMAGE=${pin}`), service);
    assert.ok(run?.includes(`AGENT_DOCKER_IMAGE=${pin}`));
    assert.ok(run?.includes(`propr/app:dev-${revision}@${digest("a")}`));
  }
  for (const [service, hex] of [["ui", "c"], ["docs", "d"]]) {
    assert.ok(calls.some(a => a[0] === "run" && a.includes(`propr/${service}:dev-${revision}@${digest(hex)}`)));
  }
  assert.equal(calls.some(a => a[0] === "tag"), false);
  assert.equal(statSync(f.pins).mode & 0o777, 0o600);
  const saved = readFileSync(f.pins, "utf8");
  const restart = f.start([]).calls;
  assert.equal(restart.some(a => a.includes("propr/app:dev") || a[0] === "tag"), false);
  assert.ok(restart.some(a => a.includes(`PROPR_MANAGED_AGENT_IMAGE=${pin}`)));
  const offline = f.start(["--no-pull"]).calls;
  assert.equal(offline.some(a => ["pull", "manifest", "buildx"].includes(a[0])), false);
  assert.match(f.start(["--channel", "stable"], "", false).output, /confirm-backup/);
  const stable = ["--channel", "stable", "--confirm-backup"];
  assert.match(f.start(stable, "migration", false).output, /migration phase failed/);
  assert.equal(readFileSync(f.pins, "utf8"), saved);
  const restored = f.start(stable).calls;
  assert.ok(restored.some(a => a[0] === "run" && a.some(arg => /^propr\/app:\d+\./.test(arg))));
  assert.equal(restored.some(a => a.some(arg => arg.startsWith("PROPR_MANAGED_AGENT_IMAGE="))), false);
  assert.ok(restored.some(a => a[0] === "manifest" && a.at(-1)?.startsWith("propr/app:")));
  assert.equal(existsSync(f.pins), false);
});

test("setup selects all images at the chosen root even with no agents, preserving operator choices", { skip: process.platform === "win32" }, async t => {
  const f = fixture(t);
  const previous = process.env.PATH;
  process.env.PATH = f.path;
  t.after(() => { process.env.PATH = previous; });
  writeFileSync(join(f.root, ".env"), "AGENT_DOCKER_IMAGE=custom/image:v7\n");
  // Keep the command → sequential wizard → engine → pullImages path real.
  // Choose no agents and stub only the surrounding setup environment.
  const answers = ["", "n", "none", "", "", "", "", "n", "n"];
  const lines: string[] = [];
  let startedRevision: string | undefined;
  const command = createSetupCommand({
    offerAgentSkill: async () => [],
    createConfig: async () => new ConfigManager(join(f.root, "home")),
    runSequential: options => runSequentialSetup({
      ...options,
      io: {
        ask: async () => { assert.ok(answers.length, "unexpected prompt"); return answers.shift()!; },
        print: line => lines.push(line ?? ""),
        close() {},
      },
      actions: {
        runChecks: async () => ({ rootDir: f.root, results: [], anyFail: false }),
        persistStackRoot: async () => undefined,
        inspectDatastoreAdministrators: async () => ({ status: "has-admin" }),
        detectGithubAuthMode: () => ({ mode: "app", warnings: [] }),
        readEnvVars: () => ({ GITHUB_USER_WHITELIST: "alice" }),
        applyEnvSelection: () => ({ written: [], skipped: [] }),
        hasGithubToken: () => true,
        isStackRunning: async () => false,
        startStack: async ({ rootDir }) => { startedRevision = (await getHostConfig({ root: rootDir })).cfg.managedAgent?.sourceRevision; },
        checkBackendHealth: async () => ({ healthy: true, detail: "API healthy" }),
        configureVisualPreviewCredential: async () => ({ status: "already-configured" }),
        openUrl: async () => assert.fail("unexpected browser launch"),
      },
    }),
    exit: code => assert.equal(code, 0, lines.join("\n")),
  });
  await command.parseAsync(["node", "propr", "--no-tui", "--channel", "dev", "--root", f.root]);
  assert.equal(startedRevision, revision);
  const { cfg } = await getHostConfig({ root: f.root });
  assert.equal(cfg.managedAgent?.sourceRevision, revision);
  assert.equal(cfg.agentDockerImageOverride, undefined);
  assert.equal((await getHostConfig({ root: join(f.root, "home") })).cfg.managedAgent, undefined);
  const { orch } = await getHostConfig({ root: f.root });
  const before = f.calls().length;
  orch.pullImages(cfg, { env: {} });
  for (const key of ["app", "agent", "ui", "docs"]) {
    assert.equal((await orch.inspectImageFreshnessAsync(cfg.images[key])).status, "current");
  }
  assert.equal(f.calls().slice(before).some(a => ["pull", "manifest", "buildx"].includes(a[0])), false);
  // A different local digest or a mutable tag must not take the pin shortcut.
  assert.equal(orch.inspectImageFreshness(`propr/app:dev-${revision}@${digest("f")}`).status, "stale");
  assert.equal((await orch.inspectImageFreshnessAsync("propr/app:dev")).status, "stale");
  assert.ok(f.calls().some(a => a[0] === "buildx"));
  orch.tagAgentLatest("agent", cfg.images.agent);
  assert.equal(f.calls().some(a => a[0] === "tag"), false);
  writeFileSync(f.pins, "{}");
  assert.throws(() => readDevelopmentImages(f.root), /Invalid development/);
});

function configuredFixture(t: TestContext) {
  const f = fixture(t);
  const manifest = loadLauncherManifest();
  const path = join(f.root, "custom.json");
  // Even an ordinary release manifest without desktopRuntime is authoritative
  // when supplied by the embedding host.
  writeFileSync(path, JSON.stringify({ ...manifest, images: { ...manifest.images, app: "custom/app:v1" } }));
  writeFileSync(join(f.root, "calls"), "");
  const previous = process.env.PATH;
  process.env.PATH = f.path;
  configureOrchestratorManifestPath(path);
  t.after(() => {
    configureOrchestratorManifestPath(undefined);
    process.env.PATH = previous;
  });
  return f;
}

test("a configured manifest refuses both start channels without touching Docker or pins", async t => {
  const f = configuredFixture(t);
  const { cfg, orch } = await getHostConfig({ root: f.root });
  assert.equal(cfg.manifest.desktopRuntime, undefined);
  assert.equal(cfg.images.app, "custom/app:v1");
  await assert.rejects(prepareChannelStart(orch, cfg, f.root, { channel: "dev", restart: true }), /CLI-managed/);
  assert.equal(existsSync(f.pins), false);
  // A pin belonging to a separate CLI installation must not be read or deleted.
  writeFileSync(f.pins, "not a valid pin", { mode: 0o600 });
  const manager = new ConfigManager(join(f.root, "home"));
  for (const channel of ["dev", "stable"] as const) {
    await assert.rejects(runStart(manager, { root: f.root, channel, restart: true, confirmBackup: true }), /CLI-managed/);
  }
  assert.equal((await getHostConfig({ root: f.root })).cfg.images.app, "custom/app:v1");
  assert.equal(readFileSync(f.pins, "utf8"), "not a valid pin");
  assert.deepEqual(f.calls(), []);
});

test("setup cannot install a dev pin for an injected manifest that ignores it", async t => {
  const f = configuredFixture(t);
  const actions = createDefaultActions(undefined, { channel: "dev" });
  await assert.rejects(actions.pullImages({ rootDir: f.root, agentTypes: [] }), /CLI-managed/);
  await assert.rejects(actions.startStack({ rootDir: f.root }), /CLI-managed/);
  await assert.rejects(actions.replaceRunningStack!({ rootDir: f.root }), /CLI-managed/);
  assert.equal(existsSync(f.pins), false);
  assert.deepEqual(f.calls(), []);
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));
  let enteredSetup = false;
  const command = createSetupCommand({
    offerAgentSkill: async () => { enteredSetup = true; return []; },
    createConfig: async () => new ConfigManager(join(f.root, "home")),
    exit: code => assert.equal(code, 1),
  });
  await command.parseAsync(["node", "propr", "--no-tui", "--channel", "dev", "--root", f.root]);
  assert.match(errors.join("\n"), /CLI-managed/);
  assert.equal(enteredSetup, false);
});

test("setup preflight sees desktopRuntime even without a configured manifest path", t => {
  const f = fixture(t);
  const manifest = loadLauncherManifest();
  const asset = join(f.root, "orchestrator.mjs");
  writeFileSync(asset, "");
  writeFileSync(join(f.root, "manifest.json"), JSON.stringify({ ...manifest, desktopRuntime: { distribution: "local" } }));
  configureOrchestratorAssetPath(asset);
  t.after(() => configureOrchestratorAssetPath(undefined));
  assert.deepEqual(loadLauncherManifest(), manifest, "Fly still sees just the release version and images");
  assert.throws(assertSetupChannelSupported, /CLI-managed/);
});

test("unsupported engines fail before any pull", async () => {
  const seen: string[] = [];
  await assert.rejects(fetchDevelopmentImages({
    dockerAsync: async args => {
      seen.push(args[0]);
      return { status: 0, stdout: "linux/arm64", stderr: "" };
    },
  }), /linux\/amd64/);
  assert.deepEqual(seen, ["info"]);
});


test("ambiguous channel digests fail closed even when the Docker command succeeded", async () => {
  await assert.rejects(fetchDevelopmentImages({
    dockerAsync: async args => args[0] === "info"
      ? { status: 0, stdout: "linux/amd64", stderr: "" }
      : { status: 0, stdout: "Digest: " + digest("b"), stderr: "Digest: " + digest("a") },
  }), /Could not pull and verify/);
});

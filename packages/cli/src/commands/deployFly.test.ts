/**
 * `propr deploy fly` option handling. Run with:
 * `npx tsx --test src/commands/deployFly.test.ts` (from packages/cli).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectFlySecrets,
  createDeployCommand,
  describeFlyRootfs,
  parseIdleShutdownAfter,
  prepareFlyDeploy,
  resolveFlyDeployPlan,
  runDeployFly,
  type DeployFlyOptions,
} from "./deployFly.js";
import {
  buildAppEnv,
  buildMachineConfig,
  FLY_GH_PRIVATE_KEY_SECRET,
  FLY_HOSTED_RELAY_URL_SECRET,
  FLY_MACHINE_STOP_TOKEN_SECRET,
  renderFlyMachineConfigJson,
  renderFlyToml,
  type JsonObject,
} from "./deploy/flyMachineConfig.js";

const IMAGES = { app: "propr/app:0.9.3", redis: "redis:7-alpine", cloudflared: "cloudflare/cloudflared:2024.12.2" };

test("dry run uses existing Fly secret names for device sign-in and app container mappings", async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), "propr-fly-dry-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "PROPR_ADMIN_USERS=octocat\nPROPR_GH_DEVICE_CLIENT_ID=device-client\nSYSTEM_TASK_SECRET=\n");
  const options = { app: "my-propr", backend: "api", token: "test-token", envFile, out: join(dir, "out"), spritesToken: "", dryRun: true };
  const names = ["PROPR_GH_RELAY_TOKEN", "PROPR_GH_RELAY_URL", "PROPR_SPRITES_TOKEN", "SESSION_SECRET", "SYSTEM_TASK_SECRET"];
  const requests: string[] = [];
  let authorized = true;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method} ${path}`);
    if (!authorized) return new Response(null, { status: 401 });
    return path.endsWith("/secrets") ? Response.json({ secrets: names.map((name) => ({ name })) }) : Response.json({});
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });

  await runDeployFly(options);

  assert.deepEqual(requests, ["GET /v1/apps/my-propr", "GET /v1/apps/my-propr/secrets"]);
  const output = lines.join("\n");
  assert.match(output, /GitHub event intake: routing_websocket \(relay token\)/);
  assert.match(output, /Secrets that would be set: GITHUB_EVENT_INTAKE_MODE, PROPR_ADMIN_USERS, PROPR_DEMO_MODE, PROPR_FLY_MACHINE_STOP_TOKEN, PROPR_GH_DEVICE_CLIENT_ID$/m);
  assert.doesNotMatch(output, /enrolls a GitHub relay token|For Sprites agent runs|could not be checked/);
  const machine = JSON.parse(readFileSync(join(options.out, "propr-machine.json"), "utf8"));
  const app = machine.containers.find((container: JsonObject) => container.name === "app");
  assert.deepEqual(app.secrets.map(({ name }: { name: string }) => name).sort(), [
    ...names, "GITHUB_EVENT_INTAKE_MODE", "PROPR_ADMIN_USERS", "PROPR_DEMO_MODE", FLY_MACHINE_STOP_TOKEN_SECRET, "PROPR_GH_DEVICE_CLIENT_ID",
  ].sort());
  const redis = machine.containers.find((container: JsonObject) => container.name === "redis");
  assert.equal(redis.secrets, undefined);

  authorized = false;
  lines.length = 0;
  await assert.rejects(runDeployFly({ ...options, relay: false }), /would serve a UI nobody can sign in to/);
  assert.match(lines.join("\n"), /existing Fly secret names could not be checked/);
});

test("dry run maps a retained hosted relay URL without a local device client ID", async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), "propr-fly-hosted-dry-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "PROPR_ADMIN_USERS=octocat\n");
  const options = { app: "my-propr", backend: "api", token: "test-token", envFile, out: dir, dryRun: true };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return new URL(url).pathname.endsWith("/secrets")
      ? Response.json({ secrets: ["PROPR_GH_RELAY_TOKEN", FLY_HOSTED_RELAY_URL_SECRET, "SPRITES_TOKEN"].map((name) => ({ name })) })
      : Response.json({});
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });

  await runDeployFly(options);

  assert.match(lines.join("\n"), /Sign-in: +GitHub device sign-in/);
  const machine = JSON.parse(readFileSync(join(dir, "propr-machine.json"), "utf8"));
  const app = machine.containers.find((container: JsonObject) => container.name === "app");
  assert.deepEqual(
    app.secrets.find(({ env_var }: { env_var: string }) => env_var === "PROPR_GH_RELAY_URL"),
    { name: FLY_HOSTED_RELAY_URL_SECRET, env_var: "PROPR_GH_RELAY_URL" },
  );
  assert.deepEqual(
    app.secrets.find(({ env_var }: { env_var: string }) => env_var === "SPRITES_TOKEN"),
    { name: "SPRITES_TOKEN", env_var: "SPRITES_TOKEN" },
  );
});

test("dry run refuses device sign-in when an operator relay URL and own App are retained", async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), "propr-fly-app-dry-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "PROPR_ADMIN_USERS=octocat\nPROPR_GH_DEVICE_CLIENT_ID=Iv23custom\n");
  const names = ["PROPR_GH_RELAY_TOKEN", "PROPR_GH_RELAY_URL", "GH_AUTH_MODE", "GH_APP_ID", "GH_INSTALLATION_ID", FLY_GH_PRIVATE_KEY_SECRET];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return new URL(url).pathname.endsWith("/secrets")
      ? Response.json({ secrets: names.map((name) => ({ name })) })
      : Response.json({});
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });

  await assert.rejects(
    runDeployFly({ app: "my-propr", backend: "api", token: "test-token", envFile, out: dir, dryRun: true }),
    /GH_INSTALLATION_ID may belong to your own GitHub App/,
  );
  assert.doesNotMatch(lines.join("\n"), /Sign-in:/);
  assert.throws(() => readFileSync(join(dir, "propr-machine.json")), { code: "ENOENT" });
});

test("defaults: 1 GB shared-cpu-1x, 1 GB volume, manifest images, Sprites agents, 15m idle shutdown", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
  assert.equal(plan.org, "personal");
  assert.equal(plan.region, "iad");
  assert.equal(plan.memoryMb, 1024);
  assert.equal(plan.cpus, 1);
  assert.equal(plan.cpuKind, "shared");
  assert.equal(plan.volumeSizeGb, 1);
  assert.equal(plan.images.app, "propr/app:0.9.3");
  assert.equal(plan.images.redis, "redis:7-alpine");
  assert.equal(plan.agentRuntime, "sprites");
  assert.equal(plan.idleShutdownAfter, "15m");
  assert.equal(plan.legacyDocker, false);
});

test("legacy Docker forces the docker runtime, a persistent rootfs for images, and the default 1 GB volume", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr", legacyDocker: true }, IMAGES);
  assert.equal(plan.agentRuntime, "docker");
  assert.equal(plan.memoryMb, 2048);
  assert.equal(plan.volumeSizeGb, 1);
  assert.equal(plan.rootfsSizeGb, 20);
  assert.equal(resolveFlyDeployPlan({ app: "a1", legacyDocker: true, rootfsSize: "30", volumeSize: "3" }, IMAGES).rootfsSizeGb, 30);
  assert.equal(resolveFlyDeployPlan({ app: "a1", legacyDocker: true, volumeSize: "3" }, IMAGES).volumeSizeGb, 3);
  assert.equal(resolveFlyDeployPlan({ app: "a1" }, IMAGES).rootfsSizeGb, undefined);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", legacyDocker: true, memory: "512" }, IMAGES), /at least 1024 MB/);
  assert.equal(resolveFlyDeployPlan({ app: "a1", legacyDocker: true, memory: "1024" }, IMAGES).memoryMb, 1024);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", legacyDocker: true, rootfsSize: "5" }, IMAGES), /--rootfs-size 10 or more/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", rootfsSize: "20" }, IMAGES), /needs --legacy-docker/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", agentRuntime: "docker" }, IMAGES), /--legacy-docker/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", legacyDocker: true, agentRuntime: "sprites" }, IMAGES), /Docker runtime/);
});

test("prepares both remote runtimes and defaults to Sprites with idle shutdown on", () => {
  const env = { PROPR_ADMIN_USERS: "owner", PROPR_DEMO_MODE: "true" };
  for (const agentRuntime of [undefined, "sprites", "fly-machines"]) {
    const { plan } = prepareFlyDeploy({ app: "my-propr", agentRuntime }, IMAGES, env, undefined);
    assert.equal(plan.agentRuntime, agentRuntime ?? "sprites");
    assert.equal(plan.idleShutdownAfter, "15m");
    assert.equal(buildAppEnv(plan).PROPR_IDLE_SHUTDOWN, "on");
    assert.equal(buildAppEnv(plan).PROPR_INSTANCE_ID, plan.app);
    assert.equal(buildAppEnv(plan).PROPR_MANAGED_CREDENTIALS_DIR, "/usr/src/app/data/agent-credentials");
  }
});

test("Fly Machines accepts the agent app token from the environment file or flag", () => {
  const options = { app: "my-propr", agentRuntime: "fly-machines" };
  const plan = resolveFlyDeployPlan(options, IMAGES);
  const env = { PROPR_FLY_API_TOKEN: "from-file" };
  assert.deepEqual(collectFlySecrets(plan, options, env), { secrets: env, notes: [] });
  const { secrets } = collectFlySecrets(plan, { ...options, agentFlyToken: "from-flag" }, env);
  assert.equal(secrets.PROPR_FLY_API_TOKEN, "from-flag");
});

test("requires an administrator before provisioning", () => {
  for (const admin of ["", " , "]) {
    assert.throws(() => prepareFlyDeploy({ app: "my-propr" }, IMAGES, { PROPR_ADMIN_USERS: admin }, undefined), /PROPR_ADMIN_USERS/);
  }
});

test("invalid inputs are rejected before any Fly call", () => {
  assert.throws(() => resolveFlyDeployPlan({ app: "Bad_Name" }, IMAGES), /lowercase/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", agentRuntime: "podman" }, IMAGES), /--agent-runtime/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", memory: "1gb" }, IMAGES), /--memory/);
  assert.throws(() => resolveFlyDeployPlan({ app: "a1", volume: "bad-name" }, IMAGES), /volume name/);
});

test("idle shutdown is accepted now that the app image stops the whole Machine when idle", () => {
  // The app image has the idle detector and /wake (#3770) and stops the Machine through the Machines API.
  const oauth = { PROPR_ADMIN_USERS: "owner", GH_OAUTH_CLIENT_ID: "Iv1.client", GH_OAUTH_CLIENT_SECRET: "oauth-secret", PROPR_GH_RELAY_TOKEN: "rt" };
  const flagSets: Array<[Partial<DeployFlyOptions>, string]> = [[{ idleShutdown: true }, "15m"], [{ idleShutdown: "15m" }, "15m"], [{ idleShutdown: "2h", dryRun: true }, "2h"]];
  for (const [flags, after] of flagSets) {
    const { plan } = prepareFlyDeploy({ app: "my-propr", legacyDocker: true, ...flags }, IMAGES, oauth, "gh");
    assert.equal(plan.idleShutdownAfter, after, JSON.stringify(flags));
    assert.equal(buildAppEnv(plan).PROPR_IDLE_SHUTDOWN, "on");
    assert.deepEqual(buildMachineConfig(plan).restart, { policy: "on-failure", max_retries: 10 });
  }
  // The bare flag as commander parses it, with a token for the Machines API backend.
  const fly = createDeployCommand().commands.find((c) => c.name() === "fly");
  assert.ok(fly);
  fly.parseOptions(["--app", "my-propr", "--agent-runtime", "sprites", "--idle-shutdown", "--machine-stop-token", "FlyV1 fm2_given", "--dry-run"]);
  const parsed = fly.opts() as DeployFlyOptions;
  assert.equal(parsed.idleShutdown, true);
  const prepared = prepareFlyDeploy(parsed, IMAGES, oauth, "gh");
  assert.equal(prepared.secrets[FLY_MACHINE_STOP_TOKEN_SECRET], "FlyV1 fm2_given");
  // A stop token without idle shutdown is a mistake, not silently uploaded.
  assert.throws(() => prepareFlyDeploy({ app: "my-propr", legacyDocker: true, idleShutdown: false, machineStopToken: "t" }, IMAGES, oauth, "gh"), /cannot be used with --no-idle-shutdown/);
  // A stack .env never supplies it: a token for another app would make every idle stop fail.
  assert.equal(FLY_MACHINE_STOP_TOKEN_SECRET in prepareFlyDeploy({ app: "my-propr", legacyDocker: true, idleShutdown: true }, IMAGES, { ...oauth, [FLY_MACHINE_STOP_TOKEN_SECRET]: "other" }, "gh").secrets, false);
  // A malformed duration still names the accepted range.
  assert.throws(() => prepareFlyDeploy({ app: "my-propr", legacyDocker: true, idleShutdown: "soon" }, IMAGES, oauth, "gh"), /1m to 24h/);

  for (const { flags, after } of [
    { flags: [], after: "15m" },
    { flags: ["--no-idle-shutdown"], after: undefined },
    { flags: ["--idle-shutdown", "2h"], after: "2h" },
  ]) {
    const command = createDeployCommand().commands.find((c) => c.name() === "fly")!;
    command.parseOptions(["--app", "my-propr", "--legacy-docker", "--dry-run", ...flags]);
    const { plan } = prepareFlyDeploy(command.opts<DeployFlyOptions>(), IMAGES, oauth, "gh");
    const disabled = after === undefined;
    assert.equal(plan.idleShutdownAfter, after);
    const config = buildMachineConfig(plan);
    assert.deepEqual(config.restart, disabled ? { policy: "always" } : { policy: "on-failure", max_retries: 10 });
    assert.equal((config.services as JsonObject[])[0].min_machines_running, disabled ? 1 : 0);
    assert.equal(buildAppEnv(plan).PROPR_IDLE_SHUTDOWN, disabled ? undefined : "on");
    assert.equal(buildAppEnv(plan).PROPR_IDLE_SHUTDOWN_AFTER, plan.idleShutdownAfter);
    if (disabled) assert.doesNotMatch(renderFlyMachineConfigJson(plan), /PROPR_IDLE_SHUTDOWN/);
    const toml = renderFlyToml(plan);
    assert.match(toml, disabled ? /policy = "always"/ : /policy = "on-failure"/);
    assert.match(toml, disabled ? /min_machines_running = 1/ : /min_machines_running = 0/);
  }
});

test("idle shutdown defaults to 15m unless disabled", () => {
  assert.equal(parseIdleShutdownAfter(undefined), "15m");
  assert.equal(parseIdleShutdownAfter(false), undefined);
  assert.equal(parseIdleShutdownAfter(true), "15m");
  assert.equal(parseIdleShutdownAfter("2h"), "2h");
  assert.throws(() => parseIdleShutdownAfter("30s"), /1m to 24h/);
  assert.throws(() => parseIdleShutdownAfter("25h"), /1m to 24h/);
  assert.throws(() => parseIdleShutdownAfter("soon"), /1m to 24h/);
});

test("secrets: stack .env minus tunnel tokens, GitHub key as base64, Connect tunnel from flags", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
  const { secrets, notes } = collectFlySecrets(
    plan,
    { app: "my-propr", tunnelToken: "cf-token", tunnelUrl: "https://t-abc123.propr.dev", spritesToken: "sp" },
    { SESSION_SECRET: "s", GH_APP_ID: "1", HOST_GH_PRIVATE_KEY: "/keys/app.pem", PROPR_UI_TUNNEL_TOKEN: "local-tunnel" },
    (path) => (path === "/keys/app.pem" ? "-----BEGIN KEY-----\nabc\n" : ""),
  );
  assert.equal(secrets.SESSION_SECRET, "s");
  assert.equal(secrets.GH_APP_ID, "1");
  assert.equal(secrets.HOST_GH_PRIVATE_KEY, undefined);
  assert.equal(Buffer.from(secrets[FLY_GH_PRIVATE_KEY_SECRET], "base64").toString(), "-----BEGIN KEY-----\nabc\n");
  assert.equal(plan.githubAppKey, true);
  assert.equal(secrets.PROPR_UI_TUNNEL_TOKEN, "cf-token");
  assert.equal(secrets.TUNNEL_TOKEN, "cf-token");
  assert.deepEqual(plan.tunnel, { instanceId: "abc123", publicUrl: "https://t-abc123.propr.dev" });
  assert.equal(secrets.SPRITES_TOKEN, "sp");
  assert.ok(notes.some((n) => n.includes("PROPR_UI_TUNNEL_TOKEN")));
});

test("ProPR MCP is on by default for a GitHub sign-in deploy, and left to the stack .env when it configures MCP", () => {
  const oauth = { PROPR_ADMIN_USERS: "octocat", GH_OAUTH_CLIENT_ID: "id", GH_OAUTH_CLIENT_SECRET: "secret" };
  const { plan } = prepareFlyDeploy({ app: "my-propr" }, IMAGES, oauth, "gh");
  assert.equal(plan.mcp, true);
  assert.equal(buildAppEnv(plan).MCP_ENABLED, "true");
  for (const key of ["MCP_ENABLED", "MCP_PUBLIC_ORIGIN", "MCP_INSTANCE_ID"]) {
    const own = prepareFlyDeploy({ app: "my-propr" }, IMAGES, { ...oauth, [key]: key === "MCP_ENABLED" ? "false" : "x" }, "gh");
    assert.equal(own.plan.mcp, false, key);
    assert.equal(buildAppEnv(own.plan).MCP_ENABLED, undefined, key);
  }
  // Connect derives MCP itself; demo mode refuses MCP_ENABLED=true at startup.
  const connect = prepareFlyDeploy({ app: "my-propr", tunnelToken: "t", tunnelUrl: "https://t-abc123.propr.dev" }, IMAGES, { PROPR_ADMIN_USERS: "octocat", PROPR_GH_RELAY_TOKEN: "rt" }, "gh");
  assert.equal(connect.plan.mcp, false);
  const demo = prepareFlyDeploy({ app: "my-propr" }, IMAGES, { PROPR_ADMIN_USERS: "octocat", PROPR_DEMO_MODE: "true" }, undefined);
  assert.equal(demo.plan.mcp, false);
});

test("a base64 GitHub App key already in the stack .env wires the key file without a key path", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
  const b64 = Buffer.from("-----BEGIN KEY-----\n").toString("base64");
  const { secrets } = collectFlySecrets(plan, { app: "my-propr", spritesToken: "sp" }, { GH_APP_ID: "1", [FLY_GH_PRIVATE_KEY_SECRET]: b64 }, () => {
    throw new Error("no key file should be read");
  });
  assert.equal(secrets[FLY_GH_PRIVATE_KEY_SECRET], b64);
  assert.equal(plan.githubAppKey, true);
  // Without any key the plan stays key-less.
  const bare = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
  collectFlySecrets(bare, { app: "my-propr", spritesToken: "sp" }, { GH_APP_ID: "1" });
  assert.equal(bare.githubAppKey, false);
});

test("without a tunnel flag the local tunnel token is not copied", () => {
  const saved = process.env.SPRITES_TOKEN;
  delete process.env.SPRITES_TOKEN;
  try {
    const plan = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
    const { secrets } = collectFlySecrets(plan, { app: "my-propr" }, { PROPR_UI_TUNNEL_TOKEN: "local", TUNNEL_TOKEN: "x" });
    assert.deepEqual(secrets, {});
    assert.equal(plan.tunnel, undefined);
  } finally {
    if (saved !== undefined) process.env.SPRITES_TOKEN = saved;
  }
});

test("command registers `deploy fly` with tri-state relay and env-file flags", () => {
  const deploy = createDeployCommand();
  const fly = deploy.commands.find((c) => c.name() === "fly");
  assert.ok(fly);
  const flags = fly.options.map((o) => o.long);
  for (const flag of ["--app", "--org", "--token", "--idle-shutdown", "--no-idle-shutdown", "--legacy-docker", "--rootfs-size", "--relay", "--no-relay", "--env-file", "--no-env-file", "--dry-run"]) {
    assert.ok(flags.includes(flag), `has ${flag}`);
  }
  assert.match(fly.helpInformation(), /Sleep when idle to save Fly compute/);
  fly.parseOptions(["--app", "x"]);
  const parsed = fly.opts();
  assert.equal(parsed.relay, undefined);
  assert.equal(parsed.envFile, undefined);
});

test("stack .env values for deployment-owned settings are not uploaded with a legacy Docker plan", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr", legacyDocker: true }, IMAGES);
  const { secrets } = collectFlySecrets(plan, { app: "my-propr" }, {
    PROPR_INDEXING: "separate",
    GIT_CLONES_BASE_PATH: "/home/me/clones",
    GIT_WORKTREES_BASE_PATH: "/home/me/worktrees",
    PROPR_EGRESS_SOCKET_DIR: "/home/me/egress",
    ANTHROPIC_API_KEY: "k",
  });
  assert.deepEqual(secrets, { ANTHROPIC_API_KEY: "k" });
});

test("the plan summary (dry run included) shows a legacy plan's persistent rootfs size and its stopped cost", () => {
  const lines = describeFlyRootfs(resolveFlyDeployPlan({ app: "my-propr", legacyDocker: true }, IMAGES));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Root fs: +20 GB, persistent/);
  assert.match(lines[1], /^Root fs cost: +\$3\.00\/month while the Machine is stopped \(\$0\.15\/GB-month\)$/);
  assert.match(describeFlyRootfs(resolveFlyDeployPlan({ app: "my-propr", legacyDocker: true, rootfsSize: "40" }, IMAGES))[1], /\$6\.00\/month/);
  assert.deepEqual(describeFlyRootfs(resolveFlyDeployPlan({ app: "my-propr" }, IMAGES)), []);
});

test("retired repository environment input is excluded from Fly secrets", () => {
  const plan = resolveFlyDeployPlan({ app: "my-propr" }, IMAGES);
  const { secrets, notes } = collectFlySecrets(plan, { app: "my-propr" }, {
    GITHUB_REPOS_TO_MONITOR: "owner/old",
  });
  assert.equal(secrets.GITHUB_REPOS_TO_MONITOR, undefined);
  assert.match(notes.join("\n"), /--repo or run propr repo add/);
});

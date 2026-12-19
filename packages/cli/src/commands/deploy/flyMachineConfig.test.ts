/**
 * `propr deploy fly` Machine layout. Run with:
 * `npx tsx --test src/commands/deploy/flyMachineConfig.test.ts` (from packages/cli).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAppEnv,
  buildContainers,
  buildMachineConfig,
  FLY_DATA_PATH,
  FLY_DB_FILENAME,
  FLY_GH_PRIVATE_KEY_SECRET,
  FLY_MANAGED_ENV_KEYS,
  renderFlyMachineConfigJson,
  renderFlyToml,
  FLY_RUNNER_PORT,
  selectEnvFileSecrets,
  validateContainerFilePaths,
  validateFlyAppName,
  validateFlyVolumeName,
  type FlyDeployPlan,
  type JsonObject,
} from "./flyMachineConfig.js";
import { LEGACY_DOCKER_SHARED_DIR } from "./flyLegacyDocker.js";

export function basePlan(overrides: Partial<FlyDeployPlan> = {}): FlyDeployPlan {
  return {
    app: "my-propr",
    org: "personal",
    region: "iad",
    images: { app: "propr/app:0.9.3", redis: "redis:7-alpine", cloudflared: "cloudflare/cloudflared:2024.12.2" },
    cpuKind: "shared",
    cpus: 1,
    memoryMb: 1024,
    volumeName: "propr_data",
    volumeSizeGb: 1,
    agentRuntime: "sprites",
    legacyDocker: false,
    githubAppKey: false,
    ...overrides,
  };
}

function containers(config: JsonObject): JsonObject[] {
  return config.containers as JsonObject[];
}

function container(config: JsonObject, name: string): JsonObject {
  const found = containers(config).find((c) => c.name === name);
  assert.ok(found, `container ${name} exists`);
  return found;
}

test("default Machine: app + redis in one shared-cpu-1x 1 GB Machine, always on", () => {
  const config = buildMachineConfig(basePlan(), "vol_123");
  assert.deepEqual(config.guest, { cpu_kind: "shared", cpus: 1, memory_mb: 1024 });
  assert.deepEqual(containers(config).map((c) => c.name), ["redis", "app"]);
  assert.deepEqual(config.mounts, [{ volume: "vol_123", path: FLY_DATA_PATH }]);
  assert.deepEqual(config.restart, { policy: "always" });
  const [service] = config.services as JsonObject[];
  assert.equal(service.internal_port, 4000);
  assert.equal(service.autostop, "off");
  assert.equal(service.autostart, true);
  assert.equal(service.min_machines_running, 1);

  const app = container(config, "app");
  assert.equal(app.image, "propr/app:0.9.3");
  assert.deepEqual(app.cmd, ["node", "dist/src/allInOne.js"]);
  assert.deepEqual(app.depends_on, [{ name: "redis", condition: "healthy" }]);
  const redis = container(config, "redis");
  const redisCmd = (redis.cmd as string[]).join(" ");
  assert.match(redisCmd, /--bind 127\.0\.0\.1/);
  assert.match(redisCmd, /--dir \/usr\/src\/app\/data\/redis/);
  assert.match(redisCmd, /--appendonly yes/);
  assert.match(redisCmd, /--maxmemory-policy noeviction/);
});

test("app env: SQLite on the volume, Redis on loopback, served UI, Sprites agents", () => {
  const env = buildAppEnv(basePlan());
  assert.equal(env.DB_FILENAME, FLY_DB_FILENAME);
  assert.ok(env.DB_FILENAME.startsWith(`${FLY_DATA_PATH}/`));
  assert.equal(env.REDIS_HOST, "127.0.0.1");
  assert.equal(env.SESSION_REDIS_HOST, "127.0.0.1");
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.PROPR_CONTAINERIZED, "1");
  assert.equal(env.PROPR_SERVE_UI, "1");
  assert.equal(env.API_PUBLIC_URL, "https://my-propr.fly.dev");
  assert.equal(env.FRONTEND_URL, "https://my-propr.fly.dev");
  assert.equal(env.GH_OAUTH_CALLBACK_URL, "https://my-propr.fly.dev/api/auth/github/callback");
  assert.equal(env.PROPR_AGENT_RUNTIME, "sprites");
  assert.equal(env.SPRITES_CLIENT_SIGNALS, "0");
  assert.equal(env.PROPR_SPRITES_MAX, "2");
  assert.equal(env.WORKER_CONCURRENCY, "2");
  assert.equal(env.PROPR_IDLE_SHUTDOWN, undefined);
  assert.equal(env.DOCKER_HOST, undefined);
  assert.equal(env.PROPR_INTERNAL_API_URL, "http://127.0.0.1:4000", "the worker reaches the API in the same container");
  assert.equal(env.DASHBOARD_API_HOST, "::", "dual-stack: Fly Machines agents reach the API over IPv6 6PN");
  assert.equal(env.MCP_ENABLED, undefined);
});

test("an explicit 1/1 validation configuration overrides the Sprites deployment defaults", () => {
  const secrets = selectEnvFileSecrets({ PROPR_SPRITES_MAX: "1", WORKER_CONCURRENCY: "1" });
  assert.deepEqual(secrets, { PROPR_SPRITES_MAX: "1", WORKER_CONCURRENCY: "1" });
  const env = buildAppEnv(basePlan({ secretNames: Object.keys(secrets) }));
  assert.equal(env.PROPR_SPRITES_MAX, undefined);
  assert.equal(env.WORKER_CONCURRENCY, undefined);
});

test("app env: a plan with MCP serves it at the public origin under a stable instance id", () => {
  const env = buildAppEnv(basePlan({ app: "ab", mcp: true }));
  assert.equal(env.MCP_ENABLED, "true");
  assert.equal(env.MCP_PUBLIC_ORIGIN, "https://ab.fly.dev");
  assert.match(env.MCP_INSTANCE_ID, /^[a-zA-Z0-9_-]{8,128}$/);
  assert.equal(env.MCP_INSTANCE_ID, "propr-fly-ab");
  // The stack .env can still configure MCP itself (see flyDeployEnablesMcp).
  for (const key of ["MCP_ENABLED", "MCP_PUBLIC_ORIGIN", "MCP_INSTANCE_ID", "MCP_ENCRYPTION_KEY"]) assert.equal(FLY_MANAGED_ENV_KEYS.has(key), false, key);
});

test("idle shutdown uses on-failure restart, proxy autostop off, and autostart on", () => {
  const plan = basePlan({ idleShutdownAfter: "20m" });
  const config = buildMachineConfig(plan);
  assert.equal((config.restart as JsonObject).policy, "on-failure");
  const [service] = config.services as JsonObject[];
  assert.equal(service.autostop, "off");
  assert.equal(service.autostart, true);
  assert.equal(service.min_machines_running, 0);
  const env = buildAppEnv(plan);
  assert.equal(env.PROPR_IDLE_SHUTDOWN, "on");
  assert.equal(env.PROPR_IDLE_SHUTDOWN_AFTER, "20m");

  const toml = renderFlyToml(plan);
  assert.match(toml, /auto_stop_machines = "off"/);
  assert.match(toml, /auto_start_machines = true/);
  assert.match(toml, /policy = "on-failure"/);
  assert.match(renderFlyToml(basePlan()), /policy = "always"/);
});

test("both deploy backends expose the runner port, which never starts a stopped Machine", () => {
  for (const plan of [basePlan(), basePlan({ idleShutdownAfter: "20m" })]) {
    const runner = (buildMachineConfig(plan).services as JsonObject[]).find(service =>
      (service.ports as JsonObject[]).some(port => port.port === FLY_RUNNER_PORT));
    assert.ok(runner, "Machines API config has the runner service");
    assert.equal(runner.autostart, false);

    // The flyctl backend deploys from fly.toml; without this block flyctl
    // replaces the Machine's services and runners cannot join at all.
    const toml = renderFlyToml(plan);
    assert.match(toml, new RegExp(`\\[\\[services\\]\\]\\n {2}protocol = "tcp"\\n {2}internal_port = 4000\\n {2}auto_stop_machines = "off"\\n {2}auto_start_machines = false\\n\\n {2}\\[\\[services\\.ports\\]\\]\\n {4}port = ${FLY_RUNNER_PORT}\\n {4}handlers = \\["tls", "http"\\]`));
  }
});

test("Connect tunnel adds a cloudflared sidecar that resolves api to loopback", () => {
  const plan = basePlan({ tunnel: { instanceId: "abc123", publicUrl: "https://t-abc123.propr.dev" } });
  const config = buildMachineConfig(plan);
  assert.deepEqual(containers(config).map((c) => c.name), ["redis", "app", "tunnel"]);
  const tunnel = container(config, "tunnel");
  assert.deepEqual(tunnel.cmd, ["tunnel", "--no-autoupdate", "run"]);
  const [hosts] = tunnel.files as JsonObject[];
  assert.equal(hosts.guest_path, "/etc/hosts");
  assert.match(Buffer.from(String(hosts.raw_value), "base64").toString(), /^127\.0\.0\.1 localhost api$/m);
  const env = buildAppEnv(plan);
  assert.equal(env.API_PUBLIC_URL, "https://t-abc123.propr.dev");
  assert.equal(env.FRONTEND_URL, "https://app.propr.dev");
  assert.equal(env.PROPR_INSTANCE_ID, "abc123");
  assert.equal(env.PROPR_UI_TUNNEL_ENABLED, "true");
  assert.match(env.PROPR_TRUSTED_PROXY_PEERS, /^loopback,/);
  assert.equal(JSON.stringify(config).includes("TUNNEL_TOKEN="), false);
});

test("each container lists the app secrets it needs; Fly passes no others in a multi-container Machine", () => {
  const secretNames = ["SESSION_SECRET", "PROPR_UI_TUNNEL_TOKEN", "TUNNEL_TOKEN", "ANTHROPIC_API_KEY"];
  const plan = basePlan({ secretNames, tunnel: { instanceId: "abc", publicUrl: "https://t-abc.propr.dev" } });
  const byName = Object.fromEntries(buildContainers(plan).map((c) => [c.name, c.secrets]));
  assert.deepEqual(byName.app, [...secretNames].sort().map((name) => ({ env_var: name, name })));
  assert.deepEqual(byName.tunnel, [{ env_var: "TUNNEL_TOKEN", name: "TUNNEL_TOKEN" }]);
  assert.equal(byName.redis, undefined, "Redis needs no secrets");
  // The flyctl machine_config carries the same lists, names only.
  const json = JSON.parse(renderFlyMachineConfigJson(plan)) as { containers: JsonObject[] };
  assert.deepEqual(json.containers.find((c) => c.name === "app")?.secrets, byName.app);
  assert.deepEqual(buildContainers(basePlan()).find((c) => c.name === "app")?.secrets, []);
});

test("Machine files cannot be hidden by the Fly volume or /run tmpfs", () => {
  const validate = (guest_path: string) => validateContainerFilePaths([
    { name: "redis" }, { name: "app", files: [{ guest_path: "/etc/hosts" }, { guest_path }] },
  ]);
  for (const mount of [FLY_DATA_PATH, "/run"]) {
    for (const path of [mount, mount + "/claude/settings.json", "/etc/.." + mount + "//key"]) {
      assert.throws(() => validate(path), /would be hidden/);
    }
    assert.doesNotThrow(() => validate(mount + "-other/key"));
  }
});

test("Sprites and legacy Docker mount the GitHub App key on the app root filesystem", () => {
  const keyPath = "/etc/propr/github-app.pem";
  for (const plan of [
    basePlan({ githubAppKey: true }),
    basePlan({ githubAppKey: true, legacyDocker: true, agentRuntime: "docker" }),
  ]) {
    for (const config of [buildMachineConfig(plan), JSON.parse(renderFlyMachineConfigJson(plan))]) {
      const app = container(config, "app");
      assert.deepEqual(app.files, [{ guest_path: keyPath, secret_name: FLY_GH_PRIVATE_KEY_SECRET, mode: 0o400 }]);
      assert.equal((app.env as Record<string, string>).GH_PRIVATE_KEY_PATH, keyPath);
    }
  }
});

test("legacy Docker mode adds the daemon container and shares worktree paths", () => {
  const config = buildMachineConfig(basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048, volumeSizeGb: 20 }));
  assert.deepEqual(containers(config).map((c) => c.name), ["redis", "docker", "app"]);
  const app = container(config, "app");
  const env = app.env as Record<string, string>;
  assert.equal(env.DOCKER_HOST, "tcp://127.0.0.1:2375");
  assert.ok(env.GIT_WORKTREES_BASE_PATH.startsWith("/usr/src/app/data/propr-shared/"));
  // Not gated on docker health: after a wake from an idle stop dockerd took
  // ~34 s to listen and Fly's proxy failed the waking request with 503 at ~45 s.
  assert.deepEqual(app.depends_on, [{ name: "redis", condition: "healthy" }]);
  // The worker waits for the Docker API itself instead.
  assert.equal(env.PROPR_DOCKER_STARTUP_WAIT_SECONDS, "300");
});

test("legacy Docker mode: no container waits on the docker sidecar, in either config shape", () => {
  for (const idleShutdownAfter of [undefined, "2m"]) {
    const plan = basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048, idleShutdownAfter });
    const doc = JSON.parse(renderFlyMachineConfigJson(plan)) as JsonObject;
    for (const shape of [buildMachineConfig(plan), doc]) {
      for (const c of shape.containers as JsonObject[]) {
        const deps = (c.depends_on ?? []) as Array<{ name: string }>;
        assert.ok(!deps.some((dep) => dep.name === "docker"), `${String(c.name)} must not depend on docker`);
      }
      const app = (shape.containers as JsonObject[]).find((c) => c.name === "app") as JsonObject;
      assert.deepEqual(app.depends_on, [{ name: "redis", condition: "healthy" }]);
    }
  }
  // Without legacy mode the worker does not wait for Docker at all.
  assert.equal(buildAppEnv(basePlan()).PROPR_DOCKER_STARTUP_WAIT_SECONDS, undefined);
});

test("legacy Docker mode shares worktrees and egress sockets through the Fly volume, not a temp_dir", () => {
  // A temp_dir `volumes` entry mounted per container crash-looped dockerd on a
  // live Machine ("cannot stat /upper/dev/vdb/propr_shared"). The shared paths
  // sit on the Machine-level Fly volume mount, which every container sees at
  // FLY_DATA_PATH, so no container-level mount or Machine `volumes` is emitted.
  // The flyctl JSON sends them as `[]`, which clears what an earlier layout
  // left on the Machine (flyctl merges machine_config into the live config).
  const plan = basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048 });
  const config = buildMachineConfig(plan);
  const doc = JSON.parse(renderFlyMachineConfigJson(plan)) as JsonObject;
  for (const [shape, empty] of [[config, undefined], [doc, []]] as const) {
    assert.deepEqual(shape.volumes, empty);
    for (const c of shape.containers as JsonObject[]) assert.deepEqual(c.mounts, empty, `${String(c.name)} has no container mounts`);
  }
  assert.deepEqual(config.mounts, [{ volume: "propr_data", path: FLY_DATA_PATH }]);
  assert.match(renderFlyToml(plan), /\[\[mounts\]\]\n {2}source = "propr_data"\n {2}destination = "\/usr\/src\/app\/data"/);
  assert.ok(LEGACY_DOCKER_SHARED_DIR.startsWith(`${FLY_DATA_PATH}/`));
  const env = buildAppEnv(plan);
  for (const key of ["GIT_CLONES_BASE_PATH", "GIT_WORKTREES_BASE_PATH", "PROPR_EGRESS_SOCKET_DIR", "HOST_PROPR_EGRESS_SOCKET_DIR"]) {
    assert.ok(env[key].startsWith(`${LEGACY_DOCKER_SHARED_DIR}/`), `${key}=${env[key]}`);
  }
  // The worker's egress dir is the one the daemon sees: same path in both containers.
  assert.equal(env.PROPR_EGRESS_SOCKET_DIR, env.HOST_PROPR_EGRESS_SOCKET_DIR);
  // SQLite and Redis stay outside the shared tree.
  assert.ok(!env.DB_FILENAME.startsWith(LEGACY_DOCKER_SHARED_DIR));
});

test("legacy Docker mode keeps Docker images on a persistent rootfs and the volume at its default", () => {
  // No rootfs size given: the default 20 GB, persisted across restarts.
  const config = buildMachineConfig(basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048 }));
  assert.deepEqual(config.rootfs, { size_gb: 20, persist: "always" });
  assert.deepEqual(config.mounts, [{ volume: "propr_data", path: "/usr/src/app/data" }]);
  const script = Buffer.from(((container(config, "docker").files as Array<{ raw_value: string }>)[0]).raw_value, "base64").toString();
  assert.match(script, /^IMG=\/var\/lib\/propr-docker\/docker\.ext4$/m);
  assert.match(script, /truncate -s 16G "\$IMG"/);

  const sized = basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048, rootfsSizeGb: 30 });
  assert.deepEqual(buildMachineConfig(sized).rootfs, { size_gb: 30, persist: "always" });
  // flyctl gets the same rootfs through the machine_config JSON.
  assert.deepEqual((JSON.parse(renderFlyMachineConfigJson(sized)) as JsonObject).rootfs, { size_gb: 30, persist: "always" });

  // Without legacy mode there is no Docker image store and no persistent rootfs.
  assert.equal(buildMachineConfig(basePlan()).rootfs, undefined);
  assert.equal((JSON.parse(renderFlyMachineConfigJson(basePlan())) as JsonObject).rootfs, undefined);
});

test("flyctl files: fly.toml points at the machine config and the deployed container", () => {
  const plan = basePlan();
  const toml = renderFlyToml(plan);
  assert.match(toml, /^app = "my-propr"$/m);
  assert.match(toml, /^primary_region = "iad"$/m);
  assert.match(toml, /image = "propr\/app:0\.9\.3"/);
  assert.match(toml, /machine_config = "propr-machine\.json"/);
  assert.match(toml, /container = "app"/);
  assert.match(toml, /destination = "\/usr\/src\/app\/data"/);
  assert.match(toml, /size = "shared-cpu-1x"/);
  assert.match(toml, /memory = "1024mb"/);
  const doc = JSON.parse(renderFlyMachineConfigJson(plan)) as JsonObject;
  assert.deepEqual((doc.containers as JsonObject[]).map((c) => c.name), ["redis", "app"]);
});

test("stack .env selection drops host paths, empty and deploy-managed keys", () => {
  assert.deepEqual(selectEnvFileSecrets({
    SESSION_SECRET: "s",
    ANTHROPIC_API_KEY: "k",
    HOST_CLAUDE_DIR: "/home/me/.claude",
    DB_FILENAME: "./data/propr.sqlite",
    NODE_ENV: "development",
    REDIS_HOST: "127.0.0.1",
    API_PUBLIC_URL: "http://localhost:4000",
    MCP_ENABLED: "",
  }), { SESSION_SECRET: "s", ANTHROPIC_API_KEY: "k" });
});

test("a non-default stack SESSION_REDIS_PORT is not uploaded; the session store uses the Machine's Redis port", () => {
  const plan = basePlan();
  const uploaded = selectEnvFileSecrets({ SESSION_REDIS_PORT: "6380", REDIS_PORT: "6380", ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(uploaded, { ANTHROPIC_API_KEY: "k" });
  const env = buildAppEnv(plan);
  assert.equal(env.SESSION_REDIS_PORT, "6379");
  assert.equal(env.REDIS_PORT, "6379");
  const redis = buildContainers(plan).find((c) => c.name === "redis") as JsonObject;
  assert.match((redis.cmd as string[]).join(" "), /--port 6379 /);
});

test("deploy-owned app env values are excluded from uploaded secrets", () => {
  const tunnel = { instanceId: "abc", publicUrl: "https://t-abc.propr.dev" };
  for (const agentRuntime of ["sprites", "fly-machines", "docker"] as const) {
    for (const legacyDocker of [false, true]) {
      const plan = basePlan({ agentRuntime, legacyDocker, tunnel, githubAppKey: true, idleShutdownAfter: "15m" });
      const secretNames = ["PROPR_SPRITES_MAX", "WORKER_CONCURRENCY"];
      for (const key of Object.keys(buildAppEnv({ ...plan, secretNames }))) {
        assert.ok(FLY_MANAGED_ENV_KEYS.has(key) || key.startsWith("HOST_"), `${key} (${agentRuntime}, legacyDocker=${legacyDocker})`);
      }
    }
  }
});

test("conflicting stack indexing and Sprites settings cannot override the generated topology", () => {
  const uploaded = selectEnvFileSecrets({ PROPR_INDEXING: "separate", SPRITES_CLIENT_SIGNALS: "1", ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(uploaded, { ANTHROPIC_API_KEY: "k" });
  const env = buildAppEnv(basePlan());
  assert.equal(env.PROPR_INDEXING, "inline", "no separate indexing worker runs in the Machine");
  assert.equal(env.SPRITES_CLIENT_SIGNALS, "0");
});

test("conflicting stack filesystem settings cannot move legacy Docker paths off the shared volume", () => {
  const uploaded = selectEnvFileSecrets({
    GIT_CLONES_BASE_PATH: "/home/me/propr/clones",
    GIT_WORKTREES_BASE_PATH: "/home/me/propr/worktrees",
    PROPR_EGRESS_SOCKET_DIR: "/home/me/propr/egress",
    HOST_PROPR_EGRESS_SOCKET_DIR: "/home/me/propr/egress",
    DOCKER_HOST: "unix:///var/run/docker.sock",
    GH_TOKEN: "t",
  });
  assert.deepEqual(uploaded, { GH_TOKEN: "t" });
  const plan = basePlan({ legacyDocker: true, agentRuntime: "docker", memoryMb: 2048, volumeSizeGb: 20 });
  const env = buildAppEnv(plan);
  for (const key of ["GIT_CLONES_BASE_PATH", "GIT_WORKTREES_BASE_PATH", "PROPR_EGRESS_SOCKET_DIR", "HOST_PROPR_EGRESS_SOCKET_DIR"]) {
    assert.ok(env[key].startsWith("/usr/src/app/data/propr-shared/"), `${key}=${env[key]}`);
  }
});

test("flyctl machine_config and Machines API config carry the same control-plane metadata", () => {
  const plan = basePlan();
  const doc = JSON.parse(renderFlyMachineConfigJson(plan)) as JsonObject;
  assert.deepEqual(doc.metadata, buildMachineConfig(plan).metadata);
  assert.equal((doc.metadata as Record<string, string>)["propr-role"], "control-plane");
});

test("name validation", () => {
  assert.equal(validateFlyAppName("my-propr"), null);
  assert.ok(validateFlyAppName("My_App"));
  assert.ok(validateFlyAppName("-x"));
  assert.equal(validateFlyVolumeName("propr_data"), null);
  assert.ok(validateFlyVolumeName("propr-data"));
});

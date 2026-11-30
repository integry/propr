/**
 * Consecutive `propr deploy fly` runs against one Fly app. Fly secrets are
 * only ever added or replaced, so every run's GitHub auth has to hold up
 * against what earlier runs left behind. Run with:
 * `npx tsx --test src/commands/deploy/flyRedeploy.test.ts` (from packages/cli).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROPR_GH_RELAY_URL, parseTruthyEnvValue, resolveGithubAuthMode, validateIntakeModePrerequisites, type GithubEventIntakeMode } from "@propr/shared";
import { deployPreparedFly, planFlyDryRunSecrets, prepareFlyDeploy, type DeployFlyOptions } from "../deployFly.js";
import { readExistingFlySecretNames, type FlyDeployTarget } from "./flyDeployRunner.js";
import { buildAppEnv, buildMachineConfig, FLY_GH_PRIVATE_KEY_PATH, FLY_GH_PRIVATE_KEY_SECRET, FLY_HOSTED_RELAY_URL_SECRET, renderFlyMachineConfigJson } from "./flyMachineConfig.js";
import type { FlyRelayDeps } from "./flyRelay.js";

const IMAGES = { app: "propr/app:0.9.3", redis: "redis:7-alpine", cloudflared: "cloudflare/cloudflared:2024.12.2" };
const OAUTH_ENV = { GH_OAUTH_CLIENT_ID: "Iv1.client", GH_OAUTH_CLIENT_SECRET: "oauth-secret" };
const OWN_APP_ENV = { ...OAUTH_ENV, GH_APP_ID: "42", GH_INSTALLATION_ID: "777", HOST_GH_PRIVATE_KEY: "/keys/app.pem" };
const TUNNEL_FLAGS = { tunnelToken: "cf-token", tunnelUrl: "https://t-abc123.propr.dev" };
const KEY_FILE_DECLARATION = [{ guest_path: FLY_GH_PRIVATE_KEY_PATH, secret_name: FLY_GH_PRIVATE_KEY_SECRET, mode: 0o400 }];

/** A Fly app as the deploy sees it: setSecrets adds or replaces, nothing is ever removed. */
function flyApp(kind: FlyDeployTarget["kind"] = "machines-api") {
  const secrets: Record<string, string> = {};
  let machineEnv: Record<string, string> = {};
  let appFiles: unknown;
  const target: FlyDeployTarget = {
    kind,
    async orgPlan() { return "unknown"; },
    async appOwner() { return { exists: Object.keys(secrets).length > 0, org: "personal" }; },
    async ensureApp() { return Object.keys(secrets).length === 0; },
    async ensureVolume(_app, input) { return { id: "vol_1", created: false, sizeGb: input.sizeGb }; },
    async extendVolume() { throw new Error("not expected"); },
    async secretNames() { return Object.keys(secrets); },
    async setSecrets(_app, values) { Object.assign(secrets, values); },
    async deploy(plan) {
      // As on Fly: a container in a multi-container Machine sees only the app
      // secrets it lists, plus the generated plain env.
      const config = kind === "flyctl" ? JSON.parse(renderFlyMachineConfigJson(plan)) : buildMachineConfig(plan, "vol_1");
      const containers = config.containers as Array<{ name: string; files?: unknown; secrets?: Array<{ env_var: string; name: string }> }>;
      const app = containers.find((c) => c.name === "app");
      const mappings = app?.secrets ?? [];
      assert.equal(new Set(mappings.map(({ env_var }) => env_var)).size, mappings.length);
      const visible = Object.fromEntries(mappings.filter((s) => s.name in secrets).map((s) => [s.env_var, secrets[s.name]]));
      machineEnv = { ...visible, ...buildAppEnv(plan) };
      appFiles = app?.files;
      return "deployed";
    },
    async createMachineStopToken() { return "FlyV1 fm2_stop"; },
  };
  return { target, secrets, machineEnv: () => machineEnv, appFiles: () => appFiles };
}

const relayDeps: FlyRelayDeps = {
  discoverInstallationId: async () => "9001",
  enrollRelayToken: async () => ({ token: "shared-relay-token", token_id: "first-token-id" }),
};

/** One run, sequenced as runDeployFly sequences it. */
async function deploy(app: ReturnType<typeof flyApp>, flags: Omit<DeployFlyOptions, "app">, envFile: Record<string, string>, githubToken?: string, deps: FlyRelayDeps = relayDeps, log?: (line: string) => void) {
  const options = { app: "my-propr", legacyDocker: true, ...flags };
  const names = await readExistingFlySecretNames(app.target, options.app);
  const prepared = prepareFlyDeploy(options, IMAGES, { PROPR_ADMIN_USERS: "owner", ...envFile }, githubToken, () => "-----BEGIN KEY-----\n", names);
  const context = { githubToken, label: "fly:my-propr@h", generatedSecrets: { SESSION_SECRET: "s" } };
  await deployPreparedFly(prepared, options, app.target, context, log, deps);
  return app.machineEnv();
}

/** GitHub API auth as both consumers resolve it: the API reads PROPR_GH_RELAY_URL as is, core defaults it. */
function authModes(env: Record<string, string>) {
  return [env.PROPR_GH_RELAY_URL, env.PROPR_GH_RELAY_URL?.trim() || DEFAULT_PROPR_GH_RELAY_URL].map((relayUrl) => resolveGithubAuthMode({
    ghAuthMode: env.GH_AUTH_MODE,
    relayUrl,
    relayToken: env.PROPR_GH_RELAY_TOKEN,
    appId: env.GH_APP_ID,
    privateKeyPath: env.GH_PRIVATE_KEY_PATH,
    installationId: env.GH_INSTALLATION_ID,
  }).mode);
}

test("redeploying a relay-enrolled app with an own App switches GitHub API auth to that App", async () => {
  const app = flyApp();
  const first = await deploy(app, {}, OAUTH_ENV, "gh");
  assert.equal(first.GH_AUTH_MODE, "relay");
  assert.equal(first.GH_INSTALLATION_ID, "9001");
  assert.deepEqual(authModes(first), ["relay", "relay"]);

  // Same Fly app, now with an own App: no Connect, no --relay, no GH_AUTH_MODE in the stack.
  const second = await deploy(app, {}, OWN_APP_ENV, "gh");
  assert.equal(second.GH_AUTH_MODE, "app");
  assert.equal(second.GH_INSTALLATION_ID, "777");
  assert.deepEqual(authModes(second), ["app", "app"]);
  // The earlier relay token is still on the app, inert next to the pinned mode.
  assert.equal(second.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
});

test("redeploying an own-App app with relay credentials switches GitHub API auth to the relay", async () => {
  const app = flyApp();
  const first = await deploy(app, {}, OWN_APP_ENV);
  assert.deepEqual(authModes(first), ["app", "app"]);

  const second = await deploy(app, {}, { ...OAUTH_ENV, PROPR_GH_RELAY_TOKEN: "stack-relay-token", GH_INSTALLATION_ID: "321" });
  assert.equal(second.GH_AUTH_MODE, "relay");
  assert.equal(second.PROPR_GH_RELAY_TOKEN, "stack-relay-token");
  assert.equal(second.GH_INSTALLATION_ID, "321");
  assert.deepEqual(authModes(second), ["relay", "relay"]);

  // A forced enrollment on a later run binds its own installation again.
  const third = await deploy(app, { relay: true }, OAUTH_ENV, "gh");
  assert.equal(third.GH_AUTH_MODE, "relay");
  assert.equal(third.GH_INSTALLATION_ID, "9001");
});

test("an own App without GH_INSTALLATION_ID never pairs with the installation an earlier enrollment left", async () => {
  const app = flyApp();
  await deploy(app, {}, OAUTH_ENV, "gh");
  const before = { ...app.secrets };
  const { GH_INSTALLATION_ID: _drop, ...noInstallation } = OWN_APP_ENV;
  await assert.rejects(deploy(app, {}, noInstallation, "gh"), /no GH_INSTALLATION_ID/);
  assert.deepEqual(app.secrets, before, "nothing was uploaded");
});

test("a run without GitHub credentials leaves the earlier relay enrollment in charge", async () => {
  const app = flyApp();
  await deploy(app, {}, OAUTH_ENV, "gh");
  const second = await deploy(app, {}, OAUTH_ENV);
  assert.equal(second.GH_AUTH_MODE, "relay");
  assert.deepEqual(authModes(second), ["relay", "relay"]);
});

test("a hosted-relay redeploy needs only PROPR_ADMIN_USERS and maps a newly added Fly secret", async () => {
  const unexpectedEnrollment: FlyRelayDeps = {
    discoverInstallationId: async () => assert.fail("redeploy discovered an installation"),
    enrollRelayToken: async () => assert.fail("redeploy enrolled a token"),
  };
  for (const kind of ["machines-api", "flyctl"] as const) {
    const app = flyApp(kind);
    const flags = { agentRuntime: "sprites", legacyDocker: false, spritesToken: "" };
    const first = await deploy(app, flags, {}, "gh");
    assert.equal(first.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);
    assert.equal(first.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
    assert.equal(first.SPRITES_TOKEN, undefined);
    app.secrets.SPRITES_TOKEN = "added-directly-on-fly";

    let secretListings = 0;
    const secretNames = app.target.secretNames;
    app.target.secretNames = async (name) => {
      secretListings += 1;
      return secretNames(name);
    };
    const setSecrets = app.target.setSecrets;
    app.target.setSecrets = async (name, values) => {
      for (const key of ["PROPR_GH_RELAY_TOKEN", "PROPR_GH_RELAY_URL", FLY_HOSTED_RELAY_URL_SECRET]) {
        assert.equal(Object.hasOwn(values, key), false, `${kind} rewrote ${key}`);
      }
      await setSecrets(name, values);
    };

    const env = await deploy(app, flags, {}, undefined, unexpectedEnrollment);
    assert.equal(env.PROPR_GH_RELAY_TOKEN, first.PROPR_GH_RELAY_TOKEN);
    assert.equal(env.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);
    assert.equal(env.SPRITES_TOKEN, "added-directly-on-fly");
    assert.deepEqual(authModes(env), ["relay", "relay"]);
    assert.equal(secretListings, 1);
  }
});

test("an explicit hosted URL still works with the original Fly secret name", async () => {
  const app = flyApp();
  const envFile = { PROPR_GH_RELAY_URL: DEFAULT_PROPR_GH_RELAY_URL };
  await deploy(app, {}, envFile, "gh");
  assert.equal(app.secrets.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);
  const env = await deploy(app, {}, envFile);
  assert.equal(env.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
  assert.equal(env.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);
});

test("a Flyctl redeploy reuses a legacy device enrollment with no relay settings in the env file", async () => {
  const app = flyApp("flyctl");
  const retained = {
    GH_AUTH_MODE: "relay",
    GH_INSTALLATION_ID: "9001",
    GITHUB_EVENT_INTAKE_MODE: "routing_websocket",
    PROPR_ADMIN_USERS: "owner",
    PROPR_DEMO_MODE: "false",
    PROPR_GH_RELAY_TOKEN: "legacy-relay-token",
    PROPR_GH_RELAY_URL: DEFAULT_PROPR_GH_RELAY_URL,
    SESSION_SECRET: "legacy-session",
    SYSTEM_TASK_SECRET: "legacy-task",
    SPRITES_TOKEN: "legacy-sprites-token",
  };
  Object.assign(app.secrets, retained);
  const setSecrets = app.target.setSecrets;
  app.target.setSecrets = async (name, values) => {
    assert.deepEqual(Object.keys(values).sort(), ["GITHUB_EVENT_INTAKE_MODE", "PROPR_ADMIN_USERS", "PROPR_DEMO_MODE"]);
    await setSecrets(name, values);
  };
  const noEnrollment: FlyRelayDeps = {
    discoverInstallationId: async () => assert.fail("redeploy discovered an installation"),
    enrollRelayToken: async () => assert.fail("redeploy enrolled a token"),
  };

  const env = await deploy(app, { backend: "flyctl", legacyDocker: false }, {}, undefined, noEnrollment);

  assert.deepEqual(app.secrets, retained);
  for (const [name, value] of Object.entries(retained)) assert.equal(env[name], value, name);
  assert.deepEqual(authModes(env), ["relay", "relay"]);
});

test("a failed Machine deploy leaves hosted enrollment reusable on retry", async () => {
  const app = flyApp();
  const deployMachine = app.target.deploy;
  app.target.deploy = async () => { throw new Error("Machine deploy failed"); };
  await assert.rejects(deploy(app, {}, {}, "gh"), /Machine deploy failed/);

  app.target.deploy = deployMachine;
  const env = await deploy(app, {}, {});
  assert.equal(env.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
  assert.equal(env.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);
});

test("retained own App configuration blocks device sign-in for supplied and retained relay URLs", async () => {
  const app = flyApp();
  const first = await deploy(app, TUNNEL_FLAGS, OWN_APP_ENV, "gh");
  assert.equal(first.PROPR_WEB_AUTH_MODE, "connect");
  assert.equal(first.GH_AUTH_MODE, "app");
  assert.equal(first.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
  assert.equal(first.PROPR_GH_RELAY_URL, DEFAULT_PROPR_GH_RELAY_URL);

  const ensureApp = app.target.ensureApp;
  app.target.ensureApp = async () => assert.fail("unsafe redeploy reached app provisioning");
  const hostedUrl = { PROPR_GH_RELAY_URL: DEFAULT_PROPR_GH_RELAY_URL };
  await assert.rejects(deploy(app, {}, { ...hostedUrl, GH_AUTH_MODE: "app" }), /GH_AUTH_MODE=app disables GitHub device sign-in/);
  const invalidConfigs: Array<Record<string, string>> = [
    {},
    hostedUrl,
    { ...hostedUrl, GH_AUTH_MODE: "relay" },
    { ...hostedUrl, GH_INSTALLATION_ID: first.GH_INSTALLATION_ID },
    { ...hostedUrl, GH_APP_ID: first.GH_APP_ID },
    { PROPR_GH_RELAY_URL: "https://relay.example.com/v1", PROPR_GH_DEVICE_CLIENT_ID: "Iv23custom" },
  ];
  for (const envFile of invalidConfigs) {
    await assert.rejects(deploy(app, {}, envFile), /GH_INSTALLATION_ID may belong to your own GitHub App/);
  }

  app.target.ensureApp = ensureApp;
  const switched = await deploy(app, {}, { ...hostedUrl, GH_AUTH_MODE: "relay", GH_INSTALLATION_ID: "9001" });
  assert.equal(switched.PROPR_WEB_AUTH_MODE, undefined);
  assert.equal(switched.GH_AUTH_MODE, "relay");
  assert.equal(switched.GH_INSTALLATION_ID, "9001");
  assert.equal(switched.PROPR_GH_RELAY_TOKEN, first.PROPR_GH_RELAY_TOKEN);
});

test("relay enrollment replaces the retained own App mode and installation for device sign-in", async () => {
  const app = flyApp();
  await deploy(app, TUNNEL_FLAGS, OWN_APP_ENV, "gh");
  const switched = await deploy(app, { relay: true }, { GH_AUTH_MODE: "app" }, "gh");
  assert.equal(switched.PROPR_WEB_AUTH_MODE, undefined);
  assert.equal(switched.GH_AUTH_MODE, "relay");
  assert.equal(switched.GH_INSTALLATION_ID, "9001");
});

test("a migrated relay app can redeploy automatically with only administrator settings", async () => {
  const ownApp = { GH_APP_ID: "42", GH_INSTALLATION_ID: "777", HOST_GH_PRIVATE_KEY: "/keys/app.pem" };
  for (const kind of ["machines-api", "flyctl"] as const) {
    const app = flyApp(kind);
    const first = await deploy(app, TUNNEL_FLAGS, ownApp, "gh");
    assert.equal(first.GH_AUTH_MODE, "app");

    const migrated = await deploy(app, { relay: true }, {}, "gh");
    assert.equal(migrated.GH_APP_ID, first.GH_APP_ID);
    assert.equal(migrated.GH_AUTH_MODE, "relay");
    assert.equal(migrated.GH_INSTALLATION_ID, "9001");

    const before = { ...app.secrets };
    await assert.rejects(deploy(app, { relay: false }, {}, "gh"), /GH_INSTALLATION_ID may belong to your own GitHub App/);
    assert.deepEqual(app.secrets, before);

    const prepared = prepareFlyDeploy({ app: "my-propr", dryRun: true }, IMAGES, { PROPR_ADMIN_USERS: "owner" }, "gh", undefined, new Set(Object.keys(before)));
    assert.equal(prepared.browserAuth, "device");
    assert.equal(prepared.relayPlan.kind, "enroll");

    const lines: string[] = [];
    await assert.rejects(deploy(app, {}, {}, "gh", {
      ...relayDeps,
      async enrollRelayToken() { throw new Error("enrollment denied"); },
    }, (line) => lines.push(line)), /enrollment denied/);
    assert.deepEqual(app.secrets, before);
    assert.equal(lines.length, 0);

    const redeployed = await deploy(app, {}, {}, "gh", {
      ...relayDeps,
      async enrollRelayToken(client, { installationId }) {
        assert.equal(client.baseUrl, DEFAULT_PROPR_GH_RELAY_URL);
        assert.equal(installationId, migrated.GH_INSTALLATION_ID);
        return { token: "redeploy-relay-token", token_id: "redeploy-token-id" };
      },
    }, (line) => lines.push(line));
    assert.equal(redeployed.PROPR_GH_RELAY_TOKEN, "redeploy-relay-token");
    assert.equal(redeployed.GH_INSTALLATION_ID, migrated.GH_INSTALLATION_ID);
    assert.deepEqual(authModes(redeployed), ["relay", "relay"]);
    assert.match(lines.join("\n"), /After verifying sign-in, revoke the previous relay token/);

    const pinned = await deploy(app, {}, { GH_AUTH_MODE: "relay", GH_INSTALLATION_ID: migrated.GH_INSTALLATION_ID }, "gh");
    assert.equal(pinned.PROPR_GH_RELAY_TOKEN, redeployed.PROPR_GH_RELAY_TOKEN);
  }
});

test("automatic enrollment on a migrated operator relay uses its supplied URL", async () => {
  const app = flyApp();
  const relayUrl = "https://relay.example.com/v1";
  await deploy(app, { ...TUNNEL_FLAGS, relayUrl }, OWN_APP_ENV, "gh");
  const envFile = { PROPR_GH_RELAY_URL: relayUrl, PROPR_GH_DEVICE_CLIENT_ID: "Iv23custom" };
  const migrated = await deploy(app, { relay: true }, envFile, "gh");
  assert.equal(migrated.GH_AUTH_MODE, "relay");

  const { PROPR_GH_DEVICE_CLIENT_ID } = envFile;
  await assert.rejects(deploy(app, {}, { PROPR_GH_DEVICE_CLIENT_ID }, "gh"), /GH_INSTALLATION_ID may belong to your own GitHub App/);
  const redeployed = await deploy(app, {}, envFile, "gh", {
    ...relayDeps,
    async enrollRelayToken(client, { installationId }) {
      assert.equal(client.baseUrl, relayUrl);
      assert.equal(installationId, migrated.GH_INSTALLATION_ID);
      return { token: "operator-relay-token", token_id: "operator-token-id" };
    },
  });
  assert.equal(redeployed.PROPR_GH_RELAY_URL, relayUrl);
  assert.equal(redeployed.PROPR_GH_RELAY_TOKEN, "operator-relay-token");
  assert.deepEqual(authModes(redeployed), ["relay", "relay"]);
});

test("an operator relay URL takes precedence over the retained hosted URL", async () => {
  for (const uploadedDirectly of [true, false]) {
    const app = flyApp();
    await deploy(app, {}, {}, "gh");
    const customUrl = "https://relay.example.com/v1";
    const envFile: Record<string, string> = {};
    (uploadedDirectly ? app.secrets : envFile).PROPR_GH_RELAY_URL = customUrl;

    await assert.rejects(deploy(app, {}, envFile), /PROPR_GH_DEVICE_CLIENT_ID/);
    const env = await deploy(app, {}, { ...envFile, PROPR_GH_DEVICE_CLIENT_ID: "Iv23custom" });
    assert.equal(env.PROPR_GH_RELAY_URL, customUrl);
    assert.equal(env.PROPR_GH_DEVICE_CLIENT_ID, "Iv23custom");
  }
});

test("removing Connect from a deployment with a retained custom relay requires a device client ID", async () => {
  const app = flyApp();
  const customUrl = "https://relay.example.com/v1";
  const first = await deploy(app, { ...TUNNEL_FLAGS, relayUrl: customUrl }, {}, "gh");
  assert.equal(first.PROPR_WEB_AUTH_MODE, "connect");
  assert.equal(first.PROPR_GH_RELAY_URL, customUrl);
  assert.equal(first.PROPR_GH_DEVICE_CLIENT_ID, undefined);

  const connected = await deploy(app, TUNNEL_FLAGS, {});
  assert.equal(connected.PROPR_WEB_AUTH_MODE, "connect");
  assert.equal(connected.PROPR_GH_RELAY_URL, customUrl);

  const originalEnsureApp = app.target.ensureApp;
  app.target.ensureApp = async () => assert.fail("unsafe redeploy reached app provisioning");
  const invalidConfigs: Array<Record<string, string>> = [
    {},
    { PROPR_GH_RELAY_TOKEN: "local-token" },
    { PROPR_GH_DEVICE_CLIENT_ID: "changeme" },
  ];
  for (const envFile of invalidConfigs) {
    await assert.rejects(deploy(app, {}, envFile), /cannot verify.*PROPR_GH_RELAY_URL.*PROPR_GH_DEVICE_CLIENT_ID/s);
  }
  for (const key of ["PROPR_GH_RELAY_URL", "PROPR_GH_RELAY_TOKEN"]) {
    await assert.rejects(
      deploy(app, {}, { [key]: " ", PROPR_GH_DEVICE_CLIENT_ID: "Iv23custom" }),
      /cannot use device sign-in/,
    );
  }

  app.target.ensureApp = originalEnsureApp;
  const device = await deploy(app, {}, { PROPR_GH_DEVICE_CLIENT_ID: "Iv23custom" });
  assert.equal(device.PROPR_WEB_AUTH_MODE, undefined);
  assert.equal(device.PROPR_GH_RELAY_URL, customUrl);
  assert.equal(device.PROPR_GH_RELAY_TOKEN, first.PROPR_GH_RELAY_TOKEN);
  assert.equal(device.PROPR_GH_DEVICE_CLIENT_ID, "Iv23custom");
});

test("--relay rotates the Fly-only token and identifies the previous enrollment for revocation", async () => {
  const app = flyApp();
  await deploy(app, {}, {}, "gh");
  const lines: string[] = [];
  const env = await deploy(app, { relay: true }, {}, "gh", {
    ...relayDeps,
    enrollRelayToken: async () => ({ token: "replacement-secret", token_id: "replacement-id" }),
  }, (line) => lines.push(line));
  assert.equal(env.PROPR_GH_RELAY_TOKEN, "replacement-secret");
  const guidance = lines.join("\n");
  assert.match(guidance, /propr relay revoke/);
  assert.match(guidance, /fly:my-propr@/);
  assert.match(guidance, /Keep the new token replacement-id/);
  assert.ok(lines.every((line) => !line.includes("replacement-secret")));
});

test("redeploying an own-App app without new GitHub credentials keeps the App key wired into the Machine", async () => {
  const app = flyApp();
  const first = await deploy(app, {}, OWN_APP_ENV);
  assert.equal(first.GH_AUTH_MODE, "app");
  assert.equal(first.GH_PRIVATE_KEY_PATH, FLY_GH_PRIVATE_KEY_PATH);
  assert.deepEqual(authModes(first), ["app", "app"]);

  // OAuth browser sign-in only, no key file, no `propr login`: the earlier App stays in charge.
  const second = await deploy(app, {}, OAUTH_ENV);
  assert.equal(second.GH_AUTH_MODE, "app");
  assert.equal(second.GH_APP_ID, "42");
  assert.equal(second.GH_INSTALLATION_ID, "777");
  assert.equal(second.GH_PRIVATE_KEY_PATH, FLY_GH_PRIVATE_KEY_PATH, "the env still points at the key file");
  assert.deepEqual(app.appFiles(), [{ guest_path: FLY_GH_PRIVATE_KEY_PATH, secret_name: FLY_GH_PRIVATE_KEY_SECRET, mode: 0o400 }], "the key file is still declared");
  assert.deepEqual(authModes(second), ["app", "app"]);
});

test("a first deploy with only a base64 App key in the stack .env wires that key into the Machine", async () => {
  // No key file, no HOST_GH_PRIVATE_KEY: the .env carries the key the way an earlier upload stored it.
  const { HOST_GH_PRIVATE_KEY: _path, ...noKeyFile } = OWN_APP_ENV;
  const b64Env = { ...noKeyFile, [FLY_GH_PRIVATE_KEY_SECRET]: Buffer.from("-----BEGIN KEY-----\n").toString("base64") };
  const app = flyApp();
  const env = await deploy(app, {}, b64Env, "gh");
  assert.equal(env.GH_AUTH_MODE, "app");
  assert.equal(env.GH_INSTALLATION_ID, "777");
  assert.equal(env.GH_PRIVATE_KEY_PATH, FLY_GH_PRIVATE_KEY_PATH, "the env points at the key file");
  assert.deepEqual(app.appFiles(), KEY_FILE_DECLARATION, "the key file is declared from this run's upload");
  assert.equal(app.secrets[FLY_GH_PRIVATE_KEY_SECRET], b64Env[FLY_GH_PRIVATE_KEY_SECRET]);
  assert.deepEqual(authModes(env), ["app", "app"]);

  // The same .env on a Connect deploy keeps the own App for API auth with the key wired in.
  const connectApp = flyApp();
  const connectEnv = await deploy(connectApp, TUNNEL_FLAGS, b64Env, "gh");
  assert.equal(connectEnv.GH_AUTH_MODE, "app");
  assert.equal(connectEnv.GH_PRIVATE_KEY_PATH, FLY_GH_PRIVATE_KEY_PATH);
  assert.deepEqual(connectApp.appFiles(), KEY_FILE_DECLARATION);
});

test("a demo-mode app redeployed with a GitHub OAuth client leaves demo mode", async () => {
  const app = flyApp();
  const first = await deploy(app, {}, { PROPR_DEMO_MODE: "true" });
  assert.equal(parseTruthyEnvValue(first.PROPR_DEMO_MODE), true);

  // Demo mode has nothing to ingest: the passive intake keeps the daemon up without a relay token.
  assert.equal(first.GITHUB_EVENT_INTAKE_MODE, "direct_webhook");
  assert.equal(first.SESSION_SECRET, "s", "the app container sees the app secrets");

  // PROPR_DEMO_MODE dropped from the local .env; Fly still holds the earlier value.
  const second = await deploy(app, {}, OAUTH_ENV, "gh");
  assert.equal(second.PROPR_DEMO_MODE, "false");
  assert.equal(parseTruthyEnvValue(second.PROPR_DEMO_MODE), false, "the API no longer boots in demo mode");
  assert.equal(second.GH_OAUTH_CLIENT_ID, "Iv1.client");
  assert.equal(second.GITHUB_EVENT_INTAKE_MODE, "routing_websocket", "the enrolled relay token carries events");
});

test("secrets left by an earlier deploy stay visible to the app container", async () => {
  const app = flyApp();
  await deploy(app, {}, { ...OAUTH_ENV, ANTHROPIC_API_KEY: "sk-earlier" }, "gh");
  // The next run's .env no longer has the key; Fly still does, and the Machine must see it.
  const env = await deploy(app, {}, OAUTH_ENV, "gh");
  assert.equal(env.ANTHROPIC_API_KEY, "sk-earlier");
  assert.equal(env.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
});

test("a --no-relay deploy without GitHub credentials stops before uploading secrets", async () => {
  const app = flyApp();
  await assert.rejects(deploy(app, { relay: false }, OAUTH_ENV, "gh"), /no GitHub credentials, so its daemon could not start/);
  assert.deepEqual(app.secrets, {});
});

test("an explicit GH_AUTH_MODE without its credentials stops before uploading secrets, polling or not", async () => {
  for (const authMode of ["app", "relay"]) {
    for (const intake of [{}, { GITHUB_EVENT_INTAKE_MODE: "polling" }] as Record<string, string>[]) {
      const app = flyApp();
      const envFile = { ...OAUTH_ENV, ...intake, GH_AUTH_MODE: authMode };
      await assert.rejects(deploy(app, { relay: false }, envFile, "gh"), new RegExp(`GitHub auth mode ${authMode} on the Machine needs`));
      assert.deepEqual(app.secrets, {}, `${authMode} ${JSON.stringify(intake)}`);
    }
  }
  // The same App credentials left by an earlier deploy count: the redeploy goes ahead.
  const app = flyApp();
  await deploy(app, { relay: false }, OWN_APP_ENV);
  const again = await deploy(app, { relay: false }, { ...OAUTH_ENV, GH_AUTH_MODE: "app", GITHUB_EVENT_INTAKE_MODE: "polling" });
  assert.equal(again.GITHUB_EVENT_INTAKE_MODE, "polling");
  assert.deepEqual(authModes(again), ["app", "app"]);
});

test("an own GitHub App without a relay token polls, or takes direct webhooks with a webhook secret", async () => {
  const polling = await deploy(flyApp(), { relay: false }, OWN_APP_ENV);
  assert.equal(polling.GITHUB_EVENT_INTAKE_MODE, "polling");
  const webhook = await deploy(flyApp(), { relay: false }, { ...OWN_APP_ENV, GH_WEBHOOK_SECRET: "whsec" });
  assert.equal(webhook.GITHUB_EVENT_INTAKE_MODE, "direct_webhook");
  // Connect enrolls a relay token for sign-in, but the own App keeps API auth, so routing_websocket (relay auth only) is not picked.
  const connect = await deploy(flyApp(), TUNNEL_FLAGS, OWN_APP_ENV, "gh");
  assert.equal(connect.GH_AUTH_MODE, "app");
  assert.equal(connect.GITHUB_EVENT_INTAKE_MODE, "polling");
});

test("a demo-mode app redeployed with Connect leaves demo mode", async () => {
  const app = flyApp();
  await deploy(app, {}, { PROPR_DEMO_MODE: "true" });
  const second = await deploy(app, TUNNEL_FLAGS, {}, "gh");
  assert.equal(second.PROPR_DEMO_MODE, "false");
  assert.equal(parseTruthyEnvValue(second.PROPR_DEMO_MODE), false);
  assert.equal(second.PROPR_WEB_AUTH_MODE, "connect");
});

/** The daemon's boot check, under the auth mode the Machine env resolves to. */
function intakeErrors(env: Record<string, string>) {
  return authModes(env).flatMap((authMode) => validateIntakeModePrerequisites({
    intakeMode: env.GITHUB_EVENT_INTAKE_MODE as GithubEventIntakeMode,
    authMode,
    routingUrl: env.PROPR_ROUTING_URL,
    relayUrl: env.PROPR_GH_RELAY_URL,
    relayToken: env.PROPR_GH_RELAY_TOKEN,
    webhookSecret: env.GH_WEBHOOK_SECRET,
  }).errors);
}

test("an own App + Connect app redeployed with only an OAuth client keeps App auth and an intake that starts under it", async () => {
  const extras: Record<string, string>[] = [{}, { GH_WEBHOOK_SECRET: "whsec" }];
  for (const extra of extras) {
    const app = flyApp();
    const first = await deploy(app, TUNNEL_FLAGS, { ...OWN_APP_ENV, ...extra }, "gh");
    assert.equal(first.GH_AUTH_MODE, "app");
    assert.equal(first.PROPR_GH_RELAY_TOKEN, "shared-relay-token", "Connect sign-in got a relay token");
    assert.deepEqual(intakeErrors(first), []);

    // No App, no tunnel flags, no local login: GH_AUTH_MODE=app stays on Fly,
    // next to the relay token, so routing_websocket would fail the daemon.
    const second = await deploy(app, {}, OAUTH_ENV);
    assert.equal(second.GH_AUTH_MODE, "app");
    assert.deepEqual(authModes(second), ["app", "app"]);
    // GH_AUTH_MODE and the earlier intake cannot be read back: polling starts under either mode.
    assert.equal(second.GITHUB_EVENT_INTAKE_MODE, "polling");
    assert.deepEqual(intakeErrors(second), []);
  }
});

test("an own App + Connect app put into demo mode and back out does not keep the demo intake", async () => {
  const app = flyApp();
  // 1. Own App with Connect, no webhook secret: App auth, relay token, polling.
  const first = await deploy(app, TUNNEL_FLAGS, OWN_APP_ENV, "gh");
  assert.equal(first.GH_AUTH_MODE, "app");
  assert.equal(first.PROPR_GH_RELAY_TOKEN, "shared-relay-token");
  assert.equal(first.GITHUB_EVENT_INTAKE_MODE, "polling");
  assert.equal(first.GH_WEBHOOK_SECRET, undefined);

  // 2. Demo mode, no GitHub credentials, no local login: the demo pins
  // direct_webhook, and the App credentials and GH_AUTH_MODE=app stay on Fly.
  const demo = await deploy(app, {}, { PROPR_DEMO_MODE: "true" });
  assert.equal(parseTruthyEnvValue(demo.PROPR_DEMO_MODE), true);
  assert.equal(demo.GITHUB_EVENT_INTAKE_MODE, "direct_webhook");
  assert.equal(demo.GH_AUTH_MODE, "app");

  // 3. Only the OAuth client, no tunnel flags, no local login: demo mode is off,
  // GH_AUTH_MODE=app is unreadable, and there is still no webhook secret, so the
  // demo's direct_webhook would fail the daemon's boot check.
  const third = await deploy(app, {}, OAUTH_ENV);
  assert.equal(parseTruthyEnvValue(third.PROPR_DEMO_MODE), false);
  assert.deepEqual(authModes(third), ["app", "app"]);
  assert.equal(third.GITHUB_EVENT_INTAKE_MODE, "polling");
  assert.deepEqual(intakeErrors(third), []);
});

test("a demo deploy with a GitHub login and no shared-App installation skips relay enrollment", async () => {
  const noInstallation: FlyRelayDeps = {
    discoverInstallationId: async () => { throw new Error("no ProPR App installation found"); },
    enrollRelayToken: async () => { throw new Error("not expected"); },
  };
  const env = await deploy(flyApp(), {}, { PROPR_DEMO_MODE: "true" }, "gh", noInstallation);
  assert.equal(parseTruthyEnvValue(env.PROPR_DEMO_MODE), true);
  assert.equal(env.PROPR_GH_RELAY_TOKEN, undefined);
  assert.equal(env.GITHUB_EVENT_INTAKE_MODE, "direct_webhook");
  // An explicit --relay still enrolls, and fails here without an installation.
  await assert.rejects(deploy(flyApp(), { relay: true }, { PROPR_DEMO_MODE: "true" }, "gh", noInstallation), /no ProPR App installation found/);
});

test("a dry run selects the GitHub auth and intake a real first deploy sets, own App next to a relay token", async () => {
  const ownAppWithRelay = { ...OWN_APP_ENV, PROPR_GH_RELAY_TOKEN: "relay-token", GH_WEBHOOK_SECRET: "whsec" };
  const cases: Array<[string, Omit<DeployFlyOptions, "app">, Record<string, string>]> = [
    ["inferred intake", {}, ownAppWithRelay],
    ["explicit direct_webhook", {}, { ...ownAppWithRelay, GITHUB_EVENT_INTAKE_MODE: "direct_webhook" }],
    // Connect pins the relay URL next to the existing token.
    ["Connect", TUNNEL_FLAGS, ownAppWithRelay],
  ];
  for (const [label, flags, envFile] of cases) {
    const options = { app: "my-propr", legacyDocker: true, ...flags };
    const prepared = prepareFlyDeploy(options, IMAGES, { PROPR_ADMIN_USERS: "owner", ...envFile }, "gh", () => "-----BEGIN KEY-----\n");
    assert.equal(prepared.relayPlan.kind === "enroll", false, label);
    const generatedSecrets = { SESSION_SECRET: "s" };
    const dryRun = planFlyDryRunSecrets(prepared, generatedSecrets);

    const app = flyApp();
    const context = { githubToken: "gh", label: "fly:my-propr@h", generatedSecrets };
    await deployPreparedFly(prepared, options, app.target, context, () => {}, relayDeps);
    assert.deepEqual(dryRun.secrets, app.secrets, label);
    assert.equal(dryRun.secrets.GH_AUTH_MODE, "app", label);
    assert.equal(dryRun.secrets.GITHUB_EVENT_INTAKE_MODE, "direct_webhook", label);
    assert.deepEqual(intakeErrors(app.machineEnv()), [], label);
  }
});

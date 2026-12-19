import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDeployFly } from "../deployFly.js";

test("the deploy reads private token files, overrides stack values, and uploads only through the secret endpoint", async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), "propr-fly-token-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => dir);
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "PROPR_ADMIN_USERS=octocat\nPROPR_GH_DEVICE_CLIENT_ID=device-client\nPROPR_SPRITES_TOKEN=old-sprite\nPROPR_FLY_API_TOKEN=old-agent\n");
  const spritesTokenFile = join(dir, "private-sprites");
  const agentFlyTokenFile = join(dir, "private-agent");
  writeFileSync(spritesTokenFile, "fixture-sprite-never-print\n", { mode: 0o600 });
  writeFileSync(agentFlyTokenFile, "FlyV1 fixture-agent-never-print\n", { mode: 0o600 });
  const calls: Array<{ key: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const key = init.method + " " + new URL(url).pathname.replace("/v1/apps/my-propr", "");
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer fixture-control-plane");
    calls.push({ key, body: init.body ? JSON.parse(String(init.body)) : {} });
    switch (key) {
      case "GET ": return Response.json({});
      case "GET /secrets": return Response.json({ secrets: [{ name: "PROPR_GH_RELAY_TOKEN" }, { name: "PROPR_GH_RELAY_URL" }, { name: "PROPR_SPRITES_TOKEN" }] });
      case "GET /volumes": return Response.json([{ id: "vol_fixture", name: "propr_data", region: "iad", size_gb: 1 }]);
      case "POST /secrets": return Response.json({});
      case "GET /ip_assignments": return Response.json({ ips: [{ ip: "192.0.2.1" }, { ip: "2001:db8::1" }] });
      case "GET /machines": return Response.json([]);
      case "POST /machines": return Response.json({ id: "fixture-machine" });
      case "GET /machines/fixture-machine/wait": return Response.json({});
      default: assert.fail("Unexpected mocked request: " + key);
    }
  });
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  await runDeployFly({ app: "my-propr", backend: "api", token: "fixture-control-plane", envFile, spritesTokenFile, agentFlyTokenFile, idleShutdown: false });

  const upload = calls.find(({ key }) => key === "POST /secrets");
  assert.ok(upload);
  assert.equal((upload.body.values as Record<string, string>).PROPR_SPRITES_TOKEN, "fixture-sprite-never-print");
  assert.equal((upload.body.values as Record<string, string>).PROPR_FLY_API_TOKEN, "FlyV1 fixture-agent-never-print");
  const otherRequests = JSON.stringify(calls.filter(call => call !== upload));
  assert.doesNotMatch(otherRequests, /never-print/);
  assert.match(otherRequests, /"env_var":"PROPR_SPRITES_TOKEN"/);
  assert.match(otherRequests, /"env_var":"PROPR_FLY_API_TOKEN"/);
  assert.doesNotMatch(lines.join("\n"), /never-print|private-sprites|private-agent/);

  calls.length = 0;
  lines.length = 0;
  const out = join(dir, "dry-out");
  await runDeployFly({ app: "my-propr", backend: "api", token: "fixture-control-plane", envFile, out, spritesTokenFile, agentFlyTokenFile, dryRun: true, idleShutdown: false });
  assert.deepEqual(calls.map(call => call.key), ["GET ", "GET /secrets"]);
  assert.doesNotMatch(readFileSync(join(out, "propr-machine.json"), "utf8"), /never-print/);
  assert.doesNotMatch(lines.join("\n"), /never-print|private-sprites|private-agent/);
});

test("the deploy rejects a differently owned POSIX token file before contacting the backend", {
  skip: process.platform === "win32" || typeof process.geteuid !== "function",
}, async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), "propr-fly-token-owner-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "synthetic-token");
  writeFileSync(tokenFile, "fixture-owner-only\n", { mode: 0o600 });
  const { uid } = statSync(tokenFile);
  const posixProcess = process as NodeJS.Process & { geteuid: () => number };
  t.mock.method(posixProcess, "geteuid", () => uid + 1);
  const backend = t.mock.method(globalThis, "fetch", async () => assert.fail("backend contacted for an unowned file"));
  await assert.rejects(runDeployFly({ app: "fixture-app", backend: "api", token: "fixture-control-plane", spritesTokenFile: tokenFile }),
    /readable regular file private to your account/);
  assert.equal(backend.mock.callCount(), 0);
});

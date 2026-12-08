import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAgentTankBundled } from "./agentTankBundledCheck.js";

test("a stopped stack or an older backend adds no row", async () => {
  assert.deepEqual(await checkAgentTankBundled(async () => { throw new Error("ECONNREFUSED"); }), []);
  assert.deepEqual(await checkAgentTankBundled(async () => ({ mode: "bundled" })), []);
  assert.deepEqual(await checkAgentTankBundled(async () => ({ mode: "external", support: { supported: false, transports: [] } })), []);
});

test("bundled mode that cannot run its probe is a warning with the backend's reason", async () => {
  const reason = "Bundled Agent Tank runs its usage probe in a Docker container for the docker agent runtime, and no Docker daemon is reachable here.";
  const [row] = await checkAgentTankBundled(async () => ({ mode: "bundled", support: { supported: false, transports: [], reason } }));
  assert.equal(row.name, "Agent Tank (bundled)");
  assert.equal(row.status, "warn");
  assert.equal(row.detail, reason);
  assert.match(row.fix ?? "", /Sprites or Fly Machines/);
});

test("bundled mode names where the probe runs", async () => {
  const [row] = await checkAgentTankBundled(async () => ({ mode: "bundled", support: { supported: true, transports: ["sprites"] } }));
  assert.equal(row.status, "ok");
  assert.equal(row.detail, "usage probe runs on Sprites");
});

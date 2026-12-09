import assert from "node:assert/strict";
import { test } from "node:test";
import { FLY_PREVIOUS_IMAGE_METADATA_KEY, FLY_ROLE_METADATA_KEY, FLY_ROLLBACK_RESTORE_ENTRY, FLY_UPDATE_GUARD_ROLE, FLY_UPDATE_TOKEN_ENV, FlyUpdateApiError, buildFlyMachineRollbackSwitch, buildFlyRollbackRestoreAbort, flyRollbackRestorePlan, proprImageVersion, type FlyMachineImageUpdate, type FlyMachineSnapshot, type IdleBlocker } from "@propr/shared";
import { RestartInProgressError, runFlyUpdate, selectControlPlaneMachine, type FlyUpdateCliDeps } from "./flyUpdate.js";

/** The instance's restart hold lease. */
const HOLD_LEASE_MS = 5 * 60_000;
/** The digest the registry stub resolves every release tag to: an update deploys `tag@digest`. */
const DIGEST = `sha256:${"0b".repeat(32)}`;
const PINNED = `docker.io/propr/app:0.10.0@${DIGEST}`;

/** The digest the Machines API reports for the image the Machine runs (`image_ref.digest`), as Fly does. */
const RUNNING_DIGEST = `sha256:${"0c".repeat(32)}`;
/** The image an update records as the one to roll back to: the one the Machine ran, pinned to {@link RUNNING_DIGEST}. */
const RAN = `docker.io/propr/app:0.9.4@${RUNNING_DIGEST}`;

function controlPlane(image = "docker.io/propr/app:0.9.4", metadata: Record<string, string> = {}): FlyMachineSnapshot {
  const tag = /:([^/:@]+)(?:@sha256:[a-f0-9]+)?$/.exec(image)?.[1];
  return {
    id: "m-cp",
    region: "iad",
    state: "started",
    image_ref: { registry: "docker.io", repository: "propr/app", tag, digest: /@(sha256:[a-f0-9]{64})$/.exec(image)?.[1] ?? RUNNING_DIGEST },
    config: {
      containers: [
        { name: "redis", image: "redis:7-alpine" },
        { name: "app", image, secrets: [{ env_var: "SESSION_SECRET", name: "SESSION_SECRET" }] },
      ],
      metadata: { "propr-role": "control-plane", ...metadata },
    },
  };
}

function deps(overrides: Partial<FlyUpdateCliDeps> = {}, machine = controlPlane()) {
  const updates: Array<FlyMachineImageUpdate["body"]> = [];
  let healthCalls = 0;
  const log: string[] = [];
  const events: string[] = [];
  const value: FlyUpdateCliDeps = {
    listMachines: async () => [machine, { id: "agent-1", config: { image: "propr/agent:0.9.4" } }],
    updateMachine: async (_app, id, body) => { events.push("switch"); updates.push(body); machine.config = structuredClone(body.config); return { id, config: body.config }; },
    // As Fly runs it: a restore-only boot switches the Machine to the image it rolls back to.
    waitStarted: async () => {
      const plan = flyRollbackRestorePlan(machine.config);
      if (plan) machine.config = buildFlyMachineRollbackSwitch(machine, plan.toImage).body.config;
    },
    latestRelease: async () => ({ version: "0.10.0", releaseNotesUrl: "https://github.com/integry/propr/releases/tag/v0.10.0", publishedAt: null }),
    imageDigest: async () => DIGEST,
    shipsRollbackRestore: async () => true,
    healthVersion: async () => { healthCalls += 1; return healthCalls > 1 ? "0.10.0" : "0.9.4"; },
    healthy: async () => true,
    runningWork: async () => [],
    holdRestart: async () => { events.push("hold"); return { held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: [], release: async () => { events.push("release"); } }; },
    sleep: async () => {},
    log: (line) => log.push(line),
    ...overrides,
  };
  return { value, updates, log, events };
}

test("updates only the app container to the latest release and confirms /health", async () => {
  const d = deps();
  const result = await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.equal(result.toImage, PINNED);
  assert.equal(result.confirmed, true);
  const [body] = d.updates;
  assert.equal(body.skip_launch, false);
  const containers = body.config.containers as Array<{ name: string; image: string }>;
  assert.deepEqual(containers.map((c) => c.image), ["redis:7-alpine", PINNED]);
  assert.equal((body.config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], RAN);
  assert.ok(d.log.some((line) => line.includes("integry/propr `main`")), "explains the fly.toml pin");
});

test("deploys the digest the tag pointed to when checked, and records the digest the Machine runs (S1)", async () => {
  const running = `sha256:${"9f".repeat(32)}`;
  const machine = { ...controlPlane(), image_ref: { registry: "docker.io", repository: "propr/app", tag: "0.9.4", digest: running } };
  const d = deps({}, machine);
  const result = await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.equal(result.toImage, PINNED);
  assert.equal(result.fromImage, `docker.io/propr/app:0.9.4@${running}`);
  assert.equal((d.updates[0].config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], `docker.io/propr/app:0.9.4@${running}`,
    "a later --rollback returns to the bits that ran, whatever the tag points to by then");
});

test("refuses an update when the digest the Machine runs cannot be read, so a tag never becomes the rollback target (F35)", async () => {
  for (const image_ref of [null, { registry: "docker.io", repository: "propr/app", tag: "0.9.3", digest: `sha256:${"9f".repeat(32)}` }]) {
    const d = deps({}, { ...controlPlane(), image_ref });
    await assert.rejects(runFlyUpdate({ app: "my-propr", yes: true }, d.value), /could not be read from Fly.*fly machine update m-cp --image docker\.io\/propr\/app:0\.9\.4@<digest>/s);
    assert.deepEqual(d.events, [], "nothing was held or switched");
    assert.equal(d.updates.length, 0);
    // Also in a dry run: it would be refused the same way.
    await assert.rejects(runFlyUpdate({ app: "my-propr", dryRun: true }, d.value), /could not be read from Fly/);
  }
});

test("refuses a downgrade and a pre-release", async () => {
  await assert.rejects(runFlyUpdate({ app: "my-propr", version: "0.9.0" }, deps().value), /never downgrades/);
  await assert.rejects(runFlyUpdate({ app: "my-propr", version: "0.10.0-rc.1" }, deps().value), /not a stable ProPR release/);
});

test("refuses while work is running or unreadable, unless --yes", async () => {
  const released: string[] = [];
  const busyBlockers: IdleBlocker[] = [{ signal: "agent_runs", detail: "1 agent run in progress" }];
  const busyHold = { held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: busyBlockers, release: async () => { released.push("busy"); } };
  const busy = deps({ holdRestart: async () => busyHold });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, busy.value), /1 agent run in progress/);
  assert.equal(busy.updates.length, 0);
  assert.deepEqual(released, ["busy"], "a refusal lets held work start again");
  const unknown = deps({ holdRestart: async () => ({ held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: null, release: async () => {} }) });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, unknown.value), /--yes/);
  await runFlyUpdate({ app: "my-propr", yes: true }, busy.value);
  assert.equal(busy.updates.length, 1);
});

test("an earlier empty status does not authorize the restart: the hold reads work right before the switch", async () => {
  // The published status says nothing runs; a task started since. Only the hold's live read sees it.
  const d = deps({
    runningWork: async () => [],
    holdRestart: async () => ({ held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: [{ signal: "agent_runs", detail: "1 active agent run" }], release: async () => {} }),
  });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value), /1 active agent run/);
  assert.equal(d.updates.length, 0);

  // An instance that cannot hold new work back (older release, not signed in) needs --yes.
  const old = deps({ runningWork: async () => [], holdRestart: async () => null });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, old.value), /could not be held back[\s\S]*--yes/);
  assert.equal(old.updates.length, 0);
});

test("the hold is the last step before the switch and is kept for the restart; a refused switch releases it", async () => {
  const d = deps({ ensureUpdateTokenSecret: async () => "existing" });
  await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.deepEqual(d.events, ["hold", "switch"]);

  const refused = deps({ updateMachine: async () => { throw new FlyUpdateApiError(500, "Fly Machines API POST machine m-cp failed with HTTP 500"); } });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, refused.value), /HTTP 500/);
  assert.deepEqual(refused.events, ["hold", "release"]);
});

test("refuses a release whose image is not published", async () => {
  const d = deps({ imageDigest: async () => null });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value), /does not exist on Docker Hub/);
});

test("lists the update token secret on the app container when it is set", async () => {
  const d = deps({ ensureUpdateTokenSecret: async () => "created" });
  await runFlyUpdate({ app: "my-propr" }, d.value);
  const app = (d.updates[0].config.containers as Array<{ name: string; secrets?: Array<{ name: string }> }>).find((c) => c.name === "app");
  assert.deepEqual(app?.secrets?.map((s) => s.name), ["SESSION_SECRET", FLY_UPDATE_TOKEN_ENV]);
});

test("rollback restores the database in the newer image's restore-only boot, which then switches to the recorded image", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  const d = deps({ healthVersion: async () => "0.9.4", ensureUpdateTokenSecret: async () => "existing" }, machine);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.toImage, "docker.io/propr/app:0.9.4");
  assert.equal(result.confirmed, true);
  assert.deepEqual(d.events, ["hold", "switch"]);
  // Nothing is asked of 0.9.4 (it may predate all of this): 0.10.0 restarts in its restore-only boot first.
  const [boot] = d.updates;
  const app = (boot.config.containers as Array<Record<string, unknown>>).find((c) => c.name === "app");
  assert.equal(app?.image, "docker.io/propr/app:0.10.0");
  assert.deepEqual(app?.exec, ["node", FLY_ROLLBACK_RESTORE_ENTRY]);
  assert.equal(app?.files, undefined, "no token file: Fly decodes files[].secret_name as base64");
  assert.deepEqual(app?.secrets, [{ env_var: "SESSION_SECRET", name: "SESSION_SECRET" }, { env_var: FLY_UPDATE_TOKEN_ENV, name: FLY_UPDATE_TOKEN_ENV }], "the app-scoped secret, never the CLI's own token");
  assert.equal(flyRollbackRestorePlan(boot.config)?.tokenSecret, FLY_UPDATE_TOKEN_ENV);
  assert.equal(flyRollbackRestorePlan(boot.config)?.toImage, "docker.io/propr/app:0.9.4");
  const redis = (boot.config.containers as Array<Record<string, unknown>>).find((c) => c.name === "redis");
  assert.deepEqual(redis, { name: "redis", image: "redis:7-alpine" }, "Redis keeps running for the boot");
  // The switch that boot makes: the app's own config on 0.9.4, the previous-image record consumed.
  const switched = buildFlyMachineRollbackSwitch({ id: "m-cp", config: boot.config }, "docker.io/propr/app:0.9.4").body.config;
  const restoredApp = (switched.containers as Array<Record<string, unknown>>).find((c) => c.name === "app");
  assert.equal(restoredApp?.image, "docker.io/propr/app:0.9.4");
  assert.equal("exec" in (restoredApp ?? {}), false);
  assert.equal("files" in (restoredApp ?? {}), false);
  assert.deepEqual(restoredApp?.secrets, [{ env_var: "SESSION_SECRET", name: "SESSION_SECRET" }], "the container's own secrets come back");
  assert.equal(FLY_PREVIOUS_IMAGE_METADATA_KEY in (switched.metadata as Record<string, string>), false);
  assert.ok(d.log.some((line) => /restarts on 0\.10\.0 in a restore-only boot: if 0\.10\.0 migrated the database, the copy taken before it did is restored/.test(line)));
});

test("a rollback of a Machine Fly left stopped starts it after the update, so the restore-only boot runs (G6)", async () => {
  const machine = { ...controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" }), state: "stopped" };
  const starts: string[] = [];
  let startRefusals = 1;
  const d = deps({
    // The crash-looping instance answers nothing: no hold, hence --yes.
    holdRestart: async () => null,
    ensureUpdateTokenSecret: async () => "existing",
    // Like Fly: the update applies the config to the stopped Machine and leaves it stopped.
    updateMachine: async (_app, id, body) => { d.updates.push(body); machine.config = structuredClone(body.config); return { id, state: machine.state, config: body.config }; },
    startMachine: async (_app, id) => {
      starts.push(id);
      if (startRefusals > 0) { startRefusals -= 1; throw new FlyUpdateApiError(500, "Fly Machines API POST machine m-cp start failed with HTTP 500"); }
      machine.state = "started";
    },
    waitStarted: async () => {
      if (machine.state !== "started") throw new Error("Machine m-cp did not reach state \"started\" within 300s");
      const plan = flyRollbackRestorePlan(machine.config);
      if (plan) machine.config = buildFlyMachineRollbackSwitch(machine, plan.toImage).body.config;
    },
  }, machine);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true, yes: true }, d.value);
  assert.equal(result.confirmed, true);
  assert.deepEqual(starts, ["m-cp", "m-cp"], "a refused start is retried");
  assert.ok(flyRollbackRestorePlan(d.updates[0].config), "the restore-only boot was set up first");
  assert.ok(d.log.some((line) => /was stopped after the switch[\s\S]*started it so the restore-only boot runs/.test(line)));
});

test("a rollback of a running Machine does not start it", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  let starts = 0;
  const d = deps({ healthVersion: async () => "0.9.4", ensureUpdateTokenSecret: async () => "existing", startMachine: async () => { starts += 1; } }, machine);
  await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(starts, 0);
});

test("a rollback to a release older than the version in /health and the update endpoints is confirmed from the Machines API (F26)", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  let healthChecks = 0;
  // 0.9.4 predates both: /health answers without a version, and nothing else is asked of it.
  const d = deps({
    healthVersion: async () => null,
    healthy: async () => { healthChecks += 1; return true; },
    holdRestart: async () => { d.events.push("hold"); return { held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: [], release: async () => {} }; },
    ensureUpdateTokenSecret: async () => "existing",
  }, machine);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.confirmed, true);
  assert.ok(healthChecks > 0);
  assert.ok(d.log.some((line) => line.includes("now runs docker.io/propr/app:0.9.4")));
});

test("a rollback is not confirmed until the Machine runs the earlier image, is started and answers /health", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  let clock = 0;
  // Stuck in its restore-only boot: never switched.
  const stuck = deps({ waitStarted: async () => {}, healthVersion: async () => "0.9.4", now: () => (clock += 60_000), ensureUpdateTokenSecret: async () => "existing" }, machine);
  await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true }, stuck.value, 120_000), /did not come up on docker\.io\/propr\/app:0\.9\.4/);
  // Switched, but /health does not answer.
  const silent = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  const down = deps({ healthy: async () => false, now: () => (clock += 60_000), ensureUpdateTokenSecret: async () => "existing" }, silent);
  await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true }, down.value, 120_000), /did not come up/);
});

test("a rollback whose restore-only boot refused the database is reported as refused, not waited for", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  const d = deps({
    waitStarted: async () => { machine.config = buildFlyRollbackRestoreAbort(machine).config; },
    ensureUpdateTokenSecret: async () => "existing",
  }, machine);
  await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true }, d.value), /rollback to docker\.io\/propr\/app:0\.9\.4 was not made[\s\S]*back on docker\.io\/propr\/app:0\.10\.0[\s\S]*fly logs --app my-propr/);
});

test("rollback from an image without the restore-only boot is refused before anything changes", async () => {
  for (const ships of [false, null]) {
    const machine = controlPlane("docker.io/propr/app:0.9.4", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.3" });
    const d = deps({ shipsRollbackRestore: async () => ships, ensureUpdateTokenSecret: async () => "existing" }, machine);
    await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true, yes: true }, d.value),
      /restore-only boot a rollback runs first[\s\S]*Nothing was changed[\s\S]*propr deploy fly --update --app my-propr/);
    assert.deepEqual(d.events, [], String(ships));
    assert.deepEqual(d.updates, []);
  }
});

test("rollback without the app-scoped token secret is refused: the restore-only boot could not switch the Machine", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  for (const ensure of [undefined, async () => "unavailable" as const]) {
    const d = deps({ ensureUpdateTokenSecret: ensure }, machine);
    await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true, yes: true }, d.value), /needs the app-scoped deploy token secret PROPR_FLY_UPDATE_TOKEN/);
    assert.deepEqual(d.updates, []);
  }
});

test("a rollback whose request was not answered counts as made when the Machine shows its restore-only boot", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  const d = deps({
    healthVersion: async () => "0.9.4",
    ensureUpdateTokenSecret: async () => "existing",
    updateMachine: async (_app, _id, body) => { d.events.push("switch"); machine.config = structuredClone(body.config); throw new DOMException("timeout", "TimeoutError"); },
  }, machine);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.confirmed, true);
  assert.deepEqual(d.events, ["hold", "switch"], "the hold is kept for the restart");
});

test("a Machine that never reports the new version points at rollback", async () => {
  let clock = 0;
  const d = deps({ healthVersion: async () => null, now: () => (clock += 60_000) });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value, 120_000), /propr deploy fly --update --rollback --app my-propr/);
});

test("the control plane is found by role, or as the only ProPR Machine", () => {
  assert.equal(selectControlPlaneMachine([controlPlane()]).id, "m-cp");
  const untagged = { id: "m1", config: { image: "docker.io/propr/app:0.9.4" } };
  assert.equal(selectControlPlaneMachine([untagged, { id: "x", config: { image: "nginx" } }]).id, "m1");
  assert.throws(() => selectControlPlaneMachine([untagged, { ...untagged, id: "m2" }]), /--machine/);
  assert.throws(() => selectControlPlaneMachine([]), /No Machine/);
});

/** A dashboard launch's only Machine (no control-plane tag) after a UI update, and the rollback guard it started. */
function dashboardWithGuard() {
  const dashboard: FlyMachineSnapshot = {
    id: "m-dash",
    region: "iad",
    state: "started",
    config: {
      image: "docker.io/propr/app:0.10.0",
      services: [{ internal_port: 3000 }],
      metadata: { fly_process_group: "app", [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" },
    },
  };
  // As buildRollbackGuardMachine creates it: the previous app image, tagged as the guard.
  const guard: FlyMachineSnapshot = {
    id: "m-guard",
    region: "iad",
    config: {
      image: "docker.io/propr/app:0.9.4",
      services: [{ internal_port: 3000 }],
      metadata: { [FLY_ROLE_METADATA_KEY]: FLY_UPDATE_GUARD_ROLE, "propr-update-guard-for": "m-dash" },
    },
  };
  return { dashboard, guard };
}

test("an update's live rollback guard is never taken for the control plane", () => {
  const { dashboard, guard } = dashboardWithGuard();
  assert.equal(selectControlPlaneMachine([dashboard, guard]).id, "m-dash");
  assert.equal(selectControlPlaneMachine([guard, dashboard]).id, "m-dash");
  assert.throws(() => selectControlPlaneMachine([guard]), /No Machine/);
  // A tagged control plane is found the same way while a guard is up.
  assert.equal(selectControlPlaneMachine([controlPlane(), guard]).id, "m-cp");
});

test("--rollback reaches the dashboard Machine while the update's guard is still up", async () => {
  const { dashboard, guard } = dashboardWithGuard();
  const d = deps({ listMachines: async () => [dashboard, guard], healthVersion: async () => "0.9.4", ensureUpdateTokenSecret: async () => "existing" }, dashboard);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.machineId, "m-dash");
  assert.equal(result.toImage, "docker.io/propr/app:0.9.4");
  assert.equal(d.updates.length, 1);
});

test("--dry-run prints the update and rollback plans without creating a secret or updating the Machine", async () => {
  let secretCalls = 0;
  const d = deps({ ensureUpdateTokenSecret: async () => { secretCalls += 1; return "created"; } });
  const result = await runFlyUpdate({ app: "my-propr", dryRun: true }, d.value);
  assert.equal(result.toImage, PINNED);
  assert.equal(result.confirmed, false);
  assert.equal(d.updates.length, 0);
  assert.equal(secretCalls, 0);
  assert.ok(d.log.some((line) => line.startsWith("Would update Machine m-cp")));
  assert.ok(d.log.some((line) => /Dry run: Machine m-cp was not changed/.test(line)));

  const rollback = deps({ ensureUpdateTokenSecret: async () => { secretCalls += 1; return "created"; } }, controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" }));
  const rolled = await runFlyUpdate({ app: "my-propr", rollback: true, dryRun: true }, rollback.value);
  assert.equal(rolled.toImage, "docker.io/propr/app:0.9.4");
  assert.equal(rollback.updates.length, 0);
  assert.equal(secretCalls, 0);
});

test("--dry-run reports running work instead of refusing", async () => {
  const busy = deps({ runningWork: async () => [{ signal: "agent_runs", detail: "1 agent run in progress" }] });
  await runFlyUpdate({ app: "my-propr", dryRun: true }, busy.value);
  assert.equal(busy.updates.length, 0);
  assert.ok(busy.log.some((line) => line.includes("1 agent run in progress") && line.includes("--yes")));
});

test("another update's hold refuses the switch, even with --yes", async () => {
  const d = deps({ holdRestart: async () => { throw new RestartInProgressError("Another update or rollback is restarting the instance."); } });
  await assert.rejects(runFlyUpdate({ app: "my-propr", yes: true }, d.value), RestartInProgressError);
  assert.deepEqual(d.updates, []);
});

/** One Fly app shared by two CLI processes: the Machine they both update and the instance's one restart hold. */
function sharedApp(image = "docker.io/propr/app:0.9.4") {
  let machine = controlPlane(image);
  let held = false;
  const updates: Array<FlyMachineImageUpdate["body"]> = [];
  const client = (overrides: Partial<FlyUpdateCliDeps> = {}): FlyUpdateCliDeps => ({
    ...deps().value,
    listMachines: async () => [structuredClone(machine)],
    updateMachine: async (_app, id, body) => {
      updates.push(body);
      machine = { ...machine, config: structuredClone(body.config) };
      return { id, config: body.config };
    },
    // The restarted instance releases the hold at boot.
    waitStarted: async () => { held = false; },
    healthVersion: async () => (flyMachineVersion(machine)),
    holdRestart: async () => {
      if (held) throw new RestartInProgressError("Another update or rollback is restarting the instance.");
      held = true;
      return { held: true, expiresAt: Date.now() + HOLD_LEASE_MS, blockers: [], release: async () => { held = false; } };
    },
    ...overrides,
  });
  return { client, updates, machine: () => machine, held: () => held };
}

function flyMachineVersion(machine: FlyMachineSnapshot): string | null {
  const app = (machine.config?.containers as Array<{ name: string; image: string }>).find((c) => c.name === "app");
  return app ? proprImageVersion(app.image) : null;
}

test("two CLI updates: the one validated on a stale read cannot downgrade the Machine the other updated", async () => {
  const app = sharedApp();
  let resumeB!: () => void;
  const bChecked = new Promise<void>((resolve) => { resumeB = resolve; });
  let bAtRegistry!: () => void;
  const bWaiting = new Promise<void>((resolve) => { bAtRegistry = resolve; });
  // B read the Machine at 0.9.4 and validated 0.10.0, then waits on the registry while A installs 0.11.0.
  const b = runFlyUpdate({ app: "my-propr", version: "0.10.0" }, app.client({
    imageDigest: async () => { bAtRegistry(); await bChecked; return DIGEST; },
  }));
  await bWaiting;
  const a = await runFlyUpdate({ app: "my-propr", version: "0.11.0" }, app.client());
  assert.equal(a.toImage, `docker.io/propr/app:0.11.0@${DIGEST}`);
  assert.equal(app.held(), false, "A's restart released its hold");
  resumeB();

  await assert.rejects(b, /switched to docker\.io\/propr\/app:0\.11\.0[\s\S]*never downgrades/);
  assert.equal(app.updates.length, 1, "only A switched the Machine");
  assert.equal(flyMachineVersion(app.machine()), "0.11.0");
  assert.equal((app.machine().config?.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], RAN);
  assert.equal(app.held(), false, "B's refusal released its hold");
});

test("an update builds its switch and previous-image record from the Machine read after the hold", async () => {
  // Another update moved the Machine to 0.9.5 between this run's first read and its hold; 0.10.0 is still newer.
  const reads = [controlPlane("docker.io/propr/app:0.9.4"), controlPlane("docker.io/propr/app:0.9.5")];
  const d = deps({
    listMachines: async () => [reads.length > 1 ? reads.shift() as FlyMachineSnapshot : reads[0]],
    ensureUpdateTokenSecret: async () => "existing",
  });
  const result = await runFlyUpdate({ app: "my-propr", version: "0.10.0" }, d.value);
  assert.equal(result.fromImage, `docker.io/propr/app:0.9.5@${RUNNING_DIGEST}`);
  const [body] = d.updates;
  assert.equal((body.config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], `docker.io/propr/app:0.9.5@${RUNNING_DIGEST}`);
  const appContainer = (body.config.containers as Array<{ name: string; image: string; secrets?: Array<{ name: string }> }>).find((c) => c.name === "app");
  assert.equal(appContainer?.image, PINNED);
  assert.ok(appContainer?.secrets?.some((s) => s.name === FLY_UPDATE_TOKEN_ENV), "the token secret is listed on the fresh config too");
});

test("an update whose target was installed meanwhile changes nothing and releases its hold", async () => {
  const reads = [controlPlane("docker.io/propr/app:0.9.4"), controlPlane("docker.io/propr/app:0.10.0")];
  const d = deps({ listMachines: async () => [reads.length > 1 ? reads.shift() as FlyMachineSnapshot : reads[0]] });
  const result = await runFlyUpdate({ app: "my-propr", version: "0.10.0" }, d.value);
  assert.equal(result.toImage, PINNED);
  assert.deepEqual(d.updates, []);
  assert.deepEqual(d.events, ["hold", "release"]);
});

test("a rollback whose target changed since it was read is refused and releases its hold", async () => {
  // Read at 0.10.0 (previous 0.9.4); by the hold another update moved it to 0.11.0 (previous 0.10.0).
  const reads = [
    controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" }),
    controlPlane("docker.io/propr/app:0.11.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.10.0" }),
  ];
  const d = deps({ listMachines: async () => [reads.length > 1 ? reads.shift() as FlyMachineSnapshot : reads[0]], ensureUpdateTokenSecret: async () => "existing" });
  await assert.rejects(runFlyUpdate({ app: "my-propr", rollback: true }, d.value), /changed while the rollback was being prepared/);
  assert.deepEqual(d.updates, []);
  assert.deepEqual(d.events, ["hold", "release"]);
});

/** A restart hold with `leftMs` until it lapses, recorded in `d.events`. */
function holdWith(d: ReturnType<typeof deps>, leftMs: number, blockers: IdleBlocker[] = []) {
  d.events.push("hold");
  return { held: true, expiresAt: Date.now() + leftMs, blockers, release: async () => { d.events.push("release"); } };
}

test("a hold that lapsed (or is about to) while the Machine was read is taken, and work checked, again before the switch", async () => {
  const d = deps();
  const left = [10_000, HOLD_LEASE_MS];
  d.value.holdRestart = async () => holdWith(d, left.shift() as number);
  await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.deepEqual(d.events, ["hold", "release", "hold", "switch"]);

  // The second check sees work that started meanwhile.
  const busy = deps();
  const checks = [() => holdWith(busy, 10_000), () => holdWith(busy, HOLD_LEASE_MS, [{ signal: "agent_runs", detail: "1 active agent run" }])];
  busy.value.holdRestart = async () => (checks.shift() as () => ReturnType<typeof holdWith>)();
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, busy.value), /1 active agent run/);
  assert.deepEqual(busy.updates, []);
});

test("a hold that keeps lapsing before the switch refuses without --yes and changes nothing", async () => {
  const d = deps();
  d.value.holdRestart = async () => holdWith(d, 10_000);
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value), /could not be held back until the switch[\s\S]*--yes/);
  assert.deepEqual(d.updates, []);
  assert.deepEqual(d.events, ["hold", "release", "hold", "release", "hold", "release"]);
  await runFlyUpdate({ app: "my-propr", yes: true }, d.value);
  assert.equal(d.updates.length, 1);
});

const lostAnswer = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

test("a switch Fly applied but whose answer was lost is followed through, keeping the hold for the restart", async () => {
  let machine = controlPlane();
  const d = deps({ listMachines: async () => [structuredClone(machine)] });
  d.value.updateMachine = async (_app, _id, body) => {
    d.events.push("switch");
    d.updates.push(body);
    machine = { ...machine, config: structuredClone(body.config) };
    throw lostAnswer();
  };
  const result = await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.equal(result.toImage, PINNED);
  assert.equal(result.confirmed, true);
  assert.deepEqual(d.events, ["hold", "switch"]);
  assert.ok(d.log.some((line) => /did not answer the switch request[\s\S]*now runs docker\.io\/propr\/app:0\.10\.0/.test(line)));
});

test("a switch Fly never answered that the Machine does not show keeps the hold and says how to recover", async () => {
  for (const error of [lostAnswer(), new TypeError("fetch failed"), new FlyUpdateApiError(504, "Fly Machines API POST machine m-cp failed with HTTP 504")]) {
    const d = deps();
    d.value.updateMachine = async () => { d.events.push("switch"); throw error; };
    await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value), /did not confirm the switch[\s\S]*fly status --app my-propr[\s\S]*--update --rollback --app my-propr/);
    assert.deepEqual(d.events, ["hold", "switch"], "the hold stays: the Machine may still restart");
  }
});

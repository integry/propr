import assert from "node:assert/strict";
import { test } from "node:test";
import { FLY_PREVIOUS_IMAGE_METADATA_KEY, FLY_ROLE_METADATA_KEY, FLY_UPDATE_GUARD_ROLE, FLY_UPDATE_TOKEN_ENV, type FlyMachineImageUpdate, type FlyMachineSnapshot, type IdleBlocker } from "@propr/shared";
import { RestartInProgressError, runFlyUpdate, selectControlPlaneMachine, type FlyUpdateCliDeps } from "./flyUpdate.js";

function controlPlane(image = "docker.io/propr/app:0.9.4", metadata: Record<string, string> = {}): FlyMachineSnapshot {
  return {
    id: "m-cp",
    region: "iad",
    state: "started",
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
    updateMachine: async (_app, id, body) => { events.push("switch"); updates.push(body); return { id, config: body.config }; },
    waitStarted: async () => {},
    latestRelease: async () => ({ version: "0.10.0", releaseNotesUrl: "https://github.com/integry/propr/releases/tag/v0.10.0", publishedAt: null }),
    imageExists: async () => true,
    healthVersion: async () => { healthCalls += 1; return healthCalls > 1 ? "0.10.0" : "0.9.4"; },
    runningWork: async () => [],
    holdRestart: async () => { events.push("hold"); return { held: true, blockers: [], release: async () => { events.push("release"); } }; },
    sleep: async () => {},
    log: (line) => log.push(line),
    ...overrides,
  };
  return { value, updates, log, events };
}

test("updates only the app container to the latest release and confirms /health", async () => {
  const d = deps();
  const result = await runFlyUpdate({ app: "my-propr" }, d.value);
  assert.equal(result.toImage, "docker.io/propr/app:0.10.0");
  assert.equal(result.confirmed, true);
  const [body] = d.updates;
  assert.equal(body.skip_launch, false);
  const containers = body.config.containers as Array<{ name: string; image: string }>;
  assert.deepEqual(containers.map((c) => c.image), ["redis:7-alpine", "docker.io/propr/app:0.10.0"]);
  assert.equal((body.config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], "docker.io/propr/app:0.9.4");
  assert.ok(d.log.some((line) => line.includes("integry/propr `main`")), "explains the fly.toml pin");
});

test("refuses a downgrade and a pre-release", async () => {
  await assert.rejects(runFlyUpdate({ app: "my-propr", version: "0.9.0" }, deps().value), /never downgrades/);
  await assert.rejects(runFlyUpdate({ app: "my-propr", version: "0.10.0-rc.1" }, deps().value), /not a stable ProPR release/);
});

test("refuses while work is running or unreadable, unless --yes", async () => {
  const released: string[] = [];
  const busyBlockers: IdleBlocker[] = [{ signal: "agent_runs", detail: "1 agent run in progress" }];
  const busyHold = { held: true, blockers: busyBlockers, release: async () => { released.push("busy"); } };
  const busy = deps({ holdRestart: async () => busyHold });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, busy.value), /1 agent run in progress/);
  assert.equal(busy.updates.length, 0);
  assert.deepEqual(released, ["busy"], "a refusal lets held work start again");
  const unknown = deps({ holdRestart: async () => ({ held: true, blockers: null, release: async () => {} }) });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, unknown.value), /--yes/);
  await runFlyUpdate({ app: "my-propr", yes: true }, busy.value);
  assert.equal(busy.updates.length, 1);
});

test("an earlier empty status does not authorize the restart: the hold reads work right before the switch", async () => {
  // The published status says nothing runs; a task started since. Only the hold's live read sees it.
  const d = deps({
    runningWork: async () => [],
    holdRestart: async () => ({ held: true, blockers: [{ signal: "agent_runs", detail: "1 active agent run" }], release: async () => {} }),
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

  const refused = deps({ updateMachine: async () => { throw new Error("HTTP 500"); } });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, refused.value), /HTTP 500/);
  assert.deepEqual(refused.events, ["hold", "release"]);
});

test("refuses a release whose image is not published", async () => {
  const d = deps({ imageExists: async () => false });
  await assert.rejects(runFlyUpdate({ app: "my-propr" }, d.value), /does not exist on Docker Hub/);
});

test("lists the update token secret on the app container when it is set", async () => {
  const d = deps({ ensureUpdateTokenSecret: async () => "created" });
  await runFlyUpdate({ app: "my-propr" }, d.value);
  const app = (d.updates[0].config.containers as Array<{ name: string; secrets?: Array<{ name: string }> }>).find((c) => c.name === "app");
  assert.deepEqual(app?.secrets?.map((s) => s.name), ["SESSION_SECRET", FLY_UPDATE_TOKEN_ENV]);
});

test("rollback switches back to the recorded image", async () => {
  const machine = controlPlane("docker.io/propr/app:0.10.0", { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: "docker.io/propr/app:0.9.4" });
  const d = deps({ healthVersion: async () => "0.9.4" }, machine);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.toImage, "docker.io/propr/app:0.9.4");
  assert.equal(FLY_PREVIOUS_IMAGE_METADATA_KEY in (d.updates[0].config.metadata as Record<string, string>), false);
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
  const d = deps({ listMachines: async () => [dashboard, guard], healthVersion: async () => "0.9.4" }, dashboard);
  const result = await runFlyUpdate({ app: "my-propr", rollback: true }, d.value);
  assert.equal(result.machineId, "m-dash");
  assert.equal(result.toImage, "docker.io/propr/app:0.9.4");
  assert.equal(d.updates.length, 1);
});

test("--dry-run prints the update and rollback plans without creating a secret or updating the Machine", async () => {
  let secretCalls = 0;
  const d = deps({ ensureUpdateTokenSecret: async () => { secretCalls += 1; return "created"; } });
  const result = await runFlyUpdate({ app: "my-propr", dryRun: true }, d.value);
  assert.equal(result.toImage, "docker.io/propr/app:0.10.0");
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

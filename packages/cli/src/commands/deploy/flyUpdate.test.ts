/**
 * `propr deploy fly --update --channel dev` (#4119), with the Machines API and
 * the GitHub/Docker Hub lookups stubbed. Run with:
 * `npx tsx --test src/commands/deploy/flyUpdate.test.ts` (from packages/cli).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FLY_DEV_AGENT_IMAGE_ENV, type Ancestry, type ChannelLookups } from "@propr/shared";
import { findControlPlaneMachine, parseUpdateChannel, runFlyUpdate, runningBuildFromImage, type FlyUpdateMachine } from "./flyUpdate.js";

const RUNNING = "a".repeat(40);
const NEWER = "b".repeat(40);
const digest = (character: string) => `sha256:${character.repeat(64)}`;

function lookups(ancestry: Ancestry = "ahead"): ChannelLookups {
  return {
    latestDevBuild: async () => ({ sha: NEWER, tag: `dev-${NEWER}`, pushedAt: "2026-12-07T02:10:00Z" }),
    latestStableVersion: async () => "0.9.4",
    compare: async (base, head) => ({ status: ancestry, aheadBy: 3, behindBy: 0, url: `https://github.com/integry/propr/compare/${base}...${head}` }),
    digest: async repository => digest(repository.endsWith("/agent") ? "c" : "d"),
  };
}

function harness(image: string, options: { ancestry?: Ancestry; confirm?: boolean } = {}) {
  const machine: FlyUpdateMachine = {
    id: "m1", state: "started", region: "iad",
    config: { image, env: { KEEP: "1" }, metadata: { fly_process_group: "app" } },
  };
  const updates: Array<{ app: string; id: string; input: { region: string; config: unknown; skip_launch?: boolean } }> = [];
  const log: string[] = [];
  const confirmations: string[] = [];
  return {
    updates, log, confirmations,
    deps: {
      api: {
        listMachines: async () => [machine],
        updateMachine: async (app: string, id: string, input: { region: string; config: unknown; skip_launch?: boolean }) => { updates.push({ app, id, input }); },
      },
      lookups: lookups(options.ancestry),
      log: (line: string) => log.push(line),
      confirm: async (question: string) => { confirmations.push(question); return options.confirm ?? true; },
    },
  };
}

describe("propr deploy fly --update", () => {
  test("--channel dev pins the app and the matching agent image by digest", async () => {
    const run = harness("docker.io/propr/app:0.9.4");
    const result = await runFlyUpdate({ app: "my-propr", channel: "dev" }, run.deps);
    assert.equal(result.applied, true);
    assert.equal(run.confirmations.length, 1, "a dev build is confirmed");
    const config = run.updates[0].input.config as { image: string; env: Record<string, string>; metadata: unknown };
    assert.equal(config.image, `docker.io/propr/app:dev-${NEWER}@${digest("d")}`);
    assert.equal(config.env[FLY_DEV_AGENT_IMAGE_ENV], `docker.io/propr/agent:dev-${NEWER}@${digest("c")}`);
    assert.equal(config.env.KEEP, "1");
    assert.deepEqual(config.metadata, { fly_process_group: "app" });
    assert.equal(run.updates[0].input.skip_launch, false);
    assert.ok(run.log.some(line => line.includes("fly machine update m1 --app my-propr --image docker.io/propr/app:0.9.4")));
  });

  test("--version dev-<sha> selects the Development channel; --yes skips the prompt", async () => {
    const run = harness(`docker.io/propr/app:dev-${RUNNING}@${digest("e")}`);
    await runFlyUpdate({ app: "my-propr", version: `dev-${NEWER}`, yes: true }, run.deps);
    assert.equal(run.confirmations.length, 0);
    assert.equal((run.updates[0].input.config as { image: string }).image, `docker.io/propr/app:dev-${NEWER}@${digest("d")}`);
  });

  test("refuses dev → older stable and leaves the Machine alone", async () => {
    const run = harness(`docker.io/propr/app:dev-${RUNNING}@${digest("e")}`, { ancestry: "behind" });
    await assert.rejects(runFlyUpdate({ app: "my-propr", channel: "stable" }, run.deps), /migrations the release lacks/);
    assert.equal(run.updates.length, 0);
  });

  test("refuses a dev build that does not descend from the running one", async () => {
    const run = harness(`docker.io/propr/app:dev-${RUNNING}@${digest("e")}`, { ancestry: "diverged" });
    await assert.rejects(runFlyUpdate({ app: "my-propr", channel: "dev" }, run.deps), /does not descend/);
    assert.equal(run.updates.length, 0);
  });

  test("moving back to stable clears the dev agent override", async () => {
    const run = harness(`docker.io/propr/app:dev-${RUNNING}@${digest("e")}`);
    await runFlyUpdate({ app: "my-propr", channel: "stable" }, run.deps);
    const config = run.updates[0].input.config as { image: string; env: Record<string, string> };
    assert.equal(config.image, `docker.io/propr/app:0.9.4@${digest("d")}`);
    assert.equal(config.env[FLY_DEV_AGENT_IMAGE_ENV], undefined);
  });

  test("a declined prompt and --dry-run change nothing", async () => {
    const declined = harness("docker.io/propr/app:0.9.4", { confirm: false });
    await assert.rejects(runFlyUpdate({ app: "my-propr", channel: "dev" }, declined.deps), /cancelled/);
    const dry = harness("docker.io/propr/app:0.9.4");
    await runFlyUpdate({ app: "my-propr", channel: "dev", dryRun: true }, dry.deps);
    assert.equal(declined.updates.length + dry.updates.length, 0);
  });

  test("reads the running build from the Machine image and finds the control plane", () => {
    assert.deepEqual(runningBuildFromImage("propr/app:0.9.4"), { channel: "stable", version: "0.9.4" });
    assert.equal(runningBuildFromImage(`docker.io/propr/app:dev-${RUNNING}@${digest("e")}`).sha, RUNNING);
    assert.throws(() => runningBuildFromImage("registry.fly.io/my-propr:deployment-1"), /not a published propr\/app/);
    assert.throws(() => findControlPlaneMachine([]), /no Machine/);
    assert.equal(parseUpdateChannel(undefined, `dev-${NEWER}`), "dev");
    assert.equal(parseUpdateChannel(undefined, undefined), "stable");
    assert.throws(() => parseUpdateChannel("nightly", undefined), /--channel must be/);
  });
});

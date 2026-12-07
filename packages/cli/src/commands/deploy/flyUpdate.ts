/**
 * `propr deploy fly --update [--channel stable|dev] [--version X.Y.Z|dev-<sha>]`
 * (#4119): move the control-plane Machine to the latest release or the latest
 * nightly `main` build without an env file or a full redeploy.
 *
 * The same rules as Settings → Updates (packages/shared/src/flyUpdateChannel.ts):
 * moves that involve a dev build follow git ancestry, the image is pinned by
 * digest (`propr/app:dev-<sha>@sha256:…`, never `:dev`), and on Development
 * the matching `propr/agent:dev-<sha>` is recorded for Fly Machines runs.
 */

import {
  UPDATE_CHANNELS,
  machineConfigForPlan,
  parseStockImage,
  planChannelUpdate,
  type ChannelLookups,
  type ChannelUpdatePlan,
  type RunningBuild,
  type UpdatableMachineConfig,
  type UpdateChannel,
} from "@propr/shared";
import type { FlyMachine } from "./flyMachinesApi.js";

export interface FlyUpdateOptions {
  app: string;
  channel?: string;
  version?: string;
  yes?: boolean;
  dryRun?: boolean;
}

export interface FlyUpdateMachine extends Omit<FlyMachine, "config"> {
  config?: UpdatableMachineConfig & { metadata?: Record<string, string> };
}

export interface FlyUpdateApi {
  listMachines(app: string): Promise<FlyUpdateMachine[]>;
  updateMachine(app: string, machineId: string, input: { region: string; config: unknown; skip_launch?: boolean }): Promise<unknown>;
}

export interface FlyUpdateDeps {
  api: FlyUpdateApi;
  lookups: ChannelLookups;
  log: (line: string) => void;
  /** Asks the operator to confirm a development build; `--yes` skips it. */
  confirm: (question: string) => Promise<boolean>;
}

export interface FlyUpdateResult {
  plan: ChannelUpdatePlan;
  machineId: string;
  previousImage?: string;
  applied: boolean;
}

/** The control-plane Machine: the `app` process group, or the only Machine. */
export function findControlPlaneMachine(machines: FlyUpdateMachine[]): FlyUpdateMachine {
  const app = machines.filter(machine => machine.config?.metadata?.fly_process_group === "app");
  if (app.length === 1) return app[0];
  if (machines.length === 1) return machines[0];
  throw new Error(app.length > 1 || machines.length > 1
    ? "Found more than one control-plane Machine; ProPR runs on a single Machine"
    : "The app has no Machine to update; run propr deploy fly first");
}

/** What the Machine runs, from its stock image reference (`propr/app:0.9.4` or `propr/app:dev-<sha>@…`). */
export function runningBuildFromImage(image: string | undefined): RunningBuild {
  const identity = parseStockImage(image);
  if (identity?.repository === "propr/app" && identity.channel === "dev" && identity.sha) {
    return { channel: "dev", version: "", sha: identity.sha };
  }
  if (identity?.repository === "propr/app" && identity.channel === "stable" && identity.version) {
    return { channel: "stable", version: identity.version };
  }
  throw new Error(`The Machine runs ${image ?? "an unknown image"}, not a published propr/app release or dev build; redeploy with propr deploy fly first`);
}

export function parseUpdateChannel(channel: string | undefined, version: string | undefined): UpdateChannel {
  if (channel === undefined) return version?.startsWith("dev-") ? "dev" : "stable";
  if (!UPDATE_CHANNELS.includes(channel as UpdateChannel)) throw new Error(`--channel must be stable or dev (got "${channel}")`);
  return channel as UpdateChannel;
}

export function describeUpdatePlan(plan: ChannelUpdatePlan): string[] {
  const lines = [`Running:  ${plan.runningLabel}`, `Channel:  ${plan.channel === "dev" ? "Development (nightly main build)" : "Stable"}`];
  if (plan.targetLabel) lines.push(`Target:   ${plan.targetLabel}${plan.builtAt ? ` (built ${plan.builtAt})` : ""}`);
  if (typeof plan.aheadBy === "number" && plan.aheadBy > 0) lines.push(`Ahead:    ${plan.aheadBy} commit${plan.aheadBy === 1 ? "" : "s"}`);
  if (plan.compareUrl) lines.push(`Compare:  ${plan.compareUrl}`);
  if (plan.appImage) lines.push(`Image:    ${plan.appImage}`);
  if (plan.agentImage) lines.push(`Agent:    ${plan.agentImage} (Fly Machines runs)`);
  return lines;
}

export async function runFlyUpdate(options: FlyUpdateOptions, deps: FlyUpdateDeps): Promise<FlyUpdateResult> {
  const channel = parseUpdateChannel(options.channel, options.version);
  const machine = findControlPlaneMachine(await deps.api.listMachines(options.app));
  if (!machine.config) throw new Error(`Fly returned Machine ${machine.id} without its config`);
  const running = runningBuildFromImage(machine.config.image);
  const plan = await planChannelUpdate({ running, channel, ...(options.version ? { version: options.version } : {}) }, deps.lookups);
  for (const line of describeUpdatePlan(plan)) deps.log(line);
  const result: FlyUpdateResult = { plan, machineId: machine.id, previousImage: machine.config.image, applied: false };

  if (!plan.decision.allowed || !plan.appImage) {
    if (plan.decision.code === "already-running") {
      deps.log(plan.decision.message);
      return result;
    }
    throw new Error(plan.decision.message);
  }
  if (plan.decision.requiresConfirmation) {
    deps.log("");
    deps.log("Warning: development builds are unreleased. They run every migration merged to main, so you can only");
    deps.log("return to Stable when a release contains this build; you cannot move back to an older release.");
  }
  if (options.dryRun) {
    deps.log("Dry run: the Machine was not changed.");
    return result;
  }
  if (plan.decision.requiresConfirmation && !options.yes && !(await deps.confirm(`Update ${options.app} to ${plan.targetLabel}?`))) {
    throw new Error("Update cancelled");
  }

  await deps.api.updateMachine(options.app, machine.id, {
    region: machine.region,
    config: machineConfigForPlan(machine.config, plan),
    skip_launch: false,
  });
  result.applied = true;
  deps.log(`Updated Machine ${machine.id}; Fly restarts it with ${plan.appImage} and migrations run on boot.`);
  if (machine.config.image) deps.log(`Roll back with: fly machine update ${machine.id} --app ${options.app} --image ${machine.config.image}`);
  return result;
}

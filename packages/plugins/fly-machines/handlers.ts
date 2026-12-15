import {
  definePluginHandler,
  type PluginConnectionCheckInput, type PluginConnectionCheckResult,
  type PluginRunnerDestroyInput, type PluginRunnerListInput, type PluginRunnerListResult, type PluginRunnerProvisionInput,
  type PluginRunnerProvisionResult, type PluginRunnerStatusInput, type PluginRunnerStatusResult,
} from '@propr/shared';
import { checkDeployToken, destroyMachine, listMachines, machineStatus, provisionMachine } from './fly.js';

/**
 * Handlers of the Fly Machines runner provider (`contributes.runnerProviders`
 * `machine`, mode `ephemeral`): every exported function is a handler.
 *
 * - `provision` starts the agent image as a one-off Machine (no services,
 *   `restart: no`, `auto_destroy`) with the ephemeral runner's join token in
 *   its environment, and returns the Machine id at once.
 * - `status`, `destroy`, `list`: the Machine's state, its destruction, and the
 *   Machines whose metadata names this plugin and this instance.
 *
 * - `checkConnection`: the deploy token's `check`, run when it is saved: it
 *   lists this plugin's Machines in the app of each Fly Machine runner.
 *
 * No `price` handler: Fly publishes its compute rates on its pricing page,
 * but the Machines API returns none, and the plugin does not scrape the page.
 */
export const provision = definePluginHandler<PluginRunnerProvisionInput, PluginRunnerProvisionResult>((input, ctx) => provisionMachine(input, ctx));

export const status = definePluginHandler<PluginRunnerStatusInput, PluginRunnerStatusResult>((input, ctx) => machineStatus(input, ctx));

export const destroy = definePluginHandler<PluginRunnerDestroyInput, void>((input, ctx) => destroyMachine(input, ctx));

export const list = definePluginHandler<PluginRunnerListInput, PluginRunnerListResult>((input, ctx) => listMachines(input, ctx));

export const checkConnection = definePluginHandler<PluginConnectionCheckInput, PluginConnectionCheckResult>((input, ctx) => checkDeployToken(input, ctx));

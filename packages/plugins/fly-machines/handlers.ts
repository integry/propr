import {
  definePluginHandler,
  type PluginConnectionCheckInput, type PluginConnectionCheckResult,
  type PluginRunnerDestroyInput, type PluginRunnerDestroyReceipt, type PluginRunnerListInput, type PluginRunnerListResult, type PluginRunnerPriceInput, type PluginRunnerPriceResult, type PluginRunnerProvisionInput,
  type PluginRunnerProvisionResult, type PluginRunnerStatusInput, type PluginRunnerStatusResult,
} from '@propr/shared';
import { checkDeployToken, destroyMachine, listMachines, machinePrice, machineStatus, provisionMachine } from './fly.js';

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
 * - `price`: the hourly list price of the Machine's guest (CPU kind, CPUs,
 *   memory) in its region, from Fly's published prices built into the plugin
 *   (`FLY_PRICES` in fly.ts, with their source and date): the Machines API
 *   returns none. An operator rate (`propr runner rate`) replaces it.
 */
export const provision = definePluginHandler<PluginRunnerProvisionInput, PluginRunnerProvisionResult>((input, ctx) => provisionMachine(input, ctx));

export const status = definePluginHandler<PluginRunnerStatusInput, PluginRunnerStatusResult>((input, ctx) => machineStatus(input, ctx));

export const destroy = definePluginHandler<PluginRunnerDestroyInput, PluginRunnerDestroyReceipt | void>((input, ctx) => destroyMachine(input, ctx));

export const list = definePluginHandler<PluginRunnerListInput, PluginRunnerListResult>((input, ctx) => listMachines(input, ctx));

export const checkConnection = definePluginHandler<PluginConnectionCheckInput, PluginConnectionCheckResult>((input, ctx) => checkDeployToken(input, ctx));

export const price = definePluginHandler<PluginRunnerPriceInput, PluginRunnerPriceResult | null>(async input => machinePrice(input));

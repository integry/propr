import {
  definePluginHandler,
  type PluginRunnerDestroyInput, type PluginRunnerListInput, type PluginRunnerListResult, type PluginRunnerPriceInput, type PluginRunnerPriceResult,
  type PluginRunnerProvisionInput, type PluginRunnerProvisionResult, type PluginRunnerStatusInput, type PluginRunnerStatusResult,
  type PluginConnectionCheckInput, type PluginConnectionCheckResult, type PluginSettingOptions, type PluginSettingOptionsInput,
} from '@propr/shared';
import { checkApiToken, destroyServer, listServers, locationChoices, provisionServer, serverPrice, serverStatus, serverTypeChoices } from './hetzner.js';

/**
 * Handlers of the Hetzner Cloud runner provider (`contributes.runnerProviders`
 * `server`, mode `host`): every exported function is a handler.
 *
 * - `provisionServer` creates a stock Ubuntu server whose boot script
 *   (`bootScript.ts`) installs Docker, pulls the agent image and joins the
 *   instance with `propr runner join`; it returns the server id at once.
 * - `serverStatus`, `destroyServer`, `listServers`: the server's state, its
 *   deletion, and the servers labelled with this instance.
 * - `serverPrice`: the hourly price of a server type in a location, from the
 *   prices the API returns with server types.
 * - `locationOptions`, `serverTypeOptions`: the choices of the runner's
 *   Location and Server type settings.
 * - `checkConnection`: the API token's `check`, run when it is saved.
 */
export const provision = definePluginHandler<PluginRunnerProvisionInput, PluginRunnerProvisionResult>((input, ctx) => provisionServer(input, ctx));

export const status = definePluginHandler<PluginRunnerStatusInput, PluginRunnerStatusResult>((input, ctx) => serverStatus(input, ctx));

export const destroy = definePluginHandler<PluginRunnerDestroyInput, void>((input, ctx) => destroyServer(input, ctx));

export const list = definePluginHandler<PluginRunnerListInput, PluginRunnerListResult>((input, ctx) => listServers(input, ctx));

export const price = definePluginHandler<PluginRunnerPriceInput, PluginRunnerPriceResult | null>((input, ctx) => serverPrice(input, ctx));

export const locationOptions = definePluginHandler<PluginSettingOptionsInput, PluginSettingOptions>(async (_input, ctx) => ({ options: await locationChoices(ctx) }));

export const serverTypeOptions = definePluginHandler<PluginSettingOptionsInput, PluginSettingOptions>(async (_input, ctx) => ({ options: await serverTypeChoices(ctx) }));

export const checkConnection = definePluginHandler<PluginConnectionCheckInput, PluginConnectionCheckResult>((_input, ctx) => checkApiToken(ctx));

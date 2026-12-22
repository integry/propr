import type { Request, RequestHandler } from 'express';
import { OUTBOUND_WEBHOOK_PLUGIN_ID } from '@propr/shared';
import { changeChatWebhookDestination } from '../../core/src/plugins/chatWebhookDestinations.js';
import { changeOutboundWebhookEndpoint } from '../../core/src/plugins/outboundWebhookEndpoints.js';
import { currentRunnerProviderController, db } from '@propr/core';
import { PluginError, PluginStore } from '../../core/src/plugins/pluginStore.js';
import { loadPluginSettingOptions } from '../../core/src/plugins/pluginSettingOptions.js';
import type { RunPluginHandlerOptions } from '../../core/src/plugins/pluginHandlerRunner.js';
import { isDemoViewer } from '../demoMode.js';
import { refuseDemoViewer } from '../permissionGuards.js';
import { extensionOAuthUrls } from './extensionOAuthRoutes.js';

/**
 * The plugin routes' request wrapper: refuses the demo viewer, a missing user,
 * anyone but a durable administrator with `instance.manage_settings`, and a
 * mutation without the preflight-protected JSON contract; answers `no-store`
 * JSON, and a refusal as `{ error }` with the plugin error's status.
 */
export function pluginRouteHandler(store: PluginStore) {
  return (run: (req: Request, actor: string) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    // Plugins hold sealed per-installation secrets; the demo explains instead of reading them.
    if (isDemoViewer(req.authorization)) return refuseDemoViewer(req, res, next);
    try {
      if (!req.user?.id) throw new PluginError(401, 'Authentication required');
      if (req.authorization?.role !== 'admin' || !req.authorization.permissions.includes('instance.manage_settings')) throw new PluginError(403, 'Instance settings administration is required');
      if (req.method !== 'GET' && (req.get('X-ProPR-Plugins') !== '1' || !req.is('application/json'))) throw new PluginError(403, 'Plugin changes require the preflight-protected JSON contract');
      // Durable authority before any input is read; the store checks it again inside each write.
      await store.authorize(req.user.id);
      res.set('Cache-Control', 'no-store').json(await run(req, req.user.id));
    } catch (error) {
      res.status(error instanceof PluginError ? error.status : 400).json({ error: error instanceof PluginError ? error.message : 'Plugin operation unavailable or invalid' });
    }
  };
}

/**
 * Plugin installation state under `/api/instance/plugins/v1`. Every route,
 * reads included, needs a current durable administrator with
 * `instance.manage_settings`; mutations additionally need the
 * preflight-protected JSON contract (`X-ProPR-Plugins: 1`). Connection
 * secrets are write-only: no response carries them. `oauth` connections are
 * signed in through the extension OAuth module: the provider redirects to the
 * extension callback, which completes the sign-in as `oauth/complete` does.
 */
export function createPluginRoutes(store = new PluginStore(db), environment: NodeJS.ProcessEnv = process.env, database = db, runOptions: Omit<RunPluginHandlerOptions, 'database'> = {}) {
  const handle = pluginRouteHandler(store);
  const body = (req: Request, keys: string[], required: string[] = keys): Record<string, unknown> => {
    const value = req.body as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k)) || required.some(k => !Object.hasOwn(value, k))) throw new PluginError(400, 'Invalid plugin request');
    return value as Record<string, unknown>;
  };
  const id = (req: Request) => String(req.params.pluginId);
  const connection = (req: Request) => String(req.params.connectionName);
  const command = (req: Request) => String(req.params.commandName);
  const outboundOnly = (req: Request) => {
    if (id(req) !== OUTBOUND_WEBHOOK_PLUGIN_ID) throw new PluginError(404, 'Outbound webhook endpoints are not available for this plugin');
  };
  return {
    list: handle(async (_req, actor) => ({ plugins: await store.list(actor) })),
    get: handle(async (req, actor) => ({ plugin: await store.get(actor, id(req)) })),
    /** `acknowledgements` names the package servers whose secret variables the administrator confirmed are readable in the task container. */
    install: handle(async (req, actor) => ({ plugin: await store.install(actor, id(req), body(req, ['acknowledgements'], []).acknowledgements) })),
    updateSettings: handle(async (req, actor) => ({ plugin: await store.updateSettings(actor, id(req), body(req, ['settings']).settings) })),
    /** The choices of a setting with `optionsFrom`, from its handler (through `ctx.http`); refused (409) with the handler's message when it fails, for example before the service is connected. */
    settingOptions: handle(async req => loadPluginSettingOptions(database, id(req), String(req.params.settingKey), { environment, ...runOptions })),
    setRepositories: handle(async (req, actor) => ({ plugin: await store.setRepositories(actor, id(req), body(req, ['repositories']).repositories) })),
    /**
     * `value` sets the secret; `null` clears it. A token whose connection declares a `check` is verified first: refused (400)
     * with the check's reason when the service rejects it, saved with `check.status: 'unverified'` when it cannot be verified.
     */
    setConnection: handle(async (req, actor) => {
      const plugin = await store.setConnection(actor, id(req), String(req.params.connectionName), body(req, ['value']).value, { environment, ...runOptions });
      // A login or placement in this process sees a replaced provider token at once; the worker sees it on its next pass.
      await currentRunnerProviderController()?.pluginChanged(plugin.id).catch(() => undefined);
      return { plugin };
    }),
    createChatDestination: handle(async (req, actor) => ({
      plugin: await changeChatWebhookDestination(store, actor, id(req), { type: 'create', input: body(req, ['name', 'url']) }),
    })),
    removeChatDestination: handle(async (req, actor) => {
      body(req, []);
      return { plugin: await changeChatWebhookDestination(store, actor, id(req), { type: 'remove', id: String(req.params.destinationId) }) };
    }),
    createOutboundEndpoint: handle(async (req, actor) => {
      outboundOnly(req);
      return { plugin: await changeOutboundWebhookEndpoint(store, actor, { type: 'create', input: req.body }) };
    }),
    editOutboundEndpoint: handle(async (req, actor) => {
      outboundOnly(req);
      return { plugin: await changeOutboundWebhookEndpoint(store, actor, { type: 'edit', endpointId: String(req.params.endpointId), input: req.body }) };
    }),
    removeOutboundEndpoint: handle(async (req, actor) => {
      outboundOnly(req);
      body(req, []);
      return { plugin: await changeOutboundWebhookEndpoint(store, actor, { type: 'remove', endpointId: String(req.params.endpointId) }) };
    }),
    setEnabled: handle(async (req, actor) => ({ plugin: await store.setEnabled(actor, id(req), body(req, ['enabled']).enabled) })),
    approve: handle(async (req, actor) => ({ plugin: await store.approve(actor, id(req), body(req, ['acknowledgements'], []).acknowledgements) })),
    uninstall: handle(async (req, actor) => ({ plugin: await store.uninstall(actor, id(req), body(req, ['confirm']).confirm) })),
    /** Start the sign-in of an `oauth` connection, bound to this browser session; returns the provider's authorization URL. */
    startOAuth: handle(async (req, actor) => { body(req, [], []); return store.startOAuth(actor, id(req), connection(req), req.sessionID, extensionOAuthUrls(environment)); }),
    /** Complete it with the `state` and `code` the provider returned, in the session that started it. */
    completeOAuth: handle(async (req, actor) => {
      const query = body(req, ['state', 'code', 'error', 'iss'], ['state']);
      return { plugin: await store.completeOAuth(actor, id(req), connection(req), req.sessionID, query) };
    }),
    /** Configure (`{ clientId, clientSecret? }`) or clear (`null`) the pre-registered client of an `oauth` connection; the secret is write-only. */
    setOAuthClient: handle(async (req, actor) => ({ plugin: await store.setOAuthClient(actor, id(req), connection(req), body(req, ['client']).client) })),
    disconnectOAuth: handle(async (req, actor) => { body(req, [], []); return { plugin: await store.disconnectOAuth(actor, id(req), connection(req)) }; }),
    /** Switch "Allow this command to use write access" of a `needsWrite` command on (`true`) or off. */
    setCommandWrite: handle(async (req, actor) => ({ plugin: await store.setCommandWrite(actor, id(req), command(req), body(req, ['allowed']).allowed) })),
    /** Choose (a plugin id) or clear (`null`) which plugin a shared command name runs when several enabled plugins offer it. */
    setSharedCommandOwner: handle(async (req, actor) => ({ plugin: await store.setSharedCommandOwner(actor, id(req), command(req), body(req, ['owner']).owner) })),
  };
}

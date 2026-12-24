import type { Knex } from 'knex';
import {
  defaultPluginSettings, legacyWebhookEndpoint, legacyWebhookSlot, OUTBOUND_WEBHOOK_LEGACY_SLOTS,
  OUTBOUND_WEBHOOK_PLUGIN_ID, outboundWebhookConnection, PLUGIN_REPOSITORY_LIMIT, PLUGIN_REPOSITORY_PATTERN, PLUGIN_SECRET_PATTERN,
  PLUGIN_WEBHOOK_DESTINATION_ID, validatePluginSettings, pluginHttpsUrlHost, pluginHttpsUrlSettingProblem,
  type OutboundWebhookEndpoint, type OutboundWebhookEndpointInput, type OutboundWebhookEndpointList, type PluginManifest,
  type PluginSettingValues, type PluginView,
} from '@propr/shared';
import { sealExtensionSecrets } from '../extensions/privateSecrets.js';
import { pluginSecretIdentity } from './pluginCredentialGeneration.js';
import { pluginDestinationLimit } from './pluginDestinationLimit.js';
import { journalHead } from './pluginDeliveries.js';
import { pluginPublicHostProblem } from './pluginSettingHosts.js';
import { enableBlockers, installationRecord, PluginError, type PluginInstallationRow, type PluginSecretRow } from './pluginState.js';
import type { PluginStore } from './pluginStore.js';
import {
  nextPluginWebhookDestinationId, PLUGIN_WEBHOOK_DESTINATION_TABLE, publicWebhookDestination, storedWebhookDestinations,
} from './pluginWebhookDestinations.js';

const pluginId = OUTBOUND_WEBHOOK_PLUGIN_ID;
/** Unused numbered slots inherit the manifest defaults instead of freezing a
 * selection at install time. Other default settings still persist normally. */
export function pluginInstallationDefaults(manifest: PluginManifest): PluginSettingValues {
  const defaults = defaultPluginSettings(manifest.settings);
  if (manifest.id === pluginId) for (const slot of OUTBOUND_WEBHOOK_LEGACY_SLOTS) {
    const endpoint = legacyWebhookEndpoint(defaults, slot);
    if (!endpoint.url && !endpoint.repositories.length) delete defaults[`target${slot}Events`];
  }
  return defaults;
}
const exactList = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item));
const eventOptions = (manifest: PluginManifest) => [...new Set(manifest.contributes.subscriptions.map(subscription => subscription.on))];

function legacyViews(manifest: PluginManifest, settings: PluginSettingValues, hasSecret: (id: string) => boolean): OutboundWebhookEndpoint[] {
  const defaults = defaultPluginSettings(manifest.settings);
  return OUTBOUND_WEBHOOK_LEGACY_SLOTS.flatMap(slot => {
    const endpoint = legacyWebhookEndpoint({ ...defaults, ...settings }, slot);
    const hasSigningSecret = hasSecret(endpoint.id);
    // An untouched slot is not an endpoint. Keep partly configured legacy drafts.
    if (!endpoint.url && !hasSigningSecret && !endpoint.repositories.length &&
      exactList(endpoint.events, legacyWebhookEndpoint(defaults, slot).events)) return [];
    return [{ ...endpoint, hasSigningSecret }];
  });
}

export async function outboundWebhookEndpoints(db: Knex, manifest: PluginManifest, row: PluginInstallationRow, secrets: readonly PluginSecretRow[]): Promise<OutboundWebhookEndpointList> {
  const names = new Set(secrets.map(secret => secret.connection_name));
  const hasSecret = (id: string) => names.has(outboundWebhookConnection(id));
  const legacy = legacyViews(manifest, installationRecord(row).settings, hasSecret);
  const extended = (await storedWebhookDestinations(db, pluginId, Number(row.installed_at))).flatMap(stored => {
    const endpoint = publicWebhookDestination(stored);
    if (!endpoint) return [];
    const { id, url, events, repositories } = endpoint;
    return [{ id, url, events, repositories, hasSigningSecret: hasSecret(id) }];
  });
  return { endpoints: [...legacy, ...extended], eventOptions: eventOptions(manifest), limit: await pluginDestinationLimit(db, 'plugin_outbound_endpoint_limit') };
}

export async function outboundWebhookView(db: Knex, manifest: PluginManifest, row: PluginInstallationRow | undefined, secrets: readonly PluginSecretRow[]): Promise<Partial<PluginView>> {
  if (manifest.id !== pluginId || !row) return {};
  const endpoints = await outboundWebhookEndpoints(db, manifest, row, secrets);
  return { outboundWebhookEndpoints: endpoints, enableBlockers: enableBlockers(manifest, installationRecord(row), secrets, endpoints) };
}

export async function vetLegacyEndpointSettings(store: PluginStore, manifest: PluginManifest, row: PluginInstallationRow | undefined, settings: unknown) {
  if (!row || manifest.id !== pluginId) return;
  const proposed = validatePluginSettings(manifest.settings, settings);
  if (!proposed.ok) return;
  const { secrets } = await store.load(pluginId, store.database);
  await assertLegacyEndpointAdmission(store.database, { row, manifest, secrets }, { settings: proposed.settings });
}

// Older clients can still fill a numbered slot via ordinary settings or connection writes.
export async function assertLegacyEndpointAdmission(db: Knex, loaded: { row: PluginInstallationRow; manifest: PluginManifest; secrets: PluginSecretRow[] },
  change: { settings: PluginSettingValues } | { connection: string }) {
  const { row, manifest, secrets } = loaded;
  if (manifest.id !== pluginId) return;
  const previous = installationRecord(row).settings;
  const names = new Set(secrets.map(secret => secret.connection_name));
  const hasSecret = (id: string) => names.has(outboundWebhookConnection(id));
  const old = legacyViews(manifest, previous, hasSecret);
  const next = legacyViews(manifest, 'settings' in change ? change.settings : previous,
    id => hasSecret(id) || ('connection' in change && change.connection === outboundWebhookConnection(id)));
  if (!next.some(endpoint => !old.some(other => other.id === endpoint.id))) return;
  const list = await outboundWebhookEndpoints(db, manifest, row, secrets);
  if (list.endpoints.length - old.length + next.length > list.limit) throw new PluginError(409, `Add up to ${list.limit} endpoints`);
}

type Action = { type: 'create'; input: unknown } | { type: 'edit'; endpointId: string; input: unknown } | { type: 'remove'; endpointId: string };

function parseInput(manifest: PluginManifest, value: unknown, creating: boolean): OutboundWebhookEndpointInput {
  const invalid = () => new PluginError(400, 'An endpoint requires an HTTPS URL, event selection and repository list');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key => !['url', 'events', 'repositories', 'signingSecret'].includes(key))) throw invalid();
  const { url, events, repositories, signingSecret } = value as Record<string, unknown>;
  if (typeof url !== 'string' || url.length > 500) throw new PluginError(400, 'Endpoint URL must be at most 500 characters');
  const problem = pluginHttpsUrlSettingProblem({}, url);
  if (problem) throw new PluginError(400, `Endpoint URL ${problem}`);
  const options = eventOptions(manifest);
  if (!Array.isArray(events) || events.length > options.length || events.some(event => typeof event !== 'string' || !options.includes(event))) {
    throw new PluginError(400, 'Select events supported by this plugin');
  }
  if (!Array.isArray(repositories) || repositories.length > PLUGIN_REPOSITORY_LIMIT ||
      repositories.some(repo => typeof repo !== 'string' || repo.length > 255 || !PLUGIN_REPOSITORY_PATTERN.test(repo))) {
    throw new PluginError(400, `Choose up to ${PLUGIN_REPOSITORY_LIMIT} repositories in owner/repo format`);
  }
  if ((creating || signingSecret !== undefined) &&
      (typeof signingSecret !== 'string' || signingSecret.length < 32 || !PLUGIN_SECRET_PATTERN.test(signingSecret))) {
    throw new PluginError(400, 'Enter a signing secret of 32 to 4096 printable characters without spaces');
  }
  return {
    url, events: [...new Set(events as string[])], repositories: [...new Set((repositories as string[]).map(repo => repo.toLowerCase()))],
    ...(typeof signingSecret === 'string' ? { signingSecret } : {}),
  };
}

function requireInstallation(loaded: Awaited<ReturnType<PluginStore['load']>>) {
  if (!loaded.row || !loaded.manifest) throw new PluginError(409, 'Install Outbound webhooks first');
  return { row: loaded.row, manifest: loaded.manifest, secrets: loaded.secrets };
}

function writeLegacySettings(row: PluginInstallationRow, id: string, value: OutboundWebhookEndpointInput | null) {
  const slot = legacyWebhookSlot(id)!;
  const previous = { ...installationRecord(row).settings };
  // Do not materialize defaults for unrelated slots or persist a removed slot's
  // event defaults: on the next manifest expansion those would look like drafts.
  if (value) {
    previous[`target${slot}Url`] = value.url;
    previous[`target${slot}Events`] = value.events;
  } else {
    delete previous[`target${slot}Url`];
    delete previous[`target${slot}Events`];
  }
  if (value?.repositories.length) previous[`target${slot}Repositories`] = value.repositories;
  else delete previous[`target${slot}Repositories`];
  return { settings: JSON.stringify(previous) };
}

async function saveSigningSecret(trx: Knex, store: PluginStore, change: { actor: string; id: string; secret: string; now: number }) {
  const identity = await trx('extension_instance_identity').where({ id: 1 }).first('instance_id');
  if (!identity) throw new PluginError(503, 'Instance identity unavailable');
  const connection = outboundWebhookConnection(change.id);
  const sealed = sealExtensionSecrets({ value: change.secret }, pluginSecretIdentity(identity.instance_id, pluginId, connection), store.environment);
  await trx('plugin_secrets').insert({ plugin_id: pluginId, connection_name: connection, sealed, set_by: change.actor, set_at: change.now })
    .onConflict(['plugin_id', 'connection_name']).merge();
}

async function writeManagedDestination(trx: Knex, { row, id, now, type, value }: {
  row: PluginInstallationRow; id: string; now: number; type: Action['type']; value: OutboundWebhookEndpointInput | null;
}) {
  const rows = trx(PLUGIN_WEBHOOK_DESTINATION_TABLE);
  const identity = { plugin_id: pluginId, destination_id: id, installed_at: Number(row.installed_at) };
  if (!value) { await rows.where(identity).delete(); return; }
  const fields = { public_url: value.url, events: JSON.stringify(value.events), repositories: JSON.stringify(value.repositories) };
  if (type === 'create') {
    await rows.insert({ ...identity, created_at: now, start_seq: await journalHead(trx), ...fields });
  } else {
    await rows.where(identity).update(fields);
  }
}

/** One authorized mutation of an endpoint and its sealed connection. Never changes dispatch/cursor/delivery rows. */
export async function changeOutboundWebhookEndpoint(store: PluginStore, actor: string, action: Action) {
  await store.authorize(actor);
  const before = requireInstallation(await store.load(pluginId, store.database));
  const id = action.type === 'create' ? nextPluginWebhookDestinationId() : action.endpointId;
  if (!legacyWebhookSlot(id) && !PLUGIN_WEBHOOK_DESTINATION_ID.test(id)) throw new PluginError(404, 'Endpoint not found');
  const value = action.type === 'remove' ? null : parseInput(before.manifest, action.input, action.type === 'create');
  const initial = await outboundWebhookEndpoints(store.database, before.manifest, before.row, before.secrets);
  if (action.type === 'create' && initial.endpoints.length >= initial.limit) throw new PluginError(409, `Add up to ${initial.limit} endpoints`);
  const previous = initial.endpoints.find(endpoint => endpoint.id === id);
  const checked = Boolean(value && value.url !== previous?.url);
  if (value && checked) {
    const problem = await pluginPublicHostProblem('Endpoint URL', pluginHttpsUrlHost(value.url)!, store.hostLookup);
    if (problem) throw new PluginError(400, problem);
  }
  await store.database.transaction(async trx => {
    await store.authorize(actor, trx);
    const current = requireInstallation(await store.load(pluginId, trx));
    if (String(current.row.installed_at) !== String(before.row.installed_at)) throw new PluginError(409, 'The plugin was reinstalled. Refresh and try again');
    if (!await trx.schema.hasTable(PLUGIN_WEBHOOK_DESTINATION_TABLE)) throw new PluginError(503, 'Webhook endpoint storage is not ready yet');
    const list = await outboundWebhookEndpoints(trx, current.manifest, current.row, current.secrets);
    const existing = list.endpoints.find(endpoint => endpoint.id === id);
    if (action.type !== 'create' && !existing) throw new PluginError(404, 'Endpoint not found');
    if (action.type === 'create' && list.endpoints.length >= list.limit) throw new PluginError(409, `Add up to ${list.limit} endpoints`);
    if (value && !checked && existing?.url !== value.url) throw new PluginError(409, 'This endpoint changed. Refresh and try again');
    if (value && value.url !== existing?.url && list.endpoints.some(endpoint => endpoint.id !== id && pluginHttpsUrlHost(endpoint.url) &&
      new URL(endpoint.url).href === new URL(value.url).href)) throw new PluginError(409, 'That endpoint URL is already configured');

    const now = store.now();
    const settings = legacyWebhookSlot(id) ? writeLegacySettings(current.row, id, value) : {};
    if (!legacyWebhookSlot(id)) await writeManagedDestination(trx, { row: current.row, id, now, type: action.type, value });
    if (!value) await trx('plugin_secrets').where({ plugin_id: pluginId, connection_name: outboundWebhookConnection(id) }).delete();
    else if (value.signingSecret) await saveSigningSecret(trx, store, { actor, id, secret: value.signingSecret, now });
    await trx('plugin_installations').where({ plugin_id: pluginId }).update({ ...settings, updated_by: actor, updated_at: now });
    await trx('plugin_audit').insert({ plugin_id: pluginId, at: now, actor, action: 'update_settings', detail: JSON.stringify({ endpointId: id, endpointAction: action.type }) });
  });
  const { audit, ...view } = await store.get(actor, pluginId);
  void audit; // Mutations return the standard plugin view, not the detail audit trail.
  return view;
}

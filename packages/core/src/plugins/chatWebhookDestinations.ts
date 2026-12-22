import type { Knex } from 'knex';
import {
  CHAT_WEBHOOK_DEFAULT, CHAT_WEBHOOK_NAME_MAX, PLUGIN_CONNECTION_VALUE_PATTERN,
  PLUGIN_WEBHOOK_DESTINATION_ID, chatRepositoryMapping, defaultPluginSettings, isChatWebhookPlugin, pluginSecretUrlProblem,
  type ChatWebhookDestinationInput, type ChatWebhookDestinationList, type ChatWebhookRuntime, type PluginManifest, type PluginSettingValues,
} from '@propr/shared';
import { sealExtensionSecrets } from '../extensions/privateSecrets.js';
import { pluginSecretIdentity } from './pluginCredentialGeneration.js';
import { pluginDestinationLimit } from './pluginDestinationLimit.js';
import { journalHead } from './pluginDeliveries.js';
import { installationRecord, PluginError, type PluginInstallationRow, type PluginSecretRow } from './pluginState.js';
import { slackSetupBlockers } from './slackSetupReadiness.js';
import type { PluginStore } from './pluginStore.js';
import {
  nextPluginWebhookDestinationId, PLUGIN_WEBHOOK_DESTINATION_TABLE, storedWebhookDestinations,
  type PluginWebhookDestinationRow,
} from './pluginWebhookDestinations.js';

/** Each generated destination uses exactly the immutable, built-in provider policy of Default. */
export function chatWebhookPolicy(manifest: PluginManifest) {
  if (!isChatWebhookPlugin(manifest.id)) return;
  const connection = manifest.connections.find(c => c.name === CHAT_WEBHOOK_DEFAULT);
  return connection?.type === 'token' ? connection.secretUrl : undefined;
}

const isChatDestination = (row: PluginWebhookDestinationRow) => row.public_url === null && PLUGIN_WEBHOOK_DESTINATION_ID.test(row.destination_id);
const safeName = (value: string) => value.length <= CHAT_WEBHOOK_NAME_MAX && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .'’()&_-]*$/u.test(value);

export async function chatWebhookDestinations(db: Knex, pluginId: string, installedAt: number): Promise<ChatWebhookDestinationList> {
  const rows = await storedWebhookDestinations(db, pluginId, installedAt);
  const destinations = rows.filter(isChatDestination).map(row => ({ id: row.destination_id, name: row.display_name && safeName(row.display_name) ? row.display_name : 'Webhook destination' }));
  return { destinations, limit: await pluginDestinationLimit(db, 'plugin_chat_destination_limit') };
}

export async function chatWebhookView(db: Knex, manifest: PluginManifest, row: PluginInstallationRow | undefined, secrets: readonly PluginSecretRow[]) {
  if (!row || !chatWebhookPolicy(manifest)) return {};
  return { chatWebhookDestinations: await chatWebhookDestinations(db, manifest.id, Number(row.installed_at)),
    setupBlockers: await slackSetupBlockers(db, manifest, row, secrets) };
}

export async function chatWebhookRuntime(db: Knex, pluginId: string, installedAt: number): Promise<ChatWebhookRuntime[]> {
  const rows = await storedWebhookDestinations(db, pluginId, installedAt);
  return rows.filter(isChatDestination).flatMap(row => {
    const startSeq = Number(row.start_seq);
    return Number.isSafeInteger(startSeq) && startSeq >= 0 ? [{ id: row.destination_id, startSeq }] : [];
  });
}

interface ChatSendScope {
  manifest: PluginManifest;
  installedAt: number;
  id: string;
  repository: string;
  settings: Readonly<PluginSettingValues>;
}

const selectedKinds = (value: PluginSettingValues['events']) => JSON.stringify(Array.isArray(value) ? [...value].sort() : value);

function sameChatRoute(row: PluginInstallationRow, scope: ChatSendScope): boolean {
  const record = installationRecord(row);
  if (!record.enabled || record.repositories && !record.repositories.some(repo => repo.toLowerCase() === scope.repository.toLowerCase())) return false;
  const current = { ...defaultPluginSettings(scope.manifest.settings), ...record.settings };
  if (scope.manifest.id === 'slack' && current.mode === 'app') return false;
  const mapped = chatRepositoryMapping(current, scope.repository);
  return typeof mapped === 'string' && mapped.trim().toLowerCase() === scope.id
    && selectedKinds(current.events) === selectedKinds(scope.settings.events) && current.reviewThreshold === scope.settings.reviewThreshold;
}

/** A prepared send may finish only against its original named route, never a new destination or fallback. */
export async function currentChatWebhookRoute(db: Knex, scope: ChatSendScope): Promise<boolean> {
  const identity = { plugin_id: scope.manifest.id, installed_at: scope.installedAt };
  return db.transaction(async trx => {
    const row = await trx<PluginInstallationRow>('plugin_installations').where(identity).first();
    if (!row || !sameChatRoute(row, scope)) return false;
    return Boolean(await trx(PLUGIN_WEBHOOK_DESTINATION_TABLE).where({ ...identity, destination_id: scope.id }).whereNull('public_url').first('destination_id'));
  });
}

type Action = { type: 'create'; input: unknown } | { type: 'remove'; id: string };

function parseInput(manifest: PluginManifest, value: unknown): ChatWebhookDestinationInput {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'name' && key !== 'url')) {
    throw new PluginError(400, 'Enter a destination name and webhook URL');
  }
  const { name, url } = value as Record<string, unknown>;
  if (typeof name !== 'string' || name.length > CHAT_WEBHOOK_NAME_MAX || !safeName(name.trim())) throw new PluginError(400, `Enter a name of 1 to ${CHAT_WEBHOOK_NAME_MAX} characters, using letters, numbers, spaces or common punctuation`);
  const policy = chatWebhookPolicy(manifest);
  if (!policy) throw new PluginError(404, 'Addable chat webhooks are not available for this plugin');
  if (typeof url !== 'string' || !PLUGIN_CONNECTION_VALUE_PATTERN.test(url) || pluginSecretUrlProblem(policy, url)) {
    throw new PluginError(400, `Enter a valid HTTPS webhook URL on one of ${policy.hosts.join(', ')}`);
  }
  return { name: name.trim(), url };
}

function installed(loaded: Awaited<ReturnType<PluginStore['load']>>) {
  if (!loaded.manifest || !chatWebhookPolicy(loaded.manifest)) throw new PluginError(404, 'Addable chat webhooks are not available for this plugin');
  if (!loaded.row) throw new PluginError(409, 'Install the plugin first');
  return { manifest: loaded.manifest, installedAt: Number(loaded.row.installed_at) };
}

async function createDestination(trx: Knex, store: PluginStore, scope: { actor: string; pluginId: string; installedAt: number; id: string; now: number }, value: ChatWebhookDestinationInput) {
  const { actor, pluginId, installedAt, id, now } = scope;
  const list = await chatWebhookDestinations(trx, pluginId, installedAt);
  if (list.destinations.length >= list.limit) throw new PluginError(409, `Add up to ${list.limit} named webhook destinations`);
  const name = value.name.normalize('NFC').toLowerCase();
  if (list.destinations.some(destination => destination.name.normalize('NFC').toLowerCase() === name)) {
    throw new PluginError(409, 'Choose a destination name that is not already in use');
  }
  const identity = await trx('extension_instance_identity').where({ id: 1 }).first('instance_id');
  if (!identity) throw new PluginError(503, 'Instance identity unavailable');
  const sealed = sealExtensionSecrets({ value: value.url }, pluginSecretIdentity(identity.instance_id, pluginId, id), store.environment);
  await trx(PLUGIN_WEBHOOK_DESTINATION_TABLE).insert({
    plugin_id: pluginId, destination_id: id, installed_at: installedAt, created_at: now,
    start_seq: await journalHead(trx), public_url: null, display_name: value.name, events: '[]', repositories: '[]',
  });
  await trx('plugin_secrets').insert({ plugin_id: pluginId, connection_name: id, sealed, set_by: actor, set_at: now });
}

/** No replacement or ID reuse: moving a route to a new URL is an explicit mapping edit. URLs are never returned or audited. */
export async function changeChatWebhookDestination(store: PluginStore, actor: string, pluginId: string, action: Action) {
  await store.authorize(actor);
  if (!isChatWebhookPlugin(pluginId)) throw new PluginError(404, 'Addable chat webhooks are not available for this plugin');
  const before = installed(await store.load(pluginId, store.database));
  const id = action.type === 'create' ? nextPluginWebhookDestinationId() : action.id;
  if (!PLUGIN_WEBHOOK_DESTINATION_ID.test(id)) throw new PluginError(404, 'Webhook destination not found');
  await store.database.transaction(async trx => {
    await store.authorize(actor, trx);
    const current = installed(await store.load(pluginId, trx));
    if (current.installedAt !== before.installedAt) throw new PluginError(409, 'The plugin was reinstalled. Refresh and try again');
    if (!await trx.schema.hasTable(PLUGIN_WEBHOOK_DESTINATION_TABLE)) throw new PluginError(503, 'Webhook destination storage is not ready yet');
    const now = store.now();
    if (action.type === 'create') {
      await createDestination(trx, store, { actor, pluginId, installedAt: current.installedAt, id, now }, parseInput(current.manifest, action.input));
    } else {
      const removed = await trx(PLUGIN_WEBHOOK_DESTINATION_TABLE)
        .where({ plugin_id: pluginId, destination_id: id, installed_at: current.installedAt }).whereNull('public_url').delete();
      if (!removed) throw new PluginError(404, 'Webhook destination not found');
      await trx('plugin_secrets').where({ plugin_id: pluginId, connection_name: id }).delete();
    }
    await trx('plugin_installations').where({ plugin_id: pluginId }).update({ updated_at: now, updated_by: actor });
    await trx('plugin_audit').insert({ plugin_id: pluginId, at: now, actor, action: 'update_settings', detail: JSON.stringify({ destinationId: id, destinationAction: action.type }) });
  });
  const { audit, ...view } = await store.get(actor, pluginId);
  void audit; // Mutations return the standard plugin view, not the detail audit trail.
  return view;
}

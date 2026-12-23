import { pluginSecretIdentity, unsealPluginCredential } from './pluginCredentialGeneration.js';
import type { Knex } from 'knex';
import {
  OUTBOUND_WEBHOOK_PLUGIN_ID, PLUGIN_CONNECTION_VALUE_PATTERN, pluginTokenProblem, missingRequiredPluginSettings, pluginIdSchema,
  requiredPluginConnections, validatePluginSettings,
  type PluginAuditAction, type PluginAuditEvent, type PluginConnectionCheckState, type PluginConnectionRefusal, type PluginConnectionState, type PluginDetail, type PluginManifest, type PluginView,
} from '@propr/shared';
import logger from '../utils/logger.js';
import { DURABLE_ADMIN_REQUIRED } from '../extensions/extensionErrors.js';
import { sealExtensionSecrets, unsealExtensionSecrets } from '../extensions/privateSecrets.js';
import { officialPluginCatalog, type PluginCatalogSource } from './pluginCatalog.js';
import { ExtensionError, ExtensionLibraryStore } from '../extensions/extensionProfileStore.js';
import { extensionOAuth, type ExtensionOAuthUrls } from '../extensions/extensionOAuthStore.js';
import { discardOAuthConnectionsOf, oauthConnectionStates } from '../extensions/extensionOAuthState.js';
import { PluginContributions, oauthServersOf, pluginContributionViews, type PluginOAuthClient } from './pluginContributions.js';
import { pluginTemplateIds } from './pluginTemplates.js';
import { parseOAuthClient, parseRepositories } from './pluginStoreInput.js';
import { pluginSettingHostProblems } from './pluginSettingHosts.js';
import { checkPluginConnection, providerTokenRefusals, storedConnectionChecks, type PluginConnectionCheckOptions, type PluginConnectionCheckOutcome } from './pluginConnectionCheck.js';
import type { ExtensionLookup } from '../extensions/endpointPolicy.js';
import { deletePluginState } from './pluginStateStore.js';
import { liveProviderMachineCount } from '../runners/providers/runnerProviderMachines.js';
import { deletePluginDispatch, restartPluginDispatch } from './pluginDeliveries.js';
import { slackSetupBlockers } from './slackSetupReadiness.js';
import { chatWebhookView } from './chatWebhookDestinations.js';
import { assertLegacyEndpointAdmission, vetLegacyEndpointSettings, outboundWebhookEndpoints, outboundWebhookView, pluginInstallationDefaults } from './outboundWebhookEndpoints.js';
import { PLUGIN_WEBHOOK_DESTINATION_TABLE } from './pluginWebhookDestinations.js';
import { deletePluginWebhookKey } from './pluginWebhooks.js';
import { pluginCommandConflicts } from './pluginCommands.js';
import { deletePluginCommandSettings, pluginCommandSettingViews, setPluginCommandWrite, setPluginSharedCommandOwner } from './pluginCommandSettings.js';
import {
  PluginError, enableBlockers, installationRecord, nextAcknowledgements, parseAcknowledgements, pendingAcknowledgements, pendingPermissions, pluginView,
  type PluginInstallationRow, type PluginSecretRow,
} from './pluginState.js';

export { PluginError } from './pluginState.js';

const AUDIT_LIMIT = 50;
const SECRET_COLUMNS = ['plugin_id', 'connection_name', 'set_by', 'set_at'] as const;
/** A pre-registered OAuth client id, as the extension library accepts it. */

interface Loaded { manifest: PluginManifest | null; row: PluginInstallationRow | undefined; secrets: PluginSecretRow[] }
type Change = { action: PluginAuditAction; detail?: Record<string, unknown>; resetRepositories?: boolean; deactivateOnly?: boolean };
/** Run a library or OAuth operation; its refusals become plugin refusals with the same status and message. */
async function viaLibrary<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { throw error instanceof ExtensionError ? new PluginError(error.status, error.message) : error; }
}

/**
 * Installation state of plugins on this instance. Every method authorizes a
 * current durable instance administrator; connection secrets are sealed with
 * the extension private-secret mechanism and never returned. Every management
 * action is appended to `plugin_audit`. Every write also brings the plugin's
 * managed extension library items in line with it (`PluginContributions`),
 * in the same transaction.
 */
export class PluginStore {
  // eslint-disable-next-line max-params -- the database, environment, catalog, clock and contribution sync are injectable dependencies
  constructor(
    readonly database: Knex,
    readonly environment: NodeJS.ProcessEnv = process.env,
    readonly catalog: PluginCatalogSource = officialPluginCatalog,
    readonly now: () => number = Date.now,
    readonly contributions: PluginContributions = new PluginContributions(new ExtensionLibraryStore(database, environment)),
  ) {}
  get library(): ExtensionLibraryStore { return this.contributions.library; }
  /** The DNS lookup of the save-time URL setting check; tests replace it. */
  hostLookup: ExtensionLookup | undefined;

  async authorize(actor: string, database: Knex = this.database): Promise<void> {
    // Durable, uncached instance authority; no session or repository fallback.
    if (!/^[1-9][0-9]*$/.test(actor) || !(await database('instance_members').where({ github_user_id: actor, role: 'admin' }).first('github_user_id'))) throw new PluginError(403, DURABLE_ADMIN_REQUIRED);
  }
  private async instanceId(database: Knex): Promise<string> {
    const row = await database('extension_instance_identity').where({ id: 1 }).first('instance_id');
    if (!row) throw new PluginError(503, 'Instance identity unavailable');
    return row.instance_id as string;
  }
  private async manifests(): Promise<readonly PluginManifest[]> { return this.catalog(); }
  private static pluginId(id: unknown): string {
    const parsed = pluginIdSchema.safeParse(id);
    if (!parsed.success) throw new PluginError(404, 'Plugin not found');
    return parsed.data;
  }
  async load(id: string, database: Knex, allowMissing = false): Promise<Loaded> {
    const manifest = (await this.manifests()).find(m => m.id === id) ?? null;
    const row = await database('plugin_installations').where({ plugin_id: id }).first() as PluginInstallationRow | undefined;
    const secrets = row ? await database('plugin_secrets').where({ plugin_id: id }).select(...SECRET_COLUMNS) as PluginSecretRow[] : [];
    if (!manifest && !row && !allowMissing) throw new PluginError(404, 'Plugin not found');
    return { manifest, row, secrets };
  }
  private static installed(loaded: Loaded): PluginInstallationRow {
    if (!loaded.row) throw new PluginError(409, 'The plugin is not installed');
    return loaded.row;
  }
  private static current(loaded: Loaded): PluginManifest {
    if (!loaded.manifest) throw new PluginError(409, 'The plugin is no longer in this ProPR version\'s registry; it can only be disabled or uninstalled');
    return loaded.manifest;
  }
  // eslint-disable-next-line max-params -- the transaction, plugin, action, actor and detail are explicit audit inputs
  private async audit(trx: Knex, pluginId: string, action: PluginAuditAction, actor: string, detail: Record<string, unknown> = {}): Promise<void> {
    await trx('plugin_audit').insert({ plugin_id: pluginId, action, actor, at: this.now(), detail: JSON.stringify(detail) });
    logger.info({ pluginId, action, actor }, '[plugins] Plugin management action');
  }
  /**
   * One management write: authorizes inside the transaction, runs `change`,
   * records the audit event and returns the plugin's new state.
   */
  private async write(actor: string, id: unknown, change: (trx: Knex.Transaction, loaded: Loaded, pluginId: string) => Promise<Change>): Promise<PluginView> {
    const pluginId = PluginStore.pluginId(id);
    await this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      const { action, detail, resetRepositories, deactivateOnly } = await change(trx, await this.load(pluginId, trx), pluginId);
      await this.applyContributions(trx, pluginId, actor, { resetRepositories, deactivateOnly });
      await this.audit(trx, pluginId, action, actor, detail);
    });
    return this.view(pluginId, await this.load(pluginId, this.database, true));
  }
  /** Sync the plugin's managed library items with its installation as it is now inside `trx`. */
  private async applyContributions(trx: Knex.Transaction, pluginId: string, actor: string, options: { resetRepositories?: boolean; deactivateOnly?: boolean } = {}): Promise<void> {
    const loaded = await this.load(pluginId, trx, true);
    const connections: Record<string, string> = {}; const oauthClients: Record<string, PluginOAuthClient> = {};
    // A disable keeps the managed items' credentials as they are and decrypts nothing, so it works under a mismatched encryption root.
    if (!options.deactivateOnly) {
      const types = new Map(loaded.manifest?.connections.map(c => [c.name, c.type]) ?? []);
      for (const secret of loaded.secrets) {
        const type = types.get(secret.connection_name);
        if (type === 'token') {
          const value = await this.connectionSecret(pluginId, secret.connection_name, trx);
          if (value) connections[secret.connection_name] = value;
        } else if (type === 'oauth') {
          const client = await this.oauthClient(pluginId, secret.connection_name, trx);
          if (client) oauthClients[secret.connection_name] = client;
        }
      }
    }
    await viaLibrary(() => this.contributions.sync(trx, { pluginId, manifest: loaded.manifest, record: loaded.row ? installationRecord(loaded.row) : null, connections, oauthClients, actor, resetRepositories: options.resetRepositories ?? false, deactivateOnly: options.deactivateOnly ?? false }));
  }
  /** The state view with OAuth connection states and the managed items and templates the plugin contributes. */
  private async view(pluginId: string, { manifest, row, secrets }: Loaded, library?: Awaited<ReturnType<ExtensionLibraryStore['head']>>['snapshot'], templateIds?: Map<string, Map<string, string>>): Promise<PluginView> {
    const raw = pluginView(pluginId, manifest, row, secrets);
    if (!manifest) return raw;
    const { setupBlockers = [], ...chat } = await chatWebhookView(this.database, manifest, row, secrets);
    const view = { ...raw, ...await outboundWebhookView(this.database, manifest, row, secrets), ...chat };
    view.enableBlockers.push(...setupBlockers);
    // A disabled plugin whose command another enabled plugin has cannot be enabled: say so before the attempt.
    const base = row && !row.enabled ? { ...view, enableBlockers: [...view.enableBlockers, ...await this.commandConflicts(pluginId, manifest, this.database)] } : view;
    const snapshot = library ?? (await this.library.head()).snapshot;
    const ids = templateIds ?? pluginTemplateIds(await this.manifests());
    const checks = row ? await storedConnectionChecks(this.database, pluginId, manifest, base.connections) : new Map<string, PluginConnectionCheckState>();
    const refusals = row ? await providerTokenRefusals(this.database, pluginId, manifest, base.connections) : new Map<string, PluginConnectionRefusal>();
    const connections = [];
    for (const status of base.connections) {
      const servers = status.type === 'oauth' && row ? oauthServersOf(manifest, pluginId, snapshot, status.name) : [];
      const check = checks.get(status.name);
      const refused = refusals.get(status.name);
      if (!servers.length) { connections.push({ ...status, ...(check && { check }), ...(refused && { refused }) }); continue; }
      const states = Object.values(await oauthConnectionStates(this.database, snapshot.instanceId, servers));
      const state: PluginConnectionState = states.every(s => s === 'connected') ? 'connected' : states.includes('needs_sign_in') ? 'needs_sign_in' : 'not_connected';
      connections.push({ ...status, state });
    }
    return {
      ...base, connections, contributions: pluginContributionViews(manifest, pluginId, row ? snapshot : null, ids.get(pluginId) ?? new Map(), Boolean(row?.enabled)),
      commands: await pluginCommandSettingViews(this.database, manifest, await this.manifests()),
    };
  }
  /** Commands of `manifest` that a built-in command or another enabled plugin already has: enabling it is refused while there are any. */
  private async commandConflicts(pluginId: string, manifest: PluginManifest | null, database: Knex): Promise<string[]> {
    if (!manifest?.contributes.commands.length) return [];
    const rows = await database('plugin_installations').where({ enabled: true }).whereNot({ plugin_id: pluginId }).select('plugin_id') as { plugin_id: string }[];
    const manifests = await this.manifests();
    return pluginCommandConflicts(manifest, rows.flatMap(row => manifests.filter(m => m.id === row.plugin_id)));
  }
  /** Columns every update sets. A write with nothing awaiting approval also moves the installed version to the current manifest. */
  private touched(actor: string, loaded: Loaded): Record<string, unknown> {
    const update: Record<string, unknown> = { updated_by: actor, updated_at: this.now() };
    if (loaded.manifest && loaded.row) {
      const record = installationRecord(loaded.row);
      if (!pendingPermissions(loaded.manifest, record.grantedPermissions).length && !pendingAcknowledgements(loaded.manifest, record.acknowledgements).length) update.manifest_version = loaded.manifest.version;
    }
    return update;
  }

  /** Every plugin of the registry plus installed plugins an upgrade removed from it, with state. */
  async list(actor: string): Promise<PluginView[]> {
    await this.authorize(actor);
    const manifests = await this.manifests();
    const rows = await this.database('plugin_installations').select() as PluginInstallationRow[];
    const secrets = await this.database('plugin_secrets').select(...SECRET_COLUMNS) as PluginSecretRow[];
    const ids = [...manifests.map(m => m.id), ...rows.map(r => r.plugin_id).filter(id => !manifests.some(m => m.id === id)).sort()];
    const { snapshot } = await this.library.head(); const templateIds = pluginTemplateIds(manifests);
    const views: PluginView[] = [];
    for (const id of ids) views.push(await this.view(id, { manifest: manifests.find(m => m.id === id) ?? null, row: rows.find(r => r.plugin_id === id), secrets: secrets.filter(s => s.plugin_id === id) }, snapshot, templateIds));
    await this.authorize(actor);
    return views;
  }
  /** One plugin: manifest, state, settings, connection states, pending approvals and its newest audit events. */
  async get(actor: string, id: unknown): Promise<PluginDetail> {
    await this.authorize(actor);
    const pluginId = PluginStore.pluginId(id);
    const view = await this.view(pluginId, await this.load(pluginId, this.database));
    const audit = await this.auditEvents(pluginId);
    await this.authorize(actor);
    return { ...view, audit };
  }
  private async auditEvents(pluginId: string): Promise<PluginAuditEvent[]> {
    const rows = await this.database('plugin_audit').where({ plugin_id: pluginId }).orderBy('id', 'desc').limit(AUDIT_LIMIT).select('action', 'actor', 'at', 'detail');
    return rows.map(row => ({ action: row.action, actor: row.actor, at: Number(row.at), detail: JSON.parse(row.detail || '{}') }));
  }

  /** Install a registry plugin, disabled, with its default settings and its manifest's permissions granted. */
  async install(actor: string, id: unknown, acknowledgementsInput?: unknown): Promise<PluginView> {
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const manifest = PluginStore.current(loaded);
      if (loaded.row) throw new PluginError(409, 'The plugin is already installed');
      const acknowledged = parseAcknowledgements(acknowledgementsInput, manifest);
      const now = this.now();
      const acknowledgements = nextAcknowledgements(manifest, {}, acknowledged, actor, now);
      await trx('plugin_installations').insert({
        plugin_id: pluginId, manifest_version: manifest.version, enabled: false,
        settings: JSON.stringify(pluginInstallationDefaults(manifest)), repositories: null,
        granted_permissions: JSON.stringify([...manifest.permissions]), acknowledgements: JSON.stringify(acknowledgements),
        installed_by: actor, installed_at: now, updated_by: actor, updated_at: now,
      });
      // Event subscriptions start at the journal's current end: history is not replayed.
      await restartPluginDispatch(trx, pluginId, now, now);
      return { action: 'install', detail: { version: manifest.version, permissions: [...manifest.permissions], acknowledged: Object.keys(acknowledgements) } };
    });
  }

  /** Replace the settings, validated against the current manifest's settings schema. */
  async updateSettings(actor: string, id: unknown, settings: unknown): Promise<PluginView> {
    await this.vetSettingHosts(actor, id, settings);
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const row = PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const result = validatePluginSettings(manifest.settings, settings);
      if (!result.ok) throw new PluginError(400, result.errors.join('; '));
      await assertLegacyEndpointAdmission(trx, { row, manifest, secrets: loaded.secrets }, { settings: result.settings });
      const missing = missingRequiredPluginSettings(manifest.settings, result.settings);
      if (row.enabled && missing.length) throw new PluginError(409, `Required settings cannot be removed while the plugin is enabled: ${missing.join(', ')}`);
      const previous = installationRecord(row).settings;
      const changed = [...new Set([...Object.keys(previous), ...Object.keys(result.settings)])].filter(key => JSON.stringify(previous[key]) !== JSON.stringify(result.settings[key])).sort();
      await trx('plugin_installations').where({ plugin_id: pluginId }).update({ settings: JSON.stringify(result.settings), ...this.touched(actor, loaded) });
      return { action: 'update_settings', detail: { changed } };
    });
  }

  /**
   * Refuse new or changed URL settings (named by `outboundHostsFromSettings`)
   * whose host does not resolve to public addresses only. Runs before the write
   * transaction, as it waits on DNS, and only for an administrator.
   */
  private async vetSettingHosts(actor: string, id: unknown, settings: unknown): Promise<void> {
    const pluginId = PluginStore.pluginId(id);
    const manifest = (await this.manifests()).find(m => m.id === pluginId);
    if (!manifest?.outboundHostsFromSettings.length) return;
    await this.authorize(actor);
    const row = await this.database('plugin_installations').where({ plugin_id: pluginId }).first() as PluginInstallationRow | undefined;
    await vetLegacyEndpointSettings(this, manifest, row, settings);
    const problems = await pluginSettingHostProblems(manifest, settings, row ? installationRecord(row).settings : {}, this.hostLookup);
    if (problems.length) throw new PluginError(400, problems.join('; '));
  }

  /** Limit the plugin to repositories (`owner/repo`); `null` or an empty list means all repositories. */
  async setRepositories(actor: string, id: unknown, repositories: unknown): Promise<PluginView> {
    const limit = parseRepositories(repositories);
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      PluginStore.installed(loaded);
      await trx('plugin_installations').where({ plugin_id: pluginId }).update({ repositories: limit ? JSON.stringify(limit) : null, ...this.touched(actor, loaded) });
      return { action: 'set_repositories', detail: { repositories: limit }, resetRepositories: true };
    });
  }

  /**
   * Set (a string) or clear (`null`) a `token` or `signing_secret` connection. The value is sealed and never returned.
   *
   * A `token` whose manifest entry names a `check` handler is first verified
   * against the service with the new value (`checkPluginConnection`): when
   * the service clearly rejects it (the check says `refused`, typically HTTP
   * 401 or 403) nothing is stored and the save is refused with the check's
   * reason; when the check cannot tell (the service is unreachable, the
   * check timed out or there is nothing to check against yet) the value is
   * stored and the connection shows the check as `unverified` with its
   * reason. The outcome is recorded in the `set_connection` audit event.
   */
  // eslint-disable-next-line max-params -- the actor, plugin, connection, value and check run options are explicit inputs
  async setConnection(actor: string, id: unknown, name: unknown, value: unknown, checkOptions: PluginConnectionCheckOptions = {}): Promise<PluginView> {
    if (value !== null && (typeof value !== 'string' || !PLUGIN_CONNECTION_VALUE_PATTERN.test(value))) throw new PluginError(400, 'A connection secret is 1 to 4096 printable characters on one line, with no space before or after it');
    const check = value === null ? null : await this.checkConnection(actor, id, name, value, checkOptions);
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const row = PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const connection = manifest.connections.find(c => c.name === name);
      if (!connection) throw new PluginError(404, 'Connection not found');
      if (connection.type === 'oauth') throw new PluginError(400, 'An OAuth connection is connected through its sign-in, not with a value');
      const problem = value === null ? null : connection.type === 'token' ? pluginTokenProblem(connection, value) : (value.includes(' ') ? `The ${connection.label} must not contain spaces` : null);
      if (problem) throw new PluginError(400, problem);
      if (value === null) {
        if (row.enabled && requiredPluginConnections(manifest).includes(connection.name)) throw new PluginError(409, `Connection ${connection.name} is required while the plugin is enabled; disable it first`);
        // A disabled plugin still destroys its machines with this connection: clearing it would leave them billing.
        const machines = await liveProviderMachineCount(trx, pluginId);
        if (machines > 0) throw new PluginError(409, `The plugin still has ${machines} runner machine(s) up, and destroying them needs connection ${connection.name}; wait until they are destroyed (Runners page), then clear it`);
        await trx('plugin_secrets').where({ plugin_id: pluginId, connection_name: connection.name }).delete();
        await trx('plugin_installations').where({ plugin_id: pluginId }).update(this.touched(actor, loaded));
        return { action: 'clear_connection', detail: { connection: connection.name } };
      }
      await assertLegacyEndpointAdmission(trx, { row, manifest, secrets: loaded.secrets }, { connection: connection.name });
      const sealed = sealExtensionSecrets({ value }, pluginSecretIdentity(await this.instanceId(trx), pluginId, connection.name), this.environment);
      await trx('plugin_secrets').insert({ plugin_id: pluginId, connection_name: connection.name, sealed, set_by: actor, set_at: this.now() })
        .onConflict(['plugin_id', 'connection_name']).merge();
      await trx('plugin_installations').where({ plugin_id: pluginId }).update(this.touched(actor, loaded));
      // A refused check never reaches here; its reason never holds the value (the check's run redacts it).
      const checked = check && check.status !== 'refused' ? { check: { status: check.status, ...(check.reason ? { reason: check.reason } : {}) } } : {};
      return { action: 'set_connection', detail: { connection: connection.name, type: connection.type, ...checked } };
    });
  }

  /**
   * Verify a new token value with the connection's `check` handler before the
   * write: outside the write transaction, as it waits on the service, and only
   * for an administrator. Null when there is nothing to check (no such token
   * connection, no check declared, or a value the write refuses anyway).
   * Throws the refusal when the service rejected the value.
   */
  // eslint-disable-next-line max-params -- the actor, plugin, connection, value and run options are explicit inputs
  private async checkConnection(actor: string, id: unknown, name: unknown, value: string, options: PluginConnectionCheckOptions): Promise<PluginConnectionCheckOutcome | null> {
    const pluginId = PluginStore.pluginId(id);
    const manifest = (await this.manifests()).find(m => m.id === pluginId);
    const connection = manifest?.connections.find(c => c.name === name);
    if (!manifest || connection?.type !== 'token' || !connection.check || pluginTokenProblem(connection, value)) return null;
    await this.authorize(actor);
    const row = await this.database('plugin_installations').where({ plugin_id: pluginId }).first() as PluginInstallationRow | undefined;
    if (!row) return null;
    const target = { pluginId, manifest, record: installationRecord(row) };
    const check = await checkPluginConnection(this.database, target, connection.name, value, (plugin, other) => this.connectionSecret(plugin, other),
      { catalog: this.catalog, environment: this.environment, ...options });
    if (check?.status === 'refused') {
      throw new PluginError(400, `The ${connection.label} was not saved. Any previously saved token was left unchanged. ${check.reason}`);
    }
    return check;
  }

  /**
   * Configure (`{ clientId, clientSecret? }`) or clear (`null`) the
   * pre-registered OAuth client of an `oauth` connection whose `registrations`
   * permit `preregistered`. The client id becomes the managed servers'
   * `clientId`, the secret their sealed client secret; both are sealed here
   * and never returned. Changing the client, its secret alone included,
   * discards the servers' OAuth connections and pending sign-ins.
   */
  async setOAuthClient(actor: string, id: unknown, name: unknown, client: unknown): Promise<PluginView> {
    const parsed = parseOAuthClient(client);
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const connection = manifest.connections.find(c => c.name === name && c.type === 'oauth');
      if (!connection || connection.type !== 'oauth') throw new PluginError(404, 'OAuth connection not found');
      if (parsed && !connection.registrations.includes('preregistered')) throw new PluginError(409, `Connection ${connection.name} does not permit a pre-registered client`);
      // Only a permitted client is projected onto the servers; one that cannot be decrypted counts as changed.
      const previous = connection.registrations.includes('preregistered') ? await this.oauthClient(pluginId, connection.name, trx).catch(() => undefined) : null;
      if (JSON.stringify(previous) !== JSON.stringify(parsed)) {
        const { snapshot } = await this.library.head(trx);
        await discardOAuthConnectionsOf(trx, snapshot.instanceId, oauthServersOf(manifest, pluginId, snapshot, connection.name).map(s => s.name), actor);
      }
      if (parsed === null) {
        await trx('plugin_secrets').where({ plugin_id: pluginId, connection_name: connection.name }).delete();
        await trx('plugin_installations').where({ plugin_id: pluginId }).update(this.touched(actor, loaded));
        return { action: 'clear_oauth_client', detail: { connection: connection.name } };
      }
      const sealed = sealExtensionSecrets({ clientId: parsed.clientId, ...(parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}) }, pluginSecretIdentity(await this.instanceId(trx), pluginId, connection.name), this.environment);
      await trx('plugin_secrets').insert({ plugin_id: pluginId, connection_name: connection.name, sealed, set_by: actor, set_at: this.now() })
        .onConflict(['plugin_id', 'connection_name']).merge();
      await trx('plugin_installations').where({ plugin_id: pluginId }).update(this.touched(actor, loaded));
      return { action: 'set_oauth_client', detail: { connection: connection.name, clientSecret: Boolean(parsed.clientSecret) } };
    });
  }

  /** Enable (refused, with the reasons, while something required is missing) or disable. Disabling keeps settings and connections. */
  async setEnabled(actor: string, id: unknown, enabled: unknown): Promise<PluginView> {
    if (typeof enabled !== 'boolean') throw new PluginError(400, 'enabled must be true or false');
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const row = PluginStore.installed(loaded);
      if (enabled) {
        const outbound = pluginId === OUTBOUND_WEBHOOK_PLUGIN_ID && loaded.manifest
          ? await outboundWebhookEndpoints(trx, loaded.manifest, row, loaded.secrets) : undefined;
        const blockers = [...enableBlockers(loaded.manifest, installationRecord(row), loaded.secrets, outbound), ...await slackSetupBlockers(trx, loaded.manifest, row, loaded.secrets), ...await this.commandConflicts(pluginId, loaded.manifest, trx)];
        if (blockers.length) throw new PluginError(409, `The plugin cannot be enabled: ${blockers.join('; ')}`);
      }
      await trx('plugin_installations').where({ plugin_id: pluginId }).update({ enabled, ...this.touched(actor, loaded) });
      // Events journaled while the plugin was disabled are not delivered.
      if (enabled && !row.enabled) await restartPluginDispatch(trx, pluginId, Number(row.installed_at), this.now());
      // A disable only deactivates the managed items as they are: it never depends on applying an upgraded manifest or its assets.
      return { action: enabled ? 'enable' : 'disable', deactivateOnly: !enabled };
    });
  }

  /** Grant the current manifest's permissions and record the secret acknowledgements it needs again. */
  async approve(actor: string, id: unknown, acknowledgementsInput?: unknown): Promise<PluginView> {
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const row = PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const record = installationRecord(row);
      const permissions = pendingPermissions(manifest, record.grantedPermissions);
      if (!permissions.length && !pendingAcknowledgements(manifest, record.acknowledgements).length) throw new PluginError(409, 'Nothing awaits approval');
      const acknowledgements = nextAcknowledgements(manifest, record.acknowledgements, parseAcknowledgements(acknowledgementsInput, manifest), actor, this.now());
      await trx('plugin_installations').where({ plugin_id: pluginId }).update({
        granted_permissions: JSON.stringify([...manifest.permissions]), acknowledgements: JSON.stringify(acknowledgements),
        manifest_version: manifest.version, updated_by: actor, updated_at: this.now(),
      });
      return { action: 'approve', detail: { version: manifest.version, permissions: [...manifest.permissions], added: permissions, acknowledged: Object.keys(acknowledgements) } };
    });
  }

  /** Delete the installation, its settings, its connections and its handler state (`ctx.state`). `confirm` must repeat the plugin id. The audit trail stays. */
  async uninstall(actor: string, id: unknown, confirm: unknown): Promise<PluginView> {
    return this.write(actor, id, async (trx, loaded, pluginId) => {
      const row = PluginStore.installed(loaded);
      if (confirm !== pluginId) throw new PluginError(400, 'Confirm the uninstall by repeating the plugin id; settings and connections are deleted');
      // Destroying a runner machine needs this installation and its connection: removing them would leave the machines billing.
      const machines = await liveProviderMachineCount(trx, pluginId);
      if (machines > 0) throw new PluginError(409, `The plugin still has ${machines} runner machine(s) up. Disable or remove the runners it provides and wait until their machines are destroyed (Runners page), then uninstall it`);
      await trx('plugin_secrets').where({ plugin_id: pluginId }).delete();
      if (await trx.schema.hasTable(PLUGIN_WEBHOOK_DESTINATION_TABLE)) await trx(PLUGIN_WEBHOOK_DESTINATION_TABLE).where({ plugin_id: pluginId }).delete();
      // The installation row first: a concurrent ctx.state write holds it until it commits (so its row is deleted below) or finds it gone.
      await trx('plugin_installations').where({ plugin_id: pluginId }).delete();
      const state = await deletePluginState(trx, pluginId);
      await deletePluginDispatch(trx, pluginId);
      await deletePluginWebhookKey(trx, pluginId);
      await deletePluginCommandSettings(trx, pluginId);
      return { action: 'uninstall', detail: { version: row.manifest_version, stateKeys: state } };
    });
  }

  /** Switch "Allow this command to use write access" of a `needsWrite` command on or off. Off by default. */
  async setCommandWrite(actor: string, id: unknown, command: unknown, allowed: unknown): Promise<PluginView> {
    return this.write(actor, id, async (trx, loaded) => {
      PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const detail = await setPluginCommandWrite(trx, manifest, command, allowed, actor, this.now());
      return { action: 'set_command_write', detail };
    });
  }

  /**
   * Choose (a plugin id) or clear (`null`) which plugin a shared command name
   * this plugin offers runs when several enabled plugins offer it. Recorded on
   * this plugin and on the previous and new owners.
   */
  async setSharedCommandOwner(actor: string, id: unknown, command: unknown, owner: unknown): Promise<PluginView> {
    return this.write(actor, id, async (trx, loaded) => {
      PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
      const { detail, alsoAudit } = await setPluginSharedCommandOwner(trx, { manifest, manifests: await this.manifests() }, command, owner, actor, this.now());
      for (const other of alsoAudit) await this.audit(trx, other, 'set_shared_command_owner', actor, { ...detail, changedFrom: manifest.id });
      return { action: 'set_shared_command_owner', detail };
    });
  }

  /** Core-internal: the stored secret of a connection, for applying contributions. Never exposed through the API. */
  async connectionSecret(pluginId: string, connection: string, database: Knex = this.database, observe?: (generation: string) => void): Promise<string | null> {
    const row = await database('plugin_secrets').where({ plugin_id: pluginId, connection_name: connection }).first('sealed');
    if (!row) return null;
    return unsealPluginCredential(row.sealed, pluginSecretIdentity(await this.instanceId(database), pluginId, connection), this.environment, observe);
  }

  /** Core-internal: the pre-registered client configured for an `oauth` connection, for applying contributions. Never exposed through the API. */
  private async oauthClient(pluginId: string, connection: string, database: Knex): Promise<PluginOAuthClient | null> {
    const row = await database('plugin_secrets').where({ plugin_id: pluginId, connection_name: connection }).first('sealed');
    if (!row) return null;
    const { clientId, clientSecret } = unsealExtensionSecrets(row.sealed, pluginSecretIdentity(await this.instanceId(database), pluginId, connection), this.environment);
    return clientId ? { clientId, ...(clientSecret ? { clientSecret } : {}) } : null;
  }

  /** The installed plugin, its current manifest and the managed servers using one of its `oauth` connections. */
  private async oauthTarget(id: unknown, name: unknown) {
    const pluginId = PluginStore.pluginId(id);
    const loaded = await this.load(pluginId, this.database);
    PluginStore.installed(loaded); const manifest = PluginStore.current(loaded);
    const connection = manifest.connections.find(c => c.name === name && c.type === 'oauth');
    if (!connection) throw new PluginError(404, 'OAuth connection not found');
    const { snapshot } = await this.library.head();
    const servers = oauthServersOf(manifest, pluginId, snapshot, connection.name);
    if (!servers.length) throw new PluginError(409, `No MCP server of this plugin uses connection ${connection.name}`);
    return { pluginId, connection: connection.name, servers, instanceId: snapshot.instanceId };
  }
  private async auditOnly(pluginId: string, action: PluginAuditAction, actor: string, detail: Record<string, unknown>): Promise<void> {
    await this.database.transaction(async trx => { await this.authorize(actor, trx); await this.audit(trx, pluginId, action, actor, detail); });
  }
  /**
   * Start the extension OAuth sign-in of an `oauth` connection, for the first
   * of its managed servers not yet connected. ProPR identifies itself as it
   * does for library servers; the provider redirects to the extension callback.
   */
  // eslint-disable-next-line max-params -- the actor, plugin, connection, browser session and instance URLs are explicit inputs
  async startOAuth(actor: string, id: unknown, name: unknown, sessionId: string, urls: ExtensionOAuthUrls): Promise<{ authorizationUrl: string; server: string }> {
    await this.authorize(actor);
    const target = await this.oauthTarget(id, name);
    const states = await oauthConnectionStates(this.database, target.instanceId, target.servers);
    const server = target.servers.find(s => states[s.name] !== 'connected') ?? target.servers[0];
    const { authorizationUrl } = await viaLibrary(() => extensionOAuth(this.library).startSignIn(actor, sessionId, server.name, urls));
    await this.auditOnly(target.pluginId, 'start_oauth', actor, { connection: target.connection, server: server.name });
    return { authorizationUrl, server: server.name };
  }
  /** Complete a sign-in this plugin connection started (the callback's `state` and `code`); the extension callback completes it too. */
  // eslint-disable-next-line max-params -- the actor, plugin, connection, browser session and callback query are explicit inputs
  async completeOAuth(actor: string, id: unknown, name: unknown, sessionId: string, query: { state?: unknown; code?: unknown; error?: unknown; iss?: unknown }): Promise<PluginView> {
    await this.authorize(actor);
    const target = await this.oauthTarget(id, name);
    // Only a sign-in pending for one of this connection's servers is claimed; any other single-use state is left unconsumed.
    const { name: server } = await viaLibrary(() => extensionOAuth(this.library).completeSignIn(actor, sessionId, query, target.servers.map(s => s.name)));
    await this.auditOnly(target.pluginId, 'complete_oauth', actor, { connection: target.connection, server });
    return this.view(target.pluginId, await this.load(target.pluginId, this.database, true));
  }
  /** Disconnect every managed server of an `oauth` connection: tokens are revoked where possible and deleted. */
  async disconnectOAuth(actor: string, id: unknown, name: unknown): Promise<PluginView> {
    await this.authorize(actor);
    const target = await this.oauthTarget(id, name);
    for (const server of target.servers) await viaLibrary(() => extensionOAuth(this.library).disconnect(actor, server.name));
    await this.auditOnly(target.pluginId, 'disconnect_oauth', actor, { connection: target.connection, servers: target.servers.map(s => s.name) });
    return this.view(target.pluginId, await this.load(target.pluginId, this.database, true));
  }
}

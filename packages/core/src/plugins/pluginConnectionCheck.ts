import type { Knex } from 'knex';
import {
  AGENT_RUNNERS_CONFIG_KEY, PLUGIN_CONNECTION_CHECK_REASON_CHARS, PLUGIN_CONNECTION_CHECK_TIMEOUT_MS, PLUGIN_PROVIDER_AGENT_RUNTIME,
  parseAgentRunnerDefinitions, parsePluginConnectionCheckResult, parseProviderRunnerConfig,
  type PluginConnectionCheckResult, type PluginConnectionCheckRunner, type PluginConnectionCheckState, type PluginConnectionRefusal, type PluginConnectionStatus,
  type PluginManifest,
} from '@propr/shared';
import logger from '../utils/logger.js';
import type { PluginInstallationTarget } from './pluginContext.js';
import { runPluginHandler, type RunPluginHandlerOptions } from './pluginHandlerRunner.js';

/** What the plugin store needs to check a token before it saves it. */
export interface PluginConnectionCheckOptions extends Omit<RunPluginHandlerOptions, 'database' | 'connectionSecret' | 'secretInputs' | 'allowDisabled'> {
  /** The plugin's configured runners; defaults to the runner definitions stored with the instance settings. */
  runners?: (pluginId: string) => Promise<PluginConnectionCheckRunner[]>;
}

/** What the check of one new token value said; `refused` means the save is refused with `reason`. */
export type PluginConnectionCheckOutcome = PluginConnectionCheckResult;

/** The runners of `pluginId`'s runner providers, from the stored runner definitions; none when they cannot be read. */
export async function storedPluginRunners(database: Knex, pluginId: string): Promise<PluginConnectionCheckRunner[]> {
  try {
    // Read from this database, as the stored runner definitions are: the plugin store's, not the process's default connection.
    const row = await database('system_configs').where({ key: AGENT_RUNNERS_CONFIG_KEY }).first('value') as { value: unknown } | undefined;
    const stored: unknown = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value ?? [];
    const { runners } = parseAgentRunnerDefinitions(stored);
    return runners.filter(runner => runner.kind === PLUGIN_PROVIDER_AGENT_RUNTIME).flatMap(runner => {
      const parsed = parseProviderRunnerConfig(runner.settings);
      return 'config' in parsed && parsed.config.plugin === pluginId ? [{ runner: runner.id, provider: parsed.config.provider, settings: { ...parsed.config.settings } }] : [];
    });
  } catch { return []; }
}

const cut = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, PLUGIN_CONNECTION_CHECK_REASON_CHARS);

/**
 * Run the `check` handler of token connection `connection` against `value`,
 * before it is stored: `ctx.http(connection)` sends `value` instead of the
 * stored secret (the other connections send theirs, as `storedSecret` reads
 * them). The value is a secret input of the run, so it is redacted from its
 * logs, error and result and never written to `ctx.state`. The handler runs
 * whether or not the plugin is enabled, without any `ctx.propr` permission,
 * within `PLUGIN_CONNECTION_CHECK_TIMEOUT_MS`.
 *
 * Null when the connection declares no check. A handler that fails, runs out
 * of time or returns something unreadable is `unverified`: only a check that
 * says `refused` refuses the save.
 */
// eslint-disable-next-line max-params -- the database, installation, connection, value, stored secrets and options are explicit inputs
export async function checkPluginConnection(
  database: Knex, target: PluginInstallationTarget, connection: string, value: string,
  storedSecret: (pluginId: string, connection: string) => Promise<string | null>, options: PluginConnectionCheckOptions = {},
): Promise<PluginConnectionCheckOutcome | null> {
  const declared = target.manifest.connections.find(c => c.name === connection);
  if (!declared || declared.type !== 'token' || !declared.check) return null;
  const { runners: runnersOf, ...runOptions } = options;
  const runners = target.manifest.contributes.runnerProviders.length ? await (runnersOf ?? (id => storedPluginRunners(database, id)))(target.pluginId) : [];
  // No ctx.propr permission: a check only calls the service, through ctx.http.
  const record = { ...target.record, grantedPermissions: [] };
  const run = await runPluginHandler({ ...target, record }, declared.check, { kind: 'connection_check', connection, runners }, {
    timeoutMs: PLUGIN_CONNECTION_CHECK_TIMEOUT_MS, ...runOptions, database, allowDisabled: true, secretInputs: [value],
    connectionSecret: (pluginId, name) => (name === connection ? Promise.resolve(value) : storedSecret(pluginId, name)),
  });
  if (run.outcome === 'failed') {
    logger.info({ pluginId: target.pluginId, connection, timedOut: run.timedOut }, '[plugins] Connection check could not finish');
    const seconds = Math.round((runOptions.timeoutMs ?? PLUGIN_CONNECTION_CHECK_TIMEOUT_MS) / 100) / 10;
    return { status: 'unverified', reason: run.timedOut ? `The check did not finish within ${seconds} s` : cut(run.error || 'The check failed') || 'The check failed' };
  }
  const result = parsePluginConnectionCheckResult(run.result);
  if (!result) return { status: 'unverified', reason: 'The plugin returned a check result ProPR cannot read' };
  logger.info({ pluginId: target.pluginId, connection, status: result.status }, '[plugins] Connection checked');
  return result;
}

/**
 * What the check said when each stored token with a `check` was saved: the
 * newest `set_connection` audit event of the connection holds it (the value
 * stored now is the one that event set). Tokens saved before their plugin
 * declared a check have none.
 */
export async function storedConnectionChecks(database: Knex, pluginId: string, manifest: PluginManifest, statuses: readonly PluginConnectionStatus[]): Promise<Map<string, PluginConnectionCheckState>> {
  const names = new Set(statuses.filter(status => status.type === 'token' && status.state === 'connected')
    .filter(status => manifest.connections.some(c => c.name === status.name && c.type === 'token' && c.check)).map(status => status.name));
  const checks = new Map<string, PluginConnectionCheckState>();
  if (!names.size) return checks;
  const rows = await database('plugin_audit').where({ plugin_id: pluginId, action: 'set_connection' }).orderBy('id', 'desc').limit(50).select('at', 'detail') as { at: number | string; detail: string }[];
  for (const row of rows) {
    let detail: { connection?: unknown; check?: { status?: unknown; reason?: unknown } };
    try { detail = JSON.parse(row.detail || '{}'); } catch { continue; }
    const name = typeof detail.connection === 'string' ? detail.connection : '';
    // The newest event of a connection decides, with or without a check.
    if (!names.delete(name)) continue;
    const { status, reason } = detail.check ?? {};
    if (status === 'verified' || status === 'unverified') checks.set(name, { status, ...(typeof reason === 'string' && reason ? { reason } : {}), at: Number(row.at) });
    if (!names.size) break;
  }
  return checks;
}

/** A provider error that is a refused token: the 401 or 403 that `providerRequest` reports (`<service> answered HTTP 403 (...)`). */
const REFUSED_TOKEN = /\banswered HTTP 40[13]\b/;

/**
 * The newest refusal of each stored `token` of a plugin with runner providers, after the token was saved: the error a
 * provisioned machine recorded when the service refused the token to start or destroy it. Read from the database, so
 * the plugin page shows it whichever process made the call. A connection the plugin's provider does not use is
 * never blamed: only token connections of a plugin that contributes runner providers are considered, and a plugin
 * with runner providers keeps its service token as its only token connection.
 */
export async function providerTokenRefusals(database: Knex, pluginId: string, manifest: PluginManifest, statuses: readonly PluginConnectionStatus[]): Promise<Map<string, PluginConnectionRefusal>> {
  const refusals = new Map<string, PluginConnectionRefusal>();
  if (!manifest.contributes.runnerProviders.length) return refusals;
  const tokens = statuses.filter(status => status.type === 'token' && status.state === 'connected' && status.setAt !== undefined);
  if (tokens.length !== 1) return refusals;
  const [token] = tokens;
  let rows: { runner: string; last_error: string | null; last_error_at: number | string | null }[];
  try {
    rows = await database('runner_provider_machines').where({ plugin_id: pluginId }).where('last_error_at', '>', token.setAt!)
      .orderBy('last_error_at', 'desc').limit(20).select('runner', 'last_error', 'last_error_at');
  } catch (error) {
    // Before the provider migration: nothing to show.
    logger.debug({ pluginId, error: (error as Error).message }, '[plugins] Could not read provider token refusals');
    return refusals;
  }
  const refused = rows.find(row => typeof row.last_error === 'string' && REFUSED_TOKEN.test(row.last_error));
  if (refused) refusals.set(token.name, { reason: refused.last_error!.slice(0, PLUGIN_CONNECTION_CHECK_REASON_CHARS), at: Number(refused.last_error_at), runner: refused.runner });
  return refusals;
}

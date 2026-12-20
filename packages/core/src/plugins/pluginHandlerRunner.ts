import type { Knex } from 'knex';
import {
  PLUGIN_HANDLER_TIMEOUT_MS, PLUGIN_SETTING_OPTIONS_LIMITS, clampPluginRetryAfter,
  type PluginHandler, type PluginHandlerInput, type PluginHandlerModule, type PluginHandlerRun, type PluginJsonValue, type PluginLogLine, type PluginManifest,
} from '@propr/shared';
import logger from '../utils/logger.js';
import { officialPluginCatalog, type PluginCatalogSource } from './pluginCatalog.js';
import { OUTBOUND_WEBHOOK_PLUGIN_ID, isChatWebhookPlugin } from '@propr/shared';
import { chatWebhookRuntime } from './chatWebhookDestinations.js';
import { publicWebhookDestination, storedWebhookDestinations } from './pluginWebhookDestinations.js';
import { buildPluginContext, retainForRedaction, type PluginContextDeps, type PluginInstallationTarget } from './pluginContext.js';
import { installationRecord, type PluginInstallationRow } from './pluginState.js';

/** The handlers module of a plugin (its `handlers.ts`), or null when it has none. */
export type PluginHandlerSource = (pluginId: string) => Promise<PluginHandlerModule | null>;

interface PluginRegistryHandlers { loadPluginHandlers(id: string): Promise<PluginHandlerModule | null> }
// Not a literal import, like the catalog: Core runs where the registry package is absent.
const REGISTRY_MODULE = '@propr/plugins';

/** The handlers of the official plugin registry (`@propr/plugins`). */
export const officialPluginHandlers: PluginHandlerSource = async pluginId => {
  const registry = await import(REGISTRY_MODULE) as PluginRegistryHandlers;
  return registry.loadPluginHandlers(pluginId);
};

export interface RunPluginHandlerOptions extends PluginContextDeps {
  /** Core-only: associate the rejected provider response with the actual terminal error. */
  onErrorCause?: (cause: unknown) => void;
  /** Where handler modules come from; defaults to the official registry. */
  handlers?: PluginHandlerSource;
  /** The manifests, when the installation is given by plugin id; defaults to the official catalog. */
  catalog?: PluginCatalogSource;
  /** Defaults to `PLUGIN_HANDLER_TIMEOUT_MS`; tests shorten it. */
  timeoutMs?: number;
}

/** A plugin id (its installation is read from the database) or an installation already loaded. */
export type PluginInstallationRef = string | PluginInstallationTarget;

const HANDLER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const ERROR_CHARS = 1_000;
const RESULT_BYTES = 16 * 1024;
/** An `optionsFrom` handler's choices may be larger: up to the setting options contract (they are shown, not stored). */
const resultBytes = (input: PluginHandlerInput) => (input.kind === 'setting_options' ? PLUGIN_SETTING_OPTIONS_LIMITS.resultBytes : RESULT_BYTES);

class HandlerTimeout extends Error { constructor(ms: number) { super(`The handler did not finish within ${Math.round(ms / 1000)} seconds`); } }

async function loadTarget(installation: PluginInstallationRef, database: Knex, catalog: PluginCatalogSource): Promise<PluginInstallationTarget> {
  if (typeof installation !== 'string') return installation;
  const manifest: PluginManifest | undefined = (await catalog()).find(m => m.id === installation);
  if (!manifest) throw new Error(`Plugin ${installation.slice(0, 48)} is not in this ProPR's registry`);
  const row = await database('plugin_installations').where({ plugin_id: installation }).first() as PluginInstallationRow | undefined;
  if (!row) throw new Error(`Plugin ${installation} is not installed`);
  return { pluginId: installation, manifest, record: installationRecord(row) };
}

async function loadHandler(target: PluginInstallationTarget, name: string, source: PluginHandlerSource, allowDisabled = false): Promise<PluginHandler> {
  if (!target.record.enabled && !allowDisabled) throw new Error(`Plugin ${target.pluginId} is not enabled`);
  if (!HANDLER_NAME.test(name)) throw new Error('Invalid handler name');
  const module = await source(target.pluginId);
  const handler = module && Object.hasOwn(module, name) ? module[name] : undefined;
  if (typeof handler !== 'function') throw new Error(`Plugin ${target.pluginId} has no handler ${name}`);
  return handler;
}

/** The handler's return value as JSON, or an error when it is not JSON or too large. */
function resultValue(value: unknown, maxBytes: number): PluginJsonValue | undefined {
  if (value === undefined) return undefined;
  let text: string | undefined;
  try { text = JSON.stringify(value); } catch { /* not JSON */ }
  if (text === undefined) throw new Error('The handler returned a value that is not JSON');
  if (Buffer.byteLength(text) > maxBytes) throw new Error(`The handler returned more than ${maxBytes} bytes`);
  return JSON.parse(text) as PluginJsonValue;
}

/** Keep only fixed protocol tags; redact the whole reason before the check parser normalizes or truncates it. */
function redactCheckResult(result: PluginJsonValue, redact: (text: string) => string): PluginJsonValue {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const { status, reason } = result;
  if (status !== 'verified' && status !== 'unverified' && status !== 'refused') return null;
  return typeof reason === 'string' ? { status, reason: redact(reason) } : { status };
}

const HANDLER_FAILED = 'The handler failed';

/**
 * The message of whatever the run failed with. A handler may throw any value: one
 * that cannot be converted to a string (`Object.create(null)`, an own non-callable
 * `toString`), an `Error` whose `message` is not a string or is a throwing getter,
 * or a proxy whose traps throw. None of them may escape the runner's catch block,
 * so a value that does not yield a string falls back to a constant message.
 * Kept past ERROR_CHARS: `finish` cuts it only after redacting it, so a credential straddling the limit is redacted whole.
 */
function message(error: unknown): string {
  let text: unknown;
  try { text = error instanceof Error ? error.message : String(error); } catch { return HANDLER_FAILED; }
  return typeof text === 'string' && text ? retainForRedaction(text, ERROR_CHARS) : HANDLER_FAILED;
}

/** Whether the run failed on its time limit; never throws, whatever the handler threw. */
function isTimeout(error: unknown): boolean {
  try { return error instanceof HandlerTimeout; } catch { return false; }
}

/**
 * What a `PluginDeliveryError` asks of the retry: a delay, or none at all
 * (`permanent`). Read by name, so a handler bundling its own copy of the SDK
 * is understood too; never throws, whatever the handler threw.
 */
function deliveryHint(error: unknown): { retryAfterMs?: number; permanent?: boolean } {
  try {
    if (!(error instanceof Error) || error.name !== 'PluginDeliveryError') return {};
    const { permanent, retryAfterMs } = error as Error & { permanent?: unknown; retryAfterMs?: unknown };
    if (permanent === true) return { permanent: true };
    return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? { retryAfterMs: clampPluginRetryAfter(retryAfterMs) } : {};
  } catch { return {}; }
}

/** Run the handler, failing it once it runs past `timeoutMs`; the signal tells the handler to stop. */
async function withTimeout<T>(run: () => Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { const error = new HandlerTimeout(timeoutMs); controller.abort(error); reject(error); }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function deliveryDestinations(database: Knex, target: PluginInstallationTarget, handler: string, input: PluginHandlerInput) {
  if (input.kind !== 'event') return {};
  const { pluginId, record } = target;
  if (pluginId === OUTBOUND_WEBHOOK_PLUGIN_ID && handler === 'deliver') {
    const rows = await storedWebhookDestinations(database, pluginId, record.installedAt);
    return { outboundEndpoints: rows.flatMap(row => publicWebhookDestination(row) ?? []), outboundWebhookEvent: input.event };
  }
  if (handler !== 'notify' || !isChatWebhookPlugin(pluginId) || (pluginId === 'slack' && record.settings.mode === 'app')) return {};
  return { chatDestinations: await chatWebhookRuntime(database, pluginId, record.installedAt), chatRepository: input.event.repository };
}

/**
 * Run one handler of an installed, enabled plugin: load it from the registry,
 * build its `ctx`, apply the time limit and return the outcome, duration,
 * error message and log lines. Never throws; every failure, a timeout
 * included, is a `failed` outcome. Messages, logs and the result are redacted.
 */
export async function runPluginHandler(installation: PluginInstallationRef, handlerName: string, input: PluginHandlerInput, options: RunPluginHandlerOptions): Promise<PluginHandlerRun> {
  const started = performance.now();
  const controller = new AbortController();
  let finalLogs = (): PluginLogLine[] => [];
  let redact = <T>(value: T): T => value;
  let clip = (text: string, limit: number): string => text.slice(0, limit);
  const pluginId = typeof installation === 'string' ? installation : installation?.pluginId;
  const finish = (run: Omit<PluginHandlerRun, 'durationMs' | 'logs'>): PluginHandlerRun => {
    const durationMs = Math.round(performance.now() - started);
    // Ends the run for anything the handler left running: ctx refuses further calls and log lines.
    if (!controller.signal.aborted) controller.abort(new Error('The handler run has ended'));
    // Lines logged (and errors raised) before a credential was acquired were redacted without it: redact them again with all the credentials of this run, then cut them.
    const result: PluginHandlerRun = { ...run, error: run.error === null ? null : clip(run.error, ERROR_CHARS), durationMs, logs: finalLogs() };
    try { logger.info({ pluginId, handler: handlerName, outcome: result.outcome, timedOut: result.timedOut, durationMs }, '[plugins] Handler run'); } catch { /* logging never fails a run */ }
    return result;
  };
  try {
    const target = await loadTarget(installation, options.database, options.catalog ?? officialPluginCatalog);
    const handler = await loadHandler(target, handlerName, options.handlers ?? officialPluginHandlers, options.allowDisabled === true);
    // Event, webhook and slash-handler redeliveries carry a trusted stable
    // envelope ID. Manual invocation is independent, even with identical input.
    const deliveryScope = 'deliveryId' in input ? JSON.stringify([
      pluginId, target.record.installedAt, handlerName, input.kind,
      input.kind === 'webhook' ? input.webhook : input.kind === 'command' ? input.command : input.event.repository,
      input.deliveryId,
    ]) : undefined;
    const destinations = await deliveryDestinations(options.database, target, handlerName, input);
    const built = buildPluginContext(target, { ...options, deliveryScope, ...destinations }, handlerName, controller.signal);
    finalLogs = built.finalLogs; redact = built.redact; clip = built.clip;
    const value = await withTimeout(() => handler(input, built.ctx), options.timeoutMs ?? PLUGIN_HANDLER_TIMEOUT_MS, controller);
    const result = resultValue(value, resultBytes(input));
    const output = result === undefined ? undefined : input.kind === 'connection_check' ? redactCheckResult(result, redact) : redact(result);
    return finish({ outcome: 'succeeded', timedOut: false, error: null, ...(output === undefined ? {} : { result: output }) });
  } catch (error) {
    // A handler can throw any value; even inspecting it or its cause may throw.
    if (options.onErrorCause) try { options.onErrorCause(error instanceof Error ? error.cause : undefined); } catch { /* no bound response */ }
    return finish({ outcome: 'failed', timedOut: isTimeout(error), error: message(error), ...deliveryHint(error) });
  }
}

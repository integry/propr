import { currentPluginCredential, trackRunnerCredentialUse } from '../../plugins/pluginCredentialGeneration.js';
/**
 * Runner providers in this process: the provisioning controller over the
 * instance database and the plugin runtime, the manifests of the plugins
 * that provide runners (read synchronously by placement and capabilities),
 * the remote runtimes of provisioned machines, placement availability and
 * the price source of provider-backed runners.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import {
    PLUGIN_PROVIDER_AGENT_RUNTIME, PROVIDER_INSTANCE_URL_ENV, parsePluginRunnerPriceResult, parseProviderRunnerConfig, pluginMachineSizeKeys,
    type AgentRunnerDefinition, type PluginManifest, type PluginRunnerProvider,
} from '@propr/shared';
import logger from '../../utils/logger.js';
import { registerComputePriceSource, type ComputeMachine, type ComputePriceSource } from '../../agents/runtime/computePriceSource.js';
import type { ComputeRate } from '../../agents/runtime/computeUsage.js';
import type { PluginHandlerSource } from '../../plugins/pluginHandlerRunner.js';
import type { PluginCatalogSource } from '../../plugins/pluginCatalog.js';
import { RunnerProviderController } from './runnerProviderController.js';
import type { ProviderPluginHealth, RunnerProviderControllerDeps } from './runnerProviderTypes.js';
import type { ProviderMachine } from './runnerProviderMachines.js';
import { ProviderRunnerRuntime, providerMachineRuntime } from './runnerProviderRuntime.js';
import { agentRunnerEnvironment, operatorAgentRunners } from '../../agents/runtime/runtimeSelection.js';

export { PLUGIN_PROVIDER_AGENT_RUNTIME };
import type { RemoteRunnerRuntime } from '../../agents/runtime/remoteRunnerRuntime.js';

/** Provider calls that only look after machines already up, which a disabled plugin still answers. */
const TEARDOWN_HANDLER_KINDS: ReadonlySet<string> = new Set(['runner_destroy', 'runner_list', 'runner_status']);

const manifests = new Map<string, PluginManifest>();

/** Keep the manifests of the plugins that contribute runner providers (placement and capabilities read them synchronously). */
export function setRunnerProviderManifests(list: readonly PluginManifest[]): void {
    manifests.clear();
    for (const manifest of list) if (manifest.contributes.runnerProviders.length) manifests.set(manifest.id, manifest);
}

/** The runner provider `provider` of plugin `plugin`, from the manifests loaded. */
export function runnerProviderOf(plugin: string, provider: string): PluginRunnerProvider | undefined {
    return manifests.get(plugin)?.contributes.runnerProviders.find(p => p.id === provider);
}

/** The URL machines reach this instance at: `PROPR_RUNNER_INSTANCE_URL`, else `API_PUBLIC_URL`. */
export function providerInstanceUrl(environment: NodeJS.ProcessEnv = process.env): string | null {
    return environment[PROVIDER_INSTANCE_URL_ENV]?.trim() || environment.API_PUBLIC_URL?.trim() || null;
}

/**
 * The `propr-instance` tag of this instance's provisioned machines:
 * `PROPR_INSTANCE_ID` when set, else an id generated once and kept in the
 * instance database (`runner_provider_instance`), so every worker of the
 * instance agrees on it and no other instance has it. Orphan cleanup only
 * destroys machines carrying this tag.
 */
export async function providerInstanceId(database: Knex, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
    const configured = environment.PROPR_INSTANCE_ID?.trim();
    if (configured) return configured;
    await database('runner_provider_instance')
        .insert({ singleton: 1, instance_id: `propr-${randomUUID()}`, created_at: Date.now() })
        .onConflict('singleton').ignore();
    const row = await database('runner_provider_instance').where({ singleton: 1 }).first('instance_id') as { instance_id?: string } | undefined;
    if (!row?.instance_id) throw new Error('Could not read the instance id of provisioned machines');
    return row.instance_id;
}

interface InstallationHealthRow { enabled: number | boolean; granted_permissions: string | null; paused_at: number | string | null; degraded_at: number | string | null }

/**
 * Whether plugin `pluginId` can serve its runner providers: installed,
 * enabled, granted `runners.provision`, and its deliveries neither paused
 * nor Degraded (the plugin runtime's health states).
 */
export async function runnerProviderPluginHealth(database: Knex, pluginId: string): Promise<ProviderPluginHealth> {
    const row = await database('plugin_installations as i').leftJoin('plugin_dispatch as d', 'd.plugin_id', 'i.plugin_id')
        .where('i.plugin_id', pluginId).first('i.enabled', 'i.granted_permissions', 'd.paused_at', 'd.degraded_at') as InstallationHealthRow | undefined;
    if (!row) return { usable: false, retiring: true, reason: `plugin ${pluginId} is not installed` };
    if (!row.enabled) return { usable: false, retiring: true, reason: `plugin ${pluginId} is disabled` };
    let granted: unknown = [];
    try { granted = JSON.parse(row.granted_permissions ?? '[]'); } catch { /* none */ }
    if (!Array.isArray(granted) || !granted.includes('runners.provision')) return { usable: false, reason: `plugin ${pluginId} is not granted runners.provision` };
    if (row.paused_at !== null && row.paused_at !== undefined) return { usable: false, reason: `plugin ${pluginId} is paused` };
    if (row.degraded_at !== null && row.degraded_at !== undefined) return { usable: false, reason: `plugin ${pluginId} is failing` };
    return { usable: true };
}

/** Tell the instance administrators that a machine could not be destroyed. */
export function notifyProviderDestroyFailure(database: Knex) {
    return async (machine: ProviderMachine): Promise<void> => {
        const rows = await database('instance_members').distinct('github_user_id').where({ role: 'admin' }) as { github_user_id?: unknown }[];
        const recipients = rows.flatMap(row => (typeof row.github_user_id === 'string' ? [{ userId: row.github_user_id, pushEnabled: true }] : []));
        if (!recipients.length) return;
        const { createNotificationEvent } = await import('../../services/notificationService.js');
        await createNotificationEvent({
            deduplicationKey: `runner-provider-destroy:${machine.provisioningId}`,
            kind: 'system_failure', severity: 'warning',
            target: { type: 'system_failure', component: 'runners.providers', correlationId: machine.provisioningId },
            title: `A ${machine.pluginId} machine could not be destroyed`,
            body: `Machine ${machine.machineId ?? machine.provisioningId} of runner ${machine.runner} could not be destroyed after ${machine.destroyAttempts} attempts and may keep costing money. ProPR keeps retrying.${machine.lastError ? ` Last error: ${machine.lastError.slice(0, 300)}` : ''}`,
            actions: ['dismiss'], metadata: { plugin: machine.pluginId, runner: machine.runner },
        }, recipients);
    };
}

export interface DefaultControllerOptions {
    database: Knex;
    environment?: NodeJS.ProcessEnv;
    catalog?: PluginCatalogSource;
    handlers?: PluginHandlerSource;
    definitions?: () => AgentRunnerDefinition[];
}

/**
 * Manifests of the installed plugins that contribute runner providers, for
 * Settings > Runners and `propr runner add --provider`: an administrator adds
 * a runner of one of their types.
 */
export async function listInstalledPluginManifests(database?: Knex): Promise<PluginManifest[]> {
    const knex = database ?? (await import('../../db/connection.js')).db;
    const [{ officialPluginCatalog }, rows] = await Promise.all([
        import('../../plugins/pluginCatalog.js'),
        knex('plugin_installations').select('plugin_id') as Promise<Array<{ plugin_id: string }>>,
    ]);
    const installed = new Set(rows.map(row => row.plugin_id));
    return (await officialPluginCatalog()).filter(manifest => installed.has(manifest.id) && manifest.contributes.runnerProviders.length > 0);
}

/** The controller's dependencies over the instance database, the plugin runtime and the remote runner service. */
export async function defaultRunnerProviderControllerDeps(options: DefaultControllerOptions): Promise<RunnerProviderControllerDeps> {
    const { database } = options;
    const environment = options.environment ?? process.env;
    const [{ runPluginHandler, officialPluginHandlers }, { officialPluginCatalog }, { RemoteRunnerService }, { INSTANCE_SYSTEM_AUDIT_ACTOR }, { RunnerBootstrapHandoffs }] = await Promise.all([
        import('../../plugins/pluginHandlerRunner.js'), import('../../plugins/pluginCatalog.js'), import('../remoteRunnerService.js'), import('../../services/instanceAudit.js'),
        import('../runnerBootstrapHandoff.js'),
    ]);
    const handoffs = new RunnerBootstrapHandoffs({ database });
    const catalog = options.catalog ?? officialPluginCatalog;
    const service = new RemoteRunnerService({ database, environment });
    return {
        database, environment,
        definitions: options.definitions ?? operatorAgentRunners,
        manifest: async pluginId => (await catalog()).find(manifest => manifest.id === pluginId),
        invoke: async (pluginId, handler, input, secretInputs) => {
            const evidence = trackRunnerCredentialUse();
            const run = await runPluginHandler(pluginId, handler, input, {
                database, environment, catalog, handlers: options.handlers ?? officialPluginHandlers, secretInputs,
                // Machines already up are still listed, checked and destroyed after the plugin is disabled: they keep billing otherwise.
                allowDisabled: TEARDOWN_HANDLER_KINDS.has(input.kind),
                observeCredential: evidence.observeCredential, onErrorCause: evidence.onErrorCause,
            });
            return { ...run, ...evidence.result() };
        },
        credentialGeneration: (pluginId, connection) => currentPluginCredential(database, pluginId, connection),
        pluginHealth: pluginId => runnerProviderPluginHealth(database, pluginId),
        createMachineRunner: async ({ id, name, ephemeral, plugin, tokenTtlMs }) => {
            const { enrolment } = await service.provisionRunner({ id, name, kind: ephemeral ? 'ephemeral' : 'remote', providerPlugin: plugin, labels: ['provisioned'], tokenTtlMs });
            return { token: enrolment.token };
        },
        mintMachineRunnerToken: async (runnerId, tokenTtlMs) => ({ token: (await service.mintEnrolmentToken(runnerId, { tokenTtlMs })).enrolment.token }),
        createBootstrapHandoff: async ({ runnerId, token, ttlMs }) => ({ code: (await handoffs.create({ runnerId, token, ttlMs })).code }),
        recordMachineId: async (runnerId, machineId) => { await database('runners').where({ id: runnerId }).update({ provider_machine_id: machineId }); },
        machineRunner: async runnerId => {
            const row = await database('runners').where({ id: runnerId }).first('state', 'connected_at') as { state?: string; connected_at?: unknown } | undefined;
            if (!row) return { state: 'missing', connected: false };
            const state = row.state === 'active' || row.state === 'revoked' ? row.state : 'pending';
            return { state, connected: row.connected_at !== null && row.connected_at !== undefined };
        },
        retireMachineRunner: async runnerId => {
            await handoffs.revoke(runnerId);
            try { await service.deleteRunner(INSTANCE_SYSTEM_AUDIT_ACTOR, runnerId); } catch (error) {
                if ((error as { code?: string }).code !== 'RUNNER_NOT_FOUND') throw error;
            }
        },
        notifyDestroyFailure: notifyProviderDestroyFailure(database),
        instanceId: await providerInstanceId(database, environment),
        instanceUrl: providerInstanceUrl(environment),
    };
}

let controller: RunnerProviderController | undefined;
let pending: Promise<RunnerProviderController> | undefined;

/** Use `instance` as this process's controller (tests, or a worker that built its own). */
export function setRunnerProviderController(instance: RunnerProviderController | undefined): void {
    controller = instance;
    pending = undefined;
}

/** This process's controller, created over the instance database on first use. */
export async function runnerProviderController(): Promise<RunnerProviderController> {
    if (controller) return controller;
    pending ??= (async () => {
        const { db } = await import('../../db/connection.js');
        const { officialPluginCatalog } = await import('../../plugins/pluginCatalog.js');
        setRunnerProviderManifests(await officialPluginCatalog());
        controller = new RunnerProviderController(await defaultRunnerProviderControllerDeps({ database: db }));
        return controller;
    })();
    return pending;
}

/** The controller if this process created one, without creating it. */
export const currentRunnerProviderController = (): RunnerProviderController | undefined => controller;

/**
 * Why provider-backed runner `runner` cannot take new runs now (its plugin
 * is paused, disabled or failing), or undefined. Placement drops the runner
 * with this reason, so runs spill to the next listed runner.
 */
export function providerRunnerRefusal(runner: Pick<AgentRunnerDefinition, 'id' | 'kind'>): string | undefined {
    if (runner.kind !== PLUGIN_PROVIDER_AGENT_RUNTIME || !controller) return undefined;
    const availability = controller.availabilityOf(runner.id);
    return availability.usable ? undefined : `Agent runner "${runner.id}" is unavailable: ${availability.reason ?? 'its plugin is unavailable'}`;
}

const machineRuntimes = new Map<string, RemoteRunnerRuntime>();

/** The remote runtime of a provisioned machine's runner: one per enrolled runner id. */
export function providerMachineRuntimeFor(runnerId: string, parent: AgentRunnerDefinition, provider: PluginRunnerProvider | undefined, environment: NodeJS.ProcessEnv): RemoteRunnerRuntime {
    let runtime = machineRuntimes.get(runnerId);
    if (!runtime) {
        runtime = providerMachineRuntime(runnerId, parent, provider, environment);
        machineRuntimes.set(runnerId, runtime);
    }
    return runtime;
}

/** The runtime of a provider-backed runner definition (kind `plugin`). */
export function providerRunnerRuntimeFor(runner: AgentRunnerDefinition): ProviderRunnerRuntime {
    return new ProviderRunnerRuntime(runner, {
        controller: runnerProviderController,
        provider: runnerProviderOf,
        machineRuntime: (runnerId, parent, provider) => providerMachineRuntimeFor(runnerId, parent, provider, agentRunnerEnvironment(parent)),
    });
}

/** Close the runtimes of machines that are gone. */
export async function pruneProviderMachineRuntimes(live: ReadonlySet<string>): Promise<void> {
    for (const [runnerId, runtime] of [...machineRuntimes]) {
        if (live.has(runnerId)) continue;
        machineRuntimes.delete(runnerId);
        await runtime.close().catch(() => undefined);
    }
}

/**
 * The price source of provider-backed runners: the provider's `price`
 * handler, asked for the machine size and region its `machine` settings name.
 */
export function runnerProviderPriceSource(invoke: RunnerProviderControllerDeps['invoke'], provider: (plugin: string, id: string) => PluginRunnerProvider | undefined = runnerProviderOf): ComputePriceSource {
    return {
        kind: PLUGIN_PROVIDER_AGENT_RUNTIME,
        machineOf(runner): ComputeMachine | null {
            const parsed = parseProviderRunnerConfig(runner.settings);
            if ('error' in parsed) return null;
            const declared = provider(parsed.config.plugin, parsed.config.provider);
            if (!declared?.handlers.price || !declared.machine) return null;
            // A setting left unset prices at its declared default, the value the provider then uses.
            const value = (key: string): unknown => parsed.config.settings[key] ?? declared.settings.properties[key]?.default;
            const parts = pluginMachineSizeKeys(declared.machine.size).map(value);
            if (!parts.every(part => (typeof part === 'string' && part) || (typeof part === 'number' && Number.isFinite(part)))) return null;
            const size = parts.join(':');
            const region = declared.machine.region ? value(declared.machine.region) : undefined;
            return { size, ...(typeof region === 'string' && region ? { region } : {}), provider: `${parsed.config.plugin}/${parsed.config.provider}` };
        },
        async fetchRate(machine): Promise<ComputeRate | null> {
            const [plugin, id] = (machine.provider ?? '').split('/');
            const declared = plugin && id ? provider(plugin, id) : undefined;
            if (!declared?.handlers.price) return null;
            const run = await invoke(plugin, declared.handlers.price, { kind: 'runner_price', provider: id, size: machine.size, ...(machine.region ? { region: machine.region } : {}) });
            if (run.outcome !== 'succeeded') throw new Error(`price handler of ${plugin} failed: ${run.error ?? 'unknown error'}`);
            return parsePluginRunnerPriceResult(run.result);
        },
    };
}

/**
 * Start runner providers in the worker: load the provider manifests, start
 * the controller's periodic pass and register the price source. Returns the
 * stop function.
 */
export async function startRunnerProviders(): Promise<() => Promise<void>> {
    const instance = await runnerProviderController();
    registerComputePriceSource(runnerProviderPriceSource((plugin, handler, input, secrets) => instance.deps.invoke(plugin, handler, input, secrets)));
    instance.start();
    const prune = setInterval(() => {
        void instance.store.live().then(live => pruneProviderMachineRuntimes(new Set(live.flatMap(m => (m.runnerId ? [m.runnerId] : [])))))
            .catch(error => logger.debug({ error: (error as Error).message }, '[runner-providers] Could not prune machine runtimes'));
    }, 60_000);
    prune.unref?.();
    logger.info({ providers: [...manifests.keys()] }, '[runner-providers] Started the provisioning controller');
    return async () => { clearInterval(prune); await instance.stop(); };
}

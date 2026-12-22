import type { PluginCredentialBinding } from '../../plugins/pluginCredentialGeneration.js';
/** Types, limits and errors of the runner provider controller (see `runnerProviderController.ts`). */
import type { EventEmitter } from 'node:events';
import type { Knex } from 'knex';
import { PLUGIN_HANDLER_TIMEOUT_MS, PLUGIN_PROVIDER_AGENT_RUNTIME, parseProviderRunnerConfig, runnerBootstrapUrl } from '@propr/shared';
import type { AgentRunnerDefinition, PluginHandlerInput, PluginHandlerRun, PluginManifest, PluginRunnerBootstrap, PluginRunnerProvider, ProviderRunnerConfig } from '@propr/shared';
import type { ProviderMachine } from './runnerProviderMachines.js';

/** A provider-backed runner as the controller drives it. */
export interface ProviderRunnerTarget {
    definition: AgentRunnerDefinition;
    config: ProviderRunnerConfig;
    provider: PluginRunnerProvider;
    /** Runs one machine holds: one on an ephemeral provider. */
    runsPerMachine: number;
}

/** The provider-backed runners and their providers, and the definitions that do not resolve to one. */
// The runner name can be reused for a different service. The machine's owner cannot.
export function belongsToProvider(machine: ProviderMachine, target: ProviderRunnerTarget): boolean {
    return machine.pluginId === target.config.plugin && machine.providerId === target.provider.id;
}

export interface ProviderRunnerTargets { targets: ProviderRunnerTarget[]; invalid: { definition: AgentRunnerDefinition; reason: string }[] }

/** Resolve the runner definitions of kind `plugin` against the plugins' current manifests. */
export async function resolveProviderTargets(deps: Pick<RunnerProviderControllerDeps, 'definitions' | 'manifest'>): Promise<ProviderRunnerTargets> {
    const result: ProviderRunnerTargets = { targets: [], invalid: [] };
    for (const definition of deps.definitions().filter(d => d.kind === PLUGIN_PROVIDER_AGENT_RUNTIME)) {
        const parsed = parseProviderRunnerConfig(definition.settings);
        if ('error' in parsed) { result.invalid.push({ definition, reason: parsed.error }); continue; }
        const manifest = await deps.manifest(parsed.config.plugin).catch(() => undefined);
        const provider = manifest?.contributes.runnerProviders.find(p => p.id === parsed.config.provider);
        if (!provider) { result.invalid.push({ definition, reason: `plugin ${parsed.config.plugin} has no runner provider ${parsed.config.provider}` }); continue; }
        result.targets.push({ definition, config: parsed.config, provider, runsPerMachine: provider.mode === 'ephemeral' ? 1 : parsed.config.runsPerMachine });
    }
    return result;
}

/** Whether a provider-backed runner may take new runs now, and why not. */
export interface ProviderRunnerAvailability {
    usable: boolean;
    reason?: string;
    /** Turned off for good (the runner or its plugin disabled, or the plugin uninstalled): machines still up drain, none is kept warm. */
    retiring?: boolean;
}

export type ProviderPluginHealth = ProviderRunnerAvailability;

/** Internal transport evidence from the exact authenticated request that failed. */
export type RunnerProviderCall = PluginHandlerRun & { credentialRefusal?: PluginCredentialBinding; acceptedCredentials?: PluginCredentialBinding[]; outdatedSuccess?: boolean };

/** Only the provider's observation of absence, not the controller's local destroyed state. */
export type ProviderRemoval = 'provider_confirmed' | void;

export function providerRemoval(machine: Pick<ProviderMachine, 'machineId' | 'provisioningId'>, result: PluginHandlerRun['result']): ProviderRemoval {
    if (machine.machineId && result && typeof result === 'object' && !Array.isArray(result)
        && result.removedMachineId === machine.machineId && result.provisioningId === machine.provisioningId) return 'provider_confirmed';
}

export interface EnrolledMachineRunner { state: 'pending' | 'active' | 'revoked' | 'missing'; connected: boolean }

export interface RunnerProviderControllerDeps {
    database: Knex;
    /** Every runner definition now (the controller drives those of kind `plugin`). */
    definitions(): AgentRunnerDefinition[];
    /** The plugin's current manifest, if it is in the registry. */
    manifest(pluginId: string): Promise<PluginManifest | undefined>;
    /** Run one handler of the plugin; never throws. `secretInputs` are redacted from its logs and refused by its state. */
    invoke(pluginId: string, handler: string, input: PluginHandlerInput, secretInputs?: readonly string[]): Promise<RunnerProviderCall>;
    /**
     * Whether the plugin can serve its providers: installed, enabled, granted `runners.provision`, deliveries not paused or
     * degraded.
     */
    pluginHealth(pluginId: string): Promise<ProviderPluginHealth>;
    credentialGeneration(pluginId: string, connection: string): Promise<string | null>;
    /** Create the pending runner a machine enrols as, with a one-time enrolment token. */
    createMachineRunner(input: { id: string; name: string; ephemeral: boolean; plugin: string; tokenTtlMs: number }): Promise<{ token: string }>;
    /** Mint a fresh one-time token for a machine runner that has not enrolled yet (a retried `provision`). */
    mintMachineRunnerToken(runnerId: string, tokenTtlMs: number): Promise<{ token: string }>;
    /**
     * Store a machine's enrolment token for a one-time bootstrap handoff and
     * return the code that redeems it (see `runnerBootstrapHandoff.ts`). When
     * set, `provision` also receives `bootstrap` (the redemption URL and code).
     */
    createBootstrapHandoff?(input: { runnerId: string; token: string; ttlMs: number }): Promise<{ code: string }>;
    /** Record the provider's machine id on the enrolled runner. */
    recordMachineId?(runnerId: string, machineId: string): Promise<void>;
    /** The enrolled runner's state and whether it is connected. */
    machineRunner(runnerId: string): Promise<EnrolledMachineRunner>;
    /** Revoke and delete a destroyed machine's runner, so it can never reconnect. */
    retireMachineRunner(runnerId: string): Promise<void>;
    /** Tell the operators that a machine could not be destroyed. */
    notifyDestroyFailure?(machine: ProviderMachine): Promise<void>;
    /** The `propr-instance` tag of this instance's machines. */
    instanceId: string;
    /** The URL machines reach this instance at; provisioning is refused without one. */
    instanceUrl: string | null;
    environment?: NodeJS.ProcessEnv;
    now?: () => number;
    /** A claim not renewed for this long has lapsed (its worker is gone). Default 5 minutes. */
    claimLapseMs?: number;
    /** How often `list` looks for orphans. Default 10 minutes. */
    listIntervalMs?: number;
    /** How often `tick` runs once started. Default 15 seconds. */
    tickIntervalMs?: number;
}

/** Destroy attempts after which the operators are told. */
export const DESTROY_FAILURE_NOTICE_AFTER = 3;
/** Provision attempts of one machine before it is given up (and destroyed by provisioning id). */
export const PROVISION_MAX_ATTEMPTS = 3;
/** Consecutive failed provider calls after which the runner is unavailable for a while. */
export const PROVIDER_FAILING_AFTER = 3;
export const PROVIDER_FAILING_COOLDOWN_MS = 5 * 60_000;
export const TOKEN_MARGIN_MS = 5 * 60_000;
export const STATUS_INTERVAL_MS = 60_000;
/**
 * How long a provision attempt is held by the worker that took it (a `list`
 * to adopt an earlier attempt's machine and the `provision` call, each up to
 * the handler timeout): other workers' passes do not retry it meanwhile. A
 * worker lost mid-attempt leaves it to be retried once the lease ran out.
 */
export const PROVISION_LEASE_MS = 2 * PLUGIN_HANDLER_TIMEOUT_MS + 60_000;

/** Delay before retry `attempt` (1-based): 30 s doubling, at most 30 minutes. */
export const providerRetryDelayMs = (attempt: number): number => Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));

/** Thrown to a run waiting for a machine when its runner cannot provide one. */
/** Store a machine's token for a bootstrap handoff, when the deps support one, and return what `provision` gets. */
export async function createBootstrap(
    deps: RunnerProviderControllerDeps, instanceUrl: string, input: { runnerId: string; token: string; ttlMs: number },
): Promise<PluginRunnerBootstrap | undefined> {
    const handoff = await deps.createBootstrapHandoff?.(input);
    return handoff ? { url: runnerBootstrapUrl(instanceUrl), code: handoff.code } : undefined;
}

export class ProviderRunnerUnavailableError extends Error {
    constructor(runner: string, reason: string) {
        super(`Provider runner ${runner} cannot start a machine: ${reason}`);
        this.name = 'ProviderRunnerUnavailableError';
    }
}

/** Resolves when `emitter` emits `event`, after `ms`, or when `signal` aborts, whichever comes first. */
export function nextEvent(emitter: EventEmitter, event: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            emitter.off(event, done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
        emitter.once(event, done);
    });
}

/**
 * Provider-backed runners: a runner definition of kind `plugin` whose machines
 * a plugin's runner provider starts and stops (see `contributes.runnerProviders`
 * in the plugin manifest). The definition is the parent of the individual
 * runners its machines enrol: placement and the admission limit see the parent.
 *
 * The definition's settings say which provider it uses, its scaling limits and
 * the provider settings the administrator chose (`provider.<key>`):
 *
 * ```json
 * { "id": "cloud", "kind": "plugin", "limit": 8, "settings": {
 *     "plugin": "acme-cloud", "provider": "vm", "maxMachines": 4, "minWarm": 1,
 *     "idleSeconds": 600, "joinTimeoutSeconds": 600, "provider.region": "eu-west" } }
 * ```
 *
 * `limit` bounds the concurrent runs; a machine holds `runsPerMachine` of them
 * (always one on an `ephemeral` provider); `maxMachines` is a hard spend guard;
 * `PROPR_PROVIDER_MACHINES_MAX` bounds the machines of every provider runner together.
 */
import type { PluginRunnerSettings } from './pluginSdk.js';

/** The runtime kind of provider-backed runners. */
export const PLUGIN_PROVIDER_AGENT_RUNTIME = 'plugin';
/** Prefix of the provider settings in a provider-backed runner's settings. */
export const PROVIDER_RUNNER_SETTING_PREFIX = 'provider.';
/** Environment: the most machines all provider-backed runners together may have (default 10). */
export const PROVIDER_MACHINES_MAX_ENV = 'PROPR_PROVIDER_MACHINES_MAX';
export const DEFAULT_PROVIDER_MACHINES_MAX = 10;
/** Environment: the URL provisioned machines reach this instance at (default `API_PUBLIC_URL`). */
export const PROVIDER_INSTANCE_URL_ENV = 'PROPR_RUNNER_INSTANCE_URL';

/** Where, under the instance URL, a provisioned machine redeems its one-time bootstrap code for its enrolment token. */
export const RUNNER_BOOTSTRAP_PATH = '/api/runners/bootstrap';
/** `value` without its trailing slashes (a linear scan: no backtracking regular expression on configured URLs). */
export function trimTrailingSlashes(value: string): string {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end--;
    return value.slice(0, end);
}
/** The bootstrap redemption URL of an instance URL. */
export const runnerBootstrapUrl = (instanceUrl: string): string => `${trimTrailingSlashes(instanceUrl)}${RUNNER_BOOTSTRAP_PATH}`;

export const DEFAULT_PROVIDER_IDLE_SECONDS = 600;
export const DEFAULT_RUNS_PER_HOST_MACHINE = 2;
export const DEFAULT_PROVIDER_JOIN_TIMEOUT_SECONDS = 600;
/** Bounds of the scaling settings. */
export const PROVIDER_RUNNER_LIMITS = { maxMachines: 100, idleSeconds: { min: 60, max: 7 * 24 * 3600 }, joinTimeoutSeconds: { min: 60, max: 3600 } } as const;

export interface ProviderRunnerConfig {
    plugin: string;
    provider: string;
    /** Hard maximum of machines of this runner at once. */
    maxMachines: number;
    /** Concurrent runs one machine holds: 1 for an `ephemeral` provider; `runsPerMachine` (default 2) for a `host` one. */
    runsPerMachine: number;
    /** Host machines kept running while idle. */
    minWarm: number;
    /** A host machine idle this long is destroyed. */
    idleMs: number;
    /** A machine whose runner has not joined this long after `provision` is destroyed. */
    joinTimeoutMs: number;
    /** The provider settings the administrator chose, without the prefix. */
    settings: PluginRunnerSettings;
}

const SLUG = /^[a-z][a-z0-9_-]{0,47}$/;

function wholeNumber(value: unknown, label: string, min: number, max: number, fallback?: number): number | string {
    if ((value === undefined || value === '') && fallback !== undefined) return fallback;
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) return `${label} must be a whole number from ${min} to ${max}`;
    return number;
}

/** The provider, scaling limits and provider settings of a `plugin` runner definition's settings, or why they are invalid. */
export function parseProviderRunnerConfig(settings: Readonly<Record<string, unknown>> | undefined): { config: ProviderRunnerConfig } | { error: string } {
    const values = settings ?? {};
    const plugin = typeof values.plugin === 'string' ? values.plugin.trim() : '';
    const provider = typeof values.provider === 'string' ? values.provider.trim() : '';
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(plugin) || plugin.length > 48) return { error: 'settings.plugin must name the plugin that provides the runner' };
    if (!SLUG.test(provider)) return { error: 'settings.provider must name one of the plugin\'s runner providers' };
    const maxMachines = wholeNumber(values.maxMachines, 'settings.maxMachines', 1, PROVIDER_RUNNER_LIMITS.maxMachines);
    if (typeof maxMachines === 'string') return { error: maxMachines };
    const minWarm = wholeNumber(values.minWarm, 'settings.minWarm', 0, maxMachines, 0);
    if (typeof minWarm === 'string') return { error: minWarm };
    const idle = wholeNumber(values.idleSeconds, 'settings.idleSeconds', PROVIDER_RUNNER_LIMITS.idleSeconds.min, PROVIDER_RUNNER_LIMITS.idleSeconds.max, DEFAULT_PROVIDER_IDLE_SECONDS);
    if (typeof idle === 'string') return { error: idle };
    const join = wholeNumber(values.joinTimeoutSeconds, 'settings.joinTimeoutSeconds', PROVIDER_RUNNER_LIMITS.joinTimeoutSeconds.min, PROVIDER_RUNNER_LIMITS.joinTimeoutSeconds.max, DEFAULT_PROVIDER_JOIN_TIMEOUT_SECONDS);
    if (typeof join === 'string') return { error: join };
    const runsPerMachine = wholeNumber(values.runsPerMachine, 'settings.runsPerMachine', 1, 64, DEFAULT_RUNS_PER_HOST_MACHINE);
    if (typeof runsPerMachine === 'string') return { error: runsPerMachine };
    const providerSettings: PluginRunnerSettings = {};
    for (const [key, value] of Object.entries(values)) {
        if (!key.startsWith(PROVIDER_RUNNER_SETTING_PREFIX)) continue;
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return { error: `settings.${key} must be a string, number or boolean` };
        providerSettings[key.slice(PROVIDER_RUNNER_SETTING_PREFIX.length)] = value;
    }
    return { config: { plugin, provider, maxMachines, runsPerMachine, minWarm, idleMs: idle * 1000, joinTimeoutMs: join * 1000, settings: providerSettings } };
}

/** The instance-wide maximum of provider machines from `PROPR_PROVIDER_MACHINES_MAX`; the default when unset or invalid. */
export function providerMachinesMax(environment: Readonly<Record<string, string | undefined>>): number {
    const raw = environment[PROVIDER_MACHINES_MAX_ENV]?.trim();
    const value = raw ? Number(raw) : NaN;
    return Number.isInteger(value) && value >= 0 ? value : DEFAULT_PROVIDER_MACHINES_MAX;
}

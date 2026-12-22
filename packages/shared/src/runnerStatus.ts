import type { AgentRunnerRate } from './agentRunners.js';
import type { PluginRunnerProviderMode, PluginSettings, PluginRunnerCapability } from './plugins.js';
import type { RemoteRunner, RemoteRunnerEnrolmentToken, RemoteRunnerState } from './remoteRunners.js';

/**
 * The runners read model every operator surface shows (Settings > Runners,
 * `propr runner list`, the `list_runners` MCP tool, `propr status`): each
 * runner definition (built-in, operator-defined, remote, provider-backed)
 * joined with its enrolled machine, its limits, its admission counts, its
 * rate and its package status. Served by `GET /api/admin/runners/status`.
 */

/** Where a runner's connection stands. Built-in runners of the worker host are `not_applicable`. */
export const RUNNER_CONNECTION_STATES = ['connected', 'disconnected', 'pending', 'revoked', 'not_applicable'] as const;
export type RunnerConnectionState = typeof RUNNER_CONNECTION_STATES[number];

/** Health as the system health watcher reports it: `at_limit` only once the runner stayed full for the alert window. */
export const RUNNER_HEALTH_STATES = ['ok', 'disabled', 'disconnected', 'at_limit'] as const;
export type RunnerHealth = typeof RUNNER_HEALTH_STATES[number];

/** Where a runner's compute rate comes from: its definition, its provider's price, `PROPR_COMPUTE_RATES`, or none known. */
export const RUNNER_RATE_SOURCES = ['operator', 'provider', 'rate_table', 'none'] as const;
export type RunnerRateSource = typeof RUNNER_RATE_SOURCES[number];

export interface RunnerLimits {
    /** What the runner infers from its own resources (`AgentRuntime.capacity()`); null when nothing bounds it or it is unknown. */
    inferred: number | null;
    /** Where the inference came from, for operators. */
    inferredSource: string | null;
    /** The operator's limit on the runner's definition; null when none is set. */
    operator: number | null;
    /** The lower of the two; null when neither bounds the runner (the global limit still applies). */
    effective: number | null;
}

/** Waiting launches by reason, from the admission ledger. */
export interface RunnerWaitReasons {
    globalLimit: number;
    agentCeiling: number;
    runnerLimit: number;
    recovering: number;
    starting: number;
}

/** Load the runner reports, from the resource samples of its runs (throttled). */
export interface RunnerLoad {
    /** CPU cores in use by its runs (CPU seconds per second). */
    cpuCores: number | null;
    /** CPUs the runner's engine offers. */
    cpuTotal: number | null;
    memoryBytes: number | null;
    memoryTotalBytes: number | null;
    sampledAt: string;
}

export interface RunnerPackageStatus {
    status: 'disabled' | 'pending' | 'building' | 'ready' | 'failed';
    activePackages: string[];
    error?: string;
}

export const RUNNER_MACHINE_STATES = ['provisioning', 'starting', 'ready', 'destroying', 'destroyed'] as const;
export type RunnerMachineState = typeof RUNNER_MACHINE_STATES[number];

/** A machine a provider plugin provisioned for a provider-backed runner. */
export interface RunnerMachine {
    provisioningId: string;
    machineId: string | null;
    /** The enrolled runner on the machine, once it joined. */
    runnerId: string | null;
    mode: 'host' | 'ephemeral';
    state: RunnerMachineState;
    requestedAt: string;
    joinedAt: string | null;
    destroyedAt: string | null;
    /** Seconds since it was requested (to its destruction, for a destroyed machine). */
    ageSeconds: number;
    /** List-price cost so far at the runner's hourly rate; null when no rate is known. */
    costUsd: number | null;
    lastError: string | null;
    /**
     * A live machine started with provider settings the runner no longer has
     * (its server type or location was edited): it takes no new runs and is
     * retired once its runs end.
     */
    outdated?: boolean;
}

/** The provider plugin behind a provider-backed runner and its scaling limits. */
export interface RunnerProviderInfo {
    plugin: string;
    provider: string;
    mode: PluginRunnerProviderMode | null;
    maxMachines: number;
    minWarm: number;
    runsPerMachine: number;
    idleSeconds: number;
    joinTimeoutSeconds: number;
    /** Provider settings as configured (the plugin's manifest names them). */
    settings: Record<string, string | number | boolean>;
}

/** The enrolled machine (`runners` table) a `remote` runner definition drives. */
export interface RunnerEnrolment {
    runnerId: string;
    name: string;
    state: RemoteRunnerState;
    publicKeyFingerprint: string | null;
    enrolmentTokenExpiresAt: string | null;
    enrolledAt: string | null;
    /** When this machine was revoked, not the last heartbeat or when a particular slot was acquired. */
    revokedAt?: string | null;
    labels: string[];
}

export interface RunnerStatus {
    /** The runner id agents name. */
    id: string;
    /** Runtime kind: `docker`, `sprites`, `fly-machines`, `remote`, `ephemeral`, `plugin`, … */
    kind: string;
    builtIn: boolean;
    enabled: boolean;
    /** The enrolled machine's display name, when there is one. */
    name: string | null;
    os: string | null;
    arch: string | null;
    /** Runs execute the amd64 agent image under emulation; null when unknown. */
    emulated: boolean | null;
    connection: RunnerConnectionState;
    lastSeenAt: string | null;
    /** Capabilities the runner offers (`bindMounts`, `restrictedNetwork`, `reattach`, `mcpRunnerForward`, `skills`, …). */
    capabilities: string[];
    limits: RunnerLimits;
    running: number;
    /** Oldest charged slot on a revoked runner definition; null if a legacy record has no admission time. */
    oldestHeldSince?: string | null;
    waiting: number;
    waitReasons: RunnerWaitReasons;
    rate: AgentRunnerRate | null;
    rateSource: RunnerRateSource;
    /** Hourly list price at that rate; null when it depends on measured usage or is unknown. */
    hourlyUsd: number | null;
    packages: RunnerPackageStatus | null;
    load: RunnerLoad | null;
    enrolment: RunnerEnrolment | null;
    provider: RunnerProviderInfo | null;
    /** Provider-backed runners: machines not yet destroyed, then the most recently destroyed. */
    machines: RunnerMachine[];
    /** Aliases of the enabled agents that list this runner (in any position). */
    usedBy: string[];
    health: RunnerHealth;
    /** When the runner was first seen with no free slot in the current episode. */
    atLimitSince: string | null;
}

/** An installed plugin's runner provider an administrator can add a runner of. */
export interface RunnerProviderType {
    plugin: string;
    pluginName: string;
    provider: string;
    name: string;
    description?: string;
    mode: PluginRunnerProviderMode;
    /** The manifest's settings schema for a runner of this type (`provider.<key>` in the runner settings). */
    settings: PluginSettings;
    capabilities: { add: PluginRunnerCapability[]; remove: PluginRunnerCapability[] };
    priced: boolean;
}

export interface RunnersStatusResponse {
    asOf: string;
    runners: RunnerStatus[];
    providerTypes: RunnerProviderType[];
    /** Seconds a runner must stay full before it reports `at_limit`. */
    atLimitAlertSeconds: number;
}

/** How a new remote machine joins: the one-time token, the join command, and the same over SSH. */
export interface RunnerJoinInstructions {
    token: string;
    expiresAt: string;
    instanceUrl: string;
    /** `propr runner join <url> --token <token> --no-connect && propr runner install`. */
    command: string;
    /** The same command run on `user@host` over SSH; `<user@host>` is a placeholder unless `sshTarget` was given. */
    sshCommand: string;
}

export interface AddRemoteRunnerResponse {
    runner: RunnerStatus | null;
    join: RunnerJoinInstructions;
}

/**
 * A pending runner's replaced enrolment token (`POST /api/admin/runners/:id/enrolment-token`):
 * how a machine joins when the first token was lost or expired. `join` is
 * absent when no instance URL is configured.
 */
export interface RotateRunnerEnrolmentTokenResponse {
    runner: RemoteRunner;
    enrolment: RemoteRunnerEnrolmentToken;
    join?: RunnerJoinInstructions;
}

export interface RunnerConnectionTestResult {
    runner: string;
    ok: boolean;
    detail: string;
    testedAt: string;
}

/** Socket.IO event carrying runner state changes to clients that may see instance settings. */
export const RUNNER_UPDATE = 'runner:update';
/** Redis channel the runner events travel on between processes. */
export const RUNNER_EVENTS_CHANNEL = 'propr:events:runners'; // REDIS_CHANNELS.RUNNERS
/** Client → server: join and leave the runner room (requires `instance.manage_settings`). */
export const RUNNER_SUBSCRIBE = 'subscribe:runners';
export const RUNNER_UNSUBSCRIBE = 'unsubscribe:runners';

export const RUNNER_UPDATE_CHANGES = [
    'connected', 'disconnected', 'revoked', 'enabled', 'disabled', 'limit_changed', 'rate_changed', 'settings_changed', 'created', 'removed',
    'machine_starting', 'machine_ready', 'machine_destroyed', 'machine_failed', 'counts', 'load',
] as const;
export type RunnerUpdateChange = typeof RUNNER_UPDATE_CHANGES[number];

export interface RunnerUpdatePayload {
    eventType: typeof RUNNER_UPDATE;
    runnerId: string;
    change: RunnerUpdateChange;
    occurredAt: string;
    /** `counts`: the runner's admission counts now. */
    running?: number;
    waiting?: number;
    /** `load`: the latest sample (at most one per runner every few seconds). */
    load?: RunnerLoad;
    /** `machine_*`: the machine concerned. */
    machine?: { provisioningId: string; machineId: string | null; state: RunnerMachineState };
}

export function isRunnerUpdatePayload(value: unknown): value is RunnerUpdatePayload {
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return record.eventType === RUNNER_UPDATE
        && typeof record.runnerId === 'string' && record.runnerId.length > 0 && record.runnerId.length <= 64
        && typeof record.change === 'string' && (RUNNER_UPDATE_CHANGES as readonly string[]).includes(record.change)
        && typeof record.occurredAt === 'string';
}

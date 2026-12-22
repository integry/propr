/**
 * The pure parts of the runners read model: the stored rows it reads, how a
 * row becomes a runner's host, enrolment, counts, health and provider, the
 * at-limit tracking, and the checks of an operator's provider runner request.
 */
import type { Knex } from 'knex';
import {
    PLUGIN_PROVIDER_AGENT_RUNTIME, parseProviderRunnerConfig,
    type AgentRunnerDefinition, type AgentRunnerRate, type RunnerConnectionState, type RunnerHealth, type RunnerMachine,
    type RunnerProviderType, type RunnerRateSource, type RunnerStatus,
} from '@propr/shared';
import type { AgentAdmissionRunnerReport } from '../agents/agentRunAdmissionSnapshot.js';
import { RemoteRunnerError } from './remoteRunnerInput.js';

export interface EnrolledRow {
    id: string; name: string; kind: string; state: 'pending' | 'active' | 'revoked'; public_key_fingerprint: string | null;
    enrolment_token_hash: string | null; enrolment_token_expires_at: string | number | Date | null; last_seen_at: string | number | Date | null;
    connected_at: string | number | Date | null; reported_capacity: string | null; labels: string; provider_plugin: string | null;
    enrolled_at: string | number | Date | null; revoked_at: string | number | Date | null;
}

export interface MachineRow {
    provisioning_id: string; runner: string; runner_id: string | null; machine_id: string | null; mode: 'host' | 'ephemeral'; state: RunnerMachine['state'];
    requested_at: number | string; joined_at: number | string | null; destroyed_at: number | string | null; last_error: string | null;
    /** The provider settings the machine was started with (JSON). */
    settings?: string | null;
}

export function iso(value: string | number | Date | null | undefined): string | null {
    if (value === null || value === undefined || value === '') return null;
    const date = value instanceof Date ? value
        : new Date(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseObject(value: string | null): Record<string, unknown> {
    if (!value) return {};
    try {
        const parsed: unknown = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
}

export function parseLabels(value: string): string[] {
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((label): label is string => typeof label === 'string') : [];
    } catch { return []; }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
        promise.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(fallback); });
    });
}

/** Tracks how long each runner has been full, per process, for the `at_limit` health and event. */
export class RunnerPressureTracker {
    private readonly since = new Map<string, number>();
    private readonly reported = new Set<string>();

    /** Records the runner's state now; returns when it became full in this episode (null when it is not full). */
    observe(runnerId: string, full: boolean, now: number): number | null {
        if (!full) {
            this.since.delete(runnerId);
            this.reported.delete(runnerId);
            return null;
        }
        let since = this.since.get(runnerId);
        if (since === undefined) this.since.set(runnerId, since = now);
        return since;
    }

    /** True once per episode, the first time it is asked after the episode became sustained. */
    takeReport(runnerId: string): boolean {
        if (this.reported.has(runnerId)) return false;
        this.reported.add(runnerId);
        return true;
    }
}

const processPressure = new RunnerPressureTracker();

/** This process's at-limit tracking, shared by every runner status service it creates. */
export function processRunnerPressure(): RunnerPressureTracker {
    return processPressure;
}

/**
 * Write the `runner.at_limit` journal event, once per episode, for every
 * runner reported `at_limit` (full for the alert window). Returns the runners reported.
 */
export async function reportSustainedRunnerPressure(runners: readonly RunnerStatus[], options: { tracker?: RunnerPressureTracker; now?: number; database?: Knex } = {}): Promise<string[]> {
    const tracker = options.tracker ?? processPressure;
    const now = options.now ?? Date.now();
    const reported: string[] = [];
    const { appendRunnerEvent } = await import('./runnerEvents.js');
    for (const runner of runners) {
        if (runner.health !== 'at_limit' || !runner.atLimitSince || runner.limits.effective === null || !tracker.takeReport(runner.id)) continue;
        const since = new Date(runner.atLimitSince).getTime();
        await appendRunnerEvent('at_limit', runner.id, {
            runner: runner.id, kind: runner.kind, limit: runner.limits.effective, running: runner.running, waiting: runner.waiting,
            since: runner.atLimitSince, sustainedSeconds: Math.round((now - since) / 1000), usedBy: runner.usedBy,
        }, { dedupeKey: `at_limit:${runner.id}:${Math.floor(since / 60_000)}`, ...(options.database ? { database: options.database } : {}) });
        reported.push(runner.id);
    }
    return reported;
}

/** Whether the runner has no free slot: at (or over) its effective limit with launches waiting, or at a limit of zero. */
export function runnerIsFull(limit: number | null, inUse: number, waiting: number): boolean {
    if (limit === null) return false;
    return inUse >= limit && (waiting > 0 || limit === 0);
}

const ZERO_WAITS = { total: 0, globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 };

export function fallbackRate(def: AgentRunnerDefinition): { rate: AgentRunnerRate | null; source: RunnerRateSource; hourlyUsd: number | null } {
    return { rate: def.rate ?? null, source: def.rate ? 'operator' : 'none', hourlyUsd: null };
}

export function effectiveLimitOf(inferred: number | null, operator: number | null): number | null {
    const limits = [inferred, operator].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    return limits.length ? Math.max(0, Math.min(...limits)) : null;
}

export function admissionCounts(admission: AgentAdmissionRunnerReport | undefined): Pick<RunnerStatus, 'running' | 'waiting' | 'waitReasons'> {
    const waiting = admission?.waiting ?? ZERO_WAITS;
    return {
        running: admission?.inUse ?? 0, waiting: waiting.total,
        waitReasons: { globalLimit: waiting.globalLimit, agentCeiling: waiting.agentCeiling, runnerLimit: waiting.runnerLimit ?? 0, recovering: waiting.recovering, starting: waiting.starting },
    };
}

export function healthOf(enabled: boolean, connection: RunnerConnectionState, pressure: { since: number | null; now: number; alertMs: number }): RunnerHealth {
    const { since, now, alertMs } = pressure;
    if (!enabled) return 'disabled';
    if (connection === 'disconnected') return 'disconnected';
    return since !== null && now - since >= alertMs ? 'at_limit' : 'ok';
}

const WORKER_HOST_KINDS = new Set(['docker', 'sprites', 'fly-machines']);

/** Operating system, architecture and emulation, from what the runner reported (worker-host kinds run Linux). */
export function hostOf(def: AgentRunnerDefinition, enrolled: EnrolledRow | undefined): Pick<RunnerStatus, 'os' | 'arch' | 'emulated'> {
    const reported = parseObject(enrolled?.reported_capacity ?? null);
    const host = (reported.host && typeof reported.host === 'object' ? reported.host : {}) as Record<string, unknown>;
    const execution = (reported.agentImage as { execution?: string } | undefined)?.execution;
    return {
        os: typeof host.os === 'string' ? host.os : WORKER_HOST_KINDS.has(def.kind) ? 'linux' : null,
        arch: typeof host.arch === 'string' ? host.arch : null,
        emulated: execution === 'emulated' ? true : execution === 'native' ? false : null,
    };
}

export function enrolmentOf(enrolled: EnrolledRow): NonNullable<RunnerStatus['enrolment']> {
    return {
        runnerId: enrolled.id, name: enrolled.name, state: enrolled.state, publicKeyFingerprint: enrolled.public_key_fingerprint,
        enrolmentTokenExpiresAt: enrolled.enrolment_token_hash ? iso(enrolled.enrolment_token_expires_at) : null,
        enrolledAt: iso(enrolled.enrolled_at), revokedAt: enrolled.state === 'revoked' ? iso(enrolled.revoked_at) : null, labels: parseLabels(enrolled.labels),
    };
}

/** A provider-backed runner's provider and scaling limits; its mode is the mode of the machines it provisioned. */
export function providerOf(def: AgentRunnerDefinition, machines: RunnerMachine[]): RunnerStatus['provider'] {
    if (def.kind !== PLUGIN_PROVIDER_AGENT_RUNTIME) return null;
    const parsed = parseProviderRunnerConfig(def.settings);
    if (!('config' in parsed)) return null;
    const { config } = parsed;
    return {
        plugin: config.plugin, provider: config.provider, mode: machines.length ? machines[0].mode : null,
        maxMachines: config.maxMachines, minWarm: config.minWarm, runsPerMachine: config.runsPerMachine,
        idleSeconds: Math.round(config.idleMs / 1000), joinTimeoutSeconds: Math.round(config.joinTimeoutMs / 1000), settings: { ...config.settings },
    };
}

/** A provider runner's settings from an add request, checked against the provider's manifest schema. */
export function providerRunnerSettings(type: RunnerProviderType, input: Record<string, unknown>): Record<string, string | number | boolean> {
    const settings: Record<string, string | number | boolean> = { plugin: type.plugin, provider: type.provider };
    for (const key of ['maxMachines', 'minWarm', 'runsPerMachine', 'idleSeconds', 'joinTimeoutSeconds'] as const) {
        if (input[key] !== undefined && input[key] !== null) settings[key] = input[key] as number;
    }
    const given = input.settings && typeof input.settings === 'object' && !Array.isArray(input.settings) ? input.settings as Record<string, unknown> : {};
    const name = `${type.plugin}/${type.provider}`;
    for (const [key, value] of Object.entries(given)) {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw invalidSettings(`settings.${key} must be a string, number or boolean`);
        if (!Object.hasOwn(type.settings.properties ?? {}, key)) throw invalidSettings(`settings.${key} is not a setting of runner provider ${name}`);
        settings[`provider.${key}`] = value;
    }
    for (const required of type.settings.required ?? []) {
        if (settings[`provider.${required}`] === undefined || settings[`provider.${required}`] === '') throw invalidSettings(`settings.${required} is required by runner provider ${name}`);
    }
    const parsed = parseProviderRunnerConfig(settings);
    if ('error' in parsed) throw invalidSettings(parsed.error);
    return settings;
}

const invalidSettings = (message: string) => new RemoteRunnerError(message, 400, 'INVALID_RUNNER_SETTINGS');

/** A positive whole limit, or undefined when none is given. */
export function optionalLimit(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new RemoteRunnerError('limit must be a positive whole number', 400, 'INVALID_RUNNER_LIMIT');
    return value;
}

/**
 * Runner events, in two forms:
 *
 * - **Journal events** (`runner` domain: `connected`, `disconnected`,
 *   `at_limit`, `provision_failed`) appended to the event journal under the
 *   instance stream (`INSTANCE_EVENT_STREAM`). The journal is per repository;
 *   runner events belong to none, so they get one instance-wide stream in the
 *   same table rather than a second journal: plugins subscribe to them like to
 *   any journal event (`on: runner.disconnected`), cursors, retries and
 *   retention work unchanged, and a plugin limited to some repositories still
 *   receives them. See docs/docs/operations/runners.md.
 * - **Socket updates** (`runner:update`) published on the Redis runner
 *   channel; the API relays them only to sockets that may see instance
 *   settings. Load samples are throttled to one per runner every
 *   {@link RUNNER_LOAD_THROTTLE_MS}.
 *
 * Both are best effort: a failure is logged and never fails the caller.
 */
import type { Knex } from 'knex';
import {
    INSTANCE_EVENT_STREAM, REDIS_CHANNELS, RUNNER_UPDATE,
    type AgentRunnerDefinition, type RunnerAtLimitEventPayload, type RunnerConnectionEventPayload, type RunnerEventType, type RunnerLoad,
    type RunnerProvisionFailedEventPayload, type RunnerUpdatePayload,
} from '@propr/shared';
import logger from '../utils/logger.js';
import { enrolledRunnerIdOf } from './runnerStatusDefaults.js';

/** One load update per runner at most this often. */
export const RUNNER_LOAD_THROTTLE_MS = 5_000;

type RunnerJournalPayload = {
    connected: RunnerConnectionEventPayload;
    disconnected: RunnerConnectionEventPayload;
    at_limit: RunnerAtLimitEventPayload;
    provision_failed: RunnerProvisionFailedEventPayload;
};

export interface RunnerEventSinks {
    /** Optional configuration readers for isolated connection event tests. */
    readDefinitions?: () => Promise<AgentRunnerDefinition[]>;
    readDependents?: () => Promise<Map<string, string[]>>;
    /** Publishes a socket update; defaults to the Redis event publisher. */
    publish?: (payload: RunnerUpdatePayload) => Promise<unknown>;
    /** The database the journal is written to; defaults to the instance database. */
    database?: Knex;
}

let sinks: RunnerEventSinks = {};

/** Test seam: replace where runner events go. Returns a restore function. */
export function setRunnerEventSinks(next: RunnerEventSinks): () => void {
    const previous = sinks;
    sinks = next;
    return () => { sinks = previous; };
}

async function database(): Promise<Knex> {
    return sinks.database ?? (await import('../db/connection.js')).db;
}

/** Publish a `runner:update` to the API processes (and through them to permitted sockets). */
export async function publishRunnerUpdate(update: Omit<RunnerUpdatePayload, 'eventType' | 'occurredAt'> & { occurredAt?: string }): Promise<void> {
    const payload: RunnerUpdatePayload = { ...update, eventType: RUNNER_UPDATE, occurredAt: update.occurredAt ?? new Date().toISOString() };
    try {
        if (sinks.publish) { await sinks.publish(payload); return; }
        const { getEventPublisher } = await import('../utils/eventPublisher.js');
        await getEventPublisher().publishRunnerUpdate(payload);
    } catch (error) {
        logger.debug({ runnerId: update.runnerId, change: update.change, error: (error as Error).message }, 'Could not publish a runner update');
    }
}

/**
 * Append a runner event to the instance stream of the journal, for plugins.
 * `dedupeKey` makes it idempotent (one `at_limit` per episode).
 */
export async function appendRunnerEvent<T extends RunnerEventType>(
    type: T, runnerId: string, payload: RunnerJournalPayload[T], options: { dedupeKey?: string; occurredAt?: string; database?: Knex } = {},
): Promise<void> {
    try {
        const { appendRepositoryEvent } = await import('../services/repositoryEventJournal.js');
        await appendRepositoryEvent(options.database ?? await database(), {
            repository: INSTANCE_EVENT_STREAM, domain: 'runner', type, entityId: runnerId,
            payload: payload as unknown as Record<string, unknown>,
            ...(options.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
            ...(options.occurredAt ? { occurredAt: options.occurredAt } : {}),
        }, { publish: false });
    } catch (error) {
        logger.warn({ runnerId, type, error: (error as Error).message }, 'Could not append a runner event to the journal');
    }
}

/** Connection events identify an enrolment; agents name one or more definitions driving it. */
export async function agentsUsingRunner(runnerId: string): Promise<string[]> {
    try {
        const { runnerDependents } = await import('./runnerDependents.js');
        const { readAgentRunnerDefinitions } = await import('../agents/runtime/agentRunnerStore.js');
        const [definitions, dependents] = await Promise.all([
            (sinks.readDefinitions ?? readAgentRunnerDefinitions)(), (sinks.readDependents ?? runnerDependents)(),
        ]);
        const owners = definitions.filter(def => (def.kind === 'remote' || def.kind === 'ephemeral') && enrolledRunnerIdOf(def) === runnerId);
        // As in listDefinitions, only synthesise an unowned enrolment when no definition shadows its id.
        if (!owners.length && !definitions.some(def => def.id === runnerId)) return dependents.get(runnerId) ?? [];
        return [...new Set(owners.flatMap(def => dependents.get(def.id) ?? []))];
    } catch {
        return [];
    }
}

/** The enrolled runner a connection change is about; `providerPlugin` is set on a provider plugin's machine. */
export interface RunnerConnectionSubject { id: string; name?: string | null; kind?: string; providerPlugin?: string | null }

/**
 * A runner's session opened or ended: the journal event and the socket update.
 * A provider plugin's machine enrols as its own runner row, but operators
 * manage and agents name the provider-backed runner, never the machine: its
 * sessions are not journalled (no `runner.connected`/`runner.disconnected`
 * for plugins to alert on). The provisioning controller's `machine_*` socket
 * updates and `provision_failed` event already cover the machine.
 */
export async function emitRunnerConnectionEvent(
    type: 'connected' | 'disconnected', runner: RunnerConnectionSubject, options: { database?: Knex } = {},
): Promise<void> {
    if (runner.providerPlugin) {
        await publishRunnerUpdate({ runnerId: runner.id, change: type });
        return;
    }
    const usedBy = await agentsUsingRunner(runner.id);
    await Promise.all([
        appendRunnerEvent(type, runner.id, { runner: runner.id, name: runner.name ?? null, kind: runner.kind ?? 'remote', usedBy }, options),
        publishRunnerUpdate({ runnerId: runner.id, change: type }),
    ]);
}

/** A runner connected, disconnected or was revoked: the journal event (connections) and the socket update. */
export async function announceRunnerChange(change: 'connected' | 'disconnected' | 'revoked', runner: RunnerConnectionSubject, database?: Knex): Promise<void> {
    if (change === 'revoked') await publishRunnerUpdate({ runnerId: runner.id, change });
    else await emitRunnerConnectionEvent(change, runner, database ? { database } : {});
}

/**
 * Keep what a connected runner reports about its host (operating system,
 * architecture, engine resources, network enforcement) on its record, beside
 * the agent image probe: Settings shows them while it is offline.
 */
export async function recordRunnerReportedHost(database: Knex, runnerId: string, report: Record<string, unknown>): Promise<void> {
    await database.transaction(async trx => {
        const row = await trx('runners').where({ id: runnerId }).first('reported_capacity') as { reported_capacity: string | null } | undefined;
        if (!row) return;
        let current: unknown = null;
        try { current = row.reported_capacity ? JSON.parse(row.reported_capacity) : null; } catch { current = null; }
        const capacity = current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : {};
        await trx('runners').where({ id: runnerId }).update({ reported_capacity: JSON.stringify({ ...capacity, host: report }), last_seen_at: new Date().toISOString() });
    });
}

// --- Load samples ----------------------------------------------------------

interface RunSample { atMs: number; cpuSeconds?: number; memoryBytes?: number; cpuRate?: number }

const runSamples = new Map<string, Map<string, RunSample>>();
const lastLoadPublish = new Map<string, number>();
const capacityTotals = new Map<string, { cpus: number | null; memoryBytes: number | null }>();

/** What the runner's engine offers, from its capabilities report: the denominator of its load. */
export function noteRunnerResources(runnerId: string, resources: { cpus?: number | null; memoryBytes?: number | null }): void {
    capacityTotals.set(runnerId, { cpus: resources.cpus ?? null, memoryBytes: resources.memoryBytes ?? null });
}

/** The runner's current load from the latest sample of each of its runs. */
export function runnerLoad(runnerId: string, now = Date.now()): RunnerLoad | null {
    const runs = runSamples.get(runnerId);
    if (!runs || runs.size === 0) return null;
    let cpu = 0;
    let memory = 0;
    let anyCpu = false;
    let anyMemory = false;
    for (const sample of runs.values()) {
        if (sample.cpuRate !== undefined) { cpu += sample.cpuRate; anyCpu = true; }
        if (sample.memoryBytes !== undefined) { memory += sample.memoryBytes; anyMemory = true; }
    }
    const totals = capacityTotals.get(runnerId);
    return {
        cpuCores: anyCpu ? Math.round(cpu * 100) / 100 : null,
        cpuTotal: totals?.cpus ?? null,
        memoryBytes: anyMemory ? memory : null,
        memoryTotalBytes: totals?.memoryBytes ?? null,
        sampledAt: new Date(now).toISOString(),
    };
}

/**
 * Record a resource sample of run `runId` on runner `runnerId` (cumulative CPU
 * seconds, current memory) and publish the runner's load, at most once per
 * runner every {@link RUNNER_LOAD_THROTTLE_MS}.
 */
export function recordRunnerLoadSample(runnerId: string, runId: string, sample: { atMs: number; cpuSeconds?: number; memoryBytes?: number }, now = Date.now()): boolean {
    let runs = runSamples.get(runnerId);
    if (!runs) runSamples.set(runnerId, runs = new Map());
    const previous = runs.get(runId);
    const elapsed = previous ? (sample.atMs - previous.atMs) / 1000 : 0;
    const cpuRate = previous?.cpuSeconds !== undefined && sample.cpuSeconds !== undefined && elapsed > 0
        ? Math.max(0, (sample.cpuSeconds - previous.cpuSeconds) / elapsed) : previous?.cpuRate;
    runs.set(runId, { ...sample, ...(cpuRate !== undefined ? { cpuRate } : {}) });
    return maybePublishLoad(runnerId, now);
}

/** A run ended: its samples no longer count towards the runner's load. */
export function forgetRunnerRun(runnerId: string, runId: string, now = Date.now()): void {
    const runs = runSamples.get(runnerId);
    if (!runs?.delete(runId)) return;
    if (runs.size === 0) runSamples.delete(runnerId);
    maybePublishLoad(runnerId, now, true);
}

function maybePublishLoad(runnerId: string, now: number, force = false): boolean {
    const last = lastLoadPublish.get(runnerId) ?? -Infinity;
    if (!force && now - last < RUNNER_LOAD_THROTTLE_MS) return false;
    if (force && now - last < RUNNER_LOAD_THROTTLE_MS && runSamples.has(runnerId)) return false;
    lastLoadPublish.set(runnerId, now);
    const load = runnerLoad(runnerId, now) ?? { cpuCores: 0, cpuTotal: capacityTotals.get(runnerId)?.cpus ?? null, memoryBytes: 0, memoryTotalBytes: capacityTotals.get(runnerId)?.memoryBytes ?? null, sampledAt: new Date(now).toISOString() };
    void publishRunnerUpdate({ runnerId, change: 'load', load, occurredAt: load.sampledAt });
    return true;
}

/** Test seam: forget every sample and throttle. */
export function resetRunnerLoad(): void {
    runSamples.clear();
    lastLoadPublish.clear();
    capacityTotals.clear();
}

/** The Redis channel runner updates travel on. */
export const RUNNER_UPDATES_CHANNEL = REDIS_CHANNELS.RUNNERS;

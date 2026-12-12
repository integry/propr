import type { Knex } from 'knex';
import logger from '../../utils/logger.js';
import { AGENT_IMAGE_PACKAGE_BASE, loadSpritePackageBase, type AgentRuntimePackageBase } from './agentRuntimePackageBases.js';
import {
    assertAgentRuntimePackagesInIndex, findUnavailableAgentRuntimePackages, getAgentImagePackageIndex, indexCheckedAgentRuntimePackages,
    warmAgentRuntimePackageIndexes, AGENT_RUNTIME_PACKAGE_INDEX_WARNING, type AgentRuntimePackageLoader, type AgentRuntimePackageTarget,
} from './agentRuntimePackageIndex.js';
import { AGENT_RUNTIME_PACKAGES_CONFIG_KEY, agentRuntimeUsage, normalizeAgentRuntimePackageList, validateAgentRuntimePackages,
    type AgentRuntimeUsage, type RemoteAgentRuntimeOptions } from './agentRuntimePackageProfile.js';
import { AGENT_RUNNER_ID_PATTERN } from '@propr/shared';
import { agentRunnerKind, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME } from './runtimeSelection.js';
import type { AgentRuntimePackageState } from './agentRuntimePackages.js';

/**
 * Remote runtimes (Sprites, Fly Machines, remote runners) have no instance image build to wait for, so
 * each runner keeps its own accepted package list in the package state (`remote.<runner id>`). The build
 * job accepts a list for a runner once it passes the package index check of that runner's base; until
 * then, and when it fails, the runner keeps installing its previous list. Saving or applying a list in
 * Settings therefore changes nothing on a remote runner while the change is still `pending`, and a failed
 * Docker build on a mixed instance does not hold remote runners back (Settings shows each runner's own
 * state). A runner not in use when a list is applied loses its record (`remoteRecordsForAppliedProfile`).
 *
 * Records written before runners existed are keyed by runtime kind (`sprites`, `fly-machines`): those
 * keys are the built-in runner ids, so they migrate in place to the built-in runners' records. A named
 * runner of those kinds (e.g. a second Sprites account) used that record too, so until it has a record
 * of its own it keeps the one keyed by its kind (`runnerPackageRecord`), then the applied list.
 */
export type RemoteAgentRuntime = typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME | typeof REMOTE_RUNNER_KIND;
const REMOTE_RUNNER_KIND = 'remote';
export const REMOTE_AGENT_RUNTIMES: readonly RemoteAgentRuntime[] = [FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, REMOTE_RUNNER_KIND];
export const AGENT_RUNTIME_LABELS: Record<string, string> = {
    docker: 'Docker', [SPRITES_AGENT_RUNTIME]: 'Sprites', [FLY_MACHINES_AGENT_RUNTIME]: 'Fly Machines', [REMOTE_RUNNER_KIND]: 'Remote runner',
};
export const isRemoteAgentRuntime = (runtime: string): runtime is RemoteAgentRuntime => (REMOTE_AGENT_RUNTIMES as readonly string[]).includes(runtime);

/** A runner whose package list is kept on its own: its id, and the runtime kind it is an instance of. */
export interface RemoteRuntimePackageRunner { id: string; kind: RemoteAgentRuntime }
/** A runner, or a runner id whose kind the runner definitions give (a built-in id is its own kind). */
export type RemoteRuntimePackageRunnerRef = string | { id: string; kind: string };

/** The runners among `refs` of a remote kind, by id. */
export function remotePackageRunners(refs: readonly RemoteRuntimePackageRunnerRef[]): RemoteRuntimePackageRunner[] {
    const runners = new Map<string, RemoteRuntimePackageRunner>();
    for (const ref of refs) {
        const runner = typeof ref === 'string' ? { id: ref, kind: agentRunnerKind(ref) } : ref;
        const { id, kind } = runner;
        if (isRemoteAgentRuntime(kind) && !runners.has(id)) runners.set(id, { id, kind });
    }
    return [...runners.values()];
}

/** How Settings names a runner: a built-in runner by its kind, another by its id and kind. */
export function runnerPackageLabel(id: string, kind: string = agentRunnerKind(id)): string {
    if (id === kind) return AGENT_RUNTIME_LABELS[id] ?? id;
    return `${id} (${AGENT_RUNTIME_LABELS[kind] ?? kind})`;
}

/** The runtime kinds whose records predate runners: a named runner of such a kind inherits the record keyed by its kind. */
const LEGACY_RECORD_KINDS: readonly string[] = [SPRITES_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME];

/**
 * The record runner `id` (of `kind`) installs from: its own, or, for a named runner of a kind whose records
 * were once kept per kind, the record keyed by its kind (what the runner used before it had its own).
 */
export function runnerPackageRecord<T>(records: Partial<Record<string, T | undefined>> | undefined, id: string, kind: string = agentRunnerKind(id)): T | undefined {
    return records?.[id] ?? (id !== kind && LEGACY_RECORD_KINDS.includes(kind) ? records?.[kind] : undefined);
}

export interface RemoteRuntimePackageRecord {
    /** The accepted list this runner installs. */
    packages: string[];
    /** `failed` when the last requested list did not pass this runner's check; `packages` stays the previous list. */
    status: 'ready' | 'failed';
    /** The runtime kind of the runner; absent on records written before runners kept their own (the key is then the kind). */
    kind?: string;
    /** The refused list, when `failed`. */
    requested?: string[];
    error?: string;
    /** The index could not be fetched, so the list was accepted unchecked (apt still reports a bad name). */
    warning?: string;
    /** The package base the list was checked against, e.g. "Ubuntu 26.04 LTS (resolute)". */
    base: string;
    /** The build that produced this record. */
    buildId?: string;
    updatedAt: string;
}
/** Records by runner id. */
export type RemoteRuntimePackageRecords = Partial<Record<string, RemoteRuntimePackageRecord>>;

/** Normalizes stored records; per-runtime records of older versions keep their key, which is the built-in runner id. */
export function normalizeRemoteRuntimePackageRecords(value: unknown): RemoteRuntimePackageRecords | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const records: RemoteRuntimePackageRecords = {};
    for (const [runnerId, raw] of Object.entries(value as Record<string, Partial<RemoteRuntimePackageRecord> | undefined>)) {
        if (!AGENT_RUNNER_ID_PATTERN.test(runnerId)) continue;
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.packages)) continue;
        const kind = typeof raw.kind === 'string' && AGENT_RUNNER_ID_PATTERN.test(raw.kind) ? raw.kind : isRemoteAgentRuntime(runnerId) ? runnerId : undefined;
        records[runnerId] = {
            packages: normalizeAgentRuntimePackageList(raw.packages),
            status: raw.status === 'failed' ? 'failed' : 'ready',
            ...(kind && { kind }),
            ...(Array.isArray(raw.requested) && { requested: normalizeAgentRuntimePackageList(raw.requested) }),
            ...(typeof raw.error === 'string' && { error: raw.error }),
            ...(typeof raw.warning === 'string' && { warning: raw.warning }),
            base: typeof raw.base === 'string' ? raw.base : '',
            ...(typeof raw.buildId === 'string' && { buildId: raw.buildId }),
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
        };
    }
    return Object.keys(records).length ? records : undefined;
}

/**
 * The package base a runner of `kind` installs from: Sprites Fly's Sprite base; Fly Machines and remote
 * runners the agent image (Debian 12), whose package index validates their names.
 */
export async function remoteRuntimePackageBase(kind: string): Promise<AgentRuntimePackageBase> {
    return agentRunnerKind(kind) === SPRITES_AGENT_RUNTIME ? loadSpritePackageBase() : AGENT_IMAGE_PACKAGE_BASE;
}

/**
 * The list runner `runnerId` installs: its accepted record, or, for state saved before runtimes kept their own
 * record, the list last applied (`activePackages`), never the desired list awaiting a build. Strict like
 * the old desired-list read: a failed read or an invalid stored list throws, so a run never starts
 * without packages it was configured to have; an absent setting means none.
 */
export async function loadAcceptedRemoteAgentRuntimePackages(runnerId: string, client?: Knex, kind: string = agentRunnerKind(runnerId)): Promise<string[]> {
    const store = await import('../../config/configStore.js');
    const raw = client ? await store.getConfigWithClient<unknown>(AGENT_RUNTIME_PACKAGES_CONFIG_KEY, null, client, true)
        : await store.getConfigStrict<unknown>(AGENT_RUNTIME_PACKAGES_CONFIG_KEY, null);
    if (!raw || typeof raw !== 'object') return [];
    const state = raw as { remote?: Record<string, { packages?: unknown } | undefined>; activePackages?: unknown };
    const packages = runnerPackageRecord(state.remote, runnerId, kind)?.packages ?? state.activePackages;
    if (packages === undefined || packages === null) return [];
    const validation = validateAgentRuntimePackages(packages);
    if (!validation.valid) throw new Error(`Accepted ${runnerPackageLabel(runnerId, kind)} runtime packages are invalid: ${validation.errors.join('; ')}`);
    return validation.packages;
}

/** The package source a runner reads: its accepted list, re-checked against its own base before a new install. */
export function remoteRuntimePackageSource(runnerId: string, kind: string = agentRunnerKind(runnerId)): AgentRuntimePackageLoader {
    return indexCheckedAgentRuntimePackages(() => loadAcceptedRemoteAgentRuntimePackages(runnerId, undefined, kind),
        async (packages, signal) => assertAgentRuntimePackagesInIndex(packages, signal, await remoteRuntimePackageBase(kind), runnerPackageLabel(runnerId, kind)));
}

/**
 * Checks `packages` for each remote runner against its own base and returns the new records: accepted
 * when the check passes (or the index cannot be fetched, with a warning), otherwise failed with the
 * runner's previous list kept.
 */
export async function acceptRemoteAgentRuntimePackages(packages: readonly string[], refs: readonly RemoteRuntimePackageRunnerRef[],
    previous: { remote?: RemoteRuntimePackageRecords; activePackages: string[] }, { buildId, signal }: { buildId?: string; signal?: AbortSignal } = {},
): Promise<RemoteRuntimePackageRecords> {
    const records: RemoteRuntimePackageRecords = { ...previous.remote };
    for (const { id, kind } of remotePackageRunners(refs)) {
        const base = await remoteRuntimePackageBase(kind);
        const label = runnerPackageLabel(id, kind);
        const updatedAt = new Date().toISOString();
        const accepted = { packages: [...packages], status: 'ready' as const, kind, base: base.label, ...(buildId && { buildId }), updatedAt };
        if (packages.length === 0) { records[id] = accepted; continue; }
        let index;
        try { index = await getAgentImagePackageIndex(signal, base); }
        catch (error) {
            if (signal?.aborted) throw error;
            const reason = error instanceof Error ? error.message : String(error);
            records[id] = { ...accepted, warning: `${AGENT_RUNTIME_PACKAGE_INDEX_WARNING}: the ${base.label} package index could not be fetched (${reason})` };
            continue;
        }
        const { errors } = findUnavailableAgentRuntimePackages(index, packages);
        if (errors.length === 0) { records[id] = accepted; continue; }
        const kept = runnerPackageRecord(previous.remote, id, kind)?.packages ?? previous.activePackages;
        records[id] = { packages: [...kept], status: 'failed', kind, requested: [...packages], base: base.label,
            error: `${label} (${base.label}): ${errors.join('; ')}`, ...(buildId && { buildId }), updatedAt };
        logger.warn({ runner: id, kind, base: base.label, errors }, 'Agent runtime packages not accepted for a remote runner; it keeps its previous list');
    }
    return records;
}

/**
 * The records kept once a build applies its list: a remote runner that took no part in that build
 * (not in use on the worker) loses its record, which the applied profile supersedes. Its loader then
 * falls back to the applied list (`activePackages`), checked against the runner's own index before
 * the next install, instead of reinstalling an obsolete list once the runner is selected again.
 * Records of runners in the build stay, refusals included; a pending or failed build keeps them all.
 */
export function remoteRecordsForAppliedProfile(records: RemoteRuntimePackageRecords | undefined,
    refs: readonly RemoteRuntimePackageRunnerRef[]): RemoteRuntimePackageRecords | undefined {
    const ids = new Set(remotePackageRunners(refs).map(runner => runner.id));
    const kept = Object.fromEntries(Object.entries(records ?? {}).filter(([runnerId]) => ids.has(runnerId)));
    return Object.keys(kept).length ? kept as RemoteRuntimePackageRecords : undefined;
}

export type AgentRuntimePackageRuntimeStatus = 'disabled' | 'pending' | 'building' | 'ready' | 'failed';
export interface AgentRuntimePackageRuntimeState {
    /** The runner id (a built-in runner's id is its kind). */
    runtime: string;
    /** The runner's runtime kind. */
    kind?: string;
    label: string;
    status: AgentRuntimePackageRuntimeStatus;
    /** The list this runner applies now. */
    activePackages: string[];
    /** Where the packages come from: "derived Docker image" or the package base. */
    source: string;
    error?: string;
    warning?: string;
    /** A remote runner that runs the amd64 agent image under emulation: its runs are slower. */
    emulated?: boolean;
}

interface DescribedState {
    status: AgentRuntimePackageRuntimeStatus; activePackages: string[]; buildId?: string; error?: string; remote?: RemoteRuntimePackageRecords;
}

/** Where a runner's packages come from: a remote runner's derived image, else the base it installs from. */
function runnerPackageSource(kind: string, base: string | undefined): string {
    if (kind === REMOTE_RUNNER_KIND) return `derived image on the runner, ${base || AGENT_IMAGE_PACKAGE_BASE.label}`;
    return base || (kind === SPRITES_AGENT_RUNTIME ? 'Sprite base image' : AGENT_IMAGE_PACKAGE_BASE.label);
}

function remoteRuntimeState({ id, kind }: RemoteRuntimePackageRunner, state: DescribedState, emulated: boolean): AgentRuntimePackageRuntimeState {
    const building = state.status === 'pending' || state.status === 'building';
    const record = runnerPackageRecord(state.remote, id, kind);
    // A record from an older build does not describe the change still pending.
    const current = record && (!building || record.buildId === state.buildId) ? record : undefined;
    const activePackages = [...(record?.packages ?? state.activePackages)];
    const idle = activePackages.length ? 'ready' : 'disabled';
    const status: AgentRuntimePackageRuntimeStatus = current?.status === 'failed' ? 'failed' : current || !building ? idle : 'pending';
    return { runtime: id, kind, label: runnerPackageLabel(id, kind), status, activePackages, source: runnerPackageSource(kind, record?.base),
        ...(current?.error && { error: current.error }), ...(current?.warning && { warning: current.warning }), ...(emulated && { emulated: true }) };
}

/** The remote runners a usage selects: its runners when it lists them, else its runtimes as built-in runner ids. */
export function usageRemoteRunners(usage: AgentRuntimeUsage): RemoteRuntimePackageRunner[] {
    if (usage.runners) return remotePackageRunners(usage.runners);
    return REMOTE_AGENT_RUNTIMES.filter(runtime => runtime !== REMOTE_RUNNER_KIND && usage.runtimes.includes(runtime)).map(runtime => ({ id: runtime, kind: runtime }));
}

/**
 * Each runner in use with the list it applies now and its own status, for Settings. `emulated` names the
 * remote runners whose last probe ran the agent image under emulation.
 */
export function describeAgentRuntimePackageRuntimes(state: DescribedState, usage: AgentRuntimeUsage,
    { emulated = new Set<string>() }: { emulated?: ReadonlySet<string> } = {}): AgentRuntimePackageRuntimeState[] {
    const docker: AgentRuntimePackageRuntimeState[] = usage.docker ? [{ runtime: 'docker', label: 'Docker', status: state.status,
        activePackages: [...state.activePackages], source: 'derived Docker image', ...(state.status === 'failed' && state.error && { error: state.error }) }] : [];
    return [...docker, ...usageRemoteRunners(usage).map(runner => remoteRuntimeState(runner, state, emulated.has(runner.id)))];
}

/**
 * The build job's outcome when it builds no Docker image, or undefined when it does. A cleared list is
 * `disabled` and drops every remote runner's record, including runners not in use now: an empty list
 * needs no index check, and a kept record would reinstall the cleared packages once that runner is
 * selected again (its loader prefers the record over `activePackages`). On a worker with only remote
 * runners (`appliedBy` set) it is `ready` with the list applied when every runner accepted it, otherwise
 * `failed` with each refusal, and the last applied list kept.
 */
export function buildOutcomeWithoutDocker(current: AgentRuntimePackageState, { packages, runtimes, records, appliedBy }:
    { packages: readonly string[]; runtimes: readonly RemoteRuntimePackageRunnerRef[]; records: RemoteRuntimePackageRecords | undefined; appliedBy?: string },
): AgentRuntimePackageState | undefined {
    const updatedAt = new Date().toISOString();
    if (packages.length === 0) {
        return { ...current, activePackages: [], status: 'disabled', images: {}, buildLog: 'Runtime package profile disabled',
            appliedBy: undefined, remote: undefined, updatedAt };
    }
    if (!appliedBy) return undefined;
    const runners = remotePackageRunners(runtimes);
    const failures = runners.flatMap(({ id, kind }) => records?.[id]?.status === 'failed' ? [records[id]!.error ?? `${runnerPackageLabel(id, kind)} refused the list`] : []);
    const warnings = runners.flatMap(({ id }) => records?.[id]?.warning ?? []);
    return {
        ...current, images: {}, appliedBy, updatedAt,
        activePackages: failures.length ? current.activePackages : [...packages],
        status: failures.length ? 'failed' : 'ready',
        error: failures.length ? failures.join('; ') : undefined,
        buildLog: [`${appliedBy}.`, ...warnings, ...failures].join('\n'),
        // An applied list supersedes the records of remote runners not in this build.
        remote: failures.length ? records : remoteRecordsForAppliedProfile(records, runners),
    };
}

/**
 * The index checks Settings runs for the remote runners in use: one target per runner, with the base
 * it installs from (several runners on one base are merged by the validator). A remote runner validates
 * against the agent image's package index (Debian 12), as Fly Machines do.
 */
export async function remoteAgentRuntimePackageTargets(options: RemoteAgentRuntimeOptions = {}): Promise<AgentRuntimePackageTarget[]> {
    const usage = await agentRuntimeUsage(undefined, process.env, options);
    return Promise.all(usageRemoteRunners(usage).map(async ({ id, kind }) => ({ runtimes: [runnerPackageLabel(id, kind)], base: await remoteRuntimePackageBase(kind) })));
}

/**
 * Worker start: when remote runners are in use and packages are configured, start loading their
 * indexes so the first Settings check or install does not wait on the download.
 */
export async function warmRemoteAgentRuntimePackageIndexes(): Promise<void> {
    const usage = await agentRuntimeUsage(undefined, process.env, { published: async () => undefined });
    const remote = usageRemoteRunners(usage);
    if (remote.length === 0) return;
    const { getConfig } = await import('../../config/configStore.js');
    const state = await getConfig<{ packages?: unknown } | null>(AGENT_RUNTIME_PACKAGES_CONFIG_KEY, null);
    if (normalizeAgentRuntimePackageList(state?.packages).length === 0) return;
    warmAgentRuntimePackageIndexes(await Promise.all([...new Set(remote.map(runner => runner.kind))].map(remoteRuntimePackageBase)));
}

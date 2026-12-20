/**
 * The runner status service's defaults over this process: its runtime
 * registry (inferred limits, capabilities, connection tests), the compute rate
 * resolution, the runtime package state and the installed plugin manifests.
 */
import {
    type AgentRunnerDefinition, type AgentRunnerRate, type PluginManifest, type RunnerPackageStatus, type RunnerRateSource,
} from '@propr/shared';
import { dockerCapacityFromResources } from '../agents/runtime/dockerCapacity.js';
import { agentRunnerEnvironment } from '../agents/runtime/runtimeSelection.js';
import { parseObject, type EnrolledRow } from './runnerStatusModel.js';
import type { RunnerInferredLimit } from './runnerStatusService.js';

const REMOTE_KINDS = new Set(['remote', 'ephemeral']);

/** The enrolled runner a `remote`/`ephemeral` definition drives: its `PROPR_REMOTE_RUNNER_ID` setting, else its own id. */
export function enrolledRunnerIdOf(runner: Pick<AgentRunnerDefinition, 'id' | 'settings'>): string {
    // Match remoteRunnerRuntimeFor exactly. A present blank, padded or non-string
    // setting must not silently select a different, same-named enrolment.
    return String(runner.settings?.PROPR_REMOTE_RUNNER_ID ?? runner.id);
}

/**
 * Status does not own the runner's protocol channel. Use the host report left
 * by the worker, even when the API and worker live in different processes.
 */
export function reportedRunnerLimit(
    runner: AgentRunnerDefinition, enrolled: EnrolledRow | undefined, environment: NodeJS.ProcessEnv,
): RunnerInferredLimit {
    const report = parseObject(enrolled?.reported_capacity ?? null);
    if (enrolled && report.limit === 1 && (enrolled.kind === 'ephemeral' || runner.kind === 'ephemeral')) {
        return { limit: 1, source: 'ephemeral runner' };
    }
    const host = report.host as { cpus?: unknown; memoryBytes?: unknown } | null | undefined;
    const { cpus, memoryBytes } = host ?? {};
    if (typeof cpus !== 'number' || typeof memoryBytes !== 'number'
        || !Number.isFinite(cpus) || !Number.isFinite(memoryBytes) || cpus <= 0 || memoryBytes <= 0) {
        return { limit: null, source: 'Runner has not reported capacity yet' };
    }
    try {
        const inferred = dockerCapacityFromResources({ cpus, memoryBytes }, agentRunnerEnvironment(runner, environment));
        return { limit: inferred.limit, source: `Last host report: ${inferred.source.replace(/^docker info: /, '')}` };
    } catch {
        // A bad per-run resource setting must not hide this runner or the rest of the status report.
        return { limit: null, source: 'Runner resource settings are invalid' };
    }
}

export async function defaultInferLimit(runner: AgentRunnerDefinition): Promise<RunnerInferredLimit> {
    // Never open a run-control channel from a generic status/capacity lookup.
    if (REMOTE_KINDS.has(runner.kind)) return { limit: null, source: 'Runner has not reported capacity yet' };
    const { getAgentRunnerRuntime, agentRunnerCapacity } = await import('../agents/runtime/registry.js');
    const runtime = getAgentRunnerRuntime(runner.id);
    if (!runtime) return { limit: null, source: 'this process does not run this runner' };
    // Definitions and the in-memory registry can briefly differ during reload.
    if (REMOTE_KINDS.has(runtime.kind)) return { limit: null, source: 'Runner has not reported capacity yet' };
    const capacity = await agentRunnerCapacity(runtime);
    return { limit: capacity.limit, source: capacity.source };
}

const CAPABILITY_FLAGS: Array<[string, string]> = [
    ['supportsBindMounts', 'bindMounts'], ['supportsRestrictedNetwork', 'restrictedNetwork'], ['supportsMcpPrivateNetwork', 'mcpPrivateNetwork'],
    ['supportsMcpReachableUrl', 'mcpReachableUrl'], ['supportsMcpReverseForward', 'mcpReverseForward'], ['supportsMcpRunnerForward', 'mcpRunnerForward'],
    ['supportsRuntimePackages', 'runtimePackages'], ['reattach', 'reattach'],
];

export async function defaultCapabilities(runner: AgentRunnerDefinition): Promise<string[]> {
    const { getAgentRunnerRuntime } = await import('../agents/runtime/registry.js');
    const runtime = getAgentRunnerRuntime(runner.id);
    if (!runtime) return [];
    const capabilities = runtime.capabilities as unknown as Record<string, unknown>;
    const names = CAPABILITY_FLAGS.filter(([flag]) => capabilities[flag] === true).map(([, name]) => name);
    const extensions = capabilities.extensions as Record<string, unknown> | undefined;
    if (extensions) names.push(...Object.entries(extensions).filter(([, value]) => value === true).map(([key]) => `extensions.${key}`));
    return names;
}

export async function defaultRate(runner: AgentRunnerDefinition): Promise<{ rate: AgentRunnerRate | null; source: RunnerRateSource; hourlyUsd: number | null }> {
    const { resolveRunnerComputeRate } = await import('../agents/runtime/runnerComputeCost.js');
    const { estimatedHourlyComputeCost } = await import('../agents/runtime/computeUsage.js');
    const resolved = await resolveRunnerComputeRate(runner);
    const source: RunnerRateSource = !resolved ? 'none' : resolved.source === 'runner_rate' ? 'operator' : resolved.source === 'provider_price' ? 'provider' : 'rate_table';
    return { rate: (resolved?.rate as AgentRunnerRate | undefined) ?? runner.rate ?? null, source, hourlyUsd: estimatedHourlyComputeCost(resolved) };
}

export async function defaultPackages(runners: AgentRunnerDefinition[]): Promise<Map<string, RunnerPackageStatus>> {
    const [{ loadAgentRuntimePackageState }, { describeAgentRuntimePackageRuntimes }] = await Promise.all([
        import('../agents/runtime/agentRuntimePackages.js'), import('../agents/runtime/agentRuntimeRemotePackages.js'),
    ]);
    const state = await loadAgentRuntimePackageState();
    const kinds = [...new Set(runners.map(runner => runner.kind))];
    const described = describeAgentRuntimePackageRuntimes(state, {
        runtimes: kinds, docker: kinds.includes('docker'), runners: runners.filter(runner => runner.kind !== 'docker').map(runner => ({ id: runner.id, kind: runner.kind })),
    });
    const map = new Map<string, RunnerPackageStatus>();
    for (const entry of described) map.set(entry.runtime, { status: entry.status, activePackages: [...entry.activePackages], ...(entry.error ? { error: entry.error } : {}) });
    // Every Docker-kind runner uses the one derived image.
    const docker = map.get('docker');
    if (docker) for (const runner of runners) if (runner.kind === 'docker') map.set(runner.id, docker);
    return map;
}

export async function defaultPluginManifests(): Promise<PluginManifest[]> {
    const { listInstalledPluginManifests } = await import('./providers/runnerProviders.js');
    return listInstalledPluginManifests();
}

export async function defaultTestConnection(
    runner: AgentRunnerDefinition, connected: (runnerId: string) => Promise<boolean>,
): Promise<{ ok: boolean; detail: string }> {
    if (!runner.enabled) return { ok: false, detail: `Runner ${runner.id} is disabled` };
    if (REMOTE_KINDS.has(runner.kind)) {
        const enrolledId = enrolledRunnerIdOf(runner);
        if (!await connected(enrolledId)) {
            return { ok: false, detail: `Runner ${enrolledId} is not connected. Start it with propr runner run (or install it as a service), then test again.` };
        }
        // This verifies the live session, not image readiness or available slots.
        return { ok: true, detail: `Runner ${enrolledId} is connected. Protocol compatibility, image readiness, and available slots were not checked.` };
    }
    const capacity = await defaultInferLimit(runner);
    if (capacity.limit === 0) return { ok: false, detail: capacity.source ?? 'The runner reports no capacity' };
    return { ok: true, detail: capacity.source ?? `Runner ${runner.id} answered` };
}

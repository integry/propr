import { setTimeout } from 'node:timers/promises';
import { DelayedError, type Job } from 'bullmq';
import { AgentRegistry, logger, ensureAgentBundleImage, loadAgentRunnerDefinitions, type AgentImagePreparationJobData } from '@propr/core';

/**
 * Blocks until the unified agent image is ready. `signal` ends the wait with
 * its abort reason: the all-in-one supervisor aborts it on SIGTERM, since
 * without a reachable Docker daemon the image never becomes ready.
 */
export async function prepareAgentRegistryAtStartup(options: { signal?: AbortSignal } = {}): Promise<AgentRegistry> {
    const { signal } = options;
    signal?.throwIfAborted();
    logger.info('Preparing agent Docker images and initializing agent registry...');
    // The API process may run without PROPR_AGENT_RUNTIME: publish this worker's default runtime so
    // Settings validates runtime packages the way the agents here run (no Docker for remote runtimes).
    void import('@propr/core')
        .then(core => (core as { publishWorkerAgentRuntime?: () => Promise<void> }).publishWorkerAgentRuntime?.())
        .catch(error => logger.warn({ error: (error as Error).message }, 'Could not publish the worker agent runtime'));
    // Remote runtimes check package names against their package index before each new install;
    // start the download now so the first run (or Settings check) does not wait on it.
    void import('@propr/core')
        .then(core => (core as { warmRemoteAgentRuntimePackageIndexes?: () => Promise<void> }).warmRemoteAgentRuntimePackageIndexes?.())
        .catch(error => logger.warn({ error: (error as Error).message }, 'Could not warm the agent runtime package index'));
    const registry = AgentRegistry.getInstance();
    registry.setImagePreparationOwner(true);
    try {
        await registry.prepareImagesAndRefresh();
    } catch (error) {
        logger.error({ error }, 'Startup image preparation failed; waiting for registry recovery');
    }
    const imageStatus = registry.getOperationalStatus().unifiedAgentImage;
    if (imageStatus.status !== 'ready') {
        logger.error({ imageStatus }, 'Task capacity unavailable; image preparation consumer remains available');
    }
    // Owner retries are bounded by the registry backoff/circuit. Queued
    // preparation and config recovery can also establish readiness; polling
    // here adds a throttled inspect-only check so an image prepared by another
    // process still clears this failure, and never starts another build.
    while (!registry.isInitialized() || registry.getOperationalStatus().unifiedAgentImage.status !== 'ready') {
        await setTimeout(1_000, undefined, { signal });
        await registry.inspectAgentImageAvailability();
    }
    logger.info({
        agentCount: registry.getAllAgents().length,
        agents: registry.getAllAgents().map(a => ({ alias: a.config.alias, type: a.config.type, dockerImage: a.config.dockerImage })),
    }, 'Agent images prepared and registry initialized successfully');
    return registry;
}

export const AGENT_IMAGE_WATCHDOG_INTERVAL_MS = 5 * 60_000;

/**
 * Periodically re-checks the prepared images so one removed while the worker
 * is idle (for example by a manual `docker image prune`) is rebuilt without
 * waiting for the next task, probe, or worker restart. Recovery reuses the
 * registry's backoff and circuit; overlapping checks are skipped.
 */
export function startAgentImageWatchdog(
    registry: Pick<AgentRegistry, 'ensureInitialized'>,
    intervalMs = AGENT_IMAGE_WATCHDOG_INTERVAL_MS,
): { close(): void } {
    let running = false;
    const timer = setInterval(() => {
        if (running) return;
        running = true;
        registry.ensureInitialized()
            .catch(error => logger.error({ error: (error as Error).message }, 'Agent image watchdog check failed'))
            .finally(() => { running = false; });
    }, intervalMs);
    timer.unref?.();
    return { close: () => clearInterval(timer) };
}

export async function processAgentImagePreparationJob(job: Job<AgentImagePreparationJobData>): Promise<void> {
    logger.info({ imageTag: job.data.imageTag }, 'Preparing unified agent image in the worker-owned path');
    const workerRegistry = AgentRegistry.getInstance();
    workerRegistry.setImagePreparationOwner(true);
    if (job.data.versions && job.data.contentHash) {
        const result = await ensureAgentBundleImage(job.data.versions, job.data.contentHash);
        if (!result.success) throw new Error(result.error || `Agent image ${job.data.imageTag} is unavailable`);
        await workerRegistry.refresh();
        return;
    }
    const previous = workerRegistry.getOperationalStatus().unifiedAgentImage;
    if (!previous.circuitBreakerOpen && (previous.retryCount ?? 0) > 0 && previous.nextRetryAt) {
        const deadline = Date.parse(previous.nextRetryAt);
        if (deadline > Date.now()) {
            // Preserve the owner's retry deadline without occupying the consumer
            // that also serves explicit operator builds.
            await job.moveToDelayed(deadline, job.token);
            throw new DelayedError();
        }
    }
    await workerRegistry.recoverImagesAndRefresh();
    const status = workerRegistry.getOperationalStatus().unifiedAgentImage;
    if (status.status !== 'ready') {
        throw new Error(status.error || `Unified agent image ${status.imageTag || job.data.imageTag} is unavailable`);
    }
}

/** Refreshes the registry after an agent/synthetic-agent config event and
 * re-checks the per-agent admission policy against the new aliases. */
export async function refreshAgentRegistryForConfigUpdate(subtype: string): Promise<void> {
    logger.info({ subtype }, 'Refreshing AgentRegistry due to agent configuration update...');
    try {
        const registry = AgentRegistry.getInstance();
        if (subtype === 'agents_update') {
            await registry.prepareImagesAndRefresh();
        } else if (subtype === 'agent_runtime_update') {
            await loadAgentRunnerDefinitions();
            await registry.refresh({ afterConfigWrite: true, runtimeOnly: true });
        } else {
            await registry.refresh();
        }
        if (subtype !== 'agent_runtime_update') {
            const imageStatus = registry.getOperationalStatus().unifiedAgentImage;
            if (imageStatus.status !== 'ready') {
                throw new Error(imageStatus.error || `Agent image ${imageStatus.imageTag || 'unknown'} is unavailable`);
            }
        }
        const agents = registry.getAllAgents();
        logger.info({
            agentCount: agents.length,
            agents: agents.map(agent => ({
                alias: agent.config.alias,
                type: agent.config.type,
                enabled: agent.config.enabled,
            })),
        }, 'AgentRegistry refreshed successfully');
    } catch (error) {
        logger.error({ error: (error as Error).message }, 'Failed to refresh AgentRegistry');
    }
    // Aliases can change at runtime: report a stale policy clearly, never crash.
    await (await import('@propr/core')).revalidateAgentRunAdmissionPolicy();
}

import { FlyMachinesRuntime, PLUGIN_PROVIDER_AGENT_RUNTIME, SpritesRuntime, agentRunners, getAgentRuntime, loadAgentRunnerDefinitions, logger, operatorAgentRunners, startRunnerProviders, startRunnerUptimeTracking } from '@propr/core';

/**
 * Bring up the worker's agent runners: load the operator-defined runners (the
 * built-in ones are not stored), start counting the uptime of runners billed
 * while idle (a monthly cost or billedWhileIdle rate, for their idle cost),
 * warm up Sprites when it is configured, and have Fly end agent Machines an
 * earlier worker left with nobody to collect them (launches sweep again),
 * and start the provisioning controller of provider-backed runners (kind
 * `plugin`): it also resumes the machines an earlier worker left, and reaps
 * orphans. Resolves to the function that stops them.
 */
export async function startWorkerAgentRunners(): Promise<() => Promise<void>> {
    await loadAgentRunnerDefinitions();
    const stopRunnerUptime = startRunnerUptimeTracking(agentRunners);
    if (process.env.PROPR_SPRITES_TOKEN || process.env.SPRITES_TOKEN) {
        const runtime = getAgentRuntime({ runtime: 'sprites' });
        if (runtime instanceof SpritesRuntime) void runtime.initialize();
    }
    if (process.env.PROPR_FLY_APP) {
        const runtime = getAgentRuntime({ runtime: 'fly-machines' });
        if (runtime instanceof FlyMachinesRuntime) void runtime.initialize().catch(() => {});
    }
    // Started whether or not a provider runner exists now: machines an earlier
    // definition left are destroyed, and definitions added later are scaled.
    let stopProviders: (() => Promise<void>) | undefined;
    try {
        stopProviders = await startRunnerProviders();
        if (operatorAgentRunners().some(runner => runner.kind === PLUGIN_PROVIDER_AGENT_RUNTIME)) logger.info('Provider-backed runners are configured');
    } catch (error) {
        logger.error({ error: (error as Error).message }, 'Could not start the runner provider controller');
    }
    return async () => {
        stopRunnerUptime();
        await stopProviders?.();
    };
}

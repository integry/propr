import { SpritesRuntime, agentRunners, getAgentRuntime, loadAgentRunnerDefinitions, startRunnerUptimeTracking } from '@propr/core';

/**
 * Bring up the worker's agent runners: load the operator-defined runners (the
 * built-in ones are not stored), start counting the uptime of runners billed
 * while idle (a monthly cost or billedWhileIdle rate, for their idle cost),
 * and warm up Sprites when it is configured. Resolves to the function that
 * stops the uptime tracking.
 */
export async function startWorkerAgentRunners(): Promise<() => void> {
    await loadAgentRunnerDefinitions();
    const stopRunnerUptime = startRunnerUptimeTracking(agentRunners);
    if (process.env.PROPR_SPRITES_TOKEN || process.env.SPRITES_TOKEN) {
        const runtime = getAgentRuntime({ runtime: 'sprites' });
        if (runtime instanceof SpritesRuntime) void runtime.initialize();
    }
    return stopRunnerUptime;
}

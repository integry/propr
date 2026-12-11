import { FlyMachinesRuntime, SpritesRuntime, agentRunners, getAgentRuntime, loadAgentRunnerDefinitions, startRunnerUptimeTracking } from '@propr/core';

/**
 * Bring up the worker's agent runners: load the operator-defined runners (the
 * built-in ones are not stored), start counting the uptime of runners billed
 * while idle (a monthly cost or billedWhileIdle rate, for their idle cost),
 * warm up Sprites when it is configured, and have Fly end agent Machines an
 * earlier worker left with nobody to collect them (launches sweep again).
 * Resolves to the function that stops the uptime tracking.
 */
export async function startWorkerAgentRunners(): Promise<() => void> {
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
    return stopRunnerUptime;
}

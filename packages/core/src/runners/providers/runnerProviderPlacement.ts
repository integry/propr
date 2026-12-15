/** Which machines of a provider-backed runner take new runs, and how much room they have (see `runnerProviderController.ts`). */
import type { ProviderMachine } from './runnerProviderMachines.js';
import { sameProviderSettings } from './runnerProviderFailures.js';
import type { ProviderRunnerTarget } from './runnerProviderTypes.js';

// The runner name can be reused for a different service. The machine's owner cannot.
export function belongsToProvider(machine: ProviderMachine, target: ProviderRunnerTarget): boolean {
    return machine.pluginId === target.config.plugin && machine.providerId === target.provider.id;
}

/**
 * Whether a machine was started with the runner's current provider settings. One started before the administrator
 * changed them (another server type or location) finishes its runs but takes no new ones, and is retired once free.
 */
export function hasCurrentSettings(machine: ProviderMachine, target: ProviderRunnerTarget): boolean {
    return sameProviderSettings(machine.settings, target.config.settings);
}

/** Machines of the runner's current service and settings: the ones that take new runs and count as warm. */
export function isCurrentMachine(machine: ProviderMachine, target: ProviderRunnerTarget): boolean {
    return belongsToProvider(machine, target) && hasCurrentSettings(machine, target);
}

/**
 * Room for new runs on the given machines: on those that are up, and on those still coming up. A ready machine whose
 * runner is disconnected takes no runs (a replacement is started instead).
 */
export function freeRoom(
    machines: readonly ProviderMachine[], target: ProviderRunnerTarget,
    claims: ReadonlyMap<string, number>, disconnected: (provisioningId: string) => boolean,
): number {
    return machines.reduce((sum, machine) => {
        if (machine.state === 'ready' && disconnected(machine.provisioningId)) return sum;
        if (machine.state === 'ready') return sum + (machine.mode === 'ephemeral' ? (machine.runId ? 0 : 1) : Math.max(0, target.runsPerMachine - (claims.get(machine.provisioningId) ?? 0)));
        return sum + target.runsPerMachine;
    }, 0);
}

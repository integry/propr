/**
 * What the provisioning controller tells the operators about its machines:
 * a `runner:update` for the Runners page when a machine starts, joins or is
 * destroyed, and the `runner.provision_failed` journal event (for plugins)
 * when a provision attempt fails. Best effort: never fails the controller.
 */
import type { Knex } from 'knex';
import type { ProviderMachine } from './runnerProviderMachines.js';

type MachineChange = 'machine_starting' | 'machine_ready' | 'machine_destroyed' | 'machine_failed';

export function announceMachine(machine: ProviderMachine, change: MachineChange, state: ProviderMachine['state'], machineId = machine.machineId): void {
    void import('../runnerEvents.js').then(({ publishRunnerUpdate }) => publishRunnerUpdate({
        runnerId: machine.runner, change, machine: { provisioningId: machine.provisioningId, machineId, state },
    })).catch(() => undefined);
}

export function announceProvisionFailure(database: Knex, machine: ProviderMachine, failure: { attempt: number; retrying: boolean; error: string | null }): void {
    const { attempt, retrying, error } = failure;
    announceMachine(machine, 'machine_failed', machine.state);
    void import('../runnerEvents.js').then(({ appendRunnerEvent }) => appendRunnerEvent('provision_failed', machine.runner, {
        runner: machine.runner, plugin: machine.pluginId, provider: machine.providerId, provisioningId: machine.provisioningId, attempt, retrying, error,
    }, { database, dedupeKey: `provision_failed:${machine.provisioningId}:${attempt}` })).catch(() => undefined);
}

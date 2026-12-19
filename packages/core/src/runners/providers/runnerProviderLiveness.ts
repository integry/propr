/**
 * What the runner provider controller knows of its machines' liveness (this
 * worker's view, see `runnerProviderController.ts`): the service's `status`
 * of a machine, asked at most once a minute, and the ready machines whose
 * enrolled runner was seen disconnected, and since when.
 */
import {
    parsePluginRunnerStatusResult, type PluginHandlerInput, type PluginHandlerRun, type PluginRunnerStatusResult,
} from '@propr/shared';
import logger from '../../utils/logger.js';
import type { ProviderMachine } from './runnerProviderMachines.js';
import { STATUS_INTERVAL_MS, type EnrolledMachineRunner, type ProviderRunnerTarget, type RunnerProviderControllerDeps } from './runnerProviderTypes.js';

/** Whether a machine's enrolled runner is active and connected now (a run is only placed on such a machine). */
export async function runnerConnected(deps: Pick<RunnerProviderControllerDeps, 'machineRunner'>, machine: ProviderMachine): Promise<boolean> {
    if (!machine.runnerId) return false;
    const enrolled = await deps.machineRunner(machine.runnerId).catch(() => null);
    return enrolled?.state === 'active' && enrolled.connected;
}

export class ProviderMachineLiveness {
    private readonly statusAt = new Map<string, number>();
    private readonly disconnectedSince = new Map<string, number>();

    constructor(
        private readonly now: () => number,
        private readonly call: (target: ProviderRunnerTarget, handler: string, input: PluginHandlerInput) => Promise<PluginHandlerRun>,
    ) {}

    /** The service's own view of a machine, at most once a minute per machine; null when not asked or not answered. */
    async status(machine: ProviderMachine, target: ProviderRunnerTarget): Promise<PluginRunnerStatusResult | null> {
        const now = this.now();
        if (!machine.machineId || now - (this.statusAt.get(machine.provisioningId) ?? 0) < STATUS_INTERVAL_MS) return null;
        this.statusAt.set(machine.provisioningId, now);
        const run = await this.call(target, target.provider.handlers.status, { kind: 'runner_status', provider: target.provider.id, provisioningId: machine.provisioningId, machineId: machine.machineId, settings: machine.settings });
        return run.outcome === 'succeeded' ? parsePluginRunnerStatusResult(run.result) : null;
    }

    /** Whether a ready machine's runner was last seen disconnected: it takes no new runs and leaves no room. */
    disconnected(provisioningId: string): boolean {
        return this.disconnectedSince.has(provisioningId);
    }

    /** Forget machines no longer live. */
    prune(live: Iterable<string>): void {
        const ids = new Set(live);
        for (const map of [this.statusAt, this.disconnectedSince]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    }

    /**
     * A ready machine's runner as seen now. When it is not connected, why the
     * machine should be destroyed (the service reports it failed or gone, or
     * it stayed disconnected past the join timeout), else null. An ephemeral
     * machine that got its run is left to the end of that run.
     */
    async readyVerdict(machine: ProviderMachine, target: ProviderRunnerTarget, enrolled: EnrolledMachineRunner | null): Promise<string | null> {
        const id = machine.provisioningId;
        if (!enrolled || (enrolled.state === 'active' && enrolled.connected) || (machine.mode === 'ephemeral' && machine.runId)) {
            this.disconnectedSince.delete(id);
            return null;
        }
        const now = this.now();
        const since = this.disconnectedSince.get(id) ?? now;
        if (!this.disconnectedSince.has(id)) {
            this.disconnectedSince.set(id, since);
            logger.warn({ runner: machine.runner, provisioningId: id, machineId: machine.machineId, runnerId: machine.runnerId }, '[runner-providers] The runner of a ready machine is disconnected; it takes no new runs');
        }
        if (now - since > target.config.joinTimeoutMs) return `its runner stayed disconnected for ${Math.round((now - since) / 1000)} s`;
        const status = await this.status(machine, target);
        if (status && (status.state === 'failed' || status.state === 'gone')) return status.detail ?? `the service reports it ${status.state}`;
        return null;
    }
}

import { AgentRunnerUsage } from '../../agentRunnerUsage.js';
import { resolveAgentRunAdmission } from '../../agentRunAdmissionConfig.js';
import { effectiveAgentRunnerLimit } from '../agentRunnerLimits.js';
import type { AgentRuntimeCapacity } from '../types.js';
import { flyMachinesMax, type FlyMachineUsage } from './capacity.js';
import { flyConfig, type FlyConfig } from './config.js';

/** The runner a Fly Machines runtime serves: its id and the operator limit on its definition now. */
export interface FlyMachinesRunner { id: string; operatorLimit?: () => number | undefined }

/** The runner's usage set: the shared ledger's (`AgentRunnerUsage`), or a test double. */
export type FlyRunnerUsage = FlyMachineUsage & { count?(): Promise<number>; close?(): void };

/**
 * A Fly Machines runner's limit and where its Machines are counted. Its inferred limit is
 * `PROPR_FLY_MACHINES_MAX` (unlimited without it); its effective limit the lower of that and the
 * operator's. While agent-run admission is on, Machines without an admission holder (build Machines,
 * Machines kept past their run, logins) are entries of the runner's usage set in the shared ledger.
 */
export class FlyRunnerCapacity {
    constructor(private readonly environment: NodeJS.ProcessEnv, private readonly runner: FlyMachinesRunner = { id: 'fly-machines' }, private ledger?: FlyRunnerUsage) {}

    /** The effective limit of this runner: the lower of `PROPR_FLY_MACHINES_MAX` and the operator's limit. */
    effectiveLimit(): number | undefined {
        return effectiveAgentRunnerLimit(flyMachinesMax(this.environment) ?? null, this.runner.operatorLimit?.());
    }

    /** The runner's usage set in the shared ledger, while agent-run admission is on. */
    usage(): FlyRunnerUsage | undefined {
        if (this.ledger) return this.ledger;
        const admission = resolveAgentRunAdmission();
        if (!admission) return undefined;
        return this.ledger = new AgentRunnerUsage({ instance: admission.instance, runner: this.runner.id, limit: () => this.effectiveLimit() });
    }

    /** The run configuration, with the shared usage set while admission is on. */
    config(): FlyConfig {
        const usage = this.usage();
        return { ...flyConfig(this.environment), ...(usage && { usage }) };
    }

    /**
     * Inferred from `PROPR_FLY_MACHINES_MAX`; unlimited without it. `used`: the Machines counted beside the
     * admitted runs (build Machines, Machines kept past their run, logins), when the shared ledger is on.
     */
    async capacity(): Promise<AgentRuntimeCapacity> {
        const max = flyMachinesMax(this.environment);
        const usage = this.usage();
        const used = usage?.count ? await usage.count().catch(() => undefined) : undefined;
        return {
            limit: max ?? null,
            source: max === undefined ? 'unlimited: PROPR_FLY_MACHINES_MAX is not set' : `PROPR_FLY_MACHINES_MAX (${max})`,
            ...(used !== undefined && { used }),
        };
    }

    close(): void {
        this.ledger?.close?.();
    }
}

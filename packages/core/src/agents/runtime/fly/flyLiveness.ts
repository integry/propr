import type { AgentRunLiveness } from '../types.js';
import type { MachinesApi } from './api.js';

const LIVE_MACHINE_STATES = new Set([
    'pending', 'creating', 'created', 'starting', 'started', 'stopping', 'restarting', 'migrating',
    'suspending', 'suspended', 'replacing', 'updating', 'destroying',
]);
const STOPPED_MACHINE_STATES = new Set(['stopped', 'archived', 'failed', 'launch_failed']);

/** Whether a task has a live agent Machine, including one another worker started. */
export async function flyTaskLiveness(api: MachinesApi, taskId: string): Promise<AgentRunLiveness> {
    const machines = await api.listTaskMachines?.(taskId);
    if (!Array.isArray(machines)) return 'unavailable';
    let liveness: AgentRunLiveness = 'not_found';
    for (const machine of machines) {
        const state = machine.state ?? '';
        if (LIVE_MACHINE_STATES.has(state)) return 'running';
        if (STOPPED_MACHINE_STATES.has(state)) {
            if (liveness === 'not_found') liveness = 'stopped';
        } else if (state !== 'destroyed') {
            liveness = 'unavailable';
        }
    }
    return liveness;
}

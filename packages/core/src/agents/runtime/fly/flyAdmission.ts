/**
 * Fly Machines side of physical agent-run admission. A run's execution handle
 * is its launch name (`propr-<uuid>`): unique per run, chosen before the
 * Machine is created and recorded on the Machine (`metadata.propr_run_id`), so
 * recovery finds the Machine even when its create response was lost.
 */
import type { AgentRuntimeAdmission } from '../types.js';
import type { MachinesApi } from './api.js';
import { confirmFlyMachineHandoff, deleteFlyMachine } from './capacity.js';

const AGENT_MACHINE = /^propr-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const GONE_STATES = new Set(['destroyed', 'stopped', 'failed', 'launch_failed', 'archived']);

/** Fenced per runner: the Fly app agent Machines run in. */
export function flyAdmissionIdentity(app: string): string {
    return `fly-machines:${app}`;
}

/**
 * Destroys the run's Machine and resolves once Fly confirms it gone. Absence
 * counts, though a create request may still be in flight: such a Machine is
 * created inert (its wrapper waits on the start gate and exits at its boot
 * timeout), and its owner opens the gate only after `confirmHeld`, which fails
 * once this recovery released the holder. So nothing starts uncharged.
 */
export async function removeFlyExecution(api: MachinesApi, app: string, handle: string): Promise<void> {
    if (!AGENT_MACHINE.test(handle)) throw new Error('Invalid Fly execution handle');
    const machine = await api.find(handle);
    if (!machine) return;
    await deleteFlyMachine(api, machine, { app, run: handle });
    if (!await api.gone(machine)) throw new Error(`Fly Machine ${machine} is not confirmed gone yet; its admission holder stays charged`);
}

/** Throws while an agent Machine of this app may still run an agent. */
export async function assertNoFlyExecutions(api: MachinesApi): Promise<void> {
    if (!api.list) throw new Error('This Fly Machines client cannot list Machines; cannot confirm no agent Machine survives');
    const machines = await api.list('propr-');
    if (machines.some(machine => AGENT_MACHINE.test(machine.name) && !GONE_STATES.has(machine.state ?? ''))) {
        throw new Error('Agent admission state missing while Fly agent Machines survive; drain before recovery');
    }
}

/**
 * Fly Machines take part in admission at dispatch: `runAgent` takes the
 * holder, and the run attaches its launch name before its Machine is created;
 * the Machine is created inert and its agent starts only after the owner
 * confirms the holder still live (create -> confirm holder -> open start gate).
 * `PROPR_FLY_MACHINES_MAX` slots stay underneath (they protect the provider
 * quota). Recovery destroys the Machine and waits until Fly confirms it gone.
 * The owner's own run settles only once the Machine's agent exited, so its
 * settlement confirms the execution gone, unless a Machine kept past the run
 * could not take its own usage entry: then the holder is all that counts it,
 * and settlement keeps it charged (`confirmFlyMachineHandoff`).
 */
export function flyRuntimeAdmission(api: () => MachinesApi, app: () => string): AgentRuntimeAdmission {
    return {
        boundary: 'dispatch',
        identity: async () => flyAdmissionIdentity(app()),
        assertEmpty: async () => assertNoFlyExecutions(api()),
        removeExecution: async handle => removeFlyExecution(api(), app(), handle),
        confirmExecutionGone: handle => confirmFlyMachineHandoff(handle),
    };
}

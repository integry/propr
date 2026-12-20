import { PLUGIN_PROVIDER_AGENT_RUNTIME } from '@propr/shared';
import logger from '../../utils/logger.js';
import type { AgentExecutionHold } from '../agentRunAdmissionHold.js';
import type { AgentRuntimeAdmission } from './types.js';
import { recordRemoteRunTimeline, type RemoteRunTimelineRecorder } from './remote/remoteRunTimeline.js';

/** Removal and release are distinct: a lease expiry or a nested run can leave the holder charged. */
export async function settleDispatchedRun(
    runtime: { kind: string; admission?: AgentRuntimeAdmission }, hold: AgentExecutionHold,
    { run, taskId, record = recordRemoteRunTimeline }: { run: string; taskId?: string; record?: RemoteRunTimelineRecorder },
): Promise<void> {
    const handle = hold.handle;
    let outcome: 'confirmed' | 'lease_elapsed' | 'unconfirmed' = 'unconfirmed';
    let released = false;
    const note = async () => {
        // The native Fly admission hook can acknowledge a handoff, not destruction; this event is
        // only about enrolled runners and provider-managed runners using the same execution protocol.
        if (!taskId || !handle || (runtime.kind !== 'remote' && runtime.kind !== PLUGIN_PROVIDER_AGENT_RUNTIME)) return;
        const removal = outcome === 'lease_elapsed' ? 'Runner lease elapsed; removal not confirmed'
            : outcome === 'unconfirmed' ? 'Runner execution removal not confirmed' : 'Runner execution confirmed gone';
        const reason = released ? `${removal}; admission holder released` : removal;
        try {
            await record(taskId, reason, { event: 'agent.runner.teardown', runner: hold.runner, run, outcome, ...(released && { slotReleased: true }) });
        } catch {
            // Diagnostics must not change the result of the run or its admission accounting.
            logger.warn({ taskId, runner: hold.runner }, 'Could not record runner teardown');
        }
    };
    try {
        if (handle && runtime.admission?.confirmExecutionGone) {
            outcome = (await runtime.admission.confirmExecutionGone(handle)) === 'lease_elapsed' ? 'lease_elapsed' : 'confirmed';
        }
    } catch (error) {
        logger.error({ runner: hold.runner, error: (error as Error).message }, 'Agent runner could not confirm the execution gone; its admission holder stays charged for recovery');
        hold.abandon();
        await note();
        return;
    }
    await hold.finish(outcome === 'confirmed', () => { released = true; }).catch(error =>
        logger.error({ runner: hold.runner, error: String(error) }, 'Agent admission retained for recovery'));
    await note();
}

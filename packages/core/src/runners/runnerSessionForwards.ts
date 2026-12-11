import type { ServerChannel } from 'ssh2';
import { RUNNER_SESSION_FORWARD_HOST, RUNNER_SESSION_FORWARD_PORT, RUNNER_SESSION_PROBE_PORT } from '@propr/shared';
import { RunnerNotConnectedError } from './runnerSessionFences.js';
import type { RunnerHubSession } from './runnerSessionHubOptions.js';

/**
 * The remote forwards of a runner session: its protocol forward (channels a
 * worker drives runs over) and, from runners that offer it, its probe forward
 * (channels answering `probe-image` only, beside the protocol connection).
 */

/** Accepts a `tcpip-forward` request of the runner when it is one of its forwards; returns whether it was. */
export function acceptRunnerForward(session: RunnerHubSession | undefined, name: string, info: unknown): boolean {
    const forward = info as { bindAddr?: string; bindPort?: number } | undefined;
    if (!session || name !== 'tcpip-forward' || forward?.bindAddr !== RUNNER_SESSION_FORWARD_HOST) return false;
    if (forward.bindPort === RUNNER_SESSION_FORWARD_PORT) session.markForwardReady();
    else if (forward.bindPort === RUNNER_SESSION_PROBE_PORT) session.probeForward = true;
    else return false;
    return true;
}

/** Whether `ready` settles within `timeoutMs`. */
export async function settlesWithin(ready: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            ready.then(() => true),
            new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref(); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Opens a channel on the runner's protocol forward, or on its probe forward. */
export function openRunnerForward(session: RunnerHubSession, kind: 'channel' | 'probe'): Promise<ServerChannel> {
    const port = kind === 'probe' ? RUNNER_SESSION_PROBE_PORT : RUNNER_SESSION_FORWARD_PORT;
    return new Promise((resolve, reject) => {
        session.client.forwardOut(RUNNER_SESSION_FORWARD_HOST, port, 'propr-instance', 0, (error, channel) => {
            if (error) reject(new RunnerNotConnectedError(session.runnerId, `refused a ${kind === 'probe' ? 'probe' : 'protocol'} channel: ${error.message}`));
            else resolve(channel);
        });
    });
}

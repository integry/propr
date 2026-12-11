/**
 * The stop request of one remote run. The stop asked for is kept until the
 * runner accepted it, so a request that failed (dropped connection, timeout)
 * is sent again on the next reconnect, lease renewal or stop request.
 */
import logger from '../../../utils/logger.js';
import type { RemoteRunnerConnection } from './runnerConnection.js';

export interface RemoteRunStopOptions {
    connection: RemoteRunnerConnection;
    runId: string;
    runnerId: string;
    /** Whether a stop can reach the run now: it was accepted, has not exited and was not removed. */
    deliverable: () => boolean;
}

export class RemoteRunStop {
    private intent: { signal: NodeJS.Signals; grace: number } | undefined;
    private inFlight = false;
    private delivered = false;

    constructor(private readonly options: RemoteRunStopOptions) {}

    /** A stop was asked for (it may not have reached the runner yet). */
    get requested(): boolean {
        return this.intent !== undefined;
    }

    /** Records the stop; returns true only for the first request. Sends (or resends) it when it can reach the run. */
    request(signal: NodeJS.Signals = 'SIGTERM', grace = 10_000): boolean {
        const first = !this.intent;
        this.intent ??= { signal, grace };
        this.send();
        return first;
    }

    /** Sends the pending stop, unless it is in flight, delivered, or cannot reach the run. */
    send(): void {
        const { connection, runId, runnerId, deliverable } = this.options;
        if (!this.intent || this.inFlight || this.delivered || !deliverable()) return;
        const { signal, grace } = this.intent;
        this.inFlight = true;
        void connection.request<'stop'>({ op: 'stop', runId, signal, timeoutMs: grace }, { timeoutMs: grace + 60_000 }).then(() => {
            this.delivered = true;
        }, error => {
            logger.debug({ runner: runnerId, run: runId, err: (error as Error).message }, 'Remote run stop request failed; it is retried');
        }).finally(() => { this.inFlight = false; });
    }
}

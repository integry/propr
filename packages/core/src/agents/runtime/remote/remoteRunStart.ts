/**
 * The start request of one remote run. When the connection drops before its
 * reply arrives, whether the runner started the run is unknown: the run waits
 * (within the grace window) for the reconnect, whose welcome carries the
 * runner's record of the run, so the same run id is reconciled and never
 * started a second time.
 */
import type { RunnerRequestMap, RunnerRunState } from '@propr/shared';
import logger from '../../../utils/logger.js';
import { startupStep } from '../startupStep.js';
import { RemoteRunnerTransportError, type RemoteRunnerConnection } from './runnerConnection.js';

export interface RemoteRunStartOptions {
    connection: RemoteRunnerConnection;
    runnerId: string;
    request: RunnerRequestMap['start']['request'];
    signal: AbortSignal;
    /** Settles once the run failed (or exited) meanwhile, e.g. past the grace window. */
    ended: Promise<void>;
    /** Whether a lost reply may still be reconciled (the run has not failed or been removed). */
    reconcilable: () => boolean;
}

export class RemoteRunStart {
    private resolveReconciled: ((state: RunnerRunState) => void) | undefined;
    private resolveStarted!: () => void;
    /** Settles once the runner reported the run started. */
    readonly started = new Promise<void>(resolve => { this.resolveStarted = resolve; });

    markStarted(): void {
        this.resolveStarted();
    }

    /** Waiting for the reconnect to tell whether the run exists. */
    get reconciling(): boolean {
        return this.resolveReconciled !== undefined;
    }

    /** The runner's record of the run, from the welcome after the reconnect. */
    reconciled(state: RunnerRunState): void {
        this.resolveReconciled?.(state);
    }

    /** Sends the start; returns the run's state on the runner, or nothing when the run ended while its start was unknown. */
    async send({ connection, runnerId, request, signal, ended, reconcilable }: RemoteRunStartOptions): Promise<RunnerRunState['state'] | undefined> {
        try {
            await startupStep(signal, () => connection.request<'start'>(request));
            return 'running';
        } catch (error) {
            if (!(error instanceof RemoteRunnerTransportError) || signal.aborted || !reconcilable()) throw error;
            logger.warn({ runner: runnerId, run: request.runId, err: error.message }, 'The reply to a remote run start was lost; reconciling the run on reconnect');
            const state = await startupStep(signal, () => Promise.race([
                new Promise<RunnerRunState>(resolve => { this.resolveReconciled = resolve; }),
                ended.then(() => undefined),
            ])).finally(() => { this.resolveReconciled = undefined; });
            return state?.state;
        }
    }
}

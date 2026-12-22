/**
 * What a run on a remote runner adds to its task's timeline as it happens:
 * startup steps (connecting to the runner, its slot, the image pull, the
 * container create, the upload, the start and the clone), an agent image the
 * runner executes under emulation, and the runner disconnecting (with since
 * when), reconnecting, and the observed teardown of admitted executions.
 * Written as `task_history` rows that keep the task's
 * current state, like the `agent.runner` placement event.
 */
import type { Knex } from 'knex';
import { bindRunnerReapHistory, runnerReapKey } from './runnerReapReceipt.js';
import logger from '../../../utils/logger.js';

export type RemoteRunTimelineEvent =
    | { event: 'agent.runner.startup'; runner: string; run: string; step: string; status: 'started' | 'progress' | 'completed' | 'failed'; detail?: string }
    | { event: 'agent.runner.connection'; runner: string; run: string; state: 'disconnected' | 'reconnected' | 'lost' | 'revoked'; since?: string; graceMs?: number }
    | { event: 'agent.runner.teardown'; runner: string; run: string; outcome: 'confirmed' | 'lease_elapsed' | 'unconfirmed'; slotReleased?: true }
    | { event: 'agent.runner.emulation'; runner: string; run: string; image: string; architecture: string | null };

interface ProviderMachineHistory {
    recordRemoval(observedAt: string): Promise<void>;
}

/** A completed machine startup can additionally bind teardown evidence to this exact row. */
export type RemoteRunTimelineRecorder = (taskId: string, reason: string, entry: RemoteRunTimelineEvent, protocolRunId?: string) => Promise<void | ProviderMachineHistory>;

export function remoteRunTimelineRecorder(
    bind: typeof bindRunnerReapHistory = bindRunnerReapHistory,
    loadDatabase: () => Promise<Knex> = async () => (await import('../../../db/connection.js')).db,
): RemoteRunTimelineRecorder {
    return async (taskId, reason, entry, protocolRunId) => {
        try {
            const knex = await loadDatabase();
            const latest = await knex('task_history').where({ task_id: taskId }).orderBy('timestamp', 'desc').orderBy('history_id', 'desc').first('state') as { state?: string } | undefined;
            const [historyId] = await knex('task_history').insert({
                task_id: taskId,
                // Written while the run goes on; it must not read as a lifecycle change.
                state: latest?.state ?? 'processing',
                timestamp: new Date().toISOString(),
                reason,
                metadata: JSON.stringify({ event: entry.event, remoteRunner: entry }),
            });
            if (protocolRunId && entry.event === 'agent.runner.startup' && entry.step === 'slot' && entry.status === 'completed') {
                // Receipt matching is independent of the existing timeline flush. It may
                // finish after the run, but updates only the pre-existing slot row.
                void bind(knex, runnerReapKey(entry.runner, protocolRunId), historyId, taskId).catch(() => {
                    logger.warn({ taskId, event: entry.event }, 'Could not bind runner lease-reap evidence');
                });
            }
            if (entry.event === 'agent.runner.startup' && entry.step === 'machine' && entry.status === 'completed') {
                return { recordRemoval: async observedAt => {
                    try {
                        // A late observation must not append a new latest row or change the
                        // canonical reason, state, or metadata of a cancellation or retry.
                        await knex('task_history').where({ history_id: historyId, task_id: taskId }).update({
                            metadata: knex.raw(`json_insert(metadata, '$.remoteRunner.providerMachineRemovedAt', ?)`, [observedAt]),
                        });
                    } catch (error) {
                        logger.warn({ taskId, error: (error as Error).message }, 'Could not record provider machine removal');
                    }
                } };
            }
        } catch (error) {
            logger.warn({ taskId, event: entry.event, error: (error as Error).message }, 'Could not record a remote runner event on the task timeline');
        }
    };
}

export const recordRemoteRunTimeline = remoteRunTimelineRecorder();

const STEP_LABELS: Record<string, string> = {
    connect: 'connecting to the runner', slot: 'runner slot', pull: 'pulling the agent image', create: 'creating the container',
    upload: 'uploading the run files', start: 'starting the container', clone: 'cloning the repository', reattach: 'reattaching to the container',
    probe: 'checking that the agent image starts', 'runtime-image': 'preparing the runtime package image',
};

/** One readable line for a startup step, e.g. "Runner laptop: pulling the agent image (started)". */
export function describeStartupStep(runner: string, step: string, status: string, detail?: string): string {
    return `Runner ${runner}: ${STEP_LABELS[step] ?? step} (${status})${detail ? `: ${detail}` : ''}`;
}

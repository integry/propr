import type { Queue } from 'bullmq';
import { DURABLE_ISSUE_JOB } from './issueDispatchDelivery.js';

const LIVE_STATES = ['active', 'paused', 'waiting', 'prioritized', 'delayed', 'waiting-children'] as const;
type ReadQueue = Pick<Queue, 'isPaused' | 'getJobs'>;

interface LegacyIssueJob {
    jobId: string;
    repository: string;
    issueNumber: number;
    execution: boolean;
}

export type DispatchCutoverInventory =
    | { state: 'not_quiesced'; reason: string }
    | { state: 'blocked'; live: LegacyIssueJob[]; uncorrelated: string[] }
    | { state: 'empty' };

function legacyRef(id: string, value: unknown): LegacyIssueJob | null {
    if (!value || typeof value !== 'object') return null;
    const data = value as { repoOwner?: unknown; repoName?: unknown; number?: unknown; isChildJob?: unknown };
    if (typeof data.repoOwner !== 'string' || !data.repoOwner || typeof data.repoName !== 'string' || !data.repoName
        || typeof data.number !== 'number' || !Number.isSafeInteger(data.number) || data.number < 1) return null;
    return {
        jobId: id, repository: `${data.repoOwner}/${data.repoName}`.toLowerCase(),
        issueNumber: data.number, execution: data.isChildJob === true,
    };
}

/** A read-only upgrade inventory, not a drain or a switch. Globally pausing
 * BullMQ stops new claims, not old producers, running processors or runners.
 * The deployment coordinator must quiesce those before reading this snapshot.
 * An absent Redis job is never proof a known in-flight execution has ended. */
export async function inspectIssueDispatchCutover(
    queue: ReadQueue, options: { producersStopped: boolean; executionsReconciled: boolean },
): Promise<DispatchCutoverInventory> {
    if (!options.producersStopped || !options.executionsReconciled || !await queue.isPaused()) {
        return { state: 'not_quiesced', reason: 'Pause the queue, stop all old producers, and reconcile in-flight executions before inspecting it.' };
    }
    const jobs = await queue.getJobs([...LIVE_STATES], 0, -1);
    if (!await queue.isPaused()) return { state: 'not_quiesced', reason: 'The queue resumed while it was inspected.' };
    const live: LegacyIssueJob[] = [];
    const uncorrelated: string[] = [];
    for (const job of jobs) {
        if (job.name === DURABLE_ISSUE_JOB) continue;
        if (job.name !== 'processGitHubIssue') continue;
        const id = job.id ?? '(missing job ID)';
        const entry = legacyRef(id, job.data);
        if (entry) live.push(entry);
        else uncorrelated.push(id);
    }
    return live.length || uncorrelated.length ? { state: 'blocked', live, uncorrelated } : { state: 'empty' };
}

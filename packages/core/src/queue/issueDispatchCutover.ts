import type { Knex } from 'knex';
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

type DispatchMode = 'legacy' | 'transition' | 'durable';
const MODE_TABLE = 'issue_dispatch_mode';

export async function readIssueDispatchMode(database: Knex): Promise<DispatchMode> {
    const row = await database<{ id: number; mode: DispatchMode }>(MODE_TABLE).where({ id: 1 }).first('mode');
    if (!row) throw new Error('Issue dispatch mode is not initialized');
    return row.mode;
}

/** Defence in depth for old enqueue sites in a new binary. The deployment
 * still has to stop old binaries, which cannot observe the SQLite marker. */
export async function guardIssueQueueMode(database: Knex, name: string): Promise<void> {
    if (name !== 'processGitHubIssue' && name !== DURABLE_ISSUE_JOB) return;
    const mode = await readIssueDispatchMode(database);
    if ((name === 'processGitHubIssue' && mode === 'legacy') || (name === DURABLE_ISSUE_JOB && mode === 'durable')) return;
    throw new Error(`Issue dispatch mode ${mode} does not accept ${name} deliveries`);
}

export async function lockIssueDispatchForCutover(database: Knex, now = Date.now): Promise<boolean> {
    const changed = await database(MODE_TABLE).where({ id: 1, mode: 'legacy' }).update({ mode: 'transition', changed_at: now() });
    return changed === 1;
}

export type Activation = DispatchCutoverInventory | { state: 'activated' } | { state: 'not_locked' };

/**
 * An operator first stops old binaries/producers, drains live work and takes
 * the database into transition. The queue stays paused until this commits.
 * This intentionally does not auto-resume or claim that a missing job proves
 * a process or remote run has stopped.
 */
export async function activateIssueDispatchCutover(
    database: Knex, queue: ReadQueue, attestations: { producersStopped: boolean; executionsReconciled: boolean },
    now = Date.now,
): Promise<Activation> {
    if (await readIssueDispatchMode(database) !== 'transition') return { state: 'not_locked' };
    const inventory = await inspectIssueDispatchCutover(queue, attestations);
    if (inventory.state !== 'empty') return inventory;
    const updated = await database(MODE_TABLE).where({ id: 1, mode: 'transition' }).update({ mode: 'durable', changed_at: now() });
    return updated === 1 ? { state: 'activated' } : { state: 'not_locked' };
}

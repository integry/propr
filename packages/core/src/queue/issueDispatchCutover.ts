import type { Knex } from 'knex';
import type { Queue } from 'bullmq';
import { DURABLE_ISSUE_JOB } from './issueDispatchDelivery.js';
import { assertIssueDispatchSchema } from './issueDispatchSchema.js';

const LIVE_STATES = ['active', 'waiting', 'prioritized', 'delayed', 'waiting-children'] as const;
export type ReadQueue = Pick<Queue, 'isPaused' | 'getJobs' | 'toKey'> & {
    getBackend(): { client: Promise<{ llen(key: string): Promise<number> }> };
};

interface LegacyIssueJob {
    jobId: string;
    repository: string;
    issueNumber: number;
    execution: boolean;
}

export type DispatchCutoverInventory =
    | { state: 'not_quiesced'; reason: string }
    | { state: 'blocked'; live: LegacyIssueJob[]; uncorrelated: string[] }
    | { state: 'versioned_deliveries'; jobs: string[] }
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
    const inventory = await listLiveIssueDeliveries(queue);
    if (!await queue.isPaused()) return { state: 'not_quiesced', reason: 'The queue resumed while it was inspected.' };
    return inventory;
}

/** Informational on an unfenced queue; never authorizes switching by itself. */
export async function listLiveIssueDeliveries(queue: ReadQueue): Promise<DispatchCutoverInventory> {
    // A standalone inspection can run before the v6 application startup gate.
    // Never interpret an occupied legacy list (which v6 getJobs omits) as idle.
    if (await (await queue.getBackend().client).llen(queue.toKey('paused'))) {
        return { state: 'not_quiesced', reason: 'Legacy paused jobs remain; complete the BullMQ queue upgrade before cutover.' };
    }
    const jobs = await queue.getJobs([...LIVE_STATES], 0, -1);
    const live: LegacyIssueJob[] = [];
    const uncorrelated: string[] = [];
    const versioned: string[] = [];
    for (const job of jobs) {
        if (job.name === DURABLE_ISSUE_JOB) { versioned.push(job.id ?? '(missing job ID)'); continue; }
        if (job.name !== 'processGitHubIssue') continue;
        const id = job.id ?? '(missing job ID)';
        const entry = legacyRef(id, job.data);
        if (entry) live.push(entry);
        else uncorrelated.push(id);
    }
    if (live.length || uncorrelated.length) return { state: 'blocked', live, uncorrelated };
    return versioned.length ? { state: 'versioned_deliveries', jobs: versioned } : { state: 'empty' };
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

/** Include orphaned jobs/attempts as well as the slot. Corruption or an incomplete
 * migration should block a protocol switch, not turn into an empty inventory. */
export async function inspectDurableDispatchWork(database: Knex) {
    await assertIssueDispatchSchema(database);
    const slots = await database('issue_dispatch').whereNotNull('dispatch_id').select('issue', 'dispatch_id');
    const attempts = await database('issue_dispatch_attempts').whereNull('settled_at').select('issue', 'id');
    const jobs = await database('issue_dispatch_jobs').whereIn('state', ['pending', 'running'])
        .select('id', 'dispatch_id', 'kind', 'state', 'task_key', 'run_key', 'effects_started_at', 'reason');
    const reports = await database('issue_dispatch_refusal_reports').whereNull('delivered_at').select('dispatch_id');
    return { slots, attempts, jobs, reports };
}

/** Local evidence complements (never replaces) fencing every provider/runner.
 * An absent Redis parent cannot clear an unbound initial submission or an
 * orphan task whose latest persisted state is still live or unknown. */
export async function inspectLegacyDispatchWork(database: Knex, distinguishParked = false) {
    const submissions = await database('task_submissions').whereNull('issue_dispatch_id').whereNotNull('issue_number')
        .where(q => q.whereNotNull('dispatch_claim').orWhere(inner => inner.whereIn('state', ['issue_created', 'queued'])
            .whereNull('task_id').whereNull('latest_task_id')))
        .select('id', 'repository', 'issue_number', 'state');
    const planRows = database('plan_issues').whereNull('issue_dispatch_id').where({ status: 'processing' });
    // Scope the exception to the exact, unchanged row projected by a settled
    // durable attempt. Unknown or active legacy work remains blocking.
    const parked = database('issue_dispatch_parked_plans as parked').join('issue_dispatch_attempts as attempt', 'parked.dispatch_id', 'attempt.id')
        .whereNotNull('attempt.settled_at').whereRaw('parked.plan_issue_id = plan_issues.id and parked.draft_id = plan_issues.draft_id')
        .whereRaw('parked.task_id = plan_issues.task_id and parked.revision = plan_issues.updated_at')
        .whereExists(database('task_history as latest').whereRaw('latest.task_id = parked.task_id')
            .whereRaw('latest.history_id = (select max(h.history_id) from task_history as h where h.task_id = parked.task_id)')
            .whereIn('latest.state', ['completed', 'failed', 'cancelled']).select('latest.history_id')).select('parked.plan_issue_id');
    const columns = ['id', 'repository', 'issue_number', 'status'];
    const parkedPlans = distinguishParked ? await planRows.clone().whereExists(parked).select(columns) : [];
    const plans = await (distinguishParked ? planRows.whereNotExists(parked) : planRows).select(columns);
    const tasks = await database('tasks').where('tasks.task_type', 'issue').leftJoin('task_history as h', function () {
        this.on('h.task_id', '=', 'tasks.task_id').andOn('h.history_id', '=', database.raw(
            '(SELECT MAX(last.history_id) FROM task_history AS last WHERE last.task_id = tasks.task_id)',
        ));
    }).where(q => q.whereNull('h.state').orWhereNotIn('h.state', ['completed', 'failed', 'cancelled']))
        .select('tasks.task_id', 'tasks.repository', 'tasks.issue_number', 'h.state');
    // A legacy follow-up can have posted a comment and published its
    // trigger even when no BullMQ job ever arrived. The legacy selector still
    // owes that requester a decision, not a generic durable relabel run.
    const owedRetries = await database('issue_retry_request_states').whereNotNull('owed_issue')
        .select('id', 'repo_owner', 'repo_name', 'issue_number', 'publication', 'comment_id', 'published_at');
    return { submissions, plans, tasks, parkedPlans, owedRetries };
}
type LedgerBlock = { state: 'durable_work'; work: Awaited<ReturnType<typeof inspectDurableDispatchWork>> }
    | { state: 'legacy_work'; work: Awaited<ReturnType<typeof inspectLegacyDispatchWork>> };
export type Activation = DispatchCutoverInventory | LedgerBlock | { state: 'activated' } | { state: 'not_locked' };
type Proof = { producersStopped: boolean; executionsReconciled: boolean };

async function switchEmptyLedger(
    database: Knex, expected: DispatchMode, next: DispatchMode, now: () => number,
): Promise<'changed' | 'not_locked' | LedgerBlock> {
    return database.transaction(async trx => {
        // Acquire the SQLite write lock BEFORE inventory; admissions perform
        // their protocol guard in their write transaction. External old
        // binaries/Redis are fenced separately by the operator.
        if (await trx(MODE_TABLE).where({ id: 1, mode: expected }).update({ mode: expected }) !== 1) return 'not_locked';
        if (expected === 'durable' && next === 'legacy') {
            const { readOrdinaryQueueRepositories } = await import('./ordinaryIssueQueueLedger.js');
            const { ordinaryIssueQueueEnabled, parseOrdinaryIssueQueueSettings } = await import('@propr/shared');
            const configured = await readOrdinaryQueueRepositories(trx);
            if (configured.some(repo => ordinaryIssueQueueEnabled(parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue)))) {
                throw new Error('Disable ordinary issue priority and blocked-by scheduling before restoring legacy issue dispatch');
            }
        }
        const work = await inspectDurableDispatchWork(trx);
        if (work.slots.length || work.attempts.length || work.jobs.length || work.reports.length) {
            return { state: 'durable_work', work };
        }
        const legacy = await inspectLegacyDispatchWork(trx, expected === 'durable' && next === 'legacy');
        if (legacy.submissions.length || legacy.plans.length || legacy.tasks.length || legacy.owedRetries.length) return { state: 'legacy_work', work: legacy };
        await trx(MODE_TABLE).where({ id: 1, mode: expected }).update({ mode: next, changed_at: now() });
        return 'changed';
    });
}

/** Operator-facing lock. Do not strand ordinary legacy work behind a
 * transition gate: check Redis, then check SQLite under its write lock. */
export async function prepareIssueDispatchCutover(database: Knex, queue: ReadQueue, attestations: Proof, now = Date.now) {
    const inventory = await inspectIssueDispatchCutover(queue, attestations);
    if (inventory.state !== 'empty') return inventory;
    const change = await switchEmptyLedger(database, 'legacy', 'transition', now);
    return typeof change === 'string' ? { state: change === 'changed' ? 'locked' as const : 'not_locked' as const } : change;
}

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
    const change = await switchEmptyLedger(database, 'transition', 'durable', now);
    return typeof change === 'string' ? { state: change === 'changed' ? 'activated' : 'not_locked' } : change;
}

/** Roll back a quiesced deployment, or abort an unfinished activation.
 * Never clears a slot, cancels work, deletes history, or resumes a queue. */
export async function rollbackIssueDispatch(
    database: Knex, queue: ReadQueue, attestations: Proof, expected: 'transition' | 'durable',
): Promise<DispatchCutoverInventory | LedgerBlock | { state: 'legacy_restored' | 'not_locked' }> {
    if (await readIssueDispatchMode(database) !== expected) return { state: 'not_locked' };
    const inventory = await inspectIssueDispatchCutover(queue, attestations);
    if (inventory.state !== 'empty') return inventory;
    const change = await switchEmptyLedger(database, expected, 'legacy', Date.now);
    return typeof change === 'string' ? { state: change === 'changed' ? 'legacy_restored' : 'not_locked' } : change;
}

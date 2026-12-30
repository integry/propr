import type { Knex } from 'knex';
import type { DispatchOccurrences } from '../services/issueDispatchProjection.js';

type Candidate = {
    id: number; draft_id: string; status: string; task_id: string | null; updated_at: string; issue_dispatch_id: string | null;
};
type Queued = {
    execution_id: string; position: number; dispatched_at: number | null; state: string;
    ready: number | boolean; use_epic: number | boolean; context_config: string | null; repository: string;
};
type Scope = {
    occurrence?: { plan: NonNullable<DispatchOccurrences['plan']> };
    validate: (trx: Knex.Transaction) => Promise<void>;
};

const candidates = (database: Knex, repository: string, issueNumber: number) => database<Candidate>('plan_issues')
    .whereRaw('lower(repository) = ?', [repository]).where('issue_number', issueNumber)
    .whereIn('status', ['pending', 'processing', 'under_review', 'in_refinement', 'refinement_processing'])
    // Intake links carry review scope. Only Planner Studio occurrences can be bound here.
    .whereNotExists(database('task_drafts').select(database.raw('1')).whereRaw('task_drafts.draft_id = plan_issues.draft_id')
        .whereRaw("json_extract(CASE WHEN json_valid(context_config) THEN context_config END, '$.intakeRevision') IS NOT NULL"))
    .orderBy('id').limit(2);

function activeQueueItem(database: Knex, plan: Candidate, issueNumber: number) {
    return database('epic_execution_queue_issues as item').join('epic_execution_queues as queue', join =>
        join.on('item.draft_id', '=', 'queue.draft_id').andOn('item.execution_id', '=', 'queue.execution_id'))
        .join('task_drafts as draft', 'item.draft_id', 'draft.draft_id')
        .where({ 'item.draft_id': plan.draft_id, 'item.issue_number': issueNumber, 'queue.status': 'active' })
        .whereNotIn('item.state', ['done', 'skipped']).first<Queued>(
            'item.execution_id', 'item.position', 'item.dispatched_at', 'item.state', 'queue.ready', 'queue.use_epic', 'queue.repository', 'draft.context_config',
        );
}

function queueFence(item: Queued | undefined, repository: string, labels: string[]) {
    if (!item) return undefined;
    if (item.repository.toLowerCase() !== repository || !item.ready || item.dispatched_at === null || !['dispatched', 'blocked'].includes(item.state)) return null;
    if (item.use_epic) {
        const epicLabel: unknown = JSON.parse(item.context_config ?? '{}')?.epicLabel;
        const bases = labels.filter(label => label.startsWith('base-'));
        if (typeof epicLabel !== 'string' || bases.length !== 1 || bases[0] !== epicLabel) return null;
    }
    return { executionId: item.execution_id, position: item.position, dispatchedAt: Number(item.dispatched_at) };
}

const occurred = (plan: Candidate | undefined) => JSON.stringify(plan ? [plan.id, plan.draft_id, plan.status, plan.task_id, plan.updated_at, plan.issue_dispatch_id] : null);
export class ManualPlanOccurrenceChanged extends Error {}

/** A human trigger can own a known plan occurrence, not arbitrarily select one
 * among sibling drafts, inherit an active PR, or start a queued epic off-base. */
export async function prepareDurableManualPlan(database: Knex, { repository, issueNumber, labels }:
    { repository: string; issueNumber: number; labels: string[] }): Promise<Scope | null> {
    const [plan, duplicate] = await candidates(database, repository, issueNumber);
    if (duplicate || (plan && !['pending', 'processing'].includes(plan.status))) return null;
    const epic = plan ? queueFence(await activeQueueItem(database, plan, issueNumber), repository, labels) : undefined;
    if (epic === null) return null;
    const validate = async (trx: Knex.Transaction) => {
        const [current, another] = await candidates(trx, repository, issueNumber);
        const currentEpic = current ? queueFence(await activeQueueItem(trx, current, issueNumber), repository, labels) : undefined;
        if (another || occurred(current) !== occurred(plan) || JSON.stringify(currentEpic) !== JSON.stringify(epic))
            throw new ManualPlanOccurrenceChanged('Manual plan occurrence changed before dispatch reservation');
    };
    if (!plan) return { validate };
    return { validate, occurrence: { plan: {
        id: plan.id, draftId: plan.draft_id, taskId: plan.task_id, updatedAt: plan.updated_at, startProcessing: true, ...(epic && { epic }),
    } } };
}

import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import knex, { type Knex } from 'knex';
import { isDefaultRetryableError } from '../packages/core/src/utils/retryHandler.js';
import { up as addLineage } from '../packages/core/src/db/migrations/20261006000000_add_task_replacement_lineage.js';

import { issueDispatchLedger } from '../packages/core/src/queue/issueDispatchLedger.js';
import { up as createDispatchLedger } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as addEffectsGuard } from '../packages/core/src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as addProviderRetries } from '../packages/core/src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';

const kickIssueDispatchPublication = mock.fn();
await mock.module('@propr/core', { namedExports: { isDefaultRetryableError, issueDispatchLedger, kickIssueDispatchPublication, db: null } });

const { createTaskReplacementService, PENDING_REPLACEMENT_RECOVERY_MS, REPLACEMENT_JOB_NAME } = await import('../src/taskReplacement/service.js');
const { createTaskReplacementStore, recordLineageCostCap, recordReplayableIssueTask } = await import('../src/taskReplacement/store.js');
const { isTransientProviderError, resolveMaxProviderReplacements, stopReasonExclusion, infraLostReplacementEnabled } = await import('../src/taskReplacement/policy.js');

type Enqueued = { jobName: string; data: Record<string, unknown>; jobId: string };
// Shared across harnesses: a restarted service still draws fresh identities.
let ids = 0;

const databases: Knex[] = [];
after(async () => { await Promise.all(databases.map(database => database.destroy())); });

async function createDatabase(): Promise<Knex> {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    databases.push(database);
    await database.schema.createTable('tasks', table => {
        table.string('task_id').primary();
        table.string('job_id').unique();
        table.string('correlation_id');
        table.string('repository').notNullable();
        table.integer('issue_number');
        table.string('task_type').notNullable();
        table.string('model_name');
        table.timestamp('created_at');
        table.json('initial_job_data');
    });
    await database.schema.createTable('task_history', table => {
        table.increments('history_id').primary();
        table.string('task_id').notNullable();
        table.string('state').notNullable();
        table.timestamp('timestamp').notNullable();
        table.text('reason');
        table.json('metadata');
    });
    await database.schema.createTable('llm_executions', table => {
        table.increments('execution_id').primary();
        table.string('task_id').notNullable();
        table.decimal('cost_usd', 10, 6);
    });
    await addLineage(database);
    return database;
}

const ISSUE_JOB = {
    repoOwner: 'integry', repoName: 'propr', number: 2739, agentAlias: 'claude', modelName: 'claude-opus-5-5',
    correlationId: 'original-correlation', triggeringLabel: 'AI', baseBranch: 'main', reasoningLevel: 'high',
    isChildJob: true, issuePayload: { large: true }, repoPayload: { large: true },
    repositoryWorkflow: { revision: 'sha' }, repositoryWorkflowDeferrals: 3, isRetryFromRateLimit: true,
};

async function seedTask(database: Knex, taskId: string, options: {
    state?: string; terminalReason?: string; taskType?: string; job?: Record<string, unknown> | null; branch?: string;
} = {}): Promise<void> {
    await database('tasks').insert({
        task_id: taskId, job_id: `job-${taskId}`, correlation_id: 'original-correlation', repository: 'integry/propr',
        issue_number: 2739, task_type: options.taskType ?? 'issue', model_name: 'claude-opus-5-5', created_at: '2026-10-06T08:00:00.000Z',
        initial_job_data: '{}', branch_name: options.branch ?? null,
    });
    if (options.job !== null) await recordReplayableIssueTask(database, taskId, { ...ISSUE_JOB, ...options.job } as never);
    await database('task_history').insert([
        { task_id: taskId, state: 'pending', timestamp: '2026-10-06T08:00:00.000Z', reason: 'created', metadata: '{}' },
        { task_id: taskId, state: 'claude_execution', timestamp: '2026-10-06T08:01:00.000Z', reason: 'started', metadata: '{}' },
    ]);
    if (options.state) await markState(database, taskId, options.state, options.terminalReason);
}

async function markState(database: Knex, taskId: string, state: string, terminalReason?: string): Promise<void> {
    await database('task_history').insert({
        task_id: taskId, state, timestamp: '2026-10-06T08:02:00.000Z', reason: `Task ${state}`,
        metadata: JSON.stringify(terminalReason ? { terminalReason } : {}),
    });
}

function harness(database: Knex, overrides: {
    maxProvider?: number; infraEnabled?: boolean; issueState?: string; enqueue?: (entry: Enqueued) => Promise<void>; now?: Date;
    releaseLostAttemptBranch?: (owner: string, repo: string, branch: string) => Promise<void>;
} = {}) {
    const enqueued: Enqueued[] = [];
    const comments: string[] = [];
    const published: Array<Record<string, unknown>> = [];
    const service = createTaskReplacementService({
        store: createTaskReplacementStore(database),
        async enqueue(jobName, data, jobId) {
            const entry = { jobName, data: data as unknown as Record<string, unknown>, jobId };
            await overrides.enqueue?.(entry);
            enqueued.push(entry);
        },
        loadMaxProviderReplacements: async () => overrides.maxProvider ?? 2,
        infraLostEnabled: () => overrides.infraEnabled ?? true,
        readIssueState: async () => ({ state: overrides.issueState ?? 'open' }),
        publishTaskUpdate: async payload => { published.push(payload); return true; },
        postIssueComment: async (_owner, _repo, _number, body) => { comments.push(body); },
        ...(overrides.releaseLostAttemptBranch ? { releaseLostAttemptBranch: overrides.releaseLostAttemptBranch } : {}),
        frontendUrl: 'https://propr.example',
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => overrides.now ?? new Date('2026-10-06T09:00:00.000Z'),
    });
    return { service, enqueued, comments, published };
}

async function task(database: Knex, taskId: string): Promise<Record<string, unknown>> {
    return await database('tasks').where({ task_id: taskId }).first() as Record<string, unknown>;
}

async function events(database: Knex, taskId: string): Promise<Array<{ event: string; reason?: string; [key: string]: unknown }>> {
    const rows = await database('task_history').where({ task_id: taskId }).orderBy('history_id') as Array<{ metadata: string }>;
    return rows.map(row => JSON.parse(row.metadata ?? '{}')).filter(metadata => metadata.event);
}

test('an orphaned task gets exactly one replacement that reuses its selection and pushed branch', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { branch: '2739/claude-opus-5-5-replacement-runs' });
    const { service, enqueued, published } = harness(database);

    const plan = await service.prepare({ taskId: 'task-1', cause: 'infra_lost' });
    assert.equal(plan.eligible, true);
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending');
    await markState(database, 'task-1', 'failed');

    const outcome = await service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    assert.equal(outcome.action, 'dispatched');
    const again = await service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    assert.equal(again.action, 'none', 'the claim allows exactly one replacement');
    assert.equal(enqueued.length, 1);

    const [{ jobName, data, jobId }] = enqueued;
    assert.equal(jobName, REPLACEMENT_JOB_NAME);
    assert.match(jobId, /^issue-integry-propr-2739-replacement-[0-9a-f]{16}$/);
    assert.equal(data.agentAlias, 'claude');
    assert.equal(data.modelName, 'claude-opus-5-5');
    assert.equal(data.reasoningLevel, 'high', 'per-task overrides are kept');
    assert.equal(data.baseBranch, 'main');
    assert.equal(data.isChildJob, true);
    assert.equal(data.replacesTaskId, 'task-1');
    assert.equal(data.attemptNumber, 2);
    assert.equal(data.lineageRootTaskId, 'task-1');
    assert.equal(data.replacementCause, 'infra_lost');
    assert.equal(data.replacementBranch, '2739/claude-opus-5-5-replacement-runs');
    assert.match(String(data.correlationId), /^replacement-correlation-\d+$/, 'a fresh correlation gives the replacement its own task identity');
    for (const field of ['issuePayload', 'repoPayload', 'repositoryWorkflow', 'repositoryWorkflowDeferrals', 'isRetryFromRateLimit']) {
        assert.equal(field in data, false, `${field} is not replayed`);
    }

    const original = await task(database, 'task-1');
    assert.ok(outcome.action === 'dispatched');
    assert.equal(original.replaced_by_task_id, outcome.replacementTaskId);
    assert.equal(original.replacement_state, 'dispatched');
    const replacement = await task(database, outcome.replacementTaskId);
    assert.equal(replacement.replaces_task_id, 'task-1');
    assert.equal(replacement.attempt_number, 2);
    assert.equal(replacement.lineage_root_task_id, 'task-1');
    assert.equal(replacement.replacement_cause, 'infra_lost');
    assert.equal(replacement.job_id, jobId);
    assert.deepEqual((await events(database, 'task-1')).map(event => event.event), ['replacement.dispatched']);
    const latest = await database('task_history').where({ task_id: 'task-1' }).orderBy('history_id', 'desc').first();
    assert.equal(latest.state, 'failed', 'timeline events never change the task state');
    assert.deepEqual(published.map(({ taskId, state }) => ({ taskId, state })), [{ taskId: outcome.replacementTaskId, state: 'pending' }]);
});

test('dispatching a replacement first frees the failed attempt\'s work branch, and a failure to free it does not block the replacement', async () => {
    for (const fails of [false, true]) {
        const database = await createDatabase();
        await seedTask(database, 'task-1', { branch: '2739/claude-opus-5-5-replacement-runs' });
        const released: string[] = [];
        const { service, enqueued } = harness(database, {
            releaseLostAttemptBranch: async (owner, repo, branch) => {
                released.push(`${owner}/${repo}:${branch}:${enqueued.length}`);
                if (fails) throw new Error('git unavailable');
            },
        });
        await service.prepare({ taskId: 'task-1', cause: 'infra_lost' });
        await markState(database, 'task-1', 'failed');
        assert.equal((await service.complete({ taskId: 'task-1', cause: 'infra_lost' })).action, 'dispatched');
        assert.deepEqual(released, ['integry/propr:2739/claude-opus-5-5-replacement-runs:0'], 'freed before the replacement is queued');
        assert.equal(enqueued.length, 1);
        await database.destroy();
    }
});

test('a second orphaning of the same lineage is final and lists every attempt', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { state: 'failed' });
    const { service, enqueued, comments } = harness(database);
    const first = await service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    assert.ok(first.action === 'dispatched');
    const replacementId = first.replacementTaskId;
    await database('task_history').insert({ task_id: replacementId, state: 'processing', timestamp: '2026-10-06T09:01:00.000Z', reason: 'started', metadata: '{}' });

    const plan = await service.prepare({ taskId: replacementId, cause: 'infra_lost' });
    assert.equal(plan.eligible, false);
    await markState(database, replacementId, 'failed');
    const second = await service.complete({ taskId: replacementId, cause: 'infra_lost' });

    assert.deepEqual(second.action === 'skipped' && [second.reason, second.exhausted], ['cap_reached', true]);
    assert.equal(enqueued.length, 1);
    assert.equal((await task(database, replacementId)).replacement_state, 'exhausted');
    assert.deepEqual((await events(database, replacementId)).map(event => [event.event, event.reason]), [
        ['replacement.skipped', 'cap_reached'],
        ['replacement.exhausted', 'cap_reached'],
    ]);
    assert.equal(comments.length, 1);
    assert.match(comments[0], /after 2 attempts/);
    assert.match(comments[0], /1\. \[task-1\]\(https:\/\/propr\.example\/tasks\/task-1\) — failed/);
    assert.match(comments[0], new RegExp(`2\\. \\[${replacementId}\\]\\(https://propr\\.example/tasks/`));
});

test('user-cancelled, closed-issue, goal and stopped tasks are never replaced', async () => {
    const database = await createDatabase();
    await seedTask(database, 'cancelled', { state: 'cancelled', terminalReason: 'cancelled_by_user' });
    await seedTask(database, 'closed', { state: 'failed' });
    await seedTask(database, 'goal', { state: 'failed', taskType: 'goal' });
    await seedTask(database, 'stalled', { state: 'failed', terminalReason: 'timed_out' });
    const { service, enqueued } = harness(database);
    const closed = harness(database, { issueState: 'closed' });

    const reasons = [
        await service.complete({ taskId: 'cancelled', cause: 'infra_lost' }),
        await closed.service.complete({ taskId: 'closed', cause: 'infra_lost' }),
        await service.complete({ taskId: 'goal', cause: 'infra_lost' }),
        await service.complete({ taskId: 'stalled', cause: 'provider_transient' }),
        await service.complete({ taskId: 'closed', cause: 'provider_transient', terminalReason: 'cost_cap_exceeded' }),
    ].map(outcome => outcome.action === 'skipped' ? outcome.reason : outcome.action);

    assert.deepEqual(reasons, ['user_cancelled', 'issue_closed', 'goal_task', 'watchdog_stop', 'cost_cap_stop']);
    assert.equal(enqueued.length + closed.enqueued.length, 0);
    assert.deepEqual((await events(database, 'closed')).map(event => event.reason), ['issue_closed', 'cost_cap_stop']);
});

test('transient provider failures are replaced up to the cap, counted from durable stamps across restarts', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { state: 'failed' });
    const chain = ['task-1'];
    for (let attempt = 0; attempt < 2; attempt++) {
        // A fresh service per failure simulates a daemon/worker restart between attempts.
        const { service } = harness(database, { maxProvider: 2 });
        const outcome = await service.complete({ taskId: chain.at(-1)!, cause: 'provider_transient', error: '529 Overloaded' });
        assert.ok(outcome.action === 'dispatched');
        assert.equal(outcome.attemptNumber, attempt + 2);
        chain.push(outcome.replacementTaskId);
        await markState(database, outcome.replacementTaskId, 'failed');
    }
    const { service, enqueued } = harness(database, { maxProvider: 2 });
    const final = await service.complete({ taskId: chain.at(-1)!, cause: 'provider_transient' });
    assert.deepEqual(final.action === 'skipped' && [final.reason, final.exhausted], ['cap_reached', true]);
    assert.equal(enqueued.length, 0);
    assert.deepEqual((await service.lineage(chain[1])).map(attempt => attempt.attemptNumber), [1, 2, 3]);

    const disabled = harness(database, { maxProvider: 0 });
    await seedTask(database, 'task-2', { state: 'failed' });
    const skipped = await disabled.service.complete({ taskId: 'task-2', cause: 'provider_transient' });
    assert.equal(skipped.action === 'skipped' && skipped.reason, 'disabled');
});

test('the replacement cost cap is the original cap minus what earlier attempts spent', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { state: 'failed', job: { maxCostUsd: 5 } });
    // What the original run's spend cap guard resolved (here: the task override).
    await recordLineageCostCap(database, 'task-1', 5);
    await database('llm_executions').insert([{ task_id: 'task-1', cost_usd: 1.25 }, { task_id: 'task-1', cost_usd: 0.75 }]);
    const { service, enqueued } = harness(database);
    const outcome = await service.complete({ taskId: 'task-1', cause: 'provider_transient' });
    assert.ok(outcome.action === 'dispatched');
    assert.equal(enqueued[0].data.maxCostUsd, 5, 'the guard enforces the original cap');
    assert.deepEqual(enqueued[0].data.costBudgetTaskIds, ['task-1'], 'less what the earlier attempts spent');
    assert.equal('lineageCostCapUsd' in enqueued[0].data, false);
    assert.equal((await events(database, 'task-1'))[0].remainingBudgetUsd, 3);

    const stored = JSON.parse(String((await task(database, outcome.replacementTaskId)).replay_job_data));
    assert.equal(stored.lineageCostCapUsd, 5, 'later attempts are budgeted from the original cap');
    assert.equal('costBudgetTaskIds' in stored, false, 'budget task IDs are recomputed for every replacement');
    await recordLineageCostCap(database, outcome.replacementTaskId, 9);
    assert.equal(JSON.parse(String((await task(database, outcome.replacementTaskId)).replay_job_data)).lineageCostCapUsd, 5,
        'a replacement\'s own cap resolution keeps the lineage\'s original cap');
    await markState(database, outcome.replacementTaskId, 'failed');
    await database('llm_executions').insert({ task_id: outcome.replacementTaskId, cost_usd: 1 });
    const third = await service.complete({ taskId: outcome.replacementTaskId, cause: 'provider_transient' });
    assert.ok(third.action === 'dispatched');
    assert.equal(enqueued[1].data.maxCostUsd, 5);
    assert.deepEqual(enqueued[1].data.costBudgetTaskIds, ['task-1', outcome.replacementTaskId], 'cap minus everything the lineage spent');
    await markState(database, third.replacementTaskId, 'failed');
    await database('llm_executions').insert({ task_id: third.replacementTaskId, cost_usd: 2 });
    const spent = await harness(database, { maxProvider: 5 }).service.complete({ taskId: third.replacementTaskId, cause: 'provider_transient' });
    assert.deepEqual(spent.action === 'skipped' && [spent.reason, spent.exhausted], ['budget_exhausted', true]);
});

test('a replacement whose queue delivery is uncertain keeps its claim and is redelivered under the same job ID', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    const accepted: Enqueued[] = [];
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const { service, published } = harness(database, {
        now: claimedAt,
        // The queue accepts the job, but the response is lost with the connection.
        enqueue: async entry => { accepted.push(entry); throw new Error('Connection is closed.'); },
    });
    await service.prepare({ taskId: 'task-1', cause: 'provider_transient' });
    await markState(database, 'task-1', 'failed');
    const outcome = await service.complete({ taskId: 'task-1', cause: 'provider_transient' });
    assert.equal(outcome.action, 'delivery_pending');
    const replacementTaskId = outcome.action === 'delivery_pending' ? outcome.replacementTaskId : '';
    const original = await task(database, 'task-1');
    assert.equal(original.replaced_by_task_id, replacementTaskId, 'the claim is kept');
    assert.equal(original.replacement_state, 'pending', 'the decision stays recoverable');
    assert.equal(JSON.parse(String(original.replacement_request)).dispatch.jobId, accepted[0].jobId);
    assert.equal((await task(database, replacementTaskId)).job_id, accepted[0].jobId, 'the replacement row keeps its job ID');
    assert.deepEqual(await events(database, 'task-1'), [], 'no skip is recorded for a job the queue may run');
    assert.deepEqual(published, [], 'the held-back failure is not published as final');

    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual(later.enqueued.map(({ jobId, data }) => [jobId, data.correlationId]),
        [[accepted[0].jobId, accepted[0].data.correlationId]], 'redelivered under the same identity');
    assert.equal((await task(database, 'task-1')).replacement_state, 'dispatched');
    assert.equal((await database('tasks').count({ count: '*' }).first())?.count, 2, 'no second replacement is created');
});

async function markFinalizedBy(database: Knex, taskId: string, finalizedBy: string): Promise<void> {
    await database('task_history').insert({
        task_id: taskId, state: 'failed', timestamp: '2026-10-06T08:02:00.000Z', reason: 'Task execution failed',
        metadata: JSON.stringify({ finalizedBy }),
    });
}

test('an orphan decision pre-empted by another writer\'s failure is withdrawn by recovery, not dispatched', async () => {
    const database = await createDatabase();
    await seedTask(database, 'raced-task');
    await seedTask(database, 'orphaned-task');
    const earlier = harness(database, { now: new Date('2026-10-06T08:00:00.000Z') });
    const orphanRequest = { cause: 'infra_lost' as const, error: 'orphaned', finalizedBy: 'orphan_reconciliation' };
    assert.equal((await earlier.service.prepare({ taskId: 'raced-task', ...orphanRequest })).eligible, true);
    assert.equal((await earlier.service.prepare({ taskId: 'orphaned-task', ...orphanRequest })).eligible, true);
    // Another writer fails the raced task permanently; the reconciler's conditional finalization loses.
    await markState(database, 'raced-task', 'failed');
    await markFinalizedBy(database, 'orphaned-task', 'orphan_reconciliation');

    const direct = await earlier.service.complete({ taskId: 'raced-task', ...orphanRequest });
    assert.equal(direct.action, 'none', 'complete refuses a failure the decision was not made for');
    assert.equal((await task(database, 'raced-task')).replacement_state, null);
    assert.deepEqual(earlier.published.map(({ taskId, state }) => ({ taskId, state })), [{ taskId: 'raced-task', state: 'failed' }],
        'the held-back failure is published');

    // Recovery reaches the same verdict when the reconciler stopped before withdrawing.
    await database('tasks').where({ task_id: 'raced-task' }).update({
        replacement_state: 'pending',
        replacement_request: JSON.stringify({ cause: 'infra_lost', requestedAt: '2026-10-06T08:00:00.000Z', finalizedBy: 'orphan_reconciliation' }),
    });
    const later = harness(database, { now: new Date(Date.parse('2026-10-06T08:00:00.000Z') + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 1 });
    assert.deepEqual(later.enqueued.map(({ data }) => data.replacesTaskId), ['orphaned-task'], 'only the confirmed orphan is replaced');
    assert.equal((await task(database, 'raced-task')).replaced_by_task_id, null);
    assert.equal((await task(database, 'raced-task')).replacement_state, null);
    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('withdrawing an orphan decision never clears a claim or a newer decision', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    await seedTask(database, 'task-2');
    const { service } = harness(database);
    const orphanRequest = { cause: 'infra_lost' as const, finalizedBy: 'orphan_reconciliation' };
    const claimed = await service.prepare({ taskId: 'task-1', ...orphanRequest });
    await markFinalizedBy(database, 'task-1', 'orphan_reconciliation');
    assert.equal((await service.complete({ taskId: 'task-1', ...orphanRequest })).action, 'dispatched');
    assert.equal(await service.withdraw('task-1', claimed.eligible ? claimed.request! : assert.fail()), false);
    assert.notEqual((await task(database, 'task-1')).replaced_by_task_id, null);

    const superseded = await service.prepare({ taskId: 'task-2', ...orphanRequest });
    // A provider failure of the same task records its own decision afterwards.
    await harness(database, { now: new Date('2026-10-06T09:00:01.000Z') }).service.prepare({ taskId: 'task-2', cause: 'provider_transient' });
    assert.equal(await service.withdraw('task-2', superseded.eligible ? superseded.request! : assert.fail()), false);
    assert.equal((await task(database, 'task-2')).replacement_state, 'pending');
    assert.equal(JSON.parse(String((await task(database, 'task-2')).replacement_request)).cause, 'provider_transient');
});

test('a decision interrupted by a restart is completed by the recovery sweep', async () => {
    const database = await createDatabase();
    await seedTask(database, 'failed-task');
    await seedTask(database, 'completed-task');
    const earlier = harness(database, { now: new Date('2026-10-06T08:00:00.000Z') });
    await earlier.service.prepare({ taskId: 'failed-task', cause: 'infra_lost' });
    await earlier.service.prepare({ taskId: 'completed-task', cause: 'provider_transient' });
    await markState(database, 'failed-task', 'failed');
    await markState(database, 'completed-task', 'completed');

    const later = harness(database, { now: new Date(Date.parse('2026-10-06T08:00:00.000Z') + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 1 });
    assert.equal(later.enqueued.length, 1);
    assert.equal(later.enqueued[0].data.replacesTaskId, 'failed-task');
    assert.equal((await task(database, 'completed-task')).replacement_state, null);
    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('a replacement claimed before a restart is redelivered once under its persisted identity', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { branch: '2739/claude-opus-5-5-replacement-runs' });
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const store = createTaskReplacementStore(database);
    const crashing = createTaskReplacementService({
        store: {
            ...store,
            async createReplacement(input) {
                assert.equal(await store.createReplacement(input), true);
                throw new Error('worker lost after the claim committed');
            },
        },
        enqueue: async () => { assert.fail('the crashed worker never reaches the queue'); },
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => claimedAt,
    });
    await crashing.prepare({ taskId: 'task-1', cause: 'infra_lost', error: 'orphaned' });
    await markState(database, 'task-1', 'failed');
    await assert.rejects(crashing.complete({ taskId: 'task-1', cause: 'infra_lost', error: 'orphaned' }), /worker lost/);
    const claimed = await task(database, 'task-1');
    const replacementTaskId = String(claimed.replaced_by_task_id);
    const replacementRow = await task(database, replacementTaskId);
    assert.equal(claimed.replacement_state, 'pending', 'the claim alone does not release the decision');

    const early = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS - 1) });
    assert.deepEqual(await early.service.resumePending(), { resumed: 0, cleared: 0 }, 'a dispatch still in flight is left alone');

    let failDelivery = true;
    const later = harness(database, {
        now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1),
        enqueue: async () => { if (failDelivery) throw new Error('Redis unavailable'); },
    });
    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending', 'a failed redelivery stays recoverable');
    assert.equal((await task(database, 'task-1')).replaced_by_task_id, replacementTaskId);

    failDelivery = false;
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal(later.enqueued.length, 1);
    assert.equal(later.enqueued[0].jobName, REPLACEMENT_JOB_NAME);
    assert.equal(later.enqueued[0].jobId, replacementRow.job_id, 'the persisted job ID is reused');
    assert.equal(later.enqueued[0].data.correlationId, replacementRow.correlation_id);
    assert.equal(later.enqueued[0].data.replacesTaskId, 'task-1');
    assert.equal(later.enqueued[0].data.replacementBranch, '2739/claude-opus-5-5-replacement-runs');
    assert.equal((await task(database, 'task-1')).replacement_state, 'dispatched');
    assert.equal((await database('tasks').count({ count: '*' }).first())?.count, 2, 'no second replacement is created');
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.replacementTaskId]),
        [['replacement.dispatched', replacementTaskId]]);
    assert.deepEqual(later.published.map(({ taskId, state }) => ({ taskId, state })), [{ taskId: replacementTaskId, state: 'pending' }]);

    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
    assert.equal(later.enqueued.length, 1, 'delivered exactly once');
});

test('a claimed replacement that already started is confirmed without queueing it again', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    const store = createTaskReplacementStore(database);
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const crashing = createTaskReplacementService({
        store: { ...store, async createReplacement(input) { await store.createReplacement(input); throw new Error('crash'); } },
        enqueue: async () => {},
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => claimedAt,
    });
    await markState(database, 'task-1', 'failed');
    await assert.rejects(crashing.complete({ taskId: 'task-1', cause: 'provider_transient' }), /crash/);
    const replacementTaskId = String((await task(database, 'task-1')).replaced_by_task_id);
    await markState(database, replacementTaskId, 'claude_execution');

    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal(later.enqueued.length, 0);
    assert.equal((await task(database, 'task-1')).replacement_state, 'dispatched');
    assert.deepEqual(later.published.map(({ taskId, state, metadata }) => [taskId, state, metadata?.replacementStarted]),
        [[replacementTaskId, 'claude_execution', true]], 'a running replacement is announced under its current state, not as pending');
});

async function crashAfterClaim(database: Knex, taskId: string, claimedAt: Date): Promise<string> {
    const store = createTaskReplacementStore(database);
    const crashing = createTaskReplacementService({
        store: { ...store, async createReplacement(input) { await store.createReplacement(input); throw new Error('worker lost after the claim committed'); } },
        enqueue: async () => { assert.fail('the crashed worker never reaches the queue'); },
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => claimedAt,
    });
    await crashing.prepare({ taskId, cause: 'infra_lost', finalizedBy: 'orphan_reconciliation' });
    await markFinalizedBy(database, taskId, 'orphan_reconciliation');
    await assert.rejects(crashing.complete({ taskId, cause: 'infra_lost', finalizedBy: 'orphan_reconciliation' }), /worker lost/);
    return String((await task(database, taskId)).replaced_by_task_id);
}

test('a claimed replacement never delivered to the queue is reported as awaiting delivery until recovery delivers it', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const replacementTaskId = await crashAfterClaim(database, 'task-1', claimedAt);
    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });

    assert.equal(await later.service.awaitingDelivery(replacementTaskId), true, 'reconciliation must not fail it as orphaned');
    assert.equal(await later.service.awaitingDelivery('task-1'), false, 'the original itself is an ordinary task');
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal(later.enqueued.length, 1);
    assert.equal(await later.service.awaitingDelivery(replacementTaskId), false, 'once delivered it is reconciled normally');
});

test('a reconciler-written failure of an undelivered replacement is not taken as delivery', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const replacementTaskId = await crashAfterClaim(database, 'task-1', claimedAt);
    // Written before delivery was confirmed (e.g. by a worker that predates the delivery guard).
    await markFinalizedBy(database, replacementTaskId, 'orphan_reconciliation');

    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal(later.enqueued.length, 0, 'a failed task is not re-queued');
    const original = await task(database, 'task-1');
    assert.equal(original.replacement_state, 'skipped', 'the original is not stamped dispatched');
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.reason]),
        [['replacement.skipped', 'replacement_not_started']]);
    assert.deepEqual(later.published.map(({ taskId, state, metadata }) => [taskId, state, metadata?.replacementSkipped]),
        [['task-1', 'failed', 'replacement_not_started']], 'the held-back failure is published');
    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('a dispatch interrupted before its announcement keeps a recoverable publication obligation', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { state: 'failed' });
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const enqueued: string[] = [];
    const interrupted = createTaskReplacementService({
        store: createTaskReplacementStore(database),
        enqueue: async (_name, _data, jobId) => { enqueued.push(jobId); },
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => claimedAt,
        // The worker stops after queueing the job and recording the timeline event.
        publishTaskUpdate: async () => { throw new Error('worker lost before the announcement'); },
    });
    await assert.rejects(interrupted.complete({ taskId: 'task-1', cause: 'provider_transient' }), /worker lost/);
    const replacementTaskId = String((await task(database, 'task-1')).replaced_by_task_id);
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending', 'queue delivery alone does not release the decision');

    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual(later.enqueued.map(entry => entry.jobId), enqueued, 're-adding the same job ID is harmless');
    assert.deepEqual(later.published.map(({ taskId, state, metadata }) => [taskId, state, metadata?.replacesTaskId]),
        [[replacementTaskId, 'pending', 'task-1']], 'the replacement is announced');
    assert.equal((await task(database, 'task-1')).replacement_state, 'dispatched');
    assert.deepEqual((await events(database, 'task-1')).map(entry => entry.event), ['replacement.dispatched'], 'the timeline event is recorded once');
    assert.deepEqual(await later.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('Antigravity retries provider timeouts but stops on print deadlines and permanent errors', () => {
    const failure = (detail: string) => 'AGY_ERROR: ' + JSON.stringify({ short_error: detail });
    assert.equal(isTransientProviderError(failure('connection timeout waiting for the model API')), true);
    assert.equal(isTransientProviderError(failure('print timeout after 90s'), 'timeout'), false);
    assert.equal(isTransientProviderError(failure('model API connection failed: unknown model')), false);
    assert.equal(isTransientProviderError(failure('network error: tls: failed to verify certificate: x509: unknown authority')), false);
});

test('provider classification follows withRetry, excluding 429, usage limits, credentials and run timeouts', () => {
    for (const error of ['API Error: 500 Internal server error', '529 {"type":"overloaded_error"}', 'Service Unavailable', new Error('socket hang up: ECONNRESET network error'), Object.assign(new Error('Bad gateway'), { status: 502 })]) {
        assert.equal(isTransientProviderError(error), true, String(error));
    }
    for (const error of ['429 Too Many Requests', 'rate limit exceeded', 'Claude usage limit reached', 'insufficient quota', 'authentication failed', 'TypeError: undefined is not a function', '', Object.assign(new Error('slow down'), { status: 429 })]) {
        assert.equal(isTransientProviderError(error), false, String(error));
    }
    assert.equal(isTransientProviderError('500 Internal server error', 'timeout'), false);
});

test('replacement configuration resolves the saved setting, then the environment, then the default', () => {
    assert.equal(resolveMaxProviderReplacements(undefined), 2);
    assert.equal(resolveMaxProviderReplacements(0), 0);
    assert.equal(resolveMaxProviderReplacements(4), 4);
    assert.equal(resolveMaxProviderReplacements('bogus'), 2);
    assert.equal(infraLostReplacementEnabled({}), true);
    assert.equal(infraLostReplacementEnabled({ INFRA_LOST_REPLACEMENT: 'false' }), false);
    assert.equal(stopReasonExclusion('cancelled_issue_closed'), 'user_cancelled');
    assert.equal(stopReasonExclusion('pr_merged'), null);
    assert.equal(stopReasonExclusion('cost_cap_exceeded'), 'cost_cap_stop', 'a run stopped at its cost cap is never replaced');
    assert.equal(stopReasonExclusion('blocked'), 'blocked_stop', 'a run that reported a blocker is never replaced');
    assert.equal(isTransientProviderError(new Error('503 Service Unavailable'), 'blocked'), false);
});

/** Captures the original's replacement state at the moment each failure alert is published. */
function projectingHarness(database: Knex, options: { now: Date; failPublish?: () => boolean; unpublished?: () => boolean }) {
    const seen: Array<{ taskId: string; replacementState: unknown; notice: unknown }> = [];
    const comments: string[] = [];
    const service = createTaskReplacementService({
        store: createTaskReplacementStore(database),
        enqueue: async () => {},
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        readIssueState: async () => ({ state: 'open' }),
        async publishTaskUpdate(payload) {
            if (payload.state !== 'failed') return true;
            // What the notification projection reads when it handles this update.
            const row = await task(database, payload.taskId);
            seen.push({
                taskId: payload.taskId, replacementState: row.replacement_state,
                notice: JSON.parse(String(row.replacement_request ?? '{}')).failureNotice,
            });
            if (options.failPublish?.()) throw new Error('worker lost while publishing the failure');
            return !options.unpublished?.();
        },
        postIssueComment: async (_owner, _repo, _number, body) => { comments.push(body); },
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => options.now,
    });
    return { service, seen, comments };
}

const decidedAt = new Date('2026-10-06T08:00:00.000Z');
const recoveredAt = new Date(decidedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1);

test('a skipped decision is released before its held-back failure is published, on every skip path', async () => {
    const database = await createDatabase();
    await seedTask(database, 'unsupported');
    await seedTask(database, 'withdrawn');
    await seedTask(database, 'not-started');
    const live = projectingHarness(database, { now: decidedAt });
    // recordSkip: the decision was pending, then completion found the task unsupported.
    await live.service.prepare({ taskId: 'unsupported', cause: 'provider_transient' });
    await database('tasks').where({ task_id: 'unsupported' }).update({ replay_job_data: null });
    await markState(database, 'unsupported', 'failed');
    await live.service.complete({ taskId: 'unsupported', cause: 'provider_transient' });
    // withdraw: another writer's failure pre-empted the reconciler's.
    const orphan = await live.service.prepare({ taskId: 'withdrawn', cause: 'infra_lost', finalizedBy: 'orphan_reconciliation' });
    await markState(database, 'withdrawn', 'failed');
    assert.equal(await live.service.withdraw('withdrawn', orphan.eligible ? orphan.request! : assert.fail()), true);
    // releaseNotStarted: the claimed replacement was finalized by reconciliation before it started.
    const replacementTaskId = await crashAfterClaim(database, 'not-started', decidedAt);
    await markFinalizedBy(database, replacementTaskId, 'orphan_reconciliation');
    const recovery = projectingHarness(database, { now: recoveredAt });
    await recovery.service.resumePending();

    const seen = [...live.seen, ...recovery.seen];
    assert.deepEqual(seen.map(({ taskId, replacementState }) => [taskId, replacementState]),
        [['unsupported', 'skipped'], ['withdrawn', null], ['not-started', 'skipped']], 'the projection never reads `pending`');
    assert.ok(seen.every(({ notice }) => notice), 'the publication obligation is durable while the alert is published');
    for (const taskId of ['unsupported', 'withdrawn', 'not-started']) {
        const request = (await task(database, taskId)).replacement_request;
        assert.equal(request === null ? undefined : JSON.parse(String(request)).failureNotice, undefined, `${taskId}: delivered obligation is cleared`);
    }
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('a failure alert interrupted after the skip was recorded is published by recovery, once', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    let failures = 1;
    const live = projectingHarness(database, { now: decidedAt, failPublish: () => failures-- > 0 });
    await live.service.prepare({ taskId: 'task-1', cause: 'infra_lost' });
    await markState(database, 'task-1', 'failed');
    // The lineage already used its single infra-lost replacement.
    await database('tasks').insert({
        task_id: 'task-0', repository: 'integry/propr', issue_number: 2739, task_type: 'issue', replaced_by_task_id: 'task-1',
    });
    await database('tasks').where({ task_id: 'task-1' }).update({ replaces_task_id: 'task-0', lineage_root_task_id: 'task-0', attempt_number: 2, replacement_cause: 'infra_lost' });
    await assert.rejects(live.service.complete({ taskId: 'task-1', cause: 'infra_lost' }), /worker lost/);
    const interrupted = await task(database, 'task-1');
    assert.equal(interrupted.replacement_state, 'exhausted', 'the skip is recorded before the alert');
    assert.ok(JSON.parse(String(interrupted.replacement_request)).failureNotice, 'and the alert is still owed');
    assert.equal(live.comments.length, 1);

    const early = projectingHarness(database, { now: new Date(decidedAt.getTime() + 1000) });
    assert.deepEqual(await early.service.resumePending(), { resumed: 0, cleared: 0 }, 'a follow-up still in flight is left alone');
    const recovery = projectingHarness(database, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual(recovery.seen.map(({ taskId, replacementState }) => [taskId, replacementState]), [['task-1', 'exhausted']]);
    assert.equal(recovery.comments.length, 0, 'the final comment is not posted again');
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.reason]),
        [['replacement.skipped', 'cap_reached'], ['replacement.exhausted', 'cap_reached']], 'timeline events are recorded once');
    assert.equal(JSON.parse(String((await task(database, 'task-1')).replacement_request)).failureNotice, undefined);
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('a skip interrupted before its timeline events keeps them recoverable', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { job: { agentAlias: '' } });
    const store = createTaskReplacementStore(database);
    const crashing = createTaskReplacementService({
        store: { ...store, appendEvent: async () => { throw new Error('worker lost after the skip was recorded'); } },
        enqueue: async () => {},
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        publishTaskUpdate: async () => assert.fail('nothing is published before the events'),
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => decidedAt,
    });
    await crashing.prepare({ taskId: 'task-1', cause: 'provider_transient' });
    await database('tasks').where({ task_id: 'task-1' }).update({ replacement_state: 'pending', replacement_request: JSON.stringify({ cause: 'provider_transient', requestedAt: decidedAt.toISOString() }) });
    await markState(database, 'task-1', 'failed');
    await assert.rejects(crashing.complete({ taskId: 'task-1', cause: 'provider_transient', error: '529 Overloaded' }), /worker lost/);
    assert.equal((await task(database, 'task-1')).replacement_state, 'skipped');

    const recovery = projectingHarness(database, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.reason, entry.failure]),
        [['replacement.skipped', 'unsupported_task', '529 Overloaded']]);
    assert.deepEqual(recovery.seen.map(({ taskId, replacementState }) => [taskId, replacementState]), [['task-1', 'skipped']]);
});

/** task-1 replaced a lost task-0, so its own loss exhausts the infra-lost allowance. */
async function seedExhaustingLineage(database: Knex): Promise<void> {
    await seedTask(database, 'task-1');
    // Decided while a replacement was still possible, so the failure alert is held back.
    await harness(database).service.prepare({ taskId: 'task-1', cause: 'infra_lost' });
    await database('tasks').insert({
        task_id: 'task-0', repository: 'integry/propr', issue_number: 2739, task_type: 'issue', replaced_by_task_id: 'task-1',
    });
    await database('tasks').where({ task_id: 'task-1' }).update({ replaces_task_id: 'task-0', lineage_root_task_id: 'task-0', attempt_number: 2, replacement_cause: 'infra_lost' });
}

/** A GitHub issue whose comment requests can fail before or after the comment is created. */
function commentingHarness(database: Knex, issue: string[], options: {
    now: Date; post?: 'reject' | 'lose_response'; crashAfterExhaustedEvent?: boolean; unpublished?: boolean;
}) {
    const published: string[] = [];
    let posts = 0;
    const store = createTaskReplacementStore(database);
    const service = createTaskReplacementService({
        store: {
            ...store,
            async appendEvent(entry) {
                const recorded = await store.appendEvent(entry);
                if (options.crashAfterExhaustedEvent && entry.event === 'replacement.exhausted') throw new Error('worker lost before the comment');
                return recorded;
            },
        },
        enqueue: async () => {},
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        readIssueState: async () => ({ state: 'open' }),
        async publishTaskUpdate(payload) {
            if (options.unpublished) return false;
            if (payload.state === 'failed') published.push(payload.taskId);
            return true;
        },
        async postIssueComment(_owner, _repo, _number, body) {
            posts++;
            if (options.post === 'reject') throw new Error('GitHub 502');
            issue.push(body);
            if (options.post === 'lose_response') throw new Error('socket hang up');
        },
        findIssueComment: async (_owner, _repo, _number, marker) => issue.some(body => body.includes(marker)),
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => options.now,
    });
    return { service, published, posts: () => posts };
}

async function failureNotice(database: Knex, taskId: string): Promise<Record<string, unknown> | undefined> {
    const request = (await task(database, taskId)).replacement_request;
    return request === null ? undefined : JSON.parse(String(request)).failureNotice;
}

test('a final comment interrupted after the exhausted event is posted by recovery', async () => {
    const database = await createDatabase();
    await seedExhaustingLineage(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt, crashAfterExhaustedEvent: true });
    await markState(database, 'task-1', 'failed');
    await assert.rejects(live.service.complete({ taskId: 'task-1', cause: 'infra_lost' }), /worker lost/);
    assert.equal(issue.length, 0);
    assert.ok(await failureNotice(database, 'task-1'), 'the comment is still owed');

    const recovery = commentingHarness(database, issue, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal(issue.length, 1, 'recovery posts the comment although the event already exists');
    assert.match(issue[0], /Failed to process this issue after 2 attempts/);
    assert.match(issue[0], /\[task-0\]\(.*\/tasks\/task-0\)[\s\S]*\[task-1\]\(.*\/tasks\/task-1\)/, 'links every attempt');
    assert.equal(await failureNotice(database, 'task-1'), undefined);
    assert.deepEqual((await events(database, 'task-1')).map(entry => entry.event), ['replacement.skipped', 'replacement.exhausted']);
});

test('a rejected final comment keeps its obligation and is retried by recovery', async () => {
    const database = await createDatabase();
    await seedExhaustingLineage(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt, post: 'reject' });
    await markState(database, 'task-1', 'failed');
    await live.service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    assert.deepEqual(live.published, ['task-1'], 'the failure alert does not wait for the comment');
    const notice = await failureNotice(database, 'task-1');
    assert.deepEqual([notice?.commentAttempts, notice?.commentDelivered, notice?.publish], [1, undefined, false]);

    const recovery = commentingHarness(database, issue, { now: recoveredAt });
    await recovery.service.resumePending();
    assert.equal(issue.length, 1);
    assert.deepEqual(recovery.published, [], 'the alert is not published again');
    assert.equal(await failureNotice(database, 'task-1'), undefined);
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('a final comment whose response was lost is found by its marker instead of posted twice', async () => {
    const database = await createDatabase();
    await seedExhaustingLineage(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt, post: 'lose_response' });
    await markState(database, 'task-1', 'failed');
    await live.service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    assert.equal(issue.length, 1);
    assert.ok(await failureNotice(database, 'task-1'), 'an uncertain response does not settle the obligation');

    const recovery = commentingHarness(database, issue, { now: recoveredAt });
    await recovery.service.resumePending();
    assert.equal(recovery.posts(), 0, 'the marker reconciles the earlier post');
    assert.equal(issue.length, 1);
    assert.equal(await failureNotice(database, 'task-1'), undefined);
});

test('recovery gives up on a final comment GitHub keeps rejecting', async () => {
    const { MAX_EXHAUSTED_COMMENT_ATTEMPTS } = await import('../src/taskReplacement/service.js');
    const database = await createDatabase();
    await seedExhaustingLineage(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt, post: 'reject' });
    await markState(database, 'task-1', 'failed');
    await live.service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    const recovery = commentingHarness(database, issue, { now: recoveredAt, post: 'reject' });
    for (let sweep = 1; sweep < MAX_EXHAUSTED_COMMENT_ATTEMPTS; sweep++) await recovery.service.resumePending();
    assert.equal((await failureNotice(database, 'task-1'))?.commentAttempts, MAX_EXHAUSTED_COMMENT_ATTEMPTS);
    await recovery.service.resumePending();
    assert.equal(await failureNotice(database, 'task-1'), undefined, 'a permanently rejected comment does not block recovery forever');
    assert.equal(recovery.posts(), MAX_EXHAUSTED_COMMENT_ATTEMPTS - 1);
});

/** Links task-1 to a lost task-0, so its own loss exhausts the infra-lost allowance. */
async function linkLostPredecessor(database: Knex): Promise<void> {
    await database('tasks').insert({
        task_id: 'task-0', repository: 'integry/propr', issue_number: 2739, task_type: 'issue', replaced_by_task_id: 'task-1',
    });
    await database('tasks').where({ task_id: 'task-1' }).update({ replaces_task_id: 'task-0', lineage_root_task_id: 'task-0', attempt_number: 2, replacement_cause: 'infra_lost' });
}

test('an exhausted orphan decision interrupted between the failure and completion is finished by recovery', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    await linkLostPredecessor(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt });
    const plan = await live.service.prepare({ taskId: 'task-1', cause: 'infra_lost', finalizedBy: 'orphan_reconciliation' });
    assert.equal(!plan.eligible && plan.reason, 'cap_reached');
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending', 'the ineligible decision is persisted before the failure');
    // The orphan failure is written; the worker stops before `complete`.
    await markFinalizedBy(database, 'task-1', 'orphan_reconciliation');

    const recovery = commentingHarness(database, issue, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.equal((await task(database, 'task-1')).replacement_state, 'exhausted');
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.reason]),
        [['replacement.skipped', 'cap_reached'], ['replacement.exhausted', 'cap_reached']]);
    assert.equal(issue.length, 1, 'the final comment linking the attempts is posted');
    assert.match(issue[0], /\[task-0\][\s\S]*\[task-1\]/);
    assert.deepEqual(recovery.published, ['task-1'], 'the held-back failure alert is published');
    assert.equal(await failureNotice(database, 'task-1'), undefined);
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 0, cleared: 0 });
});

test('an exhausted budget decision interrupted before completion keeps its skip recoverable', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { job: { maxCostUsd: 1 } });
    await recordLineageCostCap(database, 'task-1', 1);
    await database('llm_executions').insert({ task_id: 'task-1', cost_usd: 2 });
    const live = projectingHarness(database, { now: decidedAt });
    const plan = await live.service.prepare({ taskId: 'task-1', cause: 'provider_transient' });
    assert.equal(!plan.eligible && plan.reason, 'budget_exhausted');
    await markState(database, 'task-1', 'failed');

    const recovery = projectingHarness(database, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual((await events(database, 'task-1')).map(entry => [entry.event, entry.reason]),
        [['replacement.skipped', 'budget_exhausted'], ['replacement.exhausted', 'budget_exhausted']]);
    assert.deepEqual(recovery.seen.map(({ taskId, replacementState }) => [taskId, replacementState]), [['task-1', 'exhausted']]);
});

test('an ineligible decision pre-empted by another writer\'s failure is withdrawn without a skip', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    await linkLostPredecessor(database);
    const live = projectingHarness(database, { now: decidedAt });
    const plan = await live.service.prepare({ taskId: 'task-1', cause: 'infra_lost', finalizedBy: 'orphan_reconciliation' });
    assert.ok(!plan.eligible && plan.reason !== null && plan.request);
    await markState(database, 'task-1', 'failed');
    assert.equal(await live.service.withdraw('task-1', plan.request), true);
    assert.equal((await task(database, 'task-1')).replacement_state, null);
    assert.deepEqual(await events(database, 'task-1'), []);
    assert.deepEqual(live.seen.map(({ taskId, replacementState }) => [taskId, replacementState]), [['task-1', null]]);
});

test('a replacement announcement the publisher reports undelivered keeps the decision pending until recovery announces it', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1', { state: 'failed' });
    const claimedAt = new Date('2026-10-06T08:00:00.000Z');
    const enqueued: string[] = [];
    const unpublished = createTaskReplacementService({
        store: createTaskReplacementStore(database),
        enqueue: async (_name, _data, jobId) => { enqueued.push(jobId); },
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        randomId: () => `replacement-correlation-${++ids}`,
        now: () => claimedAt,
        publishTaskUpdate: async () => false,
    });
    const outcome = await unpublished.complete({ taskId: 'task-1', cause: 'provider_transient' });
    assert.equal(outcome.action, 'delivery_pending');
    const replacementTaskId = String((await task(database, 'task-1')).replaced_by_task_id);
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending', 'an unpublished announcement does not release the decision');

    const stillDown = createTaskReplacementService({
        store: createTaskReplacementStore(database),
        enqueue: async () => {},
        loadMaxProviderReplacements: async () => 2,
        infraLostEnabled: () => true,
        now: () => new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1),
        publishTaskUpdate: async () => false,
    });
    assert.deepEqual(await stillDown.resumePending(), { resumed: 0, cleared: 0 });
    assert.equal((await task(database, 'task-1')).replacement_state, 'pending');

    const later = harness(database, { now: new Date(claimedAt.getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1) });
    assert.deepEqual(await later.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual(later.published.map(({ taskId, state, metadata }) => [taskId, state, metadata?.replacesTaskId]),
        [[replacementTaskId, 'pending', 'task-1']]);
    assert.equal((await task(database, 'task-1')).replacement_state, 'dispatched');
    assert.deepEqual((await events(database, 'task-1')).map(entry => entry.event), ['replacement.dispatched'], 'the timeline event is recorded once');
});

test('a failure alert the publisher reports undelivered keeps its obligation until recovery publishes it', async () => {
    const database = await createDatabase();
    await seedTask(database, 'task-1');
    const live = projectingHarness(database, { now: decidedAt, unpublished: () => true });
    await live.service.prepare({ taskId: 'task-1', cause: 'provider_transient' });
    await database('tasks').where({ task_id: 'task-1' }).update({ replay_job_data: null });
    await markState(database, 'task-1', 'failed');
    await live.service.complete({ taskId: 'task-1', cause: 'provider_transient' });
    assert.equal(live.seen.length, 1);
    assert.equal((await failureNotice(database, 'task-1'))?.publish, true, 'the alert is still owed');

    const recovery = projectingHarness(database, { now: recoveredAt });
    assert.deepEqual(await recovery.service.resumePending(), { resumed: 1, cleared: 0 });
    assert.deepEqual(recovery.seen.map(({ taskId, replacementState }) => [taskId, replacementState]), [['task-1', 'skipped']]);
    assert.equal(await failureNotice(database, 'task-1'), undefined);
    assert.deepEqual((await events(database, 'task-1')).map(entry => entry.event), ['replacement.skipped'], 'the timeline event is recorded once');
});

test('an undelivered failure alert is not dropped while the final comment is pending', async () => {
    const database = await createDatabase();
    await seedExhaustingLineage(database);
    const issue: string[] = [];
    const live = commentingHarness(database, issue, { now: decidedAt, post: 'reject', unpublished: true });
    await markState(database, 'task-1', 'failed');
    await live.service.complete({ taskId: 'task-1', cause: 'infra_lost' });
    const notice = await failureNotice(database, 'task-1');
    assert.deepEqual([notice?.commentAttempts, notice?.publish], [1, true], 'both the comment and the alert are still owed');

    const recovery = commentingHarness(database, issue, { now: recoveredAt });
    await recovery.service.resumePending();
    assert.equal(issue.length, 1);
    assert.deepEqual(recovery.published, ['task-1']);
    assert.equal(await failureNotice(database, 'task-1'), undefined);
});

test('a provider replacement lost after task claim rejoins the same durable dispatch after restart', async () => {
    const database = await createDatabase();
    for (const migration of [createDispatchLedger, addEffectsGuard, addProviderRetries]) await migration(database);
    const { enqueueDurableIssueReplacement, settleDurableProviderRetry } = await import('../src/taskReplacement/durableIssueReplacement.js');
    const ledger = issueDispatchLedger(database);
    const accepted = await ledger.reserve({
        issue: 'github/issue/2739', observedGeneration: 0, requestKey: 'fixture', jobPrefix: 'issue-2739',
        parentPayload: ISSUE_JOB, intent: {},
    });
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId);
    assert.ok(parent);
    await ledger.completeParent(parent, [{ key: 'one', payload: ISSUE_JOB }]);
    let childId = '';
    await ledger.publishPending(async child => { childId = child.jobId; });
    const child = await ledger.admit(accepted.identity, childId, childId);
    assert.ok(child);
    await seedTask(database, 'failed-durable-attempt', { state: 'failed' });
    await ledger.bindTask(child, 'failed-durable-attempt');
    const replacementData = { ...ISSUE_JOB, reasoningLevel: 'high' as const, replacesTaskId: 'failed-durable-attempt' };
    await assert.rejects(enqueueDurableIssueReplacement(replacementData, 'unproved', database), /no verified runtime stop/);

    await ledger.recordProviderRetry(child, 'failed-durable-attempt', 'Provider returned HTTP 503');
    const first = harness(database, { enqueue: async () => { throw new Error('injected interruption before ledger delivery'); } });
    const [owed] = await ledger.pendingProviderRetries();
    assert.ok(owed);
    await settleDurableProviderRetry(ledger, owed, first.service, database);
    const original = await task(database, 'failed-durable-attempt');
    const claimed = JSON.parse(String(original.replacement_request)).dispatch;
    assert.ok(claimed.jobId);
    assert.equal(await ledger.settle(accepted.identity, async () => assert.fail('still holds slot')), false);

    const replacement = harness(database, {
        now: new Date(new Date(claimed.claimedAt).getTime() + PENDING_REPLACEMENT_RECOVERY_MS + 1),
        enqueue: async entry => {
        assert.equal(entry.jobId, claimed.jobId);
        assert.equal(await enqueueDurableIssueReplacement(entry.data as never, entry.jobId, database), true);
        },
    });
    const resumed = await replacement.service.resumePending();
    assert.equal(resumed.resumed, 1);
    assert.deepEqual(await ledger.pendingProviderRetries(), []);
    const assigned = await database('issue_dispatch_jobs').where({ handoff_from: childId }).first();
    assert.equal(assigned?.id, claimed.jobId);
    assert.equal(assigned?.dispatch_id, accepted.identity.dispatch_id);
    assert.equal(assigned?.state, 'pending');
    assert.equal(await enqueueDurableIssueReplacement(claimed.jobData, claimed.jobId, database), true);
    assert.equal((await database('issue_dispatch_jobs').where({ handoff_from: childId })).length, 1);
});

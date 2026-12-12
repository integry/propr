import { randomUUID } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import type { Knex } from 'knex';
import type { IssueJobData } from './taskQueue.types.js';

async function dispatchDatabase(database?: Knex) {
    return database ?? (await import('../db/connection.js')).db;
}

type Issue = Pick<IssueJobData, 'repoOwner' | 'repoName' | 'number'>;
interface Dispatch {
    issue: string;
    generation: number;
    revision: number;
    dispatch_id: string;
    state: 'pending' | 'queued' | 'terminal';
    publication_ready: boolean;
    published_at: number | null;
    started_at: number | null;
    payload: string;
    children: string;
}
interface DispatchQueue {
    add(name: string, data: IssueJobData, opts: JobsOptions): Promise<unknown>;
    getJob(id: string): Promise<{ getState(): Promise<string> } | undefined | null>;
}

const issueKey = (data: Issue) => `${data.repoOwner}/${data.repoName}#${data.number}`.toLowerCase();
export async function readIssueDispatch(issue: Issue, database?: Knex) {
    return (await dispatchDatabase(database))<Dispatch>('issue_dispatch').where({ issue: issueKey(issue) }).first();
}

const identity = (row: Dispatch) => ({ issue: row.issue, generation: row.generation, dispatch_id: row.dispatch_id });

/** Reconcile missed worker events and explicit queue cancellations on the next trigger. Read
 * the parent first: once it is terminal it cannot add more children. A concurrent handoff
 * that registered another child invalidates this snapshot. */
export async function reconcileIssueDispatch(row: Dispatch, queue: Pick<DispatchQueue, 'getJob'>, database?: Knex) {
    if (row.state === 'terminal') return row;
    for (const id of [row.dispatch_id, ...JSON.parse(row.children) as string[]]) {
        const job = await queue.getJob(id);
        if (!job && row.state === 'pending') return row;
        if (job && !['failed', 'completed', 'unknown'].includes(await job.getState())) return row;
    }
    const updated = await (await dispatchDatabase(database))('issue_dispatch').where({ ...identity(row), state: row.state, revision: row.revision, children: row.children })
        .update({ state: 'terminal' });
    if (updated) return { ...row, state: 'terminal' as const };
    // A worker settling the very same generation must not swallow a retrigger.
    const settled = await (await dispatchDatabase(database))<Dispatch>('issue_dispatch').where(identity(row)).first();
    return settled ?? row;
}

/** On upgrade, let an already active fixed-ID job finish. A retained terminal job
 * has no claim on a new dispatch. */
export async function observeIssueDispatch(data: Issue, queue: Pick<DispatchQueue, 'getJob'>, database?: Knex) {
    const current = await readIssueDispatch(data, database);
    if (current) return reconcileIssueDispatch(current, queue, database);
    const legacyId = `issue-${data.repoOwner}-${data.repoName}-${data.number}`;
    const legacy = await queue.getJob(legacyId);
    if (!legacy || ['failed', 'completed', 'unknown'].includes(await legacy.getState())) return undefined;
    const migrated: Dispatch = { issue: issueKey(data), dispatch_id: legacyId, generation: 0, revision: 0, state: 'queued',
        publication_ready: true, published_at: null, started_at: null, payload: '{}', children: '[]' };
    await (await dispatchDatabase(database))('issue_dispatch').insert(migrated).onConflict('issue').ignore();
    return readIssueDispatch(data, database);
}

export type DispatchObservation = { row: Awaited<ReturnType<typeof readIssueDispatch>> };

export class SupersededIssueDispatchError extends Error {
    constructor() { super('Issue dispatch was superseded'); }
}

export class DispatchPublicationError extends Error {
    constructor(readonly jobId: string, cause: unknown) {
        super(`Could not confirm publication of ${jobId}: ${cause instanceof Error ? cause.message : cause}`, { cause });
    }
}

/** Persist the winning request before touching Redis. Competing producers compare against the
 * generation they observed, including when both observed an empty slot. */
export async function reserveIssueDispatch(data: IssueJobData, observed: Dispatch | undefined, database?: Knex, draftId?: string) {
    const issue = issueKey(data);
    const generation = (observed?.generation ?? 0) + 1;
    const dispatchId = `issue-${data.repoOwner}-${data.repoName}-${data.number}-${randomUUID()}`;
    const next: Dispatch = { issue, generation, revision: 0, dispatch_id: dispatchId, state: 'pending', publication_ready: !draftId, published_at: null, started_at: null,
        payload: JSON.stringify({ ...data, dispatchId, dispatchGeneration: generation }), children: '[]' };
    return (await dispatchDatabase(database)).transaction(async trx => {
        if (!observed) await trx('issue_dispatch').insert(next).onConflict('issue').ignore();
        else if (observed.state === 'terminal') await trx('issue_dispatch').where({ ...identity(observed), state: 'terminal' }).update(next);
        const row = (await trx<Dispatch>('issue_dispatch').where({ issue }).first())!;
        if (row.dispatch_id === dispatchId) {
            // A label delivery can belong to a queued epic execution. Only its actual
            // in-flight reservation establishes ownership of a plan occurrence.
            const repository = `${data.repoOwner}/${data.repoName}`;
            const activeDrafts = trx('epic_execution_queue_issues as i').join('epic_execution_queues as q', join =>
                join.on('q.execution_id', 'i.execution_id').andOn('q.draft_id', 'i.draft_id'))
                .where({ 'q.repository': repository, 'q.status': 'active', 'i.issue_number': data.number })
                .whereNotNull('i.dispatched_at').whereNotIn('i.state', ['done', 'skipped']).select('i.draft_id');
            const target = trx('plan_issues').where({ repository, issue_number: data.number }).whereIn('status', ['pending', 'processing']);
            if (draftId) target.where({ draft_id: draftId });
            else target.whereIn('draft_id', activeDrafts);
            const candidates = await target.select('id').limit(2);
            if (candidates.length === 1) await trx('plan_issues').where({ id: candidates[0].id }).update({ dispatch_id: dispatchId });
        }
        const created = row.dispatch_id === dispatchId;
        // Only the winner and a producer that actually observed its pending
        // reservation may publish. A losing producer cannot adopt its successor.
        const publishable = row.state === 'pending' && (created || (observed?.state === 'pending'
            && observed.generation === row.generation && observed.dispatch_id === row.dispatch_id));
        return { row, created, publishable };
    });
}

/** GitHub refused the trigger. A webhook that already armed or published
 * this dispatch owns it, even if the caller did not receive confirmation. */
export async function abandonUnpublishedPlanDispatch(row: Dispatch, database?: Knex) {
    await (await dispatchDatabase(database)).transaction(async trx => {
        const abandoned = await trx('issue_dispatch').where({ ...identity(row), state: 'pending', publication_ready: false })
            .update({ state: 'terminal' });
        if (abandoned) await trx('plan_issues').where({ dispatch_id: row.dispatch_id }).whereIn('status', ['pending', 'processing'])
            .update({ dispatch_id: null });
    });
}

/** Publish the committed outbox entry. The generation check linearizes publication
 * before a possible takeover. Helpers may retransmit that same immutable ID.
 * Even a reply arriving after a takeover can only acknowledge its own generation.
 * No SQLite writer is held while Redis or the storage admission barrier waits. */
export async function publishIssueDispatch(row: Dispatch, queue: Pick<DispatchQueue, 'add'>, database?: Knex) {
    const store = await dispatchDatabase(database);
    const pending = () => store('issue_dispatch').where({ ...identity(row), state: 'pending' });
    if (!row.publication_ready) {
        if (!await pending().update({ publication_ready: true })) return false;
    } else if (!await pending().first('dispatch_id')) return false;
    await queue.add('processGitHubIssue', JSON.parse(row.payload), {
        jobId: row.dispatch_id, attempts: 3, backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: false, removeOnFail: false,
    });
    // A worker can start or even finish before the producer receives Redis's
    // reply. Acknowledge only once, without reopening an already finished run.
    return Boolean(await store('issue_dispatch').where(identity(row)).whereNull('published_at').update({
        published_at: Date.now(), state: store.raw("case when state = 'pending' then 'queued' else state end"),
    }));
}

/** Redrive accepted requests after a producer crash, including plugin requests
 * with no GitHub trigger label to redeliver. Plan labels still being prepared
 * are only publishable by their label handoff. */
export async function recoverPendingIssueDispatches(queueOf: () => Promise<Pick<DispatchQueue, 'add'>>, database?: Knex) {
    const store = await dispatchDatabase(database);
    const rows = await store<Dispatch>('issue_dispatch').where({ state: 'pending', publication_ready: true });
    if (!rows.length) return;
    const queue = await queueOf();
    const failures: unknown[] = [];
    for (const row of rows) {
        try { await publishIssueDispatch(row, queue, store); }
        catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `Could not recover ${failures.length} pending issue dispatches`);
}

export async function enqueueIssueDispatch(data: IssueJobData, queue: DispatchQueue, database?: Knex, snapshot?: DispatchObservation) {
    const observed = snapshot ? snapshot.row : await observeIssueDispatch(data, queue, database);
    const result = await reserveIssueDispatch(data, observed, database);
    if (result.publishable && result.row.publication_ready) {
        try { await publishIssueDispatch(result.row, queue, database); }
        catch (error) { throw new DispatchPublicationError(result.row.dispatch_id, error); }
    }
    return result;
}

function currentGeneration(data: IssueJobData) {
    return { issue: issueKey(data), dispatch_id: data.dispatchId, generation: data.dispatchGeneration, state: 'queued' };
}

/** Fence only the queue write. Reading run records, waiting for storage, and
 * building a Redis transaction may stall and must allow a worker to recover. */
export async function commitDispatchPublication<T>(data: IssueJobData, commit: () => Promise<T>, database?: Knex) {
    if (data.dispatchGeneration === undefined) return commit();
    const result = await (await dispatchDatabase(database)).transaction(async trx => {
        if (!await trx('issue_dispatch').where(currentGeneration(data)).increment('revision')) throw new SupersededIssueDispatchError();
        // An unknown Redis outcome can still have created a child. Commit the
        // revision even on a lost reply so it invalidates a concurrent terminal scan.
        try { return { ok: true as const, value: await commit() }; }
        catch (error) { return { ok: false as const, error }; }
    });
    if (!result.ok) throw result.error;
    return result.value;
}

/** Register even partially published children before their parent can finish.
 * A retry-run transaction performs its final guard at EXEC, after preparation. */
export async function publishDispatchChildren<T>(data: IssueJobData, ids: string[], publish: () => Promise<T>, database?: Knex) {
    if (data.dispatchGeneration === undefined) return publish();
    const store = await dispatchDatabase(database);
    const guard = currentGeneration(data);
    await store.transaction(async trx => {
        if (!await trx('issue_dispatch').where(guard).update({ state: 'queued' })) throw new SupersededIssueDispatchError();
        const row = await trx('issue_dispatch').where(guard).first('children');
        const children = [...new Set<string>([...JSON.parse(row.children), ...ids])];
        await trx('issue_dispatch').where(guard).update({ children: JSON.stringify(children) });
    });
    return publish();
}

export async function startIssueDispatch(data: IssueJobData, database?: Knex) {
    if (data.dispatchGeneration === undefined) return true;
    database = await dispatchDatabase(database);
    return Boolean(await database('issue_dispatch').where({ issue: issueKey(data), dispatch_id: data.dispatchId,
        generation: data.dispatchGeneration }).whereIn('state', ['pending', 'queued'])
        .update({ state: 'queued', started_at: database.raw('coalesce(started_at, ?)', [Date.now()]) }));
}

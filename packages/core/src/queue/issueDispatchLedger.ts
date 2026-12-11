import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

const SLOTS = 'issue_dispatch';
const ATTEMPTS = 'issue_dispatch_attempts';
const JOBS = 'issue_dispatch_jobs';

export interface DispatchIdentity { issue: string; generation: number; dispatch_id: string }
interface Attempt { id: string; issue: string; generation: number; request_key: string; intent: string; started_at: number | null; settled_at: number | null }
type Outcome = 'completed' | 'failed' | 'refused';
interface Job {
    id: string; dispatch_id: string; execution_key: string; kind: 'parent' | 'execution'; payload: string;
    state: 'pending' | 'running' | Outcome; claim_token: string | null; run_key: string | null; published_at: number | null; reason: string | null;
}

type Accepted = { outcome: 'accepted' | 'replay'; identity: DispatchIdentity; jobId: string };
type Reservation = Accepted | { outcome: 'busy' | 'stale' };
interface Request {
    /** Canonical provider / repository identity and issue number. */
    issue: string;
    jobPrefix: string;
    /** Capture before preparing this intent; a later generation must not inherit stale work. */
    observedGeneration: number;
    /** Stable for the ingress event, different for an independent re-trigger. */
    requestKey: string;
    intent: unknown;
    parentPayload: unknown;
}
export interface DispatchOwnership { identity: DispatchIdentity; jobId: string; token: string }
type Bind = (trx: Knex.Transaction, identity: DispatchIdentity) => Promise<void>;
export interface DispatchSettlement { intent: unknown; startedAt: number | null; jobs: readonly Job[] }
export type DispatchProjection = (trx: Knex.Transaction, identity: DispatchIdentity, evidence: DispatchSettlement) => Promise<void>;
const encode = (value: unknown) => JSON.stringify(value ?? null);
const identityOf = (a: Attempt): DispatchIdentity => ({ issue: a.issue, generation: a.generation, dispatch_id: a.id });

/** SQLite-only transitions. Queue, GitHub and runner I/O never belong in the
 * supplied bind/project callbacks, which are projections on this transaction. */
export function issueDispatchLedger(database: Knex, now = Date.now) {
    async function readGeneration(issue: string): Promise<number> {
        const slot = await database<DispatchIdentity>(SLOTS).where({ issue }).first('generation');
        return slot?.generation ?? 0;
    }

    // First statement is a write, not a read followed by a lock upgrade.
    // It serializes claims across separate SQLite connections.
    async function reserve(input: Request, bind?: Bind): Promise<Reservation> {
        return database.transaction(async trx => {
            await trx<DispatchIdentity>(SLOTS).insert({ issue: input.issue, generation: 0 }).onConflict('issue').ignore();
            const prior = await trx<Attempt>(ATTEMPTS).where({ issue: input.issue, request_key: input.requestKey }).first();
            if (prior) {
                const parent = await trx<Job>(JOBS).where({ dispatch_id: prior.id, kind: 'parent' }).first('id');
                if (!parent) throw new Error('Issue dispatch receipt has no parent');
                return { outcome: 'replay', identity: identityOf(prior), jobId: parent.id };
            }
            const slot = await trx<DispatchIdentity>(SLOTS).where({ issue: input.issue }).first();
            if (!slot) throw new Error('Issue dispatch slot missing');
            if (slot.dispatch_id) return { outcome: 'busy' };
            if (slot.generation !== input.observedGeneration) return { outcome: 'stale' };
            const id = randomUUID();
            const generation = slot.generation + 1;
            const jobId = `${input.jobPrefix}-${id}`;
            const identity = { issue: input.issue, generation, dispatch_id: id };
            await trx<Attempt>(ATTEMPTS).insert({ id, issue: input.issue, generation, request_key: input.requestKey, intent: encode(input.intent) });
            await trx<Job>(JOBS).insert({ id: jobId, dispatch_id: id, execution_key: 'parent', kind: 'parent', payload: encode(input.parentPayload), state: 'pending' });
            await bind?.(trx, identity);
            const advanced = await trx<DispatchIdentity>(SLOTS)
                .where({ issue: input.issue, generation: input.observedGeneration }).whereNull('dispatch_id').update(identity);
            if (advanced !== 1) throw new Error('Issue dispatch generation changed inside reservation');
            return { outcome: 'accepted', identity, jobId };
        });
    }

    const slotMatches = (db: Knex, identity: DispatchIdentity) => db<DispatchIdentity>(SLOTS).where(identity).select('dispatch_id');
    const exactJob = (db: Knex, identity: DispatchIdentity, jobId: string) => db<Job>(JOBS).where({ id: jobId }).whereIn('dispatch_id', slotMatches(db, identity));
    const ownedJob = (db: Knex, owner: DispatchOwnership) => exactJob(db, owner.identity, owner.jobId).where({ state: 'running', claim_token: owner.token });

    /** Admission is a single fenced write, including before a publish ACK. A
     * second delivery, or an expired lease without proof of termination, cannot
     * replace a live claim. runKey is the durable identity used by the executor. */
    async function admit(identity: DispatchIdentity, jobId: string, runKey: string): Promise<DispatchOwnership | null> {
        const token = randomUUID();
        const claimed = await exactJob(database, identity, jobId).where({ state: 'pending' })
            .where(q => q.whereNull('run_key').orWhere({ run_key: runKey }))
            .update({ state: 'running', claim_token: token, run_key: runKey, published_at: database.raw('coalesce(published_at, ?)', [now()]) });
        return claimed ? { identity, jobId, token } : null;
    }

    /** Workers execute the stored payload, never the copy carried by Redis.
     * Returning from the same UPDATE closes the claim-to-payload read window. */
    async function claimDelivery(identity: DispatchIdentity, jobId: string, kind: Job['kind'], runKey: string) {
        const token = randomUUID();
        const [claimed] = await exactJob(database, identity, jobId).where({ state: 'pending', kind })
            .where(q => q.whereNull('run_key').orWhere({ run_key: runKey }))
            .update({ state: 'running', claim_token: token, run_key: runKey, published_at: database.raw('coalesce(published_at, ?)', [now()]) })
            .returning('payload');
        return claimed ? { owner: { identity, jobId, token }, payload: JSON.parse(claimed.payload) as unknown } : null;
    }

    type Child = { key: string; payload: unknown };
    async function writeChildren(trx: Knex.Transaction, owner: DispatchOwnership, children: readonly Child[]) {
        for (const { key, payload } of children) {
            await trx<Job>(JOBS).insert({
                id: `${owner.jobId}-${randomUUID()}`, dispatch_id: owner.identity.dispatch_id,
                execution_key: `child:${key}`, kind: 'execution', payload: encode(payload), state: 'pending',
            }).onConflict(['dispatch_id', 'execution_key']).ignore();
        }
    }

    async function registerChildren(owner: DispatchOwnership, children: readonly Child[]): Promise<boolean> {
        return database.transaction(async trx => {
            const parent = await ownedJob(trx, owner).where({ kind: 'parent' }).update({ claim_token: owner.token });
            if (!parent) return false;
            await writeChildren(trx, owner, children);
            return true;
        });
    }

    /** Publish the full matrix decision and end the parent in one transaction.
     * A restart sees either both or neither, never orphaned live children
     * behind a permanently claimed parent that already made its decision. */
    async function completeParent(owner: DispatchOwnership, children: readonly Child[]): Promise<boolean> {
        return database.transaction(async trx => {
            const parent = await ownedJob(trx, owner).where({ kind: 'parent' })
                .update({ state: 'completed', claim_token: null });
            if (!parent) return false;
            await writeChildren(trx, owner, children);
            return true;
        });
    }

    /** At the entry to actual execution, not while dispatching a matrix. */
    async function recordExecutionStart(owner: DispatchOwnership): Promise<boolean> {
        const child = ownedJob(database, owner).where({ kind: 'execution' }).select('dispatch_id');
        return Boolean(await database<Attempt>(ATTEMPTS).whereIn('id', child)
            .update({ started_at: database.raw('coalesce(started_at, ?)', [now()]) }));
    }

    async function finish(owner: DispatchOwnership, state: Outcome, reason: string | null = null): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).update({ state, reason, claim_token: null }));
    }

    /** Call only when the processor exited or proved it never launched. A
     * timeout or missing BullMQ job does not constitute that proof. */
    async function allowRetry(owner: DispatchOwnership): Promise<boolean> {
        return Boolean(await ownedJob(database, owner).update({ state: 'pending', claim_token: null }));
    }

    /** Failed projections roll back the settlement marker and keep the slot
     * busy. Repeating settlement after restart replays only the transaction. */
    async function settle(identity: DispatchIdentity, project: DispatchProjection): Promise<boolean> {
        return database.transaction(async trx => {
            if (!await trx<DispatchIdentity>(SLOTS).where(identity).update({ generation: identity.generation })) return false;
            const jobs = await trx<Job>(JOBS).where({ dispatch_id: identity.dispatch_id });
            if (!jobs.some(job => job.kind === 'parent') || jobs.some(job => ['pending', 'running'].includes(job.state))) return false;
            const attempt = await trx<Attempt>(ATTEMPTS).where({ id: identity.dispatch_id, settled_at: null }).first();
            if (!attempt) return false;
            await project(trx, identity, { intent: JSON.parse(attempt.intent), startedAt: attempt.started_at, jobs });
            await trx<Attempt>(ATTEMPTS).where({ id: attempt.id }).update({ settled_at: now() });
            await trx(SLOTS).where(identity).update({ dispatch_id: null });
            return true;
        });
    }

    async function unsettled(): Promise<DispatchIdentity[]> {
        return database<DispatchIdentity>(SLOTS).whereNotNull('dispatch_id').select('issue', 'generation', 'dispatch_id');
    }

    async function publishPending(
        deliver: (item: { identity: DispatchIdentity; jobId: string; kind: Job['kind']; payload: unknown; previouslyPublished: boolean }) => Promise<void>,
        { includePublished = false } = {},
    ): Promise<void> {
        const query = database<Job>(JOBS).where({ state: 'pending' })
            .whereIn('dispatch_id', database(SLOTS).whereNotNull('dispatch_id').select('dispatch_id'));
        if (!includePublished) void query.whereNull('published_at');
        const pending = await query;
        const errors: unknown[] = [];
        for (const job of pending) {
            const owner = await database<DispatchIdentity>(SLOTS).where({ dispatch_id: job.dispatch_id }).first();
            if (!owner) continue;
            const candidate = exactJob(database, owner, job.id).where({ state: 'pending' });
            if (!includePublished) void candidate.whereNull('published_at');
            const current = await candidate.first('published_at');
            if (!current) continue;
            try {
                await deliver({ identity: owner, jobId: job.id, kind: job.kind, payload: JSON.parse(job.payload), previouslyPublished: current.published_at !== null });
                // A late ACK cannot change execution state or a successor.
                await exactJob(database, owner, job.id).whereNull('published_at').update({ published_at: now() });
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) throw new AggregateError(errors, 'Could not publish one or more issue dispatch jobs');
    }

    return { readGeneration, reserve, admit, claimDelivery, registerChildren, completeParent, recordExecutionStart, finish, allowRetry, settle, unsettled, publishPending };
}

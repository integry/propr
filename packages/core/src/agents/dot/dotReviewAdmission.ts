import type { Knex } from 'knex';

const TABLE = 'dot_agent_work';

export interface DotReviewAdmissionOwner {
    /** Internal, hashed review request identity; never provided by the Dot worker. */
    key: string;
    assertCurrent(): Promise<void>;
}

interface ReviewAdmissionRow {
    id: string;
    repository: string;
    pr_number: number | null;
    enqueued_at: number;
    work_expires_at: number;
    work_digest: string;
    review_result_timeout_ms: number;
}

/** Fence the previous delivery and preserve both phases of the logical review's original budget. */
export async function admitDotReview<T extends ReviewAdmissionRow>(
    db: Knex, row: T, owner: DotReviewAdmissionOwner, now: () => number,
): Promise<void> {
    await db.transaction(async trx => {
        // Acquire SQLite's writer lock before checking upstream ownership, even
        // on connections without the production BEGIN IMMEDIATE retry wrapper.
        await trx(TABLE).whereRaw('0').update({ state: 'cancelled' });
        const existing = await trx(TABLE).where({ id: row.id }).first('work_digest');
        if (existing) {
            if (existing.work_digest !== row.work_digest) throw new Error('Dot work id is already in use');
            return;
        }
        await owner.assertCurrent();
        const scope = { repository: row.repository, pr_number: row.pr_number, review_request_key: owner.key };
        const predecessor = await trx(TABLE).where(scope).orderByRaw('rowid DESC')
            .first('enqueued_at', 'work_expires_at', 'review_result_timeout_ms', 'attempts');
        if (predecessor) {
            // Never reuse a prior result or leave its token active. In particular
            // a re-pinned review must still review new inputs on its exact head.
            await trx(TABLE).where(scope).whereIn('state', ['awaiting', 'leased']).update({
                state: 'cancelled', settled_at: now(), lease_holder: null, lease_hash: null, lease_expires_at: null,
            });
        }
        await trx(TABLE).insert({ ...row, ...scope, ...(predecessor && {
            enqueued_at: predecessor.enqueued_at,
            work_expires_at: predecessor.work_expires_at,
            review_result_timeout_ms: Math.min(row.review_result_timeout_ms, predecessor.review_result_timeout_ms),
            attempts: predecessor.attempts,
        }) });
    });
}

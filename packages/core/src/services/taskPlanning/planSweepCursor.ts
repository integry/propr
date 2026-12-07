/**
 * A rotating window over the plans a bounded recovery sweep may try.
 *
 * A sweep that takes the first `limit` eligible plans in a fixed order tries the same plans every
 * time while they stay eligible: plans it cannot finish here (a deferred start, a refusal whose
 * record keeps failing, a claim another process still holds) would hide every plan after them.
 * Each sweep here continues after the last plan the previous one selected, wrapping around to the
 * first, so every eligible plan is selected within `ceil(eligible / limit)` sweeps. Plans that are
 * not finished stay eligible and are tried again on a later turn.
 *
 * The position is kept per process (and per database): sweeps in other processes rotate on their own.
 */
import type { Knex } from 'knex';

const positions = new WeakMap<Knex, Map<string, string>>();

/**
 * Selects up to `limit` draft ids from `eligible` (a `task_drafts` query, unordered and unlimited),
 * in `draft_id` order starting after the position `sweep` reached last time, wrapping around.
 */
export async function selectSweepWindow(database: Knex, sweep: string, limit: number,
    eligible: () => Knex.QueryBuilder): Promise<string[]> {
    let byDatabase = positions.get(database);
    if (!byDatabase) positions.set(database, byDatabase = new Map());
    const after = byDatabase.get(sweep);
    const page = async (query: Knex.QueryBuilder, size: number): Promise<string[]> =>
        (await query.orderBy('task_drafts.draft_id').limit(size).select('task_drafts.draft_id') as Array<{ draft_id: string }>)
            .map(row => row.draft_id);
    const ids = after === undefined ? await page(eligible(), limit) : await page(eligible().where('task_drafts.draft_id', '>', after), limit);
    if (after !== undefined && ids.length < limit) {
        // Wrap around to the plans at or before the position.
        ids.push(...await page(eligible().where('task_drafts.draft_id', '<=', after), limit - ids.length));
    }
    if (ids.length) byDatabase.set(sweep, ids[ids.length - 1]!);
    else byDatabase.delete(sweep);
    return ids;
}

import { createHash } from 'node:crypto';
import type { RunnerReapedRun } from '@propr/shared';
import type { Knex } from 'knex';

const RECEIPTS = 'runner_reap_receipts';
const INBOX_LIMIT = 2048;
const INBOX_TTL_MS = 24 * 60 * 60_000;

/** Opaque lookup, not an identifier to display or any authority to act on a runner. */
export function runnerReapKey(runnerId: string, runId: string): string {
    return createHash('sha256').update(JSON.stringify([runnerId, runId])).digest('hex');
}

function applyReap(db: Knex, key: string, at: string): Promise<number> {
    const historyId = db(RECEIPTS).where({ reap_key: key }).select('history_id');
    return db('task_history').where('history_id', historyId).update({
        metadata: db.raw(`case when json_type(metadata, '$.remoteRunner.reapedAt') is null
            then json_set(metadata, '$.remoteRunner.reapedAt', ?) else metadata end`, [at]),
    });
}

/** Bind the original slot, then atomically consume an early report from this or another worker. */
export async function bindRunnerReapHistory(
    db: Knex, key: string, historyId: number, taskId: string,
): Promise<void> {
    await db.transaction(async trx => {
        // Bind the specific row inserted earlier, even if the task finished or retried.
        // Do not add a correlation column to raw task history, which MCP also returns.
        await trx.raw(`insert into runner_reap_receipts (reap_key, history_id)
            select ?, history_id from task_history where history_id = ? and task_id = ?
            on conflict(reap_key) do update set history_id = excluded.history_id
            where runner_reap_receipts.history_id is null`, [key, historyId, taskId]);
        const early = await trx(RECEIPTS).where({ reap_key: key, history_id: historyId }).whereNotNull('observed_at')
            .first('reaped_at', 'observed_at') as { reaped_at: string; observed_at: number } | undefined;
        if (!early) return;
        if (early.observed_at >= Date.now() - INBOX_TTL_MS) await applyReap(trx, key, early.reaped_at);
        await trx(RECEIPTS).where({ reap_key: key, history_id: historyId }).update({ reaped_at: null, observed_at: null });
    });
}

/** Enrich the original slot row, never a later retry's history or task lifecycle state. */
export async function recordRunnerReap(runnerId: string, report: RunnerReapedRun): Promise<void> {
    if (report.reason !== 'lease-expired' || typeof report.runId !== 'string'
        || !/^propr-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(report.runId)
        || !Number.isSafeInteger(report.leaseExpiredAt) || report.leaseExpiredAt < 0
        || !Number.isSafeInteger(report.reapedAt) || report.reapedAt < report.leaseExpiredAt
        || report.reapedAt > 8_640_000_000_000_000) return;
    const { db } = await import('../../../db/connection.js');
    const key = runnerReapKey(runnerId, report.runId);
    const at = new Date(report.reapedAt).toISOString();
    await db.transaction(async trx => {
        // Both transactions start with writes, avoiding a SQLite read-to-write lock upgrade.
        if (await applyReap(trx, key, at)) return; // A replay never replaces the first receipt.
        const now = Date.now();
        await trx(RECEIPTS).whereNull('history_id').where('observed_at', '<', now - INBOX_TTL_MS).delete();
        await trx(RECEIPTS).insert({ reap_key: key, reaped_at: at, observed_at: now }).onConflict('reap_key').ignore();
        // Pre-upgrade and non-task reaps can be unmatched. Store no raw handle; bound the staging space.
        const oldest = trx(RECEIPTS).whereNull('history_id').select('reap_key').orderBy('observed_at', 'desc').orderBy('reap_key').offset(INBOX_LIMIT);
        await trx(RECEIPTS).whereIn('reap_key', oldest).delete();
    });
}

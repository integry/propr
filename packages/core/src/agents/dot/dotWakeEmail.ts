import type { Knex } from 'knex';
import { getDotRoutingSettings, saveDotRepoRoute, type DotRoutingSettings } from './dotRepoRoutingSettings.js';
import { isSqliteContentionError } from '../../db/sqliteRetry.js';
import { dotWakeRelayFrom, normalizeDotWakeRecipient, sendDotWakeEmail } from './dotWakeTransport.js';

import { allowedMailWorkers, selectWakeBatch } from './dotWakeBatch.js';
import { recordWakeAttempt, readWorkerRoutes, ROUTES, wakeDirectory, writeWorkerRoute, type WakeDirectory } from './dotWakeRoutes.js';

const SETTINGS = 'dot_wake_settings';
const PENDING = 'dot_wake_pending';
const SINGLETON = { id: 1 };
const COOLDOWN_MS = 5 * 60_000;
const CHECK_MS = 10_000;

type SettingsRow = { id: number; enabled: number; recipient: string; next_attempt_at: number; revision: number };
export interface DotWakeSettings extends DotRoutingSettings { enabled: boolean; recipient: string; sender: string | null; relayConfigured: boolean }

/** Private administrator surface. The SMTP user and password never leave the transport. */
export async function getDotWakeSettings(db: Knex, env = process.env, directory = wakeDirectory): Promise<DotWakeSettings> {
    if (!db.isTransaction) return db.transaction(tx => getDotWakeSettings(tx, env, directory));
    const row = await db<SettingsRow>(SETTINGS).where(SINGLETON).first('enabled', 'recipient');
    const sender = dotWakeRelayFrom(env);
    return { enabled: Boolean(row?.enabled), recipient: row?.recipient ?? '', sender, relayConfigured: sender !== null, ...await getDotRoutingSettings(db, directory) };
}

export async function saveDotWakeSettings(db: Knex, input: unknown, env = process.env, directory = wakeDirectory): Promise<void> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected wake preferences.');
    const value = input as Record<string, unknown>, scoped = 'connectionId' in value;
    if ('repository' in value) return saveDotRepoRoute(db, value, directory);
    const allowed = scoped ? ['enabled', 'recipient', 'connectionId', 'generation', 'label'] : ['enabled', 'recipient'];
    if (Object.keys(value).some(k => !allowed.includes(k)) || typeof value.enabled !== 'boolean'
        || typeof value.recipient !== 'string') throw new TypeError('Expected enabled and recipient.');
    const { enabled } = value;
    const recipient = value.recipient === '' ? '' : normalizeDotWakeRecipient(value.recipient);
    if (recipient === null || (enabled && !recipient)) throw new TypeError('Enter one valid Dotmail address.');
    if (enabled && !dotWakeRelayFrom(env)) throw new TypeError('Configure the authenticated SMTP relay on the API before enabling email wake.');
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    await db.transaction(async tx => {
        // Serialize both modes so two administrators cannot simultaneously enable legacy and scoped mail.
        await tx(SETTINGS).where(SINGLETON).update({ revision: tx.raw('revision') });
        if (scoped) {
            const { connectionId, generation, label } = value;
            if (typeof connectionId !== 'string' || !uuid.test(connectionId) || typeof generation !== 'string' || !uuid.test(generation)
                || typeof label !== 'string' || label.length > 80 || /\p{Cc}/u.test(label)) throw new TypeError('Invalid connection or display name.');
            if (enabled && await tx(SETTINGS).where({ ...SINGLETON, enabled: 1 }).first('id'))
                throw new TypeError('Disable single-address wake before enabling a connected worker.');
            return writeWorkerRoute(tx, { connectionId, generation, label: label.trim(), enabled, recipient }, directory);
        }
        if (enabled && await tx(ROUTES).where({ enabled: 1 }).first('connection_id')) {
            if ((await readWorkerRoutes(tx, directory)).some(w => w.enabled))
                throw new TypeError('Disable connected worker wakes before enabling single-address wake.');
            // Stale preferences must not silently reactivate if this administrator later turns legacy mail off.
            await tx(ROUTES).where({ enabled: 1 }).update({ enabled: 0 });
        }
        const updated = await tx<SettingsRow>(SETTINGS).where(SINGLETON)
            .where(q => q.whereNot('enabled', Number(enabled)).orWhereNot('recipient', recipient)).update({ enabled: Number(enabled), recipient,
                revision: tx.raw('revision + 1') });
        // Never forward a previous recipient's queued notices. Preserve the instance rate limit on edit.
        if (updated) await tx(PENDING).del();
    });
}

type DispatchOptions = { directory?: WakeDirectory; now?: () => number; relayFrom?: () => string | null; send?: (recipient: string) => Promise<void> };
export async function dispatchDotWake(db: Knex, options: DispatchOptions = {}): Promise<'idle' | 'sent' | 'failed'> {
    if (!(options.relayFrom ?? dotWakeRelayFrom)()) return 'idle';
    const clock = options.now ?? Date.now, now = clock();
    const directory = options.directory ?? wakeDirectory;
    // Read-only when idle. Candidates contain no payload and this service never claims work.
    if (!await db(PENDING).select('work_id').first()) return 'idle';
    const ready = (conn: Knex) => conn<SettingsRow>(SETTINGS).where(SINGLETON).where('next_attempt_at', '<=', now);
    if (!await ready(db).first('id')) return 'idle';
    const reserved = await db.transaction(async tx => {
        // Acquire the writer lock and recheck in one statement. Multiple API replicas coalesce.
        const [row] = await ready(tx).whereExists(tx(PENDING).select('work_id')).update({
            next_attempt_at: now + COOLDOWN_MS,
        }).returning(['enabled', 'recipient', 'revision']);
        if (!row) return null;
        const batch = await selectWakeBatch(tx, directory, !!row.enabled, now);
        if (batch === 'deferred') {
            // No SMTP reservation yet: retain the wake for the next dispatch tick.
            await tx(SETTINGS).where(SINGLETON).update({ next_attempt_at: 0 });
            return null;
        }
        if (!batch) {
            await tx(PENDING).del();
            await tx(SETTINGS).where(SINGLETON).update({ next_attempt_at: 0 });
            return null;
        }
        const { worker, work } = batch;
        // Coalescing by mailbox is independent of worker identity and shared across API replicas.
        // Include legacy sends so opting into scoped mode cannot give that same mailbox priority.
        await recordWakeAttempt(tx, worker?.recipient ?? row.recipient, now);
        return { recipient: worker?.recipient ?? row.recipient, revision: row.revision, worker, work };
    }).catch((error: unknown) => {
        // Another writer may own SQLite. No reservation committed; the next tick can retry.
        if (isSqliteContentionError(error)) return null;
        throw error;
    });
    if (!reserved || !normalizeDotWakeRecipient(reserved.recipient)) return 'idle';
    // Cancel a prepared handoff if settings changed. Mail already accepted by SMTP cannot be recalled.
    const current = await db.transaction(async tx => {
        if (!await tx(SETTINGS).where({ ...SINGLETON, enabled: reserved.worker ? 0 : 1, revision: reserved.revision }).first('id')) return false;
        if (!reserved.worker) return !await tx('dot_repo_worker_routes').where({ repository: reserved.work.repository }).first('repository');
        const { connectionId, generation, recipient } = reserved.worker;
        if (!(await directory.repositories(tx)).includes(reserved.work.repository)) return false;
        if (!await tx('dot_agent_work').where({ id: reserved.work.id }).whereIn('state', ['pending', 'awaiting'])
            .where('work_expires_at', '>', clock()).first('id')) return false;
        return (await allowedMailWorkers(tx, reserved.work.repository, await readWorkerRoutes(tx, directory))).some(w => w.enabled && w.connectionId === connectionId
            && w.generation === generation && w.recipient === recipient);
    });
    if (!current) return 'idle';
    try {
        await (options.send ?? sendDotWakeEmail)(reserved.recipient);
        return 'sent';
    } catch {
        // Ambiguous SMTP outcomes must not cause duplicates. Polling remains the delivery fallback.
        return 'failed';
    }
}

/** API process owns relay credentials; no email work is awaited by the agent or its transaction. */
export function startDotWakeDispatcher(db: Knex, demoMode: boolean): { close: () => Promise<void> } {
    if (demoMode || !dotWakeRelayFrom()) return { close: async () => {} };
    let active: Promise<void> | undefined;
    let lastFailure = 0;
    const warn = () => {
        if (Date.now() - lastFailure < COOLDOWN_MS) return;
        lastFailure = Date.now();
        console.warn('[dot] Queue wake email unavailable; normal polling is unchanged.');
    };
    const timer = setInterval(() => {
        if (!active) active = dispatchDotWake(db).then(result => { if (result === 'failed') warn(); }, warn)
            .finally(() => { active = undefined; });
    }, CHECK_MS);
    timer.unref();
    return { close: async () => { clearInterval(timer); await active; } };
}

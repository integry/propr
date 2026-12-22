import type { Knex } from 'knex';
import { isSqliteContentionError } from '../../db/sqliteRetry.js';
import { dotWakeRelayFrom, normalizeDotWakeRecipient, sendDotWakeEmail } from './dotWakeTransport.js';

const SETTINGS = 'dot_wake_settings';
const PENDING = 'dot_wake_pending';
const SINGLETON = { id: 1 };
const COOLDOWN_MS = 5 * 60_000;
const CHECK_MS = 10_000;

type SettingsRow = { id: number; enabled: number; recipient: string; next_attempt_at: number; revision: number };
export interface DotWakeSettings { enabled: boolean; recipient: string; sender: string | null; relayConfigured: boolean }

/** Private administrator surface. The SMTP user and password never leave the transport. */
export async function getDotWakeSettings(db: Knex, env = process.env): Promise<DotWakeSettings> {
    const row = await db<SettingsRow>(SETTINGS).where(SINGLETON).first('enabled', 'recipient');
    const sender = dotWakeRelayFrom(env);
    return { enabled: Boolean(row?.enabled), recipient: row?.recipient ?? '', sender, relayConfigured: sender !== null };
}

export async function saveDotWakeSettings(db: Knex, input: unknown, env = process.env): Promise<void> {
    const value = input as Partial<{ enabled: unknown; recipient: unknown }> | null;
    if (!value || typeof value !== 'object' || Object.keys(value).some(k => k !== 'enabled' && k !== 'recipient')
        || typeof value.enabled !== 'boolean' || typeof value.recipient !== 'string') throw new TypeError('Expected enabled and recipient.');
    const { enabled } = value;
    const recipient = value.recipient === '' ? '' : normalizeDotWakeRecipient(value.recipient);
    if (recipient === null || (enabled && !recipient)) throw new TypeError('Enter one valid Dotmail address.');
    if (enabled && !dotWakeRelayFrom(env)) throw new TypeError('Configure the authenticated SMTP relay on the API before enabling email wake.');
    await db.transaction(async tx => {
        const updated = await tx<SettingsRow>(SETTINGS).where(SINGLETON)
            .where(q => q.whereNot('enabled', Number(enabled)).orWhereNot('recipient', recipient)).update({ enabled: Number(enabled), recipient,
                revision: tx.raw('revision + 1') });
        // Never forward a previous recipient's queued notices. Preserve the instance rate limit on edit.
        if (updated) await tx(PENDING).del();
    });
}

type DispatchOptions = { now?: () => number; relayFrom?: () => string | null; send?: (recipient: string) => Promise<void> };
export async function dispatchDotWake(db: Knex, options: DispatchOptions = {}): Promise<'idle' | 'sent' | 'failed'> {
    if (!(options.relayFrom ?? dotWakeRelayFrom)()) return 'idle';
    const now = (options.now ?? Date.now)();
    // Read-only when idle. Candidates contain no payload and this service never claims work.
    if (!await db(PENDING).select('work_id').first()) return 'idle';
    const ready = (conn: Knex) => conn<SettingsRow>(SETTINGS).where({ ...SINGLETON, enabled: 1 }).where('next_attempt_at', '<=', now);
    if (!await ready(db).first('id')) return 'idle';
    const reserved = await db.transaction(async tx => {
        // Acquire the writer lock and recheck in one statement. Multiple API replicas coalesce.
        const [row] = await ready(tx).whereExists(tx(PENDING).select('work_id')).update({
            next_attempt_at: now + COOLDOWN_MS,
        }).returning(['recipient', 'revision']);
        if (!row) return null;
        const live = await tx(PENDING).join('dot_agent_work as work', 'work.id', `${PENDING}.work_id`)
            .whereIn('work.state', ['pending', 'awaiting']).where('work.work_expires_at', '>', now).first('work.id');
        await tx(PENDING).del();
        if (!live) await tx(SETTINGS).where(SINGLETON).update({ next_attempt_at: 0 });
        return live ? row : null;
    }).catch((error: unknown) => {
        // Another writer may own SQLite. No reservation committed; the next tick can retry.
        if (isSqliteContentionError(error)) return null;
        throw error;
    });
    if (!reserved || !normalizeDotWakeRecipient(reserved.recipient)) return 'idle';
    // Cancel a prepared handoff if settings changed. Mail already accepted by SMTP cannot be recalled.
    if (!await db<SettingsRow>(SETTINGS).where({ ...SINGLETON, enabled: 1, revision: reserved.revision }).first('id')) return 'idle';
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

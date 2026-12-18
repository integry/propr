import logger from '../utils/logger.js';
import { ADMISSION_SCRIPT as SCRIPT } from './agentRunAdmissionScript.js';
import { agentAdmissionKeys, agentAdmissionRunnersKey, createAdmissionClient, resolveAgentRunAdmission, type AdmissionConfig, type AdmissionRedis } from './agentRunAdmission.js';
import { agentAdmissionDetailsKey } from './agentRunAdmissionLedger.js';

export interface RunnerFenceOptions {
    /** The id identifies the enrolled machine, not a runner definition. */
    enrolled?: boolean;
    /** Infrastructure injection for real Redis tests; never sourced from request data. */
    client?: Pick<AdmissionRedis, 'eval'>;
    config?: AdmissionConfig | null;
    /**
     * Fence only the holders admitted at or before this time (Redis TIME, ms):
     * a disconnect fence must not reach work admitted once the runner
     * reconnected. Holders recorded without an admission time count as
     * admitted before it. Unset: every holder on the runner (revocation).
     */
    admittedUntil?: number;
}

/**
 * Fence every admission holder executing on `runnerId` (and the nested
 * executions charged under them). Their owners' next renew fails, so they stop
 * their work, and recovery removes and releases them: capacity is never reused
 * before removal is confirmed. Returns the number of holders fenced; 0 when
 * agent-run admission is not configured on this instance.
 */
export async function fenceAgentRunnerHolders(runnerId: string, options: RunnerFenceOptions = {}): Promise<number> {
    if (!runnerId.trim()) throw new Error('A runner id is required to fence its admission holders');
    if (options.admittedUntil !== undefined && !Number.isFinite(options.admittedUntil)) throw new Error('The admission cutoff of a runner fence must be a time');
    const config = options.config === undefined ? resolveAgentRunAdmission() : options.config;
    if (!config) return 0;
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    try {
        const fenced = await client.eval(SCRIPT, 4, holders, configKey, parents, agentAdmissionRunnersKey(config.instance),
            options.enrolled ? 'fence-enrolment' : 'fence-runner', '', '0', runnerId,
            options.admittedUntil === undefined ? '' : String(Math.floor(options.admittedUntil)), '', '', '', '', '', '', '');
        const count = Number(fenced) || 0;
        logger.info({ instance: config.instance, runnerId, fenced: count }, options.admittedUntil === undefined
            ? 'Fenced revoked runner holders; unconfirmed executions still count against capacity' : 'Fenced the admission holders of a runner disconnected past its lease window');
        return count;
    } finally { ownedClient?.disconnect(); }
}

export interface RevokedRunnerReleaseOptions {
    /** Infrastructure injection for real Redis tests; never sourced from request data. */
    client?: Pick<AdmissionRedis, 'eval' | 'hgetall'> & { hdel(key: string, ...fields: string[]): Promise<number> };
    config?: AdmissionConfig | null;
    /** Wakes waiters of an alias whose slot came back; defaults to the capacity waiters. */
    wake?: (alias: string) => Promise<unknown>;
}

interface HolderRecord { state?: string; runner?: string; parent?: string; alias?: string; revokedIdentity?: string }

/** The `recovering` holders pinned to the enrolled machine `runnerId`: what {@link releaseRevokedRunnerHolders} would release. */
async function revokedRunnerHolders(client: Pick<AdmissionRedis, 'hgetall'>, holders: string, runnersKey: string, runnerId: string) {
    const machine = `remote:${runnerId}`;
    const [records, identities] = await Promise.all([client.hgetall(holders), client.hgetall(runnersKey)]);
    const pinned = (record: HolderRecord) => record.revokedIdentity === machine
        || (record.runner !== undefined && (identities[record.runner] ?? `remote:${record.runner}`) === machine);
    return Object.entries(records).flatMap(([token, value]) => {
        let record: HolderRecord;
        try { record = JSON.parse(value) as HolderRecord; } catch { return []; }
        return record.state === 'recovering' && pinned(record) ? [{ token, record }] : [];
    });
}

/**
 * How many fenced holders the revoked enrolled machine `runnerId` still charges:
 * the slots `releaseRevokedRunnerHolders` would release. Deleting the runner while
 * any remain would strand them, since the release looks the runner up.
 */
export async function countRevokedRunnerHolders(runnerId: string, options: Omit<RevokedRunnerReleaseOptions, 'wake'> = {}): Promise<number> {
    const config = options.config === undefined ? resolveAgentRunAdmission() : options.config;
    if (!config) return 0;
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    try {
        const [holders] = agentAdmissionKeys(config.instance);
        return (await revokedRunnerHolders(client, holders, agentAdmissionRunnersKey(config.instance), runnerId)).length;
    } finally { ownedClient?.disconnect(); }
}

/**
 * Release the admission holders still charged to the revoked enrolled machine
 * `runnerId`, on the operator's confirmation that nothing of those runs is left on
 * it. Revocation fences them and refuses the machine's reconnects, so no runner can
 * ever confirm their removal and they would count against capacity for good. This
 * is the operator's confirmation in its place: only `recovering` holders pinned to
 * that machine are released, nested executions before their parents, through the
 * same `release` the runner's own confirmation uses. The caller checks the runner
 * is revoked. Returns the number of holders released.
 */
export async function releaseRevokedRunnerHolders(runnerId: string, options: RevokedRunnerReleaseOptions = {}): Promise<number> {
    if (!runnerId.trim()) throw new Error('A runner id is required to release its admission holders');
    const config = options.config === undefined ? resolveAgentRunAdmission() : options.config;
    if (!config) return 0;
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    const runnersKey = agentAdmissionRunnersKey(config.instance);
    try {
        const held = await revokedRunnerHolders(client, holders, runnersKey, runnerId);
        // Nested executions first: the script refuses a parent while a child remains.
        held.sort((a, b) => Number(Boolean(b.record.parent)) - Number(Boolean(a.record.parent)));
        let released = 0;
        const aliases = new Set<string>();
        for (const { token, record } of held) {
            const reply = await client.eval(SCRIPT, 4, holders, configKey, parents, runnersKey,
                'release', token, '0', 'removed', '', '', '', '', '', '', '', '');
            if (!reply) continue;
            released += 1;
            if (record.alias) aliases.add(record.alias);
            await client.hdel(agentAdmissionDetailsKey(config.instance), token).catch(() => 0);
        }
        const wake = options.wake ?? (async (alias: string) => (await import('./agentCapacity.js')).wakeAgentCapacityWaiters(alias, { config }));
        for (const alias of aliases) await wake(alias).catch(error => logger.debug({ alias, error: String(error) }, 'Could not wake agent capacity waiters'));
        logger.info({ instance: config.instance, runnerId, held: held.length, released }, 'Released the admission holders of a revoked runner on operator confirmation');
        return released;
    } finally { ownedClient?.disconnect(); }
}

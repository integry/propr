import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { db } from '../../db/connection.js';
import { isGithubUserWhitelisted } from '../../utils/userWhitelist.js';
import { DOT_WORKER_SCOPE, dotOAuthRegistrationKind, dotWorkerResource, McpStore, readDotWorkerRuntimePolicy, sameMcpIdentity, type McpConfig } from '../../services/mcp/index.js';

interface Registration { ownerId: string; refreshId: string; generation: string }
interface Grant {
    id: string; ownerId: string; clientId: string; resource: string; instanceId: string;
    scopes: string[]; revoked: boolean; expiresAt: number;
}
interface Refresh { grantId: string; clientId: string; scopes: string[]; used: boolean; expiresAt: number }
interface RegistrationRow { id: string; owner: string; username: string | null; role: string | null; marker: string; grant: string | null }

function isDotWorkerAdmin(id: string, role: string | null, username: string | null): boolean {
    // Only saved administrators have instance.manage_agents; bootstrap-only access cannot delegate unattended work.
    return /^[1-9][0-9]*$/.test(id) && role === 'admin' && isGithubUserWhitelisted(username);
}

export async function canAuthorizeDotWorker(ownerId: string, database: Knex = db): Promise<boolean> {
    if (!/^[1-9][0-9]*$/.test(ownerId)) return false;
    const member = await database('instance_members').where({ github_user_id: ownerId })
        .first<{ role: string; github_username: string }>('role', 'github_username');
    return !!member && isDotWorkerAdmin(ownerId, member.role, member.github_username);
}

function registrations(database: Knex, kind: string, now: number) {
    return database('mcp_records as registration')
        .leftJoin('instance_members as owner', 'owner.github_user_id', 'registration.owner_id')
        .leftJoin('mcp_records as grant', function () { this.on('grant.id', 'registration.id').andOnVal('grant.kind', 'grant'); })
        .where('registration.kind', kind)
        .where('registration.expires_at', '>', now)
        .select<RegistrationRow[]>('registration.id', 'registration.owner_id as owner', 'owner.github_username as username',
            'owner.role as role', 'registration.value as marker', 'grant.value as grant');
}

function renewsGrant(token: Refresh | undefined, grant: Grant, now: number): boolean {
    return !!token && token.used === false && token.grantId === grant.id && token.clientId === grant.clientId
        && token.expiresAt > now && token.scopes.length === 1 && token.scopes[0] === DOT_WORKER_SCOPE;
}

async function usable(
    row: RegistrationRow, store: McpStore, config: McpConfig, now: number,
): Promise<string | undefined> {
    if (!row.grant || !isDotWorkerAdmin(row.owner, row.role, row.username)) return;
    try {
        const marker = store.unseal<Registration>(row.marker);
        const grant = store.unseal<Grant>(row.grant);
        if (marker.ownerId !== row.owner || !/^[a-f0-9]{64}$/.test(marker.refreshId) ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(marker.generation) ||
            grant.id !== row.id || grant.ownerId !== row.owner || grant.revoked !== false || !(grant.expiresAt > now) ||
            grant.instanceId !== config.instanceId || grant.resource !== dotWorkerResource(config.origin) ||
            grant.scopes.length !== 1 || grant.scopes[0] !== DOT_WORKER_SCOPE) return;
        // Expired access can transparently refresh: prove a live, unspent
        // refresh token for this exact grant, without storing its raw value.
        const token = await store.get<Refresh>('refresh', marker.refreshId);
        return renewsGrant(token, grant, now) ? marker.generation : undefined;
    } catch { return; }
}

interface ScanOptions { ignoreId?: string; prune?: boolean }

export interface ActiveDotOAuthRegistration { id: string; generation: string }

/** Only the current indexed namespace is scanned, in bounded keyset pages. */
async function usableRegistrations(database: Knex, config: McpConfig, options: ScanOptions = {}): Promise<ActiveDotOAuthRegistration[]> {
    const now = Date.now();
    const kind = dotOAuthRegistrationKind(config);
    const store = new McpStore(database, config.encryptionKey);
    const active: ActiveDotOAuthRegistration[] = [];
    let after: string | undefined;
    if (options.prune) {
        await database('mcp_records').where({ kind }).where('expires_at', '<=', now).delete();
    }
    for (;;) {
        const query = registrations(database, kind, now).orderBy('registration.id').limit(MAX_DOT_OAUTH_REGISTRATIONS);
        if (after !== undefined) query.where('registration.id', '>', after);
        if (options.ignoreId !== undefined) query.whereNot('registration.id', options.ignoreId);
        const rows = await query;
        const usableRows = await Promise.all(rows.map(row => usable(row, store, config, now)));
        const stale = [];
        for (const [i, row] of rows.entries()) {
            const generation = usableRows[i];
            if (generation) active.push({ id: row.id, generation }); else stale.push(row.id);
        }
        if (options.prune && stale.length) await database('mcp_records').where({ kind }).whereIn('id', stale).delete();
        if (active.length >= MAX_DOT_OAUTH_REGISTRATIONS || rows.length < MAX_DOT_OAUTH_REGISTRATIONS) {
            return active.slice(0, MAX_DOT_OAUTH_REGISTRATIONS);
        }
        after = rows.at(-1)?.id;
    }
}

/** Run under the caller's short SQLite transaction when used for admission. */
export async function activeDotOAuthRegistrations(database: Knex = db): Promise<ActiveDotOAuthRegistration[]> {
    const config = await readDotWorkerRuntimePolicy(database);
    return config ? usableRegistrations(database, config) : [];
}

export async function activeDotOAuthRegistrationIds(database: Knex = db): Promise<string[]> {
    return (await activeDotOAuthRegistrations(database)).map(registration => registration.id);
}

async function activeGeneration(database: Knex, config: McpConfig, id: string): Promise<string | undefined> {
    const now = Date.now();
    const row = await registrations(database, dotOAuthRegistrationKind(config), now).where('registration.id', id).first();
    return row && usable(row, new McpStore(database, config.encryptionKey), config, now);
}

/** Worker authorization has already verified the exact live policy and grant in this transaction. */
export async function matchesDotOAuthRegistration(
    database: Knex.Transaction, config: McpConfig, grantId: string, generation: string,
): Promise<boolean> {
    return await activeGeneration(database, config, grantId) === generation;
}

/** Under the same write lock as token issuance, cap only live renewable connections other than this rotation. */
export async function reserveDotOAuthRegistration(
    database: Knex.Transaction, expected: McpConfig, grantId: string,
): Promise<{ kind: string; generation: string } | undefined> {
    const config = await readDotWorkerRuntimePolicy(database);
    if (!config || !sameMcpIdentity(config, expected)) return;
    const others = await usableRegistrations(database, config, { ignoreId: grantId, prune: true });
    if (others.length >= MAX_DOT_OAUTH_REGISTRATIONS) return;
    // A routine refresh has a live marker and keeps its admission. If eligibility
    // was lost, an old bearer can never resume after this slot is reacquired.
    const generation = await activeGeneration(database, config, grantId) ?? randomUUID();
    return { kind: dotOAuthRegistrationKind(config), generation };
}

export async function hasActiveDotOAuthRegistration(database: Knex = db, { strict = false }: { strict?: boolean } = {}): Promise<boolean> {
    if (process.env.MCP_ENABLED === 'false') return false;
    try {
        const check = (async (tx: Knex) => (await activeDotOAuthRegistrationIds(tx)).length > 0);
        if (database.isTransaction) return await check(database);
        // All other installations stay on the inexpensive indexed read path.
        if (!await database('mcp_records').whereRaw('?? GLOB ?', ['kind', `${DOT_OAUTH_REGISTRATION_KIND}:*`])
            .where('expires_at', '>', Date.now()).first('id')) return false;
        return await database.transaction(check);
    } catch (error) {
        if (strict) throw error;
        return false;
    }
}

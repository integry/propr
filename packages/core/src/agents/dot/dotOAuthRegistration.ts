import type { Knex } from 'knex';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { db } from '../../db/connection.js';
import { isGithubUserWhitelisted } from '../../utils/userWhitelist.js';
import { DOT_WORKER_SCOPE, dotOAuthRegistrationKind, dotWorkerResource, McpStore, readDotWorkerRuntimePolicy, type McpConfig } from '../../services/mcp/index.js';

interface Registration { ownerId: string; refreshId: string }
interface Grant {
    id: string; ownerId: string; clientId: string; resource: string; instanceId: string;
    scopes: string[]; revoked: boolean; expiresAt: number;
}
interface Refresh { grantId: string; clientId: string; scopes: string[]; used: boolean; expiresAt: number }
interface RegistrationRow { id: string; owner: string; username: string | null; role: string | null; marker: string; grant: string | null }

function registrations(database: Knex, kind: string, now: number) {
    return database('mcp_records as registration')
        .leftJoin('instance_members as owner', 'owner.github_user_id', 'registration.owner_id')
        .leftJoin('mcp_records as grant', function () { this.on('grant.id', 'registration.id').andOnVal('grant.kind', 'grant'); })
        .where('registration.kind', kind)
        .where('registration.expires_at', '>', now);
}

function renewsGrant(token: Refresh | undefined, grant: Grant, now: number): boolean {
    return !!token && token.used === false && token.grantId === grant.id && token.clientId === grant.clientId
        && token.expiresAt > now && token.scopes.length === 1 && token.scopes[0] === DOT_WORKER_SCOPE;
}

async function usable(
    row: RegistrationRow, store: McpStore, config: McpConfig, now: number,
): Promise<boolean> {
    if (!row.grant || row.role !== 'admin' || !/^[1-9][0-9]*$/.test(row.owner) || !isGithubUserWhitelisted(row.username)) return false;
    try {
        const marker = store.unseal<Registration>(row.marker);
        const grant = store.unseal<Grant>(row.grant);
        if (marker.ownerId !== row.owner || !/^[a-f0-9]{64}$/.test(marker.refreshId) ||
            grant.id !== row.id || grant.ownerId !== row.owner || grant.revoked !== false || !(grant.expiresAt > now) ||
            grant.instanceId !== config.instanceId || grant.resource !== dotWorkerResource(config.origin) ||
            grant.scopes.length !== 1 || grant.scopes[0] !== DOT_WORKER_SCOPE) return false;
        // Expired access can transparently refresh: prove a live, unspent
        // refresh token for this exact grant, without storing its raw value.
        const token = await store.get<Refresh>('refresh', marker.refreshId);
        return renewsGrant(token, grant, now);
    } catch { return false; }
}

interface ScanOptions { ignoreId?: string; prune?: boolean }

/** Only the current indexed namespace is scanned, in bounded keyset pages. */
async function usableRegistrations(database: Knex, config: McpConfig, options: ScanOptions = {}): Promise<string[]> {
    const now = Date.now();
    const kind = dotOAuthRegistrationKind(config);
    const store = new McpStore(database, config.encryptionKey);
    const ids: string[] = [];
    let after: string | undefined;
    if (options.prune) {
        await database('mcp_records').where({ kind }).where('expires_at', '<=', now).delete();
    }
    for (;;) {
        const query = registrations(database, kind, now)
            .select<RegistrationRow[]>('registration.id', 'registration.owner_id as owner', 'owner.github_username as username',
                'owner.role as role', 'registration.value as marker', 'grant.value as grant')
            .orderBy('registration.id').limit(MAX_DOT_OAUTH_REGISTRATIONS);
        if (after !== undefined) query.where('registration.id', '>', after);
        if (options.ignoreId !== undefined) query.whereNot('registration.id', options.ignoreId);
        const rows = await query;
        const usableRows = await Promise.all(rows.map(row => usable(row, store, config, now)));
        const stale = [];
        for (const [i, row] of rows.entries()) {
            if (usableRows[i]) ids.push(row.id); else stale.push(row.id);
        }
        if (options.prune && stale.length) await database('mcp_records').where({ kind }).whereIn('id', stale).delete();
        if (ids.length >= MAX_DOT_OAUTH_REGISTRATIONS || rows.length < MAX_DOT_OAUTH_REGISTRATIONS) {
            return ids.slice(0, MAX_DOT_OAUTH_REGISTRATIONS);
        }
        after = rows.at(-1)?.id;
    }
}

/** Run under the caller's short SQLite transaction when used for admission. */
export async function activeDotOAuthRegistrationIds(database: Knex = db): Promise<string[]> {
    const config = await readDotWorkerRuntimePolicy(database);
    return config ? usableRegistrations(database, config) : [];
}

/** Under token issuance's same write lock, cap only live renewable connections other than this rotation. */
export async function reserveDotOAuthRegistrationKind(database: Knex, expected: McpConfig, grantId: string): Promise<string | undefined> {
    const config = await readDotWorkerRuntimePolicy(database);
    if (!config || config.origin !== expected.origin || config.instanceId !== expected.instanceId ||
        !config.encryptionKey.equals(expected.encryptionKey)) return;
    const others = await usableRegistrations(database, config, { ignoreId: grantId, prune: true });
    if (others.length < MAX_DOT_OAUTH_REGISTRATIONS) return dotOAuthRegistrationKind(config);
}

export async function hasActiveDotOAuthRegistration(database: Knex = db): Promise<boolean> {
    if (process.env.MCP_ENABLED === 'false') return false;
    try {
        const check = (async (tx: Knex) => (await activeDotOAuthRegistrationIds(tx)).length > 0);
        if (database.isTransaction) return await check(database);
        // All other installations stay on the inexpensive indexed read path.
        if (!await database('mcp_records').whereRaw('?? GLOB ?', ['kind', `${DOT_OAUTH_REGISTRATION_KIND}:*`])
            .where('expires_at', '>', Date.now()).first('id')) return false;
        return await database.transaction(check);
    } catch { return false; }
}

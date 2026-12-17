import type { Knex } from 'knex';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { db } from '../../db/connection.js';
import { isGithubUserWhitelisted } from '../../utils/userWhitelist.js';
import { DOT_WORKER_SCOPE, dotWorkerResource, McpStore, readDotWorkerRuntimePolicy, type McpConfig } from '../../services/mcp/index.js';

interface Registration { ownerId: string; refreshId: string }
interface Grant {
    id: string; ownerId: string; clientId: string; resource: string; instanceId: string;
    scopes: string[]; revoked: boolean; expiresAt: number;
}
interface Refresh { grantId: string; clientId: string; scopes: string[]; used: boolean; expiresAt: number }
interface RegistrationRow { id: string; owner: string; username: string; marker: string; grant: string }

function registrations(database: Knex, now: number) {
    return database('mcp_records as registration')
        .join('instance_members as owner', 'owner.github_user_id', 'registration.owner_id')
        .join('mcp_records as grant', 'grant.id', 'registration.id')
        .where({ 'registration.kind': DOT_OAUTH_REGISTRATION_KIND, 'owner.role': 'admin', 'grant.kind': 'grant' })
        .where('registration.expires_at', '>', now);
}

/** Capacity bound only. A matching row is not itself proof of a usable worker. */
export async function countDotOAuthRegistrations(database: Knex): Promise<number> {
    return Number((await registrations(database, Date.now()).count<{ count: number }[]>({ count: '*' }))[0]?.count ?? 0);
}

async function usable(
    row: RegistrationRow, store: McpStore, config: McpConfig, now: number,
): Promise<boolean> {
    if (!isGithubUserWhitelisted(row.username)) return false;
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
        return !!token && token.used === false && token.grantId === grant.id && token.clientId === grant.clientId &&
            token.expiresAt > now && token.scopes.length === 1 && token.scopes[0] === DOT_WORKER_SCOPE;
    } catch { return false; }
}

/** Run under the caller's short SQLite transaction when used for admission. */
export async function activeDotOAuthRegistrationIds(database: Knex = db): Promise<string[]> {
    const now = Date.now();
    const rows = await registrations(database, now)
        .select<RegistrationRow[]>('registration.id', 'registration.owner_id as owner',
            'owner.github_username as username', 'registration.value as marker', 'grant.value as grant')
        .orderBy('registration.id').limit(MAX_DOT_OAUTH_REGISTRATIONS);
    if (!rows.length) return [];
    const config = await readDotWorkerRuntimePolicy(database);
    if (!config) return [];
    const store = new McpStore(database, config.encryptionKey);
    const matches = await Promise.all(rows.map(row => usable(row, store, config, now)));
    return rows.filter((_row, i) => matches[i]).map(row => row.id);
}

export async function hasActiveDotOAuthRegistration(database: Knex = db): Promise<boolean> {
    if (process.env.MCP_ENABLED === 'false') return false;
    try {
        const check = (async (tx: Knex) => (await activeDotOAuthRegistrationIds(tx)).length > 0);
        if (database.isTransaction) return await check(database);
        // All other installations stay on the inexpensive indexed read path.
        if (!await database('mcp_records').where({ kind: DOT_OAUTH_REGISTRATION_KIND })
            .where('expires_at', '>', Date.now()).first('id')) return false;
        return await database.transaction(check);
    } catch { return false; }
}

import type { Knex } from 'knex';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { db } from '../../db/connection.js';

export async function activeDotOAuthRegistrationIds(database: Knex = db, now = Date.now()): Promise<string[]> {
    const rows = await database('mcp_records as registration')
        .join('instance_members as owner', 'owner.github_user_id', 'registration.owner_id')
        .where({ 'registration.kind': DOT_OAUTH_REGISTRATION_KIND, 'owner.role': 'admin' })
        .where('registration.expires_at', '>', now)
        .select<Array<{ id: string }>>('registration.id')
        .orderBy('registration.id').limit(MAX_DOT_OAUTH_REGISTRATIONS);
    return rows.map(({ id }) => id);
}

export async function hasActiveDotOAuthRegistration(): Promise<boolean> {
    if (process.env.MCP_ENABLED === 'false') return false;
    return (await activeDotOAuthRegistrationIds().catch(() => [])).length > 0;
}

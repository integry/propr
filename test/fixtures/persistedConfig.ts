import type { Knex } from 'knex';
import { up } from '../../packages/core/src/db/migrations/20251217000000_add_system_configs.js';

export async function setPersistedConfig(db: Knex, key: string, value: unknown): Promise<void> {
    if (!await db.schema.hasTable('system_configs')) await up(db);
    await db('system_configs').insert({ key, value: JSON.stringify(value) }).onConflict('key').merge(['value']);
}

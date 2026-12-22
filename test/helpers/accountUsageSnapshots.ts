import type { Knex } from 'knex';
import { up as createSnapshots } from '../../packages/core/src/db/migrations/20261211020000_account_usage_snapshots.js';
import { up as classifyFailures } from '../../packages/core/src/db/migrations/20261212010000_account_usage_failure_kind.js';

export async function up(db: Knex) {
  await createSnapshots(db);
  await classifyFailures(db);
}

/** Keep the actual SQLite roster in step with tests that inject loadAgents. */
export async function persistedUsageAgents<T>(db: Knex, current: () => T[]) {
  await db('system_configs').insert({ key: 'agents', value: JSON.stringify(current()) }).onConflict('key').ignore();
  let stored: string | undefined;
  return async () => {
    const agents = current(), value = JSON.stringify(agents);
    if (stored !== value) {
      await db('system_configs').where({ key: 'agents' }).update({ value });
      stored = value;
    }
    return agents;
  };
}

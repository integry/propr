import type { Knex } from 'knex';
import { up as createSnapshots } from '../../packages/core/src/db/migrations/20261211020000_account_usage_snapshots.js';
import { up as classifyFailures } from '../../packages/core/src/db/migrations/20261212010000_account_usage_failure_kind.js';

export async function up(db: Knex) {
  await createSnapshots(db);
  await classifyFailures(db);
}

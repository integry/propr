/**
 * Adds the `runner` domain to the event journal: instance-level runner events
 * (connected, disconnected, at its limit for a sustained time, machine
 * provision failed). They are written to the instance stream
 * (`INSTANCE_EVENT_STREAM`, a reserved name no GitHub repository can have), so
 * plugins subscribe to them like any journal event. The domain is a CHECK
 * constraint, which SQLite cannot alter, so the table is rebuilt with its rows,
 * its indexes and its AUTOINCREMENT position: a cursor `seq` is never reused.
 */
const COLUMNS = 'seq, repository, domain, type, entity_id, pr_number, issue_number, plan_id, head_sha, payload, dedupe_key, occurred_at';

async function rebuild(knex, domains, keepRow) {
  if (!await knex.schema.hasTable('repository_events')) return;
  const sequence = await knex('sqlite_sequence').where({ name: 'repository_events' }).first('seq');
  await knex.raw(`CREATE TABLE repository_events_rebuilt (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    repository TEXT NOT NULL,
    domain TEXT NOT NULL CHECK (domain IN (${domains.map(domain => `'${domain}'`).join(', ')})),
    type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    pr_number INTEGER NULL,
    issue_number INTEGER NULL,
    plan_id TEXT NULL,
    head_sha TEXT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT NULL,
    occurred_at TEXT NOT NULL
  )`);
  await knex.raw(`INSERT INTO repository_events_rebuilt (${COLUMNS}) SELECT ${COLUMNS} FROM repository_events WHERE ${keepRow}`);
  await knex.raw('DROP TABLE repository_events');
  await knex.raw('ALTER TABLE repository_events_rebuilt RENAME TO repository_events');
  await knex.raw('CREATE INDEX repository_events_repository_seq ON repository_events (repository, seq)');
  await knex.raw('CREATE INDEX repository_events_entity_seq ON repository_events (repository, domain, entity_id, seq)');
  await knex.raw('CREATE UNIQUE INDEX repository_events_dedupe ON repository_events (repository, dedupe_key)');
  await knex.raw('CREATE INDEX repository_events_occurred_at ON repository_events (occurred_at)');
  await knex.raw('CREATE INDEX repository_events_repository_nocase_seq ON repository_events (repository COLLATE NOCASE, seq)');
  if (sequence) {
    const current = await knex('sqlite_sequence').where({ name: 'repository_events' }).first('seq');
    if (!current) await knex('sqlite_sequence').insert({ name: 'repository_events', seq: sequence.seq });
    else if (Number(current.seq) < Number(sequence.seq)) await knex('sqlite_sequence').where({ name: 'repository_events' }).update({ seq: sequence.seq });
  }
}

export async function up(knex) {
  await rebuild(knex, ['pull_request', 'epic_queue', 'plan_issue', 'plan', 'task', 'runner'], '1 = 1');
}

export async function down(knex) {
  await rebuild(knex, ['pull_request', 'epic_queue', 'plan_issue', 'plan', 'task'], "domain <> 'runner'");
}

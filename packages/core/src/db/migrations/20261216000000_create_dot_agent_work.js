const TABLE = 'dot_agent_work';

export async function up(knex) {
  await knex.schema.createTable(TABLE, table => {
    table.string('id', 255).primary();
    table.string('repository', 255).notNullable();
    table.string('kind', 8).notNullable();
    table.string('base_sha', 64).nullable();
    table.string('task_id', 255).nullable();
    table.bigInteger('issue_number').nullable();
    table.bigInteger('pr_number').nullable();
    table.string('response_format', 4).nullable();
    table.string('work_digest', 64).notNullable();
    table.text('prompt').notNullable();
    table.string('model', 255).notNullable();
    table.bigInteger('work_expires_at').notNullable();
    table.bigInteger('enqueued_at').notNullable();
    table.string('state', 10).notNullable().defaultTo('pending');
    table.string('lease_holder', 255).nullable();
    table.string('lease_hash', 64).nullable();
    table.bigInteger('lease_expires_at').nullable();
    table.integer('attempts').notNullable().defaultTo(0);
    table.text('progress_json').notNullable().defaultTo('[]');
    table.text('result_json').nullable();
    table.string('result_status', 9).nullable();
    table.bigInteger('settled_at').nullable();
    table.bigInteger('payload_purged_at').nullable();
    table.index(['repository', 'state', 'enqueued_at', 'id']);
    table.index(['payload_purged_at', 'settled_at', 'work_expires_at']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable(TABLE);
}

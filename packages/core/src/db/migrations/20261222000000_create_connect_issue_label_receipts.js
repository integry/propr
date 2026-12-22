/** The receipt for a billable Connect ACK commits with its issue dispatch outbox entry. */
export async function up(knex) {
  await knex.schema.createTable('connect_issue_label_receipts', t => {
    t.string('installation_id', 32).notNullable();
    t.string('delivery_id', 128).notNullable();
    t.text('binding').notNullable();
    t.boolean('seat_consumed').notNullable();
    t.string('dispatch_id', 64).notNullable().unique().references('id').inTable('issue_dispatch_attempts');
    t.primary(['installation_id', 'delivery_id']);
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('connect_issue_label_receipts');
}

// One external non-delivery proof is valid only for the exact failed send.
// Retain the receipt even after the outbox changes claims or is delivered.
export async function up(knex) {
  await knex.schema.createTable('issue_dispatch_refusal_receipts', table => {
    table.text('dispatch_id').notNullable().references('dispatch_id').inTable('issue_dispatch_refusal_reports');
    table.text('claim_fingerprint').notNullable();
    table.text('reference').notNullable();
    table.bigInteger('recorded_at').notNullable();
    table.primary(['dispatch_id', 'claim_fingerprint']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_refusal_receipts');
}

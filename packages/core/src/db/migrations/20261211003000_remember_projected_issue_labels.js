export async function up(knex) {
  await knex.schema.createTable('issue_dispatch_label_receipts', table => {
    table.text('issue').notNullable();
    table.text('request_key').notNullable();
    table.text('dispatch_id').notNullable().references('id').inTable('issue_dispatch_attempts');
    table.primary(['issue', 'request_key']);
  });
}

export async function down(knex) {
  await knex.schema.dropTable('issue_dispatch_label_receipts');
}

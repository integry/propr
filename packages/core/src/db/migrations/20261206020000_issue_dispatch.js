export async function up(knex) {
  await knex.schema.createTable('issue_dispatch', t => {
    t.text('issue').primary();
    t.integer('generation').notNullable();
    t.integer('revision').notNullable().defaultTo(0);
    t.text('dispatch_id').notNullable().unique();
    t.text('state').notNullable();
    t.boolean('publication_ready').notNullable().defaultTo(true);
    t.index(['state', 'publication_ready']);
    t.bigInteger('published_at');
    t.bigInteger('started_at');
    t.text('payload').notNullable();
    t.text('children').notNullable().defaultTo('[]');
  });
  await knex.schema.alterTable('plan_issues', t => t.text('dispatch_id').index());
}

export async function down(knex) {
  await knex.schema.alterTable('plan_issues', t => t.dropColumn('dispatch_id'));
  await knex.schema.dropTable('issue_dispatch');
}

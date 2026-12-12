/** A null proof is unknown, never a passing review. Existing scores are not backfilled. */
export async function up(knex) {
  await knex.schema.alterTable('review_scores', t => {
    t.integer('verified_complete_goal').nullable();
    t.text('sub_pr_coverage').nullable();
  });
}
export async function down(knex) {
  await knex.schema.alterTable('review_scores', t => {
    t.dropColumns('verified_complete_goal', 'sub_pr_coverage');
  });
}

/**
 * One-time bootstrap handoffs of provisioned runner machines (see
 * `runners/runnerBootstrapHandoff.ts`). A runner provider whose service can
 * only pass a machine its boot script (cloud-init user data, which the guest
 * keeps on disk and its metadata service keeps serving) gives the machine a
 * one-time bootstrap code instead of the enrolment token; the machine
 * redeems the code at `POST /api/runners/bootstrap` for the token, held in
 * memory only.
 *
 * `code_hash` is the SHA-256 of the code. `sealed` is the enrolment token
 * encrypted with a key derived from the code, so this table alone never
 * yields a token. A row is deleted when it is redeemed (once) and is useless
 * after `expires_at`, the token's own expiry.
 */
export async function up(knex) {
  await knex.schema.createTable('runner_bootstrap_handoffs', (table) => {
    table.text('code_hash').primary();
    table.text('runner_id').notNullable();
    table.text('sealed').notNullable();
    table.bigInteger('expires_at').notNullable();
    table.bigInteger('created_at').notNullable();
    table.index('expires_at');
    table.index('runner_id');
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('runner_bootstrap_handoffs');
}

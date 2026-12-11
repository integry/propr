/**
 * Remote runners and the instance host key they pin at enrolment.
 *
 * A runner is created by an administrator (or by the instance itself for a
 * runner a provider plugin is about to provision) in the `pending` state with a
 * one-time enrolment token. Only the SHA-256 hash of that token is stored. The
 * enrolment exchange stores the runner's public key and moves it to `active`;
 * revocation moves it to `revoked`, after which it can never connect again.
 *
 * `runner_host_keys` holds the instance's Ed25519 host key. The private key is
 * sealed with the private credential root and never leaves the instance.
 */
export async function up(knex) {
  await knex.schema.createTable('runners', (table) => {
    table.text('id').primary();
    table.text('name').notNullable().unique();
    table.text('kind').notNullable().defaultTo('remote');
    table.text('public_key').nullable();
    table.text('public_key_fingerprint').nullable();
    table.text('enrolment_token_hash').nullable();
    table.timestamp('enrolment_token_expires_at').nullable();
    table.text('state').notNullable().defaultTo('pending').checkIn(['pending', 'active', 'revoked']);
    table.timestamp('last_seen_at').nullable();
    table.text('reported_capacity').nullable();
    table.text('labels').notNullable().defaultTo('[]');
    table.text('provider_plugin').nullable();
    table.text('provider_machine_id').nullable();
    table.text('created_by_user_id').nullable();
    table.timestamp('enrolled_at').nullable();
    table.timestamp('revoked_at').nullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());

    table.index('state');
    table.index(['provider_plugin', 'provider_machine_id']);
  });

  await knex.schema.createTable('runner_host_keys', (table) => {
    table.text('id').primary();
    table.text('public_key').notNullable();
    table.text('fingerprint').notNullable();
    table.text('private_key_sealed').notNullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('runner_host_keys');
  await knex.schema.dropTableIfExists('runners');
}

// Positive same-daemon worker/checkout storage mapping evidence, NOT retirement.
// Existing unknown coverage and owner pins remain authoritative.
export async function up(knex) {
    await knex.raw(`CREATE TABLE worktree_local_storage_observations (
        generation TEXT PRIMARY KEY NOT NULL REFERENCES worktree_local_stop_observations(generation) ON DELETE RESTRICT,
        worker_container_id TEXT NOT NULL,
        kernel_mount_identity TEXT NOT NULL,
        checkout_identity TEXT NOT NULL,
        observed_at INTEGER NOT NULL
    ) STRICT`);
}

export async function down(knex) {
    if (await knex('worktree_local_storage_observations').first('generation')) throw new Error('Cannot remove recorded worker storage observations');
    await knex.schema.dropTable('worktree_local_storage_observations');
}

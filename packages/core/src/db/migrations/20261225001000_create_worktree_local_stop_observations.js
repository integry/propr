// Positive, exact local runtime/processor observations only. They are NOT
// worktree release receipts, and do not narrow legacy inventory protection.
export async function up(knex) {
    await knex.raw(`CREATE TABLE worktree_local_stop_observations (
        generation TEXT PRIMARY KEY NOT NULL REFERENCES worktree_authority_owners(generation) ON DELETE RESTRICT,
        dispatch_id TEXT NOT NULL,
        dispatch_generation INTEGER NOT NULL,
        job_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        daemon_id TEXT NOT NULL,
        container_id TEXT NOT NULL,
        socket_identity TEXT NOT NULL,
        container_path TEXT NOT NULL,
        observed_at INTEGER NOT NULL
    ) STRICT`);
}

export async function down(knex) {
    if (await knex('worktree_local_stop_observations').first('generation')) throw new Error('Cannot remove recorded worktree stop observations');
    await knex.schema.dropTable('worktree_local_stop_observations');
}

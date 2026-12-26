// Additive prerequisite only. No existing task is assumed to have exact path coverage.
export async function up(knex) {
    await knex.raw('CREATE TABLE worktree_authority_gate (singleton INTEGER PRIMARY KEY CHECK (singleton = 1)) STRICT');
    await knex('worktree_authority_gate').insert({ singleton: 1 });
    await knex.raw(`CREATE TABLE worktree_authority_owners (
        generation TEXT PRIMARY KEY NOT NULL,
        runtime_identity TEXT UNIQUE NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('attempt', 'goal', 'handoff', 'removal')),
        coverage TEXT NOT NULL CHECK (coverage IN ('unknown', 'exact')),
        stop_receipt TEXT UNIQUE,
        CHECK (kind != 'removal' OR coverage = 'exact')
    ) STRICT`);
    await knex.raw(`CREATE TABLE worktree_authority_paths (
        path_key TEXT PRIMARY KEY NOT NULL,
        relative_path TEXT NOT NULL,
        generation TEXT NOT NULL REFERENCES worktree_authority_owners(generation) ON DELETE RESTRICT
    ) STRICT`);
    await knex.raw('CREATE INDEX worktree_authority_paths_owner ON worktree_authority_paths(generation)');
    await knex.raw('CREATE INDEX worktree_authority_unknown ON worktree_authority_owners(coverage) WHERE stop_receipt IS NULL');
}

export async function down(knex) {
    // Never discard an unresolved claim or allow a stopped generation to be reused.
    if (await knex('worktree_authority_owners').first('generation') || await knex('worktree_authority_paths').first('generation')) {
        throw new Error('Cannot remove populated worktree authority');
    }
    await knex.schema.dropTable('worktree_authority_paths');
    await knex.schema.dropTable('worktree_authority_owners');
    await knex.schema.dropTable('worktree_authority_gate');
}

import type { GitHubTokenScope, RecordedGitHubTokenScope } from '@propr/shared';
import type { Knex } from 'knex';

/** Only the typed scope enters this module; the credential itself never crosses the persistence boundary. */
export async function recordGitHubTokenScope(scope: GitHubTokenScope,
    run: { repository: string; taskId?: string; runName?: string }, database?: Knex): Promise<void> {
    const store = database ?? (await import('../db/connection.js')).db;
    const timestamp = new Date().toISOString();
    // Project fields explicitly: TypeScript structural values can contain extra keys (including credentials).
    const receipt: GitHubTokenScope = { kind: scope.kind, authMode: scope.authMode, permissions: scope.permissions,
        repositorySelection: scope.repositorySelection, repositories: scope.repositories.map(({ id, fullName }) => ({ id, fullName })),
        droppedOptionalPermissions: scope.droppedOptionalPermissions, expiresAt: scope.expiresAt };
    await store.transaction(async trx => {
        await trx('run_github_token_scopes').insert({ repository: run.repository, task_id: run.taskId ?? null,
            run_name: run.runName ?? null, scope: JSON.stringify(receipt), recorded_at: timestamp });
        // Some utility calls have no task (or use a non-task correlation id).
        if (!run.taskId || !await trx('tasks').where({ task_id: run.taskId }).first('task_id')) return;
        const latest = await trx('task_history').where({ task_id: run.taskId }).orderBy('timestamp', 'desc').orderBy('history_id', 'desc').first('state');
        // A task event is visible to task readers; do not disclose the names of other private repositories.
        const level = Object.values(scope.permissions).some(value => value === 'write' || value === 'admin') ? 'write-capable' : 'read-only';
        const dropped = scope.droppedOptionalPermissions.length ? `; ${scope.droppedOptionalPermissions.join(', ')} dropped` : '';
        const reason = `${scope.kind === 'agent' ? 'Agent' : 'Clone transport'} token: ${level}, ${scope.repositories.length} granted repositories${dropped}`;
        await trx('task_history').insert({ task_id: run.taskId, state: latest?.state ?? 'processing', timestamp, reason,
            metadata: JSON.stringify({ event: 'github.token_scope', kind: scope.kind }) });
    });
}

function grantShape(scope: GitHubTokenScope): string {
    return JSON.stringify([
        scope.kind, scope.authMode, scope.repositorySelection,
        Object.keys(scope.permissions).sort().map(name => [name, scope.permissions[name]]),
        [...scope.droppedOptionalPermissions].sort(),
        [...scope.repositories].sort((a, b) => a.id - b.id).map(repo => [repo.id, repo.fullName]),
    ]);
}

export async function readGitHubTokenScopes(database: Knex, taskIds: Array<string | null | undefined>,
    visibleRepositories: readonly string[] | 'all', { limit = 20, maxRepositories = 100, includeGrantGroups = false } = {}): Promise<{ entries: RecordedGitHubTokenScope[]; hasMore: boolean }> {
    const ids = taskIds.filter((id): id is string => !!id);
    if (!ids.length) return { entries: [], hasMore: false };
    const rows = await database('run_github_token_scopes').whereIn('task_id', ids).orderBy('id', 'desc').limit(limit + 1).select('scope', 'recorded_at');
    const visible = visibleRepositories === 'all' ? null : new Set(visibleRepositories.map(name => name.toLowerCase()));
    const groups = new Map<string, number>();
    return { entries: rows.slice(0, limit).map(row => {
        const scope = JSON.parse(row.scope) as GitHubTokenScope;
        // Compare complete grants, but only expose a transient ordinal.
        let grantGroup: number | undefined;
        if (includeGrantGroups) {
            const shape = grantShape(scope);
            grantGroup = groups.get(shape) ?? groups.size + 1;
            groups.set(shape, grantGroup);
        }
        const repositories = scope.repositories.filter(repo => !visible || visible.has(repo.fullName.toLowerCase())).slice(0, maxRepositories);
        return { ...scope, repositories, omittedRepositories: scope.repositories.length - repositories.length, recordedAt: row.recorded_at,
            ...(grantGroup === undefined ? {} : { grantGroup }) };
    }), hasMore: rows.length > limit };
}

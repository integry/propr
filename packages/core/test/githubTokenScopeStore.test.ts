import assert from 'node:assert/strict';
import { test } from 'node:test';
import knex from 'knex';
import type { GitHubTokenScope } from '@propr/shared';
import { readGitHubTokenScopes, recordGitHubTokenScope } from '../src/auth/githubTokenScopeStore.js';
import { up } from '../src/db/migrations/20261211000003_add_run_github_token_scopes.js';

test('task-only response ordinals group complete grants before truncation and visibility filtering', async () => {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    try {
        await up(db);
        await db.schema.createTable('tasks', table => { table.text('task_id'); });
        const taskId = 'task-1';
        const scope: GitHubTokenScope = {
            kind: 'agent', authMode: 'relay', permissions: { contents: 'read', pull_requests: 'write' },
            repositorySelection: 'selected',
            repositories: Array.from({ length: 101 }, (_, i) => ({ id: i + 1, fullName: `org/repo-${i}` })),
            droppedOptionalPermissions: ['checks', 'actions'], expiresAt: null,
        };
        const run = { taskId, repository: 'org/repo-0' };
        await recordGitHubTokenScope(scope, run, db);
        await recordGitHubTokenScope({ ...scope, repositories: [...scope.repositories].reverse(),
            permissions: { pull_requests: 'write', contents: 'read' }, droppedOptionalPermissions: ['actions', 'checks'],
            expiresAt: '2026-12-15T00:00:00Z' }, run, db);
        await recordGitHubTokenScope({ ...scope,
            repositories: [...scope.repositories.slice(0, -1), { id: 102, fullName: 'org/private-hidden' }] }, run, db);
        await recordGitHubTokenScope({ ...scope, repositorySelection: 'installation' }, run, db);
        await recordGitHubTokenScope({ ...scope, permissions: { contents: 'write', pull_requests: 'write' } }, run, db);

        const admin = await readGitHubTokenScopes(db, [taskId], 'all', { includeGrantGroups: true });
        assert.deepEqual(admin.entries.map(entry => entry.grantGroup), [1, 2, 3, 4, 4]);
        assert.deepEqual(admin.entries[2].repositories, admin.entries[4].repositories);
        assert.equal(admin.entries[2].omittedRepositories, 1);

        const visible = ['org/repo-0'];
        const result = await readGitHubTokenScopes(db, [taskId], visible, { includeGrantGroups: true });
        assert.deepEqual(result.entries.map(entry => entry.grantGroup), [1, 2, 3, 4, 4]);
        assert(result.entries.every(entry => entry.omittedRepositories === 100));
        assert(result.entries.every(entry => entry.repositories.length === 1 && entry.repositories[0].fullName === visible[0]));
        assert(!JSON.stringify(result).includes('private-hidden') && !JSON.stringify(result).includes('repo-100'));

        // Ordinals reset per response; clients that don't opt in see neither an
        // ordinal nor a shape (automation and MCP use this default).
        const capped = await readGitHubTokenScopes(db, [taskId], visible, { includeGrantGroups: true, limit: 2 });
        assert.equal(capped.hasMore, true);
        assert.deepEqual(capped.entries.map(entry => entry.grantGroup), [1, 2]);
        const legacy = await readGitHubTokenScopes(db, [taskId], visible);
        assert(legacy.entries.every(entry => !Object.hasOwn(entry, 'grantGroup')));
    } finally {
        await db.destroy();
    }
});

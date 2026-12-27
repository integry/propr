import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('strict automatic plan lookup matches GitHub repository casing without changing ordinary exact lookup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'auto-ultrafix-plan-'));
    process.env.DATA_DIR = root; process.env.DB_FILENAME = join(root, 'core.sqlite'); process.env.NODE_ENV = 'test';
    const { db, closeConnection, runMigrations } = await import('../packages/core/src/db/connection.js');
    const { findPlanIssueByRepoAndPR } = await import('../packages/core/src/config/planIssueManager.js');
    try {
        await runMigrations();
        await db('task_drafts').insert({ draft_id: 'fixture-plan', user_id: '123', repository: 'foo/bar', mcp_revision: 0 });
        await db('plan_issues').insert({ draft_id: 'fixture-plan', repository: 'foo/bar', issue_number: 1, pr_number: 12, status: 'under_review' });
        assert.equal(await findPlanIssueByRepoAndPR('Foo/Bar', 12), null, 'existing exact matching unchanged');
        assert.equal((await findPlanIssueByRepoAndPR('Foo/Bar', 12, { throwOnError: true, caseInsensitiveRepository: true }))?.repository, 'foo/bar');
        assert.equal(await findPlanIssueByRepoAndPR('Foo/other', 12, { throwOnError: true, caseInsensitiveRepository: true }), null);
        assert.equal(await findPlanIssueByRepoAndPR('Foo/Bar', 13, { throwOnError: true, caseInsensitiveRepository: true }), null);
    } finally { await closeConnection(); await rm(root, { recursive: true, force: true }); }
});

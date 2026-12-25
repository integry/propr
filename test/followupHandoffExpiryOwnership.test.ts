import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import knex from 'knex';
import { up } from '../packages/core/src/db/migrations/20261017000000_add_pr_followup_handoffs.js';
import { up as addHandoffRuntime } from '../packages/core/src/db/migrations/20261208000000_add_pr_followup_handoff_agent_runtime.js';

const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await up(database);
await addHandoffRuntime(database);
const core = await import('@propr/core');
const silentLog = { debug() {}, info() {}, warn() {}, error() {} };
await mock.module('@propr/core', { namedExports: { ...core, db: database, logger: silentLog } });
const { recordFollowupHandoff, loadFollowupHandoff, PR_FOLLOWUP_HANDOFFS_TABLE } = await import('../src/jobs/followupHandoffStore.js');
const { settleFollowupHandoffAfterFailure } = await import('../src/jobs/followupHandoffRecovery.js');
const ref = { repoOwner: 'acme', repoName: 'synthetic', pullRequestNumber: 7 };
const key = { repository: 'acme/synthetic', pull_request: 7 };
const taskId = 'synthetic-task';
const git = {
    worktreeAttachment: async () => 'attached' as const,
    hasUncommittedChanges: async () => false,
    hasUnpushedCommits: async () => false,
};
const deps = { store: { database }, git: git as never, log: silentLog };
const record = (lockToken: string) => recordFollowupHandoff({ ref, taskId, sourceTaskIds: [], target: { ...ref, branchName: 'fixture', isFork: false },
    worktreePath: '/fixture/worktree', localRepoPath: '/fixture/repo', claimedComments: [], jobData: { ...ref, correlationId: 'fixture' }, llm: null,
    lockKey: 'lock:pr:acme:synthetic:7', lockToken }, { database });
beforeEach(async () => { await database(PR_FOLLOWUP_HANDOFFS_TABLE).delete(); });
after(async () => { await database.destroy(); await core.closeConnection(); });

test('guarded failure settlement refuses a same-task successor incarnation observed by its own fresh read', async () => {
    const expected = await record('fixture-owner');
    assert.ok(expected);
    const replacement = await record('fixture-successor');
    assert.ok(replacement);
    assert.notEqual(replacement.incarnation, expected.incarnation);
    await assert.rejects(settleFollowupHandoffAfterFailure({ ...ref, taskId, cancelled: false,
        ownership: { expected, assertCurrent: async () => assert.fail('the stale incarnation already lost ownership') } }, deps), /handoff_changed_before_failure_settlement/);
    assert.deepEqual(await loadFollowupHandoff({ database }, key), replacement);
});

test('guarded failure settlement checks ownership again after asynchronous worktree evidence and before mutation', async () => {
    const expected = await record('fixture-owner');
    assert.ok(expected);
    const failure = new Error('fixture: lease lost during failure evidence read');
    let evidenceRead = false;
    await assert.rejects(settleFollowupHandoffAfterFailure({ ...ref, taskId, cancelled: false,
        ownership: { expected, assertCurrent: async () => { assert.equal(evidenceRead, true); throw failure; } } },
        { ...deps, git: { ...git, worktreeAttachment: async () => { evidenceRead = true; return 'attached' as const; } } as never }), failure);
    assert.deepEqual(await loadFollowupHandoff({ database }, key), expected);
});

test('the exact current handoff still settles through the ordinary cleanup-pending path', async () => {
    const expected = await record('fixture-owner');
    assert.ok(expected);
    let checked = 0;
    await settleFollowupHandoffAfterFailure({ ...ref, taskId, cancelled: false,
        ownership: { expected, assertCurrent: async () => { checked++; } } }, deps);
    assert.equal(checked, 1);
    const current = await loadFollowupHandoff({ database }, key);
    assert.equal(current?.incarnation, expected.incarnation);
    assert.equal(current?.phase, 'cleanup_pending');
    assert.equal(current?.status_reason, 'publication_settled');
});

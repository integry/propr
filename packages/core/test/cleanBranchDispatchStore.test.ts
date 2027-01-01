import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import knex from 'knex';
import { down, up } from '../src/db/migrations/20261217000000_create_clean_branch_update_dispatches.js';

await mock.module('../src/db/connection.js', { namedExports: { db: {} } });
const { discardCleanBranchDispatch, recordCleanBranchDispatch, wasCleanBranchUpdateDispatched, wasExactCleanBranchUpdateDispatched } =
    await import('../src/webhook/cleanBranchDispatchStore.js');

test('durable witness is scoped to the exact repo, PR and parent, with per-attempt removal', async t => {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => database.destroy());
    await up(database);
    const attempt = { attemptId: 'original', repository: 'Example/Repo', prNumber: 7, parent: 'a'.repeat(40), base: 'b'.repeat(40) };
    await recordCleanBranchDispatch(attempt, database);
    await recordCleanBranchDispatch({ ...attempt, attemptId: 'retry' }, database);
    await discardCleanBranchDispatch('retry', database);
    assert.equal(await wasExactCleanBranchUpdateDispatched(attempt, database), true);
    for (const change of [{ attemptId: 'retry' }, { repository: 'Example/Other' }, { prNumber: 8 }, { parent: attempt.base }, { base: attempt.parent }]) {
        assert.equal(await wasExactCleanBranchUpdateDispatched({ ...attempt, ...change }, database), false);
    }
    const witnessed = (repository = 'EXAMPLE/repo', pr = 7, parent = attempt.parent) => wasCleanBranchUpdateDispatched(repository, pr, parent, database);
    assert.equal(await witnessed(), true);
    assert.equal(await witnessed('example/other'), false);
    assert.equal(await witnessed('example/repo', 8), false);
    assert.equal(await witnessed('example/repo', 7, attempt.base), false);
    await discardCleanBranchDispatch('original', database);
    assert.equal(await witnessed(), false);
    await down(database);
    assert.equal(await database.schema.hasTable('clean_branch_update_dispatches'), false);
});

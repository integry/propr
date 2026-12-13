import assert from 'node:assert/strict';
import test, { after, mock, type TestContext } from 'node:test';
import knex from 'knex';
import { up } from '../src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { scopedProprClient, type PluginProprBackend } from '../src/plugins/pluginProprClient.js';
import type { PluginCommandRun } from '../src/plugins/pluginCommands.js';

const config = await import('../src/config/configManager.js');
await mock.module('../src/config/configManager.js', { namedExports: { ...config, loadPrimaryProcessingLabels: async () => ['Build'] } });
const { tryReservePluginCommand, tryReservePluginTask } = await import('../src/plugins/durablePluginIssueDispatch.js');
const { closeConnection } = await import('../src/db/connection.js');
after(closeConnection);

async function fixture(t: TestContext) {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => db.destroy());
    await up(db);
    await db('issue_dispatch_mode').where({ id: 1 }).update({ mode: 'durable' });
    return db;
}
const target = { repoOwner: 'org', repoName: 'repo', number: 7 };
test('slash commands bind the current live target/labels and replay the same comment without rewriting its grant', async t => {
    const db = await fixture(t);
    const command: PluginCommandRun = { pluginId: 'p', pluginName: 'p', command: 'cmd', kind: 'prompt', instruction: 'first', extensions: { servers: [], skills: [] } };
    let current = { id: 21, state: 'closed', labels: ['Build', 'base-main'] };
    const call = (commentId: number, instruction: string) => tryReservePluginCommand({
        ...target, userId: '1', triggeringLabel: 'Build', primaryLabels: ['Build'], issueId: 21, commentId,
        issueBodySnapshot: { body: `Body authorized by ${commentId}` }, issueUpdatesSince: 1_000 * commentId,
        readIssue: async () => current, pluginCommand: { ...command, instruction },
    }, db);
    assert.equal(await call(11, 'closed'), 'busy');
    assert.equal(await db('issue_dispatch_attempts').first(), undefined);
    current.state = 'open';
    assert.equal(await call(11, 'accepted'), 'accepted');
    current = { ...current, labels: ['Build-processing', 'base-edited'] };
    assert.equal(await call(11, 'different grant on replay'), 'replay');
    assert.equal(await call(12, 'second'), 'busy');
    const data = JSON.parse((await db('issue_dispatch_jobs').first()).payload);
    assert.deepEqual(data.durableRouteLabels, ['Build', 'base-main']);
    assert.equal(data.pluginCommand.instruction, 'accepted');
    assert.equal(data.pollingOnly, false, 'a command delivered by webhook must retain event intake');
    assert.deepEqual(data.issueBodySnapshot, { body: 'Body authorized by 11' }, 'the delivery-time body, not one read at dispatch');
    assert.equal(data.issueUpdatesSince, 11_000);
    assert.equal(data.userId, '1');
});
test('SDK dedupes the same delivery, call and issue across retries while keeping two calls or deliveries distinct', async t => {
    const db = await fixture(t);
    const seen: string[] = [], audit: string[] = [];
    let permissions = true;
    const client = (deliveryScope?: string) => scopedProprClient({
        pluginId: 'p', deliveryScope, grantedPermissions: ['tasks.create'], repositories: ['org/repo'],
        record: async call => { if (call.outcome === 'attempted') audit.push(call.callId); },
        backend: {
            createTask: async (_r, number, { requestedBy }, intent) => {
                seen.push(intent!.id);
                const jobId = await tryReservePluginTask(db, {
                    ...target, number, requestedBy, intentId: intent!.id, callId: intent!.callId,
                    readIssue: async () => ({ id: 7, state: 'open', labels: ['base-release'] }),
                    authorize: async () => { if (!permissions) throw new Error('plugin no longer authorized'); },
                });
                return { repository: 'org/repo', issueNumber: number, jobId: jobId! };
            },
        } as PluginProprBackend,
    });
    const first = client('event A'), replay = client('event A'), later = client('event B');
    const result = await first.createTask('org/repo', 7);
    await assert.rejects(first.createTask('org/repo', 7));
    assert.deepEqual(await replay.createTask('org/repo', 7), result);
    await assert.rejects(replay.createTask('org/repo', 7));
    await assert.rejects(later.createTask('org/repo', 7));
    assert.equal(seen[0], seen[2]); assert.equal(seen[1], seen[3]);
    assert.notEqual(seen[0], seen[1]); assert.notEqual(seen[0], seen[4]);
    assert.equal(new Set(audit).size, 5);
    permissions = false;
    await assert.rejects(client('event A').createTask('org/repo', 7));
    const data = JSON.parse((await db('issue_dispatch_jobs').first()).payload);
    assert.deepEqual(data.durableRouteLabels, ['base-release']);
    assert.equal(data.requestedBy, 'plugin:p'); assert.equal(data.correlationId, audit[0]);
    assert.equal(Number((await db('issue_dispatch_attempts').count('* as n').first())?.n), 1);
});

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ExtensionLibraryStore, extensionTokenHash } from '../src/extensions/extensionProfileStore.js';
import { extensionResolutionEvent } from '../src/extensions/extensionRunResolution.js';
import { extensionTestResources } from './helpers/extensionTestResources.js';

const resolution = extensionResolutionEvent({ revision: 7, auditActor: 'fixture' },
    { servers: [], skills: [], skipped: [], omitted: [] }, { kind: 'automation', autoApply: true, servers: [], skills: [] });
const networkPolicy = { mode: 'restricted', allow: ['fixture.example'], instanceAllow: [] };
const networkEvents = [{ host: 'fixture.example', allowed: false }, { host: `catalog:docs@${'a'.repeat(64)}`, allowed: true }];
const grantAccounting = { calls: 2, bytes: 42, request_bytes: 24, network_denials: 1 };
const accounting = {
    event: 'network.extensions', network: { mode: 'restricted' }, calls: 2, responseBytes: 42,
    requestBytes: 24, denied: 1, resolutions: [{ allowed: false }, networkEvents[1]],
};

async function fixture(t: TestContext) {
    const database = extensionTestResources(t).database();
    await database.schema.createTable('tasks', c => c.string('task_id').primary());
    await database.schema.createTable('task_history', c => {
        c.increments('history_id'); c.string('task_id').notNullable(); c.string('state').notNullable();
        c.string('timestamp').notNullable(); c.text('reason'); c.text('metadata');
    });
    await database.schema.createTable('extension_run_grants', c => {
        c.string('token_hash').primary(); c.string('task_id'); c.text('network_policy'); c.text('network_events');
        c.integer('calls'); c.integer('bytes'); c.integer('request_bytes'); c.integer('network_denials');
    });
    const store = new ExtensionLibraryStore(database, {});
    async function grant(taskId: string) {
        const token = `fixture-${taskId}`;
        await database('extension_run_grants').insert({ token_hash: extensionTokenHash(token), task_id: taskId,
            network_policy: JSON.stringify(networkPolicy), network_events: JSON.stringify(networkEvents), ...grantAccounting });
        return token;
    }
    const history = (taskId: string) => database('task_history').where({ task_id: taskId }).orderBy('history_id');
    return { database, store, grant, history };
}

const lifecycle = (taskId: string, state: string, timestamp: string) => ({
    task_id: taskId, state, timestamp, reason: 'Fixture lifecycle event', metadata: JSON.stringify({ outcome: state }),
});

test('extension history repeats the latest durable active or terminal state and retains accounting', async t => {
    const { database, store, grant, history } = await fixture(t);
    for (const state of ['pending', 'processing', 'claude_execution', 'post_processing', 'cancelled', 'failed', 'completed']) {
        const taskId = `task-${state}`;
        await database('tasks').insert({ task_id: taskId });
        // A recovered settlement can be appended with an older timestamp.
        const original = [lifecycle(taskId, 'processing', '2025-01-02T00:00:00Z'), lifecycle(taskId, state, '2025-01-01T00:00:00Z')];
        await database('task_history').insert(original);
        const token = await grant(taskId);
        await store.recordResolution(taskId, resolution);
        await store.retainGatewayTelemetry(token);
        const rows = await history(taskId);
        assert.deepEqual(rows.slice(0, 2).map(({ history_id: _id, ...row }) => row), original);
        assert.deepEqual(rows.slice(2).map(row => row.state), [state, state]);
        assert.deepEqual(rows.slice(2).map(row => JSON.parse(row.metadata)), [resolution, accounting]);
        assert.deepEqual(rows.slice(2).map(row => row.reason), ['Extensions resolved', 'Extension MCP network accounting']);
        assert.deepEqual(await database('extension_run_grants').where({ task_id: taskId }).first('calls', 'bytes', 'request_bytes', 'network_denials'), grantAccounting);
    }
});

test('extension accounting submitted during a cancellation transaction cannot restore the preceding state', async t => {
    const { database, store, grant, history } = await fixture(t);
    const taskId = 'cancellation-interleaving';
    await database('tasks').insert({ task_id: taskId });
    await database('task_history').insert(lifecycle(taskId, 'processing', '2025-01-01T00:00:00Z'));
    const token = await grant(taskId);
    const cancellation = await database.transaction();
    try {
        // Equal timestamps are also valid: the later history ID wins.
        await cancellation('task_history').insert(lifecycle(taskId, 'cancelled', '2025-01-01T00:00:00Z'));
        // Submit both informational reports while the writer holds the database connection.
        const reporting = Promise.all([store.recordResolution(taskId, resolution), store.retainGatewayTelemetry(token)]);
        await cancellation.commit();
        await reporting;
    } finally {
        if (!cancellation.isCompleted()) await cancellation.rollback();
    }
    const rows = await history(taskId);
    assert.deepEqual(rows.map(row => row.state), ['processing', 'cancelled', 'cancelled', 'cancelled']);
    assert.deepEqual(rows.slice(2).map(row => JSON.parse(row.metadata).event).sort(), ['extensions.resolved', 'network.extensions']);
});

test('extension history preserves the no-history fallback and skips missing tasks or grants', async t => {
    const { database, store, grant, history } = await fixture(t);
    for (const taskId of ['resolution-only', 'accounting-only']) await database('tasks').insert({ task_id: taskId });
    await store.recordResolution('resolution-only', resolution);
    await store.retainGatewayTelemetry(await grant('accounting-only'));
    for (const taskId of ['resolution-only', 'accounting-only']) assert.deepEqual((await history(taskId)).map(row => row.state), ['processing']);
    await store.recordResolution('missing-task', resolution);
    await store.retainGatewayTelemetry(await grant('missing-task'));
    await store.retainGatewayTelemetry('missing-grant');
    assert.equal((await database('task_history')).length, 2);
    await database.schema.dropTable('task_history');
    await store.recordResolution('resolution-only', resolution);
    await store.retainGatewayTelemetry(await grant('without-history-table'));
    assert.equal(await database.schema.hasTable('task_history'), false);
});

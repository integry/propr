import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import knex from 'knex';
import { getDotWakeSettings, saveDotWakeSettings } from '../src/agents/dot/dotWakeEmail.js';
import { up, down } from '../src/db/migrations/20261223000000_add_dot_repo_worker_routing.js';
import type { WakeDirectory } from '../src/agents/dot/dotWakeRoutes.js';

const repository = 'example/repo';
const uuid = (n: number) => '11111111-2222-4333-a444-' + String(n).padStart(12, '0');
const dot = (id: number, generation: number) => ({ connectionId: uuid(id), generation: uuid(generation) });
const a = dot(1, 11), b = dot(2, 12), c = dot(3, 13);
async function fixture(t: TestContext) {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    t.after(() => db.destroy());
    await db.raw("CREATE TABLE dot_wake_settings(id INTEGER PRIMARY KEY, revision INTEGER, enabled INTEGER, recipient TEXT)");
    await db.raw("INSERT INTO dot_wake_settings VALUES(1,0,0,'')");
    await db.raw('CREATE TABLE dot_worker_wake_routes(connection_id TEXT PRIMARY KEY, generation TEXT, label TEXT, enabled INTEGER, recipient TEXT)');
    await db.raw('CREATE TABLE dot_wake_pending(work_id TEXT)');
    await up(db);
    const live = [a, b, c], repos = [repository];
    const directory: WakeDirectory = { registrations: async () => live.map(w => ({ id: w.connectionId, generation: w.generation })), repositories: async () => [...repos] };
    const get = () => getDotWakeSettings(db, {}, directory);
    const save = (input: unknown) => saveDotWakeSettings(db, input, {}, directory);
    const revision = async () => (await db('dot_wake_settings').first())?.revision;
    return { db, save, get, live, repos, revision };
}

test('admin can pin before configuring SMTP, round-trip a subset, and explicitly opt back into all', async t => {
    const { db, save, get, revision } = await fixture(t);
    assert.deepEqual((await get()).repoRouting, {});
    assert.deepEqual((await get()).repositories, [repository]);
    await save({ repository: 'Example/Repo', connections: [c, a] });
    assert.deepEqual((await get()).repoRouting, { [repository]: [a, c] });
    assert.equal(await revision(), 1);
    await save({ repository, connections: [c, a], expectedConnections: [a, c] });
    assert.equal(await revision(), 1);
    await assert.rejects(save({ repository, connections: [], expectedConnections: [] }), /changed/);
    await assert.rejects(down(db), /routes explicitly/);
    await save({ repository, connections: [], expectedConnections: [a, c] });
    assert.equal(await revision(), 2);
    assert.deepEqual((await get()).repoRouting, {});
    await down(db);
    assert.equal(await db.schema.hasTable('dot_repo_worker_routes'), false);
});

test('revocations and reconsents do not broaden selection or transfer names/activity, and orphan pins are removable', async t => {
    const { db, save, get, live, repos } = await fixture(t);
    await save({ repository, connections: [a,b] });
    await save({ ...a, label: 'Build', recipient: '', enabled: false });
    await db('dot_worker_activity').insert({ connection_id: a.connectionId, generation: a.generation, last_checked_at: 1700000000000 });
    const first = (await get()).workers.find(w => w.connectionId === a.connectionId)!;
    assert.equal(first.label, 'Build');
    assert.equal(first.lastCheckedAt, '2023-11-14T22:13:20.000Z');
    await save({ ...a, label: 'Release', recipient: '', enabled: false });
    assert.deepEqual((await get()).repoRouting[repository], [a, b]);
    live[0] = dot(1, 14); live.splice(1, 1);
    const roster = await get();
    assert.deepEqual(roster.repoRouting[repository], [a,b]);
    assert.ok(roster.workers.every(w => !w.label && w.lastCheckedAt === null));
    await save({ repository, connections: [a,c], expectedConnections: [a,b] }); // keep one orphan, remove the other
    await assert.rejects(save({ repository, connections: [a,b,c] }), /no longer active/);
    await save({ repository, connections: [live[0]] });
    await assert.rejects(save({ repository, connections: [a] }), /no longer active/);
    repos.length = 0;
    assert.deepEqual((await get()).repoRouting, {});
    await assert.rejects(save({ repository, connections: [] }), /not monitored/);
    repos.push(repository);
    assert.deepEqual((await get()).repoRouting[repository], [live[0]]);
});

test('invalid inputs never change prior pins', async t => {
    const { save, get } = await fixture(t);
    await save({ repository, connections: [a] });
    for (const bad of [null, {}, a, [a,a], [a, {}], [a,{ ...b, user: 'no' }], new Array(33).fill(b)])
        await assert.rejects(save({ repository, connections: bad }), TypeError);
    await assert.rejects(save({ repository, connections: [], enabled: true }), TypeError);
    await assert.rejects(save({ repository: 'example/unmonitored', connections: [a] }), /not monitored/);
    assert.deepEqual((await get()).repoRouting[repository], [a]);
});

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';

const core = await import('@propr/core');
const { createConfigRoutes } = await import('../routes/configRoutes.js');
const { configRevision } = await import('../routes/configRevision.js');

before(async () => {
    await core.runMigrations();
    core.enableConfigReadCache();
});
after(() => core.closeConnection());

const redisClient = {
    set: async () => 'OK',
    eval: async () => 1,
    publish: async () => 1,
    lPush: async () => 1,
    lTrim: async () => 'OK',
} as never;
const routes = createConfigRoutes({ redisClient });

async function post(handler: (req: Request, res: Response) => Promise<void>, body: Record<string, unknown>) {
    const response = {
        statusCode: 200,
        body: {} as Record<string, unknown>,
        headers: {} as Record<string, string>,
        setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
        status(code: number) { this.statusCode = code; return this; },
        json(value: Record<string, unknown>) { this.body = value; },
    };
    await handler({ body } as Request, response as unknown as Response);
    return response;
}

async function updateFromAnotherProcess(key: string, value: unknown): Promise<void> {
    await core.db('system_configs').where({ key }).update({ value: JSON.stringify(value) });
}

test('a stale repository edit refreshes the actual database revision before pubsub and preserves external index data', async () => {
    const one = { id: 'a', name: 'fixture/one', enabled: true };
    const two = { id: 'b', name: 'fixture/two', enabled: true, baseBranch: 'main' };
    const original = [one];
    const external = [one, two];
    await core.saveMonitoredRepos(original);
    // Prime the long-lived process cache, then emulate another API's commit
    // whose invalidation message has not reached this process.
    assert.deepEqual(await core.loadMonitoredReposRaw(), original);
    const before = await post(routes.getRepos, {});
    assert.equal(before.headers['x-propr-config-revision'], configRevision(original));
    await updateFromAnotherProcess('repos_to_monitor', external);
    await core.db('file_summaries').insert({
        path: 'fixture/two/src/index.ts', branch: 'main', summary: 'external summary',
        commit_hash: 'fixture', model_used: 'test', last_updated_at: new Date().toISOString(),
    });

    const rejected = await post(routes.postRepos, { repos_to_monitor: [{ ...one, enabled: false }], expectedRevision: before.headers['x-propr-config-revision'] });
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadMonitoredReposRaw(), original, 'the invalidation still has not arrived');
    assert.ok(await core.db('file_summaries').where({ path: 'fixture/two/src/index.ts', branch: 'main' }).first());

    const refreshed = await post(routes.getRepos, {});
    assert.equal(refreshed.statusCode, 200);
    assert.equal(refreshed.headers['x-propr-config-revision'], configRevision(external));
    assert.equal(refreshed.headers['access-control-expose-headers'], 'X-ProPR-Config-Revision');
    assert.equal(refreshed.headers['cache-control'], 'no-store');
    assert.deepEqual((refreshed.body.repos_to_monitor as typeof external).map(repo => repo.name), ['fixture/one', 'fixture/two']);

    const saved = await post(routes.postRepos, { repos_to_monitor: [{ ...one, enabled: false }, two], expectedRevision: refreshed.headers['x-propr-config-revision'] });
    assert.equal(saved.statusCode, 200);
    const committed = await core.loadMonitoredReposStrict();
    assert.equal(saved.headers['x-propr-config-revision'], configRevision(committed));
    assert.deepEqual(committed.map(repo => [repo.name, repo.enabled]), [['fixture/one', false], ['fixture/two', true]]);
    assert.ok(await core.db('file_summaries').where({ path: 'fixture/two/src/index.ts', branch: 'main' }).first());

    // A genuine removal against the current revision retains the existing
    // branch/index-cleanup semantics; no-op addOnly also returns its token.
    const addOnly = await post(routes.postRepos, { repos_to_monitor: [two], addOnly: true, expectedRevision: saved.headers['x-propr-config-revision'] });
    assert.equal(addOnly.statusCode, 200);
    assert.equal(addOnly.headers['x-propr-config-revision'], saved.headers['x-propr-config-revision']);
    const removed = await post(routes.postRepos, { repos_to_monitor: [{ ...one, enabled: true }], expectedRevision: saved.headers['x-propr-config-revision'] });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.headers['x-propr-config-revision'], configRevision(await core.loadMonitoredReposStrict()));
    assert.equal(await core.db('file_summaries').where({ path: 'fixture/two/src/index.ts', branch: 'main' }).first(), undefined);
});

test('a writer committing just before the SQLite writer transaction is included in the CAS snapshot', async () => {
    const one = { id: 'one', name: 'fixture/one', enabled: true };
    const other = { id: 'other', name: 'fixture/other', enabled: true };
    await core.saveMonitoredRepos([one]);
    const raced = createConfigRoutes({
        redisClient,
        database: {
            transaction: async (callback: Parameters<typeof core.db.transaction>[0]) => {
                await updateFromAnotherProcess('repos_to_monitor', [one, other]);
                return core.db.transaction(callback as never);
            },
        } as never,
    });
    const stale = await post(raced.postRepos, { repos_to_monitor: [{ ...one, enabled: false }], expectedRevision: configRevision([one]) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, 'STALE_REVISION');
    assert.deepEqual(await core.loadMonitoredReposStrict(), [one, other]);
});

test('two overlapping API writers with the same revision cannot both commit a replacement', async () => {
    const original = [{ id: 'one', name: 'fixture/one', enabled: true }];
    const addition = { id: 'two', name: 'fixture/two', enabled: true };
    await core.saveMonitoredRepos(original);
    const locks = new Map<string, string>();
    const sharedRedis = {
        set: async (key: string, value: string) => {
            if (locks.has(key)) return null;
            locks.set(key, value);
            return 'OK';
        },
        eval: async (_script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => {
            if (locks.get(keys[0]) !== args[0]) return 0;
            if (args.length === 1) locks.delete(keys[0]);
            return 1;
        },
        publish: async () => 1,
        lPush: async () => 1,
        lTrim: async () => 'OK',
    } as never;
    let entered!: () => void;
    let release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const a = createConfigRoutes({
        redisClient: sharedRedis,
        configStore: {
            saveMonitoredRepos: async (repos, trx) => {
                entered();
                await resume;
                return core.saveMonitoredRepos(repos, trx);
            },
        },
    });
    const b = createConfigRoutes({ redisClient: sharedRedis });
    const revision = configRevision(original);
    const first = post(a.postRepos, { repos_to_monitor: [...original, addition], expectedRevision: revision });
    try {
        await writing;
        const overlapping = await post(b.postRepos, { repos_to_monitor: [{ ...original[0], enabled: false }], expectedRevision: revision });
        assert.equal(overlapping.statusCode, 409);
        assert.equal(overlapping.body.code, undefined, 'a busy lock is not yet a stale revision');
    } finally { release(); }
    assert.equal((await first).statusCode, 200);
    const retried = await post(b.postRepos, { repos_to_monitor: [{ ...original[0], enabled: false }], expectedRevision: revision });
    assert.equal(retried.statusCode, 409);
    assert.equal(retried.body.code, 'STALE_REVISION');
    assert.deepEqual((await core.loadMonitoredReposStrict()).map(repo => repo.name), ['fixture/one', 'fixture/two']);
});

test('repository GET refuses corrupt persisted configuration instead of minting an empty-list revision', async () => {
    await core.saveMonitoredRepos([{ id: 'one', name: 'fixture/one', enabled: true }]);
    try {
        await core.db('system_configs').where({ key: 'repos_to_monitor' }).update({ value: '{not json' });
        const response = await post(routes.getRepos, {});
        assert.equal(response.statusCode, 500);
        assert.equal(response.headers['x-propr-config-revision'], undefined);
    } finally { await core.saveMonitoredRepos([]); }
});

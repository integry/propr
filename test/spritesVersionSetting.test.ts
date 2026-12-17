import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { FakeSprites } from './helpers/fakeSprites.ts';

test('admin version writes reach independent worker and login pools without cache delay or fallback on read failure', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-sprite-settings-'));
    const previous = process.env.DB_FILENAME;
    process.env.DB_FILENAME = join(dir, 'settings.sqlite');
    const { db, closeConnection, enableConfigReadCache, loadSpriteVersion } = await import('@propr/core');
    t.after(async () => {
        await closeConnection();
        if (previous === undefined) delete process.env.DB_FILENAME;
        else process.env.DB_FILENAME = previous;
        await rm(dir, { recursive: true, force: true });
    });
    const { createInstanceSpritesRoutes } = await import('../packages/api/routes/instanceSpritesRoutes.ts');
    const { SpritePool } = await import('../packages/core/src/agents/runtime/sprites/spritesProvisioning.ts');
    const { up } = await import('../packages/core/src/db/migrations/20251217000000_add_system_configs.js');
    enableConfigReadCache();
    await assert.rejects(loadSpriteVersion(), /system_configs/);
    await up(db);
    const routes = createInstanceSpritesRoutes({
        env: { SPRITES_TOKEN: 'fixture', DATA_DIR: dir },
        redis: { get: async () => null, set: async () => undefined },
    });
    const save = async (version: 1 | 2) => {
        let reply: unknown;
        await routes.updateVersion({ body: { version } } as Request, { json(value: unknown) { reply = value; } } as Response);
        assert.deepEqual(reply, { version });
    };
    const client = new FakeSprites();
    delete client.loadVersion; // Use the production instance database rather than the fake protocol.
    const pool = () => new SpritePool(client);
    const worker = pool();
    const login = pool();
    t.after(() => Promise.all([worker.close(), login.close()]));
    const signal = AbortSignal.timeout(10_000);
    const first = await worker.acquire(signal);
    assert.equal(first.version, 1);
    await save(2);
    assert.deepEqual(client.deleted, []);
    client.setup = sprite => Object.assign(sprite, { client: { baseURL: 'https://test.invalid', token: 'fixture' } });
    t.mock.method(globalThis, 'fetch', async () => Response.json({ backend: 'sprites_1' }));
    // Both consumers use the v2 backend check; neither may reuse a v1 checkout.
    await assert.rejects(login.acquire(signal, undefined, undefined, { login: true }), /Expected Sprites 2/);
    await worker.release(first);
    await assert.rejects(worker.acquire(signal), /Expected Sprites 2/);
    assert.ok(client.deleted.includes(first.sprite.name));
    await save(1);
    const next = await worker.acquire(signal);
    assert.equal(next.version, 1);
    await worker.release(next);
    await db('system_configs').where({ key: 'sprite_version' }).update({ value: '{"version":"2"}' });
    await assert.rejects(worker.acquire(signal), /must be 1 or 2/);
    await assert.rejects(login.acquire(signal, undefined, undefined, { login: true }), /must be 1 or 2/);
});

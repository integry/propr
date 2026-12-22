import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import Redis from 'ioredis-mock';
import { spritePoolKey, spritePoolStatus, spriteTaskPoolSizeKey } from '@propr/shared';
import { SpriteInventory, spriteDeleteSettle } from '../packages/core/src/agents/runtime/sprites/spritesInventory.ts';
import { SpritePool } from '../packages/core/src/agents/runtime/sprites/spritesProvisioning.ts';
import { FakeSpriteOrganization } from './helpers/fakeSprites.ts';

spriteDeleteSettle.ms = 50;

const data = mkdtempSync(path.join(tmpdir(), 'sprite-markers-'));
after(() => rmSync(data, { recursive: true, force: true }));
let port = 8000;
function fixture() {
    const redis = new Redis({ port: port++ });
    const provider = new FakeSpriteOrganization();
    const dir = mkdtempSync(path.join(data, 'install-'));
    const start = (env = {}, view = provider, rotating = false) => SpriteInventory.open(view, { PROPR_SPRITES_MAX: '1', DATA_DIR: dir, ...env }, redis, rotating);
    const open = async () => {
        const inventory = await start();
        await inventory.sweep();
        return inventory;
    };
    const status = async () => spritePoolStatus({ ...await redis.hgetall(spritePoolKey()), ...await redis.hgetall(spritePoolKey() + ':runners') })!;
    return { redis, provider, start, open, status };
}

test('two workers share one slot and the second checkout waits until the remote idle Sprite yields', { timeout: 12_000 }, async t => {
    const { open, provider, status } = fixture();
    const first = new SpritePool(provider, await open());
    const second = new SpritePool(provider, await open());
    t.after(() => Promise.all([first.close(), second.close()]));
    const signal = new AbortController().signal;
    const original = await first.acquire(signal);
    const waiting = Promise.withResolvers<void>();
    const next = second.acquire(signal, waiting.resolve);
    await waiting.promise;
    assert.equal(provider.created.length, 1);
    assert.equal((await status()).inUse, 1);
    await first.release(original);
    assert.equal((await status()).idle, 1);
    const acquired = await next;
    assert.notEqual(acquired.sprite.name, original.sprite.name);
    assert.deepEqual(provider.deleted, [original.sprite.name]);
    assert.equal((await status()).inUse, 1);
    await second.release(acquired);
});

test('a dashboard resize retires excess warm Sprites and limits live workers without restart', async t => {
    const { provider, redis, start } = fixture();
    const pool = new SpritePool(provider, await start({ PROPR_SPRITES_MAX: '2' }));
    t.after(() => pool.close());
    const { signal } = new AbortController();
    const first = await pool.acquire(signal);
    const second = await pool.acquire(signal);
    await pool.release(second);
    const setting = spriteTaskPoolSizeKey(spritePoolKey());
    await redis.set(setting, '1');
    await assert.rejects(pool.acquire(signal, undefined, undefined, { maxQueueMs: 100 }), /No Sprite available/);
    assert.deepEqual(provider.deleted, [second.sprite.name]);
    await redis.set(setting, '2');
    const added = await pool.acquire(signal);
    assert.notEqual(added.sprite.name, first.sprite.name);
    await Promise.all([pool.release(added), pool.release(first)]);
});

test('expiry permits reconciliation, but only confirmed absence frees a tracked slot', async t => {
    const { open, redis, provider, status } = fixture();
    const crashed = await open();
    const name = crashed.prefix + randomUUID();
    await crashed.reserve(name);
    const worker = await open();
    const lease = spritePoolKey() + ':lease:' + name;
    const ttl = await redis.pttl(lease);
    assert.ok(ttl > 0 && ttl <= 3 * 60_000);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + ttl + 100 });
    const get = provider.getSprite.bind(provider);
    provider.getSprite = async () => { throw new Error('upstream temporarily unavailable'); };
    await worker.sweep();
    assert.equal(await worker.reserve(worker.prefix + randomUUID()), false);
    assert.equal((await status()).awaitingCleanup, 1);
    provider.getSprite = get;
    t.mock.timers.tick(1);
    await worker.sweep();
    assert.equal(await worker.reserve(worker.prefix + randomUUID()), true);
    assert.deepEqual(provider.deleted, []);
});

test('cleanup checks marker, age and lease and counts only confirmed deletes', async () => {
    const { open, provider, status } = fixture();
    const inventory = await open();
    const create = async (name: string, age: number) => {
        const sprite = await provider.createSprite(name);
        sprite.createdAt = new Date(Date.now() - age);
        return sprite;
    };
    const old = 31 * 60_000;
    const leased = inventory.prefix + randomUUID();
    await inventory.reserve(leased);
    await create(leased, old);
    await create('propr-ffffffffffffffff-' + randomUUID(), old);
    await create(inventory.prefix + 'foreign', old);
    await create(inventory.prefix + randomUUID(), 29 * 60_000);
    await create(inventory.prefix + randomUUID(), NaN);
    const stale = await create(inventory.prefix + randomUUID(), old);
    const remove = provider.deleteSprite.bind(provider);
    provider.deleteSprite = async () => { throw new Error('outcome unknown'); };
    const second = await open(); // startup cleanup
    assert.equal((await status()).orphansDeleted, 0);
    assert.equal((await status()).awaitingCleanup, 3);
    provider.deleteSprite = remove;
    await Promise.all([inventory.sweep(), second.sweep()]);
    assert.deepEqual(provider.deleted, [stale.name]);
    assert.equal((await status()).orphansDeleted, 1);
    assert.equal((await status()).provisioning, 1);
});

test('an orphan keeps its slot until its session list confirms inactivity under the cleaner lease', async () => {
    const { open, provider, redis, status } = fixture();
    const inventory = await open();
    const sprite = await provider.createSprite(inventory.prefix + randomUUID());
    sprite.createdAt = new Date(1);
    const lease = spritePoolKey() + ':lease:' + sprite.name;
    const idle = sprite.listSessions.bind(sprite);
    sprite.listSessions = async () => [{ id: 'running' } as Awaited<ReturnType<typeof idle>>[number]];
    await inventory.sweep();
    assert.deepEqual(provider.deleted, []);
    assert.equal(await inventory.reserve(inventory.prefix + randomUUID()), false);

    sprite.listSessions = async () => { throw Object.assign(new Error('session endpoint missing'), { statusCode: 404 }); };
    await inventory.sweep();
    assert.equal((await status()).awaitingCleanup, 1);
    assert.deepEqual(provider.deleted, []);

    sprite.listSessions = async () => {
        await redis.set(lease, 'other-cleaner');
        return [];
    };
    await inventory.sweep();
    assert.deepEqual(provider.deleted, []);
    assert.equal(await redis.get(lease), 'other-cleaner');

    await redis.del(lease);
    sprite.listSessions = idle;
    await inventory.sweep();
    await inventory.sweep();
    assert.deepEqual(provider.deleted, [sprite.name]);
    assert.equal((await status()).orphansDeleted, 1);
});

test('release cannot discard a Sprite after losing ownership during restart', async t => {
    const { open, provider, redis, status } = fixture();
    const pool = new SpritePool(provider, await open());
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    provider.created[0].restart = async () => {
        await redis.set(spritePoolKey() + ':lease:' + slot.sprite.name, 'cleaner');
        throw new Error('restart failed');
    };
    await assert.rejects(pool.release(slot), /lease expired/);
    assert.equal(slot.lease?.aborted, true);
    assert.deepEqual(provider.deleted, []);
    assert.equal((await status()).inUse, 1);
});

for (const recovers of [true, false]) {
    test(`ambiguous restart ${recovers ? 'waits for exec then restores' : 'destroys after the probe deadline'}`, async t => {
        const { open, provider } = fixture();
        const pool = new SpritePool(provider, await open());
        t.after(() => pool.close());
        const slot = await pool.acquire(new AbortController().signal);
        const sprite = provider.created[0];
        let restarted = false;
        sprite.restart = async () => { restarted = true; throw new Error('restart outcome unknown'); };
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(!recovers && ms === 60_000 ? 35 : ms));
        const exec = sprite.execFile.bind(sprite);
        let probes = 0;
        sprite.execFile = async (cmd, args, options) => {
            if (cmd === 'cat' && restarted && ++probes === 2 && recovers) sprite.bootId = randomUUID();
            return exec(cmd, args, options);
        };
        await pool.release(slot);
        assert.equal(probes, 2);
        assert.deepEqual(provider.deleted, recovers ? [] : [sprite.name]);
        assert.equal(sprite.events.includes('wipe'), recovers);
    });
}

test('a same-organization replacement token cannot expire a live lease on a Sprite hidden from its provider view', async t => {
    const { start, provider, status } = fixture();
    const owner = await start({}, provider, true);
    await owner.sweep();
    const name = owner.prefix + randomUUID();
    assert.ok(await owner.reserve(name)); await provider.createSprite(name); assert.ok(await owner.phase(name, 'inUse'));
    const restrictedView = new FakeSpriteOrganization();
    const replacement = await start({}, restrictedView, true);
    t.after(async () => { await owner.finish(name, 'gone'); await Promise.all([replacement.close(), owner.close()]); });
    await replacement.sweep();
    assert.equal((await status()).inUse, 1);
    assert.equal(await replacement.reserve(owner.prefix + randomUUID()), false);
    assert.equal(owner.signal(name).aborted, false);
});

test('confirmed external deletion frees an idle reservation even while its owner is alive', async t => {
    const { open, provider, status } = fixture();
    const first = new SpritePool(provider, await open());
    t.after(() => first.close());
    const slot = await first.acquire(new AbortController().signal);
    await first.release(slot);
    await provider.deleteSprite(slot.sprite.name);
    await open();
    assert.equal((await status()).idle, 0);
    assert.equal((await status()).orphansDeleted, 0);
    const next = await first.acquire(new AbortController().signal);
    assert.notEqual(next.sprite.name, slot.sprite.name);
    await first.release(next);
});

test('a Sprite that stays visible briefly after an acknowledged delete (Sprites 2) counts as deleted', async t => {
    const { open, provider, status } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    const remove = provider.deleteSprite.bind(provider);
    const read = provider.getSprite.bind(provider);
    let deleting = 0;
    provider.deleteSprite = async () => { deleting = 2; };
    provider.getSprite = async name => {
        if (deleting > 0 && --deleting === 0) await remove(name);
        return read(name);
    };
    const settle = spriteDeleteSettle.ms;
    spriteDeleteSettle.ms = 5_000;
    t.after(() => { spriteDeleteSettle.ms = settle; });
    await pool.discard(slot.sprite);
    assert.equal((await status()).awaitingCleanup, 0);
    await assert.rejects(read(slot.sprite.name));
});

test('an acknowledged delete that leaves the machine visible keeps its cap slot', async t => {
    const { open, provider, status } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    const remove = provider.deleteSprite.bind(provider);
    provider.deleteSprite = async () => {};
    await assert.rejects(pool.discard(slot.sprite), /still exists/);
    assert.equal((await status()).awaitingCleanup, 1);
    assert.equal(await inventory.reserve(inventory.prefix + randomUUID()), false);
    provider.deleteSprite = remove;
    await remove(slot.sprite.name);
    await inventory.sweep();
    assert.equal((await status()).awaitingCleanup, 0);
});

for (const shared of [false, true]) {
    test(`deleting with a revoked token hides opaque SDK response text (shared pool: ${shared})`, async t => {
        const { open, provider } = fixture();
        const pool = new SpritePool(provider, shared ? await open() : undefined);
        t.after(() => pool.close());
        const slot = await pool.acquire(new AbortController().signal);
        provider.deleteSprite = async () => { throw Object.assign(new Error('opaque-synthetic-sprites-secret-from-sdk'), { statusCode: 403 }); };
        await assert.rejects(pool.discard(slot.sprite), error => error instanceof Error && error.message === 'Could not confirm Sprite deletion' && !error.cause);
    });
}

test('inventory retries do not expose an expired token in a raw provider error', async t => {
    const { open, provider } = fixture();
    const inventory = await open();
    t.after(() => inventory.close());
    await inventory.sweep();
    provider.listAllSprites = async () => { throw Object.assign(new Error('opaque-synthetic-sprites-secret-from-sdk'), { statusCode: 403 }); };
    await assert.rejects(inventory.sweep(), error => error instanceof Error && error.message === 'Could not list Sprites with the configured token' && !error.cause);
    for (const name of ['AbortError', 'TimeoutError']) {
        let attempts = 0;
        provider.listAllSprites = async () => { attempts++; throw Object.assign(new Error('opaque-synthetic-sprites-secret-from-sdk'), { name }); };
        await assert.rejects(inventory.sweep(), error => error instanceof Error && error.name === name && !error.message.includes('opaque') && !error.cause);
        assert.equal(attempts, 1, 'aborted or timed-out provider calls must not retry');
    }
});

test('different deployments in one provider organization and Redis database have separate inventories', async t => {
    const { redis, provider } = fixture();
    const first = await SpriteInventory.open(provider, { DATA_DIR: data, PROPR_INSTANCE_ID: 'one' }, redis);
    await first.sweep();
    const foreign = await provider.createSprite(first.prefix + randomUUID());
    foreign.createdAt = new Date(1);
    const second = await SpriteInventory.open(provider, { DATA_DIR: data, PROPR_INSTANCE_ID: 'two' }, redis);
    await second.sweep();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
    await second.sweep();
    assert.notEqual(first.prefix, second.prefix);
    assert.deepEqual(provider.deleted, []);
    assert.equal(await redis.hlen(spritePoolKey('two') + ':runners'), 0);
    await first.sweep();
    assert.deepEqual(provider.deleted, [foreign.name]);
});

test('a fresh installation in a shared Sprites organization can start with a distinct instance ID', async t => {
    const { start, provider, redis } = fixture();
    for (const name of [
        'propr-1111111111111111-one', 'propr-1111111111111111-two',
        'propr-2222222222222222-one', 'propr-3333333333333333-one', 'propr-4444444444444444-one',
        'propr-unrelated',
    ]) await provider.createSprite(name);

    await assert.rejects(start(), {
        message: 'Cannot initialize a Sprite deployment marker. '
            + 'Found Sprites with an unknown deployment marker in this organization '
            + '(5 total, example prefixes propr-1111111111111111-, propr-2222222222222222-, propr-3333333333333333-). '
            + 'Set a distinct PROPR_INSTANCE_ID for this installation, or delete those Sprites with sprite destroy <name> if they are orphans from a removed installation.',
    });
    assert.equal(await redis.get(spritePoolKey() + ':deployment'), null);

    const inventory = await start({ PROPR_INSTANCE_ID: 'second-installation' });
    t.after(() => inventory.close());
    await inventory.sweep();
    assert.ok(provider.created.every(sprite => !sprite.name.startsWith(inventory.prefix)));
    assert.deepEqual(provider.deleted, []);
});

test('an open inventory rebuilds lost Redis state before admitting another machine', async t => {
    const { open, provider, redis, status } = fixture();
    const inventory = await open();
    const name = inventory.prefix + randomUUID();
    const next = inventory.prefix + randomUUID();
    assert.ok(await inventory.reserve(name));
    const key = spritePoolKey();
    await redis.del(key + ':runners');
    assert.equal(await inventory.reserve(next), false, 'surviving lease covers an in-flight create');
    await provider.createSprite(name);
    await redis.del(key + ':runners');
    assert.ok(await inventory.phase(name, 'inUse'));
    assert.equal((await status()).inUse, 1);
    await redis.flushdb();
    assert.deepEqual(await inventory.reserve(next), { retryAt: Number(await redis.hget(key, 'recoverAfter')) * 1000 });
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
    assert.equal(await inventory.reserve(next), false);
    assert.equal((await status()).awaitingCleanup, 1);
    assert.equal(await redis.get(key + ':deployment'), inventory.prefix.slice(6, -1));
    await redis.hdel(key, 'cap', 'orphansDeleted');
    assert.equal(await inventory.reserve(next), false);
    assert.equal((await status()).cap, 1);
    assert.equal(await redis.hget(key, 'orphansDeleted'), '0');
    await provider.deleteSprite(name);
    await inventory.sweep();
    assert.ok(await inventory.reserve(next));
    await inventory.finish(next, 'gone');
});

for (const loss of ['flush', 'flush on re-install', 'runners and lease', 'lease'] as const) {
    test(`recovery after losing ${loss} fences competing creates until a fresh listing`, async t => {
        const { open, start, redis, provider } = fixture();
        const reinstall = loss === 'flush on re-install';
        const instanceId = reinstall ? 'pooled-workers' : undefined;
        const firstInventory = reinstall ? await start({ PROPR_INSTANCE_ID: instanceId }) : await open();
        if (reinstall) {
            await firstInventory.sweep();
            t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
            await firstInventory.sweep();
        }
        const first = new SpritePool(provider, firstInventory);
        t.after(() => first.close());
        const started = Promise.withResolvers<string>();
        const resume = Promise.withResolvers<void>();
        const create = provider.createSprite.bind(provider);
        provider.createSprite = async name => {
            started.resolve(name);
            await resume.promise;
            return create(name);
        };
        const checkout = first.acquire(new AbortController().signal);
        const name = await started.promise;
        const key = spritePoolKey(instanceId);
        if (loss === 'flush' || reinstall) await redis.flushall();
        else if (loss === 'lease') await redis.del(key + ':lease:' + name);
        else await redis.del(key + ':runners', key + ':lease:' + name);
        const second = reinstall
            ? await start({ PROPR_INSTANCE_ID: instanceId, DATA_DIR: mkdtempSync(path.join(data, 'new-')) })
            : await open();
        t.after(() => second.close());
        await second.sweep();
        assert.equal(second.prefix, firstInventory.prefix);
        const next = second.prefix + randomUUID();
        const deadline = loss === 'lease' ? 'create:' + name : 'recoverAfter';
        const retryAt = Number(await redis.hget(key, deadline)) * 1000;
        const blocked = loss === 'lease' ? false : { retryAt };
        assert.ok(retryAt >= Date.now() + 120_000);
        assert.deepEqual(await second.reserve(next), blocked);
        assert.deepEqual(await second.reserve(next, true), blocked);
        const failed = assert.rejects(checkout);
        // Cancel the original checkout before its uninterruptible request materializes.
        const closing = first.close();
        resume.resolve();
        await Promise.all([failed, closing]);
        assert.deepEqual(provider.created.map(sprite => sprite.name), [name]);
        if (reinstall) t.mock.timers.tick(175_000);
        else t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
        await second.sweep();
        assert.equal(await second.reserve(next), false);
        assert.equal(await redis.hget(key + ':runners', name), 'orphan');
        await provider.deleteSprite(name);
        await second.sweep();
        assert.ok(await second.reserve(next));
        await second.finish(next, 'gone');
    });
}

for (const activity of ['reserve', 'heartbeat'] as const) {
    test(`a running worker restores its marker on ${activity} after FLUSHALL`, async t => {
        const { open, start, redis, provider } = fixture();
        const first = await open();
        t.after(() => first.close());
        const name = first.prefix + randomUUID();
        await first.reserve(name);
        await provider.createSprite(name);
        const markerKey = spritePoolKey() + ':deployment';
        const join = () => start({ DATA_DIR: mkdtempSync(path.join(data, 'new-')) });
        await redis.flushall();
        await assert.rejects(join(), /Sprites with an unknown deployment marker in this organization \(1 total,/);
        assert.equal(await redis.get(markerKey), null);

        if (activity === 'reserve') {
            // Isolate restoration from the snapshot fallback.
            const list = t.mock.method(provider, 'listAllSprites', async () => { throw new Error('Unexpected listing'); });
            assert.deepEqual(await first.reserve(first.prefix + randomUUID()),
                { retryAt: Number(await redis.hget(spritePoolKey(), 'recoverAfter')) * 1000 });
            assert.equal(list.mock.callCount(), 0);
            list.mock.restore();
        } else {
            const renewed = Promise.withResolvers<void>();
            const evaluate = redis.eval.bind(redis);
            t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
                const result = await evaluate(...args);
                if (args.at(-1) === 'renew') renewed.resolve();
                return result;
            });
            t.mock.timers.enable({ apis: ['setInterval'] });
            first.start(async () => {});
            t.mock.timers.tick(5000);
            await renewed.promise;
        }
        assert.equal(await redis.get(markerKey), first.prefix.slice(6, -1));
        const second = await join();
        t.after(() => second.close());
        await second.sweep();
        assert.equal(second.prefix, first.prefix);
        assert.deepEqual(await second.reserve(second.prefix + randomUUID()),
            { retryAt: Number(await redis.hget(spritePoolKey(), 'recoverAfter')) * 1000 });
        await first.finish(name, 'abandon');
    });
}

test('reserve restores the marker even when capacity metadata survives', async t => {
    const { open, redis } = fixture();
    const inventory = await open();
    t.after(() => inventory.close());
    const markerKey = spritePoolKey() + ':deployment';
    await redis.del(markerKey);
    const name = inventory.prefix + randomUUID();
    assert.ok(await inventory.reserve(name));
    assert.equal(await redis.get(markerKey), inventory.prefix.slice(6, -1));
    await inventory.finish(name, 'gone');
});

test('a delayed holder cannot dispatch a create after its original send budget', async t => {
    const { open, provider, redis } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const reserve = inventory.reserve.bind(inventory);
    t.mock.method(inventory, 'reserve', async (name: string) => {
        const reserved = await reserve(name);
        now += 45_000;
        assert.ok(await inventory.phase(name, 'provisioning'));
        await redis.flushdb();
        now += 10_000;
        return reserved;
    });
    await assert.rejects(pool.acquire(new AbortController().signal), /expired before create/);
    assert.deepEqual(provider.created, []);
});

test('a listing started before Redis loss cannot publish stale capacity', async t => {
    const { open, provider, redis } = fixture();
    const inventory = await open();
    await redis.hdel(spritePoolKey(), 'size'); // Force recovery to take a snapshot.
    await inventory.sweep();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
    const list = provider.listAllSprites.bind(provider);
    let first = true;
    provider.listAllSprites = async () => {
        const listed = await list();
        if (first) {
            first = false;
            await provider.createSprite(inventory.prefix + randomUUID());
            await redis.flushdb();
        }
        return listed;
    };
    assert.equal(await inventory.reserve(inventory.prefix + randomUUID()), false);
    assert.equal(first, false);
    assert.equal(await redis.hget(spritePoolKey(), 'size'), null);
});

test('a legacy deployment retains its marker and reservations across migration and Redis loss', async t => {
    const { provider, redis } = fixture();
    const env = { DATA_DIR: data, PROPR_INSTANCE_ID: 'migrating', PROPR_SPRITES_MAX: '1' };
    const key = spritePoolKey(env.PROPR_INSTANCE_ID);
    const marker = '0123456789abcdef';
    const name = 'propr-' + marker + '-' + randomUUID();
    const open = () => SpriteInventory.open(provider, env, redis);
    await redis.set(key + ':deployment', marker);
    await redis.hset(key, 'cap', '1', 'orphansDeleted', '3', name, 'inUse');
    await redis.set(key + ':lease:' + name, 'legacy-owner');
    const sprite = await provider.createSprite(name);
    const before = await open();
    await before.sweep();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
    await before.sweep();
    assert.equal(await redis.hget(key + ':runners', name), 'inUse');
    assert.equal(await redis.hget(key, 'orphansDeleted'), '3');
    await redis.flushdb();
    const after = await open();
    assert.equal(after.prefix, before.prefix);
    assert.deepEqual(await after.reserve(after.prefix + randomUUID()),
        { retryAt: Number(await redis.hget(key, 'recoverAfter')) * 1000 });
    sprite.createdAt = new Date(1);
    t.mock.timers.tick(175_000);
    await after.sweep();
    assert.deepEqual(provider.deleted, [name]);
});

test('reservation and renewal acknowledgements cannot grant authority beyond their send-time budget', async t => {
    const { open, redis } = fixture();
    const inventory = await open();
    const name = inventory.prefix + randomUUID();
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const evaluate = redis.eval.bind(redis);
    let lag = true;
    t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
        const result = await evaluate(...args);
        if (lag && result === 1) now += 179_000;
        return result;
    });
    await assert.rejects(inventory.reserve(name), /expired/);
    assert.equal(await redis.get(spritePoolKey() + ':lease:' + name), null);
    lag = false;
    assert.ok(await inventory.reserve(name));
    const signal = inventory.signal(name);
    lag = true;
    assert.equal(await inventory.phase(name, 'inUse'), false);
    assert.ok(signal.aborted);
    assert.ok(await redis.get(spritePoolKey() + ':lease:' + name));
});

for (const phase of ['idle', 'inUse'] as const) {
    test('a persistent ' + phase + ' phase failure discards under verified ownership', async t => {
        const { open, provider, redis } = fixture();
        const pool = new SpritePool(provider, await open());
        t.after(() => pool.close());
        const evaluate = redis.eval.bind(redis);
        let attempts = 0;
        t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
            if (args.at(-1) === phase) {
                await evaluate(...args); // Applied, but the acknowledgement was lost.
                attempts++;
                throw new Error('Redis disconnected');
            }
            return evaluate(...args);
        });
        const checkout = pool.acquire(new AbortController().signal);
        await assert.rejects(phase === 'idle' ? checkout.then(slot => pool.release(slot)) : checkout, /Redis disconnected/);
        assert.equal(attempts, 3);
        assert.deepEqual(provider.deleted, [provider.created[0].name]);
        assert.equal(await redis.hlen(spritePoolKey() + ':runners'), 0);
    });
}

test('lost reservation and phase replies retry the same Sprite at a cap of one', async t => {
    const { open, provider, redis } = fixture();
    const pool = new SpritePool(provider, await open());
    t.after(() => pool.close());
    const evaluate = redis.eval.bind(redis);
    const lost = new Set<string>();
    t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
        const result = await evaluate(...args);
        if (args[1] === 2) return result; // Snapshot publication.
        const operation = args[1] === 6 ? 'reserve' : String(args.at(-1));
        if (result === 1 && !lost.has(operation)) {
            lost.add(operation);
            throw new Error('reply lost');
        }
        return result;
    });
    const slot = await pool.acquire(AbortSignal.timeout(5000));
    await pool.release(slot);
    assert.equal(provider.created.length, 1);
    assert.deepEqual([...lost], ['reserve', 'inUse', 'idle']);
});

test('a phase replay after lease takeover leaves the new owner in control', async t => {
    const { open, redis, provider } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    const evaluate = redis.eval.bind(redis);
    const lease = spritePoolKey() + ':lease:' + slot.sprite.name;
    t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
        const result = await evaluate(...args);
        if (result === 1 && args.at(-1) === 'idle') {
            await redis.set(lease, 'cleaner');
            throw new Error('lost reply');
        }
        return result;
    });
    await pool.release(slot);
    assert.ok(slot.lease?.aborted);
    assert.equal(await redis.get(lease), 'cleaner');
    assert.deepEqual(provider.deleted, []);
});

test('the holder timer subtracts Redis round-trip time from a successful renewal', async t => {
    const { open, redis } = fixture();
    const inventory = await open();
    const name = inventory.prefix + randomUUID();
    let now = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', () => now);
    const advance = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
    assert.ok(await inventory.reserve(name));
    const signal = inventory.signal(name);
    advance(60_000);
    const evaluate = redis.eval.bind(redis);
    t.mock.method(redis, 'eval', async (...args: Parameters<typeof evaluate>) => {
        const result = await evaluate(...args);
        advance(30_000);
        return result;
    });
    assert.ok(await inventory.phase(name, 'inUse'));
    advance(139_999);
    assert.equal(signal.aborted, false);
    advance(1);
    assert.ok(signal.aborted);
});

test('open returns during a blocked startup listing and tolerates reservations racing its publication', { timeout: 3000 }, async () => {
    const { provider, start, open } = fixture();
    const existing = await open();
    const held = existing.prefix + randomUUID();
    assert.ok(await existing.reserve(held));
    const listing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const list = provider.listAllSprites.bind(provider);
    provider.listAllSprites = async () => {
        const snapshot = await list();
        listing.resolve();
        await resume.promise;
        return snapshot;
    };
    const opening = start();
    await listing.promise;
    const worker = await opening;
    await existing.finish(held, 'gone');
    resume.resolve();
    await worker.sweep();
    const next = worker.prefix + randomUUID();
    assert.ok(await worker.reserve(next));
    await worker.finish(next, 'gone');
    await Promise.all([existing.close(), worker.close()]);
});

test('concurrent reservations fill an initialized empty pool without listing Sprites', async t => {
    const { start, provider } = fixture();
    const inventory = await start({ PROPR_SPRITES_MAX: '2' });
    await inventory.sweep();
    const list = t.mock.method(provider, 'listAllSprites');
    const names = [inventory.prefix + randomUUID(), inventory.prefix + randomUUID()];
    assert.deepEqual(await Promise.all(names.map(name => inventory.reserve(name))), [true, true]);
    assert.equal(list.mock.callCount(), 0);
    await Promise.all(names.map(name => inventory.finish(name, 'gone')));
    await inventory.close();
});

test('a stalled first admission times out and releases a late reservation without creating', async t => {
    const { open, provider, status } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const resume = Promise.withResolvers<void>();
    const reserve = inventory.reserve.bind(inventory);
    t.mock.method(inventory, 'reserve', async (name: string) => { await resume.promise; return reserve(name); });
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const checkout = pool.acquire(new AbortController().signal);
    deadline.abort(new DOMException('expired', 'TimeoutError'));
    await assert.rejects(checkout, /No Sprite available/);
    resume.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await status()).provisioning, 0);
    assert.deepEqual(provider.created, []);
});

test('an acknowledged reservation survives the deadline and a rejected checkout frees its slot', async t => {
    const { open, provider } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    const reserve = inventory.reserve.bind(inventory);
    const phase = inventory.phase.bind(inventory);
    let rejectFirst = true;
    t.mock.method(inventory, 'phase', async (...args: Parameters<typeof phase>) => {
        if (rejectFirst) { rejectFirst = false; return false; }
        return phase(...args);
    });
    t.mock.method(inventory, 'reserve', (name: string) => {
        if (!rejectFirst) now += inventory.queueMinutes * 60_000 + 1;
        return reserve(name);
    });
    const slot = await pool.acquire(new AbortController().signal);
    assert.deepEqual(provider.deleted, [provider.created[0].name]);
    assert.equal(slot.sprite.name, provider.created[1].name);
    await pool.release(slot);
});

test('capacity deadline uses configured minutes and never sends a create', async t => {
    const { start, provider } = fixture();
    const inventory = await start({ PROPR_SPRITES_QUEUE_TIMEOUT: '1' });
    await inventory.sweep();
    const held = inventory.prefix + randomUUID();
    assert.ok(await inventory.reserve(held));
    const pool = new SpritePool(provider, inventory);
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    await assert.rejects(pool.acquire(new AbortController().signal, () => { now += 60_001; }),
        /No Sprite available after waiting 1m for capacity/);
    assert.deepEqual(provider.created, []);
    await inventory.finish(held, 'gone');
    await pool.close();
});

test('a Redis reset holds every slot and checkout fails if the fence persists after the wait', async t => {
    const { start, provider, redis } = fixture();
    const inventory = await start({ PROPR_SPRITES_MAX: '2', PROPR_SPRITES_QUEUE_TIMEOUT: '1' });
    await inventory.sweep();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const now = Date.UTC(2026, 10, 29, 12);
    t.mock.timers.enable({ apis: ['Date'], now });
    await redis.flushall();
    let performanceNow = performance.now();
    t.mock.method(performance, 'now', () => performanceNow);
    const messages: string[] = [];
    await assert.rejects(pool.acquire(new AbortController().signal, { onWaiting(message) {
        messages.push(message);
        // Simulate the local recovery wait elapsing while Redis still reports the same fence.
        performanceNow += 171_000;
    } }), { message: 'Sprite capacity is still recovering from a Redis reset. Try again shortly.' });
    assert.deepEqual(messages, [
        'Waiting for Sprite capacity (up to 171 s)…',
    ]);
    assert.deepEqual(provider.created, []);
    t.mock.timers.tick(171_000);
    const slot = await pool.acquire(new AbortController().signal);
    assert.equal(provider.created.length, 1);
    await pool.discard(slot.sprite);
});

for (const login of [false, true]) {
    const kind = login ? 'login' : 'task';
    for (const target of [1, 2] as const) {
        test(`${kind} rechecks the version after Redis recovery and retries for v${target}`, async t => {
            const { open, provider } = fixture();
            const inventory = await open();
            const reserve = t.mock.method(inventory, 'reserve');
            reserve.mock.mockImplementationOnce(async () => ({ retryAt: Date.now() }));
            const finish = t.mock.method(inventory, 'finish');
            let version: 1 | 2 = target === 1 ? 2 : 1;
            provider.loadVersion = async () => version;
            provider.setup = sprite => Object.assign(sprite, { client: { baseURL: 'https://test.invalid', token: 'fixture' } });
            t.mock.method(globalThis, 'fetch', async (url: string) => {
                if (url.endsWith('/checkpoint')) return new Response('{"type":"info","data":"  ID: v1"}\n{"type":"complete","data":"checkpoint created"}\n');
                if (url.endsWith('/restore')) return Response.json({ type: 'complete' });
                return Response.json({ name: provider.created[0].name, backend: version === 2 ? 'sprites_2' : 'sprites_1' });
            });
            const pool = new SpritePool(provider, inventory);
            t.after(() => pool.close());
            const slot = await pool.acquire(AbortSignal.timeout(5000), { onWaiting(_, reason) {
                assert.equal(reason, 'recovery');
                version = target;
            } }, undefined, { login });
            assert.equal(slot.version, target);
            const unused = reserve.mock.calls[0].arguments[0];
            assert.deepEqual(finish.mock.calls.map(call => call.arguments), [[unused, 'gone']]);
            assert.notEqual(slot.sprite.name, unused);
            assert.deepEqual(provider.created.map(sprite => sprite.name), [slot.sprite.name]);
            await pool.discard(slot.sprite);
        });
    }

    for (const abort of [false, true]) {
        test(`${kind} frees its reservation once when the version recheck ${abort ? 'is cancelled' : 'fails'}`, { timeout: 5000 }, async t => {
            const { open, provider, status } = fixture();
            const inventory = await open();
            const reserve = t.mock.method(inventory, 'reserve');
            const finish = t.mock.method(inventory, 'finish');
            const controller = new AbortController();
            provider.loadVersion = async () => {
                if (!reserve.mock.callCount()) return 1;
                if (!abort) throw new Error('version unavailable');
                controller.abort(new Error('cancelled'));
                return new Promise<never>(() => {});
            };
            const pool = new SpritePool(provider, inventory);
            t.after(() => pool.close());
            await assert.rejects(pool.acquire(controller.signal, undefined, undefined, { login }), abort ? /cancelled/ : /version unavailable/);
            assert.deepEqual(finish.mock.calls.map(call => call.arguments), [[reserve.mock.calls[0].arguments[0], 'gone']]);
            assert.equal((await status()).provisioning, 0);
            assert.deepEqual(provider.created, []);
        });
    }
}

test('a pre-dispatch failure immediately frees the reservation', async t => {
    const { open, provider, status } = fixture();
    const inventory = await open();
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    t.mock.method(inventory, 'checkCreate', () => { throw new Error('expired before create'); });
    await assert.rejects(pool.acquire(new AbortController().signal), /expired before create/);
    assert.deepEqual(provider.created, []);
    assert.equal((await status()).provisioning, 0);
    const next = inventory.prefix + randomUUID();
    assert.ok(await inventory.reserve(next));
    await inventory.finish(next, 'gone');
});

test('a second restart can recover a reachable Sprite when the first request had no effect', async t => {
    const { open, provider } = fixture();
    const pool = new SpritePool(provider, await open());
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    const sprite = provider.created[0];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 60_000 ? 50 : ms));
    let requests = 0;
    sprite.restart = async () => {
        if (++requests === 1) return new Promise<void>(resolve => setTimeout(resolve, 300));
        sprite.bootId = randomUUID();
        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    };
    await pool.release(slot);
    assert.equal(requests, 2);
    assert.deepEqual(provider.deleted, []);
    assert.ok(sprite.events.includes('wipe'));
});

test('a stalled initial boot ID probe falls back to post-restart uptime', async t => {
    const { open, provider } = fixture();
    const pool = new SpritePool(provider, await open());
    t.after(() => pool.close());
    const slot = await pool.acquire(new AbortController().signal);
    const sprite = provider.created[0];
    const exec = sprite.execFile.bind(sprite);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 5000 ? 35 : ms));
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    sprite.restart = async () => { now += 10_000; throw new Error('restart outcome unknown'); };
    sprite.execFile = async (cmd, args, options) => {
        if (args[0] === '/proc/sys/kernel/random/boot_id') {
            await new Promise(resolve => setTimeout(resolve, 150));
            throw new Error('probe timed out');
        }
        if (args[0] === '/proc/uptime') return { exitCode: 0, stdout: '3.50 2.00', stderr: '' };
        return exec(cmd, args, options);
    };
    await pool.release(slot);
    assert.deepEqual(provider.deleted, []);
    assert.ok(sprite.events.includes('wipe'));
});

test('a new marker file cannot bypass the flush fence when the provider still has marked Sprites', async t => {
    const { provider, start, redis } = fixture();
    const env = { PROPR_INSTANCE_ID: 'reinstalled' };
    const first = await start(env);
    await first.sweep();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 175_000 });
    await first.sweep();
    await provider.createSprite(first.prefix + randomUUID());
    await first.close();
    await redis.flushdb();
    const second = await start({ ...env, DATA_DIR: mkdtempSync(path.join(data, 'new-')) });
    await second.sweep();
    assert.equal(second.prefix, first.prefix);
    const key = spritePoolKey(env.PROPR_INSTANCE_ID);
    const retryAt = Number(await redis.hget(key, 'recoverAfter')) * 1000;
    assert.ok(retryAt > Date.now() + 170_000);
    assert.deepEqual(await second.reserve(second.prefix + randomUUID()), { retryAt });
    t.mock.timers.tick(175_000);
    await second.sweep();
    assert.equal(await redis.hlen(key + ':runners'), 1);
    await second.close();
});

test('abort, timeout and lease expiry stop inventory retries', async t => {
    const { open, redis } = fixture();
    const inventory = await open();
    const name = inventory.prefix + randomUUID();
    assert.ok(await inventory.reserve(name));
    const original = redis.eval.bind(redis);
    const errors = [new DOMException('cancelled', 'AbortError'), new DOMException('timed out', 'TimeoutError'),
        inventory.signal('unowned').reason];
    let calls = 0;
    t.mock.method(redis, 'eval', async (...args: Parameters<typeof original>) => {
        if (args.at(-1) === 'inUse') {
            throw errors[calls++];
        }
        return original(...args);
    });
    for (const error of errors) await assert.rejects(inventory.phase(name, 'inUse'), err => err === error);
    assert.equal(calls, errors.length);
    await inventory.finish(name, 'gone');
});

const packageSet = (key: string, lock = '{}') => ({
    registry: 'https://registry.npmjs.org',
    servers: [{ key: key.repeat(40), package: 'propr-fixture-mcp', version: '1.0.0', integrity: 'sha512-fixture', entry: 'bin/server.js', packageJson: '{}', lock }],
});

test('idle Sprites are kept per package server set; at the cap the least recently used other set is evicted', async t => {
    for (const cap of ['1', '2']) {
        const { start, provider } = fixture();
        const inventory = await start({ PROPR_SPRITES_MAX: cap });
        await inventory.sweep();
        const pool = new SpritePool(provider, inventory);
        t.after(() => pool.close());
        const signal = new AbortController().signal;
        const run = async (packages?: ReturnType<typeof packageSet>) => {
            const slot = await pool.acquire(signal, undefined, packages);
            await pool.release(slot);
            return slot.sprite.name;
        };
        const a = await run(packageSet('a'));
        const b = await run();
        if (cap === '1') {
            // No room for a second Sprite: the idle one built for the other set makes room.
            assert.deepEqual(provider.deleted, [a]);
            assert.equal(await run(packageSet('a')) === a, false);
            assert.deepEqual(provider.deleted, [a, b]);
        } else {
            // A, B, A, B: each set reuses its own warm Sprite.
            assert.equal(await run(packageSet('a')), a);
            assert.equal(await run(), b);
            assert.equal(provider.created.length, 2);
            assert.deepEqual(provider.deleted, []);
        }
    }
});

test('a switch preserves an active lease and provisions its failed-reset replacement with the new version', { timeout: 10_000 }, async t => {
    const { provider, open, status } = fixture();
    let version: 1 | 2 = 1;
    provider.loadVersion = async () => version;
    const pool = new SpritePool(provider, await open());
    t.after(() => pool.close());
    const signal = AbortSignal.timeout(10_000);
    const first = await pool.acquire(signal);
    version = 2;
    assert.equal(first.lease?.aborted, false);
    assert.equal((await status()).inUse, 1);
    assert.deepEqual(provider.deleted, []);

    provider.created[0].failWipe = true;
    const checked = Promise.withResolvers<void>();
    provider.setup = sprite => Object.assign(sprite, { client: { baseURL: 'https://test.invalid', token: 'fixture' } });
    t.mock.method(globalThis, 'fetch', async () => {
        checked.resolve();
        return Response.json({ backend: 'sprites_1' });
    });
    await pool.release(first);
    await checked.promise;
    assert.deepEqual(provider.created[0].events.slice(-2), ['restart', 'wipe']);
    assert.equal(provider.deleted[0], first.sprite.name);
    assert.equal(provider.created.length, 2);
    assert.equal(provider.created[1].events.length, 0, 'replacement must pass the v2 backend check before provisioning');
});

test('a failed version read after speculative reservation releases capacity without creating a replacement', async t => {
    const { provider, open, status } = fixture();
    const inventory = await open();
    const reserve = t.mock.method(inventory, 'reserve');
    const finish = t.mock.method(inventory, 'finish');
    provider.loadVersion = async () => {
        if (reserve.mock.calls.at(-1)?.arguments[1]) throw new Error('version unavailable');
        return 1;
    };
    const pool = new SpritePool(provider, inventory);
    t.after(() => pool.close());
    const slot = await pool.acquire(AbortSignal.timeout(5000));
    provider.created[0].failWipe = true;
    await pool.release(slot);
    const [replacement, speculative] = reserve.mock.calls[1].arguments;
    assert.equal(speculative, true);
    assert.deepEqual(finish.mock.calls.map(call => call.arguments), [[slot.sprite.name, 'gone'], [replacement, 'gone']]);
    assert.equal((await status()).provisioning, 0);
    assert.equal(provider.created.length, 1);
});

test('a background replacement is provisioned with the package servers of the Sprite it replaces', async t => {
    const provider = new FakeSpriteOrganization();
    const pool = new SpritePool(provider);
    t.after(() => pool.close());
    const signal = new AbortController().signal;
    const first = await pool.acquire(signal, undefined, packageSet('a'));
    provider.created[0].failWipe = true;
    await pool.release(first);
    assert.deepEqual(provider.deleted, [first.sprite.name]);
    // A run with another set does not take the replacement built for set A.
    const other = await pool.acquire(signal);
    assert.equal(other.packageServersDigest, 'none');
    const replacement = await pool.acquire(signal, undefined, packageSet('a'));
    assert.equal(replacement.packageServersDigest, first.packageServersDigest);
    assert.equal(typeof replacement.packageServerInstallMs, 'number', 'the replacement installed set A');
    assert.equal(provider.created.length, 3);
    await pool.release(other);
    await pool.release(replacement);
});

test('a warm Sprite is not reused when the package server lock changed under the same cache key', async t => {
    const provider = new FakeSpriteOrganization();
    const pool = new SpritePool(provider);
    t.after(() => pool.close());
    const signal = new AbortController().signal;
    // The worker install was rebuilt: same package, version and integrity, but a dependency resolved to another version.
    const l1 = packageSet('a', JSON.stringify({ packages: { 'node_modules/dep': { version: '1.0.0' } } }));
    const l2 = packageSet('a', JSON.stringify({ packages: { 'node_modules/dep': { version: '1.1.0' } } }));
    assert.equal(l1.servers[0].key, l2.servers[0].key);
    const first = await pool.acquire(signal, undefined, l1);
    await pool.release(first);
    const second = await pool.acquire(signal, undefined, l2);
    assert.notEqual(second.sprite.name, first.sprite.name, 'the warm Sprite holding the old lock is not handed out');
    assert.notEqual(second.packageServersDigest, first.packageServersDigest);
    assert.equal(second.packages, l2, 'the new Sprite installs the current lock');
    // A background replacement for the new Sprite keeps the new lock, and the old Sprite stays with the old one.
    provider.created.find(sprite => sprite.name === second.sprite.name)!.failWipe = true;
    await pool.release(second);
    const replacement = await pool.acquire(signal, undefined, l2);
    assert.notEqual(replacement.sprite.name, first.sprite.name);
    assert.equal(replacement.packageServersDigest, second.packageServersDigest);
    assert.equal(replacement.packages, l2);
    await pool.release(replacement);
    assert.equal((await pool.acquire(signal, undefined, l1)).sprite.name, first.sprite.name);
});

test('a warm Sprite is reused only when both its runtime packages and its package servers match', async t => {
    const { start, provider } = fixture();
    const inventory = await start({ PROPR_SPRITES_MAX: '3' });
    await inventory.sweep();
    let packages = ['postgresql-client'];
    const pool = new SpritePool(provider, inventory, async () => packages);
    t.after(() => pool.close());
    const signal = new AbortController().signal;
    const run = async (servers?: ReturnType<typeof packageSet>) => {
        const slot = await pool.acquire(signal, undefined, servers);
        await pool.release(slot);
        return slot;
    };
    const a = await run(packageSet('a'));
    const b = await run();
    // Same runtime packages: each package server set keeps its own warm Sprite.
    assert.equal((await run(packageSet('a'))).sprite.name, a.sprite.name);
    assert.equal((await run()).sprite.name, b.sprite.name);
    assert.equal(provider.created.length, 2);
    // Same package servers, other runtime packages: no reuse, and the superseded Sprites are retired.
    packages = ['jq'];
    const fresh = await run(packageSet('a'));
    assert.notEqual(fresh.sprite.name, a.sprite.name);
    assert.equal(fresh.packageServersDigest, a.packageServersDigest);
    assert.notEqual(fresh.packagesDigest, a.packagesDigest);
    await pool.close();
    assert.ok(provider.deleted.includes(a.sprite.name) && provider.deleted.includes(b.sprite.name));
});

test('the Fly launch wizard shows the Sprite name prefix the inventory uses, fresh and persisted', async () => {
    const { spritesNamePrefix } = await import('../src/flyLaunch/runtimeValidation.ts');
    const { redis, provider } = fixture();
    const dir = mkdtempSync(path.join(data, 'wizard-prefix-'));
    // Before the control plane ever ran: the wizard derives it from the instance id alone.
    const shown = spritesNamePrefix('propr-dash', dir);
    const inventory = await SpriteInventory.open(provider, { DATA_DIR: dir, PROPR_INSTANCE_ID: 'propr-dash' }, redis);
    assert.equal(shown, inventory.prefix);
    assert.match(shown, /^propr-[0-9a-f]{16}-$/);
    // A marker persisted on the volume (here a different one) wins in both.
    const other = mkdtempSync(path.join(data, 'wizard-prefix-'));
    const first = await SpriteInventory.open(provider, { DATA_DIR: other }, new Redis({ port: port++ }));
    const persisted = readdirSync(other).find(name => name.startsWith('sprites-deployment-'))!;
    const marker = readFileSync(path.join(other, persisted), 'utf8').trim();
    assert.equal(first.prefix, `propr-${marker}-`);
    const instanceFile = path.join(other, `sprites-deployment-${shown.slice(6, -1)}`);
    writeFileSync(instanceFile, marker);
    assert.equal(spritesNamePrefix('propr-dash', other), `propr-${marker}-`);
    const restored = await SpriteInventory.open(provider, { DATA_DIR: other, PROPR_INSTANCE_ID: 'propr-dash' }, new Redis({ port: port++ }));
    assert.equal(restored.prefix, `propr-${marker}-`);
});

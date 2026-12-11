import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import Redis from 'ioredis-mock';
import { spritePoolKey } from '@propr/shared';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.ts';
import { AgentRunInterruptedBeforeStartError } from '../packages/core/src/agents/runtime/remoteRunStop.ts';
import { WORKSPACE_TRANSPORT_SCRIPT } from '../packages/core/src/git/workspaceTransportScript.ts';
import { createRedisSpriteRemovalFence } from '../packages/api/services/spriteRemovalFence.ts';
import { FakeSpriteOrganization } from './helpers/fakeSprites.ts';

after(closeConnection);

/**
 * Issue #4207: whatever way a Sprite run ends, its pool checkout is given back. The runner
 * returns to `idle`, Remove Sprites sees nothing busy, and no lease is left renewing once
 * the pool closes.
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-run-lease-'));
after(() => fs.rmSync(data, { recursive: true, force: true }));
let port = 9400;
const token = 'test-org-secret';
const noPackages = async () => [];

function fixture(t: TestContext) {
    const provider = new FakeSpriteOrganization();
    const redis = new Redis({ port: port++ });
    const env = { DATA_DIR: fs.mkdtempSync(path.join(data, 'install-')), PROPR_SPRITES_TOKEN: token };
    // Short bounds so a run nobody releases is given back within the test.
    const runtime = new SpritesRuntime(provider, env, redis, noPackages);
    runtime.retention = { unreleasedMs: 50, retainedMs: 150 };
    t.after(() => runtime.close());
    const spec = new AgentRunSpecBuilder({
        name: 'test', stdin: true, agentType: 'antigravity', image: 'test', network: agentRunNetwork('bridge'), user: '0:0',
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'unused', baseRef: 'base', baseCommit: 'unused', branch: 'test', resultDir: '/tmp/propr-workspace-result', script: WORKSPACE_TRANSPORT_SCRIPT } },
    }).command('agy', '--version').build();
    const runners = spritePoolKey() + ':runners';
    const leases = async () => (await redis.keys(spritePoolKey() + ':lease:*')).sort();
    // The API's node-redis client over the same store, as Settings → Remove Sprites uses it.
    const fence = createRedisSpriteRemovalFence({
        eval: (script, options) => redis.eval(script, options.keys.length, ...options.keys, ...options.arguments),
    }, {});
    const phases = () => redis.hgetall(runners);
    async function until(condition: () => Promise<boolean>) {
        while (!await condition()) {
            t.signal.throwIfAborted();
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }
    /** The run's Sprite went back to the pool: idle, not busy for removal, and no lease left once the pool closes. */
    async function assertReleased() {
        assert.equal(provider.created.length, 1);
        const name = provider.created[0].name;
        await until(async () => (await phases())[name] === 'idle');
        assert.deepEqual(await phases(), { [name]: 'idle' });
        const reservation = await fence.reserve([name]);
        assert.ok('token' in reservation, `Remove Sprites is not blocked: ${JSON.stringify(reservation)}`);
        await provider.deleteSprite(name);
        await fence.release(reservation, [name], []);
        await runtime.close();
        assert.deepEqual(await leases(), [], 'no lease is left renewing');
        assert.deepEqual(await phases(), {});
    }
    return { provider, runtime, spec, phases, until, assertReleased };
}

test('a completed and released run returns its Sprite to idle', { timeout: 5000 }, async t => {
    const { runtime, spec, assertReleased } = fixture(t);
    const run = runtime.start(spec);
    assert.equal((await run.wait()).exitCode, 0);
    await run.release!();
    await assertReleased();
});

test('a run interrupted before its agent starts gives the Sprite back', { timeout: 5000 }, async t => {
    const { provider, runtime, spec, assertReleased } = fixture(t);
    // The launch is sent but the agent never reports that it spawned: a pause just before `agy` starts.
    provider.setup = sprite => { sprite.pendingSpawn = true; };
    const run = runtime.start(spec);
    while (!provider.created[0]) await new Promise(resolve => setTimeout(resolve, 5));
    await provider.created[0].launched.promise;
    run.interrupt!();
    await assert.rejects(run.wait(), AgentRunInterruptedBeforeStartError);
    await assertReleased();
});

test('a run cancelled mid-run gives the Sprite back', { timeout: 5000 }, async t => {
    const { provider, runtime, spec, phases, until, assertReleased } = fixture(t);
    provider.setup = sprite => { sprite.hold = true; };
    const run = runtime.start(spec);
    await until(async () => Object.values(await phases()).includes('inUse'));
    await provider.created[0].launched.promise;
    await run.stop();
    await assert.rejects(run.wait());
    await assertReleased();
});

test('a run aborted at its deadline gives the Sprite back', { timeout: 5000 }, async t => {
    const { provider, runtime, spec, assertReleased } = fixture(t);
    provider.setup = sprite => { sprite.hold = true; };
    const run = runtime.start(spec, { timeout: 100 });
    await assert.rejects(run.wait(), /timed out|timeout/i);
    await assertReleased();
});

test('a finished run nobody releases gives its Sprite back after the unreleased bound', { timeout: 5000 }, async t => {
    const { runtime, spec, phases, assertReleased } = fixture(t);
    const run = runtime.start(spec);
    assert.equal((await run.wait()).exitCode, 0);
    assert.ok(Object.values(await phases()).includes('inUse'), 'kept for the caller to read its result');
    await assertReleased();
    assert.equal(await run.readFile!('/tmp/propr-workspace-result/status'), null, 'a released run has nothing to read');
});

test('a run whose workspace return failed is given back after the retained bound', { timeout: 5000 }, async t => {
    const { runtime, spec, phases, assertReleased } = fixture(t);
    const run = runtime.start(spec);
    assert.equal((await run.wait()).exitCode, 0);
    // The clone transport retains the run before retrieving a result, then keeps it when retrieval fails.
    run.retain!();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.ok(Object.values(await phases()).includes('inUse'), 'kept past the unreleased bound while retained');
    await assertReleased();
});

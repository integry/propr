import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MachinesClient, MachinesHttpError, flyMachinesAuthorization } from '../src/agents/runtime/fly/api.js';

/** The Machines API calls a ProPR self-update, its rollback and the rollback guard make (#4118). */

test('the update calls reach the Machine through the internal API with the token, and a refusal never carries it', async t => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (init.method === 'POST' && url.endsWith('/machines/m1')) {
            return new Response(JSON.stringify({ error: 'unauthorized for FlyV1 secret-token' }), { status: 403 });
        }
        if (url.endsWith('/start')) return new Response(JSON.stringify({ previous_state: 'stopped' }), { status: 200 });
        return new Response(JSON.stringify({ id: 'm1', config: { image: 'docker.io/propr/app:0.9.4' } }), { status: 200 });
    });
    const client = new MachinesClient({ app: 'my-app', token: 'FlyV1 secret-token', baseUrl: 'http://_api.internal:4280/' });

    const machine = await client.getMachine('m1');
    assert.equal(machine.id, 'm1');
    assert.equal(calls[0].url, 'http://_api.internal:4280/v1/apps/my-app/machines/m1');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'FlyV1 secret-token');

    await assert.rejects(client.updateMachine('m1', { config: {}, skip_launch: false }), (error: unknown) => {
        assert.ok(error instanceof MachinesHttpError);
        assert.equal(error.status, 403);
        assert.doesNotMatch(error.message, /secret-token/);
        return true;
    });
    assert.deepEqual(JSON.parse(calls[1].init.body as string), { config: {}, skip_launch: false });

    await client.startMachine('m1');
    assert.equal(calls[2].url, 'http://_api.internal:4280/v1/apps/my-app/machines/m1/start');
    assert.equal(calls[2].init.method, 'POST');
});

test('the guard Machine is created, awaited and its token secret set through the same client', async t => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${url}`);
        if (init.body) bodies.push(JSON.parse(init.body as string));
        if (url.includes('/secrets/') && init.method === 'POST') {
            return new Response(JSON.stringify({ error: 'bad value deploy-token-value' }), { status: 400 });
        }
        if (url.includes('/secrets/') && init.method === 'DELETE') return new Response('', { status: 404 });
        return new Response(JSON.stringify({ id: 'guard-1', instance_id: 'inst-1' }), { status: 200 });
    });
    const client = new MachinesClient({ app: 'my-app', token: 'plain-token' });

    const guard = await client.createMachine({ config: { image: 'x' } });
    assert.equal(guard.id, 'guard-1');
    await client.waitForState(guard.id, 'started', 60, guard.instance_id);
    await client.deleteAppSecret('PROPR_FLY_UPDATE_TOKEN');
    await assert.rejects(client.setAppSecret('PROPR_FLY_UPDATE_TOKEN', 'deploy-token-value'), (error: unknown) => {
        assert.ok(error instanceof MachinesHttpError);
        assert.equal(error.status, 400);
        assert.doesNotMatch(error.message, /deploy-token-value/);
        return true;
    });
    assert.deepEqual(calls, [
        'POST https://api.machines.dev/v1/apps/my-app/machines',
        'GET https://api.machines.dev/v1/apps/my-app/machines/guard-1/wait?state=started&timeout=60&instance_id=inst-1',
        'DELETE https://api.machines.dev/v1/apps/my-app/secrets/PROPR_FLY_UPDATE_TOKEN',
        'POST https://api.machines.dev/v1/apps/my-app/secrets/PROPR_FLY_UPDATE_TOKEN',
    ]);
    assert.deepEqual(bodies[1], { value: 'deploy-token-value' });
});

test('a Fly token is sent with its own FlyV1 scheme, anything else as a Bearer token', () => {
    assert.equal(flyMachinesAuthorization(' FlyV1 fm2_abc '), 'FlyV1 fm2_abc');
    assert.equal(flyMachinesAuthorization('abc'), 'Bearer abc');
    assert.throws(() => flyMachinesAuthorization('  '), /empty/);
});

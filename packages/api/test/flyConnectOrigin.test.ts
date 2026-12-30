import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { FLY_ORIGIN_PROOF_PATH, registerFlyOriginProof } from '../flyConnectOrigin.js';

const token = 'prt_' + 'a'.repeat(43);
const origin = 'https://fixture.fly.dev';
const nonce = 'A'.repeat(43);
// Interoperability fixture shared with Routing, not calculated by the code under test.
const proof = 'goKsBBPFSi5KUb53fAOdpFk52lb23UWPj7bGp6NKoro';

test('actual well-known endpoint proves only the configured origin and current relay token', async t => {
    const env: NodeJS.ProcessEnv = { API_PUBLIC_URL: origin, PROPR_GH_RELAY_TOKEN: token };
    const app = express();
    registerFlyOriginProof(app, env);
    app.use((_req, res) => { res.send('SPA'); });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const request = (search = '?nonce=' + nonce, init: RequestInit = {}) => fetch(base + FLY_ORIGIN_PROOF_PATH + search, init);
    for (const gate of [undefined, 'true', 'ENABLED']) {
        env.PROPR_FLY_CONNECT_ORIGIN_PROOF = gate;
        const response = await request();
        assert.equal(response.status, 404);
        assert.equal(await response.text(), '');
        assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    env.PROPR_FLY_CONNECT_ORIGIN_PROOF = 'enabled';
    const response = await request(undefined, { headers: {
        host: 'different.fly.dev', 'x-forwarded-host': 'different.fly.dev', 'x-forwarded-proto': 'http',
        forwarded: 'host=different.fly.dev;proto=http', cookie: 'ignored=1',
    } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { proof });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    for (const query of ['', '?nonce=', '?nonce=' + nonce + '=', '?nonce=' + nonce.slice(0, -1) + 'B',
        '?nonce=' + nonce + '&nonce=' + nonce, '?nonce=' + nonce + '&origin=' + origin, '?nonce=' + 'A'.repeat(44)]) {
        const bad = await request(query);
        assert.equal(bad.status, 400, query);
        assert.equal(await bad.text(), '');
    }
    for (const method of ['POST', 'HEAD', 'DELETE']) assert.equal((await request(undefined, { method })).status, 405);
    for (const value of ['https://xn--bad.fly.dev', origin + '/', origin + ':443', origin + '\n', 'https://a.b.fly.dev',
        'https://fixture.example', 'https://x@fixture.fly.dev', 'http://fixture.fly.dev', undefined]) {
        env.API_PUBLIC_URL = value;
        assert.equal((await request()).status, 404, value);
    }
    env.API_PUBLIC_URL = origin;
    env.PROPR_GH_RELAY_TOKEN = 'prt_' + 'b'.repeat(43);
    const rotated = await request();
    assert.equal(rotated.status, 200);
    assert.notEqual((await rotated.json()).proof, proof);
    delete env.PROPR_GH_RELAY_TOKEN;
    assert.equal((await request()).status, 404);
    assert.equal(await (await fetch(base + '/elsewhere')).text(), 'SPA');
});

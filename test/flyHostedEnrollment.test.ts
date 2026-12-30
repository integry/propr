import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostedEnrollment, hostedPairingCode, hostedSetupAvailable } from '../src/flyLaunch/hostedEnrollment.js';

const origin = 'https://fixture.fly.dev';
const token = 'prt_' + 'a'.repeat(43), code = 'pie_' + 'A'.repeat(43);
const pending = { status: 'pending', origin, token, expires_in: 600, challenge_path: '/.well-known/propr-instance', activation_path: '/v1/relay-tokens/enroll/activate' };
const active = { status: 'verified', origin, installation_id: 71, account_login: 'owner', token_id: 'fa87ae18-c516-48a5-b773-5e9271a979a5',
    registration: '206b0ee3-a187-46d8-8514-d83bc4d6770c', label: 'fly:fixture.fly.dev' };
const noSave = async () => assert.fail('an unverified credential must never be saved');
const query = (href: string) => new URLSearchParams({ state: new URL(href).searchParams.get('state')!, code });

test('stale or cancelled tabs, expired local state and dead claims cannot activate', async () => {
    let calls = 0, now = 0;
    const c = createHostedEnrollment(origin, async () => { calls++; return Response.json(pending); }, () => now);
    const first = query(c.start()), second = query(c.start());
    await assert.rejects(c.redeem(first, () => true, noSave));
    c.cancel();
    await assert.rejects(c.redeem(second, () => true, noSave));
    const expired = query(c.start()); now = 300_000;
    await assert.rejects(c.redeem(expired, () => true, noSave));
    const current = query(c.start());
    await assert.rejects(c.redeem(current, () => false, noSave));
    assert.equal(calls, 0);
    await assert.rejects(c.redeem(current, () => calls === 0, noSave));
    assert.equal(calls, 1, 'claim changed during redeem, so no activation call');
    assert.equal(c.provisionalToken(), undefined);
});

test('wrong/bloated replies and uncertain activation cannot install a credential or follow server URLs', async () => {
    for (const [response, activation, expected] of [
        [{ ...pending, origin: 'https://other.fly.dev' }, active, 1],
        [{ ...pending, activation_path: 'https://other.invalid/token' }, active, 1],
        [{ ...pending, extra: 'x'.repeat(4096) }, active, 1],
        [pending, { ...active, registration: 'not-an-id' }, 2],
        [pending, { ...active, origin: 'https://other.fly.dev' }, 2],
        [pending, null, 2],
    ] as const) {
        const urls: string[] = [];
        const c = createHostedEnrollment(origin, async (url, init) => {
            urls.push(String(url));
            assert.equal(init?.redirect, 'error');
            if (urls.length === 1) return Response.json(response);
            assert.equal(c.provisionalToken(), token);
            if (!activation) throw new Error('simulated dropped activation reply');
            return Response.json(activation);
        });
        const params = query(c.start());
        await assert.rejects(c.redeem(params, () => true, noSave));
        assert.equal(c.provisionalToken(), undefined);
        assert.equal(urls.length, expected);
        await assert.rejects(c.redeem(params, () => true, noSave));
        assert.equal(urls.length, expected);
        assert.ok(urls.every(url => new URL(url).origin === 'https://webhook.propr.dev'));
    }
});

test('existing operator configuration and pinned installation are honored, never silently replaced', async () => {
    const gates = { proof: 'enabled', enroll: 'enabled' };
    const relay = 'https://webhook.propr.dev/v1';
    assert.ok(hostedSetupAvailable(gates, origin, relay));
    for (const change of [{ installation: '1x' }, { registration: 'existing' }, { cookieDomain: '.fly.dev' }, { authMode: 'app' },
        { connectUrl: 'https://operator.invalid' }, { apiUrl: origin + '/' }, { frontendUrl: 'https://other.fly.dev' },
        { callbackUrl: origin + '/wrong-path' }]) {
        assert.equal(hostedSetupAvailable({ ...gates, ...change }, origin, relay), false);
    }
    const c = createHostedEnrollment(origin, async url => Response.json(String(url).endsWith('/redeem') ? pending : active), Date.now, '72');
    const href = c.start();
    assert.equal(new URL(href).searchParams.get('installation_id'), '72');
    await assert.rejects(c.redeem(query(href), () => true, noSave), /revoke/);
    assert.equal(c.provisionalToken(), undefined);
});

test('pairing code vectors match Connect, including exact zero padding', () => {
    assert.equal(hostedPairingCode('A'.repeat(43)), '687813');
    assert.equal(hostedPairingCode('DqJ6dh3vaWW99T5I4niPVKJvYg1VlbCLJgkxO2a5J5I'), '030098');
});

test('the displayed attempt is read-only and disappears on cancellation or expiry', async () => {
    let now = 0;
    const c = createHostedEnrollment(origin, async () => assert.fail('displaying a code makes no network calls'), () => now, '71');
    assert.equal(c.consent(), undefined);
    const href = c.start();
    const url = new URL(href);
    const first = c.consent()!;
    assert.equal(first.url, href);
    assert.equal(first.pairingCode, hostedPairingCode(url.searchParams.get('code_challenge')!));
    assert.deepEqual([...url.searchParams.keys()].sort(), ['code_challenge', 'code_challenge_method', 'installation_id', 'origin', 'state']);
    assert.equal(first.expiresInSeconds, 300);
    now += 1_000;
    assert.deepEqual(c.consent(), { ...first, expiresInSeconds: 299 });
    const retry = new URL(c.start());
    assert.notEqual(retry.searchParams.get('state'), url.searchParams.get('state'));
    assert.notEqual(retry.searchParams.get('code_challenge'), url.searchParams.get('code_challenge'));
    assert.equal(c.consent()?.pairingCode, hostedPairingCode(retry.searchParams.get('code_challenge')!));
    await assert.rejects(c.redeem(query(href), () => true, noSave));
    assert.equal(c.consent()?.url, retry.href);
    now += 300_000;
    assert.equal(c.consent(), undefined);
    await assert.rejects(c.redeem(query(retry.href), () => true, noSave));
    c.start();
    c.cancel();
    assert.equal(c.consent(), undefined);
});

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { scrypt, scryptSync } from 'node:crypto';

const asyncNative = mock.fn(scrypt);
await mock.module('node:crypto', { namedExports: { scrypt: asyncNative, scryptSync: () => assert.fail('API used synchronous scrypt') } });
const { accountUsageTokenDigest, createUsageTokenDigester } = await import('../packages/core/src/services/accountUsageTokenDigest.js');

// Synthetic inputs and the pre-existing probe format, independent of the new helper.
test('async API token proof is byte-compatible with the deployed probe', async () => {
    const fixture = 'fixture-oauth-only';
    assert.equal(await accountUsageTokenDigest(fixture), scryptSync(fixture, 'propr-usage-probe-token', 32).toString('hex'));
    assert.equal(asyncNative.mock.callCount(), 1, 'API used the native asynchronous implementation');
});

test('overlapping requests share only in-flight work, start at most two jobs, and release slots on failure', async () => {
    const gates = new Map<string, { resolve: (value: string) => void; reject: (err: Error) => void }>();
    const started: string[] = [];
    const run = createUsageTokenDigester(token => new Promise((resolve, reject) => {
        started.push(token); gates.set(token, { resolve, reject });
    }));
    const a = run('a'), b = run('b'), c = run('c'), d = run('d');
    assert.equal(run('a'), a);
    assert.equal(run('c'), c);
    assert.deepEqual(started, ['a', 'b']);
    const failure = assert.rejects(a, /fixture/);
    gates.get('a')!.reject(new Error('fixture'));
    await failure;
    assert.deepEqual(started, ['a', 'b', 'c']);
    const again = run('a');
    gates.get('c')!.resolve('c');
    await c;
    assert.deepEqual(started, ['a', 'b', 'c', 'd']);
    gates.get('b')!.resolve('b');
    await b;
    assert.deepEqual(started, ['a', 'b', 'c', 'd', 'a']);
    gates.get('a')!.resolve('a2'); gates.get('d')!.resolve('d');
    assert.deepEqual(await Promise.all([again, d]), ['a2', 'd']);
    const fresh = run('a');
    assert.notEqual(fresh, again);
    gates.get('a')!.resolve('a3');
    assert.equal(await fresh, 'a3');
});

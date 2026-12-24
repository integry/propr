import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createProviderAccountFingerprint } from '../src/services/providerAccountFingerprint.js';

const ROOT = 'synthetic-stable-private-instance-fingerprint-root';
const env = { PROPR_CREDENTIAL_ENCRYPTION_KEY: ROOT };
const token = 'synthetic-provider-secret';

test('native fingerprint tags are keyed, separated by domain, stable across worker processes, and never expose credentials', () => {
    const fingerprint = createProviderAccountFingerprint(env)!;
    const expected = fingerprint('credential', token);
    assert.match(expected, /^[a-f0-9]{64}$/);
    assert.notEqual(expected, fingerprint('configuration', token));
    assert.notEqual(expected, fingerprint('tank-proof', token));
    assert.notEqual(expected, createProviderAccountFingerprint({ SYSTEM_TASK_SECRET: 'different-private-instance-fingerprint-root' })!('credential', token));
    assert.equal(expected, createProviderAccountFingerprint({ SESSION_SECRET: ROOT })!('credential', token));
    assert.doesNotMatch(expected, /synthetic|instance|provider/);
    // Fresh OS process with only the synthetic root; no production environment or credentials.
    const source = new URL('../src/services/providerAccountFingerprint.ts', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
        `import { createProviderAccountFingerprint } from ${JSON.stringify(source)}; console.log(createProviderAccountFingerprint()('credential', 'synthetic-provider-secret'));`],
    { env: { ...env, NODE_ENV: 'test', PATH: process.env.PATH }, encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), expected);
});

test('native fingerprint work stays bounded without a per-credential password KDF', () => {
    const started = performance.now();
    for (let i = 0; i < 1024; i++) {
        const fingerprint = createProviderAccountFingerprint(env)!;
        assert.match(fingerprint('credential', `fixture-${i}`), /^[a-f0-9]{64}$/);
    }
    assert.ok(performance.now() - started < 5_000, 'small HMAC work must not occupy the admission loop for seconds');
});

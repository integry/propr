import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CredentialBroker, type CredentialBundle } from '../packages/core/src/agents/credentials/broker.js';
import { writeCredentialStoreFiles } from '../packages/core/src/agents/credentials/credentialStoreWriter.js';
import { inspectCredentialStoreLock } from '../packages/core/src/agents/credentials/credentialStoreLock.js';
import { fixtureClaudeOAuthLogin } from './fixtures/claudeOAuthLogin.js';

const relative = '.credentials.json';
const storeId = 'claude-config';
const original = fixtureClaudeOAuthLogin('original');

function fixture(t: TestContext, initial: string | null = original) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-claude-writeback-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const root = path.join(scratch, 'store');
    const target = path.join(root, relative);
    const lockRoot = path.join(scratch, 'locks');
    fs.mkdirSync(root);
    if (initial !== null) {
        fs.writeFileSync(target, initial, { mode: 0o640 });
        fs.chmodSync(target, 0o640);
        fs.utimesSync(target, 1_700_000_000, 1_700_000_000);
    }
    let publications = 0;
    const broker = new CredentialBroker({ lock: { lockRoot }, onBeforePublish: () => { publications++; } });
    const materialize = (definedEnv?: string[]) => broker.materialize([{ id: storeId, provider: 'claude', store: 'config', canonicalRoot: root }], { definedEnv });
    const complete = async (bundle: CredentialBundle, content: Buffer | string, mtimeMs = Date.now() + 10_000) => (await broker.commit(bundle, [{
        storeId, path: relative, content: typeof content === 'string' ? Buffer.from(content) : content, mtimeMs,
    }])).map(result => result.outcome);
    return { root, target, lockRoot, materialize, complete, publications: () => publications };
}

const invalid: Array<[string, string | Buffer]> = [
    ['the CLI empty-login refresh failure', '{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}'],
    ['a zero-length file', Buffer.alloc(0)],
    ['malformed JSON', '{"claudeAiOauth":'],
    ['a non-object document', '[]'],
    ['no OAuth entry', '{}'],
    ['a non-object OAuth entry', '{"claudeAiOauth":[]}'],
    ['a missing access token', '{"claudeAiOauth":{"refreshToken":"fixture-refresh"}}'],
    ['a missing refresh token', '{"claudeAiOauth":{"accessToken":"fixture-access"}}'],
    ['an empty access token', fixtureClaudeOAuthLogin('bad', { accessToken: '' })],
    ['an empty refresh token', fixtureClaudeOAuthLogin('bad', { refreshToken: '' })],
    ['whitespace-only access token', fixtureClaudeOAuthLogin('bad', { accessToken: '  \t' })],
    ['whitespace-only refresh token', fixtureClaudeOAuthLogin('bad', { refreshToken: '  \n' })],
    ['a non-string access token', fixtureClaudeOAuthLogin('bad', { accessToken: 1 })],
    ['a non-string refresh token', fixtureClaudeOAuthLogin('bad', { refreshToken: null })],
    ['invalid UTF-8 bytes within JSON', Buffer.concat([Buffer.from('{"claudeAiOauth":{"accessToken":"'), Buffer.from([0xff]), Buffer.from('","refreshToken":"fixture-refresh"}}')])],
];

for (const [label, returned] of invalid) {
    test(`a returned Claude credential containing ${label} cannot replace the unchanged canonical login`, async t => {
        const f = fixture(t);
        const stat = fs.statSync(f.target);
        assert.deepEqual(await f.complete(f.materialize(), returned), ['kept-canonical']);
        assert.equal(fs.readFileSync(f.target, 'utf8'), original);
        assert.equal(fs.statSync(f.target).mtimeMs, stat.mtimeMs);
        assert.equal(fs.statSync(f.target).mode & 0o777, stat.mode & 0o777);
        assert.equal(f.publications(), 0, 'did not prepare a canonical replacement');
        assert.deepEqual(inspectCredentialStoreLock(f.lockRoot, f.root), { epoch: 1, held: false });
    });
}

test('structurally complete returned tokens still write back and preserve original bytes, mode and refresh mtime', async t => {
    const f = fixture(t);
    // The provider may omit expiry or supply a numeric string. The guard does
    // not impose an expiry format/clock requirement or alter extra metadata.
    const updated = fixtureClaudeOAuthLogin('refreshed', { expiresAt: '2000000000000', extra: 'retained' });
    const mtime = Date.now() + 60_000;
    assert.deepEqual(await f.complete(f.materialize(), updated, mtime), ['written']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), updated);
    assert.equal(fs.statSync(f.target).mode & 0o777, 0o640);
    assert.ok(Math.abs(fs.statSync(f.target).mtimeMs - mtime) < 2);
    const withoutExpiry = fixtureClaudeOAuthLogin('another', { expiresAt: undefined });
    assert.deepEqual(await f.complete(f.materialize(), withoutExpiry, mtime + 1000), ['written']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), withoutExpiry);
    // A provider response may keep its previous refresh token and fail to
    // supply usable expiry metadata; neither prevents saving the new access token.
    const nonRotating = fixtureClaudeOAuthLogin('nonrotating', { refreshToken: 'fixture-refresh-another', expiresAt: 0 });
    assert.deepEqual(await f.complete(f.materialize(), nonRotating, mtime + 2000), ['written']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), nonRotating);
});

test('a later failed refresh cannot displace another run’s valid rotation, and a valid later refresh still wins', async t => {
    const f = fixture(t);
    const [valid, failed, later] = [f.materialize(), f.materialize(), f.materialize()];
    const refreshed = fixtureClaudeOAuthLogin('rotated');
    const laterLogin = fixtureClaudeOAuthLogin('later');
    const baseTime = Date.now();
    assert.deepEqual(await f.complete(valid, refreshed, baseTime + 1000), ['written']);
    assert.deepEqual(await f.complete(failed, invalid[0][1], baseTime + 30_000), ['kept-canonical']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), refreshed);
    assert.deepEqual(await f.complete(later, laterLogin, baseTime + 50_000), ['written-newer']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), laterLogin);
    assert.equal(f.publications(), 2);
});

test('operator replacement or removal still fences both invalid and valid run output', async t => {
    const f = fixture(t);
    const [failed, valid] = [f.materialize(), f.materialize()];
    const operator = fixtureClaudeOAuthLogin('operator');
    await writeCredentialStoreFiles(f.root, [{ path: relative, content: Buffer.from(operator) }], { lock: { lockRoot: f.lockRoot } });
    assert.deepEqual(await f.complete(failed, invalid[0][1]), ['kept-operator-change']);
    assert.deepEqual(await f.complete(valid, fixtureClaudeOAuthLogin('old-run-rotation')), ['kept-operator-change']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), operator);
    const [removedFailed, removedValid] = [f.materialize(), f.materialize()];
    await writeCredentialStoreFiles(f.root, [{ path: relative, content: null }], { lock: { lockRoot: f.lockRoot } });
    assert.deepEqual(await f.complete(removedFailed, invalid[0][1]), ['kept-operator-change']);
    assert.deepEqual(await f.complete(removedValid, fixtureClaudeOAuthLogin('old-removed-rotation')), ['kept-operator-change']);
    assert.equal(fs.existsSync(f.target), false);
    assert.equal(f.publications(), 0);
});

test('an absent canonical credential is not created from invalid output, but a complete returned login can be written', async t => {
    const f = fixture(t, null);
    const bundle = f.materialize();
    assert.deepEqual(await f.complete(bundle, invalid[0][1]), ['kept-canonical']);
    assert.equal(fs.existsSync(f.target), false);
    const newLogin = fixtureClaudeOAuthLogin('first-valid');
    assert.deepEqual(await f.complete(bundle, newLogin), ['written']);
    assert.equal(fs.readFileSync(f.target, 'utf8'), newLogin);
});


test('existing operator token-only or opaque login files are still staged unchanged; a complete refresh can replace them', async t => {
    for (const initial of [
        '{"claudeAiOauth":{"accessToken":"fixture-access-only"}}',
        '{"claudeAiOauth":{"refreshToken":"fixture-refresh-only"}}',
        '{"alternateFormat":{"token":"fixture-opaque"}}',
    ]) {
        const f = fixture(t, initial);
        const bundle = f.materialize();
        assert.equal(bundle.stores[0].files.find(file => file.path === relative)?.content.toString(), initial);
        assert.deepEqual(await f.complete(bundle, initial), ['unchanged']);
        assert.equal(fs.readFileSync(f.target, 'utf8'), initial);
        assert.equal(f.publications(), 0);
        const valid = fixtureClaudeOAuthLogin('after-token-only');
        assert.deepEqual(await f.complete(bundle, valid), ['written']);
        assert.equal(fs.readFileSync(f.target, 'utf8'), valid);
    }
});

test('Claude setup-token and API-key runs neither receive nor write back the canonical OAuth file', async t => {
    const f = fixture(t);
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
        const bundle = f.materialize([name]);
        assert.equal(bundle.stores[0].files.some(file => file.path === relative), false);
        assert.equal(bundle.stores[0].outputs.includes(relative), false);
        assert.deepEqual(await f.complete(bundle, fixtureClaudeOAuthLogin('unexpected')), []);
        assert.equal(fs.readFileSync(f.target, 'utf8'), original);
    }
    assert.equal(f.publications(), 0);
});

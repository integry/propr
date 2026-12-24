import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AgentConfig } from '../src/agents/types.js';
import { providerAccountCredentialContext } from '../src/services/providerAccountCredentialContext.js';
import { mergeOpenCodeLogin } from '../src/agents/credentials/openCodeLoginDatabase.js';
import { db } from '../src/db/connection.js';

test.after(() => db.destroy());

const vibe = 'vibe-devstral-2-small', pi = 'pi-anthropic/claude-opus-5-6', piOther = 'pi-openai-codex/gpt-6.3-astra', free = 'opencode-big-pickle';
function fixture(t: TestContext) {
    const base = mkdtempSync(path.join(tmpdir(), 'propr-account-context-test-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const build = (name: string, type: AgentConfig['type'], model: string) => {
        const configPath = path.join(base, name); mkdirSync(configPath, { recursive: true });
        return { id: name, alias: name, type, enabled: true, configPath, dockerImage: 'fixture', supportedModels: [model], defaultModel: model } as AgentConfig;
    };
    const set = (agent: AgentConfig, name: string, value: unknown) => { const target = path.join(agent.configPath, name); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value)); };
    return { base, build, set };
}
const opts = { env: {}, settings: async () => ({}), tank: async () => ({ scope: 'fixture-probe-proof' }) };
const context = (agent: AgentConfig, model: string, override: Parameters<typeof providerAccountCredentialContext>[2] = {}) => providerAccountCredentialContext(agent, model, { ...opts, ...override });

test('Vibe deduplicates identical keys across homes, honors global API key and VIBE_CONFIG_PATH, and rejects custom provider routing', async t => {
    const f = fixture(t), a = f.build('vibe-a', 'vibe', vibe), b = f.build('vibe-b', 'vibe', vibe);
    f.set(a, '.env', 'MISTRAL_API_KEY=fixture-key-a'); f.set(b, '.env', 'MISTRAL_API_KEY=fixture-key-b');
    const original = await context(a, vibe); assert.ok(original); assert.notEqual(original.accountKey, (await context(b, vibe))?.accountKey); assert.equal(original.mayUseTankQuota, false);
    const global = { env: { MISTRAL_API_KEY: 'synthetic-global' } };
    assert.equal((await context(a, vibe, global))?.accountKey, (await context(b, vibe, global))?.accountKey);
    assert.equal((await context(a, vibe, { env: { VIBE_CONFIG_PATH: b.configPath } }))?.accountKey, (await context(b, vibe))?.accountKey);
    assert.equal((await context(a, vibe, { settings: async () => ({ mistral_api_key: 'synthetic-setting' }) }))?.accountKey, (await context(b, vibe, { settings: async () => ({ mistral_api_key: 'synthetic-setting' }) }))?.accountKey);
    f.set(b, '.env', 'MISTRAL_API_KEY=fixture-key-a');
    assert.equal((await context(b, vibe))?.accountKey, original.accountKey);
    f.set(a, 'config.toml', '[[providers]]\nname="custom"\napi_base="https://example.invalid/v1"');
    assert.equal(await context(a, vibe), undefined);
    assert.doesNotMatch(JSON.stringify(original), /fixture-key-a|vibe-a/);
});

test('Pi binds the exact provider from a multi-provider auth store, deduplicates and refuses dynamic or symlinked credentials', async t => {
    const f = fixture(t), a = f.build('pi-a', 'pi', pi), b = f.build('pi-b', 'pi', pi);
    const auth = { anthropic: { type: 'oauth', refresh: 'fake-refresh-a', access: 'fake-access-a' }, 'openai-codex': { type: 'api_key', key: 'fake-openai-key' } };
    f.set(a, 'auth.json', auth); f.set(b, 'auth.json', auth);
    const one = await context(a, pi); assert.ok(one); assert.equal(one.mayUseTankQuota, false); assert.equal(one.accountKey, (await context(b, pi))?.accountKey);
    const second = await context(a, piOther); assert.ok(second); assert.notEqual(one.accountKey, second.accountKey);
    f.set(a, 'auth.json', { ...auth, anthropic: { ...auth.anthropic, access: 'fake-access-renewed' } });
    assert.equal((await context(a, pi))?.scope, one.scope, 'normal access refresh with unchanged refresh token');
    f.set(a, 'auth.json', { ...auth, anthropic: { ...auth.anthropic, refresh: 'fake-other-account' } });
    assert.notEqual((await context(a, pi))?.scope, one.scope);
    f.set(a, 'models.json', { providers: { anthropic: { apiKey: '!unsafe-command' } } });
    assert.equal(await context(a, pi), undefined);
    rmSync(path.join(b.configPath, 'auth.json')); symlinkSync(path.join(a.configPath, 'auth.json'), path.join(b.configPath, 'auth.json'));
    assert.equal(await context(b, pi), undefined);
});

test('OpenCode free aliases share one identity; actual data credential wins, and an unreadable database is never treated as free', async t => {
    const f = fixture(t), a = f.build('a/.config/opencode', 'opencode', free), b = f.build('b/.config/opencode', 'opencode', free);
    const one = await context(a, free); assert.ok(one); assert.equal(one.mayUseTankQuota, false); assert.equal(one.accountKey, (await context(b, free))?.accountKey);
    const env = { HOST_OPENCODE_DATA_DIR: path.join(f.base, 'shared-data') }; mkdirSync(env.HOST_OPENCODE_DATA_DIR);
    const accountFile = path.join(env.HOST_OPENCODE_DATA_DIR, 'account.json');
    writeFileSync(accountFile, JSON.stringify({ account_id: 'fixture-workspace-a' }));
    assert.equal(await context(a, free, { env }), undefined, 'account-only legacy context is not anonymous');
    writeFileSync(path.join(env.HOST_OPENCODE_DATA_DIR, 'auth.json'), JSON.stringify({ opencode: { type: 'api', key: 'fake-opencode-key' } }));
    const key = await context(a, free, { env }); assert.ok(key); assert.notEqual(key.accountKey, one.accountKey); assert.equal(key.accountKey, (await context(b, free, { env }))?.accountKey);
    writeFileSync(accountFile, JSON.stringify({ account_id: 'fixture-workspace-b' }));
    const changed = await context(a, free, { env }); assert.ok(changed); assert.notEqual(changed.scope, key.scope); assert.equal(changed.accountKey, key.accountKey);
    // Compact a genuine fixture row through the broker's existing validated login format.
    const Database = createRequire(import.meta.url)('better-sqlite3'); const raw = new Database(':memory:');
    raw.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER); CREATE TABLE machine (id TEXT PRIMARY KEY); CREATE TABLE session_v2 (id TEXT PRIMARY KEY)');
    raw.prepare('INSERT INTO credential VALUES (?,?,?,?,?,?,?,?,?)').run('row', 'opencode', null, JSON.stringify({ type: 'api', key: 'fake-db-key' }), null, null, 1, 1, 1);
    const compact = mergeOpenCodeLogin(raw.serialize()); raw.close();
    writeFileSync(path.join(env.HOST_OPENCODE_DATA_DIR, 'opencode.db'), compact);
    const database = await context(a, free, { env }); assert.ok(database); assert.notEqual(database.scope, key.scope);
    writeFileSync(accountFile, JSON.stringify({ account_id: 'ignored-legacy-account' }));
    assert.equal((await context(a, free, { env }))?.scope, database.scope, 'managed database remains authoritative');
    writeFileSync(path.join(env.HOST_OPENCODE_DATA_DIR, 'opencode.db'), 'invalid fixture database');
    assert.equal(await context(a, free, { env }), undefined);
    f.set(a, 'opencode.json', { provider: { opencode: { options: { apiKey: '{env:SECRET}' } } } });
    assert.equal(await context(a, free), undefined);
});

test('Grok subscription suppresses global API key; ambiguous sessions and Codex mixed/unknown auth modes fail closed', async t => {
    const f = fixture(t), a = f.build('grok-a', 'grok', 'grok-4-7'), b = f.build('grok-b', 'grok', 'grok-4-7');
    f.set(a, 'auth.json', { 'cursor::session': { key: 'synthetic-cursor-login-a' } });
    f.set(b, 'auth.json', { 'https://auth.x.ai::fixture': { user_id: 'fixture-user', key: 'synthetic-xai-login-b' } });
    const env = { XAI_API_KEY: 'shared-global-key' };
    const first = await context(a, 'grok-4-7', { env }), second = await context(b, 'grok-4-7', { env });
    assert.ok(first && second); assert.notEqual(first.accountKey, second.accountKey); assert.equal(first.mayUseTankQuota, true); assert.match(first.tankIdentity!, /^[a-f0-9]{64}$/);
    f.set(a, 'auth.json', { 'cursor::session': { key: 'synthetic-cursor-login-new' } });
    assert.notEqual((await context(a, 'grok-4-7', { env }))?.scope, first.scope);
    f.set(b, 'auth.json', { 'cursor::session': { key: 'synthetic-one' }, 'https://auth.x.ai::fixture': { user_id: 'fixture', key: 'synthetic-two' } });
    assert.equal(await context(b, 'grok-4-7', { env }), undefined);
    const codex = f.build('codex', 'codex', 'gpt-6.2-sol');
    f.set(codex, 'auth.json', { OPENAI_API_KEY: 'fake-api-key', tokens: { refresh_token: 'fake-oauth-token' } });
    assert.equal(await context(codex, 'gpt-6.2-sol'), undefined);
    f.set(codex, 'auth.json', { auth_mode: 'unsupported', OPENAI_API_KEY: 'fake-api-key' });
    assert.equal(await context(codex, 'gpt-6.2-sol'), undefined);
    f.set(codex, 'auth.json', { auth_mode: 'apikey', OPENAI_API_KEY: 'fake-api-key' });
    const api = await context(codex, 'gpt-6.2-sol'); assert.ok(api); assert.equal(api.mayUseTankQuota, false);
});

test('Claude and Antigravity execution binding is independent of optional monitor proof and detects actual login changes', async t => {
    const f = fixture(t);
    const claude = f.build('claude-a', 'claude', 'claude-opus-5-5'), copy = f.build('claude-b', 'claude', 'claude-opus-5-5');
    const login = { claudeAiOauth: { refreshToken: 'fake-claude-refresh', accessToken: 'fake-claude-access' } };
    f.set(claude, '.credentials.json', login); f.set(copy, '.credentials.json', login);
    const first = await context(claude, 'claude-opus-5-5'); assert.ok(first); assert.equal(first.mayUseTankQuota, true);
    const unmonitored = await context(claude, 'claude-opus-5-5', { tank: async () => { throw Error('no proof available'); } }); assert.ok(unmonitored); assert.equal(unmonitored.mayUseTankQuota, false); assert.equal(unmonitored.scope, first.scope);
    assert.equal(first.accountKey, (await context(copy, 'claude-opus-5-5'))?.accountKey);
    f.set(claude, '.credentials.json', { claudeAiOauth: { ...login.claudeAiOauth, accessToken: 'fake-renewed-access' } });
    assert.equal((await context(claude, 'claude-opus-5-5'))?.scope, first.scope);
    f.set(claude, '.credentials.json', { claudeAiOauth: { ...login.claudeAiOauth, refreshToken: 'fake-other-login' } });
    assert.notEqual((await context(claude, 'claude-opus-5-5'))?.scope, first.scope);
    const agy = f.build('agy-a', 'antigravity', 'agy-gemini'), agyCopy = f.build('agy-b', 'antigravity', 'agy-gemini');
    const file = 'antigravity-cli/antigravity-oauth-token';
    f.set(agy, file, { refresh_token: 'fake-agy-refresh', access_token: 'fake-agy-access' }); f.set(agyCopy, file, { refresh_token: 'fake-agy-refresh', access_token: 'fake-agy-access' });
    const before = await context(agy, 'agy-gemini'); assert.ok(before); assert.equal(before.accountKey, (await context(agyCopy, 'agy-gemini'))?.accountKey);
    assert.equal((await context(agy, 'agy-gemini', { tank: async () => { throw Error('no telemetry identity'); } }))?.scope, before.scope);
    f.set(agy, file, { refresh_token: 'fake-agy-other', access_token: 'fake-agy-access' });
    assert.notEqual((await context(agy, 'agy-gemini'))?.scope, before.scope);
    f.set(agyCopy, 'antigravity-cli/settings.json', { provider: 'custom' });
    assert.equal(await context(agyCopy, 'agy-gemini'), undefined);
});
test('workspace or selected account changes invalidate binding even with same login token', async t => {
    const f = fixture(t);
    const codex = f.build('codex', 'codex', 'gpt-6.2-sol');
    const set = (account_id: string) => f.set(codex, 'auth.json', { auth_mode: 'chatgpt', tokens: { refresh_token: 'fake-codex-refresh', account_id } });
    set('workspace-one'); const a = await context(codex, 'gpt-6.2-sol'); assert.ok(a);
    set('workspace-two'); const b = await context(codex, 'gpt-6.2-sol'); assert.ok(b); assert.notEqual(a.scope, b.scope); assert.equal(a.accountKey, b.accountKey);
    const agent = f.build('pi', 'pi', pi);
    f.set(agent, 'auth.json', { anthropic: { type: 'oauth', refresh: 'fake-pi-refresh', accountId: 'one' } }); const initial = await context(agent, pi);
    f.set(agent, 'auth.json', { anthropic: { type: 'oauth', refresh: 'fake-pi-refresh', accountId: 'two' } }); assert.notEqual((await context(agent, pi))?.scope, initial?.scope);
    const oc = f.build('opencode/.config/opencode', 'opencode', free);
    const data = path.join(f.base, 'data'); mkdirSync(data); const env = { HOST_OPENCODE_DATA_DIR: data };
    const auth = (id: string) => writeFileSync(path.join(data, 'auth.json'), JSON.stringify({ opencode: { type: 'oauth', refresh: 'fake-oc-refresh', accountId: id } }));
    auth('one'); const original = await context(oc, free, { env }); assert.ok(original);
    auth('two'); assert.notEqual((await context(oc, free, { env }))?.scope, original.scope);
});

test('account keys derive from a memory-hard credential digest, identically for every OpenCode credential source', async t => {
    const f = fixture(t), secret = 'fake-derived-key';
    const expected = (provider: string) => createHash('sha256').update(JSON.stringify([provider,
        scryptSync('propr-account-credential-v1\0' + secret, 'propr-usage-probe-token', 32).toString('hex')])).digest('hex');
    const agent = f.build('vibe', 'vibe', vibe);
    const mistral = await context(agent, vibe, { env: { MISTRAL_API_KEY: secret } });
    assert.equal(mistral?.accountKey, expected('mistral'));
    const configured = f.build('config/.config/opencode', 'opencode', free), stored = f.build('stored/.config/opencode', 'opencode', free);
    f.set(configured, 'opencode.json', { provider: { opencode: { options: { apiKey: secret } } } });
    f.set(stored, 'xdg-data/opencode/auth.json', { opencode: { type: 'api', key: secret } });
    for (const result of [await context(configured, free), await context(stored, free)]) {
        assert.equal(result?.accountKey, expected('opencode'));
        assert.doesNotMatch(JSON.stringify(result), /fake-derived-key/);
    }
});

/**
 * A Claude run's login failure is noted against the login the credential
 * broker staged for that run, never against whatever the store holds when the
 * failure is noted.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialBroker } from '../packages/core/src/agents/credentials/broker.js';
import {
    claudeLoginFingerprint,
    noteClaudeRunAuthOutcome,
    setAgentAuthFailureStore,
    storedLoginRejected,
    withClaudeRunLogin,
    type AgentAuthFailure,
} from '../packages/core/src/agents/credentials/agentAuthFailures.js';

const OAUTH_EXPIRED = 'Failed to authenticate: OAuth session expired and could not be refreshed';

let scratch: string;
let store: string;
let failures: Map<string, AgentAuthFailure>;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-claude-run-login-'));
    store = path.join(scratch, 'store');
    fs.mkdirSync(store);
    failures = new Map();
    setAgentAuthFailureStore({
        get: async id => failures.get(id),
        set: async (id, failure) => { failures.set(id, failure); return true; },
        clear: async id => { failures.delete(id); },
        clearLogin: async (id, fingerprint) => failures.get(id)?.fingerprint === fingerprint && failures.delete(id),
    });
});

afterEach(() => {
    setAgentAuthFailureStore(undefined);
    fs.rmSync(scratch, { recursive: true, force: true });
});

const agent = () => ({ id: 'claude-1', type: 'claude' as const, configPath: store });
const credentials = () => path.join(store, '.credentials.json');

function storeLogin(refreshToken: string): void {
    fs.writeFileSync(credentials(), JSON.stringify({
        claudeAiOauth: { accessToken: 'access', refreshToken, expiresAt: Date.now() - 60_000 },
    }));
}

/** A run that stages the store through the broker, then fails to authenticate. */
async function failingRun(before?: () => void, after?: () => void): Promise<void> {
    const { result, login } = await withClaudeRunLogin(agent(), async () => {
        before?.();
        new CredentialBroker({ lock: { lockRoot: path.join(scratch, '.locks') } })
            .materialize([{ id: 'claude-config', provider: 'claude', store: 'config', canonicalRoot: store }]);
        after?.();
        return { success: false, error: OAUTH_EXPIRED };
    });
    await noteClaudeRunAuthOutcome(agent(), result, login);
}

test('a failure is recorded against the staged login while the store still holds it', async () => {
    storeLogin('login-a');
    await failingRun();
    assert.ok(storedLoginRejected(failures.get('claude-1'), fs.readFileSync(credentials())));
});

test('the store moving on after staging records nothing for the new login', async () => {
    storeLogin('login-a');
    await failingRun(undefined, () => storeLogin('login-b'));
    assert.equal(failures.size, 0);
    assert.ok(!storedLoginRejected(failures.get('claude-1'), fs.readFileSync(credentials())));
});

test('the login staged, not the one stored when the run began, is the one the run used', async () => {
    storeLogin('login-a');
    await failingRun(() => storeLogin('login-b'));
    const failure = failures.get('claude-1');
    assert.equal(failure?.fingerprint, claudeLoginFingerprint(fs.readFileSync(credentials())));
    assert.ok(storedLoginRejected(failure, fs.readFileSync(credentials())));
});

test('an API-key run stages no login and records nothing', async () => {
    storeLogin('login-a');
    const { result, login } = await withClaudeRunLogin(agent(), async () => {
        new CredentialBroker({ lock: { lockRoot: path.join(scratch, '.locks') } })
            .materialize([{ id: 'claude-config', provider: 'claude', store: 'config', canonicalRoot: store }], { definedEnv: ['ANTHROPIC_API_KEY'] });
        return { success: false, error: OAUTH_EXPIRED };
    });
    assert.equal(login, undefined);
    await noteClaudeRunAuthOutcome(agent(), result, login);
    assert.equal(failures.size, 0);
});

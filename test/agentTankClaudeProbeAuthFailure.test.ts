/**
 * The usage probe's Claude pre-refresh is the probe's evidence about the stored
 * login: a refresh the token endpoint rejects records the login as expired
 * (against that login's fingerprint); a successful one clears it; any other
 * failure (rate limit, network) says nothing about the login.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    claudeRejectedRefreshLogin,
    ensureFreshClaudeCredentials,
    resetClaudeOAuthRefreshState,
    settleClaudeHostRefresh,
} from '../packages/core/src/services/agentTankClaudeOAuthRefresh.js';
import { noteClaudeProbeRefresh } from '../packages/core/src/services/agentTankClaudeLoginOutcome.js';
import {
    claudeLoginFingerprint,
    setAgentAuthFailureStore,
    storedLoginRejected,
    type AgentAuthFailure,
} from '../packages/core/src/agents/credentials/agentAuthFailures.js';

const now = 1_700_000_000_000;
let dir: string;
let failures: Map<string, AgentAuthFailure>;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-claude-probe-auth-'));
    failures = new Map();
    setAgentAuthFailureStore({
        get: async id => failures.get(id),
        set: async (id, failure) => { failures.set(id, failure); },
        clear: async id => { failures.delete(id); },
    });
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: 'expired-access', refreshToken: 'revoked-refresh', expiresAt: now - 1_000 },
    }));
});

afterEach(() => {
    setAgentAuthFailureStore(undefined);
    resetClaudeOAuthRefreshState();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function probeWith(response: Response) {
    const status = await ensureFreshClaudeCredentials(dir, { now: () => now, fetchImpl: async () => response });
    await noteClaudeProbeRefresh('claude-1', dir, status);
    return status;
}

for (const code of [400, 401]) {
    test(`a refresh rejected with HTTP ${code} records the stored login as expired`, async () => {
        const status = await probeWith(new Response('{"error":"invalid_grant"}', { status: code }));
        assert.equal(status, 'failed');
        const failure = failures.get('claude-1');
        assert.equal(failure?.source, 'probe');
        const stored = fs.readFileSync(path.join(dir, '.credentials.json'));
        assert.equal(failure?.fingerprint, claudeLoginFingerprint(stored));
        assert.ok(storedLoginRejected(failure, stored));
        assert.ok(!JSON.stringify(failure).includes('revoked-refresh'));
    });
}

test('a rate-limited or unreachable token endpoint records nothing', async () => {
    assert.equal(await probeWith(new Response('{"error":{"type":"rate_limit_error"}}', { status: 429 })), 'failed');
    resetClaudeOAuthRefreshState();
    assert.equal(await probeWith(new Response('upstream', { status: 503 })), 'failed');
    assert.equal(failures.size, 0);
});

test('a successful refresh clears an earlier failure', async () => {
    failures.set('claude-1', { fingerprint: 'earlier', recordedAt: now, source: 'run' });
    const status = await probeWith(new Response(JSON.stringify({
        access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 28_800,
    })));
    assert.equal(status, 'refreshed');
    assert.equal(failures.size, 0);
});

test('a rejected refresh records nothing once the store holds another login', async () => {
    const status = await ensureFreshClaudeCredentials(dir, {
        now: () => now,
        fetchImpl: async () => {
            // A re-login, or a write-back of a rotated token, lands while the refresh is in flight.
            fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
                claudeAiOauth: { accessToken: 'new-access', refreshToken: 'new-login', expiresAt: now - 1_000 },
            }));
            return new Response('{"error":"invalid_grant"}', { status: 400 });
        },
    });
    assert.equal(status, 'failed');
    await noteClaudeProbeRefresh('claude-1', dir, status);
    assert.equal(failures.size, 0);
});

test('the refresh program run in a container reports the login it was refused for', () => {
    const fingerprint = claudeLoginFingerprint(fs.readFileSync(path.join(dir, '.credentials.json')));
    assert.equal(settleClaudeHostRefresh(dir, JSON.stringify({ status: 'failed', mtimeMs: 1, detail: 'HTTP 400', login: fingerprint })), 'failed');
    assert.equal(claudeRejectedRefreshLogin(dir), fingerprint);
    resetClaudeOAuthRefreshState();
    settleClaudeHostRefresh(dir, JSON.stringify({ status: 'failed', mtimeMs: 1, detail: 'HTTP 400', login: 'not a fingerprint' }));
    assert.equal(claudeRejectedRefreshLogin(dir), undefined);
});

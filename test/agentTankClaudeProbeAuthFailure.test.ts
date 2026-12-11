/**
 * The usage probe's evidence about the stored Claude login: a pre-refresh the
 * token endpoint rejects records the login as expired (against that login's
 * fingerprint); a successful refresh, or a usage measurement taken with the
 * login the probe staged, clears it; any other failure (rate limit, network)
 * says nothing about the login.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
    claudeAcceptedRefreshLogin,
    claudeRejectedRefreshLogin,
    claudeTokenFingerprint,
    ensureFreshClaudeCredentials,
    resetClaudeOAuthRefreshState,
    settleClaudeHostRefresh,
} from '../packages/core/src/services/agentTankClaudeOAuthRefresh.js';
import { noteClaudeProbeMeasured, noteClaudeProbeRefresh, stageClaudeProbeLogin } from '../packages/core/src/services/agentTankClaudeLoginOutcome.js';
import {
    claudeLoginFingerprint,
    memoryAgentAuthFailureStore,
    readAgentAuthFailure,
    recordClaudeLoginRejected,
    setAgentAuthFailureStore,
    storedLoginRejected,
    type AgentAuthFailureStore,
} from '../packages/core/src/agents/credentials/agentAuthFailures.js';

const now = 1_700_000_000_000;
const TTL = 30 * 24 * 60 * 60_000;
let dir: string;
let store: AgentAuthFailureStore;
const storedFingerprint = () => claudeLoginFingerprint(fs.readFileSync(path.join(dir, '.credentials.json')))!;
/** The failure in force for `fingerprint` of agent claude-1. */
const failureOf = (fingerprint: string) => readAgentAuthFailure('claude-1', fingerprint);

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-claude-probe-auth-'));
    store = memoryAgentAuthFailureStore();
    setAgentAuthFailureStore(store);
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
        const failure = await failureOf(storedFingerprint());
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
    assert.equal(await failureOf(storedFingerprint()), undefined);
});

const ROTATED = () => new Response(JSON.stringify({
    access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 28_800,
}));

test('a successful refresh clears an earlier failure of the login it refreshed', async () => {
    const refreshed = storedFingerprint();
    await store.set('claude-1', { fingerprint: refreshed, recordedAt: Date.now() - 1_000, source: 'run' }, TTL);
    const status = await probeWith(ROTATED());
    assert.equal(status, 'refreshed');
    assert.equal(claudeAcceptedRefreshLogin(dir), refreshed);
    assert.equal(await failureOf(refreshed), undefined);
});

test('a successful refresh keeps a failure recorded for another login', async () => {
    // Recorded (by a run, say) for a login other than the one this refresh spent.
    const other = claudeTokenFingerprint(createHash, 'another-login');
    await store.set('claude-1', { fingerprint: other, recordedAt: Date.now() - 1_000, source: 'run' }, TTL);
    assert.equal(await probeWith(ROTATED()), 'refreshed');
    assert.equal((await failureOf(other))?.fingerprint, other);
});

test('the refresh program run in a container reports the login it refreshed', () => {
    const fingerprint = claudeLoginFingerprint(fs.readFileSync(path.join(dir, '.credentials.json')));
    assert.equal(settleClaudeHostRefresh(dir, JSON.stringify({ status: 'refreshed', mtimeMs: 1, login: fingerprint })), 'refreshed');
    assert.equal(claudeAcceptedRefreshLogin(dir), fingerprint);
    assert.equal(claudeRejectedRefreshLogin(dir), undefined);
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
    assert.equal(await failureOf(storedFingerprint()), undefined);
});

test('the refresh program run in a container reports the login it was refused for', () => {
    const fingerprint = claudeLoginFingerprint(fs.readFileSync(path.join(dir, '.credentials.json')));
    assert.equal(settleClaudeHostRefresh(dir, JSON.stringify({ status: 'failed', mtimeMs: 1, detail: 'HTTP 400', login: fingerprint })), 'failed');
    assert.equal(claudeRejectedRefreshLogin(dir), fingerprint);
    resetClaudeOAuthRefreshState();
    settleClaudeHostRefresh(dir, JSON.stringify({ status: 'failed', mtimeMs: 1, detail: 'HTTP 400', login: 'not a fingerprint' }));
    assert.equal(claudeRejectedRefreshLogin(dir), undefined);
});

/** A login whose access token is still current: the pre-refresh leaves it alone. */
function storeCurrentLogin(refreshToken: string): string {
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: { accessToken: `access-${refreshToken}`, refreshToken, expiresAt: Date.now() + 60 * 60_000 },
    }));
    return storedFingerprint();
}

const MEASURED = { name: 'claude', usage: { session: { percent: 12 } }, error: null };

test('a usage measurement with a current access token clears the failure of the login it used', async () => {
    const login = storeCurrentLogin('rejected-refresh');
    // A run saw the refresh of this login rejected, though its access token is still current.
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login }), true);

    // The probe's pre-refresh has nothing to do, so it says nothing about the login.
    let fetched = false;
    const status = await ensureFreshClaudeCredentials(dir, { fetchImpl: async () => { fetched = true; return ROTATED(); } });
    assert.equal(status, 'fresh');
    assert.equal(fetched, false);
    await noteClaudeProbeRefresh('claude-1', dir, status);
    assert.ok(await failureOf(login), 'a token still current proves nothing yet');

    // The probe measures usage with that login.
    const staged = stageClaudeProbeLogin('claude-1', dir);
    assert.equal(staged.login, login);
    await noteClaudeProbeMeasured(staged, MEASURED, Date.now());
    assert.equal(await failureOf(login), undefined);
    assert.equal(storedLoginRejected(await failureOf(login), fs.readFileSync(path.join(dir, '.credentials.json'))), false);
});

test('a usage row with an error, or none, clears nothing', async () => {
    const login = storeCurrentLogin('rejected-refresh');
    await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login });
    const staged = stageClaudeProbeLogin('claude-1', dir);
    await noteClaudeProbeMeasured(staged, { name: 'claude', usage: {}, error: 'OAuth session expired' }, Date.now());
    await noteClaudeProbeMeasured(staged, { name: 'claude', usage: {}, error: null }, Date.now());
    await noteClaudeProbeMeasured(staged, undefined, Date.now());
    assert.ok(await failureOf(login));
});

test('a usage measurement clears nothing for a login stored while the probe ran', async () => {
    storeCurrentLogin('login-a');
    const staged = stageClaudeProbeLogin('claude-1', dir);
    // A re-login stores login B while the probe runs, and a run sees B rejected.
    const loginB = storeCurrentLogin('login-b');
    await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login: loginB });

    await noteClaudeProbeMeasured(staged, MEASURED, Date.now());
    assert.ok(await failureOf(loginB), 'the measurement says nothing of login B');
});

test('a usage measurement taken before a later rejection of the same login does not lift it', async () => {
    const login = storeCurrentLogin('login-a');
    const staged = stageClaudeProbeLogin('claude-1', dir);
    const measuredAt = Date.now() - 1_000;
    await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login });
    await noteClaudeProbeMeasured(staged, MEASURED, measuredAt);
    assert.ok(await failureOf(login));
});

const OAUTH_EXPIRED = 'Failed to authenticate: OAuth session expired and could not be refreshed';

test('a measurement refused for an OAuth-expired login records the login the probe staged', async () => {
    // The token still looks current, so the pre-refresh says nothing; only the measurement finds the login refused.
    const login = storeCurrentLogin('revoked-refresh');
    const status = await ensureFreshClaudeCredentials(dir, { fetchImpl: async () => ROTATED() });
    assert.equal(status, 'fresh');
    await noteClaudeProbeRefresh('claude-1', dir, status);
    assert.equal(await failureOf(login), undefined);

    const staged = stageClaudeProbeLogin('claude-1', dir);
    const measuredAt = Date.now();
    await noteClaudeProbeMeasured(staged, { name: 'claude', usage: {}, error: OAUTH_EXPIRED }, measuredAt);
    const failure = await failureOf(login);
    assert.equal(failure?.source, 'probe');
    assert.equal(failure?.recordedAt, measuredAt);
    assert.ok(storedLoginRejected(failure, fs.readFileSync(path.join(dir, '.credentials.json'))));
});

test('a rate-limited or unreachable measurement records nothing', async () => {
    const login = storeCurrentLogin('good-refresh');
    const staged = stageClaudeProbeLogin('claude-1', dir);
    for (const error of [
        'API Error: 429 rate_limit_error: Number of request tokens has exceeded your per-minute rate limit',
        'API Error: Connection error. getaddrinfo ENOTFOUND api.anthropic.com',
        'Timeout waiting for usage',
    ]) {
        await noteClaudeProbeMeasured(staged, { name: 'claude', usage: {}, error }, Date.now());
    }
    assert.equal(await failureOf(login), undefined);
});

test('an OAuth-expired measurement records nothing once the store holds another login', async () => {
    const loginA = storeCurrentLogin('login-a');
    const staged = stageClaudeProbeLogin('claude-1', dir);
    // A re-login stores login B while the probe runs with A.
    const loginB = storeCurrentLogin('login-b');
    await noteClaudeProbeMeasured(staged, { name: 'claude', usage: {}, error: OAUTH_EXPIRED }, Date.now());
    assert.equal(await failureOf(loginA), undefined);
    assert.equal(await failureOf(loginB), undefined);
});

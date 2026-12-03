import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    CLAUDE_TOKEN_EXPIRY_BUFFER_MS,
    ensureFreshClaudeCredentials,
    resetClaudeOAuthRefreshState,
} from '../packages/core/src/services/agentTankClaudeOAuthRefresh.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-claude-oauth-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    resetClaudeOAuthRefreshState();
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('returns unavailable when credentials file does not exist', async () => {
    const dir = makeTempDir();
    let fetchCalls = 0;
    const status = await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
        },
    });
    assert.equal(status, 'unavailable');
    assert.equal(fetchCalls, 0);
});

test('skips refresh when access token is still outside the expiry buffer', async () => {
    const dir = makeTempDir();
    const now = 1_700_000_000_000;
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
        claudeAiOauth: {
            accessToken: 'still-valid',
            refreshToken: 'refresh-1',
            expiresAt: now + CLAUDE_TOKEN_EXPIRY_BUFFER_MS + 60_000,
        },
    }));

    let fetchCalls = 0;
    const status = await ensureFreshClaudeCredentials(dir, {
        now: () => now,
        fetchImpl: async () => {
            fetchCalls += 1;
            return new Response('{}', { status: 200 });
        },
    });
    assert.equal(status, 'fresh');
    assert.equal(fetchCalls, 0);
});

test('refreshes expired token and atomically persists rotated tokens with 0600 permissions', async () => {
    const dir = makeTempDir();
    const now = 1_700_000_000_000;
    const credPath = path.join(dir, '.credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({
        claudeAiOauth: {
            accessToken: 'expired-access',
            refreshToken: 'old-refresh',
            expiresAt: now - 1_000,
            scopes: ['user:profile', 'user:inference'],
            subscriptionType: 'team',
        },
        otherKey: 'preserve-me',
    }));

    let capturedBody = '';
    const status = await ensureFreshClaudeCredentials(dir, {
        now: () => now,
        fetchImpl: async (_url, init) => {
            capturedBody = String(init?.body ?? '');
            return new Response(JSON.stringify({
                access_token: 'new-access',
                refresh_token: 'rotated-refresh',
                expires_in: 28800,
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
    });

    assert.equal(status, 'refreshed');
    const parsedRequest = JSON.parse(capturedBody) as Record<string, string>;
    assert.equal(parsedRequest.grant_type, 'refresh_token');
    assert.equal(parsedRequest.refresh_token, 'old-refresh');

    const persisted = JSON.parse(fs.readFileSync(credPath, 'utf8')) as {
        claudeAiOauth: Record<string, unknown>;
        otherKey: string;
    };
    assert.equal(persisted.otherKey, 'preserve-me');
    assert.equal(persisted.claudeAiOauth.accessToken, 'new-access');
    assert.equal(persisted.claudeAiOauth.refreshToken, 'rotated-refresh');
    assert.equal(persisted.claudeAiOauth.expiresAt, now + 28800 * 1000);
    assert.deepEqual(persisted.claudeAiOauth.scopes, ['user:profile', 'user:inference']);
    assert.equal(persisted.claudeAiOauth.subscriptionType, 'team');
    assert.equal(fs.statSync(credPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('backs off after failed refresh until cooldown expires or host credentials file changes', async () => {
    const dir = makeTempDir();
    let currentTime = 1_700_000_000_000;
    const credPath = path.join(dir, '.credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({
        claudeAiOauth: {
            accessToken: 'expired-access',
            refreshToken: 'burned-refresh',
            expiresAt: currentTime - 1_000,
        },
    }));

    let fetchCalls = 0;
    const failingFetch: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response('{"error":{"type":"rate_limit_error"}}', { status: 429 });
    };

    assert.equal(await ensureFreshClaudeCredentials(dir, {
        now: () => currentTime,
        fetchImpl: failingFetch,
        cooldownMs: 60_000,
    }), 'failed');
    assert.equal(fetchCalls, 1);

    // Immediate retry stays in cooldown without hitting Anthropic again.
    currentTime += 10_000;
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        now: () => currentTime,
        fetchImpl: failingFetch,
        cooldownMs: 60_000,
    }), 'cooldown');
    assert.equal(fetchCalls, 1);

    // Re-authenticating (updating file mtime) clears the cooldown immediately.
    const nextMtime = new Date(fs.statSync(credPath).mtimeMs + 5_000);
    fs.writeFileSync(credPath, JSON.stringify({
        claudeAiOauth: {
            accessToken: 'expired-again',
            refreshToken: 'fresh-refresh',
            expiresAt: currentTime - 1_000,
        },
    }));
    fs.utimesSync(credPath, nextMtime, nextMtime);

    assert.equal(await ensureFreshClaudeCredentials(dir, {
        now: () => currentTime,
        fetchImpl: async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify({
                access_token: 'recovered-access',
                refresh_token: 'recovered-refresh',
                expires_in: 3600,
            }), { status: 200 });
        },
        cooldownMs: 60_000,
    }), 'refreshed');
    assert.equal(fetchCalls, 2);
});

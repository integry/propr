import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, scryptSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
    buildClaudeRefreshScript,
    CLAUDE_TOKEN_EXPIRY_BUFFER_MS,
    ensureFreshClaudeCredentials,
    resetClaudeOAuthRefreshState,
    settleClaudeHostRefresh,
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

function writeExpired(dir: string, expiresAt: unknown = Date.now() - 1_000, refreshToken = 'refresh-1'): string {
    const file = path.join(dir, '.credentials.json');
    fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken, expiresAt }, other: 1 }));
    return file;
}

const readOauth = (file: string) =>
    (JSON.parse(fs.readFileSync(file, 'utf8')) as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth;

for (const [label, expiry] of [
    ['omitted', {}], ['null', { expires_in: null }], ['a string', { expires_in: '28800' }],
    ['zero', { expires_in: 0 }], ['negative', { expires_in: -1 }], ['overflowing', { expires_in: 1e306 }],
    ['inside the expiry buffer', { expires_in: 60 }],
] as const) {
    test(`keeps rotated tokens but backs off when the response expiry is ${label}`, async () => {
        const dir = makeTempDir();
        let currentTime = Date.now();
        const file = writeExpired(dir, currentTime - 1_000);
        const sent: string[] = [];
        let body: Record<string, unknown> = { access_token: 'new', refresh_token: 'refresh-2', ...expiry };
        const run = () => ensureFreshClaudeCredentials(dir, {
            now: () => currentTime,
            cooldownMs: 60_000,
            fetchImpl: async (_url, init) => {
                sent.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
                return new Response(JSON.stringify(body));
            },
        });

        assert.equal(await run(), 'failed');
        assert.equal(readOauth(file).accessToken, 'new');
        assert.equal(readOauth(file).refreshToken, 'refresh-2');
        assert.equal(await run(), 'cooldown');

        currentTime += 61_000;
        body = { access_token: 'newer', refresh_token: 'refresh-3', expires_in: 28800 };
        assert.equal(await run(), 'refreshed');
        assert.deepEqual(sent, ['refresh-1', 'refresh-2']);
        assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    });
}

test('an expired string timestamp is refreshed, because Agent Tank would coerce it', async () => {
    const dir = makeTempDir();
    writeExpired(dir, String(Date.now() - 1_000));
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 28800 })),
    }), 'refreshed');
});

test('no token is spent when the replacement cannot be persisted', async (t) => {
    const dir = makeTempDir();
    writeExpired(dir);
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        return write(...args);
    });
    let calls = 0;
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => { calls += 1; return new Response('{}'); },
    }), 'unwritable');
    assert.equal(calls, 0);
});

/** Reject replacing the credential file itself, as a sticky directory does for a non-owner. */
function denyReplacement(t: TestContext, file: string): void {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === file) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
        return rename(from, to);
    });
}

const rotationFiles = (dir: string) => fs.readdirSync(dir).filter(name => name.endsWith('.rotation'));

test('a rotation that cannot replace the file is saved and installed later without a new token', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
        calls += 1;
        return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }));
    };
    denyReplacement(t, file);

    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'unwritable');
    assert.equal(calls, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-1');
    assert.equal(rotationFiles(dir).length, 1);
    assert.equal(fs.readdirSync(dir).length, 2);
    // Still not replaceable: the saved rotation is kept and no token is spent.
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'unwritable');
    assert.equal(calls, 1);

    t.mock.restoreAll();
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'refreshed');
    assert.equal(calls, 1);
    assert.equal(readOauth(file).accessToken, 'new');
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { other: number }).other, 1);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('a sticky directory that forbids replacing the file is detected before a token is requested', async (t) => {
    const dir = makeTempDir();
    writeExpired(dir);
    fs.chmodSync(dir, 0o1777);
    const owner = fs.statSync(dir).uid;
    t.mock.method(process as { getuid: () => number }, 'getuid', () => owner + 4242);
    let calls = 0;
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => { calls += 1; return new Response('{}'); },
    }), 'unwritable');
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

const rotatingFetch = () => {
    const counter = { calls: 0 };
    const fetchImpl: typeof fetch = async () => {
        counter.calls += 1;
        return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }));
    };
    return { counter, fetchImpl };
};

/** Fail writing the rotated contents into the temporary file, as a full disk does. */
function failPopulatedTmpWrite(t: TestContext): void {
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).endsWith('.tmp') && args[1] !== '') {
            throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
        }
        return write(...args);
    });
}

test('a rotation that cannot be written is reported as failed and backs off', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    failPopulatedTmpWrite(t);

    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-1');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    // The spent token is not posted again during the cooldown.
    t.mock.restoreAll();
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'cooldown');
    assert.equal(counter.calls, 1);
});

for (const step of ['chmodSync', 'statSync'] as const) {
    test(`a fully written rotation survives a ${step} failure and is installed without a new token`, async (t) => {
        const dir = makeTempDir();
        const file = writeExpired(dir);
        const { counter, fetchImpl } = rotatingFetch();
        const original = fs[step] as (...args: unknown[]) => unknown;
        t.mock.method(fs, step, (...args: unknown[]) => {
            if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('io'), { code: 'EIO' });
            return original(...args);
        });

        assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'unwritable');
        assert.equal(readOauth(file).refreshToken, 'refresh-1');
        assert.equal(rotationFiles(dir).length, 1);
        assert.equal(fs.readdirSync(dir).length, 2);

        t.mock.restoreAll();
        resetClaudeOAuthRefreshState();
        assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'refreshed');
        assert.equal(counter.calls, 1);
        assert.equal(readOauth(file).refreshToken, 'refresh-2');
        assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    });
}

test('a login after a rotation was saved makes the saved rotation obsolete', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    denyReplacement(t, file);
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 })),
    }), 'unwritable');
    t.mock.restoreAll();

    writeExpired(dir, Date.now() + 3_600_000, 'relogin');
    assert.equal(await ensureFreshClaudeCredentials(dir), 'fresh');
    assert.equal(readOauth(file).refreshToken, 'relogin');
    // The superseded rotation holds live credentials: it is removed.
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

for (const [label, expiresIn, expected] of [['fresh', 3_600_000, 'fresh'], ['expired', -1_000, 'failed']] as const) {
    test(`a ${label} login that lands during the refresh is not overwritten`, async () => {
        const dir = makeTempDir();
        const file = writeExpired(dir);
        assert.equal(await ensureFreshClaudeCredentials(dir, {
            fetchImpl: async () => {
                writeExpired(dir, Date.now() + expiresIn, 'relogin');
                return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }));
            },
        }), expected);
        assert.equal(readOauth(file).refreshToken, 'relogin');
        assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    });
}

test('credentials deleted during the refresh are not reinstalled', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => {
            fs.rmSync(file);
            return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }));
        },
    }), 'unavailable');
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('credentials unreadable after the refresh are not overwritten, and the rotation is kept', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    const read = fs.readFileSync;
    let denyRead = false;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (denyRead && String(args[0]) === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read(...args);
    });
    const rename = fs.renameSync;
    const renamedOnto: string[] = [];
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        renamedOnto.push(String(to));
        return rename(from, to);
    });

    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async (...args) => {
            denyRead = true;
            return fetchImpl(...args);
        },
    }), 'unwritable');
    assert.equal(counter.calls, 1);
    assert.equal(renamedOnto.includes(file), false);
    assert.equal(rotationFiles(dir).length, 1);

    // Once the current version can be checked, the rotation is installed.
    denyRead = false;
    t.mock.restoreAll();
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'refreshed');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('a rotation kept for unreadable credentials is not installed over a login', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    const read = fs.readFileSync;
    let denyRead = false;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (denyRead && String(args[0]) === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read(...args);
    });
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async (...args) => {
            writeExpired(dir, Date.now() + 3_600_000, 'relogin');
            denyRead = true;
            return fetchImpl(...args);
        },
    }), 'unwritable');
    t.mock.restoreAll();

    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'fresh');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).refreshToken, 'relogin');
});

/** Run the container program in a plain Node process against a local token endpoint. */
async function runHostScript(dir: string, endpoint: string, script = buildClaudeRefreshScript(dir, dir, endpoint), input?: object): Promise<string> {
    const child = spawn(process.execPath, ['-e', script], {
        env: { PATH: process.env.PATH }, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'],
    });
    if (input) child.stdin?.end(JSON.stringify(input));
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    await new Promise(resolve => child.on('close', resolve));
    return stdout;
}

async function tokenServer(t: TestContext, reply: () => [number, object]): Promise<{ endpoint: string; requests: () => number }> {
    let requests = 0;
    const server = http.createServer((_req, res) => {
        requests += 1;
        const [status, body] = reply();
        res.writeHead(status).end(JSON.stringify(body));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, requests: () => requests };
}

test('a pasted token in the daemon store bypasses expired file credentials without disclosing either token', async t => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const original = fs.readFileSync(file, 'utf8');
    const settings = path.join(dir, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-pasted-token' } }));
    const { endpoint, requests } = await tokenServer(t, () => [401, {}]);
    const stdout = await runHostScript(dir, endpoint);
    assert.equal(requests(), 0, 'must not refresh an unrelated login when a pasted token takes precedence');
    assert.equal(settleClaudeHostRefresh(dir, stdout), 'pasted');
    assert.doesNotMatch(stdout, /synthetic-pasted-token|refresh-1/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    fs.writeFileSync(settings, '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"  "}}');
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, endpoint)), 'failed');
    assert.equal(requests(), 1);
});

test('the host refresh program persists rotation, honours cooldowns and prints no credentials', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    let reply: [number, object] = [429, {}];
    let requests = 0;
    const server = http.createServer((_req, res) => {
        requests += 1;
        res.writeHead(reply[0]).end(JSON.stringify(reply[1]));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const poll = async () => {
        const stdout = await runHostScript(dir, endpoint);
        assert.doesNotMatch(stdout, /secret-|refresh-1/);
        return settleClaudeHostRefresh(dir, stdout);
    };

    assert.equal(await poll(), 'failed');
    assert.equal(await poll(), 'cooldown');
    assert.equal(requests, 1);

    // Rotation without an expiry is kept, withheld and backed off as well.
    resetClaudeOAuthRefreshState();
    reply = [200, { access_token: 'secret-access', refresh_token: 'secret-2' }];
    assert.equal(await poll(), 'failed');
    assert.equal(readOauth(file).refreshToken, 'secret-2');
    assert.equal(await poll(), 'cooldown');
    assert.equal(requests, 2);

    resetClaudeOAuthRefreshState();
    reply = [200, { access_token: 'secret-access', refresh_token: 'secret-3', expires_in: 28800 }];
    assert.equal(await poll(), 'refreshed');
    assert.equal(readOauth(file).refreshToken, 'secret-3');
    assert.equal(await poll(), 'fresh');
    assert.equal(requests, 3);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('a host refresh without a result blocks further token requests but not fresh credentials', async () => {
    const dir = makeTempDir();
    writeExpired(dir);
    assert.equal(settleClaudeHostRefresh(dir, ''), 'failed');
    // Cooldown applies whatever version the file has, so no request is made.
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, 'http://127.0.0.1:1/')), 'cooldown');
    writeExpired(dir, Date.now() + 3_600_000);
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, 'http://127.0.0.1:1/')), 'fresh');
});

test('the host refresh program installs a rotation saved by an unprivileged run without a token request', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    denyReplacement(t, file);
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => new Response(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 })),
    }), 'unwritable');
    t.mock.restoreAll();

    // Nothing listens on this endpoint: any token request would fail the run.
    const stdout = await runHostScript(dir, 'http://127.0.0.1:1/');
    assert.doesNotMatch(stdout, /refresh-2|new/);
    assert.equal(settleClaudeHostRefresh(dir, stdout), 'refreshed');
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

const tokenReply = (): [number, object] => [200, { access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }];

/** Backdate a file beyond the age at which a lock or temporary file counts as abandoned. */
function abandon(file: string): void {
    const past = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(file, past, past);
}

test('a fresh file costs no key derivation, and an expired token is derived once per process', async () => {
    const dir = makeTempDir();
    let derivations = 0;
    const scryptImpl = ((...args: Parameters<typeof scryptSync>) => {
        derivations += 1;
        return scryptSync(...args);
    }) as typeof scryptSync;
    writeExpired(dir, Date.now() + 3_600_000);
    for (let poll = 0; poll < 3; poll += 1) {
        assert.equal(await ensureFreshClaudeCredentials(dir, { scryptImpl }), 'fresh');
    }
    assert.equal(derivations, 0);

    writeExpired(dir);
    const fetchImpl: typeof fetch = async () => new Response('{}', { status: 429 });
    assert.equal(await ensureFreshClaudeCredentials(dir, { scryptImpl, fetchImpl }), 'failed');
    assert.equal(await ensureFreshClaudeCredentials(dir, { scryptImpl, fetchImpl }), 'cooldown');
    assert.equal(await ensureFreshClaudeCredentials(dir, { scryptImpl, fetchImpl }), 'cooldown');
    assert.equal(derivations, 1);
});

test('temporary files abandoned by interrupted runs are removed once credentials are usable', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const abandoned = path.join(dir, '.credentials.json.aaaaaaaaaaaa.tmp');
    const live = path.join(dir, '.credentials.json.bbbbbbbbbbbb.tmp');
    fs.writeFileSync(abandoned, '{}', { mode: 0o600 });
    fs.writeFileSync(live, '', { mode: 0o600 });
    abandon(abandoned);

    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => new Response(JSON.stringify(tokenReply()[1])),
    }), 'refreshed');
    // A recent one may belong to a run still in progress.
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.credentials.json', path.basename(live)]);

    abandon(live);
    assert.equal(await ensureFreshClaudeCredentials(dir), 'fresh');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
});

test('a rotation left in its temporary file is kept until a login supersedes it', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { fetchImpl } = rotatingFetch();
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === file || String(to).endsWith('.rotation')) throw Object.assign(new Error('io'), { code: 'EIO' });
        return rename(from, to);
    });
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    t.mock.restoreAll();
    const [leftover] = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
    assert.ok(leftover, 'the only copy of the rotated token must not be deleted');
    assert.equal(readOauth(path.join(dir, leftover)).refreshToken, 'refresh-2');

    writeExpired(dir, Date.now() + 3_600_000, 'relogin');
    abandon(path.join(dir, leftover));
    assert.equal(await ensureFreshClaudeCredentials(dir), 'fresh');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    assert.equal(readOauth(file).refreshToken, 'relogin');
});

test('concurrent refreshes of one file post its refresh token once', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const sent: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
        sent.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
        await new Promise(resolve => setTimeout(resolve, 50));
        return new Response(JSON.stringify(tokenReply()[1]));
    };
    const statuses = await Promise.all([
        ensureFreshClaudeCredentials(dir, { fetchImpl }),
        ensureFreshClaudeCredentials(dir, { fetchImpl }),
    ]);
    assert.deepEqual(statuses.sort(), ['fresh', 'refreshed']);
    assert.deepEqual(sent, ['refresh-1']);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('a refresh held by another process is waited for, not repeated', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const lock = path.join(dir, '.credentials.json.lock');
    fs.writeFileSync(lock, 'other-process');
    let calls = 0;
    const fetchImpl: typeof fetch = async () => { calls += 1; return new Response('{}'); };

    // Still held when the wait ends: no request, and the other's lock stays.
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl, lockWaitMs: 300 }), 'failed');
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'other-process');

    resetClaudeOAuthRefreshState();
    setTimeout(() => {
        writeExpired(dir, Date.now() + 3_600_000, 'refresh-2');
        fs.rmSync(lock);
    }, 100);
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl, lockWaitMs: 5_000 }), 'fresh');
    assert.equal(calls, 0);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
});

test('a scoped refresh rechecks its exact file under the lock before spending a replaced login', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const lock = path.join(dir, '.credentials.json.lock');
    fs.writeFileSync(lock, 'other-process');
    const expectedDigest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    let calls = 0;
    const fetchImpl: typeof fetch = async () => { calls++; return new Response('{}'); };
    const pending = ensureFreshClaudeCredentials(dir, { expectedDigest, fetchImpl, lockWaitMs: 2000 });

    // The first synchronous snapshot matched A, but releasing the competing
    // lock supplies a different expired B. It must not be sent upstream.
    writeExpired(dir, Date.now() - 3_600_000, 'fixture-different-refresh');
    fs.rmSync(lock);
    assert.equal(await pending, 'identity_unverified');
    assert.equal(calls, 0);
    assert.equal(readOauth(file).refreshToken, 'fixture-different-refresh');
});

test('a lock abandoned by a dead process is taken over', async () => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const lock = path.join(dir, '.credentials.json.lock');
    fs.writeFileSync(lock, 'dead-process');
    abandon(lock);
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => new Response(JSON.stringify(tokenReply()[1])),
        lockWaitMs: 300,
    }), 'refreshed');
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('no token is spent when the lock cannot be created', async (t) => {
    const dir = makeTempDir();
    writeExpired(dir);
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).endsWith('.lock')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        return write(...args);
    });
    let calls = 0;
    assert.equal(await ensureFreshClaudeCredentials(dir, {
        fetchImpl: async () => { calls += 1; return new Response('{}'); },
    }), 'unwritable');
    assert.equal(calls, 0);
});

test('the host refresh program honours a lock held by the backend', async (t) => {
    const dir = makeTempDir();
    writeExpired(dir);
    const lock = path.join(dir, '.credentials.json.lock');
    fs.writeFileSync(lock, 'backend');
    const { endpoint, requests } = await tokenServer(t, tokenReply);
    setTimeout(() => {
        writeExpired(dir, Date.now() + 3_600_000, 'refresh-2');
        fs.rmSync(lock);
    }, 300);
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, endpoint)), 'fresh');
    assert.equal(requests(), 0);
});

/**
 * Compile the module as the production build does (the TypeScript compiler,
 * not the test transpiler), so a helper the build injects into the serialized
 * functions fails here instead of silently in the container.
 */
async function importCompiledModule(tsconfig: string): Promise<typeof import('../packages/core/src/services/agentTankClaudeOAuthRefresh.js')> {
    const root = path.resolve(import.meta.dirname, '..');
    const sources = ['agentTankClaudeOAuthRefresh', 'agentTankClaudeRefreshRejection', 'agentTankClaudeMountedToken', 'accountUsageClaudeRenewal']
        .map(name => ({ name, path: path.join(root, `packages/core/src/services/${name}.ts`) }));
    const config = ts.getParsedCommandLineOfConfigFile(path.join(root, tsconfig), {}, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(String(diagnostic.messageText)); },
    });
    assert.ok(config, `cannot read ${tsconfig}`);
    // A real program emit, so the module format follows the package as in the build.
    const program = ts.createProgram(sources.map(source => source.path), { ...config.options, noEmit: false, declaration: false, sourceMap: false });
    const out = makeTempDir();
    fs.mkdirSync(path.join(out, 'services'));
    fs.mkdirSync(path.join(out, 'utils'));
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(out, 'utils/logger.js'), 'export default { warn() {}, debug() {} };');
    for (const source of sources) {
        let outputText = '';
        program.emit(program.getSourceFile(source.path), (_name, text) => { outputText = text; });
        assert.ok(outputText, `${tsconfig} emitted nothing for ${source.name}`);
        fs.writeFileSync(path.join(out, `services/${source.name}.js`), outputText);
    }
    const modulePath = path.join(out, 'services/agentTankClaudeOAuthRefresh.js');
    return import(pathToFileURL(modulePath).href);
}

for (const tsconfig of ['tsconfig.json', 'packages/core/tsconfig.json']) {
    test(`the refresh program built with ${tsconfig} refreshes in a plain Node process`, async (t) => {
        const built = await importCompiledModule(tsconfig);
        const dir = makeTempDir();
        const file = writeExpired(dir);
        const { endpoint, requests } = await tokenServer(t, tokenReply);

        const stdout = await runHostScript(dir, endpoint, built.buildClaudeRefreshScript(dir, dir, endpoint));
        assert.equal((JSON.parse(stdout) as { status: string }).status, 'refreshed');
        assert.equal(requests(), 1);
        assert.equal(readOauth(file).refreshToken, 'refresh-2');
        assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    });
}

for (const tsconfig of ['tsconfig.json', 'packages/core/tsconfig.json']) {
    test(`mounted prepare/install program built with ${tsconfig} independently verifies the recovery copy`, async t => {
        const built = await importCompiledModule(tsconfig);
        const dir = makeTempDir();
        const file = writeExpired(dir);
        const original = fs.readFileSync(file);
        const digest = createHash('sha256').update(original).digest('hex');
        const { endpoint, requests } = await tokenServer(t, tokenReply);
        const script = built.buildClaudeRefreshScript(dir, dir, endpoint, true);
        const proof = { kind: 'file', digest };
        const before = JSON.parse(await runHostScript(dir, endpoint, script, { ...proof, phase: 'prepare' }));
        assert.equal(before.status, 'staged');
        assert.equal(before.receipt.before, digest);
        assert.equal(requests(), 1);
        assert.deepEqual(fs.readFileSync(file), original);
        const recovered = JSON.parse(await runHostScript(dir, endpoint, script, { ...proof, phase: 'prepare' }));
        assert.equal(recovered.status, 'recoverable');
        assert.deepEqual(recovered.receipt, before.receipt);
        const install = { ...proof, phase: 'install', receipt: before.receipt };
        const mismatch = { ...install, receipt: { ...before.receipt, after: '0'.repeat(64) } };
        assert.equal(JSON.parse(await runHostScript(dir, endpoint, script, mismatch)).status, 'identity_unverified');
        assert.deepEqual(fs.readFileSync(file), original);
        assert.equal(JSON.parse(await runHostScript(dir, endpoint, script, install)).status, 'refreshed');
        assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
        assert.equal(readOauth(file).refreshToken, 'refresh-2');
        assert.equal(requests(), 1, 'neither recovery nor rejected install hits the provider');
    });
}

import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    buildClaudeRefreshInput,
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

test('a rotation that cannot be written is retained and installed later without a new token', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    failPopulatedTmpWrite(t);

    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-1');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    // Still failing: the rotation stays held, despite the cooldown nothing is requested.
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    assert.equal(counter.calls, 1);

    t.mock.restoreAll();
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'refreshed');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).accessToken, 'new');
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { other: number }).other, 1);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
});

test('a held rotation is never left to a context that would request with the spent token', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    failPopulatedTmpWrite(t);
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    t.mock.restoreAll();

    // No temporary file can be created: `failed`, so the runner does not fall back.
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).endsWith('.tmp')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        return write(...args);
    });
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    t.mock.restoreAll();

    // The file cannot be read: `failed` rather than `inaccessible` for the same reason.
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (String(args[0]) === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read(...args);
    });
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    t.mock.restoreAll();

    // Not replaceable from here: the held rotation is saved for a context that can.
    denyReplacement(t, file);
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'unwritable');
    assert.equal(rotationFiles(dir).length, 1);
    t.mock.restoreAll();
    resetClaudeOAuthRefreshState();

    // Nothing listens on this endpoint: any token request would fail the run.
    const stdout = await runHostScript(dir, 'http://127.0.0.1:1/');
    assert.equal(settleClaudeHostRefresh(dir, stdout), 'refreshed');
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.equal(counter.calls, 1);
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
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
    // Nothing remains that a later run could install.
    assert.equal(buildClaudeRefreshInput(dir), JSON.stringify({ retained: [] }));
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

/**
 * Run the container program in a plain Node process against a local token
 * endpoint, handing it this process's rotations as the runner does.
 */
async function runHostScript(
    dir: string,
    endpoint: string,
    { preload, input = buildClaudeRefreshInput(dir) }: { preload?: string; input?: string } = {},
): Promise<string> {
    const child = spawn(process.execPath, [
        ...(preload ? ['--require', preload] : []), '-e', buildClaudeRefreshScript(dir, dir, endpoint),
    ], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.end(input);
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    await new Promise(resolve => child.on('close', resolve));
    return stdout;
}

/** A `--require` module failing the populated temporary write, as a full disk would. */
function populatedWriteFailurePreload(): string {
    const file = path.join(makeTempDir(), 'fail-populated-write.cjs');
    fs.writeFileSync(file, [
        'const fs = require("node:fs");',
        'const write = fs.writeFileSync;',
        'fs.writeFileSync = (...args) => {',
        '  if (String(args[0]).endsWith(".tmp") && args[1] !== "") {',
        '    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });',
        '  }',
        '  return write(...args);',
        '};',
    ].join('\n'));
    return file;
}

test('a rotation the host refresh program cannot write outlives it and is installed without a new token', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    let requests = 0;
    const server = http.createServer((_req, res) => {
        requests += 1;
        res.writeHead(200).end(JSON.stringify({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 28800 }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    const stdout = await runHostScript(dir, endpoint, { preload: populatedWriteFailurePreload() });
    assert.equal(settleClaudeHostRefresh(dir, stdout), 'failed');
    assert.equal(requests, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-1');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    // The rotation goes to this process only on the program's stdin, never as an argument.
    const input = buildClaudeRefreshInput(dir);
    assert.match(input, /refresh-2/);
    assert.doesNotMatch(buildClaudeRefreshScript(dir, dir, endpoint), /refresh-2/);

    // Unknown results leave the held rotation in place.
    assert.equal(settleClaudeHostRefresh(dir, ''), 'failed');
    assert.equal(buildClaudeRefreshInput(dir), input);

    // Still unwritable: held again, and the spent token is not sent.
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, endpoint, { preload: populatedWriteFailurePreload() })), 'failed');
    assert.equal(requests, 1);
    assert.equal(buildClaudeRefreshInput(dir), input);

    // Writable again: installed during the cooldown, with no token request.
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, endpoint)), 'refreshed');
    assert.equal(requests, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.equal(readOauth(file).accessToken, 'new');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
    assert.equal(buildClaudeRefreshInput(dir), JSON.stringify({ retained: [] }));
});

test('the host refresh program requests no token without the backend\'s retained rotations', async () => {
    const dir = makeTempDir();
    writeExpired(dir);
    // Nothing listens on this endpoint, yet the outcome names the missing input.
    const stdout = await runHostScript(dir, 'http://127.0.0.1:1/', { input: '' });
    assert.equal((JSON.parse(stdout) as { detail: string }).detail, 'no retained rotations received');
    assert.equal(settleClaudeHostRefresh(dir, stdout), 'failed');
});

test('a rotation retained by this process is handed to the host refresh program', async (t) => {
    const dir = makeTempDir();
    const file = writeExpired(dir);
    const { counter, fetchImpl } = rotatingFetch();
    failPopulatedTmpWrite(t);
    assert.equal(await ensureFreshClaudeCredentials(dir, { fetchImpl }), 'failed');
    t.mock.restoreAll();

    // Nothing listens on this endpoint: any token request would fail the run.
    assert.equal(settleClaudeHostRefresh(dir, await runHostScript(dir, 'http://127.0.0.1:1/')), 'refreshed');
    assert.equal(counter.calls, 1);
    assert.equal(readOauth(file).refreshToken, 'refresh-2');
    assert.deepEqual(fs.readdirSync(dir), ['.credentials.json']);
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

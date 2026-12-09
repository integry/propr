/**
 * The Redis failure store keeps one record per agent login, so a delayed write
 * for an older login never replaces the rejection recorded for the login
 * stored now, whatever order independent connections complete in.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

const hashes = new Map<string, Map<string, string>>();
/** When set, the next MULTI/EXEC waits on it before applying its writes. */
let holdNextExec: Promise<void> | undefined;
let execHeld: (() => void) | undefined;

class FakeRedis {
    on() { return this; }
    disconnect() {}
    async hget(key: string, field: string) { return hashes.get(key)?.get(field) ?? null; }
    async hdel(key: string, field: string) { return hashes.get(key)?.delete(field) ? 1 : 0; }
    async del(key: string) { return hashes.delete(key) ? 1 : 0; }
    multi() {
        const ops: Array<() => void> = [];
        const chain = {
            hset: (key: string, field: string, value: string) => {
                ops.push(() => {
                    const hash = hashes.get(key) ?? new Map<string, string>();
                    hash.set(field, value);
                    hashes.set(key, hash);
                });
                return chain;
            },
            pexpire: () => chain,
            exec: async () => {
                const hold = holdNextExec;
                holdNextExec = undefined;
                if (hold) { execHeld?.(); await hold; }
                for (const op of ops) op();
                return ops.map(() => [null, 1]);
            },
        };
        return chain;
    }
}
await mock.module('ioredis', { namedExports: { Redis: FakeRedis } });

const {
    claudeLoginFingerprint, readAgentAuthFailure, recordClaudeLoginRejected, redisAgentAuthFailureStore,
    clearClaudeLoginRejected, setAgentAuthFailureStore, storedLoginRejected,
} = await import('../src/agents/credentials/agentAuthFailures.js');

let dir: string;

function storeLogin(refreshToken: string): Buffer {
    const content = Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken } }));
    fs.writeFileSync(path.join(dir, '.credentials.json'), content);
    return content;
}

async function rejected(agentId: string, content: Buffer): Promise<boolean> {
    return storedLoginRejected(await readAgentAuthFailure(agentId, claudeLoginFingerprint(content)), content);
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-auth-failure-store-'));
    hashes.clear();
    setAgentAuthFailureStore(redisAgentAuthFailureStore({ REDIS_HOST: 'redis.test' }));
});

afterEach(() => {
    setAgentAuthFailureStore(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a delayed rejection of an older login does not erase the rejection of the login stored since', async () => {
    const loginA = claudeLoginFingerprint(storeLogin('sk-ant-ort01-login-a'));
    let release!: () => void;
    holdNextExec = new Promise(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { execHeld = resolve; });

    // Run A's failure passes its file check, then its write waits on Redis.
    const recordA = recordClaudeLoginRejected('claude-1', dir, 'run', loginA);
    await held;

    // Meanwhile login B is stored and another run sees it rejected.
    const contentB = storeLogin('sk-ant-ort01-login-b');
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, 'run', claudeLoginFingerprint(contentB)), true);
    assert.equal(await rejected('claude-1', contentB), true);

    // A's write lands last.
    release();
    assert.equal(await recordA, true);
    assert.equal(await rejected('claude-1', contentB), true, 'login B stays rejected');
});

test('clearing one login leaves the rejection of another login', async () => {
    const contentA = storeLogin('sk-ant-ort01-login-a');
    await recordClaudeLoginRejected('claude-1', dir, 'run', claudeLoginFingerprint(contentA));
    const contentB = storeLogin('sk-ant-ort01-login-b');
    await recordClaudeLoginRejected('claude-1', dir, 'probe', claudeLoginFingerprint(contentB));

    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentA)), true);
    assert.equal(await rejected('claude-1', contentB), true);
    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentB)), true);
    assert.equal(await rejected('claude-1', contentB), false);
    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentB)), false);
});

test('a rejection recorded for one agent does not apply to another', async () => {
    const content = storeLogin('sk-ant-ort01-shared');
    await recordClaudeLoginRejected('claude-1', dir, 'run', claudeLoginFingerprint(content));
    assert.equal(await rejected('claude-1', content), true);
    assert.equal(await rejected('claude-2', content), false);
});

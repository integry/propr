/**
 * The Redis failure store keeps outcomes per agent login, each with the time
 * it was observed, so a delayed write never outweighs a later outcome: not a
 * rejection of an older login, not a rejection of the same login that has
 * succeeded since, whatever order independent connections complete in.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

/** Sorted sets: key -> member -> score. */
const sets = new Map<string, Map<string, number>>();
/** When set, the next MULTI/EXEC waits on it before applying its commands. */
let holdNextExec: Promise<void> | undefined;
let execHeld: (() => void) | undefined;

function zmscore(key: string, members: string[]) {
    return members.map(member => {
        const value = sets.get(key)?.get(member);
        return value === undefined ? null : String(value);
    });
}

/** `ZADD key GT score member`: adds the member, or raises its score, never lowers it. */
function zaddGreater(key: string, score: number, member: string) {
    const set = sets.get(key) ?? new Map<string, number>();
    const current = set.get(member);
    if (current === undefined || score > current) set.set(member, score);
    sets.set(key, set);
    return current === undefined ? 1 : 0;
}

/** `ZREMRANGEBYSCORE key -inf (max`. */
function zremBelow(key: string, max: string) {
    const bound = Number(max.replace('(', ''));
    let removed = 0;
    for (const [member, score] of sets.get(key) ?? []) {
        if (score < bound) { sets.get(key)!.delete(member); removed++; }
    }
    return removed;
}

class FakeRedis {
    on() { return this; }
    disconnect() {}
    async zmscore(key: string, ...members: string[]) { return zmscore(key, members); }
    async del(key: string) { return sets.delete(key) ? 1 : 0; }
    multi() {
        const ops: Array<() => unknown> = [];
        const chain = {
            zmscore: (key: string, ...members: string[]) => { ops.push(() => zmscore(key, members)); return chain; },
            zadd: (key: string, flag: string, score: number, member: string) => {
                assert.equal(flag, 'GT');
                ops.push(() => zaddGreater(key, score, member));
                return chain;
            },
            zremrangebyscore: (key: string, _min: string, max: string) => { ops.push(() => zremBelow(key, max)); return chain; },
            pexpire: () => { ops.push(() => 1); return chain; },
            exec: async () => {
                const hold = holdNextExec;
                holdNextExec = undefined;
                if (hold) { execHeld?.(); await hold; }
                return ops.map(op => [null, op()]);
            },
        };
        return chain;
    }
}
await mock.module('ioredis', { namedExports: { Redis: FakeRedis } });

const {
    claudeLoginFingerprint, readAgentAuthFailure, recordClaudeLoginRejected, redisAgentAuthFailureStore,
    clearClaudeLoginRejected, noteClaudeRunAuthOutcome, setAgentAuthFailureStore, storedLoginRejected,
} = await import('../src/agents/credentials/agentAuthFailures.js');

const OAUTH_EXPIRED = 'Failed to authenticate: OAuth session expired and could not be refreshed';

let dir: string;

function storeLogin(refreshToken: string): Buffer {
    const content = Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken } }));
    fs.writeFileSync(path.join(dir, '.credentials.json'), content);
    return content;
}

async function rejected(agentId: string, content: Buffer): Promise<boolean> {
    return storedLoginRejected(await readAgentAuthFailure(agentId, claudeLoginFingerprint(content)), content);
}

/** Hold the next store write after its file check; `release` lets it land. */
function holdNextWrite(): { held: Promise<void>; release: () => void } {
    let release!: () => void;
    holdNextExec = new Promise(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { execHeld = resolve; });
    return { held, release };
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-auth-failure-store-'));
    sets.clear();
    holdNextExec = undefined;
    setAgentAuthFailureStore(redisAgentAuthFailureStore({ REDIS_HOST: 'redis.test' }));
});

afterEach(() => {
    setAgentAuthFailureStore(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a delayed rejection of an older login does not erase the rejection of the login stored since', async () => {
    const loginA = claudeLoginFingerprint(storeLogin('sk-ant-ort01-login-a'));
    const { held, release } = holdNextWrite();

    // Run A's failure passes its file check, then its write waits on Redis.
    const recordA = recordClaudeLoginRejected('claude-1', dir, { source: 'run', login: loginA });
    await held;

    // Meanwhile login B is stored and another run sees it rejected.
    const contentB = storeLogin('sk-ant-ort01-login-b');
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login: claudeLoginFingerprint(contentB) }), true);
    assert.equal(await rejected('claude-1', contentB), true);

    // A's write lands last.
    release();
    assert.equal(await recordA, true);
    assert.equal(await rejected('claude-1', contentB), true, 'login B stays rejected');
});

test('a delayed rejection does not undo a later success with the same login', async () => {
    const content = storeLogin('sk-ant-ort01-login-l');
    const login = claudeLoginFingerprint(content);
    const agent = { id: 'claude-1', type: 'claude' as const, configPath: dir };
    const { held, release } = holdNextWrite();

    // Run A fails with login L; its failure passes the file check, then its write waits on Redis.
    const runA = noteClaudeRunAuthOutcome(agent, { success: false, error: OAUTH_EXPIRED }, login);
    await held;

    // A later run succeeds with the same login L, while A's write is still on its way.
    await noteClaudeRunAuthOutcome(agent, { success: true }, login);
    assert.equal(await rejected('claude-1', content), false);

    // A's write lands last: it was observed before the success, so it is not in force.
    release();
    await runA;
    assert.equal(await rejected('claude-1', content), false, 'login L stays usable after the later success');

    // A failure observed after that success is in force again.
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login, observedAt: Date.now() + 1_000 }), true);
    assert.equal(await rejected('claude-1', content), true);
});

test('a delayed success does not undo a later rejection of the same login', async () => {
    const content = storeLogin('sk-ant-ort01-login-l');
    const login = claudeLoginFingerprint(content);
    const { held, release } = holdNextWrite();
    const now = Date.now();

    // A run that succeeded with L is slow to note it.
    const success = clearClaudeLoginRejected('claude-1', login, now - 1_000);
    await held;
    // A run that failed with L after that records the rejection first.
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login, observedAt: now }), true);

    release();
    assert.equal(await success, false, 'the earlier success lifts nothing');
    assert.equal(await rejected('claude-1', content), true);
});

test('a rejection observed before a recorded success of the same login is not in force', async () => {
    const content = storeLogin('sk-ant-ort01-login-l');
    const login = claudeLoginFingerprint(content);
    const now = Date.now();
    await clearClaudeLoginRejected('claude-1', login, now);
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'probe', login, observedAt: now - 1_000 }), false);
    assert.equal(await rejected('claude-1', content), false);
});

test('clearing one login leaves the rejection of another login', async () => {
    const contentA = storeLogin('sk-ant-ort01-login-a');
    await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login: claudeLoginFingerprint(contentA) });
    const contentB = storeLogin('sk-ant-ort01-login-b');
    await recordClaudeLoginRejected('claude-1', dir, { source: 'probe', login: claudeLoginFingerprint(contentB) });

    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentA)), true);
    assert.equal(await rejected('claude-1', contentB), true);
    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentB)), true);
    assert.equal(await rejected('claude-1', contentB), false);
    assert.equal(await clearClaudeLoginRejected('claude-1', claudeLoginFingerprint(contentB)), false);
});

test('outcomes older than the retention bound are dropped', async () => {
    const content = storeLogin('sk-ant-ort01-login-l');
    const login = claudeLoginFingerprint(content);
    assert.equal(await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login, observedAt: Date.now() - 31 * 24 * 60 * 60_000 }), false);
    assert.equal(await rejected('claude-1', content), false);
});

test('a rejection recorded for one agent does not apply to another', async () => {
    const content = storeLogin('sk-ant-ort01-shared');
    await recordClaudeLoginRejected('claude-1', dir, { source: 'run', login: claudeLoginFingerprint(content) });
    assert.equal(await rejected('claude-1', content), true);
    assert.equal(await rejected('claude-2', content), false);
});

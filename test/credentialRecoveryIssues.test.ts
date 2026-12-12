import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
    canonicalCredentialHashes, clearCredentialRecoveryIssue, listCredentialRecoveryIssues, recordCredentialRecoveryIssue,
    setCredentialRecoveryIssueStore, withCredentialRecoveryIssues,
} from '../packages/core/src/services/credentialRecoveryIssues.ts';

test('Agent Tank shows a provider whose refreshed login was not written back until its token changes', async t => {
    setCredentialRecoveryIssueStore(null);
    t.after(() => setCredentialRecoveryIssueStore(undefined));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-issue-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, '.credentials.json'), 'dead token');
    await recordCredentialRecoveryIssue('fly:agents:m1', {
        provider: 'claude', location: 'Fly app agents, Machine m1, /home/node/.claude', reason: 'export failed', taskId: 'task-1',
        canonicalRoot: root, canonical: canonicalCredentialHashes(root, ['.credentials.json']),
    });

    const usage = { session: { percent: 10 } };
    const agents = await withCredentialRecoveryIssues({ claude: { name: 'claude', usage }, codex: { name: 'codex', usage: {} } });
    assert.match(agents.claude.error!, /^Credentials need recovery: .*Fly app agents, Machine m1, \/home\/node\/\.claude/);
    assert.deepEqual(agents.claude.usage, usage);
    assert.equal(agents.codex.error, undefined);
    assert.match((await withCredentialRecoveryIssues({})).claude.error!, /Credentials need recovery/);

    // A new login (or a later recovery) replaces the dead token: the issue resolves itself.
    fs.writeFileSync(path.join(root, '.credentials.json'), 'new login');
    assert.deepEqual(await listCredentialRecoveryIssues(), {});
    assert.equal((await withCredentialRecoveryIssues({ claude: { name: 'claude', usage } })).claude.error, undefined);

    await recordCredentialRecoveryIssue('fly:agents:m2', { provider: 'claude', location: 'x', reason: 'y', canonicalRoot: root, canonical: canonicalCredentialHashes(root, ['.credentials.json']) });
    await clearCredentialRecoveryIssue('fly:agents:m2');
    assert.deepEqual(await listCredentialRecoveryIssues(), {});
});

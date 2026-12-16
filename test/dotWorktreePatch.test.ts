import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyDotWorktreePatch, worktreeRevision } from '../packages/core/src/agents/dot/dotWorktreePatch.js';
import { readDotWorkerConfig } from '../packages/core/src/agents/dot/dotWorkerConfig.js';

function setup(name: string) {
    const dir = mkdtempSync(join(tmpdir(), 'propr-dot-test-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q'); git('config', 'user.name', 'Dot test'); git('config', 'user.email', 'dot@example.invalid');
    writeFileSync(join(dir, name), 'first\n');
    git('add', '--', name); git('commit', '-qm', 'fixture');
    const sha = worktreeRevision(dir);
    writeFileSync(join(dir, name), 'second\n');
    const patch = git('diff');
    git('restore', '--', name);
    return { dir, git, sha, patch, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the Dot patch edits only the pinned ProPR worktree, without staging or committing', t => {
    const { dir, sha, patch, git, cleanup } = setup('notes with spaces.md');
    t.after(cleanup);
    assert.deepEqual(applyDotWorktreePatch(dir, sha, patch), ['notes with spaces.md']);
    assert.equal(readFileSync(join(dir, 'notes with spaces.md'), 'utf8'), 'second\n');
    assert.equal(git('diff', '--cached'), '');
    assert.equal(worktreeRevision(dir), sha);
});

test('rejects stale commits and changed worktrees before making edits', t => {
    const { dir, sha, patch, cleanup } = setup('notes.md');
    t.after(cleanup);
    assert.throws(() => applyDotWorktreePatch(dir, '0'.repeat(40), patch), /changed/);
    writeFileSync(join(dir, 'dirty.md'), 'locally modified\n');
    assert.throws(() => applyDotWorktreePatch(dir, sha, patch), /clean/);
    assert.equal(readFileSync(join(dir, 'notes.md'), 'utf8'), 'first\n');
});

test('rejects protected paths and symlink modes without a partial apply', t => {
    const { dir, sha, patch, git, cleanup } = setup('.env');
    t.after(cleanup);
    assert.throws(() => applyDotWorktreePatch(dir, sha, patch), /safely apply/);
    symlinkSync('.env', join(dir, 'alias'));
    git('add', 'alias');
    const symlinkPatch = git('diff', '--cached');
    git('reset', '-q', 'HEAD', '--', 'alias');
    rmSync(join(dir, 'alias'));
    assert.throws(() => applyDotWorktreePatch(dir, sha, symlinkPatch), /safely apply/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'first\n');
});

test('does not allow adding ProPR control files', t => {
    const { dir, sha, cleanup } = setup('notes.md');
    t.after(cleanup);
    const patch = ['diff --git a/.propr/setup.sh b/.propr/setup.sh', 'new file mode 100644',
        '--- /dev/null', '+++ b/.propr/setup.sh', '@@ -0,0 +1 @@', '+# Test fixture', ''].join('\n');
    assert.throws(() => applyDotWorktreePatch(dir, sha, patch), /safely apply/);
});

test('rejects malformed, oversized and duplicate worker configuration', () => {
    const worker = { id: 'dot-1', tokenSha256: 'a'.repeat(64), repositories: ['Org/Repo'] };
    assert.deepEqual(readDotWorkerConfig(JSON.stringify([worker])), [{ ...worker, repositories: ['org/repo'] }]);
    for (const raw of ['', 'not json', JSON.stringify([worker, worker]), JSON.stringify([{ ...worker, extra: true }]),
        JSON.stringify([{ ...worker, repositories: ['org/..'] }]), JSON.stringify([{ ...worker, repositories: ['org/repo', 'Org/Repo'] }])]) {
        assert.deepEqual(readDotWorkerConfig(raw), []);
    }
});

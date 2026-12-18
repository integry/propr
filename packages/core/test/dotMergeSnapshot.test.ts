import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bindDotMergeCarrier, captureDotMergeSnapshot, validateDotMergeResolutions } from '../src/agents/dot/dotMergeSnapshot.js';

const UNSUPPORTED = /Dot cannot safely resolve these merge conflicts/;
const PATH = 'docs/example.txt';
const fixtureDefaults = { base: 'original\n', ours: 'our title\n', theirs: 'their title\n' };

function git(cwd: string, ...args: string[]) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function setup(t: TestContext, paths = [PATH], data: { base: string | Buffer; ours: string | Buffer; theirs: string | Buffer } = fixtureDefaults) {
    const cwd = await mkdtemp(join(tmpdir(), 'dot-merge-snapshot-'));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    git(cwd, 'init', '-b', 'initial');
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.com');
    for (const path of paths) await mkdir(dirname(join(cwd, path)), { recursive: true });
    const commit = async (label: string, content: string | Buffer) => {
        for (const path of paths) await writeFile(join(cwd, path), content);
        git(cwd, 'add', '--', '.');
        git(cwd, 'commit', '-m', label);
        return git(cwd, 'rev-parse', 'HEAD');
    };
    await commit('initial file', data.base);
    git(cwd, 'branch', 'other');
    const previousHeadSha = await commit('ours', data.ours);
    git(cwd, 'checkout', 'other');
    const baseCommit = await commit('theirs', data.theirs);
    git(cwd, 'checkout', 'initial');
    assert.throws(() => git(cwd, 'merge', '--no-edit', 'other'));
    assert.equal(git(cwd, 'rev-parse', 'MERGE_HEAD'), baseCommit);
    return { worktreePath: cwd, conflictedFiles: paths, baseCommit, previousHeadSha };
}

function prepareCarrier(cwd: string, parent: string) {
    git(cwd, 'add', '-A', '--', '.');
    const tree = git(cwd, 'write-tree');
    const commit = git(cwd, 'commit-tree', tree, '-p', parent, '-m', 'ProPR conflicted tree');
    git(cwd, 'reset', '--quiet', '--hard', commit);
    return commit;
}

test('capture live stages and validate text against the exact temporary carrier without changing Git or files', async t => {
    const context = await setup(t, ['docs/two.txt', PATH]);
    const cwd = context.worktreePath;
    const before = git(cwd, 'ls-files', '-u');
    const snapshot = captureDotMergeSnapshot(context);
    assert.deepEqual(captureDotMergeSnapshot(context), snapshot);
    assert.equal(snapshot.previousHeadSha, context.previousHeadSha);
    assert.equal(snapshot.baseCommit, context.baseCommit);
    assert.equal(git(cwd, 'ls-files', '-u'), before);
    assert.ok(snapshot.files.every(file => file.base === 'original\n' && file.ours === 'our title\n' &&
        file.theirs === 'their title\n' && file.marked.includes('<<<<<<< HEAD')));
    const temporary = prepareCarrier(cwd, context.previousHeadSha);
    assert.throws(() => git(cwd, 'rev-parse', '--verify', 'MERGE_HEAD'));
    const carrier = bindDotMergeCarrier(cwd, snapshot);
    assert.equal(carrier.commitSha, temporary);
    const files = snapshot.files.map(file => ({ path: file.path, text: 'our and their titles\n' })).reverse();
    assert.deepEqual(validateDotMergeResolutions(cwd, carrier, { snapshotId: snapshot.snapshotId, files }), files);
    assert.equal(git(cwd, 'status', '--short'), '');
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), temporary);
});

test('reject stale head/base/index, missing allowlist entries, and dirty or replaced carrier', async t => {
    const context = await setup(t, [PATH, 'other.txt']);
    const cwd = context.worktreePath;
    assert.throws(() => captureDotMergeSnapshot({ ...context, conflictedFiles: [PATH] }), UNSUPPORTED);
    assert.throws(() => captureDotMergeSnapshot({ ...context, conflictedFiles: [PATH, PATH] }), UNSUPPORTED);
    assert.throws(() => captureDotMergeSnapshot({ ...context, baseCommit: context.previousHeadSha }), UNSUPPORTED);
    const snapshot = captureDotMergeSnapshot(context);
    assert.throws(() => bindDotMergeCarrier(cwd, snapshot), UNSUPPORTED);
    prepareCarrier(cwd, context.previousHeadSha);
    const carrier = bindDotMergeCarrier(cwd, snapshot);
    const files = snapshot.files.map(file => ({ path: file.path, text: 'joined\n' }));
    await writeFile(join(cwd, 'untracked.txt'), 'unrelated work\n');
    assert.throws(() => validateDotMergeResolutions(cwd, carrier, { snapshotId: snapshot.snapshotId, files }), UNSUPPORTED);
    await rm(join(cwd, 'untracked.txt'));
    await writeFile(join(cwd, PATH), 'overwritten\n');
    assert.throws(() => validateDotMergeResolutions(cwd, carrier, { snapshotId: snapshot.snapshotId, files }), UNSUPPORTED);
    git(cwd, 'reset', '--hard', carrier.commitSha);
    git(cwd, 'commit', '--amend', '-m', 'Same marker contents, different head');
    assert.throws(() => validateDotMergeResolutions(cwd, carrier, { snapshotId: snapshot.snapshotId, files }), UNSUPPORTED);
});

test('it will not capture workflow/credential paths, binary content or symlink traversal', async t => {
    for (const path of ['.github/workflows/test.yml', '.propr/setup.sh', 'docs/.env.local']) {
        const restricted = await setup(t, [path]);
        assert.throws(() => captureDotMergeSnapshot(restricted), UNSUPPORTED);
    }
    const binary = await setup(t, [PATH], { ...fixtureDefaults, theirs: Buffer.from([1, 0, 5]) });
    assert.throws(() => captureDotMergeSnapshot(binary), UNSUPPORTED);
    const oversized = await setup(t, [PATH], { ...fixtureDefaults, theirs: 'x'.repeat(16 * 1024 + 1) });
    assert.throws(() => captureDotMergeSnapshot(oversized), UNSUPPORTED);
    const secret = await setup(t, [PATH], { ...fixtureDefaults, theirs: '-----BEGIN OPENSSH PRIVATE KEY-----\n' });
    assert.throws(() => captureDotMergeSnapshot(secret), UNSUPPORTED);
    const replaced = await setup(t);
    const { worktreePath } = replaced;
    await rm(join(worktreePath, 'docs'), { recursive: true });
    await mkdir(join(worktreePath, 'elsewhere'));
    await writeFile(join(worktreePath, 'elsewhere/example.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n');
    await symlink('elsewhere', join(worktreePath, 'docs'));
    assert.throws(() => captureDotMergeSnapshot(replaced), UNSUPPORTED);
});

test('untrusted response must cover exactly the listed paths with small valid marker-free text', async t => {
    const context = await setup(t, [PATH, 'second.txt']);
    const snapshot = captureDotMergeSnapshot(context);
    prepareCarrier(context.worktreePath, context.previousHeadSha);
    const carrier = bindDotMergeCarrier(context.worktreePath, snapshot);
    const result = { snapshotId: snapshot.snapshotId, files: [{ path: PATH, text: '' }, { path: 'second.txt', text: 'keep both' }] };
    assert.deepEqual(validateDotMergeResolutions(context.worktreePath, carrier, result), result.files);
    for (const wrong of [
        { ...result, snapshotId: 'stale' },
        { ...result, extra: true },
        { ...result, files: [result.files[0]] },
        { ...result, files: [result.files[0], result.files[0]] },
        { ...result, files: [result.files[0], { path: '../second.txt', text: 'extra' }] },
        { ...result, files: [result.files[0], { path: 'second.txt', text: '|||||||| base\n' }] },
        { ...result, files: [result.files[0], { path: 'second.txt', text: 'x'.repeat(16 * 1024 + 1) }] },
        { ...result, files: [result.files[0], { path: 'second.txt', text: '\0' }] },
        { ...result, files: [result.files[0], { path: 'second.txt', text: '\ud800' }] },
    ]) {
        assert.throws(() => validateDotMergeResolutions(context.worktreePath, carrier, wrong), UNSUPPORTED);
    }
});

test('linked worktrees bind the per-worktree merge and refuse a different merge parent', async t => {
    const context = await setup(t);
    const cwd = context.worktreePath;
    git(cwd, 'merge', '--abort');
    const linked = join(cwd, 'linked-worktree');
    git(cwd, 'worktree', 'add', '-b', 'linked', linked, context.previousHeadSha);
    assert.throws(() => git(linked, 'merge', '--no-edit', 'other'));
    const snapshot = captureDotMergeSnapshot({ ...context, worktreePath: linked });
    assert.equal(snapshot.baseCommit, context.baseCommit);
    const stateFile = git(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
    await writeFile(stateFile, `${context.baseCommit}\n${context.previousHeadSha}\n`);
    assert.throws(() => captureDotMergeSnapshot({ ...context, worktreePath: linked }), UNSUPPORTED);
    await writeFile(stateFile, `${context.baseCommit}\n`);
    prepareCarrier(linked, context.previousHeadSha);
    const carrier = bindDotMergeCarrier(linked, snapshot);
    assert.notEqual(carrier.commitSha, git(cwd, 'rev-parse', 'HEAD'));
});

test('rejects prompt packets over the aggregate escaped budget', async t => {
    const context = await setup(t, [PATH, 'second.txt'], {
        base: '.'.repeat(6500) + '\n',
        ours: '\\'.repeat(6500) + '\n',
        theirs: '"'.repeat(6500) + '\n',
    });
    assert.throws(() => captureDotMergeSnapshot(context), UNSUPPORTED);
});

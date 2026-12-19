import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { closeConnection, performConflictResolution, pushPinnedFollowupHead, pushPinnedMergeHead } from '@propr/core';
import { applyDotMergeResolutions } from '../packages/core/src/agents/dot/dotMergeApply.js';
import { bindDotMergeCarrier, captureDotMergeSnapshot, type DotMergeSnapshot } from '../packages/core/src/agents/dot/dotMergeSnapshot.js';
import { DotMergePublicationRefusedError, PullRequestPublication } from '../src/jobs/prPublication.js';

after(closeConnection);

const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('a pinned CI follow-up cannot change a rewound, missing or concurrently advanced remote head', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-pinned-push-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo');
    const remote = join(dir, 'remote');
    mkdirSync(repo); mkdirSync(remote);
    git(remote, 'init', '--bare', '-b', 'feature');
    git(repo, 'init', '-b', 'feature');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.com');
    const commit = (name: string) => {
        git(repo, 'commit', '--allow-empty', '-m', name);
        return git(repo, 'rev-parse', 'HEAD');
    };
    const ancestor = commit('ancestor');
    const expectedRemoteHead = commit('original report');
    git(repo, 'push', 'origin', 'feature');
    const mergeHead = commit('CI follow-up');
    const opts = { expectedRemoteHead, mergeHead };
    const ref = 'refs/heads/feature';
    await assert.rejects(pushPinnedFollowupHead(repo, 'feature', { ...opts, expectedRemoteHead: ancestor }), /would not fast-forward/);
    await assert.rejects(pushPinnedFollowupHead(repo, 'feature', {
        ...opts, beforePush: async () => { git(remote, 'update-ref', ref, ancestor); },
    }));
    assert.equal(git(remote, 'rev-parse', ref), ancestor);
    git(remote, 'update-ref', '-d', ref);
    await assert.rejects(pushPinnedFollowupHead(repo, 'feature', opts));
    assert.throws(() => git(remote, 'rev-parse', '--verify', ref));
    git(repo, 'checkout', '-b', 'contributor', expectedRemoteHead);
    const advanced = commit('contributor change');
    git(repo, 'push', 'origin', 'contributor');
    git(repo, 'checkout', 'feature');
    git(remote, 'update-ref', ref, advanced);
    await assert.rejects(pushPinnedFollowupHead(repo, 'feature', opts));
    assert.equal(git(remote, 'rev-parse', ref), advanced);
    git(remote, 'update-ref', ref, expectedRemoteHead);
    await assert.rejects(pushPinnedFollowupHead(repo, 'feature', {
        ...opts, beforePush: async () => { throw new Error('ownership lost'); },
    }), /ownership lost/);
    assert.equal(git(remote, 'rev-parse', ref), expectedRemoteHead);
    assert.deepEqual(await pushPinnedFollowupHead(repo, 'feature', opts), { rebased: false, commitHash: mergeHead });
});

test('a CI follow-up refuses a changed live PR before any later provider work', async () => {
    const expected = 'a'.repeat(40);
    const repository = { full_name: 'example/project' };
    const source = {
        state: 'open', head: { sha: expected, ref: 'feature', repo: repository }, base: { ref: 'main' },
        title: 'Fixture', body: null, user: { login: 'author' },
    };
    let live = source;
    let ownershipReads = 0;
    const publication = new PullRequestPublication({ request: async () => ({ data: live }) } as never, {
        repoOwner: 'example', repoName: 'project', pullRequestNumber: 7,
    }, source);
    publication.pinAutomaticCiHead(expected, async () => { ownershipReads++; });
    await publication.assertAutomaticCiHead();
    assert.equal(ownershipReads, 1);
    for (const change of [
        { head: { ...source.head, sha: 'b'.repeat(40) } },
        { head: { ...source.head, repo: { full_name: 'fork/project' } } },
        { base: { ref: 'retargeted' } },
        { state: 'closed' },
    ]) {
        live = { ...source, ...change };
        await assert.rejects(publication.assertAutomaticCiHead(), /superseded/);
    }
    assert.equal(ownershipReads, 1, 'a stale PR never acquires launch authority');
});

test('Dot can only publish a two-parent fast-forward at the exact untouched remote head', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dot-pinned-push-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo');
    const remote = join(dir, 'remote');
    mkdirSync(repo); mkdirSync(remote);
    git(remote, 'init', '--bare', '-b', 'feature');
    git(repo, 'init', '-b', 'feature');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.com');
    const commit = (name: string) => {
        writeFileSync(join(repo, name), name);
        git(repo, 'add', name);
        git(repo, 'commit', '-m', name);
        return git(repo, 'rev-parse', 'HEAD');
    };
    const ancestor = commit('ancestor');
    git(repo, 'branch', 'other');
    const expectedRemoteHead = commit('feature');
    git(repo, 'push', 'origin', 'feature');
    git(repo, 'checkout', 'other');
    const secondParent = commit('other');
    git(repo, 'checkout', 'feature');
    git(repo, 'merge', 'other', '--no-edit');
    const mergeHead = git(repo, 'rev-parse', 'HEAD');
    // Simulate a withdrawal while the worker has its already verified lease inputs.
    git(remote, 'update-ref', 'refs/heads/feature', ancestor);
    await assert.rejects(pushPinnedMergeHead(repo, 'feature', { expectedRemoteHead, mergeHead }));
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), ancestor);
    // A missing destination must not be (re)created.
    git(remote, 'update-ref', '-d', 'refs/heads/feature');
    await assert.rejects(pushPinnedMergeHead(repo, 'feature', { expectedRemoteHead, mergeHead }));
    assert.throws(() => git(remote, 'rev-parse', '--verify', 'refs/heads/feature'));
    // A non-parent expected head is refused locally, even if it is an ancestor.
    git(remote, 'update-ref', 'refs/heads/feature', ancestor);
    await assert.rejects(pushPinnedMergeHead(repo, 'feature', { expectedRemoteHead: ancestor, mergeHead }), /would not fast-forward/);
    git(remote, 'update-ref', 'refs/heads/feature', expectedRemoteHead);
    assert.deepEqual(await pushPinnedMergeHead(repo, 'feature', { expectedRemoteHead, mergeHead }), { rebased: false, commitHash: mergeHead });
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), mergeHead);
    assert.deepEqual(git(remote, 'rev-list', '--parents', '-1', 'feature').split(' '), [mergeHead, expectedRemoteHead, secondParent]);

    // The local worktree changed before the resolver: existing exact-head
    // hook short-circuits before any merge fetch, snapshot or push.
    const rejected = await performConflictResolution({
        worktreePath: repo, expectedHeadSha: expectedRemoteHead, baseBranch: 'not-fetched', branchName: 'feature',
        resolveConflicts: async () => assert.fail('resolver must not run'),
        commitMessage: 'not committed', push: async () => assert.fail('publisher must not run'),
    });
    assert.deepEqual(rejected, { status: 'head_moved', previousHeadSha: mergeHead, expectedHeadSha: expectedRemoteHead });
});

test('a Dot text conflict resolves and publishes only to the pinned PR branch', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dot-merge-workflow-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo');
    const remote = join(dir, 'remote');
    const path = 'example.txt';
    mkdirSync(repo); mkdirSync(remote);
    git(remote, 'init', '--bare', '-b', 'main');
    git(repo, 'init', '-b', 'main');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.com');
    const commit = (text: string) => {
        writeFileSync(join(repo, path), text);
        git(repo, 'add', '--', path);
        git(repo, 'commit', '-m', text.trim());
        return git(repo, 'rev-parse', 'HEAD');
    };
    commit('Original title\n');
    git(repo, 'branch', 'feature');
    const baseCommit = commit('Main title\n');
    git(repo, 'switch', 'feature');
    const previousHeadSha = commit('Feature title\n');
    git(repo, 'push', 'origin', 'main', 'feature');

    let snapshot: DotMergeSnapshot | undefined;
    const outcome = await performConflictResolution({
        worktreePath: repo, expectedHeadSha: previousHeadSha, baseBranch: 'main', branchName: 'feature',
        onMerged: context => { snapshot = captureDotMergeSnapshot(context); },
        resolveConflicts: async context => {
            assert.ok(snapshot);
            assert.deepEqual(context.conflictedFiles, [path]);
            const carrier = bindDotMergeCarrier(context.worktreePath, snapshot);
            assert.equal(carrier.snapshot.files[0]?.ours, 'Feature title\n');
            assert.equal(carrier.snapshot.files[0]?.theirs, 'Main title\n');
            return applyDotMergeResolutions(context.worktreePath, carrier, {
                snapshotId: snapshot.snapshotId, files: [{ path, text: 'Main title with feature\n' }],
            });
        },
        commitMessage: 'Combine titles',
        push: async ({ worktreePath, branchName, headSha }) => pushPinnedMergeHead(worktreePath, branchName, {
            expectedRemoteHead: previousHeadSha, mergeHead: headSha,
        }),
    });
    assert.equal(outcome.status, 'resolved');
    assert.equal(git(remote, 'rev-parse', 'main'), baseCommit);
    const published = git(remote, 'rev-parse', 'feature');
    assert.deepEqual(git(remote, 'rev-list', '--parents', '-1', 'feature').split(' '), [published, previousHeadSha, baseCommit]);
    assert.equal(git(remote, 'show', `feature:${path}`), 'Main title with feature');
    assert.equal(git(repo, 'ls-files', '-u'), '');
});

test('a same-repository continuation target cannot launder a fork source into Dot eligibility', async () => {
    const auth = { auth() { assert.fail('refusal must precede auth and all network access'); } } as never;
    const ref = { repoOwner: 'owner', repoName: 'repo', pullRequestNumber: 23 };
    const original = 'f'.repeat(40);
    const source = {
        head: { ref: 'branch', sha: original, repo: { full_name: 'contributor/repo' } },
        base: { ref: 'main' }, title: 'Source', body: null, user: { login: 'contributor' },
    };
    const publication = new PullRequestPublication(auth, ref, source);
    publication.continuation = {
        repository: 'owner/repo', source_pr: 23, source_sha: original, base_branch: 'main',
        branch_name: 'propr/continuation-pr-23', continuation_pr: 24,
    } as NonNullable<PullRequestPublication['continuation']>;
    assert.equal(publication.target.isFork, false);
    assert.equal(publication.isOriginalSameRepository, false);
    await assert.rejects(publication.pushPinnedDotMerge('/never-opened', original, 'a'.repeat(40)), DotMergePublicationRefusedError);
    await assert.rejects(publication.prepare('never-prepared', { originalDirectOnly: true }), DotMergePublicationRefusedError);
    const direct = new PullRequestPublication(auth, ref, { ...source, head: { ...source.head, repo: { full_name: 'owner/repo' } } });
    assert.equal(direct.originalHeadSha, original);
    assert.equal(direct.isOriginalSameRepository, true);
    direct.continuation = publication.continuation;
    assert.equal(direct.isOriginalSameRepository, false);
});

test('Dot refuses a newly visible continuation before its PR-number mapping exists', async () => {
    const auth = { auth() { assert.fail('reserved branch refusal must precede auth and all network access'); } } as never;
    const ref = { repoOwner: 'owner', repoName: 'repo', pullRequestNumber: 24 };
    const original = 'f'.repeat(40);
    const target = {
        head: { ref: 'propr/continuation-pr-23', sha: original, repo: { full_name: 'owner/repo' } },
        base: { ref: 'main' }, title: 'Continuation', body: null, user: { login: 'bot' },
    };
    const unmapped = new PullRequestPublication(auth, ref, target);
    assert.equal(unmapped.continuation, undefined);
    assert.equal(unmapped.target.isFork, false);
    assert.equal(unmapped.isOriginalSameRepository, false);
    await assert.rejects(unmapped.prepare('never-prepared', { originalDirectOnly: true }), DotMergePublicationRefusedError);
    await assert.rejects(unmapped.pushPinnedDotMerge('/never-opened', original, 'a'.repeat(40)), DotMergePublicationRefusedError);
    for (const branch of ['propr/continuation-pr-notes', 'propr/continuation-pr-23-fix', 'feature/propr/continuation-pr-23']) {
        const ordinary = new PullRequestPublication(auth, ref, { ...target, head: { ...target.head, ref: branch } });
        assert.equal(ordinary.isOriginalSameRepository, true, branch);
    }
});

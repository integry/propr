import { test, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import { simpleGit, type SimpleGit } from 'simple-git';

// A follow-up on an existing PR branch must not fail at worktree creation with
// "a branch named … already exists" because an earlier run of the same PR left
// a local branch (or a worktree registration) behind (#3687).

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-followup-stale-branch-'));
process.env.GIT_CLONES_BASE_PATH = path.join(root, 'clones');
process.env.GIT_WORKTREES_BASE_PATH = path.join(root, 'worktrees');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.DATA_DIR = path.join(root, 'data');
delete process.env.SSH_ASKPASS;
const bin = path.join(root, 'bin');
await fs.ensureDir(bin);
await fs.writeFile(path.join(bin, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: () => { throw new Error('no database in this suite'); } } });
const githubAuth = await import('../packages/core/src/auth/githubAuth.js');
const remoteRequest = mock.fn(async (_route: string, _args?: unknown): Promise<{ data: unknown }> => { throw new Error('Unmocked GitHub request'); });
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    ...githubAuth, getAuthenticatedOctokit: async () => ({ request: remoteRequest }),
} });
const { addWorktreeWithoutTracking } = await import('../packages/core/src/git/worktreeCreation.js');
const { createWorktreeFromExistingBranch, cleanupClosedPullRequestBranch } = await import('../packages/core/src/git/repoManager.js');
const { registerRepositoryCache } = await import('../packages/core/src/storage/registry.js');
const { auditRepository, repositoryIdentity, repositoryMetadataFingerprint } = await import('../packages/core/src/storage/repositorySafety.js');
const { OBJECT_REPAIR_MARKER, RepositoryRepairRequiredError } = await import('../packages/core/src/git/repositoryPreparation.js');

const BRANCH = '3621/claude-opus-5-5-stale-branch';
let serial = 0;
let repoName: string;
let clone: string;
let remote: string;
let git: SimpleGit;
let author: SimpleGit;
let authorDir: string;

after(() => fs.remove(root));

async function commitIn(repo: SimpleGit, dir: string, file: string, content: string): Promise<string> {
    await fs.writeFile(path.join(dir, file), content);
    await repo.add(file).commit(`${file}: ${content}`);
    return (await repo.revparse(['HEAD'])).trim();
}

beforeEach(async () => {
    repoName = `repo-${++serial}`;
    remote = path.join(root, `remote-${serial}.git`);
    await simpleGit().raw(['init', '--bare', '--initial-branch=main', remote]);
    // A separate checkout plays the PR author pushing to the PR branch.
    authorDir = path.join(root, `author-${serial}`);
    await simpleGit().clone(remote, authorDir);
    author = simpleGit(authorDir);
    await author.addConfig('user.name', 'Author').addConfig('user.email', 'author@example.com');
    await commitIn(author, authorDir, 'tracked', 'initial');
    await author.push('origin', 'HEAD:refs/heads/main');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);

    clone = path.join(root, 'clones', 'owner', repoName);
    await fs.ensureDir(path.dirname(clone));
    await simpleGit().clone(remote, clone);
    git = simpleGit(clone);
    await git.addConfig('user.name', 'Worker').addConfig('user.email', 'worker@example.com');
    await git.fetch('origin', `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`);
});

const followup = (dir: string) => createWorktreeFromExistingBranch(clone, BRANCH, { owner: 'owner', repoName, worktreeDirName: dir });
const head = async (dir: string) => (await simpleGit(dir).revparse(['HEAD'])).trim();
const branchTip = async () => (await git.revparse([`refs/heads/${BRANCH}`])).trim();

/** Leaves the local branch behind the way an earlier, finished run does: no worktree holds it. */
async function staleLocalBranch(at = `origin/${BRANCH}`) {
    await git.raw(['branch', '--no-track', BRANCH, at]);
}

test('a stale local branch equal to the remote head is reused', async () => {
    await staleLocalBranch();
    const remoteHead = (await git.revparse([`origin/${BRANCH}`])).trim();
    const result = await followup('equal');
    assert.equal(result.branchName, BRANCH);
    assert.equal(await head(result.worktreePath), remoteHead);
    assert.equal((await simpleGit(result.worktreePath).raw(['branch', '--show-current'])).trim(), BRANCH);
});

test('a stale local branch behind the remote is fast-forwarded to the fetched remote head', async () => {
    await staleLocalBranch();
    const pushed = await commitIn(author, authorDir, 'tracked', 'pushed by the author');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    const result = await followup('behind');
    assert.equal(await head(result.worktreePath), pushed);
    assert.equal(await branchTip(), pushed);
    assert.equal((await git.raw(['for-each-ref', 'refs/propr/superseded/'])).trim(), '', 'nothing to back up');
});

/** The refusal #3687 requires: it names the branch and the run stops before Git creates anything. */
function refusesNamingBranch(error: Error): boolean {
    assert.ok(error.message.includes(`Local branch '${BRANCH}'`), error.message);
    assert.match(error.message, /not on origin\//);
    assert.doesNotMatch(error.message, /already exists/);
    return true;
}
const supersededBackups = async () => (await git.raw(['for-each-ref', 'refs/propr/superseded/'])).trim();

test('a stale local branch with unpushed commits fails the run with a message naming the branch and changes nothing', async () => {
    // An earlier run committed locally and never pushed.
    const first = await followup('first');
    const unpushed = await commitIn(simpleGit(first.worktreePath), first.worktreePath, 'tracked', 'unpushed');
    await simpleGit(first.worktreePath).raw(['checkout', '--detach']);
    await fs.remove(first.worktreePath);
    await git.raw(['worktree', 'prune']);

    await assert.rejects(followup('ahead'), refusesNamingBranch);
    assert.equal(await branchTip(), unpushed, 'the unpushed commit is still the branch tip');
    assert.equal(await supersededBackups(), '', 'nothing was reset behind a backup');
    assert.equal(await fs.pathExists(path.join(root, 'worktrees', 'owner', repoName, 'ahead')), false);
    assert.doesNotMatch(await git.raw(['worktree', 'list', '--porcelain']), new RegExp(`branch refs/heads/${BRANCH}`));
});

test('a follow-up restarts a former remote tip after a force-push and preserves the old tip', async () => {
    const published = await commitIn(author, authorDir, 'tracked', 'published');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    await git.fetch('origin');
    await staleLocalBranch();
    await author.raw(['commit', '--amend', '-m', 'rewritten']);
    const rewritten = await head(authorDir);
    await author.push(['--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);

    const result = await followup('rewritten');
    assert.equal(await head(result.worktreePath), rewritten);
    assert.equal(await branchTip(), rewritten);
    assert.equal((await git.raw(['for-each-ref', '--format=%(objectname)', `refs/propr/superseded/${BRANCH}/`])).trim(), published);
});

const trackingRef = `refs/remotes/origin/${BRANCH}`;

/** Model a tracking ref created before reflog recording was enabled. */
async function trackingRefWithoutHistory(): Promise<void> {
    await git.raw(['update-ref', '-d', trackingRef]);
    await git.addConfig('core.logAllRefUpdates', 'false');
    await git.fetch('origin', `+refs/heads/${BRANCH}:${trackingRef}`);
    assert.equal((await git.raw(['reflog', 'show', '--format=%H', trackingRef])).trim(), '');
}

test('a follow-up recognizes the old side of the first recorded remote rewrite', async () => {
    await trackingRefWithoutHistory();
    await staleLocalBranch();
    const published = await branchTip();
    await git.addConfig('core.logAllRefUpdates', 'true');
    await author.raw(['commit', '--amend', '-m', 'rewritten']);
    const rewritten = await head(authorDir);
    await author.push(['--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);

    const result = await followup('first-recorded-rewrite');
    assert.equal((await git.raw(['reflog', 'show', '--format=%H', trackingRef])).trim(), rewritten,
        'the former tip is only the oldest entry’s previous value');
    assert.equal(await head(result.worktreePath), rewritten);
    assert.equal(await branchTip(), rewritten);
    assert.equal((await git.raw(['for-each-ref', '--format=%(objectname)', `refs/propr/superseded/${BRANCH}/`])).trim(), published);
});

test('a follow-up with no reflog evidence does not move or expose the old branch', async () => {
    await trackingRefWithoutHistory();
    await staleLocalBranch();
    const originalTip = await branchTip();
    await author.raw(['commit', '--amend', '-m', 'rewritten']);
    await author.push(['--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);

    await assert.rejects(followup('rewrite-with-no-reflog'), refusesNamingBranch);
    assert.equal(await branchTip(), originalTip);
    assert.equal(await supersededBackups(), '');
    assert.equal(await fs.pathExists(path.join(root, 'worktrees', 'owner', repoName, 'rewrite-with-no-reflog')), false);
});

test('a caller pinning an explicit start commit cannot reset a former remote tip', async () => {
    const published = await commitIn(author, authorDir, 'tracked', 'published');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    await git.fetch('origin');
    await staleLocalBranch();
    await author.raw(['commit', '--amend', '-m', 'rewritten']);
    const rewritten = await head(authorDir);
    await author.push(['--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);
    await git.fetch('origin');

    const checkout = path.join(root, `explicit-start-${serial}`);
    await assert.rejects(addWorktreeWithoutTracking(git, checkout, BRANCH, {
        startPoint: rewritten, resetBranch: true, refuseLocalOnlyCommits: true,
    }), /refusing to reuse or reset/);
    assert.equal(await branchTip(), published);
    assert.equal(await supersededBackups(), '');
    assert.equal(await fs.pathExists(checkout), false);
});

test('a stale branch diverged from a force-pushed remote fails the run naming the branch instead of being reset', async () => {
    await staleLocalBranch();
    const scratch = path.join(root, `scratch-${serial}`);
    await git.raw(['worktree', 'add', scratch, BRANCH]);
    const local = await commitIn(simpleGit(scratch), scratch, 'tracked', 'local only');
    await simpleGit(scratch).raw(['checkout', '--detach']);
    await author.raw(['commit', '--amend', '-m', 'rewritten']);
    await author.push(['--force', 'origin', `HEAD:refs/heads/${BRANCH}`]);

    await assert.rejects(followup('diverged'), refusesNamingBranch);
    assert.equal(await branchTip(), local, 'the local-only commit is still the branch tip');
    assert.equal(await supersededBackups(), '');
    assert.equal(await fs.pathExists(path.join(root, 'worktrees', 'owner', repoName, 'diverged')), false);
});

test('a branch held by a worktree registration whose directory is gone is released and reused', async () => {
    const first = await followup('gone');
    const tip = await head(first.worktreePath);
    // The directory disappears without `git worktree remove`; pruning is off for the worker.
    await fs.remove(first.worktreePath);
    assert.match(await git.raw(['worktree', 'list', '--porcelain']), new RegExp(`branch refs/heads/${BRANCH}`));

    const retry = await followup('after-gone');
    assert.equal(await head(retry.worktreePath), tip);
    assert.equal((await simpleGit(retry.worktreePath).raw(['branch', '--show-current'])).trim(), BRANCH);
});

test('a stale registration of the same worktree path whose directory is gone is cleared', async () => {
    const first = await followup('same-path');
    const tip = await head(first.worktreePath);
    await simpleGit(first.worktreePath).raw(['checkout', '--detach']);
    await fs.remove(first.worktreePath);

    const retry = await followup('same-path');
    assert.equal(retry.worktreePath, first.worktreePath);
    assert.equal(await head(retry.worktreePath), tip);
});

test('an unrecoverable local branch tip is reported by ref name and the branch is preserved', async () => {
    const tip = 'f'.repeat(40);
    const ref = path.join(clone, '.git', 'refs', 'heads', ...BRANCH.split('/'));
    await fs.ensureDir(path.dirname(ref));
    await fs.writeFile(ref, `${tip}\n`);
    await assert.rejects(followup('missing-tip'), error => {
        assert.ok(error instanceof RepositoryRepairRequiredError);
        assert.ok(error.message.includes(`refs/heads/${BRANCH}`), error.message);
        assert.doesNotMatch(error.message, /already exists/);
        return true;
    });
    const marker = path.join(clone, '.git', OBJECT_REPAIR_MARKER);
    const incident = await fs.readFile(marker, 'utf8');
    assert.equal(JSON.parse(incident).revision, tip);
    const worktreePath = path.join(root, `missing-tip-${serial}`);
    await assert.rejects(
        addWorktreeWithoutTracking(git, worktreePath, BRANCH, { startPoint: `origin/${BRANCH}`, resetBranch: true }),
        error => {
            assert.ok(error instanceof RepositoryRepairRequiredError);
            assert.match(error.message, /previous automatic repair failed/);
            assert.ok(error.message.includes(`refs/heads/${BRANCH}`), error.message);
            return true;
        },
    );
    assert.equal(await fs.readFile(marker, 'utf8'), incident);
    assert.equal(await fs.pathExists(path.join(root, 'worktrees', 'owner', repoName, 'missing-tip')), false);
    assert.equal(await fs.pathExists(worktreePath), false);
    assert.equal(await fs.readFile(ref, 'utf8'), `${tip}\n`);
});

test('a branch Git refuses to create as already existing is reused instead of failing', async () => {
    await staleLocalBranch();
    const remoteHead = (await git.revparse([`origin/${BRANCH}`])).trim();
    // The existence check runs `rev-parse --verify --quiet refs/heads/<branch>`.
    // Make the first check miss the branch, as the listing-based check did in
    // production, so only the fallback on Git's refusal can reuse it.
    let missed = false;
    const fooled = new Proxy(git, {
        get(target, property, receiver) {
            if (property !== 'raw') return Reflect.get(target, property, receiver);
            return (args: string[]) => {
                if (!missed && args[0] === 'rev-parse' && args.at(-1) === `refs/heads/${BRANCH}`) {
                    missed = true;
                    return Promise.resolve('');
                }
                return target.raw(args);
            };
        },
    });
    const worktreePath = path.join(root, `fallback-${serial}`);
    await addWorktreeWithoutTracking(fooled, worktreePath, BRANCH, { startPoint: `origin/${BRANCH}`, resetBranch: true });
    assert.ok(missed);
    assert.equal(await head(worktreePath), remoteHead);
    // A fresh-branch caller still refuses an existing branch.
    await assert.rejects(
        addWorktreeWithoutTracking(git, path.join(root, `fresh-${serial}`), 'main', { startPoint: 'main' }),
        /already exists/,
    );
});

test('a branch Git refuses as already existing is refused, not reused, when it carries unpushed commits', async () => {
    await staleLocalBranch();
    const scratch = path.join(root, `scratch-${serial}`);
    await git.raw(['worktree', 'add', scratch, BRANCH]);
    const unpushed = await commitIn(simpleGit(scratch), scratch, 'tracked', 'unpushed');
    await simpleGit(scratch).raw(['checkout', '--detach']);
    let missed = false;
    const fooled = new Proxy(git, {
        get(target, property, receiver) {
            if (property !== 'raw') return Reflect.get(target, property, receiver);
            return (args: string[]) => {
                if (!missed && args[0] === 'rev-parse' && args.at(-1) === `refs/heads/${BRANCH}`) {
                    missed = true;
                    return Promise.resolve('');
                }
                return target.raw(args);
            };
        },
    });
    const worktreePath = path.join(root, `fallback-ahead-${serial}`);
    await assert.rejects(
        addWorktreeWithoutTracking(fooled, worktreePath, BRANCH, { startPoint: `origin/${BRANCH}`, resetBranch: true, refuseLocalOnlyCommits: true }),
        refusesNamingBranch,
    );
    assert.ok(missed, 'only the fallback on Git\'s refusal saw the branch');
    assert.equal(await branchTip(), unpushed);
    assert.equal(await supersededBackups(), '');
    assert.equal(await fs.pathExists(worktreePath), false);
});

const registered = async () => {
    await git.remote(['set-url', 'origin', `https://github.com/owner/${repoName}.git`]);
    await registerRepositoryCache(clone, 'owner', repoName);
};
const closedAt = () => new Date(Math.ceil(Date.now() / 1000) * 1000 + 1000).toISOString();
const event = (sha: string, at = closedAt()) => ({ owner: 'owner', repoName, ref: BRANCH, sha, number: 42, closedAt: at });
const provenGone = async () => true;
const cleanup = (sha: string) => cleanupClosedPullRequestBranch(event(sha), { stillClosedAndGone: provenGone });

function mockCurrentClose(details: ReturnType<typeof event>, state = 'closed', refs: Array<{ ref: string }> = []) {
    remoteRequest.mock.mockImplementation(async route => {
        if (route.includes('/pulls/')) return { data: { state, closed_at: details.closedAt, head: {
            sha: details.sha, ref: details.ref, repo: { full_name: `${details.owner}/${details.repoName}` },
        } } };
        if (route.includes('/matching-refs/')) return { data: refs };
        throw new Error('Unexpected mocked route');
    });
}

async function registeredCacheAudit() {
    const identity = await repositoryIdentity(clone);
    const metadataFingerprint = await repositoryMetadataFingerprint(clone);
    return () => auditRepository(clone, identity, `file://${remote}`, { allowTestFileRemote: true, metadataFingerprint });
}

test('removes a registered, contained branch only after the current close and absent exact remote ref are confirmed', async () => {
    await staleLocalBranch();
    const finalHead = await commitIn(author, authorDir, 'tracked', 'final PR commit');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    await git.fetch('origin', BRANCH);
    await author.push('origin', 'HEAD:refs/heads/main');
    await author.push('origin', `:refs/heads/${BRANCH}`);
    // Worker-created repository caches have no local user config; commits in
    // this fixture were made only in the separate author checkout.
    await git.raw(['config', '--local', '--remove-section', 'user']);
    await registered();
    const audit = await registeredCacheAudit();
    const details = event(finalHead);
    // Matching-ref responses may contain a longer ref with this prefix.
    mockCurrentClose(details, 'closed', [{ ref: `refs/heads/${BRANCH}-other` }]);
    await cleanupClosedPullRequestBranch(details);
    assert.equal((await git.raw(['branch', '--list', BRANCH])).trim(), '');
    assert.equal((await git.revparse([`refs/propr/closed-pr-checkpoints/${details.number}/${finalHead}`])).trim(), finalHead);
    const requestHeaders = remoteRequest.mock.calls.slice(-2).map(call => (call.arguments[1] as { headers: Record<string, string> }).headers);
    assert.deepEqual(requestHeaders, [{ 'cache-control': 'no-cache' }, { 'cache-control': 'no-cache' }]);
    assert.deepEqual((await audit()).reasons, [], 'storage can reclaim the proven published cache');
    await cleanupClosedPullRequestBranch(details); // Retry is a no-op.
});

test('a delayed close never deletes a live remote ref or a reopened PR, even with the same commit', async () => {
    await registered();
    await staleLocalBranch();
    const tip = await branchTip();
    const details = event(tip);
    mockCurrentClose(details, 'closed', [{ ref: `refs/heads/${BRANCH}` }]);
    await cleanupClosedPullRequestBranch(details);
    assert.equal(await branchTip(), tip);
    mockCurrentClose(details, 'open');
    await cleanupClosedPullRequestBranch(details);
    assert.equal(await branchTip(), tip);
    remoteRequest.mock.mockImplementation(async () => { throw new Error('Permission failure'); });
    await cleanupClosedPullRequestBranch(details);
    assert.equal(await branchTip(), tip);
});

test('a branch created after a delayed close is retained even when its tip is identical', async () => {
    await registered();
    const tip = await head(clone);
    const details = event(tip, '2000-01-01T00:00:00Z');
    await staleLocalBranch(tip);
    const prove = mock.fn(provenGone);
    await cleanupClosedPullRequestBranch(details, { stillClosedAndGone: prove });
    assert.equal(await branchTip(), tip);
    assert.equal(prove.mock.callCount(), 0);
});

test('an unregistered or symlinked clone is not mutated', async () => {
    await staleLocalBranch();
    const tip = await branchTip();
    await cleanup(tip);
    assert.equal(await branchTip(), tip);
    await registered();
    const elsewhere = path.join(root, `different-cache-${repoName}`);
    await fs.rename(clone, elsewhere);
    await fs.symlink(elsewhere, clone, 'dir');
    await cleanup(tip);
    assert.equal(await branchTip(), tip);
});

test('a registered clone whose origin points to a different repository is not mutated', async () => {
    await registered();
    await git.remote(['set-url', 'origin', 'https://github.com/owner/different.git']);
    await staleLocalBranch();
    const tip = await branchTip();
    await cleanup(tip);
    assert.equal(await branchTip(), tip);
});

test('closing a PR keeps a branch checked out in a linked worktree', async () => {
    await registered();
    await staleLocalBranch();
    const tip = await branchTip();
    await git.raw(['worktree', 'add', path.join(root, 'active'), BRANCH]);
    await cleanup(tip);
    assert.equal(await branchTip(), tip);
});

test('closing a PR keeps and backs up a branch ahead of its final head', async () => {
    await registered();
    const prHead = await head(clone);
    const tip = await commitIn(git, clone, 'tracked', 'local-only');
    await staleLocalBranch(tip);
    await cleanup(prHead);
    assert.equal(await branchTip(), tip);
    assert.equal((await git.raw(['for-each-ref', '--format=%(objectname)', `refs/propr/superseded/${BRANCH}/`])).trim(), tip);
});

test('closing a PR retains a contained tip whose reflog holds a private commit', async () => {
    await registered();
    const safeTip = await head(clone);
    const privateTip = await commitIn(git, clone, 'tracked', 'private reflog commit');
    await staleLocalBranch(privateTip);
    await git.raw(['update-ref', `refs/heads/${BRANCH}`, safeTip, privateTip]);
    await cleanup(safeTip);
    assert.equal(await branchTip(), safeTip);
    assert.match(await git.raw(['reflog', 'show', '--format=%H', `refs/heads/${BRANCH}`]), new RegExp(privateTip));
});

test('closing a PR backs up the unpushed tip of a checked-out branch', async () => {
    await registered();
    await staleLocalBranch();
    const prHead = await branchTip();
    const worktree = path.join(root, 'active-ahead');
    await git.raw(['worktree', 'add', worktree, BRANCH]);
    const tip = await commitIn(simpleGit(worktree), worktree, 'tracked', 'unpushed');

    await cleanup(prHead);

    assert.equal(await branchTip(), tip);
    assert.equal((await git.raw(['for-each-ref', '--format=%(objectname)', `refs/propr/superseded/${BRANCH}/`])).trim(), tip);
});

const gitReflog = () => path.join(clone, '.git', 'logs', 'refs', 'heads', BRANCH);

test('closing a PR preserves the oldest surviving old reflog value after expiry', async () => {
    await registered();
    const safeTip = await head(clone);
    const privateTip = await commitIn(git, clone, 'tracked', 'only the old field preserves me');
    await staleLocalBranch(privateTip);
    await git.raw(['update-ref', '-m', 'return to published commit', `refs/heads/${BRANCH}`, safeTip, privateTip]);
    await git.raw(['reset', '--hard', safeTip]);
    // Expiring without rewrite can leave an oldest entry whose old ID was the
    // new ID of a removed entry. Keep precisely that surviving record here.
    const logLines = (await fs.readFile(gitReflog(), 'utf8')).trimEnd().split('\n');
    await fs.writeFile(gitReflog(), `${logLines.at(-1)}\n`);
    assert.match(await fs.readFile(gitReflog(), 'utf8'), new RegExp(`^${privateTip} ${safeTip} `));
    assert.equal((await git.raw(['reflog', 'show', '--format=%H', `refs/heads/${BRANCH}`])).trim(), safeTip);
    const prove = mock.fn(provenGone);
    await cleanupClosedPullRequestBranch(event(safeTip), { stillClosedAndGone: prove });
    assert.equal(await branchTip(), safeTip);
    assert.equal(prove.mock.callCount(), 0);
});

test('closing a PR will not fetch an evicted promisor object even from a local named origin', async () => {
    await staleLocalBranch();
    const localTip = await branchTip();
    const missingHead = await commitIn(author, authorDir, 'tracked', 'unreceived final object');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    await registered();
    // Restrict the fixture to disposable local storage even if cleanup lacks
    // its protocol guard: canonical origin is rewritten to a local bare repo.
    await simpleGit().cwd(remote).addConfig('uploadpack.allowAnySHA1InWant', 'true');
    await git.addConfig('remote.origin.promisor', 'true');
    await simpleGit(clone, { unsafe: { allowUnsafeUrlRewrite: true } })
        .addConfig(`url.file://${remote}.insteadOf`, `https://github.com/owner/${repoName}.git`);
    const localObjects = () => git.raw(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']);
    assert.ok(!(await localObjects()).includes(missingHead));
    const prove = mock.fn(provenGone);
    await cleanupClosedPullRequestBranch(event(missingHead), { stillClosedAndGone: prove });
    assert.equal(await branchTip(), localTip);
    assert.ok(!(await localObjects()).includes(missingHead));
    assert.equal(prove.mock.callCount(), 0);
});

test('closing a PR retains a directory with substituted Git metadata despite the same working-directory inode', async () => {
    await staleLocalBranch();
    await registered();
    const tip = await branchTip();
    const gitDir = path.join(clone, '.git');
    const savedGitDir = path.join(root, `registered-metadata-${repoName}`);
    await fs.rename(gitDir, savedGitDir);
    await fs.copy(savedGitDir, gitDir);
    const prove = mock.fn(provenGone);
    await cleanupClosedPullRequestBranch(event(tip), { stillClosedAndGone: prove });
    assert.equal(await branchTip(), tip);
    assert.equal(prove.mock.callCount(), 0);
});

test('closing a PR does not let replace objects disguise unpushed ancestry', async () => {
    await registered();
    const published = await head(clone);
    const privateTip = await commitIn(git, clone, 'tracked', 'private despite replace ref');
    await staleLocalBranch(privateTip);
    const claimedPublished = await commitIn(git, clone, 'tracked', 'replacement descends from private tip');
    await git.raw(['replace', published, claimedPublished]);
    assert.equal((await git.raw(['rev-list', '--count', privateTip, '--not', published])).trim(), '0');
    const prove = mock.fn(provenGone);
    await cleanupClosedPullRequestBranch(event(published), { stillClosedAndGone: prove });
    assert.equal(await branchTip(), privateTip);
    assert.equal(prove.mock.callCount(), 0);
});

test('closing a PR retains a live branch when its reflog changes during the remote check', async () => {
    await registered();
    await staleLocalBranch();
    const tip = await branchTip();
    const oldLog = await fs.readFile(gitReflog(), 'utf8');
    const before = (await git.raw(['reflog', 'show', '-1', '--date=unix', '--format=%gd', `refs/heads/${BRANCH}`])).trim();
    const prove = mock.fn(async () => {
        await fs.writeFile(gitReflog(), oldLog.replace(/(\t).*\n$/, '$1annotated during proof\n'));
        assert.equal((await git.raw(['reflog', 'show', '-1', '--date=unix', '--format=%gd', `refs/heads/${BRANCH}`])).trim(), before);
        return true;
    });
    await cleanupClosedPullRequestBranch(event(tip), { stillClosedAndGone: prove });
    assert.equal(await branchTip(), tip);
    assert.equal(prove.mock.callCount(), 1);
});


test('closed PR checkpoints still retain unadvertised objects and unavailable proof', async () => {
    await staleLocalBranch();
    const finalHead = await commitIn(author, authorDir, 'tracked', 'only published on the former PR ref');
    await author.push('origin', `HEAD:refs/heads/${BRANCH}`);
    await git.fetch('origin', BRANCH);
    await author.push('origin', `:refs/heads/${BRANCH}`);
    // Worker-created repository caches have no local user config; commits in
    // this fixture were made only in the separate author checkout.
    await git.raw(['config', '--local', '--remove-section', 'user']);
    await registered();
    const audit = await registeredCacheAudit();
    const details = event(finalHead);
    mockCurrentClose(details);
    await cleanupClosedPullRequestBranch(details);
    assert.equal((await git.raw(['branch', '--list', BRANCH])).trim(), '');
    assert.equal((await git.revparse([`refs/propr/closed-pr-checkpoints/${details.number}/${finalHead}`])).trim(), finalHead);
    assert.deepEqual((await audit()).reasons, ['local_history']);
    await fs.rename(remote, `${remote}.offline`);
    assert.deepEqual((await audit()).reasons, ['remote_unavailable']);
});

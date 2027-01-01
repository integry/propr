import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import knex from 'knex';
import * as hooklessGit from '../packages/core/src/git/hooklessGit.js';
import { up as createHandoffTable } from '../packages/core/src/db/migrations/20261017000000_add_pr_followup_handoffs.js';
import { up as addHandoffRuntime } from '../packages/core/src/db/migrations/20261208000000_add_pr_followup_handoff_agent_runtime.js';
import { up as addHandoffRecoveryBudget } from '../packages/core/src/db/migrations/20261231000000_bound_followup_handoff_recovery.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-push-conflict-'));
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.PUSH_RESCUE_BUNDLE_DIR = path.join(root, 'bundles');
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await createHandoffTable(db);
await addHandoffRuntime(db);
await addHandoffRecoveryBudget(db);
await mock.module('../packages/core/src/db/connection.js', {
    namedExports: {
        db, closeConnection: async () => undefined, runMigrations: async () => undefined,
        configureSqliteConnection: () => undefined, configurePooledSqliteConnection: () => undefined, createKnexConfigForMigrations: () => ({}),
    },
});
after(async () => { await db.destroy(); await fs.remove(root); });

let statusFailureAt: string | undefined;
let statusFailures = 0;
await mock.module('../packages/core/src/git/hooklessGit.js', {
    namedExports: {
        ...hooklessGit,
        createHooklessGit: (worktreePath: string) => {
            const client = hooklessGit.createHooklessGit(worktreePath);
            if (worktreePath === statusFailureAt) {
                client.status = () => {
                    statusFailures++;
                    assert.equal(git(worktreePath, 'rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3);
                    return Promise.reject(new Error('Fixture post-merge status failed')) as ReturnType<typeof client.status>;
                };
            }
            return client;
        },
    },
});

// The resolver stub resolves (or refuses) conflicts without invoking an agent.
let dot = false;
let agentResolution: (worktreePath: string, files: string[]) => Promise<void> = async () => undefined;
const resolverCalls: string[][] = [];
let constructions = 0;
let resolverInitializationFailure: Error | undefined;
await mock.module('../src/jobs/mergeConflictAgentRunner.js', {
    namedExports: {
        defaultMergeAgentIsDot: async () => dot,
        createAgentConflictResolver: async () => {
            constructions++;
            if (resolverInitializationFailure) throw resolverInitializationFailure;
            return {
                dot, prepareConflicts: () => undefined,
                resolvedModel: 'test-model',
                resolveConflicts: async ({ worktreePath, conflictedFiles }: { worktreePath: string; conflictedFiles: string[] }) => {
                    resolverCalls.push(conflictedFiles);
                    await agentResolution(worktreePath, conflictedFiles);
                    return { success: true, model: 'test-model' };
                },
            };
        },
    },
});

// The initial push in the publication harness must not contact GitHub.
const gitOperations = await import('../src/jobs/prGitOperations.js');
let initialPushes = 0;
await mock.module('../src/jobs/prGitOperations.js', {
    namedExports: {
        ...gitOperations,
        pushPullRequestHeadBranch: async () => {
            initialPushes++;
            throw new Error('automatic rebase failed: CONFLICT');
        },
    },
});
const { PullRequestPublication, DotMergePublicationRefusedError } = await import('../src/jobs/prPublication.js');
const { integrateRemoteAndPush, isRebaseConflictPushError } = await import('../src/jobs/pushConflictIntegration.js');
const { assertFollowupHandoffOwnsPublication, FollowupHandoffOwnershipLostError } = await import('../src/jobs/prCommentHandoffOwnership.js');
const { markExecutionHandoffCommitted, writerOwnedWorktree } = await import('../src/jobs/prCommentHandoffIntegration.js');
const { advanceFollowupHandoff, loadFollowupHandoff, recordFollowupHandoff, PR_FOLLOWUP_HANDOFFS_TABLE } = await import('../src/jobs/followupHandoffStore.js');
const { getPushFailure, pushBranch, pushPinnedMergeHead } = await import('@propr/core');

const BRANCH = 'feature';
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let serial = 0;
/** The follow-up's worktree has its own commit; meanwhile someone pushed a conflicting commit to the PR branch. */
async function movedBranch(conflict = true, branch = BRANCH) {
    const dir = path.join(root, `fx-${serial++}`);
    await fs.ensureDir(dir);
    git(dir, 'init', '--bare', '--initial-branch=main', 'origin.git');
    git(dir, 'clone', 'origin.git', 'wt');
    const wt = path.join(dir, 'wt');
    await fs.writeFile(path.join(wt, 'doc.md'), 'intro\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', 'base');
    git(wt, 'branch', '-M', branch);
    git(wt, 'push', '-u', 'origin', branch);
    const original = git(wt, 'rev-parse', 'HEAD');
    git(dir, 'clone', '-b', branch, 'origin.git', 'other');
    await fs.writeFile(path.join(dir, 'other', 'doc.md'), 'intro\nfrom another push\n');
    git(path.join(dir, 'other'), 'commit', '-am', 'pushed meanwhile');
    git(path.join(dir, 'other'), 'push', 'origin', branch);
    await fs.writeFile(path.join(wt, conflict ? 'doc.md' : 'followup.md'), 'intro\nfrom the follow-up\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', 'follow-up work');
    return { original, dir, wt, origin: path.join(dir, 'origin.git'), followup: git(wt, 'rev-parse', 'HEAD'), remote: git(path.join(dir, 'other'), 'rev-parse', 'HEAD') };
}

/** Order of the durable checkpoint and the push, as the worker would see them. */
const events: Array<{ step: 'checkpoint' | 'push'; sha: string }> = [];
const publicationFor = (origin: string) => ({
    target: { branchName: BRANCH, isFork: false },
    push: async (worktreePath: string, _completion: unknown, options: { rebaseOnNonFastForward?: boolean }) => {
        assert.equal(options.rebaseOnNonFastForward, false, 'the merge is pushed without rebasing');
        events.push({ step: 'push', sha: git(worktreePath, 'rev-parse', 'HEAD') });
        git(worktreePath, 'push', 'origin', `HEAD:refs/heads/${BRANCH}`);
        return { commitHash: git(origin, 'rev-parse', `refs/heads/${BRANCH}`) };
    },
});
const options = (fx: Awaited<ReturnType<typeof movedBranch>>) => ({
    publication: publicationFor(fx.origin) as never, worktreeInfo: { worktreePath: fx.wt } as never,
    pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widgets', getGithubToken: async () => 'token',
    stateManager: {} as never, taskId: 'task-1', correlationId: 'corr', redisClient: {} as never,
    correlatedLogger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    checkpointCommit: async (sha: string) => { events.push({ step: 'checkpoint', sha }); },
});

test('the real rebase-conflict push error is recognized', async () => {
    const fx = await movedBranch();
    await assert.rejects(pushBranch(fx.wt, BRANCH, { rebaseOnNonFastForward: true }), error => {
        assert.equal(isRebaseConflictPushError(error), true);
        return true;
    });
    assert.equal(git(fx.wt, 'rev-parse', 'HEAD'), fx.followup, 'the aborted rebase left the follow-up commit intact');
});

test('a push that conflicts with commits pushed meanwhile is merged, resolved by the agent and pushed', async () => {
    const fx = await movedBranch();
    resolverCalls.length = 0;
    agentResolution = async worktreePath => fs.writeFile(path.join(worktreePath, 'doc.md'), 'intro\nfrom another push\nfrom the follow-up\n');

    events.length = 0;
    const result = await integrateRemoteAndPush(options(fx), fx.wt);
    assert.ok(result?.commitHash);
    assert.deepEqual(resolverCalls, [['doc.md']]);
    const head = git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`);
    assert.equal(head, result.commitHash);
    // S17: the merge commit is the durable committed checkpoint before it is pushed, so a
    // worker that dies after the push is not held as recorded_commit_mismatch against the original.
    assert.deepEqual(events, [{ step: 'checkpoint', sha: head }, { step: 'push', sha: head }]);
    assert.deepEqual(git(fx.origin, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1).sort(), [fx.followup, fx.remote].sort(),
        'a merge of the follow-up and the commits pushed meanwhile');
    assert.equal(git(fx.origin, 'show', `${head}:doc.md`), 'intro\nfrom another push\nfrom the follow-up');
});

test('unresolved conflicts fall back with the follow-up commit untouched and nothing pushed', async () => {
    const fx = await movedBranch();
    agentResolution = async () => undefined; // leaves the markers in place

    events.length = 0;
    assert.equal(await integrateRemoteAndPush(options(fx), fx.wt), null);
    assert.deepEqual(events, [], 'nothing is checkpointed or pushed');
    assert.equal(git(fx.wt, 'rev-parse', 'HEAD'), fx.followup);
    assert.equal(git(fx.wt, 'status', '--porcelain'), '', 'the local merge was aborted');
    assert.equal(git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`), fx.remote);
});

test('S23: another remote push after integration leaves the checkpointed merge for salvage', async () => {
    const fx = await movedBranch();
    agentResolution = async worktreePath => fs.writeFile(path.join(worktreePath, 'doc.md'), 'intro\nfrom another push\nfrom the follow-up\n');
    events.length = 0;
    const params = options(fx);
    params.checkpointCommit = async sha => {
        events.push({ step: 'checkpoint', sha });
        const other = path.join(fx.dir, 'other');
        await fs.writeFile(path.join(other, 'later.txt'), 'another update\n');
        git(other, 'add', '.');
        git(other, 'commit', '-m', 'moved again');
        git(other, 'push', 'origin', BRANCH);
    };
    await assert.rejects(integrateRemoteAndPush(params, fx.wt), /rejected/);
    const head = git(fx.wt, 'rev-parse', 'HEAD');
    assert.notEqual(head, fx.followup);
    assert.deepEqual(events, [{ step: 'checkpoint', sha: head }, { step: 'push', sha: head }]);
    assert.deepEqual(git(fx.wt, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1).sort(), [fx.followup, fx.remote].sort());
    assert.equal(git(fx.wt, 'status', '--porcelain'), '', 'the completed merge stays available to salvage');
    assert.notEqual(git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`), head);
});

test('a clean non-Dot integration keeps ordinary checkpointing without an agent', async () => {
    const fx = await movedBranch(false);
    dot = false;
    events.length = resolverCalls.length = 0;
    const result = await integrateRemoteAndPush({ ...options(fx), beforePinnedPush: async () => assert.fail('Non-Dot cannot call the pinned guard') }, fx.wt);
    const head = git(fx.origin, 'rev-parse', BRANCH);
    assert.deepEqual(result, { commitHash: head });
    assert.deepEqual(resolverCalls, []);
    assert.deepEqual(events, [{ step: 'checkpoint', sha: head }, { step: 'push', sha: head }]);
    assert.deepEqual(git(fx.origin, 'rev-list', '--parents', '-1', head).split(' '), [head, fx.followup, fx.remote]);
});

test('a refused Dot conflict push leaves the merge for rescue without a normal push or checkpoint', async t => {
    const fx = await movedBranch();
    dot = true;
    t.after(() => { dot = false; });
    events.length = 0;
    agentResolution = async wt => fs.writeFile(path.join(wt, 'doc.md'), 'resolved\n');
    const pinned: string[][] = [];
    const publication = {
        ...publicationFor(fx.origin),
        isOriginalSameRepository: true,
        originalHeadSha: git(fx.wt, 'rev-parse', 'HEAD^'),
        pushPinnedDotMerge: async (worktreePath: string, remoteHead: string, mergeHead: string) => {
            pinned.push([worktreePath, remoteHead, mergeHead]);
            throw new Error('remote moved again');
        },
    };
    const { DotMergePublicationRefusedError } = await import('../src/jobs/prPublication.js');
    await assert.rejects(integrateRemoteAndPush({ ...options(fx), publication: publication as never }, fx.wt), DotMergePublicationRefusedError);
    const head = git(fx.wt, 'rev-parse', 'HEAD');
    assert.deepEqual(pinned, [[fx.wt, fx.remote, head]]);
    assert.deepEqual(events, []);
    assert.equal(git(fx.origin, 'rev-parse', BRANCH), fx.remote);
});

test('a clean same-repository integration with Dot selected uses the pin without running an agent', async t => {
    const fx = await movedBranch(false);
    dot = true;
    t.after(() => { dot = false; });
    resolverCalls.length = constructions = 0;
    const params = options(fx);
    params.publication = {
        target: { branchName: BRANCH, isFork: false },
        originalHeadSha: fx.original,
        isOriginalSameRepository: true,
        push: async () => assert.fail('Only the pinned publication path may publish'),
        pushPinnedDotMerge: async (wt: string, pin: string, head: string) => {
            assert.equal(pin, fx.remote);
            return pushPinnedMergeHead(wt, BRANCH, { expectedRemoteHead: pin, mergeHead: head });
        },
    } as never;
    const result = await integrateRemoteAndPush(params, fx.wt);
    assert.deepEqual(resolverCalls, []);
    assert.equal(constructions, 0);
    const head = git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`);
    assert.equal(result?.commitHash, head);
    assert.deepEqual(git(fx.origin, 'rev-list', '--parents', '-1', head).split(' '), [head, fx.followup, fx.remote]);
});

test('checkpoint ownership loss after a successful Dot push leaves publication and worktree alone', async t => {
    const fx = await movedBranch(false);
    dot = true;
    t.after(() => { dot = false; });
    const lost = new Error('Fixture handoff ownership lost');
    let auths = 0;
    initialPushes = 0;
    const publication = new PullRequestPublication(
        { auth: async () => { assert.equal(++auths, 1); return { token: 'fixture' }; } } as never,
        { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7 },
        { head: { ref: BRANCH, sha: fx.original, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' }, title: 'Fixture', body: null, user: { login: 'test' } },
    );
    publication.pushPinnedDotMerge = async (wt, pin, head) => pushPinnedMergeHead(wt, BRANCH, { expectedRemoteHead: pin, mergeHead: head });
    const params = { ...options(fx), publication, checkpointCommit: async (sha: string) => {
        assert.equal(git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`), sha, 'checkpoint happens after pinned publication');
        throw lost;
    } };
    await assert.rejects(publication.push(fx.wt, undefined, {
        salvage: { taskId: 'no-longer-owned', onEvent: () => assert.fail('Salvage must not run') },
        integrateConflicts: path => integrateRemoteAndPush(params, path),
    }), error => error === lost);
    assert.equal(initialPushes, 1);
    assert.equal(auths, 1);
    assert.equal(await fs.pathExists(path.join(root, 'bundles', 'acme', 'widgets', 'no-longer-owned.bundle')), false);
    assert.equal(git(fx.wt, 'symbolic-ref', '--short', 'HEAD'), BRANCH);
    assert.equal(git(fx.wt, 'rev-parse', 'HEAD'), git(fx.origin, 'rev-parse', `refs/heads/${BRANCH}`));
});


test('a clean but ineligible Dot integration does not publish even before continuation mapping exists', async t => {
    const branch = 'propr/continuation-pr-6';
    const fx = await movedBranch(false, branch);
    dot = true;
    t.after(() => { dot = false; });
    events.length = constructions = 0;
    const publication = new PullRequestPublication(
        { auth: () => assert.fail('ineligible continuation must not publish') } as never,
        { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7 },
        { head: { ref: branch, sha: fx.original, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' }, title: 'Fixture', body: null, user: { login: 'test' } },
    );
    assert.equal(publication.continuation, undefined);
    assert.equal(publication.isOriginalSameRepository, false);
    await assert.rejects(integrateRemoteAndPush({ ...options(fx), publication }, fx.wt), DotMergePublicationRefusedError);
    assert.deepEqual(events, []);
    assert.equal(constructions, 0);
    assert.equal(git(fx.origin, 'rev-parse', branch), fx.remote);
    assert.equal(git(fx.wt, 'rev-parse', 'HEAD'), fx.followup);
});


test('resolver initialization failure retains refusal for known Dot and ordinary fallback for non-Dot', async t => {
    const originalError = new Error('Fixture resolver failed to initialize');
    resolverInitializationFailure = originalError;
    t.after(() => { dot = false; resolverInitializationFailure = undefined; });
    for (const isDot of [true, false]) {
        const fx = await movedBranch();
        dot = isDot;
        events.length = 0;
        const params = options(fx);
        params.publication = { ...publicationFor(fx.origin), isOriginalSameRepository: true } as never;
        await assert.rejects(integrateRemoteAndPush(params, fx.wt),
            error => isDot ? error instanceof DotMergePublicationRefusedError : error === originalError);
        assert.deepEqual(events, []);
        assert.equal(git(fx.wt, 'rev-parse', 'HEAD'), fx.followup);
        assert.equal(git(fx.origin, 'rev-parse', BRANCH), fx.remote);
    }
});


test('a status failure after a clean Dot merge recovers locally without publishing', async t => {
    const fx = await movedBranch(false);
    dot = true;
    statusFailures = 0;
    statusFailureAt = fx.wt;
    t.after(() => { dot = false; statusFailureAt = undefined; });
    initialPushes = constructions = 0;
    let auths = 0;
    const publication = new PullRequestPublication(
        { auth: async () => { assert.equal(++auths, 1); return { token: 'fixture' }; } } as never,
        { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 7 },
        { head: { ref: BRANCH, sha: fx.original, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' }, title: 'Fixture', body: null, user: { login: 'test' } },
    );
    const params = { ...options(fx), publication, checkpointCommit: async () => assert.fail('Refused merge must not checkpoint') };
    await assert.rejects(publication.push(fx.wt, undefined, {
        salvage: { taskId: 'status-failed' },
        integrateConflicts: path => integrateRemoteAndPush(params, path),
    }), (error: unknown) => {
        assert.ok(error instanceof Error && error.cause instanceof DotMergePublicationRefusedError);
        const failure = getPushFailure(error);
        assert.deepEqual(failure?.attempts, [{ rung: 'bundle', succeeded: true }]);
        const recovery = path.join(fx.dir, 'status-recovery.git');
        git(fx.dir, 'init', '--bare', recovery);
        git(recovery, 'fetch', failure!.bundlePath!, 'HEAD');
        const recovered = git(recovery, 'rev-parse', 'FETCH_HEAD');
        assert.deepEqual(git(recovery, 'rev-list', '--parents', '-1', recovered).split(' '), [recovered, fx.followup, fx.remote]);
        return true;
    });
    assert.equal(statusFailures, 1);
    assert.equal(constructions, 0);
    assert.equal(initialPushes, 1);
    assert.equal(auths, 1);
    assert.equal(git(fx.origin, 'rev-parse', BRANCH), fx.remote);
    assert.equal(git(fx.origin, 'for-each-ref', 'refs/propr/rescue'), '');
});


for (const mode of ['owned', 'durable-changed', 'redis-changed', 'durable-unavailable', 'redis-unavailable'] as const) {
    test(`Dot follow-up checks live authority immediately before Git sends (${mode})`, async t => {
        const fx = await movedBranch(false);
        dot = true;
        t.after(() => { dot = false; });
        initialPushes = 0;
        // Real Git/auth/lease code, with every remote confined to this bare fixture.
        git(fx.wt, 'config', '--local', `url.${fx.origin}.insteadOf`, 'https://github.com/acme/widgets.git');
        const lockToken = 'fixture-original-worker';
        const ref = { repoOwner: 'acme', repoName: 'widgets', pullRequestNumber: 70 + serial };
        const lockKey = `lock:pr:acme:widgets:${ref.pullRequestNumber}`;
        const earlier = await recordFollowupHandoff({
            ref, taskId: `task-${mode}`, sourceTaskIds: [],
            target: { ...ref, branchName: BRANCH, isFork: false },
            worktreePath: fx.wt, localRepoPath: fx.dir, claimedComments: [], jobData: ref, llm: null,
            lockKey, lockToken, binding: { headSha: fx.original, headRef: BRANCH, baseRef: 'main' },
        });
        assert.ok(earlier);
        const checkpoint = await advanceFollowupHandoff({}, earlier, { phase: 'committed', commit_hash: fx.followup });
        assert.ok(checkpoint);
        const state = { followupHandoff: checkpoint, followupHandoffOwnershipLost: false, worktreeInfo: { worktreePath: fx.wt } };
        let auths = 0, guards = 0, redisReads = 0, checkpoints = 0;
        const publication = new PullRequestPublication(
            { auth: async () => {
                if (++auths === 2 && mode === 'durable-changed') {
                    // Same task redelivery, preserving the original Redis token at our read.
                    assert.ok(await advanceFollowupHandoff({}, checkpoint, { lock_token: 'fixture-redelivery-owner' }));
                }
                return { token: 'fixture' };
            } } as never,
            ref, { head: { ref: BRANCH, sha: fx.original, repo: { full_name: 'acme/widgets' } }, base: { ref: 'main' }, title: 'Fixture', body: null, user: { login: 'test' } },
        );
        let observedError: unknown;
        const beforePinnedPush = async () => {
            guards++;
            assert.equal(auths, 2, 'the guard runs only after final push authentication');
            assert.notEqual(git(fx.wt, 'rev-parse', 'HEAD'), fx.followup, 'the local merge exists');
            assert.equal(git(fx.origin, 'rev-parse', BRANCH), fx.remote, 'Git has not sent the merge');
            const saved = await loadFollowupHandoff({}, checkpoint);
            assert.equal(saved?.generation, checkpoint.generation + (mode === 'durable-changed' ? 1 : 0));
            assert.equal(saved?.commit_hash, fx.followup, 'the unpushed merge has not become a recovery checkpoint');
            // Exercise a failed durable lookup without replacing the production reader.
            if (mode === 'durable-unavailable') {
                await db.schema.renameTable(PR_FOLLOWUP_HANDOFFS_TABLE, 'hidden_handoffs');
                t.after(async () => { await db.schema.renameTable('hidden_handoffs', PR_FOLLOWUP_HANDOFFS_TABLE); });
            }
            try {
                await assertFollowupHandoffOwnsPublication(state, { get: async key => {
                    assert.equal(key, lockKey);
                    redisReads++;
                    if (mode === 'redis-unavailable') throw new Error('fixture Redis unavailable');
                    return mode === 'redis-changed' ? 'fixture-successor' : lockToken;
                } }, lockKey, lockToken);
            } catch (error) { observedError = error; throw error; }
        };
        const params = { ...options(fx), publication, beforePinnedPush, checkpointCommit: async (sha: string) => {
            checkpoints++;
            assert.equal(git(fx.origin, 'rev-parse', BRANCH), sha);
            await markExecutionHandoffCommitted(state, sha);
        } };
        const publish = publication.push(fx.wt, undefined, {
            salvage: { taskId: ref.pullRequestNumber.toString(), onEvent: () => assert.fail('no salvage on guard failure or success') },
            integrateConflicts: pathname => integrateRemoteAndPush(params, pathname),
        });
        if (mode === 'owned') {
            assert.equal((await publish).commitHash, git(fx.origin, 'rev-parse', BRANCH));
            assert.notEqual(git(fx.origin, 'rev-parse', BRANCH), fx.remote);
            assert.equal(state.followupHandoffOwnershipLost, false);
            assert.equal((await loadFollowupHandoff({}, checkpoint))?.commit_hash, git(fx.origin, 'rev-parse', BRANCH));
        } else {
            await assert.rejects(publish, error => error instanceof FollowupHandoffOwnershipLostError && error === observedError);
            assert.equal(state.followupHandoff, null);
            assert.equal(writerOwnedWorktree(state), undefined, 'outer cleanup cannot take the checkout');
            assert.equal(git(fx.origin, 'rev-parse', BRANCH), fx.remote);
            assert.equal(await fs.pathExists(path.join(root, 'bundles', 'acme', 'widgets', `${ref.pullRequestNumber}.bundle`)), false);
        }
        assert.equal(checkpoints, mode === 'owned' ? 1 : 0);
        assert.equal(redisReads, mode === 'durable-changed' || mode === 'durable-unavailable' ? 0 : 1);
        assert.equal(initialPushes, 1);
        assert.equal(auths, 2);
        assert.equal(guards, 1);
        assert.equal(git(fx.wt, 'symbolic-ref', '--short', 'HEAD'), BRANCH);
        assert.equal(git(fx.origin, 'for-each-ref', 'refs/propr/rescue'), '');
    });
}

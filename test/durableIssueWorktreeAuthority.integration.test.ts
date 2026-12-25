import assert from 'node:assert/strict';
import { after, afterEach, before, test, mock } from 'node:test';
import fs from 'fs-extra';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:net';
import knex from 'knex';
import { simpleGit } from 'simple-git';
import type { Job } from 'bullmq';
import type { IssueJobData, JobResult } from '@propr/core';
import type { IssueExecutionLifecycle } from '../src/jobs/issueJob/types.js';
import { issueDispatchLedger } from '../packages/core/src/queue/issueDispatchLedger.js';
import { consumeIssueDispatch, DURABLE_ISSUE_JOB, type IssueDispatchEnvelope } from '../packages/core/src/queue/issueDispatchDelivery.js';
import { assertDurableIssueWorktreeAuthority, type DurableIssueWorktreeAuthority } from '../packages/core/src/queue/issueDispatchWorktreeAuthority.js';
import { withIssueExecutionEvidence, issueExecutionKnownStopped, observeIssueAgentInvocation, witnessIssueRuntime } from '../packages/core/src/agents/runtime/issueExecutionEvidence.js';
import { up as createDispatch } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as guardEffects } from '../packages/core/src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as providerRetries } from '../packages/core/src/db/migrations/20261211004000_record_issue_dispatch_provider_retries.js';
import { up as restartEvidence } from '../packages/core/src/db/migrations/20261211007000_record_issue_dispatch_restart_evidence.js';
import { withStagedLocalWorktreeStop, withStagedLocalHostOperation, noteStagedProviderInvocation, assertStagedLocalStartOpen } from '../packages/core/src/agents/runtime/stagedWorktreeLocalStop.js';
import { linuxMountDevice } from '../packages/core/src/git/localWorkerStorageProof.js';
import type { WorkerKernelEvidence } from '../packages/core/src/git/localWorkerKernelEvidence.js';
import { up as createLocalStorage } from '../packages/core/src/db/migrations/20261225002000_create_worktree_local_storage_observations.js';
import { up as createLocalStop } from '../packages/core/src/db/migrations/20261225001000_create_worktree_local_stop_observations.js';
import { up as createAuthority } from '../packages/core/src/db/migrations/20261225000000_create_worktree_attempt_pins.js';
import { beginWorktreeOwner, reserveWorktreePath, reserveAdmittedWorktreePath, checkWorktreeOwnerAdmission, confirmExactWorktreeCoverage, transferStoppedWorktreePaths, retireWorktreeOwner, tryClaimLegacyWorktreeRemovalExclusion, type WorktreeOwnerFence } from '../packages/core/src/git/worktreeAttemptAuthority.js';

// Real ledger/authority SQLite and local Git. Mock all external queue/provider boundaries.
const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'propr-dispatch-worktree-')));
const storageRoot = path.join(dir, 'git-processor');
const root = path.join(storageRoot, 'worktrees');
const clones = path.join(storageRoot, 'clones');
const clone = path.join(clones, 'owner', 'repo');
const remote = path.join(dir, 'remote.git');
process.env.GIT_CLONES_BASE_PATH = clones;
process.env.GIT_WORKTREES_BASE_PATH = root;
process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
process.env.HOME = dir;
process.env.DATA_DIR = path.join(dir, 'data');
const bin = path.join(dir, 'bin'); await fs.ensureDir(bin);
await fs.writeFile(path.join(bin, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
class FixtureRedis {
    status = 'ready';
    on() { return this; }
    async eval() { return 0; }
    async get() { return null; }
    async quit() { return 'OK'; }
    disconnect() {}
}
await mock.module('ioredis', { namedExports: { Redis: FixtureRedis } });
let fixtureKernel: WorkerKernelEvidence | null = null;
let fixtureKernelBeforeRead: (() => Promise<void>) | undefined;
const fixtureSockets = new Set<Server>();
await mock.module('../packages/core/src/git/localWorkerKernelEvidence.js', { namedExports: {
    readWorkerKernelEvidence: async () => {
        const hook = fixtureKernelBeforeRead; fixtureKernelBeforeRead = undefined;
        await hook?.(); return fixtureKernel;
    },
} });
afterEach(async () => {
    fixtureKernel = null; fixtureKernelBeforeRead = undefined;
    await Promise.all([...fixtureSockets].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    fixtureSockets.clear();
});
const { createReservedWorktreeForIssue, createWorktreeForIssue } = await import('../packages/core/src/git/repoManager.js');
const file = path.join(dir, 'fixture.sqlite');
const database = knex({ client: 'better-sqlite3', connection: { filename: file }, useNullAsDefault: true });
const peer = knex({ client: 'better-sqlite3', connection: { filename: file }, useNullAsDefault: true });
const ledger = issueDispatchLedger(database);
const fixtureProcess = { bootId: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', pid: 1, start: '1' };
const noOp = async () => undefined;
const log = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
const bindProjectedDispatchTask = (activeLedger: typeof ledger, owner: Parameters<typeof ledger.bindTask>[0], task: string) => activeLedger.bindTask(owner, task);
let processor: (job: Job<IssueJobData>, lifecycle: IssueExecutionLifecycle) => Promise<JobResult> = async () => assert.fail('processor not configured');
await mock.module('@propr/core', { namedExports: {
    db: database, issueDispatchLedger, consumeIssueDispatch, DURABLE_ISSUE_JOB, currentDispatchProcessIdentity: async () => fixtureProcess,
    bindProjectedDispatchTask, withIssueExecutionEvidence, issueExecutionKnownStopped, withStagedLocalWorktreeStop, withStagedLocalHostOperation,
    repositoryStorageLifecycle: { use: (fn: () => Promise<unknown>) => fn() },
    deferIssueJobOnDiskPressure: (_job: unknown, fn: () => Promise<unknown>) => fn(), endIssueDiskPressureWait: noOp,
    deliverIssueDispatches: noOp, getIssueQueue: noOp, reconcileIssueDispatchEffects: noOp, recoverInterruptedIssueDispatch: noOp,
    readDurableIssueTriggerWithdrawal: noOp, isWorktreeDiskPressureError: () => false, kickIssueDispatchPublication: () => undefined,
    publishDurablePlanPreparation: noOp, logger: log, worktreeDiskPressureDetails: () => null,
    parentScopeFromIssueBody: (body: unknown) => body === 'fixture-goal' ? 'goal:fixture' : undefined,
    createReservedWorktreeForIssue, createWorktreeForIssue, assertDurableIssueWorktreeAuthority,
} });
await mock.module('../src/taskReplacement/index.js', { namedExports: { getTaskReplacementService: () => assert.fail('unexpected replacement') } });
await mock.module('../src/taskReplacement/durableIssueReplacement.js', { namedExports: { settleDurableProviderRetry: () => assert.fail('unexpected replacement') } });
await mock.module('../src/taskReplacement/policy.js', { namedExports: { isTransientProviderError: (error: unknown) => error === 'fixture provider transient' } });
await mock.module('../src/jobs/errorSanitizer.js', { namedExports: { sanitizeErrorMessage: (message: string) => message } });
await mock.module('../src/jobs/durableIssueFollowupComment.js', { namedExports: { publishOwnedFollowup: () => assert.fail('unexpected parent') } });
await mock.module('../src/jobs/durableIssueLabelProjection.js', { namedExports: { publishOwnedLabels: () => assert.fail('unexpected parent') } });
await mock.module('../src/jobs/durableIssueDispatchRecovery.js', { namedExports: { prepareInterruptedIssueTask: () => assert.fail('unexpected recovery') } });
await mock.module('../src/jobs/issueJobDispatcher.js', { namedExports: { handleDispatch: () => assert.fail('unexpected parent') } });
await mock.module('../src/jobs/processGitHubIssueJob.js', { namedExports: { processGitHubIssueJob: (job: Job<IssueJobData>, lifecycle: IssueExecutionLifecycle) => processor(job, lifecycle) } });
const { executeDockerCommand } = await import('../packages/core/src/claude/docker/dockerExecutor.js');
const { launchResolvedRun } = await import('../packages/core/src/agents/runtime/providerRunLaunch.js');
const { AgentRunSpecBuilder, agentRunNetwork } = await import('../packages/core/src/agents/runtime/agentRunSpec.js');
const { renderDockerRunArgs } = await import('../packages/core/src/agents/runtime/dockerRunArgs.js');
const { placedAgentAdmission } = await import('../packages/core/src/agents/agentRunAdmissionHold.js');
const { processDurableIssueDispatch } = await import('../src/jobs/durableIssueDispatchWorker.js');
const { createIssueRunWorktree, assertStagedIssueAuthority } = await import('../src/jobs/issueJob/worktreeAuthority.js');
const stage = { stageWorktreeAuthority: true as const };
const taskId = (id: number) => `fixture-task-${id}`;
const row = (id: string) => peer('issue_dispatch_jobs').where({ id }).first();
const pin = (candidate: string) => peer('worktree_authority_paths').where({ relative_path: path.relative(root, candidate).split(path.sep).join('/') }).first();
const makeWorktree = (data: IssueJobData, authority?: DurableIssueWorktreeAuthority) => createIssueRunWorktree(clone,
    { owner: data.repoOwner, repoName: data.repoName, issueId: data.number, issueTitle: 'Fixture' }, { baseBranch: 'main' }, authority);

before(async () => {
    await fs.ensureDir(root); await fs.ensureDir(path.dirname(clone));
    await database.raw('PRAGMA journal_mode = WAL');
    for (const migration of [createDispatch, guardEffects, providerRetries, restartEvidence, createAuthority, createLocalStop, createLocalStorage]) await database.transaction(migration);
    await simpleGit().raw(['init', '--bare', '--initial-branch=main', remote]);
    const seed = path.join(dir, 'seed'); await fs.ensureDir(seed);
    const git = simpleGit(seed); await git.init(['--initial-branch=main']);
    await git.addConfig('user.name', 'Fixture'); await git.addConfig('user.email', 'fixture@example.com');
    await fs.writeFile(path.join(seed, 'tracked.txt'), 'fixture'); await git.add('.').commit('fixture');
    await git.addRemote('origin', remote).push('origin', 'main');
    await simpleGit().clone(remote, clone);
});
after(async () => { await Promise.all([database.destroy(), peer.destroy()]); await fs.remove(dir); });

async function child(n: number, extra: Partial<IssueJobData> = {}) {
    const payload = { repoOwner: 'owner', repoName: 'repo', number: n, isChildJob: true, ...extra };
    const accepted = await ledger.reserve({ issue: `github/issue/${n}`, jobPrefix: `fixture-${n}`, requestKey: `fixture-${n}`, observedGeneration: 0, parentPayload: {}, intent: {} });
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId); assert.ok(parent);
    assert.equal(await ledger.completeParent(parent, [{ key: 'fixture', payload }]), true);
    const stored = await database('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first();
    const envelope = { identity: accepted.identity, jobId: stored.id, kind: 'execution', payload: { ...payload, number: 9999 } } as IssueDispatchEnvelope;
    // Real claimDelivery ignores the Redis envelope's untrusted payload.
    return { name: DURABLE_ISSUE_JOB, id: stored.id, data: envelope, token: 'fixture-queue-token', opts: { attempts: 1 }, attemptsMade: 0,
        updateProgress: noOp, moveToDelayed: noOp } as unknown as Job<IssueDispatchEnvelope>;
}

async function verifiedFixtureRuntime(lifecycle: IssueExecutionLifecycle, id: string, worktree: string) {
    await lifecycle.startWork();
    observeIssueAgentInvocation(id, worktree);
    await witnessIssueRuntime(id, worktree, async (observe, starting) => {
        starting(); const result = { exitCode: 0 }; await observe(result, async () => true); return result;
    });
    await lifecycle.finishRuntime();
}

test('enrollment requires exact effects-admitted execution and process; task binding required for path use', async () => {
    assert.equal(await beginWorktreeOwner(database, 'attempt', 'durable-issue:fixture-bypass'), null);
    const job = await child(201);
    const owner = await ledger.admit(job.data.identity, job.id!, job.id!); assert.ok(owner);
    assert.equal(await ledger.enrollWorktreeOwner(owner, fixtureProcess), null);
    assert.equal(await ledger.beginEffects(owner, fixtureProcess), true);
    assert.equal(await ledger.enrollWorktreeOwner(owner, { ...fixtureProcess, start: '2' }), null);
    assert.equal(await ledger.enrollWorktreeOwner({ ...owner, token: 'wrong-fixture-claim' }, fixtureProcess), null);
    assert.equal(await ledger.enrollWorktreeOwner(owner, null), null);
    const authority = await ledger.enrollWorktreeOwner(owner, fixtureProcess); assert.ok(authority);
    assert.equal(await ledger.enrollWorktreeOwner(owner, fixtureProcess), null, 'duplicate claim cannot mint another fence');
    assert.match(authority.owner.runtimeIdentity, /^durable-issue:[0-9a-f]{64}$/);
    assert.ok(!authority.owner.runtimeIdentity.includes(owner.token));
    await assert.rejects(assertStagedIssueAuthority(authority), /lost its durable execution claim/);
    assert.equal(await ledger.bindTask(owner, taskId(201)), true);
    await assertStagedIssueAuthority(authority);
    assert.equal(await reserveWorktreePath(database, authority.owner, root, path.join(root, 'owner', 'repo', 'fixture-bypass')), false);
    assert.equal(await ledger.finish(owner, 'failed'), true);
    await assert.rejects(assertStagedIssueAuthority(authority), /lost its durable execution claim/);
    assert.equal((await peer('worktree_authority_owners').where({ generation: authority.owner.generation }).first()).stop_receipt, null);
});

test('actual durable consumer enrolls before processor, routes to real reserved creator, retains pin after verified runtime stop and completion', async () => {
    const job = await child(202);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        assert.equal(scoped.data.number, 202);
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        assert.ok(await peer('worktree_authority_owners').where({ generation: authority.owner.generation }).first());
        await lifecycle.bindTask(taskId(202));
        const result = await makeWorktree(scoped.data, authority); candidate = result.worktreePath;
        assert.equal((await pin(candidate))?.generation, authority.owner.generation);
        assert.equal(await confirmExactWorktreeCoverage(database, authority.owner, [{ root, candidate }]), false, 'staged durable owner cannot assert exact coverage');
        await verifiedFixtureRuntime(lifecycle, taskId(202), candidate);
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.equal((await row(job.id!)).state, 'completed');
    assert.ok((await row(job.id!)).runtime_stopped_at);
    assert.equal(await fs.readFile(path.join(candidate, 'tracked.txt'), 'utf8'), 'fixture');
    assert.equal((await pin(candidate))?.generation, authority!.owner.generation);
    assert.equal((await peer('worktree_authority_owners').where({ generation: authority!.owner.generation }).first()).stop_receipt, null);
    let verifierCalled = false;
    assert.equal(await retireWorktreeOwner(database, authority!.owner, async () => { verifierCalled = true; return null; }), false);
    assert.equal(verifierCalled, false, 'staged durable owners have no generic retirement path');
    assert.equal((await pin(candidate))?.generation, authority!.owner.generation);
    await assert.rejects(assertStagedIssueAuthority(authority), /lost its durable execution claim/);
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'skipped');
});

test('unconfirmed runtime failure and deferred handoff retain old fence and checkout', async () => {
    for (const n of [203, 204]) {
        const job = await child(n);
        let authority: DurableIssueWorktreeAuthority | undefined;
        let candidate = '';
        processor = async (scoped, lifecycle) => {
            authority = lifecycle.worktreeAuthority; assert.ok(authority);
            await lifecycle.bindTask(taskId(n));
            candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
            if (n === 203) {
                await lifecycle.startWork(); observeIssueAgentInvocation(taskId(n), candidate);
                throw new Error('fixture ambiguous runtime exit');
            }
            await verifiedFixtureRuntime(lifecycle, taskId(n), candidate);
            await lifecycle.waitForRateLimit(scoped.data, Date.now() + 1000);
            return { status: 'failed' };
        };
        if (n === 203) {
            await assert.rejects(processDurableIssueDispatch(job, undefined, ledger, stage), /fixture ambiguous runtime exit/);
            assert.equal((await row(job.id!)).reason, 'runtime_stop_unconfirmed');
            assert.equal((await row(job.id!)).state, 'running');
        } else {
            await processDurableIssueDispatch(job, undefined, ledger, stage);
            assert.ok(await peer('issue_dispatch_jobs').where({ handoff_from: job.id }).first());
            await assert.rejects(assertStagedIssueAuthority(authority), /lost its durable execution claim/);
        }
        assert.equal((await pin(candidate))?.generation, authority!.owner.generation);
        assert.equal((await peer('worktree_authority_owners').where({ generation: authority!.owner.generation }).first()).stop_receipt, null);
        assert.equal(await fs.pathExists(candidate), true);
    }
});

test('exact claim change between initial reservation and attach refuses stale host creation, retains pin', async t => {
    const job = await child(205);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    const originalEnsure = fs.ensureDir.bind(fs);
    t.mock.method(fs, 'ensureDir', async (location: string) => {
        if (location === path.join(root, 'owner', 'repo') && authority) {
            const existing = await peer('worktree_authority_paths').where({ generation: authority.owner.generation }).first();
            assert.ok(existing); candidate = path.join(root, existing.relative_path);
            // Synthetic recovery boundary: current claim is no longer the old worker's.
            await peer('issue_dispatch_jobs').where({ id: job.id }).update({ claim_token: 'fixture-displaced-claim' });
        }
        return originalEnsure(location);
    });
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(205));
        await assert.rejects(makeWorktree(scoped.data, authority), /authority reservation refused/);
        throw new Error('fixture creation refused');
    };
    await assert.rejects(processDurableIssueDispatch(job, undefined, ledger, stage), /lost its active claim/);
    assert.ok(candidate);
    assert.equal(await fs.pathExists(candidate), false);
    assert.equal((await pin(candidate))?.generation, authority!.owner.generation);
});

test('staged verified provider failure does not stage a legacy replacement or detach its retained checkout', async () => {
    const job = await child(210);
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        const authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(210));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await verifiedFixtureRuntime(lifecycle, taskId(210), candidate);
        lifecycle.candidateProviderRetry('fixture provider transient');
        return { status: 'failed' };
    };
    // The dependency mock fails if any replacement is dispatched.
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'failed');
    assert.equal((await row(job.id!)).state, 'failed');
    assert.ok(await pin(candidate));
    assert.equal(await fs.pathExists(candidate), true);
});

test('unsupported staged child refuses before processor/enrollment; default route remains legacy even with payload spoofing', async () => {
    for (const [n, extra] of [[206, { replacementBranch: 'fixture' }], [207, { issuePayload: { body: 'fixture-goal' } }], [208, { isRetryFromRateLimit: true }], [211, { requestedBy: 'plugin:fixture' }]] as const) {
        const job = await child(n, extra);
        const before = await peer('worktree_authority_owners').count('* as n').first();
        processor = async () => assert.fail('unsupported staged processor called');
        await assert.rejects(processDurableIssueDispatch(job, undefined, ledger, stage), /only ordinary issue executions/);
        assert.deepEqual(await peer('worktree_authority_owners').count('* as n').first(), before);
    }
    const job = await child(209, { stageWorktreeAuthority: true } as Partial<IssueJobData>);
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        assert.equal(lifecycle.worktreeAuthority, undefined);
        await lifecycle.bindTask(taskId(209));
        candidate = (await makeWorktree(scoped.data)).worktreePath;
        return { status: 'claude_success_no_changes' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger)).status, 'claude_success_no_changes');
    assert.equal(await pin(candidate), undefined);
    assert.equal(await fs.pathExists(candidate), true);
});


test('opaque claim proof cannot authorize another generation, ended owner, fake proof, or different root connection', async () => {
    const enrolled: DurableIssueWorktreeAuthority[] = [];
    for (const n of [212, 213]) {
        const job = await child(n);
        const claim = await ledger.admit(job.data.identity, job.id!, job.id!); assert.ok(claim);
        assert.equal(await ledger.beginEffects(claim, fixtureProcess), true);
        const authority = await ledger.enrollWorktreeOwner(claim, fixtureProcess); assert.ok(authority);
        assert.equal(await ledger.bindTask(claim, taskId(n)), true);
        enrolled.push(authority);
        if (n === 213) assert.equal(await ledger.finish(claim, 'failed'), true);
    }
    const [live, ended] = enrolled;
    const candidate = path.join(root, 'owner', 'repo', 'fixture-proof-mismatch');
    const location = { root, candidate };
    assert.equal(await reserveAdmittedWorktreePath(database, ended.owner, location, live.admission), false);
    const mutable = { ...ended.owner };
    const pendingMismatch = reserveAdmittedWorktreePath(database, mutable, location, live.admission);
    Object.assign(mutable, live.owner);
    assert.equal(await pendingMismatch, false, 'caller mutation cannot change the fenced generation while awaiting transaction');
    assert.equal(await checkWorktreeOwnerAdmission(database, ended.owner, live.admission), false);
    assert.equal(await reserveAdmittedWorktreePath(database, live.owner, location, ended.admission), false);
    assert.equal(await reserveAdmittedWorktreePath(database, live.owner, location, {} as never), false);
    assert.equal(await reserveAdmittedWorktreePath(peer, live.owner, location, live.admission), false);
    assert.equal(await pin(candidate), undefined);
    assert.equal(await reserveAdmittedWorktreePath(database, live.owner, location, live.admission), true);
    assert.equal((await pin(candidate))?.generation, live.owner.generation);
    assert.equal(await reserveAdmittedWorktreePath(database, ended.owner, location, live.admission), false);
    assert.equal((await pin(candidate))?.generation, live.owner.generation);
    // Generic exact producer transfer cannot give an ended durable owner a path.
    const generic = await beginWorktreeOwner(database, 'attempt', 'generic-stopped-fixture'); assert.ok(generic);
    const fromCandidate = path.join(root, 'owner', 'repo', 'fixture-transfer-refusal');
    assert.equal(await reserveWorktreePath(database, generic, root, fromCandidate), true);
    assert.equal(await confirmExactWorktreeCoverage(database, generic, [{ root, candidate: fromCandidate }]), true);
    let verified = 0;
    const stop = async (owner: WorktreeOwnerFence) => { verified++; return { ...owner, receipt: 'fixture-transfer-stop' }; };
    assert.equal(await transferStoppedWorktreePaths(database, generic, ended.owner, stop), false);
    assert.equal(await transferStoppedWorktreePaths(database, live.owner, generic, stop), false);
    assert.equal(verified, 0);
    assert.equal((await pin(fromCandidate))?.generation, generic.generation);
    assert.equal((await peer('worktree_authority_owners').where({ generation: generic.generation }).first()).stop_receipt, null);
});

test('persisted handoff successor cannot enroll even with ordinary-looking child payload', async () => {
    const predecessor = await child(214);
    const claim = await ledger.admit(predecessor.data.identity, predecessor.id!, predecessor.id!); assert.ok(claim);
    assert.equal(await ledger.beginEffects(claim, fixtureProcess), true);
    const payload = { repoOwner: 'owner', repoName: 'repo', number: 214, isChildJob: true };
    const handoff = await ledger.handoffExecution(claim, { payload, notBefore: 0, reason: 'fixture-handoff' });
    assert.equal(handoff.outcome, 'accepted');
    const successor = { ...predecessor, id: handoff.jobId, data: { ...predecessor.data, jobId: handoff.jobId, payload } } as Job<IssueDispatchEnvelope>;
    const before = await peer('worktree_authority_owners').count('* as n').first();
    processor = async () => assert.fail('persisted handoff reached staged processor');
    await assert.rejects(processDurableIssueDispatch(successor, undefined, ledger, stage), /lost its active claim/);
    assert.deepEqual(await peer('worktree_authority_owners').count('* as n').first(), before);
    assert.equal((await row(handoff.jobId)).handoff_from, predecessor.id);
});

test('subsequent reservation and admission recheck authoritative handoff marker', async () => {
    const job = await child(215);
    const claim = await ledger.admit(job.data.identity, job.id!, job.id!); assert.ok(claim);
    assert.equal(await ledger.beginEffects(claim, fixtureProcess), true);
    const authority = await ledger.enrollWorktreeOwner(claim, fixtureProcess); assert.ok(authority);
    assert.equal(await ledger.bindTask(claim, taskId(215)), true);
    const candidate = path.join(root, 'owner', 'repo', 'fixture-handoff-recheck');
    // Synthetic ledger marker change, scoped to this disposable fixture database.
    const parent = await peer('issue_dispatch_jobs').where({ dispatch_id: claim.identity.dispatch_id, kind: 'parent' }).first();
    await peer('issue_dispatch_jobs').where({ id: job.id }).update({ handoff_from: parent.id });
    assert.equal(await reserveAdmittedWorktreePath(database, authority.owner, { root, candidate }, authority.admission), false);
    assert.equal(await checkWorktreeOwnerAdmission(database, authority.owner, authority.admission), false);
    assert.equal(await pin(candidate), undefined);
});


const fixtureContainerId = 'a'.repeat(64);
const fixtureWorkerId = 'c'.repeat(64);

async function syntheticWorkerKernel(behavior: string, socket: string): Promise<WorkerKernelEvidence> {
    const device = linuxMountDevice((await fs.stat(storageRoot, { bigint: true })).dev);
    const socketDevice = linuxMountDevice((await fs.stat(socket, { bigint: true })).dev);
    const roots = [
        `1 0 ${device} / / rw - ext4 /dev/fixture rw`,
        `2 1 ${device} ${storageRoot} ${storageRoot} rw - ext4 /dev/fixture rw`,
        ...['hostname', 'hosts', 'resolv.conf'].map((name, index) =>
            `${3 + index} 1 ${device} /fixture/docker/containers/${fixtureWorkerId}/${name} /etc/${name} rw - ext4 /dev/fixture rw`),
    ];
    if (behavior !== 'kernel-missing-socket') roots.push(`6 1 ${socketDevice} ${socket} ${socket} rw - ext4 /dev/fixture rw`);
    if (behavior === 'kernel-nested-bind') roots.push(`7 2 ${device} /fixture/other ${root}/other rw - ext4 /dev/fixture rw`);
    if (behavior === 'kernel-missing-id') roots.splice(4, 1);
    return { cgroup: behavior === 'kernel-conflicting-id' ? `0::/system.slice/docker-${'d'.repeat(64)}.scope\n`
        : behavior === 'kernel-full-id' ? `0::/system.slice/docker-${fixtureWorkerId}.scope\n`
            : behavior === 'kernel-unknown-path' ? '0::/user.slice/fixture.scope\n'
                : behavior === 'kernel-truncated-id' ? `0::/docker/${fixtureWorkerId.slice(0, 12)}\n`
                    : behavior === 'kernel-mixed-paths' ? '1:memory:/\n2:cpu:/fixture.scope\n'
                        : behavior === 'kernel-incomplete-line' ? '0::/' : behavior === 'kernel-root-whitespace' ? '0::/ \n' : '0::/\n', mountinfo: roots.join('\n') + '\n', mountNamespace: 'mnt:[12345]' };
}

type RegistrationFailure = 'marker-outside' | 'marker-oversized' | 'marker-symlink' | 'backpointer-oversized'
    | 'backpointer-wrong' | 'commondir-outside' | 'admin-alias' | 'marker-raw-alias' | 'backpointer-raw-alias' | 'commondir-raw-alias';

/** Only alter a disposable fixture's own metadata and restore it afterwards. */
async function alterFixtureRegistration(worktree: string, behavior: string): Promise<() => Promise<void>> {
    if (!['marker-outside', 'marker-oversized', 'marker-symlink', 'backpointer-oversized', 'backpointer-wrong', 'commondir-outside', 'admin-alias', 'marker-raw-alias', 'backpointer-raw-alias', 'commondir-raw-alias'].includes(behavior)) return async () => {};
    const marker = path.join(worktree, '.git');
    const gitDir = path.resolve(worktree, (await fs.readFile(marker, 'utf8')).trim().slice('gitdir: '.length));
    const unrelated = path.join(dir, 'unrelated-fixture-registration');
    await fs.ensureDir(unrelated);
    const replace = async (target: string, replacement: () => Promise<unknown>) => {
        const original = target + '.fixture-original';
        await fs.rename(target, original);
        try { await replacement(); } catch (error) { await fs.rename(original, target); throw error; }
        return async () => { await fs.remove(target); await fs.rename(original, target); };
    };
    switch (behavior as RegistrationFailure) {
        case 'marker-outside': return replace(marker, () => fs.writeFile(marker, `gitdir: ${unrelated}\n`));
        case 'marker-oversized': return replace(marker, () => fs.writeFile(marker, 'fixture'.repeat(600)));
        case 'marker-symlink': {
            const file = path.join(unrelated, 'fixture-marker');
            await fs.writeFile(file, `gitdir: ${gitDir}\n`);
            return replace(marker, () => fs.symlink(file, marker));
        }
        case 'backpointer-oversized': {
            const file = path.join(gitDir, 'gitdir');
            return replace(file, () => fs.writeFile(file, 'fixture'.repeat(600)));
        }
        case 'backpointer-wrong': {
            const file = path.join(gitDir, 'gitdir');
            return replace(file, () => fs.writeFile(file, unrelated + '/.git\n'));
        }
        case 'commondir-outside': {
            const file = path.join(gitDir, 'commondir');
            return replace(file, () => fs.writeFile(file, unrelated + '\n'));
        }
        case 'admin-alias': return replace(gitDir, () => fs.symlink(unrelated, gitDir));
        case 'marker-raw-alias': return replace(marker, () => fs.writeFile(marker, `gitdir: ${gitDir}/missing-directory/..\n`));
        case 'backpointer-raw-alias': {
            const file = path.join(gitDir, 'gitdir');
            return replace(file, () => fs.writeFile(file, `${worktree}/missing-directory/../.git\n`));
        }
        case 'commondir-raw-alias': {
            const file = path.join(gitDir, 'commondir');
            return replace(file, () => fs.writeFile(file, `${path.dirname(path.dirname(gitDir))}/missing-directory/..\n`));
        }
    }
}

async function localRuntimeFixture(lifecycle: IssueExecutionLifecycle, id: string, worktree: string,
    behavior: 'normal' | 'remaining' | 'daemon-changed' | 'query-error' | 'legacy' | 'remote' | 'wrong-created-id' | 'missing-bind' | 'wrong-bind' | 'multiple-binds' | 'readonly-bind' | 'wrong-destination' | 'context-changed' | 'unexpected-context' | 'worker-id-mismatch' | 'worker-wrong-mount' | 'worker-nested-mount' | 'worker-inspect-error' | 'kernel-nested-bind' | 'kernel-missing-id' | 'kernel-conflicting-id' | 'kernel-replaced' | 'checkout-identity-replaced' | 'worker-missing-socket' | 'kernel-missing-socket' | 'kernel-full-id' | 'worker-source-alias' | 'worker-malformed-mount' | 'kernel-unknown-path' | 'kernel-truncated-id' | 'kernel-mixed-paths' | 'kernel-incomplete-line' | 'kernel-root-whitespace' | RegistrationFailure) {
    const socket = path.join(dir, `socket-${id}`, 'docker.sock');
    await fs.ensureDir(path.dirname(socket));
    const state = path.join(dir, `docker-state-${id}`);
    const daemon = path.join(dir, `docker-daemon-${id}`);
    const context = path.join(dir, `docker-context-${id}`);
    const mountsFile = path.join(dir, `docker-mounts-${id}`);
    const endpoint = `unix://${socket}`;
    const destination = '/home/node/workspace';
    await fs.writeFile(daemon, 'fixture-daemon');
    await fs.writeFile(context, behavior === 'unexpected-context' ? 'other-context' : 'default');
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    fixtureSockets.add(server);
    fixtureKernel = await syntheticWorkerKernel(behavior, socket);
    const restoreRegistration = await alterFixtureRegistration(worktree, behavior);
    const previous = { PROPR_AGENT_RUN_LIMIT: process.env.PROPR_AGENT_RUN_LIMIT, PROPR_INSTANCE_ID: process.env.PROPR_INSTANCE_ID };
    Object.assign(process.env, { PROPR_AGENT_RUN_LIMIT: '1', PROPR_INSTANCE_ID: 'fixture-local-stop' });
    // Docker itself is replaced at the subprocess boundary. No daemon, provider,
    // credential store or real container is contacted.
    await fs.writeFile(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
let a = process.argv.slice(2);
const id = ${JSON.stringify(fixtureContainerId)};
const workerId = ${JSON.stringify(fixtureWorkerId)};
const workerStorage = ${JSON.stringify(storageRoot)};
const workerSocket = ${JSON.stringify(socket)};
const state = ${JSON.stringify(state)};
const daemon = ${JSON.stringify(daemon)};
const context = ${JSON.stringify(context)};
const mountsFile = ${JSON.stringify(mountsFile)};
const endpoint = ${JSON.stringify(endpoint)};
const workspace = ${JSON.stringify(destination)};
const mode = ${JSON.stringify(behavior)};
const pinned = a[0] === '--host';
if (pinned) {
  if (a[1] !== endpoint || process.env.DOCKER_HOST !== endpoint || process.env.DOCKER_CONTEXT !== undefined) process.exit(2);
  a = a.slice(2);
}
if (a[0] === 'context' && a[1] === 'show' && !pinned) console.log(fs.readFileSync(context, 'utf8'));
else if (a[0] === 'context' && a[1] === 'inspect' && !pinned) console.log(endpoint);
else if (a[0] === 'info' && pinned) console.log(fs.readFileSync(daemon, 'utf8'));
else if (a[0] === 'create' && !pinned) {
  const mounts = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== '-v') continue;
    const [Source, Destination, rw] = a[++i].split(':');
    mounts.push({ Type: 'bind', Source, Destination, RW: rw === 'rw' });
  }
  const main = mounts.find(m => m.Destination === workspace);
  if (!main || !main.RW) process.exit(3); // the real renderer must pass the primary bind
  if (mode === 'missing-bind') mounts.splice(mounts.indexOf(main), 1);
  if (mode === 'wrong-bind') main.Source += '-other';
  if (mode === 'wrong-destination') main.Destination += '-other';
  if (mode === 'readonly-bind') main.RW = false;
  if (mode === 'multiple-binds') mounts.push({ ...main, Destination: workspace + '-other' });
  fs.writeFileSync(mountsFile, JSON.stringify(mounts));
  fs.writeFileSync(state, 'created'); console.log(id);
}
else if (a[0] === 'inspect' && pinned && a.at(-1) === workerId) {
  if (mode === 'worker-inspect-error') process.exit(1);
  const mounts = [{ Type: 'bind', Source: mode === 'worker-wrong-mount' ? workerStorage + '-other' : workerStorage, Destination: workerStorage, RW: true, Propagation: 'rprivate' }];
  if (mode !== 'worker-missing-socket') mounts.push({ Type: 'bind', Source: workerSocket, Destination: workerSocket, RW: true, Propagation: 'rprivate' });
  if (mode === 'worker-malformed-mount') mounts.push({ Destination: '/fixture/unknown' });
  if (mode === 'worker-source-alias') mounts.push({ Type: 'bind', Source: workerStorage, Destination: '/fixture/other-storage', RW: true, Propagation: 'rprivate' });
  if (mode === 'worker-nested-mount') mounts.push({ Type: 'bind', Source: '/fixture/other', Destination: workerStorage + '/worktrees/other', RW: true, Propagation: 'rprivate' });
  console.log([mode === 'worker-id-mismatch' ? 'd'.repeat(64) : workerId, 'true', JSON.stringify('worker'), JSON.stringify(''), JSON.stringify(mounts)].join('\\n'));
}
else if (a[0] === 'inspect' && pinned && a.at(-1) === id && fs.existsSync(state)) {
  if (!a[a.indexOf('--format') + 1].includes('.Mounts')) process.exit(4);
  console.log((mode === 'wrong-created-id' ? 'b'.repeat(64) : id) + ' ' + fs.readFileSync(state, 'utf8') + '\\n' + fs.readFileSync(mountsFile, 'utf8'));
}
else if (a[0] === 'start' && a.at(-1) === id && !pinned) { fs.writeFileSync(state, 'exited'); console.log('fixture result'); }
else if (a[0] === 'run' && mode === 'legacy' && !pinned) console.log('fixture legacy result');
else if (a[0] === 'ps' && mode === 'query-error' && pinned) process.exitCode = 1;
else if (a[0] === 'ps' && a.includes('id=' + id) && pinned) { if (fs.existsSync(state)) console.log(id); }
else process.exitCode = 1;
`, { mode: 0o755 });
    let container: string | undefined;
    let callbackDrained = false;
    const hold = {
        token: 'fixture-hold', runner: 'docker', signal: new AbortController().signal, runnerShared: false,
        get handle() { return container; },
        async attach(handle: string) { assert.equal(handle, fixtureContainerId); container = handle; },
        async confirmHeld() { assert.equal(container, fixtureContainerId); },
        async finish() {
            if (behavior !== 'remaining') await fs.remove(state);
            if (behavior === 'daemon-changed') await fs.writeFile(daemon, 'different-fixture-daemon');
            if (behavior === 'context-changed') await fs.writeFile(context, 'other-context');
            if (behavior === 'kernel-replaced' && fixtureKernel) fixtureKernel = { ...fixtureKernel, mountinfo: fixtureKernel.mountinfo.replace('2 1 ', '7 1 ') };
            if (behavior === 'checkout-identity-replaced') {
                const marker = path.join(worktree, '.git');
                const tmp = path.join(worktree, '.fixture-marker');
                await fs.writeFile(tmp, await fs.readFile(marker));
                await fs.rename(tmp, marker);
            }
        },
        abandon() {},
    };
    try {
        await lifecycle.startWork();
        observeIssueAgentInvocation(id, worktree);
        noteStagedProviderInvocation();
        const spec = new AgentRunSpecBuilder({ agentType: 'codex', image: 'fixture-image', name: 'fixture-local', stdin: false,
            workdir: destination, network: agentRunNetwork('bridge'), security: {},
            workspace: { kind: 'repository', mode: 'bind', hostPath: worktree, containerPath: destination, readOnly: false },
        }).workspaceMount().bind(path.join(worktree, '.git'), destination + '/.git', true, 'git')
            .bind(root, '/fixture-shared-git-root', true, 'git').command('fixture').build();
        const result = await witnessIssueRuntime(id, worktree, (observe, starting) => launchResolvedRun({
            // Real provider wrapper, with only its runtime placement and legacy
            // handle inspection mocked; actual physical Docker executor below.
            runtime: {
                kind: 'docker', capabilities: { supportsBindMounts: true, workspaceTransports: ['bind'] },
                start: (_spec: unknown, options: Parameters<typeof executeDockerCommand>[2]) => {
                    const execution = executeDockerCommand('docker', renderDockerRunArgs(spec), {
                        ...options, agentRun: { spec },
                    });
                    return { wait: () => execution, inspect: async () => ({ liveness: 'not_found' }) };
                },
            } as never, resolved: spec, mode: 'bind', options: {
                taskId: id, worktreePath: worktree, timeout: 15_000, networkPolicyExempt: 'Synthetic local Docker fixture',
                extraEnvVars: { DOCKER_HOST: behavior === 'remote' ? 'tcp://fixture.invalid:2375' : behavior === 'normal' ? '' : endpoint, DOCKER_CONTEXT: '', DOCKER_TLS_VERIFY: '', DOCKER_CERT_PATH: '' },
                ...(behavior === 'legacy' ? { costCapExempt: true } : { placedAdmission: placedAgentAdmission(hold) }),
                // The actual executor awaits this callback before completing.
                onContainerId: async () => { await new Promise<void>(resolve => setImmediate(resolve)); callbackDrained = true; },
            },
        }, { witness: { observe, starting } }));
        assert.equal(result.exitCode, 0);
        if (behavior !== 'legacy') assert.equal(callbackDrained, true);
        await lifecycle.finishRuntime();
        return () => assertStagedLocalStartOpen();
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await restoreRegistration();
        // Keep the synthetic Unix socket alive until after the actual processor
        // returns and the physical-storage post-host-drain recheck completes.
    }
}

test('actual staged processor records exact local Docker observation only after awaited host return; retains owner and pin', async () => {
    const job = await child(240);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    let staleStart: (() => void) | undefined;
    let lateStart: Promise<unknown> | undefined;
    let unblock!: () => void;
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(240));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        staleStart = await localRuntimeFixture(lifecycle, taskId(240), candidate, 'normal');
        assert.equal(await peer('worktree_local_stop_observations').first(), undefined, 'host processor still running');
        // Async callback inherits the original launch scope and cannot start
        // after the processor has returned.
        lateStart = new Promise<void>(resolve => { unblock = resolve; }).then(async () => {
            assert.throws(staleStart!, /scope is sealed/);
            await assert.rejects(executeDockerCommand('docker', ['run', 'fixture-image'], { costCapExempt: true }), /scope is sealed/);
            await assert.rejects(withStagedLocalHostOperation(authority!, async () => assert.fail('late host callback started')), /scope is sealed/);
        });
        await fs.writeFile(path.join(candidate, 'host-final.txt'), 'fixture host finalization');
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    unblock(); await lateStart;
    const observation = await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first();
    assert.equal(observation.daemon_id, 'fixture-daemon');
    assert.equal(observation.container_id, fixtureContainerId);
    assert.equal(observation.container_path, '/home/node/workspace');
    const storage = await peer('worktree_local_storage_observations').where({ generation: authority!.owner.generation }).first();
    assert.equal(storage.worker_container_id, fixtureWorkerId);
    assert.match(storage.kernel_mount_identity, /^[a-f0-9]{64}$/);
    assert.match(storage.checkout_identity, /^[a-f0-9]{64}$/);
    assert.equal(observation.job_id, job.id);
    assert.equal(observation.task_id, taskId(240));
    assert.equal(observation.relative_path, path.relative(root, candidate).split(path.sep).join('/'));
    assert.equal((await row(job.id!)).state, 'completed');
    assert.equal(await fs.readFile(path.join(candidate, 'host-final.txt'), 'utf8'), 'fixture host finalization');
    assert.equal((await pin(candidate)).generation, authority!.owner.generation);
    const stored = await peer('worktree_authority_owners').where({ generation: authority!.owner.generation }).first();
    assert.equal(stored.stop_receipt, null);
    assert.equal(stored.coverage, 'unknown');
});

for (const [index, behavior] of (['remaining', 'daemon-changed', 'query-error', 'legacy', 'remote', 'wrong-created-id', 'missing-bind', 'wrong-bind', 'multiple-binds', 'readonly-bind', 'wrong-destination', 'context-changed', 'unexpected-context'] as const).entries()) {
    test(`staged local observation refuses ${behavior}; legacy terminal success does not retire pin`, async () => {
        const n = 241 + index; const job = await child(n);
        let authority: DurableIssueWorktreeAuthority | undefined;
        let candidate = '';
        processor = async (scoped, lifecycle) => {
            authority = lifecycle.worktreeAuthority; assert.ok(authority);
            await lifecycle.bindTask(taskId(n));
            candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
            await localRuntimeFixture(lifecycle, taskId(n), candidate, behavior);
            return { status: 'complete_with_pr' };
        };
        assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
        assert.equal(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first(), undefined);
        assert.equal((await pin(candidate)).generation, authority!.owner.generation);
        assert.equal((await row(job.id!)).state, 'completed');
    });
}


test('terminal observation insert failure rolls back the observation transaction, retains pin, uses legacy terminal CAS', async () => {
    const n = 260; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        await database.raw("CREATE TRIGGER fixture_stop_insert_failure BEFORE INSERT ON worktree_local_stop_observations BEGIN SELECT RAISE(ABORT, 'fixture write unavailable'); END");
        return { status: 'complete_with_pr' };
    };
    try {
        assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
        assert.equal(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first(), undefined);
        assert.equal((await pin(candidate)).generation, authority!.owner.generation);
        assert.equal((await row(job.id!)).state, 'completed', 'the failed observation transaction did not consume the terminal claim');
    } finally { await database.raw('DROP TRIGGER IF EXISTS fixture_stop_insert_failure'); }
});

test('host user still awaiting at processor return prevents local stop observation', async () => {
    const n = 261; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    let pending: Promise<void> | undefined;
    let release!: () => void;
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        pending = withStagedLocalHostOperation(authority, () => new Promise<void>(resolve => { release = resolve; }));
        return { status: 'complete_with_pr' };
    };
    try {
        assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
        assert.equal(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first(), undefined);
        assert.equal((await pin(candidate)).generation, authority!.owner.generation);
    } finally { release?.(); await pending; }
});


test('second provider invocation invalidates the narrow single-container observation', async () => {
    const n = 262; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        noteStagedProviderInvocation(); // a later unsupported provider begins
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.equal(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first(), undefined);
    assert.equal((await pin(candidate)).generation, authority!.owner.generation);
});


for (const [index, behavior] of (['worker-id-mismatch', 'worker-wrong-mount', 'worker-nested-mount', 'worker-inspect-error',
    'kernel-nested-bind', 'kernel-missing-id', 'kernel-conflicting-id', 'kernel-replaced', 'checkout-identity-replaced',
    'worker-missing-socket', 'kernel-missing-socket', 'worker-source-alias', 'worker-malformed-mount',
    'kernel-unknown-path', 'kernel-truncated-id', 'kernel-mixed-paths', 'kernel-incomplete-line', 'kernel-root-whitespace',
    'marker-outside', 'marker-oversized', 'marker-symlink', 'backpointer-oversized', 'backpointer-wrong', 'commondir-outside', 'admin-alias',
    'marker-raw-alias', 'backpointer-raw-alias', 'commondir-raw-alias'] as const).entries()) {
    test(`physical storage observation refuses ${behavior}; exact local stop remains diagnostic and pin stays`, async () => {
        const n = 270 + index; const job = await child(n);
        let authority: DurableIssueWorktreeAuthority | undefined;
        let candidate = '';
        processor = async (scoped, lifecycle) => {
            authority = lifecycle.worktreeAuthority; assert.ok(authority);
            await lifecycle.bindTask(taskId(n));
            candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
            await localRuntimeFixture(lifecycle, taskId(n), candidate, behavior);
            return { status: 'complete_with_pr' };
        };
        assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
        assert.ok(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first());
        assert.equal(await peer('worktree_local_storage_observations').where({ generation: authority!.owner.generation }).first(), undefined);
        assert.equal((await pin(candidate)).generation, authority!.owner.generation);
    });
}

test('physical storage recheck after host drain refuses changed mount, retaining exact stop evidence and pin', async () => {
    const n = 300; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        fixtureKernel = { ...fixtureKernel!, mountinfo: fixtureKernel!.mountinfo.replace('2 1 ', '7 1 ') };
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.ok(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first());
    assert.equal(await peer('worktree_local_storage_observations').where({ generation: authority!.owner.generation }).first(), undefined);
    assert.equal((await pin(candidate)).generation, authority!.owner.generation);
});

test('positive physical mapping does not narrow removal exclusion for another same-repository live owner', async () => {
    const n = 301; const job = await child(n);
    let completed: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    processor = async (scoped, lifecycle) => {
        completed = lifecycle.worktreeAuthority; assert.ok(completed);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, completed)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.ok(await peer('worktree_local_storage_observations').where({ generation: completed!.owner.generation }).first());
    const liveJob = await child(n + 1);
    const liveOwner = await ledger.admit(liveJob.data.identity, liveJob.id!, liveJob.id!); assert.ok(liveOwner);
    assert.equal(await ledger.beginEffects(liveOwner, fixtureProcess), true);
    const live = await ledger.enrollWorktreeOwner(liveOwner, fixtureProcess); assert.ok(live);
    await ledger.bindTask(liveOwner, taskId(n + 1));
    const other = (await makeWorktree({ repoOwner: 'owner', repoName: 'repo', number: n + 1 } as IssueJobData, live)).worktreePath;
    assert.equal(await tryClaimLegacyWorktreeRemovalExclusion(peer, 'fixture-no-release', { root, candidate }), null);
    assert.equal((await pin(candidate)).generation, completed!.owner.generation);
    assert.equal((await pin(other)).generation, live.owner.generation);
    assert.equal(await fs.readFile(path.join(candidate, 'tracked.txt'), 'utf8'), 'fixture');
});


test('matching full Docker cgroup ID corroborates kernel file binds and physical worker mapping', async () => {
    const n = 303; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        const candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'kernel-full-id');
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.equal((await peer('worktree_local_storage_observations').where({ generation: authority!.owner.generation }).first()).worker_container_id, fixtureWorkerId);
});


test('terminal execution evidence changed during async physical recheck cannot mint even a local stop observation', async () => {
    const n = 304; const job = await child(n);
    let authority: DurableIssueWorktreeAuthority | undefined;
    let candidate = '';
    let changed = false;
    processor = async (scoped, lifecycle) => {
        authority = lifecycle.worktreeAuthority; assert.ok(authority);
        await lifecycle.bindTask(taskId(n));
        candidate = (await makeWorktree(scoped.data, authority)).worktreePath;
        await localRuntimeFixture(lifecycle, taskId(n), candidate, 'normal');
        let resume!: () => void;
        // A benign delayed legacy evidence callback retains the original
        // execution async context. It changes only evidence, never launches.
        const late = new Promise<void>(resolve => { resume = resolve; }).then(() => {
            observeIssueAgentInvocation(taskId(n), path.join(root, 'owner', 'repo', 'fixture-other-checkout'));
            changed = true;
        });
        fixtureKernelBeforeRead = async () => { resume(); await late; };
        return { status: 'complete_with_pr' };
    };
    assert.equal((await processDurableIssueDispatch(job, undefined, ledger, stage)).status, 'complete_with_pr');
    assert.equal(changed, true, 'the post-host physical recheck ran the delayed callback');
    assert.equal(await peer('worktree_local_stop_observations').where({ generation: authority!.owner.generation }).first(), undefined);
    assert.equal(await peer('worktree_local_storage_observations').where({ generation: authority!.owner.generation }).first(), undefined);
    assert.equal((await pin(candidate)).generation, authority!.owner.generation);
});

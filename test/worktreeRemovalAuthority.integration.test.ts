import { test, before, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import knex, { type Knex } from 'knex';
import { simpleGit, type SimpleGit } from 'simple-git';
import { up as createAuthority } from '../packages/core/src/db/migrations/20261225000000_create_worktree_attempt_pins.js';
import { up as createDispatch } from '../packages/core/src/db/migrations/20261211000000_create_issue_dispatch_ledger.js';
import { up as guardEffects } from '../packages/core/src/db/migrations/20261211002000_guard_issue_dispatch_effects.js';
import { up as restartEvidence } from '../packages/core/src/db/migrations/20261211007000_record_issue_dispatch_restart_evidence.js';
import { beginWorktreeOwner, reserveWorktreePath, confirmExactWorktreeCoverage, retireWorktreeOwner, reserveAdmittedWorktreePath, type WorktreeOwnerFence } from '../packages/core/src/git/worktreeAttemptAuthority.js';
import { issueDispatchLedger } from '../packages/core/src/queue/issueDispatchLedger.js';
import type { WorktreeRemovalScope } from '../packages/core/src/git/worktreeRemovalExclusion.js';

// Only disposable local repositories, private SQLite and fake Docker command.
const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'propr-removal-authority-')));
const root = path.join(dir, 'worktrees');
process.env.GIT_WORKTREES_BASE_PATH = root;
process.env.GIT_CLONES_BASE_PATH = path.join(dir, 'clones');
process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
process.env.PUSH_RESCUE_WORKTREE_RECORD_DIR = path.join(dir, 'salvage-records');
process.env.DATA_DIR = path.join(dir, 'data');
const bin = path.join(dir, 'bin'); await fs.ensureDir(bin);
await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const file = path.join(dir, 'fixture.sqlite');
const open = (): Knex => knex({ client: 'better-sqlite3', connection: { filename: file }, useNullAsDefault: true,
    pool: { min: 0, max: 1, afterCreate(connection: { pragma: (sql: string) => unknown }, done: (err: Error | null, connection?: unknown) => void) {
        connection.pragma('foreign_keys = ON'); done(null, connection);
    } } });
const database = open(); const peer = open();
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: database } });
const { cleanupWorktree } = await import('../packages/core/src/git/worktreeOperations.js');
const { removeWorktreeIfDisposable, sweepIdleWorktrees } = await import('../packages/core/src/git/worktreeReclaim.js');
const { withWorktreeRemovalExclusion } = await import('../packages/core/src/git/worktreeRemovalExclusion.js');
const ledger = issueDispatchLedger(database);
const fixtureProcess = { bootId: '00000000-0000-4000-8000-000000000001', pidNamespace: 'pid:[1]', pid: 1, start: '1' };
let serial = 0;
let repo: string; let worktree: string; let git: SimpleGit;
const at = (name: string) => path.join(path.dirname(worktree), name);
const stopped = async (owner: WorktreeOwnerFence) => ({ ...owner, receipt: `fixture-stopped-${owner.generation}` });
const pin = (candidate: string) => peer('worktree_authority_paths').where({ relative_path: path.relative(root, candidate).split(path.sep).join('/') }).first();
const activeRemoval = () => peer('worktree_authority_owners').where({ kind: 'removal' }).whereNull('stop_receipt').first();
const branch = () => simpleGit(worktree).raw(['branch', '--show-current']);
const sweep = (mountedPaths = async () => [] as string[]) => sweepIdleWorktrees({ worktreesBasePath: root, minIdleHours: 1, now: Date.now() + 48 * 3_600_000,
    protectedPaths: async () => [], mountedPaths });

before(async () => {
    await fs.ensureDir(root);
    await database.raw('PRAGMA journal_mode = WAL');
    for (const migration of [createAuthority, createDispatch, guardEffects, restartEvidence]) await database.transaction(migration);
    await database.schema.createTable('pr_followup_handoffs', table => { table.string('worktree_path'); table.string('status'); table.string('phase'); table.string('agent_runtime'); table.string('container_id'); });
    await database.schema.createTable('system_configs', table => { table.string('key'); table.text('value'); });
    await database.schema.createTable('tasks', table => { table.string('task_id'); table.string('repository'); });
    await database.schema.createTable('task_history', table => { table.increments('history_id'); table.string('task_id'); table.string('state'); table.text('metadata'); });
});
beforeEach(async () => {
    // Reset only this fixture's authority rows between independent examples.
    await database('worktree_authority_paths').delete();
    await database('worktree_authority_owners').delete();
    repo = path.join(dir, 'clones', 'owner', `repo-${++serial}`);
    worktree = path.join(root, 'owner', `repo-${serial}`, 'checkout');
    await fs.ensureDir(repo); await fs.ensureDir(path.dirname(worktree));
    git = simpleGit(repo); await git.init(['--initial-branch=main']);
    await git.addConfig('user.name', 'Fixture'); await git.addConfig('user.email', 'fixture@example.com');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'fixture'); await git.add('.').commit('fixture');
    await git.raw(['worktree', 'add', '-b', 'task', worktree, 'main']);
});
after(async () => { await Promise.all([database.destroy(), peer.destroy()]); await fs.remove(dir); });

async function producer(name: string, candidate: string) {
    const owner = await beginWorktreeOwner(peer, 'attempt', `${name}-${serial}`); assert.ok(owner);
    assert.equal(await reserveWorktreePath(peer, owner, root, candidate), true);
    assert.equal(await confirmExactWorktreeCoverage(peer, owner, [{ root, candidate }]), true);
    return owner;
}

test('producer first: exact pin keeps normal removal and both job-end detach routes and sweep; legitimate retirement allows cleanup', async () => {
    const owner = await producer('pin', worktree);
    await cleanupWorktree(repo, worktree, 'task', { success: false, retentionStrategy: 'keep_on_failure' });
    await cleanupWorktree(repo, worktree, 'task', { retentionStrategy: 'always_keep' });
    await cleanupWorktree(repo, worktree, 'task', { success: true });
    assert.equal((await branch()).trim(), 'task', 'no fallback detach under a pin');
    assert.equal(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8'), 'fixture');
    assert.deepEqual(await removeWorktreeIfDisposable(worktree), { removed: false, reason: 'in_use' });
    assert.ok(!(await sweep()).removed.includes(worktree));
    assert.equal((await pin(worktree))?.generation, owner.generation);
    assert.equal(await activeRemoval(), undefined);
    assert.equal(await retireWorktreeOwner(peer, owner, stopped), true);
    await cleanupWorktree(repo, worktree, 'task');
    assert.equal(await fs.pathExists(worktree), false);
    assert.equal(await activeRemoval(), undefined);
});

test('staged durable owner with unknown coverage blocks cleanup and sweep, including after dispatch terminal receipt', async () => {
    const accepted = await ledger.reserve({ issue: 'github/issue/fixture', jobPrefix: 'fixture', requestKey: 'fixture', observedGeneration: 0, parentPayload: {}, intent: {} });
    assert.equal(accepted.outcome, 'accepted');
    const parent = await ledger.admit(accepted.identity, accepted.jobId, accepted.jobId); assert.ok(parent);
    assert.equal(await ledger.completeParent(parent, [{ key: 'fixture', payload: {} }]), true);
    const row = await database('issue_dispatch_jobs').where({ dispatch_id: accepted.identity.dispatch_id, kind: 'execution' }).first();
    const claim = await ledger.admit(accepted.identity, row.id, row.id); assert.ok(claim);
    assert.equal(await ledger.beginEffects(claim, fixtureProcess), true);
    const authority = await ledger.enrollWorktreeOwner(claim, fixtureProcess); assert.ok(authority);
    assert.equal(await ledger.bindTask(claim, 'fixture-task'), true);
    assert.equal(await reserveAdmittedWorktreePath(database, authority.owner, { root, candidate: worktree }, authority.admission), true);
    await cleanupWorktree(repo, worktree, 'task');
    assert.equal((await branch()).trim(), 'task');
    assert.equal(await ledger.finish(claim, 'completed'), true);
    await cleanupWorktree(repo, worktree, 'task', { success: false, retentionStrategy: 'keep_for_hours' });
    assert.equal((await branch()).trim(), 'task');
    assert.ok(!(await sweep()).removed.includes(worktree));
    assert.equal((await pin(worktree))?.generation, authority.owner.generation);
    assert.equal((await peer('worktree_authority_owners').where({ generation: authority.owner.generation }).first()).stop_receipt, null);
});

test('job-end remover first: peer cannot reserve target or begin unknown owner during actual liveness checks, succeeds only after fenced removal exits', async t => {
    const owner = await producer('other-path', at('other'));
    const original = database.client.query.bind(database.client);
    let checked = 0;
    t.mock.method(database.client, 'query', async (...args: Parameters<typeof original>) => {
        const query = args[1] as { sql?: string };
        if (query.sql?.startsWith('select') && query.sql.includes('`pr_followup_handoffs`') && query.sql.includes('`worktree_path` = ?')) {
            checked++;
            const removal = await activeRemoval(); assert.ok(removal);
            assert.equal((await pin(worktree))?.generation, removal.generation);
            assert.equal(await reserveWorktreePath(peer, owner, root, worktree), false);
            assert.equal(await beginWorktreeOwner(peer, 'attempt', `blocked-${serial}-${checked}`), null);
        }
        return original(...args);
    });
    await cleanupWorktree(repo, worktree, 'task');
    assert.equal(checked, 2);
    assert.equal(await fs.pathExists(worktree), false);
    assert.equal(await activeRemoval(), undefined);
    assert.equal(await pin(worktree), undefined);
    assert.equal(await reserveWorktreePath(peer, owner, root, worktree), true);
});

test('sweep remover first: exact exclusion stays live through both fresh mount snapshots and blocks peer reservation', async () => {
    const owner = await producer('other-path', at('other'));
    let calls = 0, checked = 0;
    let activeGeneration: string | undefined;
    const result = await sweep(async () => {
        if (++calls > 1) {
            const removal = await activeRemoval();
            // Sweep may also inspect other fixture directories; assert only the claim for this checkout.
            if (removal && (await pin(worktree))?.generation === removal.generation) {
                activeGeneration ??= removal.generation;
                assert.equal(removal.generation, activeGeneration);
                assert.equal(await reserveWorktreePath(peer, owner, root, worktree), false);
                checked++;
            }
        }
        return [];
    });
    assert.equal(checked, 2);
    assert.ok(result.removed.includes(worktree));
    assert.equal(await activeRemoval(), undefined);
    assert.equal(await reserveWorktreePath(peer, owner, root, worktree), true);
});

test('wrong coordinate and stale opaque scope cannot initiate a new removal or affect successor pin', async () => {
    const other = at('other-checkout');
    await git.raw(['worktree', 'add', '-b', 'other', other, 'main']);
    let oldScope: WorktreeRemovalScope | undefined;
    const result = await withWorktreeRemovalExclusion(root, worktree, async scope => {
        oldScope = scope;
        const claim = await activeRemoval(); assert.ok(claim);
        assert.deepEqual(await removeWorktreeIfDisposable(other, root, undefined, scope), { removed: false, reason: 'in_use' });
        assert.equal(await fs.pathExists(other), true);
        assert.equal(await pin(other), undefined, 'no nested alternate claim');
        return 'fixture complete';
    });
    assert.deepEqual(result, { claimed: true, value: 'fixture complete' });
    const successor = await producer('successor', worktree);
    assert.deepEqual(await removeWorktreeIfDisposable(worktree, root, undefined, oldScope), { removed: false, reason: 'in_use' });
    assert.equal((await pin(worktree))?.generation, successor.generation);
    assert.equal((await branch()).trim(), 'task');
});

test('uncertain post-detach failure retains exact exclusion and blocks new removal/producer; no time-based release', async () => {
    const outcome = await removeWorktreeIfDisposable(worktree, root, async afterDetach => {
        if (afterDetach) throw new Error('fixture liveness unavailable');
        return true;
    });
    assert.deepEqual(outcome, { removed: false, reason: 'remove_failed' });
    const removal = await activeRemoval(); assert.ok(removal);
    assert.equal((await pin(worktree))?.generation, removal.generation);
    assert.equal(await fs.pathExists(worktree), true);
    await cleanupWorktree(repo, worktree, 'task');
    assert.equal((await pin(worktree))?.generation, removal.generation);
    assert.equal(await beginWorktreeOwner(peer, 'attempt', `blocked-${serial}`), null);
});

test('DB write failure or missing authority migration retains checkout and branch, including failure retention detach path', async () => {
    // Real fixture SQLite refuses the writer lock update, including on the transaction client.
    await database.raw("CREATE TRIGGER fixture_fail_gate BEFORE UPDATE ON worktree_authority_gate BEGIN SELECT RAISE(ABORT, 'fixture authority unavailable'); END");
    try {
        await cleanupWorktree(repo, worktree, 'task', { success: false, retentionStrategy: 'keep_on_failure' });
        assert.equal((await branch()).trim(), 'task');
        assert.ok(!(await sweep()).removed.includes(worktree));
    } finally { await database.raw('DROP TRIGGER fixture_fail_gate'); }
    await database.schema.dropTable('worktree_authority_gate');
    try {
        await cleanupWorktree(repo, worktree, 'task');
        assert.equal((await branch()).trim(), 'task');
        assert.deepEqual(await removeWorktreeIfDisposable(worktree), { removed: false, reason: 'in_use' });
        assert.ok(!(await sweep()).removed.includes(worktree));
    } finally {
        await database.raw('CREATE TABLE worktree_authority_gate (singleton INTEGER PRIMARY KEY CHECK (singleton = 1)) STRICT');
        await database('worktree_authority_gate').insert({ singleton: 1 });
    }
    assert.equal(await fs.pathExists(worktree), true);
});


test('removal scope loses DB authority after first liveness check: no detach or Git removal, exclusion retained', async () => {
    let checked = false;
    try {
        const result = await removeWorktreeIfDisposable(worktree, root, async afterDetach => {
            assert.equal(afterDetach, false);
            checked = true;
            await database.raw("CREATE TRIGGER fixture_fail_recheck BEFORE UPDATE ON worktree_authority_gate BEGIN SELECT RAISE(ABORT, 'fixture authority recheck unavailable'); END");
            return true;
        });
        assert.deepEqual(result, { removed: false, reason: 'in_use' });
    } finally { await database.raw('DROP TRIGGER IF EXISTS fixture_fail_recheck'); }
    assert.equal(checked, true);
    assert.equal((await branch()).trim(), 'task');
    assert.equal(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8'), 'fixture');
    const removal = await activeRemoval(); assert.ok(removal);
    assert.equal((await pin(worktree))?.generation, removal.generation);
});


test('fallback detach refuses an ordinary directory inside an enclosing Git repository', async () => {
    const enclosing = path.join(root, 'fixture-owner', 'fixture-repo');
    const candidate = path.join(enclosing, 'ordinary-directory');
    await fs.ensureDir(enclosing);
    const outerGit = simpleGit(enclosing);
    await outerGit.init(['--initial-branch=main']);
    await outerGit.addConfig('user.name', 'Fixture'); await outerGit.addConfig('user.email', 'fixture@example.com');
    await fs.writeFile(path.join(enclosing, 'tracked.txt'), 'fixture enclosing repo');
    await outerGit.add('.').commit('fixture');
    await fs.ensureDir(candidate);
    await fs.writeFile(path.join(candidate, 'ordinary.txt'), 'fixture directory');
    await cleanupWorktree(enclosing, candidate, 'main', { success: false, retentionStrategy: 'keep_on_failure' });
    assert.equal((await outerGit.raw(['branch', '--show-current'])).trim(), 'main');
    assert.equal(await fs.readFile(path.join(candidate, 'ordinary.txt'), 'utf8'), 'fixture directory');
    assert.equal(await activeRemoval(), undefined);
});


test('standalone separate-git-dir repository retains its branch and files through both cleanup routes', async () => {
    const candidate = at('standalone');
    const admin = path.join(dir, `standalone-admin-${serial}`);
    await fs.ensureDir(candidate);
    const standalone = simpleGit(candidate);
    await standalone.init(['--initial-branch=main', '--separate-git-dir=' + admin]);
    await standalone.addConfig('user.name', 'Fixture'); await standalone.addConfig('user.email', 'fixture@example.com');
    await fs.writeFile(path.join(candidate, 'tracked.txt'), 'fixture standalone');
    await standalone.add('.').commit('fixture');
    const head = (await standalone.revparse(['HEAD'])).trim();
    await cleanupWorktree(candidate, candidate, 'main', { success: false, retentionStrategy: 'keep_on_failure' });
    assert.equal((await standalone.raw(['branch', '--show-current'])).trim(), 'main');
    assert.deepEqual(await removeWorktreeIfDisposable(candidate), { removed: false, reason: 'not_a_worktree' });
    await cleanupWorktree(candidate, candidate, 'main', { success: true });
    assert.equal((await standalone.raw(['branch', '--show-current'])).trim(), 'main');
    assert.equal((await standalone.revparse(['refs/heads/main'])).trim(), head);
    assert.equal(await fs.readFile(path.join(candidate, 'tracked.txt'), 'utf8'), 'fixture standalone');
    assert.equal(await activeRemoval(), undefined);
});

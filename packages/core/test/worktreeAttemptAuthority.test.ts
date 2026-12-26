import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import knex, { type Knex } from 'knex';
import { installSqliteRetry } from '../src/db/sqliteRetry.js';
import { up, down } from '../src/db/migrations/20261225000000_create_worktree_attempt_pins.js';
import {
    beginWorktreeOwner, reserveWorktreePath, confirmExactWorktreeCoverage, tryClaimWorktreeRemovalReservation as claimRemoval,
    retireWorktreeOwner, transferStoppedWorktreePaths, type WorktreeOwnerFence,
} from '../src/git/worktreeAttemptAuthority.js';

const open = (file: string): Knex => installSqliteRetry(knex({ client: 'better-sqlite3', connection: { filename: file },
    useNullAsDefault: true, pool: { min: 0, max: 1, afterCreate(connection: { pragma: (sql: string) => unknown }, done: (err: Error | null, connection?: unknown) => void) {
        connection.pragma('foreign_keys = ON');
        connection.pragma('busy_timeout = 2000');
        done(null, connection);
    } } }));
// Only this synthetic fixture's existing activity source is audited. The real
// application does not have a complete registration verifier yet.
const tryClaimWorktreeRemovalReservation = (db: Knex, runtime: string, root: string, candidate: string) =>
    claimRemoval(db, runtime, { root, candidate }, async tx => !await tx('fixture_legacy_activity').first('id'));
const stopped = async (owner: WorktreeOwnerFence) => ({ ...owner, receipt: `stopped-${owner.generation}` });
async function fixture(t: TestContext) {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'propr-worktree-authority-')));
    const file = path.join(dir, 'fixture.sqlite');
    const db = open(file);
    const peer = open(file);
    t.after(async () => { await Promise.all([db.destroy(), peer.destroy()]); await rm(dir, { recursive: true, force: true }); });
    await db.raw('PRAGMA journal_mode = WAL');
    await db.transaction(up);
    await db.schema.createTable('fixture_legacy_activity', table => table.integer('id').primary());
    const root = path.join(dir, 'worktrees');
    await mkdir(root);
    const at = (name: string) => path.join(root, 'owner', 'repo', name);
    const entry = (name: string) => ({ root, candidate: at(name) });
    const begin = async (client: Knex, runtime: string, kind: 'attempt' | 'goal' | 'handoff' = 'attempt') => {
        const owner = await beginWorktreeOwner(client, kind, runtime);
        assert.ok(owner);
        return owner;
    };
    const pin = async (client: Knex, owner: WorktreeOwnerFence, name: string) => assert.equal(await reserveWorktreePath(client, owner, root, at(name)), true);
    return { dir, db, peer, root, at, entry, begin, pin };
}

test('additive empty migration does not infer owners and preserves unrelated rows; rollback refuses populated state', async t => {
    const { db, begin } = await fixture(t);
    await db.raw('CREATE TABLE legacy_activity (id INTEGER)');
    await db('legacy_activity').insert({ id: 1 });
    assert.deepEqual(await db('worktree_authority_owners'), []);
    await db.transaction(down);
    await db.transaction(up);
    assert.deepEqual(await db('legacy_activity'), [{ id: 1 }]);
    const owner = await begin(db, 'fixture-runtime');
    assert.equal(await retireWorktreeOwner(db, owner, stopped), true);
    await assert.rejects(db.transaction(down), /populated/);
});

test('missing verifier or legacy activity denies removal even with an empty registry', async t => {
    const { db, peer, root, at } = await fixture(t);
    assert.equal(await claimRemoval(db, 'remove-A', { root, candidate: at('other') }), null);
    await db('fixture_legacy_activity').insert({ id: 1 });
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('other')), null);
    assert.deepEqual(await db('worktree_authority_owners'), []);
    await db('fixture_legacy_activity').where({ id: 1 }).delete();
    assert.ok(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('other')));
});

test('unknown coverage blocks all removal reservations until an exact complete inventory is confirmed', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('other')), null);
    await pin(db, owner, 'one'); await pin(db, owner, 'two');
    assert.equal(await confirmExactWorktreeCoverage(db, owner, []), false);
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('one')]), false);
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('one'), entry('one')]), false);
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('one'), entry('two'), entry('three')]), false);
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('other')), null);
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('one'), entry('two')]), true);
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('one')), null);
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('two')), null);
    assert.ok(await tryClaimWorktreeRemovalReservation(peer, 'remove-A', root, at('other')));
});

test('exact producer and remover exclude each other in either committed order; nested same-owner reservation is idempotent', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    await pin(db, owner, 'existing');
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('existing')]), true);
    await pin(db, owner, 'producer-first');
    await pin(peer, owner, 'producer-first');
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remover-A', root, at('producer-first')), null);
    const remover = await tryClaimWorktreeRemovalReservation(peer, 'remover-B', root, at('remover-first'));
    assert.ok(remover);
    assert.equal(await reserveWorktreePath(db, owner, root, at('remover-first')), false);
    assert.equal(await beginWorktreeOwner(db, 'handoff', 'unknown-first'), null);
    assert.equal(await retireWorktreeOwner(peer, remover, stopped), true);
    await pin(db, owner, 'remover-first');
    assert.equal(await db('worktree_authority_paths').count('* as n').first().then(row => Number(row?.n)), 3);
});

test('two real SQLite clients racing a path reservation and removal have one winner', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    await pin(db, owner, 'existing');
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('existing')]), true);
    const [reserved, removal] = await Promise.all([
        reserveWorktreePath(db, owner, root, at('raced')),
        tryClaimWorktreeRemovalReservation(peer, 'remover-A', root, at('raced')),
    ]);
    assert.notEqual(reserved, Boolean(removal));
    assert.equal((await db('worktree_authority_paths').where({ relative_path: 'owner/repo/raced' })).length, 1);
});

test('goal and handoff remain independent fenced owners; explicit transfer retires predecessor atomically', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const goal = await begin(db, 'goal-A', 'goal');
    const handoff = await begin(peer, 'handoff-A', 'handoff');
    await pin(db, goal, 'goal-path'); await pin(peer, handoff, 'handoff-path');
    assert.equal(await reserveWorktreePath(peer, handoff, root, at('goal-path')), false);
    assert.equal(await transferStoppedWorktreePaths(db, goal, handoff, stopped), false, 'unknown old coverage blocks transfer');
    assert.equal(await confirmExactWorktreeCoverage(db, goal, [entry('goal-path')]), true);
    assert.equal(await confirmExactWorktreeCoverage(peer, handoff, [entry('handoff-path')]), true);
    assert.equal(await transferStoppedWorktreePaths(db, goal, handoff, async () => null), false);
    assert.equal(await transferStoppedWorktreePaths(db, goal, handoff, stopped), true);
    assert.equal(await retireWorktreeOwner(db, goal, stopped), false, 'stale finally cannot retire successor pins');
    assert.equal(await reserveWorktreePath(db, goal, root, at('new')), false);
    assert.equal(await tryClaimWorktreeRemovalReservation(db, 'remove-goal', root, at('goal-path')), null);
    assert.equal(await tryClaimWorktreeRemovalReservation(db, 'remove-handoff', root, at('handoff-path')), null);
    assert.equal(await retireWorktreeOwner(peer, handoff, stopped), true);
    assert.ok(await tryClaimWorktreeRemovalReservation(db, 'remove-goal', root, at('goal-path')));
});

test('unverified or mismatched stop leaves durable ownership; restart and stale release cannot clear a successor', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const first = await begin(db, 'attempt-A');
    await pin(db, first, 'existing');
    assert.equal(await confirmExactWorktreeCoverage(db, first, [entry('existing')]), true);
    assert.equal(await retireWorktreeOwner(peer, first, async () => null), false);
    assert.equal(await retireWorktreeOwner(peer, first, async owner => ({ ...await stopped(owner), runtimeIdentity: 'different' })), false);
    assert.equal(await retireWorktreeOwner(peer, first, async owner => ({ ...await stopped(owner), generation: 'different' })), false);
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remover-A', root, at('existing')), null);
    assert.equal(await retireWorktreeOwner(peer, first, stopped), true);
    assert.equal(await beginWorktreeOwner(peer, 'attempt', first.runtimeIdentity), null);
    const next = await begin(peer, 'attempt-B');
    await pin(peer, next, 'existing');
    assert.equal(await confirmExactWorktreeCoverage(peer, next, [entry('existing')]), true);
    assert.equal(await retireWorktreeOwner(db, first, stopped), false);
    assert.equal(await tryClaimWorktreeRemovalReservation(db, 'remover-A', root, at('existing')), null);
    assert.equal(await retireWorktreeOwner(db, next, async owner => ({ ...await stopped(owner), receipt: `stopped-${first.generation}` })), false);
    assert.equal(await retireWorktreeOwner(db, next, stopped), true);
    assert.ok(await tryClaimWorktreeRemovalReservation(peer, 'remover-A', root, at('existing')));
});

test('only canonical three-component paths; no traversal, symlink, non-directory or ambiguous spelling', async t => {
    const { db, root, dir, at, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    await mkdir(path.join(root, 'owner', 'repo'), { recursive: true });
    await symlink(dir, at('alias'), 'dir');
    await writeFile(at('file'), 'fixture');
    await symlink(root, path.join(dir, 'alias-root'), 'dir');
    const rejects = [at('alias'), at('file'), path.join(root, 'owner', 'repo'), `${at('normal')}/child`,
        `${root}/owner/repo/../repo/normal`, `${at('normal')}/`, path.join(dir, 'outside', 'repo', 'normal'), at('space name'), at('trailing.')];
    for (const candidate of rejects) assert.equal(await reserveWorktreePath(db, owner, root, candidate), false, candidate);
    assert.equal(await reserveWorktreePath(db, owner, path.join(dir, 'alias-root'), path.join(dir, 'alias-root', 'owner', 'repo', 'normal')), false);
    await pin(db, owner, 'normal');
    assert.equal((await db('worktree_authority_paths')).length, 1);
});

test('same relative coordinate on distinct roots and case variants conservatively conflict, physical fork paths remain distinct', async t => {
    const { db, peer, dir, root, at, entry, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    const other = await begin(peer, 'attempt-B');
    await pin(db, owner, 'one');
    assert.equal(await reserveWorktreePath(db, owner, root, at('One')), false, 'nested alias spelling is not exact reuse');
    const otherRoot = path.join(dir, 'other-host'); await mkdir(otherRoot);
    assert.equal(await reserveWorktreePath(peer, other, otherRoot, path.join(otherRoot, 'owner', 'repo', 'one')), false);
    assert.equal(await reserveWorktreePath(peer, other, otherRoot, path.join(otherRoot, 'Owner', 'Repo', 'One')), false);
    const fork = path.join(root, 'fork-owner', 'repo', 'one');
    assert.equal(await reserveWorktreePath(db, owner, root, fork), true);
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('one'), { root, candidate: fork }]), true);
    assert.equal(await retireWorktreeOwner(peer, other, stopped), true);
    assert.equal(await tryClaimWorktreeRemovalReservation(peer, 'remove-fork', root, fork), null);
});


test('transaction clients cannot return uncommitted authority or invoke stop verification', async t => {
    const { db, peer, root, at, entry, begin, pin } = await fixture(t);
    const owner = await begin(db, 'attempt-A');
    const successor = await begin(db, 'attempt-B');
    await pin(db, owner, 'existing'); await pin(db, successor, 'other');
    assert.equal(await confirmExactWorktreeCoverage(db, owner, [entry('existing')]), true);
    assert.equal(await confirmExactWorktreeCoverage(db, successor, [entry('other')]), true);
    let verified = 0;
    const verify = async (fence: WorktreeOwnerFence) => { verified++; return stopped(fence); };
    const reason = /requires a root database connection/;
    await db.transaction(async tx => {
        await assert.rejects(beginWorktreeOwner(tx, 'attempt', 'nested'), reason);
        await assert.rejects(reserveWorktreePath(tx, owner, root, at('nested')), reason);
        await assert.rejects(confirmExactWorktreeCoverage(tx, owner, [entry('existing')]), reason);
        await assert.rejects(tryClaimWorktreeRemovalReservation(tx, 'remove-nested', root, at('nested')), reason);
        await assert.rejects(retireWorktreeOwner(tx, owner, verify), reason);
        await assert.rejects(transferStoppedWorktreePaths(tx, owner, successor, verify), reason);
        assert.equal(verified, 0);
        assert.equal(await tx('worktree_authority_owners').where({ runtime_identity: 'nested' }).first(), undefined);
        assert.equal(await tx('worktree_authority_paths').where({ relative_path: 'owner/repo/nested' }).first(), undefined);
        assert.equal(await tx('worktree_authority_owners').where({ generation: owner.generation }).first().then(row => row.stop_receipt), null);
    });
    const claim = await tryClaimWorktreeRemovalReservation(peer, 'remove-nested', root, at('nested'));
    assert.ok(claim, 'root connection can durably claim after nested refusal');
    assert.equal(await reserveWorktreePath(db, owner, root, at('nested')), false);
    assert.equal(await retireWorktreeOwner(peer, claim, stopped), true);
    await pin(db, owner, 'nested');
});

test('ordinary coverage uses detached fence and inventory coordinates captured at call entry', async t => {
    const { db, at, root, begin, pin } = await fixture(t);
    const owner = await begin(db, 'fixture-coverage-snapshot');
    await pin(db, owner, 'original');
    const editableOwner = { ...owner };
    const entry = { root, candidate: at('original') };
    const inventory = [entry];
    const confirmation = confirmExactWorktreeCoverage(db, editableOwner, inventory);
    // The calling workflow may reuse/edit its local values while awaiting I/O.
    editableOwner.runtimeIdentity = 'edited-local-label';
    entry.candidate = at('later');
    inventory.push({ root, candidate: at('later') });
    assert.equal(await confirmation, true);
    assert.equal((await db('worktree_authority_owners').where({ generation: owner.generation }).first()).coverage, 'exact');
    assert.equal((await db('worktree_authority_paths').where({ generation: owner.generation }).first()).relative_path, 'owner/repo/original');
});

test('ordinary stop verifier sees a separate frozen identity and retirement uses the original call values', async t => {
    const { db, begin, pin } = await fixture(t);
    const owner = await begin(db, 'fixture-retire-snapshot');
    await pin(db, owner, 'original');
    const editableOwner = { ...owner };
    const retirement = retireWorktreeOwner(db, editableOwner, async observed => {
        assert.notEqual(observed, editableOwner);
        assert.ok(Object.isFrozen(observed));
        assert.deepEqual(observed, owner);
        await Promise.resolve();
        return stopped(observed);
    });
    editableOwner.runtimeIdentity = 'edited-local-label';
    assert.equal(await retirement, true);
    assert.equal((await db('worktree_authority_owners').where({ generation: owner.generation }).first()).stop_receipt, `stopped-${owner.generation}`);
    assert.equal(await db('worktree_authority_paths').where({ generation: owner.generation }).first(), undefined);
});

test('ordinary removal reservation captures coordinates before asynchronous inventory verification', async t => {
    const { db, root, at } = await fixture(t);
    const location = { root, candidate: at('original') };
    assert.equal(await claimRemoval(db, 'durable-issue:fixture-removal', location, async () => true), null);
    const reservation = claimRemoval(db, 'fixture-removal-snapshot', location, async (_tx, relative) => {
        assert.equal(relative, 'owner/repo/original');
        return true;
    });
    location.candidate = at('later');
    const owner = await reservation;
    assert.ok(owner);
    assert.equal((await db('worktree_authority_paths').where({ generation: owner.generation }).first()).relative_path, 'owner/repo/original');
});

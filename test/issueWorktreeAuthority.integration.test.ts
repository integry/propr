import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import fs from 'fs-extra';
import path from 'node:path';
import { tmpdir } from 'node:os';
import knex, { type Knex } from 'knex';
import { simpleGit } from 'simple-git';
import { up } from '../packages/core/src/db/migrations/20261225000000_create_worktree_attempt_pins.js';
import { beginWorktreeOwner, retireWorktreeOwner, type WorktreeOwnerFence } from '../packages/core/src/git/worktreeAttemptAuthority.js';

// Real local Git/SQLite, no external repository, provider, Docker or credentials.
const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'propr-issue-authority-')));
const root = path.join(dir, 'worktrees');
const clones = path.join(dir, 'clones');
const clone = path.join(clones, 'owner', 'repo');
const remote = path.join(dir, 'remote.git');
process.env.GIT_CLONES_BASE_PATH = clones;
process.env.GIT_WORKTREES_BASE_PATH = root;
process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
process.env.HOME = dir;
process.env.DATA_DIR = path.join(dir, 'data');
const bin = path.join(dir, 'bin');
await fs.ensureDir(bin);
await fs.writeFile(path.join(bin, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const { createReservedWorktreeForIssue, createWorktreeForIssue } = await import('../packages/core/src/git/repoManager.js');
const file = path.join(dir, 'authority.sqlite');
const open = (): Knex => knex({ client: 'better-sqlite3', connection: { filename: file }, useNullAsDefault: true,
    pool: { min: 0, max: 1, afterCreate(connection: { pragma: (sql: string) => unknown }, done: (err: Error | null, connection?: unknown) => void) {
        connection.pragma('foreign_keys = ON'); done(null, connection);
    } } });
const database = open();
const peer = open();
let git: ReturnType<typeof simpleGit>;
const fixedTime = new Date(2026, 11, 25, 10, 30, 0).getTime();
const random = 0.123456;
const suffix = random.toString(36).substring(2, 5);
const issue = (issueId: number) => ({ issueId, issueTitle: 'Fixture', owner: 'owner', repoName: 'repo' });
const location = (issueId: number) => path.join(root, 'owner', 'repo', `issue-${issueId}-20261225-1030-${suffix}`);
const pin = (candidate: string) => peer('worktree_authority_paths').where({ relative_path: path.relative(root, candidate).split(path.sep).join('/') }).first();
const stopped = async (owner: WorktreeOwnerFence) => ({ ...owner, receipt: `fixture-stopped-${owner.generation}` });
const begin = async (runtime: string) => {
    const owner = await beginWorktreeOwner(database, 'attempt', runtime);
    assert.ok(owner);
    return owner;
};
function fixedNames(t: TestContext): void {
    t.mock.timers.enable({ apis: ['Date'], now: fixedTime });
    t.mock.method(Math, 'random', () => random);
}
const create = (issueId: number, owner: WorktreeOwnerFence, options: { reuseBranch?: string; startRevision?: { branch: string; revision: string } } = {}) =>
    createReservedWorktreeForIssue(clone, issue(issueId), { baseBranch: 'main', ...options }, { database, owner });

before(async () => {
    await fs.ensureDir(root);
    await fs.ensureDir(path.dirname(clone));
    await database.raw('PRAGMA journal_mode = WAL');
    await database.transaction(up);
    await simpleGit().raw(['init', '--bare', '--initial-branch=main', remote]);
    const seed = path.join(dir, 'seed'); await fs.ensureDir(seed);
    const seedGit = simpleGit(seed);
    await seedGit.init(['--initial-branch=main']);
    await seedGit.addConfig('user.name', 'Fixture'); await seedGit.addConfig('user.email', 'fixture@example.com');
    await fs.writeFile(path.join(seed, 'tracked.txt'), 'fixture');
    await seedGit.add('.').commit('fixture');
    await seedGit.addRemote('origin', remote).push('origin', 'main');
    await simpleGit().clone(remote, clone);
    git = simpleGit(clone);
});
after(async () => { await Promise.all([database.destroy(), peer.destroy()]); await fs.remove(dir); });

test('staged issue creation durably pins exact path before exclusive directory creation and Git attach; same attempt may own another checkout', async t => {
    fixedNames(t);
    const owner = await begin('issue-claim-fixture-A');
    const originalMkdir = fs.mkdir.bind(fs);
    const expected = new Set([location(101), location(102)]);
    const observed = new Set<string>();
    t.mock.method(fs, 'mkdir', async (candidate: string) => {
        if (expected.has(candidate)) {
            assert.equal(await fs.pathExists(candidate), false);
            assert.equal((await pin(candidate))?.generation, owner.generation, 'independent SQLite connection sees the committed reservation before mkdir');
            observed.add(candidate);
        }
        return originalMkdir(candidate);
    });
    for (const id of [101, 102]) {
        const result = await create(id, owner);
        assert.equal(result.worktreePath, location(id));
        assert.equal(await fs.readFile(path.join(result.worktreePath, 'tracked.txt'), 'utf8'), 'fixture');
        assert.equal((await simpleGit(result.worktreePath).revparse(['HEAD'])).trim(), (await git.revparse(['origin/main'])).trim());
        assert.equal((await pin(result.worktreePath))?.generation, owner.generation);
    }
    assert.deepEqual(observed, expected);
    assert.equal((await peer('worktree_authority_owners').where({ generation: owner.generation }).first()).coverage, 'unknown', 'creator cannot claim total coverage');
});

test('conflicting exact owner refuses without changing existing checkout, refs or incumbent pin', async t => {
    fixedNames(t);
    const incumbent = await begin('issue-claim-fixture-B');
    const challenger = await begin('issue-claim-fixture-C');
    const result = await create(103, incumbent);
    await fs.writeFile(path.join(result.worktreePath, 'local.txt'), 'fixture local work');
    const refs = await git.raw(['show-ref']);
    await assert.rejects(create(103, challenger), /authority reservation refused/);
    assert.equal(await fs.readFile(path.join(result.worktreePath, 'local.txt'), 'utf8'), 'fixture local work');
    assert.equal(await git.raw(['show-ref']), refs);
    assert.equal((await pin(result.worktreePath))?.generation, incumbent.generation);
    // Same owner also does not reattach or clean a destination it already used.
    await assert.rejects(create(103, incumbent), /destination already exists/);
    assert.equal(await fs.readFile(path.join(result.worktreePath, 'local.txt'), 'utf8'), 'fixture local work');
});

test('unregistered empty/nonempty destination collision retains existing contents and newly acquired uncertain pin', async t => {
    fixedNames(t);
    const owner = await begin('issue-claim-fixture-D');
    for (const id of [104, 105]) {
        const candidate = location(id);
        await fs.ensureDir(candidate);
        if (id === 105) await fs.writeFile(path.join(candidate, 'local.txt'), 'fixture local work');
        const refs = await git.raw(['show-ref']);
        await assert.rejects(create(id, owner), /destination already exists/);
        assert.equal(await git.raw(['show-ref']), refs);
        assert.equal(await fs.pathExists(candidate), true);
        assert.equal((await pin(candidate))?.generation, owner.generation);
        if (id === 105) assert.equal(await fs.readFile(path.join(candidate, 'local.txt'), 'utf8'), 'fixture local work');
    }
});

test('missing-but-registered checkout is retained without branch changes or registration cleanup', async t => {
    fixedNames(t);
    const candidate = location(106);
    await git.raw(['worktree', 'add', '-b', 'legacy-fixture', candidate, 'origin/main']);
    await fs.remove(candidate); // only this disposable synthetic fixture checkout
    const listing = await git.raw(['worktree', 'list', '--porcelain', '-z']);
    const refs = await git.raw(['show-ref']);
    const owner = await begin('issue-claim-fixture-E');
    await assert.rejects(create(106, owner), /destination already registered/);
    assert.equal(await git.raw(['worktree', 'list', '--porcelain', '-z']), listing);
    assert.equal(await git.raw(['show-ref']), refs);
    assert.equal((await pin(candidate))?.generation, owner.generation);
});

test('stale fence, unavailable authority and replacement scope refuse before destination preparation', async t => {
    fixedNames(t);
    const old = await begin('issue-claim-fixture-F');
    assert.equal(await retireWorktreeOwner(database, old, stopped), true);
    const refs = await git.raw(['show-ref']);
    const listing = await git.raw(['worktree', 'list', '--porcelain', '-z']);
    await assert.rejects(create(107, old), /reservation refused/);
    const live = await begin('issue-claim-fixture-G');
    const missingDb = knex({ client: 'better-sqlite3', connection: { filename: path.join(dir, 'missing-authority.sqlite') }, useNullAsDefault: true });
    t.after(() => missingDb.destroy());
    await assert.rejects(createReservedWorktreeForIssue(clone, issue(108), { baseBranch: 'main' }, { database: missingDb, owner: live }));
    await assert.rejects(create(109, live, { reuseBranch: 'legacy-fixture' }), /ordinary issue attempt/);
    for (const id of [107, 108, 109]) {
        assert.equal(await fs.pathExists(location(id)), false);
        assert.equal(await pin(location(id)), undefined);
    }
    assert.equal(await git.raw(['show-ref']), refs);
    assert.equal(await git.raw(['worktree', 'list', '--porcelain', '-z']), listing);
});

test('preparation and attach failures retain pins and never clean a partially created directory', async t => {
    fixedNames(t);
    const owner = await begin('issue-claim-fixture-H');
    await assert.rejects(create(110, owner, { startRevision: { branch: 'other', revision: 'f'.repeat(40) } }), /repository workflow revision/);
    assert.equal(await fs.pathExists(location(110)), false);
    assert.equal((await pin(location(110)))?.generation, owner.generation);
    const originalMkdir = fs.mkdir.bind(fs);
    t.mock.method(fs, 'mkdir', async (candidate: string) => {
        await originalMkdir(candidate);
        if (candidate === location(111)) {
            assert.equal((await pin(candidate))?.generation, owner.generation);
            await fs.writeFile(path.join(candidate, 'fixture.txt'), 'unexpected fixture directory contents');
        }
    });
    await assert.rejects(create(111, owner), /already exists|not an empty directory/);
    assert.equal(await fs.readFile(path.join(location(111), 'fixture.txt'), 'utf8'), 'unexpected fixture directory contents');
    assert.equal((await pin(location(111)))?.generation, owner.generation);
});

test('legacy issue creator remains uninstrumented with no activation or fallback', async t => {
    fixedNames(t);
    const result = await createWorktreeForIssue(clone, issue(112), { baseBranch: 'main' });
    assert.equal(result.worktreePath, location(112));
    assert.equal(await pin(result.worktreePath), undefined);
    assert.equal(await fs.readFile(path.join(result.worktreePath, 'tracked.txt'), 'utf8'), 'fixture');
});


test('staged creator refuses nested transaction handles and symlink destinations without legacy fallback', async t => {
    fixedNames(t);
    const owner = await begin('issue-claim-fixture-I');
    const refs = await git.raw(['show-ref']);
    await database.transaction(async tx => {
        await assert.rejects(createReservedWorktreeForIssue(clone, issue(113), { baseBranch: 'main' }, { database: tx, owner }), /requires a root database connection/);
    });
    assert.equal(await pin(location(113)), undefined);
    assert.equal(await fs.pathExists(location(113)), false);
    const target = path.join(dir, 'fixture-target');
    await fs.ensureDir(target);
    await fs.writeFile(path.join(target, 'marker'), 'fixture marker');
    await fs.symlink(target, location(114), 'dir');
    await assert.rejects(create(114, owner), /authority reservation refused/);
    assert.equal(await fs.readFile(path.join(target, 'marker'), 'utf8'), 'fixture marker');
    assert.equal((await fs.lstat(location(114))).isSymbolicLink(), true);
    assert.equal(await pin(location(114)), undefined);
    assert.equal(await git.raw(['show-ref']), refs);
});


test('creator reserves the actual physical path even if clone inspection fails before any checkout creation', async t => {
    fixedNames(t);
    const owner = await begin('issue-claim-fixture-J');
    const missingClone = path.join(clones, 'owner', 'missing-repo');
    const candidate = path.join(root, 'owner', 'missing-repo', `issue-115-20261225-1030-${suffix}`);
    await assert.rejects(createReservedWorktreeForIssue(missingClone, { ...issue(115), repoName: 'missing-repo' }, { baseBranch: 'main' }, { database, owner }));
    assert.equal(await fs.pathExists(missingClone), false);
    assert.equal(await fs.pathExists(candidate), false);
    assert.equal((await pin(candidate))?.generation, owner.generation, 'reservation predates clone preparation failure');
});

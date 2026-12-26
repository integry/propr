import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Only a local bare remote, with explicit shallow default-branch preparation.
const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'propr-index-default-'));
const home = path.join(root, 'home');
const clones = path.join(root, 'clones');
const github = path.join(root, 'github');
const owner = 'fixture';
const repoName = 'repo';
const remote = path.join(github, owner, `${repoName}.git`);
const shared = path.join(clones, owner, repoName);
const writer = path.join(root, 'writer');
const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CLONES_BASE_PATH: clones,
  DATA_DIR: path.join(root, 'data'), DB_FILENAME: path.join(root, 'fixture.sqlite'), GIT_SHALLOW_CLONE_DEPTH: '1', PROPR_DEMO_MODE: 'true' };
const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
await fs.mkdir(home, { recursive: true });
await fs.mkdir(path.dirname(remote), { recursive: true });
await fs.writeFile(path.join(home, '.gitconfig'), `[url "file://${github}/"]\n\tinsteadOf = https://github.com/\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n`);
after(async () => {
  for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await fs.rm(root, { recursive: true, force: true });
});
const execGit = promisify(execFile);
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execGit('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd })).stdout.replace(/\r?\n$/, '');
}
await git(root, 'init', '--bare', '-b', 'main', remote);
await git(root, 'init', '-b', 'main', writer);
await fs.writeFile(path.join(writer, 'notes'), 'main fixture');
await git(writer, 'add', '.');
await git(writer, 'commit', '-m', 'Main fixture');
const main = await git(writer, 'rev-parse', 'HEAD');
await git(writer, 'push', `file://${remote}`, 'main');
await git(writer, 'checkout', '-b', 'release');
await fs.writeFile(path.join(writer, 'notes'), 'release fixture');
await git(writer, 'commit', '-am', 'Release fixture');
const release = await git(writer, 'rev-parse', 'HEAD');
await git(writer, 'push', `file://${remote}`, 'release');
await fs.mkdir(path.dirname(shared), { recursive: true });
await git(root, 'clone', '--depth=1', '--branch=release', `file://${remote}`, shared);
const initialRefspec = await git(shared, 'config', '--get-all', 'remote.origin.fetch');
const { fetchLatestChanges } = await import('../packages/core/src/git/fetchOperations.js');
const { resolveIndexingRevision } = await import('../packages/core/src/services/relevance/summaryRevisionTree.js');
const fetch = (branch?: string) => fetchLatestChanges({ owner, repoName, branch, authToken: 'unused-fixture-token' });

test('HEAD preparation tracks the advertised default even when the shared clone initially tracks only release', async () => {
  await assert.rejects(resolveIndexingRevision(shared, 'HEAD'));
  assert.equal((await fetch()).success, true);
  assert.equal(await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main');
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, main);
  assert.equal((await resolveIndexingRevision(shared, 'release')).hash, release);
  assert.equal(await git(shared, 'symbolic-ref', '--short', 'HEAD'), 'release');
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);
});

test('changed advertised default branch is refreshed and an unadvertised default fails closed', async () => {
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/release');
  assert.equal((await fetch()).success, true);
  assert.equal(await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/release');
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, release);
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/missing');
  const outcome = await fetch();
  assert.equal(outcome.success, false);
  assert.match(outcome.error || '', /default branch is not advertised/);
});

test('explicit branch preparation fails for a missing head and does not change the default alias', async () => {
  assert.equal((await fetch('main')).success, true);
  assert.equal((await resolveIndexingRevision(shared, 'main')).hash, main);
  assert.equal((await fetch('missing')).success, false);
  assert.equal(await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/release');
});

// Regression for the clone recovery/indexing interaction: a branch discovered
// as default outside the initial refspec must refresh while advertised, then
// cease to be an obligation after the default changes and the old branch dies.
test('transient default tracking refreshes moved commits and does not poison ordinary fetch after branch deletion', async () => {
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(writer, 'checkout', 'main');
  await fs.writeFile(path.join(writer, 'notes'), 'updated main fixture');
  await git(writer, 'commit', '-am', 'Move transient default');
  const moved = await git(writer, 'rev-parse', 'HEAD');
  await git(writer, 'push', `file://${remote}`, 'main');
  assert.equal((await fetch()).success, true);
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, moved);
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);

  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/release');
  await git(writer, 'push', `file://${remote}`, '--delete', 'main');
  assert.equal((await fetch()).success, true);
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, release);
  assert.equal((await fetch('main')).success, false, 'deleted branches cannot be indexed using stale transient refs');
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);
});


test('Unicode whitespace in default refs is significant, even with a similarly named branch', async () => {
  // Recreate main after the preceding deletion and create distinct valid Git
  // refs with trailing NBSP and internal U+2028 (neither is a Git delimiter).
  await git(writer, 'push', `file://${remote}`, 'main');
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  assert.equal((await fetch()).success, true);
  const plainMain = await git(writer, 'rev-parse', 'main');
  for (const name of ['main\u00a0', 'main\u2028inside']) {
    await git(writer, 'checkout', '-b', name, 'main');
    await fs.writeFile(path.join(writer, 'notes'), name);
    await git(writer, 'commit', '-am', `Exact ${name}`);
    const exact = await git(writer, 'rev-parse', 'HEAD');
    assert.notEqual(exact, plainMain);
    await git(writer, 'push', `file://${remote}`, `refs/heads/${name}`);
    await git(remote, 'symbolic-ref', 'HEAD', `refs/heads/${name}`);
    // Independently reproduce the old resolver's wrong-branch result, before
    // exercising the distinct ls-remote parser.
    const tracking = `refs/remotes/origin/${name}`;
    await git(shared, 'fetch', 'origin', `+refs/heads/${name}:${tracking}`);
    await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD', tracking);
    assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, exact);
    await git(shared, 'checkout', '-b', name, '--no-track', tracking);
    const outcome = await fetch();
    assert.equal(outcome.success, true, outcome.error);
    assert.equal(await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD'), `refs/remotes/origin/${name}`);
    assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, exact);
    assert.equal((await resolveIndexingRevision(shared, name)).hash, exact);
    assert.equal((await resolveIndexingRevision(shared, 'main')).hash, plainMain);
    const { ensureRepoCloned, detectDefaultBranch } = await import('../packages/core/src/git/repoManager.js');
    const { listRemoteRefs } = await import('../packages/core/src/git/seedCommit.js');
    const { createHooklessGit } = await import('../packages/core/src/git/hooklessGit.js');
    assert.equal((await listRemoteRefs(`https://github.com/${owner}/${repoName}.git`, 'unused-fixture-token')).has(`refs/heads/${name}`), true);
    assert.equal(await detectDefaultBranch(createHooklessGit(shared), owner, repoName), name);
    await git(shared, 'checkout', 'release');
    assert.equal(await ensureRepoCloned({ repoUrl: `https://github.com/${owner}/${repoName}.git`, owner, repoName, authToken: 'unused-fixture-token', baseBranch: name }), shared);
    assert.equal(await git(shared, 'symbolic-ref', 'HEAD'), `refs/heads/${name}`);
    assert.equal((await fetch(name)).success, true);
    assert.equal((await resolveIndexingRevision(shared, name)).hash, exact);
    assert.equal(await git(shared, 'rev-parse', 'HEAD'), exact, 'reset preserves the checked-out exact branch');

    // Exercise local resolution independently of the remote parser: a deleted
    // exact symbolic target must fail, not fall back to the similarly named ref.
    await git(shared, 'update-ref', '-d', `refs/remotes/origin/${name}`);
    await assert.rejects(resolveIndexingRevision(shared, 'HEAD'));
    await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await git(writer, 'push', `file://${remote}`, '--delete', name);
    assert.equal((await fetch()).success, true);
    assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, plainMain);
  }
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);
});

test('renaming and deleting the originally cloned branch does not block the new default', async () => {
  // The clone still has a configured release-only fetch. Move remote HEAD to
  // a healthy main, then delete release itself (not just a transient branch).
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(writer, 'push', `file://${remote}`, '--delete', 'release');
  await assert.rejects(git(shared, 'fetch', 'origin', '--prune'), /couldn't find remote ref refs\/heads\/release/);
  const plainMain = await git(writer, 'rev-parse', 'main');
  // The new default has a previously unknown local branch, with a distinct tip.
  await git(writer, 'checkout', '-b', 'trunk', 'main');
  await fs.writeFile(path.join(writer, 'notes'), 'new default fixture');
  await git(writer, 'commit', '-am', 'New default after release deletion');
  const trunk = await git(writer, 'rev-parse', 'HEAD');
  assert.notEqual(trunk, plainMain);
  await git(writer, 'push', `file://${remote}`, 'trunk');
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  await git(shared, 'checkout', 'release');
  const { ensureRepoCloned } = await import('../packages/core/src/git/repoManager.js');
  assert.equal(await ensureRepoCloned({ repoUrl: `https://github.com/${owner}/${repoName}.git`, owner, repoName,
    authToken: 'unused-fixture-token', baseBranch: 'HEAD' }), shared);
  assert.equal(await git(shared, 'symbolic-ref', 'HEAD'), 'refs/heads/trunk');
  assert.equal(await git(shared, 'rev-parse', 'HEAD'), trunk);
  const outcome = await fetch('HEAD');
  assert.equal(outcome.success, true, outcome.error);
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, trunk);
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);
  await git(shared, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/release');
  await assert.rejects(resolveIndexingRevision(shared, 'HEAD'), 'a local-branch alias is not a tracked default');
  await git(shared, 'update-ref', '--no-deref', 'refs/remotes/origin/HEAD', plainMain);
  await assert.rejects(resolveIndexingRevision(shared, 'HEAD'), 'a direct ref is not an advertised symbolic default');
  assert.equal((await fetch('HEAD')).success, true);
  assert.equal((await resolveIndexingRevision(shared, 'HEAD')).hash, trunk);
  assert.equal((await fetch('release')).success, false, 'a stale explicit branch must never succeed');

  // A later fallback can fast-forward an existing target but may not discard
  // local-only commit history. The original shallow-clone refspec stays intact.
  await fs.writeFile(path.join(writer, 'notes'), 'advanced trunk fixture');
  await git(writer, 'commit', '-am', 'Advance trunk');
  const advanced = await git(writer, 'rev-parse', 'HEAD');
  await git(writer, 'push', `file://${remote}`, 'trunk');
  const options = { repoUrl: `https://github.com/${owner}/${repoName}.git`, owner, repoName,
    authToken: 'unused-fixture-token', baseBranch: 'HEAD' };
  assert.equal(await ensureRepoCloned(options), shared);
  assert.equal(await git(shared, 'rev-parse', 'HEAD'), advanced);
  await fs.writeFile(path.join(shared, 'notes'), 'local-only trunk fixture');
  await git(shared, 'commit', '-am', 'Local-only trunk commit');
  const localOnly = await git(shared, 'rev-parse', 'HEAD');
  await assert.rejects(ensureRepoCloned(options), /not at the advertised upstream revision/);
  assert.equal(await git(shared, 'rev-parse', 'HEAD'), localOnly);
  assert.equal(await git(shared, 'config', '--get-all', 'remote.origin.fetch'), initialRefspec);

  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/no-default');
  assert.equal((await fetch('HEAD')).success, false, 'no advertised default means no indexing');
});

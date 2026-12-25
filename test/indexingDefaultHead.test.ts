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
  return (await execGit('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd })).stdout.trim();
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

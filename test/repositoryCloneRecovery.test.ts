import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { SimpleGit } from 'simple-git';

const execGit = promisify(execFile);
const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'propr-clone-recovery-'));
const home = path.join(root, 'home');
const clones = path.join(root, 'clones');
const remotes = path.join(root, 'github');
const env = {
  HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CLONES_BASE_PATH: clones,
  DATA_DIR: path.join(root, 'data'), DB_FILENAME: path.join(root, 'fixture.sqlite'),
  GIT_SHALLOW_CLONE_DEPTH: process.env.GIT_SHALLOW_CLONE_DEPTH ?? '1', PROPR_DEMO_MODE: 'true',
};
const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
await fs.mkdir(home, { recursive: true });
await fs.writeFile(path.join(home, '.gitconfig'), `[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n`);
after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execGit('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd })).stdout.trim();
}
const owner = 'fixture';
const repoUrl = (name: string) => `https://github.com/${owner}/${name}.git`;
const local = (name: string) => path.join(clones, owner, name);
const remote = (name: string) => path.join(remotes, owner, `${name}.git`);
await fs.mkdir(path.join(remotes, owner), { recursive: true });
async function initRemote(name: string): Promise<void> {
  await git(root, 'init', '--bare', '-b', 'main', remote(name));
}
async function writer(name: string): Promise<{ directory: string; revision: string }> {
  const directory = await fs.mkdtemp(path.join(root, `${name}-writer-`));
  await git(directory, 'init', '-b', 'main');
  await fs.writeFile(path.join(directory, 'notes'), 'ordinary fixture history\n');
  await git(directory, 'add', 'notes');
  await git(directory, 'commit', '-m', 'Fixture history');
  return { directory, revision: await git(directory, 'rev-parse', 'HEAD') };
}
async function populated(name: string): Promise<string> {
  await initRemote(name);
  const fixture = await writer(name);
  await git(fixture.directory, 'push', `file://${remote(name)}`, 'main');
  return fixture.revision;
}
async function assertAbsent(target: string): Promise<void> {
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
}

// Only the timing of one ordinary local fixture's initial push is controlled.
// Every Git command, remote probe, clone and checkout still runs real Git.
const hookless = await import('../packages/core/src/git/hooklessGit.js');
let beforeClone: (() => Promise<void>) | undefined;
await mock.module('../packages/core/src/git/hooklessGit.js', { namedExports: {
  ...hookless,
  createHooklessGit: (...args: Parameters<typeof hookless.createHooklessGit>) => {
    const instance = hookless.createHooklessGit(...args);
    const original = instance.clone.bind(instance);
    instance.clone = (async (...cloneArgs: Parameters<SimpleGit['clone']>) => {
      const hook = beforeClone;
      beforeClone = undefined;
      if (hook) await hook();
      return original(...cloneArgs);
    }) as SimpleGit['clone'];
    return instance;
  },
} });
const { ensureRepoCloned, fetchLatestChanges } = await import('../packages/core/src/git/repoManager.js');
const clone = (name: string, baseBranch?: string) => ensureRepoCloned({ repoUrl: repoUrl(name), owner, repoName: name, authToken: 'unused-fixture-token', baseBranch });

test('failed first unconfigured clone leaves no destination and succeeds after remote becomes reachable', async () => {
  const name = 'unreachable';
  await assert.rejects(clone(name));
  await assertAbsent(local(name));
  const revision = await populated(name);
  assert.equal(await clone(name), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), revision);
});

test('failed explicit branch probe leaves no destination and succeeds after remote becomes reachable', async () => {
  const name = 'unreachable-branch';
  await assert.rejects(clone(name, 'main'));
  await assertAbsent(local(name));
  const revision = await populated(name);
  assert.equal(await clone(name, 'main'), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), revision);
});

test('missing explicit branch on populated remote fails with no destination and correct branch retries', async () => {
  const name = 'missing-branch';
  const revision = await populated(name);
  await assert.rejects(clone(name, 'missing'), /branch missing not found/i);
  await assertAbsent(local(name));
  assert.equal(await clone(name, 'main'), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), revision);
  // An existing ordinary file with the requested name is not a branch.
  await assert.rejects(clone(name, 'notes'), /couldn't find remote ref|invalid reference|pathspec/i);
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), revision);
});

for (const [name, requested, expected] of [
  ['default-empty', undefined, 'main'], ['explicit-empty', 'main', 'main'],
  ['nondefault-empty', 'trunk', 'trunk'], ['head-empty', 'HEAD', 'main'],
] as const) {
  test(`empty remote ${name} seeds and tracks the expected branch`, async () => {
    await initRemote(name);
    assert.equal(await clone(name, requested), local(name));
    const revision = await git(local(name), 'rev-parse', 'HEAD');
    assert.equal(await git(local(name), 'symbolic-ref', '--short', 'HEAD'), expected);
    assert.equal(await git(remote(name), 'rev-parse', `refs/heads/${expected}`), revision);
    assert.equal(await git(local(name), 'rev-parse', `refs/remotes/origin/${expected}`), revision);
    assert.equal(await git(remote(name), 'rev-list', '--all', '--count'), '1');
    assert.equal(await clone(name, expected), local(name));
    assert.equal(await git(local(name), 'rev-parse', 'HEAD'), revision);
  });
}

test('tag-only remote is not empty and is never seeded for a missing branch', async () => {
  const name = 'tag-only';
  await initRemote(name);
  const fixture = await writer(name);
  await git(fixture.directory, 'tag', 'v1');
  await git(fixture.directory, 'push', `file://${remote(name)}`, 'refs/tags/v1');
  await assert.rejects(clone(name, 'main'), /branch main not found/i);
  await assertAbsent(local(name));
  assert.equal(await git(remote(name), 'show-ref'), `${fixture.revision} refs/tags/v1`);
});

test('pre-existing empty, nonempty and dangling symlink destinations are retained unchanged', async () => {
  for (const name of ['existing-empty', 'existing-content', 'existing-link']) {
    await populated(name);
    await fs.mkdir(path.dirname(local(name)), { recursive: true });
    if (name === 'existing-link') await fs.symlink(path.join(root, 'missing-target'), local(name));
    else await fs.mkdir(local(name));
    if (name === 'existing-content') await fs.writeFile(path.join(local(name), 'notes'), 'ordinary private fixture');
    const before = await fs.lstat(local(name));
    await assert.rejects(clone(name, 'main'), /uncertain ownership/);
    const after = await fs.lstat(local(name));
    assert.equal(after.ino, before.ino);
    assert.equal(after.dev, before.dev);
    if (name === 'existing-content') assert.equal(await fs.readFile(path.join(local(name), 'notes'), 'utf8'), 'ordinary private fixture');
    if (name === 'existing-empty') assert.deepEqual(await fs.readdir(local(name)), []);
    if (name === 'existing-link') assert.ok(after.isSymbolicLink());
  }
});

test('remote gains ordinary history between empty probe and clone: no seed or wrong explicit branch', async () => {
  const name = 'raced-remote';
  await initRemote(name);
  const fixture = await writer(name);
  beforeClone = async () => { await git(fixture.directory, 'push', `file://${remote(name)}`, 'main'); };
  try { await assert.rejects(clone(name, 'missing'), /couldn't find remote ref|invalid reference|pathspec/i); }
  finally { beforeClone = undefined; }
  assert.equal(await git(remote(name), 'show-ref'), `${fixture.revision} refs/heads/main`);
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), fixture.revision);
  await assert.rejects(clone(name, 'missing'), /couldn't find remote ref|invalid reference|pathspec/i);
  assert.equal(await clone(name, 'main'), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), fixture.revision);
});


test('requested nondefault branch appearing after empty probe is fetched exactly instead of seeded', async () => {
  const name = 'raced-requested';
  await initRemote(name);
  const fixture = await writer(name);
  beforeClone = async () => { await git(fixture.directory, 'push', `file://${remote(name)}`, 'HEAD:refs/heads/trunk'); };
  try { assert.equal(await clone(name, 'trunk'), local(name)); }
  finally { beforeClone = undefined; }
  assert.equal(await git(remote(name), 'show-ref'), `${fixture.revision} refs/heads/trunk`);
  assert.equal(await git(local(name), 'symbolic-ref', '--short', 'HEAD'), 'trunk');
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), fixture.revision);
  assert.equal(await git(local(name), 'rev-parse', 'origin/trunk'), fixture.revision);
});


test('same-named tag cannot satisfy an explicit branch request', async () => {
  const name = 'same-named-tag';
  await initRemote(name);
  const fixture = await writer(name);
  await git(fixture.directory, 'tag', 'trunk');
  await git(fixture.directory, 'push', `file://${remote(name)}`, 'refs/tags/trunk');
  await assert.rejects(clone(name, 'trunk'), /branch trunk not found/i);
  await assertAbsent(local(name));
  assert.equal(await git(remote(name), 'show-ref'), `${fixture.revision} refs/tags/trunk`);
});

test('concurrent ordinary empty destination creation wins exclusive mkdir and is retained', async t => {
  const name = 'concurrent-destination';
  await populated(name);
  const mkdir = fs.mkdir.bind(fs);
  let competingIdentity: Awaited<ReturnType<typeof fs.lstat>> | undefined;
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof fs.mkdir>) => {
    if (args[0] === local(name) && !competingIdentity) {
      await mkdir(local(name));
      competingIdentity = await fs.lstat(local(name));
    }
    return mkdir(...args);
  });
  await assert.rejects(clone(name, 'main'), /uncertain ownership/);
  assert.ok(competingIdentity);
  const retained = await fs.lstat(local(name));
  assert.equal(retained.ino, competingIdentity.ino);
  assert.equal(retained.dev, competingIdentity.dev);
  assert.deepEqual(await fs.readdir(local(name)), []);
});

test('failed clone retains new content and a replacement destination instead of deleting either', async () => {
  const contentName = 'failed-with-content';
  await populated(contentName);
  beforeClone = async () => { await fs.writeFile(path.join(local(contentName), 'notes'), 'ordinary fixture content'); };
  try { await assert.rejects(clone(contentName, 'main'), /not an empty directory/i); }
  finally { beforeClone = undefined; }
  assert.equal(await fs.readFile(path.join(local(contentName), 'notes'), 'utf8'), 'ordinary fixture content');

  const replacedName = 'failed-replaced';
  await populated(replacedName);
  const moved = `${local(replacedName)}-moved`;
  let replacement: Awaited<ReturnType<typeof fs.lstat>> | undefined;
  beforeClone = async () => {
    await fs.rename(local(replacedName), moved);
    await fs.mkdir(local(replacedName));
    replacement = await fs.lstat(local(replacedName));
    throw new Error('ordinary simulated clone-command failure');
  };
  try { await assert.rejects(clone(replacedName, 'main'), /ordinary simulated clone-command failure/); }
  finally { beforeClone = undefined; }
  assert.ok(replacement);
  assert.equal((await fs.lstat(local(replacedName))).ino, replacement.ino);
  assert.deepEqual(await fs.readdir(local(replacedName)), []);
  assert.ok((await fs.lstat(moved)).isDirectory());
});

test('failed clone in a shared-writable parent is retained rather than cleaned up', { skip: process.platform !== 'linux' }, async () => {
  const name = 'shared-writable-parent';
  const parent = path.dirname(local(name));
  const mode = (await fs.lstat(parent)).mode & 0o777;
  await fs.chmod(parent, mode | 0o020);
  try {
    await assert.rejects(clone(name));
    assert.deepEqual(await fs.readdir(local(name)), []);
  } finally { await fs.chmod(parent, mode); }
});

test('matching remote head and tag still check out the real branch', async () => {
  const name = 'branch-and-tag';
  await initRemote(name);
  const fixture = await writer(name);
  await git(fixture.directory, 'tag', 'trunk');
  await git(fixture.directory, 'push', `file://${remote(name)}`, 'HEAD:refs/heads/trunk', 'refs/tags/trunk');
  assert.equal(await clone(name, 'trunk'), local(name));
  assert.equal(await git(local(name), 'symbolic-ref', 'HEAD'), 'refs/heads/trunk');
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), fixture.revision);
});


test('one-off shallow branch requests refresh exactly and do not break ordinary fetch after upstream deletion', async () => {
  const name = 'temporary-base';
  await initRemote(name);
  const fixture = await writer(name);
  const upstream = `file://${remote(name)}`;
  await git(fixture.directory, 'push', upstream, 'main');
  assert.equal(await clone(name, 'main'), local(name));
  const baseline = await git(local(name), 'config', '--get-all', 'remote.origin.fetch');
  assert.equal(baseline, '+refs/heads/main:refs/remotes/origin/main');
  await git(fixture.directory, 'checkout', '-b', 'trunk');
  await fs.appendFile(path.join(fixture.directory, 'notes'), 'temporary branch fixture\n');
  await git(fixture.directory, 'commit', '-am', 'Temporary base');
  await git(fixture.directory, 'push', upstream, 'trunk');
  assert.equal(await clone(name, 'trunk'), local(name));
  assert.equal(await git(local(name), 'symbolic-ref', 'HEAD'), 'refs/heads/trunk');
  assert.equal(await git(local(name), 'rev-parse', 'origin/trunk'), await git(fixture.directory, 'rev-parse', 'HEAD'));
  await fs.appendFile(path.join(fixture.directory, 'notes'), 'new upstream fixture\n');
  await git(fixture.directory, 'commit', '-am', 'Moved temporary base');
  await git(fixture.directory, 'push', upstream, 'trunk');
  assert.equal(await clone(name, 'trunk'), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'origin/trunk'), await git(fixture.directory, 'rev-parse', 'HEAD'));
  // The indexing-specific refresh must also refresh the ref without relying
  // on a fetch mapping added by ensureRepoCloned.
  await fs.appendFile(path.join(fixture.directory, 'notes'), 'new index fixture\n');
  await git(fixture.directory, 'commit', '-am', 'Moved index base');
  await git(fixture.directory, 'push', upstream, 'trunk');
  assert.equal((await fetchLatestChanges({ owner, repoName: name, authToken: 'unused-fixture-token', branch: 'trunk' })).success, true);
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), await git(fixture.directory, 'rev-parse', 'HEAD'));

  await git(fixture.directory, 'push', upstream, '--delete', 'trunk');
  assert.equal(await clone(name), local(name));
  assert.equal(await git(local(name), 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(await git(local(name), 'config', '--get-all', 'remote.origin.fetch'), baseline);
  await assert.rejects(git(local(name), 'config', '--get', 'branch.trunk.remote'));
  await assert.rejects(clone(name, 'trunk'), /couldn't find remote ref/i);
  assert.equal(await clone(name, 'main'), local(name));
  assert.equal(await git(local(name), 'rev-parse', 'HEAD'), fixture.revision);
});

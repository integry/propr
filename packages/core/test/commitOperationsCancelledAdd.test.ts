import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { simpleGit } from 'simple-git';
import { commitChanges, InvalidCheckpointScopeError } from '../src/git/commitOperations.js';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function createRepository() {
  const repository = await mkdtemp(path.join(tmpdir(), 'propr-checkpoint-cancelled-add-'));
  temporaryDirectories.push(repository);
  const git = simpleGit(repository);
  await git.init();
  await git.addConfig('user.name', 'ProPR Test');
  await git.addConfig('user.email', 'test@propr.dev');
  for (const file of ['README.md', 'notes.md', 'obsolete.ts']) {
    await writeFile(path.join(repository, file), 'initial\n');
  }
  await git.add('.');
  await git.commit('initial');
  return { repository, git };
}

async function cancelStagedAddition(repository: string, git: ReturnType<typeof simpleGit>, file = 'tmp.ts') {
  await writeFile(path.join(repository, file), 'temporary\n');
  await git.raw(['add', '--', `:(literal)${file}`]);
  await rm(path.join(repository, file));
  const status = (await git.status()).files.find(entry => entry.path === file);
  assert.deepEqual([status?.index, status?.working_dir], ['A', 'D']);
}

test('exclude checkpoint omits a cancelled staged addition but still commits live changes and tracked deletion', async () => {
  const { repository, git } = await createRepository();
  await writeFile(path.join(repository, 'notes.md'), 'unfinished\n');
  await writeFile(path.join(repository, 'feature.ts'), 'staged\n');
  await git.add('.');
  await writeFile(path.join(repository, 'feature.ts'), 'current\n');
  await rm(path.join(repository, 'obsolete.ts'));
  await cancelStagedAddition(repository, git);
  await cancelStagedAddition(repository, git, 'temp[1].ts');

  const result = await commitChanges(repository, 'checkpoint feature', null, { exclude: ['notes.md'] });
  assert.deepEqual(result?.filesChanged?.sort(), ['feature.ts', 'obsolete.ts']);
  assert.equal(await git.raw(['show', 'HEAD:feature.ts']), 'current\n');
  assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'initial\n');
  assert.equal(await readFile(path.join(repository, 'notes.md'), 'utf8'), 'unfinished\n');
  assert.deepEqual((await git.raw(['ls-tree', '-r', '--name-only', 'HEAD'])).trim().split('\n').sort(), ['README.md', 'feature.ts', 'notes.md']);
  assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
});

for (const scope of [{ exclude: ['notes.md'] }, { include: ['tmp.ts'] }]) {
  test(`a cancelled addition by itself is a no-op with ${Object.keys(scope)[0]}`, async () => {
    const { repository, git } = await createRepository();
    const head = await git.revparse(['HEAD']);
    await cancelStagedAddition(repository, git);
    assert.equal(await commitChanges(repository, 'nothing to commit', null, scope), null);
    assert.equal(await git.revparse(['HEAD']), head);
    assert.equal(await git.raw(['status', '--porcelain']), '');
  });
}

test('explicit include containing an AD path and a changed file stages only the live file', async () => {
  const { repository, git } = await createRepository();
  await cancelStagedAddition(repository, git);
  await writeFile(path.join(repository, 'README.md'), 'checkpoint\n');
  await writeFile(path.join(repository, 'notes.md'), 'unfinished\n');
  await git.add('notes.md');
  const result = await commitChanges(repository, 'checkpoint readme', null, { include: ['tmp.ts', 'README.md'] });
  assert.deepEqual(result?.filesChanged, ['README.md']);
  assert.equal(await git.raw(['show', 'HEAD:README.md']), 'checkpoint\n');
  assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
});

test('a genuinely unknown include remains invalid and does not change the existing index', async () => {
  const { repository, git } = await createRepository();
  await cancelStagedAddition(repository, git);
  const before = await git.raw(['status', '--porcelain', '-z']);
  const head = await git.revparse(['HEAD']);
  await assert.rejects(commitChanges(repository, 'invalid scope', null, { include: ['absent.ts', 'tmp.ts'] }), InvalidCheckpointScopeError);
  assert.equal(await git.raw(['status', '--porcelain', '-z']), before);
  assert.equal(await git.revparse(['HEAD']), head);
});

test('a real Git add error is not swallowed merely because another selected path is AD', async () => {
  const { repository, git } = await createRepository();
  await writeFile(path.join(repository, '.gitignore'), 'ignored.ts\n');
  await git.add('.gitignore');
  await git.commit('ignore fixture');
  await writeFile(path.join(repository, 'ignored.ts'), 'stage with force only\n');
  await git.raw(['add', '-f', '--', 'ignored.ts']);
  await cancelStagedAddition(repository, git);
  const head = await git.revparse(['HEAD']);
  await assert.rejects(commitChanges(repository, 'not a valid add', null, { exclude: ['notes.md'] }), /ignored/);
  assert.equal(await git.revparse(['HEAD']), head);
  assert.equal(await readFile(path.join(repository, 'ignored.ts'), 'utf8'), 'stage with force only\n');
});

test('excluding notes with a staged rename and a cancelled staged addition preserves the rename', async () => {
  const { repository, git } = await createRepository();
  await git.raw(['mv', '--', 'obsolete.ts', 'renamed.ts']);
  await writeFile(path.join(repository, 'notes.md'), 'unfinished\n');
  await git.add('notes.md');
  await cancelStagedAddition(repository, git);
  const result = await commitChanges(repository, 'checkpoint rename', null, { exclude: ['notes.md'] });
  assert.deepEqual(result?.filesChanged, ['renamed.ts']);
  assert.deepEqual((await git.raw(['ls-tree', '-r', '--name-only', 'HEAD'])).trim().split('\n').sort(), ['README.md', 'notes.md', 'renamed.ts']);
  assert.equal(await git.raw(['show', 'HEAD:renamed.ts']), 'initial\n');
  assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'initial\n');
  assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
});

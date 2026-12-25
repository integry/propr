import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { simpleGit } from 'simple-git';
import { commitChanges } from '../src/git/commitOperations.js';

const temporaryDirectories: string[] = [];

async function createRepository(): Promise<{ repository: string; git: ReturnType<typeof simpleGit> }> {
  const repository = await mkdtemp(path.join(tmpdir(), 'propr-commit-operations-'));
  temporaryDirectories.push(repository);
  const git = simpleGit(repository);
  await git.init();
  await git.addConfig('user.name', 'ProPR Test');
  await git.addConfig('user.email', 'test@propr.dev');
  await writeFile(path.join(repository, 'README.md'), 'initial\n');
  await git.add('README.md');
  await git.commit('initial');
  return { repository, git };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    rm(directory, { recursive: true, force: true })
  ));
});

test('excludes visual preview runtime artifacts from commits and reported work output', async () => {
  const { repository, git } = await createRepository();
  await mkdir(path.join(repository, 'src'), { recursive: true });
  await mkdir(path.join(repository, '.propr/previews'), { recursive: true });
  await mkdir(path.join(repository, '.propr/preview-src'), { recursive: true });
  await writeFile(path.join(repository, 'src/feature.ts'), 'export const feature = true;\n');
  await writeFile(path.join(repository, '.propr/previews/feature.png'), 'preview');
  await writeFile(path.join(repository, '.propr/preview-src/feature.html'), '<main>preview</main>');

  const result = await commitChanges(repository, 'feat: add feature', null);

  assert.deepEqual(result?.filesChanged, ['src/feature.ts']);
  assert.equal(
    (await git.raw(['show', '--name-only', '--pretty=format:', 'HEAD'])).trim(),
    'src/feature.ts'
  );
  assert.doesNotMatch(
    await git.raw(['ls-tree', '-r', '--name-only', 'HEAD']),
    /^\.propr\/preview(?:s|-src)\//m
  );
});

test('returns no commit when an execution produces only preview artifacts', async () => {
  const { repository } = await createRepository();
  await mkdir(path.join(repository, '.propr/preview-src'), { recursive: true });
  await writeFile(path.join(repository, '.propr/preview-src/feature.html'), '<main>preview</main>');

  assert.equal(await commitChanges(repository, 'feat: preview only', null), null);
});

async function renameFixture(staged = true, oldPath = 'old.ts', newPath = 'new.ts') {
  const { repository, git } = await createRepository();
  const content = 'export const original = "rename fixture";\n';
  await mkdir(path.dirname(path.join(repository, oldPath)), { recursive: true });
  await mkdir(path.dirname(path.join(repository, newPath)), { recursive: true });
  await writeFile(path.join(repository, oldPath), content);
  await writeFile(path.join(repository, 'notes.md'), 'before\n');
  await git.add(['--', oldPath, 'notes.md']);
  await git.commit('fixture files');
  if (staged) await git.raw(['mv', '--', oldPath, newPath]);
  else await rename(path.join(repository, oldPath), path.join(repository, newPath));
  await writeFile(path.join(repository, 'notes.md'), 'unfinished\n');
  await git.add('notes.md'); // Already-staged unrelated work must not leak.
  return { repository, git, content, oldPath, newPath };
}

async function headPaths(git: ReturnType<typeof simpleGit>): Promise<string[]> {
  return (await git.raw(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean).sort();
}

for (const [description, options] of [
  ['exclude unrelated notes', { exclude: ['notes.md'] }],
  ['include new path', { include: ['new.ts'] }],
  ['include old path', { include: ['old.ts'] }],
  ['include both paths', { include: ['old.ts', 'new.ts'] }],
] as const) {
  test(`scoped staged rename: ${description} commits both endpoints and leaves notes`, async () => {
    const { repository, git, content } = await renameFixture();
    const scope = 'include' in options ? { include: [...options.include] } : { exclude: [...options.exclude] };
    const result = await commitChanges(repository, 'checkpoint move', null, scope);
    assert.ok(result);
    assert.deepEqual(result.filesChanged, ['new.ts']);
    assert.deepEqual(await headPaths(git), ['README.md', 'new.ts', 'notes.md']);
    assert.equal(await git.raw(['show', 'HEAD:new.ts']), content);
    assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'before\n');
    assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
    assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  });
}

for (const excluded of ['old.ts', 'new.ts']) {
  test(`excluding rename endpoint ${excluded} leaves both paths and commits only unrelated notes`, async () => {
    const { repository, git, content } = await renameFixture();
    const result = await commitChanges(repository, 'checkpoint notes', null, { exclude: [excluded] });
    assert.deepEqual(result?.filesChanged, ['notes.md']);
    assert.deepEqual(await headPaths(git), ['README.md', 'notes.md', 'old.ts']);
    assert.equal(await git.raw(['show', 'HEAD:old.ts']), content);
    assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'unfinished\n');
    assert.deepEqual((await git.status()).files.map(file => file.path).sort(), ['new.ts', 'old.ts']);
    assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  });
}

test('opposing include and exclude ends of the same rename are rejected without changing the index', async () => {
  const { repository, git } = await renameFixture();
  const before = await git.raw(['status', '--porcelain', '-z']);
  const head = await git.revparse(['HEAD']);
  for (const [include, exclude] of [[['old.ts'], ['new.ts']], [['new.ts'], ['old.ts']]]) {
    await assert.rejects(commitChanges(repository, 'conflicting scope', null, { include, exclude }), /must not overlap a rename/);
    assert.equal(await git.raw(['status', '--porcelain', '-z']), before);
    assert.equal(await git.revparse(['HEAD']), head);
  }
});

for (const options of [{ exclude: ['notes.md'] }, { include: ['old.ts', 'new.ts'] }]) {
  test(`plain unstaged move can checkpoint both paths with ${Object.keys(options)[0]}`, async () => {
    const { repository, git } = await renameFixture(false);
    const result = await commitChanges(repository, 'checkpoint plain move', null, options);
    assert.deepEqual(result?.filesChanged, ['new.ts']);
    assert.deepEqual(await headPaths(git), ['README.md', 'new.ts', 'notes.md']);
    assert.deepEqual((await git.status()).files.map(file => file.path), ['notes.md']);
    assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'before\n');
  });
}

test('plain move with only the new path does not infer a rename or silently stage another deletion', async () => {
  const { repository, git } = await renameFixture(false);
  const result = await commitChanges(repository, 'checkpoint only addition', null, { include: ['new.ts'] });
  assert.deepEqual(result?.filesChanged, ['new.ts']);
  assert.deepEqual(await headPaths(git), ['README.md', 'new.ts', 'notes.md', 'old.ts']);
  assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]).sort(), [['notes.md', ' ', 'M'], ['old.ts', ' ', 'D']]);
});

test('a staged rename remains a logical change if the repository disables status rename detection', async () => {
  const { repository, git } = await renameFixture(true);
  await git.addConfig('status.renames', 'false');
  await commitChanges(repository, 'checkpoint move', null, { include: ['new.ts'] });
  assert.deepEqual(await headPaths(git), ['README.md', 'new.ts', 'notes.md']);
  assert.deepEqual((await git.status()).files.map(file => file.path), ['notes.md']);
});

test('rename scope retains literal pathspecs, not globs or pathspec magic', async () => {
  const { repository, git } = await renameFixture(true, 'old [file].ts', 'new [file].ts');
  await writeFile(path.join(repository, 'new f.ts'), 'unrelated\n');
  const result = await commitChanges(repository, 'checkpoint literal move', null, { include: ['new [file].ts'] });
  assert.deepEqual(result?.filesChanged, ['new [file].ts']);
  assert.deepEqual(await headPaths(git), ['README.md', 'new [file].ts', 'notes.md']);
  assert.deepEqual((await git.status()).files.map(file => file.path).sort(), ['new f.ts', 'notes.md']);
});

for (const ignored of [false, true]) {
  test(`recreated ${ignored ? 'ignored ' : ''}rename source cannot leak into a checkpoint`, async () => {
    const { repository, git } = await renameFixture();
    if (ignored) await writeFile(path.join(repository, '.git/info/exclude'), 'old.ts\n');
    await writeFile(path.join(repository, 'old.ts'), 'new independent work at the source\n');
    const before = await git.raw(['status', '--porcelain', '-z']);
    const head = await git.revparse(['HEAD']);
    await assert.rejects(commitChanges(repository, 'ambiguous move', null, { include: ['new.ts'] }), /Checkpoint rename/);
    assert.equal(await git.raw(['status', '--porcelain', '-z']), before);
    assert.equal(await git.revparse(['HEAD']), head);
    assert.equal(await readFile(path.join(repository, 'old.ts'), 'utf8'), 'new independent work at the source\n');
  });
}

test('a removed rename destination is not silently treated as a deletion checkpoint', async () => {
  const { repository, git } = await renameFixture();
  await rm(path.join(repository, 'new.ts'));
  const before = await git.raw(['status', '--porcelain', '-z']);
  await assert.rejects(commitChanges(repository, 'stale move', null, { include: ['new.ts'] }), /Checkpoint rename/);
  assert.equal(await git.raw(['status', '--porcelain', '-z']), before);
});

test('moving a tracked file into generated runtime output does not stage an orphan deletion', async () => {
  const { repository, git } = await renameFixture(true, 'old.ts', '.propr/previews/new.ts');
  const result = await commitChanges(repository, 'checkpoint notes', null, { exclude: [] });
  assert.deepEqual(result?.filesChanged, ['notes.md']);
  assert.deepEqual(await headPaths(git), ['README.md', 'notes.md', 'old.ts']);
  assert.deepEqual((await git.status()).files.map(file => file.path).sort(), ['.propr/previews/new.ts', 'old.ts']);
});

test('moving a tracked runtime artifact to an ordinary path leaves the rename uncommitted', async () => {
  const { repository, git } = await renameFixture(true, '.propr/previews/old.ts', 'new.ts');
  const result = await commitChanges(repository, 'checkpoint notes', null, { exclude: [] });
  assert.deepEqual(result?.filesChanged, ['notes.md']);
  assert.deepEqual(await headPaths(git), ['.propr/previews/old.ts', 'README.md', 'notes.md']);
  assert.deepEqual((await git.status()).files.map(file => file.path).sort(), ['.propr/previews/old.ts', 'new.ts']);
});

for (const staged of [false, true]) {
  test(`unscoped checkpoint still commits an ${staged ? 'indexed' : 'unstaged'} move and ordinary edits`, async () => {
    const { repository, git } = await renameFixture(staged);
    const result = await commitChanges(repository, 'all work', null);
    assert.deepEqual(result?.filesChanged?.sort(), ['new.ts', 'notes.md']);
    assert.deepEqual(await headPaths(git), ['README.md', 'new.ts', 'notes.md']);
    assert.equal((await git.status()).isClean(), true);
  });
}

for (const ignoredParent of [false, true]) {
  const kind = ignoredParent ? 'ignored parent directory' : 'ignored file';
  const newPath = ignoredParent ? 'archive/new.ts' : 'new.ts';
  const ignoredPattern = ignoredParent ? 'archive/' : 'new.ts';
  const privatePath = ignoredParent ? 'archive/private.tmp' : 'private.tmp';

  test(`scoped indexed rename into an ${kind} stays tracked, including worktree edits`, async () => {
    const { repository, git, content } = await renameFixture(true, 'old.ts', newPath);
    await writeFile(path.join(repository, '.git/info/exclude'), `${ignoredPattern}\nprivate.tmp\n`);
    await writeFile(path.join(repository, privatePath), 'unrelated ignored fixture\n');
    const edited = `${content}export const extra = true;\n`;
    await writeFile(path.join(repository, newPath), edited);
    assert.equal((await git.raw(['check-ignore', '--no-index', newPath])).trim(), newPath);
    const result = await commitChanges(repository, 'checkpoint ignored move', null, { include: [newPath] });
    assert.ok(result);
    assert.deepEqual(await headPaths(git), ['README.md', newPath, 'notes.md'].sort());
    assert.equal(await git.raw(['show', `HEAD:${newPath}`]), edited);
    assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'before\n');
    assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
    assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
    assert.equal(await readFile(path.join(repository, privatePath), 'utf8'), 'unrelated ignored fixture\n');
  });

  test(`a rejected unrelated add preserves the complete rename into an ${kind}`, async () => {
    const { repository, git, content } = await renameFixture(true, 'old.ts', newPath);
    await writeFile(path.join(repository, '.git/info/exclude'), `${ignoredPattern}\nseparate.tmp\n`);
    await writeFile(path.join(repository, 'separate.tmp'), 'ordinary ignored fixture\n');
    await git.raw(['add', '--force', '--', 'separate.tmp']);
    const edited = `${content}// edit\n`;
    await writeFile(path.join(repository, newPath), edited);
    const head = await git.revparse(['HEAD']);
    await assert.rejects(commitChanges(repository, 'checkpoint mixed selection', null, { include: [newPath, 'separate.tmp'] }), /ignored/);
    assert.equal(await git.revparse(['HEAD']), head);
    const status = await git.status(['--renames']);
    assert.deepEqual(status.renamed, [{ from: 'old.ts', to: newPath }]);
    assert.deepEqual(status.files.filter(file => file.index !== ' ' && file.index !== '?').map(file => file.path), [newPath]);
    assert.equal(await git.raw(['show', `:${newPath}`]), content, 'failed ordinary add leaves the previously indexed rename unchanged');
    assert.equal(await readFile(path.join(repository, newPath), 'utf8'), edited);
    assert.deepEqual(await headPaths(git), ['README.md', 'notes.md', 'old.ts']);
    assert.equal(await readFile(path.join(repository, 'separate.tmp'), 'utf8'), 'ordinary ignored fixture\n');
  });
}


test('an ordinary add failure preserves the original indexed rename even when the working destination changes completely', async () => {
  const { repository, git, content } = await renameFixture();
  await writeFile(path.join(repository, '.git/info/exclude'), 'separate.tmp\n');
  await writeFile(path.join(repository, 'separate.tmp'), 'ordinary ignored fixture\n');
  await git.raw(['add', '--force', '--', 'separate.tmp']);
  await writeFile(path.join(repository, 'new.ts'), 'completely different worktree version\n');
  const head = await git.revparse(['HEAD']);
  await assert.rejects(commitChanges(repository, 'checkpoint mixed selection', null, { include: ['new.ts', 'separate.tmp'] }), /ignored/);
  assert.equal(await git.revparse(['HEAD']), head);
  assert.deepEqual((await git.status(['--renames'])).renamed, [{ from: 'old.ts', to: 'new.ts' }]);
  assert.equal(await git.raw(['show', ':new.ts']), content);
  assert.equal(await readFile(path.join(repository, 'new.ts'), 'utf8'), 'completely different worktree version\n');
  assert.equal(await git.raw(['diff', '--cached', '--name-status']), 'R100\told.ts\tnew.ts\n');
});

for (const ignoredParent of [false, true]) {
  const kind = ignoredParent ? 'ignored parent' : 'ordinary destination';
  const newPath = ignoredParent ? 'archive/new.ts' : 'new.ts';

  test(`intent-to-add worktree rename with ${kind} checkpoints both exact tracked endpoints`, async () => {
    const { repository, git, content } = await renameFixture(false, 'old.ts', newPath);
    await git.raw(['add', '-N', '--', newPath]);
    if (ignoredParent) await writeFile(path.join(repository, '.git/info/exclude'), 'archive/\n');
    const edited = `${content}// edit\n`;
    await writeFile(path.join(repository, newPath), edited);
    const before = (await git.status(['--renames'])).files.find(file => file.path === newPath);
    assert.deepEqual([before?.index, before?.working_dir, before?.from], [' ', 'R', 'old.ts']);
    const scope = ignoredParent ? { include: [newPath] } : { include: ['old.ts'] };
    assert.ok(await commitChanges(repository, 'checkpoint intent-to-add move', null, scope));
    assert.deepEqual(await headPaths(git), ['README.md', newPath, 'notes.md'].sort());
    assert.equal(await git.raw(['show', `HEAD:${newPath}`]), edited);
    assert.equal(await git.raw(['show', 'HEAD:notes.md']), 'before\n');
    assert.deepEqual((await git.status()).files.map(file => [file.path, file.index, file.working_dir]), [['notes.md', ' ', 'M']]);
    assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  });

  test(`failed ordinary add preserves original intent-to-add tracked entries with ${kind}`, async () => {
    const { repository, git, content } = await renameFixture(false, 'old.ts', newPath);
    await git.raw(['add', '-N', '--', newPath]);
    await writeFile(path.join(repository, '.git/info/exclude'), `${ignoredParent ? 'archive/\n' : ''}separate.tmp\n`);
    await writeFile(path.join(repository, 'separate.tmp'), 'ignored independent fixture\n');
    // Deliberately staged unrelated addition, solely in the test fixture.
    await git.raw(['add', '--force', '--', 'separate.tmp']);
    const edited = `${content}// edit\n`;
    await writeFile(path.join(repository, newPath), edited);
    const args = ['ls-files', '--stage', '-z', '--', 'old.ts', newPath];
    const head = await git.revparse(['HEAD']);
    const originalIndex = await git.raw(args);
    const assertWorktreeRename = async () => {
      const file = (await git.status(['--renames'])).files.find(item => item.path === newPath);
      assert.deepEqual([file?.index, file?.working_dir, file?.from], [' ', 'R', 'old.ts']);
    };
    await assertWorktreeRename();
    await assert.rejects(commitChanges(repository, 'checkpoint mixed selection', null, { include: [newPath, 'separate.tmp'] }), /ignored/);
    assert.equal(await git.revparse(['HEAD']), head);
    assert.equal(await git.raw(args), originalIndex);
    await assertWorktreeRename();
    assert.equal(await readFile(path.join(repository, newPath), 'utf8'), edited);
    assert.equal(await readFile(path.join(repository, 'notes.md'), 'utf8'), 'unfinished\n');
    assert.equal(await git.raw(['diff', '--cached', '--name-only']), '');
  });
}

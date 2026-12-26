import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import knex from 'knex';
import type { BatchFile } from '../packages/core/src/services/relevance/summaryMinerBatchHelpers.js';

// Real Git trees and in-memory summary tables, with a synthetic model boundary.
// Every object is a disposable local fixture; no provider or remote service.
const priorBatchLimit = process.env.SUMMARIZATION_MAX_BATCH_FILES;
process.env.SUMMARIZATION_MAX_BATCH_FILES = '1';
after(() => { if (priorBatchLimit === undefined) delete process.env.SUMMARIZATION_MAX_BATCH_FILES; else process.env.SUMMARIZATION_MAX_BATCH_FILES = priorBatchLimit; });
const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'propr-index-revision-'));
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(async () => { await db.destroy(); await fs.rm(root, { recursive: true, force: true }); });
const execGit = promisify(execFile);
const gitEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_ALLOW_PROTOCOL: 'file' };
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execGit('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv })).stdout.trim();
}
const remote = path.join(root, 'remote.git');
const writer = path.join(root, 'writer');
const shared = path.join(root, 'shared');
const repo = 'fixture/repo';
const peculiar = 'src/tab\tline\n café.ts';
await git(root, 'init', '--bare', '-b', 'main', remote);
await git(root, 'init', '-b', 'main', writer);
for (const directory of ['src', 'public', 'node_modules']) await fs.mkdir(path.join(writer, directory));
await fs.writeFile(path.join(writer, 'src/common.ts'), 'main content\n');
await fs.writeFile(path.join(writer, 'src/only-main.ts'), 'main-only file\n');
await fs.writeFile(path.join(writer, peculiar), 'literal path content\n');
await fs.writeFile(path.join(writer, 'src/binary.dat'), Buffer.from([0, 1, 2]));
await fs.writeFile(path.join(writer, 'src/large.txt'), Buffer.alloc(100 * 1024 + 1, 'a'));
await fs.writeFile(path.join(writer, 'node_modules/ignored.js'), 'excluded dependency');
await fs.writeFile(path.join(writer, 'public/favicon.png'), Buffer.from([0, 1, 2]));
await fs.symlink('common.ts', path.join(writer, 'src/symlink.ts'));
await git(writer, 'add', '.');
await git(writer, 'commit', '-m', 'Initial main fixture');
const mainHash = await git(writer, 'rev-parse', 'HEAD');
const mainBlob = await git(writer, 'rev-parse', 'HEAD:src/common.ts');
await git(writer, 'push', `file://${remote}`, 'main');
await git(writer, 'checkout', '-b', 'release');
await fs.writeFile(path.join(writer, 'src/common.ts'), 'release content\n');
await fs.unlink(path.join(writer, 'src/only-main.ts'));
await fs.unlink(path.join(writer, 'public/favicon.png'));
await fs.writeFile(path.join(writer, 'src/only-release.ts'), 'release-only file\n');
await fs.writeFile(path.join(writer, 'logo.svg'), '<svg/>');
await git(writer, 'add', '-A');
await git(writer, 'commit', '-m', 'Initial release fixture');
const releaseHash = await git(writer, 'rev-parse', 'HEAD');
const releaseBlob = await git(writer, 'rev-parse', 'HEAD:src/common.ts');
await git(writer, 'push', `file://${remote}`, 'release');
await git(root, 'clone', `file://${remote}`, shared);
await git(shared, 'checkout', 'release');
// A staged ordinary worktree mutation must not affect either remote commit.
await fs.writeFile(path.join(shared, 'src/common.ts'), 'uncommitted staged content\n');
await git(shared, 'add', 'src/common.ts');

await db.schema.createTable('file_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('commit_hash'); table.text('model_used'); table.timestamp('last_updated_at');
  table.primary(['path', 'branch']);
});
await db.schema.createTable('directory_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('hash'); table.timestamp('last_updated_at');
  table.primary(['path', 'branch']);
});
await db.schema.createTable('repositories', table => {
  table.text('full_name'); table.text('branch'); table.text('indexing_status'); table.timestamps();
  table.text('last_indexed_hash'); table.text('last_indexed_commit_message'); table.text('last_indexed_at'); table.text('icon_path');
  table.primary(['full_name', 'branch']);
});
const fakeAgent = { config: { alias: 'fixture', defaultModel: 'fixture-model' } };
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('../packages/core/src/config/configManager.js', { namedExports: {
  loadSummarizationSettings: async () => ({ enabled: true, agent_alias: 'fixture' }), getSummarizationCooldown: async () => null,
} });
await mock.module('../packages/core/src/config/modelLimits.js', { namedExports: { getModelHardLimit: () => 200_000 } });
await mock.module('../packages/core/src/agents/AgentRegistry.js', { namedExports: { AgentRegistry: class {
  static getInstance() { return { ensureInitialized: async () => undefined, getAgentByAlias: () => fakeAgent }; }
} } });
await mock.module('../packages/core/src/agents/SyntheticAgent.js', { namedExports: { SyntheticAgent: class {} } });
await mock.module('../packages/core/src/agents/impl/antigravityModelIds.js', { namedExports: { antigravitySupportedModel: () => false } });
await mock.module('../packages/core/src/services/relevance/indexingCancellation.js', { namedExports: {
  clearIndexingCancellation: async () => undefined, clearIndexingProgress: async () => undefined,
  initIndexingProgress: async () => undefined, ensureIndexingProgress: async () => undefined,
  publishIndexingStatus: async () => undefined, isIndexingCancelled: async () => false,
  updateIndexingProgress: async () => null, publishProgress: async () => undefined,
  startDirectoryPhase: async () => undefined, updateDirectoryProgress: async () => null,
  IndexingCancelledError: class extends Error {},
} });
await mock.module('../packages/core/src/services/relevance/summaryMinerMetrics.js', { namedExports: {
  getSummarizationMetricsSummary: async () => ({}), getSummarizationCallHistory: async () => [], logSummarizationCall: async () => undefined,
} });
await mock.module('../packages/core/src/utils/llmLogger.js', { namedExports: {
  persistLlmLog: async () => undefined, createLlmLogFromAnalysis: () => ({}),
} });
const { saveBatchSummaries } = await import('../packages/core/src/services/relevance/summaryMinerBatchPersistence.js');
let onBatch: (() => Promise<void>) | undefined;
await mock.module('../packages/core/src/services/relevance/summaryMinerBatch.js', { namedExports: {
  DEFAULT_INSTRUCTIONS: '',
  processSingleBatch: async ({ fullName, branch, batch, modelUsed }: { fullName: string; branch: string; batch: BatchFile[]; modelUsed: string }) => {
    const hook = onBatch;
    onBatch = undefined;
    if (hook) await hook();
    // Fake model returns the ordinary fixture bytes as valid text summaries;
    // use production persistence so hash/path/branch assertions exercise it.
    await saveBatchSummaries({ fullName, branch, batch, modelUsed, summaries: batch.map(file => ({ path: file.path, summary: file.content })) });
    return { success: true, fallbackUsed: false, stopProcessing: false };
  },
} });
await mock.module('../packages/core/src/services/relevance/summaryMinerDirectoryBatch.js', { namedExports: {
  processDirectoryBatch: async ({ directories }: { directories: Array<{ dirPath: string }> }) => Object.assign(directories.map(dir => ({ dirPath: dir.dirPath, summary: 'Ordinary directory summary' })), { fallbackUsed: false, stopProcessing: false }),
} });
const { indexRepo } = await import('../packages/core/src/services/relevance/summaryMiner.js');
const { resolveIndexingRevision, scanRevisionTree, filterRevisionFiles, readRevisionBlobs } = await import('../packages/core/src/services/relevance/summaryRevisionTree.js');
const status = (branch: string) => db('repositories').where({ full_name: repo, branch }).first();
const files = async (branch: string) => Object.fromEntries((await db('file_summaries').where({ branch }).select('path', 'summary', 'commit_hash')).map(row => [row.path.slice(repo.length + 1), { summary: row.summary, hash: row.commit_hash }]));

test('index HEAD and release from their own remote commits despite a different staged checkout', async () => {
  assert.equal(await git(shared, 'symbolic-ref', '--short', 'HEAD'), 'release');
  await indexRepo(shared, { fullName: repo, branch: 'HEAD' });
  await indexRepo(shared, { fullName: repo, branch: 'release' });
  const main = await files('HEAD');
  const release = await files('release');
  assert.deepEqual(main['src/common.ts'], { summary: 'main content\n', hash: mainBlob });
  assert.deepEqual(release['src/common.ts'], { summary: 'release content\n', hash: releaseBlob });
  assert.deepEqual(Object.keys(main).sort(), ['src/common.ts', 'src/only-main.ts', peculiar].sort());
  assert.deepEqual(Object.keys(release).sort(), ['logo.svg', 'src/common.ts', 'src/only-release.ts', peculiar].sort());
  assert.equal(main[peculiar].summary, 'literal path content\n');
  assert.equal((await status('HEAD')).last_indexed_hash, mainHash);
  assert.equal((await status('HEAD')).last_indexed_commit_message, 'Initial main fixture');
  assert.equal((await status('HEAD')).icon_path, 'public/favicon.png');
  assert.equal((await status('HEAD')).indexing_status, 'completed');
  assert.equal((await status('release')).last_indexed_hash, releaseHash);
  assert.equal((await status('release')).last_indexed_commit_message, 'Initial release fixture');
  assert.equal((await status('release')).icon_path, 'logo.svg');
  assert.equal((await status('release')).indexing_status, 'completed');
  assert.equal(await fs.readFile(path.join(shared, 'src/common.ts'), 'utf8'), 'uncommitted staged content\n');
});

test('a remote-tracking ref moving during indexing cannot alter pinned bytes, hash or commit subject', async () => {
  await git(writer, 'checkout', 'main');
  await fs.writeFile(path.join(writer, 'src/common.ts'), 'new main content\n');
  await git(writer, 'commit', '-am', 'Advanced main fixture');
  const advanced = await git(writer, 'rev-parse', 'HEAD');
  onBatch = async () => {
    await git(writer, 'push', `file://${remote}`, 'main');
    await git(shared, 'fetch', 'origin');
  };
  try { await indexRepo(shared, { fullName: repo, branch: 'main', fullReindex: true }); }
  finally { onBatch = undefined; }
  assert.equal((await resolveIndexingRevision(shared, 'main')).hash, advanced);
  assert.equal((await status('main')).last_indexed_hash, mainHash);
  assert.equal((await status('main')).last_indexed_commit_message, 'Initial main fixture');
  assert.equal((await files('main'))['src/common.ts'].summary, 'main content\n');
  await indexRepo(shared, { fullName: repo, branch: 'main' });
  assert.equal((await status('main')).last_indexed_hash, advanced);
  assert.equal((await files('main'))['src/common.ts'].summary, 'new main content\n');
});

test('unresolved branch fails before replacing prior metadata or deleting prior synthetic summaries', async () => {
  const branch = 'missing';
  await db('repositories').insert({ full_name: repo, branch, indexing_status: 'completed', last_indexed_hash: mainHash, icon_path: 'public/favicon.png' });
  await db('file_summaries').insert({ path: `${repo}/src/common.ts`, branch, summary: 'Prior ordinary fixture summary', commit_hash: mainBlob });
  await assert.rejects(indexRepo(shared, { fullName: repo, branch }), /Tracked indexing branch missing is unavailable/);
  assert.equal((await status(branch)).indexing_status, 'failed');
  assert.equal((await status(branch)).last_indexed_hash, mainHash);
  assert.equal((await status(branch)).icon_path, 'public/favicon.png');
  assert.equal((await files(branch))['src/common.ts'].summary, 'Prior ordinary fixture summary');
});

test('one non-UTF-8 Git path cannot abort the scan or alias a valid replacement-character name', async () => {
  // mktree takes raw bytes, so this fixture does not depend on host filesystem encoding.
  const valid = ['good.ts', 'café.ts', 'legacy-\uFFFD.ts', '\uFEFFkeep.ts'];
  const invalid = Buffer.concat([Buffer.from('legacy-'), Buffer.from([0xe9]), Buffer.from('.ts')]);
  const entries = [...valid.map(name => Buffer.from(name)), invalid].map((name, i) =>
    Buffer.concat([Buffer.from(`100644 blob ${i < valid.length ? mainBlob : releaseBlob}\t`), name, Buffer.from([0])]));
  const tree = execFileSync('git', ['mktree', '-z'], { cwd: shared, env: gitEnv, input: Buffer.concat(entries), encoding: 'utf8' }).trim();
  const commit = await git(shared, 'commit-tree', tree, '-m', 'mixed path encodings');
  const files = await filterRevisionFiles(shared, await scanRevisionTree(shared, commit));
  assert.deepEqual(files.map(file => file.path).sort(), valid.sort());
  assert.ok(files.every(file => file.blobHash === mainBlob));
});

test('immutable tree filtering and exact batch byte count reject mismatched synthetic metadata', async () => {
  const tree = await scanRevisionTree(shared, mainHash);
  assert.ok(tree.some(file => file.path === peculiar));
  assert.ok(!tree.some(file => file.path === 'src/symlink.ts'));
  const eligible = await filterRevisionFiles(shared, tree);
  assert.ok(!eligible.some(file => ['src/binary.dat', 'src/large.txt', 'node_modules/ignored.js'].includes(file.path)));
  const file = eligible.find(value => value.path === 'src/common.ts')!;
  const contents: string[] = [];
  for await (const blob of readRevisionBlobs(shared, Array.from({ length: 65 }, () => file))) contents.push(blob.bytes.toString('utf8'));
  assert.deepEqual(contents, Array.from({ length: 65 }, () => 'main content\n'));
  await assert.rejects(async () => { for await (const _blob of readRevisionBlobs(shared, [{ ...file, size: file.size + 1 }])) { /* no matching frame */ } }, /pinned Git tree|unexpected indexed blob/i);
});



test('default revision lookup cannot switch to an untracked local branch after target validation', { skip: process.platform === 'win32' }, async () => {
  const raceRepo = path.join(root, 'race-repo');
  const wrapperDir = path.join(root, 'race-bin');
  await git(root, 'init', '-b', 'main', raceRepo);
  await git(raceRepo, 'commit', '--allow-empty', '-m', 'Tracked fixture');
  const tracked = await git(raceRepo, 'rev-parse', 'HEAD');
  await git(raceRepo, 'update-ref', 'refs/remotes/origin/main', tracked);
  await git(raceRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await git(raceRepo, 'commit', '--allow-empty', '-m', 'Untracked local fixture');
  assert.notEqual(await git(raceRepo, 'rev-parse', 'HEAD'), tracked);
  await fs.mkdir(wrapperDir);
  // A local Git shim changes the alias precisely while its old target is
  // validated. Every object and ref is disposable; no remote is configured.
  await fs.writeFile(path.join(wrapperDir, 'git'), [
    '#!/bin/sh',
    'PATH=${PATH#*:}; export PATH',
    'for arg in "$@"; do',
    '  if [ "$arg" = check-ref-format ]; then',
    '    git symbolic-ref refs/remotes/origin/HEAD refs/heads/main',
    '    break',
    '  fi',
    'done',
    'exec git "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = wrapperDir + path.delimiter + originalPath;
    assert.equal((await resolveIndexingRevision(raceRepo, 'HEAD')).hash, tracked);
    assert.equal(await git(raceRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/heads/main');
  } finally {
    process.env.PATH = originalPath;
  }
});

test('an empty commit subject clears the previous subject while retaining pinned content', async () => {
  await fs.writeFile(path.join(writer, 'src/common.ts'), 'empty-subject content\n');
  await git(writer, 'commit', '--allow-empty-message', '-am', '');
  const revision = await git(writer, 'rev-parse', 'HEAD');
  await git(writer, 'push', `file://${remote}`, 'main');
  await git(shared, 'fetch', 'origin');
  await indexRepo(shared, { fullName: repo, branch: 'main' });
  assert.equal((await status('main')).last_indexed_hash, revision);
  assert.equal((await status('main')).last_indexed_commit_message, null);
  assert.equal((await files('main'))['src/common.ts'].summary, 'empty-subject content\n');
});

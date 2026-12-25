import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, mock, test } from 'node:test';
import { type AddressInfo } from 'node:net';
import knex from 'knex';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import pino from 'pino';
import { escapeLikePattern } from '@propr/shared';

// Only ordinary, synthetic metadata for one repository. Capture the actual
// bound SQL to verify literal scope patterns without testing cross-repo reads.
const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
after(() => db.destroy());
const repository = 'fixture/sample_repo';
const directory = `${repository}/src_%`;
const nested = `${directory}/notes`;
const file = `${directory}/readme.md`;
const deepFile = `${nested}/details.md`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex').substring(0, 16);
const nestedHash = hash(`${deepFile}:deep`);
const directoryHash = hash([`${file}:direct`, `${nested}:${nestedHash}`].sort().join('|'));
const repositoryHash = hash(`${directory}:${directoryHash}`);
const log = pino({ level: 'silent' });

await db.schema.createTable('file_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('commit_hash');
  table.primary(['path', 'branch']);
});
await db.schema.createTable('directory_summaries', table => {
  table.text('path'); table.text('branch'); table.text('summary'); table.text('hash');
  table.primary(['path', 'branch']);
});
await db.schema.createTable('repositories', table => {
  table.text('full_name'); table.text('branch'); table.text('indexing_status');
  table.timestamps(); table.text('last_indexed_hash'); table.text('last_indexed_commit_message'); table.text('last_indexed_at'); table.text('icon_path');
  table.primary(['full_name', 'branch']);
});
for (const branch of ['main', 'release']) {
  await db('repositories').insert({ full_name: repository, branch, indexing_status: 'completed' });
  await db('file_summaries').insert([
    { path: file, branch, summary: 'Ordinary readme summary', commit_hash: 'direct' },
    { path: deepFile, branch, summary: 'Ordinary detail summary', commit_hash: 'deep' },
  ]);
  await db('directory_summaries').insert([
    { path: repository, branch, summary: 'Repository', hash: repositoryHash },
    { path: directory, branch, summary: 'Source notes', hash: directoryHash },
    { path: nested, branch, summary: 'Details', hash: nestedHash },
  ]);
}

await mock.module('../packages/core/src/db/connection.js', { namedExports: { db } });
await mock.module('@propr/core', { namedExports: { db } });
await mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: { getAuthenticatedOctokit: async () => { throw new Error('No external GitHub access in this fixture'); } } });
await mock.module('../packages/core/src/config/modelLimits.js', { namedExports: {
  MODEL_LIMITS: { default: 100_000 }, TIKTOKEN_TO_CLAUDE_RATIO: 1, getModelHardLimit: () => 100_000,
} });
await mock.module('../packages/core/src/agents/SyntheticAgent.js', { namedExports: { SyntheticAgent: class {} } });
await mock.module('../packages/core/src/agents/AgentRegistry.js', { namedExports: { AgentRegistry: class {} } });
await mock.module('../packages/core/src/agents/impl/antigravityModelIds.js', { namedExports: { antigravitySupportedModel: () => false } });
await mock.module('../packages/core/src/services/relevance/indexingCancellation.js', { namedExports: {
  startDirectoryPhase: async () => undefined, updateDirectoryProgress: async () => null,
  publishProgress: async () => undefined, isIndexingCancelled: async () => false,
} });
await mock.module('../packages/core/src/services/relevance/summaryMinerDirectoryBatch.js', { namedExports: {
  processDirectoryBatch: async () => { throw new Error('Already-current fixture must not call a model'); },
} });

const { identifyStaleFiles } = await import('../packages/core/src/services/relevance/summaryMinerStaleness.js');
const { getRepositorySummaries, clearRepositorySummaries } = await import('../packages/core/src/services/relevance/summaryMinerQueries.js');
const { buildSummaryContext } = await import('../packages/core/src/services/relevance/contextBuilder.js');
const { aggregateDirectories } = await import('../packages/core/src/services/relevance/summaryMinerDirectories.js');
const { migrateRepositoryReferences } = await import('../packages/core/src/services/repositoryMigrationService.js');
const { createSummaryBrowserRoutes, SUMMARY_TREE_ROUTE_PATH } = await import('../packages/api/routes/summaryBrowserRoutes.js');

const queries: Array<{ sql: string; bindings: unknown[] }> = [];
db.on('query', query => { if (/\blike\b/i.test(query.sql)) queries.push(query); });
function expectPatterns(patterns: string[]) {
  const actual = queries.splice(0);
  assert.ok(actual.length > 0);
  const bindings = actual.flatMap(query => {
    assert.match(query.sql, /\bLIKE\s+\?\s+ESCAPE\s+\?/i);
    assert.ok(query.bindings.includes('\\'));
    return query.bindings.filter(value => typeof value === 'string' && value.endsWith('%'));
  });
  assert.deepEqual(new Set(bindings), new Set(patterns));
}
const repoPattern = 'fixture/sample\\_repo/%';
const directoryPattern = 'fixture/sample\\_repo/src\\_\\%/%';

test('SQL LIKE literal escaping preserves ordinary text and escapes all pattern metacharacters', () => {
  assert.equal(escapeLikePattern('fixture/plain'), 'fixture/plain');
  assert.equal(escapeLikePattern('a_b%\\c'), 'a\\_b\\%\\\\c');
});

test('staleness, summary listing and planner context bind escaped repository prefixes', async () => {
  assert.deepEqual(await identifyStaleFiles(repository, [
    { path: 'src_%/readme.md', blobHash: 'direct' }, { path: 'src_%/notes/details.md', blobHash: 'deep' },
  ], log, { branch: 'main' }), { filesToProcess: [], filesToDelete: [] });
  expectPatterns([repoPattern]);
  assert.deepEqual((await getRepositorySummaries(repository, 'main')).map(row => row.path), [deepFile, file]);
  expectPatterns([repoPattern]);
  const context = await buildSummaryContext({ repoName: repository, tokenBudget: 10_000 });
  assert.ok(context.context.includes('Ordinary detail summary'));
  assert.ok(context.context.includes('src_%/notes/details.md'));
  expectPatterns([repoPattern]);
});

test('current directory aggregation uses escaped recursive and immediate-child patterns without model calls', async () => {
  const result = await aggregateDirectories({ fullName: repository, branch: 'main', log, agent: { config: { defaultModel: 'fixture', alias: 'fixture' } } as never });
  assert.equal(result.totalBatches, 0);
  assert.equal(result.dirsProcessed, 3);
  expectPatterns([repoPattern, `${repoPattern}/%`, directoryPattern, `${directoryPattern}/%`, `${directoryPattern.slice(0, -1)}notes/%`, `${directoryPattern.slice(0, -1)}notes/%/%`]);
});

test('summary browser actual HTTP tree and status routes preserve immediate children and counts', async t => {
  const routes = createSummaryBrowserRoutes();
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 600 }));
  app.get(SUMMARY_TREE_ROUTE_PATH, routes.getDirectoryTree);
  app.get('/api/summaries/:owner/:repo/status', routes.getIndexingStatus);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/summaries/${repository}`;
  const tree = await fetch(`${base}/tree/${encodeURIComponent('src_%')}?branch=main`);
  assert.equal(tree.status, 200);
  const result = await tree.json();
  assert.deepEqual(result.entries.map((entry: { name: string }) => entry.name), ['notes', 'readme.md']);
  expectPatterns([directoryPattern, `${directoryPattern}/%`]);
  const status = await fetch(`${base}/status?branch=main`);
  assert.equal(status.status, 200);
  const counts = await status.json();
  assert.equal(counts.fileCount, 2);
  assert.equal(counts.directoryCount, 2);
  expectPatterns([repoPattern]);
});

test('clearing the fixture branch uses the escaped prefix and preserves branch selection', async () => {
  await clearRepositorySummaries(repository, 'release');
  expectPatterns([repoPattern]);
  assert.equal(await db('file_summaries').where({ branch: 'release' }).first(), undefined);
  assert.equal(await db('directory_summaries').where({ branch: 'release' }).first(), undefined);
  assert.equal((await db('file_summaries').where({ branch: 'main' })).length, 2);
  assert.equal((await db('directory_summaries').where({ branch: 'main' })).length, 3);
});


test('repository rename migration binds the escaped summary prefix across existing branches', async () => {
  // Reuse only the ordinary fixture's metadata; no GitHub request or actual repository.
  for (const tableName of ['task_drafts', 'plan_issues', 'tasks', 'llm_logs', 'repo_chat_messages', 'repo_todo_categories', 'repo_todos']) {
    await db.schema.createTable(tableName, table => { table.text('repository'); });
  }
  await db('repositories').where({ full_name: repository, branch: 'release' }).delete();
  await db('file_summaries').insert({ path: file, branch: 'release', summary: 'Ordinary readme summary', commit_hash: 'direct' });
  const renamed = 'fixture/renamed_repo';
  const result = await migrateRepositoryReferences(repository, renamed);
  assert.equal(result.success, true);
  assert.ok(result.tablesUpdated.includes('file_summaries'));
  assert.ok(result.tablesUpdated.includes('directory_summaries'));
  expectPatterns([repoPattern]);
  assert.deepEqual((await db('file_summaries').select('path', 'branch').orderBy(['branch', 'path'])), [
    { path: `${renamed}/src_%/notes/details.md`, branch: 'main' },
    { path: `${renamed}/src_%/readme.md`, branch: 'main' },
    { path: `${renamed}/src_%/readme.md`, branch: 'release' },
  ]);
  assert.ok(await db('directory_summaries').where({ path: `${renamed}/src_%`, branch: 'main' }).first());
});

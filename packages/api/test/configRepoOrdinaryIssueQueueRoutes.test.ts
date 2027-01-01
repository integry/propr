import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { resolveGitHubAttachmentCapacity } from '@propr/shared';
import type { RepoToMonitor } from '@propr/core';
process.env.PROPR_DEMO_MODE = 'true';
const [{ createConfigRoutes }, { db }] = await Promise.all([import('../routes/configRoutes.js'), import('@propr/core')]);
after(async () => { await db.destroy(); });
function createResponse() {
  return { statusCode: 200, setHeader() {}, body: undefined as Record<string, unknown> | undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: Record<string, unknown>) { this.body = payload; return this; } };
}

test('ordinary issue queue activation rejects legacy mode without persisting or publishing', async () => {
  const save = mock.fn(async () => true);
  const publish = mock.fn(async () => 1);
  const repo = { id: 'one', name: 'fixture/repo', enabled: true };
  const policy = { priorityLabels: ['p1', 'p2'], respectBlockedBy: true };
  const routes = createConfigRoutes({
    redisClient: { set: async () => 'OK', eval: async () => 1, publish } as never,
    configStore: {
      loadMonitoredReposRaw: async () => [repo], saveMonitoredRepos: save, clearRemovedRepositoryIndexData: async () => {},
      readIssueDispatchMode: async () => 'legacy'
    },
    database: { transaction: async (callback: (transaction: never) => Promise<unknown>) => callback({} as never) } as never
  });
  const response = createResponse();
  await routes.postRepos({ body: { repos_to_monitor: [{ ...repo, ordinaryIssueQueue: policy }] } } as never, response as never);
  assert.equal(response.statusCode, 409);
  assert.match(String(response.body?.error), /durable issue dispatch/);
  assert.equal(save.mock.calls.length, 0);
  assert.equal(publish.mock.calls.length, 0);
});

test('durable ordinary issue queue settings persist in ordered, repository-wide form and older clients retain them', async () => {
  const policy = { priorityLabels: ['p2', 'p1'], respectBlockedBy: true };
  let stored: RepoToMonitor[] = ['main', 'release'].map(baseBranch => ({ id: baseBranch, name: 'fixture/repo', enabled: true, baseBranch }));
  const save = mock.fn(async (repos: RepoToMonitor[]) => { stored = repos; return true; });
  const routes = createConfigRoutes({
    redisClient: { set: async () => 'OK', eval: async () => 1, publish: async () => 1, lPush: async () => 1, lTrim: async () => 'OK' } as never,
    configStore: {
      loadMonitoredReposRaw: async () => stored, saveMonitoredRepos: save, clearRemovedRepositoryIndexData: async () => {},
      loadGitHubAttachmentCapacity: async () => resolveGitHubAttachmentCapacity(), readIssueDispatchMode: async () => 'durable'
    },
    database: { transaction: async (callback: (transaction: never) => Promise<unknown>) => callback({} as never) } as never
  });
  const update = createResponse();
  const input = { ...policy, priorityLabels: [' p2 ', 'p1', 'P2'] };
  await routes.postRepos({ body: { repos_to_monitor: [{ ...stored[0], ordinaryIssueQueue: input }, stored[1]] } } as never, update as never);
  assert.equal(update.statusCode, 200);
  assert.deepEqual(stored.map(repo => repo.ordinaryIssueQueue), [policy, policy]);
  const oldClient = createResponse();
  await routes.postRepos({ body: { repos_to_monitor: stored.map(repo => ({ id: repo.id, name: repo.name, enabled: true, baseBranch: repo.baseBranch })) } } as never, oldClient as never);
  assert.equal(oldClient.statusCode, 200);
  assert.deepEqual(stored.map(repo => repo.ordinaryIssueQueue), [policy, policy]);
  const read = createResponse();
  await routes.getRepos({} as never, read as never);
  assert.deepEqual((read.body?.repos_to_monitor as RepoToMonitor[]).map(repo => repo.ordinaryIssueQueue), [policy, policy]);
  const invalid = createResponse();
  await routes.postRepos({ body: { repos_to_monitor: [{ ...stored[0], ordinaryIssueQueue: { priorityLabels: ['p1'], respectBlockedBy: 'yes' } }] } } as never, invalid as never);
  assert.equal(invalid.statusCode, 400);
  assert.equal(save.mock.calls.length, 2);
});

test('add-only setup cannot silently enable an ordinary queue policy on an existing legacy repository', async () => {
  const previous = [{ id: 'main', name: 'fixture/repo', enabled: true, baseBranch: 'main' }];
  const save = mock.fn(async (repos: RepoToMonitor[]) => repos.length > 0);
  const readMode = mock.fn(async () => 'legacy' as const);
  const routes = createConfigRoutes({
    redisClient: { set: async () => 'OK', eval: async () => 1, publish: async () => 1, lPush: async () => 1, lTrim: async () => 'OK' } as never,
    configStore: {
      loadMonitoredReposRaw: async () => previous, saveMonitoredRepos: save, clearRemovedRepositoryIndexData: async () => {}, readIssueDispatchMode: readMode,
    },
    database: { transaction: async (callback: (transaction: never) => Promise<unknown>) => callback({} as never) } as never
  });
  const response = createResponse();
  await routes.postRepos({ body: { addOnly: true, repos_to_monitor: [{ id: 'release', name: 'fixture/repo', enabled: true, baseBranch: 'release',
    ordinaryIssueQueue: { priorityLabels: ['p1'], respectBlockedBy: true } }] } } as never, response as never);
  assert.equal(response.statusCode, 200);
  assert.equal(save.mock.calls.length, 1);
  assert.equal(save.mock.calls[0].arguments[0].length, 2);
  assert.ok(save.mock.calls[0].arguments[0].every(repo => repo.ordinaryIssueQueue === undefined));
  assert.equal(readMode.mock.calls.length, 0, 'default-off configuration does not query dispatch activation');
});

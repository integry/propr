import { resolveGitHubAttachmentCapacity } from '@propr/shared';
import type { RepoToMonitor } from '@propr/core';
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';
const [{ createConfigRoutes }, { db }] = await Promise.all([
  import('../routes/configRoutes.js'),
  import('@propr/core')
]);

after(async () => {
  await db.destroy();
});

function createResponse() {
  return {
    statusCode: 200,
    setHeader() {},
    body: undefined as Record<string, unknown> | undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      this.body = payload;
      return this;
    }
  };
}

function createRepoPostRoutes(previousRepos: RepoToMonitor[], saveMonitoredRepos: ReturnType<typeof mock.fn>) {
  return createConfigRoutes({
    redisClient: {
      set: mock.fn(async () => 'OK'),
      eval: mock.fn(async () => 1),
      publish: mock.fn(async () => 1),
      lPush: mock.fn(async () => 1),
      lTrim: mock.fn(async () => 'OK')
    } as never,
    configStore: {
      loadMonitoredReposRaw: async () => previousRepos,
      loadGitHubAttachmentCapacity: async () => resolveGitHubAttachmentCapacity(),
      saveMonitoredRepos,
      clearRemovedRepositoryIndexData: async () => {}
    } as never,
    database: {
      transaction: async (callback: (transaction: never) => Promise<unknown>) => callback({} as never)
    } as never
  });
}

test('add-only repository setup preserves existing disabled entries and their stored options', async () => {
  const stored: RepoToMonitor[] = [{
    id: 'kept', name: 'integry/propr', enabled: false, baseBranch: 'release', nonBlockingChecks: ['Preview'],
  }];
  const save = mock.fn(async () => true);
  const routes = createRepoPostRoutes(stored, save);
  const response = createResponse();
  await routes.postRepos({ body: { addOnly: true, repos_to_monitor: [
    { id: 'ignored', name: 'Integry/Propr', enabled: true },
    { id: 'new', name: 'integry/fixture', enabled: true },
  ] } } as never, response as never);

  assert.equal(response.statusCode, 200);
  const written = save.mock.calls[0]?.arguments[0] as RepoToMonitor[];
  assert.deepEqual(written[0], stored[0]);
  assert.equal(written[1].name, 'integry/fixture');
  assert.equal(written[1].enabled, true);
});

test('add-only setup of a second branch inherits repository-wide policy without rewriting existing rows', async () => {
  const stored: RepoToMonitor[] = [{
    id: 'main', name: 'acme/api', enabled: true, notificationsEnabled: false, githubPrTemplateFallback: false,
    autoAssignPullRequests: true, autoAssignDefaultAssignee: 'octocat', autoAssignRequestReview: true, prTitleStatus: false,
    autoResolveMergeConflicts: true, contextRepositories: ['acme/shared'],
    visualPreview: { enabled: true, types: ['image', 'video'], instructions: 'Open the dashboard' },
  }];
  const save = mock.fn<(repos: RepoToMonitor[]) => Promise<boolean>>(async () => true);
  const routes = createRepoPostRoutes(stored, save);
  // The CLI submits default preview settings and omits repository-wide fields.
  const body = { addOnly: true, repos_to_monitor: [{
    id: 'release', name: 'acme/api', enabled: true, baseBranch: 'release', autoFollowupOnFailedCi: false,
    visualPreview: { enabled: false, types: ['image'] }, prTitleStatus: true, notificationsEnabled: true,
  }] };
  const response = createResponse();
  await routes.postRepos({ body } as never, response as never);

  assert.equal(response.statusCode, 200);
  const written = save.mock.calls[0]?.arguments[0] as RepoToMonitor[];
  assert.equal(written.length, 2);
  assert.deepEqual(written[0], stored[0]);
  const added = written[1];
  assert.equal(added.baseBranch, 'release');
  assert.equal(added.notificationsEnabled, false);
  assert.equal(added.githubPrTemplateFallback, false);
  assert.deepEqual([added.autoAssignPullRequests, added.autoAssignDefaultAssignee, added.autoAssignRequestReview], [true, 'octocat', true]);
  assert.equal(added.prTitleStatus, false);
  assert.equal(added.autoResolveMergeConflicts, true);
  assert.deepEqual(added.contextRepositories, ['acme/shared']);
  assert.deepEqual(added.visualPreview, stored[0].visualPreview);

  const repeat = createRepoPostRoutes(written, save);
  const again = createResponse();
  await repeat.postRepos({ body } as never, again as never);
  assert.equal(again.statusCode, 200);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(again.body?.repos_to_monitor, written);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApiClient } from './client.js';
import { addRepo, updateRepo, removeRepo, type MonitoredRepo } from './repos.js';

function createClient(repos: MonitoredRepo[]): { client: ApiClient; postedRepos: () => MonitoredRepo[] } {
  let savedRepos = repos;
  const client = {
    get: async () => ({ data: { repos_to_monitor: savedRepos } }),
    post: async (_path: string, options: { body: { repos_to_monitor: MonitoredRepo[] } }) => {
      savedRepos = options.body.repos_to_monitor;
      return { data: { success: true, repos_to_monitor: savedRepos } };
    }
  } as unknown as ApiClient;
  return { client, postedRepos: () => savedRepos };
}

test('addRepo preserves existing failed-CI options and defaults the new repository to false', async () => {
  const existing = {
    id: 'repo-1',
    name: 'integry/propr',
    enabled: true,
    autoFollowupOnFailedCi: true
  };
  const { client, postedRepos } = createClient([existing]);

  await addRepo('integry/other', {}, client);

  assert.equal(postedRepos()[0]?.autoFollowupOnFailedCi, true);
  assert.equal(postedRepos()[1]?.autoFollowupOnFailedCi, false);
  assert.deepEqual(postedRepos()[1]?.visualPreview, { enabled: false, types: ['image'] });
  assert.equal('notificationsEnabled' in postedRepos()[1], false);
});

test('addRepo sends notificationsEnabled only when explicitly provided', async () => {
  const { client, postedRepos } = createClient([]);

  await addRepo('integry/muted', { notificationsEnabled: false }, client);
  assert.equal(postedRepos()[0]?.notificationsEnabled, false);
});

test('updateRepo merges visual preview fields without dropping existing instructions', async () => {
  const { client, postedRepos } = createClient([{
    id: 'repo-1',
    name: 'integry/propr',
    enabled: true,
    autoFollowupOnFailedCi: false,
    visualPreview: { enabled: false, types: ['image'], instructions: 'Show mobile.' }
  }]);

  await updateRepo('integry/propr', {
    visualPreview: { enabled: true, types: ['image', 'video'] }
  }, client);

  assert.deepEqual(postedRepos()[0]?.visualPreview, {
    enabled: true,
    types: ['image', 'video'],
    instructions: 'Show mobile.'
  });

  await updateRepo('integry/propr', { visualPreview: { instructions: null } }, client);
  assert.deepEqual(postedRepos()[0]?.visualPreview, {
    enabled: true,
    types: ['image', 'video']
  });
});

test('updateRepo writes the failed-CI option without changing other repositories', async () => {
  const { client, postedRepos } = createClient([
    { id: 'repo-1', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: false },
    { id: 'repo-2', name: 'integry/other', enabled: true, autoFollowupOnFailedCi: false }
  ]);

  await updateRepo('integry/propr', { autoFollowupOnFailedCi: true }, client);

  assert.equal(postedRepos()[0]?.autoFollowupOnFailedCi, true);
  assert.equal(postedRepos()[1]?.autoFollowupOnFailedCi, false);
});

test('ambiguity, missing branch, duplicate add and conflicting rename do not write', async () => {
  const first = { id: 'a', name: 'acme/api', enabled: true, autoFollowupOnFailedCi: false };
  const other = { ...first, id: 'b', baseBranch: 'Release' };
  const { client, postedRepos } = createClient([first, other]);
  await assert.rejects(removeRepo('acme/api', client), /:default, Release/);
  await assert.rejects(updateRepo('acme/api', { enabled: false }, client), /ambiguous branch/);
  await assert.rejects(removeRepo('acme/api', client, 'release'), /branch not found/);
  await assert.rejects(addRepo('ACME/API', { baseBranch: 'Release' }, client), /already being monitored/);
  await assert.rejects(updateRepo('acme/api', { selectBranch: ':default', baseBranch: 'Release' }, client), /already has/);
  assert.deepEqual(postedRepos(), [first, other]);
  await removeRepo('acme/api', client, ':default');
  assert.deepEqual(postedRepos(), [other]);
});

test('an explicit blank branch selector is rejected without writing', async () => {
  const first = { id: 'a', name: 'acme/api', enabled: true, autoFollowupOnFailedCi: false };
  const other = { ...first, id: 'b', baseBranch: 'release' };
  const { client, postedRepos } = createClient([first, other]);
  for (const blank of ['', '   ']) {
    await assert.rejects(removeRepo('acme/api', client, blank), /must not be empty/);
    await assert.rejects(updateRepo('acme/api', { selectBranch: blank, enabled: false }, client), /must not be empty/);
  }
  assert.deepEqual(postedRepos(), [first, other]);

  const single = createClient([first]);
  await assert.rejects(removeRepo('acme/api', single.client, ''), /must not be empty/);
  assert.deepEqual(single.postedRepos(), [first]);
  await removeRepo('acme/api', single.client);
  assert.deepEqual(single.postedRepos(), []);
});


test('add, select, rename and remove preserve independently monitored Unicode refs', async () => {
  const first = { id: 'plain', name: 'acme/api', enabled: true, baseBranch: 'main', autoFollowupOnFailedCi: false };
  const { client, postedRepos } = createClient([first]);
  await addRepo('acme/api', { baseBranch: 'main\u00a0' }, client);
  assert.deepEqual(postedRepos().map(repo => repo.baseBranch), ['main', 'main\u00a0']);
  await updateRepo('acme/api', { selectBranch: 'main\u00a0', baseBranch: 'main\u2028inside' }, client);
  assert.deepEqual(postedRepos().map(repo => repo.baseBranch), ['main', 'main\u2028inside']);
  await removeRepo('acme/api', client, 'main\u2028inside');
  assert.deepEqual(postedRepos(), [first]);
});

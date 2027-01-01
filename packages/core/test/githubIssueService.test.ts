import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '../src/db/connection.js';
import { createGitHubIssue } from '../src/services/githubIssueService.js';

after(closeConnection);

const noopLogger = {
  info() {},
  warn() {},
  debug() {},
  error() {},
} as never;

test('createGitHubIssue sets native issue type defaulting to Task and honours explicit issueType', async () => {
  const calls: Array<{ route: string; params: Record<string, unknown> }> = [];
  const octokit = {
    request: async (route: string, params: Record<string, unknown>) => {
      calls.push({ route, params });
      return { data: { number: calls.length, html_url: `https://github.com/acme/repo/issues/${calls.length}`, title: params.title, id: calls.length * 100 } };
    },
  } as never;

  const defaultTyped = await createGitHubIssue({
    octokit,
    owner: 'acme',
    repoName: 'repo',
    draftId: 'draft-1',
    correlatedLogger: noopLogger,
    task: { title: 'Wire Playwright CI job', body: 'Details', implementation: 'Code' },
  });
  assert.equal(defaultTyped.number, 1);
  assert.equal(calls[0].params.type, 'Task');

  const explicitTyped = await createGitHubIssue({
    octokit,
    owner: 'acme',
    repoName: 'repo',
    draftId: 'draft-1',
    correlatedLogger: noopLogger,
    task: { title: 'Add multi-tenant export', body: 'Details', implementation: 'Code', issueType: 'Feature' },
  });
  assert.equal(explicitTyped.number, 2);
  assert.equal(calls[1].params.type, 'Feature');
});

for (const status of [404, 422]) {
  test(`createGitHubIssue retries without type when GitHub rejects Issue Types with ${status}`, async () => {
    const calls: Array<{ route: string; params: Record<string, unknown> }> = [];
    const octokit = {
      request: async (route: string, params: Record<string, unknown>) => {
        calls.push({ route, params });
        if (params.type) throw Object.assign(new Error('Validation Failed: type'), { status });
        return { data: { number: 42, html_url: 'https://github.com/acme/repo/issues/42', title: params.title, id: 4200 } };
      },
    } as never;

    const created = await createGitHubIssue({
      octokit,
      owner: 'acme',
      repoName: 'repo',
      draftId: 'draft-2',
      correlatedLogger: noopLogger,
      task: { title: 'Fix token refresh', body: 'Details', implementation: 'Code', issueType: 'Bug' },
    });

    assert.equal(created.number, 42);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].params.type, 'Bug');
    assert.equal('type' in calls[1].params, false);
  });
}

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import type { Request, Response } from 'express';
import { createGitHubRoutes } from '../routes/githubRoutes.js';

after(async () => closeConnection());

const installationRoute = 'GET /user/installations/{installation_id}/repositories';
const accountRoute = 'GET /user/repos';
const names = (xs: string[]) => xs.map(full_name => ({ full_name }));

async function list(options: {
  installationId?: string;
  query?: string;
  page?: (page: number) => unknown;
  account?: string[];
}) {
  const calls: string[] = [];
  let body: unknown;
  const routes = createGitHubRoutes({
    db: {} as never, taskQueue: {} as never, redisClient: {} as never,
    getPickerInstallationId: () => options.installationId,
    resolveMetadataToken: async () => 'user-only',
    createMetadataOctokit: token => {
      assert.equal(token, 'user-only');
      return {
        request: async (route: string, args: { installation_id: number; page: number; per_page: number }) => {
          assert.equal(route, installationRoute);
          assert.equal(args.installation_id, 42);
          assert.equal(args.per_page, 100);
          calls.push(route);
          return options.page?.(args.page);
        },
        paginate: { iterator: async function* (route: string) {
          calls.push(route);
          assert.equal(route, accountRoute);
          for (const repo of options.account ?? ['other/not-installed', 'acme/covered']) yield { data: names([repo]) };
        } },
      } as never;
    },
  });
  const req = { query: { scope: options.query ?? 'installation' } } as unknown as Request;
  await routes.getRepos(req, { json: (b: unknown) => { body = b; } } as Response);
  return { calls, body };
}

test('Add Repository lists only the configured installation as seen by this user, across pages', async () => {
  const first = Array.from({ length: 100 }, (_, i) => 'acme/repo-' + String(i).padStart(3, '0'));
  const { calls, body } = await list({ installationId: '42', page: p => ({
    data: { repositories: names(p === 1 ? first : ['acme/covered']), total_count: 101 },
    headers: p === 1 ? { link: '<next>; rel="next"' } : {},
  }) });
  assert.deepEqual(body, { repos: ['acme/covered', ...first], suggestionScope: 'installation' });
  assert.deepEqual(calls, [installationRoute, installationRoute]);
});

test('confirmed empty intersection is not a request for account-wide suggestions', async () => {
  const { calls, body } = await list({ installationId: '42', page: () => ({ data: { repositories: [], total_count: 0 }, headers: {} }) });
  assert.deepEqual(body, { repos: [], suggestionScope: 'installation' });
  assert.deepEqual(calls, [installationRoute]);
});

test('unavailable or incomplete installation metadata falls back without claiming installation coverage', async () => {
  for (const page of [
    () => { throw Object.assign(new Error('Unavailable'), { status: 403 }); },
    () => ({ data: { repositories: names(['acme/partial']), total_count: 10 }, headers: {} }),
  ]) {
    const { calls, body } = await list({ installationId: '42', page });
    assert.deepEqual(body, { repos: ['acme/covered', 'other/not-installed'], suggestionScope: 'unverified' });
    assert.deepEqual(calls, [installationRoute, accountRoute]);
  }
});

test('legacy list and instances without a known installation use account pagination only', async () => {
  for (const options of [{ installationId: '42', query: 'legacy' }, {}]) {
    const { calls, body } = await list(options);
    assert.deepEqual(body, { repos: ['acme/covered', 'other/not-installed'] });
    assert.deepEqual(calls, [accountRoute]);
  }
});

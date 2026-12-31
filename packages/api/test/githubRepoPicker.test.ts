import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import type { Request, Response } from 'express';
import { createGitHubRoutes } from '../routes/githubRoutes.js';
import { configuredPickerInstallationId } from '../routes/githubRepoPicker.js';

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

test('malformed, duplicate, or oversized installation pages never certify coverage', async () => {
  const page = (repositories: unknown[], total_count = repositories.length, link?: string) => ({
    data: { repositories, total_count }, headers: link ? { link } : {},
  });
  const first = Array.from({ length: 100 }, (_, i) => 'Acme/repo-' + i);
  const oversized = Array.from({ length: 101 }, (_, i) => 'acme/repo-' + i);
  for (const response of [
    () => page([{ full_name: 123 }]),
    () => page([{ full_name: { owner: 'acme', repo: 'covered' } }]),
    () => page([null]),
    () => page(names(['acme'])),
    () => page(names(['acme/covered/extra'])),
    () => page(names(['acme/covered '])),
    () => page(names(['acme/..'])),
    () => page(names(['acme/' + 'x'.repeat(101)])),
    () => page(names(['Acme/Covered', 'acme/covered'])),
    () => page(names(oversized)),
    (n: number) => n === 1 ? page(names(first), 101, '<next>; rel="next"') : page(names(['acme/REPO-0']), 101),
  ]) {
    const { calls, body } = await list({ installationId: '42', page: response });
    assert.deepEqual(body, { repos: ['acme/covered', 'other/not-installed'], suggestionScope: 'unverified' });
    assert.equal(calls.at(-1), accountRoute);
  }
});

test('verified suggestions preserve GitHub spelling and supported name characters', async () => {
  const { calls, body } = await list({
    installationId: '42', page: () => ({ data: { repositories: names(['Acme/.github', 'Managed_User/My-Repo.v2']), total_count: 2 }, headers: {} }),
  });
  assert.deepEqual(body, { repos: ['Acme/.github', 'Managed_User/My-Repo.v2'], suggestionScope: 'installation' });
  assert.deepEqual(calls, [installationRoute]);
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

test('selects only the configured own-App installation using core auth-mode inference', () => {
  const app = { GH_APP_ID: '99', GH_PRIVATE_KEY_PATH: '/unused/private-key', GH_INSTALLATION_ID: '42' };
  const relay = { ...app, PROPR_GH_RELAY_TOKEN: 'synthetic-relay-token' };
  assert.equal(configuredPickerInstallationId(app), '42');
  assert.equal(configuredPickerInstallationId({ ...relay, GH_AUTH_MODE: ' App ' }), '42');
  assert.equal(configuredPickerInstallationId({ ...app, GH_AUTH_MODE: 'relay' }), undefined);
  assert.equal(configuredPickerInstallationId({ ...relay, PROPR_GH_RELAY_URL: 'https://relay.example.test/v1' }), undefined);
  assert.equal(configuredPickerInstallationId(relay), undefined, 'token-only relay uses the hosted relay default');
  assert.equal(configuredPickerInstallationId({ ...relay, PROPR_GH_RELAY_URL: ' ' }), undefined);
  assert.equal(configuredPickerInstallationId({ ...app, GH_AUTH_MODE: 'demo' }), undefined);
  assert.equal(configuredPickerInstallationId({ ...app, PROPR_DEMO_MODE: 'true' }), undefined);
  assert.equal(configuredPickerInstallationId({ GH_INSTALLATION_ID: '42' }), undefined);
  assert.equal(configuredPickerInstallationId({ GH_AUTH_MODE: 'app' }), undefined);
});

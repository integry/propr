import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkScopedAgentToken, knownOutsideRepository, type ScopedTokenProbeDependencies } from '../services/scopedTokenPreflight.js';
import { requirePlanScopedToken, addScopedTokenPreflightTool } from '../mcp/scopedTokenPreflight.js';
import type { McpTool, ToolDeps } from '../mcp/tools.js';
import { createScopedTokenPreflightHandler } from '../routes/scopedTokenPreflightRoutes.js';
import type { Request, Response } from 'express';

const repo = 'example/task';
const excluded = 'example/private';
const token = 'diagnostic-credential-should-never-be-serialized';

function fixture(overrides: Partial<ScopedTokenProbeDependencies> = {}) {
  const events: string[] = [];
  const deps: ScopedTokenProbeDependencies = {
    monitored: async repository => repository === repo,
    mint: async repository => {
      events.push('mint:' + repository);
      return { token, scope: { authMode: 'relay', kind: 'agent', repositorySelection: 'selected',
        repositories: [{ id: 21, fullName: repo }], permissions: { contents: 'read' },
        droppedOptionalPermissions: ['checks'], expiresAt: '2026-12-11T18:00:00Z' } };
    },
    outside: async () => excluded,
    read: async (repository, credential) => {
      assert.equal(credential, token);
      events.push('read:' + repository);
      return repository === excluded ? 404 : 200;
    },
    testPush: async (_repository, credential) => {
      assert.equal(credential, token);
      events.push('dry-run');
      return 'denied';
    },
    revoke: async credential => {
      assert.equal(credential, token);
      events.push('revoke');
      return 204;
    },
    ...overrides,
  };
  return { events, check: (repository: string) => checkScopedAgentToken(repository, deps) };
}

test('reads with the fresh launch token, reports nonsecret scope, and always revokes last', async () => {
  const { events, check } = fixture();
  const report = await check(repo);
  assert.equal(report.ok, true);
  assert.deepEqual(report.scope?.droppedOptionalPermissions, ['checks']);
  assert.ok(Object.values(report.probes).every(probe => probe.status === 'passed'));
  assert.equal(events.at(0), 'mint:' + repo);
  assert.deepEqual(new Set(events.slice(1, -1)), new Set(['read:' + repo, 'read:' + excluded, 'dry-run']));
  assert.equal(events.at(-1), 'revoke');
  assert.ok(!JSON.stringify(report).includes(token));
  assert.ok(!JSON.stringify(report).includes(excluded));
});

test('missing private negative control is not fabricated and accepted or inconclusive writes fail', async () => {
  for (const push of ['accepted', 'inconclusive'] as const) {
    const { check, events } = fixture({ outside: async () => null, testPush: async () => push });
    const report = await check(repo);
    assert.equal(report.ok, false);
    assert.equal(report.probes.outsideRepository.status, 'not_applicable');
    assert.equal(report.probes.dryRunPush.status, 'failed');
    assert.equal(events.at(-1), 'revoke');
    assert.ok(!events.includes('read:' + excluded));
  }
});

const publicPage = (page: number, total: number) => ({
  data: {
    total_count: total,
    repositories: Array.from({ length: 100 }, (_, i) => {
      const id = (page - 1) * 100 + i + 1;
      return { id, private: id === 21, full_name: id === 21 ? repo : 'example/public-' + id };
    }),
  },
  headers: {},
});

test('preflight finds a private control past page three without probing public or included repositories', async () => {
  const pages: number[] = [];
  const { check, events } = fixture({
    outside: scope => knownOutsideRepository(scope, async (page, signal) => {
      assert.equal(signal.aborted, false);
      pages.push(page);
      if (page < 4) return publicPage(page, 301);
      return { data: { total_count: 301, repositories: [{ id: 301, private: true, full_name: excluded }] }, headers: {} };
    }),
  });
  const result = await check(repo);
  assert.deepEqual(pages, [1, 2, 3, 4]);
  assert.equal(result.ok, true);
  assert.equal(result.probes.outsideRepository.status, 'passed');
  assert.deepEqual(events.filter(event => event.startsWith('read:')), ['read:' + repo, 'read:' + excluded]);
  assert.equal(events.at(-1), 'revoke');
});

test('a complete inventory ending on an exact page boundary needs no extra request', async () => {
  const pages: number[] = [];
  const { check } = fixture({
    outside: scope => knownOutsideRepository(scope, async page => {
      pages.push(page);
      return publicPage(page, 300);
    }),
  });
  const result = await check(repo);
  assert.equal(result.ok, true);
  assert.equal(result.probes.outsideRepository.status, 'not_applicable');
  assert.deepEqual(pages, [1, 2, 3]);
});

test('incomplete inventory blocks MCP admission and revokes the grant without exposing upstream errors', async () => {
  type Reader = NonNullable<Parameters<typeof knownOutsideRepository>[1]>;
  const cases: Array<[string, Reader, number]> = [
    ['page budget', async page => publicPage(page, 1001), 10],
    ['short page', async page => {
      const response = publicPage(page, 100);
      response.data.repositories.pop();
      return response;
    }, 1],
    ['next link contradicts count', async page => ({
      ...publicPage(page, 100), headers: { link: '<https://api.github.com/installation/repositories?page=2>; rel="next"' },
    }), 1],
    ['overlap', async () => publicPage(1, 200), 2],
    ['changing count', async page => publicPage(page, page === 1 ? 201 : 200), 2],
    ['request timeout', async () => { throw new DOMException(token, 'TimeoutError'); }, 1],
  ];
  for (const [name, read, expectedPages] of cases) {
    const pages: number[] = [];
    const { check, events } = fixture({
      outside: scope => knownOutsideRepository(scope, async (page, signal) => {
        pages.push(page);
        return read(page, signal);
      }),
    });
    const report = await check(repo);
    assert.equal(pages.length, expectedPages, name);
    assert.equal(report.ok, false, name);
    assert.equal(report.probes.outsideRepository.status, 'failed', name);
    assert.match(report.probes.outsideRepository.detail, /inconclusive/i, name);
    assert.ok(!JSON.stringify(report).includes(token), name);
    assert.equal(events.at(-1), 'revoke', name);
    await assert.rejects(requirePlanScopedToken(repo, async () => report), {
      code: 'PLAN_AGENT_TOKEN_PREFLIGHT_FAILED', message: /inconclusive/i,
    }, name);
  }
});

test('scope leak, network errors, and failed revocation each block admission without leaking credentials', async () => {
  for (const overrides of [
    { read: async () => 200 },
    { testPush: async () => { throw new Error(token); } },
    { revoke: async () => 503 },
  ]) {
    const { check } = fixture(overrides);
    const report = await check(repo);
    assert.equal(report.ok, false);
    assert.ok(!JSON.stringify(report).includes(token));
    await assert.rejects(requirePlanScopedToken(repo, check), { code: 'PLAN_AGENT_TOKEN_PREFLIGHT_FAILED' });
  }
});

test('REST rejects malformed target before invoking the diagnostic, then emits only the report', async () => {
  const { check, events } = fixture();
  const handler = createScopedTokenPreflightHandler(check);
  const responses: unknown[] = [];
  const res = {
    setHeader: () => undefined,
    status: (code: number) => { responses.push(code); return res; },
    json: (body: unknown) => responses.push(body),
  } as unknown as Response;
  await handler({ body: { repository: 'https://other.invalid/repo' } } as Request, res);
  assert.equal(responses[0], 400);
  assert.deepEqual(events, []);
  await handler({ body: { repository: repo } } as Request, res);
  assert.equal((responses.at(-1) as { ok?: boolean }).ok, true);
  assert.ok(!JSON.stringify(responses).includes(token));
});

test('REST returns a generic error if the diagnostic unexpectedly rejects', async () => {
  const handler = createScopedTokenPreflightHandler(async () => { throw new Error(token); });
  const responses: unknown[] = [];
  const res = {
    setHeader: () => undefined,
    status: (code: number) => { responses.push(code); return res; },
    json: (body: unknown) => responses.push(body),
  } as unknown as Response;
  await handler({ body: { repository: repo } } as Request, res);
  assert.deepEqual(responses, [500, { error: 'Could not complete the scoped GitHub token preflight.' }]);
});

test('MCP authorizes the target and removes unrelated repository names and IDs from the diagnostic report', async () => {
  const { check, events } = fixture();
  const tools: McpTool[] = [];
  addScopedTokenPreflightTool(tools, { scopedTokenPreflight: async (target: string) => {
    const report = await check(target);
    report.scope?.repositories.push({ id: 53, fullName: 'private/unrelated' });
    return report;
  }, policy: {
    repository: async (_principal: unknown, repository: string) => { events.push('authorize:' + repository); },
  } } as unknown as ToolDeps);
  assert.equal(tools[0].permission, 'instance.manage_runtime');
  assert.equal(tools[0].scope, 'execute');
  const response = await tools[0].run({ principal: {grant:{repositories:[repo]}} as never, args: { repository: repo } });
  assert.equal(events[0], 'authorize:' + repo);
  assert.equal(response.status, 200);
  assert.equal((response.data as { ok: boolean }).ok, true);
  assert.doesNotMatch(JSON.stringify(response.data), /private\/unrelated/);
  assert.equal((response.data as {scope:{omittedRepositories:number}}).scope.omittedRepositories, 1);
});

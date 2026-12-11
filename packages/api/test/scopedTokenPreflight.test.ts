import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkScopedAgentToken, type ScopedTokenProbeDependencies } from '../services/scopedTokenPreflight.js';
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

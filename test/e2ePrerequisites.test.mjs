import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// Exercise the same entry point as npm run test:e2e. No server, real token,
// provider, sleep override or external network access is needed.
function runCase(pattern, settings) {
  function fakeApi(settings) {
    globalThis.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.origin !== 'https://nightly-fixture.invalid') throw Error('Unexpected origin');
      const route = `${init.method} ${url.pathname}`;
      console.log('fixture:', route);
      const responses = {
        'GET /api/config/summarization': settings,
        'GET /api/config/repos/indexing-status': { repositories: [{
          full_name: 'fixture/repo', branch: 'main', indexing_status: 'completed',
          last_indexed_at: '2025-01-01', last_indexed_hash: '12345678',
        }] },
        'POST /api/config/repos/trigger-indexing': { success: true, baseBranch: 'main' },
        'GET /api/config/agents': { agents: [{
          type: 'codex', alias: 'codex', enabled: true, supportedModels: ['one', 'two'],
        }] },
        'POST /api/planner/drafts': { draft_id: 'fixture-plan' },
        'POST /api/planner/generate': { success: true },
        'GET /api/planner/drafts/fixture-plan': {
          status: 'failed', plan_json: [], generation_trace: { error: 'Plan generation could not authenticate with a required service.' },
        },
        'DELETE /api/planner/drafts/fixture-plan': { success: true },
      };
      if (!Object.hasOwn(responses, route)) throw Error(`Unexpected fixture request: ${route}`);
      return Response.json(responses[route]);
    };
  }
  const preload = 'data:text/javascript,' + encodeURIComponent(`(${fakeApi})(${JSON.stringify(settings)})`);
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', preload, '--test', '--test-reporter=tap',
    '--test-name-pattern', pattern, 'test/e2e.test.ts',
  ], {
    cwd: new URL('../', import.meta.url),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PROPR_E2E_TOKEN: 'synthetic-only',
      PROPR_E2E_REPO: 'fixture/repo', PROPR_E2E_API_URL: 'https://nightly-fixture.invalid' },
    timeout: 30_000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /Unexpected fixture request:/);
  return { status: result.status, output };
}

test('cached indexes do not bypass the required live configuration', () => {
  for (const [settings, diagnosis] of [
    [{ enabled: false, agent_alias: 'codex' }, /Enable semantic codebase indexing/],
    [{ enabled: true, agent_alias: '' }, /Planning → Summarization model/],
  ]) {
    const { status, output } = runCase('Live repository indexing', settings);
    assert.equal(status, 1, output);
    assert.match(output, diagnosis);
    assert.doesNotMatch(output, /fixture: (?:POST|GET \/api\/config\/repos)/);
  }
  const { status, output } = runCase('Live repository indexing', { enabled: true, agent_alias: 'codex' });
  assert.equal(status, 0, output);
  assert.match(output, /fixture: POST \/api\/config\/repos\/trigger-indexing/);
});

test('planner authentication failure fails the matrix without attempting dependent work; cleanup still runs', () => {
  const { status, output } = runCase('6\\. Agents|11\\. Model matrix', {});
  assert.equal(status, 1, output);
  assert.match(output, /Plan generation could not authenticate with a required service/);
  assert.match(output, /fixture: DELETE \/api\/planner\/drafts\/fixture-plan/);
  assert.doesNotMatch(output, /No pending issue available|pending issues for the selected model pairs|fixture: GET \S+\/issues/);
});

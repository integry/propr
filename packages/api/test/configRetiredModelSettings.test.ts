import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';
process.env.PROPR_DEMO_MODE = 'true';
const core = await import('@propr/core');
const { createConfigRoutes } = await import('../routes/configRoutes.js');
const retired = 'claude:claude-fable-5-2';
const codex = 'codex:gpt-6-astra';
const agents = [
  { alias: 'claude', type: 'claude' as const, model: 'claude-opus-5-6' },
  { alias: 'codex', type: 'codex' as const, model: 'gpt-6-astra' },
].map(({ alias, type, model }) => ({
  id: alias, alias, type, supportedModels: [model], enabled: true, configPath: '', dockerImage: '',
}));
let beforeLock: (() => Promise<unknown>) | undefined;
const routes = createConfigRoutes({
  redisClient: {
    set: async () => { const callback = beforeLock; beforeLock = undefined; await callback?.(); return 'OK'; },
    eval: async () => 1, publish: async () => 1, lPush: async () => 1, lTrim: async () => 'OK',
  } as never,
  configStore: { handleSettingsSaveSideEffects: async () => {} },
});
async function request(handler: (req: Request, res: Response) => Promise<void>, body: Record<string, unknown>) {
  const res = {
    statusCode: 200, body: {} as Record<string, unknown>,
    status(value: number) { this.statusCode = value; return this; },
    json(value: Record<string, unknown>) { this.body = value; },
  };
  await handler({ body } as Request, res as unknown as Response);
  return res;
}
const post = (settings: Record<string, unknown>) => request(routes.postSettings, { settings });
before(async () => {
  await core.runMigrations();
  core.enableConfigReadCache();
  await core.saveConfig('agents', agents);
});
after(() => core.closeConnection());

test('implementation-agent edits preserve, but cannot introduce, retired catalog selections', async t => {
  const registry = core.AgentRegistry.getInstance();
  t.mock.method(registry, 'ensureInitialized', async () => {});
  t.mock.method(registry, 'getAgentByAlias', (alias: string) => {
    const config = agents.find(a => a.alias === alias);
    return config && { config };
  });
  const oldGeneral = { default_agent_alias: 'claude', pr_review_context_model: retired };
  const error = 'ultrafix_escalation_models "claude:claude-fable-5-2": model "claude-fable-5-2" is not supported by agent "claude"';
  await core.saveConfig('settings', oldGeneral);
  await core.saveConfig('pr_review_model', retired);
  await core.saveConfig('ultrafix_review_models', [retired]);
  const editor = await request(routes.getSettings, {});
  assert.equal(editor.statusCode, 200);
  assert.equal(editor.body.pr_review_model, retired);
  assert.equal(await core.loadPrReviewModel(), '', 'execution still falls back');
  const full = { default_agent_alias: 'codex', pr_review_model: retired, pr_review_context_model: retired,
    ultrafix_review_models: [retired], ultrafix_escalation_models: [retired] };

  const rejected = await post(full);
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.body.error, error);
  assert.deepEqual(await core.getConfig('settings', {}, { fresh: true }), oldGeneral);

  await core.saveConfig('ultrafix_escalation_models', [retired]);
  const switched = await post({ default_agent_alias: 'codex', ultrafix_escalation_models: [retired] });
  assert.equal(switched.statusCode, 200, JSON.stringify(switched.body));
  const unchanged = await post({ ultrafix_escalation_models: [retired] });
  assert.equal(unchanged.body.noop, true);
  const response = await post(full);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(await core.getConfig('settings', {}, { fresh: true }), { ...oldGeneral, default_agent_alias: 'codex' });
  assert.equal(await core.getConfig('pr_review_model', '', { fresh: true }), retired);
  for (const key of ['ultrafix_review_models', 'ultrafix_escalation_models']) {
    assert.deepEqual(await core.getConfig(key, [], { fresh: true }), [retired]);
  }
  assert.equal((await post({ ...full, agent_network_mode: 'invalid' })).statusCode, 400);
  assert.equal((await post({ ...full, ultrafix_review_models: ['unknown:retired'] })).statusCode, 400);
  assert.equal((await post({ ...full, ultrafix_escalation_models: [retired, retired] })).statusCode, 400);
  assert.equal((await post({ ...full, ultrafix_escalation_models: [null] })).statusCode, 400);

  // Retiring two models must not require repairing both controls at once.
  assert.equal((await post({ ultrafix_review_models: [retired, codex] })).statusCode, 400, 'new additions are not repairs');
  const secondRetired = 'claude:other-retired';
  await core.saveConfig('ultrafix_review_models', [retired, secondRetired]);
  assert.equal((await post({ ultrafix_review_models: [secondRetired, retired] })).statusCode, 400);
  assert.equal((await post({ ultrafix_review_models: [retired, codex] })).statusCode, 200);
  assert.deepEqual(await core.getConfig('ultrafix_review_models', [], { fresh: true }), [retired, codex]);
  await core.saveConfig('ultrafix_review_models', [retired]);
  for (const invalid of [['unknown:retired'], ['claude:'], ['not valid'], [null], 'not a list']) {
    await core.saveConfig('ultrafix_review_models', invalid);
    assert.equal((await post({ ultrafix_review_models: invalid })).statusCode, 400);
  }
  await core.saveConfig('ultrafix_review_models', [retired]);

  // Even if the retired entry is retained, a stale full-form echo must not
  // revert another admin's edit to a valid entry on the same ladder.
  await core.saveConfig('ultrafix_escalation_models', [retired, codex]);
  assert.equal((await post(full)).statusCode, 400);
  assert.deepEqual(await core.getConfig('ultrafix_escalation_models', [], { fresh: true }), [retired, codex]);
  await core.saveConfig('ultrafix_escalation_models', [retired]);

  // Other clients may have repaired the saved list after this page loaded.
  assert.deepEqual(await core.getConfig('ultrafix_escalation_models', []), [retired]);
  beforeLock = () => core.db('system_configs').where({ key: 'ultrafix_escalation_models' }).update({ value: JSON.stringify([codex]) });
  assert.equal((await post(full)).body.error, error);
  assert.deepEqual(await core.getConfig('ultrafix_escalation_models', [], { fresh: true }), [codex]);
  assert.equal((await post({ default_agent_alias: 'claude' })).statusCode, 200);
  assert.deepEqual(await core.getConfig('ultrafix_escalation_models', [], { fresh: true }), [codex]);
  assert.equal((await post({ pr_review_model: '', pr_review_context_model: codex, ultrafix_review_models: [], ultrafix_escalation_models: [] })).statusCode, 200);
  assert.deepEqual(await core.getConfig('ultrafix_review_models', undefined, { fresh: true }), []);
  assert.equal(await core.getConfig('pr_review_model', undefined, { fresh: true }), '');
  assert.equal((await core.getConfig('settings', oldGeneral, { fresh: true })).pr_review_context_model, codex);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import type { PluginContext, PluginHandlerInput } from '@propr/shared';
import { runPluginHandler } from '../src/plugins/pluginHandlerRunner.js';
import { testRunnerProvisionInput } from '../../plugins/testing/index.js';
import { FIXTURE_ID, pluginHandlerFixture } from './helpers/pluginHandlerFixture.js';

const TOKEN = 'prre_pm-0123456789abcdef.SecretEnrolmentToken-9f8e7d6c5b4a';
const URL = 'https://propr-instance.example.org';

test('a provider handler\'s enrolment token and instance URL are redacted from its logs, error and result, and never stored in its state', async t => {
  const f = await pluginHandlerFixture(t);
  const stored: string[] = [];
  const handlers = async () => ({
    provisionVm: async (input: PluginHandlerInput, ctx: PluginContext) => {
      const provision = input as Extract<PluginHandlerInput, { kind: 'runner_provision' }>;
      ctx.log.info(`boot script: PROPR_RUNNER_URL=${provision.instanceUrl} PROPR_RUNNER_TOKEN=${provision.enrolmentToken}`, { environment: provision.environment });
      for (const value of [provision.enrolmentToken, { env: provision.environment }, `url=${encodeURIComponent(provision.instanceUrl)}`, Buffer.from(provision.enrolmentToken).toString('base64')]) {
        try { await ctx.state.set('machine', value); stored.push('stored'); } catch (error) { stored.push((error as Error).message); }
      }
      await ctx.state.set('machine', { id: 'm-1', provisioningId: provision.provisioningId });
      return { machineId: 'm-1', echo: provision.enrolmentToken };
    },
    failVm: async (input: PluginHandlerInput) => { throw new Error(`could not boot with ${(input as { enrolmentToken: string }).enrolmentToken}`); },
  });
  const input = testRunnerProvisionInput({ enrolmentToken: TOKEN, instanceUrl: URL });
  const run = await runPluginHandler(FIXTURE_ID, 'provisionVm', input, { ...f.options, handlers, secretInputs: [TOKEN, URL] });
  assert.equal(run.outcome, 'succeeded', run.error ?? '');
  const visible = JSON.stringify({ logs: run.logs, result: run.result });
  assert.doesNotMatch(visible, /SecretEnrolmentToken|propr-instance\.example\.org/);
  assert.deepEqual(stored.map(s => /cannot store the enrolment token/.test(s)), [true, true, true, true]);
  const rows = await f.database('plugin_state').where({ plugin_id: FIXTURE_ID }).select('*');
  assert.doesNotMatch(JSON.stringify(rows), /SecretEnrolmentToken|propr-instance\.example\.org/);
  assert.equal(rows.length, 1, 'state without the secrets is stored as usual');

  const failed = await runPluginHandler(FIXTURE_ID, 'failVm', input, { ...f.options, handlers, secretInputs: [TOKEN, URL] });
  assert.equal(failed.outcome, 'failed');
  assert.doesNotMatch(failed.error ?? '', /SecretEnrolmentToken/);
});

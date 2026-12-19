import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PluginSdkError, definePluginHandler, type PluginRunnerProvisionInput, type PluginRunnerProvisionResult } from '@propr/shared';
import {
  TEST_ENROLMENT_TOKEN, TEST_INSTANCE_ID, TEST_INSTANCE_URL, createFakeRunnerProvider, createTestPluginContext,
  testRunnerDestroyInput, testRunnerListInput, testRunnerPriceInput, testRunnerProvisionInput, testRunnerStatusInput,
} from '../testing/index.js';

test('the envelope fakes give a provider handler what core sends it', () => {
  const input = testRunnerProvisionInput({ mode: 'ephemeral', settings: { region: 'eu' } });
  assert.equal(input.kind, 'runner_provision');
  assert.deepEqual(input.environment, { PROPR_RUNNER_URL: TEST_INSTANCE_URL, PROPR_RUNNER_TOKEN: TEST_ENROLMENT_TOKEN, PROPR_RUNNER_EPHEMERAL: '1' });
  assert.equal(input.tags['propr-instance'], TEST_INSTANCE_ID);
  assert.equal(input.tags['propr-provisioning-id'], input.provisioningId);
  assert.equal(testRunnerStatusInput().kind, 'runner_status');
  assert.equal(testRunnerDestroyInput().kind, 'runner_destroy');
  assert.equal(testRunnerListInput().instance, TEST_INSTANCE_ID);
  assert.equal(testRunnerPriceInput({ region: 'eu' }).region, 'eu');
});

test('a provider handler that tries to keep the enrolment token in state is refused, and its logs show it redacted', async () => {
  const careless = definePluginHandler<PluginRunnerProvisionInput, PluginRunnerProvisionResult>(async (input, ctx) => {
    ctx.log.info(`booting with ${input.enrolmentToken} at ${input.instanceUrl}`);
    await ctx.state.set(`machine:${input.provisioningId}`, { env: input.environment });
    return { machineId: 'm-1' };
  });
  const kit = createTestPluginContext({ secretInputs: [TEST_ENROLMENT_TOKEN, TEST_INSTANCE_URL] });
  await assert.rejects(careless(testRunnerProvisionInput(), kit.ctx), (error: unknown) => error instanceof PluginSdkError && error.code === 'invalid_input');
  assert.equal(kit.state.size, 0);
  assert.doesNotMatch(JSON.stringify(kit.logs), /fake-enrolment-token|propr\.test\.example/);
});

test('the fake provider service is idempotent by provisioning id and lists only what it was asked about', async () => {
  const fake = createFakeRunnerProvider();
  const { ctx } = createTestPluginContext();
  const first = await fake.handlers.provision(testRunnerProvisionInput(), ctx) as PluginRunnerProvisionResult;
  const again = await fake.handlers.provision(testRunnerProvisionInput({ attempt: 2 }), ctx) as PluginRunnerProvisionResult;
  assert.equal(again.machineId, first.machineId);
  assert.equal(fake.machines.size, 1);
  assert.equal(fake.machines.get(first.machineId)?.environment.PROPR_RUNNER_TOKEN, TEST_ENROLMENT_TOKEN);
  fake.addForeignMachine({ machineId: 'theirs', tags: { 'propr-instance': 'another-instance' } });
  const listed = await fake.handlers.list(testRunnerListInput(), ctx) as { machines: { machineId: string }[] };
  assert.deepEqual(listed.machines.map(m => m.machineId), [first.machineId]);
  fake.failNext('destroy');
  await assert.rejects(fake.handlers.destroy(testRunnerDestroyInput({ machineId: first.machineId }), ctx), /destroy failed/);
  await fake.handlers.destroy(testRunnerDestroyInput({ machineId: first.machineId }), ctx);
  assert.deepEqual(await fake.handlers.status(testRunnerStatusInput({ machineId: first.machineId }), ctx), { state: 'gone' });
  assert.deepEqual(await fake.handlers.price(testRunnerPriceInput(), ctx), { perHourUsd: 0.1 });
  assert.deepEqual(fake.calls.map(c => c.role), ['provision', 'provision', 'list', 'destroy', 'destroy', 'status', 'price']);
});

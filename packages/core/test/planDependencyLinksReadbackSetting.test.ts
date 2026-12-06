import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const saved: Array<[string, unknown]> = [];
await mock.module('../src/utils/logger.js', { defaultExport: { info() {}, warn() {}, error() {}, debug() {} } });
await mock.module('../src/config/configStore.js', { namedExports: {
  getConfig: async <T>(_key: string, fallback: T) => fallback,
  saveConfig: async (key: string, value: unknown) => { saved.push([key, value]); },
} });
const { loadPlanDependencyLinksReadback, savePlanDependencyLinksReadback } = await import('../src/config/configManagerPlanDependencyLinks.js');

const stored = (value: unknown) => async <T>(_key: string, fallback: T) => (value === undefined ? fallback : value) as T;

test('plan_dependency_links_readback is on unless explicitly turned off', async () => {
  assert.equal(await loadPlanDependencyLinksReadback(), true);
  assert.equal(await loadPlanDependencyLinksReadback(stored(undefined)), true);
  assert.equal(await loadPlanDependencyLinksReadback(stored(false)), false);
  assert.equal(await loadPlanDependencyLinksReadback(stored(true)), true);
  assert.equal(await loadPlanDependencyLinksReadback(stored('nonsense')), true);
});

test('plan_dependency_links_readback saves booleans only', async () => {
  assert.equal(await savePlanDependencyLinksReadback(false), true);
  assert.deepEqual(saved, [['plan_dependency_links_readback', false]]);
  await assert.rejects(savePlanDependencyLinksReadback('no' as never), /must be a boolean/);
});

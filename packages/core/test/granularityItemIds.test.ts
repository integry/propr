import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enforceGranularity } from '../src/services/taskPlanning/granularity.js';

const log = { info() {}, warn() {}, error() {}, debug() {} };

test('the single-task merge keeps the first item id and drops dependencies that pointed inside the merged plan', () => {
  const plan = [
    { id: 'schema', title: 'Schema', body: 'Schema body', implementation: 'Schema steps' },
    { id: 'api', title: 'API', body: 'API body', implementation: 'API steps', dependsOn: ['schema'] },
  ];
  const merged = enforceGranularity(plan, 'single', log as never);
  assert.equal(merged.plan.length, 1);
  assert.equal(merged.plan[0].id, 'schema');
  assert.equal(merged.plan[0].dependsOn, undefined);

  const untouched = enforceGranularity(plan, 'balanced', log as never);
  assert.equal(untouched.plan, plan, 'other granularities keep ids and dependsOn as written');
  const single = enforceGranularity([plan[0]], 'single', log as never);
  assert.equal(single.plan[0], plan[0]);
});

test('single intake merge keeps one readiness decision and collects only blocking questions', () => {
  const task = (implementation: string) => ({ title: 'Task', body: 'Brief', implementation });
  const merge = (...implementations: string[]) => enforceGranularity(implementations.map(task), 'single', log, true).plan[0].implementation;
  const ready = merge('READY\nEdit docs', 'READY\nUpdate examples');
  assert.match(ready, /^READY\n/);
  assert.equal(ready.match(/^READY$/gm)?.length, 1);
  assert.match(ready, /Update examples/);
  assert.equal(merge('READY\nEdit docs', 'NEEDS_INPUT\nWhich format?'), 'NEEDS_INPUT\nWhich format?');
  assert.throws(() => merge('READY\nEdit docs', 'Missing decision'));
});

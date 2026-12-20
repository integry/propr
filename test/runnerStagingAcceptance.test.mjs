import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptance } from '../scripts/runner-staging-acceptance.mjs';

const invocation = { revision: 'a'.repeat(40), nonce: 'b'.repeat(32) };
function fixture(change) {
  const calls = [], conditions = [];
  const call = async (action, scope) => {
    calls.push(action);
    if (scope.condition) conditions.push(scope.condition);
    const prefix = 's-' + 'b'.repeat(27);
    const a = prefix + '-a', b = prefix + '-b';
    const expected = { run: scope.run, machine: 'machine-a', runner: a, holderId: 'ledger-holder', task: 'holder',
      issue: 2, container: 'held-container', state: 'recovering' };
    const common = { intake: 'github', matchedTasks: 1, executor: 'synthetic' };
    const evidence = {
      inspect: { disposable: true, exclusive: true, providersDisabled: true, syntheticOnly: true,
        githubRepoOnly: 'integry/propr-test', realDockerHosts: 2, capacity: 1, protocol: 'dial-out', runNamespaceAvailable: true },
      prepare: { first: a, second: b, joined: 2, firstMachine: 'machine-a', secondMachine: 'machine-b' },
      fallback: { ...common, issue: 1, task: 'fallback', runner: b, state: 'completed', dockerExit: 0, routing: { issue: 1, task: 'fallback', selected: b, order: [
        { runner: a, configured: true, availabilityAtRoute: 'offline' },
        { runner: b, configured: true, availabilityAtRoute: 'ready' },
      ] } },
      hold: { ...common, issue: 2, task: 'holder', runner: a, state: 'running', containerRunning: true, machine: 'machine-a', holderId: 'ledger-holder', container: 'held-container' },
      revoke: { runner: a, holder: 'holder', admission: 'recovering', ordinary: true },
      waiter: { ...common, issue: 3, task: 'queued', runner: b, state: 'waiting', blockedBy: 'holder', started: false },
      'observe-removal': { runner: a, holder: 'holder', absentOnDockerHost: true, stillCharged: true, machineHolders: [expected] },
      'confirmed-release': { runner: a, holder: 'holder', released: 1, recheckedUnderFixtureLock: true,
        absentBeforeMutation: true, machineHoldersBeforeMutation: [expected] },
      completion: { issue: 3, task: 'queued', runner: b, startedAfterRelease: true, matchedTasks: 1, state: 'completed', dockerExit: 0 },
      cleanup: { runOwnedOnly: true, remainingResources: 0 },
    };
    const envelope = { version: scope.version, repo: scope.repo, revision: scope.revision, run: scope.run };
    return change?.(action, { ...envelope, action, ...evidence[action] }) ?? { ...envelope, action, ...evidence[action] };
  };
  return { calls, conditions, call };
}
test('checks both paths and cleans the same run', async () => {
  const f = fixture();
  await acceptance(f.call, invocation);
  assert.deepEqual(f.calls, ['inspect','prepare','fallback','hold','revoke','waiter',
    'observe-removal','confirmed-release','completion','cleanup']);
  assert.deepEqual(f.conditions, [{ expectedHolder: { run: 'runner-e2e-' + 'b'.repeat(32), machine: 'machine-a',
    runner: 's-' + 'b'.repeat(27) + '-a', holderId: 'ledger-holder', task: 'holder', issue: 2,
    container: 'held-container', state: 'recovering' } }]);
});
for (const [phase, override] of [
  ['inspect', { disposable: false }], ['inspect', { githubRepoOnly: 'integry/propr' }],
  ['inspect', { providersDisabled: false }], ['inspect', { exclusive: false }],
  ['inspect', { realDockerHosts: 1 }], ['prepare', { second: 'shared-runner' }],
  ['fallback', { routing: undefined }], ['fallback', { matchedTasks: 2 }],
  ['hold', { issue: 1 }], ['revoke', { admission: 'released' }],
  ['waiter', { blockedBy: 'unrelated' }], ['observe-removal', { absentOnDockerHost: false }],
  ['observe-removal', { holder: 'other' }], ['confirmed-release', { released: 2 }],
  ['completion', { issue: 12345 }], ['completion', { revision: '0'.repeat(40) }],
  ['cleanup', { remainingResources: 1 }],
]) {
  test(`rejects ${phase} evidence ${JSON.stringify(override)}`, async () => {
    const f = fixture((action, data) => action === phase ? { ...data, ...override } : data);
    await assert.rejects(acceptance(f.call, invocation));
    if (phase === 'inspect') assert.deepEqual(f.calls, ['inspect']);
    else assert.equal(f.calls.at(-1), 'cleanup');
    if (phase === 'observe-removal') assert.ok(!f.calls.includes('confirmed-release'));
  });
}
test('a partial prepare is cleaned up even on a lost response', async () => {
  const f = fixture((action, data) => { if (action === 'prepare') throw new Error('dropped'); return data; });
  await assert.rejects(acceptance(f.call, invocation), /dropped/);
  assert.deepEqual(f.calls, ['inspect', 'prepare', 'cleanup']);
});
test('reports both the original failure and failed cleanup', async () => {
  const f = fixture((action, data) => {
    if (action === 'prepare' || action === 'cleanup') throw new Error(action);
    return data;
  });
  await assert.rejects(acceptance(f.call, invocation), error =>
    error instanceof AggregateError && error.errors.map(e => e.message).join(',') === 'prepare,cleanup');
});

for (const [phase, modify] of [
  ['prepare', d => ({ ...d, secondMachine: d.firstMachine })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, issue: 99 } })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, task: 'other-task' } })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, order: d.routing.order.toReversed() } })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, order: [d.routing.order[1]] } })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, order: [{ ...d.routing.order[0], configured: false }, d.routing.order[1]] } })],
  ['fallback', d => ({ ...d, routing: { ...d.routing, order: [{ ...d.routing.order[0], availabilityAtRoute: 'ready' }, d.routing.order[1]] } })],
  ['observe-removal', d => ({ ...d, machineHolders: [] })],
  ['observe-removal', d => ({ ...d, machineHolders: [...d.machineHolders, { task: 'unrelated' }] })],
  ['observe-removal', d => ({ ...d, machineHolders: [{ ...d.machineHolders[0], run: 'other-run' }] })],
  ['observe-removal', d => ({ ...d, machineHolders: [{ ...d.machineHolders[0], machine: 'other-machine' }] })],
  ['observe-removal', d => ({ ...d, machineHolders: [{ ...d.machineHolders[0], holderId: 'replacement-holder' }] })],
  ['confirmed-release', d => ({ ...d, recheckedUnderFixtureLock: false })],
  ['confirmed-release', d => ({ ...d, absentBeforeMutation: false })],
  ['confirmed-release', d => ({ ...d, machineHoldersBeforeMutation: undefined })],
  ['confirmed-release', d => ({ ...d, machineHoldersBeforeMutation: [...d.machineHoldersBeforeMutation, { task: 'new-holder' }] })],
]) {
  test(`rejects unsafe or uncorrelated ${phase} evidence [${modify}]`, async () => {
    const f = fixture((action, data) => action === phase ? modify(data) : data);
    await assert.rejects(acceptance(f.call, invocation));
    if (phase !== 'confirmed-release') assert.ok(!f.calls.includes('confirmed-release'));
    assert.ok(!f.calls.includes('completion'));
    assert.equal(f.calls.at(-1), 'cleanup');
  });
}

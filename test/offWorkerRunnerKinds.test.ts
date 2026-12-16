import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OFF_WORKER_RUNNER_KINDS, runsOffWorker } from '../packages/core/src/agents/runtime/runtimeSelection.js';

// Status, health hints, package profiles and Pi discovery all ask "does this runner run off the
// worker's Docker daemon?". They once kept their own lists, which disagreed about `plugin` and
// `ephemeral` runners; this pins the one list they now share.
test('every runner kind but Docker runs off the worker: sandboxes, enrolled runners and provider-backed machines', () => {
    for (const kind of ['sprites', 'fly-machines', 'remote', 'ephemeral', 'plugin']) assert.equal(runsOffWorker(kind), true, kind);
    assert.equal(runsOffWorker('docker'), false);
    assert.equal(runsOffWorker(undefined), false, 'an unresolved runtime is not treated as remote');
    assert.equal(runsOffWorker('flym4'), false, 'callers pass a kind, never a runner id');
    assert.equal(OFF_WORKER_RUNNER_KINDS.size, 5);
});

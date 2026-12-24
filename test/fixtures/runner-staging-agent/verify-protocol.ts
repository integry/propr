import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createInProcessRunnerChannelPair, type RunnerRunSpec } from '@propr/shared';
import { ProprRunner } from '../../../packages/cli/src/runner/runner.js';
import { ProcessRunnerBackend } from '../../../packages/cli/src/runner/processBackend.js';
import { TestInstance } from '../../../packages/cli/src/runner/testing/testInstance.js';
import { waitForExit } from '../../../packages/cli/src/runner/testing/runnerAcceptance.js';

// The real runner protocol drives a real local process; no Docker, image
// transport, external service, credentials, worker intake, or provider CLI.
for (const op of ['complete', 'hold'] as const) {
  test(`runner protocol starts, observes and removes the real fixture (${op})`, { timeout: 15_000 }, async () => {
    assert.equal(process.platform, 'linux');
    assert.notEqual(process.getuid?.(), 0, 'use an unprivileged Linux test account');
    const runId = 'runner-e2e-' + randomUUID().replaceAll('-', '');
    const stateDir = await mkdtemp(join(tmpdir(), 'propr-fixture-protocol-'));
    const backend = new ProcessRunnerBackend();
    const runner = new ProprRunner({ runnerId: 'staging-fixture-test', instanceHash: 'isolated-local-fixture',
      stateDir, backend, sampleIntervalMs: 0, log: () => undefined });
    const channels = createInProcessRunnerChannelPair();
    const instance = new TestInstance(channels.instance);
    try {
      await runner.start();
      await runner.connect(channels.runner);
      await instance.hello;
      const spec: RunnerRunSpec = {
        // ProcessRunnerBackend uses the current host executable and never pulls.
        profile: { image: 'fixture-local' }, name: runId, pull: 'never',
        entrypoint: process.execPath, args: [fileURLToPath(new URL('fixture.mjs', import.meta.url)), op],
        stdin: false, workdir: stateDir, workspace: { mode: 'none' },
        env: Object.entries({ PROPR_STAGING_FIXTURE_ENABLE: '1', PROPR_STAGING_FIXTURE_REPO: 'integry/propr-test',
          PROPR_STAGING_FIXTURE_RUN: runId }).map(([name,value], order) => ({ name, value, order })),
        mounts: [], envFiles: [],
        // The direct process backend cannot configure Docker networking. This
        // does not exercise the staging Docker network policy.
        network: { mode: 'bridge', name: 'bridge' },
        security: { noNewPrivileges: true, securityOpts: [], capAdd: [], capDrop: [], readOnlyRootFilesystem: true },
        labels: {},
      };
      await instance.request<'start'>({ op: 'start', runId, spec, files: [], leaseMs: 10_000 });
      const line = `runner-staging-fixture ${op === 'hold' ? 'holding' : 'complete'} ${runId}\n`;
      await instance.waitFor(() => instance.output(runId).includes(line), 5_000, 'fixture output');
      if (op === 'complete') assert.equal(await waitForExit(instance, runId, 5_000), 0);
      else assert.equal((await backend.list())[0]?.running, true);
      assert.deepEqual(await instance.request<'remove'>({ op: 'remove', runId }), { removed: true });
      assert.deepEqual(await backend.list(), []);
      assert.deepEqual(instance.violations, []);
    } finally {
      channels.instance.close('test finished');
      try { await runner.shutdown(); }
      finally { await rm(stateDir, { recursive: true, force: true }); }
    }
  });
}

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const fixture = fileURLToPath(new URL('fixture.mjs', import.meta.url));
const run = 'runner-e2e-' + 'b'.repeat(32);
const env = { PROPR_STAGING_FIXTURE_ENABLE: '1',
  PROPR_STAGING_FIXTURE_REPO: 'integry/propr-test', PROPR_STAGING_FIXTURE_RUN: run };

function call(args, invocationEnv = env) {
  const result = spawnSync(process.execPath, [fixture, ...args], {
    env: invocationEnv, timeout: 2_000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

test('the fixture performs its real completion mode without provider or GitHub credentials', () => {
  assert.deepEqual(call(['complete']), [0, `runner-staging-fixture complete ${run}\n`, '']);
});

test('refuses missing opt-in, wrong scope, malformed nonce, or non-fixture command', () => {
  for (const [args, supplied] of [
    [[], env], [['complete', 'extra'], env], [['exec'], env], [['complete'], {}],
    [['complete'], { ...env, PROPR_STAGING_FIXTURE_ENABLE: 'true' }],
    [['complete'], { ...env, PROPR_STAGING_FIXTURE_REPO: 'integry/propr' }],
    [['complete'], { ...env, PROPR_STAGING_FIXTURE_RUN: run + '\n' }],
    [['complete'], { ...env, PROPR_STAGING_FIXTURE_RUN: 'runner-e2e-' + 'B'.repeat(32) }],
    [['hold'], { ...env, PROPR_STAGING_FIXTURE_RUN: run.slice(0, -1) }],
  ]) assert.deepEqual(call(args, supplied), [64, '', '']);
});

for (const [signal, status] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`held execution stays live after its start marker and yields nonzero on ${signal}`, { timeout: 5_000 }, async () => {
    const child = spawn(process.execPath, [fixture, 'hold'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 4_000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    try {
      let output = '';
      for await (const chunk of child.stdout) {
        output += chunk.toString();
        if (output.includes('\n')) break;
      }
      assert.equal(output, `runner-staging-fixture holding ${run}\n`);
      await delay(50);
      assert.equal(child.exitCode, null, 'the genuine process remains live after startup');
      assert.equal(child.signalCode, null);
      child.kill(signal);
      assert.deepEqual(await closed, [status, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });
}

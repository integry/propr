import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { planRun, unitKey } from '../scripts/run-test-suite.mjs';
import { readNightlyChecks, classifyNightly, nightlyArtifactName } from '../apps/desktop/scripts/nightly-native-bundle.mjs';
import { collectFailures, nightlyOutcome } from '../scripts/nightly-health-issue.mjs';

const workflow = parse(readFileSync(new URL('../.github/workflows/test-nightly.yml', import.meta.url), 'utf8'));
const jobs = workflow.jobs;
const full = jobs['full-tests'];
const live = jobs['e2e-tests'];
const step = (job, id) => job.steps.find(s => s.id === id);
const clocks = [
  { job: full, id: 'full_tests', filename: 'test_output.txt', deadline: 'PROPR_FULL_DEADLINE_SECONDS', scale: 1000, minutes: 180 },
  { job: live, id: 'e2e_tests', filename: 'e2e_output.txt', deadline: 'PROPR_E2E_DEADLINE_EPOCH_MS', scale: 1, minutes: 110 },
];
function assertClockDeadline(ms, before, after, minutes) {
  // date +%s truncates a sample taken during the child process, not at before.
  assert.ok(Number.isSafeInteger(ms) && ms % 1000 === 0);
  assert.ok(ms >= Math.floor(before / 1000) * 1000 + minutes * 60_000);
  assert.ok(ms <= Math.floor(after / 1000) * 1000 + minutes * 60_000);
}
// Evaluate this workflow's actual expressions with Actions-style status functions.
function evaluate(expression, { needs = {}, steps = {}, success = true, cancelled = false } = {}) {
  const js = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/needs\.([\w-]+)/g, (_, id) => `needs[${JSON.stringify(id)}]`);
  return Function('needs', 'steps', 'success', 'cancelled', `return (${js});`)(needs, steps, () => success, () => cancelled);
}
const green = () => ({
  'full-tests': { result: 'success', outputs: { full_tests: 'success' } },
  'e2e-tests': { result: 'success', outputs: { e2e_config: 'success', e2e_tests: 'success' } },
  'native-electron': { result: 'success' },
  'credential-broker': { result: 'success' },
  'desktop-package': { result: 'success' },
  'desktop-connect': { result: 'success' },
});

test('live execution requires the entire prerequisite job and canonical suite output to succeed', () => {
  assert.deepEqual(live.needs, ['full-tests', 'credential-broker']);
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    for (const outcome of ['success', 'failure', 'cancelled', 'skipped', '']) {
      for (const broker of ['success', 'failure', 'cancelled', 'skipped', undefined]) {
        const needs = { 'full-tests': { result, outputs: { full_tests: outcome } }, 'credential-broker': { result: broker } };
        assert.equal(evaluate(live.if, { needs }), result === 'success' && outcome === 'success' && broker === 'success');
        assert.equal(evaluate(live.if, { needs, success: false }), false);
      }
    }
  }
  for (const outcome of ['success', 'failure', 'skipped', 'cancelled']) {
    assert.equal(evaluate(step(live, 'e2e_tests').if, { steps: { e2e_config: { outcome } } }), outcome === 'success');
  }
  assert.equal(step(full, 'full_tests').env.PROPR_REQUIRE_REDIS_INTEGRATION, '1');
  assert.ok(full.steps.find(s => s.id === 'redis').run.endsWith(' start'));
  assert.equal(full.steps.find(s => s.name === 'Stop isolated Redis').if, 'always()');
  assert.equal(full.steps.filter(s => s.run?.includes('npm run test:full:prepared')).length, 1);
  assert.ok(!live.steps.some(s => /test:full|ci-redis|setup.sh/.test(s.run ?? '')));
  for (const job of [full, live]) {
    for (const [id, expression] of Object.entries(job.outputs)) {
      for (const outcome of ['success', 'failure', 'skipped', 'cancelled']) {
        assert.equal(evaluate(expression, { steps: { [id]: { outcome } } }), outcome);
      }
    }
  }
});

test("only the scheduled E2E job uses the checkout's stock model matrix policy", () => {
  const policy = step(live, 'e2e_tests').env.PROPR_E2E_MODEL_MATRIX_SCOPE.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const forEvent = Function('github', `return (${policy});`);
  assert.equal(forEvent({ event_name: 'schedule' }), 'stock-checkout');
  assert.equal(forEvent({ event_name: 'workflow_dispatch' }), 'live-catalog');
  assert.equal(step(full, 'full_tests').env.PROPR_E2E_MODEL_MATRIX_SCOPE, undefined);
});

test('each clock is bounded independently; pipeline failures preserve status and terminal output', () => {
  const root = mkdtempSync(join(tmpdir(), 'nightly-contract-'));
  try {
    // Execute the actual steps under the explicit Actions bash shell with a fake npm.
    writeFileSync(join(root, 'npm'), '#!/bin/sh\necho "terminal TAP: failed"\nexit 7\n', { mode: 0o755 });
    for (const { job, id, filename, deadline, scale, minutes } of clocks) {
      const envFile = join(root, 'env');
      writeFileSync(envFile, '');
      const before = Date.now();
      const clock = spawnSync('bash', ['-e', '-c', job.steps[0].run], { env: { ...process.env, GITHUB_ENV: envFile } });
      const after = Date.now();
      assert.equal(clock.status, 0);
      const value = readFileSync(envFile, 'utf8').trim().split('=')[1];
      const ms = Number(value) * scale;
      assertClockDeadline(ms, before, after, minutes);
      assert.equal(job['timeout-minutes'], minutes + 10);
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(job, id).run], {
        cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}`, [deadline]: value, GITHUB_OUTPUT: join(root, 'output') },
      });
      assert.equal(result.status, 7, result.stderr);
      assert.match(readFileSync(join(root, filename), 'utf8'), /terminal TAP: failed/);
      assert.match(readFileSync(join(root, 'output'), 'utf8'), /result=failure/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('both clock contracts accept second-boundary samples and reject out-of-bracket deadlines', () => {
  const root = mkdtempSync(join(tmpdir(), 'nightly-clock-boundary-'));
  try {
    writeFileSync(join(root, 'date'), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "+%s" ] || exit 1\nprintf "%s\\n" "$SAMPLE_SECONDS"\n', { mode: 0o755 });
    // Model a spawn spanning 1000.999s to 1001.001s without wall-clock sleeps.
    const before = 1_000_999;
    const after = 1_001_001;
    for (const { job, deadline, scale, minutes } of clocks) {
      for (const sampleSeconds of [1000, 1001]) {
        const envFile = join(root, 'env');
        writeFileSync(envFile, '');
        const clock = spawnSync('bash', ['-e', '-c', job.steps[0].run], {
          encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}`, SAMPLE_SECONDS: String(sampleSeconds), GITHUB_ENV: envFile },
        });
        assert.equal(clock.status, 0, clock.stderr);
        const ms = (sampleSeconds + minutes * 60) * 1000;
        assert.equal(readFileSync(envFile, 'utf8').trim(), `${deadline}=${ms / scale}`);
        assertClockDeadline(ms, before, after, minutes);
        if (sampleSeconds === 1001) {
          assert.ok(ms - before > minutes * 60_000, 'the old upper bound rejects this valid boundary sample');
        }
      }
      for (const outside of [999, 1002]) {
        assert.throws(() => assertClockDeadline((outside + minutes * 60) * 1000, before, after, minutes), assert.AssertionError);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('nightly configuration rejects task budgets that cannot fit both model phases', () => {
  for (const value of ['1800000', '1500000', '0', '-1', '3600000', 'invalid']) {
    const result = spawnSync('bash', ['-e', '-c', step(live, 'e2e_config').run], {
      env: { ...process.env, PROPR_E2E_MODEL_TASK_TIMEOUT_MS: value, PROPR_E2E_API_URL: 'test', PROPR_E2E_TOKEN: 'test', PROPR_E2E_REPO: 'test' },
    });
    assert.equal(result.status, ['1800000', '1500000'].includes(value) ? 0 : 1);
  }
});

test('both consumers observe both jobs; every missing or non-success result blocks all-checks-passed', () => {
  for (const id of ['desktop-nightly-download', 'nightly-health']) {
    for (const dependency of ['full-tests', 'e2e-tests', 'credential-broker']) assert.ok(jobs[id].needs.includes(dependency));
  }
  for (const job of ['full-tests', 'e2e-tests']) {
    for (const field of ['result', ...Object.keys(jobs[job].outputs)]) {
      for (const outcome of ['failure', 'cancelled', 'skipped', undefined]) {
        const needs = green();
        if (field === 'result') needs[job].result = outcome;
        else needs[job].outputs[field] = outcome;
        const status = classifyNightly(readNightlyChecks(needs));
        assert.equal(status.releaseValidationCandidate, false);
        assert.match(nightlyArtifactName({ version: '1.0.0', sourceSha: 'a'.repeat(40), runId: 1, runAttempt: 1, nightly: status.nightly }), /packaging-only$/);
        if (field === 'result') assert.equal(nightlyOutcome(needs), outcome === 'failure' ? 'failure' : 'unknown');
      }
    }
  }
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
    const needs = green();
    needs['credential-broker'].result = result;
    assert.equal(classifyNightly(readNightlyChecks(needs)).releaseValidationCandidate, false);
    assert.equal(nightlyOutcome(needs), result === 'failure' ? 'failure' : 'unknown');
  }
  assert.equal(classifyNightly(readNightlyChecks(green())).nightly, 'passed');
});

test('health selects each failed job artifact and falls back to logs for configuration or setup failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nightly-diagnostics-'));
  try {
    const suiteNames = JSON.parse(jobs['nightly-health'].steps.at(-1).env.NIGHTLY_SUITE_JOBS);
    const download = jobs['nightly-health'].steps.find(s => s.uses?.startsWith('actions/download-artifact'));
    assert.equal(download.with['merge-multiple'], true);
    for (const [id, name] of Object.entries(suiteNames)) {
      const upload = jobs[id].steps.find(s => s.uses?.startsWith('actions/upload-artifact'));
      assert.ok(upload.with.name.startsWith(download.with.pattern.slice(0, -1)));
      writeFileSync(join(root, upload.with.path), `${id} diagnostic`);
      for (const output of [...Object.keys(jobs[id].outputs), 'setup']) {
        const calls = [];
        const github = {
          paginate: async () => [{ id: 1, name, conclusion: 'failure', steps: [] }],
          rest: { actions: { listJobsForWorkflowRunAttempt() {}, downloadJobLogsForWorkflowRun: async () => { calls.push(1); return { data: 'job log failure' }; } } },
        };
        const [failure] = await collectFailures({ github, diagnosticsDir: root, suiteJobs: { [name]: { [output]: 'failure' } } });
        assert.equal(failure.excerpt, ['setup', 'e2e_config'].includes(output) ? 'job log failure' : `${id} diagnostic`);
        assert.equal(calls.length, ['setup', 'e2e_config'].includes(output) ? 1 : 0);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('canonical full discovery runs each unit once and keeps live tests separate', () => {
  const plan = planRun();
  const keys = plan.units.map(unitKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.some(key => key.includes('nightlyWorkflowContract.test.mjs')));
  assert.ok(!keys.some(key => key.endsWith('/e2e.test.ts')));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['test:full:prepared'], 'npm run test:server');
  assert.equal(pkg.scripts['test:server'], 'node scripts/run-test-suite.mjs');
  assert.equal(pkg.scripts['test:e2e'], 'npx tsx --test test/e2e.test.ts');
  for (const job of [full, live]) {
    const outcomes = Object.fromEntries(Object.keys(job.outputs).map(id => [id, { outcome: 'success' }]));
    const gate = job.steps.find(s => s.name === 'Fail Job');
    assert.equal(evaluate(gate.if, { steps: outcomes }), false);
    for (const id of Object.keys(outcomes)) {
      assert.equal(evaluate(gate.if, { steps: { ...outcomes, [id]: { outcome: 'failure' } } }), true);
    }
  }
});

test('nightly moves exactly one unit to a blocking hosted non-root job', () => {
  const broker = jobs['credential-broker'];
  const command = broker.steps.at(-1);
  const relocatedFile = step(full, 'full_tests').env.PROPR_TEST_SUITE_RELOCATED_FILE;
  assert.equal(broker['runs-on'], 'ubuntu-24.04');
  assert.equal(command['continue-on-error'], undefined);
  assert.match(command.run, /^test "\$\(id -u\)" -ne 0\n/m);
  const [, hostedFile] = command.run.trim().split('\n').at(-1).match(/^node scripts\/run-test-suite\.mjs (\S+)$/);
  assert.equal(hostedFile, relocatedFile);
  const allKeys = planRun().units.map(unitKey);
  const selfHosted = planRun({ relocatedFile }).units.map(unitKey);
  const hosted = planRun({ requestedFiles: [hostedFile] }).units.map(unitKey);
  assert.deepEqual(hosted, [`file:${relocatedFile}`]);
  assert.deepEqual(selfHosted, allKeys.filter(key => key !== hosted[0]));
  assert.throws(() => planRun({ relocatedFile: 'missing.test.ts' }), /one discovered test file/);
  assert.throws(() => planRun({ relocatedFile, requestedFiles: [hostedFile] }), /unsharded full-suite discovery/);
  assert.throws(() => planRun({ relocatedFile, shard: { index: 1, count: 2 } }), /unsharded full-suite discovery/);
});

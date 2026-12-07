import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parse } from 'yaml';
import {
  DEV_TAG_RETENTION, combineCi, decideDevBuild, devImageTags, lastDevSha, selectDevTagsToPrune, summarizeCi, verifyLocalImages,
} from '../scripts/dev-images.mjs';

const workflow = parse(readFileSync('.github/workflows/dev-images.yml', 'utf8'));
const { jobs } = workflow;
const sha = character => character.repeat(40);
const digest = character => `sha256:${character.repeat(64)}`;
const HEAD = sha('a');
const steps = job => jobs[job].steps;
const run = job => steps(job).map(step => step.run ?? '').join('\n');

describe('Dev Images workflow', () => {
  test('runs nightly or on dispatch, never on push, one run at a time', () => {
    assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch']);
    assert.equal(workflow.on.schedule.length, 1, 'at most once a day');
    assert.match(workflow.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.equal(workflow.concurrency['cancel-in-progress'], false);
  });

  test('builds only when the gate decides to publish, and prunes after a publish', () => {
    assert.equal(jobs.build.needs, 'gate');
    assert.equal(jobs.build.if, "needs.gate.outputs.publish == 'true'");
    assert.equal(jobs.prune.needs, 'build');
    assert.match(run('gate'), /node scripts\/dev-images\.mjs gate/);
    assert.deepEqual(jobs.gate.outputs.publish, '${{ steps.gate.outputs.publish }}');
  });

  test('reuses the preview runtime build and smoke steps, linux/amd64 only, with dev build metadata', () => {
    const build = steps('build').find(step => /build-images\.sh/.test(step.run ?? ''));
    assert.match(build.run, /--sha-only --only app,ui,agent --platform linux\/amd64/);
    assert.equal(build.env.BUILD_CHANNEL, 'dev');
    assert.equal(build.env.GIT_SHA, '${{ needs.gate.outputs.source_revision }}');
    assert.equal(build.env.BUILD_DATE, '${{ needs.gate.outputs.build_date }}');
    assert.match(run('build'), /smoke-test-preview-runtime-images\.sh/);
    assert.match(run('build'), /smoke-test-preview-agent-image\.sh/);
    assert.match(run('build'), /dev-images\.mjs verify-local/);
    assert.doesNotMatch(run('build'), /:latest|--promote-latest|--push/, 'never publishes release or latest tags');
  });

  test('logs in to Docker Hub only after the build and smoke tests', () => {
    const names = steps('build').map(step => step.name);
    const login = names.findIndex(name => /Authenticate/.test(name));
    assert.ok(login > names.findIndex(name => /agent smoke/.test(name)));
    assert.ok(login > names.findIndex(name => /app\/UI smoke/.test(name)));
    assert.ok(steps('build').slice(0, login).every(step => !JSON.stringify(step).includes('secrets.')));
  });

  test('prunes app and agent with a 7-tag retention', () => {
    assert.deepEqual(jobs.prune.strategy.matrix.repository, ['app', 'agent']);
    assert.match(run('prune'), /--keep 7/);
    assert.equal(DEV_TAG_RETENTION, 7);
  });
});

describe('gate', () => {
  test('skips when main is unchanged since the last dev build', () => {
    const decision = decideDevBuild({ headSha: HEAD, lastDevSha: HEAD, ci: 'success' });
    assert.equal(decision.publish, false);
    assert.match(decision.reason, /unchanged/);
  });

  test('skips when CI is red, pending or missing', () => {
    for (const ci of ['failure', 'pending', 'none']) {
      assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: sha('b'), ci }).publish, false, ci);
    }
  });

  test('publishes when main moved and CI is green, including the first build', () => {
    assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: sha('b'), ci: 'success' }).publish, true);
    assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: undefined, ci: 'success' }).publish, true);
  });

  test('reads CI from check runs and statuses, ignoring its own runs', () => {
    const green = { name: 'Build Check', status: 'completed', conclusion: 'success' };
    assert.equal(summarizeCi({ checkRuns: [green] }), 'success');
    assert.equal(summarizeCi({ checkRuns: [green, { name: 'Tests', status: 'completed', conclusion: 'failure' }] }), 'failure');
    assert.equal(summarizeCi({ checkRuns: [green, { name: 'Tests', status: 'in_progress', conclusion: null }] }), 'pending');
    assert.equal(summarizeCi({ checkRuns: [green, { name: 'Build and publish dev images', status: 'completed', conclusion: 'failure' }] },
      { ignore: ['Build and publish dev images'] }), 'success');
    assert.equal(summarizeCi({ statuses: [{ context: 'ci', state: 'error' }] }), 'failure');
    assert.equal(summarizeCi({}), 'none');
    assert.equal(combineCi(['success', 'failure']), 'failure');
    assert.equal(combineCi(['none', 'success']), 'success');
  });

  test('the last dev build is the dev-<sha> the moving dev tag points at', () => {
    const tags = [
      { name: 'dev', digest: digest('1') },
      { name: `dev-${sha('b')}`, digest: digest('2'), last_updated: '2026-12-07T03:40:00Z' },
      { name: `dev-${sha('c')}`, digest: digest('1'), last_updated: '2026-12-06T03:40:00Z' },
    ];
    assert.equal(lastDevSha(tags), sha('c'));
    assert.equal(lastDevSha(tags.slice(1)), sha('b'));
    assert.equal(lastDevSha([]), undefined);
  });
});

describe('tags', () => {
  test('produces dev-<full sha> and dev for app and agent, immutable tags first', () => {
    assert.deepEqual(devImageTags(HEAD).map(tag => tag.target), [
      `docker.io/propr/agent:dev-${HEAD}`,
      `docker.io/propr/app:dev-${HEAD}`,
      'docker.io/propr/agent:dev',
      'docker.io/propr/app:dev',
    ]);
    assert.deepEqual([...new Set(devImageTags(HEAD).map(tag => tag.source))], [`propr/agent:${HEAD}`, `propr/app:${HEAD}`]);
    assert.throws(() => devImageTags('abc1234'), /full lowercase commit SHA/);
  });

  test('the app image must record the dev channel, commit and date', () => {
    const labels = { 'org.opencontainers.image.revision': HEAD, 'org.opencontainers.image.source': 'https://github.com/integry/propr' };
    const app = env => ({ Os: 'linux', Architecture: 'amd64', Id: digest('9'), Config: { Labels: labels, Env: env } });
    const cliLabels = ['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'pi'].map(cli => `dev.propr.agent.${cli}.version`);
    const agent = { Os: 'linux', Architecture: 'amd64', Id: digest('8'), Config: { Labels: {
      ...labels, 'dev.propr.agent-bundle': 'true', 'dev.propr.agent-tank.version': '0.10.0',
      ...Object.fromEntries(cliLabels.map(label => [label, '1.0.0'])),
    } } };
    const inspect = env => image => image.startsWith('propr/app') ? app(env) : agent;
    assert.throws(() => verifyLocalImages(HEAD, inspect([`PROPR_BUILD_SHA=${HEAD}`])), /dev channel/);
    assert.throws(() => verifyLocalImages(HEAD, inspect(['PROPR_BUILD_CHANNEL=dev', `PROPR_BUILD_SHA=${sha('b')}`, 'PROPR_BUILD_DATE=x'])), /dev channel/);
    assert.deepEqual(verifyLocalImages(HEAD, inspect([`PROPR_BUILD_SHA=${HEAD}`, 'PROPR_BUILD_CHANNEL=dev', 'PROPR_BUILD_DATE=2026-12-07T01:00:00Z'])),
      { PROPR_BUILD_SHA: HEAD, PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_DATE: '2026-12-07T01:00:00Z' });
  });
});

describe('pruning', () => {
  const builds = count => Array.from({ length: count }, (_, index) => ({
    name: `dev-${index.toString(16).padStart(40, '0')}`,
    digest: digest(index.toString(16).slice(-1)),
    last_updated: new Date(Date.UTC(2026, 11, 1 + index)).toISOString(),
  }));

  test('keeps the newest 7 dev-<sha> tags', () => {
    const tags = builds(10);
    const doomed = selectDevTagsToPrune(tags, 7);
    assert.deepEqual(doomed, tags.slice(0, 3).map(tag => tag.name).reverse());
    assert.deepEqual(selectDevTagsToPrune(builds(7), 7), []);
  });

  test('never deletes dev, other tags, or the build dev points at', () => {
    const tags = [...builds(9), { name: 'dev', digest: digest('0') }, { name: '0.9.4' }, { name: 'dev-short' }];
    const doomed = selectDevTagsToPrune(tags, 7);
    assert.deepEqual(doomed, [builds(9)[1].name]);
    assert.ok(!doomed.includes('dev'));
    assert.throws(() => selectDevTagsToPrune(tags, 0), /positive integer/);
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  DEV_TAGS_KEPT,
  DEV_WORKFLOW_NAME,
  classifyCi,
  decideDevBuild,
  devImageTags,
  lastDevBuildSha,
  pruneDevTags,
  selectDevTagsToPrune,
} from '../scripts/dev-app-image.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const workflow = parse(read('.github/workflows/dev-app-image.yml'));
const sha = n => n.toString(16).padStart(40, '0');
const HEAD = 'a'.repeat(40);
const run = (name, status, conclusion, extra = {}) => ({ name, workflow_id: name, status, conclusion, run_attempt: 1, created_at: '2026-12-09T00:00:00Z', ...extra });

test('skips when main is unchanged since the last dev build', () => {
  const decision = decideDevBuild({ headSha: HEAD, lastDevSha: HEAD, ci: 'green' });
  assert.equal(decision.publish, false);
  assert.match(decision.reason, /unchanged/);
  // A manual dispatch can force a rebuild of an unchanged head, on green CI only.
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: HEAD, ci: 'green', force: true }).publish, true);
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: HEAD, ci: 'red', force: true }).publish, false);
});

test('skips when CI on the new head is red, still running, or never ran', () => {
  for (const ci of ['red', 'pending', 'none']) {
    const decision = decideDevBuild({ headSha: HEAD, lastDevSha: sha(1), ci });
    assert.equal(decision.publish, false, ci);
    assert.match(decision.reason, /CI on aaaaaaa/);
  }
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: sha(1), ci: 'green' }).publish, true);
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: null, ci: 'green' }).publish, true);
  assert.equal(decideDevBuild({ headSha: 'main', lastDevSha: null, ci: 'green' }).publish, false);
});

test('CI is green only when every push run on the commit passed, ignoring this workflow', () => {
  assert.equal(classifyCi([]), 'none');
  assert.equal(classifyCi([run(DEV_WORKFLOW_NAME, 'completed', 'failure')]), 'none');
  assert.equal(classifyCi([run('CodeQL', 'completed', 'success'), run('Desktop', 'completed', 'skipped')]), 'green');
  assert.equal(classifyCi([run('CodeQL', 'completed', 'success'), run('Desktop', 'in_progress', null)]), 'pending');
  assert.equal(classifyCi([run('CodeQL', 'completed', 'failure'), run('Desktop', 'in_progress', null)]), 'red');
  assert.equal(classifyCi([run('CodeQL', 'completed', 'cancelled')]), 'red');
  // A successful re-run replaces the failed attempt.
  assert.equal(classifyCi([
    run('CodeQL', 'completed', 'failure'),
    run('CodeQL', 'completed', 'success', { run_attempt: 2, created_at: '2026-12-09T01:00:00Z' }),
  ]), 'green');
});

test('a build publishes dev-<full sha> and the moving dev tag of propr/app only', () => {
  assert.deepEqual(devImageTags(HEAD), [`docker.io/propr/app:dev-${HEAD}`, 'docker.io/propr/app:dev']);
  assert.throws(() => devImageTags('abc1234'), /full lowercase 40-character/);
});

test('the last dev build is the dev-<sha> tag that shares the moving tag\'s digest', () => {
  const tags = [
    { name: 'dev', digest: 'sha256:2' },
    { name: `dev-${sha(1)}`, digest: 'sha256:1' },
    { name: `dev-${sha(2)}`, digest: 'sha256:2' },
  ];
  assert.equal(lastDevBuildSha(tags), sha(2));
  assert.equal(lastDevBuildSha(tags.slice(1)), null);
});

const tenTags = () => {
  const tags = Array.from({ length: 10 }, (_, index) => ({
    name: `dev-${sha(index + 1)}`, digest: `sha256:${index + 1}`, last_updated: new Date(Date.UTC(2026, 11, index + 1)).toISOString(),
  }));
  return [{ name: 'dev', digest: 'sha256:10', last_updated: '2026-12-10T00:00:00Z' }, ...tags];
};

test('pruning keeps the newest 7 dev tags and never touches dev itself', () => {
  assert.equal(DEV_TAGS_KEPT, 7);
  const doomed = selectDevTagsToPrune(tenTags());
  assert.deepEqual(doomed, [`dev-${sha(3)}`, `dev-${sha(2)}`, `dev-${sha(1)}`]);
  assert.ok(!doomed.includes('dev'));
  assert.deepEqual(selectDevTagsToPrune(tenTags().slice(0, 8)), []);
  // The build dev names is kept even when it is not among the newest pushes.
  const tags = tenTags();
  tags[0].digest = 'sha256:1';
  assert.ok(!selectDevTagsToPrune(tags).includes(`dev-${sha(1)}`));
});

test('prune deletes only the selected dev-<sha> tags through the Docker Hub API', async () => {
  const deleted = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/users/login')) return Response.json({ token: 'jwt' });
    if (init.method === 'DELETE') {
      assert.equal(init.headers.Authorization, 'Bearer jwt');
      deleted.push(url.split('/tags/')[1].replace(/\/$/, ''));
      return new Response(null, { status: 204 });
    }
    return Response.json({ results: [...tenTags(), { name: '0.9.4' }, { name: 'latest' }], next: null });
  };
  const pruned = await pruneDevTags({ fetchImpl, username: 'u', password: 'p', log: () => undefined });
  assert.deepEqual(deleted, pruned);
  assert.equal(pruned.length, 3);
  await assert.rejects(pruneDevTags({ fetchImpl }), /DOCKERHUB_USERNAME/);
});

test('the workflow runs nightly and on dispatch, and publishes only after decide says so', () => {
  assert.equal(workflow.name, DEV_WORKFLOW_NAME);
  assert.ok(workflow.on.schedule.length === 1, 'one scheduled run a day');
  assert.match(workflow.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  assert.ok('workflow_dispatch' in workflow.on);
  assert.match(workflow.jobs.decide.if, /refs\/heads\/main/);
  assert.equal(workflow.jobs.publish.if, "needs.decide.outputs.publish == 'true'");
  assert.ok(workflow.jobs.decide.steps.some(step => /dev-app-image\.mjs decide/.test(step.run ?? '')));
});

test('the workflow reuses the release build for the app image only, on linux/amd64, then prunes', () => {
  const steps = workflow.jobs.publish.steps;
  const build = steps.find(step => step.id === 'build');
  assert.match(build.run, /\.\/scripts\/build-images\.sh --sha-only --only app --platform linux\/amd64/);
  assert.equal(build.env.PROPR_BUILD_CHANNEL, 'dev');
  assert.match(build.run, /BUILD_DATE=/);
  const text = read('.github/workflows/dev-app-image.yml');
  assert.doesNotMatch(text, /--only [^\n]*agent|propr\/agent/);
  const push = steps.find(step => /docker push/.test(step.run ?? ''));
  assert.ok(push.run.indexOf('docker push "$IMMUTABLE"') < push.run.indexOf('docker push "$MOVING"'), 'dev-<sha> is pushed before dev moves');
  assert.ok(steps.findIndex(step => /dev-app-image\.mjs prune/.test(step.run ?? '')) > steps.indexOf(push));
});

test('the app image records the build channel, commit and date', () => {
  const dockerfile = read('docker/Dockerfile.app.prod');
  for (const name of ['PROPR_BUILD_CHANNEL', 'PROPR_BUILD_SHA', 'PROPR_BUILD_DATE']) {
    assert.match(dockerfile, new RegExp(`ARG ${name}`));
    assert.match(dockerfile, new RegExp(`${name}=\\$${name}`));
  }
  assert.match(dockerfile, /LABEL dev\.propr\.channel=\$PROPR_BUILD_CHANNEL/);
  const script = read('scripts/build-images.sh');
  assert.match(script, /"--build-arg" "PROPR_BUILD_CHANNEL=\$PROPR_BUILD_CHANNEL"/);
  assert.match(script, /"--build-arg" "PROPR_BUILD_SHA=\$GIT_SHA"/);
  assert.match(script, /"--build-arg" "PROPR_BUILD_DATE=\$BUILD_DATE"/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { promoteDevImages, stageDevImage } from '../scripts/publish-dev-images.mjs';
import {
  DEV_REPOSITORIES,
  DEV_TAGS_KEPT,
  DEV_WORKFLOW_NAME,
  classifyCommitCi,
  classifyPrChecks,
  classifyPushRuns,
  decideCommand,
  decideDevBuild,
  findMergedPullRequest,
  devImageTags,
  lastDevBuildAt,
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
  // Nothing overrides it: a manual dispatch never rebuilds an unchanged head.
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: HEAD, ci: 'green', force: true }).publish, false);
});

test('publishes at most one dev build a UTC day, even when main moved again', () => {
  const lastBuiltAt = '2026-12-10T05:41:00.000Z';
  // Main moved to a green commit the same day: a second (manual) run publishes nothing.
  const sameDay = decideDevBuild({ headSha: HEAD, lastDevSha: sha(1), lastBuiltAt, now: Date.parse('2026-12-10T21:00:00Z'), ci: 'green' });
  assert.equal(sameDay.publish, false);
  assert.match(sameDay.reason, /already published today/);
  // The next UTC day, the scheduled run publishes it, even under 24 hours later.
  assert.equal(decideDevBuild({ headSha: HEAD, lastDevSha: sha(1), lastBuiltAt, now: Date.parse('2026-12-11T05:30:00Z'), ci: 'green' }).publish, true);
});

test('the last publication is the newest push of any dev tag', () => {
  assert.equal(lastDevBuildAt([]), null);
  assert.equal(lastDevBuildAt([
    { name: 'dev', tag_last_pushed: '2026-12-09T05:41:00Z' },
    // A run that pushed its dev-<sha> but failed to move dev still published today.
    { name: `dev-${sha(2)}`, tag_last_pushed: '2026-12-10T05:40:00Z' },
    { name: `dev-${sha(1)}`, last_updated: '2026-12-08T05:40:00Z' },
    { name: '0.10.0', tag_last_pushed: '2026-12-10T23:00:00Z' },
  ]), '2026-12-10T05:40:00.000Z');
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

const PR_HEAD = 'b'.repeat(40);
const check = (name, status, conclusion) => ({ name, status, conclusion });
const mergedPr = (extra = {}) => ({ number: 4200, merged_at: '2026-12-09T12:00:00Z', merge_commit_sha: HEAD, head: { sha: PR_HEAD }, ...extra });

test('the head of main is judged by the merged PR that produced it', () => {
  assert.equal(findMergedPullRequest([mergedPr()], HEAD).number, 4200);
  // Not merged, or merged as another commit (a PR that only contains the commit): not the producer.
  assert.equal(findMergedPullRequest([mergedPr({ merged_at: null })], HEAD), null);
  assert.equal(findMergedPullRequest([mergedPr({ merge_commit_sha: sha(9) })], HEAD), null);
  assert.equal(findMergedPullRequest([], HEAD), null);
});

test('PR checks pass only when every check run completed with success, skipped or neutral', () => {
  assert.equal(classifyPrChecks([]), 'none');
  assert.equal(classifyPrChecks([check('test', 'completed', 'success'), check('e2e', 'completed', 'skipped'), check('lint', 'completed', 'neutral')]), 'green');
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required']) {
    assert.equal(classifyPrChecks([check('test', 'completed', 'success'), check('e2e', 'completed', conclusion)]), 'red', conclusion);
  }
  assert.equal(classifyPrChecks([check('test', 'completed', 'success'), check('e2e', 'in_progress', null)]), 'pending');
});

test('push runs on the head still count, ignoring this workflow and superseded cancelled runs', () => {
  assert.equal(classifyPushRuns([]), 'green');
  assert.equal(classifyPushRuns([run(DEV_WORKFLOW_NAME, 'completed', 'failure')]), 'green');
  assert.equal(classifyPushRuns([run('CodeQL', 'completed', 'success'), run('Docs', 'completed', 'skipped')]), 'green');
  assert.equal(classifyPushRuns([run('CodeQL', 'completed', 'success'), run('Docs', 'in_progress', null)]), 'pending');
  assert.equal(classifyPushRuns([run('CodeQL', 'completed', 'failure'), run('Docs', 'in_progress', null)]), 'red');
  assert.equal(classifyPushRuns([run('CodeQL', 'completed', 'cancelled')]), 'red');
  // A cancelled run is not red when a newer run of the same workflow on the commit succeeded.
  assert.equal(classifyPushRuns([
    run('CodeQL', 'completed', 'cancelled', { id: 1 }),
    run('CodeQL', 'completed', 'success', { id: 2, created_at: '2026-12-09T00:05:00Z' }),
  ]), 'green');
  // ...but it is when the newer run is the cancelled one.
  assert.equal(classifyPushRuns([
    run('CodeQL', 'completed', 'success', { id: 1 }),
    run('CodeQL', 'completed', 'cancelled', { id: 2, created_at: '2026-12-09T00:05:00Z' }),
  ]), 'red');
  // A successful re-run replaces the failed attempt.
  assert.equal(classifyPushRuns([
    run('CodeQL', 'completed', 'failure'),
    run('CodeQL', 'completed', 'success', { run_attempt: 2 }),
  ]), 'green');
});

test('commit CI combines the PR checks and the push runs', () => {
  const green = [check('test', 'completed', 'success')];
  const codeql = [run('CodeQL', 'completed', 'success')];
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: green, pushRuns: codeql }).state, 'green');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: green, pushRuns: [] }).state, 'green');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: [...green, check('e2e', 'completed', 'failure')], pushRuns: codeql }).state, 'red');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: green, pushRuns: [run('CodeQL', 'completed', 'failure')] }).state, 'red');
  assert.equal(classifyCommitCi({ pullRequest: null, prChecks: [], pushRuns: codeql }).state, 'none');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: [], pushRuns: codeql }).state, 'none');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: [check('test', 'queued', null)], pushRuns: codeql }).state, 'pending');
  assert.equal(classifyCommitCi({ pullRequest: mergedPr(), prChecks: green, pushRuns: [run('CodeQL', 'in_progress', null)] }).state, 'pending');
});

/** A fake GitHub and Docker Hub for `decide`: main moved from sha(1) to HEAD. */
function decideFetch({ pulls = [mergedPr()], checkPages = [[check('test', 'completed', 'success')]], pushRuns = [run('CodeQL', 'completed', 'success')], pushedAt } = {}) {
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    if (url.startsWith('https://hub.docker.com/')) {
      const pushed = pushedAt ? { tag_last_pushed: pushedAt } : {};
      return Response.json({ results: [{ name: 'dev', digest: 'sha256:1', ...pushed }, { name: `dev-${sha(1)}`, digest: 'sha256:1', ...pushed }], next: null });
    }
    if (url.includes('/actions/runs?')) return Response.json({ workflow_runs: pushRuns });
    if (url.includes(`/commits/${HEAD}/pulls`)) return Response.json(pulls);
    const page = /\/commits\/([0-9a-f]{40})\/check-runs\?.*page=(\d+)/.exec(url);
    if (page) {
      assert.equal(page[1], PR_HEAD, 'the checks are read on the PR head, not on main');
      const total = checkPages.flat().length;
      return Response.json({ total_count: total, check_runs: checkPages[Number(page[2]) - 1] ?? [] });
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, requested };
}
const decideEnv = { HEAD_SHA: HEAD, GITHUB_REPOSITORY: 'integry/propr', GITHUB_TOKEN: 't' };

test('decide publishes when the PR that produced the head passed every check', async () => {
  const many = Array.from({ length: 100 }, (_, index) => check(`job ${index}`, 'completed', 'success'));
  const { fetchImpl, requested } = decideFetch({ checkPages: [many, [check('last', 'completed', 'skipped')]] });
  const decision = await decideCommand({ fetchImpl, env: decideEnv });
  assert.equal(decision.publish, true, decision.reason);
  assert.equal(decision.sha, HEAD);
  assert.match(decision.reason, /#4200 passed CI/);
  assert.equal(requested.filter(url => url.includes('/check-runs')).length, 2, 'check runs are paginated');
});

test('decide publishes nothing on a repeated same-day dispatch, though main moved to a green commit', async () => {
  const { fetchImpl } = decideFetch({ pushedAt: '2026-12-10T05:41:00Z' });
  const env = { ...decideEnv, FORCE: 'true' };
  const sameDay = await decideCommand({ fetchImpl, env, now: () => Date.parse('2026-12-10T14:00:00Z') });
  assert.equal(sameDay.publish, false);
  assert.match(sameDay.reason, /already published today/);
  const later = await decideCommand({ fetchImpl, env, now: () => Date.parse('2026-12-10T23:59:00Z') });
  assert.equal(later.publish, false);
  const nextDay = await decideCommand({ fetchImpl, env, now: () => Date.parse('2026-12-11T00:01:00Z') });
  assert.equal(nextDay.publish, true, nextDay.reason);
});

test('decide skips when one PR check failed, even on its second page', async () => {
  const many = Array.from({ length: 100 }, (_, index) => check(`job ${index}`, 'completed', 'success'));
  const { fetchImpl } = decideFetch({ checkPages: [many, [check('Unit tests', 'completed', 'failure')]] });
  const decision = await decideCommand({ fetchImpl, env: decideEnv });
  assert.equal(decision.publish, false);
  assert.match(decision.reason, /is red: a check on #4200 failed/);
});

test('decide skips a commit with no merged PR (a direct push)', async () => {
  for (const pulls of [[], [mergedPr({ merge_commit_sha: sha(9) })], [mergedPr({ merged_at: null })]]) {
    const { fetchImpl, requested } = decideFetch({ pulls });
    const decision = await decideCommand({ fetchImpl, env: decideEnv });
    assert.equal(decision.publish, false);
    assert.match(decision.reason, /no merged pull request/);
    assert.ok(!requested.some(url => url.includes('/check-runs')));
  }
});

test('decide skips when a push run on the head failed, even with green PR checks', async () => {
  const { fetchImpl } = decideFetch({ pushRuns: [run('CodeQL', 'completed', 'failure'), run('Push Docs to solv.chat', 'completed', 'success')] });
  const decision = await decideCommand({ fetchImpl, env: decideEnv });
  assert.equal(decision.publish, false);
  assert.match(decision.reason, /is red: a push run on it failed/);
});

test('the decide job can read the PR and its check runs', () => {
  const permissions = workflow.jobs.decide.permissions;
  assert.equal(permissions['pull-requests'], 'read');
  assert.equal(permissions.checks, 'read');
  assert.equal(permissions.actions, 'read');
  assert.doesNotMatch(read('.github/workflows/dev-app-image.yml'), /After the nightly test suite/);
});

test('a previous app-only publication is backfilled once without bypassing daily or CI gates', async () => {
  const snapshot = [{ name: 'dev', digest: 'abc', tag_last_pushed: '2026-12-10T01:00:00Z' },
    { name: `dev-${HEAD}`, digest: 'abc' }];
  async function checkBackfill({ complete = false, day = 11, pulls } = {}) {
    const github = decideFetch({ pulls });
    const fetchImpl = async url => {
      if (!url.startsWith('https://hub.docker.com/')) return github.fetchImpl(url);
      const missing = !complete && url.includes('/agent/');
      return Response.json({ results: missing ? [] : snapshot });
    };
    return decideCommand({ fetchImpl, env: decideEnv, now: () => Date.UTC(2026, 11, day, 12) });
  }
  assert.equal((await checkBackfill()).publish, true);
  assert.equal((await checkBackfill({ day: 10 })).publish, false);
  assert.equal((await checkBackfill({ pulls: [] })).publish, false);
  assert.equal((await checkBackfill({ complete: true })).publish, false);
});

test('the only publication targets are dev-<full sha> and dev in the four Docker runtime repositories', () => {
  assert.deepEqual(DEV_REPOSITORIES, ['agent', 'ui', 'docs', 'app']);
  for (const name of DEV_REPOSITORIES) {
    assert.deepEqual(devImageTags(HEAD, name), [`docker.io/propr/${name}:dev-${HEAD}`, `docker.io/propr/${name}:dev`]);
  }
  assert.throws(() => devImageTags('abc1234'), /full lowercase 40-character/);
  assert.throws(() => devImageTags(HEAD, 'launcher'), /Unknown dev repository/);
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
      const [, repo, tag] = /propr\/(\w+)\/tags\/([^/]+)\//.exec(url);
      deleted.push(`${repo}:${tag}`);
      return new Response(null, { status: 204 });
    }
    return Response.json({ results: [...tenTags(), { name: '0.9.4' }, { name: 'latest' }], next: null });
  };
  const pruned = await pruneDevTags({ fetchImpl, username: 'u', password: 'p', log: () => undefined });
  assert.deepEqual(deleted, pruned);
  assert.equal(pruned.length, 12);
  assert.ok(pruned.slice(0, 3).every(name => name.startsWith('app:')));
  await assert.rejects(pruneDevTags({ fetchImpl }), /DOCKERHUB_USERNAME/);
});

test('the workflow runs nightly and on dispatch, and publishes only after decide says so', () => {
  assert.equal(workflow.name, DEV_WORKFLOW_NAME);
  assert.ok(workflow.on.schedule.length === 1, 'one scheduled run a day');
  assert.match(workflow.on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
  assert.ok('workflow_dispatch' in workflow.on);
  // A manual run has no override of the daily limit or of an unchanged main.
  assert.equal(workflow.on.workflow_dispatch?.inputs, undefined);
  assert.ok(workflow.jobs.decide.steps.every(step => !('FORCE' in (step.env ?? {}))));
  assert.match(workflow.jobs.decide.if, /refs\/heads\/main/);
  assert.equal(workflow.jobs.publish.if, "needs.decide.outputs.publish == 'true'");
  assert.ok(workflow.jobs.decide.steps.some(step => /dev-app-image\.mjs decide/.test(step.run ?? '')));
});

test('an interrupted run cannot prune an agent still referenced by a retained app', async () => {
  const deleted = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/users/login')) return Response.json({ token: 'jwt' });
    if (init.method === 'DELETE') {
      deleted.push(url);
      return new Response(null, { status: 204 });
    }
    const results = tenTags();
    if (url.includes('/agent/')) results[9].last_updated = '2026-11-01T00:00:00Z';
    return Response.json({ results });
  };
  await pruneDevTags({ fetchImpl, username: 'u', password: 'p', log: () => undefined });
  assert.ok(deleted.some(url => url.includes('/agent/')));
  assert.ok(!deleted.some(url => url.includes(`dev-${sha(9)}`)));
});

test('the workflow isolates agent smoke from credentials and promotes app only after its companions', () => {
  const { companions, publish } = workflow.jobs;
  assert.equal(companions.needs, 'decide');
  assert.equal(companions.if, publish.if);
  assert.deepEqual(companions.strategy.matrix.images, ['agent', 'ui,docs']);
  assert.deepEqual(publish.needs, ['decide', 'companions']);
  const build = companions.steps.find(step => step.env?.IMAGES && step.env.GIT_SHA);
  assert.match(build.run, /--sha-only --only "\$IMAGES" --platform linux\/amd64/);
  assert.equal(build.env.PROPR_BUILD_CHANNEL, 'dev');
  const smoke = companions.steps.findIndex(step => step.run?.includes('smoke-test-preview-agent-image.sh'));
  assert.ok(smoke > companions.steps.indexOf(build));
  assert.equal(companions.steps[smoke].if, "matrix.images == 'agent'");
  assert.ok(smoke < companions.steps.findIndex(step => step.env?.DOCKERHUB_TOKEN));
  const app = publish.steps.find(step => step.id === 'build');
  assert.match(app.run, /--sha-only --only app --platform linux\/amd64/);
  assert.equal(app.env.PROPR_BUILD_CHANNEL, 'dev');
  assert.equal(app.env.GIT_SHA, build.env.GIT_SHA);
  const promotion = publish.steps.findIndex(step => step.run?.includes('publish-dev-images.mjs promote'));
  assert.ok(promotion > publish.steps.indexOf(app));
  const upload = companions.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  const download = publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.ok(companions.steps.indexOf(upload) > companions.steps.findIndex(step => step.run?.includes('publish-dev-images.mjs stage')));
  assert.ok(publish.steps.indexOf(download) < promotion);
  assert.equal(upload.with.path, `${download.with.path}/*.json`);
  assert.equal(download.with['merge-multiple'], true);
  assert.ok(publish.steps.findIndex(step => step.run?.includes('dev-app-image.mjs prune')) > promotion);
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

function fakeRegistry() {
  const tags = new Map();
  const writes = [];
  const labels = {
    'org.opencontainers.image.source': 'https://github.com/integry/propr',
    'org.opencontainers.image.revision': HEAD,
    'dev.propr.agent-bundle': 'true', 'dev.propr.channel': 'dev',
  };
  function run(...args) {
    if (args[0] === 'image' && args[1] === 'inspect') {
      const name = /propr\/(\w+)[:@]/.exec(args.at(-1))[1];
      const titles = { app: 'ProPR App', ui: 'ProPR Web UI', docs: 'ProPR Docs', agent: 'ProPR Agent Runtime' };
      return JSON.stringify({ Os: 'linux', Architecture: 'amd64',
        Config: { Labels: { 'org.opencontainers.image.title': titles[name], ...labels } } });
    }
    if (args[0] === 'buildx' && args[2] === 'inspect') {
      const ref = args[3];
      if (!tags.has(ref)) throw Object.assign(new Error('missing'), { stderr: `ERROR: ${ref}: not found` });
      return tags.get(ref);
    }
    if (args[0] === 'tag' || args[0] === 'pull') return '';
    if (args[0] === 'push') {
      writes.push(args[1]);
      tags.set(args[1], `sha256:${String(writes.length).repeat(64)}`);
      return '';
    }
    if (args[0] === 'buildx' && args[2] === 'create') {
      const target = args[args.indexOf('--tag') + 1];
      assert.ok(args.includes('--prefer-index=false'));
      writes.push(target);
      tags.set(target, args.at(-1).split('@')[1]);
      return '';
    }
    throw new Error(`Unexpected docker ${args}`);
  }
  return { tags, writes, labels, run };
}

function stagedReceipts(run, names = DEV_REPOSITORIES) {
  return Object.fromEntries(names.map(name => [name, { name, sha: HEAD, digest: stageDevImage(HEAD, name, run) }]));
}

test('no moving tags change until every immutable image exists; a retry keeps the original digest', () => {
  const { run, tags, writes } = fakeRegistry();
  const receipts = stagedReceipts(run, ['agent', 'ui', 'docs']);
  assert.throws(() => promoteDevImages(HEAD, receipts, run), /will not promote a partial build/);
  assert.equal(writes.length, 3);
  Object.assign(receipts, stagedReceipts(run, ['app']));
  const staged = [...writes];
  for (const name of DEV_REPOSITORIES) stageDevImage(HEAD, name, run);
  assert.deepEqual(writes, staged);
  promoteDevImages(HEAD, receipts, run);
  assert.deepEqual(writes, [...staged, ...DEV_REPOSITORIES.map(name => devImageTags(HEAD, name)[1])]);
  assert.equal(writes.at(-1), 'docker.io/propr/app:dev');
  for (const name of DEV_REPOSITORIES) {
    const [immutable, moving] = devImageTags(HEAD, name);
    assert.equal(tags.get(moving), tags.get(immutable));
  }
  promoteDevImages(HEAD, receipts, run);
  assert.equal(writes.length, 8, 'an idempotent retry leaves the entire publication untouched');
});

test('a mismatched source/channel or a registry authorization error never triggers a push', () => {
  const { run, labels, writes } = fakeRegistry();
  for (const key of Object.keys(labels)) {
    const valid = labels[key];
    labels[key] = 'wrong';
    assert.throws(() => stageDevImage(HEAD, 'agent', run), /Not the expected/);
    labels[key] = valid;
  }
  assert.throws(() => stageDevImage(HEAD, 'agent', (...args) => {
    if (args[0] === 'buildx') throw Object.assign(new Error('denied'), { stderr: 'unauthorized: manifest unknown' });
    return run(...args);
  }), /denied/);
  assert.deepEqual(writes, []);
});

test('a stale Hub listing cannot cause an advertised snapshot to be pruned', async () => {
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/users/login')) return Response.json({ token: 'jwt' });
    assert.notEqual(init.method, 'DELETE');
    return Response.json({ results: url.includes('/agent/') ? [] : tenTags() });
  };
  assert.deepEqual(await pruneDevTags({ fetchImpl, username: 'u', password: 'p',
    expectedSha: sha(10), log: () => undefined }), []);
});

test('a failed companion promotion leaves app:dev in place and the retry completes the same snapshot', () => {
  const { run, tags } = fakeRegistry();
  const receipts = stagedReceipts(run);
  const [app, pointer] = devImageTags(HEAD);
  const previous = `sha256:${'c'.repeat(64)}`;
  tags.set(pointer, previous);
  assert.throws(() => promoteDevImages(HEAD, receipts, (...args) => {
    if (args[2] === 'create' && args.includes('docker.io/propr/ui:dev')) throw new Error('interrupted');
    return run(...args);
  }), /interrupted/);
  assert.equal(tags.get(pointer), previous);
  promoteDevImages(HEAD, receipts, run);
  assert.equal(tags.get(pointer), tags.get(app));
});

test('retagging any staged immutable image aborts before the first moving tag changes', () => {
  for (const name of DEV_REPOSITORIES) {
    const { run, tags, writes } = fakeRegistry();
    const receipts = stagedReceipts(run);
    const [immutable] = devImageTags(HEAD, name);
    tags.set(immutable, `sha256:${'f'.repeat(64)}`);
    assert.throws(() => promoteDevImages(HEAD, receipts, run), /missing or changed/);
    assert.deepEqual(writes, DEV_REPOSITORIES.map(repo => devImageTags(HEAD, repo)[0]));
  }
});

test('missing or wrong-revision receipts cannot authorize promotion', () => {
  const { run, writes } = fakeRegistry();
  const receipts = stagedReceipts(run);
  for (const app of [undefined, { ...receipts.app, name: 'agent' }, { ...receipts.app, sha: sha(9) }]) {
    assert.throws(() => promoteDevImages(HEAD, { ...receipts, app }, run), /missing or changed/);
  }
  assert.equal(writes.length, 4);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PROPR_VERSION,
  channelMoveProblem,
  compareProprCommits,
  describeProprVersion,
  devBuildFromLabels,
  fetchLatestProprDevBuild,
  isChannelMove,
  normalizeProprImageVersion,
  proprAppImage,
  proprBuildInfo,
  proprCompareUrl,
  proprDevVersion,
  proprImageVersion,
  proprRunningVersion,
  proprVersionGitRef,
  resolveProprAppImageDigest,
  updateTargetProblem,
} from '../src/index.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';

test('a dev build identifies as dev-<sha>, a release (or a dev build without its commit) as the package version', () => {
  const dev = proprBuildInfo({ PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: SHA, PROPR_BUILD_DATE: '2026-12-09T05:42:00Z' });
  assert.equal(dev.channel, 'dev');
  assert.equal(dev.version, `dev-${SHA}`);
  assert.equal(dev.label, 'dev @ 0123456 (2026-12-09)');
  assert.equal(dev.packageVersion, PROPR_VERSION);
  assert.equal(proprRunningVersion({ PROPR_BUILD_CHANNEL: 'dev' }), PROPR_VERSION);
  const stable = proprBuildInfo({ PROPR_BUILD_CHANNEL: 'stable', PROPR_BUILD_SHA: SHA });
  assert.equal(stable.version, PROPR_VERSION);
  assert.equal(stable.sha, SHA);
  assert.equal(proprBuildInfo({}).label, PROPR_VERSION);
});

test('dev versions are image versions, refs and compare links', () => {
  assert.equal(proprDevVersion(SHA.toUpperCase()), `dev-${SHA}`);
  assert.throws(() => proprDevVersion('0123456'), /full git commit sha/);
  assert.equal(normalizeProprImageVersion(`dev-${SHA}`), `dev-${SHA}`);
  assert.equal(normalizeProprImageVersion('v1.2.3'), '1.2.3');
  assert.equal(normalizeProprImageVersion('dev'), null);
  assert.equal(proprAppImage(`dev-${SHA}`), `docker.io/propr/app:dev-${SHA}`);
  assert.equal(proprImageVersion(`propr/app:dev-${SHA}@sha256:${'a'.repeat(64)}`), `dev-${SHA}`);
  assert.equal(proprVersionGitRef('0.9.4'), 'v0.9.4');
  assert.equal(proprVersionGitRef(`dev-${SHA}`), SHA);
  assert.equal(proprCompareUrl('0.9.4', `dev-${SHA}`), `https://github.com/integry/propr/compare/v0.9.4...${SHA}`);
  assert.equal(describeProprVersion('0.9.4'), '0.9.4');
  assert.equal(describeProprVersion(`dev-${SHA}`), 'dev @ 0123456');
});

test('moves involving a dev build follow git ancestry', () => {
  const dev = `dev-${SHA}`;
  const newer = `dev-${OTHER}`;
  // dev → newer dev, stable → dev, dev → stable: allowed when the target descends from the running build.
  assert.equal(channelMoveProblem(dev, newer, { status: 'ahead' }), null);
  assert.equal(channelMoveProblem('0.9.4', dev, { status: 'ahead' }), null);
  assert.equal(channelMoveProblem(dev, '0.10.0', { status: 'ahead' }), null);
  // Refused otherwise.
  assert.equal(channelMoveProblem(dev, newer, { status: 'behind' })?.code, 'not_descendant');
  assert.equal(channelMoveProblem(dev, newer, { status: 'diverged' })?.code, 'not_descendant');
  assert.equal(channelMoveProblem('0.9.4', dev, { status: 'behind' })?.code, 'not_descendant');
  assert.equal(channelMoveProblem(dev, dev, { status: 'identical' })?.code, 'same_version');
  assert.equal(channelMoveProblem(dev, `dev-${SHA.toUpperCase()}`, { status: 'identical' })?.code, 'same_version');
  // dev → a release cut from the running dev commit: the release contains it, so the move is allowed.
  assert.equal(channelMoveProblem(dev, '0.10.0', { status: 'identical' }), null);
  // dev → an older stable (or one cut on a branch without the dev commit): the migrations explanation.
  for (const status of ['behind', 'diverged'] as const) {
    const problem = channelMoveProblem(dev, '0.9.4', { status });
    assert.equal(problem?.code, 'dev_not_in_release');
    assert.match(problem?.message ?? '', /migrations 0\.9\.4 lacks/);
    assert.match(problem?.message ?? '', /wait for the next release/);
  }
  assert.equal(isChannelMove('0.9.4', '0.10.0'), false);
  assert.equal(isChannelMove(dev, '0.10.0'), true);
  // Semver never decides a move from a dev build.
  assert.equal(updateTargetProblem(dev, '0.10.0')?.code, 'current_unknown');
});

test('the latest nightly build is what the moving dev tag\'s labels name', async () => {
  assert.deepEqual(devBuildFromLabels({ 'org.opencontainers.image.revision': SHA, 'org.opencontainers.image.created': '2026-12-09T05:42:00Z', 'dev.propr.channel': 'dev' }), {
    version: `dev-${SHA}`, sha: SHA, builtAt: '2026-12-09T05:42:00Z',
  });
  assert.equal(devBuildFromLabels({ 'org.opencontainers.image.revision': SHA, 'dev.propr.channel': 'stable' }), null);
  assert.equal(devBuildFromLabels({}), null);

  const requested: string[] = [];
  const registry = (missing: boolean) => async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith('https://auth.docker.io/')) return Response.json({ token: 't' });
    if (missing) return new Response(null, { status: 404 });
    if (url.endsWith('/manifests/dev')) return Response.json({ config: { digest: 'sha256:cfg' } });
    return Response.json({ config: { Labels: { 'org.opencontainers.image.revision': SHA, 'dev.propr.channel': 'dev' } } });
  };
  assert.equal((await fetchLatestProprDevBuild({ fetchImpl: registry(false) as typeof fetch }))?.version, `dev-${SHA}`);
  assert.ok(requested.some(url => url.endsWith('/manifests/dev')));
  assert.equal(await fetchLatestProprDevBuild({ fetchImpl: registry(true) as typeof fetch }), null);
});

test('a dev build is deployed by the digest of its own dev-<sha> tag', async () => {
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith('https://auth.docker.io/')) return Response.json({ token: 't' });
    return new Response(null, { status: 200, headers: { 'docker-content-digest': `sha256:${'c'.repeat(64)}` } });
  }) as typeof fetch;
  assert.equal(await resolveProprAppImageDigest(`dev-${SHA}`, { fetchImpl }), `sha256:${'c'.repeat(64)}`);
  assert.ok(requested.at(-1)?.endsWith(`/manifests/dev-${SHA}`));
});

test('the GitHub compare API answers how two refs relate', async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    assert.match(String(input), /\/repos\/integry\/propr\/compare\/v0\.9\.4\.\.\.0123/);
    return Response.json({ status: 'ahead', ahead_by: 42, behind_by: 0, html_url: 'https://github.com/integry/propr/compare/v0.9.4...0123456' });
  }) as typeof fetch;
  assert.deepEqual(await compareProprCommits('v0.9.4', SHA, { fetchImpl }), {
    status: 'ahead', aheadBy: 42, behindBy: 0, url: 'https://github.com/integry/propr/compare/v0.9.4...0123456',
  });
  const failing = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(compareProprCommits('v0.9.4', SHA, { fetchImpl: failing }), /HTTP 404/);
});

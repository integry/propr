import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FULL_SHA = '1234567890abcdef1234567890abcdef12345678';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const IMAGE_REPOSITORY = 'registry.example/propr/app';
// app and ui releases use release-<sha>; the bare SHA tag is the preview's.
const RELEASE_COMMIT_TAG = `release-${FULL_SHA}`;
const fixtures = [];

const DOCKER_MOCK = String.raw`#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const statePath = process.env.DOCKER_STATE_FILE;
const logPath = process.env.DOCKER_LOG_FILE;
const state = JSON.parse(readFileSync(statePath, 'utf8'));
appendFileSync(logPath, JSON.stringify(args) + '\n');

const save = () => writeFileSync(statePath, JSON.stringify(state));
const candidateDigest = process.env.CANDIDATE_DIGEST;

if (args[0] === 'image' && args[1] === 'inspect') {
  process.exit(args[2] === process.env.MISSING_LOCAL_REF ? 1 : 0);
}

if (args[0] === 'tag') process.exit(0);

if (args[0] === 'build') process.exit(0);

if (args[0] === 'push') {
  state.digests[args[1]] = candidateDigest;
  save();
  process.exit(0);
}

if (args[0] === 'buildx' && args[1] === 'build') {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '-t') state.digests[args[index + 1]] = candidateDigest;
  }
  save();
  process.exit(0);
}

if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'inspect') {
  const ref = args[3];
  if (ref === process.env.AUTH_ERROR_REF) {
    console.error('unauthorized: authentication required');
    process.exit(1);
  }
  const digest = state.digests[ref];
  if (!digest) {
    console.error('manifest unknown: ' + ref + ' not found');
    process.exit(1);
  }
  if (ref === process.env.SWITCH_CANDIDATE_REF && !state.candidateSwitched) {
    state.digests[ref] = process.env.SWITCHED_CANDIDATE_DIGEST;
    state.candidateSwitched = true;
    save();
  }
  const formatIndex = args.indexOf('--format');
  const format = formatIndex >= 0 ? args[formatIndex + 1] : '';
  if (format === '{{json .Manifest.Digest}}') console.log(JSON.stringify(digest));
  else console.log(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json' }));
  process.exit(0);
}

if (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'create') {
  const target = args[args.indexOf('--tag') + 1];
  if (target === process.env.FAIL_CREATE_REF) process.exit(1);
  const source = args.at(-1);
  state.digests[target] = source.slice(source.lastIndexOf('@') + 1);
  save();
  process.exit(0);
}

console.error('Unexpected docker arguments: ' + JSON.stringify(args));
process.exit(64);
`;

function createFixture(initialDigests = {}) {
  const root = mkdtempSync(join(tmpdir(), 'propr-build-images-test-'));
  fixtures.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docker', 'launcher'), { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  copyFileSync(join(REPOSITORY_ROOT, 'scripts', 'build-images.sh'), join(root, 'scripts', 'build-images.sh'));
  chmodSync(join(root, 'scripts', 'build-images.sh'), 0o755);
  // The build script refuses to run at all unless the bundled Agent Tank version
  // matches the `ARG AGENT_TANK_CLI_VERSION` pin in Dockerfile.agent, so the
  // sandbox has to carry the real file rather than a stand-in that could drift.
  copyFileSync(join(REPOSITORY_ROOT, 'Dockerfile.agent'), join(root, 'Dockerfile.agent'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'propr', version: '1.2.3', license: 'Apache-2.0' }));
  writeFileSync(join(root, 'docker', 'launcher', 'manifest.json'), '{}');
  writeFileSync(join(root, 'state.json'), JSON.stringify({ digests: initialDigests }));
  writeFileSync(join(root, 'docker.log'), '');
  writeFileSync(join(root, 'bin', 'docker'), DOCKER_MOCK);
  chmodSync(join(root, 'bin', 'docker'), 0o755);
  return root;
}

function runBuild(root, args, extraEnv = {}) {
  return spawnSync('bash', ['scripts/build-images.sh', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
      BUILD_DATE: '2026-08-03T00:00:00Z',
      CANDIDATE_DIGEST: DIGEST_A,
      DOCKERHUB_NS: 'registry.example/propr',
      DOCKER_LOG_FILE: join(root, 'docker.log'),
      DOCKER_STATE_FILE: join(root, 'state.json'),
      GIT_SHA: FULL_SHA,
      PUSH_LATEST: 'false',
      ...extraEnv,
    },
  });
}

function readState(root) {
  return JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
}

function readDockerLog(root) {
  return readFileSync(join(root, 'docker.log'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

afterEach(() => {
  while (fixtures.length > 0) rmSync(fixtures.pop(), { recursive: true, force: true });
});

describe('build-images publication reconciliation', () => {
  test('SHA-only preview preparation creates no local version or latest aliases', () => {
    const root = createFixture();
    const result = runBuild(root, ['--sha-only', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    const build = readDockerLog(root).find(args => args[0] === 'build');
    assert.ok(build);
    const tags = build.flatMap((arg, index) => arg === '-t' ? [build[index + 1]] : []);
    assert.deepEqual(tags, [`${IMAGE_REPOSITORY}:${FULL_SHA}`]);
    assert.equal(tags.some(tag => tag.endsWith(':1.2.3') || tag.endsWith(':latest')), false);
  });

  test('dev companions carry the channel and source revision without changing release images', () => {
    for (const channel of ['dev', 'stable']) {
      const root = createFixture();
      const result = runBuild(root,
        ['--sha-only', '--only', 'agent,ui,docs', '--platform', 'linux/amd64'], { PROPR_BUILD_CHANNEL: channel });
      assert.equal(result.status, 0, result.stderr);
      const commands = readDockerLog(root);
      assert.equal(commands.length, 3);
      for (const [index, name] of ['ui', 'docs', 'agent'].entries()) {
        const build = commands[index];
        assert.equal(build[0], 'build');
        assert.equal(build.includes('dev.propr.channel=dev'), channel === 'dev');
        assert.ok(build.includes(`org.opencontainers.image.revision=${FULL_SHA}`));
        assert.deepEqual(build.flatMap((arg, i) => arg === '-t' ? [build[i + 1]] : []),
          [`registry.example/propr/${name}:${FULL_SHA}`]);
      }
    }
  });

  test('SHA-only preview preparation cannot be combined with publication', () => {
    const root = createFixture();
    const result = runBuild(root, ['--sha-only', '--push', '--only', 'app']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local-build safety mode/);
    assert.deepEqual(readDockerLog(root), []);
  });

  test('SHA-only preview preparation rejects non-canonical commit identities', () => {
    const root = createFixture();
    const result = runBuild(root, ['--sha-only', '--only', 'app'], { GIT_SHA: '1234ABCD' });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /full lowercase 40-character Git commit SHA/);
    assert.deepEqual(readDockerLog(root), []);
  });

  test('resolves the supported descriptor digest and creates missing immutable tags', () => {
    const root = createFixture();
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    const state = readState(root);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], DIGEST_A);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_A);
    assert.ok(readDockerLog(root).some(args =>
      args.includes('--format') && args.includes('{{json .Manifest.Digest}}')
    ));
  });

  test('uses an existing full commit artifact to complete a partial publication', () => {
    const shaRef = `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`;
    const root = createFixture({ [shaRef]: DIGEST_B });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readState(root).digests[shaRef], DIGEST_B);
    assert.equal(readState(root).digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_B);
    assert.match(result.stdout, /reusing existing immutable artifact/);
    assert.deepEqual(readDockerLog(root).filter(args => args[0] === 'push').map(args => args[1]), [
      `${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`,
    ]);
  });

  test('preserves the first smoke-tested staging artifact across release retries', () => {
    const candidateRef = `${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`;
    const root = createFixture({ [candidateRef]: DIGEST_B });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    const state = readState(root);
    assert.equal(state.digests[candidateRef], DIGEST_B);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], DIGEST_B);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_B);
    assert.equal(readDockerLog(root).some(args => args[0] === 'push'), false);
    assert.match(result.stdout, /keeping previously staged reconciliation artifact/);
  });

  test('does not trust an existing version tag without the matching commit tag', () => {
    const versionRef = `${IMAGE_REPOSITORY}:1.2.3`;
    const root = createFixture({ [versionRef]: DIGEST_B });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing immutable image tags disagree/);
    assert.equal(readState(root).digests[versionRef], DIGEST_B);
    assert.equal(readState(root).digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], undefined);
  });

  test('refuses an immutable version conflict after confirming the commit artifact', () => {
    const shaRef = `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`;
    const versionRef = `${IMAGE_REPOSITORY}:1.2.3`;
    const root = createFixture({ [shaRef]: DIGEST_A, [versionRef]: DIGEST_B });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing immutable image tags disagree/);
    assert.equal(readState(root).digests[versionRef], DIGEST_B);
  });

  test('preflights every selected image before publishing any consumer tag', () => {
    const uiRepository = 'registry.example/propr/ui';
    const conflictingUiVersion = `${uiRepository}:1.2.3`;
    const conflictingUiSha = `${uiRepository}:${RELEASE_COMMIT_TAG}`;
    const root = createFixture({
      [conflictingUiVersion]: DIGEST_B,
      [conflictingUiSha]: DIGEST_A,
    });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app,ui']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing immutable image tags disagree/);
    const state = readState(root);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], undefined);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], undefined);
    assert.equal(state.digests[conflictingUiVersion], DIGEST_B);
    assert.deepEqual(
      readDockerLog(root).filter(args => args[0] === 'push').map(args => args[1]),
      [
        `${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`,
        `${uiRepository}:reconcile-${FULL_SHA}`,
      ],
    );
  });

  test('publishes the preflighted digest when the staging tag changes afterward', () => {
    const candidateRef = `${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`;
    const root = createFixture();
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app'], {
      SWITCH_CANDIDATE_REF: candidateRef,
      SWITCHED_CANDIDATE_DIGEST: DIGEST_B,
    });

    assert.equal(result.status, 0, result.stderr);
    const state = readState(root);
    assert.equal(state.digests[candidateRef], DIGEST_B);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], DIGEST_A);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_A);
    const publicationSources = readDockerLog(root)
      .filter(args => args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'create')
      .map(args => args.at(-1));
    assert.deepEqual(publicationSources, [
      `${IMAGE_REPOSITORY}@${DIGEST_A}`,
      `${IMAGE_REPOSITORY}@${DIGEST_A}`,
    ]);
  });

  test('does not treat registry authorization failures as missing manifests', () => {
    const shaRef = `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`;
    const root = createFixture();
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app'], {
      AUTH_ERROR_REF: shaRef,
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Failed to inspect remote image/);
    assert.equal(readState(root).digests[shaRef], undefined);
  });

  test('push-only fails before registry mutation when the smoke-tested local image is absent', () => {
    const versionRef = `${IMAGE_REPOSITORY}:1.2.3`;
    const root = createFixture();
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app'], {
      MISSING_LOCAL_REF: versionRef,
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing local image/);
    assert.equal(readDockerLog(root).some(args => args[0] === 'push'), false);
  });

  test('multi-platform builds push only a staging tag before immutable reconciliation', () => {
    const root = createFixture();
    const result = runBuild(root, [
      '--push',
      '--dockerhub',
      '--only',
      'app',
      '--platform',
      'linux/amd64,linux/arm64',
    ]);

    assert.equal(result.status, 0, result.stderr);
    const build = readDockerLog(root).find(args => args[0] === 'buildx' && args[1] === 'build');
    assert.ok(build);
    const buildTags = build.flatMap((arg, index) => arg === '-t' ? [build[index + 1]] : []);
    assert.deepEqual(buildTags, [`${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`]);
    assert.equal(readState(root).digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], DIGEST_A);
    assert.equal(readState(root).digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_A);
  });

  test('native push preflights every selected image before publishing any consumer tag', () => {
    const uiRepository = 'registry.example/propr/ui';
    const conflictingUiVersion = `${uiRepository}:1.2.3`;
    const conflictingUiSha = `${uiRepository}:${RELEASE_COMMIT_TAG}`;
    const root = createFixture({
      [conflictingUiVersion]: DIGEST_B,
      [conflictingUiSha]: DIGEST_A,
    });
    const result = runBuild(root, ['--push', '--dockerhub', '--only', 'app,ui']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing immutable image tags disagree/);
    const state = readState(root);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], undefined);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], undefined);
    assert.equal(state.digests[conflictingUiVersion], DIGEST_B);
    assert.deepEqual(
      readDockerLog(root).filter(args => args[0] === 'push').map(args => args[1]),
      [
        `${IMAGE_REPOSITORY}:reconcile-${FULL_SHA}`,
        `${uiRepository}:reconcile-${FULL_SHA}`,
      ],
    );
  });

  test('multi-platform push stages every selected image before global preflight', () => {
    const uiRepository = 'registry.example/propr/ui';
    const conflictingUiVersion = `${uiRepository}:1.2.3`;
    const conflictingUiSha = `${uiRepository}:${RELEASE_COMMIT_TAG}`;
    const root = createFixture({
      [conflictingUiVersion]: DIGEST_B,
      [conflictingUiSha]: DIGEST_A,
    });
    const result = runBuild(root, [
      '--push',
      '--dockerhub',
      '--only',
      'app,ui',
      '--platform',
      'linux/amd64,linux/arm64',
    ]);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Existing immutable image tags disagree/);
    const state = readState(root);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], undefined);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], undefined);
    assert.equal(state.digests[conflictingUiVersion], DIGEST_B);
    const dockerLog = readDockerLog(root);
    const buildIndexes = dockerLog
      .map((args, index) => args[0] === 'buildx' && args[1] === 'build' ? index : -1)
      .filter(index => index >= 0);
    const firstPreflightIndex = dockerLog.findIndex(args =>
      args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'inspect'
    );
    assert.equal(buildIndexes.length, 2);
    assert.ok(buildIndexes.every(index => index < firstPreflightIndex));
  });

  test('promotes latest only from matching immutable version and full-SHA tags', () => {
    const versionRef = `${IMAGE_REPOSITORY}:1.2.3`;
    const shaRef = `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`;
    const latestRef = `${IMAGE_REPOSITORY}:latest`;
    const root = createFixture({ [versionRef]: DIGEST_A, [shaRef]: DIGEST_A, [latestRef]: DIGEST_B });
    const result = runBuild(root, ['--promote-latest', '--dockerhub', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readState(root).digests[latestRef], DIGEST_A);
    assert.equal(readDockerLog(root).some(args =>
      args[0] === 'push' || (args[0] === 'buildx' && args[1] === 'build')
    ), false);
  });

  test('leaves latest unchanged when immutable version and commit tags disagree', () => {
    const versionRef = `${IMAGE_REPOSITORY}:1.2.3`;
    const shaRef = `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`;
    const latestRef = `${IMAGE_REPOSITORY}:latest`;
    const root = createFixture({ [versionRef]: DIGEST_A, [shaRef]: DIGEST_B, [latestRef]: DIGEST_B });
    const result = runBuild(root, ['--promote-latest', '--dockerhub', '--only', 'app']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /version and commit tags disagree/);
    assert.equal(readState(root).digests[latestRef], DIGEST_B);
  });

  test('uses Docker Hub as the sole default latest-promotion registry', () => {
    const dockerLatest = `${IMAGE_REPOSITORY}:latest`;
    const root = createFixture({
      [`${IMAGE_REPOSITORY}:1.2.3`]: DIGEST_A,
      [`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`]: DIGEST_A,
      [dockerLatest]: DIGEST_B,
    });
    const result = runBuild(root, ['--promote-latest', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readState(root).digests[dockerLatest], DIGEST_A);
    assert.equal(
      readDockerLog(root).some(args => args.some(arg => String(arg).includes('ghcr'))),
      false,
    );
  });

  test('a release never writes the bare full-SHA tag of app or ui', () => {
    const uiRepository = 'registry.example/propr/ui';
    const root = createFixture();
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app,ui']);

    assert.equal(result.status, 0, result.stderr);
    const state = readState(root);
    for (const repository of [IMAGE_REPOSITORY, uiRepository]) {
      assert.equal(state.digests[`${repository}:${RELEASE_COMMIT_TAG}`], DIGEST_A);
      assert.equal(state.digests[`${repository}:1.2.3`], DIGEST_A);
      assert.equal(state.digests[`${repository}:${FULL_SHA}`], undefined);
    }
    assert.equal(readDockerLog(root).some(args => args.includes(`${IMAGE_REPOSITORY}:${FULL_SHA}`)
      || args.includes(`${uiRepository}:${FULL_SHA}`)), false);
  });

  test('a two-architecture preview manifest under the bare SHA tag does not affect a release', () => {
    const previewRef = `${IMAGE_REPOSITORY}:${FULL_SHA}`;
    const root = createFixture({ [previewRef]: DIGEST_B });
    const result = runBuild(root, ['--push-only', '--dockerhub', '--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    const state = readState(root);
    assert.equal(state.digests[previewRef], DIGEST_B);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:1.2.3`], DIGEST_A);
    assert.equal(state.digests[`${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`], DIGEST_A);
    assert.doesNotMatch(result.stdout, /reusing existing immutable artifact/);
  });

  test('a release keeps the bare full-SHA tag for the managed agent, docs, and launcher', () => {
    const root = createFixture();
    const result = runBuild(root, ['--only', 'docs']);

    assert.equal(result.status, 0, result.stderr);
    const build = readDockerLog(root).find(args => args[0] === 'build');
    const tags = build.flatMap((arg, index) => arg === '-t' ? [build[index + 1]] : []);
    assert.deepEqual(tags, ['registry.example/propr/docs:1.2.3', `registry.example/propr/docs:${FULL_SHA}`]);
  });

  test('a release builds app with the version and release commit tags only', () => {
    const root = createFixture();
    const result = runBuild(root, ['--only', 'app']);

    assert.equal(result.status, 0, result.stderr);
    const build = readDockerLog(root).find(args => args[0] === 'build');
    const tags = build.flatMap((arg, index) => arg === '-t' ? [build[index + 1]] : []);
    assert.deepEqual(tags, [`${IMAGE_REPOSITORY}:1.2.3`, `${IMAGE_REPOSITORY}:${RELEASE_COMMIT_TAG}`]);
  });

  test('rejects the removed GHCR selector before invoking Docker', () => {
    const root = createFixture();
    const result = runBuild(root, ['--push', '--ghcr', '--only', 'app']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /GHCR publishing is no longer supported/);
    assert.deepEqual(readDockerLog(root), []);
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyUpdateRunningWork,
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  buildFlyMachineRollback,
  compareStableVersions,
  createFlyMachineUpdateClient,
  flyMachineAppImage,
  isStableVersion,
  pickLatestStableRelease,
  proprAppImage,
  proprAppImageExists,
  proprImageVersion,
  updateTargetProblem,
} from '../src/proprRelease.js';

test('stable versions compare numerically and pre-releases are not stable', () => {
  assert.equal(isStableVersion('0.9.4'), true);
  assert.equal(isStableVersion('v0.10.0'), true);
  assert.equal(isStableVersion('0.10.0-rc.1'), false);
  assert.equal(isStableVersion('latest'), false);
  assert.ok(compareStableVersions('0.10.0', '0.9.4') > 0);
  assert.ok(compareStableVersions('v1.0.0', '1.0.1') < 0);
  assert.equal(compareStableVersions('1.2.3', 'v1.2.3'), 0);
});

test('an update target must be a newer stable release', () => {
  assert.equal(updateTargetProblem('0.9.4', '0.9.5'), null);
  assert.equal(updateTargetProblem('0.9.4', '0.9.3')?.code, 'downgrade');
  assert.equal(updateTargetProblem('0.9.4', '0.9.4')?.code, 'same_version');
  assert.equal(updateTargetProblem('0.9.4', '0.10.0-beta.1')?.code, 'not_stable');
  assert.equal(updateTargetProblem('dev', '0.10.0')?.code, 'current_unknown');
});

test('the latest release skips drafts, pre-releases and non-version tags', () => {
  const latest = pickLatestStableRelease([
    { tag_name: 'v0.9.4', html_url: 'https://github.com/integry/propr/releases/tag/v0.9.4' },
    { tag_name: 'v0.11.0-rc.1', prerelease: false },
    { tag_name: 'v0.12.0', prerelease: true },
    { tag_name: 'v0.13.0', draft: true },
    { tag_name: 'v0.10.1', published_at: '2026-12-01T00:00:00Z' },
    { tag_name: 'nightly' },
  ]);
  assert.deepEqual(latest, {
    version: '0.10.1',
    releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.1',
    publishedAt: '2026-12-01T00:00:00Z',
  });
  assert.equal(pickLatestStableRelease([]), null);
});

test('ProPR image references are recognised with any registry prefix', () => {
  assert.equal(proprAppImage('v0.10.0'), 'docker.io/propr/app:0.10.0');
  assert.equal(proprImageVersion('docker.io/propr/app:0.9.4'), '0.9.4');
  assert.equal(proprImageVersion('propr/app:0.9.4@sha256:abcdef'), '0.9.4');
  assert.equal(proprImageVersion('registry-1.docker.io/propr/app:latest'), null);
  assert.equal(proprImageVersion('redis:7-alpine'), null);
});

test('a single-container Machine (dashboard launch) gets the new image and records the old one', () => {
  const machine = {
    id: 'm1', region: 'iad',
    config: { image: 'docker.io/propr/app:0.9.4', env: { A: '1' }, metadata: { fly_process_group: 'app' } },
  };
  const update = buildFlyMachineImageUpdate(machine, 'docker.io/propr/app:0.10.0');
  assert.equal(update.fromImage, 'docker.io/propr/app:0.9.4');
  assert.deepEqual(update.body, {
    skip_launch: false,
    region: 'iad',
    config: {
      image: 'docker.io/propr/app:0.10.0',
      env: { A: '1' },
      metadata: { fly_process_group: 'app', [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4' },
    },
  });
  // The input is not mutated.
  assert.equal(machine.config.image, 'docker.io/propr/app:0.9.4');
});

test('a multi-container Machine (propr deploy fly) only switches the app container', () => {
  const machine = {
    id: 'm2',
    config: {
      containers: [
        { name: 'redis', image: 'redis:7-alpine' },
        { name: 'app', image: 'docker.io/propr/app:0.9.4', cmd: ['node', 'dist/src/allInOne.js'] },
        { name: 'tunnel', image: 'cloudflare/cloudflared:2024.12.2' },
      ],
    },
  };
  assert.equal(flyMachineAppImage(machine.config), 'docker.io/propr/app:0.9.4');
  const { body } = buildFlyMachineImageUpdate(machine, 'docker.io/propr/app:0.10.0');
  assert.deepEqual((body.config.containers as Array<{ image: string }>).map(container => container.image), [
    'redis:7-alpine', 'docker.io/propr/app:0.10.0', 'cloudflare/cloudflared:2024.12.2',
  ]);
});

test('rollback restores the recorded image and clears the record', () => {
  const machine = {
    id: 'm1',
    config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4', other: 'x' } },
  };
  const rollback = buildFlyMachineRollback(machine);
  assert.equal(rollback.toImage, 'docker.io/propr/app:0.9.4');
  assert.equal(rollback.body.config.image, 'docker.io/propr/app:0.9.4');
  assert.deepEqual(rollback.body.config.metadata, { other: 'x' });
  assert.throws(() => buildFlyMachineRollback({ id: 'm1', config: { image: 'docker.io/propr/app:0.10.0' } }), /no recorded previous image/);
});

test('a Machine without the ProPR image is not updated', () => {
  assert.throws(() => buildFlyMachineImageUpdate({ id: 'm', config: { image: 'nginx:1' } }, 'docker.io/propr/app:0.10.0'), /does not run the ProPR app image/);
});

test('the Machines API client sends the token and reports an insufficient one without leaking it', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method === 'POST') return new Response('{"error":"unauthorized"}', { status: 403 });
    return new Response(JSON.stringify({ id: 'm1', config: { image: 'docker.io/propr/app:0.9.4' } }), { status: 200 });
  }) as typeof fetch;
  const client = createFlyMachineUpdateClient({ app: 'my-app', machineId: 'm1', token: 'FlyV1 secret-token', baseUrl: 'http://_api.internal:4280/', fetchImpl });
  const machine = await client.getMachine();
  assert.equal(machine.id, 'm1');
  assert.equal(calls[0].url, 'http://_api.internal:4280/v1/apps/my-app/machines/m1');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'FlyV1 secret-token');
  await assert.rejects(client.updateMachine({ config: {}, skip_launch: false }), (error: unknown) => {
    assert.ok(error instanceof FlyUpdateApiError);
    assert.equal(error.status, 403);
    assert.match(error.message, /does not cover app my-app/);
    assert.doesNotMatch(error.message, /secret-token/);
    return true;
  });
});

test('the registry check asks Docker Hub for the manifest', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    urls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.startsWith('https://auth.docker.io/')) return new Response(JSON.stringify({ token: 't' }), { status: 200 });
    return new Response(null, { status: url.endsWith('/0.10.0') ? 200 : 404 });
  }) as typeof fetch;
  assert.equal(await proprAppImageExists('0.10.0', { fetchImpl }), true);
  assert.equal(await proprAppImageExists('9.9.9', { fetchImpl }), false);
  assert.ok(urls.includes('HEAD https://registry-1.docker.io/v2/propr/app/manifests/0.10.0'));
  const failing = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(proprAppImageExists('0.10.0', { fetchImpl: failing }), /HTTP 503/);
});

test('an unread work source is unknown activity; unread request counters and the setting are not', () => {
  const work = classifyUpdateRunningWork([
    { signal: 'unavailable', detail: 'could not read database' },
    { signal: 'unavailable', detail: 'could not read API activity from api:1 (no current record)' },
    { signal: 'unavailable', detail: 'could not read the idle shutdown setting' },
    { signal: 'agent_runs', detail: '1 agent run in progress' },
    { signal: 'ui_sessions', detail: '1 browser session' },
  ]);
  assert.deepEqual(work.running, [{ signal: 'agent_runs', detail: '1 agent run in progress' }]);
  assert.deepEqual(work.unreadable, [{ signal: 'unavailable', detail: 'could not read database' }]);
});

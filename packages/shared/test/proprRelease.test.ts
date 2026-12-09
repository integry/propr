import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyUpdateRunningWork,
  countUpdateRunningWork,
  describeUpdateRunningWork,
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  FlyUpdateApiError,
  buildFlyMachineImageUpdate,
  FlyPreviousImageUnpinnedError,
  buildFlyMachineRollbackSwitch,
  buildFlyRollbackRestoreBoot,
  flyMachineShipsRollbackRestore,
  flyRollbackRestorePlan,
  proprAppImageLabels,
  reconcileFailedFlySwitch,
  compareStableVersions,
  createFlyMachineUpdateClient,
  startFlyMachineIfStopped,
  flyMachineAppImage,
  isStableVersion,
  pickLatestStableRelease,
  proprAppImage,
  proprAppImageExists,
  proprImageDigest,
  proprImageVersion,
  pinProprAppImage,
  resolveProprAppImageDigest,
  flyMachineRunningImage,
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
    image_ref: { registry: 'docker.io', repository: 'propr/app', tag: '0.9.4', digest: DIGEST },
  };
  const update = buildFlyMachineImageUpdate(machine, 'docker.io/propr/app:0.10.0');
  assert.equal(update.fromImage, `docker.io/propr/app:0.9.4@${DIGEST}`);
  assert.deepEqual(update.body, {
    skip_launch: false,
    region: 'iad',
    config: {
      image: 'docker.io/propr/app:0.10.0',
      env: { A: '1' },
      metadata: { fly_process_group: 'app', [FLY_PREVIOUS_IMAGE_METADATA_KEY]: `docker.io/propr/app:0.9.4@${DIGEST}` },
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
    image_ref: { registry: 'docker.io', repository: 'propr/app', tag: '0.9.4', digest: DIGEST },
  };
  assert.equal(flyMachineAppImage(machine.config), 'docker.io/propr/app:0.9.4');
  const { body } = buildFlyMachineImageUpdate(machine, 'docker.io/propr/app:0.10.0');
  assert.deepEqual((body.config.containers as Array<{ image: string }>).map(container => container.image), [
    'redis:7-alpine', 'docker.io/propr/app:0.10.0', 'cloudflare/cloudflared:2024.12.2',
  ]);
});

test('the rollback switch restores the recorded image and clears the record', () => {
  const machine = {
    id: 'm1',
    config: { image: 'docker.io/propr/app:0.10.0', metadata: { [FLY_PREVIOUS_IMAGE_METADATA_KEY]: 'docker.io/propr/app:0.9.4', other: 'x' } },
  };
  const rollback = buildFlyMachineRollbackSwitch(machine, 'docker.io/propr/app:0.9.4');
  assert.equal(rollback.toImage, 'docker.io/propr/app:0.9.4');
  assert.equal(rollback.body.config.image, 'docker.io/propr/app:0.9.4');
  assert.deepEqual(rollback.body.config.metadata, { other: 'x' });
  // A target the record does not name leaves the record alone.
  assert.deepEqual(buildFlyMachineRollbackSwitch(machine, 'docker.io/propr/app:0.9.3').body.config.metadata, machine.config.metadata);
});

test('the restore-only boot keeps the image and gives the command, files and env back on the next switch', () => {
  const machine = {
    id: 'm1',
    config: { image: 'docker.io/propr/app:0.10.0', init: { cmd: ['node', 'x.js'], swap_size_mb: 512 }, env: { A: '1' }, metadata: {} },
  };
  const boot = buildFlyRollbackRestoreBoot(machine, { toImage: 'docker.io/propr/app:0.9.4', token: { secretName: 'PROPR_FLY_SETTINGS_TOKEN' }, requestedAt: 't' });
  assert.equal(boot.fromImage, 'docker.io/propr/app:0.10.0');
  assert.equal(boot.body.config.image, 'docker.io/propr/app:0.10.0');
  assert.deepEqual(boot.body.config.init, { swap_size_mb: 512, exec: ['node', '/usr/src/app/dist/packages/api/services/proprUpdate/rollbackRestoreMain.js'] });
  // The token is read from a Fly secret by name, as the env var Fly sets from it; its value is never part of the config (S2).
  // It is never mounted with files[].secret_name: Fly decodes those as base64 and destroys the Machine for a raw token.
  assert.equal('files' in boot.body.config, false);
  assert.equal(flyRollbackRestorePlan(boot.body.config)?.tokenSecret, 'PROPR_FLY_SETTINGS_TOKEN');
  assert.throws(() => buildFlyRollbackRestoreBoot(machine, { toImage: 'docker.io/propr/app:0.9.4', token: { value: 'FlyV1 x' } as never, requestedAt: 't' }), /from a Fly secret/);
  assert.deepEqual(flyRollbackRestorePlan(boot.body.config), {
    fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', requestedAt: 't', original: { init: { cmd: ['node', 'x.js'], swap_size_mb: 512 } },
    tokenSecret: 'PROPR_FLY_SETTINGS_TOKEN',
  });
  // Set up twice (a retry): replaced, not nested.
  const again = buildFlyRollbackRestoreBoot({ id: 'm1', config: boot.body.config }, { toImage: 'docker.io/propr/app:0.9.4', token: { secretName: 'S' }, requestedAt: 'u' });
  assert.deepEqual(flyRollbackRestorePlan(again.body.config)?.original, { init: { cmd: ['node', 'x.js'], swap_size_mb: 512 } });
  assert.equal(flyRollbackRestorePlan(again.body.config)?.tokenSecret, 'S');
  assert.equal('files' in again.body.config, false);
  const switched = buildFlyMachineRollbackSwitch({ id: 'm1', config: again.body.config }, 'docker.io/propr/app:0.9.4').body.config;
  assert.deepEqual(switched, { image: 'docker.io/propr/app:0.9.4', init: { cmd: ['node', 'x.js'], swap_size_mb: 512 }, env: { A: '1' }, metadata: {} });
  assert.throws(() => buildFlyRollbackRestoreBoot({ id: 'm', config: { containers: [{ name: 'a', image: 'propr/app:1.0.0' }, { name: 'b', image: 'propr/app:1.0.0' }] } }, { toImage: 'x', token: { secretName: 'S' }, requestedAt: 't' }), /2 ProPR app containers/);
});

test('whether an image ships the restore-only boot: its labels, from Fly or from the registry', async () => {
  assert.equal(flyMachineShipsRollbackRestore({ id: 'm', image_ref: { labels: { 'dev.propr.rollback-restore': '1' } } }), true);
  assert.equal(flyMachineShipsRollbackRestore({ id: 'm', image_ref: { labels: {} } }), false);
  assert.equal(flyMachineShipsRollbackRestore({ id: 'm', image_ref: { tag: '0.9.4' } }), null);

  const requests: string[] = [];
  const fetchImpl = (async (url: string) => {
    requests.push(url);
    if (new URL(url).hostname === 'auth.docker.io') return Response.json({ token: 'pull' });
    if (url.endsWith('/manifests/0.10.0')) return Response.json({ manifests: [{ digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } }, { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } }] });
    if (url.endsWith('/manifests/sha256:amd')) return Response.json({ config: { digest: 'sha256:cfg' } });
    if (url.endsWith('/blobs/sha256:cfg')) return Response.json({ config: { Labels: { 'dev.propr.rollback-restore': '1', n: 2 } } });
    return new Response('missing', { status: 404 });
  }) as typeof fetch;
  assert.deepEqual(await proprAppImageLabels('0.10.0', { fetchImpl }), { 'dev.propr.rollback-restore': '1' });
  assert.deepEqual(requests.slice(1).map(url => url.replace('https://registry-1.docker.io/v2/propr/app/', '')), ['manifests/0.10.0', 'manifests/sha256:amd', 'blobs/sha256:cfg']);
  await assert.rejects(proprAppImageLabels('0.9.0', { fetchImpl }), /HTTP 404/);
});

test('a failed switch is matched against the Machine with an image or a check', async () => {
  const machine = { id: 'm', config: { image: 'docker.io/propr/app:0.10.0', env: { X: '1' } } };
  assert.equal((await reconcileFailedFlySwitch(new Error('lost'), async () => machine, 'docker.io/propr/app:0.10.0')).outcome, 'switched');
  assert.equal((await reconcileFailedFlySwitch(new Error('lost'), async () => machine, shown => (shown.config?.env as { X?: string }).X === '1')).outcome, 'switched');
  assert.equal((await reconcileFailedFlySwitch(new Error('lost'), async () => machine, () => false)).outcome, 'unknown');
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

test('a stopped Machine is started with POST …/start, read again and retried when Fly refuses (G6)', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    return new Response(JSON.stringify({ previous_state: 'stopped' }), { status: 200 });
  }) as typeof fetch;
  const client = createFlyMachineUpdateClient({ app: 'my-app', machineId: 'm1', token: 'secret', baseUrl: 'https://api.machines.dev', fetchImpl });
  await client.startMachine?.();
  assert.deepEqual(calls, ['POST https://api.machines.dev/v1/apps/my-app/machines/m1/start']);

  let state = 'stopped';
  let refusals = 1;
  const starts: number[] = [];
  const result = await startFlyMachineIfStopped({
    getMachine: async () => ({ id: 'm1', state }),
    startMachine: async () => {
      starts.push(1);
      if (refusals-- > 0) throw new FlyUpdateApiError(412, 'not yet');
      state = 'started';
    },
    sleep: async () => undefined,
  });
  assert.equal(result.outcome, 'started');
  assert.equal(starts.length, 2);
  assert.equal((await startFlyMachineIfStopped({ getMachine: async () => ({ id: 'm1', state: 'started' }), startMachine: async () => { throw new Error('not called'); } })).outcome, 'running');
  const failed = await startFlyMachineIfStopped({ getMachine: async () => ({ id: 'm1', state: 'stopped' }), startMachine: async () => { throw new Error('HTTP 500'); }, sleep: async () => undefined });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.error, 'HTTP 500');
});

const DIGEST = `sha256:${'ab'.repeat(32)}`;

test('the registry check asks Docker Hub for the manifest and the digest the tag points to', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    urls.push(`${init?.method ?? 'GET'} ${url}`);
    if (new URL(url).hostname === 'auth.docker.io') return new Response(JSON.stringify({ token: 't' }), { status: 200 });
    return url.endsWith('/0.10.0')
      ? new Response(null, { status: 200, headers: { 'Docker-Content-Digest': DIGEST } })
      : new Response(null, { status: 404 });
  }) as typeof fetch;
  assert.equal(await proprAppImageExists('0.10.0', { fetchImpl }), true);
  assert.equal(await proprAppImageExists('9.9.9', { fetchImpl }), false);
  assert.equal(await resolveProprAppImageDigest('0.10.0', { fetchImpl }), DIGEST);
  assert.equal(await resolveProprAppImageDigest('9.9.9', { fetchImpl }), null);
  assert.ok(urls.includes('HEAD https://registry-1.docker.io/v2/propr/app/manifests/0.10.0'));
  const failing = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(proprAppImageExists('0.10.0', { fetchImpl: failing }), /HTTP 503/);
  // A registry that names no digest cannot be pinned: refused, never deployed by tag.
  const noDigest = (async (url: string) => (new URL(url).hostname === 'auth.docker.io'
    ? new Response(JSON.stringify({ token: 't' }), { status: 200 })
    : new Response(null, { status: 200 }))) as typeof fetch;
  await assert.rejects(resolveProprAppImageDigest('0.10.0', { fetchImpl: noDigest }), /no sha256 digest/);
});

test('images are pinned by digest: the target, and the image the Machine actually runs (S1)', () => {
  assert.equal(pinProprAppImage('docker.io/propr/app:0.10.0', DIGEST), `docker.io/propr/app:0.10.0@${DIGEST}`);
  assert.equal(pinProprAppImage(`docker.io/propr/app:0.10.0@sha256:${'cd'.repeat(32)}`, DIGEST), `docker.io/propr/app:0.10.0@${DIGEST}`);
  assert.throws(() => pinProprAppImage('docker.io/propr/app:0.10.0', 'latest'), /not a sha256/);
  assert.equal(proprImageDigest(`docker.io/propr/app:0.10.0@${DIGEST}`), DIGEST);
  assert.equal(proprImageVersion(`docker.io/propr/app:0.10.0@${DIGEST}`), '0.10.0');

  const running = { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4' }, image_ref: { registry: 'docker.io', repository: 'propr/app', tag: '0.9.4', digest: DIGEST } };
  assert.equal(flyMachineRunningImage(running), `docker.io/propr/app:0.9.4@${DIGEST}`);
  assert.equal(flyMachineRunningImage({ ...running, image_ref: { ...running.image_ref, tag: '0.9.3' } }), 'docker.io/propr/app:0.9.4', 'a digest reported for another tag is not used');
  assert.equal(flyMachineRunningImage({ ...running, image_ref: null }), 'docker.io/propr/app:0.9.4');
  const target = pinProprAppImage('docker.io/propr/app:0.10.0', `sha256:${'cd'.repeat(32)}`);
  const update = buildFlyMachineImageUpdate(running, target);
  assert.equal(update.body.config.image, target);
  assert.equal(update.fromImage, `docker.io/propr/app:0.9.4@${DIGEST}`);
  assert.equal((update.body.config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], `docker.io/propr/app:0.9.4@${DIGEST}`, 'a rollback returns to the bits that ran');
});

test('an update never records an image the Machine runs without its digest as the one to roll back to (F35)', () => {
  const target = pinProprAppImage('docker.io/propr/app:0.10.0', `sha256:${'cd'.repeat(32)}`);
  const unpinned = [
    { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4', metadata: {} } },
    { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4', metadata: {} }, image_ref: null },
    // A digest Fly reports for another tag, or for another repository, is not this image's.
    { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4', metadata: {} }, image_ref: { repository: 'propr/app', tag: '0.9.3', digest: DIGEST } },
    { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4', metadata: {} }, image_ref: { repository: 'someone/else', tag: '0.9.4', digest: DIGEST } },
    { id: 'm1', config: { image: 'docker.io/propr/app:0.9.4', metadata: {} }, image_ref: { repository: 'propr/app', tag: '0.9.4', digest: 'latest' } },
  ];
  for (const machine of unpinned) {
    assert.throws(() => buildFlyMachineImageUpdate(machine, target), (error: unknown) => {
      assert.ok(error instanceof FlyPreviousImageUnpinnedError);
      assert.equal(error.image, 'docker.io/propr/app:0.9.4');
      assert.match(error.message, /fly machine update m1 --image docker\.io\/propr\/app:0\.9\.4@<digest>/);
      return true;
    });
  }
  // The image already pinned in the config is the one recorded.
  const pinned = `docker.io/propr/app:0.9.4@${DIGEST}`;
  assert.equal((buildFlyMachineImageUpdate({ id: 'm1', config: { image: pinned } }, target).body.config.metadata as Record<string, string>)[FLY_PREVIOUS_IMAGE_METADATA_KEY], pinned);
  // A rollback switch records nothing, so it needs no digest of the image it leaves.
  assert.equal(buildFlyMachineRollbackSwitch(unpinned[0], pinned).body.config.image, pinned);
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

test('the warning before an update counts the runs the restart interrupts', () => {
  const running = [
    { detail: '2 active agent runs' },
    { detail: 'tasks: 1 active, 3 queued' },
    { detail: 'a separate worker process' },
  ];
  // A blocker without a count of its own counts as one run.
  assert.equal(countUpdateRunningWork(running), 2 + 1 + 1);
  assert.equal(describeUpdateRunningWork(running), '4 runs in progress will be interrupted');
  assert.equal(describeUpdateRunningWork([{ detail: '1 running goal' }]), '1 run in progress will be interrupted');
});

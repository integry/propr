import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { db } from '@propr/core';
import type { Request, Response } from 'express';
import {
  FLY_PREVIOUS_IMAGE_METADATA_KEY,
  proprDevVersion,
  proprImageVersion,
  type ProprCommitComparison,
  type ProprDevBuild,
} from '@propr/shared';
import { createFlySelfUpdate, reconcileFlyUpdateAtBoot } from '../services/proprUpdate/flySelfUpdate.js';
import { createDevChannelChecker } from '../services/proprUpdate/devChannel.js';
import { createProprUpdateRoutes } from '../routes/proprUpdateRoutes.js';
import { afterRestoreBoot, harness, rejectsWith, release, RUNNING_DIGEST, TARGET_DIGEST, type Harness } from './proprUpdateTestHelpers.js';

// Importing @propr/core (through the update service) opens its database connection.
after(async () => { await db.destroy(); });

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const devBuild = (sha: string): ProprDevBuild => ({ version: proprDevVersion(sha), sha, builtAt: '2026-12-09T05:42:00Z' });

/**
 * Git history as the compare API answers it: `ahead` for each `base...head`
 * listed, `behind` for the reverse, `diverged` otherwise.
 */
function history(descends: Array<[base: string, head: string]>, compared: string[] = [], same: Array<[string, string]> = []) {
  return async (base: string, head: string): Promise<ProprCommitComparison> => {
    compared.push(`${base}...${head}`);
    const url = `https://github.com/integry/propr/compare/${base}...${head}`;
    if (base === head || same.some(([a, b]) => (a === base && b === head) || (a === head && b === base))) return { status: 'identical', aheadBy: 0, behindBy: 0, url };
    if (descends.some(([b, h]) => b === base && h === head)) return { status: 'ahead', aheadBy: 12, behindBy: 0, url };
    if (descends.some(([b, h]) => b === head && h === base)) return { status: 'behind', aheadBy: 0, behindBy: 12, url };
    return { status: 'diverged', aheadBy: 3, behindBy: 4, url };
  };
}

/** A harness whose Machine runs `running` (a release or `dev-<sha>`) and whose dev channel sees `latest`. */
function channelHarness(options: {
  running: string;
  latestDev?: ProprDevBuild | null;
  latestRelease?: string;
  descends: Array<[string, string]>;
  /** Refs naming the same commit (a release tagged on a dev commit). */
  same?: Array<[string, string]>;
  compareFails?: boolean;
}): Harness & { digests: string[]; compared: string[] } {
  const h = harness({
    latest: options.latestRelease ?? '0.10.0',
    machine: { id: 'm-123', region: 'iad', config: { image: `docker.io/propr/app:${options.running}`, metadata: { fly_process_group: 'app' } } },
  });
  h.deps.currentVersion = options.running;
  const digests: string[] = [];
  h.deps.imageDigest = async version => { digests.push(version); return TARGET_DIGEST; };
  const compared: string[] = [];
  const compare = history(options.descends, compared, options.same);
  h.deps.devChannel = createDevChannelChecker({
    env: {},
    currentVersion: options.running,
    fetchLatestDev: async () => options.latestDev ?? null,
    compare: options.compareFails ? async () => { throw new Error('GitHub compare returned HTTP 503'); } : compare,
    latestRelease: () => release(options.latestRelease ?? '0.10.0'),
  });
  return Object.assign(h, { digests, compared });
}

describe('development channel: stable → dev', () => {
  test('installs the latest nightly build pinned by digest, never the moving dev tag, through the guard', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [['v0.9.4', NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({ channel: 'dev', confirmDevelopment: true });
    const devImage = `docker.io/propr/app:dev-${NEW}@${TARGET_DIGEST}`;
    assert.deepEqual(prepared.plan, {
      fromImage: `docker.io/propr/app:0.9.4@${RUNNING_DIGEST}`, toImage: devImage, fromVersion: '0.9.4', toVersion: `dev-${NEW}`,
    });
    assert.deepEqual(h.digests, [`dev-${NEW}`], 'the digest of dev-<sha> is resolved, not of :dev');
    assert.deepEqual(h.events, ['guard'], 'the rollback guard is up before anything switches');
    // Ancestry is read again at prepare, never taken from the cached status alone.
    assert.ok(h.compared.length >= 1 && h.compared.every(entry => entry === `v0.9.4...${NEW}`));

    await update.start({ operationId: prepared.operationId });
    assert.deepEqual(h.events, ['guard', 'switch']);
    const config = h.updates[0].config as { image: string; metadata: Record<string, string> };
    assert.equal(config.image, devImage);
    assert.doesNotMatch(config.image, /:dev(@|$)/);
    // The rollback has an exact target: the stable image the Machine ran, by digest.
    assert.equal(config.metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY], `docker.io/propr/app:0.9.4@${RUNNING_DIGEST}`);
    assert.equal(h.store.readRecord()?.toVersion, `dev-${NEW}`);
  });

  test('needs the administrator to confirm an unreleased build; nothing starts before', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [['v0.9.4', NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.prepare({ channel: 'dev' }), 'DEVELOPMENT_CONFIRMATION_REQUIRED');
    assert.match(refused.message, /unreleased/);
    assert.deepEqual(h.events, []);
    // A dev version given explicitly needs it too.
    await rejectsWith(update.prepare({ version: `dev-${NEW}` }), 'DEVELOPMENT_CONFIRMATION_REQUIRED');
  });

  test('is refused when the nightly build does not descend from the running release', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [] });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.prepare({ channel: 'dev', confirmDevelopment: true }), 'INVALID_TARGET');
    assert.equal(refused.details.reason, 'not_descendant');
    assert.deepEqual(h.events, []);
  });

  test('is refused, changing nothing, when GitHub cannot tell the ancestry', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [], compareFails: true });
    await rejectsWith(createFlySelfUpdate(h.deps).prepare({ channel: 'dev', confirmDevelopment: true }), 'ANCESTRY_UNAVAILABLE');
    assert.deepEqual(h.events, []);
  });

  test('says so when no nightly build was published yet', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: null, descends: [] });
    await rejectsWith(createFlySelfUpdate(h.deps).prepare({ channel: 'dev', confirmDevelopment: true }), 'NO_RELEASE');
  });
});

describe('development channel: dev → dev', () => {
  test('moves to a newer dev build that descends from the running one', async () => {
    const h = channelHarness({ running: `dev-${OLD}`, latestDev: devBuild(NEW), descends: [[OLD, NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({ channel: 'dev', confirmDevelopment: true });
    assert.equal(prepared.plan.fromVersion, `dev-${OLD}`);
    assert.equal(prepared.plan.toVersion, `dev-${NEW}`);
    assert.equal(prepared.plan.fromImage, `docker.io/propr/app:dev-${OLD}@${RUNNING_DIGEST}`);
  });

  test('refuses an older dev build, and the one already running', async () => {
    const h = channelHarness({ running: `dev-${NEW}`, latestDev: devBuild(OLD), descends: [[OLD, NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const older = await rejectsWith(update.prepare({ channel: 'dev', confirmDevelopment: true }), 'INVALID_TARGET');
    assert.equal(older.details.reason, 'not_descendant');
    assert.match(older.message, /it is older/);
    const same = await rejectsWith(update.prepare({ version: `dev-${NEW}`, confirmDevelopment: true }), 'INVALID_TARGET');
    assert.equal(same.details.reason, 'same_version');
    assert.deepEqual(h.events, []);
  });
});

describe('development channel: dev → stable', () => {
  test('moves to a release whose commit contains the running dev commit', async () => {
    const h = channelHarness({ running: `dev-${OLD}`, latestRelease: '0.10.0', descends: [[OLD, 'v0.10.0']] });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    assert.equal(prepared.plan.toVersion, '0.10.0');
    assert.equal(prepared.plan.toImage, `docker.io/propr/app:0.10.0@${TARGET_DIGEST}`);
  });

  test('moves to a release cut from the running dev commit itself', async () => {
    const h = channelHarness({ running: `dev-${OLD}`, latestRelease: '0.10.0', descends: [], same: [[OLD, 'v0.10.0']] });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({});
    assert.equal(prepared.plan.toVersion, '0.10.0');
    assert.equal(prepared.plan.toImage, `docker.io/propr/app:0.10.0@${TARGET_DIGEST}`);
    assert.deepEqual(h.events, ['guard']);
  });

  test('refuses a release that lacks the running dev commit (an older stable), explaining the migrations', async () => {
    // The running dev build came after v0.10.0 was cut: the release does not contain it.
    const h = channelHarness({ running: `dev-${NEW}`, latestRelease: '0.10.0', descends: [['v0.10.0', NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const refused = await rejectsWith(update.prepare({}), 'INVALID_TARGET');
    assert.equal(refused.details.reason, 'dev_not_in_release');
    assert.match(refused.message, /migrations/);
    assert.match(refused.message, /next release/);
    await rejectsWith(update.prepare({ version: '0.9.4' }), 'INVALID_TARGET');
    assert.deepEqual(h.events, []);
  });
});

describe('development channel: rollback and boot', () => {
  test('a dev update rolls back to the stable image it replaced, through the existing restore-only boot', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [['v0.9.4', NEW]] });
    const update = createFlySelfUpdate(h.deps);
    const prepared = await update.prepare({ channel: 'dev', confirmDevelopment: true });
    await update.start({ operationId: prepared.operationId });
    // The Machine restarts on the dev build, which now runs this instance.
    h.machine.config = h.updates[0].config;
    h.deps.currentVersion = `dev-${NEW}`;
    reconcileFlyUpdateAtBoot(h.store, { currentVersion: `dev-${NEW}`, log: () => undefined });
    assert.equal(h.store.readRecord()?.phase, 'completed');

    const rollbackFrom = createFlySelfUpdate(h.deps);
    const status = await rollbackFrom.status();
    assert.equal(status.rollbackImage, `docker.io/propr/app:0.9.4@${RUNNING_DIGEST}`);
    const rollback = await rollbackFrom.prepareRollback();
    assert.equal(rollback.plan.fromVersion, `dev-${NEW}`);
    assert.equal(rollback.plan.toVersion, '0.9.4');
    await rollbackFrom.rollback({ operationId: rollback.operationId });
    assert.equal(afterRestoreBoot(h.updates[1]).config.image, `docker.io/propr/app:0.9.4@${RUNNING_DIGEST}`);
  });

  test('a dev image reads as its dev version wherever versions are compared', () => {
    assert.equal(proprImageVersion(`docker.io/propr/app:dev-${NEW}@${TARGET_DIGEST}`), `dev-${NEW}`);
    assert.equal(proprImageVersion('docker.io/propr/app:dev'), null, 'the moving tag names no version');
  });
});

describe('development channel status', () => {
  test('reports the latest nightly build, its commits ahead and compare link, and the release move from a dev build', async () => {
    const checker = createDevChannelChecker({
      env: {},
      currentVersion: `dev-${OLD}`,
      fetchLatestDev: async () => devBuild(NEW),
      compare: history([[OLD, NEW]]),
      latestRelease: () => release('0.10.0'),
    });
    const status = await checker.refresh();
    assert.deepEqual(status.latest, devBuild(NEW));
    assert.equal(status.move?.allowed, true);
    assert.equal(status.move?.aheadBy, 12);
    assert.equal(status.move?.compareUrl, `https://github.com/integry/propr/compare/${OLD}...${NEW}`);
    assert.equal(status.stableMove?.allowed, false);
    assert.equal(status.stableMove?.problem?.code, 'dev_not_in_release');
    assert.match(status.warning, /unreleased/);
  });

  test('is off with the release check', async () => {
    let read = 0;
    const checker = createDevChannelChecker({ env: { PROPR_UPDATE_CHECK: 'off' }, currentVersion: '0.9.4', fetchLatestDev: async () => { read += 1; return devBuild(NEW); } });
    const status = await checker.refresh();
    assert.equal(status.enabled, false);
    assert.equal(status.latest, null);
    assert.equal(read, 0);
  });

  test('the status route carries the build and the dev channel; prepare accepts the channel and its confirmation', async () => {
    const h = channelHarness({ running: '0.9.4', latestDev: devBuild(NEW), descends: [['v0.9.4', NEW]] });
    const routes = createProprUpdateRoutes({
      releases: h.deps.releases as never,
      devChannel: h.deps.devChannel as never,
      fly: createFlySelfUpdate(h.deps),
      build: { channel: 'stable', packageVersion: '0.9.4', sha: null, builtAt: null, version: '0.9.4', label: '0.9.4' },
    });
    const response = () => {
      const res = { statusCode: 200, body: undefined as unknown };
      return Object.assign(res, {
        status(code: number) { res.statusCode = code; return this; },
        type() { return this; },
        set() { return this; },
        json(body: unknown) { res.body = body; return this; },
      }) as unknown as Response & { statusCode: number; body: Record<string, unknown> };
    };
    const checked = response();
    await routes.checkNow({} as Request, checked);
    assert.equal((checked.body.build as { channel: string }).channel, 'stable');
    assert.equal((checked.body.dev as { latest: ProprDevBuild }).latest.version, `dev-${NEW}`);

    const unconfirmed = response();
    await routes.prepareFlyUpdate({ body: { channel: 'dev' } } as Request, unconfirmed);
    assert.equal(unconfirmed.statusCode, 409);
    assert.equal(unconfirmed.body.code, 'DEVELOPMENT_CONFIRMATION_REQUIRED');

    const bad = response();
    await routes.prepareFlyUpdate({ body: { channel: 'nightly' } } as unknown as Request, bad);
    assert.equal(bad.statusCode, 400);

    const prepared = response();
    await routes.prepareFlyUpdate({ body: { channel: 'dev', confirmDevelopment: true } } as Request, prepared);
    assert.equal(prepared.statusCode, 200);
    assert.equal((prepared.body.plan as { toVersion: string }).toVersion, `dev-${NEW}`);
  });

  test('on a dev build, the latest release is offered only when it contains the running commit', async () => {
    const h = channelHarness({ running: `dev-${OLD}`, latestRelease: '0.10.0', latestDev: devBuild(OLD), descends: [[OLD, 'v0.10.0']] });
    await h.deps.releases.refresh();
    const routes = createProprUpdateRoutes({
      releases: h.deps.releases as never,
      devChannel: h.deps.devChannel as never,
      fly: createFlySelfUpdate(h.deps),
      build: { channel: 'dev', packageVersion: '0.9.4', sha: OLD, builtAt: null, version: `dev-${OLD}`, label: 'dev @ aaaaaaa' },
    });
    const res = { body: undefined as unknown, json(body: unknown) { this.body = body; return this; }, status() { return this; } };
    await routes.checkNow({} as Request, res as unknown as Response);
    assert.equal((res.body as { updateAvailable: boolean }).updateAvailable, true);
  });

  test('on a dev build, a release cut from the running commit is offered', async () => {
    const h = channelHarness({ running: `dev-${OLD}`, latestRelease: '0.10.0', latestDev: devBuild(OLD), descends: [], same: [[OLD, 'v0.10.0']] });
    await h.deps.releases.refresh();
    const routes = createProprUpdateRoutes({
      releases: h.deps.releases as never,
      devChannel: h.deps.devChannel as never,
      fly: createFlySelfUpdate(h.deps),
      build: { channel: 'dev', packageVersion: '0.9.4', sha: OLD, builtAt: null, version: `dev-${OLD}`, label: 'dev @ aaaaaaa' },
    });
    const res = { body: undefined as unknown, json(body: unknown) { this.body = body; return this; }, status() { return this; } };
    await routes.checkNow({} as Request, res as unknown as Response);
    const body = res.body as { updateAvailable: boolean; dev: { stableMove: { allowed: boolean; target: string } } };
    assert.equal(body.dev.stableMove.allowed, true);
    assert.equal(body.dev.stableMove.target, '0.10.0');
    assert.equal(body.updateAvailable, true);
    // The nightly build is the running one: still not offered.
    assert.equal((body.dev as unknown as { move: { problem: { code: string } } }).move.problem.code, 'same_version');
  });

  test('a newer build whose comparison fails never keeps the comparison read for the build before it', async () => {
    const LATER = 'c'.repeat(40);
    let build = devBuild(NEW);
    let fail = false;
    const compare = history([[OLD, NEW], [OLD, LATER]]);
    const checker = createDevChannelChecker({
      env: {},
      currentVersion: `dev-${OLD}`,
      fetchLatestDev: async () => build,
      compare: async (base, head) => {
        if (fail) throw new Error('GitHub compare returned HTTP 503');
        return compare(base, head);
      },
    });
    const first = await checker.refresh();
    assert.equal(first.move?.target, `dev-${NEW}`);
    assert.equal(first.move?.allowed, true);

    // The same build again: its last comparison may still stand.
    fail = true;
    const again = await checker.refresh();
    assert.equal(again.move?.target, `dev-${NEW}`);
    assert.match(again.error ?? '', /HTTP 503/);

    build = devBuild(LATER);
    const second = await checker.refresh();
    assert.equal(second.latest?.version, `dev-${LATER}`);
    assert.equal(second.move, null, 'no comparison is shown against another build');
    assert.match(second.error ?? '', /HTTP 503/);

    fail = false;
    const recovered = await checker.refresh();
    assert.equal(recovered.move?.target, `dev-${LATER}`);
    assert.equal(recovered.error, null);
  });

  test('a newer release whose comparison fails drops the move read for the release before it', async () => {
    let latestRelease = '0.10.0';
    let fail = false;
    const compare = history([[OLD, 'v0.10.0'], [OLD, 'v0.11.0']]);
    const checker = createDevChannelChecker({
      env: {},
      currentVersion: `dev-${OLD}`,
      fetchLatestDev: async () => devBuild(OLD),
      compare: async (base, head) => {
        if (fail && head.startsWith('v')) throw new Error('GitHub compare returned HTTP 503');
        return compare(base, head);
      },
      latestRelease: () => release(latestRelease),
    });
    assert.equal((await checker.refresh()).stableMove?.target, '0.10.0');
    fail = true;
    latestRelease = '0.11.0';
    const status = await checker.refresh();
    assert.equal(status.stableMove, null);
    assert.match(status.error ?? '', /HTTP 503/);
  });
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
    FLY_DEV_AGENT_IMAGE_ENV,
    decideChannelMove,
    effectiveFlyAgentImage,
    formatBuildLabel,
    listDevBuilds,
    machineConfigForPlan,
    parseStockImage,
    parseTargetVersion,
    planChannelUpdate,
    runningBuildFromEnv,
    type Ancestry,
    type ChannelLookups,
    type RunningBuild,
} from '../src/flyUpdateChannel.js';

const RUNNING = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const devRunning: RunningBuild = { channel: 'dev', version: '0.9.4', sha: RUNNING, date: '2026-12-06T02:00:00Z' };
const stableRunning: RunningBuild = { channel: 'stable', version: '0.9.4' };

function lookups(overrides: Partial<ChannelLookups> & { ancestry?: Ancestry } = {}): ChannelLookups & { compared: string[][] } {
    const compared: string[][] = [];
    return {
        compared,
        latestDevBuild: async () => ({ sha: NEWER, tag: `dev-${NEWER}`, digest: digest('1'), pushedAt: '2026-12-07T02:10:00Z' }),
        latestStableVersion: async () => '0.9.5',
        compare: async (base, head) => {
            compared.push([base, head]);
            return { status: overrides.ancestry ?? 'ahead', aheadBy: 12, behindBy: 0, url: `https://github.com/integry/propr/compare/${base}...${head}` };
        },
        digest: async repository => digest(repository.endsWith('/agent') ? 'c' : 'd'),
        ...overrides,
    };
}

describe('running build metadata', () => {
    test('reads the dev channel only with a full commit sha', () => {
        assert.deepEqual(runningBuildFromEnv({ PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING, PROPR_BUILD_DATE: '2026-12-06T02:00:00Z' }, '0.9.4'),
            { channel: 'dev', version: '0.9.4', sha: RUNNING, date: '2026-12-06T02:00:00Z' });
        assert.equal(runningBuildFromEnv({ PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: 'nogit' }, '0.9.4').channel, 'stable');
        assert.equal(runningBuildFromEnv({}, '0.9.4').channel, 'stable');
    });

    test('labels dev builds as dev @ <short sha> (<date>)', () => {
        assert.equal(formatBuildLabel(devRunning), 'dev @ aaaaaaa (2026-12-06)');
        assert.equal(formatBuildLabel(stableRunning), 'v0.9.4');
    });

    test('parses stock image references and explicit targets', () => {
        assert.deepEqual(parseStockImage(`docker.io/propr/app:dev-${RUNNING}@${digest('e')}`),
            { repository: 'propr/app', tag: `dev-${RUNNING}`, digest: digest('e'), channel: 'dev', sha: RUNNING });
        assert.equal(parseStockImage('propr/app:0.9.4')?.version, '0.9.4');
        assert.equal(parseStockImage('registry.fly.io/my-agents@' + digest('f')), undefined);
        assert.deepEqual(parseTargetVersion(`dev-${NEWER}`), { channel: 'dev', sha: NEWER });
        assert.deepEqual(parseTargetVersion('v0.9.5'), { channel: 'stable', version: '0.9.5' });
        assert.throws(() => parseTargetVersion('dev'), /--version must be/);
        assert.throws(() => parseTargetVersion('dev-abc'), /--version must be/);
    });
});

describe('allowed and refused moves', () => {
    test('dev → newer dev only when the target descends from the running commit', () => {
        assert.equal(decideChannelMove(devRunning, { channel: 'dev', sha: NEWER }, 'ahead').allowed, true);
        for (const ancestry of ['behind', 'diverged'] as const) {
            const decision = decideChannelMove(devRunning, { channel: 'dev', sha: NEWER }, ancestry);
            assert.equal(decision.allowed, false);
            assert.equal(decision.code, 'not-descendant');
        }
        assert.equal(decideChannelMove(devRunning, { channel: 'dev', sha: RUNNING }, 'identical').code, 'already-running');
    });

    test('stable → dev only when the dev commit descends from the running release', () => {
        const allowed = decideChannelMove(stableRunning, { channel: 'dev', sha: NEWER }, 'ahead');
        assert.equal(allowed.allowed, true);
        assert.equal(allowed.requiresConfirmation, true);
        assert.equal(decideChannelMove(stableRunning, { channel: 'dev', sha: NEWER }, 'behind').code, 'not-descendant');
    });

    test('dev → stable only when the release contains the running dev commit', () => {
        assert.equal(decideChannelMove(devRunning, { channel: 'stable', version: '0.9.5' }, 'ahead').allowed, true);
        assert.equal(decideChannelMove(devRunning, { channel: 'stable', version: '0.9.5' }, 'identical').allowed, true);
    });

    test('dev → older stable is refused with the migration explanation and a wait-for-release offer', () => {
        for (const ancestry of ['behind', 'diverged'] as const) {
            const decision = decideChannelMove(devRunning, { channel: 'stable', version: '0.9.4' }, ancestry);
            assert.equal(decision.allowed, false);
            assert.equal(decision.code, 'release-lacks-dev-commit');
            assert.equal(decision.suggestWaitForRelease, true);
            assert.match(decision.message, /migrations the release lacks/);
            assert.match(decision.message, /wait for the next release/);
        }
    });

    test('stable → stable follows semver and never downgrades', () => {
        assert.equal(decideChannelMove(stableRunning, { channel: 'stable', version: '0.9.5' }, undefined).allowed, true);
        assert.equal(decideChannelMove(stableRunning, { channel: 'stable', version: '0.9.3' }, undefined).code, 'downgrade');
        assert.equal(decideChannelMove(stableRunning, { channel: 'stable', version: '0.9.4' }, undefined).code, 'already-running');
    });

    test('a dev move without ancestry is refused rather than guessed', () => {
        assert.equal(decideChannelMove(devRunning, { channel: 'dev', sha: NEWER }, undefined).code, 'unknown-ancestry');
        assert.equal(decideChannelMove(stableRunning, { channel: 'dev', sha: NEWER }, undefined).allowed, false);
    });
});

describe('planning an update', () => {
    test('pins the app and agent by digest to the dev-<sha> tag, never :dev', async () => {
        const stubs = lookups();
        const plan = await planChannelUpdate({ running: devRunning, channel: 'dev' }, stubs);
        assert.equal(plan.decision.allowed, true);
        assert.equal(plan.appImage, `docker.io/propr/app:dev-${NEWER}@${digest('d')}`);
        assert.equal(plan.agentImage, `docker.io/propr/agent:dev-${NEWER}@${digest('c')}`);
        assert.doesNotMatch(plan.appImage!, /:dev@/);
        assert.equal(plan.aheadBy, 12);
        assert.equal(plan.builtAt, '2026-12-07T02:10:00Z');
        assert.equal(plan.compareUrl, `https://github.com/integry/propr/compare/${RUNNING}...${NEWER}`);
        assert.deepEqual(stubs.compared, [[RUNNING, NEWER]]);
    });

    test('compares a running release by its tag', async () => {
        const stubs = lookups();
        await planChannelUpdate({ running: stableRunning, channel: 'dev' }, stubs);
        assert.deepEqual(stubs.compared, [['v0.9.4', NEWER]]);
    });

    test('refuses dev → older stable and resolves no image', async () => {
        const plan = await planChannelUpdate({ running: devRunning, channel: 'stable', version: '0.9.4' }, lookups({ ancestry: 'behind' }));
        assert.equal(plan.decision.code, 'release-lacks-dev-commit');
        assert.equal(plan.appImage, undefined);
    });

    test('refuses a dev build whose agent image is missing', async () => {
        const plan = await planChannelUpdate({ running: devRunning, channel: 'dev' },
            lookups({ digest: async repository => repository.endsWith('/agent') ? undefined : digest('d') }));
        assert.equal(plan.decision.allowed, false);
        assert.match(plan.decision.message, /propr\/agent:dev-/);
        assert.equal(plan.appImage, undefined);
    });

    test('rejects a --version on the other channel', async () => {
        await assert.rejects(planChannelUpdate({ running: devRunning, channel: 'stable', version: `dev-${NEWER}` }, lookups()), /--channel dev/);
    });

    test('applies the plan to the Machine config and clears the dev agent override on stable', () => {
        const target = { channel: 'dev' as const, sha: NEWER };
        const config = machineConfigForPlan({ image: 'docker.io/propr/app:0.9.4', env: { KEEP: '1' }, guest: { cpus: 1 } },
            { target, appImage: `docker.io/propr/app:dev-${NEWER}@${digest('d')}`, agentImage: `docker.io/propr/agent:dev-${NEWER}@${digest('c')}` });
        assert.equal(config.image, `docker.io/propr/app:dev-${NEWER}@${digest('d')}`);
        assert.deepEqual(config.env, { KEEP: '1', [FLY_DEV_AGENT_IMAGE_ENV]: `docker.io/propr/agent:dev-${NEWER}@${digest('c')}` });
        assert.deepEqual(config.guest, { cpus: 1 });
        const back = machineConfigForPlan(config, { target: { channel: 'stable', version: '0.9.5' }, appImage: `docker.io/propr/app:0.9.5@${digest('9')}` });
        assert.deepEqual(back.env, { KEEP: '1' });
    });
});

describe('agent image follows the app on the dev channel', () => {
    const dev = { PROPR_BUILD_CHANNEL: 'dev', PROPR_BUILD_SHA: RUNNING };

    test('a stock agent image follows the running dev commit', () => {
        assert.equal(effectiveFlyAgentImage({ ...dev, PROPR_FLY_IMAGE: 'propr/agent:0.9.4' }), `docker.io/propr/agent:dev-${RUNNING}`);
    });

    test('uses the digest the updater recorded when it matches the running commit', () => {
        const pinned = `docker.io/propr/agent:dev-${RUNNING}@${digest('c')}`;
        assert.equal(effectiveFlyAgentImage({ ...dev, PROPR_FLY_IMAGE: 'propr/agent:0.9.4', [FLY_DEV_AGENT_IMAGE_ENV]: pinned }), pinned);
        const stale = `docker.io/propr/agent:dev-${NEWER}@${digest('c')}`;
        assert.equal(effectiveFlyAgentImage({ ...dev, PROPR_FLY_IMAGE: 'propr/agent:0.9.4', [FLY_DEV_AGENT_IMAGE_ENV]: stale }),
            `docker.io/propr/agent:dev-${RUNNING}`);
    });

    test('keeps a custom agent image and the configured image on stable', () => {
        const custom = `registry.fly.io/my-agents@${digest('f')}`;
        assert.equal(effectiveFlyAgentImage({ ...dev, PROPR_FLY_IMAGE: custom }), custom);
        assert.equal(effectiveFlyAgentImage({ PROPR_FLY_IMAGE: 'propr/agent:0.9.4', [FLY_DEV_AGENT_IMAGE_ENV]: `docker.io/propr/agent:dev-${RUNNING}@${digest('c')}` }),
            'propr/agent:0.9.4');
    });
});

describe('Docker Hub dev build listing', () => {
    test('the latest build is the dev-<sha> tag the moving dev tag points at', async () => {
        const fetchImpl = (async () => new Response(JSON.stringify({ results: [
            { name: 'dev', digest: digest('2'), last_updated: '2026-12-06T02:00:00Z' },
            { name: `dev-${NEWER}`, digest: digest('3'), last_updated: '2026-12-07T02:00:00Z' },
            { name: `dev-${RUNNING}`, digest: digest('2'), last_updated: '2026-12-06T02:00:00Z' },
            { name: 'dev-notasha', digest: digest('4') },
        ] }))) as typeof fetch;
        const { latest, builds } = await listDevBuilds({ fetchImpl });
        assert.equal(latest?.sha, RUNNING);
        assert.deepEqual(builds.map(build => build.sha), [NEWER, RUNNING]);
    });
});

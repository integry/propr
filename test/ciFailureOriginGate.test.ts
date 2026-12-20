import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { postCiFailureFollowups, type CiFailureEvidence } from '../packages/core/src/webhook/ciFailureFollowup.js';
import { setupCiPrOwnership } from './fixtures/ciPrOwnership.js';

setupCiPrOwnership();
after(closeConnection);

const repo = { id: 377, html_url: 'https://github.com/demo/project' };
const fork = { id: 378, html_url: 'https://github.com/other/project' };
const sha = '0123456789abcdef0123456789abcdef01234567';
const checks: CiFailureEvidence[] = ['build', 'unit'].map(name => ({
    kind: 'status', name, state: 'failure', sha, source: `status:${name}`, url: '',
}));

test('only the owner publishes a CI report when both peers observe the same labeled PR', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-ci-origin-'));
    const snapshot = join(dir, 'registry.json');
    const previousPath = process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
    const previousId = process.env.PROPR_INSTANCE_ID;
    t.after(async () => {
        if (previousPath === undefined) delete process.env.PROPR_PR_ORIGIN_REGISTRY_FILE;
        else process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = previousPath;
        if (previousId === undefined) delete process.env.PROPR_INSTANCE_ID;
        else process.env.PROPR_INSTANCE_ID = previousId;
        await rm(dir, { recursive: true, force: true });
    });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const payload = JSON.stringify(['propr-pr-origin-v1', 'github.com', '377', 42, 'instance-b']);
    await writeFile(snapshot, JSON.stringify({
        version: 1,
        issuers: [{ id: 'instance-b', publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'), repositories: ['377'] }],
        origins: [{ host: 'github.com', repositoryId: '377', pullRequestNumber: 42, issuer: 'instance-b',
            signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') }],
    }), { mode: 0o600 });
    process.env.PROPR_PR_ORIGIN_REGISTRY_FILE = snapshot;

    async function run(local: string, prNumber = 42, baseRepo = repo, recovery = false, labeled = true) {
        process.env.PROPR_INSTANCE_ID = local;
        const pr = { state: 'open', base: { repo: baseRepo }, head: { sha, repo: baseRepo === repo ? fork : repo },
            labels: labeled ? [{ name: 'propr' }] : [] };
        const routes: string[] = [];
        const redis: string[] = [];
        const result = await postCiFailureFollowups({ owner: 'demo', repo: 'project', prNumber }, checks, 'origin-test', {
            isEnabled: async () => true,
            ...(recovery ? { readCurrentPr: async () => pr } : {}),
            getOctokit: async () => ({
                request: async route => {
                    routes.push(route);
                    if (route.endsWith('/pulls/{pull_number}')) return { data: pr };
                    return { data: [] };
                },
                paginate: async route => { routes.push(route); return []; },
            }),
            redisClient: {
                get: async () => { redis.push('get'); return null; },
                set: async () => { redis.push('set'); return 'OK'; },
                del: async () => { redis.push('del'); return 0; },
            } as never,
        });
        return { result, routes, redis };
    }
    for (const recovery of [false, true]) {
        const skipped = await run('instance-a', 42, repo, recovery);
        assert.deepEqual(skipped.result, { posted: false, reason: 'foreign_origin' });
        assert.deepEqual(skipped.routes, recovery ? [] : ['GET /repos/{owner}/{repo}/pulls/{pull_number}']);
        assert.deepEqual(skipped.redis, []);
    }
    for (const reporting of [await run('instance-b'), await run('instance-a', 43), await run('instance-a', 42, fork)]) {
        assert.equal(reporting.result.reason, 'posted');
        assert.equal(reporting.routes.filter(route => route.startsWith('POST ')).length, 1);
    }
    const ineligible = await run('instance-b', 42, repo, false, false);
    assert.equal(ineligible.result.reason, 'ineligible_pr');
    assert.deepEqual(ineligible.redis, []);
});

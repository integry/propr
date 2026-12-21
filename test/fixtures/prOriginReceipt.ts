import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

/** One verified fixture receipt: GitHub repository 377, PR 42, owned by instance-b. */
export async function setupPrOriginReceipt(t: TestContext): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'propr-test-origin-'));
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
}

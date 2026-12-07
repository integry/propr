import { createCipheriv, createDecipheriv, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { Knex } from 'knex';
import { publicKeyFingerprint } from './runnerKeys.js';

const HOST_KEY_ID = 'instance';
const SEAL_DOMAIN = 'propr.runner-host-key.v1';

export interface RunnerHostKey {
    /** Ed25519 SubjectPublicKeyInfo, PEM encoded. */
    publicKey: string;
    fingerprint: string;
}

interface HostKeyRow {
    id: string;
    public_key: string;
    fingerprint: string;
    private_key_sealed: string;
}

/** Same private credential trust root as extension secrets, under its own domain. */
function sealKey(environment: NodeJS.ProcessEnv): Buffer {
    const root = environment.PROPR_CREDENTIAL_ENCRYPTION_KEY?.trim()
        || environment.SYSTEM_TASK_SECRET?.trim()
        || environment.SESSION_SECRET?.trim();
    if (!root) {
        throw new Error('The runner host key needs a private credential root: set PROPR_CREDENTIAL_ENCRYPTION_KEY, SYSTEM_TASK_SECRET or SESSION_SECRET');
    }
    return createHash('sha256').update(`${SEAL_DOMAIN}\0`).update(root).digest();
}

function seal(privatePem: string, environment: NodeJS.ProcessEnv): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', sealKey(environment), iv);
    cipher.setAAD(Buffer.from(HOST_KEY_ID));
    const bytes = Buffer.concat([cipher.update(privatePem), cipher.final()]);
    return [iv, cipher.getAuthTag(), bytes].map(part => part.toString('base64')).join('.');
}

function unseal(value: string, environment: NodeJS.ProcessEnv): string {
    try {
        const [iv, tag, bytes] = value.split('.').map(part => Buffer.from(part, 'base64'));
        const decipher = createDecipheriv('aes-256-gcm', sealKey(environment), iv);
        decipher.setAAD(Buffer.from(HOST_KEY_ID));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(bytes), decipher.final()]).toString();
    } catch {
        throw new Error('The runner host key cannot be unsealed with the current private credential root; restore the original key');
    }
}

/**
 * The instance's Ed25519 host key, created on first use. Runners pin its
 * public key at enrolment and refuse an instance that cannot prove it holds the
 * private key. The private key is sealed and never returned by this function.
 */
export async function getOrCreateRunnerHostKey(
    database: Knex,
    environment: NodeJS.ProcessEnv = process.env
): Promise<RunnerHostKey> {
    const existing = await database<HostKeyRow>('runner_host_keys').where({ id: HOST_KEY_ID }).first();
    if (existing) return { publicKey: existing.public_key, fingerprint: existing.fingerprint };
    const pair = generateKeyPairSync('ed25519');
    const publicKey = String(pair.publicKey.export({ type: 'spki', format: 'pem' })).trim();
    const privatePem = String(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    // Two processes may race to create the key; the first insert wins.
    await database('runner_host_keys')
        .insert({
            id: HOST_KEY_ID,
            public_key: publicKey,
            fingerprint: publicKeyFingerprint(publicKey),
            private_key_sealed: seal(privatePem, environment)
        })
        .onConflict('id')
        .ignore();
    const stored = await database<HostKeyRow>('runner_host_keys').where({ id: HOST_KEY_ID }).first();
    if (!stored) throw new Error('Failed to store the runner host key');
    return { publicKey: stored.public_key, fingerprint: stored.fingerprint };
}

async function hostPrivateKey(database: Knex, environment: NodeJS.ProcessEnv): Promise<KeyObject> {
    await getOrCreateRunnerHostKey(database, environment);
    const row = await database<HostKeyRow>('runner_host_keys').where({ id: HOST_KEY_ID }).first();
    if (!row) throw new Error('The runner host key is missing');
    return createPrivateKey({ key: unseal(row.private_key_sealed, environment), format: 'pem' });
}

/** Sign a runner's challenge with the host key, proving this is the instance it pinned. */
export async function signWithRunnerHostKey(
    database: Knex,
    challenge: Buffer | string,
    environment: NodeJS.ProcessEnv = process.env
): Promise<string> {
    const message = typeof challenge === 'string' ? Buffer.from(challenge) : challenge;
    return sign(null, message, await hostPrivateKey(database, environment)).toString('base64');
}

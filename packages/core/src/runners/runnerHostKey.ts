import {
    createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject
} from 'node:crypto';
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
    let privateKey: KeyObject;
    try {
        privateKey = createPrivateKey({ key: unseal(row.private_key_sealed, environment), format: 'pem' });
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('The runner host key')) throw error;
        throw new Error('The stored runner host private key cannot be loaded; restore the original key');
    }
    const derived = String(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })).trim();
    if (derived !== row.public_key.trim()) {
        throw new Error('The stored runner host private key does not match its public key; restore the original key');
    }
    return privateKey;
}

/**
 * The instance host key, after proving this instance can use it: the sealed
 * private key is unsealed with the current credential root, loaded, and
 * checked against the stored public key. Use this before handing the public
 * key to a runner to pin, so a runner never pins a key this instance cannot
 * sign with (for example after the credential root was lost or changed).
 */
export async function requireUsableRunnerHostKey(
    database: Knex,
    environment: NodeJS.ProcessEnv = process.env
): Promise<RunnerHostKey> {
    const hostKey = await getOrCreateRunnerHostKey(database, environment);
    await hostPrivateKey(database, environment);
    return hostKey;
}

/**
 * The instance host private key, for the runner session server that proves
 * to a connecting runner it is the instance the runner pinned. Never leaves
 * the process.
 */
export async function loadRunnerHostPrivateKey(
    database: Knex,
    environment: NodeJS.ProcessEnv = process.env
): Promise<KeyObject> {
    return hostPrivateKey(database, environment);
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

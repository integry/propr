import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

/** The longest public key text accepted from a runner. */
const MAX_PUBLIC_KEY_LENGTH = 4096;

export interface RunnerPublicKey {
    /** Canonical form: Ed25519 SubjectPublicKeyInfo, PEM encoded. */
    pem: string;
    /** `SHA256:<base64>` over the DER SubjectPublicKeyInfo. */
    fingerprint: string;
}

function fingerprintOf(key: KeyObject): string {
    const der = key.export({ type: 'spki', format: 'der' });
    return `SHA256:${createHash('sha256').update(der).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Parse a runner's public key: an Ed25519 key as SPKI PEM, or the base64 of its
 * SPKI DER. Returns its canonical form, or null when it is not an Ed25519 key.
 */
export function parseRunnerPublicKey(value: unknown): RunnerPublicKey | null {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > MAX_PUBLIC_KEY_LENGTH) return null;
    let key: KeyObject;
    try {
        key = text.startsWith('-----BEGIN')
            ? createPublicKey({ key: text, format: 'pem' })
            : createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    } catch {
        return null;
    }
    if (key.asymmetricKeyType !== 'ed25519') return null;
    return {
        pem: String(key.export({ type: 'spki', format: 'pem' })).trim(),
        fingerprint: fingerprintOf(key)
    };
}

export function publicKeyFingerprint(pem: string): string {
    return fingerprintOf(createPublicKey({ key: pem, format: 'pem' }));
}

/** Constant-time comparison of two strings of possibly different lengths. */
export function constantTimeEqual(left: string, right: string): boolean {
    const a = createHash('sha256').update(left).digest();
    const b = createHash('sha256').update(right).digest();
    return timingSafeEqual(a, b) && left.length === right.length;
}

/** Whether `signature` is the Ed25519 signature of `challenge` by `publicKeyPem`. */
export function verifyRunnerSignature(publicKeyPem: string, challenge: Buffer | string, signature: Buffer | string): boolean {
    try {
        const signatureBytes = typeof signature === 'string' ? Buffer.from(signature, 'base64') : signature;
        if (signatureBytes.length !== 64) return false;
        const message = typeof challenge === 'string' ? Buffer.from(challenge) : challenge;
        return verify(null, message, createPublicKey({ key: publicKeyPem, format: 'pem' }), signatureBytes);
    } catch {
        return false;
    }
}

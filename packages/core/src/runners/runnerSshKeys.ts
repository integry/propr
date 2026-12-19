import { createPublicKey, randomBytes, type KeyObject } from 'node:crypto';
import { opensshEd25519PrivateKeyBody, parseSshEd25519PublicBlob, sshEd25519PublicBlob } from '@propr/shared';

/**
 * Conversions between the Ed25519 keys runners and the instance hold (SPKI
 * and PKCS#8 PEM, as `node:crypto` produces them) and the SSH encodings the
 * runner session's SSH server and client (`ssh2`) take.
 */

function base64Url(value: string): Buffer {
    return Buffer.from(value, 'base64url');
}

/** The 32 public key bytes of an Ed25519 key (public or private). */
export function ed25519PublicKeyBytes(key: KeyObject | string): Buffer {
    const keyObject = typeof key === 'string' ? createPublicKey({ key, format: 'pem' }) : key;
    if (keyObject.asymmetricKeyType !== 'ed25519') throw new Error('Not an Ed25519 key');
    const jwk = keyObject.export({ format: 'jwk' }) as { x?: string };
    if (!jwk.x) throw new Error('Not an Ed25519 key');
    return base64Url(jwk.x);
}

/** The SSH public key blob of an Ed25519 key. */
export function sshPublicKeyBlob(key: KeyObject | string): Buffer {
    return Buffer.from(sshEd25519PublicBlob(ed25519PublicKeyBytes(key)));
}

/** The SPKI PEM of an SSH Ed25519 public key blob, or null when the blob is not one. */
export function spkiPemFromSshBlob(blob: Uint8Array): string | null {
    const raw = parseSshEd25519PublicBlob(blob);
    if (!raw) return null;
    try {
        const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });
        return String(key.export({ type: 'spki', format: 'pem' })).trim();
    } catch {
        return null;
    }
}

/** An Ed25519 private key in the OpenSSH format `ssh2` parses. */
export function opensshPrivateKey(privateKey: KeyObject): string {
    if (privateKey.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private') throw new Error('Not an Ed25519 private key');
    const jwk = privateKey.export({ format: 'jwk' }) as { d?: string; x?: string };
    if (!jwk.d || !jwk.x) throw new Error('Not an Ed25519 private key');
    const body = Buffer.from(opensshEd25519PrivateKeyBody(base64Url(jwk.d), base64Url(jwk.x), randomBytes(4).readUInt32BE(0)));
    const lines = body.toString('base64').match(/.{1,70}/g) ?? [];
    return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

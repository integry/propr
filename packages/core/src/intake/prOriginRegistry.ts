import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** Positive origin evidence only. A receipt does not grant execution or publication. */
const HOST = 'github.com';
const DOMAIN = 'propr-pr-origin-v1';
const MAX_BYTES = 256 * 1024;
const MAX_ISSUERS = 64;
const MAX_ORIGINS = 2048;
const GITHUB_ID = /^[1-9][0-9]{0,19}$/;
// Match the packaged API's canonical t-<id> hostname identity (61 chars).
// Never normalize an issuer: its exact ID is part of the signed receipt.
const INSTANCE_ID = /^[a-z0-9](?:[a-z0-9-]{0,59}[a-z0-9])?$/;
const SPKI_BYTES = 44;
const SIGNATURE_BYTES = 64;
type Registry = Map<string, { key: KeyObject; repositories: Set<string> }>;

export type PrOriginDisposition = 'self' | 'foreign' | 'unknown';
export type PrOriginLookup = (repository: unknown, pullRequestNumber: unknown) => PrOriginDisposition;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstanceId(value: unknown): value is string {
    return typeof value === 'string' && INSTANCE_ID.test(value);
}

function isRepositoryId(value: unknown): value is string {
    return typeof value === 'string' && GITHUB_ID.test(value);
}

function isPositiveNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Dotcom identity from the authenticated GitHub webhook or REST resource. */
function repositoryId(repository: unknown): string | undefined {
    if (!isRecord(repository) || typeof repository.html_url !== 'string') return undefined;
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(repository.html_url)) return undefined;
    return isPositiveNumber(repository.id) ? String(repository.id) : undefined;
}

function exactBase64Url(value: unknown, length: number): Buffer | undefined {
    if (typeof value !== 'string' || value.length !== Math.ceil(length * 8 / 6) || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
    const bytes = Buffer.from(value, 'base64url');
    return bytes.length === length && bytes.toString('base64url') === value ? bytes : undefined;
}

function configuredIssuers(entries: unknown[]): Registry | undefined {
    const issuers: Registry = new Map();
    const fingerprints = new Set<string>();
    for (const raw of entries) {
        if (!isRecord(raw) || !isInstanceId(raw.id) || !Array.isArray(raw.repositories)
            || raw.repositories.length === 0 || raw.repositories.length > MAX_ORIGINS || !raw.repositories.every(isRepositoryId)) return undefined;
        const bytes = exactBase64Url(raw.publicKey, SPKI_BYTES);
        if (!bytes) return undefined;
        const fingerprint = bytes.toString('base64url');
        if (issuers.has(raw.id) || fingerprints.has(fingerprint)) return undefined;
        try {
            const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
            if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(bytes)) return undefined;
            issuers.set(raw.id, { key, repositories: new Set(raw.repositories) });
            fingerprints.add(fingerprint);
        } catch {
            return undefined;
        }
    }
    return issuers;
}

interface PrOriginReceipt {
    lane: string;
    issuer: string;
    message: Buffer;
    signature: Buffer;
    key: KeyObject;
}

function readReceipt(raw: unknown, issuers: Registry): PrOriginReceipt | undefined {
    if (!isRecord(raw) || raw.host !== HOST || !isRepositoryId(raw.repositoryId)
        || !isPositiveNumber(raw.pullRequestNumber) || !isInstanceId(raw.issuer)) return undefined;
    const trusted = issuers.get(raw.issuer);
    const signature = exactBase64Url(raw.signature, SIGNATURE_BYTES);
    if (!trusted?.repositories.has(raw.repositoryId) || !signature) return undefined;
    const message = Buffer.from(JSON.stringify([DOMAIN, HOST, raw.repositoryId, raw.pullRequestNumber, raw.issuer]), 'utf8');
    return { lane: `${raw.repositoryId}/${raw.pullRequestNumber}`, issuer: raw.issuer, message, signature, key: trusted.key };
}

function confirmedIssuer(receipts: PrOriginReceipt[]): string | null {
    let owner: string | null = null;
    // Once a key proves this exact PR, repeated rows from that key add no evidence.
    for (const receipt of receipts) {
        if (receipt.issuer === owner || !verify(null, receipt.message, receipt.key, receipt.signature)) continue;
        // Distinct authenticated receipts stay ambiguous. Never prefer the
        // locally configured instance or the last receipt in a file.
        if (owner !== null) return null;
        owner = receipt.issuer;
    }
    return owner;
}

export function parsePrOriginRegistry(document: unknown, localInstance: unknown): PrOriginLookup | undefined {
    if (!isInstanceId(localInstance) || !isRecord(document) || document.version !== 1
        || !Array.isArray(document.issuers) || document.issuers.length > MAX_ISSUERS
        || !Array.isArray(document.origins) || document.origins.length > MAX_ORIGINS) return undefined;
    const issuers = configuredIssuers(document.issuers);
    if (!issuers) return undefined;
    const origins = new Map<string, PrOriginReceipt[]>();
    for (const entry of document.origins) {
        const receipt = readReceipt(entry, issuers);
        if (!receipt) continue;
        const previous = origins.get(receipt.lane);
        if (previous) previous.push(receipt);
        else origins.set(receipt.lane, [receipt]);
    }
    const verified = new Map<string, string | null>();
    return (repo, number) => {
        const id = repositoryId(repo);
        if (!id || !isPositiveNumber(number)) return 'unknown';
        const lane = `${id}/${number}`;
        const receipts = origins.get(lane);
        if (!receipts) return 'unknown';
        // Verify signatures only for the target PR, once per snapshot.
        const origin = verified.has(lane) ? verified.get(lane) : confirmedIssuer(receipts);
        verified.set(lane, origin ?? null);
        return origin ? (origin === localInstance ? 'self' : 'foreign') : 'unknown';
    };
}

/** Opt in via an operator-owned file supplied outside every source checkout. */
export async function readPrOriginRegistry(env: NodeJS.ProcessEnv = process.env): Promise<PrOriginLookup | undefined> {
    const path = env.PROPR_PR_ORIGIN_REGISTRY_FILE;
    const localInstance = env.PROPR_INSTANCE_ID?.trim();
    if (!path || !isAbsolute(path) || !isInstanceId(localInstance)) return undefined;
    try {
        // Bound memory even if a file is replaced or grows while reading. No
        // device/FIFO reads, URL loading, secrets, repository text, or config writes.
        const flags = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
        const file = await open(path, flags);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > MAX_BYTES) return undefined;
            const buffer = Buffer.alloc(stat.size + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
                if (bytesRead === 0) break;
                length += bytesRead;
            }
            if (length !== stat.size) return undefined;
            return parsePrOriginRegistry(JSON.parse(buffer.subarray(0, length).toString('utf8')), localInstance);
        } finally {
            await file.close();
        }
    } catch {
        // An unavailable or unreadable registry is unknown, not evidence that
        // this instance or a peer owns the PR.
        return undefined;
    }
}

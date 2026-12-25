/**
 * Stage 1b registry ingress for the verified public pnpm raw-artifact producer.
 * Trusted worker code, not a package manager, opens only direct fixed official
 * npm registry HTTPS connections to vetted public IPs. No provider, repository
 * script, container, runtime settings or persistent-volume caller is enabled.
 */
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { checkServerIdentity, rootCertificates } from 'node:tls';
import { isPublicRemoteAddress } from '../../services/remoteImageFetch.js';
import { isVerifiedPublicPnpmSeedPlan, loadPublicPnpmSeedPlan, type PublicPnpmSeedPackage, type PublicPnpmSeedPlan,
    type PublicPnpmSeedSource } from './publicPnpmSeedPlan.js';
import { createPublicPnpmSeedArtifact, discardCreatedPublicPnpmSeedArtifact, type PublicPnpmTarballSource } from './publicPnpmSeedArtifact.js';
import type { DependencySeedArtifact } from './repositoryDependencySeedVolumes.js';

const REGISTRY_HOST = 'registry.npmjs.org';
const REGISTRY_ORIGIN = `https://${REGISTRY_HOST}`;
const MAX_DNS_RESULTS = 16;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_REQUESTS = 2_000;
const MAX_CHUNKS = 8192;
const REQUEST_TIMEOUT_MS = 30_000;
const WHOLE_TIMEOUT_MS = 180_000;
const MAX_HEADER_BYTES = 16 * 1024;

interface RegistryAddress { address: string; family: number }

/** Internal test seam: real production defaults are fixed direct DNS/HTTPS, not caller-provided endpoints. */
export interface PublicPnpmRegistryTransportDependencies {
    resolve(host: string): Promise<RegistryAddress[]>;
    request(options: https.RequestOptions, onResponse: (response: IncomingMessage) => void): ClientRequest;
}
const defaultDependencies: PublicPnpmRegistryTransportDependencies = {
    resolve: host => lookup(host, { all: true, verbatim: true }),
    request: (options, onResponse) => https.request(options, onResponse),
};

interface RegistryProducerOptions {
    /** Optional existing issued plan when a future caller has already selected a seed scope. */
    expectedPlan?: PublicPnpmSeedPlan;
    maxBytes?: number;
    signal?: AbortSignal;
    /** Internal shorter per-request deadline (e.g. deterministic cancellation tests), never extends the fixed ceiling. */
    requestTimeoutMs?: number;
}
export type PublicPnpmRegistrySeedResult =
    | { produced: true; plan: PublicPnpmSeedPlan; artifact: DependencySeedArtifact }
    | { produced: false; reason: 'invalid-source' | 'source-unavailable' | 'unsupported-input' | 'plan-changed' | 'artifact-unavailable' };

class RegistryTransportError extends Error {
    constructor() { super('Public pnpm registry unavailable'); }
}
function requireRegistry(condition: unknown): asserts condition {
    if (!condition) throw new RegistryTransportError();
}
function boundedInteger(value: number | undefined, max: number): number {
    const number = value ?? max;
    requireRegistry(Number.isSafeInteger(number) && number > 0 && number <= max);
    return number;
}

/** Belt-and-suspenders: accept only the canonical path for a package already
 * selected from the frozen verified plan. No URL input controls the request. */
function registryPath(entry: PublicPnpmSeedPackage): string {
    requireRegistry(entry.name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(entry.name));
    requireRegistry(entry.version.length <= 64 && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(entry.version));
    requireRegistry(/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity));
    const pathname = `/${entry.name}/-/${entry.name.split('/').at(-1)}-${entry.version}.tgz`;
    requireRegistry(entry.tarball === `${REGISTRY_ORIGIN}${pathname}`);
    return pathname;
}

/** A DNS lookup may not support cancellation; ignore a late answer, never dial
 * it after the request deadline or caller cancellation. */
function beforeAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(new RegistryTransportError());
        signal.addEventListener('abort', aborted, { once: true });
        operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
        if (signal.aborted) aborted();
    });
}

async function resolveRegistryAddress(dependencies: PublicPnpmRegistryTransportDependencies, signal: AbortSignal): Promise<RegistryAddress> {
    requireRegistry(!signal.aborted);
    const answer = await beforeAbort(dependencies.resolve(REGISTRY_HOST), signal);
    requireRegistry(Array.isArray(answer) && answer.length > 0 && answer.length <= MAX_DNS_RESULTS);
    // Keep the actual primitive values we vetted, never re-read a resolver's
    // mutable answer when constructing the connection.
    const addresses = answer.map(item => ({ address: item?.address, family: item?.family }));
    // Reuse the stricter image-fetch public address classifier (including
    // benchmark, documentation, NAT64, mapped/link-local/reserved ranges), and
    // also refuse Azure's fabric endpoint with an otherwise public-looking IP.
    requireRegistry(addresses.every(item => !!item && typeof item.address === 'string' && !item.address.includes('%')
        && (item.family === 4 || item.family === 6) && isIP(item.address) === item.family
        && item.address !== '168.63.129.16' && isPublicRemoteAddress(item.address, item.family)));
    requireRegistry(!signal.aborted);
    // Single pinned dial; no retries, hostname re-resolution or fallback to
    // the default/global agent's DNS or environmental proxy.
    return { address: addresses[0].address, family: addresses[0].family };
}

function requestOptions(address: RegistryAddress, pathname: string, agent: https.Agent): https.RequestOptions {
    return {
        protocol: 'https:', hostname: address.address, family: address.family, port: 443, method: 'GET', path: pathname,
        agent, servername: REGISTRY_HOST, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        // Explicit bundled roots, not NODE_EXTRA_CA_CERTS, SSL_CERT_FILE,
        // custom system roots or an ambient TLS verification toggle.
        ca: [...rootCertificates],
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(REGISTRY_HOST, certificate),
        maxHeaderSize: MAX_HEADER_BYTES, insecureHTTPParser: false, joinDuplicateHeaders: false,
        headers: { Host: REGISTRY_HOST, Accept: 'application/octet-stream', 'Accept-Encoding': 'identity',
            'User-Agent': 'ProPR public dependency seed', Connection: 'close' },
    };
}

function contentLength(response: IncomingMessage, maxBytes: number): number {
    requireRegistry(response.statusCode === 200 && Array.isArray(response.rawHeaders)
        && response.rawHeaders.length % 2 === 0 && response.rawHeaders.length <= 256);
    const values = (name: string) => response.rawHeaders.flatMap((header, index) => index % 2 === 0 && header.toLowerCase() === name ? [response.rawHeaders[index + 1]] : []);
    const lengths = values('content-length'), encodings = values('content-encoding');
    requireRegistry(lengths.length === 1 && encodings.length <= 1 && values('transfer-encoding').length === 0 && response.headers['transfer-encoding'] === undefined);
    const encoding = response.headers['content-encoding'];
    requireRegistry(encodings.length === 0 ? encoding === undefined : typeof encoding === 'string' && encoding === encodings[0] && encoding.toLowerCase() === 'identity');
    const raw = response.headers['content-length'];
    requireRegistry(typeof raw === 'string' && raw === lengths[0] && /^[1-9]\d{0,8}$/.test(raw));
    const length = Number(raw);
    requireRegistry(Number.isSafeInteger(length) && length >= 3 && length <= maxBytes);
    return length; // no HTTP decompression, chunked/unknown bodies or redirects
}

interface RegistryResponse {
    response: IncomingMessage;
    close(): void;
    failed(): boolean;
}

/** Request with an explicitly constructed one-shot HTTPS agent. The proxyEnv
 * option is recognized on Node versions which support environment proxies;
 * older supported versions simply ignore the empty option. */
function openRegistryResponse({ address, pathname, dependencies, signal, release }: {
    address: RegistryAddress; pathname: string; dependencies: PublicPnpmRegistryTransportDependencies; signal: AbortSignal; release: () => void;
}): Promise<RegistryResponse> {
    const agentOptions: https.AgentOptions & { proxyEnv: Record<string, string> } = { keepAlive: false, maxSockets: 1, maxFreeSockets: 0, proxyEnv: {} };
    const agent = new https.Agent(agentOptions);
    return new Promise((resolve, reject) => {
        let request: ClientRequest | undefined;
        let response: IncomingMessage | undefined;
        let closed = false, failed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            signal.removeEventListener('abort', fail);
            // Cleanup is idempotent and all resources are released even if a
            // transport teardown unexpectedly throws.
            try { response?.destroy(); } catch { /* no raw transport errors */ }
            try { request?.destroy(); } catch { /* no raw transport errors */ }
            try { agent.destroy(); } catch { /* no raw transport errors */ }
            release();
        };
        const fail = () => {
            failed = true;
            close();
            reject(new RegistryTransportError());
        };
        signal.addEventListener('abort', fail, { once: true });
        if (signal.aborted) { fail(); return; }
        try {
            request = dependencies.request(requestOptions(address, pathname, agent), incoming => {
                if (closed || signal.aborted) {
                    incoming.on('error', () => undefined);
                    incoming.destroy();
                    fail();
                    return;
                }
                response = incoming;
                incoming.on('error', fail);
                incoming.on('aborted', fail);
                resolve({ response: incoming, close, failed: () => failed });
            });
            request.on('error', fail);
            if (closed || signal.aborted) { request.destroy(); fail(); }
            else request.end();
        } catch { fail(); }
    });
}

/** A single sequential one-shot source for a single verified plan. */
function registryTarballSource(plan: PublicPnpmSeedPlan, limit: number, timeoutMs: number,
    dependencies: PublicPnpmRegistryTransportDependencies): PublicPnpmTarballSource {
    requireRegistry(isVerifiedPublicPnpmSeedPlan(plan) && plan.packages.length > 0 && plan.packages.length <= MAX_REQUESTS);
    let next = 0, total = 0, active = false;
    return {
        async open(entry, options) {
            requireRegistry(!active && next < plan.packages.length && plan.packages[next] === entry && !options.signal.aborted);
            const pathname = registryPath(entry);
            const maxBytes = Math.min(boundedInteger(options.maxBytes, MAX_TARBALL_BYTES), limit - total);
            requireRegistry(maxBytes >= 3);
            next++;
            active = true;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const signal = AbortSignal.any([options.signal, controller.signal]);
            const release = () => { clearTimeout(timer); active = false; };
            let opened: RegistryResponse | undefined;
            try {
                const address = await resolveRegistryAddress(dependencies, signal);
                opened = await openRegistryResponse({ address, pathname, dependencies, signal, release });
                const connection = opened;
                requireRegistry(!signal.aborted && !connection.failed());
                const length = contentLength(connection.response, maxBytes);
                return {
                    contentLength: length,
                    chunks: (async function* () {
                        let received = 0, count = 0;
                        try {
                            for await (const raw of connection.response) {
                                requireRegistry(!signal.aborted && !connection.failed() && ++count <= MAX_CHUNKS && raw instanceof Uint8Array
                                    && raw.byteLength <= length - received && raw.byteLength <= limit - total);
                                received += raw.byteLength;
                                total += raw.byteLength;
                                yield raw;
                            }
                            requireRegistry(!signal.aborted && !connection.failed() && received === length && connection.response.complete);
                        } catch { throw new RegistryTransportError(); }
                        finally { connection.close(); }
                    })(),
                    close: connection.close,
                };
            } catch {
                if (opened) opened.close(); else release();
                throw new RegistryTransportError();
            }
        },
    };
}

/**
 * Internal actual producer entry. Freshly issue the verified public plan
 * immediately before any registry traffic, optionally compare the already
 * selected seed-scope plan, and stream only its canonical tarballs into the
 * bounded artifact writer. No production task/volume/runtime caller yet.
 */
export async function producePublicPnpmRegistrySeedArtifact(directory: string, source: PublicPnpmSeedSource,
    options: RegistryProducerOptions = {}, dependencies = defaultDependencies): Promise<PublicPnpmRegistrySeedResult> {
    try {
        const limit = boundedInteger(options.maxBytes, MAX_TOTAL_BYTES), requestTimeout = boundedInteger(options.requestTimeoutMs, REQUEST_TIMEOUT_MS);
        // Capture the internal request/resolver hooks before awaiting source
        // validation, just as the planner captures its authenticated client.
        const transport = Object.freeze({ resolve: dependencies.resolve.bind(dependencies), request: dependencies.request.bind(dependencies) });
        const expected = options.expectedPlan;
        if (expected && !isVerifiedPublicPnpmSeedPlan(expected)) return { produced: false, reason: 'plan-changed' };
        const signals = [AbortSignal.timeout(WHOLE_TIMEOUT_MS), source.signal, options.signal].filter((signal): signal is AbortSignal => !!signal);
        const signal = AbortSignal.any(signals);
        const result = await loadPublicPnpmSeedPlan({ ...source, signal });
        if (!result.eligible) return { produced: false, reason: result.reason };
        if (expected && JSON.stringify(result.plan) !== JSON.stringify(expected)) return { produced: false, reason: 'plan-changed' };
        requireRegistry(!signal.aborted);
        const artifact = await createPublicPnpmSeedArtifact(directory, result.plan, registryTarballSource(result.plan, limit, requestTimeout, transport), { maxBytes: limit, signal });
        // The writer owns cancellation until it returns. If this caller's
        // combined deadline expired between its return and our continuation,
        // discard only that exact writer-owned receipt before declining.
        if (signal.aborted) {
            await discardCreatedPublicPnpmSeedArtifact(artifact);
            return { produced: false, reason: 'artifact-unavailable' };
        }
        return { produced: true, plan: result.plan, artifact };
    } catch { return { produced: false, reason: 'artifact-unavailable' }; }
}

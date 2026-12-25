import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { observeLocalWorkerStorage, sameLocalWorkerStorage, type LocalWorkerStorageObservation } from '../../git/localWorkerStorageProof.js';
import type { LocalDockerObservation, StagedLocalDockerLaunch, StagedCheckoutMount } from './stagedWorktreeLocalStop.js';

declare const proofBrand: unique symbol;
export interface LocalDockerStopProof { readonly [proofBrand]: true }
const proofs = new WeakMap<LocalDockerStopProof, Readonly<{ launch: StagedLocalDockerLaunch; observation: LocalDockerObservation; recheckWorkerStorage?: () => Promise<LocalWorkerStorageObservation | null> }>>();
export function readLocalDockerStopProof(proof: LocalDockerStopProof) { return proofs.get(proof); }

const exec = promisify(execFile);
const immutableId = /^[a-f0-9]{64}$/;

const canonicalPosixPath = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/')
    && path.posix.resolve(value) === value && !value.includes('\0');
const within = (parent: string, child: string): boolean => parent === '/' || child === parent || child.startsWith(parent + '/');

interface InspectedMount { Type: string; Source?: string; Destination: string; RW: boolean }

function validInspectedMount(mount: unknown): mount is InspectedMount {
    if (!mount || typeof mount !== 'object') return false;
    const value = mount as Partial<InspectedMount>;
    return ['bind', 'volume', 'tmpfs', 'image'].includes(value.Type ?? '') && canonicalPosixPath(value.Destination)
        && typeof value.RW === 'boolean' && (value.Type !== 'bind' || canonicalPosixPath(value.Source));
}

function bindMatches(mount: InspectedMount, source: string, destination: string, writable: boolean): boolean {
    return mount.Type === 'bind' && mount.Source === source && mount.Destination === destination && mount.RW === writable;
}

/**
 * The actual created container must have exactly the declared writable checkout
 * bind. Worker-owned Git's exact read-only .git overlay is allowed, as is a
 * separate read-only parent-source mount; neither substitutes for the checkout.
 * Additional bind aliases, writable parent sources or overlapping destinations
 * are ambiguous and cannot support this narrow observation.
 */
function exactCheckoutMounts(raw: unknown, expected: StagedCheckoutMount): boolean {
    if (!Array.isArray(raw) || !raw.every(validInspectedMount)) return false;
    let checkoutCount = 0, gitOverlayCount = 0;
    for (const mount of raw as InspectedMount[]) {
        const { Type, Source, Destination, RW } = mount;
        if (bindMatches(mount, expected.source, expected.destination, true)) {
            checkoutCount++;
            continue;
        }
        if (bindMatches(mount, path.posix.join(expected.source, '.git'), path.posix.join(expected.destination, '.git'), false)) {
            gitOverlayCount++;
            continue;
        }
        if (within(expected.destination, Destination) || within(Destination, expected.destination)) return false;
        if (Source && canonicalPosixPath(Source)) {
            if (within(expected.source, Source) || within(Source, expected.source) && (Type !== 'bind' || RW)) return false;
        }
    }
    return checkoutCount === 1 && gitOverlayCount <= 1;
}

/** Obtain evidence only for a direct Unix-socket client. Refuse remote/context
 * aliases and unknown socket identities; never report CLI errors/arguments/env. */
export async function localDockerStopProbe(launch: StagedLocalDockerLaunch, expected: StagedCheckoutMount, env: NodeJS.ProcessEnv, cwd?: string): Promise<{
    created(id: string): Promise<boolean>;
    stopped(id: string): Promise<LocalDockerStopProof | null>;
} | null> {
    const environment = { ...env };
    const checkoutMount = Object.freeze({ source: expected.source, destination: expected.destination, worktreesRoot: expected.worktreesRoot });
    const call = async (args: string[], client = environment) => (await exec('docker', args,
        { env: client, cwd, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
    try {
        if (!canonicalPosixPath(checkoutMount.source) || !canonicalPosixPath(checkoutMount.destination)
            || checkoutMount.source === '/' || checkoutMount.destination === '/' || await fs.realpath(checkoutMount.source) !== checkoutMount.source) return null;
        if (environment.DOCKER_CONTEXT && (environment.DOCKER_CONTEXT !== 'default' || environment.DOCKER_HOST)) return null;
        if (environment.DOCKER_TLS_VERIFY || environment.DOCKER_CERT_PATH) return null;
        if (await call(['context', 'show']) !== 'default') return null;
        const endpoint = environment.DOCKER_HOST || await call(['context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}']);
        if (!endpoint.startsWith('unix://')) return null;
        const socket = endpoint.slice('unix://'.length);
        if (!path.isAbsolute(socket) || path.resolve(socket) !== socket) return null;
        const socketIdentity = async () => {
            const real = await fs.realpath(socket);
            const stat = await fs.stat(real, { bigint: true });
            if (!stat.isSocket()) throw new Error('Not a local socket');
            return `${real}:${stat.dev}:${stat.ino}`;
        };
        const socketBefore = await socketIdentity();
        // Context selection is mutable. All daemon-facing observations use this
        // resolved explicit socket, even if the user's context changes mid-call.
        const pinnedEnvironment: NodeJS.ProcessEnv = { ...environment, DOCKER_HOST: endpoint };
        delete pinnedEnvironment.DOCKER_CONTEXT;
        const pinned = (args: string[]) => call(['--host', endpoint, ...args], pinnedEnvironment);
        const daemonId = await pinned(['info', '--format', '{{.ID}}']);
        if (!/^[A-Za-z0-9:_-]{1,128}$/.test(daemonId)) return null;
        const sameDaemon = async () => await call(['context', 'show']) === 'default'
            && (environment.DOCKER_HOST || await call(['context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}'])) === endpoint
            && await socketIdentity() === socketBefore && await pinned(['info', '--format', '{{.ID}}']) === daemonId
            && await socketIdentity() === socketBefore;
        if (!await sameDaemon()) return null;
        let createdId: string | undefined;
        let initialStorage: LocalWorkerStorageObservation | null = null;
        const createdMounts = async (id: string): Promise<boolean> => {
            const value = await pinned(['inspect', '--type', 'container', '--format', '{{.Id}} {{.State.Status}}\n{{json .Mounts}}', id]);
            const separator = value.indexOf('\n');
            return separator >= 0 && value.slice(0, separator) === `${id} created`
                && exactCheckoutMounts(JSON.parse(value.slice(separator + 1)), checkoutMount);
        };
        const absent = async (id: string): Promise<boolean> => await sameDaemon()
            && await pinned(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`]) === '' && await sameDaemon();
        const storageStopped = async (id: string): Promise<LocalWorkerStorageObservation | null> => {
            try {
                if (!initialStorage || !await absent(id)) return null;
                const current = await observeLocalWorkerStorage(checkoutMount, socket, pinned);
                return sameLocalWorkerStorage(initialStorage, current) && await absent(id) ? current : null;
            } catch { return null; }
        };
        return {
            async created(id) {
                try {
                    if (createdId || !immutableId.test(id) || !await sameDaemon()) return false;
                    if (!await createdMounts(id) || !await sameDaemon()) return false;
                    initialStorage = await observeLocalWorkerStorage(checkoutMount, socket, pinned);
                    // A positive worker mapping is collected while the exact
                    // agent container is still inert, before start is issued.
                    if (initialStorage && (!await createdMounts(id) || !await sameDaemon())) return false;
                    createdId = id;
                    return true;
                } catch { return false; }
            },
            async stopped(id) {
                try {
                    if (createdId !== id || !await absent(id)) return null;
                    // A successful exact inventory query after admission.finish,
                    // not a missing-name/inspect error, proves the known ID absent.
                    const storage = await storageStopped(id);
                    if (!await absent(id)) return null;
                    const observation = Object.freeze({ daemonId, containerId: id, checkoutMount, socketIdentity: createHash('sha256').update('propr:local-worktree-socket:v1\0').update(socketBefore).digest('hex') });
                    const proof = Object.freeze({}) as LocalDockerStopProof;
                    proofs.set(proof, Object.freeze({ launch, observation, ...(storage && { recheckWorkerStorage: () => storageStopped(id) }) }));
                    return proof;
                } catch { return null; }
            },
        };
    } catch { return null; }
}

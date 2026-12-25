import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LocalDockerObservation, StagedLocalDockerLaunch } from './stagedWorktreeLocalStop.js';

declare const proofBrand: unique symbol;
export interface LocalDockerStopProof { readonly [proofBrand]: true }
const proofs = new WeakMap<LocalDockerStopProof, Readonly<{ launch: StagedLocalDockerLaunch; observation: LocalDockerObservation }>>();
export function readLocalDockerStopProof(proof: LocalDockerStopProof) { return proofs.get(proof); }

const exec = promisify(execFile);
const immutableId = /^[a-f0-9]{64}$/;

/** Obtain evidence only for a direct Unix-socket client. Refuse remote/context
 * aliases and unknown socket identities; never report CLI errors/arguments/env. */
export async function localDockerStopProbe(launch: StagedLocalDockerLaunch, env: NodeJS.ProcessEnv, cwd?: string): Promise<{
    created(id: string): Promise<boolean>;
    stopped(id: string): Promise<LocalDockerStopProof | null>;
} | null> {
    const environment = { ...env };
    const call = async (args: string[]) => (await exec('docker', args,
        { env: environment, cwd, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
    try {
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
        const daemonId = await call(['info', '--format', '{{.ID}}']);
        if (!/^[A-Za-z0-9:_-]{1,128}$/.test(daemonId)) return null;
        const sameDaemon = async () => await call(['context', 'show']) === 'default'
            && (environment.DOCKER_HOST || await call(['context', 'inspect', 'default', '--format', '{{.Endpoints.docker.Host}}'])) === endpoint
            && await socketIdentity() === socketBefore && await call(['info', '--format', '{{.ID}}']) === daemonId
            && await socketIdentity() === socketBefore;
        if (!await sameDaemon()) return null;
        let createdId: string | undefined;
        return {
            async created(id) {
                try {
                    if (createdId || !immutableId.test(id) || !await sameDaemon()) return false;
                    const value = await call(['inspect', '--type', 'container', '--format', '{{.Id}} {{.State.Status}}', id]);
                    if (value !== `${id} created` || !await sameDaemon()) return false;
                    createdId = id;
                    return true;
                } catch { return false; }
            },
            async stopped(id) {
                try {
                    if (createdId !== id || !await sameDaemon()) return null;
                    // A successful exact inventory query after admission.finish,
                    // not a missing-name/inspect error, proves the known ID absent.
                    if (await call(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`]) !== '' || !await sameDaemon()) return null;
                    const observation = Object.freeze({ daemonId, containerId: id, socketIdentity: createHash('sha256').update('propr:local-worktree-socket:v1\0').update(socketBefore).digest('hex') });
                    const proof = Object.freeze({}) as LocalDockerStopProof;
                    proofs.set(proof, Object.freeze({ launch, observation }));
                    return proof;
                } catch { return null; }
            },
        };
    } catch { return null; }
}

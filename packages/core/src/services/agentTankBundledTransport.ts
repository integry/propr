/**
 * Where a bundled Agent Tank probe can run for an agent.
 *
 * - `docker`: a local Docker daemon is reachable (`DOCKER_HOST`, or the
 *   default socket): the probe runs in a `docker run` of the agent image, as it
 *   always has. A `--legacy-docker` Fly deploy runs dockerd in its Machine and
 *   stays here.
 * - `remote`: no daemon, and the agent runs on Sprites or Fly Machines: the
 *   probe runs on that runtime (see `agentTankRemoteProbe.ts`).
 * - `unavailable`: neither; the reason is shown in Settings and `propr doctor`
 *   instead of a silent `bundled_run_failed`.
 *
 * The choice mirrors remote logins (`agentLoginRemote.ts`): Docker whenever
 * there is a daemon, otherwise the agent's remote runtime.
 */

import fs from 'node:fs';
import type { AgentConfig } from '../agents/types.js';
import { FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME, selectedAgentRuntimeName } from '../agents/runtime/runtimeSelection.js';
import type { RemoteLoginProcess, RemoteLoginRequest } from '../agents/runtime/remoteLogin.js';
import type { RemoteAgentTankBackend } from './agentTankRemoteProbe.js';
import logger from '../utils/logger.js';

export type BundledAgentTankTransport =
    | { kind: 'docker' }
    | { kind: 'remote'; runtime: string; backend: RemoteAgentTankBackend }
    | { kind: 'unavailable'; reason: string };

export interface BundledTransportDependencies {
    /** A Docker daemon this process can drive. */
    dockerAvailable(): boolean;
    /** The runtime the agent runs on (its own setting, else the instance's or the worker's). */
    runtimeOf(agent: AgentConfig): Promise<string>;
    /** A backend that starts the probe on `runtime`, or why it cannot. */
    remoteBackend(runtime: string): RemoteAgentTankBackend | { unavailable: string } | Promise<RemoteAgentTankBackend | { unavailable: string }>;
}

/** A local Docker daemon: DOCKER_HOST, or the default socket (the same test remote logins use). */
export function localDockerDaemonAvailable(
    environment: NodeJS.ProcessEnv = process.env,
    exists: (path: string) => boolean = fs.existsSync,
): boolean {
    if (environment.DOCKER_HOST?.trim()) return true;
    return exists('/var/run/docker.sock');
}

export const NO_DOCKER_DAEMON_REASON = 'Bundled Agent Tank runs its usage probe in a Docker container for the docker agent runtime, '
    + 'and no Docker daemon is reachable here (DOCKER_HOST is unset and /var/run/docker.sock does not exist). '
    + 'Run agents on Sprites or Fly Machines (the probe then runs there), deploy with --legacy-docker, or use an external Agent Tank.';

async function defaultRuntimeOf(agent: AgentConfig): Promise<string> {
    try {
        const { effectiveAgentRuntimeName } = await import('../agents/runtime/agentRuntimePackageProfile.js');
        return await effectiveAgentRuntimeName(agent);
    } catch (error) {
        logger.debug({ error: (error as Error).message }, 'Could not read the worker agent runtime; using this process environment');
        return selectedAgentRuntimeName(agent);
    }
}

type LoginRuntime = { startLogin(request: RemoteLoginRequest): Promise<RemoteLoginProcess> };

/** Starts the probe through the runtime's shared instance, so Sprites use this process's one pool. */
function runtimeBackend(runtime: string): RemoteAgentTankBackend {
    return {
        runtime,
        async start(request) {
            const { getAgentRuntime } = await import('../agents/runtime/registry.js');
            const instance = getAgentRuntime({ runtime }) as unknown as Partial<LoginRuntime>;
            if (typeof instance.startLogin !== 'function') throw new Error(`Agent runtime "${runtime}" cannot start an Agent Tank probe`);
            return instance.startLogin(request);
        },
    };
}

async function defaultRemoteBackend(runtime: string, environment: NodeJS.ProcessEnv = process.env): Promise<RemoteAgentTankBackend | { unavailable: string }> {
    if (runtime === SPRITES_AGENT_RUNTIME) {
        let token: string | undefined;
        try { const { instanceSpriteCredentials } = await import('../agents/runtime/sprites/spriteCredentials.js'); token = (await (await instanceSpriteCredentials()).current()).token; }
        catch { return { unavailable: 'Could not read the Sprites credential store for the Agent Tank probe.' }; }
        if (!token) {
            return { unavailable: 'Bundled Agent Tank runs its usage probe on Sprites for these agents: connect a token in Settings or set PROPR_SPRITES_TOKEN on the ProPR app.' };
        }
        return runtimeBackend(runtime);
    }
    if (runtime === FLY_MACHINES_AGENT_RUNTIME) {
        const token = environment.PROPR_FLY_API_TOKEN?.trim() || environment.FLY_API_TOKEN?.trim();
        if (!token || !environment.PROPR_FLY_APP?.trim() || !environment.PROPR_FLY_IMAGE?.trim()) {
            return { unavailable: 'Bundled Agent Tank runs its usage probe on Fly Machines for these agents: set PROPR_FLY_API_TOKEN (or FLY_API_TOKEN), PROPR_FLY_APP and PROPR_FLY_IMAGE on the ProPR app.' };
        }
        return runtimeBackend(runtime);
    }
    return { unavailable: `Agent runtime "${runtime}" cannot run the bundled Agent Tank probe without a local Docker daemon.` };
}

const defaults: BundledTransportDependencies = {
    dockerAvailable: () => localDockerDaemonAvailable(),
    runtimeOf: defaultRuntimeOf,
    remoteBackend: runtime => defaultRemoteBackend(runtime),
};
let dependencies: BundledTransportDependencies = defaults;

/** Test seam: replace any dependency; call with no argument to restore the defaults. */
export function setBundledTransportDependencies(overrides?: Partial<BundledTransportDependencies>): void {
    dependencies = overrides ? { ...defaults, ...overrides } : defaults;
}

/** Whether a Docker daemon is reachable; decided once per probe for every agent. */
export function bundledDockerAvailable(): boolean {
    return dependencies.dockerAvailable();
}

/** Where the bundled probe runs for `agent`, given whether Docker is available. */
export async function resolveBundledTransport(agent: AgentConfig, docker = bundledDockerAvailable()): Promise<BundledAgentTankTransport> {
    if (docker) return { kind: 'docker' };
    const runtime = await dependencies.runtimeOf(agent);
    if (runtime !== SPRITES_AGENT_RUNTIME && runtime !== FLY_MACHINES_AGENT_RUNTIME) {
        return { kind: 'unavailable', reason: NO_DOCKER_DAEMON_REASON };
    }
    const backend = await dependencies.remoteBackend(runtime);
    if ('unavailable' in backend) return { kind: 'unavailable', reason: backend.unavailable };
    return { kind: 'remote', runtime, backend };
}

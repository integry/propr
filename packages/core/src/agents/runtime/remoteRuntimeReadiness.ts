import type { AgentConfig } from '../types.js';
import { isDigestImageReference, type RemoteRunnerAgentImageStatus, type RunnerImageProbe } from '@propr/shared';
import { redactSecrets } from '../../utils/secretRedaction.js';
import { MachinesClient, MachinesHttpError, type MachinesApi } from './fly/api.js';
import { flyCliVersionRefusal } from './fly/flyCliVersions.js';
import { flyConfig, type FlyConfig } from './fly/config.js';
import { resolveFlyImage } from './fly/imageResolution.js';
import { disabledAgentRunnerRefusal, FLY_MACHINES_AGENT_RUNTIME, SPRITES_AGENT_RUNTIME } from './runtimeSelection.js';
import { effectiveAgentRunner, type RemoteAgentRuntimeOptions } from './agentRuntimePackageProfile.js';
import { SPRITES_AGENT_TYPES, spritesCliVersionRefusal, spritesProvidedCliVersion } from './sprites/spritesCliVersions.js';
import { isRemoteAgentType } from './remoteRunMounts.js';

/**
 * Readiness of a remote agent runtime for one agent, without launching a Sprite
 * or Machine: the runtime token is accepted by its API, and the CLI version
 * (Sprites) or agent image (Fly Machines) the run would use resolves. The
 * Settings health check uses this read-only path even for a fresh check, so
 * busy task and login Sprites cannot block it.
 */
export interface RemoteRuntimeReadiness {
    runtime: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME | 'remote';
    ready: boolean;
    /** Why the runtime cannot run this agent, when not ready. */
    error?: string;
    /** What a run would use, e.g. "Sprites, claude CLI 2.1.330". */
    detail?: string;
}

export interface RemoteRuntimeReadinessDeps {
    listSprites?: (token: string) => Promise<unknown>;
    machines?: (config: FlyConfig) => Pick<MachinesApi, 'list'>;
    /** Resolves PROPR_FLY_IMAGE in its registry; throws when it does not resolve. */
    resolveFlyImage?: (config: FlyConfig) => Promise<void>;
    /** Whether an API process holds a session of the remote runner; defaults to this process's hub, then the session directory. */
    remoteRunnerConnected?: (runnerId: string) => Promise<boolean>;
    /** The runner whose readiness is checked, for the `remote` kind; defaults to the runtime kind. */
    runnerId?: string;
    /** The last agent image probe kept on the runner record; defaults to the runners table. */
    remoteRunnerImageStatus?: (runnerId: string) => Promise<RemoteRunnerAgentImageStatus | undefined>;
    /**
     * Probes the agent image on the connected runner through its probe channel (beside the worker's
     * protocol connection, never replacing it): the runner's answer, or throws when it cannot be asked
     * (a runner predating probe channels, a lost channel). Defaults to the runner's session.
     */
    probeRemoteRunnerImage?: (runnerId: string, image: string) => Promise<{ ok: true; probe: RunnerImageProbe } | { ok: false; error: string }>;
    /** Keeps a fresh probe's outcome on the runner record; defaults to the runners table (best effort). */
    recordRemoteRunnerImageStatus?: (runnerId: string, status: RemoteRunnerAgentImageStatus) => Promise<void>;
}

function statusOf(error: unknown): number | undefined {
    const status = (error as { statusCode?: unknown; status?: unknown })?.statusCode ?? (error as { status?: unknown })?.status;
    if (typeof status === 'number') return status;
    return error instanceof MachinesHttpError ? error.status : undefined;
}

function tokenFailure(service: string, variable: string, error: unknown): string {
    const status = statusOf(error);
    if (status === 401 || status === 403) return `The ${service} API refused ${variable} (HTTP ${status}). Set a valid token on the worker and API, then check again.`;
    return `Could not reach the ${service} API: ${redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)}`;
}

function imageFailure(image: string, error: unknown): string {
    const status = statusOf(error);
    const reason = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300);
    if (status === 404) return `PROPR_FLY_IMAGE ${image} does not resolve: the registry has no such image or tag.`;
    if (status === 401 || status === 403) return `The registry refused access to PROPR_FLY_IMAGE ${image} (HTTP ${status}). Check the image and the registry credentials, then check again.`;
    return `Could not resolve PROPR_FLY_IMAGE ${image}: ${reason}`;
}

async function spritesReadiness(config: AgentConfig, environment: NodeJS.ProcessEnv, deps: RemoteRuntimeReadinessDeps): Promise<RemoteRuntimeReadiness> {
    const runtime = SPRITES_AGENT_RUNTIME;
    if (!SPRITES_AGENT_TYPES.includes(config.type)) return { runtime, ready: false, error: `The Sprites runtime does not run ${config.type} agents.` };
    let version: string | undefined;
    try {
        const refusal = spritesCliVersionRefusal(config);
        if (refusal) return { runtime, ready: false, error: refusal };
        version = spritesProvidedCliVersion(config.type);
    } catch (error) {
        return { runtime, ready: false, error: `Could not resolve the Sprites CLI version: ${(error as Error).message}` };
    }
    const token = environment.PROPR_SPRITES_TOKEN?.trim() || environment.SPRITES_TOKEN?.trim();
    if (!token) return { runtime, ready: false, error: 'Set PROPR_SPRITES_TOKEN to run agents on Sprites.' };
    const list = deps.listSprites ?? (async (value: string) => {
        process.env.SPRITES_CLIENT_SIGNALS ??= '0';
        const { SpritesClient } = await import('@fly/sprites');
        return new SpritesClient(value).listSprites({ maxResults: 1 });
    });
    try { await list(token); }
    catch (error) { return { runtime, ready: false, error: tokenFailure('Sprites', 'PROPR_SPRITES_TOKEN', error) }; }
    return { runtime, ready: true, detail: `Sprites, ${config.type} CLI ${version ?? 'pinned'}` };
}

async function flyReadiness(config: AgentConfig, environment: NodeJS.ProcessEnv, deps: RemoteRuntimeReadinessDeps): Promise<RemoteRuntimeReadiness> {
    const runtime = FLY_MACHINES_AGENT_RUNTIME;
    // The same predicate FlyMachinesRuntime refuses unsupported providers with.
    if (!isRemoteAgentType(config.type)) return { runtime, ready: false, error: `Fly Machines does not run ${config.type} agents.` };
    const refusal = flyCliVersionRefusal(config);
    if (refusal) return { runtime, ready: false, error: `${refusal}. Select the default CLI version for this agent.` };
    let fly: FlyConfig;
    try { fly = flyConfig(environment); }
    catch (error) { return { runtime, ready: false, error: (error as Error).message }; }
    const api = deps.machines?.(fly) ?? new MachinesClient(fly);
    try { await api.list?.(''); }
    catch (error) { return { runtime, ready: false, error: tokenFailure('Fly Machines', 'PROPR_FLY_API_TOKEN', error) }; }
    const resolve = deps.resolveFlyImage ?? ((value: FlyConfig) => resolveFlyImage(value.image, value.token));
    try { await resolve(fly); }
    catch (error) { return { runtime, ready: false, error: imageFailure(fly.image, error) }; }
    return { runtime, ready: true, detail: `Fly Machines, image ${fly.image}` };
}

/** A remote runner: it runs this agent type, and the runner is connected (it dials out to the instance). */
async function remoteRunnerReadiness(config: AgentConfig, runnerId: string, environment: NodeJS.ProcessEnv, deps: RemoteRuntimeReadinessDeps): Promise<RemoteRuntimeReadiness> {
    const runtime = 'remote' as const;
    if (!isRemoteAgentType(config.type)) return { runtime, ready: false, error: `Remote runners do not run ${config.type} agents.` };
    const { remoteRunnerConnected, REMOTE_RUNNER_ID_SETTING } = await import('./remoteRunnerRuntime.js');
    const id = environment[REMOTE_RUNNER_ID_SETTING]?.trim() || runnerId;
    const configError = await remoteRunnerConfigRefusal(config, environment);
    if (configError) return { runtime, ready: false, error: configError };
    let connected: boolean;
    try { connected = await (deps.remoteRunnerConnected ?? (value => remoteRunnerConnected(value, environment)))(id); }
    catch (error) { return { runtime, ready: false, error: `Could not look up runner ${id}: ${redactSecrets((error as Error).message).slice(0, 300)}` }; }
    if (!connected) return { runtime, ready: false, error: `Runner ${id} is not connected. Start it with propr runner run (or install it as a service), then check again.` };
    return remoteRunnerImageReadiness(id, environment, deps);
}

/** Why an agent's configuration cannot run on a remote runner (a pinned CLI version, an agent image not named by digest), or undefined. */
async function remoteRunnerConfigRefusal(config: AgentConfig, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
    const { remoteRunnerCliVersionRefusal, REMOTE_RUNNER_IMAGE_SETTING } = await import('./remote/remoteRunnerImage.js');
    const cliRefusal = remoteRunnerCliVersionRefusal(config);
    if (cliRefusal) return `${cliRefusal}.`;
    const configuredImage = environment[REMOTE_RUNNER_IMAGE_SETTING]?.trim();
    if (configuredImage && !isDigestImageReference(configuredImage)) {
        return `${REMOTE_RUNNER_IMAGE_SETTING} must name the agent image by digest (registry/name@sha256:<64 hex>), not ${configuredImage}.`;
    }
}

/** Readiness from a probe outcome of the configured image (fresh, or the one last recorded). */
function imageStatusReadiness(id: string, status: RemoteRunnerAgentImageStatus | undefined, note = ''): RemoteRuntimeReadiness {
    const runtime = 'remote' as const;
    if (status?.execution === 'refused') return { runtime, ready: false, error: `${status.error ?? `Runner ${id} cannot start the agent image.`}${note}` };
    if (status?.execution === 'emulated') {
        return { runtime, ready: true, detail: `Remote runner ${id}, agent image under emulation on its ${status.engineArchitecture ?? 'non-amd64'} engine (runs are slower)${note}` };
    }
    return { runtime, ready: true, detail: `Remote runner ${id}${note}` };
}

/**
 * A connected runner: the configured agent image (by digest) is probed on it now, through the
 * runner's probe channel, so the check neither trusts a result recorded before an emulation fix
 * nor reports a runner that was never probed as ready; the outcome is recorded on the runner. The
 * probe channel never replaces the protocol connection a worker drives runs over. Without a
 * configured image, or when the runner cannot be probed that way (it predates probe channels),
 * the outcome last recorded (enrolment, or a run) stands, and the check says so.
 */
async function remoteRunnerImageReadiness(id: string, environment: NodeJS.ProcessEnv, deps: RemoteRuntimeReadinessDeps): Promise<RemoteRuntimeReadiness> {
    const {
        agentImageStatus, readRemoteRunnerAgentImageStatus, recordRemoteRunnerAgentImageStatus, REMOTE_RUNNER_IMAGE_SETTING,
    } = await import('./remote/remoteRunnerImage.js');
    const configuredImage = environment[REMOTE_RUNNER_IMAGE_SETTING]?.trim();
    const recorded = async () => {
        const status = await (deps.remoteRunnerImageStatus ?? readRemoteRunnerAgentImageStatus)(id).catch(() => undefined);
        // A probe of another image than the one configured now says nothing about it.
        return status && (!configuredImage || status.image === configuredImage) ? status : undefined;
    };
    if (!configuredImage) return imageStatusReadiness(id, await recorded());
    let probeFailure: string;
    try {
        const probe = deps.probeRemoteRunnerImage ?? (async (runnerId: string, image: string) => {
            const { probeRemoteRunnerAgentImage } = await import('./remoteRunnerRuntime.js');
            return probeRemoteRunnerAgentImage(runnerId, image, environment);
        });
        const outcome = await probe(id, configuredImage);
        const status = agentImageStatus(configuredImage, outcome.ok ? { probe: outcome.probe } : { error: outcome.error });
        await (deps.recordRemoteRunnerImageStatus ?? recordRemoteRunnerAgentImageStatus)(id, status).catch(() => undefined);
        return imageStatusReadiness(id, status);
    } catch (error) {
        probeFailure = redactSecrets((error as Error).message).slice(0, 300);
    }
    const status = await recorded();
    const note = status
        ? ` (from the probe recorded ${status.probedAt}; the image could not be probed now: ${probeFailure})`
        : ` (the agent image has not been probed on it: ${probeFailure}; its first run probes it)`;
    return imageStatusReadiness(id, status, note);
}

/** Readiness for agents on Sprites, Fly Machines or a remote runner (`deps.runnerId`, default the kind); undefined for any other runtime (Docker keeps its image checks). */
export async function checkRemoteRuntimeReadiness(
    config: AgentConfig, runtime: string, environment: NodeJS.ProcessEnv = process.env, deps: RemoteRuntimeReadinessDeps = {},
): Promise<RemoteRuntimeReadiness | undefined> {
    if (runtime === SPRITES_AGENT_RUNTIME) return spritesReadiness(config, environment, deps);
    if (runtime === FLY_MACHINES_AGENT_RUNTIME) return flyReadiness(config, environment, deps);
    if (runtime === 'remote') return remoteRunnerReadiness(config, deps.runnerId ?? runtime, environment, deps);
    return undefined;
}

/**
 * Readiness of the runner the agent selects, configured from that runner's
 * own settings over `environment` (e.g. a named Sprites runner's token), as
 * its runs are; undefined for runners of a non-remote kind. Throws for a
 * disabled runner, which its runs would refuse.
 */
export async function checkAgentRunnerReadiness(
    config: AgentConfig, environment: NodeJS.ProcessEnv = process.env, deps: RemoteRuntimeReadinessDeps = {}, options: RemoteAgentRuntimeOptions = {},
): Promise<RemoteRuntimeReadiness | undefined> {
    const runner = await effectiveAgentRunner(config, environment, options);
    // A disabled runner refuses launches of any kind; the health check reports this as the runtime being unavailable.
    const refusal = disabledAgentRunnerRefusal(runner);
    if (refusal) throw new Error(refusal);
    return checkRemoteRuntimeReadiness(config, runner.kind, runner.environment, { ...deps, runnerId: runner.id });
}

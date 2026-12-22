import { instanceSpriteCredentials, spriteEnvironmentCredential } from './sprites/spriteCredentials.js';
import type { AgentConfig } from '../types.js';
import { PLUGIN_PROVIDER_AGENT_RUNTIME, type RemoteRunnerAgentImageStatus, type RunnerImageProbe } from '@propr/shared';
import { RunnerProbeUnsupportedError } from '../../runners/runnerSessionFences.js';
import { redactSecrets } from '../../utils/secretRedaction.js';
import { DEFAULT_CONFIG_PATHS, remoteExistingConfigRefusal } from '../../config/agentConfigPaths.js';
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
    runtime: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME | 'remote' | typeof PLUGIN_PROVIDER_AGENT_RUNTIME;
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

async function readinessSpriteCredential(environment: NodeJS.ProcessEnv, runnerId?: string) {
    return environment === process.env && (!runnerId || runnerId === SPRITES_AGENT_RUNTIME)
        ? (await instanceSpriteCredentials()).current() : spriteEnvironmentCredential(environment);
}
function spriteProbeError(error: unknown, fromSettings: boolean, runnerId?: string): string {
    // The pinned SDK can put the response body (including opaque credential
    // values) in its message. Extract only its fixed numeric status prefix.
    const status = statusOf(error) ?? (error instanceof Error ? Number(/^Failed to list sprites \(status (\d{3})\):/.exec(error.message)?.[1]) : undefined);
    if (status !== 401 && status !== 403) return 'Could not verify access to the Sprites API. Check provider availability and retry.';
    const next = fromSettings ? 'Replace it in Settings → Maintenance → Agent runtime.'
        : runnerId && runnerId !== SPRITES_AGENT_RUNTIME ? 'Update this runner’s Sprites token.'
            : 'Connect a token in Settings or update PROPR_SPRITES_TOKEN on the API and worker.';
    return `The Sprites API refused the configured token (HTTP ${status}). ${next}`;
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
    let credential;
    try { credential = await readinessSpriteCredential(environment, deps.runnerId); }
    catch { return { runtime, ready: false, error: 'Could not read the Sprites credential store.' }; }
    const { token } = credential;
    if (!token) return { runtime, ready: false, error: credential.fallbackChanged
        ? 'The environment token changed or was removed. Restore it, or use Settings → Maintenance → Agent runtime to verify a token for the same organization.'
        : 'Connect a Sprites token in Settings, or set PROPR_SPRITES_TOKEN to run agents on Sprites.' };
    const list = deps.listSprites ?? (async (value: string) => {
        process.env.SPRITES_CLIENT_SIGNALS ??= '0';
        const { SpritesClient } = await import('@fly/sprites');
        return new SpritesClient(value).listSprites({ maxResults: 1 });
    });
    try { await list(token); }
    catch (error) { return { runtime, ready: false, error: spriteProbeError(error, credential.source === 'settings', deps.runnerId) }; }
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
    const resolution = await remoteRunnerImageResolution(config, id, environment);
    if ('error' in resolution) return { runtime, ready: false, error: resolution.error };
    let connected: boolean;
    try { connected = await (deps.remoteRunnerConnected ?? (value => remoteRunnerConnected(value, environment)))(id); }
    catch (error) { return { runtime, ready: false, error: `Could not look up runner ${id}: ${redactSecrets((error as Error).message).slice(0, 300)}` }; }
    if (!connected) return { runtime, ready: false, error: `Runner ${id} is not connected. Start it with propr runner run (or install it as a service), then check again.` };
    return remoteRunnerImageReadiness(id, resolution.image, environment, deps);
}

/**
 * The agent image by digest a run of this agent would pull on the runner, resolved and validated as
 * execution does (`PROPR_REMOTE_RUNNER_IMAGE`, else the run's own image when it is a digest reference),
 * or why the agent's configuration cannot run on a remote runner (a pinned CLI version, an image not
 * named by digest).
 */
async function remoteRunnerImageResolution(config: AgentConfig, runnerId: string, environment: NodeJS.ProcessEnv): Promise<{ image: string } | { error: string }> {
    const { remoteRunnerAgentImage, remoteRunnerCliVersionRefusal } = await import('./remote/remoteRunnerImage.js');
    const cliRefusal = remoteRunnerCliVersionRefusal(config);
    if (cliRefusal) return { error: `${cliRefusal}.` };
    try { return { image: remoteRunnerAgentImage(runnerId, environment, config.dockerImage?.trim() || undefined) }; }
    catch (error) { return { error: (error as Error).message }; }
}

/** Readiness from a probe outcome of the configured image (fresh, or the one last recorded). */
function imageStatusReadiness(id: string, status: RemoteRunnerAgentImageStatus, note = ''): RemoteRuntimeReadiness {
    const runtime = 'remote' as const;
    if (status.execution === 'refused') return { runtime, ready: false, error: `${status.error ?? `Runner ${id} cannot start the agent image.`}${note}` };
    if (status.execution === 'emulated') {
        return { runtime, ready: true, detail: `Remote runner ${id}, agent image under emulation on its ${status.engineArchitecture ?? 'non-amd64'} engine (runs are slower)${note}` };
    }
    return { runtime, ready: true, detail: `Remote runner ${id}${note}` };
}

/**
 * A connected runner: the agent image a run would use (by digest) is probed on it now, through the
 * runner's probe channel, so the check neither trusts a result recorded before an emulation fix
 * nor reports a runner that was never probed as ready; the outcome is recorded on the runner. The
 * probe channel never replaces the protocol connection a worker drives runs over. When the runner
 * temporarily cannot be probed (the channel is lost or the probe times out), the
 * outcome last recorded for that exact image (enrolment, or a run) stands, and the check says so.
 * Without either, the image is unverified on the runner: being connected does not show the image
 * starts there, so the check is not ready and names why the probe failed.
 */
async function remoteRunnerImageReadiness(id: string, image: string, environment: NodeJS.ProcessEnv, deps: RemoteRuntimeReadinessDeps): Promise<RemoteRuntimeReadiness> {
    const { agentImageStatus, readRemoteRunnerAgentImageStatus, recordRemoteRunnerAgentImageStatus } = await import('./remote/remoteRunnerImage.js');
    let probeFailure: string;
    try {
        const probe = deps.probeRemoteRunnerImage ?? (async (runnerId: string, value: string) => {
            const { probeRemoteRunnerAgentImage } = await import('./remoteRunnerRuntime.js');
            return probeRemoteRunnerAgentImage(runnerId, value, environment);
        });
        const outcome = await probe(id, image);
        const status = agentImageStatus(image, outcome.ok ? { probe: outcome.probe } : { error: outcome.error });
        await (deps.recordRemoteRunnerImageStatus ?? recordRemoteRunnerAgentImageStatus)(id, status).catch(() => undefined);
        return imageStatusReadiness(id, status);
    } catch (error) {
        // A successful image probe from a previous runner cannot establish protocol compatibility.
        if (error instanceof RunnerProbeUnsupportedError) return { runtime: 'remote', ready: false, error: error.message };
        probeFailure = redactSecrets((error as Error).message).slice(0, 300);
    }
    // A probe of another image than the one a run would use says nothing about it.
    const recorded = await (deps.remoteRunnerImageStatus ?? readRemoteRunnerAgentImageStatus)(id).catch(() => undefined);
    if (recorded?.image === image) {
        return imageStatusReadiness(id, recorded, ` (from the probe recorded ${recorded.probedAt}; the image could not be probed now: ${probeFailure})`);
    }
    return {
        runtime: 'remote',
        ready: false,
        error: `Unverified: runner ${id} is connected, but the agent image ${image} has not been shown to start on it. `
            + `It could not be probed now (${probeFailure}) and no probe of this image is recorded for the runner. `
            + 'Update the runner (propr runner join repeats the image check) or run a task on it, then check again.',
    };
}

/**
 * A plugin provider runner (Hetzner Cloud, Fly Machines): its machines are started for runs and join as
 * remote runners, so the instance needs no local agent image. Checking more would start a billable machine;
 * the controller reports a provider that cannot provision on the runner itself.
 */
function providerRunnerReadiness(config: AgentConfig, runnerId: string): RemoteRuntimeReadiness {
    const runtime = PLUGIN_PROVIDER_AGENT_RUNTIME;
    if (!isRemoteAgentType(config.type)) return { runtime, ready: false, error: `Provider runners do not run ${config.type} agents.` };
    return { runtime, ready: true, detail: `Provider runner ${runnerId}: a machine is started for its runs` };
}

/** Readiness for agents on Sprites, Fly Machines or a remote runner (`deps.runnerId`, default the kind); undefined for any other runtime (Docker keeps its image checks). */
export async function checkRemoteRuntimeReadiness(
    config: AgentConfig, runtime: string, environment: NodeJS.ProcessEnv = process.env, deps: RemoteRuntimeReadinessDeps = {},
): Promise<RemoteRuntimeReadiness | undefined> {
    if ((runtime === SPRITES_AGENT_RUNTIME || runtime === FLY_MACHINES_AGENT_RUNTIME)
        && isRemoteAgentType(config.type) && config.type !== 'pi' && config.type !== 'vibe') {
        // Pi and Vibe can run on a configured API key without an existing store.
        const path = config.configPath || (config.type === 'codex' ? DEFAULT_CONFIG_PATHS.codex : '');
        const error = remoteExistingConfigRefusal(path, runtime, environment);
        if (error) return { runtime, ready: false, error };
    }
    if (runtime === SPRITES_AGENT_RUNTIME) return spritesReadiness(config, environment, deps);
    if (runtime === FLY_MACHINES_AGENT_RUNTIME) return flyReadiness(config, environment, deps);
    if (runtime === 'remote') return remoteRunnerReadiness(config, deps.runnerId ?? runtime, environment, deps);
    if (runtime === PLUGIN_PROVIDER_AGENT_RUNTIME) return providerRunnerReadiness(config, deps.runnerId ?? runtime);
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

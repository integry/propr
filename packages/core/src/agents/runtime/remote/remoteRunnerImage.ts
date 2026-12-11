/**
 * The agent image a remote runner runs, from the instance's side.
 *
 * - The runner pulls the agent image by digest from the registry the instance
 *   names (`PROPR_REMOTE_RUNNER_IMAGE`, in the worker environment or the
 *   runner's settings); without it, the run's own image when that is a digest
 *   reference. Any other image refuses the run with how to name one.
 * - Runtime packages: the runner builds a derived image from the agent image
 *   with the runner's accepted package list, from the same generated
 *   Dockerfile the Docker worker builds, keyed by base digest and package
 *   list digest, and reuses it for later runs.
 * - The run probe (enrolment, and every run, pulling the image first when the
 *   runner lacks it) starts the image with a trivial command; its outcome is kept on the
 *   runner record, so Settings shows an emulated runner as such.
 */
import {
    REMOTE_RUNNER_IMAGE_SETTING, isDigestImageReference, type RemoteRunnerAgentImageStatus, type RunnerImageProbe, type RunnerRequestMap,
} from '@propr/shared';
import type { AgentConfig } from '../../types.js';
import { agentRuntimePackagesDigest } from '../agentRuntimePackageProfile.js';
import { startupStep } from '../startupStep.js';
import type { RemoteRunnerConnection } from './runnerConnection.js';

export { REMOTE_RUNNER_IMAGE_SETTING };

/** How long the runner may take to pull the agent image and build a derived image. */
export const REMOTE_RUNNER_IMAGE_TIMEOUT_MS = 45 * 60_000;

/** The agent image by digest a runner pulls for a run whose spec names `specImage`; throws a refusal that says how to name one. */
export function remoteRunnerAgentImage(runnerId: string, environment: NodeJS.ProcessEnv, specImage?: string): string {
    const configured = environment[REMOTE_RUNNER_IMAGE_SETTING]?.trim();
    if (configured) {
        if (!isDigestImageReference(configured)) {
            throw new Error(`${REMOTE_RUNNER_IMAGE_SETTING} must name the agent image by digest (registry/name@sha256:<64 hex>), not ${configured}: runner ${runnerId} pulls exactly that image.`);
        }
        return configured;
    }
    if (specImage && isDigestImageReference(specImage)) return specImage;
    throw new Error(`Runner ${runnerId} pulls the agent image by digest from a registry, but the run's image ${specImage ?? '(none)'} is not a digest reference. `
        + `Push the agent image to a registry the runner can reach and set ${REMOTE_RUNNER_IMAGE_SETTING} to registry/name@sha256:<digest>.`);
}

/** A remote runner provides only the CLI versions built into the agent image: an agent pinning another one is refused. */
export function remoteRunnerCliVersionRefusal(config?: Pick<AgentConfig, 'cliVersionType'> | null): string | undefined {
    if (config?.cliVersionType && config.cliVersionType !== 'default') {
        return `A remote runner uses the CLI version in its agent image (${REMOTE_RUNNER_IMAGE_SETTING}); select the default CLI version for this agent`;
    }
}

export interface RemoteRunnerImagePreparation {
    /** The image the run is created from: the agent image, or its derived runtime package image. */
    image: string;
    /** Set when a derived image was used: whether the runner reused it. */
    derived?: { reused: boolean; packagesDigest: string };
}

/**
 * The image a run uses on the runner: the agent image when no runtime
 * packages are accepted for this runner, else the derived image the runner
 * builds once (or reuses) for this base digest and package list.
 */
export async function prepareRemoteRunnerImage(input: {
    connection: Pick<RemoteRunnerConnection, 'request'>;
    runnerId: string;
    baseImage: string;
    packages: readonly string[];
    timeoutMs?: number;
}): Promise<RemoteRunnerImagePreparation> {
    const { connection, runnerId, baseImage, packages } = input;
    if (packages.length === 0) return { image: baseImage };
    const timeoutMs = input.timeoutMs ?? REMOTE_RUNNER_IMAGE_TIMEOUT_MS;
    const { buildAgentRuntimeDockerfile } = await import('../agentRuntimePackages.js');
    let user: string | null | undefined;
    try {
        ({ user } = await connection.request<'prepare-image'>({ op: 'prepare-image', image: baseImage }, { timeoutMs }));
    } catch (error) {
        throw new Error(`Runner ${runnerId} refused the run: ${(error as Error).message}`, { cause: error });
    }
    const packagesDigest = agentRuntimePackagesDigest(packages);
    const dockerfile = buildAgentRuntimeDockerfile(baseImage, [...packages], user ?? 'node');
    try {
        const built = await connection.request<'build-runtime-image'>({ op: 'build-runtime-image', baseImage, packagesDigest, dockerfile }, { timeoutMs });
        return { image: built.image, derived: { reused: built.reused, packagesDigest } };
    } catch (error) {
        throw new Error(`Runner ${runnerId} could not build the runtime package image (${packages.join(' ')}): ${(error as Error).message}`, { cause: error });
    }
}

/** The status kept on the runner record for a probe outcome. */
export function agentImageStatus(image: string, outcome: { probe: RunnerImageProbe } | { error: string }, now = new Date()): RemoteRunnerAgentImageStatus {
    if ('error' in outcome) return { image, execution: 'refused', error: outcome.error, probedAt: now.toISOString() };
    return { image, execution: outcome.probe.execution, engineArchitecture: outcome.probe.engineArchitecture, probedAt: now.toISOString() };
}

/** Records a probe outcome on the runner record (best effort: the database may be unavailable). */
export async function recordRemoteRunnerAgentImageStatus(runnerId: string, status: RemoteRunnerAgentImageStatus): Promise<void> {
    const [{ db }, { RemoteRunnerService }] = await Promise.all([import('../../../db/connection.js'), import('../../../runners/remoteRunnerService.js')]);
    await new RemoteRunnerService({ database: db }).recordAgentImageStatus(runnerId, status);
}

/** The probe outcome last recorded for a runner, or undefined when it was never probed. */
export async function readRemoteRunnerAgentImageStatus(runnerId: string): Promise<RemoteRunnerAgentImageStatus | undefined> {
    const [{ db }, { RemoteRunnerService }] = await Promise.all([import('../../../db/connection.js'), import('../../../runners/remoteRunnerService.js')]);
    const runner = await new RemoteRunnerService({ database: db }).getRunner(runnerId);
    return runner?.reportedCapacity?.agentImage;
}

/**
 * The remote runners among `runners` whose last probe ran the agent image under emulation, by runner
 * definition id (a definition may drive an enrolled runner of another id, `PROPR_REMOTE_RUNNER_ID`).
 */
export async function emulatedRemoteRunnerIds(runners: ReadonlyArray<{ id: string; kind: string }> | undefined,
    readStatus: (runnerId: string) => Promise<RemoteRunnerAgentImageStatus | undefined> = readRemoteRunnerAgentImageStatus): Promise<Set<string>> {
    const { operatorAgentRunner } = await import('../runtimeSelection.js');
    const emulated = new Set<string>();
    await Promise.all((runners ?? []).filter(runner => runner.kind === 'remote').map(async ({ id }) => {
        const enrolled = String(operatorAgentRunner(id)?.settings?.PROPR_REMOTE_RUNNER_ID ?? id);
        const status = await readStatus(enrolled).catch(() => undefined);
        if (status?.execution === 'emulated') emulated.add(id);
    }));
    return emulated;
}

type StartupStepStatus = 'started' | 'progress' | 'completed' | 'failed';

/** What a run on a remote runner is given to prepare its image (see `remoteRunExecution.ts`). */
export interface RemoteRunImageContext {
    /** The agent image by digest the runner pulls for a spec naming `specImage`; throws the run's refusal. Default: the spec's image. */
    agentImage?: (specImage: string) => string;
    /** The runtime packages accepted for this runner; a derived image is built when any are. */
    loadPackages?: () => Promise<readonly string[]>;
    /** The run probe of the agent image on this runner (cached by the runtime); `refused` refuses the run. */
    probe?: (image: string) => Promise<RemoteRunnerAgentImageStatus | undefined>;
}

type RunnerCapabilities = RunnerRequestMap['capabilities']['result'];

/** The emulation note of a run: from the runner's view of the image (when it held it), or the probe's outcome. */
function emulatedRunMessage(runnerId: string, capabilities: RunnerCapabilities | undefined, probed: RemoteRunnerAgentImageStatus | undefined) {
    if (capabilities?.agentImage?.execution !== 'emulated' && probed?.execution !== 'emulated') return undefined;
    const architecture = capabilities?.agentImage?.architecture ?? null;
    const engine = capabilities?.docker.engineArchitecture ?? probed?.engineArchitecture ?? 'unknown';
    return { architecture, message: `Runner ${runnerId} executes the agent image under emulation (image ${architecture ?? 'amd64'}, host ${engine}); the run is slower than on a native runner, and its timeout is not extended.` };
}

/**
 * The image checks of one run, once connected: the runner's view of the agent image (the engine's
 * architecture against the image platform, or the probe's outcome, marks an emulated run), the run probe
 * (which pulls a missing image first; a refusal refuses the run before anything is created), and the derived image when runtime packages are accepted. Returns the image to create from.
 */
export async function prepareRemoteRunImage(input: {
    connection: Pick<RemoteRunnerConnection, 'request'>;
    runnerId: string;
    baseImage: string;
    signal: AbortSignal;
    step: (name: string, status: StartupStepStatus, detail?: string) => void;
    probe?: (image: string) => Promise<RemoteRunnerAgentImageStatus | undefined>;
    loadPackages?: () => Promise<readonly string[]>;
    onEmulated: (message: string, architecture: string | null) => void;
}): Promise<string> {
    const { connection, runnerId, baseImage, signal, step, probe, loadPackages } = input;
    const capabilities = await startupStep(signal, () => connection.request<'capabilities'>({ op: 'capabilities', image: baseImage }, { timeoutMs: 60_000 })).catch(() => undefined);
    // The probe pulls the image by digest when the runner lacks it, so a runner without it is probed too:
    // otherwise its first run would fail at the start with a raw engine error instead of the refusal.
    let probed: RemoteRunnerAgentImageStatus | undefined;
    if (probe) {
        step('probe', 'started');
        probed = await startupStep(signal, () => probe(baseImage));
        if (probed?.execution === 'refused') {
            step('probe', 'failed', probed.error);
            throw new Error(`Runner ${runnerId} refused the run: ${probed.error ?? 'the agent image did not start'}`);
        }
        step('probe', 'completed', probed?.execution);
    }
    const emulation = emulatedRunMessage(runnerId, capabilities, probed);
    if (emulation) input.onEmulated(emulation.message, emulation.architecture);
    const packages = loadPackages ? await startupStep(signal, () => loadPackages()) : [];
    if (packages.length === 0) return baseImage;
    step('runtime-image', 'started', `${packages.length} package(s)`);
    const prepared = await startupStep(signal, () => prepareRemoteRunnerImage({ connection, runnerId, baseImage, packages }))
        .catch(error => { step('runtime-image', 'failed', (error as Error).message); throw error; });
    step('runtime-image', 'completed', `${prepared.derived?.reused ? 'reused' : 'built'} ${prepared.image}`);
    return prepared.image;
}

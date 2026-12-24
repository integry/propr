import { AGENT_RUNTIME_BUILD_QUEUE_NAME } from '../../queue/queueCompatibility.js';
export { AGENT_RUNTIME_BUILD_QUEUE_NAME };
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';
import { getConfig, saveConfig } from '../../config/configStore.js';
import { db } from '../../db/connection.js';
import { executeDockerCommand } from '../../claude/docker/dockerExecutor.js';
import { buildAgentRuntimeImage } from './agentRuntimeImageBuilder.js';
import {
    AGENT_RUNTIME_PACKAGES_CONFIG_KEY,
    agentRuntimeUsage,
    describeRemoteAgentRuntimePackageInstall,
    normalizeAgentRuntimePackageList as normalizePackageList,
    validateAgentRuntimePackages,
    type AgentRuntimeUsage,
    type RuntimePackageValidation,
} from './agentRuntimePackageProfile.js';
import { acceptRemoteAgentRuntimePackages, buildOutcomeWithoutDocker, normalizeRemoteRuntimePackageRecords,
    remoteRecordsForAppliedProfile, usageRemoteRunners, type RemoteRuntimePackageRecords } from './agentRuntimeRemotePackages.js';

export { validateAgentRuntimePackages, type RuntimePackageValidation };

const CONFIG_KEY = AGENT_RUNTIME_PACKAGES_CONFIG_KEY;
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const SAFE_USER = /^[A-Za-z0-9_.:-]+$/;
const INSTALLATION_ID = /^[a-z0-9-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const ANSI_SGR_REGEX = /\x1b\[[0-9;]*m/g;
const RESOLVE_RUNTIME_IMAGE_MAX_RETRIES = 3;
const BASE_IMAGE_INSPECTION_CACHE_LIMIT = 128;
const baseImageInspectionCache = new Map<string, AgentRuntimeBaseImageInspection>();

export type AgentRuntimeBuildStatus = 'disabled' | 'pending' | 'building' | 'ready' | 'failed';
export type AgentRuntimePackageManager = 'apt';
export interface AgentRuntimeBaseImageInspection {
    id: string;
    user: string;
    packageManager: AgentRuntimePackageManager;
    packageSourceFingerprint: string;
    osName: string;
}

export interface AgentRuntimeImageRecord {
    baseImage: string;
    baseImageId: string;
    image: string;
    packageManager: AgentRuntimePackageManager;
    builtAt: string;
}

export interface AgentRuntimePackageState {
    installationId: string;
    packages: string[];
    activePackages: string[];
    status: AgentRuntimeBuildStatus;
    buildId?: string;
    images: Record<string, AgentRuntimeImageRecord>;
    error?: string;
    buildLog?: string;
    /** Set when a remote runtime installs the packages itself instead of a Docker image build, e.g. "Installed when Sprites are provisioned; …". */
    appliedBy?: string;
    /** Each remote runner's own accepted list, by runner id (see `agentRuntimeRemotePackages.ts`). */
    remote?: RemoteRuntimePackageRecords;
    updatedAt: string;
}

export interface AgentRuntimeBuildJobData {
    buildId: string;
    installationId?: string;
    packages: string[];
    baseImages: string[];
}


const defaultState = (): AgentRuntimePackageState => ({
    installationId: crypto.randomUUID(),
    packages: [],
    activePackages: [],
    status: 'disabled',
    images: {},
    updatedAt: new Date(0).toISOString()
});

function normalizeState(value: unknown): AgentRuntimePackageState {
    if (!value || typeof value !== 'object') return defaultState();
    const raw = value as Partial<AgentRuntimePackageState>;
    const packages = normalizePackageList(raw.packages);
    const activePackages = normalizePackageList(raw.activePackages);
    const validStatuses: AgentRuntimeBuildStatus[] = ['disabled', 'pending', 'building', 'ready', 'failed'];
    return {
        installationId: typeof raw.installationId === 'string' && INSTALLATION_ID.test(raw.installationId)
            ? raw.installationId
            : crypto.randomUUID(),
        packages,
        activePackages,
        status: validStatuses.includes(raw.status as AgentRuntimeBuildStatus)
            ? raw.status as AgentRuntimeBuildStatus
            : activePackages.length > 0 ? 'ready' : 'disabled',
        buildId: typeof raw.buildId === 'string' ? raw.buildId : undefined,
        images: raw.images && typeof raw.images === 'object' ? raw.images : {},
        error: typeof raw.error === 'string' ? raw.error : undefined,
        buildLog: typeof raw.buildLog === 'string' ? raw.buildLog : undefined,
        appliedBy: typeof raw.appliedBy === 'string' ? raw.appliedBy : undefined,
        remote: normalizeRemoteRuntimePackageRecords(raw.remote),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString()
    };
}

function cacheBaseImageInspection(id: string, inspection: AgentRuntimeBaseImageInspection): void {
    if (!baseImageInspectionCache.has(id) && baseImageInspectionCache.size >= BASE_IMAGE_INSPECTION_CACHE_LIMIT) baseImageInspectionCache.delete(baseImageInspectionCache.keys().next().value as string);
    baseImageInspectionCache.set(id, inspection);
}

export async function loadAgentRuntimePackageState(): Promise<AgentRuntimePackageState> {
    const raw = await getConfig<unknown>(CONFIG_KEY, defaultState());
    const state = normalizeState(raw);
    if (!raw || typeof raw !== 'object' || (raw as Partial<AgentRuntimePackageState>).installationId !== state.installationId) {
        await saveConfig(CONFIG_KEY, state);
    }
    return state;
}

export async function saveAgentRuntimePackageState(state: AgentRuntimePackageState): Promise<void> {
    await saveConfig(CONFIG_KEY, normalizeState(state));
}

/**
 * Saves a build's state only while the persisted profile still belongs to that build, in one statement,
 * so a Settings request that queued a newer build in the meantime is never replaced by an older build's
 * outcome. Returns `state` once saved, otherwise the newer state, unchanged.
 */
async function saveAgentRuntimePackageStateForBuild(state: AgentRuntimePackageState, buildId: string): Promise<AgentRuntimePackageState> {
    const updated = await db('system_configs').where({ key: CONFIG_KEY }).whereRaw("json_extract(value, '$.buildId') = ?", [buildId])
        .update({ value: JSON.stringify(normalizeState(state)), updated_at: db.fn.now() });
    if (Number(updated) > 0) return state;
    const latest = await loadAgentRuntimePackageState();
    logger.info({ buildId, currentBuildId: latest.buildId }, 'Agent runtime build superseded before its outcome was saved');
    return latest;
}

export async function requestAgentRuntimePackageBuild(
    packages: unknown,
    baseImages: string[]
): Promise<AgentRuntimeBuildJobData> {
    const validation = validateAgentRuntimePackages(packages);
    if (!validation.valid) throw new Error(validation.errors.join('; '));
    const current = await loadAgentRuntimePackageState();
    const buildId = crypto.randomUUID();
    const state: AgentRuntimePackageState = {
        ...current,
        packages: validation.packages,
        status: 'pending',
        buildId,
        error: undefined,
        buildLog: undefined,
        updatedAt: new Date().toISOString()
    };
    await saveAgentRuntimePackageState(state);
    return {
        buildId,
        installationId: state.installationId,
        packages: validation.packages,
        baseImages: [...new Set(baseImages.filter(Boolean))].sort()
    };
}

export async function inspectAgentRuntimeBaseImage(baseImage: string): Promise<AgentRuntimeBaseImageInspection> {
    if (!IMAGE_REFERENCE.test(baseImage)) throw new Error(`Invalid agent image reference: ${baseImage}`);
    const result = await executeDockerCommand('docker', [
        'image', 'inspect', baseImage, '--format', '{{.Id}}\t{{json .Config.User}}'
    ], { timeout: 30000, costCapExempt: true });
    if (result.exitCode !== 0) throw new Error(`Agent image ${baseImage} is not available: ${result.stderr.trim()}`);
    const [id, encodedUser = '""'] = result.stdout.trim().split('\t');
    let user = '';
    try {
        const parsed = JSON.parse(encodedUser) as unknown;
        user = typeof parsed === 'string' ? parsed : '';
    } catch { user = ''; }
    if (user && !SAFE_USER.test(user)) throw new Error(`Agent image ${baseImage} has an unsupported USER value`);
    const cached = baseImageInspectionCache.get(id);
    if (cached) return { ...cached, user };

    const environment = await executeDockerCommand('docker', [
        'run', '--rm', '--network', 'none', '--user', 'root', '--entrypoint', 'sh', baseImage, '-c',
        `set -eu
if ! command -v apt-get >/dev/null 2>&1; then
  echo unsupported
  exit 3
fi
echo apt
cat /etc/os-release 2>/dev/null || true
cat /etc/apt/sources.list /etc/apt/sources.list.d/* 2>/dev/null || true`
    ], { timeout: 30000, costCapExempt: true });
    if (environment.exitCode !== 0) {
        throw new Error(`Agent image ${baseImage} does not provide the supported package manager (apt)`);
    }
    const [managerLine, ...metadataLines] = environment.stdout.trim().split('\n');
    if (managerLine !== 'apt') {
        throw new Error(`Agent image ${baseImage} reported an unsupported package manager: ${managerLine || 'unknown'}`);
    }
    const metadata = metadataLines.join('\n');
    const prettyName = metadataLines.find(line => line.startsWith('PRETTY_NAME='))?.slice('PRETTY_NAME='.length);
    const inspection: AgentRuntimeBaseImageInspection = {
        id,
        user,
        packageManager: managerLine,
        packageSourceFingerprint: crypto.createHash('sha256').update(`${managerLine}\n${metadata}`).digest('hex').slice(0, 16),
        osName: prettyName?.replace(/^"|"$/g, '') || managerLine
    };
    cacheBaseImageInspection(id, inspection);
    return inspection;
}

export function getAgentRuntimeImageTag(
    baseImage: string,
    baseImageId: string,
    packages: string[],
    installationId = 'shared'
): string {
    const baseName = baseImage.split('/').pop()?.split(':')[0]?.replace(/[^a-z0-9_.-]/gi, '-') || 'agent';
    const hash = crypto.createHash('sha256')
        .update(JSON.stringify({ installationId, baseImageId, packages }))
        .digest('hex')
        .slice(0, 16);
    return `propr/runtime-${baseName}:${hash}`;
}

export function buildAgentRuntimeDockerfile(
    baseImage: string,
    packages: string[],
    finalUser: string
): string {
    if (packages.length === 0) throw new Error(`Refusing to build a runtime image for ${baseImage} without any packages`);
    const validation = validateAgentRuntimePackages(packages);
    if (!validation.valid) throw new Error(`Refusing to build a runtime image for ${baseImage}: ${validation.errors.join('; ')}`);
    const normalizedFinalUser = finalUser.trim();
    const userName = normalizedFinalUser.split(':')[0];
    if (!normalizedFinalUser || userName === '0' || userName === 'root') throw new Error(`Agent image ${baseImage} must declare a non-root USER before runtime packages can be applied`);
    const packageLines = packages.map(packageSpec => `        ${packageSpec} \\`).join('\n');
    // --allow-downgrades matches the base Dockerfile.agent install flags: a
    // pinned spec may request a version older than one already in the base
    // image, which plain apt-get install rejects with a confusing error.
    return `FROM ${baseImage}\nLABEL dev.propr.agent-runtime="true"\nUSER root\nRUN apt-get update \\\n    && apt-get install -y --allow-downgrades --no-install-recommends \\\n${packageLines}\n    && rm -rf /var/lib/apt/lists/*\nUSER ${normalizedFinalUser}\n`;
}

async function imageExists(image: string): Promise<boolean> {
    const result = await executeDockerCommand('docker', ['image', 'inspect', image], { timeout: 30000, costCapExempt: true });
    return result.exitCode === 0;
}

async function cleanupRuntimeImages(
    previous: Record<string, AgentRuntimeImageRecord>,
    active: Record<string, AgentRuntimeImageRecord>,
    installationId: string
): Promise<void> {
    const activeTags = new Set(Object.values(active).map(record => record.image));
    const listed = await executeDockerCommand('docker', [
        'image', 'ls',
        '--filter', 'label=dev.propr.agent-runtime=true',
        '--filter', `label=dev.propr.agent-runtime.installation=${installationId}`,
        '--format', '{{.Repository}}:{{.Tag}}'
    ], { timeout: 30000, costCapExempt: true });
    const labelledTags = listed.exitCode === 0
        ? listed.stdout.split('\n').map(value => value.trim()).filter(value => value && !value.endsWith(':<none>'))
        : [];
    const staleTags = [...new Set([
        ...Object.values(previous).map(record => record.image),
        ...labelledTags
    ].filter(image => !activeTags.has(image)))];
    for (const image of staleTags) {
        const result = await executeDockerCommand('docker', ['image', 'rm', image], { timeout: 60000 });
        if (result.exitCode !== 0) {
            logger.debug({ image, error: result.stderr.trim() }, 'Could not remove superseded agent runtime image');
        }
    }
}

function tailBuildLog(log: string, maxLength = 20000): string {
    return log.length <= maxLength ? log : log.slice(log.length - maxLength);
}

function summarizeBuildError(message: string): string {
    const clean = message.replace(ANSI_SGR_REGEX, '');
    const lines = clean.split('\n').map(line => line.trim()).filter(Boolean);
    const preferredPatterns = [
        /unable to locate package/i,
        /no such package/i,
        /not found/i,
        /does not provide a supported package manager/i,
        /returned a non-zero code/i
    ];
    for (const pattern of preferredPatterns) {
        const line = [...lines].reverse().find(candidate => pattern.test(candidate));
        if (line) return line.slice(0, 500);
    }
    return (lines.at(-1) || 'Agent runtime image build failed').slice(0, 500);
}

export async function buildAgentRuntimePackageProfile(
    job: AgentRuntimeBuildJobData,
    // The build job runs on the worker, which decides from its own environment, not the published default.
    { usage: readUsage = () => agentRuntimeUsage(undefined, process.env, { published: async () => undefined }) }:
        { usage?: () => Promise<AgentRuntimeUsage> } = {},
): Promise<AgentRuntimePackageState> {
    const validation = validateAgentRuntimePackages(job.packages);
    if (!validation.valid) throw new Error(validation.errors.join('; '));
    let current = await loadAgentRuntimePackageState();
    if (current.buildId !== job.buildId) {
        logger.info({ buildId: job.buildId, currentBuildId: current.buildId }, 'Skipping superseded agent runtime build');
        return current;
    }
    const installationId = job.installationId || current.installationId;

    current = {
        ...current,
        status: 'building',
        error: undefined,
        updatedAt: new Date().toISOString()
    };
    await saveAgentRuntimePackageState(current);

    // Remote runtimes accept the list on their own, once their package index check passes; a worker
    // running only remote runtimes has no Docker daemon, so the list is applied without a build.
    const usage = await readUsage();
    const remote = describeRemoteAgentRuntimePackageInstall(usage);
    // Each remote runner in use keeps its own list (records by runner id).
    const remoteRuntimes = usageRemoteRunners(usage);
    const records = remoteRuntimes.length ? await acceptRemoteAgentRuntimePackages(validation.packages, remoteRuntimes, current, { buildId: job.buildId }) : current.remote;
    if (remoteRuntimes.length) {
        const latest = await loadAgentRuntimePackageState();
        if (latest.buildId !== job.buildId) return latest;
        current = { ...latest, remote: records, appliedBy: remote, updatedAt: new Date().toISOString() };
    }
    const outcome = buildOutcomeWithoutDocker(current, { packages: validation.packages, runtimes: remoteRuntimes, records, appliedBy: remote });
    if (outcome) {
        const saved = await saveAgentRuntimePackageStateForBuild(outcome, job.buildId);
        if (saved !== outcome) return saved;
        if (outcome.status === 'disabled' && usage.docker) await cleanupRuntimeImages(current.images, {}, installationId);
        logger.info({ buildId: job.buildId, packageCount: validation.packages.length, appliedBy: remote, status: outcome.status, error: outcome.error },
            'Agent runtime packages applied without a Docker image build');
        return outcome;
    }
    // The Docker build runs long after this, so the remote runtimes' records are kept now.
    if (remoteRuntimes.length) {
        const saved = await saveAgentRuntimePackageStateForBuild(current, job.buildId);
        if (saved !== current) return saved;
    }

    const images: Record<string, AgentRuntimeImageRecord> = {};
    const logs: string[] = [];
    try {
        for (const baseImage of [...new Set(job.baseImages)].sort()) {
            const inspected = await inspectAgentRuntimeBaseImage(baseImage);
            const built = await buildAgentRuntimeImage({
                baseImage,
                packages: validation.packages,
                installationId,
                inspection: inspected,
                image: getAgentRuntimeImageTag(baseImage, inspected.id, validation.packages, installationId),
                buildDockerfile: buildAgentRuntimeDockerfile,
            });
            images[baseImage] = built.record;
            logs.push(`### ${baseImage}\n${built.log}`);
            const latest = await loadAgentRuntimePackageState();
            if (latest.buildId !== job.buildId) {
                await cleanupRuntimeImages(images, latest.images, installationId);
                return latest;
            }
        }
        const latest = await loadAgentRuntimePackageState();
        if (latest.buildId !== job.buildId) return latest;
        const ready: AgentRuntimePackageState = {
            ...latest,
            activePackages: validation.packages,
            status: 'ready',
            images,
            error: undefined,
            buildLog: tailBuildLog(logs.join('\n\n')),
            appliedBy: undefined,
            remote: remoteRecordsForAppliedProfile(latest.remote, remoteRuntimes),
            updatedAt: new Date().toISOString()
        };
        await saveAgentRuntimePackageState(ready);
        await cleanupRuntimeImages(current.images, images, installationId);
        return ready;
    } catch (error) {
        const latest = await loadAgentRuntimePackageState();
        if (latest.buildId !== job.buildId) return latest;
        const message = (error as Error).message;
        const failed: AgentRuntimePackageState = {
            ...latest,
            status: 'failed',
            error: summarizeBuildError(message),
            buildLog: tailBuildLog([...logs, message].join('\n\n')),
            updatedAt: new Date().toISOString()
        };
        await saveAgentRuntimePackageState(failed);
        throw error;
    }
}

export async function resolveAgentRuntimeImage(
    baseImage: string,
    options: { buildMissing?: boolean; maxRetries?: number } = {},
    retryCount = 0
): Promise<string> {
    const state = await loadAgentRuntimePackageState();
    if (state.activePackages.length === 0) return baseImage;
    const activePackages = state.activePackages;
    const inspected = await inspectAgentRuntimeBaseImage(baseImage);
    const existing = state.images[baseImage];
    if (existing?.baseImageId === inspected.id && await imageExists(existing.image)) return existing.image;
    if (options.buildMissing === false) {
        throw new Error(`Agent runtime image for ${baseImage} has not been prepared by the worker`);
    }

    const built = await buildAgentRuntimeImage({
        baseImage,
        packages: activePackages,
        installationId: state.installationId,
        inspection: inspected,
        image: getAgentRuntimeImageTag(baseImage, inspected.id, activePackages, state.installationId),
        buildDockerfile: buildAgentRuntimeDockerfile,
    });
    const latest = await loadAgentRuntimePackageState();
    if (latest.activePackages.join('\0') !== activePackages.join('\0')) {
        await cleanupRuntimeImages({ [baseImage]: built.record }, latest.images, state.installationId);
        const maxRetries = options.maxRetries ?? RESOLVE_RUNTIME_IMAGE_MAX_RETRIES;
        if (retryCount >= maxRetries) {
            logger.warn({ baseImage, retryCount, maxRetries }, 'Agent runtime packages changed repeatedly while resolving image; using the base image until the worker catches up');
            return baseImage;
        }
        return resolveAgentRuntimeImage(baseImage, options, retryCount + 1);
    }
    await saveAgentRuntimePackageState({
        ...latest,
        images: { ...latest.images, [baseImage]: built.record },
        buildLog: tailBuildLog([latest.buildLog, built.log].filter(Boolean).join('\n\n')),
        updatedAt: new Date().toISOString()
    });
    return built.record.image;
}
